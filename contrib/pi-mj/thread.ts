// Helpers for the attached session's view (showThread in mj.ts):
//   - mouse wheel and page scrolling with top-of-history detection
//   - /copy argument parsing, entry selection, and clipboard writing (local + OSC 52)
//   - progressive history windowing and /sessions/{id}/history merging
//
// Kept pure and independent of pi so `node --test` can exercise them directly
// (thread.test.ts).

import { spawn } from "node:child_process";
import { cleanLine, cleanName } from "./display.ts";
import { sanitizeTerminalText } from "./elicitation.ts";

/** Subset of mj.ts's Entry that this module reads and produces. */
export interface ThreadEntry {
  id: number;
  updated_seq: number;
  role: string;
  label: string;
  lines: string[];
  glyph: string;
  tone: string;
  tool_status?: string;
  command_id?: string;
  stable_id?: string;
  tool_detail_trimmed?: boolean;
  recorded_at_ms?: number;
  tool_ended_at_ms?: number;
}

/** One stored history row from `GET /api/v1/sessions/{id}/history`. */
export interface HistoryItem {
  stable_id: string;
  position: number;
  role: string;
  tool_detail_trimmed?: boolean;
  text: string;
  label?: string;
  recorded_at_ms?: number;
}

export interface HistoryCursor {
  position: number;
  stable_id: string;
}

export interface HistoryPage {
  items: HistoryItem[];
  before: HistoryCursor | null;
  frontier: number;
}

/** Normalized mouse event delivered by pi-tui in fullscreen mode. */
export interface ThreadMouseEvent {
  type: "press" | "release" | "drag" | "move" | "click" | "wheel";
  button: "left" | "middle" | "right" | "none";
  x: number;
  y: number;
  screenX: number;
  screenY: number;
  width: number;
  height: number;
  shift: boolean;
  alt: boolean;
  ctrl: boolean;
  wheelDelta?: number;
  clickCount?: number;
}

export interface ThreadMouseResult {
  handled?: boolean;
  capture?: boolean;
  focus?: boolean;
  render?: boolean;
}

// ---------------------------------------------------------------------------
// Scrolling and mouse routing
// ---------------------------------------------------------------------------

export type TopScrollAction = "expanded" | "loading" | "none";

/**
 * Apply an upward scroll delta (`deltaUp > 0` scrolls toward older lines,
 * `deltaUp < 0` toward newer lines) against the last rendered `maxScroll`.
 *
 * When scrolling past the top (`desired > maxScroll`), `onPastTop` is asked to
 * reveal or load earlier entries:
 * - `"expanded"`: local in-memory entries were revealed synchronously, so keep
 *   `desired` unclamped until the immediate re-render measures the new height.
 * - `"loading"` / `"none"`: clamp to `maxScroll` so `scroll` never drifts past
 *   the top and scrolling back down responds immediately.
 */
export function applyScrollDelta(
  currentScroll: number,
  deltaUp: number,
  maxScroll: number,
  onPastTop?: () => TopScrollAction,
): { scroll: number; changed: boolean; action: TopScrollAction } {
  const safeMax = Math.max(0, Math.trunc(maxScroll));
  const delta = Number.isFinite(deltaUp) ? Math.trunc(deltaUp) : 0;
  if (delta === 0) return { scroll: Math.max(0, Math.min(safeMax, currentScroll)), changed: false, action: "none" };
  const desired = currentScroll + delta;
  if (delta > 0 && desired > safeMax) {
    const action = onPastTop?.() ?? "none";
    const next = action === "expanded" ? desired : safeMax;
    return { scroll: next, changed: next !== currentScroll || action !== "none", action };
  }
  const next = Math.max(0, Math.min(safeMax, desired));
  return { scroll: next, changed: next !== currentScroll, action: "none" };
}

/**
 * Route a pi-tui fullscreen mouse event in `showThread`:
 * - Events inside the editor's rows are offered to the editor first (clicks
 *   place the cursor, wheel over an open autocomplete list scrolls the list).
 * - Remaining wheel events scroll the conversation (`wheelDelta < 0` scrolls up,
 *   `wheelDelta > 0` scrolls down) and are always consumed so they never leak to
 *   pi's hidden transcript behind the overlay.
 * - Left clicks outside the editor are offered to `onClick` (e.g., clickable
 *   tool chips); only when `onClick` returns `true` is the event consumed.
 * - All other events (left-button press/drag/release, non-hit clicks,
 *   right-click paste) return `undefined` so pi-tui's own selection, OSC 8 links,
 *   and right-click paste continue working unchanged.
 */
