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
  /** Non-null on a managed sub-agent session. */
  subagent_parent_id?: string | null;
  /** Full rows carry the live list (omitted on the wire when empty). */
  pending_elicitations?: { id: string; message?: string }[];
  /** Summary rows carry only the ids. */
  pending_elicitation_ids?: string[];
  /** Notification card, when published (omitted when muted or masked by a failure). */
  notification_card?: {
    holder?: string | null;
    form?: { request_id: string; raised_at_ms?: number; message?: string } | null;
  } | null;
}

/** An open person-owned question form discovered on a viewer/events Row. */
export interface PendingFormTarget {
  requestId: string;
  /** Session id whose `/sessions/{holder}/elicitations` owns this request. */
  holder: string;
  message?: string;
}

export interface ElicitationOptionLike {
  value: string;
  title: string;
  description?: string;
  preview?: string;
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
 * List open person-owned question forms advertised on `row`, deduplicated by
 * `requestId`.
 *
 * Reads both `notification_card.form` (which also carries delegated child or
 * native-agent forms via `notification_card.holder`) and — for top-level
 * sessions — the authoritative `pending_elicitations` / `pending_elicitation_ids`
 * wire fields so questions still surface when `notification_card` is omitted
 * (muted notifications, undismissed failure, or multiple concurrent forms).
 * Managed sub-agents only surface forms explicitly placed in `notification_card`
 * because their own ordinary questions route to their parent agent instead.
 */
export function pendingFormsInRow(row: ElicitationRow | undefined): PendingFormTarget[] {
  if (!row) return [];
  const out: PendingFormTarget[] = [];
  const seen = new Set<string>();
  const add = (target: PendingFormTarget): void => {
    if (!target.requestId || seen.has(target.requestId)) return;
    seen.add(target.requestId);
    out.push(target);
  };
  const card = row.notification_card;
  if (card?.form?.request_id) {
    add({
      requestId: card.form.request_id,
      holder: card.holder ?? row.id,
      message: card.form.message,
    });
  }
  if (!row.subagent_parent_id) {
    if (row.detail === false) {
      for (const id of row.pending_elicitation_ids ?? []) {
        add({ requestId: id, holder: row.id });
      }
    } else {
      for (const req of row.pending_elicitations ?? []) {
        add({ requestId: req.id, holder: row.id, message: req.message });
      }
    }
  }
  return out;
}

export interface ThreadOverlayHandle {
  setHidden(hidden: boolean): void;
  focus?(): void;
}

export interface ThreadOverlayGateOptions {
  /** Called after the overlay is restored to the foreground (e.g. redraw). */
  onRestore?: () => void;
  /** Called when the screen becomes ready to auto-show a pending question form. */
  onReadyToAsk?: () => void;
  /** Scheduler for `onReadyToAsk` (defaults to `queueMicrotask`). */
  schedule?: (fn: () => void) => void;
}

export interface ThreadOverlayGateAsideOptions {
  /**
   * Whether to hide the thread overlay while `fn` runs (default `true`, for
   * external full-screen overlays like F2/F3/`/face`). Pass `false` for
   * docked in-thread dialogs so the thread view stays visible while `isAside`
   * still blocks concurrent auto-asks and triggers `onReadyToAsk` on close.
   * When the thread overlay is not yet mounted, falls back to hiding any
   * overlay that mounts mid-`fn` so native pi dialogs are never covered.
   */
  hideOverlay?: boolean;
}

export interface ThreadOverlayGate {
  readonly isMounted: boolean;
  readonly isAside: boolean;
  /** True only while an aside scope is actively hiding the thread overlay. */
  readonly isHidden: boolean;
  /**
   * Whether `askAttachedForm` may open a dialog right now. When
   * `threadView` is true, requires the thread overlay handle to be mounted so
   * the question renders in the mounted thread (or cleanly hides it if needed)
   * rather than being covered when the overlay mounts.
   */
  canAutoAsk(threadView: boolean): boolean;
  /** Register the mounted fullscreen thread overlay handle. */
  mount(handle: ThreadOverlayHandle): void;
  /** Clear the thread overlay handle when the thread view closes. */
  unmount(handle?: ThreadOverlayHandle): void;
  /**
   * Run `fn` as a modal scope. By default hides the thread overlay for the
   * full duration (even if the overlay mounts mid-dialog). With
   * `{ hideOverlay: false }` while mounted, keeps the thread overlay visible
   * for docked in-thread dialogs while still preventing overlapping auto-asks
   * and notifying `onReadyToAsk` once the outermost scope finishes.
   */
  aside<T>(fn: () => Promise<T>, opts?: ThreadOverlayGateAsideOptions): Promise<T>;
}

/**
 * Single owner of fullscreen-thread-overlay visibility and modal exclusivity
 * (`answer`, decision cards, `/copy pick`, `offerResume`, F2 `/rooms`, F3
 * `/post`, `/face`).
 *
 * Makes two classes of missed-question bugs structurally impossible:
 * 1. Startup / `/reload` / closing F1 map calling `askAttachedForm()` before
 *    `showThread()` has mounted its handle, causing the 100% overlay to mount
 *    over a dialog (hiding the question and letting Esc silently decline it).
 * 2. A question arriving while F2/F3/`/face`/`/copy pick`/a decision card
 *    holds `aside()`, then never opening once that dialog closes because
 *    nothing re-checked.
 */
export function createThreadOverlayGate(opts: ThreadOverlayGateOptions = {}): ThreadOverlayGate {
  const schedule = opts.schedule ?? ((fn: () => void) => queueMicrotask(fn));
  let handle: ThreadOverlayHandle | undefined;
  let asideDepth = 0;
  let hideDepth = 0;
  const activeDockedScopes = new Set<{ promoted: boolean }>();

  const notifyReady = (): void => {
    if (!opts.onReadyToAsk) return;
    schedule(() => {
      if (asideDepth === 0) opts.onReadyToAsk?.();
    });
  };

  return {
    get isMounted() {
      return handle !== undefined;
    },
    get isAside() {
      return asideDepth > 0;
    },
    get isHidden() {
      return hideDepth > 0;
    },
    canAutoAsk(threadView: boolean): boolean {
      if (asideDepth > 0) return false;
      return !threadView || handle !== undefined;
    },
    mount(next: ThreadOverlayHandle): void {
      handle = next;
      if (hideDepth > 0) {
        next.setHidden(true);
      } else if (asideDepth === 0) {
        notifyReady();
      }
    },
    unmount(target?: ThreadOverlayHandle): void {
      if (target && handle !== target) return;
      handle = undefined;
      // If a docked scope lost its overlay mid-flight, promote it to a hiding
      // scope so any newly mounted overlay cannot cover a native fallback dialog.
      if (activeDockedScopes.size > 0) {
        for (const scope of activeDockedScopes) {
          scope.promoted = true;
          hideDepth++;
        }
        activeDockedScopes.clear();
      }
    },
    async aside<T>(fn: () => Promise<T>, asideOpts?: ThreadOverlayGateAsideOptions): Promise<T> {
      const wantHide = asideOpts?.hideOverlay ?? true;
      const scope = { promoted: wantHide || handle === undefined || hideDepth > 0 };
      asideDepth++;
      if (scope.promoted) hideDepth++;
      else activeDockedScopes.add(scope);
      try {
        if (scope.promoted && hideDepth === 1 && handle) {
          handle.setHidden(true);
        }
        return await fn();
      } finally {
        const wasHiding = scope.promoted && hideDepth === 1;
        if (scope.promoted) {
          hideDepth = Math.max(0, hideDepth - 1);
        } else {
          activeDockedScopes.delete(scope);
        }
        asideDepth = Math.max(0, asideDepth - 1);
        if (wasHiding && handle) {
          handle.setHidden(false);
          handle.focus?.();
        }
        if (asideDepth === 0) {
          if (handle) opts.onRestore?.();
          notifyReady();
        }
      }
    },
  };
}

export interface AutoAskTracker {
  /** Pick the first pending form not already presented and not in retry cooldown. */
  pickNext(forms: readonly PendingFormTarget[], nowMs?: number): PendingFormTarget | undefined;
  /** Mark a form as presented to the user so it is not auto-reopened. */
  markAsked(requestId: string): void;
  /** Forget that `requestId` was presented so it can be auto-offered again (e.g. after thread close). */
  unmarkAsked(requestId: string): void;
  /** Temporarily defer retrying `requestId` after a transient read failure or empty race. */
  markRetryAfter(requestId: string, untilMs: number): void;
  /** Earliest pending retry timestamp among `forms`, if any are currently in cooldown. */
  nextRetryAt(forms: readonly PendingFormTarget[], nowMs?: number): number | undefined;
  hasAsked(requestId: string): boolean;
  clear(): void;
}

/**
 * Tracks which elicitation requests have already been presented automatically
 * vs temporarily deferred after a transient fetch failure, so a transient GET
 * error never permanently suppresses a question and never tight-loops.
 */
export function createAutoAskTracker(): AutoAskTracker {
  const asked = new Set<string>();
  const retryAfter = new Map<string, number>();

  return {
    pickNext(forms, nowMs = Date.now()) {
      for (const form of forms) {
        if (asked.has(form.requestId)) continue;
        const until = retryAfter.get(form.requestId);
        if (until !== undefined && nowMs < until) continue;
        if (until !== undefined) retryAfter.delete(form.requestId);
        return form;
      }
      return undefined;
    },
    markAsked(requestId) {
      asked.add(requestId);
      retryAfter.delete(requestId);
    },
    unmarkAsked(requestId) {
      asked.delete(requestId);
      retryAfter.delete(requestId);
    },
    markRetryAfter(requestId, untilMs) {
      if (asked.has(requestId)) return;
      retryAfter.set(requestId, untilMs);
    },
    nextRetryAt(forms, nowMs = Date.now()) {
      let earliest: number | undefined;
      for (const form of forms) {
        if (asked.has(form.requestId)) continue;
        const until = retryAfter.get(form.requestId);
        if (until !== undefined && until > nowMs) {
          earliest = earliest === undefined ? until : Math.min(earliest, until);
        }
      }
      return earliest;
    },
    hasAsked(requestId) {
      return asked.has(requestId);
    },
    clear() {
      asked.clear();
      retryAfter.clear();
    },
  };
}

// Terminal-escape and bidi-override patterns for untrusted elicitation text.
// Strip full sequences first (OSC, DCS/SOS/PM/APC, CSI, 2-byte ESC) so
// sequence payloads (e.g. OSC 52 clipboard data or OSC 0 window titles) are
// removed whole rather than leaving parameter text behind.
const OSC_RE = /(?:\x1b\]|\x9d)[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c|$)/g;
const STRING_SEQ_RE = /(?:\x1b[PX^_]|[\x90\x98\x9e\x9f])[^\x1b\x9c]*(?:\x1b\\|\x9c|$)/g;
const CSI_RE = /(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g;
// (Final byte 0x30-0x7e: ECMA-35's Fp, Fe and Fs, so ESC 7 / ESC 8 / ESC = leave no "7" behind.)
const ESC_SEQ_RE = /\x1b[ -/]*[0-~]/g;
const BIDI_RE = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const CTRL_MULTILINE_RE = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;
const CTRL_ALL_RE = /[\x00-\x1f\x7f-\x9f]/g;

/** Remove OSC and DCS/SOS/PM/APC sequences whole (payload included), and nothing else. */
export function stripTerminalStrings(text: string): string {
  return text.replace(OSC_RE, "").replace(STRING_SEQ_RE, "");
}

/**
 * Strip terminal escape sequences (OSC, CSI, DCS/APC/PM/SOS, ESC), C0/C1
 * control characters, DEL, and Unicode bidi overrides/isolates from
 * elicitation-supplied text before it reaches the terminal.
 *
 * When `preserveNewlines` is true (default), `\n` and `\t` are kept for
 * multi-line layout (previews, descriptions, form messages) and `\r\n` is
 * normalized to `\n`. When false, newlines and tabs collapse to spaces.
 */
export function sanitizeTerminalText(text: string, opts: { preserveNewlines?: boolean } = {}): string {
  const preserveNewlines = opts.preserveNewlines ?? true;
  let cleaned = text
    .replace(OSC_RE, "")
    .replace(STRING_SEQ_RE, "")
    .replace(CSI_RE, "")
    .replace(ESC_SEQ_RE, "")
    .replace(BIDI_RE, "");
  if (preserveNewlines) {
    return cleaned.replace(/\r\n?/g, "\n").replace(CTRL_MULTILINE_RE, "");
  }
  return cleaned.replace(/[\r\n\t]+/g, " ").replace(CTRL_ALL_RE, "");
}

/** Sanitize untrusted elicitation text to a single safe terminal line. */
export function sanitizeTerminalLine(text: string): string {
  return sanitizeTerminalText(text, { preserveNewlines: false }).replace(/\s+/g, " ").trim();
}

/**
 * Sanitize an agent-reply or notification notice to one safe terminal line,
 * truncated to `maxChars`. Returns `""` when nothing printable remains.
 */
export function formatNoticeGist(text: string, maxChars = 240): string {
  const line = sanitizeTerminalLine(text);
  return line.length > maxChars ? `${line.slice(0, maxChars - 1)}…` : line;
}

/**
 * Sanitize a session failure (`failure.last_error` or `launch_error`) for
 * single-line display in notifications, the F1 map, and status banners.
 */
export function formatFailureSummary(
  lastError: string | undefined,
  opts: { maxLines?: number; dropCloningLines?: boolean } = {},
): string | undefined {
  if (!lastError) return undefined;
  const maxLines = opts.maxLines ?? 2;
  const dropCloningLines = opts.dropCloningLines ?? false;
  const cleaned = sanitizeTerminalText(lastError, { preserveNewlines: true });
  const joined = cleaned
    .split("\n")
    .map((line) => sanitizeTerminalLine(line))
    .filter((line) => line && !line.startsWith("; full diagnostic") && (!dropCloningLines || !line.startsWith("Cloning into")))
    .slice(0, maxLines)
    .join(" ")
    .replace(/Cloning into '[^']*'\.\.\.\s*/g, "");
  const summary = sanitizeTerminalLine(joined);
  return summary || undefined;
}

/**
 * Build single-line, sanitized, unique display labels for `options` that never
 * collide with each other or with reserved dialog action labels (`Decline to
 * answer`, `Type your own answer…`, etc.), so `labels.indexOf(picked)` always
 * maps back to the exact option while keeping `option.value` intact for submit.
 */
export function buildOptionLabels(
  options: readonly ElicitationOptionLike[],
  reserved: readonly string[] = [],
): string[] {
  const taken = new Set(reserved);
  return options.map((o, index) => {
    const title = sanitizeTerminalLine(o.title) || sanitizeTerminalLine(o.value) || `Option ${index + 1}`;
    const desc = o.description ? sanitizeTerminalLine(o.description) : "";
    const base = desc ? `${title}: ${desc}` : title;
    let label = base;
    if (taken.has(label)) {
      const valueTag = sanitizeTerminalLine(o.value);
      label = valueTag && valueTag !== title ? `${base} [${valueTag}]` : `${base} (#${index + 1})`;
      let suffix = 2;
      while (taken.has(label)) {
        label = `${base} (#${index + 1}.${suffix++})`;
      }
    }
    taken.add(label);
    return label;
  });
}

export interface FormattedPreviews {
  /** Plain text block for inlining in a dialog header (`inline: true`) or Markdown for `mj-form` (`inline: false`). */
  text: string;
  /** True when short enough to show directly in the select/checklist header. */
  inline: boolean;
}

/** Choose a Markdown code fence that does not appear inside `body`. */
function safeMarkdownFence(body: string): string {
  let fence = "```";
  while (body.includes(fence)) {
    fence += "`";
  }
  return fence;
}

/**
 * Format option `preview` blocks (e.g. Claude Code `AskUserQuestion` previews)
 * so pi displays them safely before the user picks. Strips terminal escape
 * sequences, control characters, and bidi overrides from both titles and
 * previews. Short previews inline cleanly into the dialog header; long ones
 * format as Markdown for an `mj-form` entry above the dialog so choices stay
 * on screen.
 */
export function formatOptionPreviews(
  options: readonly ElicitationOptionLike[],
  limits: { maxInlineLines?: number; maxInlineChars?: number } = {},
): FormattedPreviews | undefined {
  const withPreviews = options
    .map((o, index) => {
      if (typeof o.preview !== "string") return undefined;
      const body = sanitizeTerminalText(o.preview, { preserveNewlines: true }).trimEnd();
      if (!body.trim()) return undefined;
      const title = sanitizeTerminalLine(o.title) || sanitizeTerminalLine(o.value) || `Option ${index + 1}`;
      return { title, body };
    })
    .filter((entry): entry is { title: string; body: string } => entry !== undefined);
  if (!withPreviews.length) return undefined;
  const maxInlineLines = limits.maxInlineLines ?? 12;
  const maxInlineChars = limits.maxInlineChars ?? 600;

  const plainBlocks = withPreviews.map(({ title, body }) => {
    const indented = body.split("\n").map((line) => `  ${line}`).join("\n");
    return `• ${title}\n${indented}`;
  });
  const plainText = `Previews:\n${plainBlocks.join("\n\n")}`;
  const lineCount = plainText.split("\n").length;
  if (lineCount <= maxInlineLines && plainText.length <= maxInlineChars) {
    return { text: plainText, inline: true };
  }

  const mdBlocks = withPreviews.map(({ title, body }) => {
    const fence = safeMarkdownFence(body);
    return `**${title}**\n\n${fence}\n${body}\n${fence}`;
  });
  return { text: mdBlocks.join("\n\n"), inline: false };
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
  | { kind: "already_resolved" }
  | { kind: "interrupted" };

export interface RunGuardedElicitationOptions {
  client: ElicitationClient;
  sessionId: string;
  requestId: string;
  getRow: () => ElicitationRow | undefined;
  isFeedLive: () => boolean;
  onWatch?: (watch: ElicitationWatch | undefined) => void;
  fill: (
    signal: AbortSignal,
  ) => Promise<Record<string, string | number | boolean | string[]> | "decline" | "closed" | "interrupted" | undefined>;
  pollMs?: number;
}

/**
 * Run one question form under the live-watcher + pre-POST guard.
 *
 * - Closes `fill` via `signal` as soon as the daemon drops the request, sending
 *   nothing and returning `{ kind: "answered_elsewhere" }`.
 * - When the local thread view closes mid-form (`"interrupted"`), sends nothing
 *   and returns `{ kind: "interrupted" }` so the request stays open on the daemon.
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
  let filled: Record<string, string | number | boolean | string[]> | "decline" | "closed" | "interrupted" | undefined;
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
  if (filled === "interrupted") {
    return { kind: "interrupted" };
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
