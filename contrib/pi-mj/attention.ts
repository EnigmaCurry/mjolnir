// Persistent Mjolnir attention strip, decision-card feed state, bell
// notification controller, local dismissal store, and click hit-testing.
//
// Pure and independent of pi so `node --test` can exercise it directly
// (attention.test.ts). Every untrusted string from the daemon or agents passes
// through display.ts (`cleanName` / `cleanLine` / `cleanMessage`) — never raw,
// never `cleanColored`.

import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { cleanLine, cleanMessage, cleanName } from "./display.ts";
import { formatFailureSummary, formatNoticeGist, pendingFormsInRow, type ElicitationRow } from "./elicitation.ts";
import { displayWidth, PLAIN_THEME, truncatePlain, type HeaderTheme, type MeasureFn, type ShipOfficer, type TruncateFn } from "./header.ts";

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

export interface AttentionSessionRow extends ElicitationRow {
  id: string;
  title: string;
  state?: string;
  lifecycle?: string;
  attention?: string;
  notifications_ignored?: boolean;
  subagent_parent_id?: string | null;
  subagent_task_name?: string;
  question_message?: string;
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

  get size(): number {
    return this.cards.size;
  }

  get initialSynced(): boolean {
    return this.hasInitialSync;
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

export type AttentionKind = "decision" | "review_checkin" | "form" | "question" | "important" | "failed" | "unreachable";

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
  /** Daemon dismissal payload for `POST /actions` `dismiss-notification`, if applicable. */
  dismissalTarget?: unknown;
  /** Elicitation request id when `kind === "form"`. */
  formRequestId?: string;
  /** Decision card when `kind === "decision" || kind === "review_checkin"`. */
  decisionCard?: DecisionCardWire;
}

const KIND_RANK: Record<AttentionKind, number> = {
  review_checkin: 0,
  decision: 1,
  form: 2,
  question: 3,
  important: 4,
  failed: 5,
  unreachable: 6,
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
  return `failure:${sessionId}:${row.state ?? ""}:${rowTimestampMs(row)}`;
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
}

function isLocallyDismissed(
  source: CollectAttentionOptions["locallyDismissed"],
  id: string,
): boolean {
  if (!source) return false;
  return "isDismissed" in source ? source.isDismissed(id) : source.has(id);
}

/**
 * Derive the ordered list of attention items currently active and visible for
 * this pi instance (scoped to `rootSessionId` + descendants when set, else all
 * sessions). Deduplicates sub-agent forms promoted to their parent row.
 */
export function collectAttentionItems(opts: CollectAttentionOptions): AttentionItem[] {
  const scoped = collectScopedSessionIds(opts.sessions, opts.rootSessionId);
  const inScope = (id: string) => scoped === null || scoped.has(id);
  const items: AttentionItem[] = [];
  const seenFormKeys = new Set<string>();
  const formHolders = new Set<string>();
  const seenIds = new Set<string>();

  const pushIfVisible = (item: AttentionItem): void => {
    if (seenIds.has(item.id)) return;
    seenIds.add(item.id);
    if (isLocallyDismissed(opts.locallyDismissed, item.id)) return;
    if (opts.pendingDismissals?.has(item.id)) return;
    items.push(item);
  };

  // 1. Open Decision Cards (including review_checkin gates).
  for (const card of opts.decisionCards) {
    if (card.status !== "open") continue;
    if (!inScope(card.session_id)) continue;
    const row = opts.sessions.get(card.session_id);
    if (!row) continue;
    const isReview = card.kind === "review_checkin";
    if (row.notifications_ignored === true && !isReview) continue;
    const who = sessionDisplayWho(card.session_id, opts.sessions, opts.resolveOfficer);
    const fallback = isReview ? "Review check-in requires a decision" : "Decision requested";
    const text = firstLineText(card.headline || card.summary, fallback);
    pushIfVisible({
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
    if (row.notifications_ignored === true) continue;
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
      const raisedAt =
        card?.form && card.form.request_id === form.requestId && (card.holder ?? row.id) === form.holder && card.form.raised_at_ms
          ? card.form.raised_at_ms
          : rowTimestampMs(opts.sessions.get(form.holder) ?? row);
      const rawMsg = form.message ?? (card?.form?.request_id === form.requestId ? card.form.message : undefined);
      pushIfVisible({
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
        formRequestId: form.requestId,
      });
    }

    // 2b. Non-form notification card entries (inferred prose questions & important notices).
    const entries = card?.entries ?? [];
    const hasCardEntries = entries.length > 0;
    const hasCardDismissal = card != null && card.dismissal != null;
    const hasOpenFormForRow =
      forms.length > 0 ||
      formHolders.has(row.id) ||
      (row.pending_elicitations?.length ?? 0) > 0 ||
      (row.pending_elicitation_ids?.length ?? 0) > 0;
    const hasInferredOnly =
      !card && (row.attention === "needs_input" || row.attention === "important") && !hasOpenFormForRow;

    if (hasCardEntries || hasCardDismissal || hasInferredOnly) {
      const newestEntry = hasCardEntries ? entries[entries.length - 1] : undefined;
      const isNeedsInput =
        (newestEntry ? newestEntry.kind === "needs_input" : false) ||
        entries.some((e) => e.kind === "needs_input") ||
        (!hasCardEntries && (card?.badge === "needs_input" || row.attention === "needs_input"));
      const kind: AttentionKind = isNeedsInput ? "question" : "important";
      const target = card ? card.dismissal ?? null : row.notification_dismissal ?? null;
      const id = newestEntry
        ? `card:${row.id}:${kind}:${newestEntry.completed_ordinal}`
        : target != null
          ? `card:${row.id}:${kind}:${JSON.stringify(target)}`
          : `attn:${row.id}:${kind}:${row.question_message ?? rowTimestampMs(row)}`;
      const who = sessionDisplayWho(row.id, opts.sessions, opts.resolveOfficer);
      const notice = opts.resolveNoticeText?.(row);
      const fallback = isNeedsInput ? "Agent reply flagged as a question" : "Important update";
      const ts = Math.max(
        card?.since_ms ?? 0,
        newestEntry?.completed_at_ms ?? 0,
        ...entries.map((e) => e.completed_at_ms ?? 0),
      ) || rowTimestampMs(row);
      pushIfVisible({
        id,
        kind,
        sessionId: row.id,
        holderId: row.id,
        who,
        tag: isNeedsInput ? "asked" : "notice",
        glyph: isNeedsInput ? "?" : "!",
        text: firstLineText(notice, fallback),
        timestampMs: ts,
        tone: isNeedsInput ? "warning" : "accent",
        opensDialog: false,
        daemonDismissible: target != null,
        dismissAllEligible: true,
        ...(target != null ? { dismissalTarget: target } : {}),
      });
    }

    // 2c. Failed or unreachable sessions.
    if (row.attention === "failed" || row.attention === "unreachable") {
      const isFailed = row.attention === "failed";
      const target = isFailed ? (card ? card.dismissal ?? null : row.notification_dismissal ?? null) : null;
      const failureText = isFailed
        ? formatFailureSummary((row.notification_dismissal as { failure?: { last_error?: string } } | null)?.failure?.last_error)
        : undefined;
      const who = sessionDisplayWho(row.id, opts.sessions, opts.resolveOfficer);
      const id = isFailed ? failureDismissalId(row.id, row) : `unreachable:${row.id}:${rowTimestampMs(row)}`;
      pushIfVisible({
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
        ...(target != null ? { dismissalTarget: target } : {}),
      });
    }
  }

  return items.sort(
    (a, b) =>
      b.timestampMs - a.timestampMs ||
      KIND_RANK[a.kind] - KIND_RANK[b.kind] ||
      a.id.localeCompare(b.id),
  );
}

// ---------------------------------------------------------------------------
// Local dismissal state file (for items with no daemon dismissal)
// ---------------------------------------------------------------------------

const MAX_LOCAL_DISMISSALS = 500;
const LOCAL_DISMISSAL_TTL_MS = 30 * 24 * 60 * 60 * 1000;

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

  dismiss(id: string, now: number = Date.now()): void {
    this.items.set(id, now);
    this.prune(now);
    this.save();
  }

  /**
   * Un-suppress `unreachable:` episodes that are no longer active so a future
   * outage on the same session surfaces again (matching Mjolnir #1444).
   */
  reconcileActive(activeUnreachableIds: ReadonlySet<string>): boolean {
    let changed = false;
    for (const id of [...this.items.keys()]) {
      if (id.startsWith("unreachable:") && !activeUnreachableIds.has(id)) {
        this.items.delete(id);
        changed = true;
      }
    }
    if (changed) this.save();
    return changed;
  }

  private prune(now: number): void {
    const cutoff = now - LOCAL_DISMISSAL_TTL_MS;
    for (const [id, at] of this.items) {
      if (!Number.isFinite(at) || at < cutoff) this.items.delete(id);
    }
    if (this.items.size > MAX_LOCAL_DISMISSALS) {
      const sorted = [...this.items.entries()].sort((a, b) => b[1] - a[1]).slice(0, MAX_LOCAL_DISMISSALS);
      this.items.clear();
      for (const [id, at] of sorted) this.items.set(id, at);
    }
  }

  private load(): void {
    try {
      const raw = JSON.parse(readFileSync(this.filePath, "utf8")) as Partial<PersistedDismissals>;
      if (!raw || !isPlainObject(raw.items)) return;
      const now = this.now();
      for (const [id, at] of Object.entries(raw.items)) {
        if (typeof id === "string" && typeof at === "number" && Number.isFinite(at)) {
          this.items.set(id, at);
        }
      }
      this.prune(now);
    } catch {
      // Missing or unreadable file: start empty.
    }
  }

  private save(): void {
    try {
      const dir = dirname(this.filePath);
      mkdirSync(dir, { recursive: true });
      const payload: PersistedDismissals = {
        version: 1,
        items: Object.fromEntries(this.items),
      };
      const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
      writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", { mode: 0o600 });
      renameSync(tmp, this.filePath);
    } catch {
      // Best-effort persistence: never crash pi on a read-only FS.
    }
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
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
}

/**
 * Rings ASCII BEL (`\x07`) at most once per newly appearing attention item ID,
 * matching Mjolnir's TUI (`terminalGuard.ringBell`):
 * - Items already open on initial connection (initial snapshot + initial
 *   `decision_cards_reset`..`synced`) are seeded without ringing.
 * - New items wait out `[notify] delay_seconds` (default 2 s) and ring only if
 *   the item is still open when the delay elapses.
 * - Skips BEL if `[notify] mode = "off"`, `bell = false`, or this pi's tmux
 *   window is currently active in an attached client.
 * - Never rings on redraws.
 */
export class BellController {
  private readonly seenIds = new Set<string>();
  private readonly pendingTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly activeIds = new Set<string>();
  private readonly readConfig: () => NotifyConfig;
  private readonly isWindowActive: () => Promise<boolean>;
  private readonly writeBell: () => void;
  private readonly beforeBell?: () => void;
  private readonly setTimer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimer: (handle: ReturnType<typeof setTimeout>) => void;
  private stopped = false;

  constructor(opts: BellControllerOptions = {}) {
    this.readConfig = opts.readConfig ?? (() => readNotifyConfig());
    this.isWindowActive = opts.isWindowActive ?? (() => isTmuxWindowActive());
    this.writeBell = opts.writeBell ?? (() => { process.stdout.write("\x07"); });
    this.beforeBell = opts.beforeBell;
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
  observe(items: readonly Pick<AttentionItem, "id">[], baseline: boolean): void {
    if (this.stopped) return;
    const nextActive = new Set(items.map((i) => i.id));
    this.activeIds.clear();
    for (const id of nextActive) this.activeIds.add(id);

    // Cancel pending delay timers for items that vanished before the delay elapsed.
    for (const [id, timer] of this.pendingTimers) {
      if (!nextActive.has(id)) {
        this.clearTimer(timer);
        this.pendingTimers.delete(id);
      }
    }

    if (baseline) {
      for (const id of nextActive) this.seenIds.add(id);
      return;
    }

    const cfg = this.readConfig();
    for (const id of nextActive) {
      if (this.seenIds.has(id)) continue;
      this.seenIds.add(id);
      if (cfg.mode === "off" || !cfg.bell) continue;
      if (cfg.delayMs <= 0) {
        void this.fireIfStillOpen(id);
      } else {
        const handle = this.setTimer(() => {
          this.pendingTimers.delete(id);
          void this.fireIfStillOpen(id);
        }, cfg.delayMs);
        this.pendingTimers.set(id, handle);
      }
    }
  }

  /** Forget pending timers on shutdown. */
  stop(): void {
    this.stopped = true;
    for (const timer of this.pendingTimers.values()) this.clearTimer(timer);
    this.pendingTimers.clear();
    this.activeIds.clear();
  }

  private async fireIfStillOpen(id: string): Promise<void> {
    if (this.stopped || !this.activeIds.has(id)) return;
    const active = await this.isWindowActive().catch(() => false);
    if (this.stopped || !this.activeIds.has(id) || active) return;
    this.beforeBell?.();
    this.writeBell();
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
  now?: () => number;
}

export interface DismissOutcome {
  ok: boolean;
  via: "daemon" | "local" | "error";
  message: string;
}

export async function executeDismissItem(item: AttentionItem, deps: DismissDeps): Promise<DismissOutcome> {
  const req = buildDismissRequest(item);
  const now = deps.now?.() ?? Date.now();
  if (req.kind === "local") {
    deps.localStore.dismiss(item.id, now);
    const note =
      item.kind === "form"
        ? `hid ${item.who}'s form alert locally (/answer still answers it)`
        : item.kind === "review_checkin"
          ? `hid ${item.who}'s review check-in locally (must be answered to unblock review)`
          : `dismissed ${item.who}'s ${item.tag} locally`;
    return { ok: true, via: "local", message: cleanLine(note) };
  }
  try {
    await deps.postAction(req.body!);
    return { ok: true, via: "daemon", message: cleanLine(`dismissed ${item.who}'s ${item.tag}`) };
  } catch (e) {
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
  for (const item of eligible) {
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
  action: "primary" | "dismiss" | "dismiss_all";
  item?: AttentionItem;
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
  theme?: HeaderTheme;
  measure?: MeasureFn;
  truncate?: TruncateFn;
}

/**
 * Render the compact persistent attention strip:
 * - One line per item: `<glyph> <who> · <tag>: <first line>  <age>  [×]`
 *   (real questions/decisions also show `[answer]` / `[decide]` before `[×]`).
 * - Capped to `maxRows` (default 4). Overflow folds into `+N more  [× all]`.
 * - When `>= 2` dismissible items fit with a spare row in `maxRows`, appends a
 *   compact `[× all]` action row.
 * - Produces exact column hitboxes for `primary` (click row), `dismiss` (`[×]`),
 *   and `dismiss_all` (`[× all]`).
 */
export function renderAttentionStrip(
  items: readonly AttentionItem[],
  opts: RenderAttentionStripOptions,
): RenderedAttentionStrip {
  const width = Math.max(1, Math.trunc(opts.width));
  const maxRows = Math.max(0, Math.trunc(opts.maxRows ?? MAX_ATTENTION_ROWS));
  if (!items.length || maxRows === 0) {
    return { lines: [], hits: [], visibleCount: 0, hiddenCount: items.length };
  }
  const now = opts.now ?? Date.now();
  const yOff = opts.screenYOffset ?? 0;
  const theme = opts.theme ?? PLAIN_THEME;
  const measure = opts.measure ?? displayWidth;
  const truncate = opts.truncate ?? truncatePlain;

  const dismissAllCount = items.filter((i) => i.dismissAllEligible).length;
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
    const hint = width >= 54 ? "alt+n dismiss · alt+shift+n all" : "";
    const allLabel = dismissAllCount > 0 ? "[× all]" : "";
    const allW = allLabel ? measure(allLabel) : 0;

    const leftText = [moreLabel, hint].filter(Boolean).join("  ");
    const leftBudget = Math.max(0, width - allW - (allLabel ? 3 : 2));
    const cutLeft = leftText ? truncate(leftText, leftBudget) : "";
    const leftPart = cutLeft ? `  ${cutLeft}` : "  ";
    const leftW = measure(leftPart);

    if (allLabel && leftW + 1 + allW <= width) {
      const gap = width - leftW - allW;
      lines.push(`${theme.fg("dim", leftPart)}${" ".repeat(gap)}${theme.fg("dim", allLabel)}`);
      hits.push({
        y: rowY,
        startX: width - allW,
        endX: width,
        action: "dismiss_all",
      });
    } else {
      lines.push(theme.fg("dim", truncate(leftPart, width)));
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