export function routeThreadMouse(
  event: ThreadMouseEvent,
  layout: { editorStartRow: number; editorHeight: number },
  handlers: {
    forwardToEditor?: (event: ThreadMouseEvent) => ThreadMouseResult | undefined;
    onWheel: (deltaUp: number) => boolean;
    onClick?: (event: ThreadMouseEvent) => boolean;
  },
): ThreadMouseResult | undefined {
  if (
    handlers.forwardToEditor &&
    layout.editorHeight > 0 &&
    event.y >= layout.editorStartRow &&
    event.y < layout.editorStartRow + layout.editorHeight
  ) {
    const editorResult = handlers.forwardToEditor({
      ...event,
      y: event.y - layout.editorStartRow,
      height: layout.editorHeight,
    });
    if (editorResult) return editorResult;
  }
  if (event.type === "wheel") {
    const deltaUp = -(event.wheelDelta ?? 0);
    const changed = deltaUp !== 0 && handlers.onWheel(deltaUp);
    return { handled: true, render: changed };
  }
  if (event.type === "click" && event.button === "left" && handlers.onClick?.(event)) {
    return { handled: true, render: true };
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// History windowing and /sessions/{id}/history merging
// ---------------------------------------------------------------------------

/** Mjolnir's mark of a context clear (`/clear`, or `/new` in pi). */
export function isClearMarkEntry(entry: Pick<ThreadEntry, "role" | "lines">): boolean {
  return entry.role === "system" && /^Context cleared\b/.test(entry.lines[0] ?? "");
}

/** The entries from the last context clear onward (all of them when there was none). */
export function entriesSinceClear<T extends Pick<ThreadEntry, "role" | "lines">>(entries: T[]): T[] {
  for (let i = entries.length - 1; i >= 0; i--) {
    if (isClearMarkEntry(entries[i])) return entries.slice(i);
  }
  return entries;
}

/** Highest `Context cleared` entry id in `entries`, or `null` if none is present. */
export function newestClearMarkId(entries: Iterable<Pick<ThreadEntry, "id" | "role" | "lines">>): number | null {
  let latest: number | null = null;
  for (const entry of entries) {
    if (isClearMarkEntry(entry) && (latest === null || entry.id > latest)) latest = entry.id;
  }
  return latest;
}

/** Mutable history-paging fields on an attached session, reconciled when live entries update. */
export interface HistoryPagingState<T extends ThreadEntry = ThreadEntry> {
  olderEntries: T[];
  historyCursor: HistoryCursor | null;
  hasMoreHistory: boolean;
  loadingHistory: boolean;
  historyError?: string;
  /** Incremented whenever older history is discarded so stale in-flight fetches are ignored. */
  historyGeneration: number;
  /** Highest live `Context cleared` entry id already reconciled. */
  liveClearId: number | null;
}

/**
 * Reconcile stored history state after a `GET /conversations/{id}` update.
 *
 * - When a new `Context cleared` entry appears in the live entries (from `/clear`,
 *   `/new`, `/reset`, or another surface), discards `olderEntries`, clears
 *   `historyCursor`/`historyError`/`loadingHistory`, sets `hasMoreHistory = false`
 *   (nothing before the clear belongs to this conversation), and bumps
 *   `historyGeneration` so any in-flight `/sessions/{id}/history` fetch is dropped.
 * - When the server forces a transcript `reset` without a live clear mark, clears
 *   stale cached `olderEntries`/`historyCursor` and re-arms `hasMoreHistory = true`
 *   against the new live window.
 *
 * Returns `true` if history state was reset.
 */
export function reconcileHistoryOnTranscript<T extends ThreadEntry>(
  state: HistoryPagingState<T>,
  liveEntries: Iterable<T>,
  reset: boolean,
): boolean {
  const clearId = newestClearMarkId(liveEntries);
  if (clearId !== null && clearId !== state.liveClearId) {
    state.liveClearId = clearId;
    state.olderEntries = [];
    state.historyCursor = null;
    state.hasMoreHistory = false;
    state.loadingHistory = false;
    state.historyError = undefined;
    state.historyGeneration += 1;
    return true;
  }
  if (reset && clearId === null) {
    state.liveClearId = null;
    state.olderEntries = [];
    state.historyCursor = null;
    state.hasMoreHistory = true;
    state.loadingHistory = false;
    state.historyError = undefined;
    state.historyGeneration += 1;
    return true;
  }
  return false;
}

/** Convert a stored `HistoryItem` from `/sessions/{id}/history` into a `ThreadEntry`. */
export function historyItemToEntry(item: HistoryItem): ThreadEntry {
  const role = item.role === "plan_proposal" ? "plan-proposal" : item.role;
  const meta = roleDefaults(role);
  const lines = item.text.length ? item.text.split("\n") : [];
  return {
    id: item.position,
    updated_seq: item.position,
    role,
    label: item.label ?? meta.label,
    lines,
    glyph: meta.glyph,
    tone: meta.tone,
    ...(item.stable_id ? { stable_id: item.stable_id } : {}),
    ...(item.tool_detail_trimmed !== undefined ? { tool_detail_trimmed: item.tool_detail_trimmed } : {}),
    ...(item.recorded_at_ms !== undefined ? { recorded_at_ms: item.recorded_at_ms } : {}),
  };
}

function roleDefaults(role: string): { label: string; glyph: string; tone: string } {
  switch (role) {
    case "user":
      return { label: "You", glyph: "❯", tone: "user" };
    case "agent":
      return { label: "Agent", glyph: "●", tone: "agent" };
    case "message":
      return { label: "Message", glyph: "←", tone: "muted" };
    case "thought":
      return { label: "Thinking", glyph: "○", tone: "muted" };
    case "tool":
      return { label: "Tool", glyph: "✓", tone: "done" };
    case "plan":
      return { label: "Plan", glyph: "◇", tone: "muted" };
    case "plan-proposal":
      return { label: "Proposed plan", glyph: "◈", tone: "agent" };
    case "terminal":
      return { label: "Terminal", glyph: "─", tone: "muted" };
    default:
      return { label: "Mjolnir", glyph: "─", tone: "muted" };
  }
}

/**
 * Merge a freshly fetched `/sessions/{id}/history` page into the already loaded
 * `olderEntries`, keeping only items strictly older than `oldestLiveId`,
 * deduplicated by position and clipped at the newest `Context cleared` mark.
 */
export function mergeHistoryPage(
  existingOlder: ThreadEntry[],
  pageItems: HistoryItem[],
  oldestLiveId: number | null,
): { olderEntries: ThreadEntry[]; added: number; hitClear: boolean } {
  const byId = new Map<number, ThreadEntry>();
  for (const entry of existingOlder) {
    if (oldestLiveId === null || entry.id < oldestLiveId) byId.set(entry.id, entry);
  }
  const beforeCount = byId.size;
  for (const item of pageItems) {
    if (oldestLiveId !== null && item.position >= oldestLiveId) continue;
    const converted = historyItemToEntry(item);
    if (!converted.lines.length) continue;
    if (!byId.has(converted.id)) byId.set(converted.id, converted);
  }
  const sorted = [...byId.values()].sort((x, y) => x.id - y.id);
  const sliced = entriesSinceClear(sorted);
  const hitClear = sliced.length > 0 && isClearMarkEntry(sliced[0]);
  const added = Math.max(0, sliced.length - beforeCount);
  return { olderEntries: sliced, added, hitClear };
}

/**
 * Combine loaded stored history (`olderEntries`) and live conversation entries,
 * clipped at the last `Context cleared` mark, and slice the tail to `visibleCount`.
 */
export function buildVisibleConversation<T extends ThreadEntry>(
  liveEntries: Iterable<T>,
  olderEntries: T[],
  visibleCount: number,
): {
  all: T[];
  visible: T[];
  hiddenLocal: number;
  hasClearMark: boolean;
  clearMarkId: number | null;
  oldestLiveId: number | null;
} {
  const sortedLive = [...liveEntries].sort((x, y) => x.id - y.id);
  const oldestLiveId = sortedLive.length ? sortedLive[0].id : null;
  const filteredOlder = oldestLiveId === null ? olderEntries : olderEntries.filter((e) => e.id < oldestLiveId);
  const combined = filteredOlder.length ? [...filteredOlder, ...sortedLive] : sortedLive;
  const all = entriesSinceClear(combined);
  const hasClearMark = all.length > 0 && isClearMarkEntry(all[0]);
  const clearMarkId = hasClearMark ? all[0].id : null;
  const limit = Math.max(1, Math.trunc(visibleCount));
  const hiddenLocal = Math.max(0, all.length - limit);
  const visible = hiddenLocal > 0 ? all.slice(-limit) : all;
  return { all, visible, hiddenLocal, hasClearMark, clearMarkId, oldestLiveId };
}

/**
 * Tracks how many entries from the tail of the conversation are shown in
 * `showThread`: starts at `initialLimit`, grows automatically as new live
 * entries or older server-history pages arrive (so the top never slips away
 * while reading), expands in steps when the user scrolls past the top, and
 * resets cleanly on a new context clear.
 */
export class HistoryWindow {
  private readonly initialLimit: number;
  private count: number;
  private initialized = false;
  private lastTotal = 0;
  private lastClearMarkId: number | null = null;
  private lastOldestId: number | null = null;

  constructor(initialLimit: number) {
    this.initialLimit = Math.max(1, Math.trunc(initialLimit));
    this.count = this.initialLimit;
  }

  get visibleCount(): number {
    return this.count;
  }

  sync(total: number, clearMarkId: number | null, oldestId: number | null = null): number {
    const isForwardClear =
      clearMarkId !== null &&
      clearMarkId !== this.lastClearMarkId &&
      (this.lastOldestId === null || clearMarkId > this.lastOldestId);
    if (isForwardClear) {
      this.lastClearMarkId = clearMarkId;
      this.lastOldestId = oldestId;
      this.count = this.initialLimit;
      this.lastTotal = total;
      this.initialized = total > 0;
      return this.count;
    }
    if (clearMarkId !== null) this.lastClearMarkId = clearMarkId;
    if (!this.initialized) {
      if (total > 0) {
        this.initialized = true;
        this.count = this.initialLimit;
        this.lastTotal = total;
        this.lastOldestId = oldestId;
      }
      return this.count;
    }
    if (oldestId !== null) this.lastOldestId = oldestId;
    if (total > this.lastTotal) {
      this.count += total - this.lastTotal;
      this.lastTotal = total;
    } else if (total < this.lastTotal) {
      this.lastTotal = total;
      this.count = Math.min(this.count, Math.max(this.initialLimit, total));
    }
    return this.count;
  }

  /** Reveal up to `step` additional in-memory entries. Returns true if more were revealed. */
  revealMore(total: number, step = this.initialLimit): boolean {
    if (this.count >= total) return false;
    this.count = Math.min(total, this.count + Math.max(1, Math.trunc(step)));
    this.lastTotal = total;
    this.initialized = true;
    return true;
  }
}

/**
 * Top-of-conversation notice rendered at `body[0]` (scrolling with the
 * conversation, never pinned at the bottom). Returns `null` when nothing needs
 * to be announced.
 */
export function earlierEntriesBanner(opts: {
  title: string;
  hiddenLocal: number;
  loadingHistory: boolean;
  historyError?: string;
  confirmedMoreHistory: boolean;
}): string | null {
  if (opts.hiddenLocal > 0) {
    const noun = opts.hiddenLocal === 1 ? "entry" : "entries";
    return `… ${opts.hiddenLocal} earlier ${noun} of ${opts.title} not shown (scroll up to load)`;
  }
  if (opts.loadingHistory) {
    return `… loading earlier entries of ${opts.title}…`;
  }
  if (opts.historyError) {
    return `… could not load earlier entries of ${opts.title}: ${opts.historyError} (scroll up to retry)`;
  }
  if (opts.confirmedMoreHistory) {
    return `… earlier entries of ${opts.title} available (scroll up to load)`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// /copy command and clipboard delivery (local tools + OSC 52)
// ---------------------------------------------------------------------------

export type CopyRequest =
  | { kind: "answer"; index: number }
  | { kind: "all" }
  | { kind: "pick" }
  | { kind: "usage" };

/** Parse `/copy ...` typed in a session's view. Returns `null` if not a `/copy` command. */
export function parseCopyCommand(input: string): CopyRequest | null {
  const trimmed = input.trim();
  if (trimmed === "/copy") return { kind: "answer", index: 1 };
  if (!trimmed.startsWith("/copy ")) return null;
  const arg = trimmed.slice(6).trim().toLowerCase();
  if (!arg || arg === "last") return { kind: "answer", index: 1 };
  if (arg === "all") return { kind: "all" };
  if (arg === "pick" || arg === "list" || arg === "?") return { kind: "pick" };
  if (/^[1-9]\d*$/.test(arg)) return { kind: "answer", index: Number.parseInt(arg, 10) };
  return { kind: "usage" };
}

export function isAnswerEntry(entry: Pick<ThreadEntry, "role" | "lines">): boolean {
  return (entry.role === "agent" || entry.role === "plan-proposal") && entry.lines.some((l) => l.trim().length > 0);
}

/**
 * An entry's text as it is copied: no control sequence of any kind (an
 * agent's `ESC[201~` must not end a shell's bracketed paste), TAB and
 * newlines kept.
 */
export function entryPlainText(entry: Pick<ThreadEntry, "lines">): string {
  return clipboardText(entry.lines.join("\n"));
}

/** Text for the clipboard (wl-copy, pbcopy, OSC 52): strictly cleaned, TAB and newlines kept. */
export function clipboardText(text: string): string {
  return sanitizeTerminalText(text, { preserveNewlines: true });
}

/**
 * A child's hand-back in a "Mailbox events:" entry, as its event line and
 * the child's own report, without Mjolnir's evidence block (state, the
 * observation note, processes, working tree, changes, report directory).
 * Other events stay as they are.
 */
export function compactMailboxLines(lines: string[]): string[] {
  if (lines[0] !== "Mailbox events:") return lines;
  const out: string[] = [];
  let event: string[] = [];
  const flush = () => {
    if (!event.length) return;
    const at = event.findIndex((l) => /^\s*Report directory:/.test(l));
    if (at < 0) {
      out.push(...event.map((l) => l.replace(/^ {2}/, "")));
    } else {
      const head = event[0].replace(/^\s*-\s*/, "").replace(/^Child task /, "");
      const report = event.slice(at + 1).map((l) => l.replace(/^ {4}/, ""));
      while (report.length && !report[0].trim()) report.shift();
      out.push(`↳ ${head}`, ...report.slice(0, 6).map((l) => `  ${l}`));
      if (report.length > 6) out.push(`  … ${report.length - 6} more lines (Ctrl+O)`);
    }
    event = [];
  };
  for (const line of lines.slice(1)) {
    if (/^ {2}- /.test(line)) {
      flush();
      event = [line];
    } else event.push(line);
  }
  flush();
  return out;
}

/**
 * Compact an entry for `/copy all` so it matches the compacted view instead of
 * dumping megabytes of raw tool output, terminal logs, reasoning traces, or
 * mailbox evidence blocks. Individual entries copied via `/copy [N]` or
 * `/copy pick` still copy full raw text.
 */
export function compactLinesForCopyAll(entry: Pick<ThreadEntry, "role" | "lines">): string[] {
  let lines = compactMailboxLines(entry.lines);
  if ((entry.role === "tool" || entry.role === "terminal" || entry.role === "thought") && lines.length > 6) {
    lines = [...lines.slice(0, 6), `… ${lines.length - 6} more lines`];
  }
  return lines;
}

export function formatAllEntriesText(entries: ThreadEntry[], officerTitle?: string): string {
  const cleanOfficer = officerTitle ? cleanName(officerTitle) : "";
  const blocks: string[] = [];
  for (const entry of entries) {
    const label = cleanOfficer && entry.role === "agent" ? cleanOfficer : entry.label;
    const body = compactLinesForCopyAll(entry).join("\n");
    blocks.push(body ? `${entry.glyph} ${label}\n${body}` : `${entry.glyph} ${label}`);
  }
  return blocks.join("\n\n");
}

export interface CopySelection {
  text: string;
  description: string;
}

/**
 * Pick the text for a `/copy` request from `entries` (oldest first, already
 * filtered with `entriesSinceClear`). Individual replies copy full raw text;
 * `/copy all` copies the loaded conversation in compacted form.
 */
export function selectCopyTarget(
  entries: ThreadEntry[],
  request: Exclude<CopyRequest, { kind: "pick" | "usage" }>,
  officerTitle?: string,
): CopySelection | { error: string } {
  const nonEmpty = entries.filter((e) => e.lines.some((l) => l.trim().length > 0));
  if (!nonEmpty.length) return { error: "nothing in this conversation to copy yet" };

  if (request.kind === "all") {
    return {
      text: formatAllEntriesText(entries, officerTitle),
      description: `loaded thread since clear (${entries.length} ${entries.length === 1 ? "entry" : "entries"}, compacted)`,
    };
  }

  const answers = nonEmpty.filter(isAnswerEntry);
  if (!answers.length) {
    if (request.index === 1) {
      const last = nonEmpty[nonEmpty.length - 1];
      return { text: entryPlainText(last), description: `last entry (${last.label})` };
    }
    return { error: "no replies in this conversation yet (/copy pick lists all entries)" };
  }
  if (request.index > answers.length) {
    return {
      error: `only ${answers.length} ${answers.length === 1 ? "reply" : "replies"} in this conversation (/copy pick lists all entries)`,
    };
  }
  const chosen = answers[answers.length - request.index];
  const label = request.index === 1 ? "last reply" : `reply #${request.index} from last`;
  return { text: entryPlainText(chosen), description: label };
}

/** Build picker choices for `/copy pick`, newest entry first. */
export function buildCopyPickChoices(entries: ThreadEntry[], officerTitle?: string): { label: string; entry: ThreadEntry }[] {
  const cleanOfficer = officerTitle ? cleanName(officerTitle) : "";
  const nonEmpty = entries.filter((e) => e.lines.some((l) => l.trim().length > 0));
  const choices: { label: string; entry: ThreadEntry }[] = [];
  for (let i = nonEmpty.length - 1, rank = 1; i >= 0; i--, rank++) {
    const entry = nonEmpty[i];
    const who = cleanOfficer && entry.role === "agent" ? cleanOfficer : entry.label;
    const firstLine = (entry.lines.find((l) => l.trim().length > 0) ?? "").trim().replace(/\s+/g, " ");
    const preview = firstLine.length > 60 ? `${firstLine.slice(0, 59)}…` : firstLine;
    const bytes = Buffer.byteLength(entryPlainText(entry), "utf8");
    choices.push({
      label: `${rank}. ${entry.glyph} ${who} · ${preview} (${entry.lines.length}L, ${formatByteSize(bytes)})`,
      entry,
    });
  }
  return choices;
}

export function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Encoded base64 length above which older terminals (XTerm defaults, tmux with
 * default buffer-limit) may truncate OSC 52. Modern terminals (Ghostty, Kitty,
 * WezTerm, Alacritty, iTerm2) accept much larger payloads, so we still emit it
 * over SSH and note the size rather than refusing.
 */
export const SAFE_OSC52_ENCODED_BYTES = 100_000;

export type TerminalMultiplexer = "tmux" | "screen";

export function detectMultiplexer(env: Record<string, string | undefined>): TerminalMultiplexer | undefined {
  if (env.TMUX) return "tmux";
  if (env.STY) return "screen";
  return undefined;
}

export function isRemoteTerminal(env: Record<string, string | undefined>): boolean {
  return Boolean(env.SSH_TTY || env.SSH_CLIENT || env.SSH_CONNECTION);
}

/** GNU screen's internal DCS string buffer is 768 bytes; chunk safely below it. */
const SCREEN_DCS_CHUNK = 512;

/**
 * Build an OSC 52 clipboard sequence, wrapped in DCS passthrough when inside
 * tmux (`$TMUX`) or GNU screen (`$STY`) so the multiplexer can forward it to
 * the outer terminal.
 */
export function osc52Sequence(text: string, env: Record<string, string | undefined> = {}): string {
  const raw = `\x1b]52;c;${Buffer.from(text, "utf8").toString("base64")}\x07`;
  const mux = detectMultiplexer(env);
  if (mux === "tmux") {
    return `\x1bPtmux;${raw.replaceAll("\x1b", "\x1b\x1b")}\x1b\\`;
  }
  if (mux === "screen") {
    let out = "";
    for (let i = 0; i < raw.length; i += SCREEN_DCS_CHUNK) {
      out += `\x1bP${raw.slice(i, i + SCREEN_DCS_CHUNK)}\x1b\\`;
    }
    return out;
  }
  return raw;
}

export function localClipboardCommands(
  platform: string,
  env: Record<string, string | undefined>,
): [string, string[]][] {
  if (platform === "darwin") return [["pbcopy", []]];
  if (platform === "win32") return [["clip", []]];
  const cmds: [string, string[]][] = [];
  if (env.TERMUX_VERSION) cmds.push(["termux-clipboard-set", []]);
  if (env.WAYLAND_DISPLAY) cmds.push(["wl-copy", []]);
  if (env.DISPLAY) {
    cmds.push(["xclip", ["-selection", "clipboard"]], ["xsel", ["--clipboard", "--input"]]);
  }
  return cmds;
}

export interface ClipboardDeps {
  platform?: string;
  env?: Record<string, string | undefined>;
  isTTY?: boolean;
  writeStdout?: (chunk: string) => void;
  runCommand?: (command: string, args: string[], input: string) => Promise<boolean>;
}

export interface CopyResult {
  ok: boolean;
  via?: string;
  bytes: number;
  lines: number;
  largeOsc52?: boolean;
  /** Set when delivery relied on OSC 52 passthrough inside tmux/screen (unverifiable). */
  multiplexer?: TerminalMultiplexer;
  error?: string;
}

/**
 * Spawn a local clipboard command (`wl-copy`, `xclip`, `xsel`, `pbcopy`, etc.).
 *
 * Intentionally detached (`detached: true` + `unref()`) with stdout/stderr
 * ignored: on Wayland and X11, `wl-copy` and `xclip` fork a background
 * selection-owner daemon that MUST outlive pi/this process to keep serving
 * paste requests until another application replaces the clipboard; ignoring
 * stdout/stderr prevents the spawn from blocking on the daemon's inherited fds.
 */
export function runDetachedClipboardCommand(command: string, args: string[], input: string, timeoutMs = 5000): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args, {
        stdio: ["pipe", "ignore", "ignore"],
        detached: true,
        windowsHide: true,
      });
    } catch {
      return finish(false);
    }
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // already exited
      }
      finish(false);
    }, timeoutMs);
    timer.unref?.();
    child.on("error", () => finish(false));
    child.on("close", (code) => finish(code === 0));
    child.stdin?.on("error", () => {
      // broken pipe handled by close/error
    });
    child.stdin?.end(input, "utf8");
    child.unref();
  });
}

