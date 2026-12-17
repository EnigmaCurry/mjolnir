// Viewer SSE feed parsing and frame classification for `GET /api/v1/viewer/events?format=changes`.
//
// Mjolnir v3.1.0 emits `snapshot`, `delta`, and `reset_required` on `event: runtime`.
// Mjolnir v3.3.0 also emits decision-card frames (`decision_cards_reset`,
// `decision_cards_batch`, `decision_card`, `decision_cards_synced`,
// `decision_card_removed`) on the same `event: runtime` stream right after
// every snapshot and on card changes.

import { debuglog } from "node:util";
import { cleanName } from "./display.ts";

const defaultDebug = debuglog("pi-mj");

export interface FeedCursor {
  incarnation: string;
  sequence: number;
}

export interface FeedWorkspace {
  id: string;
  name: string;
}

export interface FeedConversationVersion {
  latest_seq: number;
  presentation_key: string;
}

export interface SnapshotFrame<R> {
  kind: "snapshot";
  cursor: FeedCursor;
  snapshot: {
    sessions: R[];
    workspaces?: FeedWorkspace[];
    interned?: Record<string, unknown>;
    activity_feed?: unknown;
  };
  conversation_versions?: Record<string, FeedConversationVersion>;
}

export interface DeltaFrame<R> {
  kind: "delta";
  from: FeedCursor;
  cursor: FeedCursor;
  metadata?: { workspaces?: FeedWorkspace[]; activity_feed?: unknown };
  sessions: [string, R | null][];
  interned?: Record<string, unknown>;
  conversation_versions?: Record<string, FeedConversationVersion>;
  decision_cards_changed?: boolean;
  suspended_sessions_changed?: boolean;
  children_changed_parents?: string[];
}

export type KnownIgnoredFrameKind =
  | "decision_cards_reset"
  | "decision_cards_batch"
  | "decision_card"
  | "decision_cards_synced"
  | "decision_card_removed";

export type FeedFrame<R> =
  | SnapshotFrame<R>
  | DeltaFrame<R>
  | { kind: "reset_required" }
  | { kind: KnownIgnoredFrameKind };

/** Frame kinds Mjolnir v3.3.0+ emits on `event: runtime` that pi-mj does not render. */
export const KNOWN_IGNORED_FRAME_KINDS: ReadonlySet<string> = new Set([
  "decision_cards_reset",
  "decision_cards_batch",
  "decision_card",
  "decision_cards_synced",
  "decision_card_removed",
]);

export type ClassifiedFrame<R> =
  | { action: "snapshot"; frame: SnapshotFrame<R> }
  | { action: "delta"; frame: DeltaFrame<R> }
  | { action: "resync"; reason: string }
  | { action: "ignore"; kind: string };

export interface ClassifyOptions {
  seenUnknownKinds?: Set<string>;
  debug?: (message: string) => void;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isValidCursor(value: unknown): value is FeedCursor {
  if (!isPlainObject(value)) return false;
  return (
    typeof value.incarnation === "string" &&
    value.incarnation.length > 0 &&
    typeof value.sequence === "number" &&
    Number.isFinite(value.sequence)
  );
}

function isValidWorkspaces(value: unknown): value is FeedWorkspace[] {
  return (
    Array.isArray(value) &&
    value.every((w) => isPlainObject(w) && typeof w.id === "string" && typeof w.name === "string")
  );
}

function isValidConversationVersions(value: unknown): boolean {
  if (value === undefined) return true;
  if (!isPlainObject(value)) return false;
  for (const v of Object.values(value)) {
    if (
      !isPlainObject(v) ||
      typeof v.latest_seq !== "number" ||
      !Number.isFinite(v.latest_seq) ||
      typeof v.presentation_key !== "string"
    ) {
      return false;
    }
  }
  return true;
}

function isValidSessionRow(value: unknown): boolean {
  return isPlainObject(value) && typeof value.id === "string" && value.id.length > 0;
}

function isValidSnapshotFrame<R>(frame: Record<string, unknown>): frame is SnapshotFrame<R> & Record<string, unknown> {
  if (frame.kind !== "snapshot") return false;
  if (!isValidCursor(frame.cursor)) return false;
  if (!isPlainObject(frame.snapshot)) return false;
  if (!Array.isArray(frame.snapshot.sessions)) return false;
  if (!frame.snapshot.sessions.every(isValidSessionRow)) return false;
  if (frame.snapshot.workspaces !== undefined && !isValidWorkspaces(frame.snapshot.workspaces)) return false;
  if (frame.snapshot.interned !== undefined && !isPlainObject(frame.snapshot.interned)) return false;
  if (!isValidConversationVersions(frame.conversation_versions)) return false;
  return true;
}

function isValidDeltaFrame<R>(frame: Record<string, unknown>): frame is DeltaFrame<R> & Record<string, unknown> {
  if (frame.kind !== "delta") return false;
  if (!isValidCursor(frame.from)) return false;
  if (!isValidCursor(frame.cursor)) return false;
  if (!Array.isArray(frame.sessions)) return false;
  for (const entry of frame.sessions) {
    if (!Array.isArray(entry) || entry.length !== 2) return false;
    if (typeof entry[0] !== "string") return false;
    if (entry[1] !== null && !isValidSessionRow(entry[1])) return false;
  }
  if (frame.metadata !== undefined) {
    if (!isPlainObject(frame.metadata)) return false;
    if (frame.metadata.workspaces !== undefined && !isValidWorkspaces(frame.metadata.workspaces)) return false;
  }
  if (frame.interned !== undefined && !isPlainObject(frame.interned)) return false;
  if (frame.suspended_sessions_changed !== undefined && typeof frame.suspended_sessions_changed !== "boolean") return false;
  if (
    frame.children_changed_parents !== undefined &&
    (!Array.isArray(frame.children_changed_parents) ||
      !frame.children_changed_parents.every((p) => typeof p === "string" && p.length > 0))
  ) {
    return false;
  }
  if (!isValidConversationVersions(frame.conversation_versions)) return false;
  return true;
}

/**
 * Classify one decoded JSON payload from the viewer SSE `runtime` event.
 *
 * - `snapshot`, `reset_required`, and `delta` are dispatched explicitly.
 * - A `delta` (or `snapshot`) missing required fields triggers `resync` rather
 *   than throwing.
 * - Every other kind (known v3.3.0 decision-card frames or future unknown
 *   kinds) returns `ignore` without throwing; unknown kinds log once at debug
 *   level per distinct kind.
 */
export function classifyFrame<R>(
  frame: unknown,
  cursor: FeedCursor | null,
  options: ClassifyOptions = {},
): ClassifiedFrame<R> {
  const debug = options.debug ?? ((msg: string) => defaultDebug("%s", msg));
  const seen = options.seenUnknownKinds;
  const logUnknownOnce = (kind: string) => {
    if (seen) {
      if (seen.has(kind)) return;
      seen.add(kind);
    }
    debug(`viewer SSE: ignoring unknown frame kind "${cleanName(kind)}"`);
  };

  if (!isPlainObject(frame) || typeof frame.kind !== "string" || frame.kind.length === 0) {
    logUnknownOnce("<missing>");
    return { action: "ignore", kind: "<missing>" };
  }

  switch (frame.kind) {
    case "reset_required":
      return { action: "resync", reason: "reset required" };

    case "snapshot":
      if (!isValidSnapshotFrame<R>(frame)) {
        return { action: "resync", reason: "malformed snapshot" };
      }
      return { action: "snapshot", frame };

    case "delta":
      if (!isValidDeltaFrame<R>(frame)) {
        return { action: "resync", reason: "malformed delta" };
      }
      if (
        cursor &&
        (frame.from.incarnation !== cursor.incarnation || frame.from.sequence !== cursor.sequence)
      ) {
        return { action: "resync", reason: "missed a change" };
      }
      return { action: "delta", frame };

    default:
      if (!KNOWN_IGNORED_FRAME_KINDS.has(frame.kind)) {
        logUnknownOnce(frame.kind);
      }
      return { action: "ignore", kind: frame.kind };
  }
}

export interface SseParserOptions {
  seenUnknownEvents?: Set<string>;
  debug?: (message: string) => void;
}

/**
 * Incremental SSE parser for `GET /api/v1/viewer/events?format=changes`.
 * Only `event: runtime` blocks with non-empty `data:` are decoded and yielded;
 * keep-alive comments and any other SSE event names are ignored without
 * throwing (unexpected non-runtime event names log once at debug level).
 */
export class SseParser {
  private buffer = "";
  private readonly seenUnknownEvents: Set<string>;
  private readonly debug: (message: string) => void;

