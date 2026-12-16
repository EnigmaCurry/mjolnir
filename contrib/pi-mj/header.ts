// Thread view identity and aboard sub-agent header rows:
//   - resolving a session's officer (away officers from `agent-face away`, plus
//     local officers like Glyph Construct that connect directly to the ship's
//     local face and never appear in `agent-face away`)
//   - choosing header and conversation speaker labels ("You", officer name, or "Agent")
//   - selecting, ordering, capping, and rendering sub-agent rows currently aboard
//
// Pure and independent of pi so `node --test` can exercise it directly (header.test.ts).

import { cleanColored, cleanName, cleanOfficer } from "./display.ts";
import { activityGroup, NEEDS_YOU, WORKING, type OrderRow, type Stamps } from "./order.ts";
import { formatTimeCell } from "./worktime.ts";

/** An officer on agent-face's ship, as pi-mj displays them. */
export interface ShipOfficer {
  title: string;
  /** Their key on the ship ("construct", "vesna", "quade", ...). */
  name?: string;
  /** Their post on the ship ("Main Bridge, the conn"). */
  place?: string;
  /** The computer its agent runs on. */
  machine?: string;
  /** Short task phrase on their plate, if any. */
  task?: string;
}

/** Subset of mj.ts's Row needed to decide aboard sub-agents and render their header rows. */
export interface SubagentRow extends OrderRow {
  subagent_parent_id?: string | null;
  subagent_task_name?: string;
}

/**
 * Local ship-officer context for native (non-away) officers such as Glyph Construct,
 * whose Mjolnir session talks directly to the local face socket (`AGENT_FACE_AWAY=0`)
 * and therefore never appears in `agent-face away`.
 */
export interface LocalOfficerContext {
  /** Root session ID (`MJ_PI_ROOT`), if this pi is a console of one session. */
  rootSessionId?: string;
  /** Local officer key from `AGENT_FACE_CONSOLE_OF` (e.g. "construct", "trevor-construct", "session"). */
  consoleOf?: string;
  /** Glyph Construct's own session ID from `~/.config/agent-face/construct-session`. */
  constructSessionId?: string;
  /** Current post (room/seat name) of local officers by key, from `agent-face post`. */
  localPlaces?: ReadonlyMap<string, string>;
}

/** How long a finished sub-agent lingers aboard before beaming out when the ship's own list is unavailable. */
export const ABOARD_LINGER_MS = 120_000;

/** Minimum interval between routine `agent-face post` polls (15 s). */
export const LOCAL_POST_POLL_MS = 15_000;

/** Maximum sub-agent rows rendered beneath the thread header before folding into "… N more". */
export const MAX_ABOARD_SUBAGENT_ROWS = 8;

/** Cap applied to the sub-agent name column on narrow terminals before state is ever cut. */
export const MAX_SUBAGENT_NAME_COL = 28;

/** Minimum terminal width at which sub-agent turn/total columns are shown before dropping them. */
export const MIN_TIMES_WIDTH = 70;

const SUBAGENT_LEAD = "  ↳ ";
const SUBAGENT_LEAD_INDENT = "  ";
const SUBAGENT_GUTTER = "  ";
/** Minimum task-column width to aim for before dropping times or capping an overly long name column. */
const MIN_SUBAGENT_TASK_COL = 12;
/** Quiet dim hint shown right-aligned on clickable sub-agent rows when width allows; drops first when narrow. */
export const SUBAGENT_CLICK_HINT = "[open]";
/** Minimum task-column width preserved when deciding whether room remains for the click hint. */
const MIN_SUBAGENT_TASK_COL_FOR_HINT = 20;
/** Default max display width for a parent title in the "esc back to PARENT TITLE" hint. */
export const MAX_RETURN_TITLE_COLS = 28;

export interface LocalPostPollOptions {
  now: number;
  lastReadAt: number;
  inFlight: boolean;
  noFace: boolean;
  needed: boolean;
  force?: boolean;
  intervalMs?: number;
}

/**
 * Decide whether to spawn `agent-face post` now.
 * Routine polls are throttled to `intervalMs` (default 15 s); `force` (away list
 * changed or F3 / `/post` returned) bypasses the 15 s throttle while still
 * respecting `noFace`, `inFlight`, and `needed`.
 */
export function shouldPollLocalPosts(opts: LocalPostPollOptions): boolean {
  if (opts.noFace || opts.inFlight || !opts.needed) return false;
  if (opts.force) return true;
  const interval = opts.intervalMs ?? LOCAL_POST_POLL_MS;
  return opts.lastReadAt <= 0 || opts.now - opts.lastReadAt >= interval;
}

/** Ordering bucket for aboard sub-agent rows: working first, then needs-you, then just-finished. */
export const SUBAGENT_WORKING = 0;
export const SUBAGENT_NEEDS_YOU = 1;
export const SUBAGENT_FINISHED = 2;

export type SubagentBucket = typeof SUBAGENT_WORKING | typeof SUBAGENT_NEEDS_YOU | typeof SUBAGENT_FINISHED;

export interface SubagentStateLabel {
  text: string;
  tone: "success" | "warning" | "error" | "dim" | "accent";
}

export interface AboardSubagent {
  id: string;
  bucket: SubagentBucket;
  at: number;
  /** Lieutenant's name when known, else the sub-agent's task name. */
  name: string;
  /** Task title / job description (empty when identical to a fallback name). */
  task: string;
  state: SubagentStateLabel;
  /** Formatted elapsed time on the current turn ("" when not in a turn). */
  turn?: string;
  /** Formatted total work time in turns so far ("" when unavailable). */
  total?: string;
  /** Formatted session token count (e.g. "45.6k", "≥1.9M", or "" when unavailable). */
  tokens?: string;
  /** Short sanitized model label (e.g. "deepseek-v4-pro", "gemini-4-neon", or "" when unavailable). */
  model?: string;
}

