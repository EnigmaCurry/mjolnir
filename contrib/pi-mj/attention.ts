// Persistent Mjolnir attention strip, decision-card feed state, bell
// notification controller, local dismissal store, and click hit-testing.
//
// Pure and independent of pi so `node --test` can exercise it directly
// (attention.test.ts). Every untrusted string from the daemon or agents passes
// through display.ts (`cleanName` / `cleanLine` / `cleanMessage`) — never raw,
// never `cleanColored`.

import { execFile } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { debuglog } from "node:util";
import { cleanLine, cleanMessage, cleanName } from "./display.ts";
import { formatFailureSummary, formatNoticeGist, pendingFormsInRow, type ElicitationRow } from "./elicitation.ts";
import { displayWidth, PLAIN_THEME, truncatePlain, type HeaderTheme, type MeasureFn, type ShipOfficer, type TruncateFn } from "./header.ts";

const attentionDebug = debuglog("pi-mj");

// ---------------------------------------------------------------------------
// Wire shapes
// ---------------------------------------------------------------------------

export interface DecisionOptionWire {
  id: string;
  label: string;
  consequence?: string;
  recommended?: boolean;
}

export interface DecisionQAWire {
  id: string;
  question: string;
  answer: string;
  citation?: string;
}

export interface DecisionCardWire {
  decision_id: string;
  session_id: string;
  status: string;
  kind?: string;
  suspended?: boolean;
  review_root?: string;
  review_round?: number;
  created_at_ms: number;
  updated_at_ms?: number;
  headline: string;
  recommendation?: string;
  summary?: string;
  options?: DecisionOptionWire[];
  context_qa?: DecisionQAWire[];
}

export interface NotificationStackEntryWire {
  completed_ordinal: number;
  completed_at_ms?: number;
  kind?: "needs_input" | "important" | string;
  message: string | { found: string };
}

export interface NotificationCardWire {
  since_ms?: number;
  badge: string;
  entries?: NotificationStackEntryWire[];
  dismissal: unknown;
  holder?: string | null;
  form?: {
    request_id: string;
    raised_at_ms?: number;
    message?: string;
  } | null;
}

/** `core.ActivityKind` (`go/internal/core/activity_feed.go:12-22`). */
export type ActivityEntryKindWire =
  | "response"
  | "decision"
  | "completion"
  | "form"
  | "work_complete"
  | "failure"
  | "launch"
  | string;

/** `core.ActivityFeedEntry` (`go/internal/core/activity_feed.go:33-53`). */
export interface ActivityFeedEntryWire {
  seq: number;
  kind: ActivityEntryKindWire;
  session_id: string;
  created_at_ms: number;
  historical?: boolean;
  review_checkin?: boolean;
  launch_workspace_id?: string;
  launch_id?: string;
  headline?: string;
  decision_id?: string;
  completion?: NotificationStackEntryWire;
  holder?: string;
  request_id?: string;
  native?: boolean;
  form_message?: string;
  episode_id?: string;
  failure_gen?: number;
  failure_attention?: string;
}

/** `core.ActivityFeed` (`go/internal/core/activity_feed.go:4-10`). */
export interface ActivityFeedWire {
  incarnation: string;
  revision: number;
  read_through_seq: number;
  high_water_seq: number;
  entries: ActivityFeedEntryWire[];
}

/** `core.Summary` returned on `GET /api/v1/sessions/{id}` (`go/internal/core/assessment.go:436-443`). */
export interface SessionAssessmentSummaryWire {
  turn_id?: string;
  revision?: number;
  status?: string;
  action?: string | null;
  reason?: string;
  retry_at_ms?: number | null;
}

export type CompletionClassification = "question" | "important";

export interface AttentionSessionRow extends ElicitationRow {
  id: string;
  title: string;
  state?: string;
  lifecycle?: string;
  chat_phase?: string;
  attention?: string;
  notifications_ignored?: boolean;
  subagent_parent_id?: string | null;
  subagent_task_name?: string;
  question_message?: string;
  /** Preview lines of the latest reply, carried directly on Mjolnir SSE rows. */
  preview?: string[];
  last_activity_at_ms?: number;
  last_message_at_ms?: number;
  updated_at?: string;
  notification_card?: NotificationCardWire | null;
  notification_dismissal?: { failure?: { generation?: number; state?: string; last_error?: string } } | Record<string, unknown> | null;
}

// ---------------------------------------------------------------------------
// Decision-card SSE state
// ---------------------------------------------------------------------------

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function cleanDecisionCard(raw: unknown): DecisionCardWire | null {
  if (!isPlainObject(raw)) return null;
  if (typeof raw.decision_id !== "string" || !raw.decision_id) return null;
  if (typeof raw.session_id !== "string" || !raw.session_id) return null;
  if (typeof raw.status !== "string") return null;
  const options: DecisionOptionWire[] | undefined = Array.isArray(raw.options)
    ? raw.options
        .filter((o): o is Record<string, unknown> => isPlainObject(o) && typeof o.id === "string" && typeof o.label === "string")
        .map((o) => ({
          id: o.id as string,
          label: cleanName(o.label as string),
          ...(typeof o.consequence === "string" ? { consequence: cleanName(o.consequence) } : {}),
          ...(o.recommended === true ? { recommended: true } : {}),
        }))
    : undefined;
  const context_qa: DecisionQAWire[] | undefined = Array.isArray(raw.context_qa)
    ? raw.context_qa
        .filter((q): q is Record<string, unknown> => isPlainObject(q) && typeof q.question === "string" && typeof q.answer === "string")
        .map((q) => ({
          id: typeof q.id === "string" ? q.id : "",
          question: cleanName(q.question as string),
          answer: cleanMessage(q.answer as string),
          ...(typeof q.citation === "string" ? { citation: cleanName(q.citation) } : {}),
        }))
    : undefined;
  return {
    decision_id: raw.decision_id,
    session_id: raw.session_id,
    status: raw.status,
    ...(typeof raw.kind === "string" && raw.kind ? { kind: raw.kind } : {}),
    ...(raw.suspended === true ? { suspended: true } : {}),
    ...(typeof raw.review_root === "string" ? { review_root: cleanName(raw.review_root) } : {}),
    ...(typeof raw.review_round === "number" ? { review_round: raw.review_round } : {}),
    created_at_ms: typeof raw.created_at_ms === "number" && Number.isFinite(raw.created_at_ms) ? raw.created_at_ms : 0,
    ...(typeof raw.updated_at_ms === "number" && Number.isFinite(raw.updated_at_ms) ? { updated_at_ms: raw.updated_at_ms } : {}),
    headline: cleanName(typeof raw.headline === "string" ? raw.headline : ""),
    ...(typeof raw.recommendation === "string" ? { recommendation: cleanMessage(raw.recommendation) } : {}),
    ...(typeof raw.summary === "string" ? { summary: cleanMessage(raw.summary) } : {}),
    ...(options ? { options } : {}),
    ...(context_qa ? { context_qa } : {}),
  };
}

export type DecisionFrameResult =
  | { handled: false }
  | { handled: true; committed: boolean; isInitialCatchUp: boolean };

/** Whether a Decision Card in the store is still open and answerable. */
export function isDecisionCardOpen(card: DecisionCardWire | undefined): boolean {
  return card !== undefined && card.status === "open" && card.suspended !== true;
}

/**
 * Tracks open Decision Cards from Mjolnir v3.3.0's `decision_cards_*` SSE
 * frames on `event: runtime`. Buffers reset/batch sequences until
 * `decision_cards_synced` so readers never see a torn half-batch.
 */
export class DecisionCardStore {
  private cards = new Map<string, DecisionCardWire>();
  private staging: Map<string, DecisionCardWire> | null = null;
  private stagingIsReset = false;
  private hasInitialSync = false;
  private syncCounter = 0;

  get size(): number {
    return this.cards.size;
  }

  get initialSynced(): boolean {
    return this.hasInitialSync;
  }

  get isStaging(): boolean {
    return this.staging !== null;
  }

  /** Monotonic count of `decision_cards_synced` frames committed (0 before first sync or after `clear()`). */
  get syncCount(): number {
    return this.syncCounter;
  }

  values(): IterableIterator<DecisionCardWire> {
    return this.cards.values();
  }

  get(decisionId: string): DecisionCardWire | undefined {
    return this.cards.get(decisionId);
  }

  clear(): void {
    this.cards.clear();
    this.staging = null;
    this.stagingIsReset = false;
    this.hasInitialSync = false;
    this.syncCounter = 0;
  }

  /** Discard any unfinished reset/batch staging buffer (e.g. on mid-batch SSE disconnect). */
  discardStaging(): void {
    this.staging = null;
    this.stagingIsReset = false;
  }

  applyFrame(rawFrame: unknown): DecisionFrameResult {
    if (!isPlainObject(rawFrame) || typeof rawFrame.kind !== "string") return { handled: false };
    switch (rawFrame.kind) {
      case "decision_cards_reset":
        this.staging = new Map();
        this.stagingIsReset = true;
        return { handled: true, committed: false, isInitialCatchUp: !this.hasInitialSync };

      case "decision_cards_batch":
        this.staging = new Map(this.cards);
        this.stagingIsReset = false;
        return { handled: true, committed: false, isInitialCatchUp: false };

      case "decision_card": {
        const card = cleanDecisionCard(rawFrame.card);
        if (!card) return { handled: true, committed: false, isInitialCatchUp: false };
        if (this.staging) {
          this.staging.set(card.decision_id, card);
          return { handled: true, committed: false, isInitialCatchUp: !this.hasInitialSync && this.stagingIsReset };
        }
        this.cards.set(card.decision_id, card);
        return { handled: true, committed: true, isInitialCatchUp: false };
      }

      case "decision_card_removed": {
        const id = typeof rawFrame.decision_id === "string" ? rawFrame.decision_id : "";
        if (!id) return { handled: true, committed: false, isInitialCatchUp: false };
        if (this.staging) {
          this.staging.delete(id);
          return { handled: true, committed: false, isInitialCatchUp: false };
        }
        const existed = this.cards.delete(id);
        return { handled: true, committed: existed, isInitialCatchUp: false };
      }

      case "decision_cards_synced": {
        const isInitialCatchUp = !this.hasInitialSync && this.stagingIsReset;
        if (this.staging) {
          this.cards = this.staging;
          this.staging = null;
        }
        this.stagingIsReset = false;
        this.hasInitialSync = true;
        this.syncCounter += 1;
        return { handled: true, committed: true, isInitialCatchUp };
      }

      default:
        return { handled: false };
    }
  }
}

// ---------------------------------------------------------------------------
// Attention item model, scope filtering, and deduplication
// ---------------------------------------------------------------------------

export type AttentionKind =
  | "decision"
  | "review_checkin"
  | "form"
  | "question"
  | "important"
  | "work_complete"
  | "failed"
  | "unreachable";

export interface AttentionItem {
  /** Stable unique identifier for bell dedup and local dismissal persistence. */
  id: string;
  kind: AttentionKind;
  /** Session that owns the notification/decision (for daemon API calls). */
  sessionId: string;
  /** Session that actually raised a form (may be a sub-agent promoted to parent). */
  holderId: string;
  /** Display name of who needs attention (officer name, task name, or title), already sanitized. */
  who: string;
  /** Short kind tag ("form", "decision", "review", "asked", "notice", "failed", "offline"). */
  tag: string;
  /** Leading glyph ("?", "!", "✖", "⚠"). */
  glyph: string;
  /** Single-line sanitized summary of the question/notice/error. */
  text: string;
  /** Epoch milliseconds when this item was raised (0 if unknown). */
  timestampMs: number;
  /** Tone for theme coloring. */
  tone: "warning" | "error" | "accent";
  /** True for real structured questions/decisions/gates where clicking the row opens a dialog. */
  opensDialog: boolean;
  /** True when the daemon itself can dismiss this item (gone in TUI & web too). */
  daemonDismissible: boolean;
  /** Whether "dismiss all" should include this item (false for blocking forms & review gates). */
  dismissAllEligible: boolean;
  /**
   * Whether this item should ring ASCII BEL when newly appearing (matches
   * Mjolnir TUI `alert_events` in `web_push.go`: false for failed, unreachable,
   * and suspended Decision Cards).
   */
  bellEligible?: boolean;
  /** Daemon dismissal payload for `POST /actions` `dismiss-notification`, if applicable. */
  dismissalTarget?: unknown;
  /** Elicitation request id when `kind === "form"`. */
  formRequestId?: string;
  /** Decision card when `kind === "decision" || kind === "review_checkin"`. */
  decisionCard?: DecisionCardWire;
  /** Stable bell deduplication key (unchanged when a completion upgrades from notice to question). */
  bellKey?: string;
  /** Newest `NotificationStackEntry.completed_ordinal` for turn-completion notifications. */
  completionOrdinal?: number;
  /** Matching `activity_feed` sequence number for turn-completion notifications, when known. */
  activitySeq?: number;
  /** True while `GET /api/v1/sessions/{id}` assessment classification is still pending. */
  classificationPending?: boolean;
  /** Companion live `work_complete` episode ID on the same session (dismissed alongside a completion). */
  companionWorkCompleteEpisodeId?: string;
}

const KIND_RANK: Record<AttentionKind, number> = {
  review_checkin: 0,
  decision: 1,
  form: 2,
  question: 3,
  important: 4,
  work_complete: 5,
  failed: 6,
  unreachable: 7,
};

/**
 * Compute the set of session IDs in scope for this pi instance:
 * - When `rootSessionId` is non-empty (pi helm): `rootSessionId` plus all its
 *   sub-agent descendants (`subagent_parent_id` tree, any depth).
 * - When `rootSessionId` is empty (plain `/mj` pi): `null`, meaning all sessions.
 */
export function collectScopedSessionIds(
  sessions: ReadonlyMap<string, Pick<AttentionSessionRow, "id" | "subagent_parent_id">>,
  rootSessionId: string | undefined,
): Set<string> | null {
  const root = (rootSessionId ?? "").trim();
  if (!root) return null;
  const scoped = new Set<string>([root]);
  // Build parent -> children map once so nested descendants are found in O(N).
  const byParent = new Map<string, string[]>();
  for (const row of sessions.values()) {
    const parent = row.subagent_parent_id;
    if (!parent) continue;
    let list = byParent.get(parent);
    if (!list) {
      list = [];
      byParent.set(parent, list);
    }
    list.push(row.id);
  }
  const queue = [root];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const childId of byParent.get(cur) ?? []) {
      if (scoped.has(childId)) continue;
      scoped.add(childId);
      queue.push(childId);
    }
  }
  return scoped;
}