  constructor(options: SseParserOptions = {}) {
    this.seenUnknownEvents = options.seenUnknownEvents ?? new Set<string>();
    this.debug = options.debug ?? ((msg: string) => defaultDebug("%s", msg));
  }

  push(chunk: string): unknown[] {
    this.buffer += chunk.replace(/\r\n/g, "\n");
    const frames: unknown[] = [];
    let split: number;
    while ((split = this.buffer.indexOf("\n\n")) >= 0) {
      const block = this.buffer.slice(0, split);
      this.buffer = this.buffer.slice(split + 2);
      let event = "message";
      const data: string[] = [];
      for (const line of block.split("\n")) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
      }
      if (!data.length) continue;
      if (event !== "runtime") {
        if (!this.seenUnknownEvents.has(event)) {
          this.seenUnknownEvents.add(event);
          this.debug(`viewer SSE: ignoring non-runtime event "${cleanName(event)}"`);
        }
        continue;
      }
      try {
        frames.push(JSON.parse(data.join("\n")));
      } catch {
        this.debug("viewer SSE: ignoring malformed JSON payload");
      }
    }
    return frames;
  }
}

/**
 * Minimal in-memory feed state mirroring `mj.ts`'s `sessions`/`workspaces`/
 * `versions`/`cursor` bookkeeping, for deterministic end-to-end tests of the
 * SSE parser + frame classifier.
 */
export class FeedModel<R extends { id: string }> {
  readonly sessions = new Map<string, R>();
  readonly workspaces = new Map<string, string>();
  readonly versions = new Map<string, number>();
  readonly seenUnknownKinds = new Set<string>();
  cursor: FeedCursor | null = null;
  private readonly debug?: (message: string) => void;

  constructor(options: { debug?: (message: string) => void } = {}) {
    this.debug = options.debug;
  }

  apply(frame: unknown): { status: "applied" | "ignored" | "resync"; reason?: string; kind?: string } {
    const classified = classifyFrame<R>(frame, this.cursor, {
      seenUnknownKinds: this.seenUnknownKinds,
      debug: this.debug,
    });
    if (classified.action === "resync") {
      this.cursor = null;
      return { status: "resync", reason: classified.reason };
    }
    if (classified.action === "ignore") {
      return { status: "ignored", kind: classified.kind };
    }
    if (classified.action === "snapshot") {
      this.sessions.clear();
      for (const row of classified.frame.snapshot.sessions) {
        this.sessions.set(row.id, row);
      }
      this.workspaces.clear();
      for (const w of classified.frame.snapshot.workspaces ?? []) {
        this.workspaces.set(w.id, w.name);
      }
    } else {
      for (const [id, row] of classified.frame.sessions) {
        if (row) this.sessions.set(id, row);
        else this.sessions.delete(id);
      }
      if (classified.frame.metadata?.workspaces) {
        this.workspaces.clear();
        for (const w of classified.frame.metadata.workspaces) {
          this.workspaces.set(w.id, w.name);
        }
      }
    }
    this.cursor = classified.frame.cursor;
    for (const [id, version] of Object.entries(classified.frame.conversation_versions ?? {})) {
      this.versions.set(id, version.latest_seq);
    }
    return { status: "applied", kind: classified.action };
  }
}

/** Minimum healthy connected duration before reconnect backoff resets on a quiet stream. */
export const HEALTHY_STREAM_MS = 10_000;

/**
 * Exponential reconnect backoff that resets only once the stream proves healthy:
 * either a valid `delta` frame is applied, or the connection stays live for at
 * least `healthyMs` (10 s) without error. A valid `snapshot` followed by a
 * malformed `delta` does not reset the delay, preventing tight reconnect loops.
 */
export class ReconnectBackoff {
  readonly initialMs: number;
  readonly maxMs: number;
  readonly healthyMs: number;
  delayMs: number;
  private liveSinceMs: number | null = null;
  private healthy = false;