/**
 * Short, terminal-safe model label for the thread header and aboard sub-agent
 * rows: cleans terminal escapes with `cleanName` and strips any leading
 * provider path segments (e.g. `"anthropic/claude-sonnet-4-6"` ->
 * `"claude-sonnet-4-6"`). Returns `""` when unknown.
 */
export function formatModelLabel(raw: string | undefined): string {
  const cleaned = cleanName(raw ?? "");
  if (!cleaned) return "";
  const trimmed = cleaned.replace(/\/+$/, "");
  if (!trimmed) return "";
  const slash = trimmed.lastIndexOf("/");
  if (slash >= 0) {
    const tail = trimmed.slice(slash + 1).trim();
    return tail || trimmed;
  }
  return trimmed;
}

export interface HeaderWorkTime {
  /** Formatted elapsed time on the current turn ("" when not in a turn). */
  turn?: string;
  /** Formatted total work time in turns so far ("" when unavailable). */
  total?: string;
  /** Formatted session token count (e.g. "45.6k", "≥1.9M", or "" when unavailable). */
  tokens?: string;
}

export interface AboardSubagentsResult {
  shown: AboardSubagent[];
  overflow: number;
  total: number;
}

export interface HeaderTheme {
  fg(color: string, text: string): string;
}

export const PLAIN_THEME: HeaderTheme = {
  fg: (_color, text) => text,
};

export type TruncateFn = (line: string, width: number) => string;
export type MeasureFn = (text: string) => number;

// ---------------------------------------------------------------------------
// Local officer & speaker label resolution (Task A)
// ---------------------------------------------------------------------------

function titleWord(word: string): string {
  return word ? word[0].toUpperCase() + word.slice(1) : word;
}

/**
 * Display title for a local (non-away) officer key from `AGENT_FACE_CONSOLE_OF`
 * (matching agent-face's `character.rs` and `helm.ts`).
 * `"session"` (used by `agent-officer`) means the officer comes from `agent-face away`,
 * not from a fixed local character, and returns `undefined`.
 */
export function localOfficerTitle(consoleOf: string | undefined): string | undefined {
  const key = cleanName(consoleOf ?? "").toLowerCase();
  if (!key || key === "session") return undefined;
  if (key === "construct") return "Glyph Construct";
  if (key.endsWith("-construct")) {
    const base = key.slice(0, -"-construct".length).trim();
    if (!base) return "Glyph Construct";
    const words = base.split(/[-\s]+/).filter(Boolean).map(titleWord).join(" ");
    return cleanName(`${words} Construct`) || undefined;
  }
  const titled = key.split(/[-\s]+/).filter(Boolean).map(titleWord).join(" ");
  return cleanName(titled) || undefined;
}

/**
 * Resolve the ship officer for `sessionId`:
 * 1. Away officer from `agent-face away` (covers `agent-officer` sessions and all
 *    sub-agents/lieutenants/ensigns, and wins if present with live place/machine).
 * 2. Local console officer for `rootSessionId` when `AGENT_FACE_CONSOLE_OF` names a
 *    local character (e.g. `construct` in `agent-construct`). Never applied to other
 *    sessions such as a sub-agent opened from the F1 map.
 * 3. Glyph Construct's own session ID from `~/.config/agent-face/construct-session`
 *    (so Construct's session is also recognized from plain `pi` or the F1 map).
 */
export function resolveSessionOfficer(
  sessionId: string | undefined,
  awayOfficers: ReadonlyMap<string, ShipOfficer>,
  local: LocalOfficerContext = {},
): ShipOfficer | undefined {
  if (!sessionId) return undefined;
  const away = awayOfficers.get(sessionId);
  if (away) {
    const cleaned = cleanOfficer(away);
    if (cleaned.title) return cleaned;
  }
  if (local.rootSessionId && sessionId === local.rootSessionId) {
    const key = cleanName(local.consoleOf ?? "").toLowerCase();
    const title = localOfficerTitle(key);
    if (title) {
      const place = local.localPlaces?.get(key);
      return cleanOfficer({ title, name: key, ...(place ? { place } : {}) });
    }
  }
  if (local.constructSessionId && sessionId === local.constructSessionId) {
    const place = local.localPlaces?.get("construct");
    return cleanOfficer({ title: "Glyph Construct", name: "construct", ...(place ? { place } : {}) });
  }
  return undefined;
}

const RANK_PREFIX_RE =
  /^(?:capt\.?|captain|cmdr\.?|commander|lt\.?\s*cmdr\.?|lieutenant\s+commander|lt\.?\s*j\.?g\.?|lieutenant\s+junior\s+grade|lt\.?|lieutenant|ens\.?|ensign)\s+/i;

/**
 * Whether `sessionTitle` repeats `officerTitle` (cleaned, case-insensitively,
 * ignoring surrounding whitespace, with or without the officer's rank prefix)
 * or is empty — in which case the header omits the title and shows only the ID.
 */
export function isRedundantSessionTitle(sessionTitle: string, officerTitle: string | undefined): boolean {
  const cleanTitle = cleanName(sessionTitle).trim();
  if (!cleanTitle) return true;
  if (!officerTitle) return false;
  const cleanOfficerTitle = cleanName(officerTitle).trim();
  if (!cleanOfficerTitle) return false;
  const normTitle = cleanTitle.toLowerCase();
  const normOfficer = cleanOfficerTitle.toLowerCase();
  if (normTitle === normOfficer) return true;
  const unranked = cleanOfficerTitle.replace(RANK_PREFIX_RE, "").trim().toLowerCase();
  return Boolean(unranked) && normTitle === unranked;
}