function rowTimestampMs(row: AttentionSessionRow): number {
  if (typeof row.last_activity_at_ms === "number" && row.last_activity_at_ms > 0) return row.last_activity_at_ms;
  if (typeof row.last_message_at_ms === "number" && row.last_message_at_ms > 0) return row.last_message_at_ms;
  if (row.updated_at) {
    const parsed = Date.parse(row.updated_at);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 0;
}

function sessionDisplayWho(
  sessionId: string,
  sessions: ReadonlyMap<string, AttentionSessionRow>,
  resolveOfficer?: (sessionId: string) => ShipOfficer | undefined,
): string {
  const officer = resolveOfficer?.(sessionId);
  if (officer?.title) {
    const cleaned = cleanName(officer.title);
    if (cleaned) return cleaned;
  }
  const row = sessions.get(sessionId);
  if (row) {
    if (row.subagent_parent_id && row.subagent_task_name) {
      const task = cleanName(row.subagent_task_name);
      if (task) return task;
    }
    const title = cleanName(row.title ?? "");
    if (title) return title;
  }
  return cleanName(sessionId.slice(0, 8)) || "session";
}

function firstLineText(raw: string | undefined, fallback: string): string {
  if (!raw) return fallback;
  const first = raw.split(/\r?\n/)[0] ?? "";
  const cleaned = formatNoticeGist(first) || cleanName(first);
  return cleaned || fallback;
}

function failureDismissalId(sessionId: string, row: AttentionSessionRow): string {
  const failure = (row.notification_dismissal as { failure?: { generation?: number; state?: string; last_error?: string } } | null)?.failure;
  if (failure) {
    return `failure:${sessionId}:${failure.generation ?? 0}:${failure.state ?? ""}:${(failure.last_error ?? "").slice(0, 64)}`;
  }
  return `failure:${sessionId}:${row.state ?? ""}`;
}

export interface CollectAttentionOptions {
  sessions: ReadonlyMap<string, AttentionSessionRow>;
  decisionCards: Iterable<DecisionCardWire>;
  /** Root session id (`MJ_PI_ROOT`) for a pi helm; empty/undefined for plain `/mj` (all sessions). */
  rootSessionId?: string;
  /** Resolve ship officer for a session id, if agent-face is available. */
  resolveOfficer?: (sessionId: string) => ShipOfficer | undefined;
  /** Resolve fetched notification text for a row (e.g. from `GET /sessions/{id}/notification-message`). */
  resolveNoticeText?: (row: AttentionSessionRow) => string | undefined;
  /** Locally dismissed item ids (persisted across restarts). */
  locallyDismissed?: ReadonlySet<string> | { isDismissed(id: string): boolean };
  /** In-flight or optimistically accepted dismissal item ids. */
  pendingDismissals?: ReadonlySet<string>;
  /** Session IDs previously observed with `notifications_ignored: true` (preserved across `detail: false` summary rows). */
  knownIgnored?: ReadonlySet<string>;
  /** Resolve v3.13.0 completion classification (`question` vs `important`) from `GET /api/v1/sessions/{id}` assessment. */
  classifyCompletion?: (row: AttentionSessionRow, entry: NotificationStackEntryWire) => CompletionClassification;
  /** Whether v3.13.0 completion classification is still pending for `(row, entry)` (defers BEL until settled). */
  isClassificationPending?: (row: AttentionSessionRow, entry: NotificationStackEntryWire) => boolean;
  /** v3.13.0 Activity feed read-frontier tracker (covered-prefix sync & in-memory local hides). */
  activityTracker?: Pick<
    ActivityReadTracker,
    "seqForCompletion" | "isCompletionReadOnDaemon" | "isCompletionLocallyHidden" | "liveWorkCompleteForSession"
  >;
}

export interface AttentionState {
  visible: AttentionItem[];
  hidden: AttentionItem[];
}

function isLocallyDismissed(
  source: CollectAttentionOptions["locallyDismissed"],
  id: string,
): boolean {
  if (!source) return false;
  return "isDismissed" in source ? source.isDismissed(id) : source.has(id);
}

/**
 * Determine whether a session's notifications are muted.
 * Mjolnir's `summaryFields` (`detail: false`) omits `notifications_ignored`,
 * and all managed sub-agents (`subagent_parent_id`) are created with
 * `notifications_ignored = true`. When `detail === false` omits the field,
 * treat sub-agents (and any session in `knownIgnored`) as muted.
 */
function isRowMuted(row: AttentionSessionRow, knownIgnored?: ReadonlySet<string>): boolean {
  if (row.notifications_ignored === true) return true;
  if (row.notifications_ignored === false) return false;
  if (row.detail === false && (Boolean(row.subagent_parent_id) || Boolean(knownIgnored?.has(row.id)))) {
    return true;
  }
  return false;
}

function isRowUnavailableForBell(row: AttentionSessionRow | undefined): boolean {
  if (!row) return false;
  return row.attention === "failed" || row.attention === "unreachable" || row.attention === "unknown";
}

/**
 * Derive both visible and locally-hidden attention items currently active in
 * scope (`rootSessionId` + descendants when set, else all sessions).
 * Deduplicates sub-agent forms promoted to their parent row.
 */
export function collectAttentionState(opts: CollectAttentionOptions): AttentionState {
  const scoped = collectScopedSessionIds(opts.sessions, opts.rootSessionId);
  const inScope = (id: string) => scoped === null || scoped.has(id);
  const visible: AttentionItem[] = [];
  const hidden: AttentionItem[] = [];
  const seenFormKeys = new Set<string>();
  const formHolders = new Set<string>();
  const decisionSessions = new Set<string>();
  const seenIds = new Set<string>();

  const pushItem = (item: AttentionItem): void => {
    if (seenIds.has(item.id)) return;
    seenIds.add(item.id);
    if (opts.pendingDismissals?.has(item.id)) return;
    if (isLocallyDismissed(opts.locallyDismissed, item.id)) {
      hidden.push(item);
      return;
    }
    visible.push(item);
  };

  // 1. Open Decision Cards (including review_checkin gates).
  for (const card of opts.decisionCards) {
    if (card.status !== "open") continue;
    if (!inScope(card.session_id)) continue;
    const row = opts.sessions.get(card.session_id);
    if (!row) continue;
    const isReview = card.kind === "review_checkin";
    if (isRowMuted(row, opts.knownIgnored) && !isReview) continue;
    decisionSessions.add(card.session_id);
    const who = sessionDisplayWho(card.session_id, opts.sessions, opts.resolveOfficer);
    const fallback = isReview ? "Review check-in requires a decision" : "Decision requested";
    const text = firstLineText(card.headline || card.summary, fallback);
    pushItem({
      id: `decision:${card.decision_id}`,
      kind: isReview ? "review_checkin" : "decision",
      sessionId: card.session_id,
      holderId: card.session_id,
      who,
      tag: isReview ? "review" : "decision",
      glyph: "?",
      text,
      timestampMs: card.created_at_ms || card.updated_at_ms || rowTimestampMs(row),
      tone: "warning",
      opensDialog: true,
      daemonDismissible: !isReview && card.suspended !== true,
      dismissAllEligible: !isReview && card.suspended !== true,
      bellEligible: card.suspended !== true && !isRowUnavailableForBell(row),
      decisionCard: card,
    });
  }

  // 2. Session notification cards, open elicitation forms, and failed/unreachable states.
  // Visit parents (non-subagents) before subagents so promoted forms carry the parent's
  // card metadata first, while still attributing `who` to `card.holder` (the sub-agent).
  const orderedRows = [...opts.sessions.values()].sort((a, b) => {
    const aSub = a.subagent_parent_id ? 1 : 0;
    const bSub = b.subagent_parent_id ? 1 : 0;
    return aSub - bSub || a.id.localeCompare(b.id);
  });

  for (const row of orderedRows) {
    if (!inScope(row.id)) continue;
    if (isRowMuted(row, opts.knownIgnored)) continue;
    const card = row.notification_card ?? null;

    // 2a. Open structured forms (from notification_card.form and pending_elicitations).
    const forms = pendingFormsInRow(row);
    for (const form of forms) {
      // Only include if either the owning row OR the holder is in scope (already true for row.id).
      const formKey = `${form.holder}:${form.requestId}`;
      if (seenFormKeys.has(formKey)) continue;
      seenFormKeys.add(formKey);
      formHolders.add(form.holder);
      const who = sessionDisplayWho(form.holder, opts.sessions, opts.resolveOfficer);
      const holderRow = opts.sessions.get(form.holder);
      const raisedAt =
        card?.form && card.form.request_id === form.requestId && (card.holder ?? row.id) === form.holder && card.form.raised_at_ms
          ? card.form.raised_at_ms
          : rowTimestampMs(holderRow ?? row);
      const rawMsg = form.message ?? (card?.form?.request_id === form.requestId ? card.form.message : undefined);
      pushItem({
        id: `form:${form.holder}:${form.requestId}`,
        kind: "form",
        sessionId: row.id,
        holderId: form.holder,
        who,
        tag: "form",
        glyph: "?",
        text: firstLineText(rawMsg, "Structured question waiting for your answer"),
        timestampMs: raisedAt,
        tone: "warning",
        opensDialog: true,
        daemonDismissible: false,
        dismissAllEligible: false,
        bellEligible: !isRowUnavailableForBell(row) && !isRowUnavailableForBell(holderRow),
        formRequestId: form.requestId,
      });
    }

    // 2b. Non-form notification card entries (inferred prose questions & important notices).
    const rawEntries = card?.entries ?? [];
    const entries = opts.activityTracker
      ? rawEntries.filter((e) => !opts.activityTracker!.isCompletionReadOnDaemon(row.id, e.completed_ordinal))
      : rawEntries;
    const hasCardEntries = entries.length > 0;
    const hasCardDismissal = card != null && card.dismissal != null;
    const hasOpenFormForRow =
      forms.length > 0 ||
      formHolders.has(row.id) ||
      (row.pending_elicitations?.length ?? 0) > 0 ||
      (row.pending_elicitation_ids?.length ?? 0) > 0;
    // When Mjolnir publishes `notification_card: null` explicitly, `attention: "needs_input"`
    // is inherited from a child or Decision Card — never fabricate a phantom question row
    // (mirrors go/internal/tui/notifications_pane.go:639-650).
    const daemonExplicitlyOmittedCard = row.notification_card === null;
    const hasInferredOnly =
      !card &&
      !daemonExplicitlyOmittedCard &&
      !decisionSessions.has(row.id) &&
      (row.attention === "needs_input" || row.attention === "important") &&
      !hasOpenFormForRow;

    let hasVisibleCompletionForRow = false;
    const liveWC = opts.activityTracker?.liveWorkCompleteForSession(row.id);

    if (hasCardEntries || hasCardDismissal || hasInferredOnly) {
      const newestEntry = hasCardEntries ? entries[entries.length - 1] : undefined;
      const assessedKind =
        newestEntry && opts.classifyCompletion ? opts.classifyCompletion(row, newestEntry) : undefined;
      const classificationPending =
        newestEntry != null && opts.isClassificationPending?.(row, newestEntry) === true;
      const isNeedsInput =
        assessedKind === "question" ||
        (newestEntry ? newestEntry.kind === "needs_input" : false) ||
        entries.some((e) => e.kind === "needs_input") ||
        (!hasCardEntries && (card?.badge === "needs_input" || row.attention === "needs_input"));
      const kind: AttentionKind = isNeedsInput ? "question" : "important";
      const target = card ? card.dismissal ?? null : row.notification_dismissal ?? null;
      const id = newestEntry
        ? `card:${row.id}:${kind}:${newestEntry.completed_ordinal}`
        : target != null
          ? `card:${row.id}:${kind}:${JSON.stringify(target)}`
          : `attn:${row.id}:${kind}:${row.question_message ?? "current"}`;
      const bellKey = newestEntry ? `card:${row.id}:ord:${newestEntry.completed_ordinal}` : undefined;
      const activitySeq =
        newestEntry && opts.activityTracker
          ? opts.activityTracker.seqForCompletion(row.id, newestEntry.completed_ordinal)
          : undefined;
      const trackerHidden =
        newestEntry != null &&
        opts.activityTracker?.isCompletionLocallyHidden(row.id, newestEntry.completed_ordinal) === true;
      const who = sessionDisplayWho(row.id, opts.sessions, opts.resolveOfficer);
      const previewLine = Array.isArray(row.preview)
        ? row.preview.find((line) => typeof line === "string" && cleanName(line).length > 0)
        : undefined;
      const notice = opts.resolveNoticeText?.(row) ?? previewLine;
      const fallback = isNeedsInput ? "Reply waiting" : "Important update";
      const ts = Math.max(
        card?.since_ms ?? 0,
        newestEntry?.completed_at_ms ?? 0,
        ...entries.map((e) => e.completed_at_ms ?? 0),
      ) || rowTimestampMs(row);
      const item: AttentionItem = {
        id,
        kind,
        sessionId: row.id,
        holderId: row.id,
        who,
        tag: isNeedsInput ? "reply waiting" : "notice",
        glyph: isNeedsInput ? "?" : "!",
        text: firstLineText(notice, fallback),
        timestampMs: ts,
        tone: isNeedsInput ? "warning" : "accent",
        opensDialog: false,
        daemonDismissible: target != null || (newestEntry != null && opts.activityTracker != null),
        dismissAllEligible: true,
        bellEligible: !isRowUnavailableForBell(row),
        ...(target != null ? { dismissalTarget: target } : {}),
        ...(bellKey ? { bellKey } : {}),
        ...(newestEntry != null ? { completionOrdinal: newestEntry.completed_ordinal } : {}),
        ...(activitySeq !== undefined ? { activitySeq } : {}),
        ...(classificationPending ? { classificationPending: true } : {}),
        ...(liveWC ? { companionWorkCompleteEpisodeId: liveWC.episodeId } : {}),
      };
      const isCompletionPending = opts.pendingDismissals?.has(item.id) === true;
      if (trackerHidden) {
        if (!seenIds.has(item.id)) {
          seenIds.add(item.id);
          if (!isCompletionPending) hidden.push(item);
        }
      } else {
        const beforeLen = visible.length;
        pushItem(item);
        if (visible.length > beforeLen || isCompletionPending) hasVisibleCompletionForRow = true;
      }
    }

    // 2b-wc. Orphan live `work_complete` entry (session has no visible completion row).
    // Notice styling, no toast and no bell of its own; collapses into a completion row
    // if one is visible or arrives later.
    if (liveWC && !hasVisibleCompletionForRow) {
      const who = sessionDisplayWho(row.id, opts.sessions, opts.resolveOfficer);
      const previewLine = Array.isArray(row.preview)
        ? row.preview.find((line) => typeof line === "string" && cleanName(line).length > 0)
        : undefined;
      pushItem({
        id: `work_complete:${row.id}:${liveWC.episodeId}`,
        kind: "work_complete",
        sessionId: row.id,
        holderId: row.id,
        who,
        tag: "work complete",
        glyph: "!",
        text: firstLineText(previewLine, "Work complete"),
        timestampMs: liveWC.createdAtMs || rowTimestampMs(row),
        tone: "accent",
        opensDialog: false,
        daemonDismissible: true,
        dismissAllEligible: true,
        bellEligible: false,
        dismissalTarget: { work_complete: { episode_id: liveWC.episodeId } },
        activitySeq: liveWC.seq,
      });
    }

    // 2c. Failed or unreachable sessions (displayed in strip, never ring BEL).
    if (row.attention === "failed" || row.attention === "unreachable") {
      const isFailed = row.attention === "failed";
      const target = isFailed ? (card ? card.dismissal ?? null : row.notification_dismissal ?? null) : null;
      const failureText = isFailed
        ? formatFailureSummary((row.notification_dismissal as { failure?: { last_error?: string } } | null)?.failure?.last_error)
        : undefined;
      const who = sessionDisplayWho(row.id, opts.sessions, opts.resolveOfficer);
      const id = isFailed ? failureDismissalId(row.id, row) : `unreachable:${row.id}`;
      pushItem({
        id,
        kind: isFailed ? "failed" : "unreachable",
        sessionId: row.id,
        holderId: row.id,
        who,
        tag: isFailed ? "failed" : "offline",
        glyph: isFailed ? "✖" : "⚠",
        text: firstLineText(failureText, isFailed ? "Session failed" : "Worker cannot be reached"),
        timestampMs: rowTimestampMs(row),
        tone: "error",
        opensDialog: false,
        daemonDismissible: target != null,
        dismissAllEligible: true,
        bellEligible: false,
        ...(target != null ? { dismissalTarget: target } : {}),
      });
    }
  }

  const cmp = (a: AttentionItem, b: AttentionItem) =>
    b.timestampMs - a.timestampMs || KIND_RANK[a.kind] - KIND_RANK[b.kind] || a.id.localeCompare(b.id);
  return {
    visible: visible.sort(cmp),
    hidden: hidden.sort(cmp),
  };
}

/**
 * Derive the ordered list of attention items currently active and visible for
 * this pi instance (scoped to `rootSessionId` + descendants when set, else all
 * sessions). Deduplicates sub-agent forms promoted to their parent row.
 */
export function collectAttentionItems(opts: CollectAttentionOptions): AttentionItem[] {
  return collectAttentionState(opts).visible;
}

// ---------------------------------------------------------------------------
// Local dismissal state file (for items with no daemon dismissal)
// ---------------------------------------------------------------------------

const MAX_LOCAL_DISMISSALS = 500;
const LOCAL_DISMISSAL_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const LOCK_STALE_MS = 5_000;
const LOCK_WAIT_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncMs(ms: number): void {
  try {
    Atomics.wait(LOCK_WAIT_BUF, 0, 0, ms);
  } catch {
    // Fallback if Atomics.wait is disallowed on a thread.
  }
}

export function defaultDismissalStatePath(): string {
  const stateBase = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  return join(stateBase, "pi-mj", "dismissed-attention.json");
}

interface PersistedDismissals {
  version: 1;
  items: Record<string, number>;
}

/**
 * Persists locally dismissed attention item IDs across pi restarts for kinds
 * that have no daemon dismissal (e.g. unreachable, local-hidden forms/gates,
 * current-condition failures without a failure target).
 *
 * Safe across concurrent pi helms: every mutation reloads and merges on-disk
 * entries under an `O_EXCL` lockfile before writing atomically (`0o600` file,
 * `0o700` dir, bounded to 500 entries / 30 days).
 */
export class LocalDismissalStore {
  private readonly filePath: string;
  private readonly now: () => number;
  private readonly items = new Map<string, number>();

  constructor(filePath: string = defaultDismissalStatePath(), now: () => number = () => Date.now()) {
    this.filePath = filePath;
    this.now = now;
    this.load();
  }

  get path(): string {
    return this.filePath;
  }

  isDismissed(id: string): boolean {
    return this.items.has(id);
  }

  size(): number {
    return this.items.size;
  }

  list(): string[] {
    return [...this.items.keys()];
  }

  dismiss(id: string, now: number = this.now()): void {
    this.mutate(
      (merged) => {
        merged.set(id, now);
        return true;
      },
      now,
    );
  }

  /** Restore one locally hidden item ID so it appears in the strip again. */
  unhide(id: string): boolean {
    let removed = false;
    this.mutate(
      (merged) => {
        removed = merged.delete(id) || this.items.delete(id);
        return removed;
      },
      this.now(),
    );
    return removed;
  }

  /** Restore a set of locally hidden item IDs; returns how many were restored. */
  unhideMany(ids: Iterable<string>): number {
    const targets = [...ids];
    if (!targets.length) return 0;
    let count = 0;
    this.mutate(
      (merged) => {
        for (const id of targets) {
          const hadDisk = merged.delete(id);
          const hadMem = this.items.delete(id);
          if (hadDisk || hadMem) count += 1;
        }
        return count > 0;
      },
      this.now(),
    );
    return count;
  }

  /** Restore all locally hidden item IDs. */
  clear(): void {
    this.mutate(
      (merged) => {
        const had = merged.size > 0 || this.items.size > 0;
        merged.clear();
        return had;
      },
      this.now(),
    );
  }

  /**
   * Un-suppress `unreachable:` episodes that are no longer active so a future
   * outage on the same session surfaces again (matching Mjolnir #1444).
   */
  reconcileActive(activeUnreachableIds: ReadonlySet<string>): boolean {
    let changed = false;
    // Fast path: check in-memory map before touching disk if nothing to remove.
    const toRemove: string[] = [];
    for (const id of this.items.keys()) {
      if (id.startsWith("unreachable:") && !activeUnreachableIds.has(id)) {
        toRemove.push(id);
      }
    }
    if (!toRemove.length) return false;
    this.mutate(
      (merged) => {
        for (const id of toRemove) {
          if (merged.delete(id)) changed = true;
        }
        return changed;
      },
      this.now(),
    );
    return changed;
  }

  /**
   * Prune locally hidden entries whose underlying daemon items no longer exist.
   * Only call after the first full snapshot has been received so entries are
   * never wiped before daemon state is loaded.
   */
  pruneMissing(liveIds: ReadonlySet<string>, opts: { includeDecisions?: boolean } = {}): boolean {
    const includeDecisions = opts.includeDecisions ?? true;
    const toRemove: string[] = [];
    for (const id of this.items.keys()) {
      if (id.startsWith("decision:") && !includeDecisions) continue;
      if (!liveIds.has(id)) toRemove.push(id);
    }
    if (!toRemove.length) return false;
    let changed = false;
    this.mutate(
      (merged) => {
        for (const id of toRemove) {
          if (merged.delete(id)) changed = true;
        }
        return changed;
      },
      this.now(),
    );
    return changed;
  }

  private pruneMap(map: Map<string, number>, now: number): void {
    const cutoff = now - LOCAL_DISMISSAL_TTL_MS;
    for (const [id, at] of map) {
      if (!Number.isFinite(at) || at < cutoff) map.delete(id);
    }
    if (map.size > MAX_LOCAL_DISMISSALS) {
      const sorted = [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, MAX_LOCAL_DISMISSALS);
      map.clear();
      for (const [id, at] of sorted) map.set(id, at);
    }
  }

  private readDiskMap(): Map<string, number> {
    const out = new Map<string, number>();
    try {
      const raw = JSON.parse(readFileSync(this.filePath, "utf8")) as Partial<PersistedDismissals>;
      if (!raw || !isPlainObject(raw.items)) return out;
      for (const [id, at] of Object.entries(raw.items)) {
        if (typeof id === "string" && typeof at === "number" && Number.isFinite(at)) {
          out.set(id, at);
        }
      }
    } catch {
      // Missing or corrupt JSON: treat disk as empty.
    }
    return out;
  }

  private load(): void {
    const loaded = this.readDiskMap();
    this.pruneMap(loaded, this.now());
    this.items.clear();
    for (const [id, at] of loaded) this.items.set(id, at);
  }

  private withLock<T>(fn: () => T): T {
    const dir = dirname(this.filePath);
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch {
      // Best-effort dir creation; handled below if unwritable.
    }
    const lockPath = `${this.filePath}.lock`;
    let acquired = false;
    for (let attempt = 0; attempt < 40; attempt++) {
      try {
        const fd = openSync(lockPath, "wx", 0o600);
        closeSync(fd);
        acquired = true;
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== "EEXIST") break;
        try {
          const st = statSync(lockPath);
          if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
            unlinkSync(lockPath);
            continue;
          }
        } catch {
          continue;
        }
        sleepSyncMs(5);
      }
    }
    try {
      return fn();
    } finally {
      if (acquired) {
        try {
          unlinkSync(lockPath);
        } catch {
          // Ignore lock cleanup failure.
        }
      }
    }
  }

  private mutate(apply: (merged: Map<string, number>) => boolean, now: number): void {
    this.withLock(() => {
      const merged = this.readDiskMap();
      // Preserve any in-memory additions not yet on disk (e.g. if a previous save failed).
      for (const [id, at] of this.items) {
        const prev = merged.get(id);
        if (prev === undefined || at > prev) merged.set(id, at);
      }
      const shouldWrite = apply(merged);
      this.pruneMap(merged, now);
      this.items.clear();
      for (const [id, at] of merged) this.items.set(id, at);
      if (!shouldWrite) return;
      try {
        const dir = dirname(this.filePath);
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        const payload: PersistedDismissals = {
          version: 1,
          items: Object.fromEntries(merged),
        };
        const tmp = `${this.filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
        writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", { mode: 0o600 });
        renameSync(tmp, this.filePath);
      } catch {
        // Best-effort persistence: never crash pi on a read-only FS.
      }
    });
  }
}

// ---------------------------------------------------------------------------
// Notification config & BEL (tmux window_bell_flag) controller
// ---------------------------------------------------------------------------

export interface NotifyConfig {
  mode: "off" | "terminal" | "system";
  bell: boolean;
  delayMs: number;
}

export const DEFAULT_NOTIFY_CONFIG: NotifyConfig = {
  mode: "terminal",
  bell: true,
  delayMs: 2000,
};

/** Parse Mjolnir's `[notify]` section from `config.toml`. */
export function parseNotifyConfig(toml: string): NotifyConfig {
  const section = /^\[notify\]\s*$([\s\S]*?)(?=^\[|(?![\s\S]))/m.exec(toml)?.[1] ?? "";
  const modeMatch = /^\s*mode\s*=\s*"([^"]+)"/m.exec(section)?.[1]?.trim().toLowerCase();
  const mode: NotifyConfig["mode"] =
    modeMatch === "off" || modeMatch === "terminal" || modeMatch === "system" ? modeMatch : DEFAULT_NOTIFY_CONFIG.mode;
  const bellMatch = /^\s*bell\s*=\s*(true|false)\b/m.exec(section)?.[1];
  const bell = bellMatch === undefined ? DEFAULT_NOTIFY_CONFIG.bell : bellMatch === "true";
  const delayMatch = /^\s*delay_seconds\s*=\s*(\d+)/m.exec(section)?.[1];
  const delaySeconds = delayMatch !== undefined ? Number(delayMatch) : NaN;
  const delayMs = Number.isFinite(delaySeconds) && delaySeconds >= 0 ? delaySeconds * 1000 : DEFAULT_NOTIFY_CONFIG.delayMs;
  return { mode, bell, delayMs };
}

export function readNotifyConfig(configPath?: string): NotifyConfig {
  const path = configPath ?? join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "mjolnir", "config.toml");
  try {
    return parseNotifyConfig(readFileSync(path, "utf8"));
  } catch {
    return { ...DEFAULT_NOTIFY_CONFIG };
  }
}

/**
 * Cheaply check whether this pi process is inside the currently active tmux
 * window of an attached client. Returns `true` ONLY when we positively know
 * the user is already viewing this exact tmux window (`window_active == 1`
 * AND `session_attached >= 1`). Fails open (`false`, meaning emit BEL) if
 * outside tmux, env vars are missing, or tmux does not answer within 500 ms.
 */
export function isTmuxWindowActive(env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const tmux = env.TMUX;
  const pane = env.TMUX_PANE;
  if (!tmux || !pane) return Promise.resolve(false);
  return new Promise((resolve) => {
    execFile(
      "tmux",
      ["display-message", "-p", "-t", pane, "#{window_active} #{session_attached}"],
      { timeout: 500, env },
      (err, stdout) => {
        if (err) return resolve(false);
        const parts = stdout.trim().split(/\s+/);
        const active = parts[0] === "1";
        const attached = Number(parts[1] ?? "0") > 0;
        resolve(active && attached);
      },
    );
  });
}

export interface BellControllerOptions {
  readConfig?: () => NotifyConfig;
  isWindowActive?: () => Promise<boolean>;
  writeBell?: () => void;
  /** Called right before emitting BEL so the rendered strip never lags the bell. */
  beforeBell?: () => void;
  /** Minimum interval between BEL emissions (coalesces bursts); default 2000 ms. */
  minIntervalMs?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
}

export type BellObservableItem = Pick<AttentionItem, "id"> &
  Partial<Pick<AttentionItem, "kind" | "bellEligible" | "decisionCard" | "bellKey" | "classificationPending">>;

function bellKeyOf(item: BellObservableItem): string {
  return item.bellKey ?? item.id;
}

function isItemBellEligible(item: BellObservableItem): boolean {
  if (item.bellEligible === false) return false;
  if (item.kind === "failed" || item.kind === "unreachable" || item.kind === "work_complete") return false;
  if (item.decisionCard?.suspended === true) return false;
  return true;
}

const DEFAULT_BELL_COALESCE_MS = 2000;
const MAX_BELL_SEEN_IDS = 2_000;

/**
 * Rings ASCII BEL (`\x07`) at most once per newly appearing bell-eligible
 * attention item, matching Mjolnir's TUI (`terminalGuard.ringBell` +
 * `web_push.go` `CardEntries`):
 * - Items already open on initial connection (initial snapshot + initial
 *   `decision_cards_reset`..`synced`) are seeded without ringing.
 * - Never rings for `failed`, `unreachable`, or `suspended` Decision Cards.
 * - New items wait out `[notify] delay_seconds` (default 2 s) and ring only if
 *   still open when the delay elapses.
 * - Coalesces simultaneous bursts into ONE `isWindowActive()` probe and ONE BEL
 *   (rate-limited to at most one BEL per `minIntervalMs`, default 2 s).
 * - Skips BEL if `[notify] mode = "off"`, `bell = false`, or this pi's tmux
 *   window is currently active in an attached client.
 * - Never rings on redraws.
 */
export class BellController {
  private readonly seenIds = new Set<string>();
  private readonly pendingDueAt = new Map<string, number>();
  private readonly deferredKeys = new Set<string>();
  private readonly activeIds = new Set<string>();
  private readonly readConfig: () => NotifyConfig;
  private readonly isWindowActive: () => Promise<boolean>;
  private readonly writeBell: () => void;
  private readonly beforeBell?: () => void;
  private readonly minIntervalMs: number;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimer: (handle: ReturnType<typeof setTimeout>) => void;
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  private scheduledAtMs: number | null = null;
  private lastBellAtMs: number | null = null;
  private probeInFlight = false;
  private stopped = false;
  private boundWarned = false;

  constructor(opts: BellControllerOptions = {}) {
    this.readConfig = opts.readConfig ?? (() => readNotifyConfig());
    this.isWindowActive = opts.isWindowActive ?? (() => isTmuxWindowActive());
    this.writeBell = opts.writeBell ?? (() => { process.stdout.write("\x07"); });
    this.beforeBell = opts.beforeBell;
    this.minIntervalMs = Math.max(0, Math.trunc(opts.minIntervalMs ?? DEFAULT_BELL_COALESCE_MS));
    this.now = opts.now ?? (() => Date.now());
    this.setTimer =
      opts.setTimer ??
      ((fn, ms) => {
        const t = setTimeout(fn, ms);
        t.unref?.();
        return t;
      });
    this.clearTimer = opts.clearTimer ?? ((h) => clearTimeout(h));
  }

  /** Record current items. When `baseline` is true, seed all items without ringing. */
  observe(items: readonly BellObservableItem[], baseline: boolean): void {
    if (this.stopped) return;
    const eligibleItems = items.filter(isItemBellEligible);
    const nextActive = new Set(eligibleItems.map(bellKeyOf));
    this.activeIds.clear();
    for (const id of nextActive) this.activeIds.add(id);

    // Drop pending/deferred items that vanished before their delay elapsed.
    for (const id of [...this.pendingDueAt.keys()]) {
      if (!nextActive.has(id)) this.pendingDueAt.delete(id);
    }
    for (const id of [...this.deferredKeys]) {
      if (!nextActive.has(id)) {
        this.deferredKeys.delete(id);
        // Vanished transiently before classification settled and before ever ringing:
        // release seenIds so it still rings once if it returns.
        this.seenIds.delete(id);
      }
    }
    if (this.pendingDueAt.size === 0 && this.flushTimer !== undefined) {
      this.clearTimer(this.flushTimer);
      this.flushTimer = undefined;
      this.scheduledAtMs = null;
    }

    if (baseline) {
      for (const item of items) this.seenIds.add(bellKeyOf(item));
      this.pruneSeenIds();
      return;
    }

    const cfg = this.readConfig();
    const nowMs = this.now();
    let shouldSchedule = false;
    for (const item of items) {
      const key = bellKeyOf(item);
      if (!isItemBellEligible(item)) {
        // Track seen so non-eligible items never unexpectedly fire later if mutated.
        this.seenIds.add(key);
        this.deferredKeys.delete(key);
        continue;
      }
      if (item.classificationPending === true) {
        this.deferredKeys.add(key);
      } else if (this.deferredKeys.delete(key)) {
        shouldSchedule = true;
      }
      if (this.seenIds.has(key)) continue;
      this.seenIds.add(key);
      if (cfg.mode === "off" || !cfg.bell) continue;
      this.pendingDueAt.set(key, nowMs + Math.max(0, cfg.delayMs));
      shouldSchedule = true;
    }
    this.pruneSeenIds();
    if (shouldSchedule) this.scheduleFlush(nowMs);
  }

  /** Evict only inactive seen keys above `MAX_BELL_SEEN_IDS`; never evict live keys. */
  private pruneSeenIds(): void {
    if (this.seenIds.size <= MAX_BELL_SEEN_IDS) return;
    for (const id of [...this.seenIds]) {
      if (this.seenIds.size <= MAX_BELL_SEEN_IDS) break;
      if (this.activeIds.has(id) || this.pendingDueAt.has(id) || this.deferredKeys.has(id)) continue;
      this.seenIds.delete(id);
    }
    if (this.seenIds.size > MAX_BELL_SEEN_IDS && !this.boundWarned) {
      this.boundWarned = true;
      attentionDebug("BellController.seenIds exceeded %d with live items (%d); keeping all live keys", MAX_BELL_SEEN_IDS, this.seenIds.size);
    }
  }

  /** Forget pending timers on shutdown. */
  stop(): void {
    this.stopped = true;
    if (this.flushTimer !== undefined) {
      this.clearTimer(this.flushTimer);
      this.flushTimer = undefined;
    }
    this.scheduledAtMs = null;
    this.pendingDueAt.clear();
    this.deferredKeys.clear();
    this.activeIds.clear();
  }

  private scheduleFlush(nowMs: number): void {
    if (this.stopped || this.probeInFlight || this.pendingDueAt.size === 0) return;
    let earliest = Infinity;
    for (const [id, dueAt] of this.pendingDueAt) {
      if (this.deferredKeys.has(id)) continue;
      if (dueAt < earliest) earliest = dueAt;
    }
    if (!Number.isFinite(earliest)) return;
    const cooldownAt = this.lastBellAtMs === null ? 0 : this.lastBellAtMs + this.minIntervalMs;
    const targetAt = Math.max(earliest, cooldownAt);
    const waitMs = Math.max(0, targetAt - nowMs);
    if (waitMs === 0) {
      if (this.flushTimer !== undefined) {
        this.clearTimer(this.flushTimer);
        this.flushTimer = undefined;
        this.scheduledAtMs = null;
      }
      void this.flush(nowMs);
      return;
    }
    if (this.flushTimer !== undefined && this.scheduledAtMs !== null && this.scheduledAtMs <= targetAt) {
      return;
    }
    if (this.flushTimer !== undefined) {
      this.clearTimer(this.flushTimer);
    }
    this.scheduledAtMs = targetAt;
    this.flushTimer = this.setTimer(() => {
      this.flushTimer = undefined;
      this.scheduledAtMs = null;
      void this.flush(Math.max(this.now(), targetAt));
    }, waitMs);
  }

  private async flush(nowMs: number): Promise<void> {
    if (this.stopped || this.probeInFlight) return;
    const ready: string[] = [];
    for (const [id, dueAt] of this.pendingDueAt) {
      if (this.deferredKeys.has(id)) continue;
      if (dueAt <= nowMs) {
        this.pendingDueAt.delete(id);
        if (this.activeIds.has(id)) ready.push(id);
      }
    }
    if (ready.length === 0) {
      this.scheduleFlush(this.now());
      return;
    }
    this.probeInFlight = true;
    let active = false;
    try {
      active = await this.isWindowActive().catch(() => false);
    } finally {
      this.probeInFlight = false;
    }
    if (this.stopped) return;
    // Also absorb any additional items that became ready while the probe ran so a
    // burst never fires a second BEL right behind the first.
    const postNow = Math.max(nowMs, this.now());
    const stillActive = ready.some((id) => this.activeIds.has(id));
    let moreReadyActive = false;
    for (const [id, dueAt] of this.pendingDueAt) {
      if (this.deferredKeys.has(id)) continue;
      if (dueAt <= postNow) {
        this.pendingDueAt.delete(id);
        if (this.activeIds.has(id)) moreReadyActive = true;
      }
    }
    if (!active && (stillActive || moreReadyActive)) {
      this.beforeBell?.();
      this.writeBell();
      this.lastBellAtMs = postNow;
    }
    this.scheduleFlush(postNow);
  }
}

// ---------------------------------------------------------------------------
// Dismissal execution (daemon API + local fallback)
// ---------------------------------------------------------------------------

export interface DismissRequest {
  kind: "daemon_notification" | "daemon_decision" | "local";
  body?: Record<string, unknown>;
}

/** Decide how dismissing `item` should be executed. */
export function buildDismissRequest(item: AttentionItem): DismissRequest {
  if (item.kind === "decision" && item.decisionCard && !item.decisionCard.suspended) {
    return {
      kind: "daemon_decision",
      body: {
        action: "respond-decision",
        session_id: item.sessionId,
        decision_id: item.decisionCard.decision_id,
        kind: "dismiss",
      },
    };
  }
  if (item.daemonDismissible && item.dismissalTarget !== undefined && item.dismissalTarget !== null) {
    return {
      kind: "daemon_notification",
      body: {
        action: "dismiss-notification",
        session_id: item.sessionId,
        target: item.dismissalTarget,
      },
    };
  }
  return { kind: "local" };
}

export interface DismissDeps {
  postAction: (body: Record<string, unknown>) => Promise<unknown>;
  localStore: Pick<LocalDismissalStore, "dismiss">;
  activityTracker?: Pick<ActivityReadTracker, "markCompletionDismissed" | "syncRead"> &
    Partial<
      Pick<
        ActivityReadTracker,
        "liveWorkCompleteForSession" | "beginWorkCompleteDismiss" | "finishWorkCompleteDismiss"
      >
    >;
  now?: () => number;
}

export interface DismissOutcome {
  ok: boolean;
  via: "daemon" | "local" | "error";
  message: string;
}

function isActivityCompletionItem(item: AttentionItem): boolean {
  return (
    (item.kind === "question" || item.kind === "important") &&
    item.completionOrdinal != null &&
    item.dismissalTarget == null
  );
}

/**
 * Whether an error from `POST /api/v1/actions` `dismiss-notification` for
 * `work_complete` means the episode is already stale/cleared on the daemon
 * (HTTP 409 `"notification is no longer current"`, `go/internal/daemon/daemon_actions.go:124-135`).
 */
export function isStaleWorkCompleteError(err: unknown): boolean {
  if (err && typeof err === "object" && "status" in err && (err as { status?: unknown }).status === 409) {
    return true;
  }
  const msg = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  return /\bno longer current\b/i.test(msg);
}

/**
 * Build the exact daemon dismissal body for a live `work_complete` notice
 * (`POST /api/v1/actions`, `go/internal/server/server_actions.go:227-244`,
 * `go/internal/core/attention.go:169-192`, `go/internal/daemon/daemon_actions.go:122-137`).
 */
export function buildWorkCompleteDismissBody(sessionId: string, episodeId: string): Record<string, unknown> {
  return {
    action: "dismiss-notification",
    session_id: sessionId,
    target: { work_complete: { episode_id: episodeId } },
  };
}

function workCompleteEpisodeFromTarget(target: unknown): string | undefined {
  if (!isPlainObject(target)) return undefined;
  const wc = target.work_complete;
  if (!isPlainObject(wc)) return undefined;
  return typeof wc.episode_id === "string" && wc.episode_id.length > 0 ? wc.episode_id : undefined;
}

export async function executeDismissItem(item: AttentionItem, deps: DismissDeps): Promise<DismissOutcome> {
  if (isActivityCompletionItem(item) && deps.activityTracker) {
    const companionEpisode =
      item.companionWorkCompleteEpisodeId ?? deps.activityTracker.liveWorkCompleteForSession?.(item.sessionId)?.episodeId;
    deps.activityTracker.markCompletionDismissed(item.sessionId, item.completionOrdinal!, item.activitySeq);
    const shouldSendCompanion =
      companionEpisode != null &&
      (deps.activityTracker.beginWorkCompleteDismiss
        ? deps.activityTracker.beginWorkCompleteDismiss(item.sessionId, companionEpisode)
        : true);
    if (companionEpisode && shouldSendCompanion) {
      try {
        await deps.postAction(buildWorkCompleteDismissBody(item.sessionId, companionEpisode));
        deps.activityTracker.finishWorkCompleteDismiss?.(item.sessionId, companionEpisode, "ok");
      } catch (err) {
        const outcome = isStaleWorkCompleteError(err) ? "stale" : "failed";
        deps.activityTracker.finishWorkCompleteDismiss?.(item.sessionId, companionEpisode, outcome);
        // Tolerate stale/failed companion work_complete so completion dismissal still completes;
        // on non-409 failure the orphan row reappears for retry once the failure is known.
        attentionDebug(
          "companion work_complete dismiss %s for %s (%s): %s",
          outcome,
          item.sessionId,
          companionEpisode,
          err instanceof Error ? err.message : String(err),
        );
      }
    }
    const sync = await deps.activityTracker.syncRead({ userTriggered: true });
    if (sync.synced) {
      return { ok: true, via: "daemon", message: cleanLine(`dismissed ${item.who}'s ${item.tag}`) };
    }
    if (sync.error) {
      return {
        ok: true,
        via: "local",
        message: cleanLine(`hid ${item.who}'s ${item.tag} locally (daemon sync failed: ${sync.error})`),
      };
    }
    return {
      ok: true,
      via: "local",
      message: cleanLine(`dismissed ${item.who}'s ${item.tag} locally (earlier unread activity still open)`),
    };
  }
  const req = buildDismissRequest(item);
  const now = deps.now?.() ?? Date.now();
  if (req.kind === "local") {
    deps.localStore.dismiss(item.id, now);
    const note =
      item.kind === "form"
        ? `hid ${item.who}'s form alert locally (/attention show restores it; /answer answers it)`
        : item.kind === "review_checkin"
          ? `hid ${item.who}'s review check-in locally (/attention show restores it)`
          : `dismissed ${item.who}'s ${item.tag} locally (/attention show restores it)`;
    return { ok: true, via: "local", message: cleanLine(note) };
  }
  const wcEpisode = item.kind === "work_complete" ? workCompleteEpisodeFromTarget(item.dismissalTarget) : undefined;
  if (wcEpisode && deps.activityTracker?.beginWorkCompleteDismiss) {
    if (!deps.activityTracker.beginWorkCompleteDismiss(item.sessionId, wcEpisode)) {
      return { ok: true, via: "daemon", message: cleanLine(`dismissed ${item.who}'s ${item.tag}`) };
    }
  }
  try {
    await deps.postAction(req.body!);
    if (wcEpisode) deps.activityTracker?.finishWorkCompleteDismiss?.(item.sessionId, wcEpisode, "ok");
    return { ok: true, via: "daemon", message: cleanLine(`dismissed ${item.who}'s ${item.tag}`) };
  } catch (e) {
    if (wcEpisode) {
      if (isStaleWorkCompleteError(e)) {
        deps.activityTracker?.finishWorkCompleteDismiss?.(item.sessionId, wcEpisode, "stale");
        return { ok: true, via: "daemon", message: cleanLine(`dismissed ${item.who}'s ${item.tag}`) };
      }
      deps.activityTracker?.finishWorkCompleteDismiss?.(item.sessionId, wcEpisode, "failed");
    }
    return { ok: false, via: "error", message: cleanLine(`could not dismiss ${item.who}: ${(e as Error).message}`) };
  }
}

export interface DismissAllOutcome {
  cleared: number;
  failed: number;
  skippedBlocking: number;
  firstError?: string;
  message: string;
}

export async function executeDismissAll(items: readonly AttentionItem[], deps: DismissDeps): Promise<DismissAllOutcome> {
  const eligible = items.filter((i) => i.dismissAllEligible);
  const skippedBlocking = items.length - eligible.length;
  if (!eligible.length) {
    const msg =
      skippedBlocking > 0
        ? `${skippedBlocking} open form${skippedBlocking === 1 ? "" : "s"}/gate${skippedBlocking === 1 ? "" : "s"} left (click or /answer)`
        : "no notifications to dismiss";
    return { cleared: 0, failed: 0, skippedBlocking, message: msg };
  }
  let cleared = 0;
  let failed = 0;
  let firstError: string | undefined;
  const completions: AttentionItem[] = [];
  const others: AttentionItem[] = [];
  for (const item of eligible) {
    if (isActivityCompletionItem(item) && deps.activityTracker) completions.push(item);
    else others.push(item);
  }
  if (completions.length > 0 && deps.activityTracker) {
    const companionsToSend: Array<{ sessionId: string; episodeId: string }> = [];
    const claimedLocal = new Set<string>();
    // Mark all completions dismissed and claim companion work_complete episodes
    // synchronously before any await so no intermediate redraw flashes orphans.
    for (const item of completions) {
      deps.activityTracker.markCompletionDismissed(item.sessionId, item.completionOrdinal!, item.activitySeq);
      const companionEpisode =
        item.companionWorkCompleteEpisodeId ?? deps.activityTracker.liveWorkCompleteForSession?.(item.sessionId)?.episodeId;
      if (!companionEpisode) continue;
      const key = `${item.sessionId}:${companionEpisode}`;
      if (claimedLocal.has(key)) continue;
      claimedLocal.add(key);
      const claimed = deps.activityTracker.beginWorkCompleteDismiss
        ? deps.activityTracker.beginWorkCompleteDismiss(item.sessionId, companionEpisode)
        : true;
      if (claimed) companionsToSend.push({ sessionId: item.sessionId, episodeId: companionEpisode });
    }
    for (const companion of companionsToSend) {
      try {
        await deps.postAction(buildWorkCompleteDismissBody(companion.sessionId, companion.episodeId));
        deps.activityTracker.finishWorkCompleteDismiss?.(companion.sessionId, companion.episodeId, "ok");
      } catch (err) {
        const outcome = isStaleWorkCompleteError(err) ? "stale" : "failed";
        deps.activityTracker.finishWorkCompleteDismiss?.(companion.sessionId, companion.episodeId, outcome);
        attentionDebug(
          "companion work_complete dismiss %s for %s (%s): %s",
          outcome,
          companion.sessionId,
          companion.episodeId,
          err instanceof Error ? err.message : String(err),
        );
      }
    }
    // Dismiss-all (scoped or unscoped) always uses the ordinary covered-prefix
    // rule so open forms, review gates, live failures, and unseen entries are
    // never marked read as collateral damage.
    await deps.activityTracker.syncRead({ userTriggered: true });
    cleared += completions.length;
  }
  for (const item of others) {
    const res = await executeDismissItem(item, deps);
    if (res.ok) cleared += 1;
    else {
      failed += 1;
      if (!firstError) firstError = res.message;
    }
  }
  const parts: string[] = [];
  if (cleared > 0) parts.push(`dismissed ${cleared}`);
  if (failed > 0) parts.push(`${failed} failed${firstError ? ` (${firstError})` : ""}`);
  if (skippedBlocking > 0) {
    parts.push(`${skippedBlocking} open form${skippedBlocking === 1 ? "" : "s"}/gate${skippedBlocking === 1 ? "" : "s"} left`);
  }
  return { cleared, failed, skippedBlocking, firstError, message: cleanLine(parts.join(" · ")) };
}

// ---------------------------------------------------------------------------
// Strip rendering and mouse hit-testing
// ---------------------------------------------------------------------------

export const MAX_ATTENTION_ROWS = 4;

export interface AttentionHit {
  /** 0-based row relative to the start of the strip (or screen row after projection). */
  y: number;
  startX: number;
  endX: number;
  action: "primary" | "dismiss" | "dismiss_all" | "show_hidden";
  item?: AttentionItem;
  /** Snapshot of dismiss-all-eligible items drawn on this frame (for `action === "dismiss_all"`). */
  dismissAllItems?: readonly AttentionItem[];
}

export interface RenderedAttentionStrip {
  lines: string[];
  hits: AttentionHit[];
  visibleCount: number;
  hiddenCount: number;
}

/** Compact age text for an attention item (`now`, `12s`, `3m`, `2h`, `4d`, or `""`). */
export function formatAttentionAge(timestampMs: number, nowMs: number): string {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return "";
  const elapsedSec = Math.max(0, Math.floor((nowMs - timestampMs) / 1000));
  if (elapsedSec < 5) return "now";
  if (elapsedSec < 60) return `${elapsedSec}s`;
  const minutes = Math.floor(elapsedSec / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  return `${days}d`;
}

export interface RenderAttentionStripOptions {
  width: number;
  maxRows?: number;
  now?: number;
  /** Screen Y offset of the strip's row 0 (0 for relative widget coordinates). */
  screenYOffset?: number;
  /** Number of still-active items currently hidden locally (shows a dim recovery hint). */
  locallyHiddenCount?: number;
  theme?: HeaderTheme;
  measure?: MeasureFn;
  truncate?: TruncateFn;
}

/**
 * Render the compact persistent attention strip:
 * - One line per item: `<glyph> <who> · <tag>: <first line>  <age>  [×]`
 *   (real questions/decisions also show `[answer]` / `[decide]` before `[×]`).
 * - Capped to `maxRows` (default 4). Overflow folds into `+N more  [× all]`.
 * - When locally hidden pending items exist (`locallyHiddenCount > 0`), always
 *   keeps a dim clickable `N hidden: /attention show` line visible so hidden
 *   forms/gates are never lost.
 * - Produces exact column hitboxes for `primary` (click row), `dismiss` (`[×]`),
 *   `dismiss_all` (`[× all]`, bound to the eligible items drawn on this frame),
 *   and `show_hidden` (`N hidden: /attention show`).
 */
export function renderAttentionStrip(
  items: readonly AttentionItem[],
  opts: RenderAttentionStripOptions,
): RenderedAttentionStrip {
  const width = Math.max(1, Math.trunc(opts.width));
  const maxRows = Math.max(0, Math.trunc(opts.maxRows ?? MAX_ATTENTION_ROWS));
  const locallyHidden = Math.max(0, Math.trunc(opts.locallyHiddenCount ?? 0));
  const theme = opts.theme ?? PLAIN_THEME;
  const measure = opts.measure ?? displayWidth;
  const truncate = opts.truncate ?? truncatePlain;
  const yOff = opts.screenYOffset ?? 0;

  if (maxRows === 0 || (!items.length && locallyHidden === 0)) {
    return { lines: [], hits: [], visibleCount: 0, hiddenCount: items.length };
  }
  if (!items.length && locallyHidden > 0) {
    const label = truncate(`  ${locallyHidden} hidden: /attention show`, width);
    return {
      lines: [theme.fg("dim", label)],
      hits: [{ y: yOff, startX: 0, endX: width, action: "show_hidden" }],
      visibleCount: 0,
      hiddenCount: 0,
    };
  }
  const now = opts.now ?? Date.now();

  const dismissAllItems = items.filter((i) => i.dismissAllEligible);
  const dismissAllCount = dismissAllItems.length;
  let visibleCount: number;
  let showSummaryRow = false;

  if (items.length > maxRows) {
    if (maxRows === 1) {
      visibleCount = 1;
      showSummaryRow = false;
    } else {
      visibleCount = maxRows - 1;
      showSummaryRow = true;
    }
  } else if (locallyHidden > 0 && maxRows >= 2) {
    // Always reserve 1 row for the `N hidden: /attention show` recovery indicator.
    visibleCount = Math.min(items.length, maxRows - 1);
    showSummaryRow = true;
  } else {
    visibleCount = items.length;
    if (dismissAllCount >= 2 && items.length + 1 <= maxRows) {
      showSummaryRow = true;
    }
  }

  const shown = items.slice(0, visibleCount);
  const hiddenCount = items.length - shown.length;
  const lines: string[] = [];
  const hits: AttentionHit[] = [];

  for (let i = 0; i < shown.length; i++) {
    const item = shown[i];
    const rowY = yOff + lines.length;
    const safeWho = cleanName(item.who) || "session";
    const safeTag = cleanName(item.tag) || "notice";
    const safeText = cleanLine(item.text).trim();
    const age = formatAttentionAge(item.timestampMs, now);
    const overflowBadge = hiddenCount > 0 && !showSummaryRow ? ` +${hiddenCount}` : "";

    const dismissLabel = "[×]";
    const dismissW = measure(dismissLabel);
    const primaryActionLabel = item.opensDialog ? (item.kind === "form" ? "[answer]" : "[decide]") : "";
    const agePart = age ? ` ${age}` : "";

    // Build right-side controls, dropping optional parts on narrow terminals so
    // `[×]` stays visible and its hit columns always match the rendered line.
    let showActionTag = Boolean(primaryActionLabel) && width >= 46;
    let showAge = Boolean(agePart) && width >= 30;
    let showOverflow = Boolean(overflowBadge) && width >= 24;
    const computeRightPlain = () =>
      `${showOverflow ? overflowBadge : ""}${showAge ? agePart : ""}${showActionTag ? ` ${primaryActionLabel}` : ""} ${dismissLabel}`;
    let rightPlain = computeRightPlain();
    let rightW = measure(rightPlain);
    if (width < rightW + 6 && showActionTag) {
      showActionTag = false;
      rightPlain = computeRightPlain();
      rightW = measure(rightPlain);
    }
    if (width < rightW + 6 && showAge) {
      showAge = false;
      rightPlain = computeRightPlain();
      rightW = measure(rightPlain);
    }
    if (width < rightW + 6 && showOverflow) {
      showOverflow = false;
      rightPlain = computeRightPlain();
      rightW = measure(rightPlain);
    }

    if (width < rightW + 5) {
      // Ultra-narrow terminal: just render truncated text, whole row is primary/dismiss.
      const fallback = truncate(`${item.glyph} ${safeWho}`, width);
      lines.push(theme.fg(item.tone, fallback));
      hits.push({ y: rowY, startX: 0, endX: width, action: item.opensDialog ? "primary" : "dismiss", item });
      continue;
    }

    const leftBudget = Math.max(4, width - rightW - 1);
    const prefix = `${item.glyph} ${safeWho} · ${safeTag}: `;
    const prefixW = measure(prefix);

    let leftStyled: string;
    let leftW: number;
    if (prefixW >= leftBudget) {
      const cut = truncate(`${item.glyph} ${safeWho} · ${safeTag}`, leftBudget);
      leftW = measure(cut);
      leftStyled = theme.fg(item.tone, cut);
    } else {
      const textBudget = Math.max(1, leftBudget - prefixW);
      const cutText = truncate(safeText, textBudget);
      leftW = prefixW + measure(cutText);
      leftStyled = theme.fg(item.tone, `${item.glyph} ${safeWho}`) + theme.fg("dim", ` · ${safeTag}: `) + cutText;
    }

    const gap = Math.max(1, width - leftW - rightW);
    const dismissStartX = width - dismissW;
    const rightStyled =
      (showOverflow ? theme.fg("dim", overflowBadge) : "") +
      (showAge ? theme.fg("dim", agePart) : "") +
      (showActionTag ? ` ${theme.fg("accent", primaryActionLabel)}` : "") +
      ` ${theme.fg("dim", dismissLabel)}`;

    lines.push(`${leftStyled}${" ".repeat(gap)}${rightStyled}`);

    // Primary hit covers everything left of `[×]`, dismiss hit covers `[×]`.
    if (dismissStartX > 0) {
      hits.push({
        y: rowY,
        startX: 0,
        endX: dismissStartX,
        action: item.opensDialog ? "primary" : "dismiss",
        item,
      });
    }
    hits.push({
      y: rowY,
      startX: dismissStartX,
      endX: width,
      action: "dismiss",
      item,
    });
  }

  if (showSummaryRow) {
    const rowY = yOff + lines.length;
    const moreLabel = hiddenCount > 0 ? `+${hiddenCount} more` : "";
    const hiddenLabel = locallyHidden > 0 ? `${locallyHidden} hidden: /attention show` : "";
    const hint = !hiddenLabel && width >= 54 ? "alt+n dismiss · alt+shift+n all" : "";
    const allLabel = dismissAllCount > 0 ? "[× all]" : "";
    const allW = allLabel ? measure(allLabel) : 0;

    const leftText = [moreLabel, hiddenLabel, hint].filter(Boolean).join(" · ");
    const leftBudget = Math.max(0, width - allW - (allLabel ? 3 : 2));
    const cutLeft = leftText ? truncate(leftText, leftBudget) : "";
    const leftPart = cutLeft ? `  ${cutLeft}` : "  ";
    const leftW = measure(leftPart);

    if (allLabel && leftW + 1 + allW <= width) {
      const gap = width - leftW - allW;
      lines.push(`${theme.fg("dim", leftPart)}${" ".repeat(gap)}${theme.fg("dim", allLabel)}`);
      if (locallyHidden > 0 && leftW > 2) {
        hits.push({
          y: rowY,
          startX: 0,
          endX: Math.min(width - allW, leftW),
          action: "show_hidden",
        });
      }
      hits.push({
        y: rowY,
        startX: width - allW,
        endX: width,
        action: "dismiss_all",
        dismissAllItems,
      });
    } else {
      lines.push(theme.fg("dim", truncate(leftPart, width)));
      if (locallyHidden > 0) {
        hits.push({
          y: rowY,
          startX: 0,
          endX: width,
          action: "show_hidden",
        });
      }
    }
  }

  return { lines, hits, visibleCount: shown.length, hiddenCount };
}

/** Hit-test screen/widget coordinates `(x, y)` against rendered attention strip hitboxes. */
export function findAttentionHitAtPoint(hits: readonly AttentionHit[], x: number, y: number): AttentionHit | undefined {
  for (const hit of hits) {
    if (hit.y === y && x >= hit.startX && x < hit.endX) return hit;
  }
  return undefined;
}

/**
 * Compute how many rows the aboard-subagent header may claim in `showThread`
 * without starving the attention strip to 0 rows on short terminals or with
 * multi-line editor input.
 */
export function computeThreadSubagentBudget(opts: {
  rows: number;
  inputRows: number;
  hasAttentionItems: boolean;
  maxSubagentCap: number;
}): number {
  const rows = Math.max(0, Math.trunc(opts.rows));
  const inputRows = Math.max(0, Math.trunc(opts.inputRows));
  // Reserve 1 strip row (+ 1 separator row when space allows) whenever items exist.
  const attentionReserve = opts.hasAttentionItems ? 2 : 0;
  const subBudget = Math.max(0, rows - 4 - inputRows - 4 - attentionReserve);
  return Math.min(Math.max(0, Math.trunc(opts.maxSubagentCap)), subBudget);
}

/**
 * Compute the maximum number of rows `renderAttentionStrip` may use inside
 * `showThread` after `headerLines` are measured. Never returns 0 while
 * `hasAttentionItems` is true and at least 1 conversation line + 1 strip line
 * fit in the viewport.
 */
export function computeThreadAttentionMaxRows(opts: {
  rows: number;
  topRows: number;
  inputRows: number;
  hasAttentionItems: boolean;
  maxAttentionCap?: number;
}): number {
  if (!opts.hasAttentionItems) return 0;
  const cap = Math.max(1, Math.trunc(opts.maxAttentionCap ?? MAX_ATTENTION_ROWS));
  const avail = Math.max(0, Math.trunc(opts.rows) - Math.trunc(opts.topRows) - Math.trunc(opts.inputRows) - 2);
  if (avail <= 1) return 0;
  // Prefer keeping at least 4 conversation lines, but guarantee >= 1 strip row whenever avail >= 2.
  const comfortable = Math.max(1, avail - 4);
  return Math.min(cap, comfortable, avail - 1);
}

// ---------------------------------------------------------------------------
// Notification-message fetch retry backoff
// ---------------------------------------------------------------------------

export interface NoticeFetchBackoffOptions {
  /** Initial retry delay in ms after the first miss (default 2 000 ms). */
  baseMs?: number;
  /** Maximum retry delay ceiling in ms (default 60 000 ms). */
  maxDelayMs?: number;
  /** Maximum total attempts per key before giving up and keeping preview fallback (default 8). */
  maxAttempts?: number;
}

interface NoticeBackoffEntry {
  attempts: number;
  nextRetryAt: number;
  stopped: boolean;
}

export const DEFAULT_NOTICE_BACKOFF_BASE_MS = 2_000;
export const DEFAULT_NOTICE_BACKOFF_MAX_MS = 60_000;
export const DEFAULT_NOTICE_BACKOFF_MAX_ATTEMPTS = 8;

/**
 * Bounded exponential backoff for `GET /sessions/{id}/notification-message`
 * fetches shared by `noticeText` and `stackEntryNoticeText`.
 *
 * - Schedule: 2 s, 4 s, 8 s, 16 s, 32 s, capped at 60 s (`<= 5` requests in
 *   the first minute), stopping permanently after `maxAttempts` (default 8) so
 *   a never-found or deleted message keeps its `row.preview` fallback without
 *   polling forever.
 * - Permanent failures (e.g. HTTP 404) stop immediately after 1 attempt.
 * - Resets automatically when a session's active notification entry key changes
 *   (`syncSessionKey`) or its card clears (`clearSession`).
 */
export class NoticeFetchBackoff {
  private readonly baseMs: number;
  private readonly maxDelayMs: number;
  private readonly maxAttempts: number;
  private readonly entries = new Map<string, NoticeBackoffEntry>();
  private readonly sessionActiveKey = new Map<string, string>();

  constructor(opts: NoticeFetchBackoffOptions = {}) {
    this.baseMs = Math.max(1, Math.trunc(opts.baseMs ?? DEFAULT_NOTICE_BACKOFF_BASE_MS));
    this.maxDelayMs = Math.max(this.baseMs, Math.trunc(opts.maxDelayMs ?? DEFAULT_NOTICE_BACKOFF_MAX_MS));
    this.maxAttempts = Math.max(1, Math.trunc(opts.maxAttempts ?? DEFAULT_NOTICE_BACKOFF_MAX_ATTEMPTS));
  }

  /**
   * Associate `sessionId` with its current entry `key`. If the session moved to
   * a different entry, drop the old key's backoff state so memory stays bounded
   * and returning to an entry later starts fresh.
   */
  syncSessionKey(sessionId: string, key: string): void {
    const prev = this.sessionActiveKey.get(sessionId);
    if (prev !== undefined && prev !== key) {
      this.entries.delete(prev);
    }
    this.sessionActiveKey.set(sessionId, key);
  }

  /** Clear backoff state for a session whose notification card vanished. */
  clearSession(sessionId: string): void {
    const prev = this.sessionActiveKey.get(sessionId);
    if (prev !== undefined) {
      this.entries.delete(prev);
      this.sessionActiveKey.delete(sessionId);
    }
  }

  /** Whether a fetch for `key` may start at `nowMs`. */
  canAttempt(key: string, nowMs = Date.now()): boolean {
    const state = this.entries.get(key);
    if (!state) return true;
    if (state.stopped) return false;
    return nowMs >= state.nextRetryAt;
  }

  /** Record a successful non-empty text fetch and clear backoff state for `key`. */
  recordSuccess(key: string): void {
    this.entries.delete(key);
  }

  /**
   * Record an empty (`{ text: null }`) or failed fetch. Pass `{ permanent: true }`
   * for HTTP 404 to stop retrying immediately. Returns the scheduled delay in ms,
   * or `null` once retries have stopped permanently.
   */
  recordMiss(key: string, nowMs = Date.now(), opts: { permanent?: boolean } = {}): number | null {
    const prev = this.entries.get(key);
    const attempts = (prev?.attempts ?? 0) + 1;
    if (opts.permanent || attempts >= this.maxAttempts) {
      this.entries.set(key, { attempts, nextRetryAt: Number.POSITIVE_INFINITY, stopped: true });
      return null;
    }
    const delayMs = Math.min(this.maxDelayMs, this.baseMs * 2 ** (attempts - 1));
    this.entries.set(key, { attempts, nextRetryAt: nowMs + delayMs, stopped: false });
    return delayMs;
  }

  /** Clear all tracked state (e.g. on extension shutdown). */
  clear(): void {
    this.entries.clear();
    this.sessionActiveKey.clear();
  }
}

// ---------------------------------------------------------------------------
// v3.13.0 Activity feed parser, covered-prefix read tracker, completion
// assessment classifier, alert keys, and completion toast gate
// ---------------------------------------------------------------------------

/** Parse `activity_feed` from a v3.13.0 SSE `snapshot` or `delta` frame. */
export function parseActivityFeed(raw: unknown): ActivityFeedWire | null {
  if (!isPlainObject(raw)) return null;
  if (typeof raw.incarnation !== "string" || !raw.incarnation) return null;
  const revision = typeof raw.revision === "number" && Number.isFinite(raw.revision) && raw.revision >= 0 ? raw.revision : 0;
  const readThroughSeq =
    typeof raw.read_through_seq === "number" && Number.isFinite(raw.read_through_seq) && raw.read_through_seq >= 0
      ? raw.read_through_seq
      : 0;
  const highWaterSeq =
    typeof raw.high_water_seq === "number" && Number.isFinite(raw.high_water_seq) && raw.high_water_seq >= 0
      ? raw.high_water_seq
      : 0;
  const entries: ActivityFeedEntryWire[] = [];
  if (Array.isArray(raw.entries)) {
    for (const item of raw.entries) {
      if (!isPlainObject(item)) continue;
      if (typeof item.seq !== "number" || !Number.isFinite(item.seq) || item.seq < 0) continue;
      if (typeof item.kind !== "string" || !item.kind) continue;
      if (typeof item.session_id !== "string") continue;
      let completion: NotificationStackEntryWire | undefined;
      if (isPlainObject(item.completion) && typeof item.completion.completed_ordinal === "number" && Number.isFinite(item.completion.completed_ordinal)) {
        completion = {
          completed_ordinal: item.completion.completed_ordinal,
          ...(typeof item.completion.completed_at_ms === "number" && Number.isFinite(item.completion.completed_at_ms)
            ? { completed_at_ms: item.completion.completed_at_ms }
            : {}),
          ...(typeof item.completion.kind === "string" ? { kind: item.completion.kind } : {}),
          message:
            typeof item.completion.message === "string"
              ? item.completion.message
              : isPlainObject(item.completion.message) && typeof item.completion.message.found === "string"
                ? { found: item.completion.message.found }
                : "none",
        };
      }
      entries.push({
        seq: item.seq,
        kind: item.kind,
        session_id: item.session_id,
        created_at_ms: typeof item.created_at_ms === "number" && Number.isFinite(item.created_at_ms) ? item.created_at_ms : 0,
        ...(item.historical === true ? { historical: true } : {}),
        ...(item.review_checkin === true ? { review_checkin: true } : {}),
        ...(typeof item.launch_workspace_id === "string" ? { launch_workspace_id: item.launch_workspace_id } : {}),
        ...(typeof item.launch_id === "string" ? { launch_id: item.launch_id } : {}),
        ...(typeof item.headline === "string" ? { headline: item.headline } : {}),
        ...(typeof item.decision_id === "string" ? { decision_id: item.decision_id } : {}),
        ...(completion ? { completion } : {}),
        ...(typeof item.holder === "string" ? { holder: item.holder } : {}),
        ...(typeof item.request_id === "string" ? { request_id: item.request_id } : {}),
        ...(typeof item.native === "boolean" ? { native: item.native } : {}),
        ...(typeof item.form_message === "string" ? { form_message: item.form_message } : {}),
        ...(typeof item.episode_id === "string" ? { episode_id: item.episode_id } : {}),
        ...(typeof item.failure_gen === "number" && Number.isFinite(item.failure_gen) ? { failure_gen: item.failure_gen } : {}),
        ...(typeof item.failure_attention === "string" ? { failure_attention: item.failure_attention } : {}),
      });
    }
  }
  entries.sort((a, b) => a.seq - b.seq);
  return {
    incarnation: raw.incarnation,
    revision,
    read_through_seq: readThroughSeq,
    high_water_seq: highWaterSeq,
    entries,
  };
}

/**
 * Authoritative v3.13.0 question-vs-notice rule from `GET /api/v1/sessions/{id}`
 * (`assessment`: `core.Summary` at `go/internal/core/assessment.go:436-443`).
 */
export function classifyCompletionFromAssessment(
  assessment: SessionAssessmentSummaryWire | null | undefined,
): CompletionClassification {
  if (!assessment) return "important";
  if (assessment.action === "await_input" || assessment.reason === "explicit_handoff_or_cancellation") {
    return "question";
  }
  return "important";
}

export interface SessionDetailAssessmentWire {
  assessment?: SessionAssessmentSummaryWire | null;
}

export interface CompletionClassifierOptions {
  /** Fetch `GET /api/v1/sessions/{id}` for a session with an unread completion. */
  fetchSession: (sessionId: string, signal: AbortSignal) => Promise<SessionDetailAssessmentWire | null | undefined>;
  /** Called once a pending completion finishes classifying (resolved, failed, or timed out). */
  onResolved?: (sessionId: string, completedOrdinal: number, classification: CompletionClassification) => void;
  /** Called if a pending fetch is aborted/dropped (e.g. session resumed running or was removed). */
  onAborted?: (sessionId: string, completedOrdinal: number) => void;
  /** Maximum concurrent `GET /api/v1/sessions/{id}` fetches (default 3). */
  maxConcurrency?: number;
  /** Per-fetch timeout in ms before falling back to `"important"` (default 2500 ms). */
  timeoutMs?: number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
}

interface ClassifierEntry {
  ordinal: number;
  status: "pending" | "settled";
  classification: CompletionClassification;
  token: number;
  controller?: AbortController;
}

export const DEFAULT_ASSESSMENT_CONCURRENCY = 3;
export const DEFAULT_ASSESSMENT_TIMEOUT_MS = 2_500;
const MAX_CLASSIFIER_TRACKED_SESSIONS = 1_000;

/**
 * Lazily classifies v3.13.0 unread turn completions via `GET /api/v1/sessions/{id}`
 * (`assessment`), bounded in concurrency and per-fetch timeout, with no polling loop.
 *
 * - Never blocks rendering: returns `"important"` until the fetch resolves.
 * - Fetches at most once per `(sessionId, newestUnreadCompletedOrdinal)`.
 * - Under `rootSessionId` (`MJ_PI_ROOT`), classifies only the root and its sub-agents.
 * - Drops cached/in-flight state when a session starts working/running, gets a
 *   newer completion ordinal, loses its unread completion, is removed, or resets.
 * - On fetch error or timeout: caches `"important"` (logged quietly via
 *   `NODE_DEBUG=pi-mj`) and does not retry until the entry changes.
 */
export class CompletionClassifier {
  private readonly fetchSession: CompletionClassifierOptions["fetchSession"];
  private readonly onResolved?: CompletionClassifierOptions["onResolved"];
  private readonly onAborted?: CompletionClassifierOptions["onAborted"];
  private readonly maxConcurrency: number;
  private readonly timeoutMs: number;
  private readonly setTimer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimer: (handle: ReturnType<typeof setTimeout>) => void;
  private readonly states = new Map<string, ClassifierEntry>();
  private readonly queue: Array<{ sessionId: string; ordinal: number; token: number }> = [];
  private readonly inFlight = new Set<number>();
  private nextToken = 0;
  private stopped = false;
  private boundWarned = false;

  constructor(opts: CompletionClassifierOptions) {
    this.fetchSession = opts.fetchSession;
    this.onResolved = opts.onResolved;
    this.onAborted = opts.onAborted;
    this.maxConcurrency = Math.max(1, Math.trunc(opts.maxConcurrency ?? DEFAULT_ASSESSMENT_CONCURRENCY));
    this.timeoutMs = Math.max(1, Math.trunc(opts.timeoutMs ?? DEFAULT_ASSESSMENT_TIMEOUT_MS));
    this.setTimer =
      opts.setTimer ??
      ((fn, ms) => {
        const t = setTimeout(fn, ms);
        t.unref?.();
        return t;
      });
    this.clearTimer = opts.clearTimer ?? ((h) => clearTimeout(h));
  }

  /** Current classification for `(sessionId, completedOrdinal)` (defaults to `"important"`). */
  classify(sessionId: string, completedOrdinal: number): CompletionClassification {
    const state = this.states.get(sessionId);
    if (state && state.ordinal === completedOrdinal && state.status === "settled") {
      return state.classification;
    }
    return "important";
  }

  /** Whether a classification fetch for `(sessionId, completedOrdinal)` is queued or in flight. */
  isPending(sessionId: string, completedOrdinal: number): boolean {
    const state = this.states.get(sessionId);
    return Boolean(state && state.ordinal === completedOrdinal && state.status === "pending");
  }

  /** Drop cached and in-flight state for a single session. */
  dropSession(sessionId: string): void {
    const prev = this.states.get(sessionId);
    if (!prev) return;
    this.states.delete(sessionId);
    prev.controller?.abort();
    if (prev.status === "pending" && !this.stopped) {
      this.onAborted?.(sessionId, prev.ordinal);
    }
  }

  /**
   * Synchronize tracked sessions with the latest SSE rows. Starts at most one
   * fetch per `(sessionId, newestUnreadCompletedOrdinal)` for unmuted, in-scope
   * sessions that are not currently working/running.
   */
  observeRows(
    rows: Iterable<AttentionSessionRow>,
    opts?: {
      rootSessionId?: string;
      knownIgnored?: ReadonlySet<string>;
      isReadOnDaemon?: (sessionId: string, completedOrdinal: number) => boolean;
    },
  ): void {
    if (this.stopped) return;
    const allRows = Array.isArray(rows) ? rows : [...rows];
    const root = (opts?.rootSessionId ?? "").trim();
    const scoped = root
      ? collectScopedSessionIds(new Map(allRows.map((r) => [r.id, r])), root)
      : null;

    const seen = new Set<string>();
    for (const row of allRows) {
      if (scoped && !scoped.has(row.id)) {
        this.dropSession(row.id);
        continue;
      }
      seen.add(row.id);
      if (isRowMuted(row, opts?.knownIgnored)) {
        this.dropSession(row.id);
        continue;
      }
      if (row.chat_phase === "running" || row.attention === "working") {
        this.dropSession(row.id);
        continue;
      }
      const rawEntries = row.notification_card?.entries ?? [];
      const unread = opts?.isReadOnDaemon
        ? rawEntries.filter((e) => !opts.isReadOnDaemon!(row.id, e.completed_ordinal))
        : rawEntries;
      if (unread.length === 0) {
        this.dropSession(row.id);
        continue;
      }
      const newest = unread[unread.length - 1];
      if (newest.kind === "needs_input") {
        // Explicit wire classification already marks this entry as a question.
        this.dropSession(row.id);
        continue;
      }
      const existing = this.states.get(row.id);
      if (existing && existing.ordinal === newest.completed_ordinal) {
        continue;
      }
      if (existing) {
        this.dropSession(row.id);
      }
      const token = ++this.nextToken;
      this.states.set(row.id, {
        ordinal: newest.completed_ordinal,
        status: "pending",
        classification: "important",
        token,
      });
      this.queue.push({ sessionId: row.id, ordinal: newest.completed_ordinal, token });
    }
    for (const id of [...this.states.keys()]) {
      if (!seen.has(id)) this.dropSession(id);
    }
    if (this.states.size > MAX_CLASSIFIER_TRACKED_SESSIONS && !this.boundWarned) {
      this.boundWarned = true;
      attentionDebug(
        "CompletionClassifier.states exceeded %d with live unread sessions (%d); keeping all live states",
        MAX_CLASSIFIER_TRACKED_SESSIONS,
        this.states.size,
      );
    }
    if (this.queue.length > 100) {
      for (let i = this.queue.length - 1; i >= 0; i--) {
        const job = this.queue[i];
        const st = this.states.get(job.sessionId);
        if (!st || st.token !== job.token || st.status !== "pending") {
          this.queue.splice(i, 1);
        }
      }
    }
    this.drainQueue();
  }

  /** Drop all cached and in-flight classifications (e.g. on daemon incarnation reset). */
  reset(): void {
    this.queue.length = 0;
    const prevEntries = [...this.states.entries()];
    this.states.clear();
    for (const [sessionId, state] of prevEntries) {
      state.controller?.abort();
      if (state.status === "pending" && !this.stopped) {
        this.onAborted?.(sessionId, state.ordinal);
      }
    }
  }

  /** Permanently stop further fetches (e.g. on extension shutdown). */
  stop(): void {
    this.stopped = true;
    this.reset();
  }

  private drainQueue(): void {
    while (!this.stopped && this.inFlight.size < this.maxConcurrency && this.queue.length > 0) {
      const job = this.queue.shift()!;
      const state = this.states.get(job.sessionId);
      if (!state || state.token !== job.token || state.status !== "pending") continue;
      this.startJob(job.sessionId, job.ordinal, job.token, state);
    }
  }

  private startJob(sessionId: string, ordinal: number, token: number, state: ClassifierEntry): void {
    const controller = new AbortController();
    state.controller = controller;
    this.inFlight.add(token);
    let timedOut = false;
    const timer = this.setTimer(() => {
      timedOut = true;
      controller.abort(new Error("timeout"));
    }, this.timeoutMs);

    void Promise.resolve()
      .then(() => this.fetchSession(sessionId, controller.signal))
      .then(
        (detail) => {
          this.clearTimer(timer);
          const current = this.states.get(sessionId);
          if (this.stopped || !current || current.token !== token) return;
          current.controller = undefined;
          const classification = classifyCompletionFromAssessment(detail?.assessment);
          current.status = "settled";
          current.classification = classification;
          this.onResolved?.(sessionId, ordinal, classification);
        },
        (err) => {
          this.clearTimer(timer);
          const current = this.states.get(sessionId);
          if (this.stopped || !current || current.token !== token) return;
          current.controller = undefined;
          const reason = timedOut ? `timeout after ${this.timeoutMs}ms` : err instanceof Error ? err.message : String(err);
          attentionDebug("completion assessment fetch failed for %s ord=%d: %s", sessionId, ordinal, reason);
          current.status = "settled";
          current.classification = "important";
          this.onResolved?.(sessionId, ordinal, "important");
        },
      )
      .finally(() => {
        this.inFlight.delete(token);
        this.drainQueue();
      });
  }
}

export interface ActivityReadResultWire {
  read_through_seq: number;
  high_water_seq: number;
}

export interface ActivitySyncResult {
  synced: boolean;
  targetSeq: number;
  refetched?: boolean;
  capped?: boolean;
  backoffMs?: number;
  error?: string;
}

export interface ActivityReadTrackerOptions {
  /** Send `POST /api/v1/activity/read` with `{ through_seq, incarnation }`. */
  markRead: (throughSeq: number, incarnation: string) => Promise<ActivityReadResultWire | null | undefined>;
  /**
   * Called AT MOST ONCE per failed `(incarnation, read_through_seq, target)`
   * on any non-2xx failure (including HTTP 500 `"Activity feed changed"` on
   * incarnation mismatch) to refetch `GET /api/v1/snapshot`.
   */
  onRefetchSnapshot?: () => void;
  /** Called when read frontier or local dismissal state changes. */
  onChange?: () => void;
  /**
   * Predicate returning whether a `decision` entry is still open in
   * `DecisionCardStore` (mirrors `web/src/stores/activityFeed.ts:53-60` and
   * `go/internal/tui/activity_feed.go:69-70,115-120`, since Go never sets
   * `historical: true` on retained `decision` entries).
   */
  isDecisionOpen?: (decisionId: string, sessionId: string) => boolean;
  /** Whether `DecisionCardStore` currently holds an unfinished `reset`/`batch` staging buffer. */
  isDecisionCardsStaging?: () => boolean;
  /** Initial `decisionCardsPendingSync` state (defaults to `true` when `isDecisionOpen` is supplied). */
  initialDecisionCardsPending?: boolean;
  /** Called at most once per persistent sync failure (for quiet status/log surfacing, never repeated toasts). */
  onPersistentFailure?: (error: string, targetSeq: number) => void;
  /** Initial exponential backoff delay in ms for retries on the same target (default 2000 ms). */
  baseBackoffMs?: number;
  /** Maximum exponential backoff delay in ms (default 60000 ms). */
  maxBackoffMs?: number;
  /** Maximum failed POST attempts per `(incarnation, read_through_seq, target)` (default 4). */
  maxAttemptsPerTarget?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
}

export const DEFAULT_ACTIVITY_BACKOFF_BASE_MS = 2_000;
export const DEFAULT_ACTIVITY_BACKOFF_MAX_MS = 60_000;
export const DEFAULT_ACTIVITY_MAX_ATTEMPTS = 4;
/** Matches daemon `activityWindow = 1000` (`go/internal/daemon/daemon_activity_feed.go:20`). */
const MAX_ACTIVITY_TRACKED_SESSIONS = 1_000;

function completionPairKey(sessionId: string, completedOrdinal: number): string {
  return `${sessionId}:${completedOrdinal}`;
}

function workCompleteKey(sessionId: string, episodeId: string): string {
  return `${sessionId}:${episodeId}`;
}

interface DismissedOrdinalState {
  through: number;
  seenInFeed: boolean;
}

interface QueuedSyncRequest {
  userTriggered: boolean;
  promise: Promise<ActivitySyncResult>;
  resolve: (res: ActivitySyncResult) => void;
}

/**
 * Tracks Mjolnir v3.13.0's global Activity read frontier (`activity_feed`) and
 * in-memory per-process dismissed completions, syncing `POST /api/v1/activity/read`
 * strictly over covered prefixes so pi never collateral-clears open/unseen items.
 *
 * Covered-prefix rules in `seq` order after `read_through_seq`:
 * - `launch`: stepped over (never blocks, never advances alone).
 * - Any entry with `historical: true` (answered form, answered/dismissed
 *   decision, response receipt, dismissed failure, old work_complete): stepped
 *   over (never blocks, never advances alone).
 * - Live `response`: stepped over (receipt; never advances alone).
 * - `completion`: covered only when dismissed in pi; advances target strictly
 *   to that dismissed completion's `seq` (never beyond the last dismissed completion).
 * - Live (non-historical) `decision`, `form`, `failure`, `work_complete` (pi-mj
 *   renders no counterpart for `work_complete`), or unknown kind: blocks.
 *
 * On any non-2xx failure (including HTTP 500 `"Activity feed changed"`), refetches
 * `/api/v1/snapshot` at most once per target. If incarnation changed, resets and
 * resyncs; if incarnation is unchanged, records a failed attempt and does not
 * retry automatically until a new user dismissal or a change in
 * `read_through_seq`, `incarnation`, or prefix target, bounded by exponential
 * backoff and a hard per-target attempt cap.
 */
export class ActivityReadTracker {
  private readonly markRead: ActivityReadTrackerOptions["markRead"];
  private readonly onRefetchSnapshot?: () => void;
  private readonly onChange?: () => void;
  private readonly isDecisionOpen?: (decisionId: string, sessionId: string) => boolean;
  private readonly isDecisionCardsStaging?: () => boolean;
  private readonly onPersistentFailure?: (error: string, targetSeq: number) => void;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly maxAttemptsPerTarget: number;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimer: (handle: ReturnType<typeof setTimeout>) => void;

  private incarnation: string | null = null;
  private readThroughSeq = 0;
  private highWaterSeq = 0;
  private entries: ActivityFeedEntryWire[] = [];
  private readonly completionSeqByPair = new Map<string, number>();
  private readonly dismissedSeqs = new Set<number>();
  private readonly dismissedThroughOrdinal = new Map<string, DismissedOrdinalState>();
  private readonly workCompleteInFlight = new Set<string>();
  private readonly workCompleteDone = new Set<string>();
  private decisionCardsPendingSync: boolean;
  private syncedHighSeq = 0;
  private sseHighSeq = 0;
  private liveSessions: ReadonlySet<string> | null = null;
  private generation = 0;
  private activeSync: Promise<ActivitySyncResult> | null = null;
  private queuedSync: QueuedSyncRequest | null = null;

  private failedTargetKey: string | null = null;
  private failedTargetSeq: number | null = null;
  private failedAttempts = 0;
  private nextRetryAtMs = 0;
  private lastError: string | null = null;
  private refetchUsedForKey: string | null = null;
  private persistentFailureReportedKey: string | null = null;
  private persistentFailureMessage: string | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;
  private boundWarned = false;

  constructor(opts: ActivityReadTrackerOptions) {
    this.markRead = opts.markRead;
    this.onRefetchSnapshot = opts.onRefetchSnapshot;
    this.onChange = opts.onChange;
    this.isDecisionOpen = opts.isDecisionOpen;
    this.isDecisionCardsStaging = opts.isDecisionCardsStaging;
    this.decisionCardsPendingSync = opts.initialDecisionCardsPending ?? opts.isDecisionOpen !== undefined;
    this.onPersistentFailure = opts.onPersistentFailure;
    this.baseBackoffMs = Math.max(1, Math.trunc(opts.baseBackoffMs ?? DEFAULT_ACTIVITY_BACKOFF_BASE_MS));
    this.maxBackoffMs = Math.max(this.baseBackoffMs, Math.trunc(opts.maxBackoffMs ?? DEFAULT_ACTIVITY_BACKOFF_MAX_MS));
    this.maxAttemptsPerTarget = Math.max(1, Math.trunc(opts.maxAttemptsPerTarget ?? DEFAULT_ACTIVITY_MAX_ATTEMPTS));
    this.now = opts.now ?? (() => Date.now());
    this.setTimer =
      opts.setTimer ??
      ((fn, ms) => {
        const t = setTimeout(fn, ms);
        t.unref?.();
        return t;
      });
    this.clearTimer = opts.clearTimer ?? ((h) => clearTimeout(h));
  }

  get currentIncarnation(): string | null {
    return this.incarnation;
  }

  get currentReadThroughSeq(): number {
    return this.readThroughSeq;
  }

  get currentHighWaterSeq(): number {
    return this.highWaterSeq;
  }

  /** Short non-null notice while a persistent sync failure is active (for quiet status display). */
  get syncFailureNotice(): string | null {
    return this.persistentFailureMessage;
  }

  /**
   * True whenever Decision Card state may lag `activity_feed` (disconnect,
   * `snapshot`, `delta` with `decision_cards_changed`, `GET /snapshot` refetch,
   * or mid-batch `DecisionCardStore` staging). Cleared ONLY by `decision_cards_synced`.
   */
  get isDecisionCardsPending(): boolean {
    return this.decisionCardsPendingSync || this.isDecisionCardsStaging?.() === true;
  }

  /** Highest SSE `activity_feed` `seq` confirmed by `decision_cards_synced`. */
  get lastDecisionCardsSyncedSeq(): number {
    return this.syncedHighSeq;
  }

  /** Highest `activity_feed` `seq` observed from SSE frames (never bumped by HTTP `GET /snapshot`). */
  get lastSseHighSeq(): number {
    return this.sseHighSeq;
  }

  /**
   * Mark Decision Card state as pending sync (e.g. on SSE disconnect, `snapshot`,
   * `delta` with `decision_cards_changed: true`, or `GET /snapshot` refetch).
   */
  markDecisionCardsPending(opts?: { resetSyncedSeq?: boolean }): void {
    this.decisionCardsPendingSync = true;
    if (opts?.resetSyncedSeq === true) {
      this.syncedHighSeq = 0;
      this.sseHighSeq = 0;
    }
  }

  /** Reset all daemon and local state (e.g. on SSE disconnect/re-snapshot). */
  reset(): void {
    this.generation += 1;
    this.incarnation = null;
    this.readThroughSeq = 0;
    this.highWaterSeq = 0;
    this.entries = [];
    this.completionSeqByPair.clear();
    this.dismissedSeqs.clear();
    this.dismissedThroughOrdinal.clear();
    this.workCompleteInFlight.clear();
    this.workCompleteDone.clear();
    this.decisionCardsPendingSync = this.isDecisionOpen !== undefined;
    this.syncedHighSeq = 0;
    this.sseHighSeq = 0;
    this.clearFailureState();
    const queued = this.queuedSync;
    this.queuedSync = null;
    queued?.resolve({ synced: false, targetSeq: 0 });
  }

  /** Permanently stop pending retry timers (e.g. on extension shutdown). */
  stop(): void {
    this.stopped = true;
    this.reset();
  }

  /** Apply an `activity_feed` object from an SSE `snapshot`, SSE `delta`, or `GET /api/v1/snapshot`. */
  observeFeed(
    raw: unknown,
    opts?: { markDecisionCardsPending?: boolean; resetSyncedSeq?: boolean; fromSse?: boolean },
  ): { changed: boolean; incarnationChanged: boolean } {
    if (this.stopped) return { changed: false, incarnationChanged: false };
    const markPending = opts?.markDecisionCardsPending === true;
    const fromSse = opts?.fromSse !== false;
    if (markPending) {
      this.decisionCardsPendingSync = true;
      if (opts?.resetSyncedSeq === true) {
        this.syncedHighSeq = 0;
        this.sseHighSeq = 0;
      }
    }
    const feed = parseActivityFeed(raw);
    if (!feed) return { changed: false, incarnationChanged: false };

    // Ignore strictly older out-of-band HTTP GET /snapshot responses for the
    // same incarnation so a slow refetch can never roll back newer SSE state.
    if (!fromSse && this.incarnation !== null && feed.incarnation === this.incarnation && feed.high_water_seq < this.highWaterSeq) {
      return { changed: false, incarnationChanged: false };
    }

    const incarnationChanged =
      this.incarnation !== null && (feed.incarnation !== this.incarnation || feed.high_water_seq < this.highWaterSeq);
    if (incarnationChanged) {
      this.generation += 1;
      this.dismissedSeqs.clear();
      this.dismissedThroughOrdinal.clear();
      this.workCompleteInFlight.clear();
      this.workCompleteDone.clear();
      this.syncedHighSeq = 0;
      this.sseHighSeq = 0;
      if (this.isDecisionOpen !== undefined) this.decisionCardsPendingSync = true;
      this.clearFailureState();
    }

    this.incarnation = feed.incarnation;
    this.readThroughSeq = feed.read_through_seq;
    this.highWaterSeq = feed.high_water_seq;
    this.entries = feed.entries;
    if (fromSse) {
      this.sseHighSeq = Math.max(this.sseHighSeq, this.maxObservedSeq());
    }
    this.completionSeqByPair.clear();

    for (const entry of this.entries) {
      if (entry.kind === "completion" && entry.completion) {
        const pair = completionPairKey(entry.session_id, entry.completion.completed_ordinal);
        const prev = this.completionSeqByPair.get(pair);
        if (prev === undefined || entry.seq > prev) {
          this.completionSeqByPair.set(pair, entry.seq);
        }
        const dismissed = this.dismissedThroughOrdinal.get(entry.session_id);
        if (dismissed && entry.completion.completed_ordinal <= dismissed.through) {
          dismissed.seenInFeed = true;
          if (entry.seq > this.readThroughSeq) {
            this.dismissedSeqs.add(entry.seq);
          }
        }
      }
    }

    this.pruneReadLocalState();

    const target = this.computePrefixTargetSeq();
    const targetKey = this.makeTargetKey(target);
    if (
      this.failedTargetKey !== null &&
      ((this.failedTargetSeq !== null && this.readThroughSeq >= this.failedTargetSeq) ||
        target <= this.readThroughSeq ||
        targetKey !== this.failedTargetKey)
    ) {
      // read_through_seq reached/passed target, incarnation changed, or prefix target changed -> clear failure state.
      this.clearFailureState();
    }

    // Never issue POST /api/v1/activity/read from within handling a frame that
    // set decisionCardsPendingSync (snapshot, delta with decision_cards_changed,
    // or GET /snapshot refetch). Wait for the subsequent decision_cards_synced.
    if (
      !markPending &&
      !incarnationChanged &&
      this.hasLocalDismissals() &&
      target > this.readThroughSeq &&
      targetKey !== this.failedTargetKey
    ) {
      void this.syncRead({ userTriggered: false });
    }

    return { changed: true, incarnationChanged };
  }

  /**
   * Called ONLY on `decision_cards_synced`: clears `decisionCardsPendingSync`,
   * advances `syncedHighSeq` strictly from `sseHighSeq` (never HTTP `/snapshot`),
   * and re-evaluates the covered prefix.
   */
  notifyDecisionCardsSynced(): void {
    if (this.stopped) return;
    this.decisionCardsPendingSync = false;
    this.syncedHighSeq = Math.max(this.syncedHighSeq, this.sseHighSeq);
    this.reevaluateAfterDecisionCards();
  }

  /**
   * Re-evaluate covered prefix after an unbuffered card update when decision
   * cards are already synced (does NOT clear `decisionCardsPendingSync` or
   * advance `syncedHighSeq`).
   */
  notifyDecisionCardsChanged(): void {
    if (this.stopped || this.isDecisionCardsPending) return;
    this.reevaluateAfterDecisionCards();
  }

  private reevaluateAfterDecisionCards(): void {
    if (this.stopped || this.incarnation === null) return;
    const target = this.computePrefixTargetSeq();
    const targetKey = this.makeTargetKey(target);
    if (this.failedTargetKey !== null && (target <= this.readThroughSeq || targetKey !== this.failedTargetKey)) {
      this.clearFailureState();
    }
    if (this.hasLocalDismissals() && target > this.readThroughSeq && targetKey !== this.failedTargetKey) {
      void this.syncRead({ userTriggered: false });
    }
  }

  private maxObservedSeq(): number {
    let high = Math.max(this.highWaterSeq, this.readThroughSeq);
    for (const entry of this.entries) {
      if (entry.seq > high) high = entry.seq;
    }
    return high;
  }

  /** True when a `work_complete` dismissal for `(sessionId, episodeId)` is in flight or confirmed done/stale. */
  isWorkCompleteSuppressed(sessionId: string, episodeId: string): boolean {
    if (!episodeId) return false;
    const key = workCompleteKey(sessionId, episodeId);
    return this.workCompleteInFlight.has(key) || this.workCompleteDone.has(key);
  }

  /**
   * Claim sending `POST /api/v1/actions` for a `work_complete` episode. Returns
   * `false` if already in flight or done so the dismissal is never sent twice.
   */
  beginWorkCompleteDismiss(sessionId: string, episodeId: string): boolean {
    if (!episodeId) return false;
    const key = workCompleteKey(sessionId, episodeId);
    if (this.workCompleteInFlight.has(key) || this.workCompleteDone.has(key)) return false;
    this.workCompleteInFlight.add(key);
    return true;
  }

  /**
   * Record completion of a `work_complete` dismissal request. `"ok"` and `"stale"`
   * (HTTP 409) suppress orphan rendering and retries until the feed flips the
   * entry `historical: true` or removes it; `"failed"` releases suppression so
   * the orphan row can appear for retry.
   */
  finishWorkCompleteDismiss(sessionId: string, episodeId: string, outcome: "ok" | "stale" | "failed"): void {
    if (!episodeId) return;
    const key = workCompleteKey(sessionId, episodeId);
    this.workCompleteInFlight.delete(key);
    if (outcome === "ok" || outcome === "stale") {
      if (this.incarnation === null || this.hasLiveWorkCompleteKey(key)) {
        this.workCompleteDone.add(key);
      }
    }
  }

  private hasLiveWorkCompleteKey(key: string): boolean {
    for (const entry of this.entries) {
      if (
        entry.kind === "work_complete" &&
        entry.historical !== true &&
        typeof entry.episode_id === "string" &&
        workCompleteKey(entry.session_id, entry.episode_id) === key
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * Return the newest live (`historical !== true`), non-suppressed
   * `work_complete` entry for `sessionId`, if any.
   */
  liveWorkCompleteForSession(sessionId: string): { seq: number; episodeId: string; createdAtMs: number } | undefined {
    let found: { seq: number; episodeId: string; createdAtMs: number } | undefined;
    for (const entry of this.entries) {
      if (
        entry.kind === "work_complete" &&
        entry.historical !== true &&
        entry.session_id === sessionId &&
        typeof entry.episode_id === "string" &&
        entry.episode_id.length > 0 &&
        !this.isWorkCompleteSuppressed(sessionId, entry.episode_id)
      ) {
        if (!found || entry.seq > found.seq) {
          found = { seq: entry.seq, episodeId: entry.episode_id, createdAtMs: entry.created_at_ms };
        }
      }
    }
    return found;
  }

  /** Sequence number in `activity_feed` for `(sessionId, completedOrdinal)`, if present. */
  seqForCompletion(sessionId: string, completedOrdinal: number): number | undefined {
    return this.completionSeqByPair.get(completionPairKey(sessionId, completedOrdinal));
  }

  /** True when the daemon's `read_through_seq` already covers this completion. */
  isCompletionReadOnDaemon(sessionId: string, completedOrdinal: number): boolean {
    const seq = this.seqForCompletion(sessionId, completedOrdinal);
    return seq !== undefined && seq <= this.readThroughSeq;
  }

  /** True when dismissed in this pi process and still unread on the daemon. */
  isCompletionLocallyHidden(sessionId: string, completedOrdinal: number): boolean {
    if (this.isCompletionReadOnDaemon(sessionId, completedOrdinal)) return false;
    const dismissed = this.dismissedThroughOrdinal.get(sessionId);
    if (dismissed && completedOrdinal <= dismissed.through) return true;
    const seq = this.seqForCompletion(sessionId, completedOrdinal);
    return seq !== undefined && seq > this.readThroughSeq && this.dismissedSeqs.has(seq);
  }

  /** Record a local dismissal for `(sessionId, throughOrdinal)` immediately (hides in-memory). */
  markCompletionDismissed(sessionId: string, throughOrdinal: number, seq?: number): void {
    const prev = this.dismissedThroughOrdinal.get(sessionId);
    let seenInFeed = prev?.seenInFeed === true || (typeof seq === "number" && Number.isFinite(seq));
    for (const entry of this.entries) {
      if (
        entry.kind === "completion" &&
        entry.session_id === sessionId &&
        entry.completion &&
        entry.completion.completed_ordinal <= throughOrdinal
      ) {
        seenInFeed = true;
        if (entry.seq > this.readThroughSeq) {
          this.dismissedSeqs.add(entry.seq);
        }
      }
    }
    if (typeof seq === "number" && Number.isFinite(seq) && seq > this.readThroughSeq) {
      this.dismissedSeqs.add(seq);
    }
    const nextThrough = prev ? Math.max(prev.through, throughOrdinal) : throughOrdinal;
    // Refresh insertion order for bounded LRU eviction.
    this.dismissedThroughOrdinal.delete(sessionId);
    this.dismissedThroughOrdinal.set(sessionId, { through: nextThrough, seenInFeed });
    this.enforceMapBounds();
  }

  /** Forget local dismissal state for a removed/destroyed session. */
  dropSession(sessionId: string): void {
    this.dismissedThroughOrdinal.delete(sessionId);
    const prefix = `${sessionId}:`;
    for (const key of [...this.workCompleteInFlight]) {
      if (key.startsWith(prefix)) this.workCompleteInFlight.delete(key);
    }
    for (const key of [...this.workCompleteDone]) {
      if (key.startsWith(prefix)) this.workCompleteDone.delete(key);
    }
    for (const entry of this.entries) {
      if (entry.kind === "completion" && entry.session_id === sessionId) {
        this.dismissedSeqs.delete(entry.seq);
      }
    }
  }

  /** Prune local per-session state for sessions no longer in the live snapshot. */
  pruneSessions(liveSessionIds: ReadonlySet<string>): void {
    this.liveSessions = new Set(liveSessionIds);
    for (const id of [...this.dismissedThroughOrdinal.keys()]) {
      if (!liveSessionIds.has(id)) {
        this.dropSession(id);
      }
    }
  }

  /** Restore in-memory locally hidden completions for a single session. */
  unhideSession(sessionId: string): boolean {
    let removed = this.dismissedThroughOrdinal.delete(sessionId);
    for (const entry of this.entries) {
      if (entry.kind === "completion" && entry.session_id === sessionId && this.dismissedSeqs.delete(entry.seq)) {
        removed = true;
      }
    }
    if (removed && this.failedTargetKey !== null) {
      const target = this.computePrefixTargetSeq();
      if (target <= this.readThroughSeq || this.makeTargetKey(target) !== this.failedTargetKey) {
        this.clearFailureState();
      }
    }
    return removed;
  }

  /** Restore all in-memory locally hidden completions and clear any sync cap/pause notice (`/attention show`). */
  unhideAllLocal(): number {
    const count = Math.max(this.dismissedSeqs.size, this.dismissedThroughOrdinal.size);
    this.dismissedSeqs.clear();
    this.dismissedThroughOrdinal.clear();
    this.clearFailureState();
    return count;
  }

  /**
   * Compute the highest `through_seq` covered by a contiguous prefix after
   * `read_through_seq`. Always returns `read_through_seq` or the `seq` of a
   * pi-dismissed completion (never beyond the last dismissed completion).
   *
   * Per-kind wire resolution table (verified from `go/internal/daemon/daemon_activity_feed.go`,
   * `web/src/stores/activityFeed.ts`, and `go/internal/tui/activity_feed.go`):
   *
   * | Kind            | Go emitter & `historical` transitions                              | Web / TUI live vs resolved/history                       | Prefix rule in pi-mj                         |
   * |-----------------|--------------------------------------------------------------------|----------------------------------------------------------|----------------------------------------------|
   * | `launch`        | Always `historical:false` (`:186,285-290`); one-shot arrival.      | Skipped from `sequences` (`activityFeed.ts:21-35`, TUI `:67-68`). | Stepped over (never blocks, never advances alone). |
   * | `response`      | Arrives `historical:true` (`:187`), Decision Card receipt.         | Always history (`activityFeed.ts:44-46`, TUI `:59-66`).  | Stepped over (never blocks, never advances alone). |
   * | `decision`      | Always `historical:false` for retained rows (`:220-223`, `TestActivityDecisionSurvivesSessionFailureAndResolution`). | Live iff `decision_id` is in open `decisionCards` (`activityFeed.ts:53-60`, TUI `:69-70,115-120`); else history. | Open decision blocks; resolved (absent from open cards or paired with `response`) stepped over. |
   * | `form`          | `historical:false` -> `true` via `finishActivity` (`:234-246,342-343`) on resolve/replace. | Live iff `!historical` (`activityFeed.ts:62-75`, TUI `:59-89`). | Live (`!historical`) blocks; `historical:true` stepped over. |
   * | `failure`       | `historical:false` -> `true` via `finishActivity` (`:230-233,246,255-256,342-343`) on dismiss/replace. | Live iff `!historical` & matches live failure (`activityFeed.ts:84-95`, TUI `:90-101`). | Live (`!historical`) blocks; `historical:true` stepped over. |
   * | `work_complete` | `historical:false` -> `true` via `finishActivity` (`:224-225,342-343`) on dismiss (`POST /actions`), resume, stop, mute. | Live iff `!historical` & matches live `work_complete` (`activityFeed.ts:77-83`, TUI `:71-72,115-120`). | Live (`!historical`) blocks until daemon confirms `historical:true`; `historical:true` stepped over. |
   * | `completion`    | Always `historical:false` (`:228-229`); cleared by `read_through_seq >= seq` (`:434-457`). | Unread while `seq > read_through_seq` (`activityFeed.ts:47-52`, TUI `:102-113`). | Covered only when dismissed in pi; advances `target` strictly to this entry's `seq`. |
   */
  computePrefixTargetSeq(): number {
    let target = this.readThroughSeq;
    const respondedDecisionIds = new Set<string>();
    for (const e of this.entries) {
      if (e.kind === "response" && e.decision_id) respondedDecisionIds.add(e.decision_id);
    }
    for (const entry of this.entries) {
      if (entry.seq <= this.readThroughSeq) continue;
      if (entry.kind === "launch") continue;
      if (entry.historical === true) continue;
      if (entry.kind === "response") continue;
      if (entry.kind === "decision") {
        if (entry.decision_id && respondedDecisionIds.has(entry.decision_id)) continue;
        // Decision cards arrive after activity_feed on the wire: while cards are
        // pending sync or staging, treat every unpaired decision entry as OPEN.
        if (this.isDecisionCardsPending) break;
        if (!this.isDecisionOpen || !entry.decision_id) break;
        if (this.isDecisionOpen(entry.decision_id, entry.session_id)) break;
        // Belt-and-braces: an unknown decision card newer than the highest seq
        // seen at the last decision_cards_synced also counts as OPEN until the
        // next decision_cards_synced arrives.
        if (entry.seq > this.syncedHighSeq) break;
        continue;
      }
      if (entry.kind === "completion") {
        const ord = entry.completion?.completed_ordinal;
        const dismissedRec = this.dismissedThroughOrdinal.get(entry.session_id);
        const dismissed =
          this.dismissedSeqs.has(entry.seq) ||
          (ord !== undefined && dismissedRec !== undefined && ord <= dismissedRec.through);
        if (dismissed) {
          target = entry.seq;
          continue;
        }
        break;
      }
      // Live (non-historical) form, failure, work_complete, or unknown future kind blocks.
      break;
    }
    return target;
  }

  /**
   * Sync `POST /api/v1/activity/read` if the covered prefix advances past
   * `read_through_seq`. Serializes overlapping callers cleanly and guards
   * non-2xx failures with single snapshot refetch + exponential backoff + hard cap.
   */
  async syncRead(opts?: { userTriggered?: boolean }): Promise<ActivitySyncResult> {
    if (this.stopped || this.incarnation === null) {
      return { synced: false, targetSeq: this.readThroughSeq };
    }
    const userTriggered = opts?.userTriggered === true;
    if (this.activeSync) {
      if (!this.queuedSync) {
        let resolve!: (res: ActivitySyncResult) => void;
        const promise = new Promise<ActivitySyncResult>((r) => {
          resolve = r;
        });
        this.queuedSync = { userTriggered, promise, resolve };
      } else if (userTriggered) {
        this.queuedSync.userTriggered = true;
      }
      return this.queuedSync.promise;
    }

    const run = this.executeSyncOnce(userTriggered);
    this.activeSync = run;
    try {
      return await run;
    } finally {
      if (this.activeSync === run) this.activeSync = null;
      if (!this.stopped && this.queuedSync) {
        const next = this.queuedSync;
        this.queuedSync = null;
        void this.syncRead({ userTriggered: next.userTriggered }).then(next.resolve);
      }
    }
  }

  private async executeSyncOnce(userTriggered: boolean): Promise<ActivitySyncResult> {
    if (this.stopped || this.incarnation === null) {
      return { synced: false, targetSeq: this.readThroughSeq };
    }
    const target = this.computePrefixTargetSeq();
    if (target <= this.readThroughSeq) {
      if (this.failedTargetKey !== null) this.clearFailureState();
      return { synced: false, targetSeq: this.readThroughSeq };
    }

    const targetKey = this.makeTargetKey(target);
    if (this.failedTargetKey !== null && this.failedTargetKey !== targetKey) {
      this.clearFailureState();
    }

    if (this.failedTargetKey === targetKey) {
      // Never auto-retry a failed target without a new user dismissal or state change.
      if (!userTriggered) {
        return { synced: false, targetSeq: this.readThroughSeq, error: this.lastError ?? undefined };
      }
      if (this.failedAttempts >= this.maxAttemptsPerTarget) {
        this.reportPersistentFailureOnce(targetKey, this.lastError ?? "activity read sync failed", target);
        return {
          synced: false,
          targetSeq: this.readThroughSeq,
          capped: true,
          error: this.lastError ?? "activity read sync failed",
        };
      }
      const nowMs = this.now();
      if (nowMs < this.nextRetryAtMs) {
        const waitMs = this.nextRetryAtMs - nowMs;
        this.scheduleBackoffRetry(targetKey, waitMs);
        return {
          synced: false,
          targetSeq: this.readThroughSeq,
          backoffMs: waitMs,
          error: this.lastError ?? undefined,
        };
      }
    }

    const gen = this.generation;
    const inc = this.incarnation;
    try {
      const res = await this.markRead(target, inc);
      if (this.stopped || gen !== this.generation) {
        return { synced: false, targetSeq: this.readThroughSeq };
      }
      const confirmedRead =
        typeof res?.read_through_seq === "number" && Number.isFinite(res.read_through_seq)
          ? res.read_through_seq
          : target;
      this.readThroughSeq = Math.max(this.readThroughSeq, confirmedRead);
      if (typeof res?.high_water_seq === "number" && Number.isFinite(res.high_water_seq)) {
        this.highWaterSeq = Math.max(this.highWaterSeq, res.high_water_seq);
      }
      this.clearFailureState();
      this.pruneReadLocalState();
      this.onChange?.();
      return { synced: true, targetSeq: this.readThroughSeq };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      attentionDebug("POST /activity/read (through_seq=%d) failed: %s", target, msg);
      if (this.stopped || gen !== this.generation) {
        return { synced: false, targetSeq: this.readThroughSeq, error: msg };
      }
      const isSameTarget = this.failedTargetKey === targetKey;
      this.failedTargetKey = targetKey;
      this.failedTargetSeq = target;
      this.failedAttempts = isSameTarget ? this.failedAttempts + 1 : 1;
      this.lastError = msg;
      const delayMs = Math.min(this.maxBackoffMs, this.baseBackoffMs * 2 ** (this.failedAttempts - 1));
      this.nextRetryAtMs = this.now() + delayMs;

      let refetched = false;
      if (this.refetchUsedForKey !== targetKey && this.onRefetchSnapshot) {
        this.refetchUsedForKey = targetKey;
        refetched = true;
        this.onRefetchSnapshot();
      }
      if (this.failedAttempts >= 2 || this.failedAttempts >= this.maxAttemptsPerTarget) {
        this.reportPersistentFailureOnce(targetKey, msg, target);
      }
      return {
        synced: false,
        targetSeq: this.readThroughSeq,
        refetched,
        capped: this.failedAttempts >= this.maxAttemptsPerTarget,
        backoffMs: delayMs,
        error: msg,
      };
    }
  }

  private scheduleBackoffRetry(targetKey: string, waitMs: number): void {
    if (this.stopped || this.retryTimer !== undefined) return;
    const gen = this.generation;
    this.retryTimer = this.setTimer(() => {
      this.retryTimer = undefined;
      if (this.stopped || gen !== this.generation) return;
      if (this.failedTargetKey !== targetKey) return;
      if (this.failedAttempts >= this.maxAttemptsPerTarget) return;
      void this.syncRead({ userTriggered: true });
    }, Math.max(1, Math.trunc(waitMs)));
  }

  private reportPersistentFailureOnce(targetKey: string, msg: string, target: number): void {
    const cleanErr = cleanLine(msg) || "sync failed";
    this.persistentFailureMessage = cleanErr;
    if (this.persistentFailureReportedKey === targetKey) return;
    this.persistentFailureReportedKey = targetKey;
    attentionDebug("persistent Activity read sync failure at through_seq=%d: %s", target, cleanErr);
    this.onPersistentFailure?.(cleanErr, target);
    this.onChange?.();
  }

  private clearFailureState(): void {
    if (this.retryTimer !== undefined) {
      this.clearTimer(this.retryTimer);
      this.retryTimer = undefined;
    }
    const hadNotice = this.persistentFailureMessage !== null;
    this.failedTargetKey = null;
    this.failedTargetSeq = null;
    this.failedAttempts = 0;
    this.nextRetryAtMs = 0;
    this.lastError = null;
    this.refetchUsedForKey = null;
    this.persistentFailureReportedKey = null;
    this.persistentFailureMessage = null;
    if (hadNotice && !this.stopped) this.onChange?.();
  }

  private makeTargetKey(target: number): string {
    return `${this.incarnation ?? ""}:${this.readThroughSeq}:${target}`;
  }

  private hasLocalDismissals(): boolean {
    return this.dismissedSeqs.size > 0 || this.dismissedThroughOrdinal.size > 0;
  }

  private pruneReadLocalState(): void {
    const knownSeqs = new Set<number>();
    const liveWorkCompleteKeys = new Set<string>();
    for (const entry of this.entries) {
      knownSeqs.add(entry.seq);
      if (entry.kind === "work_complete" && entry.historical !== true && typeof entry.episode_id === "string" && entry.episode_id.length > 0) {
        liveWorkCompleteKeys.add(workCompleteKey(entry.session_id, entry.episode_id));
      }
    }

    for (const key of [...this.workCompleteDone]) {
      if (!liveWorkCompleteKeys.has(key)) this.workCompleteDone.delete(key);
    }
    for (const key of [...this.workCompleteInFlight]) {
      if (!liveWorkCompleteKeys.has(key)) this.workCompleteInFlight.delete(key);
    }

    for (const seq of [...this.dismissedSeqs]) {
      if (seq <= this.readThroughSeq || !knownSeqs.has(seq)) {
        this.dismissedSeqs.delete(seq);
      }
    }
    for (const [sessionId, rec] of [...this.dismissedThroughOrdinal]) {
      let hasUnreadCovered = false;
      for (const entry of this.entries) {
        if (entry.kind !== "completion" || entry.session_id !== sessionId || !entry.completion) continue;
        if (entry.completion.completed_ordinal <= rec.through && entry.seq > this.readThroughSeq) {
          hasUnreadCovered = true;
          break;
        }
      }
      // Once a dismissed completion was observed in the feed, remove it as soon
      // as no unread covered entry remains (whether read, destroyed, archived, or evicted).
      if (rec.seenInFeed && !hasUnreadCovered) {
        this.dismissedThroughOrdinal.delete(sessionId);
      }
    }
    this.enforceMapBounds();
  }

  /**
   * Evict only stale/gone entries above `MAX_ACTIVITY_TRACKED_SESSIONS`;
   * never evict live unread dismissals (log once if live state exceeds bound).
   */
  private enforceMapBounds(): void {
    const knownUnreadSeqs = new Set<number>();
    const sessionsWithUnreadEntries = new Set<string>();
    for (const entry of this.entries) {
      if (entry.seq > this.readThroughSeq) {
        knownUnreadSeqs.add(entry.seq);
        if (entry.kind === "completion") sessionsWithUnreadEntries.add(entry.session_id);
      }
    }
    if (this.dismissedThroughOrdinal.size > MAX_ACTIVITY_TRACKED_SESSIONS) {
      for (const id of [...this.dismissedThroughOrdinal.keys()]) {
        if (this.dismissedThroughOrdinal.size <= MAX_ACTIVITY_TRACKED_SESSIONS) break;
        const isLiveSession = this.liveSessions !== null ? this.liveSessions.has(id) : sessionsWithUnreadEntries.has(id);
        if (isLiveSession || sessionsWithUnreadEntries.has(id)) continue;
        this.dismissedThroughOrdinal.delete(id);
      }
    }
    if (this.dismissedSeqs.size > MAX_ACTIVITY_TRACKED_SESSIONS) {
      for (const seq of [...this.dismissedSeqs]) {
        if (this.dismissedSeqs.size <= MAX_ACTIVITY_TRACKED_SESSIONS) break;
        if (seq > this.readThroughSeq && knownUnreadSeqs.has(seq)) continue;
        this.dismissedSeqs.delete(seq);
      }
    }
    if (
      (this.dismissedThroughOrdinal.size > MAX_ACTIVITY_TRACKED_SESSIONS ||
        this.dismissedSeqs.size > MAX_ACTIVITY_TRACKED_SESSIONS) &&
      !this.boundWarned
    ) {
      this.boundWarned = true;
      attentionDebug(
        "ActivityReadTracker local dismissal maps exceeded %d with live entries (sessions=%d, seqs=%d); keeping all live state",
        MAX_ACTIVITY_TRACKED_SESSIONS,
        this.dismissedThroughOrdinal.size,
        this.dismissedSeqs.size,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// v3.13.0 effective attention, alert deduplication keys, and toast gate
// ---------------------------------------------------------------------------

export interface EffectiveAttentionOptions {
  activityTracker?: Pick<ActivityReadTracker, "isCompletionReadOnDaemon" | "isCompletionLocallyHidden">;
  classifyCompletion?: (row: AttentionSessionRow, entry: NotificationStackEntryWire) => CompletionClassification;
}

/**
 * Resolve a row's effective attention state in v3.13.0:
 * - Upgrades `"important"` to `"needs_input"` when the newest active unread
 *   completion classifies as `"question"` (or carries legacy `kind: "needs_input"`).
 * - Clears `"important"` to `"idle"` when all completion entries on the card are
 *   already read on daemon or locally hidden in pi (and `dismissal == null`).
 * - Leaves `"needs_input"`, `"failed"`, `"unreachable"`, `"working"`, `"idle"` unchanged.
 */
export function resolveEffectiveAttention(
  row: AttentionSessionRow | undefined,
  opts?: EffectiveAttentionOptions,
): string {
  if (!row) return "";
  const raw = row.attention ?? "";
  if (raw === "important") {
    const rawEntries = row.notification_card?.entries ?? [];
    if (rawEntries.length > 0) {
      const activeEntries = opts?.activityTracker
        ? rawEntries.filter(
            (e) =>
              !opts.activityTracker!.isCompletionReadOnDaemon(row.id, e.completed_ordinal) &&
              !opts.activityTracker!.isCompletionLocallyHidden(row.id, e.completed_ordinal),
          )
        : rawEntries;
      if (activeEntries.length === 0 && row.notification_card?.dismissal == null) {
        return "idle";
      }
      if (activeEntries.length > 0) {
        const newest = activeEntries[activeEntries.length - 1];
        if (
          newest.kind === "needs_input" ||
          activeEntries.some((e) => e.kind === "needs_input") ||
          opts?.classifyCompletion?.(row, newest) === "question"
        ) {
          return "needs_input";
        }
      }
    }
  }
  return raw;
}

export interface BuildAlertKeyOptions {
  /** Activity tracker used to ignore completions already read on daemon or hidden locally. */
  activityTracker?: Pick<ActivityReadTracker, "isCompletionReadOnDaemon" | "isCompletionLocallyHidden">;
  /** Session IDs previously observed with `notifications_ignored: true`. */
  knownIgnored?: ReadonlySet<string>;
}

/**
 * Compute a stable alert deduplication key for a session row.
 *
 * Returns `null` for muted sessions (`notifications_ignored: true` or muted
 * summary rows) and for completions already read on daemon or hidden locally.
 * Keys completions on `completion:<sessionId>:ord:<completed_ordinal>` so
 * consecutive `dismissal: null` turns never collide and notice->question
 * upgrades keep the same key.
 */
export function buildAlertKey(row: AttentionSessionRow, opts?: BuildAlertKeyOptions): string | null {
  if (isRowMuted(row, opts?.knownIgnored)) return null;
  const attention = row.attention ?? "";
  if (!["failed", "unreachable", "needs_input", "important"].includes(attention)) return null;
  if (attention === "failed") return failureDismissalId(row.id, row);
  if (attention === "unreachable") return `unreachable:${row.id}`;

  const forms = pendingFormsInRow(row);
  if (forms.length > 0) {
    const formIds = forms
      .map((f) => `${f.holder}:${f.requestId}`)
      .sort()
      .join(",");
    return `form:${row.id}:${formIds}`;
  }

  const rawEntries = row.notification_card?.entries ?? [];
  const activeEntries = opts?.activityTracker
    ? rawEntries.filter(
        (e) =>
          !opts.activityTracker!.isCompletionReadOnDaemon(row.id, e.completed_ordinal) &&
          !opts.activityTracker!.isCompletionLocallyHidden(row.id, e.completed_ordinal),
      )
    : rawEntries;
  if (activeEntries.length > 0) {
    const newest = activeEntries[activeEntries.length - 1];
    return `completion:${row.id}:ord:${newest.completed_ordinal}`;
  }
  if (rawEntries.length > 0 && row.notification_card?.dismissal == null) {
    // All completion entries on this card are already read or locally dismissed.
    return null;
  }

  const target = row.notification_card ? row.notification_card.dismissal ?? null : row.notification_dismissal ?? null;
  return `${attention}:${row.id}:${JSON.stringify(target)}:${row.question_message ?? ""}`;
}

export interface CompletionAlertGateOptions {
  /** Fired at most once per distinct alert key after both delay and classification settle. */
  onFire: (sessionId: string, key: string) => void;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
}

interface PendingAlert {
  key: string;
  delayDone: boolean;
  classificationDone: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

const MAX_ALERT_TRACKED_SESSIONS = 2_000;

/**
 * Coordinates toast alert timing for sessions so a turn completion waits for
 * both `[notify] delay_seconds` and `CompletionClassifier` resolution/timeout,
 * firing at most ONCE with its final wording ("needs you" vs "has an important reply").
 */
export class CompletionAlertGate {
  private readonly onFire: (sessionId: string, key: string) => void;
  private readonly setTimer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimer: (handle: ReturnType<typeof setTimeout>) => void;
  private readonly seenKeys = new Map<string, string | null>();
  private readonly pending = new Map<string, PendingAlert>();
  private liveSessions: ReadonlySet<string> | null = null;
  private stopped = false;
  private boundWarned = false;

  constructor(opts: CompletionAlertGateOptions) {
    this.onFire = opts.onFire;
    this.setTimer =
      opts.setTimer ??
      ((fn, ms) => {
        const t = setTimeout(fn, ms);
        t.unref?.();
        return t;
      });
    this.clearTimer = opts.clearTimer ?? ((h) => clearTimeout(h));
  }

  observe(
    sessionId: string,
    key: string | null,
    opts: { initial: boolean; delayMs: number; pendingClassification: boolean },
  ): void {
    if (this.stopped) return;
    const prev = this.seenKeys.get(sessionId);
    // Refresh insertion order for bounded map eviction.
    this.seenKeys.delete(sessionId);
    this.seenKeys.set(sessionId, key);
    if (this.seenKeys.size > MAX_ALERT_TRACKED_SESSIONS) {
      if (this.liveSessions !== null) {
        for (const id of [...this.seenKeys.keys()]) {
          if (this.seenKeys.size <= MAX_ALERT_TRACKED_SESSIONS) break;
          if (id === sessionId || this.liveSessions.has(id) || this.pending.has(id)) continue;
          this.dropSession(id);
        }
      }
      if (this.seenKeys.size > MAX_ALERT_TRACKED_SESSIONS && !this.boundWarned) {
        this.boundWarned = true;
        attentionDebug(
          "CompletionAlertGate.seenKeys exceeded %d with live sessions (%d); keeping all live keys",
          MAX_ALERT_TRACKED_SESSIONS,
          this.seenKeys.size,
        );
      }
    }

    if (opts.initial || key === null) {
      this.cancel(sessionId);
      return;
    }
    if (key === prev) {
      const existing = this.pending.get(sessionId);
      if (existing && existing.key === key) {
        if (!opts.pendingClassification && !existing.classificationDone) {
          existing.classificationDone = true;
          if (existing.delayDone) {
            if (existing.timer !== undefined) {
              this.clearTimer(existing.timer);
              existing.timer = undefined;
            }
            this.pending.delete(sessionId);
            this.onFire(sessionId, existing.key);
          }
        } else if (opts.pendingClassification && existing.classificationDone) {
          existing.classificationDone = false;
        }
      }
      return;
    }

    this.cancel(sessionId);
    const delayMs = Math.max(0, Math.trunc(opts.delayMs));
    const entry: PendingAlert = {
      key,
      delayDone: delayMs === 0,
      classificationDone: !opts.pendingClassification,
    };
    this.pending.set(sessionId, entry);

    if (entry.delayDone && entry.classificationDone) {
      this.pending.delete(sessionId);
      this.onFire(sessionId, key);
      return;
    }

    if (!entry.delayDone) {
      entry.timer = this.setTimer(() => {
        entry.timer = undefined;
        const current = this.pending.get(sessionId);
        if (this.stopped || current !== entry) return;
        entry.delayDone = true;
        if (entry.classificationDone) {
          this.pending.delete(sessionId);
          this.onFire(sessionId, entry.key);
        }
      }, delayMs);
    }
  }

  /** Notify the gate that classification settled (resolved, aborted, or timed out) for `(sessionId, key)`. */
  notifyClassified(sessionId: string, key: string): void {
    if (this.stopped) return;
    const entry = this.pending.get(sessionId);
    if (!entry || entry.key !== key) return;
    entry.classificationDone = true;
    if (entry.delayDone) {
      if (entry.timer !== undefined) {
        this.clearTimer(entry.timer);
        entry.timer = undefined;
      }
      this.pending.delete(sessionId);
      this.onFire(sessionId, entry.key);
    }
  }

  /** Whether `sessionId` has already been observed at least once (used across SSE reconnects). */
  hasSeen(sessionId: string): boolean {
    return this.seenKeys.has(sessionId);
  }

  /** Forget a removed session and cancel any pending toast for it. */
  dropSession(sessionId: string): void {
    this.cancel(sessionId);
    this.seenKeys.delete(sessionId);
  }

  /** Prune tracked sessions no longer present in the live snapshot. */
  pruneSessions(liveSessionIds: ReadonlySet<string>): void {
    this.liveSessions = new Set(liveSessionIds);
    for (const id of [...this.seenKeys.keys()]) {
      if (!liveSessionIds.has(id)) this.dropSession(id);
    }
    for (const id of [...this.pending.keys()]) {
      if (!liveSessionIds.has(id)) this.cancel(id);
    }
  }

  /** Cancel any pending toast for `sessionId` without erasing its last-seen key. */
  cancel(sessionId: string): void {
    const prev = this.pending.get(sessionId);
    if (!prev) return;
    if (prev.timer !== undefined) this.clearTimer(prev.timer);
    this.pending.delete(sessionId);
  }

  /** Stop all pending timers on shutdown. */
  stop(): void {
    this.stopped = true;
    for (const entry of this.pending.values()) {
      if (entry.timer !== undefined) this.clearTimer(entry.timer);
    }
    this.pending.clear();
  }
}

// ---------------------------------------------------------------------------
// Real mj.ts v3.13.0 attention/activity runtime wiring (shared & directly testable)
// ---------------------------------------------------------------------------

export interface V313AttentionRuntimeOptions<R extends AttentionSessionRow = AttentionSessionRow> {
  rootSessionId?: string;
  sessions: ReadonlyMap<string, R>;
  decisionCards: Pick<DecisionCardStore, "initialSynced" | "isStaging" | "syncCount" | "get">;
  knownIgnoredSessions: ReadonlySet<string>;
  isLive: () => boolean;
  getSignal?: () => AbortSignal | undefined;
  request: <T>(method: string, path: string, body?: unknown, signal?: AbortSignal) => Promise<T>;
  alertDelayMs: () => number;
  onPrefetchNoticeText?: (row: R) => void;
  onFireAlert: (sessionId: string, key: string) => void;
  onReconcileAndRefresh: () => void;
  onRefreshStatus: () => void;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
}

export interface V313AttentionRuntime<R extends AttentionSessionRow = AttentionSessionRow> {
  readonly activityTracker: ActivityReadTracker;
  readonly completionClassifier: CompletionClassifier;
  readonly completionAlertGate: CompletionAlertGate;
  effectiveAttention(row: R | undefined): string;
  alertKey(row: R): string | null;
  observeAlert(row: R, initial: boolean): void;
  observeClassifierRows(): void;
  applySnapshotActivity(rawFeed: unknown): { changed: boolean; incarnationChanged: boolean };
  applyDeltaActivity(rawFeed: unknown, opts?: { decisionCardsChanged?: boolean }): { changed: boolean; incarnationChanged: boolean };
  markDecisionCardsPending(opts?: { resetSyncedSeq?: boolean }): void;
  onDisconnect(): void;
  onDecisionCardsCommitted(): void;
  onSnapshotSessions(): void;
  onDeltaSessions(updated: Iterable<R>, removedIds: Iterable<string>, opts: { initial: boolean; scoped: boolean }): void;
  dismissSessionRow(row: R, opts: { failureTarget: unknown; hasOpenForm: boolean }): Promise<string>;
  stop(): void;
}

/**
 * Shared v3.13.0 attention/activity coordinator wired directly into `mj.ts`
 * and exercised directly by `activity.v313.test.ts`.
 */
export function createV313AttentionRuntime<R extends AttentionSessionRow = AttentionSessionRow>(
  opts: V313AttentionRuntimeOptions<R>,
): V313AttentionRuntime<R> {
  const root = (opts.rootSessionId ?? "").trim() || undefined;
  let snapshotRefetchInFlight = false;
  let lastObservedSyncCount = opts.decisionCards.syncCount;

  const observeClassifierRows = (): void => {
    completionClassifier.observeRows(opts.sessions.values(), {
      rootSessionId: root,
      knownIgnored: opts.knownIgnoredSessions,
      isReadOnDaemon: (id, ord) => activityTracker.isCompletionReadOnDaemon(id, ord),
    });
  };

  const refetchSnapshotActivityFeed = (): void => {
    if (!opts.isLive() || snapshotRefetchInFlight) return;
    snapshotRefetchInFlight = true;
    void opts
      .request<{ activity_feed?: unknown }>("GET", "/snapshot", undefined, opts.getSignal?.())
      .then(
        (snap) => {
          if (!opts.isLive() || !snap) return;
          // GET /api/v1/snapshot carries activity_feed without Decision Cards;
          // mark decision cards pending and pass fromSse:false so HTTP refetch
          // never bumps sseHighSeq / syncedHighSeq ahead of SSE card frames.
          const res = activityTracker.observeFeed(snap.activity_feed, {
            markDecisionCardsPending: true,
            fromSse: false,
          });
          if (res.incarnationChanged) {
            completionClassifier.reset();
            observeClassifierRows();
          }
          if (res.changed) opts.onReconcileAndRefresh();
        },
        () => {
          // Quietly ignore; next SSE snapshot/delta will reconcile.
        },
      )
      .finally(() => {
        snapshotRefetchInFlight = false;
      });
  };

  const activityTracker = new ActivityReadTracker({
    markRead: (through_seq, incarnation) =>
      opts.request<ActivityReadResultWire>("POST", "/activity/read", { through_seq, incarnation }, opts.getSignal?.()),
    onRefetchSnapshot: () => refetchSnapshotActivityFeed(),
    isDecisionOpen: (decisionId, sessionId) => {
      // Conservatively keep decisions open until decision_cards_synced arrives.
      if (!opts.decisionCards.initialSynced || opts.decisionCards.isStaging) return true;
      const card = opts.decisionCards.get(decisionId);
      return card !== undefined && card.status === "open" && card.session_id === sessionId;
    },
    isDecisionCardsStaging: () => opts.decisionCards.isStaging,
    initialDecisionCardsPending: !opts.decisionCards.initialSynced || opts.decisionCards.isStaging,
    onPersistentFailure: () => {
      if (opts.isLive()) opts.onRefreshStatus();
    },
    onChange: () => {
      if (opts.isLive()) opts.onReconcileAndRefresh();
    },
    now: opts.now,
    setTimer: opts.setTimer,
    clearTimer: opts.clearTimer,
  });

  const handleCompletionClassified = (sessionId: string, ordinal: number): void => {
    if (!opts.isLive()) return;
    completionAlertGate.notifyClassified(sessionId, `completion:${sessionId}:ord:${ordinal}`);
    opts.onReconcileAndRefresh();
  };

  const completionClassifier = new CompletionClassifier({
    fetchSession: (id, signal) =>
      opts.request<SessionDetailAssessmentWire>("GET", `/sessions/${encodeURIComponent(id)}`, undefined, signal),
    onResolved: (sessionId, ordinal) => handleCompletionClassified(sessionId, ordinal),
    onAborted: (sessionId, ordinal) => handleCompletionClassified(sessionId, ordinal),
    setTimer: opts.setTimer,
    clearTimer: opts.clearTimer,
  });

  const completionAlertGate = new CompletionAlertGate({
    onFire: (sessionId, key) => opts.onFireAlert(sessionId, key),
    setTimer: opts.setTimer,
    clearTimer: opts.clearTimer,
  });

  const effectiveAttention = (row: R | undefined): string =>
    resolveEffectiveAttention(row, {
      activityTracker,
      classifyCompletion: (r, entry) => completionClassifier.classify(r.id, entry.completed_ordinal),
    });

  const alertKey = (row: R): string | null =>
    buildAlertKey(row, { activityTracker, knownIgnored: opts.knownIgnoredSessions });

  const observeAlert = (row: R, initial: boolean): void => {
    const scoped = root ? collectScopedSessionIds(opts.sessions, root) : null;
    if (scoped && !scoped.has(row.id)) return;
    const key = row.subagent_parent_id ? null : alertKey(row);
    let pendingClassification = false;
    if (key && key.startsWith(`completion:${row.id}:ord:`)) {
      const ord = Number(key.slice(`completion:${row.id}:ord:`.length));
      if (Number.isFinite(ord)) pendingClassification = completionClassifier.isPending(row.id, ord);
    }
    if (!initial && key !== null) opts.onPrefetchNoticeText?.(row);
    completionAlertGate.observe(row.id, key, {
      initial,
      delayMs: opts.alertDelayMs(),
      pendingClassification,
    });
  };

  const applySnapshotActivity = (rawFeed: unknown): { changed: boolean; incarnationChanged: boolean } => {
    // Go sends snapshot before decision_cards_reset..decision_cards_synced;
    // mark pending and reset syncedHighSeq so no POST runs before synced.
    const res = activityTracker.observeFeed(rawFeed, { markDecisionCardsPending: true, resetSyncedSeq: true });
    if (res.incarnationChanged) completionClassifier.reset();
    return res;
  };

  const applyDeltaActivity = (
    rawFeed: unknown,
    deltaOpts?: { decisionCardsChanged?: boolean },
  ): { changed: boolean; incarnationChanged: boolean } => {
    const res = activityTracker.observeFeed(rawFeed, {
      markDecisionCardsPending: deltaOpts?.decisionCardsChanged === true,
    });
    if (res.incarnationChanged) completionClassifier.reset();
    return res;
  };

  const markDecisionCardsPending = (pendingOpts?: { resetSyncedSeq?: boolean }): void => {
    activityTracker.markDecisionCardsPending(pendingOpts);
  };

  const onDisconnect = (): void => {
    activityTracker.markDecisionCardsPending({ resetSyncedSeq: true });
  };

  const onDecisionCardsCommitted = (): void => {
    const nextCount = opts.decisionCards.syncCount;
    if (nextCount > lastObservedSyncCount) {
      lastObservedSyncCount = nextCount;
      activityTracker.notifyDecisionCardsSynced();
      return;
    }
    if (nextCount < lastObservedSyncCount) {
      lastObservedSyncCount = nextCount;
      activityTracker.markDecisionCardsPending({ resetSyncedSeq: true });
      return;
    }
    activityTracker.notifyDecisionCardsChanged();
  };

  const onSnapshotSessions = (): void => {
    const liveIds = new Set(opts.sessions.keys());
    activityTracker.pruneSessions(liveIds);
    completionAlertGate.pruneSessions(liveIds);
    observeClassifierRows();
    for (const row of opts.sessions.values()) {
      observeAlert(row, !completionAlertGate.hasSeen(row.id));
    }
  };

  const onDeltaSessions = (
    updated: Iterable<R>,
    removedIds: Iterable<string>,
    deltaOpts: { initial: boolean; scoped: boolean },
  ): void => {
    observeClassifierRows();
    for (const row of updated) {
      const liveRow = opts.sessions.get(row.id) ?? row;
      observeAlert(liveRow, deltaOpts.scoped ? deltaOpts.initial || !completionAlertGate.hasSeen(liveRow.id) : false);
    }
    for (const id of removedIds) {
      activityTracker.dropSession(id);
      completionClassifier.dropSession(id);
      completionAlertGate.dropSession(id);
    }
  };

  const dismissSessionRow = async (
    row: R,
    dismissOpts: { failureTarget: unknown; hasOpenForm: boolean },
  ): Promise<string> => {
    if (dismissOpts.failureTarget) {
      try {
        await opts.request("POST", "/actions", {
          action: "dismiss-notification",
          session_id: row.id,
          target: dismissOpts.failureTarget,
        });
        return `dismissed ${row.title}'s notification`;
      } catch (e) {
        return `could not dismiss: ${(e as Error).message}`;
      }
    }
    const rawEntries = row.notification_card?.entries ?? [];
    const unreadEntries = rawEntries.filter(
      (e) =>
        !activityTracker.isCompletionReadOnDaemon(row.id, e.completed_ordinal) &&
        !activityTracker.isCompletionLocallyHidden(row.id, e.completed_ordinal),
    );
    const liveWC = activityTracker.liveWorkCompleteForSession(row.id);
    if (unreadEntries.length > 0) {
      const newest = unreadEntries[unreadEntries.length - 1];
      const seq = activityTracker.seqForCompletion(row.id, newest.completed_ordinal);
      const shouldSendCompanion =
        liveWC != null && activityTracker.beginWorkCompleteDismiss(row.id, liveWC.episodeId);
      activityTracker.markCompletionDismissed(row.id, newest.completed_ordinal, seq);
      opts.onReconcileAndRefresh();
      if (liveWC && shouldSendCompanion) {
        try {
          await opts.request("POST", "/actions", buildWorkCompleteDismissBody(row.id, liveWC.episodeId));
          activityTracker.finishWorkCompleteDismiss(row.id, liveWC.episodeId, "ok");
        } catch (err) {
          const outcome = isStaleWorkCompleteError(err) ? "stale" : "failed";
          activityTracker.finishWorkCompleteDismiss(row.id, liveWC.episodeId, outcome);
          attentionDebug(
            "companion work_complete dismiss %s for %s (%s): %s",
            outcome,
            row.id,
            liveWC.episodeId,
            err instanceof Error ? err.message : String(err),
          );
        }
      }
      const sync = await activityTracker.syncRead({ userTriggered: true });
      opts.onReconcileAndRefresh();
      if (sync.synced) return `dismissed ${row.title}'s notification`;
      if (sync.error) return `hid ${row.title}'s notification locally (daemon sync failed: ${sync.error})`;
      return `dismissed ${row.title}'s notification locally (earlier unread activity still open)`;
    }
    if (liveWC) {
      if (!activityTracker.beginWorkCompleteDismiss(row.id, liveWC.episodeId)) {
        return `dismissed ${row.title}'s work complete notice`;
      }
      opts.onReconcileAndRefresh();
      try {
        await opts.request("POST", "/actions", buildWorkCompleteDismissBody(row.id, liveWC.episodeId));
        activityTracker.finishWorkCompleteDismiss(row.id, liveWC.episodeId, "ok");
        opts.onReconcileAndRefresh();
        return `dismissed ${row.title}'s work complete notice`;
      } catch (e) {
        if (isStaleWorkCompleteError(e)) {
          activityTracker.finishWorkCompleteDismiss(row.id, liveWC.episodeId, "stale");
          opts.onReconcileAndRefresh();
          return `dismissed ${row.title}'s work complete notice`;
        }
        activityTracker.finishWorkCompleteDismiss(row.id, liveWC.episodeId, "failed");
        opts.onReconcileAndRefresh();
        return `could not dismiss: ${(e as Error).message}`;
      }
    }
    return dismissOpts.hasOpenForm
      ? `${row.title}: an open question form cannot be dismissed; /mj answer answers it (or declines it)`
      : `${row.title} has no notification to dismiss`;
  };

  const stop = (): void => {
    completionAlertGate.stop();
    completionClassifier.stop();
    activityTracker.stop();
  };

  return {
    activityTracker,
    completionClassifier,
    completionAlertGate,
    effectiveAttention,
    alertKey,
    observeAlert,
    observeClassifierRows,
    applySnapshotActivity,
    applyDeltaActivity,
    markDecisionCardsPending,
    onDisconnect,
    onDecisionCardsCommitted,
    onSnapshotSessions,
    onDeltaSessions,
    dismissSessionRow,
    stop,
  };
}