/**
 * Copy arbitrarily long text to the user's clipboard:
 * - Over SSH: emits OSC 52 to the controlling terminal (wrapped in tmux/screen
 *   DCS passthrough when `$TMUX`/`$STY` is set; never writes to the remote
 *   host's local clipboard) with no artificial refusal cap.
 * - Locally: uses the system clipboard tool (`wl-copy`, `xclip`/`xsel`,
 *   `pbcopy`, `clip`) which handles any size, plus OSC 52 when within the
 *   conservative 100 KB encoded threshold (or as a fallback if no local tool
 *   succeeds).
 */
export async function copyToClipboard(raw: string, deps: ClipboardDeps = {}): Promise<CopyResult> {
  // (The one way to the clipboard: whatever a caller hands in is cleaned here.)
  const text = clipboardText(raw);
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const isTTY = deps.isTTY ?? Boolean(process.stdout.isTTY);
  const writeStdout = deps.writeStdout ?? ((chunk: string) => { process.stdout.write(chunk); });
  const runCommand = deps.runCommand ?? runDetachedClipboardCommand;

  const bytes = Buffer.byteLength(text, "utf8");
  const lines = text.length === 0 ? 0 : text.split("\n").length;
  const remote = isRemoteTerminal(env);
  const encodedLength = Math.ceil(bytes / 3) * 4;
  const multiplexer = detectMultiplexer(env);

  if (!remote) {
    for (const [cmd, args] of localClipboardCommands(platform, env)) {
      if (await runCommand(cmd, args, text)) {
        // Also emit OSC 52 for normal-sized payloads (helps nested terminals),
        // but skip huge OSC 52 so a terminal with a smaller OSC 52 buffer
        // cannot overwrite the full payload we just sent to wl-copy/pbcopy.
        if (isTTY && encodedLength <= SAFE_OSC52_ENCODED_BYTES) {
          writeStdout(osc52Sequence(text, env));
        }
        return { ok: true, via: cmd, bytes, lines };
      }
    }
  }

  if (isTTY) {
    writeStdout(osc52Sequence(text, env));
    return {
      ok: true,
      via: "OSC 52",
      bytes,
      lines,
      largeOsc52: encodedLength > SAFE_OSC52_ENCODED_BYTES,
      ...(multiplexer ? { multiplexer } : {}),
    };
  }

  return {
    ok: false,
    bytes,
    lines,
    error: "no clipboard tool available and stdout is not a TTY",
  };
}