/** Header / agent display name for a session: the sanitized officer title, or `"Agent"`. */
export function sessionAgentLabel(officer: Pick<ShipOfficer, "title"> | undefined): string {
  const title = officer ? cleanName(officer.title) : "";
  return title || "Agent";
}

/**
 * Speaker label for a conversation entry:
 * - `role === "agent"`: uses the session's sanitized officer name when known, else `"Agent"`.
 * - `role === "user"`: keeps `"You"` (or the entry's cleaned label), never replaced by the officer.
 * - other roles (`tool`, `thought`, `plan`, `plan-proposal`, `system`, `message`): keeps their cleaned label.
 */
export function entrySpeakerLabel(
  role: string,
  rawLabel: string | undefined,
  officerTitle: string | undefined,
): string {
  if (role === "agent") {
    const clean = officerTitle ? cleanName(officerTitle) : "";
    if (clean) return clean;
    return cleanColored(rawLabel ?? "") || "Agent";
  }
  return cleanColored(rawLabel ?? "");
}

// ---------------------------------------------------------------------------
// Aboard sub-agents under the thread header (Task B)
// ---------------------------------------------------------------------------

/** Classify a sub-agent row into working (0), needs-you (1), or just-finished (2). */
export function subagentBucket(row: OrderRow): SubagentBucket {
  if (row.state === "launching") return SUBAGENT_WORKING;
  const group = activityGroup(row);
  if (group === WORKING) return SUBAGENT_WORKING;
  if (group === NEEDS_YOU) return SUBAGENT_NEEDS_YOU;
  return SUBAGENT_FINISHED;
}

/** Human status word and colour tone for a sub-agent header row. */
export function subagentStateLabel(row: OrderRow): SubagentStateLabel {
  const bucket = subagentBucket(row);
  if (bucket === SUBAGENT_NEEDS_YOU) {
    if (row.attention === "failed") return { text: "failed", tone: "error" };
    if (row.attention === "unreachable") return { text: "unreachable", tone: "warning" };
    return { text: "needs you", tone: "warning" };
  }
  if (bucket === SUBAGENT_WORKING) {
    return { text: "working", tone: "success" };
  }
  if (row.attention === "failed" || row.lifecycle === "failed" || row.state === "error") {
    return { text: "failed", tone: "error" };
  }
  if (row.state === "parked" || (row.lifecycle && row.lifecycle !== "live")) {
    return { text: "finishing", tone: "dim" };
  }
  return { text: "idle", tone: "dim" };
}

/** When `row` last changed activity group (from `stamps`) or was last active (from Mjolnir). */
export function subagentLastChangedAt(row: OrderRow, stamps?: Stamps): number {
  const stamped = stamps?.get(row.id);
  if (stamped) return stamped.at;
  if (typeof row.last_activity_at_ms === "number" && Number.isFinite(row.last_activity_at_ms)) {
    return row.last_activity_at_ms;
  }
  const parsed = row.updated_at ? Date.parse(row.updated_at) : NaN;
  return Number.isNaN(parsed) ? 0 : parsed;
}

/**
 * Decide whether a sub-agent's officer is aboard the ship right now:
 * - Active (`working` or `needs you`): always aboard (even in the brief window before
 *   its away link finishes beaming up, or if its harness has no away link).
 * - Finished (`idle`, `parked`, `stopped`):
 *   - When the ship's own live officer list (`shipAboard`, from `agent-face away`) is
 *     available, prefer it: aboard iff the ship still lists the session.
 *   - Otherwise fall back to Mjolnir state + last-changed time: aboard for `lingerMs`
 *     (default 120 s) after finishing, then gone.
 */
export function isSubagentAboard(
  row: OrderRow,
  opts: {
    now: number;
    stamps?: Stamps;
    shipAboard?: ReadonlySet<string> | null;
    lingerMs?: number;
  },
): boolean {
  const bucket = subagentBucket(row);
  if (bucket === SUBAGENT_WORKING || bucket === SUBAGENT_NEEDS_YOU) return true;
  if (opts.shipAboard != null) {
    return opts.shipAboard.has(row.id);
  }
  const lingerMs = opts.lingerMs ?? ABOARD_LINGER_MS;
  const at = subagentLastChangedAt(row, opts.stamps);
  return at > 0 && opts.now - at <= lingerMs;
}

/**
 * Milliseconds until the earliest lingering finished sub-agent of `parentId`
 * expires in Mjolnir-fallback mode (`shipAboard == null`), or `null` if none.
 */
export function nextSubagentExpiryMs(
  rows: Iterable<SubagentRow>,
  parentId: string,
  opts: {
    now: number;
    stamps?: Stamps;
    shipAboard?: ReadonlySet<string> | null;
    lingerMs?: number;
  },
): number | null {
  if (opts.shipAboard != null) return null;
  const lingerMs = opts.lingerMs ?? ABOARD_LINGER_MS;
  let soonest: number | null = null;
  for (const r of rows) {
    if (r.subagent_parent_id !== parentId) continue;
    if (subagentBucket(r) !== SUBAGENT_FINISHED) continue;
    const at = subagentLastChangedAt(r, opts.stamps);
    if (at <= 0) continue;
    const remaining = at + lingerMs - opts.now;
    if (remaining < 0) continue;
    if (soonest === null || remaining < soonest) soonest = remaining;
  }
  return soonest === null ? null : Math.max(50, soonest + 50);
}

/**
 * Select, order, and cap the aboard sub-agents of `parentId`:
 * - Ordered working first, then needs-you, then just-finished; newest first within each group.
 * - Capped at `maxRows` (default 8); remaining count returned in `overflow`.
 */