  constructor(initialMs: number, maxMs: number, healthyMs = HEALTHY_STREAM_MS) {
    this.initialMs = initialMs;
    this.maxMs = maxMs;
    this.healthyMs = healthyMs;
    this.delayMs = initialMs;
  }

  onAttemptStart(): void {
    this.liveSinceMs = null;
    this.healthy = false;
  }

  onApplied(kind: "snapshot" | "delta", now = Date.now()): boolean {
    if (this.liveSinceMs === null) this.liveSinceMs = now;
    if (kind === "delta" || now - this.liveSinceMs >= this.healthyMs) {
      this.markHealthy();
    }
    return this.healthy;
  }

  markHealthy(): void {
    this.healthy = true;
    this.delayMs = this.initialMs;
  }

  isHealthy(): boolean {
    return this.healthy;
  }

  /** Record a failed/closed attempt and return how long to wait before retrying. */
  onFailure(now = Date.now()): number {
    if (!this.healthy && this.liveSinceMs !== null && now - this.liveSinceMs >= this.healthyMs) {
      this.markHealthy();
    }
    const waitMs = this.delayMs;
    this.delayMs = Math.min(this.delayMs * 2, this.maxMs);
    this.liveSinceMs = null;
    this.healthy = false;
    return waitMs;
  }
}

// ---- Mjolnir v3.4.0 scoped viewer sessions hydration -----------------------

/** Wire fields Mjolnir interns in `interned` and references via `<field>_ref`. */
export const INTERNED_FIELDS = [
  "available_commands",
  "capabilities",
  "config_options",
  "compatible_resume_targets",
  "incompatible_resume_targets",
] as const;

/**
 * Resolve `<field>_ref` interned references on a wire session row against `interned`.
 * Preserves `<field>_ref` (e.g. `config_options_ref`) so cache-busting checks keep working,
 * and never throws on unknown or missing references.
 */
export function resolveSessionInterned<R extends Record<string, unknown>>(
  row: R,
  interned?: Record<string, unknown>,
): R {
  if (!interned) return row;
  let copy: Record<string, unknown> | null = null;
  for (const field of INTERNED_FIELDS) {
    if (row[field] !== undefined) continue;
    const ref = row[`${field}_ref`];
    if (typeof ref === "string" && Object.prototype.hasOwnProperty.call(interned, ref)) {
      if (!copy) copy = { ...row };
      copy[field] = interned[ref];
    }
  }
  return (copy ?? row) as R;
}

export interface ViewerSessionsPage<R> {
  sessions: R[];
  total: number;
  hasMore: boolean;
  nextCursor?: string;
}