export function formatCopyNotice(description: string, result: CopyResult): string {
  if (!result.ok) return `could not copy ${description}: ${result.error ?? "clipboard unavailable"}`;
  const size = `${result.lines} ${result.lines === 1 ? "line" : "lines"}, ${formatByteSize(result.bytes)}`;
  if (result.multiplexer === "tmux") {
    const caveat = result.largeOsc52
      ? "requires tmux allow-passthrough on; over 75 KB may truncate"
      : "requires tmux allow-passthrough on (or set-clipboard)";
    return `sent ${description} via tmux OSC 52 passthrough (${size} — ${caveat})`;
  }
  if (result.multiplexer === "screen") {
    const caveat = result.largeOsc52
      ? "requires outer terminal OSC 52; over 75 KB may truncate"
      : "requires outer terminal OSC 52 support";
    return `sent ${description} via screen OSC 52 passthrough (${size} — ${caveat})`;
  }
  const base = `copied ${description} (${size} via ${result.via})`;
  return result.largeOsc52
    ? `${base} — over 75 KB; terminals with a small OSC 52 limit may truncate`
    : base;
}

/**
 * Match a single-line slash command with optional trailing arguments
 * (`"/face"` or `"/face settings"` -> `""` or `"settings"`), rejecting prefix
 * collisions like `"/facebook"` and any multi-line prompt (`\n` / `\r`).
 */
