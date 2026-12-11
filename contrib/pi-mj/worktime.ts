// Per-session turn and total work-time tracking for pi-mj's thread header:
//   - extracts the current turn's start timestamp from Mjolnir's activity_details
//     (and activity_state fallback), matching both the Rust daemon and Go 3.3.0
//   - formats compact durations ("45s", "12m", "1h05m", "1d02h")
//   - sums historical completed turn durations once per session from the
//     transcript's turn boundaries (user prompts + harness-turn markers) paired
//     with `/usage` completion timestamps, then accumulates live turns in memory
//     without ever refetching on a timer
//   - drives a bounded 1 Hz header clock that ticks only while an officer shown
//     in the header is in a turn and makes zero requests or process spawns
//
// Pure and independent of pi so `node --test` can exercise it directly.

export interface ActivityDetailsWire {
  kind?: string;
  turn_started_at_ms?: number;
  step_started_at_ms?: number;
  background_started_at_ms?: number;
  idle_since_ms?: number;
  last_activity_at_ms?: number;
  label?: string;
}

export interface ActivityStateWire {
  state?: string;
  started_at_ms?: number;
  last_activity_at_ms?: number;
  since_ms?: number;
  last_known?: ActivityStateWire;
}

/** Subset of mj.ts's Row needed for current-turn and work-time tracking. */
export interface WorkTimeRow {
  id: string;
  state?: string;
  lifecycle?: string;
  chat_phase?: string;
  activity_details?: ActivityDetailsWire | null;
  activity_state?: ActivityStateWire | null;
  last_activity_at_ms?: number;
}

export interface TranscriptItemWire {
  stable_id: string;
  position: number;
  seq: number;
  role: string;
  created_at_ms: number;
  last_changed_at_ms: number;
}

export interface TranscriptPageWire {
  next_after_seq: number;
  latest_seq: number;
  items: TranscriptItemWire[];
}

export interface UsageTurnWire {
  command_id?: string;
  turn_start_position?: number | null;
  completed_ordinal: number;
  completed_at_ms: number;
}

export interface UsagePageWire {
  next_after_seq: number;
  latest_seq: number;
  turns: UsageTurnWire[];
}

export interface WorkTimeSnapshot {
  /** Elapsed ms on the current turn, or null when not in a turn. */
  turnMs: number | null;
  /** Total ms spent in turns so far (completed + current), or null when unknown and idle. */
  totalMs: number | null;
  /** True when history could not be fully seeded (total renders with leading "≥"). */
  approximate: boolean;
  /** Formatted THIS TURN text ("" when not in a turn). */
  turnText: string;
  /** Formatted TOTAL text ("" when unknown and idle). */
  totalText: string;
}

/** Maximum pages fetched when seeding one session's historical turns (10 * 1000 items). */
export const MAX_SEED_PAGES = 10;

/** Page size for one-time transcript and usage seeding (daemon maximum is 1000). */
export const SEED_PAGE_LIMIT = 1000;

/** Default clock refresh cadence while at least one displayed officer is in a turn. */
export const HEADER_CLOCK_INTERVAL_MS = 1000;

const ELICITATION_REPLY_PREFIX = "elicitation-reply:";
const HARNESS_TURN_PREFIX = "harness-turn:";
const TURN_INTERRUPTED_PREFIX = "system:turn-interrupted:";
const WORK_INTERRUPTED_PREFIX = "system:work-interrupted:";

/** Tolerance when matching a live turn start against a transcript turn-start item. */
const TURN_MATCH_TOLERANCE_MS = 10_000;

const STOPPED_STATES = new Set(["parked", "stopped", "suspended", "error"]);

