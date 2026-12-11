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
const SUBAGENT_GUTTER = "  ";
/** Minimum task-column width to aim for before dropping times or capping an overly long name column. */
const MIN_SUBAGENT_TASK_COL = 12;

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
}

export interface HeaderWorkTime {
  /** Formatted elapsed time on the current turn ("" when not in a turn). */
  turn?: string;
  /** Formatted total work time in turns so far ("" when unavailable). */
  total?: string;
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
    const entry: AboardSubagent = {
      id: r.id,
      bucket: subagentBucket(r),
      at: subagentLastChangedAt(r, opts.stamps),
      name,
      task,
      state: subagentStateLabel(r),
    };
    if (times) {
      entry.turn = times.turn ? cleanName(times.turn) : "";
      entry.total = times.total ? cleanName(times.total) : "";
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

/**
 * Render the thread view's header line (optionally with the officer's own turn
 * and total work times) plus an aligned table (name, state, turn, total, task)
 * for aboard sub-agents (and an optional "… N more" line when capped).
 * On narrow terminals, `task` truncates first, then `turn`/`total` drop (below
 * `MIN_TIMES_WIDTH` or before `name` would be capped), then `name` caps before
 * `state` is ever cut. With no sub-agents aboard and no `workTime`, returns the
 * single header line byte-identical to before.
 */
export function renderThreadHeader(opts: {
  sessionId: string;
  sessionTitle: string;
  phase: string;
  officer?: ShipOfficer;
  workTime?: HeaderWorkTime;
  aboard: AboardSubagentsResult;
  width: number;
  theme?: HeaderTheme;
  truncate?: TruncateFn;
  measure?: MeasureFn;
}): string[] {
  const theme = opts.theme ?? PLAIN_THEME;
  const truncate = opts.truncate ?? truncatePlain;
  const measure = opts.measure ?? displayWidth;
  const width = Math.max(1, Math.trunc(opts.width));

  const who = sessionAgentLabel(opts.officer);
  const shortId = cleanName(opts.sessionId).slice(0, 8);
  const title = cleanName(opts.sessionTitle);
  const phase = cleanName(opts.phase);
  const place = opts.officer?.place ? cleanName(opts.officer.place) : "";
  const machine = opts.officer?.machine ? cleanName(opts.officer.machine) : "";
  const ownTurn = opts.workTime?.turn ? cleanName(opts.workTime.turn) : "";
  const ownTotal = opts.workTime?.total ? cleanName(opts.workTime.total) : "";
  const ownTime =
    ownTurn && ownTotal
      ? ` · ${ownTurn} / ${ownTotal}`
      : ownTurn
        ? ` · ${ownTurn}`
        : ownTotal
          ? ` · total ${ownTotal}`
          : "";

  // Truncate the session title first when the officer line would overflow `width`,
  // preserving `→ phase · times · place · host` on 80-column terminals while keeping
  // unconstrained lines byte-identical when everything already fits.
  const fixedHeadW =
    measure(`◆ ${who} · ${shortId} `) +
    measure(` → ${phase}${ownTime}`) +
    (place ? measure(` · ${place}`) : 0) +
    (machine ? measure(` · ${machine}`) : 0);
  let fittedTitle = title;
  if (title && fixedHeadW + measure(title) > width) {
    const availTitle = width - fixedHeadW;
    if (availTitle >= 2) {
      fittedTitle = truncate(title, availTitle);
    } else if (availTitle <= 0) {
      fittedTitle = "";
    } else {
      fittedTitle = truncate(title, 1);
    }
  }
  const titlePart = fittedTitle ? ` ${fittedTitle}` : "";

  const head =
    theme.fg("accent", `◆ ${who}`) +
    theme.fg("dim", ` · ${shortId}${titlePart} → ${phase}${ownTime}`) +
    (place ? theme.fg("dim", ` · ${place}`) : "") +
    (machine ? theme.fg("dim", ` · ${machine}`) : "");

  const lines = [truncate(head, width)];
  if (opts.aboard.shown.length > 0) {
    const cells = opts.aboard.shown.map((sub) => {
      const name = cleanName(sub.name);
      const stateText = cleanName(sub.state.text);
      const turn = sub.turn ? cleanName(sub.turn) : "";
      const total = sub.total ? cleanName(sub.total) : "";
      const task = cleanName(sub.task);
      const nameColor = sub.bucket === SUBAGENT_FINISHED && sub.state.tone !== "error" ? "muted" : "accent";
      return {
        name,
        stateText,
        turn,
        total,
        task,
        nameW: measure(name),
        stateW: measure(stateText),
        turnW: measure(turn),
        totalW: measure(total),
        taskW: measure(task),
        nameColor,
        tone: sub.state.tone,
      };
    });

    const leadW = measure(SUBAGENT_LEAD);
    const gutterW = measure(SUBAGENT_GUTTER);
    const maxName = Math.max(...cells.map((c) => c.nameW));
    const maxState = Math.max(...cells.map((c) => c.stateW));
    const maxTurn = Math.max(...cells.map((c) => c.turnW));
    const maxTotal = Math.max(...cells.map((c) => c.totalW));
    const maxTask = Math.max(...cells.map((c) => c.taskW));
    const hasAnyTask = maxTask > 0;
    const hasTimes = maxTurn > 0 || maxTotal > 0;
    const timesExtraW = (maxTurn > 0 ? gutterW + maxTurn : 0) + (maxTotal > 0 ? gutterW + maxTotal : 0);

    let showTimes = hasTimes && width >= MIN_TIMES_WIDTH;
    if (showTimes) {
      const minNeededWithTimes =
        leadW +
        maxName +
        gutterW +
        maxState +
        timesExtraW +
        (hasAnyTask ? gutterW + Math.min(maxTask, MIN_SUBAGENT_TASK_COL) : 0);
      if (minNeededWithTimes > width) {
        showTimes = false;
      }
    }

    const shownTurnCol = showTimes ? maxTurn : 0;
    const shownTotalCol = showTimes ? maxTotal : 0;
    const effectiveTimesW = showTimes ? timesExtraW : 0;

    let nameCol = maxName;
    const stateCol = maxState;
    let taskCol = 0;

    if (hasAnyTask) {
      let availTask = width - (leadW + nameCol + gutterW + stateCol + effectiveTimesW + gutterW);
      if (availTask < Math.min(maxTask, MIN_SUBAGENT_TASK_COL) && nameCol > MAX_SUBAGENT_NAME_COL) {
        nameCol = MAX_SUBAGENT_NAME_COL;
        availTask = width - (leadW + nameCol + gutterW + stateCol + effectiveTimesW + gutterW);
      }
      const maxNameBeforeCuttingState = width - (leadW + gutterW + stateCol + effectiveTimesW);
      if (nameCol > maxNameBeforeCuttingState) {
        nameCol = Math.max(1, maxNameBeforeCuttingState);
        availTask = width - (leadW + nameCol + gutterW + stateCol + effectiveTimesW + gutterW);
      }
      taskCol = availTask >= 2 ? Math.min(maxTask, availTask) : 0;
    } else {
      const maxNameBeforeCuttingState = width - (leadW + gutterW + stateCol + effectiveTimesW);
      if (nameCol > maxNameBeforeCuttingState) {
        nameCol = Math.max(1, maxNameBeforeCuttingState);
      }
    }

    for (const cell of cells) {
      const fittedName = cell.nameW > nameCol ? truncate(cell.name, nameCol) : cell.name;
      const namePad = " ".repeat(Math.max(0, nameCol - measure(fittedName)));
      const fittedTask =
        taskCol > 0 && cell.task
          ? cell.taskW > taskCol
            ? truncate(cell.task, taskCol)
            : cell.task
          : "";
      const hasTask = Boolean(fittedTask);
      const hasTotal = shownTotalCol > 0 && Boolean(cell.total);
      const hasTurn = shownTurnCol > 0 && Boolean(cell.turn);
      const anyAfterTurn = hasTotal || hasTask;
      const anyAfterState = hasTurn || anyAfterTurn;

      let row =
        theme.fg("dim", SUBAGENT_LEAD) +
        theme.fg(cell.nameColor, fittedName) +
        namePad +
        SUBAGENT_GUTTER +
        theme.fg(cell.tone, cell.stateText);

      if (anyAfterState) {
        row += " ".repeat(Math.max(0, stateCol - cell.stateW));
        if (shownTurnCol > 0 && (hasTurn || anyAfterTurn)) {
          if (hasTurn) {
            const pad = " ".repeat(Math.max(0, shownTurnCol - cell.turnW));
            row += SUBAGENT_GUTTER + pad + theme.fg("dim", cell.turn);
          } else {
            row += SUBAGENT_GUTTER + " ".repeat(shownTurnCol);
          }
        }
        if (shownTotalCol > 0 && (hasTotal || hasTask)) {
          if (hasTotal) {
            const pad = " ".repeat(Math.max(0, shownTotalCol - cell.totalW));
            row += SUBAGENT_GUTTER + pad + theme.fg("dim", cell.total);
          } else {
            row += SUBAGENT_GUTTER + " ".repeat(shownTotalCol);
          }
        }
        if (hasTask) {
          row += SUBAGENT_GUTTER + theme.fg("dim", fittedTask);
        }
      }
      lines.push(truncate(row, width));
    }
  }
  if (opts.aboard.overflow > 0) {
    lines.push(truncate(theme.fg("dim", `  … ${opts.aboard.overflow} more`), width));
  }
  return lines;
}