export function matchSlashCommandArgs(text: string, command: string): string | null {
  if (text.includes("\n") || text.includes("\r")) return null;
  const trimmed = text.trim();
  if (trimmed === command) return "";
  if (trimmed.startsWith(`${command} `) || trimmed.startsWith(`${command}\t`)) {
    return trimmed.slice(command.length).trim();
  }
  return null;
}

/** Handed-over agent-face/helm slash command names that can be escaped with `//`. */
export const HANDOVER_COMMAND_NAMES = ["rooms", "post", "sound", "face", "backlog", "memory"] as const;

const HANDOVER_ESCAPE_RE = new RegExp(
  `^([ \\t]*)//((?:${HANDOVER_COMMAND_NAMES.join("|")})(?=$|[ \\t\\r\\n]))([\\s\\S]*)$`,
);

/**
 * Unescape a prompt starting with `//<name>` for one of the handed-over
 * agent-face/helm commands (`//backlog` -> `/backlog`, preserving arguments and
 * body). Any other `//...` text (such as `// comment` or `//backlog-item`)
 * returns `null` so it passes through verbatim.
 */
export function unescapeHandoverCommand(value: string): string | null {
  const match = HANDOVER_ESCAPE_RE.exec(value);
  if (!match) return null;
  return `${match[1]}/${match[2]}${match[3]}`;
}

