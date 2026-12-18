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

export interface TurnRelevanceWire {
  answer: boolean;
  importance: number;
}

export interface NotificationStackEntryWire {
  completed_ordinal: number;
  completed_at_ms?: number;
  published_ordinal?: number;
  message_revision?: number;
  relevance?: TurnRelevanceWire;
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

/** `core.ActivityKind` (`go/internal/core/activity_feed.go:31-41`). */
export type ActivityEntryKindWire =
  | "response"
  | "decision"
  | "completion"
  | "form"
  | "work_complete"
  | "failure"
  | "launch"
  | string;

/** `core.ActivityFeedEntry` (`go/internal/core/activity_feed.go:52-73`). */
export interface ActivityFeedEntryWire {
  answer_dismissed?: boolean;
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

/** `core.ActivityFeed` (`go/internal/core/activity_feed.go:6-15`). */
export interface ActivityFeedWire {
  incarnation: string;
  revision: number;
  read_through_seq: number;
  high_water_seq: number;
  entries: ActivityFeedEntryWire[];
  answers?: ActivityFeedEntryWire[];
}

/**
 * Compute `ReadOrdinal()` (`go/internal/core/attention.go:63-65`):
 * `max(message_revision, published_ordinal, completed_ordinal)`.
 * Absent optional fields are never treated as zero in any comparison.
 */
export function completionReadOrdinal(
  entry: Pick<NotificationStackEntryWire, "completed_ordinal" | "published_ordinal" | "message_revision">,
): number {
  let ord = entry.completed_ordinal;
  if (typeof entry.published_ordinal === "number" && Number.isFinite(entry.published_ordinal) && entry.published_ordinal > ord) {
    ord = entry.published_ordinal;
  }
  if (typeof entry.message_revision === "number" && Number.isFinite(entry.message_revision) && entry.message_revision > ord) {
    ord = entry.message_revision;
  }
  return ord;
}

/**
 * Extract the HTTP query selector for `GET /api/v1/sessions/{id}/notification-message`
 * from a stack entry, returning `undefined` while `"locating"`.
 */
export function selectNoticeMessageSelector(
  entry: Pick<NotificationStackEntryWire, "completed_ordinal" | "message">,
): Record<string, string | number> | undefined {
  if (entry.message === "locating") return undefined;
  if (entry.message !== null && typeof entry.message === "object" && "found" in entry.message) {
    return { message_id: entry.message.found };
  }
  return { through: entry.completed_ordinal };
}

/**
 * Cache key for `GET /api/v1/sessions/{id}/notification-message` responses.
 * Includes `message_revision` when the daemon sends one so resumed named
 * messages refetch updated text, while keeping the HTTP query string strict
 * and leaving v3.13.0 keys (absent `message_revision`) unchanged.
 */
export function buildNoticeMessageCacheKey(
  sessionId: string,
  selector: Record<string, string | number>,
  messageRevision?: number,
): string {
  const query = new URLSearchParams(Object.entries(selector).map(([k, v]) => [k, String(v)])).toString();
  if (typeof messageRevision === "number" && Number.isFinite(messageRevision)) {
    return `${sessionId}?${query}#rev=${messageRevision}`;
  }
  return `${sessionId}?${query}`;
}

function completionBaseIdentity(
  sessionId: string,
  entry: Pick<NotificationStackEntryWire, "completed_ordinal" | "published_ordinal" | "relevance">,
): string {
  const hasPub = typeof entry.published_ordinal === "number" && Number.isFinite(entry.published_ordinal);
  const isAns = entry.relevance?.answer === true;
  return `${sessionId}:ord:${entry.completed_ordinal}${hasPub ? `:pub:${entry.published_ordinal}` : ""}${isAns ? ":ans" : ""}`;
}

/**
 * Stable bell deduplication key for a completion/Answer.
 * - Uses `(sessionId, completed_ordinal, published_ordinal?, answer?)` as its
 *   identity so card-first -> feed `seq` arrival produces the exact same key
 *   (no double-bell), while Answer promotion or a new `published_ordinal`
 *   produces a distinct key.
 * - Appends `:seq:<reslottedSeq>` only when `reslottedSeq` is passed (e.g. a
 *   same-base re-slot to a different `seq` after a `seq` was already bound).
 * - Stays stable across `message_revision` bumps at the same `seq` and stays
 *   `card:<id>:ord:<completed_ordinal>` on v3.13.0 where new fields are absent.
 */
export function completionBellKey(
  sessionId: string,
  entry: Pick<NotificationStackEntryWire, "completed_ordinal" | "published_ordinal" | "relevance">,
  reslottedSeq?: number,
): string {
  const base = `card:${completionBaseIdentity(sessionId, entry)}`;
  if (typeof reslottedSeq === "number" && Number.isFinite(reslottedSeq)) {
    return `${base}:seq:${reslottedSeq}`;
  }
  return base;
}

/**
 * Stable toast/alert deduplication key for a completion/Answer.
 * Mirrors `completionBellKey`: identical key across card-first -> feed `seq`
 * arrival, distinct key on Answer promotion / `published_ordinal` change /
 * re-slotted `seq`, stable across `message_revision` bumps, and
 * `completion:<id>:ord:<completed_ordinal>` on v3.13.0 when new fields are absent.
 */
export function completionAlertKey(
  sessionId: string,
  entry: Pick<NotificationStackEntryWire, "completed_ordinal" | "published_ordinal" | "relevance">,
  reslottedSeq?: number,
): string {
  const base = `completion:${completionBaseIdentity(sessionId, entry)}`;
  if (typeof reslottedSeq === "number" && Number.isFinite(reslottedSeq)) {
    return `${base}:seq:${reslottedSeq}`;
  }
  return base;
}

function mergeCompletionEntry(
  cardEntry: NotificationStackEntryWire,
  feedEntry?: NotificationStackEntryWire,
): NotificationStackEntryWire {
  if (!feedEntry) return cardEntry;
  const pubCard = typeof cardEntry.published_ordinal === "number" && Number.isFinite(cardEntry.published_ordinal) ? cardEntry.published_ordinal : undefined;
  const pubFeed = typeof feedEntry.published_ordinal === "number" && Number.isFinite(feedEntry.published_ordinal) ? feedEntry.published_ordinal : undefined;
  const published_ordinal =
    pubCard !== undefined && pubFeed !== undefined ? Math.max(pubCard, pubFeed) : pubFeed ?? pubCard;

  const revCard = typeof cardEntry.message_revision === "number" && Number.isFinite(cardEntry.message_revision) ? cardEntry.message_revision : undefined;
  const revFeed = typeof feedEntry.message_revision === "number" && Number.isFinite(feedEntry.message_revision) ? feedEntry.message_revision : undefined;
  const message_revision =
    revCard !== undefined && revFeed !== undefined ? Math.max(revCard, revFeed) : revFeed ?? revCard;

  const relevance =
    feedEntry.relevance?.answer === true
      ? feedEntry.relevance
      : cardEntry.relevance?.answer === true
        ? cardEntry.relevance
        : feedEntry.relevance ?? cardEntry.relevance;

  const cardFound = cardEntry.message !== null && typeof cardEntry.message === "object" && "found" in cardEntry.message;
  const feedFound = feedEntry.message !== null && typeof feedEntry.message === "object" && "found" in feedEntry.message;
  const message = feedFound && !cardFound ? feedEntry.message : cardEntry.message;

  const completed_at_ms =
    cardEntry.completed_at_ms ?? feedEntry.completed_at_ms;

  return {
    completed_ordinal: cardEntry.completed_ordinal,
    ...(completed_at_ms !== undefined ? { completed_at_ms } : {}),
    ...(published_ordinal !== undefined ? { published_ordinal } : {}),
    ...(message_revision !== undefined ? { message_revision } : {}),
    ...(relevance !== undefined ? { relevance } : {}),
    ...(cardEntry.kind !== undefined ? { kind: cardEntry.kind } : feedEntry.kind !== undefined ? { kind: feedEntry.kind } : {}),
    message,
  };
}

/**
 * Pick the newest completion entry in publication order:
 * highest `activity_feed` `seq` when known, breaking ties by `completionReadOrdinal`
 * (when any entry carries `published_ordinal` or `message_revision`), then array order.
 */
export function pickNewestCompletionEntry(
  entries: readonly NotificationStackEntryWire[],
  sessionId: string,
  seqForCompletion?: (sessionId: string, completedOrdinal: number) => number | undefined,
): NotificationStackEntryWire | undefined {
  if (entries.length === 0) return undefined;
  let bestIdx = 0;
  let best = entries[0];
  let bestSeq = seqForCompletion?.(sessionId, best.completed_ordinal);
  let bestReadOrd = completionReadOrdinal(best);
  for (let i = 1; i < entries.length; i++) {
    const cur = entries[i];
    const curSeq = seqForCompletion?.(sessionId, cur.completed_ordinal);
    const curReadOrd = completionReadOrdinal(cur);
    let better = false;
    if (curSeq !== undefined && bestSeq !== undefined) {
      if (curSeq !== bestSeq) {
        better = curSeq > bestSeq;
      } else if (curReadOrd !== bestReadOrd) {
        better = curReadOrd > bestReadOrd;
      } else {
        better = i > bestIdx;
      }
    } else if (curSeq !== undefined && bestSeq === undefined) {
      better = curReadOrd >= bestReadOrd;
    } else if (curSeq === undefined && bestSeq !== undefined) {
      better = curReadOrd > bestReadOrd;
    } else if (curReadOrd !== bestReadOrd) {
      better = curReadOrd > bestReadOrd;
    } else {
      better = i > bestIdx;
    }
    if (better) {
      bestIdx = i;
      best = cur;
      bestSeq = curSeq;
      bestReadOrd = curReadOrd;
    }
  }
  return best;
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
  /** True when this completion is a GLiDE-rated Answer (also dismissed via `{ answer: { completed_ordinal } }`). */
  isAnswer?: boolean;
  /** True when this Answer is open in `activity_feed.answers[]` only (already read/evicted in `entries[]`). */
  answerOnly?: boolean;
  /** Underlying `NotificationStackEntryWire` for per-entry notice text fetching (with `message_revision`). */
  completionEntry?: NotificationStackEntryWire;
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
  /** Resolve fetched notification text for a row/entry (e.g. from `GET /sessions/{id}/notification-message`). */
  resolveNoticeText?: (row: AttentionSessionRow, entry?: NotificationStackEntryWire) => string | undefined;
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
  /** v3.13.0+ Activity feed read-frontier tracker (covered-prefix sync, in-memory local hides, and open Answers). */
  activityTracker?: Pick<
    ActivityReadTracker,
    "seqForCompletion" | "isCompletionReadOnDaemon" | "isCompletionLocallyHidden" | "liveWorkCompleteForSession"
  > &
    Partial<
      Pick<
        ActivityReadTracker,
        | "completionEntryForPair"
        | "isCompletionAnswerDismissed"
        | "isAnswerSuppressed"
        | "hasAnswerDismissInFlight"
        | "openAnswersForSession"
        | "effectiveAlertSeq"
      >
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

    // 2b. Non-form notification card entries (inferred prose questions, important notices, and Answers).
    const rawEntries = card?.entries ?? [];
    const openAnswers = opts.activityTracker?.openAnswersForSession?.(row.id) ?? [];
    const openAnswerByOrd = new Map<number, ActivityFeedEntryWire>();
    for (const ans of openAnswers) {
      if (!ans.completion) continue;
      const prev = openAnswerByOrd.get(ans.completion.completed_ordinal);
      if (!prev || ans.seq > prev.seq) openAnswerByOrd.set(ans.completion.completed_ordinal, ans);
    }

    const mergedEntries = rawEntries
      .map((e) => {
        const feedEntry =
          opts.activityTracker?.completionEntryForPair?.(row.id, e.completed_ordinal)?.completion ??
          openAnswerByOrd.get(e.completed_ordinal)?.completion;
        return mergeCompletionEntry(e, feedEntry);
      })
      .filter((e) => {
        if (!opts.activityTracker) return true;
        if (opts.activityTracker.isCompletionReadOnDaemon(row.id, e.completed_ordinal)) return false;
        if (opts.activityTracker.isCompletionAnswerDismissed?.(row.id, e.completed_ordinal)) return false;
        if (e.relevance?.answer === true && opts.activityTracker.isAnswerSuppressed?.(row.id, e.completed_ordinal)) {
          return false;
        }
        return true;
      });
    // Partition unread entries into visible vs locally hidden BEFORE picking the newest
    // entry so an older dismissed entry at a higher completed_ordinal never shadows a
    // newer late-published entry at a lower completed_ordinal (Go sorts card.entries by
    // completed_ordinal ascending).
    const visibleCardEntries = opts.activityTracker
      ? mergedEntries.filter((e) => !opts.activityTracker!.isCompletionLocallyHidden(row.id, e.completed_ordinal, undefined, e))
      : mergedEntries;
    const hiddenCardEntries = opts.activityTracker
      ? mergedEntries.filter((e) => opts.activityTracker!.isCompletionLocallyHidden(row.id, e.completed_ordinal, undefined, e))
      : [];
    const hasCardEntries = mergedEntries.length > 0;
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
    const seqLookup = opts.activityTracker
      ? (sid: string, ord: number) => opts.activityTracker!.seqForCompletion(sid, ord)
      : undefined;
    const emittedAnswerOrdinals = new Set<number>();
    const who = sessionDisplayWho(row.id, opts.sessions, opts.resolveOfficer);
    const previewLine = Array.isArray(row.preview)
      ? row.preview.find((line) => typeof line === "string" && cleanName(line).length > 0)
      : undefined;

    if (hasCardEntries || hasCardDismissal || hasInferredOnly) {
      const target = card ? card.dismissal ?? null : row.notification_dismissal ?? null;
      const emitCardCompletion = (
        entryPool: readonly NotificationStackEntryWire[],
        isTrackerHidden: boolean,
      ): void => {
        const newestEntry =
          entryPool.length > 0 ? pickNewestCompletionEntry(entryPool, row.id, seqLookup) : undefined;
        const openAns = newestEntry ? openAnswerByOrd.get(newestEntry.completed_ordinal) : undefined;
        const isAnswer =
          newestEntry != null && (newestEntry.relevance?.answer === true || openAns !== undefined);
        const wireRated = newestEntry?.relevance != null || openAns !== undefined;
        const assessedKind =
          !wireRated && newestEntry && opts.classifyCompletion ? opts.classifyCompletion(row, newestEntry) : undefined;
        const classificationPending =
          !wireRated && newestEntry != null && opts.isClassificationPending?.(row, newestEntry) === true;
        const isNeedsInput =
          isAnswer ||
          assessedKind === "question" ||
          (newestEntry ? newestEntry.kind === "needs_input" : false) ||
          entryPool.some((e) => e.kind === "needs_input") ||
          (!hasCardEntries && (card?.badge === "needs_input" || row.attention === "needs_input"));
        const kind: AttentionKind = isNeedsInput ? "question" : "important";
        const id = newestEntry
          ? `card:${row.id}:${kind}:${newestEntry.completed_ordinal}`
          : target != null
            ? `card:${row.id}:${kind}:${JSON.stringify(target)}`
            : `attn:${row.id}:${kind}:${row.question_message ?? "current"}`;
        const feedSeq =
          newestEntry && opts.activityTracker
            ? opts.activityTracker.seqForCompletion(row.id, newestEntry.completed_ordinal)
            : undefined;
        const activitySeq =
          feedSeq !== undefined && openAns !== undefined
            ? Math.max(feedSeq, openAns.seq)
            : feedSeq ?? openAns?.seq;
        const alertSeq = newestEntry
          ? opts.activityTracker?.effectiveAlertSeq?.(row.id, newestEntry, activitySeq)
          : undefined;
        const bellKey = newestEntry ? completionBellKey(row.id, newestEntry, alertSeq) : undefined;
        const notice = opts.resolveNoticeText?.(row, newestEntry) ?? previewLine;
        const fallback = isNeedsInput ? "Reply waiting" : "Important update";
        const ts =
          Math.max(
            card?.since_ms ?? 0,
            newestEntry?.completed_at_ms ?? 0,
            openAns?.created_at_ms ?? 0,
            ...entryPool.map((e) => e.completed_at_ms ?? 0),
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
          ...(isAnswer ? { isAnswer: true } : {}),
          ...(newestEntry != null ? { completionEntry: newestEntry } : {}),
        };
        if (newestEntry && isAnswer && !isTrackerHidden) {
          emittedAnswerOrdinals.add(newestEntry.completed_ordinal);
        }
        const isCompletionPending = opts.pendingDismissals?.has(item.id) === true;
        if (isTrackerHidden) {
          if (!seenIds.has(item.id)) {
            seenIds.add(item.id);
            if (!isCompletionPending) hidden.push(item);
          }
        } else {
          const beforeLen = visible.length;
          pushItem(item);
          if (visible.length > beforeLen || isCompletionPending) hasVisibleCompletionForRow = true;
        }
      };

      if (visibleCardEntries.length > 0 || (!hasCardEntries && (hasCardDismissal || hasInferredOnly))) {
        emitCardCompletion(visibleCardEntries, false);
      }
      if (hiddenCardEntries.length > 0) {
        emitCardCompletion(hiddenCardEntries, true);
      }
    }

    // 2b-ans. Open Answers held by the daemon in `activity_feed.answers[]` that were
    // not already represented by a visible card completion above (e.g. already read
    // in Activity, evicted from entries[], notification_card is null, or multiple
    // distinct open Answers on the same session). Deduplicated by completed_ordinal
    // keeping the newest seq.
    if (openAnswerByOrd.size > 0) {
      const remainingAnswers = [...openAnswerByOrd.values()].sort((a, b) => b.seq - a.seq);
      for (const ans of remainingAnswers) {
        const comp = ans.completion;
        if (!comp) continue;
        if (emittedAnswerOrdinals.has(comp.completed_ordinal)) continue;
        emittedAnswerOrdinals.add(comp.completed_ordinal);
        const feedSeq = opts.activityTracker?.seqForCompletion(row.id, comp.completed_ordinal);
        const activitySeq = feedSeq !== undefined ? Math.max(feedSeq, ans.seq) : ans.seq;
        const unreadInFeed =
          feedSeq !== undefined &&
          opts.activityTracker != null &&
          !opts.activityTracker.isCompletionReadOnDaemon(row.id, comp.completed_ordinal);
        const id = `card:${row.id}:question:${comp.completed_ordinal}`;
        const alertSeq = opts.activityTracker?.effectiveAlertSeq?.(row.id, comp, activitySeq);
        const bellKey = completionBellKey(row.id, comp, alertSeq);
        const notice = opts.resolveNoticeText?.(row, comp) ?? previewLine;
        const ts = comp.completed_at_ms || ans.created_at_ms || rowTimestampMs(row);
        const item: AttentionItem = {
          id,
          kind: "question",
          sessionId: row.id,
          holderId: row.id,
          who,
          tag: "reply waiting",
          glyph: "?",
          text: firstLineText(notice, "Reply waiting"),
          timestampMs: ts,
          tone: "warning",
          opensDialog: false,
          daemonDismissible: true,
          dismissAllEligible: true,
          bellEligible: !isRowUnavailableForBell(row),
          bellKey,
          completionOrdinal: comp.completed_ordinal,
          activitySeq,
          isAnswer: true,
          ...(!unreadInFeed ? { answerOnly: true } : {}),
          completionEntry: comp,
          ...(liveWC ? { companionWorkCompleteEpisodeId: liveWC.episodeId } : {}),
        };
        const isCompletionPending = opts.pendingDismissals?.has(item.id) === true;
        const beforeLen = visible.length;
        pushItem(item);
        if (visible.length > beforeLen || isCompletionPending) hasVisibleCompletionForRow = true;
      }
    }

    // 2b-wc. Orphan live `work_complete` entry (session has no visible completion row).
    // Notice styling, no toast and no bell of its own; collapses into a completion row
    // if one is visible or arrives later, and never flashes while an Answer dismissal
    // for this session is still in flight.
    if (liveWC && !hasVisibleCompletionForRow && opts.activityTracker?.hasAnswerDismissInFlight?.(row.id) !== true) {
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
        | "liveWorkCompleteForSession"
        | "beginWorkCompleteDismiss"
        | "finishWorkCompleteDismiss"
        | "runWorkCompleteDismiss"
        | "beginAnswerDismiss"
        | "finishAnswerDismiss"
        | "runAnswerDismiss"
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
 * `work_complete` or `answer` means the notification is already stale/cleared
 * on the daemon (HTTP 409 `"notification is no longer current"`,
 * `go/internal/daemon/daemon_actions.go:122-139`,
 * `go/internal/daemon/daemon_activity_feed.go:529-542`).
 */
export function isStaleWorkCompleteError(err: unknown): boolean {
  if (err && typeof err === "object" && "status" in err && (err as { status?: unknown }).status === 409) {
    return true;
  }
  const msg = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  return /\bno longer current\b/i.test(msg);
}

/** Alias for `isStaleWorkCompleteError` covering both `work_complete` and `answer` 409 responses. */
export const isStaleNotificationError = isStaleWorkCompleteError;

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

/**
 * Build the exact daemon dismissal body for an open Answer
 * (`POST /api/v1/actions`, `go/internal/core/attention.go:186-214`,
 * `go/internal/daemon/daemon_actions.go:122-123`,
 * `go/internal/daemon/daemon_activity_feed.go:529-542`).
 */
export function buildAnswerDismissBody(sessionId: string, completedOrdinal: number): Record<string, unknown> {
  return {
    action: "dismiss-notification",
    session_id: sessionId,
    target: { answer: { completed_ordinal: completedOrdinal } },
  };
}

function workCompleteEpisodeFromTarget(target: unknown): string | undefined {
  if (!isPlainObject(target)) return undefined;
  const wc = target.work_complete;
  if (!isPlainObject(wc)) return undefined;
  return typeof wc.episode_id === "string" && wc.episode_id.length > 0 ? wc.episode_id : undefined;
}

async function invokeAnswerDismiss(
  tracker: DismissDeps["activityTracker"],
  sessionId: string,
  completedOrdinal: number,
  send: () => Promise<unknown>,
): Promise<NotificationDismissResult> {
  if (tracker?.runAnswerDismiss) {
    return tracker.runAnswerDismiss(sessionId, completedOrdinal, send);
  }
  if (tracker?.beginAnswerDismiss && !tracker.beginAnswerDismiss(sessionId, completedOrdinal)) {
    return { ok: true, outcome: "ok" };
  }
  try {
    await send();
    tracker?.finishAnswerDismiss?.(sessionId, completedOrdinal, "ok");
    return { ok: true, outcome: "ok" };
  } catch (err) {
    if (isStaleNotificationError(err)) {
      tracker?.finishAnswerDismiss?.(sessionId, completedOrdinal, "stale");
      return { ok: true, outcome: "stale" };
    }
    tracker?.finishAnswerDismiss?.(sessionId, completedOrdinal, "failed");
    return { ok: false, outcome: "failed", error: err instanceof Error ? err.message : String(err) };
  }
}

async function invokeWorkCompleteDismiss(
  tracker: DismissDeps["activityTracker"],
  sessionId: string,
  episodeId: string,
  send: () => Promise<unknown>,
): Promise<NotificationDismissResult> {
  if (tracker?.runWorkCompleteDismiss) {
    return tracker.runWorkCompleteDismiss(sessionId, episodeId, send);
  }
  if (tracker?.beginWorkCompleteDismiss && !tracker.beginWorkCompleteDismiss(sessionId, episodeId)) {
    return { ok: true, outcome: "ok" };
  }
  try {
    await send();
    tracker?.finishWorkCompleteDismiss?.(sessionId, episodeId, "ok");
    return { ok: true, outcome: "ok" };
  } catch (err) {
    if (isStaleWorkCompleteError(err)) {
      tracker?.finishWorkCompleteDismiss?.(sessionId, episodeId, "stale");
      return { ok: true, outcome: "stale" };
    }
    tracker?.finishWorkCompleteDismiss?.(sessionId, episodeId, "failed");
    return { ok: false, outcome: "failed", error: err instanceof Error ? err.message : String(err) };
  }
}

export async function executeDismissItem(item: AttentionItem, deps: DismissDeps): Promise<DismissOutcome> {
  if (isActivityCompletionItem(item) && deps.activityTracker) {
    const ord = item.completionOrdinal!;
    const companionEpisode =
      item.companionWorkCompleteEpisodeId ?? deps.activityTracker.liveWorkCompleteForSession?.(item.sessionId)?.episodeId;

    if (item.isAnswer === true) {
      const ansRes = await invokeAnswerDismiss(deps.activityTracker, item.sessionId, ord, () =>
        deps.postAction(buildAnswerDismissBody(item.sessionId, ord)),
      );
      if (!ansRes.ok) {
        return {
          ok: false,
          via: "error",
          message: cleanLine(`could not dismiss ${item.who}: ${ansRes.error ?? "request failed"}`),
        };
      }
      if (companionEpisode) {
        const wcRes = await invokeWorkCompleteDismiss(deps.activityTracker, item.sessionId, companionEpisode, () =>
          deps.postAction(buildWorkCompleteDismissBody(item.sessionId, companionEpisode)),
        );
        if (!wcRes.ok || wcRes.outcome === "stale") {
          attentionDebug(
            "companion work_complete dismiss %s for %s (%s): %s",
            wcRes.outcome,
            item.sessionId,
            companionEpisode,
            wcRes.error ?? "",
          );
        }
      }
      if (item.answerOnly === true) {
        return { ok: true, via: "daemon", message: cleanLine(`dismissed ${item.who}'s ${item.tag}`) };
      }
      deps.activityTracker.markCompletionDismissed(item.sessionId, ord, item.activitySeq, item.completionEntry);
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

    deps.activityTracker.markCompletionDismissed(item.sessionId, ord, item.activitySeq, item.completionEntry);
    if (companionEpisode) {
      const wcRes = await invokeWorkCompleteDismiss(deps.activityTracker, item.sessionId, companionEpisode, () =>
        deps.postAction(buildWorkCompleteDismissBody(item.sessionId, companionEpisode)),
      );
      if (!wcRes.ok || wcRes.outcome === "stale") {
        // Tolerate stale/failed companion work_complete so completion dismissal still completes;
        // on non-409 failure the orphan row reappears for retry once the failure is known.
        attentionDebug(
          "companion work_complete dismiss %s for %s (%s): %s",
          wcRes.outcome,
          item.sessionId,
          companionEpisode,
          wcRes.error ?? "",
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
  if (wcEpisode && deps.activityTracker) {
    const wcRes = await invokeWorkCompleteDismiss(deps.activityTracker, item.sessionId, wcEpisode, () =>
      deps.postAction(req.body!),
    );
    if (wcRes.ok) {
      return { ok: true, via: "daemon", message: cleanLine(`dismissed ${item.who}'s ${item.tag}`) };
    }
    return {
      ok: false,
      via: "error",
      message: cleanLine(`could not dismiss ${item.who}: ${wcRes.error ?? "request failed"}`),
    };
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
  const completions: AttentionItem[] = [];
  const others: AttentionItem[] = [];
  for (const item of eligible) {
    if (isActivityCompletionItem(item) && deps.activityTracker) completions.push(item);
    else others.push(item);
  }
  if (completions.length > 0 && deps.activityTracker) {
    const companionCandidates: Array<{ sessionId: string; episodeId: string }> = [];
    const pendingAnswers: Array<{
      item: AttentionItem;
      sessionId: string;
      ordinal: number;
      promise: Promise<NotificationDismissResult>;
    }> = [];
    const seenCompanions = new Set<string>();
    const seenAnswers = new Set<string>();
    let hasNonAnswerOnlyCompletion = false;
    // Mark non-answer completions dismissed and start Answer dismissals
    // synchronously before any await so in-flight Answers are shared with any
    // concurrent caller and no intermediate redraw flashes rows or orphans.
    // Companion work_complete dismissals are deferred until after each session's
    // Answer dismissal succeeds (per-session all-or-nothing).
    for (const item of completions) {
      const ord = item.completionOrdinal!;
      if (item.isAnswer === true) {
        const aKey = `${item.sessionId}:${ord}`;
        if (!seenAnswers.has(aKey)) {
          seenAnswers.add(aKey);
          const promise = invokeAnswerDismiss(deps.activityTracker, item.sessionId, ord, () =>
            deps.postAction(buildAnswerDismissBody(item.sessionId, ord)),
          );
          pendingAnswers.push({ item, sessionId: item.sessionId, ordinal: ord, promise });
        }
      } else {
        hasNonAnswerOnlyCompletion = true;
        deps.activityTracker.markCompletionDismissed(item.sessionId, ord, item.activitySeq, item.completionEntry);
        cleared += 1;
      }
      const companionEpisode =
        item.companionWorkCompleteEpisodeId ?? deps.activityTracker.liveWorkCompleteForSession?.(item.sessionId)?.episodeId;
      if (!companionEpisode) continue;
      const key = `${item.sessionId}:${companionEpisode}`;
      if (seenCompanions.has(key)) continue;
      seenCompanions.add(key);
      companionCandidates.push({ sessionId: item.sessionId, episodeId: companionEpisode });
    }
    const failedAnswerSessions = new Set<string>();
    for (const ans of pendingAnswers) {
      const res = await ans.promise;
      if (!res.ok) {
        failedAnswerSessions.add(ans.sessionId);
        failed += 1;
        const errMsg = cleanLine(`could not dismiss ${ans.item.who}: ${res.error ?? "request failed"}`);
        if (!firstError) firstError = errMsg;
        continue;
      }
      if (ans.item.answerOnly !== true) {
        hasNonAnswerOnlyCompletion = true;
        deps.activityTracker.markCompletionDismissed(
          ans.sessionId,
          ans.ordinal,
          ans.item.activitySeq,
          ans.item.completionEntry,
        );
      }
      cleared += 1;
    }
    for (const companion of companionCandidates) {
      if (failedAnswerSessions.has(companion.sessionId)) continue;
      const wcRes = await invokeWorkCompleteDismiss(
        deps.activityTracker,
        companion.sessionId,
        companion.episodeId,
        () => deps.postAction(buildWorkCompleteDismissBody(companion.sessionId, companion.episodeId)),
      );
      if (!wcRes.ok || wcRes.outcome === "stale") {
        attentionDebug(
          "companion work_complete dismiss %s for %s (%s): %s",
          wcRes.outcome,
          companion.sessionId,
          companion.episodeId,
          wcRes.error ?? "",
        );
      }
    }
    // Dismiss-all (scoped or unscoped) always uses the ordinary covered-prefix
    // rule so open forms, review gates, live failures, and unseen entries are
    // never marked read as collateral damage.
    if (hasNonAnswerOnlyCompletion) {
      await deps.activityTracker.syncRead({ userTriggered: true });
    }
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

  /** Clear backoff state for a session (including per-ordinal slots) whose notification card and Answers vanished. */
  clearSession(sessionId: string): void {
    const prev = this.sessionActiveKey.get(sessionId);
    if (prev !== undefined) {
      this.entries.delete(prev);
      this.sessionActiveKey.delete(sessionId);
    }
    const prefix = `${sessionId}:`;
    for (const [slot, key] of [...this.sessionActiveKey]) {
      if (slot.startsWith(prefix)) {
        this.entries.delete(key);
        this.sessionActiveKey.delete(slot);
      }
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

function parseActivityFeedEntry(item: unknown): ActivityFeedEntryWire | null {
  if (!isPlainObject(item)) return null;
  if (typeof item.seq !== "number" || !Number.isFinite(item.seq) || item.seq < 0) return null;
  if (typeof item.kind !== "string" || !item.kind) return null;
  if (typeof item.session_id !== "string") return null;
  let completion: NotificationStackEntryWire | undefined;
  if (isPlainObject(item.completion) && typeof item.completion.completed_ordinal === "number" && Number.isFinite(item.completion.completed_ordinal)) {
    const c = item.completion;
    let relevance: TurnRelevanceWire | undefined;
    if (isPlainObject(c.relevance) && typeof c.relevance.answer === "boolean") {
      relevance = {
        answer: c.relevance.answer,
        importance: typeof c.relevance.importance === "number" && Number.isFinite(c.relevance.importance) ? c.relevance.importance : 0,
      };
    }
    completion = {
      completed_ordinal: c.completed_ordinal as number,
      ...(typeof c.completed_at_ms === "number" && Number.isFinite(c.completed_at_ms)
        ? { completed_at_ms: c.completed_at_ms }
        : {}),
      ...(typeof c.published_ordinal === "number" && Number.isFinite(c.published_ordinal)
        ? { published_ordinal: c.published_ordinal }
        : {}),
      ...(typeof c.message_revision === "number" && Number.isFinite(c.message_revision)
        ? { message_revision: c.message_revision }
        : {}),
      ...(relevance !== undefined ? { relevance } : {}),
      ...(typeof c.kind === "string" ? { kind: c.kind } : {}),
      message:
        typeof c.message === "string"
          ? c.message
          : isPlainObject(c.message) && typeof c.message.found === "string"
            ? { found: c.message.found }
            : "none",
    };
  }
  return {
    ...(item.answer_dismissed === true ? { answer_dismissed: true } : {}),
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
  };
}

/** Parse `activity_feed` from a v3.13.0+ SSE `snapshot` or `delta` frame. Tolerates unknown fields and unknown kinds. */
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
      const parsed = parseActivityFeedEntry(item);
      if (parsed) entries.push(parsed);
    }
  }
  entries.sort((a, b) => a.seq - b.seq);
  let answers: ActivityFeedEntryWire[] | undefined;
  if (Array.isArray(raw.answers)) {
    answers = [];
    for (const item of raw.answers) {
      const parsed = parseActivityFeedEntry(item);
      if (parsed && parsed.completion) answers.push(parsed);
    }
    answers.sort((a, b) => a.seq - b.seq);
  }
  return {
    incarnation: raw.incarnation,
    revision,
    read_through_seq: readThroughSeq,
    high_water_seq: highWaterSeq,
    entries,
    ...(answers !== undefined ? { answers } : {}),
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
      isAnswerDismissed?: (sessionId: string, completedOrdinal: number) => boolean;
      seqForCompletion?: (sessionId: string, completedOrdinal: number) => number | undefined;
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
      const unread = rawEntries.filter((e) => {
        if (opts?.isReadOnDaemon?.(row.id, e.completed_ordinal)) return false;
        if (opts?.isAnswerDismissed?.(row.id, e.completed_ordinal)) return false;
        return true;
      });
      if (unread.length === 0) {
        this.dropSession(row.id);
        continue;
      }
      const newest = pickNewestCompletionEntry(unread, row.id, opts?.seqForCompletion)!;
      if (newest.kind === "needs_input" || newest.relevance != null) {
        // Explicit wire classification (legacy needs_input or per-message GLiDE relevance)
        // already settles question-vs-notice without fetching /sessions/{id} assessment.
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
/** Hard oldest-first cap on unmatched pre-feed completion dismissals (even for live sessions). */
export const MAX_PENDING_PRE_FEED_DISMISSALS = 256;

export interface NotificationDismissResult {
  ok: boolean;
  outcome: "ok" | "stale" | "failed";
  error?: string;
}

function completionPairKey(sessionId: string, completedOrdinal: number): string {
  return `${sessionId}:${completedOrdinal}`;
}

function workCompleteKey(sessionId: string, episodeId: string): string {
  return `${sessionId}:${episodeId}`;
}

interface PendingPreFeedDismissal {
  sessionId: string;
  completedOrdinal: number;
  publishedOrdinal?: number;
  isAnswer: boolean;
  createdAtHighWaterSeq: number;
}

interface QueuedSyncRequest {
  userTriggered: boolean;
  promise: Promise<ActivitySyncResult>;
  resolve: (res: ActivitySyncResult) => void;
}

const KNOWN_ACTIVITY_KINDS = new Set([
  "launch",
  "response",
  "decision",
  "form",
  "failure",
  "work_complete",
  "completion",
]);

/**
 * Tracks Mjolnir v3.13.0+ global Activity read frontier (`activity_feed`),
 * open Answers (`activity_feed.answers[]`), and in-memory per-process dismissed
 * completions, syncing `POST /api/v1/activity/read` strictly over covered
 * prefixes so pi never collateral-clears open/unseen items.
 *
 * Local completion dismissals are identified strictly by `(incarnation, seq)` —
 * never by `completed_ordinal <= dismissed.through` — so a completion re-slotted
 * at a new `seq` (e.g. promoted to an Answer) or an earlier `completed_ordinal`
 * arriving at a higher `seq` is always treated as a new unseen item.
 *
 * Covered-prefix rules in `seq` order after `read_through_seq`:
 * - `launch`: stepped over (never blocks, never advances alone).
 * - Any entry with `historical: true` (answered form, answered/dismissed
 *   decision, response receipt, dismissed failure, old work_complete): stepped
 *   over (never blocks, never advances alone).
 * - Live `response`: stepped over (receipt; never advances alone).
 * - `decision`: open decision blocks; resolved (absent from open cards or paired
 *   with `response`) stepped over (never advances alone).
 * - `completion`: covered when its exact `seq` was dismissed in pi (advances
 *   `target` strictly to that `seq`, never beyond the last dismissed completion);
 *   a remotely dismissed Answer (`answer_dismissed: true` or cleared from
 *   `answers[]`) is stepped over without advancing alone; otherwise blocks.
 * - Live (non-historical) `form`, `failure`, `work_complete`: blocks.
 * - Unknown future kind: logged quietly once and stepped over (never blocks
 *   forever, never advances `target` alone).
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
  private answers: ActivityFeedEntryWire[] = [];
  private readonly completionSeqByPair = new Map<string, number>();
  private readonly completionEntryByPair = new Map<string, ActivityFeedEntryWire>();
  private readonly answerByPair = new Map<string, ActivityFeedEntryWire>();
  private readonly seenAnswerSeqs = new Set<number>();
  private readonly remotelyDismissedAnswerSeqs = new Set<number>();
  private readonly dismissedSeqs = new Map<number, string>();
  private readonly pendingPreFeedDismissals = new Map<string, PendingPreFeedDismissal>();
  private readonly initialSeqByBaseKey = new Map<string, number>();
  private readonly workCompleteInFlight = new Map<string, Promise<NotificationDismissResult>>();
  private readonly workCompleteDone = new Set<string>();
  private readonly answerDismissInFlight = new Map<string, Promise<NotificationDismissResult>>();
  private readonly answerDismissDone = new Set<string>();
  private readonly seenUnknownKinds = new Set<string>();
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
    this.answers = [];
    this.completionSeqByPair.clear();
    this.completionEntryByPair.clear();
    this.answerByPair.clear();
    this.seenAnswerSeqs.clear();
    this.remotelyDismissedAnswerSeqs.clear();
    this.dismissedSeqs.clear();
    this.pendingPreFeedDismissals.clear();
    this.initialSeqByBaseKey.clear();
    this.workCompleteInFlight.clear();
    this.workCompleteDone.clear();
    this.answerDismissInFlight.clear();
    this.answerDismissDone.clear();
    this.decisionCardsPendingSync = this.isDecisionOpen !== undefined;
    this.syncedHighSeq = 0;
    this.sseHighSeq = 0;
    this.clearFailureState(false);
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
      this.seenAnswerSeqs.clear();
      this.remotelyDismissedAnswerSeqs.clear();
      this.dismissedSeqs.clear();
      this.pendingPreFeedDismissals.clear();
      this.initialSeqByBaseKey.clear();
      this.workCompleteInFlight.clear();
      this.workCompleteDone.clear();
      this.answerDismissInFlight.clear();
      this.answerDismissDone.clear();
      this.syncedHighSeq = 0;
      this.sseHighSeq = 0;
      if (this.isDecisionOpen !== undefined) this.decisionCardsPendingSync = true;
      this.clearFailureState(false);
    }

    const hasExplicitAnswersArray = feed.answers !== undefined;
    this.incarnation = feed.incarnation;
    this.readThroughSeq = feed.read_through_seq;
    this.highWaterSeq = feed.high_water_seq;
    this.entries = feed.entries;
    this.answers = feed.answers ?? [];
    if (fromSse) {
      this.sseHighSeq = Math.max(this.sseHighSeq, this.maxObservedSeq());
    }
    this.completionSeqByPair.clear();
    this.completionEntryByPair.clear();
    this.answerByPair.clear();

    const currentAnswerSeqs = new Set<number>();
    const currentAnswerPairs = new Set<string>();
    for (const ans of this.answers) {
      if (!ans.completion) continue;
      currentAnswerSeqs.add(ans.seq);
      this.seenAnswerSeqs.add(ans.seq);
      const pair = completionPairKey(ans.session_id, ans.completion.completed_ordinal);
      currentAnswerPairs.add(pair);
      const prev = this.answerByPair.get(pair);
      if (!prev || ans.seq > prev.seq) {
        this.answerByPair.set(pair, ans);
      }
    }

    for (const entry of this.entries) {
      if (entry.kind === "completion" && entry.completion) {
        const pair = completionPairKey(entry.session_id, entry.completion.completed_ordinal);
        const prev = this.completionSeqByPair.get(pair);
        if (prev === undefined || entry.seq > prev) {
          this.completionSeqByPair.set(pair, entry.seq);
          this.completionEntryByPair.set(pair, entry);
        }
        if (entry.answer_dismissed === true) {
          this.remotelyDismissedAnswerSeqs.add(entry.seq);
        } else if (this.seenAnswerSeqs.has(entry.seq) && !currentAnswerSeqs.has(entry.seq)) {
          // Previously open in answers[] at this exact seq, now absent -> cleared remotely.
          this.remotelyDismissedAnswerSeqs.add(entry.seq);
        } else if (
          hasExplicitAnswersArray &&
          entry.completion.relevance?.answer === true &&
          !currentAnswerSeqs.has(entry.seq) &&
          !currentAnswerPairs.has(pair)
        ) {
          this.remotelyDismissedAnswerSeqs.add(entry.seq);
        }

        // Bind a pre-feed dismissal ONCE to the exact matching entry (never by <= ordinal,
        // and never across an Answer promotion), then immediately discard the pending record.
        const pending = this.pendingPreFeedDismissals.get(pair);
        if (pending) {
          this.pendingPreFeedDismissals.delete(pair);
          if (this.matchesPreFeedDismissal(pending, entry.completion) && entry.seq > this.readThroughSeq) {
            this.dismissedSeqs.set(entry.seq, entry.session_id);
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
      // Do not synchronously invoke onChange() here: callers may still be applying the session half of the delta.
      this.clearFailureState(false);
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

  private matchesPreFeedDismissal(
    pending: PendingPreFeedDismissal,
    comp: Pick<NotificationStackEntryWire, "completed_ordinal" | "published_ordinal" | "relevance">,
  ): boolean {
    if (comp.completed_ordinal !== pending.completedOrdinal) return false;
    const compPub =
      typeof comp.published_ordinal === "number" && Number.isFinite(comp.published_ordinal)
        ? comp.published_ordinal
        : undefined;
    if (compPub !== pending.publishedOrdinal) return false;
    const compIsAnswer = comp.relevance?.answer === true;
    if (compIsAnswer !== pending.isAnswer) return false;
    return true;
  }

  /**
   * Resolve the re-slotted `seq` suffix for alert/bell deduplication.
   * The first `seq` bound to a `(session, completed_ordinal, published_ordinal?, answer?)`
   * base identity returns `undefined` so card-first -> feed `seq` arrival produces the
   * exact same alert/bell key (one alert per entry). Only a DIFFERENT `seq` observed
   * after one was already bound for that same base identity returns `activitySeq`.
   */
  effectiveAlertSeq(
    sessionId: string,
    entry: Pick<NotificationStackEntryWire, "completed_ordinal" | "published_ordinal" | "relevance">,
    activitySeq?: number,
  ): number | undefined {
    if (typeof activitySeq !== "number" || !Number.isFinite(activitySeq)) return undefined;
    const baseKey = completionBaseIdentity(sessionId, entry);
    const first = this.initialSeqByBaseKey.get(baseKey);
    if (first === undefined) {
      this.initialSeqByBaseKey.set(baseKey, activitySeq);
      this.enforceMapBounds();
      return undefined;
    }
    return first === activitySeq ? undefined : activitySeq;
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
    this.workCompleteInFlight.set(key, Promise.resolve({ ok: true, outcome: "ok" }));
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

  /**
   * Execute or join a single in-flight `work_complete` dismissal for
   * `(sessionId, episodeId)`. Every concurrent caller shares the exact same
   * promise and outcome (2xx/409 -> `ok: true`; any other error -> `ok: false`).
   */
  runWorkCompleteDismiss(
    sessionId: string,
    episodeId: string,
    send: () => Promise<unknown>,
  ): Promise<NotificationDismissResult> {
    if (!episodeId) return Promise.resolve({ ok: true, outcome: "ok" });
    const key = workCompleteKey(sessionId, episodeId);
    if (this.workCompleteDone.has(key)) return Promise.resolve({ ok: true, outcome: "ok" });
    const existing = this.workCompleteInFlight.get(key);
    if (existing) return existing;
    const gen = this.generation;
    let settled = false;
    let promise!: Promise<NotificationDismissResult>;
    promise = (async (): Promise<NotificationDismissResult> => {
      try {
        await send();
        if (this.stopped || gen !== this.generation) {
          return { ok: false, outcome: "failed", error: "activity feed reset" };
        }
        if (this.incarnation === null || this.hasLiveWorkCompleteKey(key)) {
          this.workCompleteDone.add(key);
        }
        return { ok: true, outcome: "ok" };
      } catch (err) {
        if (this.stopped || gen !== this.generation) {
          return { ok: false, outcome: "failed", error: "activity feed reset" };
        }
        if (isStaleWorkCompleteError(err)) {
          if (this.incarnation === null || this.hasLiveWorkCompleteKey(key)) {
            this.workCompleteDone.add(key);
          }
          return { ok: true, outcome: "stale", error: err instanceof Error ? err.message : String(err) };
        }
        return { ok: false, outcome: "failed", error: err instanceof Error ? err.message : String(err) };
      } finally {
        settled = true;
        if (this.workCompleteInFlight.get(key) === promise) {
          this.workCompleteInFlight.delete(key);
        }
      }
    })();
    if (!settled) this.workCompleteInFlight.set(key, promise);
    return promise;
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
   * `work_complete` entry for `sessionId`, if any. Pass `{ includeInFlight: true }`
   * when a caller wants to join an already-in-flight dismissal.
   */
  liveWorkCompleteForSession(
    sessionId: string,
    opts?: { includeInFlight?: boolean },
  ): { seq: number; episodeId: string; createdAtMs: number } | undefined {
    let found: { seq: number; episodeId: string; createdAtMs: number } | undefined;
    const includeInFlight = opts?.includeInFlight === true;
    for (const entry of this.entries) {
      if (
        entry.kind === "work_complete" &&
        entry.historical !== true &&
        entry.session_id === sessionId &&
        typeof entry.episode_id === "string" &&
        entry.episode_id.length > 0 &&
        (includeInFlight
          ? !this.workCompleteDone.has(workCompleteKey(sessionId, entry.episode_id))
          : !this.isWorkCompleteSuppressed(sessionId, entry.episode_id))
      ) {
        if (!found || entry.seq > found.seq) {
          found = { seq: entry.seq, episodeId: entry.episode_id, createdAtMs: entry.created_at_ms };
        }
      }
    }
    return found;
  }

  /** True when an Answer dismissal for `(sessionId, completedOrdinal)` is in flight or confirmed done/stale. */
  isAnswerSuppressed(sessionId: string, completedOrdinal: number): boolean {
    const key = completionPairKey(sessionId, completedOrdinal);
    return this.answerDismissInFlight.has(key) || this.answerDismissDone.has(key);
  }

  /** True when an Answer dismissal for `(sessionId, completedOrdinal)` is confirmed done/stale. */
  isAnswerDismissDone(sessionId: string, completedOrdinal: number): boolean {
    return this.answerDismissDone.has(completionPairKey(sessionId, completedOrdinal));
  }

  /** True when any Answer dismissal for `sessionId` is currently in flight. */
  hasAnswerDismissInFlight(sessionId: string): boolean {
    const prefix = `${sessionId}:`;
    for (const key of this.answerDismissInFlight.keys()) {
      if (key.startsWith(prefix)) return true;
    }
    return false;
  }

  /**
   * Claim sending `POST /api/v1/actions` for an Answer (`{ answer: { completed_ordinal } }`).
   * Returns `false` if already in flight or done so the dismissal is never sent twice.
   */
  beginAnswerDismiss(sessionId: string, completedOrdinal: number): boolean {
    const key = completionPairKey(sessionId, completedOrdinal);
    if (this.answerDismissInFlight.has(key) || this.answerDismissDone.has(key)) return false;
    this.answerDismissInFlight.set(key, Promise.resolve({ ok: true, outcome: "ok" }));
    return true;
  }

  /**
   * Record completion of an Answer dismissal request. `"ok"` and `"stale"` (HTTP 409)
   * suppress rendering and retries until the daemon clears the Answer; `"failed"`
   * releases suppression so the Answer row reappears for retry.
   */
  finishAnswerDismiss(sessionId: string, completedOrdinal: number, outcome: "ok" | "stale" | "failed"): void {
    const key = completionPairKey(sessionId, completedOrdinal);
    this.answerDismissInFlight.delete(key);
    if (outcome === "ok" || outcome === "stale") {
      if (this.incarnation === null || this.hasLiveAnswerKey(key)) {
        this.answerDismissDone.add(key);
      }
    }
  }

  /**
   * Execute or join a single in-flight Answer dismissal for
   * `(sessionId, completedOrdinal)`. Every concurrent caller shares the exact
   * same promise and outcome (2xx/409 -> `ok: true`; any other error -> `ok: false`).
   */
  runAnswerDismiss(
    sessionId: string,
    completedOrdinal: number,
    send: () => Promise<unknown>,
  ): Promise<NotificationDismissResult> {
    const key = completionPairKey(sessionId, completedOrdinal);
    if (this.answerDismissDone.has(key)) return Promise.resolve({ ok: true, outcome: "ok" });
    const existing = this.answerDismissInFlight.get(key);
    if (existing) return existing;
    const gen = this.generation;
    let settled = false;
    let promise!: Promise<NotificationDismissResult>;
    promise = (async (): Promise<NotificationDismissResult> => {
      try {
        await send();
        if (this.stopped || gen !== this.generation) {
          return { ok: false, outcome: "failed", error: "activity feed reset" };
        }
        if (this.incarnation === null || this.hasLiveAnswerKey(key)) {
          this.answerDismissDone.add(key);
        }
        return { ok: true, outcome: "ok" };
      } catch (err) {
        if (this.stopped || gen !== this.generation) {
          return { ok: false, outcome: "failed", error: "activity feed reset" };
        }
        if (isStaleNotificationError(err)) {
          if (this.incarnation === null || this.hasLiveAnswerKey(key)) {
            this.answerDismissDone.add(key);
          }
          attentionDebug(
            "answer dismiss stale (409) for %s ord=%d: %s",
            sessionId,
            completedOrdinal,
            err instanceof Error ? err.message : String(err),
          );
          return { ok: true, outcome: "stale", error: err instanceof Error ? err.message : String(err) };
        }
        return { ok: false, outcome: "failed", error: err instanceof Error ? err.message : String(err) };
      } finally {
        settled = true;
        if (this.answerDismissInFlight.get(key) === promise) {
          this.answerDismissInFlight.delete(key);
        }
      }
    })();
    if (!settled) this.answerDismissInFlight.set(key, promise);
    return promise;
  }

  private hasLiveAnswerKey(key: string): boolean {
    if (this.answerByPair.has(key)) return true;
    const entry = this.completionEntryByPair.get(key);
    return Boolean(
      entry &&
        entry.completion?.relevance?.answer === true &&
        !this.isEntryAnswerDismissed(entry) &&
        entry.seq > this.readThroughSeq,
    );
  }

  private isEntryAnswerDismissed(entry: ActivityFeedEntryWire): boolean {
    return entry.answer_dismissed === true || this.remotelyDismissedAnswerSeqs.has(entry.seq);
  }

  /**
   * Return all open (non-suppressed) Answers from `activity_feed.answers[]`
   * for `sessionId`, deduplicated by `completed_ordinal` keeping the newest `seq`,
   * ordered by `seq` ascending. Pass `{ includeInFlight: true }` when a caller
   * wants to join an already-in-flight Answer dismissal.
   */
  openAnswersForSession(sessionId: string, opts?: { includeInFlight?: boolean }): ActivityFeedEntryWire[] {
    const byOrd = new Map<number, ActivityFeedEntryWire>();
    const includeInFlight = opts?.includeInFlight === true;
    for (const ans of this.answers) {
      if (ans.session_id !== sessionId || !ans.completion) continue;
      if (ans.answer_dismissed === true) continue;
      const ord = ans.completion.completed_ordinal;
      if (includeInFlight ? this.isAnswerDismissDone(sessionId, ord) : this.isAnswerSuppressed(sessionId, ord)) continue;
      const prev = byOrd.get(ord);
      if (!prev || ans.seq > prev.seq) {
        byOrd.set(ord, ans);
      }
    }
    return [...byOrd.values()].sort((a, b) => a.seq - b.seq);
  }

  /** Newest `activity_feed.entries` entry for `(sessionId, completedOrdinal)`, if present. */
  completionEntryForPair(sessionId: string, completedOrdinal: number): ActivityFeedEntryWire | undefined {
    return this.completionEntryByPair.get(completionPairKey(sessionId, completedOrdinal));
  }

  /** True when the daemon cleared this Answer remotely (dismissed in Web/TUI). */
  isCompletionAnswerDismissed(sessionId: string, completedOrdinal: number): boolean {
    const entry = this.completionEntryByPair.get(completionPairKey(sessionId, completedOrdinal));
    if (!entry) return false;
    return this.isEntryAnswerDismissed(entry);
  }

  /** Sequence number in `activity_feed.entries` for `(sessionId, completedOrdinal)`, if present (newest seq). */
  seqForCompletion(sessionId: string, completedOrdinal: number): number | undefined {
    return this.completionSeqByPair.get(completionPairKey(sessionId, completedOrdinal));
  }

  /** True when the daemon's `read_through_seq` already covers this completion's newest `seq`. */
  isCompletionReadOnDaemon(sessionId: string, completedOrdinal: number): boolean {
    const seq = this.seqForCompletion(sessionId, completedOrdinal);
    return seq !== undefined && seq <= this.readThroughSeq;
  }

  /** True when dismissed in this pi process (by exact `seq`, or exact 4-tuple pre-feed match) and still unread on the daemon. */
  isCompletionLocallyHidden(
    sessionId: string,
    completedOrdinal: number,
    seq?: number,
    entry?: Pick<NotificationStackEntryWire, "completed_ordinal" | "published_ordinal" | "relevance">,
  ): boolean {
    if (this.isCompletionReadOnDaemon(sessionId, completedOrdinal)) return false;
    const resolvedSeq =
      typeof seq === "number" && Number.isFinite(seq) ? seq : this.seqForCompletion(sessionId, completedOrdinal);
    if (resolvedSeq !== undefined) {
      return resolvedSeq > this.readThroughSeq && this.dismissedSeqs.has(resolvedSeq);
    }
    const pending = this.pendingPreFeedDismissals.get(completionPairKey(sessionId, completedOrdinal));
    if (!pending) return false;
    if (entry) {
      return this.matchesPreFeedDismissal(pending, entry);
    }
    return true;
  }

  /**
   * Record a local dismissal for the exact completion entry on screen.
   * When its `seq` is known (passed or present in `activity_feed.entries`),
   * records ONLY that exact `seq` (and any superseded older-seq duplicate of
   * the exact same `(sessionId, completedOrdinal)` already present in the feed) —
   * NEVER stores a `completed_ordinal <= through` rule.
   */
  markCompletionDismissed(
    sessionId: string,
    completedOrdinal: number,
    seq?: number,
    entry?: Pick<NotificationStackEntryWire, "published_ordinal" | "relevance">,
  ): void {
    const resolvedSeq =
      typeof seq === "number" && Number.isFinite(seq) ? seq : this.seqForCompletion(sessionId, completedOrdinal);
    const pair = completionPairKey(sessionId, completedOrdinal);
    if (resolvedSeq !== undefined) {
      this.pendingPreFeedDismissals.delete(pair);
      if (resolvedSeq > this.readThroughSeq) {
        this.dismissedSeqs.set(resolvedSeq, sessionId);
      }
      // If a feed currently holds a superseded older-seq duplicate for the exact
      // same (sessionId, completedOrdinal) collapsed under resolvedSeq, cover it too.
      for (const e of this.entries) {
        if (
          e.kind === "completion" &&
          e.session_id === sessionId &&
          e.completion &&
          e.completion.completed_ordinal === completedOrdinal &&
          e.seq <= resolvedSeq &&
          e.seq > this.readThroughSeq
        ) {
          this.dismissedSeqs.set(e.seq, sessionId);
        }
      }
    } else {
      const pub =
        typeof entry?.published_ordinal === "number" && Number.isFinite(entry.published_ordinal)
          ? entry.published_ordinal
          : undefined;
      this.pendingPreFeedDismissals.delete(pair);
      this.pendingPreFeedDismissals.set(pair, {
        sessionId,
        completedOrdinal,
        publishedOrdinal: pub,
        isAnswer: entry?.relevance?.answer === true,
        createdAtHighWaterSeq: this.highWaterSeq,
      });
    }
    this.enforceMapBounds();
  }

  /** Forget local dismissal state for a removed/destroyed session. */
  dropSession(sessionId: string): void {
    const prefix = `${sessionId}:`;
    for (const key of [...this.pendingPreFeedDismissals.keys()]) {
      if (key.startsWith(prefix)) this.pendingPreFeedDismissals.delete(key);
    }
    for (const key of [...this.initialSeqByBaseKey.keys()]) {
      if (key.startsWith(prefix)) this.initialSeqByBaseKey.delete(key);
    }
    for (const key of [...this.workCompleteInFlight.keys()]) {
      if (key.startsWith(prefix)) this.workCompleteInFlight.delete(key);
    }
    for (const key of [...this.workCompleteDone]) {
      if (key.startsWith(prefix)) this.workCompleteDone.delete(key);
    }
    for (const key of [...this.answerDismissInFlight.keys()]) {
      if (key.startsWith(prefix)) this.answerDismissInFlight.delete(key);
    }
    for (const key of [...this.answerDismissDone]) {
      if (key.startsWith(prefix)) this.answerDismissDone.delete(key);
    }
    for (const [seq, owner] of [...this.dismissedSeqs]) {
      if (owner === sessionId) this.dismissedSeqs.delete(seq);
    }
  }

  /** Prune local per-session state for sessions no longer in the live snapshot. */
  pruneSessions(liveSessionIds: ReadonlySet<string>): void {
    this.liveSessions = new Set(liveSessionIds);
    const dead = new Set<string>();
    for (const rec of this.pendingPreFeedDismissals.values()) {
      if (!liveSessionIds.has(rec.sessionId)) dead.add(rec.sessionId);
    }
    for (const key of this.initialSeqByBaseKey.keys()) {
      const idx = key.indexOf(":ord:");
      if (idx > 0) {
        const sid = key.slice(0, idx);
        if (!liveSessionIds.has(sid)) dead.add(sid);
      }
    }
    for (const owner of this.dismissedSeqs.values()) {
      if (!liveSessionIds.has(owner)) dead.add(owner);
    }
    for (const id of dead) {
      this.dropSession(id);
    }
  }

  /** Restore in-memory locally hidden completions for a single session. */
  unhideSession(sessionId: string): boolean {
    let removed = false;
    const prefix = `${sessionId}:`;
    for (const key of [...this.pendingPreFeedDismissals.keys()]) {
      if (key.startsWith(prefix) && this.pendingPreFeedDismissals.delete(key)) {
        removed = true;
      }
    }
    for (const [seq, owner] of [...this.dismissedSeqs]) {
      if (owner === sessionId && this.dismissedSeqs.delete(seq)) {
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
    const count = this.dismissedSeqs.size + this.pendingPreFeedDismissals.size;
    this.dismissedSeqs.clear();
    this.pendingPreFeedDismissals.clear();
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
   * | `completion`    | Always `historical:false` (`:228-229`); cleared by `read_through_seq >= seq` (`:468-491`); Answers re-slot to a new `seq` (`:311-314`). | Unread while `seq > read_through_seq` (`activityFeed.ts:47-52`, TUI `:102-113`); Answers live in `answers[]` until `dismiss-notification`. | Covered ONLY when this exact `seq` was dismissed in pi (advances `target` to `seq`); remotely dismissed Answers (`answer_dismissed: true` / cleared from `answers[]`) stepped over without advancing alone. |
   * | unknown kind    | Future daemon activity kind not in the 7 known kinds above.        | Ignored safely.                                          | Logged once quietly and stepped over (never blocks forever, never advances alone). |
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
        if (this.dismissedSeqs.has(entry.seq)) {
          target = entry.seq;
          continue;
        }
        if (this.isEntryAnswerDismissed(entry)) {
          // Remotely dismissed Answer (Web/TUI Decisions): step over without advancing alone.
          continue;
        }
        break;
      }
      if (entry.kind === "form" || entry.kind === "failure" || entry.kind === "work_complete") {
        // Live (non-historical) form, failure, or work_complete blocks.
        break;
      }
      // Unknown future activity kind: log quietly once and step over (never blocks forever, never advances alone).
      if (!KNOWN_ACTIVITY_KINDS.has(entry.kind) && !this.seenUnknownKinds.has(entry.kind)) {
        this.seenUnknownKinds.add(entry.kind);
        attentionDebug("stepping over unknown activity_feed kind %s at seq=%d", entry.kind, entry.seq);
      }
      continue;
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

  private clearFailureState(notify = true): void {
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
    if (notify && hadNotice && !this.stopped) this.onChange?.();
  }

  private makeTargetKey(target: number): string {
    return `${this.incarnation ?? ""}:${this.readThroughSeq}:${target}`;
  }

  private hasLocalDismissals(): boolean {
    return this.dismissedSeqs.size > 0 || this.pendingPreFeedDismissals.size > 0;
  }

  private pruneReadLocalState(): void {
    const knownSeqs = new Set<number>();
    const liveWorkCompleteKeys = new Set<string>();
    const liveAnswerKeys = new Set<string>();
    for (const entry of this.entries) {
      knownSeqs.add(entry.seq);
      if (entry.kind === "work_complete" && entry.historical !== true && typeof entry.episode_id === "string" && entry.episode_id.length > 0) {
        liveWorkCompleteKeys.add(workCompleteKey(entry.session_id, entry.episode_id));
      }
      if (
        entry.kind === "completion" &&
        entry.completion?.relevance?.answer === true &&
        !this.isEntryAnswerDismissed(entry) &&
        entry.seq > this.readThroughSeq
      ) {
        liveAnswerKeys.add(completionPairKey(entry.session_id, entry.completion.completed_ordinal));
      }
    }
    for (const ans of this.answers) {
      if (ans.completion && ans.answer_dismissed !== true) {
        liveAnswerKeys.add(completionPairKey(ans.session_id, ans.completion.completed_ordinal));
      }
    }

    for (const key of [...this.workCompleteDone]) {
      if (!liveWorkCompleteKeys.has(key)) this.workCompleteDone.delete(key);
    }
    for (const key of [...this.answerDismissDone]) {
      if (!liveAnswerKeys.has(key)) this.answerDismissDone.delete(key);
    }

    // Prune unmatched pre-feed dismissals superseded by a later completion for the same session.
    if (this.pendingPreFeedDismissals.size > 0) {
      for (const [key, pending] of [...this.pendingPreFeedDismissals]) {
        const pendingWatermark = Math.max(
          pending.completedOrdinal,
          pending.publishedOrdinal ?? pending.completedOrdinal,
        );
        const superseded = this.entries.some(
          (entry) =>
            entry.kind === "completion" &&
            entry.session_id === pending.sessionId &&
            entry.completion != null &&
            entry.seq > pending.createdAtHighWaterSeq &&
            (entry.completion.completed_ordinal > pending.completedOrdinal ||
              (typeof entry.completion.published_ordinal === "number" &&
                entry.completion.published_ordinal > pendingWatermark)),
        );
        if (superseded) {
          this.pendingPreFeedDismissals.delete(key);
        }
      }
    }

    for (const seq of [...this.dismissedSeqs.keys()]) {
      if (seq <= this.readThroughSeq || !knownSeqs.has(seq)) {
        this.dismissedSeqs.delete(seq);
      }
    }
    for (const seq of [...this.seenAnswerSeqs]) {
      if (!knownSeqs.has(seq) && !this.answers.some((a) => a.seq === seq)) {
        this.seenAnswerSeqs.delete(seq);
      }
    }
    for (const seq of [...this.remotelyDismissedAnswerSeqs]) {
      if (seq <= this.readThroughSeq || !knownSeqs.has(seq)) {
        this.remotelyDismissedAnswerSeqs.delete(seq);
      }
    }
    this.enforceMapBounds();
  }

  /**
   * Bound local maps:
   * - Unmatched pre-feed dismissals are strictly capped at
   *   `MAX_PENDING_PRE_FEED_DISMISSALS` (256), evicting gone sessions first and
   *   then oldest-first even for live sessions.
   * - `dismissedSeqs` evicts only stale/read entries above `MAX_ACTIVITY_TRACKED_SESSIONS`
   *   (never evicts live unread dismissals).
   * - `initialSeqByBaseKey` evicts oldest non-unread bindings above `MAX_ACTIVITY_TRACKED_SESSIONS * 2`.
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
    if (this.pendingPreFeedDismissals.size > MAX_PENDING_PRE_FEED_DISMISSALS) {
      for (const [key, rec] of [...this.pendingPreFeedDismissals]) {
        if (this.pendingPreFeedDismissals.size <= MAX_PENDING_PRE_FEED_DISMISSALS) break;
        const isLiveSession = this.liveSessions !== null ? this.liveSessions.has(rec.sessionId) : sessionsWithUnreadEntries.has(rec.sessionId);
        if (isLiveSession || sessionsWithUnreadEntries.has(rec.sessionId)) continue;
        this.pendingPreFeedDismissals.delete(key);
      }
      for (const key of [...this.pendingPreFeedDismissals.keys()]) {
        if (this.pendingPreFeedDismissals.size <= MAX_PENDING_PRE_FEED_DISMISSALS) break;
        this.pendingPreFeedDismissals.delete(key);
      }
    }
    if (this.dismissedSeqs.size > MAX_ACTIVITY_TRACKED_SESSIONS) {
      for (const seq of [...this.dismissedSeqs.keys()]) {
        if (this.dismissedSeqs.size <= MAX_ACTIVITY_TRACKED_SESSIONS) break;
        if (seq > this.readThroughSeq && knownUnreadSeqs.has(seq)) continue;
        this.dismissedSeqs.delete(seq);
      }
    }
    const maxInitialSeqEntries = MAX_ACTIVITY_TRACKED_SESSIONS * 2;
    if (this.initialSeqByBaseKey.size > maxInitialSeqEntries) {
      for (const [key, seq] of [...this.initialSeqByBaseKey]) {
        if (this.initialSeqByBaseKey.size <= maxInitialSeqEntries) break;
        if (knownUnreadSeqs.has(seq)) continue;
        this.initialSeqByBaseKey.delete(key);
      }
      for (const key of [...this.initialSeqByBaseKey.keys()]) {
        if (this.initialSeqByBaseKey.size <= maxInitialSeqEntries) break;
        this.initialSeqByBaseKey.delete(key);
      }
    }
    if (this.dismissedSeqs.size > MAX_ACTIVITY_TRACKED_SESSIONS && !this.boundWarned) {
      this.boundWarned = true;
      attentionDebug(
        "ActivityReadTracker local dismissal maps exceeded %d with live entries (pending=%d, seqs=%d); keeping all live state",
        MAX_ACTIVITY_TRACKED_SESSIONS,
        this.pendingPreFeedDismissals.size,
        this.dismissedSeqs.size,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// v3.13.0 effective attention, alert deduplication keys, and toast gate
// ---------------------------------------------------------------------------

export interface EffectiveAttentionOptions {
  activityTracker?: Pick<ActivityReadTracker, "isCompletionReadOnDaemon" | "isCompletionLocallyHidden"> &
    Partial<
      Pick<
        ActivityReadTracker,
        | "seqForCompletion"
        | "completionEntryForPair"
        | "isCompletionAnswerDismissed"
        | "isAnswerSuppressed"
        | "hasAnswerDismissInFlight"
        | "openAnswersForSession"
        | "effectiveAlertSeq"
      >
    >;
  classifyCompletion?: (row: AttentionSessionRow, entry: NotificationStackEntryWire) => CompletionClassification;
  /** Session IDs previously observed with `notifications_ignored: true` (preserved across `detail: false` summary rows). */
  knownIgnored?: ReadonlySet<string>;
}

/**
 * Resolve a row's effective attention state in v3.13.0+:
 * - Upgrades `"important"` (or `"idle"`/`"unread"` with an open Answer in `answers[]`)
 *   to `"needs_input"` when the newest active unread completion is a GLiDE Answer
 *   (`relevance.answer === true` / in `answers[]`), classifies as `"question"`, or
 *   carries legacy `kind: "needs_input"`. Never upgrades a muted session (including
 *   `detail: false` summary rows in `knownIgnored`) via an Answer.
 * - Clears `"important"` to `"idle"` when all completion entries on the card are
 *   already read on daemon, locally hidden in pi, or remotely dismissed (and
 *   `dismissal == null` and no open Answer remains in `answers[]`).
 * - Leaves `"needs_input"`, `"failed"`, `"unreachable"`, `"working"`, `"idle"` unchanged
 *   when no open Answer upgrades them.
 */
export function resolveEffectiveAttention(
  row: AttentionSessionRow | undefined,
  opts?: EffectiveAttentionOptions,
): string {
  if (!row) return "";
  const raw = row.attention ?? "";
  const tracker = opts?.activityTracker;
  const muted = isRowMuted(row, opts?.knownIgnored);
  const openAnswers = !muted ? tracker?.openAnswersForSession?.(row.id) ?? [] : [];
  if (raw === "important") {
    const rawEntries = row.notification_card?.entries ?? [];
    if (rawEntries.length > 0) {
      const openAnswerByOrd = new Map<number, ActivityFeedEntryWire>();
      for (const ans of openAnswers) {
        if (!ans.completion) continue;
        const prev = openAnswerByOrd.get(ans.completion.completed_ordinal);
        if (!prev || ans.seq > prev.seq) openAnswerByOrd.set(ans.completion.completed_ordinal, ans);
      }
      const activeEntries = rawEntries
        .map((e) => {
          const feedEntry =
            tracker?.completionEntryForPair?.(row.id, e.completed_ordinal)?.completion ??
            openAnswerByOrd.get(e.completed_ordinal)?.completion;
          return mergeCompletionEntry(e, feedEntry);
        })
        .filter((e) => {
          if (!tracker) return true;
          if (tracker.isCompletionReadOnDaemon(row.id, e.completed_ordinal)) return false;
          if (tracker.isCompletionAnswerDismissed?.(row.id, e.completed_ordinal)) return false;
          if (e.relevance?.answer === true && tracker.isAnswerSuppressed?.(row.id, e.completed_ordinal)) return false;
          if (tracker.isCompletionLocallyHidden(row.id, e.completed_ordinal, undefined, e)) return false;
          return true;
        });
      if (activeEntries.length === 0 && openAnswers.length === 0 && row.notification_card?.dismissal == null) {
        return "idle";
      }
      if (openAnswers.length > 0) {
        return "needs_input";
      }
      if (activeEntries.length > 0) {
        const seqLookup = tracker?.seqForCompletion
          ? (sid: string, ord: number) => tracker.seqForCompletion!(sid, ord)
          : undefined;
        const newest = pickNewestCompletionEntry(activeEntries, row.id, seqLookup)!;
        const wireRated = newest.relevance != null;
        if (
          (!muted && newest.relevance?.answer === true) ||
          newest.kind === "needs_input" ||
          activeEntries.some((e) => e.kind === "needs_input" || (!muted && e.relevance?.answer === true)) ||
          (!wireRated && opts?.classifyCompletion?.(row, newest) === "question")
        ) {
          return "needs_input";
        }
      }
    } else if (openAnswers.length > 0) {
      return "needs_input";
    }
  } else if (openAnswers.length > 0 && raw !== "failed" && raw !== "unreachable" && raw !== "unknown") {
    return "needs_input";
  }
  return raw;
}

export interface BuildAlertKeyOptions {
  /** Activity tracker used to ignore completions already read on daemon or hidden locally, and read open Answers. */
  activityTracker?: Pick<ActivityReadTracker, "isCompletionReadOnDaemon" | "isCompletionLocallyHidden"> &
    Partial<
      Pick<
        ActivityReadTracker,
        | "seqForCompletion"
        | "completionEntryForPair"
        | "isCompletionAnswerDismissed"
        | "isAnswerSuppressed"
        | "hasAnswerDismissInFlight"
        | "openAnswersForSession"
        | "effectiveAlertSeq"
      >
    >;
  /** Session IDs previously observed with `notifications_ignored: true`. */
  knownIgnored?: ReadonlySet<string>;
}

/**
 * Compute a stable alert deduplication key for a session row.
 *
 * Returns `null` for muted sessions (`notifications_ignored: true` or muted
 * summary rows) and for completions already read on daemon or hidden locally.
 * Keys completions with `completionAlertKey` so:
 * - consecutive `dismissal: null` turns never collide,
 * - card-first -> feed `seq` arrival produces the exact same key (one alert),
 * - promoted Answers (`answer: true` / new `published_ordinal` / re-slotted `seq`)
 *   get a distinct alert key and fire their own toast,
 * - resumed messages at the same `seq` and v3.13.0 notice->question upgrades
 *   keep the same key (no double toast).
 */
export function buildAlertKey(row: AttentionSessionRow, opts?: BuildAlertKeyOptions): string | null {
  if (isRowMuted(row, opts?.knownIgnored)) return null;
  const attention = row.attention ?? "";
  const tracker = opts?.activityTracker;
  const openAnswers = tracker?.openAnswersForSession?.(row.id) ?? [];
  if (!["failed", "unreachable", "needs_input", "important"].includes(attention)) {
    if (openAnswers.length > 0) {
      const newestAns = openAnswers[openAnswers.length - 1];
      if (newestAns.completion) {
        const alertSeq = tracker?.effectiveAlertSeq?.(row.id, newestAns.completion, newestAns.seq);
        return completionAlertKey(row.id, newestAns.completion, alertSeq);
      }
    }
    return null;
  }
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

  const openAnswerByOrd = new Map<number, ActivityFeedEntryWire>();
  for (const ans of openAnswers) {
    if (!ans.completion) continue;
    const prev = openAnswerByOrd.get(ans.completion.completed_ordinal);
    if (!prev || ans.seq > prev.seq) openAnswerByOrd.set(ans.completion.completed_ordinal, ans);
  }
  const rawEntries = row.notification_card?.entries ?? [];
  const activeEntries = rawEntries
    .map((e) => {
      const feedEntry =
        tracker?.completionEntryForPair?.(row.id, e.completed_ordinal)?.completion ??
        openAnswerByOrd.get(e.completed_ordinal)?.completion;
      return mergeCompletionEntry(e, feedEntry);
    })
    .filter((e) => {
      if (!tracker) return true;
      if (tracker.isCompletionReadOnDaemon(row.id, e.completed_ordinal)) return false;
      if (tracker.isCompletionAnswerDismissed?.(row.id, e.completed_ordinal)) return false;
      if (e.relevance?.answer === true && tracker.isAnswerSuppressed?.(row.id, e.completed_ordinal)) return false;
      if (tracker.isCompletionLocallyHidden(row.id, e.completed_ordinal, undefined, e)) return false;
      return true;
    });
  if (activeEntries.length > 0) {
    const seqLookup = tracker?.seqForCompletion
      ? (sid: string, ord: number) => tracker.seqForCompletion!(sid, ord)
      : undefined;
    const newest = pickNewestCompletionEntry(activeEntries, row.id, seqLookup)!;
    const feedSeq = tracker?.seqForCompletion?.(row.id, newest.completed_ordinal);
    const matchingAns = openAnswerByOrd.get(newest.completed_ordinal);
    const seq = feedSeq !== undefined && matchingAns !== undefined ? Math.max(feedSeq, matchingAns.seq) : feedSeq ?? matchingAns?.seq;
    const alertSeq = tracker?.effectiveAlertSeq?.(row.id, newest, seq);
    return completionAlertKey(row.id, newest, alertSeq);
  }
  if (openAnswers.length > 0) {
    const newestAns = openAnswers[openAnswers.length - 1];
    if (newestAns.completion) {
      const alertSeq = tracker?.effectiveAlertSeq?.(row.id, newestAns.completion, newestAns.seq);
      return completionAlertKey(row.id, newestAns.completion, alertSeq);
    }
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
  observeActivityAlerts(): void;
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
 * Shared v3.13.0+ attention/activity coordinator wired directly into `mj.ts`
 * and exercised directly by `activity.v313.test.ts` and `activity.answers.test.ts`.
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
      isAnswerDismissed: (id, ord) => activityTracker.isCompletionAnswerDismissed(id, ord),
      seqForCompletion: (id, ord) => activityTracker.seqForCompletion(id, ord),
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
    const row = opts.sessions.get(sessionId);
    const currentKey = row ? alertKey(row) : null;
    const expectedPrefix = `completion:${sessionId}:ord:${ordinal}`;
    if (currentKey && (currentKey === expectedPrefix || currentKey.startsWith(`${expectedPrefix}:`))) {
      completionAlertGate.notifyClassified(sessionId, currentKey);
    } else {
      completionAlertGate.notifyClassified(sessionId, expectedPrefix);
    }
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
      knownIgnored: opts.knownIgnoredSessions,
    });

  const alertKey = (row: R): string | null =>
    buildAlertKey(row, { activityTracker, knownIgnored: opts.knownIgnoredSessions });

  const observeAlert = (row: R, initial: boolean): void => {
    const scoped = root ? collectScopedSessionIds(opts.sessions, root) : null;
    if (scoped && !scoped.has(row.id)) return;
    const key = row.subagent_parent_id ? null : alertKey(row);
    let pendingClassification = false;
    const prefix = `completion:${row.id}:ord:`;
    if (key && key.startsWith(prefix)) {
      const rest = key.slice(prefix.length);
      const sep = rest.indexOf(":");
      const ord = Number(sep >= 0 ? rest.slice(0, sep) : rest);
      if (Number.isFinite(ord)) pendingClassification = completionClassifier.isPending(row.id, ord);
    }
    if (!initial && key !== null) opts.onPrefetchNoticeText?.(row);
    completionAlertGate.observe(row.id, key, {
      initial,
      delayMs: opts.alertDelayMs(),
      pendingClassification,
    });
  };

  /** Re-evaluate alerts for already-seen sessions after an `activity_feed`-only delta (e.g. promoted Answer). */
  const observeActivityAlerts = (): void => {
    for (const row of opts.sessions.values()) {
      if (completionAlertGate.hasSeen(row.id)) {
        observeAlert(row, false);
      }
    }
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
    // Do NOT evaluate classifier or alerts here: the caller must finish
    // applying the session half of the delta (including `notifications_ignored`)
    // before running `observeClassifierRows()` and `observeActivityAlerts()`.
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
    const openAnswers = activityTracker.openAnswersForSession(row.id, { includeInFlight: true });
    const openAnswerByOrd = new Map<number, ActivityFeedEntryWire>();
    for (const ans of openAnswers) {
      if (!ans.completion) continue;
      const prev = openAnswerByOrd.get(ans.completion.completed_ordinal);
      if (!prev || ans.seq > prev.seq) openAnswerByOrd.set(ans.completion.completed_ordinal, ans);
    }
    const unreadEntries = rawEntries
      .map((e) => {
        const feedEntry =
          activityTracker.completionEntryForPair(row.id, e.completed_ordinal)?.completion ??
          openAnswerByOrd.get(e.completed_ordinal)?.completion;
        return mergeCompletionEntry(e, feedEntry);
      })
      .filter(
        (e) =>
          !activityTracker.isCompletionReadOnDaemon(row.id, e.completed_ordinal) &&
          !activityTracker.isCompletionAnswerDismissed(row.id, e.completed_ordinal) &&
          !(e.relevance?.answer === true && activityTracker.isAnswerDismissDone(row.id, e.completed_ordinal)) &&
          !activityTracker.isCompletionLocallyHidden(row.id, e.completed_ordinal, undefined, e),
      );
    const liveWC = activityTracker.liveWorkCompleteForSession(row.id, { includeInFlight: true });
    if (unreadEntries.length > 0) {
      const newest = pickNewestCompletionEntry(unreadEntries, row.id, (sid, ord) =>
        activityTracker.seqForCompletion(sid, ord),
      )!;
      const seq = activityTracker.seqForCompletion(row.id, newest.completed_ordinal);
      const isAnswer =
        newest.relevance?.answer === true ||
        openAnswerByOrd.has(newest.completed_ordinal);
      if (isAnswer) {
        const ansPromise = activityTracker.runAnswerDismiss(row.id, newest.completed_ordinal, () =>
          opts.request("POST", "/actions", buildAnswerDismissBody(row.id, newest.completed_ordinal)),
        );
        opts.onReconcileAndRefresh();
        const ansRes = await ansPromise;
        if (!ansRes.ok) {
          opts.onReconcileAndRefresh();
          return `could not dismiss: ${ansRes.error ?? "request failed"}`;
        }
      }
      activityTracker.markCompletionDismissed(row.id, newest.completed_ordinal, seq, newest);
      opts.onReconcileAndRefresh();
      if (liveWC) {
        const wcRes = await activityTracker.runWorkCompleteDismiss(row.id, liveWC.episodeId, () =>
          opts.request("POST", "/actions", buildWorkCompleteDismissBody(row.id, liveWC.episodeId)),
        );
        if (!wcRes.ok || wcRes.outcome === "stale") {
          attentionDebug(
            "companion work_complete dismiss %s for %s (%s): %s",
            wcRes.outcome,
            row.id,
            liveWC.episodeId,
            wcRes.error ?? "",
          );
        }
      }
      const sync = await activityTracker.syncRead({ userTriggered: true });
      opts.onReconcileAndRefresh();
      if (sync.synced) return `dismissed ${row.title}'s notification`;
      if (sync.error) return `hid ${row.title}'s notification locally (daemon sync failed: ${sync.error})`;
      return `dismissed ${row.title}'s notification locally (earlier unread activity still open)`;
    }
    if (openAnswers.length > 0) {
      const newestAns = openAnswers[openAnswers.length - 1];
      const ord = newestAns.completion!.completed_ordinal;
      const ansPromise = activityTracker.runAnswerDismiss(row.id, ord, () =>
        opts.request("POST", "/actions", buildAnswerDismissBody(row.id, ord)),
      );
      opts.onReconcileAndRefresh();
      const ansRes = await ansPromise;
      if (!ansRes.ok) {
        opts.onReconcileAndRefresh();
        return `could not dismiss: ${ansRes.error ?? "request failed"}`;
      }
      if (liveWC) {
        const wcRes = await activityTracker.runWorkCompleteDismiss(row.id, liveWC.episodeId, () =>
          opts.request("POST", "/actions", buildWorkCompleteDismissBody(row.id, liveWC.episodeId)),
        );
        if (!wcRes.ok || wcRes.outcome === "stale") {
          attentionDebug(
            "companion work_complete dismiss %s for %s (%s): %s",
            wcRes.outcome,
            row.id,
            liveWC.episodeId,
            wcRes.error ?? "",
          );
        }
      }
      opts.onReconcileAndRefresh();
      return `dismissed ${row.title}'s notification`;
    }
    if (liveWC) {
      const wcPromise = activityTracker.runWorkCompleteDismiss(row.id, liveWC.episodeId, () =>
        opts.request("POST", "/actions", buildWorkCompleteDismissBody(row.id, liveWC.episodeId)),
      );
      opts.onReconcileAndRefresh();
      const wcRes = await wcPromise;
      opts.onReconcileAndRefresh();
      if (wcRes.ok) return `dismissed ${row.title}'s work complete notice`;
      return `could not dismiss: ${wcRes.error ?? "request failed"}`;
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
    observeActivityAlerts,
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