/** Reject control characters, whitespace, or bidi controls in an opaque pagination cursor. */
const UNSAFE_CURSOR_RE = /[\x00-\x20\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;

/**
 * Parse and sanitize one page from `GET /api/v1/viewer/sessions?...`.
 * Resolves `response.interned` references, validates `next_cursor`, and applies `cleanRow` to every row.
 */
export function parseViewerSessionsPage<R extends { id: string; title: string }>(
  raw: unknown,
  cleanRow: (row: R) => R,
): ViewerSessionsPage<R> {
  if (!isPlainObject(raw) || !Array.isArray(raw.sessions)) {
    throw new Error("invalid viewer sessions response");
  }
  const interned = isPlainObject(raw.interned) ? raw.interned : undefined;
  const sessions: R[] = [];
  for (const item of raw.sessions) {
    if (!isValidSessionRow(item)) continue;
    const resolved = resolveSessionInterned(item as Record<string, unknown>, interned);
    if (typeof resolved.title !== "string") {
      resolved.title = "";
    }
    sessions.push(cleanRow(resolved as R));
  }
  const hasMore = raw.has_more === true;
  const nextCursor =
    hasMore &&
    typeof raw.next_cursor === "string" &&
    raw.next_cursor.length > 0 &&
    !UNSAFE_CURSOR_RE.test(raw.next_cursor)
      ? raw.next_cursor
      : undefined;
  const total = typeof raw.total === "number" && Number.isFinite(raw.total) ? raw.total : sessions.length;
  return { sessions, total, hasMore: Boolean(nextCursor), nextCursor };
}

export interface ScopedSessionRow {
  id: string;
  title: string;
  workspace_id?: string;
  state: string;
  lifecycle?: string;
  subagent_parent_id?: string | null;
  subagent_session_ids?: string[];
  reviewer_session_ids?: string[];
  transitioning?: boolean;
  activity?: string;
  subagent_task_name?: string;
  capabilities?: { resume?: boolean; [key: string]: unknown };
  [key: string]: unknown;
}

export interface ScopedChangeEvent<R extends ScopedSessionRow> {
  kind: "snapshot" | "delta" | "scoped";
  initial: boolean;
  updated: R[];
  confirmedRemoved: R[];
  frame?: SnapshotFrame<R> | DeltaFrame<R>;
}

export interface ScopedFeedStoreOptions<R extends ScopedSessionRow> {
  /** Fetch one page of `GET /api/v1/viewer/sessions?${query}`. */
  fetchPage: (query: URLSearchParams, signal: AbortSignal) => Promise<unknown>;
  /** True when `fetchPage` failed with HTTP 404. */
  isNotFound?: (error: unknown) => boolean;
  /** Sanitize one session row before it is stored or emitted. */
  cleanRow: (row: R) => R;
  /** Called whenever the combined session view changes. */
  onChange?: (event: ScopedChangeEvent<R>) => void;
  /** Max pages fetched per scope query (default 20 = up to 4,000 sessions). */
  maxPages?: number;
  /** Per-page limit (default 200, matching server clamp). */
  pageLimit?: number;
  /** Max concurrent `scope=children` requests (default 4). */
  maxChildConcurrency?: number;
  /** Modest periodic fallback refresh interval in ms (default 60_000). */
  periodicIntervalMs?: number;
  /** Per-request abort timeout in ms so hung HTTP calls never wedge hydration (default 10_000). */
  requestTimeoutMs?: number;
  /** Consecutive failed refreshes before a pending `[id, null]` removal is released (default 3). */
  maxPendingRemovalFailures?: number;
  /** Max age in ms before an unconfirmed pending `[id, null]` removal is released (default 120_000). */
  pendingRemovalMaxAgeMs?: number;
  /** Optional debug logger. */
  debug?: (message: string) => void;
}

/** Default modest fallback refresh interval (60 s) when the daemon emits no catalog events. */
export const SCOPED_REFRESH_INTERVAL_MS = 60_000;
/** Default per-request timeout (10 s) for `/api/v1/viewer/sessions` fetches. */
export const SCOPED_REQUEST_TIMEOUT_MS = 10_000;
/** Default failed-fetch bound before a pending `[id, null]` removal is released as removed. */
export const PENDING_REMOVAL_MAX_FAILURES = 3;
/** Default age bound (120 s) before an unconfirmed pending `[id, null]` removal is released as removed. */
export const PENDING_REMOVAL_MAX_AGE_MS = 120_000;

interface PendingRemoval<R> {
  row: R;
  scope: "stopped" | "children";
  parentId?: string;
  failures: number;
  addedAtMs: number;
}

/**
 * Combines Mjolnir v3.4.0's scoped SSE live feed (`/api/v1/viewer/events`) with
 * on-demand hydration of omitted rows from `GET /api/v1/viewer/sessions?scope=stopped|children`.
 *
 * Follows upstream's web viewer precedence (`live` always wins over `scoped`):
 * - Hydrates `scope=stopped` and `scope=children` (only for parents with children
 *   absent from the live feed) on every `snapshot`, on `suspended_sessions_changed` /
 *   `children_changed_parents` / live membership removals, and on a modest periodic
 *   fallback interval without hammering the daemon.
 * - Holds `[id, null]` removals in `pendingRemovals` until the triggered scoped fetch
 *   confirms whether the session merely changed scope (suspended/parked) or was truly
 *   destroyed.
 * - Tolerates HTTP 404 on `scope=stopped` (older v3.3.0 daemons) by falling back to
 *   immediate `[id, null]` removal and stopping further `/viewer/sessions` requests
 *   until the next snapshot/reconnect.
 */
export class ScopedFeedStore<R extends ScopedSessionRow> {
  /** Combined session map: live rows > stopped roots > scoped children > pending scope checks. */
  readonly sessions = new Map<string, R>();
  /** Rows currently carried by the live SSE feed (`browserFeedScope`). */
  readonly liveSessions = new Map<string, R>();
  /** Root stopped/suspended sessions hydrated from `scope=stopped`. */
  readonly stoppedRoots = new Map<string, R>();
  /** Excluded/parked children by parent ID, hydrated from `scope=children`. */
  readonly scopedChildren = new Map<string, Map<string, R>>();

  private readonly pendingRemovals = new Map<string, PendingRemoval<R>>();
  private streamInterned: Record<string, unknown> = {};
  private generation = 0;
  private endpointSupported: boolean | null = null;
  private abortController = new AbortController();

  private stoppedInFlight = false;
  private stoppedDirty = false;
  private stoppedPromise: Promise<void> | null = null;

  private readonly childrenInFlight = new Set<string>();
  private readonly childrenDirty = new Set<string>();
  private readonly childrenQueue: string[] = [];
  private readonly childrenPromises = new Map<string, Promise<void>>();
  private activeChildWorkers = 0;

  private initialSyncDone = false;
  private initialSyncWaiters: Array<() => void> = [];
  private lastFullSyncMs = 0;

  private readonly fetchPage: (query: URLSearchParams, signal: AbortSignal) => Promise<unknown>;
  private readonly isNotFound: (error: unknown) => boolean;
  private readonly cleanRow: (row: R) => R;
  private readonly onChange?: (event: ScopedChangeEvent<R>) => void;
  private readonly maxPages: number;
  private readonly pageLimit: number;
  private readonly maxChildConcurrency: number;
  readonly periodicIntervalMs: number;
  readonly requestTimeoutMs: number;
  readonly maxPendingRemovalFailures: number;
  readonly pendingRemovalMaxAgeMs: number;
  private readonly debug: (message: string) => void;

  constructor(options: ScopedFeedStoreOptions<R>) {
    this.fetchPage = options.fetchPage;
    this.isNotFound = options.isNotFound ?? (() => false);
    this.cleanRow = options.cleanRow;
    this.onChange = options.onChange;
    this.maxPages = options.maxPages ?? 20;
    this.pageLimit = options.pageLimit ?? 200;
    this.maxChildConcurrency = Math.max(1, options.maxChildConcurrency ?? 4);
    this.periodicIntervalMs = options.periodicIntervalMs ?? SCOPED_REFRESH_INTERVAL_MS;
    this.requestTimeoutMs = Math.max(1, options.requestTimeoutMs ?? SCOPED_REQUEST_TIMEOUT_MS);
    this.maxPendingRemovalFailures = Math.max(1, options.maxPendingRemovalFailures ?? PENDING_REMOVAL_MAX_FAILURES);
    this.pendingRemovalMaxAgeMs = Math.max(1, options.pendingRemovalMaxAgeMs ?? PENDING_REMOVAL_MAX_AGE_MS);
    this.debug = options.debug ?? ((msg: string) => defaultDebug("%s", msg));
  }

  /** Whether `/api/v1/viewer/sessions` is known to be supported (`null` before first probe). */
  get viewerSessionsSupported(): boolean | null {
    return this.endpointSupported;
  }

  /** True once the initial scoped sync after the first snapshot has settled. */
  get isInitialSyncDone(): boolean {
    return this.initialSyncDone;
  }

  /** Wait until the initial scoped sync completes (or `timeoutMs` elapses). */
  waitForInitialSync(timeoutMs = 5_000): Promise<void> {
    if (this.initialSyncDone) return Promise.resolve();
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      timer.unref?.();
      this.initialSyncWaiters.push(done);
    });
  }

  /** Abort in-flight scoped fetches when the SSE stream disconnects or reconnects. */
  resetConnection(): void {
    this.generation += 1;
    this.abortController.abort();
    this.abortController = new AbortController();
    this.stoppedInFlight = false;
    this.stoppedDirty = false;
    this.stoppedPromise = null;
    this.childrenInFlight.clear();
    this.childrenDirty.clear();
    this.childrenQueue.length = 0;
    this.childrenPromises.clear();
    for (const r of this.childrenResolvers.values()) r.resolve();
    this.childrenResolvers.clear();
    this.activeChildWorkers = 0;
  }

  /** Stop all background work and unblock any waiters (e.g. on `session_shutdown`). */
  stop(): void {
    this.resetConnection();
    this.markInitialSyncDone();
  }

  /** Apply a validated SSE `snapshot` frame and schedule full scoped hydration. */
  applySnapshot(frame: SnapshotFrame<R>, now = Date.now()): void {
    const isInitial = !this.initialSyncDone;
    this.resetConnection();
    // Re-probe on every snapshot so a live 3.3.0 -> 3.4.0 daemon upgrade works without reload.
    this.endpointSupported = null;
    this.streamInterned = isPlainObject(frame.snapshot.interned) ? { ...frame.snapshot.interned } : {};
    this.liveSessions.clear();
    this.pendingRemovals.clear();
    for (const raw of frame.snapshot.sessions) {
      const clean = this.cleanRow(resolveSessionInterned(raw as Record<string, unknown>, this.streamInterned) as R);
      this.liveSessions.set(clean.id, clean);
      // A session back in live scope supersedes any stale stopped/scoped copy.
      this.stoppedRoots.delete(clean.id);
      if (clean.subagent_parent_id) {
        this.deleteScopedChild(clean.subagent_parent_id, clean.id);
      }
    }
    this.rebuildSessions();
    this.onChange?.({
      kind: "snapshot",
      initial: isInitial,
      updated: [...this.liveSessions.values()],
      confirmedRemoved: [],
      frame,
    });
    void this.refreshFullScoped(this.generation, now, isInitial);
  }

  /** Apply a validated SSE `delta` frame and schedule only the relevant scoped refreshes. */
  applyDelta(frame: DeltaFrame<R>, now = Date.now()): void {
    if (isPlainObject(frame.interned)) {
      Object.assign(this.streamInterned, frame.interned);
    }
    const updated: R[] = [];
    const immediateRemoved: R[] = [];
    let needStopped = frame.suspended_sessions_changed === true;
    const dirtyParents = new Set<string>(frame.children_changed_parents ?? []);

    for (const [id, rawRow] of frame.sessions) {
      if (rawRow !== null) {
        const prevLive = this.liveSessions.get(id);
        const clean = this.cleanRow(resolveSessionInterned(rawRow as Record<string, unknown>, this.streamInterned) as R);
        this.liveSessions.set(id, clean);
        this.pendingRemovals.delete(id);
        this.stoppedRoots.delete(id);
        if (clean.subagent_parent_id) {
          this.deleteScopedChild(clean.subagent_parent_id, id);
        }
        if (prevLive?.subagent_parent_id && prevLive.subagent_parent_id !== clean.subagent_parent_id) {
          dirtyParents.add(prevLive.subagent_parent_id);
        }
        if (this.hasUnloadedMissingChildren(clean)) {
          dirtyParents.add(clean.id);
        }
        updated.push(clean);
      } else {
        const prev = this.liveSessions.get(id) ?? this.sessions.get(id);
        this.liveSessions.delete(id);
        if (!prev) continue;
        if (this.endpointSupported === false) {
          // Confirmed 3.3.0 daemon without `/viewer/sessions`: `[id, null]` means removed immediately.
          this.stoppedRoots.delete(id);
          if (prev.subagent_parent_id) this.deleteScopedChild(prev.subagent_parent_id, id);
          immediateRemoved.push(prev);
        } else if (prev.subagent_parent_id) {
          dirtyParents.add(prev.subagent_parent_id);
          this.pendingRemovals.set(id, {
            row: prev,
            scope: "children",
            parentId: prev.subagent_parent_id,
            failures: 0,
            addedAtMs: now,
          });
        } else {
          needStopped = true;
          this.pendingRemovals.set(id, { row: prev, scope: "stopped", failures: 0, addedAtMs: now });
        }
      }
    }

    // If a removed child's parent does not exist anywhere, confirm it gone immediately rather than stranding it.
    for (const [id, pending] of [...this.pendingRemovals.entries()]) {
      if (pending.scope === "children" && pending.parentId && !this.parentExists(pending.parentId)) {
        this.pendingRemovals.delete(id);
        immediateRemoved.push(pending.row);
      }
    }

    this.rebuildSessions();
    this.onChange?.({
      kind: "delta",
      initial: false,
      updated,
      confirmedRemoved: immediateRemoved,
      frame,
    });

    if (this.endpointSupported === false) return;
    const gen = this.generation;
    if (needStopped) {
      void this.scheduleStoppedRefresh(gen, false, now);
    }
    for (const pid of dirtyParents) {
      if (this.parentExists(pid)) {
        void this.scheduleChildrenRefresh(pid, gen, false, undefined, now);
      } else {
        const orphaned = this.dropParentChildren(pid);
        if (orphaned.length) {
          this.rebuildSessions();
          this.onChange?.({ kind: "scoped", initial: false, updated: [], confirmedRemoved: orphaned });
        }
      }
    }
  }

  /**
   * Modest periodic fallback refresh when the daemon emits no catalog events.
   * Keyed on `generation > 0` (snapshot observed), so an initial transient 500
   * never permanently disables fallback recovery.
   */
  periodicTick(now = Date.now()): boolean {
    if (this.endpointSupported === false) return false;
    if (this.generation === 0) return false;
    if (now - this.lastFullSyncMs < this.periodicIntervalMs) return false;
    void this.refreshFullScoped(this.generation, now, false);
    return true;
  }

  /** Wait until all currently in-flight and queued scoped fetches settle (useful in tests). */
  async flush(): Promise<void> {
    for (;;) {
      const pending: Promise<void>[] = [];
      if (this.stoppedPromise) pending.push(this.stoppedPromise);
      for (const p of this.childrenPromises.values()) pending.push(p);
      if (!pending.length) return;
      await Promise.allSettled(pending);
    }
  }

  private markInitialSyncDone(): void {
    if (this.initialSyncDone) return;
    this.initialSyncDone = true;
    const waiters = this.initialSyncWaiters.splice(0);
    for (const fn of waiters) fn();
  }

  private hasMissingChildren(row: R): boolean {
    if (!Array.isArray(row.subagent_session_ids) || !row.subagent_session_ids.length) return false;
    return row.subagent_session_ids.some(
      (cid) => typeof cid === "string" && cid.length > 0 && !this.liveSessions.has(cid),
    );
  }

  private hasUnloadedMissingChildren(row: R): boolean {
    if (!Array.isArray(row.subagent_session_ids) || !row.subagent_session_ids.length) return false;
    const cached = this.scopedChildren.get(row.id);
    return row.subagent_session_ids.some(
      (cid) => typeof cid === "string" && cid.length > 0 && !this.liveSessions.has(cid) && !cached?.has(cid),
    );
  }

  private hasScopedChild(id: string): boolean {
    for (const kids of this.scopedChildren.values()) {
      if (kids.has(id)) return true;
    }
    return false;
  }

  private parentExists(parentId: string): boolean {
    return (
      this.liveSessions.has(parentId) ||
      this.stoppedRoots.has(parentId) ||
      this.pendingRemovals.has(parentId) ||
      this.hasScopedChild(parentId)
    );
  }

  private deleteScopedChild(parentId: string, childId: string): void {
    const kids = this.scopedChildren.get(parentId);
    if (!kids) return;
    kids.delete(childId);
    if (kids.size === 0) this.scopedChildren.delete(parentId);
  }

  private dropParentChildren(parentId: string): R[] {
    const removed: R[] = [];
    const seen = new Set<string>();
    const kids = this.scopedChildren.get(parentId);
    if (kids) {
      this.scopedChildren.delete(parentId);
      for (const kid of kids.values()) {
        if (!this.liveSessions.has(kid.id) && !seen.has(kid.id)) {
          seen.add(kid.id);
          removed.push(kid);
        }
      }
    }
    for (const [id, pending] of [...this.pendingRemovals.entries()]) {
      if (pending.scope === "children" && pending.parentId === parentId) {
        this.pendingRemovals.delete(id);
        if (!this.liveSessions.has(id) && !seen.has(id)) {
          seen.add(id);
          removed.push(pending.row);
        }
      }
    }
    return removed;
  }

  private pruneOrphanedParents(): R[] {
    const removed: R[] = [];
    const seen = new Set<string>();
    // Repeat until fixed point so grandchildren of a destroyed parent are also pruned.
    for (let guard = 0; guard <= this.scopedChildren.size + this.pendingRemovals.size; guard++) {
      const deadParents: string[] = [];
      for (const pid of this.scopedChildren.keys()) {
        if (!this.parentExists(pid)) deadParents.push(pid);
      }
      for (const pending of this.pendingRemovals.values()) {
        if (pending.scope === "children" && pending.parentId && !this.parentExists(pending.parentId)) {
          deadParents.push(pending.parentId);
        }
      }
      if (!deadParents.length) break;
      for (const pid of new Set(deadParents)) {
        for (const row of this.dropParentChildren(pid)) {
          if (!seen.has(row.id)) {
            seen.add(row.id);
            removed.push(row);
          }
        }
      }
    }
    return removed;
  }

  private rebuildSessions(): void {
    const next = new Map<string, R>();
    // 1. Live SSE rows always take precedence.
    for (const [id, row] of this.liveSessions) next.set(id, row);
    // 2. Stopped/suspended root sessions.
    for (const [id, row] of this.stoppedRoots) {
      if (!next.has(id)) next.set(id, row);
    }
    // 3. Pending scope checks (briefly retained until their HTTP refresh confirms gone vs scoped).
    for (const [id, pending] of this.pendingRemovals) {
      if (!next.has(id)) next.set(id, pending.row);
    }
    // 4. Scoped children whose parent is present in `next` (iterated for nested sub-agents).
    for (let pass = 0; pass <= this.scopedChildren.size; pass++) {
      let added = false;
      for (const [pid, kids] of this.scopedChildren) {
        if (!next.has(pid)) continue;
        for (const [cid, row] of kids) {
          if (this.liveSessions.has(cid)) continue;
          if (!next.has(cid) || this.pendingRemovals.has(cid)) {
            next.set(cid, row);
            added = true;
          }
        }
      }
      if (!added) break;
    }
    this.sessions.clear();
    for (const [id, row] of next) this.sessions.set(id, row);
  }

  private async fetchAllPages(baseParams: Record<string, string>, gen: number): Promise<R[]> {
    const out: R[] = [];
    const seenIds = new Set<string>();
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < this.maxPages; page++) {
      if (gen !== this.generation || this.abortController.signal.aborted) {
        throw new Error("aborted");
      }
      const query = new URLSearchParams(baseParams);
      query.set("limit", String(this.pageLimit));
      if (cursor) query.set("cursor", cursor);
      const reqCtrl = new AbortController();
      const onConnAbort = () => reqCtrl.abort(this.abortController.signal.reason);
      this.abortController.signal.addEventListener("abort", onConnAbort, { once: true });
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        reqCtrl.abort(new Error("request timed out"));
      }, this.requestTimeoutMs);
      timer.unref?.();
      let raw: unknown;
      try {
        raw = await this.fetchPage(query, reqCtrl.signal);
      } finally {
        clearTimeout(timer);
        this.abortController.signal.removeEventListener("abort", onConnAbort);
      }
      if (gen !== this.generation || this.abortController.signal.aborted) {
        throw new Error("aborted");
      }
      if (timedOut) {
        throw new Error("request timed out");
      }
      const parsed = parseViewerSessionsPage<R>(raw, this.cleanRow);
      for (const row of parsed.sessions) {
        if (seenIds.has(row.id)) continue;
        seenIds.add(row.id);
        out.push(row);
      }
      if (!parsed.hasMore || !parsed.nextCursor) break;
      if (seenCursors.has(parsed.nextCursor)) break;
      seenCursors.add(parsed.nextCursor);
      cursor = parsed.nextCursor;
    }
    return out;
  }

  private async refreshFullScoped(gen: number, now: number, initial: boolean): Promise<void> {
    try {
      await this.scheduleStoppedRefresh(gen, initial, now);
      if (gen !== this.generation || this.endpointSupported === false) return;
      const parents = new Set<string>();
      for (const row of this.liveSessions.values()) {
        if (this.hasMissingChildren(row)) parents.add(row.id);
      }
      for (const row of this.stoppedRoots.values()) {
        if (this.hasMissingChildren(row)) parents.add(row.id);
      }
      for (const pid of this.scopedChildren.keys()) {
        if (this.parentExists(pid)) parents.add(pid);
      }
      for (const pending of this.pendingRemovals.values()) {
        if (pending.scope === "children" && pending.parentId && this.parentExists(pending.parentId)) {
          parents.add(pending.parentId);
        }
      }
      const visited = new Set<string>(parents);
      const pendingBatch = [...parents].map((pid) => this.scheduleChildrenRefresh(pid, gen, initial, visited, now));
      await Promise.allSettled(pendingBatch);
      while (gen === this.generation && this.childrenPromises.size > 0) {
        await Promise.allSettled([...this.childrenPromises.values()]);
      }
      if (gen === this.generation) {
        this.lastFullSyncMs = now;
      }
    } finally {
      if (gen === this.generation) {
        this.markInitialSyncDone();
      }
    }
  }

  /**
   * Account for a failed scoped refresh and release any matching `pendingRemovals`
   * that hit `maxPendingRemovalFailures` or `pendingRemovalMaxAgeMs`.
   * Errs on the side of applying the removal so destroyed sessions never linger as
   * ghosts while `/viewer/sessions` fails; a session that only changed scope will
   * reappear cleanly on the next successful scoped fetch.
   */
  private noteScopedFailure(scope: "stopped" | "children", parentId: string | undefined, now: number): void {
    const released: R[] = [];
    const seen = new Set<string>();
    for (const [id, pending] of [...this.pendingRemovals.entries()]) {
      if (pending.scope !== scope) continue;
      if (scope === "children" && pending.parentId !== parentId) continue;
      pending.failures += 1;
      if (pending.failures >= this.maxPendingRemovalFailures || now - pending.addedAtMs >= this.pendingRemovalMaxAgeMs) {
        this.pendingRemovals.delete(id);
        if (!this.liveSessions.has(id) && !seen.has(id)) {
          seen.add(id);
          released.push(pending.row);
        }
      }
    }
    if (!released.length) return;
    for (const orphan of this.pruneOrphanedParents()) {
      if (!seen.has(orphan.id)) {
        seen.add(orphan.id);
        released.push(orphan);
      }
    }
    this.rebuildSessions();
    this.onChange?.({ kind: "scoped", initial: false, updated: [], confirmedRemoved: released });
  }

  private scheduleStoppedRefresh(gen: number, initial: boolean, now = Date.now()): Promise<void> {
    if (gen !== this.generation || this.endpointSupported === false) return Promise.resolve();
    if (this.stoppedInFlight) {
      this.stoppedDirty = true;
      return this.stoppedPromise ?? Promise.resolve();
    }
    this.stoppedInFlight = true;
    const run = (async () => {
      let currentInitial = initial;
      let currentNow = now;
      for (;;) {
        this.stoppedDirty = false;
        try {
          const rows = await this.fetchAllPages({ scope: "stopped" }, gen);
          if (gen !== this.generation) return;
          this.applyStoppedRows(rows, currentInitial);
        } catch (err) {
          if (gen !== this.generation || this.abortController.signal.aborted) return;
          if (this.isNotFound(err)) {
            this.handleEndpointUnsupported();
            return;
          }
          const safeErr = cleanName(err instanceof Error ? err.message : String(err));
          this.debug(`viewer/sessions?scope=stopped failed: ${safeErr}`);
          this.noteScopedFailure("stopped", undefined, currentNow);
        }
        currentInitial = false;
        currentNow = Date.now();
        if (!this.stoppedDirty || gen !== this.generation || this.endpointSupported === false) break;
      }
    })().finally(() => {
      if (gen === this.generation) {
        this.stoppedInFlight = false;
        this.stoppedPromise = null;
      }
    });
    this.stoppedPromise = run;
    return run;
  }

  private handleEndpointUnsupported(): void {
    this.endpointSupported = false;
    this.childrenQueue.length = 0;
    this.childrenDirty.clear();
    for (const entry of this.childrenResolvers.values()) entry.resolve();
    this.childrenResolvers.clear();
    this.childrenPromises.clear();
    const removed: R[] = [];
    for (const pending of this.pendingRemovals.values()) {
      removed.push(pending.row);
    }
    this.pendingRemovals.clear();
    this.stoppedRoots.clear();
    this.scopedChildren.clear();
    if (removed.length) {
      this.rebuildSessions();
      this.onChange?.({ kind: "scoped", initial: false, updated: [], confirmedRemoved: removed });
    }
  }

  private applyStoppedRows(rows: R[], initial: boolean): void {
    this.endpointSupported = true;
    const oldStopped = new Map(this.stoppedRoots);
    const nextStopped = new Map<string, R>();
    const updated: R[] = [];
    const seenRemoved = new Set<string>();
    const confirmedRemoved: R[] = [];

    for (const row of rows) {
      if (this.liveSessions.has(row.id)) continue;
      nextStopped.set(row.id, row);
      const wasPending = this.pendingRemovals.delete(row.id);
      const prev = oldStopped.get(row.id);
      if (wasPending || !prev || prev !== row) {
        updated.push(row);
      }
    }
    this.stoppedRoots.clear();
    for (const [id, row] of nextStopped) this.stoppedRoots.set(id, row);

    for (const [id, pending] of [...this.pendingRemovals.entries()]) {
      if (pending.scope !== "stopped") continue;
      this.pendingRemovals.delete(id);
      if (!this.liveSessions.has(id) && !nextStopped.has(id) && !seenRemoved.has(id)) {
        seenRemoved.add(id);
        confirmedRemoved.push(pending.row);
      }
    }
    for (const [id, prev] of oldStopped) {
      if (!nextStopped.has(id) && !this.liveSessions.has(id) && !seenRemoved.has(id)) {
        seenRemoved.add(id);
        confirmedRemoved.push(prev);
      }
    }
    for (const orphan of this.pruneOrphanedParents()) {
      if (!seenRemoved.has(orphan.id)) {
        seenRemoved.add(orphan.id);
        confirmedRemoved.push(orphan);
      }
    }

    this.rebuildSessions();
    if (updated.length || confirmedRemoved.length) {
      this.onChange?.({ kind: "scoped", initial, updated, confirmedRemoved });
    }

    // Any newly-discovered stopped root with missing children also gets hydrated.
    if (!initial) {
      const gen = this.generation;
      for (const row of nextStopped.values()) {
        if (this.hasUnloadedMissingChildren(row)) {
          void this.scheduleChildrenRefresh(row.id, gen, false);
        }
      }
    }
  }

  private scheduleChildrenRefresh(
    parentId: string,
    gen: number,
    initial: boolean,
    visited?: Set<string>,
    now = Date.now(),
  ): Promise<void> {
    if (gen !== this.generation || this.endpointSupported === false || !parentId) return Promise.resolve();
    if (this.childrenInFlight.has(parentId)) {
      this.childrenDirty.add(parentId);
      return this.childrenPromises.get(parentId) ?? Promise.resolve();
    }
    if (!this.childrenQueue.includes(parentId)) {
      this.childrenQueue.push(parentId);
    }
    let promise = this.childrenPromises.get(parentId);
    if (!promise) {
      let resolveFn!: () => void;
      promise = new Promise<void>((resolve) => {
        resolveFn = resolve;
      });
      this.childrenPromises.set(parentId, promise);
      this.childrenResolvers.set(parentId, { resolve: resolveFn, initial, visited, gen, now });
    }
    this.drainChildrenQueue(gen);
    return promise;
  }

  private readonly childrenResolvers = new Map<
    string,
    { resolve: () => void; initial: boolean; visited?: Set<string>; gen: number; now: number }
  >();

  private drainChildrenQueue(gen: number): void {
    while (this.activeChildWorkers < this.maxChildConcurrency && this.childrenQueue.length > 0) {
      if (gen !== this.generation || this.endpointSupported === false) return;
      const parentId = this.childrenQueue.shift()!;
      if (this.childrenInFlight.has(parentId)) continue;
      this.childrenInFlight.add(parentId);
      this.activeChildWorkers += 1;
      const meta = this.childrenResolvers.get(parentId);
      void this.runChildFetch(parentId, gen, meta?.initial ?? false, meta?.visited, meta?.now ?? Date.now()).finally(() => {
        if (gen !== this.generation) return;
        this.activeChildWorkers = Math.max(0, this.activeChildWorkers - 1);
        this.childrenInFlight.delete(parentId);
        if (this.childrenDirty.has(parentId) && this.parentExists(parentId) && this.endpointSupported !== false) {
          this.childrenDirty.delete(parentId);
          this.childrenQueue.push(parentId);
        } else {
          this.childrenDirty.delete(parentId);
          this.childrenPromises.delete(parentId);
          const done = this.childrenResolvers.get(parentId);
          this.childrenResolvers.delete(parentId);
          done?.resolve();
        }
        this.drainChildrenQueue(gen);
      });
    }
  }

  private async runChildFetch(
    parentId: string,
    gen: number,
    initial: boolean,
    visited?: Set<string>,
    now = Date.now(),
  ): Promise<void> {
    try {
      const rows = await this.fetchAllPages({ scope: "children", parent_id: parentId }, gen);
      if (gen !== this.generation) return;
      this.applyChildrenRows(parentId, rows, initial, gen, visited);
    } catch (err) {
      if (gen !== this.generation || this.abortController.signal.aborted) return;
      if (this.isNotFound(err)) {
        // 404 on `scope=children` means this parent no longer exists (NOT unsupported endpoint!).
        const removed = this.dropParentChildren(parentId);
        const orphans = this.pruneOrphanedParents();
        const all = [...removed, ...orphans];
        if (all.length) {
          this.rebuildSessions();
          this.onChange?.({ kind: "scoped", initial: false, updated: [], confirmedRemoved: all });
        }
        return;
      }
      const safeParent = cleanName(parentId);
      const safeErr = cleanName(err instanceof Error ? err.message : String(err));
      this.debug(`viewer/sessions?scope=children&parent_id=${safeParent} failed: ${safeErr}`);
      this.noteScopedFailure("children", parentId, now);
    }
  }

  private applyChildrenRows(
    parentId: string,
    rows: R[],
    initial: boolean,
    gen: number,
    visited?: Set<string>,
  ): void {
    this.endpointSupported = true;
    const oldKids = new Map(this.scopedChildren.get(parentId) ?? []);
    const nextKids = new Map<string, R>();
    const updated: R[] = [];
    const seenRemoved = new Set<string>();
    const confirmedRemoved: R[] = [];

    for (const row of rows) {
      if (this.liveSessions.has(row.id)) continue;
      nextKids.set(row.id, row);
      const wasPending = this.pendingRemovals.delete(row.id);
      const prev = oldKids.get(row.id);
      if (wasPending || !prev || prev !== row) {
        updated.push(row);
      }
    }
    if (nextKids.size > 0) this.scopedChildren.set(parentId, nextKids);
    else this.scopedChildren.delete(parentId);

    for (const [id, pending] of [...this.pendingRemovals.entries()]) {
      if (pending.scope !== "children" || pending.parentId !== parentId) continue;
      this.pendingRemovals.delete(id);
      if (!this.liveSessions.has(id) && !nextKids.has(id) && !seenRemoved.has(id)) {
        seenRemoved.add(id);
        confirmedRemoved.push(pending.row);
      }
    }
    for (const [id, prev] of oldKids) {
      if (!nextKids.has(id) && !this.liveSessions.has(id) && !seenRemoved.has(id)) {
        seenRemoved.add(id);
        confirmedRemoved.push(prev);
      }
    }
    for (const orphan of this.pruneOrphanedParents()) {
      if (!seenRemoved.has(orphan.id)) {
        seenRemoved.add(orphan.id);
        confirmedRemoved.push(orphan);
      }
    }

    this.rebuildSessions();
    if (updated.length || confirmedRemoved.length) {
      this.onChange?.({ kind: "scoped", initial, updated, confirmedRemoved });
    }

    // Hydrate nested sub-agents (depth 2+) if any returned child has missing children of its own.
    const seenParents = visited ?? new Set<string>([parentId]);
    for (const kid of nextKids.values()) {
      if (!seenParents.has(kid.id) && this.hasMissingChildren(kid)) {
        seenParents.add(kid.id);
        void this.scheduleChildrenRefresh(kid.id, gen, initial, seenParents);
      }
    }
  }
}