export interface HandOverAsk<TCtx> {
  args: string;
  ctx: TCtx;
  taken: boolean;
  wait: (p: Promise<unknown>) => void;
}

export interface HandOverOptions<TCtx> {
  event: string;
  args: string;
  what: string;
  ctx: TCtx;
  emit: (event: string, ask: HandOverAsk<TCtx>) => void;
  aside: (fn: () => Promise<void>) => Promise<void>;
  /** True while the originating view is still open and attached to the captured session. */
  isSameView: () => boolean;
  /** True while the originating view component still exists (even if detached/reattached elsewhere). */
  isViewOpen: () => boolean;
  /** True while the extension itself is still live (before session_shutdown). */
  isLive: () => boolean;
  onDone?: () => void;
  fallbackToSession?: string;
  /** Send the prompt to the captured session (explicit id, never global `attached`). */
  sendFallback?: (text: string) => void;
  /** Restore unsent fallback text into the originating view's editor when it still exists. */
  restoreFallbackToEditor?: (text: string) => void;
  /** Report dropped fallback text with a visible notice when the originating view closed. */
  onFallbackDropped?: (message: string) => void;
  /** Show a one-line note in the originating view (`inView = true`) or notify outside it. */
  onNote: (message: string, inView: boolean) => void;
}

const MODAL_UI_METHODS = new Set<PropertyKey>(["custom", "select", "confirm", "input", "editor"]);