function finiteNonNeg(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * Format a duration in milliseconds compactly:
 *   < 1 minute  -> "0s", "45s", "59s"
 *   < 1 hour    -> "1m", "12m", "59m"
 *   < 1 day     -> "1h00m", "1h05m", "23h59m"
 *   >= 1 day    -> "1d00h", "2d05h"
 */
export function formatDuration(ms: number): string {
  const safeMs = Number.isFinite(ms) && ms > 0 ? ms : 0;
  const totalSeconds = Math.floor(safeMs / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const totalHours = Math.floor(totalMinutes / 60);
  const remMinutes = totalMinutes % 60;
  if (totalHours < 24) return `${totalHours}h${String(remMinutes).padStart(2, "0")}m`;
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return `${days}d${String(remHours).padStart(2, "0")}h`;
}

/**
 * Extract the epoch-ms start of the session's currently running turn, or `null`
 * when the session is idle, parked, stopped, or only holding background work.
 *
 * Reads `activity_details` first (present on both full and summary viewer rows
 * in Rust and Go 3.3.0), falling back to `activity_state` (unwrapping `unknown`).
 */
export function currentTurnStartedAtMs(row: WorkTimeRow | undefined): number | null {
  if (!row) return null;
  if (row.state && STOPPED_STATES.has(row.state)) return null;
  if (row.lifecycle && row.lifecycle !== "live") return null;
  if (row.chat_phase === "closed") return null;

  const details = row.activity_details;
  if (details && typeof details.kind === "string") {
    if (details.kind === "turn") {
      const start = finiteNonNeg(details.turn_started_at_ms);
      if (start !== null) return start;
    } else if (details.kind === "step") {
      const start = finiteNonNeg(details.step_started_at_ms);
      if (start !== null) return start;
    } else if (details.kind === "idle" || details.kind === "background" || details.kind === "lifecycle") {
      return null;
    }
  }

  let state = row.activity_state ?? undefined;
  for (let depth = 0; state && state.state === "unknown" && depth < 8; depth++) {
    state = state.last_known;
  }
  if (state && (state.state === "turn" || state.state === "tool")) {
    return finiteNonNeg(state.started_at_ms);
  }
  return null;
}

/** Whether a transcript item begins a turn (matching mj-core's `TranscriptItem::is_turn_start`). */
export function isTurnStartItem(item: Pick<TranscriptItemWire, "role" | "stable_id">): boolean {
  if (item.role === "user" && !item.stable_id.startsWith(ELICITATION_REPLY_PREFIX)) return true;
  if (item.stable_id.startsWith(HARNESS_TURN_PREFIX)) return true;
  return false;
}

function isTurnWorkItem(item: Pick<TranscriptItemWire, "role" | "stable_id">): boolean {
  switch (item.role) {
    case "agent":
    case "thought":
    case "tool":
    case "plan":
    case "plan_proposal":
    case "terminal_output":
    case "message":
      return true;
    case "user":
      return item.stable_id.startsWith(ELICITATION_REPLY_PREFIX);
    case "system":
      return item.stable_id.startsWith(TURN_INTERRUPTED_PREFIX) || item.stable_id.startsWith(WORK_INTERRUPTED_PREFIX);
    default:
      return false;
  }
}

export interface SummedTranscriptWork {
  /** Sum of durations (ms) of all completed turns found in the transcript. */
  completedMs: number;
  /** Start timestamp of the newest completed turn summed, or null if none. */
  maxCompletedStartMs: number | null;
  /** Start timestamp of the open turn skipped because it is currently running, or null. */
  openTurnStartMs: number | null;
  /** True when at least one completed turn had neither a /usage record nor a work item (render with "≥"). */
  hasUncountedTurn: boolean;
}

/**
 * Sum completed turn durations from a session's transcript items and optional
 * `/usage` turn records.
 *
 * Each turn begins at a turn-start item (`user` prompt or `harness-turn:*`).
 * Its end timestamp prefers the matching `/usage` record's `completed_at_ms`
 * (exact wall-clock end, even when a turn ends on a tool call like `handback`
 * with no trailing agent text), and falls back to the latest `last_changed_at_ms`
 * among work items within that turn (ignoring idle-gap system notices).
 *
 * - When `activeTurnStartMs` is non-null, every turn start at or after
 *   `activeTurnStartMs - TURN_MATCH_TOLERANCE_MS` is skipped (preventing
 *   double-counting when a mid-turn steering user prompt arrives after the turn
 *   opened).
 * - When a `/usage` record covers through `completed_ordinal`, any mid-turn
 *   steering turn-start at or before that ordinal is skipped as already counted.
 * - Any remaining completed turn with neither a `/usage` record nor a work item
 *   sets `hasUncountedTurn = true` so the caller marks the total approximate ("≥")
 *   rather than silently undercounting.
 */
export function sumTranscriptWorkMs(
  items: readonly TranscriptItemWire[],
  usageTurns: readonly UsageTurnWire[],
  activeTurnStartMs: number | null,
): SummedTranscriptWork {
  if (!items.length) {
    return { completedMs: 0, maxCompletedStartMs: null, openTurnStartMs: null, hasUncountedTurn: false };
  }
  const sorted = [...items].sort((a, b) => a.position - b.position || a.seq - b.seq);
  const starts: Array<{ position: number; startMs: number; index: number }> = [];
  for (let i = 0; i < sorted.length; i++) {
    const item = sorted[i];
    if (isTurnStartItem(item) && finiteNonNeg(item.created_at_ms) !== null) {
      starts.push({ position: item.position, startMs: item.created_at_ms, index: i });
    }
  }
  if (!starts.length) {
    return { completedMs: 0, maxCompletedStartMs: null, openTurnStartMs: null, hasUncountedTurn: false };
  }

  let completedMs = 0;
  let maxCompletedStartMs: number | null = null;
  let openTurnStartMs: number | null = null;
  let hasUncountedTurn = false;
  let coveredThroughOrdinal = -1;

  for (let t = 0; t < starts.length; t++) {
    const cur = starts[t];
    if (cur.position <= coveredThroughOrdinal) {
      continue;
    }

    const nextPos = t + 1 < starts.length ? starts[t + 1].position : Number.POSITIVE_INFINITY;
    const nextIdx = t + 1 < starts.length ? starts[t + 1].index : sorted.length;

    let usageEndMs: number | null = null;
    let usageCompletedOrdinal = -1;
    for (const u of usageTurns) {
      const end = finiteNonNeg(u.completed_at_ms);
      if (end === null) continue;
      const directMatch = typeof u.turn_start_position === "number" && u.turn_start_position === cur.position;
      const rangeMatch =
        u.turn_start_position == null && u.completed_ordinal >= cur.position && u.completed_ordinal < nextPos;
      if (directMatch || rangeMatch) {
        if (usageEndMs === null || end > usageEndMs) usageEndMs = end;
        if (u.completed_ordinal > usageCompletedOrdinal) usageCompletedOrdinal = u.completed_ordinal;
      }
    }

    if (
      activeTurnStartMs !== null &&
      cur.startMs >= activeTurnStartMs - TURN_MATCH_TOLERANCE_MS &&
      (usageEndMs === null || usageEndMs > activeTurnStartMs)
    ) {
      const curDist = Math.abs(cur.startMs - activeTurnStartMs);
      let laterCloser = false;
      for (let k = t + 1; k < starts.length; k++) {
        if (Math.abs(starts[k].startMs - activeTurnStartMs) < curDist) {
          laterCloser = true;
          break;
        }
      }
      if (!laterCloser) {
        openTurnStartMs = cur.startMs;
        break;
      }
    }

    if (usageEndMs !== null && usageCompletedOrdinal > coveredThroughOrdinal) {
      coveredThroughOrdinal = usageCompletedOrdinal;
    }

    let transcriptEndMs: number | null = null;
    if (usageEndMs === null) {
      for (let j = cur.index + 1; j < nextIdx; j++) {
        const item = sorted[j];
        if (!isTurnWorkItem(item)) continue;
        const changed = finiteNonNeg(item.last_changed_at_ms) ?? finiteNonNeg(item.created_at_ms);
        if (changed !== null && (transcriptEndMs === null || changed > transcriptEndMs)) {
          transcriptEndMs = changed;
        }
      }
    }

    const endMs = usageEndMs ?? transcriptEndMs;
    if (endMs === null) {
      hasUncountedTurn = true;
    } else if (endMs > cur.startMs) {
      completedMs += endMs - cur.startMs;
    }
    if (maxCompletedStartMs === null || cur.startMs > maxCompletedStartMs) {
      maxCompletedStartMs = cur.startMs;
    }
  }

  return { completedMs, maxCompletedStartMs, openTurnStartMs, hasUncountedTurn };
}

interface ClosedTurnSpan {
  startMs: number;
  endMs: number;
}

interface SessionWorkEntry {
  status: "unseeded" | "seeding" | "seeded" | "fallback";
  completedMs: number;
  approximate: boolean;
  activeTurnStartMs: number | null;
  closedWhileSeeding: ClosedTurnSpan[];
}

export interface TranscriptFetchOptions {
  /** Include `role=agent` in the transcript query (omitted when `/usage` is non-empty to cut payload ~34%). */
  includeAgent?: boolean;
}

export interface WorkTimeFetcher {
  fetchTranscriptPage(
    sessionId: string,
    afterSeq: number,
    limit: number,
    opts?: TranscriptFetchOptions,
  ): Promise<TranscriptPageWire>;
  fetchUsagePage?(sessionId: string, afterSeq: number, limit: number): Promise<UsagePageWire>;
}

/**
 * Per-session cache of historical completed work time plus live turn tracking.
 *
 * - Seeds each session AT MOST ONCE via `ensureSeeded` when it first appears in
 *   the header (never refetches on a timer or clock tick).
 * - Folds finished turns into `completedMs` locally from feed transitions via
 *   `observeRow`, avoiding double-counting even if a turn closes mid-seed.
 * - Falls back honestly to in-console accumulation with `approximate = true`
 *   (rendering with a leading "≥") whenever historical seeding fails or is truncated.
 */
export class WorkTimeCache {
  private readonly entries = new Map<string, SessionWorkEntry>();
  private readonly fetcher: WorkTimeFetcher;
  private readonly onUpdate?: (sessionId: string) => void;
  private readonly maxPages: number;
  private readonly pageLimit: number;

  constructor(opts: {
    fetcher: WorkTimeFetcher;
    onUpdate?: (sessionId: string) => void;
    maxPages?: number;
    pageLimit?: number;
  }) {
    this.fetcher = opts.fetcher;
    this.onUpdate = opts.onUpdate;
    this.maxPages = Math.max(1, opts.maxPages ?? MAX_SEED_PAGES);
    this.pageLimit = Math.max(1, opts.pageLimit ?? SEED_PAGE_LIMIT);
  }

  private getOrCreate(sessionId: string): SessionWorkEntry {
    let entry = this.entries.get(sessionId);
    if (!entry) {
      entry = {
        status: "unseeded",
        completedMs: 0,
        approximate: false,
        activeTurnStartMs: null,
        closedWhileSeeding: [],
      };
      this.entries.set(sessionId, entry);
    }
    return entry;
  }

  /** Record a live feed update for `row`, folding any turn that just closed. */
  observeRow(row: WorkTimeRow, now: number): void {
    const entry = this.getOrCreate(row.id);
    const turnStart = currentTurnStartedAtMs(row);
    const prevStart = entry.activeTurnStartMs;

    if (prevStart !== null && prevStart !== turnStart) {
      let endMs = now;
      if (turnStart === null) {
        const idleSince = finiteNonNeg(row.activity_details?.idle_since_ms);
        const lastAct = finiteNonNeg(row.last_activity_at_ms);
        if (idleSince !== null && idleSince >= prevStart && idleSince <= now + 5_000) {
          endMs = idleSince;
        } else if (lastAct !== null && lastAct >= prevStart && lastAct <= now + 5_000) {
          endMs = lastAct;
        }
      } else {
        endMs = Math.max(prevStart, Math.min(now, turnStart));
      }
      if (endMs > prevStart) {
        if (entry.status === "seeding") {
          entry.closedWhileSeeding.push({ startMs: prevStart, endMs });
        } else {
          entry.completedMs += endMs - prevStart;
        }
      }
    }

    entry.activeTurnStartMs = turnStart;
  }

  /**
   * Seed historical work time for `sessionId` once when it first appears.
   * Subsequent calls for the same session are no-ops (returns the existing
   * promise or undefined if already settled). Never called on a timer.
   */
  ensureSeeded(sessionId: string, row: WorkTimeRow | undefined, now: number): Promise<void> | undefined {
    if (row) this.observeRow(row, now);
    const entry = this.getOrCreate(sessionId);
    if (entry.status !== "unseeded") return undefined;
    entry.status = "seeding";
    return this.seed(sessionId, entry);
  }

  private async seed(sessionId: string, entry: SessionWorkEntry): Promise<void> {
    try {
      // Fetch `/usage` first (small): when it has turns, omit `role=agent` from
      // the transcript query to save ~34% of bytes; any non-`/usage` turn with
      // no work item sets `hasUncountedTurn` -> "≥" so totals never silently drop.
      const usageResult = this.fetcher.fetchUsagePage
        ? await this.loadAllUsagePages(sessionId)
        : { turns: [], truncated: false };
      if (this.entries.get(sessionId) !== entry) return;
      const includeAgent = usageResult.turns.length === 0;
      const transcriptResult = await this.loadAllTranscriptPages(sessionId, includeAgent);
      // Ignore late results if this session was deleted or cleared while seeding.
      if (this.entries.get(sessionId) !== entry) return;

      const summed = sumTranscriptWorkMs(transcriptResult.items, usageResult.turns, entry.activeTurnStartMs);
      let folded = 0;
      for (const span of entry.closedWhileSeeding) {
        if (
          summed.maxCompletedStartMs === null ||
          span.startMs > summed.maxCompletedStartMs + TURN_MATCH_TOLERANCE_MS
        ) {
          folded += Math.max(0, span.endMs - span.startMs);
        }
      }
      entry.completedMs = summed.completedMs + folded;
      entry.approximate = transcriptResult.truncated || usageResult.truncated || summed.hasUncountedTurn;
      entry.closedWhileSeeding = [];
      entry.status = "seeded";
    } catch {
      if (this.entries.get(sessionId) !== entry) return;
      for (const span of entry.closedWhileSeeding) {
        entry.completedMs += Math.max(0, span.endMs - span.startMs);
      }
      entry.closedWhileSeeding = [];
      entry.approximate = true;
      entry.status = "fallback";
    }
    this.onUpdate?.(sessionId);
  }

  private async loadAllTranscriptPages(
    sessionId: string,
    includeAgent: boolean,
  ): Promise<{ items: TranscriptItemWire[]; truncated: boolean }> {
    const items: TranscriptItemWire[] = [];
    let afterSeq = 0;
    let truncated = false;
    for (let pageIndex = 0; pageIndex < this.maxPages; pageIndex++) {
      const page = await this.fetcher.fetchTranscriptPage(sessionId, afterSeq, this.pageLimit, { includeAgent });
      if (page.items.length) items.push(...page.items);
      if (page.next_after_seq >= page.latest_seq || page.next_after_seq <= afterSeq || !page.items.length) {
        return { items, truncated: false };
      }
      afterSeq = page.next_after_seq;
      if (pageIndex === this.maxPages - 1) truncated = true;
    }
    return { items, truncated };
  }

  private async loadAllUsagePages(sessionId: string): Promise<{ turns: UsageTurnWire[]; truncated: boolean }> {
    if (!this.fetcher.fetchUsagePage) return { turns: [], truncated: false };
    try {
      const turns: UsageTurnWire[] = [];
      let afterSeq = 0;
      let truncated = false;
      for (let pageIndex = 0; pageIndex < this.maxPages; pageIndex++) {
        const page = await this.fetcher.fetchUsagePage(sessionId, afterSeq, this.pageLimit);
        if (page.turns.length) turns.push(...page.turns);
        if (page.next_after_seq >= page.latest_seq || page.next_after_seq <= afterSeq || !page.turns.length) {
          return { turns, truncated: false };
        }
        afterSeq = page.next_after_seq;
        if (pageIndex === this.maxPages - 1) truncated = true;
      }
      return { turns, truncated };
    } catch {
      // Usage is an optional refinement for exact tool-ending turns; fall back cleanly to transcript timestamps.
      return { turns: [], truncated: false };
    }
  }

  /** Pure render-time snapshot: zero I/O, zero network, zero spawns. */
  snapshot(sessionId: string, row: WorkTimeRow | undefined, now: number): WorkTimeSnapshot {
    const entry = this.entries.get(sessionId);
    const turnStart = row ? currentTurnStartedAtMs(row) : (entry?.activeTurnStartMs ?? null);
    const turnMs = turnStart !== null ? Math.max(0, now - turnStart) : null;

    let totalMs: number | null = null;
    let approximate = false;

    if (entry && entry.status === "seeded") {
      totalMs = entry.completedMs + (turnMs ?? 0);
      approximate = entry.approximate;
    } else {
      let base = entry ? entry.completedMs : 0;
      if (entry) {
        for (const span of entry.closedWhileSeeding) base += Math.max(0, span.endMs - span.startMs);
      }
      if (turnMs !== null || base > 0) {
        totalMs = base + (turnMs ?? 0);
        approximate = true;
      }
    }

    const turnText = turnMs !== null ? formatDuration(turnMs) : "";
    const totalText = totalMs !== null ? `${approximate ? "≥" : ""}${formatDuration(totalMs)}` : "";
    return { turnMs, totalMs, approximate, turnText, totalText };
  }

  /** Inspection helper for tests and diagnostics. */
  statusOf(sessionId: string): "unseeded" | "seeding" | "seeded" | "fallback" {
    return this.entries.get(sessionId)?.status ?? "unseeded";
  }

  /**
   * Reset all `"fallback"` entries back to `"unseeded"` so they are re-seeded
   * after the SSE feed reconnects to `"live"`. Preserves accumulated time while
   * re-seeding. Returns how many entries were reset.
   */
  resetFallbacks(): number {
    let reset = 0;
    for (const entry of this.entries.values()) {
      if (entry.status === "fallback") {
        entry.status = "unseeded";
        reset += 1;
      }
    }
    return reset;
  }

  delete(sessionId: string): void {
    this.entries.delete(sessionId);
  }

  clear(): void {
    this.entries.clear();
  }
}

export interface HeaderClockTimers {
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

const DEFAULT_TIMERS: HeaderClockTimers = {
  setInterval: (fn, ms) => {
    const t = setInterval(fn, ms);
    t.unref?.();
    return t;
  },
  clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
};

export interface HeaderClock {
  /** Arm the 1 Hz interval iff at least one displayed officer is in a turn; disarm otherwise. */
  sync(): void;
  /** Stop the interval unconditionally (called on thread close and session shutdown). */
  stop(): void;
  isRunning(): boolean;
}

/**
 * Bounded 1 Hz clock for the thread view header.
 *
 * Runs only while at least one displayed officer (attached officer or an aboard
 * sub-agent) is currently in a turn. On each 1 s tick it recomputes the
 * formatted time signature purely in memory and calls `onTick()` ONLY when the
 * rendered text actually changes — guaranteeing at most 1 render/sec and zero
 * requests or process spawns per tick.
 */
export function createHeaderClock(opts: {
  now: () => number;
  hasActiveTurn: () => boolean;
  clockSignature: (now: number) => string;
  onTick: () => void;
  intervalMs?: number;
  timers?: HeaderClockTimers;
}): HeaderClock {
  const intervalMs = Math.max(100, opts.intervalMs ?? HEADER_CLOCK_INTERVAL_MS);
  const timers = opts.timers ?? DEFAULT_TIMERS;
  let handle: unknown = undefined;
  let lastSig = "";

  const stop = (): void => {
    if (handle !== undefined) {
      timers.clearInterval(handle);
      handle = undefined;
    }
    lastSig = "";
  };

  const tick = (): void => {
    if (!opts.hasActiveTurn()) {
      stop();
      return;
    }
    const sig = opts.clockSignature(opts.now());
    if (sig !== lastSig) {
      lastSig = sig;
      opts.onTick();
    }
  };

  const sync = (): void => {
    if (!opts.hasActiveTurn()) {
      stop();
      return;
    }
    lastSig = opts.clockSignature(opts.now());
    if (handle === undefined) {
      handle = timers.setInterval(tick, intervalMs);
    }
  };

  return {
    sync,
    stop,
    isRunning: () => handle !== undefined,
  };
}
