// Open-question (ACP elicitation) lifecycle guard: closes an open form when
// its request is resolved elsewhere (answered, declined, cancelled, turn ended,
// or session stopped), and checks right before POSTing so Esc or a late submit
// on an already-closed request sends nothing. Kept apart from mj.ts so
// `node --test` can try it without pi (elicitation.test.ts).

/** The fields of a viewer/events Row that report a session's open elicitations. */
export interface ElicitationRow {
  id: string;
  /** False on a summary row (stopped/suspended/not open); absent/true on a full row. */
  detail?: boolean;
  /** Full rows carry the live list (omitted on the wire when empty). */
  pending_elicitations?: { id: string }[];
  /** Summary rows carry only the ids. */
  pending_elicitation_ids?: string[];
}

export interface ElicitationSummary {
  id: string;
}

export type ElicitationAnswer =
  | { action: "accept"; content: Record<string, string | number | boolean | string[]> }
  | { action: "decline" };

/** Minimal daemon surface needed by the watcher and guarded submit. */
export interface ElicitationClient {
  list(sessionId: string, signal?: AbortSignal): Promise<ElicitationSummary[]>;
  respond(sessionId: string, requestId: string, response: ElicitationAnswer): Promise<void>;
}

/**
 * Fallback poll interval (ms) used only while the SSE feed is not live or has
 * not yet observed the open request.
 */
export const FALLBACK_POLL_MS = 1_500;

/**
 * Whether `requestId` is still listed as open on `row` (the holder's row from
 * `/viewer/events?format=changes`).
 *
 * - Missing row (session destroyed/gone): false.
 * - Summary row (`detail === false`, e.g. stopped/suspended): checks `pending_elicitation_ids`.
 * - Full row (`detail !== false`): checks `pending_elicitations` (which serde
 *   omits when empty).
 */
export function isElicitationOpenInRow(row: ElicitationRow | undefined, requestId: string): boolean {
  if (!row) return false;
  if (row.detail === false) {
    return Array.isArray(row.pending_elicitation_ids) && row.pending_elicitation_ids.includes(requestId);
  }
  return Array.isArray(row.pending_elicitations) && row.pending_elicitations.some((r) => r.id === requestId);
}

/**
 * HTTP status codes from the daemon meaning the elicitation (or its session)
 * is already gone: 404 (unknown elicitation/session), 409 (conflict / state
 * changed), 410 (gone).
 */
export function isAlreadyResolvedError(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("status" in error)) return false;
  const status = (error as { status?: unknown }).status;
  return status === 404 || status === 409 || status === 410;
}

/**
 * Check via `GET /sessions/{id}/elicitations` whether `requestId` is still
 * open. Returns `false` if absent or if the daemon answers 404/409/410; other
 * errors are rethrown.
 */
export async function isElicitationStillOpen(
  list: ElicitationClient["list"],
  sessionId: string,
  requestId: string,
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    const open = (await list(sessionId, signal)) ?? [];
    return open.some((r) => r.id === requestId);
  } catch (e) {
    if (isAlreadyResolvedError(e)) return false;
    throw e;
  }
}

export interface ElicitationWatchOptions {
  sessionId: string;
  requestId: string;
  /** Current holder row from the viewer/events SSE stream, if any. */
  getRow: () => ElicitationRow | undefined;
  /** Whether the viewer/events SSE stream is currently live. */
  isFeedLive: () => boolean;
  /** Fallback check via `GET /sessions/{id}/elicitations`. */
  list: (sessionId: string, signal?: AbortSignal) => Promise<ElicitationSummary[]>;
  /** Called once if the request closes elsewhere while being watched. */
  onClosedElsewhere?: () => void;
  pollMs?: number;
}

export interface ElicitationWatch {
  /** Aborted as soon as the request is observed to be no longer open. */
  readonly signal: AbortSignal;
  /** True once closed because the request disappeared from the daemon. */
  readonly closedElsewhere: boolean;
  /** Notify the watcher that the SSE stream updated rows or live state. */
  sync(): void;
  /** Stop watching and clear any pending fallback poll. */
  stop(): void;
}

/**
 * Watch an open elicitation while its form is on screen.
 *
 * Uses the existing `/viewer/events?format=changes` SSE state whenever the feed
 * is live and has observed the request (`seenInFeed`), so resolution elsewhere
 * aborts the form immediately with zero extra polling. While the feed is
 * disconnected or has not yet caught up to this request, falls back to a light
 * `GET /sessions/{id}/elicitations` poll that stops as soon as the feed catches
 * up or the form closes.
 */