/** Format a rejected hand-over error into a safe, bounded, single-line string. */
export function formatHandOverError(err: unknown): string {
  const raw = err instanceof Error ? err.message : typeof err === "string" ? err : String(err ?? "");
  const singleLine = cleanLine(raw.replace(/[\r\n]+/g, " ")).trim();
  if (!singleLine) return "hand-over failed";
  return singleLine.length > 160 ? `${singleLine.slice(0, 157)}…` : singleLine;
}

/**
 * Emit a hand-over event to external pi extensions (agent-face / helm) without
 * hiding/restoring the thread overlay when no listener answers:
 * - Lazy `aside()`: hides the overlay synchronously on the first modal UI call
 *   (`ctx.ui.custom`/`select`/`confirm`/`input`/`editor`) or `ask.wait(p)`.
 * - Rejection-safe: every awaited promise uses `.then(onFulfilled, onRejected)`
 *   so a failing helm panel never crashes pi with an unhandled rejection; the
 *   view is restored and shows a one-line note.
 * - Live `ask.taken` decision: checks `ask.taken` after queued microtasks drain,
 *   so a microtask-delayed listener prevents fall-through (never both).
 * - Session-bound fall-through: only sends while the originating view is still
 *   open and attached to the captured session; otherwise restores the text to
 *   the editor if the view still exists, or drops it with a visible note.
 */