export function aboardSubagents(
  rows: Iterable<SubagentRow>,
  parentId: string,
  opts: {
    now: number;
    stamps?: Stamps;
    officers?: ReadonlyMap<string, ShipOfficer>;
    shipAboard?: ReadonlySet<string> | null;
    lingerMs?: number;
    maxRows?: number;
    workTimes?: (row: SubagentRow, now: number) => HeaderWorkTime | undefined;
    models?: (row: SubagentRow) => string | undefined;
  },
): AboardSubagentsResult {
  const all: AboardSubagent[] = [];
  for (const r of rows) {
    if (r.subagent_parent_id !== parentId) continue;
    if (!isSubagentAboard(r, opts)) continue;
    const officer = opts.officers?.get(r.id);
    const officerTitle = officer ? cleanName(officer.title) : "";
    const officerTask = officer?.task ? cleanName(officer.task) : "";
    const taskName = cleanName(r.subagent_task_name ?? "");
    const title = cleanName(r.title ?? "");
    const name = officerTitle || taskName || title || cleanName(r.id.slice(0, 8));
    let task = "";
    if (officerTitle) {
      task = title || taskName || officerTask;
    } else if (title && title !== name) {
      task = title;
    } else if (officerTask && officerTask !== name) {
      task = officerTask;
    }
    const times = opts.workTimes?.(r, opts.now);
    const model = opts.models ? formatModelLabel(opts.models(r)) : undefined;
    const entry: AboardSubagent = {
      id: r.id,
      bucket: subagentBucket(r),
      at: subagentLastChangedAt(r, opts.stamps),
      name,
      task,
      state: subagentStateLabel(r),
      ...(model !== undefined ? { model } : {}),
    };
    if (times) {
      entry.turn = times.turn ? cleanName(times.turn) : "";
      entry.total = times.total ? cleanName(times.total) : "";
      if (times.tokens !== undefined) entry.tokens = times.tokens ? cleanName(times.tokens) : "";
    }
    all.push(entry);
  }
  all.sort((a, b) => a.bucket - b.bucket || b.at - a.at || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  const cap = Math.max(0, Math.trunc(opts.maxRows ?? MAX_ABOARD_SUBAGENT_ROWS));
  if (cap === 0) return { shown: [], overflow: 0, total: all.length };
  if (all.length <= cap) return { shown: all, overflow: 0, total: all.length };
  // Count the "… N more" line inside `cap` so total block height never exceeds the row budget.
  const kept = cap - 1;
  return { shown: all.slice(0, kept), overflow: all.length - kept, total: all.length };
}

// ---------------------------------------------------------------------------
// Thread view header rendering (pure, directly testable at any width)
// ---------------------------------------------------------------------------

const GRAPHEME_SEGMENTER = new Intl.Segmenter("en", { granularity: "grapheme" });
const ZERO_WIDTH_CLUSTER_RE = /^[\p{Mn}\p{Me}\p{Cf}\u0000-\u001f\u007f-\u009f\ufe00-\ufe0f\u{e0100}-\u{e01ef}]+$/u;
const EMOJI_PRESENTATION_RE = /\p{Extended_Pictographic}/u;
const REGIONAL_INDICATOR_RE = /[\u{1f1e6}-\u{1f1ff}]/u;
const KEYCAP_RE = /^[#*0-9]\ufe0f?\u20e3$/;
const SGR_STRIP_RE = /\x1b\[[0-9;:]*m/g;

function isWideCodePoint(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    cp === 0x231a ||
    cp === 0x231b ||
    cp === 0x2329 ||
    cp === 0x232a ||
    (cp >= 0x23e9 && cp <= 0x23ec) ||
    cp === 0x23f0 ||
    cp === 0x23f3 ||
    cp === 0x25fd ||
    cp === 0x25fe ||
    cp === 0x2614 ||
    cp === 0x2615 ||
    (cp >= 0x2648 && cp <= 0x2653) ||
    cp === 0x267f ||
    cp === 0x2693 ||
    cp === 0x26a1 ||
    cp === 0x26aa ||
    cp === 0x26ab ||
    cp === 0x26bd ||
    cp === 0x26be ||
    cp === 0x26c4 ||
    cp === 0x26c5 ||
    cp === 0x26ce ||
    cp === 0x26d4 ||
    cp === 0x26ea ||
    cp === 0x26f2 ||
    cp === 0x26f3 ||
    cp === 0x26f5 ||
    cp === 0x26fa ||
    cp === 0x26fd ||
    cp === 0x2705 ||
    cp === 0x270a ||
    cp === 0x270b ||
    cp === 0x2728 ||
    cp === 0x274c ||
    cp === 0x274e ||
    (cp >= 0x2753 && cp <= 0x2755) ||
    cp === 0x2757 ||
    (cp >= 0x2795 && cp <= 0x2797) ||
    cp === 0x27b0 ||
    cp === 0x27bf ||
    cp === 0x2b1b ||
    cp === 0x2b1c ||
    cp === 0x2b50 ||
    cp === 0x2b55 ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3041 && cp <= 0x33ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0xa4cf) ||
    (cp >= 0xa960 && cp <= 0xa97f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff01 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    cp === 0x1f004 ||
    cp === 0x1f0cf ||
    cp === 0x1f18e ||
    (cp >= 0x1f191 && cp <= 0x1f19a) ||
    (cp >= 0x1f1e6 && cp <= 0x1f1ff) ||
    (cp >= 0x1f200 && cp <= 0x1f2ff) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

function graphemeWidth(segment: string): number {
  if (!segment || ZERO_WIDTH_CLUSTER_RE.test(segment)) return 0;
  if (KEYCAP_RE.test(segment) || REGIONAL_INDICATOR_RE.test(segment)) return 2;
  if (EMOJI_PRESENTATION_RE.test(segment) && !segment.includes("\ufe0e")) return 2;
  const cp = segment.codePointAt(0);
  if (cp === undefined) return 0;
  return isWideCodePoint(cp) ? 2 : 1;
}

/** Terminal display width of `text` in columns (grapheme-safe: wide CJK/emoji = 2, combining/ZW = 0). */
export function displayWidth(text: string): number {
  const plain = text.includes("\x1b") ? text.replace(SGR_STRIP_RE, "") : text;
  let total = 0;
  for (const { segment } of GRAPHEME_SEGMENTER.segment(plain)) {
    total += graphemeWidth(segment);
  }
  return total;
}

/** Plain-text single-line display-width truncator used when no ANSI-aware truncator is supplied. */
export function truncatePlain(line: string, width: number): string {
  const safe = Math.max(0, Math.trunc(width));
  if (safe === 0) return "";
  if (displayWidth(line) <= safe) return line;
  if (safe === 1) return "…";
  const budget = safe - 1;
  let used = 0;
  let out = "";
  for (const { segment } of GRAPHEME_SEGMENTER.segment(line)) {
    const w = graphemeWidth(segment);
    if (used + w > budget) break;
    out += segment;
    used += w;
  }
  return `${out}…`;
}

export interface SubagentHit {
  /** 0-based row relative to the start of the header (screen Y when header starts at row 0). */
  y: number;
  startX: number;
  endX: number;
  /** Session ID of the sub-agent drawn at this row on this frame. */
  sessionId: string;
  /** Sanitized display name drawn at this row on this frame. */
  name: string;
}

export interface RenderedThreadHeader {
  lines: string[];
  hits: SubagentHit[];
}

export interface RenderThreadHeaderOptions {
  sessionId: string;
  sessionTitle: string;
  phase: string;
  /** Current model of the session's agent (shortened & sanitized; omitted if unknown). */
  model?: string;
  /** Fallback host from the session row's `target_id` when `officer.machine` is absent. */
  targetId?: string;
  officer?: ShipOfficer;
  workTime?: HeaderWorkTime;
  aboard: AboardSubagentsResult;
  width: number;
  /** Screen Y offset of the header's row 0 (default 0). */
  screenYOffset?: number;
  /**
   * Whether sub-agent rows are clickable on this frame: emits per-row hitboxes
   * bound to the rendered sessions and shows the quiet dim `[open]` hint when
   * width allows (dropping the hint first when narrow). Set to `false` while a
   * dialog or overlay owns the screen.
   */
  clickable?: boolean;
  theme?: HeaderTheme;
  truncate?: TruncateFn;
  measure?: MeasureFn;
}

/**
 * Render the thread view's header line:
 *   `◆ WHO · MODEL · HOST · ID8 TITLE → PHASE · times · tokens · PLACE`
 * plus an aligned table (name, optional model, state, time, tokens, task) for
 * aboard sub-agents (and an optional "… N more" line when capped), along with
 * exact column hitboxes keyed to the sub-agent drawn at each row.
 *
 * On narrow terminals:
 * - Head line: `TITLE` truncates/drops first, then `PLACE`, then `ID8`, keeping
 *   `WHO`, `MODEL`, `HOST`, and `PHASE` longest.
 * - Sub-agent rows: click hint `[open]` drops first whenever space is tight
 *   (before `model`, `time`/`tokens`, `name`, or shrinking `task` below 20
 *   columns), then `model` drops, then `task` truncates further, then
 *   `time`/`tokens` drop (below `MIN_TIMES_WIDTH` or before `name` would be
 *   capped), then `name` caps before `state` is ever cut.
 */
export function renderThreadHeaderWithHits(opts: RenderThreadHeaderOptions): RenderedThreadHeader {
  const theme = opts.theme ?? PLAIN_THEME;
  const truncate = opts.truncate ?? truncatePlain;
  const measure = opts.measure ?? displayWidth;
  const width = Math.max(1, Math.trunc(opts.width));
  const yOff = opts.screenYOffset ?? 0;
  const clickable = opts.clickable ?? true;

  const who = sessionAgentLabel(opts.officer);
  const model = formatModelLabel(opts.model);
  const host =
    (opts.officer?.machine ? cleanName(opts.officer.machine) : "") ||
    (opts.targetId ? cleanName(opts.targetId) : "");
  const shortId = cleanName(opts.sessionId).slice(0, 8);
  const rawTitle = cleanName(opts.sessionTitle).trim();
  const title = isRedundantSessionTitle(rawTitle, opts.officer?.title) ? "" : rawTitle;
  const phase = cleanName(opts.phase);
  const place = opts.officer?.place ? cleanName(opts.officer.place) : "";
  const ownTurn = opts.workTime?.turn ? cleanName(opts.workTime.turn) : "";
  const ownTotal = opts.workTime?.total ? cleanName(opts.workTime.total) : "";
  const ownTokens = opts.workTime?.tokens ? cleanName(opts.workTime.tokens) : "";
  const ownTime =
    ownTurn && ownTotal
      ? ` · ${ownTurn}/${ownTotal}`
      : ownTurn
        ? ` · ${ownTurn}`
        : ownTotal
          ? ` · total ${ownTotal}`
          : "";
  const ownTok = ownTokens ? ` · ${ownTokens} tok` : "";
  const ownMetrics = `${ownTime}${ownTok}`;

  const buildDimPart = (showPlace: boolean, showId: boolean, fittedTitle: string): string => {
    const lead: string[] = [];
    if (model) lead.push(model);
    if (host) lead.push(host);
    if (showId && shortId) {
      lead.push(fittedTitle ? `${shortId} ${fittedTitle}` : shortId);
    }
    const leadPart = lead.length > 0 ? ` · ${lead.join(" · ")}` : "";
    const placePart = showPlace && place ? ` · ${place}` : "";
    return `${leadPart} → ${phase}${ownMetrics}${placePart}`;
  };
  const headWidth = (showPlace: boolean, showId: boolean, fittedTitle: string): number =>
    measure(`◆ ${who}${buildDimPart(showPlace, showId, fittedTitle)}`);

  let showPlace = Boolean(place);
  let showId = Boolean(shortId);
  let fittedTitle = title;

  if (headWidth(showPlace, showId, fittedTitle) > width) {
    // 1. Cut (or drop) the session title first while keeping PLACE and ID8.
    if (fittedTitle && showId) {
      const baseWithSpace = headWidth(showPlace, showId, "") + 1;
      const availTitle = width - baseWithSpace;
      if (availTitle >= 2) {
        fittedTitle = truncate(title, availTitle);
      } else if (availTitle === 1) {
        fittedTitle = truncate(title, 1);
      } else {
        fittedTitle = "";
      }
    }
    // 2. If it still does not fit, drop PLACE.
    if (headWidth(showPlace, showId, fittedTitle) > width && showPlace) {
      showPlace = false;
      fittedTitle = "";
    }
    // 3. If it still does not fit, drop ID8 so WHO, MODEL, HOST and PHASE stay longest.
    if (headWidth(showPlace, showId, fittedTitle) > width && showId) {
      showId = false;
      fittedTitle = "";
    }
  }

  const head = theme.fg("accent", `◆ ${who}`) + theme.fg("dim", buildDimPart(showPlace, showId, fittedTitle));

  const lines = [truncate(head, width)];
  const hits: SubagentHit[] = [];
  if (opts.aboard.shown.length > 0) {
    const cells = opts.aboard.shown.map((sub) => {
      const name = cleanName(sub.name);
      const subModel = formatModelLabel(sub.model);
      const stateText = cleanName(sub.state.text);
      const turn = sub.turn ? cleanName(sub.turn) : "";
      const total = sub.total ? cleanName(sub.total) : "";
      const time = formatTimeCell(turn, total);
      const tokens = sub.tokens ? cleanName(sub.tokens) : "";
      const task = cleanName(sub.task);
      const nameColor = sub.bucket === SUBAGENT_FINISHED && sub.state.tone !== "error" ? "muted" : "accent";
      return {
        id: sub.id,
        name,
        model: subModel,
        stateText,
        time,
        tokens,
        task,
        nameW: measure(name),
        modelW: measure(subModel),
        stateW: measure(stateText),
        timeW: measure(time),
        tokensW: measure(tokens),
        taskW: measure(task),
        nameColor,
        tone: sub.state.tone,
      };
    });

    const leadW = measure(SUBAGENT_LEAD);
    const leadIndentW = measure(SUBAGENT_LEAD_INDENT);
    const gutterW = measure(SUBAGENT_GUTTER);
    const maxName = Math.max(...cells.map((c) => c.nameW));
    const maxModel = Math.max(...cells.map((c) => c.modelW));
    const maxState = Math.max(...cells.map((c) => c.stateW));
    const maxTime = Math.max(...cells.map((c) => c.timeW));
    const maxTokens = Math.max(...cells.map((c) => c.tokensW));
    const maxTask = Math.max(...cells.map((c) => c.taskW));
    const hasAnyTask = maxTask > 0;
    const hasMetrics = maxTime > 0 || maxTokens > 0;
    const hasModel = maxModel > 0;
    const metricsExtraW = (maxTime > 0 ? gutterW + maxTime : 0) + (maxTokens > 0 ? gutterW + maxTokens : 0);
    const minTaskExtra = hasAnyTask ? gutterW + Math.min(maxTask, MIN_SUBAGENT_TASK_COL) : 0;

    let showMetrics = hasMetrics && width >= MIN_TIMES_WIDTH;
    if (showMetrics) {
      const minNeededWithMetrics = leadW + maxName + gutterW + maxState + metricsExtraW + minTaskExtra;
      if (minNeededWithMetrics > width) {
        showMetrics = false;
      }
    }

    const shownTimeCol = showMetrics ? maxTime : 0;
    const shownTokensCol = showMetrics ? maxTokens : 0;
    const effectiveMetricsW = showMetrics ? metricsExtraW : 0;

    // Sub-agent model is the first data cell dropped when narrow: only shown when it fits
    // alongside name, state, active metrics, and the minimum task column without crowding.
    const modelExtraW = hasModel ? gutterW + maxModel : 0;
    const showModel =
      hasModel &&
      (!hasMetrics || showMetrics) &&
      leadW + maxName + modelExtraW + gutterW + maxState + effectiveMetricsW + minTaskExtra <= width;
    const shownModelCol = showModel ? maxModel : 0;
    const effectiveModelW = showModel ? modelExtraW : 0;

    let nameCol = maxName;
    const stateCol = maxState;
    let taskCol = 0;

    if (hasAnyTask) {
      let availTask = width - (leadW + nameCol + effectiveModelW + gutterW + stateCol + effectiveMetricsW + gutterW);
      if (availTask < Math.min(maxTask, MIN_SUBAGENT_TASK_COL) && nameCol > MAX_SUBAGENT_NAME_COL) {
        nameCol = MAX_SUBAGENT_NAME_COL;
        availTask = width - (leadW + nameCol + effectiveModelW + gutterW + stateCol + effectiveMetricsW + gutterW);
      }
      const maxNameBeforeCuttingState = width - (leadW + effectiveModelW + gutterW + stateCol + effectiveMetricsW);
      if (nameCol > maxNameBeforeCuttingState) {
        nameCol = Math.max(1, maxNameBeforeCuttingState);
        availTask = width - (leadW + nameCol + effectiveModelW + gutterW + stateCol + effectiveMetricsW + gutterW);
      }
      taskCol = availTask >= 2 ? Math.min(maxTask, availTask) : 0;
    } else {
      const maxNameBeforeCuttingState = width - (leadW + effectiveModelW + gutterW + stateCol + effectiveMetricsW);
      if (nameCol > maxNameBeforeCuttingState) {
        nameCol = Math.max(1, maxNameBeforeCuttingState);
      }
    }

    // Quiet click affordance (`[open]`): drops first whenever width is short,
    // before model, metrics, name, or short/readable task columns are affected.
    const hintW = measure(SUBAGENT_CLICK_HINT);
    const hintExtraW = gutterW + hintW;
    let showClickHint = false;
    if (clickable && (!hasMetrics || showMetrics) && (!hasModel || showModel) && nameCol === maxName) {
      const fixedW = leadW + nameCol + effectiveModelW + gutterW + stateCol + effectiveMetricsW;
      if (hasAnyTask) {
        const availTaskWithHint = width - (fixedW + gutterW + hintExtraW);
        const requiredTask = Math.min(maxTask, MIN_SUBAGENT_TASK_COL_FOR_HINT);
        if (availTaskWithHint >= requiredTask) {
          showClickHint = true;
          taskCol = Math.min(maxTask, availTaskWithHint);
        }
      } else if (fixedW + hintExtraW <= width) {
        showClickHint = true;
      }
    }

    for (const cell of cells) {
      const rowY = yOff + lines.length;
      const fittedName = cell.nameW > nameCol ? truncate(cell.name, nameCol) : cell.name;
      const fittedNameW = measure(fittedName);
      const namePadCount = Math.max(0, nameCol - fittedNameW);
      const namePad = " ".repeat(namePadCount);
      const fittedTask =
        taskCol > 0 && cell.task
          ? cell.taskW > taskCol
            ? truncate(cell.task, taskCol)
            : cell.task
          : "";
      const fittedTaskW = fittedTask ? measure(fittedTask) : 0;
      const hasTask = Boolean(fittedTask);
      const hasTokens = shownTokensCol > 0 && Boolean(cell.tokens);
      const hasTime = shownTimeCol > 0 && Boolean(cell.time);
      const anyAfterTime = hasTokens || hasTask;
      const anyAfterState = hasTime || anyAfterTime;

      let row = theme.fg("dim", SUBAGENT_LEAD) + theme.fg(cell.nameColor, fittedName) + namePad;
      let leftW = leadW + fittedNameW + namePadCount;
      if (shownModelCol > 0) {
        if (cell.model) {
          const modelPad = " ".repeat(Math.max(0, shownModelCol - cell.modelW));
          row += SUBAGENT_GUTTER + theme.fg("dim", cell.model) + modelPad;
        } else {
          row += SUBAGENT_GUTTER + " ".repeat(shownModelCol);
        }
        leftW += gutterW + shownModelCol;
      }
      row += SUBAGENT_GUTTER + theme.fg(cell.tone, cell.stateText);
      leftW += gutterW + cell.stateW;

      if (anyAfterState) {
        const statePadCount = Math.max(0, stateCol - cell.stateW);
        row += " ".repeat(statePadCount);
        leftW += statePadCount;
        if (shownTimeCol > 0 && (hasTime || anyAfterTime)) {
          if (hasTime) {
            const pad = " ".repeat(Math.max(0, shownTimeCol - cell.timeW));
            row += SUBAGENT_GUTTER + pad + theme.fg("dim", cell.time);
          } else {
            row += SUBAGENT_GUTTER + " ".repeat(shownTimeCol);
          }
          leftW += gutterW + shownTimeCol;
        }
        if (shownTokensCol > 0 && (hasTokens || hasTask)) {
          if (hasTokens) {
            const pad = " ".repeat(Math.max(0, shownTokensCol - cell.tokensW));
            row += SUBAGENT_GUTTER + pad + theme.fg("dim", cell.tokens);
          } else {
            row += SUBAGENT_GUTTER + " ".repeat(shownTokensCol);
          }
          leftW += gutterW + shownTokensCol;
        }
        if (hasTask) {
          row += SUBAGENT_GUTTER + theme.fg("dim", fittedTask);
          leftW += gutterW + fittedTaskW;
        }
      }

      const clampedLeftW = Math.min(width, leftW);
      const hintStartX = width - hintW;
      const rowHasHint = showClickHint && clampedLeftW + gutterW <= hintStartX;
      if (rowHasHint) {
        const gap = hintStartX - clampedLeftW;
        lines.push(truncate(row + " ".repeat(gap) + theme.fg("dim", SUBAGENT_CLICK_HINT), width));
      } else {
        lines.push(truncate(row, width));
      }

      if (clickable) {
        const contentStartX = Math.min(leadIndentW, clampedLeftW);
        if (contentStartX < clampedLeftW) {
          hits.push({
            y: rowY,
            startX: contentStartX,
            endX: clampedLeftW,
            sessionId: cell.id,
            name: cell.name,
          });
        }
        if (rowHasHint && hintStartX < width) {
          hits.push({
            y: rowY,
            startX: hintStartX,
            endX: width,
            sessionId: cell.id,
            name: cell.name,
          });
        }
      }
    }
  }
  if (opts.aboard.overflow > 0) {
    lines.push(truncate(theme.fg("dim", `  … ${opts.aboard.overflow} more`), width));
  }
  return { lines, hits };
}

/**
 * Convenience wrapper around `renderThreadHeaderWithHits` returning only the
 * rendered lines (non-clickable by default so existing callers and snapshots
 * stay byte-identical unless `clickable: true` is passed).
 */
export function renderThreadHeader(opts: RenderThreadHeaderOptions): string[] {
  return renderThreadHeaderWithHits({ ...opts, clickable: opts.clickable ?? false }).lines;
}

/** Hit-test header/screen coordinates `(x, y)` against rendered sub-agent hitboxes. */
export function findSubagentHitAtPoint(
  hits: readonly SubagentHit[],
  x: number,
  y: number,
): SubagentHit | undefined {
  for (const hit of hits) {
    if (hit.y === y && x >= hit.startX && x < hit.endX) return hit;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Sub-agent click return stack & Esc hint (pure, directly testable)
// ---------------------------------------------------------------------------

export interface ThreadReturnEntry {
  /** Session ID to return to when pressing Esc. */
  sessionId: string;
  /** Sanitized display label captured when leaving this view (fallback if session disappears). */
  title: string;
}

export interface PopSurvivingResult {
  /** Nearest surviving ancestor to return to, or `undefined` if none remain. */
  target?: ThreadReturnEntry;
  /** Ancestors popped and skipped because they no longer exist. */
  skipped: ThreadReturnEntry[];
}

/**
 * Sanitized display label for a session in return-stack hints and status notes:
 * officer title -> sub-agent task name -> session title -> short session id.
 */
export function sessionDisplayLabel(opts: {
  id: string;
  title?: string;
  taskName?: string;
  officerTitle?: string;
}): string {
  return (
    cleanName(opts.officerTitle ?? "").trim() ||
    cleanName(opts.taskName ?? "").trim() ||
    cleanName(opts.title ?? "").trim() ||
    cleanName(opts.id.slice(0, 8)).trim() ||
    "session"
  );
}

/**
 * Format the on-screen Esc return hint (`"esc back to PARENT TITLE"`),
 * sanitizing and truncating the parent title like other header titles.
 * Never exceeds `maxHintCols`: when too narrow for a readable title, falls
 * back to `"esc back"` (if >= 8 cols) or `""`.
 */
export function formatReturnHint(
  parentLabel: string,
  maxHintCols?: number,
  maxTitleCols: number = MAX_RETURN_TITLE_COLS,
): string {
  const prefix = "esc back to ";
  const shortFallback = "esc back";
  const clean = cleanName(parentLabel).trim() || "parent";
  const prefixW = displayWidth(prefix);
  const titleCap = Math.max(1, Math.trunc(maxTitleCols));
  if (typeof maxHintCols === "number" && Number.isFinite(maxHintCols)) {
    const cap = Math.max(0, Math.trunc(maxHintCols));
    const availTitle = Math.min(titleCap, cap - prefixW);
    if (availTitle >= 4) {
      const fitted = displayWidth(clean) > availTitle ? truncatePlain(clean, availTitle) : clean;
      return `${prefix}${fitted}`;
    }
    if (cap >= displayWidth(shortFallback)) return shortFallback;
    return "";
  }
  const fitted = displayWidth(clean) > titleCap ? truncatePlain(clean, titleCap) : clean;
  return `${prefix}${fitted}`;
}

/**
 * Navigation stack for sub-agent drill-down:
 * - Clicking a sub-agent row in view `P` pushes `P` and opens the sub-agent.
 * - Pressing Esc pops back to the nearest surviving parent (supporting arbitrary
 *   depth: root -> child -> grandchild -> Esc -> child -> Esc -> root).
 * - Reaching a view by any other route (F1 map, `/mj attach`, `/mj new`,
 *   `/mj resume`, `/mj detach`, `home()`) clears the stack so existing Esc
 *   behaviour is preserved.
 */
export class ThreadReturnStack {
  private stack: ThreadReturnEntry[] = [];

  get depth(): number {
    return this.stack.length;
  }

  entries(): ThreadReturnEntry[] {
    return this.stack.map((e) => ({ ...e }));
  }

  peek(): ThreadReturnEntry | undefined {
    return this.stack.length > 0 ? this.stack[this.stack.length - 1] : undefined;
  }

  push(entry: ThreadReturnEntry, targetSessionId: string): void {
    const fromId = entry.sessionId.trim();
    const toId = targetSessionId.trim();
    if (!fromId || !toId || fromId === toId) return;
    // Prevent cycles if navigating to an ancestor already on the stack.
    const existingTargetIdx = this.stack.findIndex((e) => e.sessionId === toId);
    if (existingTargetIdx >= 0) {
      this.stack.splice(existingTargetIdx);
      return;
    }
    const title = cleanName(entry.title).trim() || cleanName(fromId.slice(0, 8)).trim() || "parent";
    const top = this.stack[this.stack.length - 1];
    if (top && top.sessionId === fromId) {
      top.title = title;
      return;
    }
    this.stack.push({ sessionId: fromId, title });
  }

  pop(): ThreadReturnEntry | undefined {
    return this.stack.pop();
  }

  popSurviving(exists: (sessionId: string) => boolean): PopSurvivingResult {
    const skipped: ThreadReturnEntry[] = [];
    while (this.stack.length > 0) {
      const entry = this.stack.pop()!;
      if (exists(entry.sessionId)) {
        return { target: entry, skipped };
      }
      skipped.push(entry);
    }
    return { target: undefined, skipped };
  }

  restore(entries: readonly ThreadReturnEntry[]): void {
    this.stack = entries.map((e) => ({
      sessionId: e.sessionId,
      title: cleanName(e.title).trim() || cleanName(e.sessionId.slice(0, 8)).trim() || "parent",
    }));
  }

  clear(): void {
    this.stack = [];
  }
}