export function watchOpenElicitation(opts: ElicitationWatchOptions): ElicitationWatch {
  const pollMs = opts.pollMs ?? FALLBACK_POLL_MS;
  const formAbort = new AbortController();
  const pollAbort = new AbortController();
  let stopped = false;
  let closedElsewhere = false;
  let seenInFeed = isElicitationOpenInRow(opts.getRow(), opts.requestId);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let polling = false;

  const clearTimer = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const closeElsewhere = (): void => {
    if (stopped || closedElsewhere) return;
    closedElsewhere = true;
    stopped = true;
    clearTimer();
    pollAbort.abort();
    formAbort.abort();
    opts.onClosedElsewhere?.();
  };

  const needsPoll = (): boolean => !stopped && (!opts.isFeedLive() || !seenInFeed);

  const schedulePoll = (): void => {
    if (!needsPoll() || polling || timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      void runPoll();
    }, pollMs);
  };

  const runPoll = async (): Promise<void> => {
    if (!needsPoll() || polling) return;
    polling = true;
    try {
      const stillOpen = await isElicitationStillOpen(opts.list, opts.sessionId, opts.requestId, pollAbort.signal);
      if (stopped) return;
      if (!stillOpen) {
        closeElsewhere();
        return;
      }
    } catch {
      // Transient error (network hiccup, 503): keep watching and try again on the next tick.
      if (stopped) return;
    } finally {
      polling = false;
    }
    if (needsPoll()) schedulePoll();
  };

  const sync = (): void => {
    if (stopped) return;
    const open = isElicitationOpenInRow(opts.getRow(), opts.requestId);
    if (open) {
      seenInFeed = true;
    } else if (seenInFeed) {
      closeElsewhere();
      return;
    }
    if (needsPoll()) schedulePoll();
    else clearTimer();
  };

  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    clearTimer();
    pollAbort.abort();
  };

  if (needsPoll()) schedulePoll();

  return {
    get signal() {
      return formAbort.signal;
    },
    get closedElsewhere() {
      return closedElsewhere;
    },
    sync,
    stop,
  };
}

export type SubmitOutcome = { kind: "submitted" } | { kind: "already_resolved" };

/**
 * Verify the elicitation is still open right before POSTing, then send
 * `response`. If the request is already closed (absent from the live list, or
 * the daemon answers 404/409/410 on GET or POST), returns `already_resolved`
 * quietly without POSTing when the pre-check finds it closed. Other errors are
 * rethrown.
 */
export async function submitElicitationIfOpen(
  client: ElicitationClient,
  sessionId: string,
  requestId: string,
  response: ElicitationAnswer,
): Promise<SubmitOutcome> {
  const stillOpen = await isElicitationStillOpen((id, sig) => client.list(id, sig), sessionId, requestId);
  if (!stillOpen) {
    return { kind: "already_resolved" };
  }
  try {
    await client.respond(sessionId, requestId, response);
  } catch (e) {
    if (isAlreadyResolvedError(e)) return { kind: "already_resolved" };
    throw e;
  }
  return { kind: "submitted" };
}

export type ElicitationOutcome =
  | { kind: "answered" }
  | { kind: "declined" }
  | { kind: "answered_elsewhere" }
  | { kind: "already_resolved" };

export interface RunGuardedElicitationOptions {
  client: ElicitationClient;
  sessionId: string;
  requestId: string;
  getRow: () => ElicitationRow | undefined;
  isFeedLive: () => boolean;
  onWatch?: (watch: ElicitationWatch | undefined) => void;
  fill: (
    signal: AbortSignal,
  ) => Promise<Record<string, string | number | boolean | string[]> | "decline" | "closed" | undefined>;
  pollMs?: number;
}

/**
 * Run one question form under the live-watcher + pre-POST guard.
 *
 * - Closes `fill` via `signal` as soon as the daemon drops the request, sending
 *   nothing and returning `{ kind: "answered_elsewhere" }`.
 * - On submit or Esc (`undefined` -> decline), verifies the request is still
 *   open before POSTing and treats 404/409/410 as `{ kind: "already_resolved" }`.
 */
export async function runGuardedElicitation(opts: RunGuardedElicitationOptions): Promise<ElicitationOutcome> {
  const watch = watchOpenElicitation({
    sessionId: opts.sessionId,
    requestId: opts.requestId,
    getRow: opts.getRow,
    isFeedLive: opts.isFeedLive,
    list: (id, signal) => opts.client.list(id, signal),
    pollMs: opts.pollMs,
  });
  opts.onWatch?.(watch);
  let filled: Record<string, string | number | boolean | string[]> | "decline" | "closed" | undefined;
  try {
    filled = await opts.fill(watch.signal);
  } catch (e) {
    if (watch.closedElsewhere) return { kind: "answered_elsewhere" };
    throw e;
  } finally {
    opts.onWatch?.(undefined);
    watch.stop();
  }
  if (watch.closedElsewhere || filled === "closed") {
    return { kind: "answered_elsewhere" };
  }
  const choice = filled ?? "decline";
  const response: ElicitationAnswer =
    choice === "decline" ? { action: "decline" } : { action: "accept", content: choice };
  const outcome = await submitElicitationIfOpen(opts.client, opts.sessionId, opts.requestId, response);
  if (outcome.kind === "already_resolved") {
    return { kind: "already_resolved" };
  }
  return { kind: choice === "decline" ? "declined" : "answered" };
}