export function dispatchHandOver<TCtx>(opts: HandOverOptions<TCtx>): Promise<void> {
  let asideStarted = false;
  let asideDone: (() => void) | undefined;
  let asidePromise: Promise<void> | undefined;
  let pendingWaits = 0;
  let decidedNoTake = false;
  let failedMessage: string | undefined;
  let finishAsideRequested = false;

  const finishAsideIfIdle = (): void => {
    if (asideStarted && pendingWaits === 0 && !finishAsideRequested) {
      finishAsideRequested = true;
      asideDone?.();
    }
  };

  const ensureAside = (): void => {
    if (asideStarted) return;
    asideStarted = true;
    asidePromise = opts
      .aside(
        () =>
          new Promise<void>((resolve) => {
            asideDone = resolve;
            if (finishAsideRequested) resolve();
          }),
      )
      .then(
        () => {
          if (!opts.isLive()) return;
          if (failedMessage !== undefined) {
            opts.onNote(`${opts.what}: failed (${failedMessage})`, opts.isSameView());
            return;
          }
          if (opts.isSameView()) opts.onDone?.();
        },
        (err: unknown) => {
          if (!opts.isLive()) return;
          opts.onNote(`${opts.what}: failed (${formatHandOverError(err)})`, opts.isSameView());
        },
      );
  };

  const trackWait = (p: Promise<unknown>, reportError: boolean): void => {
    pendingWaits++;
    const onFulfilled = (): void => {
      pendingWaits = Math.max(0, pendingWaits - 1);
      finishAsideIfIdle();
    };
    const onRejected = (err: unknown): void => {
      if (reportError && failedMessage === undefined) {
        failedMessage = formatHandOverError(err);
      }
      pendingWaits = Math.max(0, pendingWaits - 1);
      finishAsideIfIdle();
    };
    void Promise.resolve(p).then(onFulfilled, onRejected);
  };

  const wrapCtx = (rawCtx: TCtx): TCtx => {
    if (!rawCtx || typeof rawCtx !== "object") return rawCtx;
    const rawUi = (rawCtx as { ui?: unknown }).ui;
    if (!rawUi || typeof rawUi !== "object") return rawCtx;
    const wrappedUi = new Proxy(rawUi as Record<PropertyKey, unknown>, {
      get(target, prop) {
        const val = Reflect.get(target, prop, target);
        if (MODAL_UI_METHODS.has(prop) && typeof val === "function") {
          return (...methodArgs: unknown[]) => {
            if (!decidedNoTake) {
              ask.taken = true;
              ensureAside();
            }
            const res = (val as (...a: unknown[]) => unknown).apply(target, methodArgs);
            if (!decidedNoTake && res && typeof (res as PromiseLike<unknown>).then === "function") {
              trackWait(res as Promise<unknown>, false);
            }
            return res;
          };
        }
        if (typeof val === "function") return (val as (...a: unknown[]) => unknown).bind(target);
        return val;
      },
    });
    return new Proxy(rawCtx as Record<PropertyKey, unknown>, {
      get(target, prop) {
        if (prop === "ui") return wrappedUi;
        const val = Reflect.get(target, prop, target);
        if (typeof val === "function") return (val as (...a: unknown[]) => unknown).bind(target);
        return val;
      },
    }) as TCtx;
  };

  const ask: HandOverAsk<TCtx> = {
    args: opts.args,
    ctx: undefined as unknown as TCtx,
    taken: false,
    wait: (p: Promise<unknown>) => {
      if (decidedNoTake) {
        // Decision already fired; swallow any rejection so a late listener can
        // neither crash the console nor double-fire alongside a fallback send.
        void Promise.resolve(p).then(
          () => {},
          () => {},
        );
        return;
      }
      ask.taken = true;
      ensureAside();
      trackWait(p, true);
    },
  };
  ask.ctx = wrapCtx(opts.ctx);

  opts.emit(opts.event, ask);

  // Wait two microtask turns before deciding "not taken" so listeners that call
  // ask.wait() on a microtask (Promise.resolve().then(...) / async await) win
  // cleanly, without entering aside() or hiding the overlay when nobody answers.
  return new Promise<void>((resolveAll) => {
    queueMicrotask(() => {
      queueMicrotask(() => {
        if (ask.taken) {
          if (asideStarted) {
            finishAsideIfIdle();
            void (asidePromise ?? Promise.resolve()).then(resolveAll, resolveAll);
          } else {
            if (opts.isLive() && opts.isSameView()) opts.onDone?.();
            resolveAll();
          }
          return;
        }
        decidedNoTake = true;
        if (asideStarted) finishAsideIfIdle();
        if (!opts.isLive()) {
          void (asidePromise ?? Promise.resolve()).then(resolveAll, resolveAll);
          return;
        }
        if (opts.fallbackToSession !== undefined) {
          if (opts.isSameView()) {
            opts.sendFallback?.(opts.fallbackToSession);
          } else if (opts.isViewOpen()) {
            opts.restoreFallbackToEditor?.(opts.fallbackToSession);
          } else {
            opts.onFallbackDropped?.(`${opts.what}: not sent (session view closed)`);
          }
          void (asidePromise ?? Promise.resolve()).then(resolveAll, resolveAll);
          return;
        }
        if (opts.isSameView()) {
          const hint = opts.what.startsWith("/") ? `; use //${opts.what.slice(1)} for the session` : "";
          opts.onNote(`${opts.what}: nothing in this pi session answers it (agent-face's face or helm${hint})`, true);
        }
        void (asidePromise ?? Promise.resolve()).then(resolveAll, resolveAll);
      });
    });
  });
}
