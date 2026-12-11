// Viewer SSE feed parsing and frame classification for `GET /api/v1/viewer/events?format=changes`.
//
// Mjolnir v3.1.0 emits `snapshot`, `delta`, and `reset_required` on `event: runtime`.
// Mjolnir v3.3.0 also emits decision-card frames (`decision_cards_reset`,
// `decision_cards_batch`, `decision_card`, `decision_cards_synced`,
// `decision_card_removed`) on the same `event: runtime` stream right after
// every snapshot and on card changes.

import { debuglog } from "node:util";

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
  snapshot: { sessions: R[]; workspaces?: FeedWorkspace[] };
  conversation_versions?: Record<string, FeedConversationVersion>;
}

export interface DeltaFrame<R> {
  kind: "delta";
  from: FeedCursor;
  cursor: FeedCursor;
  metadata?: { workspaces?: FeedWorkspace[] };
  sessions: [string, R | null][];
  conversation_versions?: Record<string, FeedConversationVersion>;
  decision_cards_changed?: boolean;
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
    debug(`viewer SSE: ignoring unknown frame kind "${kind}"`);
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
          this.debug(`viewer SSE: ignoring non-runtime event "${event}"`);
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
