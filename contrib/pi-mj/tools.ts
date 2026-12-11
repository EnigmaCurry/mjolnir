// Collapsible/openable tool calls for pi-mj's thread view:
//   - extracts concise, cleaned summaries for shell, file, and other tools from
//     Mjolnir's `/sessions/{id}/transcript?role=tool` metadata (matching both
//     the Rust daemon and Go 3.3.0)
//   - resolves individual tool chips for both single and daemon-grouped tool
//     entries, packing consecutive calls onto one line where they fit while
//     keeping each chip individually selectable by mouse or keyboard
//   - fetches full tool output on demand via
//     `GET /sessions/{id}/items/{stable_id}/detail` (never up front), sanitizes
//     every line strictly through display.ts (neutralising all escape sequences),
//     caps very large outputs with a `mj transcript` pointer, and renders a
//     full-screen scrollable reader pane
//
// Pure and independent of pi so `node --test` can exercise it directly (tools.test.ts).

import { cleanLine, cleanMessage, cleanName } from "./display.ts";
import {
  displayWidth,
  PLAIN_THEME,
  truncatePlain,
  type HeaderTheme,
  type MeasureFn,
  type TruncateFn,
} from "./header.ts";
import { formatByteSize } from "./thread.ts";

// ---------------------------------------------------------------------------
// Wire types (identical across Rust daemon and Go 3.3.0)
// ---------------------------------------------------------------------------

export interface ToolLocationWire {
  path?: string;
  line?: number;
}

export interface ToolCallWire {
  toolCallId?: string;
  tool_call_id?: string;
  name?: string;
  title?: string;
  kind?: string;
  status?: string;
  rawInput?: unknown;
  raw_input?: unknown;
  rawOutput?: unknown;
  raw_output?: unknown;
  locations?: ToolLocationWire[];
  content?: unknown[];
  [key: string]: unknown;
}

export interface ToolPresentationWire {
  summary?: string;
  tool_kind?: string;
  output_line_count?: number;
  output_is_error?: boolean;
  detail_trimmed?: boolean;
}

export interface TerminalOutputWire {
  terminal_id?: string;
  command?: string;
  output?: string;
  truncated?: boolean;
  exit_code?: number | null;
  signal?: string | null;
}

/** Real Mjolnir DiffPatch wire shape (Rust `mj-core/src/diff.rs` & Go `go/internal/core/diff.go`). */
export interface DiffPatchWire {
  text?: string;
  insertions?: number;
  deletions?: number;
  created?: boolean;
  truncated?: boolean;
  /** Optional legacy/raw ACP diff fields (fallback when `text` is absent). */
  path?: string;
  old_text?: string | null;
  new_text?: string;
}

export interface ToolTranscriptBodyWire {
  call?: ToolCallWire;
  presentation?: ToolPresentationWire;
  terminal_outputs?: TerminalOutputWire[];
  [key: string]: unknown;
}

export interface ToolTranscriptItemWire {
  seq: number;
  position: number;
  stable_id: string;
  role: string;
  created_at_ms?: number;
  last_changed_at_ms?: number;
  tool_detail_trimmed?: boolean;
  body?: ToolTranscriptBodyWire;
}

export interface ToolTranscriptPageWire {
  items?: ToolTranscriptItemWire[];
  latest_seq?: number;
  next_after_seq?: number;
}

/** Real `entry` wire shape returned by `GET /sessions/{id}/items/{stable_id}/detail` (Rust & Go 3.3.0). */
export interface DetailChatEntryWire {
  start_seq?: number;
  seq?: number;
  role?: string;
  text?: string;
  recorded_at_ms?: number;
  revision?: number;
  message_id?: string;
  stable_id?: string;
  tool_call_id?: string;
  tool_status?: string;
  tool_summary?: string;
  tool_presentation?: ToolPresentationWire;
  tool_input?: unknown;
  tool_content?: unknown[];
  tool_diffstats?: { insertions?: number; deletions?: number };
  tool_locations?: ToolLocationWire[];
  [key: string]: unknown;
}

export type ToolCallDetailWire =
  | {
      status: "full";
      stable_id: string;
      entry?: DetailChatEntryWire;
      body?: ToolTranscriptBodyWire;
      call?: ToolCallWire;
      diffs?: DiffPatchWire[];
      terminal_outputs?: TerminalOutputWire[];
    }
  | {
      status: "unavailable";
      stable_id: string;
      summary?: ToolTranscriptBodyWire;
      unavailable_reason?: string;
    };

// ---------------------------------------------------------------------------
// Constants & domain types
// ---------------------------------------------------------------------------

/** Default maximum output lines shown in an opened tool detail view. */
export const MAX_TOOL_DETAIL_LINES = 500;

/** Default maximum output UTF-8 bytes shown in an opened tool detail view. */
export const MAX_TOOL_DETAIL_BYTES = 64 * 1024;

/** Maximum display columns for a single collapsed tool chip summary. */
export const MAX_TOOL_CHIP_WIDTH = 42;

/** Maximum number of full tool details retained in `ToolDetailCache` (LRU eviction). */
export const MAX_TOOL_DETAIL_CACHE = 32;

/** Lightweight per-tool metadata retained in memory (full output is discarded until opened). */
export interface ToolCallMeta {
  stableId: string;
  position: number;
  seq: number;
  name: string;
  shortName: string;
  kind: string;
  status: string;
  summary: string;
  createdAtMs?: number;
  lastChangedAtMs?: number;
  detailTrimmed?: boolean;
  outputLineCount?: number;
  outputIsError?: boolean;
}

/** One selectable tool call chip in the thread view. */
export interface ToolCallRef {
  /** Unique selection key inside the thread (`stableId` when known, else `entry:<id>:<idx>`). */
  key: string;
  /** Daemon `stable_id` for `GET /sessions/{id}/items/{stable_id}/detail`. */
  stableId?: string;
  /** Transcript position (for `mj transcript --after-seq`). */
  position?: number;
  /** Parent `BrowserTranscriptEntry` id. */
  entryId: number;
  /** Concise cleaned collapsed label (`$ git status`, `read mj.ts`, `grep foo`). */
  summary: string;
  /** Cleaned tool name. */
  toolName: string;
  /** Normalized status (`completed`, `failed`, `running`, `pending`, ...). */
  status: string;
  /** Start/end timestamps preserved from entry/transcript (since `/detail` clears them). */
  startedAtMs?: number;
  endedAtMs?: number;
  /** Fallback cleaned lines when no `stableId` is available to fetch `/detail`. */
  fallbackLines?: string[];
  outputLineCount?: number;
  outputIsError?: boolean;
}

/** Minimal shape of a `BrowserTranscriptEntry` / `ThreadEntry` read by `resolveEntryTools`. */
export interface ToolEntryLike {
  id: number;
  role: string;
  label: string;
  lines: string[];
  tool_status?: string;
  stable_id?: string;
  recorded_at_ms?: number;
  tool_ended_at_ms?: number;
  tool_detail_trimmed?: boolean;
}

/** Relative hit region on a rendered tool row (0-based line within the block, 0-based columns). */
export interface ToolHitRegion {
  lineOffset: number;
  startX: number;
  endX: number;
  tool: ToolCallRef;
}

/** Screen-space hit region after viewport slicing (0-based screen row and columns). */
export interface ScreenToolHit {
  screenY: number;
  startX: number;
  endX: number;
  tool: ToolCallRef;
}

/** Position of a rendered tool chip in `body[]` (for scrolling selected tools into view). */
export interface BodyToolPlacement {
  bodyLine: number;
  tool: ToolCallRef;
}

export type DetailTone = "plain" | "dim" | "accent" | "error" | "success" | "warning";

export interface FormattedDetailLine {
  text: string;
  tone: DetailTone;
}

export interface FormattedToolDetail {
  title: string;
  subtitle: string;
  statusGlyph: string;
  statusTone: DetailTone;
  lines: FormattedDetailLine[];
  /** Strictly cleaned plain text suitable for copying to the clipboard. */
  plainText: string;
  truncated: boolean;
  omittedLines: number;
  omittedBytes: number;
}

// ---------------------------------------------------------------------------
// Tool naming & collapsed summary helpers
// ---------------------------------------------------------------------------

const SHELL_NAMES = new Set([
  "bash",
  "sh",
  "zsh",
  "shell",
  "run_command",
  "run_shell_command",
  "execute",
  "exec",
  "exec_command",
  "terminal",
  "command",
]);

const FILE_VERBS: Record<string, string> = {
  read: "read",
  read_file: "read",
  view_file: "read",
  view_file_outline: "read",
  view_code_item: "read",
  cat: "read",
  edit: "edit",
  edit_file: "edit",
  replace_file_content: "edit",
  multi_replace_file_content: "edit",
  notebookedit: "edit",
  apply_patch: "patch",
  write: "write",
  write_file: "write",
  write_to_file: "write",
  create_file: "write",
  delete: "delete",
  delete_file: "delete",
  remove_file: "delete",
  move: "move",
  move_file: "move",
};

const FILE_KINDS = new Set(["read", "edit", "delete", "move"]);

const SHELL_ARG_KEYS = ["command", "CommandLine", "cmd", "script", "input"];

const FILE_ARG_KEYS = [
  "file_path",
  "path",
  "Path",
  "TargetFile",
  "AbsolutePath",
  "target_file",
  "notebook_path",
  "destination",
  "source",
];

const GENERAL_ARG_KEYS = [
  "pattern",
  "Pattern",
  "query",
  "Query",
  "path",
  "Path",
  "SearchPath",
  "dir",
  "directory",
  "DirectoryPath",
  "url",
  "Url",
  "place",
  "name",
  "Name",
  "task_name",
  "role",
  "Role",
  "action",
  "Action",
  "session_id",
  "session",
  "command",
  "text",
  "Text",
  "message",
  "Message",
  "prompt",
  "Prompt",
  "description",
  "Description",
  "toolSummary",
  "title",
];

/** Strip noisy `mcp__<server>__` wrappers so MCP tool names read cleanly. */
export function shortToolName(rawName: string | undefined): string {
  const cleaned = cleanName(rawName ?? "");
  if (!cleaned) return "tool";
  const mcp = /^mcp__[^_]+(?:-[^_]+)*__(.+)$/.exec(cleaned);
  if (mcp && mcp[1]) return mcp[1];
  const mcpLoose = /^mcp__[^/]+?__(.+)$/.exec(cleaned);
  if (mcpLoose && mcpLoose[1]) return mcpLoose[1];
  return cleaned;
}

function asRecord(val: unknown): Record<string, unknown> | null {
  if (val && typeof val === "object" && !Array.isArray(val)) {
    return val as Record<string, unknown>;
  }
  return null;
}

function pickStringArg(input: unknown, keys: string[], firstLineOnly = false): string | undefined {
  const formatStr = (v: string): string | undefined => {
    const whole = cleanMessage(v);
    if (firstLineOnly && whole.includes("\n")) {
      const nonEmpty = whole
        .split("\n")
        .map((l) => cleanName(l).replace(/\s+/g, " ").trim())
        .filter(Boolean);
      if (!nonEmpty.length) return undefined;
      return nonEmpty.length > 1 ? `${nonEmpty[0]} …` : nonEmpty[0];
    }
    const c = cleanName(whole).replace(/\s+/g, " ").trim();
    return c || undefined;
  };
  const rec = asRecord(input);
  if (!rec) {
    return typeof input === "string" ? formatStr(input) : undefined;
  }
  for (const key of keys) {
    const v = rec[key];
    if (typeof v === "string") {
      const c = formatStr(v);
      if (c) return c;
    } else if (typeof v === "number" || typeof v === "boolean") {
      return String(v);
    }
  }
  return undefined;
}

function pickAnySimpleArg(input: unknown): string | undefined {
  const rec = asRecord(input);
  if (!rec) return undefined;
  for (const v of Object.values(rec)) {
    if (typeof v === "string") {
      const c = cleanName(v).replace(/\s+/g, " ").trim();
      if (c) return c;
    } else if (typeof v === "number" || typeof v === "boolean") {
      return String(v);
    }
  }
  return undefined;
}

/**
 * Compact a file path to fit `maxCols`, keeping the basename and trailing
 * parent directories visible with a leading `…/` instead of cutting off the
 * filename at the end.
 */
export function compactFilePath(
  rawPath: string,
  maxCols: number,
  measure: MeasureFn = displayWidth,
  truncate: TruncateFn = truncatePlain,
): string {
  const cleaned = cleanName(rawPath).replace(/\s+/g, " ").trim();
  const limit = Math.max(4, Math.trunc(maxCols));
  if (!cleaned || measure(cleaned) <= limit) return cleaned;
  const parts = cleaned.split("/").filter(Boolean);
  if (parts.length <= 1) return truncate(cleaned, limit);
  const kept: string[] = [];
  for (let i = parts.length - 1; i >= 0; i--) {
    const candidate = `…/${[parts[i], ...kept].join("/")}`;
    if (measure(candidate) <= limit) {
      kept.unshift(parts[i]);
    } else {
      break;
    }
  }
  if (kept.length > 0) return `…/${kept.join("/")}`;
  return truncate(`…/${parts[parts.length - 1]}`, limit);
}

/** Is a tool call status still actively running? */
export function isToolRunning(status: string | undefined): boolean {
  return /running|pending|started|in_progress/i.test(status ?? "");
}

/** Is a tool call status a failure/error? */
export function isToolFailed(status: string | undefined, outputIsError?: boolean): boolean {
  return Boolean(outputIsError) || /fail|error|denied|cancel/i.test(status ?? "");
}

export function toolStatusGlyph(status: string | undefined, outputIsError?: boolean): { glyph: string; tone: DetailTone } {
  if (isToolRunning(status)) return { glyph: "⟳", tone: "warning" };
  if (isToolFailed(status, outputIsError)) return { glyph: "✖", tone: "error" };
  return { glyph: "✓", tone: "success" };
}

/**
 * Produce a concise, cleaned, width-bounded summary of a single tool call:
 * - shell tool: `$ <first words of command>`
 * - file tool: `<verb> <compact path>`
 * - other tool: `<shortName> <first meaningful argument>` (or summary / name)
 */
export function summarizeToolCall(
  call: ToolCallWire | undefined,
  presentation?: ToolPresentationWire,
  opts: { maxWidth?: number; measure?: MeasureFn; truncate?: TruncateFn } = {},
): string {
  const maxWidth = Math.max(8, Math.trunc(opts.maxWidth ?? MAX_TOOL_CHIP_WIDTH));
  const measure = opts.measure ?? displayWidth;
  const truncate = opts.truncate ?? truncatePlain;

  const rawName = cleanName(call?.name ?? call?.title ?? "");
  const name = shortToolName(rawName);
  const lower = name.toLowerCase();
  const kind = cleanName(call?.kind ?? presentation?.tool_kind ?? "").toLowerCase();
  const rawInput = call?.rawInput ?? call?.raw_input;
  const presSummary = cleanName(presentation?.summary ?? "").replace(/\s+/g, " ").trim();
  const callTitle = cleanName(call?.title ?? "").replace(/\s+/g, " ").trim();

  // 1. Shell / execute tool -> `$ <first words of command>`
  if (kind === "execute" || SHELL_NAMES.has(lower)) {
    let cmd = pickStringArg(rawInput, SHELL_ARG_KEYS, true);
    if (!cmd && callTitle && callTitle.toLowerCase() !== lower && !SHELL_NAMES.has(callTitle.toLowerCase())) {
      cmd = callTitle;
    }
    if (!cmd && presSummary && presSummary.toLowerCase() !== lower && !SHELL_NAMES.has(presSummary.toLowerCase())) {
      cmd = presSummary.replace(/^(?:bash|sh|shell|run_command|execute|terminal)\s*[:\-]?\s*/i, "").trim();
    }
    if (cmd) {
      return truncate(`$ ${cmd}`, maxWidth);
    }
    return truncate(name, maxWidth);
  }

  // 2. File tool -> `<verb> <compact path>`
  const mappedVerb = FILE_VERBS[lower] ?? (FILE_KINDS.has(kind) ? kind : undefined);
  if (mappedVerb) {
    const filePath =
      pickStringArg(rawInput, FILE_ARG_KEYS) ??
      cleanName(call?.locations?.[0]?.path ?? "").trim();
    if (filePath) {
      const prefix = `${mappedVerb} `;
      const pathBudget = Math.max(6, maxWidth - measure(prefix));
      const compact = compactFilePath(filePath, pathBudget, measure, truncate);
      return truncate(`${prefix}${compact}`, maxWidth);
    }
    if (presSummary && presSummary.toLowerCase() !== lower) {
      return truncate(presSummary, maxWidth);
    }
    return truncate(mappedVerb, maxWidth);
  }

  // 3. Other tool -> `<shortName> <first meaningful argument>`
  const arg = pickStringArg(rawInput, GENERAL_ARG_KEYS) ?? pickAnySimpleArg(rawInput);
  if (arg) {
    return truncate(`${name} ${arg}`, maxWidth);
  }
  if (presSummary && presSummary.toLowerCase() !== lower && presSummary.toLowerCase() !== rawName.toLowerCase()) {
    return truncate(presSummary, maxWidth);
  }
  if (callTitle && callTitle.toLowerCase() !== lower && callTitle.toLowerCase() !== rawName.toLowerCase()) {
    return truncate(`${name} ${callTitle}`, maxWidth);
  }
  return truncate(name, maxWidth);
}

/**
 * Extract lightweight `ToolCallMeta` from a `/sessions/{id}/transcript?role=tool`
 * wire item, discarding any embedded output payload so full output is only
 * loaded on demand when opened.
 */
export function extractToolMeta(item: ToolTranscriptItemWire): ToolCallMeta {
  const call = item.body?.call;
  const pres = item.body?.presentation;
  const name = cleanName(call?.name ?? call?.title ?? "") || "tool";
  const shortName = shortToolName(name);
  const kind = cleanName(call?.kind ?? pres?.tool_kind ?? "other").toLowerCase() || "other";
  const status = cleanName(call?.status ?? "") || (pres?.output_is_error ? "failed" : "completed");
  const summary = summarizeToolCall(call, pres);
  return {
    stableId: item.stable_id,
    position: item.position,
    seq: item.seq,
    name,
    shortName,
    kind,
    status,
    summary,
    createdAtMs: typeof item.created_at_ms === "number" ? item.created_at_ms : undefined,
    lastChangedAtMs: typeof item.last_changed_at_ms === "number" ? item.last_changed_at_ms : undefined,
    detailTrimmed: item.tool_detail_trimmed ?? pres?.detail_trimmed,
    outputLineCount: pres?.output_line_count,
    outputIsError: pres?.output_is_error,
  };
}

/**
 * Resolve the individual `ToolCallRef` chips for one `role === "tool"` entry:
 * - Single tool entry with `stable_id`: looks up rich `ToolCallMeta` by
 *   `stable_id`, falling back to the entry's own cleaned lines if metadata has
 *   not arrived yet (still clickable/openable via `stable_id`).
 * - Daemon-grouped tool streak (`stable_id` omitted): finds all `ToolCallMeta`
 *   items whose `position` falls in `[entry.id, nextEntryId)` in ascending
 *   position order, turning `"bash; bash; bash;"` into individual selectable
 *   chips. Falls back to one chip from `entry` until metadata arrives.
 */
export function resolveEntryTools(
  entry: ToolEntryLike,
  nextEntryId: number | null,
  metaByStableId: ReadonlyMap<string, ToolCallMeta>,
  metaByPos: ReadonlyMap<number, ToolCallMeta>,
): ToolCallRef[] {
  const cleanFallback = entry.lines.map((l) => cleanLine(l));

  // 1. Direct match by stable_id (single tool entry or /history tool item).
  if (entry.stable_id) {
    const meta = metaByStableId.get(entry.stable_id);
    if (meta) {
      return [
        {
          key: meta.stableId,
          stableId: meta.stableId,
          position: meta.position,
          entryId: entry.id,
          summary: meta.summary,
          toolName: meta.shortName,
          status: entry.tool_status ? cleanName(entry.tool_status) : meta.status,
          startedAtMs: entry.recorded_at_ms ?? meta.createdAtMs,
          endedAtMs: entry.tool_ended_at_ms ?? (isToolRunning(meta.status) ? undefined : meta.lastChangedAtMs),
          fallbackLines: cleanFallback,
          outputLineCount: meta.outputLineCount,
          outputIsError: meta.outputIsError,
        },
      ];
    }
    const summaryText =
      cleanName(cleanFallback.find((l) => l.trim().length > 0) ?? "") ||
      shortToolName(entry.label) ||
      "tool";
    return [
      {
        key: entry.stable_id,
        stableId: entry.stable_id,
        position: entry.id,
        entryId: entry.id,
        summary: truncatePlain(summaryText, MAX_TOOL_CHIP_WIDTH),
        toolName: shortToolName(entry.label),
        status: cleanName(entry.tool_status ?? "") || "completed",
        startedAtMs: entry.recorded_at_ms,
        endedAtMs: entry.tool_ended_at_ms,
        fallbackLines: cleanFallback,
      },
    ];
  }

  // 2. Daemon-grouped streak (`stable_id` undefined): collect all tool items in `[entry.id, nextEntryId)`.
  const matched: ToolCallMeta[] = [];
  for (const [pos, meta] of metaByPos.entries()) {
    if (pos >= entry.id && (nextEntryId === null || pos < nextEntryId)) {
      matched.push(meta);
    }
  }
  if (matched.length > 0) {
    matched.sort((a, b) => a.position - b.position);
    return matched.map((meta) => ({
      key: meta.stableId,
      stableId: meta.stableId,
      position: meta.position,
      entryId: entry.id,
      summary: meta.summary,
      toolName: meta.shortName,
      status: meta.status,
      startedAtMs: meta.createdAtMs,
      endedAtMs: isToolRunning(meta.status) ? undefined : meta.lastChangedAtMs,
      fallbackLines: cleanFallback,
      outputLineCount: meta.outputLineCount,
      outputIsError: meta.outputIsError,
    }));
  }

  // 3. Fallback before metadata finishes loading (or if transcript route returned nothing).
  const firstLine = cleanName(cleanFallback.find((l) => l.trim().length > 0) ?? "") || shortToolName(entry.label) || "tool";
  return [
    {
      key: `entry:${entry.id}:0`,
      position: entry.id,
      entryId: entry.id,
      summary: truncatePlain(firstLine, MAX_TOOL_CHIP_WIDTH),
      toolName: shortToolName(entry.label),
      status: cleanName(entry.tool_status ?? "") || "completed",
      startedAtMs: entry.recorded_at_ms,
      endedAtMs: entry.tool_ended_at_ms,
      fallbackLines: cleanFallback,
    },
  ];
}

// ---------------------------------------------------------------------------
// Collapsed tool row rendering, hit-testing, and keyboard navigation
// ---------------------------------------------------------------------------

const CHIP_SEP = "  ·  ";

/**
 * Render one or more consecutive tool calls packed onto as few lines as fit
 * within `width`, returning the rendered lines and exact per-chip column hit
 * regions so every chip on a packed line is individually clickable.
 */
export function renderToolRow(
  chips: readonly ToolCallRef[],
  opts: {
    width: number;
    selectedKey?: string | null;
    theme?: HeaderTheme;
    measure?: MeasureFn;
    truncate?: TruncateFn;
    indent?: string;
  },
): { lines: string[]; hits: ToolHitRegion[] } {
  if (!chips.length) return { lines: [], hits: [] };
  const width = Math.max(8, Math.trunc(opts.width));
  const theme = opts.theme ?? PLAIN_THEME;
  const measure = opts.measure ?? displayWidth;
  const truncate = opts.truncate ?? truncatePlain;
  const firstIndent = opts.indent ?? "";
  const contIndent = firstIndent.length > 0 ? firstIndent : "  ";
  const sepW = measure(CHIP_SEP);

  const lines: string[] = [];
  const hits: ToolHitRegion[] = [];

  let curLine = firstIndent;
  let curCol = measure(firstIndent);
  let onLine = 0;

  for (const chip of chips) {
    const selected = opts.selectedKey !== undefined && opts.selectedKey !== null && chip.key === opts.selectedKey;
    const { glyph, tone } = toolStatusGlyph(chip.status, chip.outputIsError);
    const lineBudget = Math.max(6, width - measure(onLine === 0 ? firstIndent : contIndent));
    const maxChipCols = selected ? Math.max(6, lineBudget - 2) : lineBudget;
    const rawLabel = `${glyph} ${cleanName(chip.summary)}`;
    const fittedPlain = measure(rawLabel) > maxChipCols ? truncate(rawLabel, maxChipCols) : rawLabel;
    const chipPlain = selected ? `[${fittedPlain}]` : fittedPlain;
    const chipW = measure(chipPlain);

    if (onLine > 0 && curCol + sepW + chipW > width) {
      lines.push(curLine);
      curLine = contIndent;
      curCol = measure(contIndent);
      onLine = 0;
    }

    if (onLine > 0) {
      curLine += theme.fg("dim", CHIP_SEP);
      curCol += sepW;
    }

    const startX = curCol;
    let styledChip: string;
    if (selected) {
      styledChip = theme.fg("accent", chipPlain);
    } else {
      // Colour the status glyph and keep the summary readable (muted for done, warning/error for active/failed).
      const rest = fittedPlain.slice(glyph.length);
      const summaryTone = tone === "success" ? "muted" : tone;
      styledChip = theme.fg(tone, glyph) + theme.fg(summaryTone, rest);
    }
    curLine += styledChip;
    curCol += chipW;
    hits.push({
      lineOffset: lines.length,
      startX,
      endX: curCol,
      tool: chip,
    });
    onLine += 1;
  }

  if (onLine > 0) lines.push(curLine);
  return { lines, hits };
}

/**
 * Project body-relative tool hit regions onto 0-based screen coordinates for
 * the current conversation viewport slice.
 */
export function projectToolHits(
  bodyHits: readonly { bodyLine: number; startX: number; endX: number; tool: ToolCallRef }[],
  viewport: { topRows: number; room: number; from: number; padTop: number; hasAboveBanner: boolean },
): ScreenToolHit[] {
  const out: ScreenToolHit[] = [];
  const { topRows, room, from, padTop, hasAboveBanner } = viewport;
  for (const h of bodyHits) {
    if (h.bodyLine < from || h.bodyLine >= from + room) continue;
    // When `from > 0`, row 0 of `shown` is replaced with `"… N lines above"`.
    if (hasAboveBanner && h.bodyLine === from) continue;
    const screenY = topRows + padTop + (h.bodyLine - from);
    if (screenY < topRows || screenY >= topRows + room) continue;
    out.push({
      screenY,
      startX: h.startX,
      endX: h.endX,
      tool: h.tool,
    });
  }
  return out;
}

/** Find the tool chip under terminal coordinates `(x, y)` (both 0-based). */
export function findToolAtPoint(hits: readonly ScreenToolHit[], x: number, y: number): ToolCallRef | undefined {
  for (const h of hits) {
    if (h.screenY === y && x >= h.startX && x < h.endX) {
      return h.tool;
    }
  }
  return undefined;
}

/**
 * Cycle keyboard selection across `tools` (ordered oldest-to-newest).
 * When nothing is selected (`currentKey == null`), `"next"` picks
 * `preferredStartKey` if present in `tools` (otherwise `tools[0]`), and
 * `"prev"` picks `preferredPrevKey` if present (otherwise the last/newest tool).
 */
export function cycleToolSelection(
  tools: readonly ToolCallRef[],
  currentKey: string | null,
  direction: "next" | "prev",
  preferredStartKey?: string | null,
): ToolCallRef | null {
  if (!tools.length) return null;
  if (currentKey === null) {
    if (preferredStartKey) {
      const hit = tools.find((t) => t.key === preferredStartKey);
      if (hit) return hit;
    }
    return direction === "prev" ? tools[tools.length - 1] : tools[0];
  }
  const idx = tools.findIndex((t) => t.key === currentKey);
  if (idx < 0) {
    return direction === "prev" ? tools[tools.length - 1] : tools[0];
  }
  const nextIdx = direction === "next" ? (idx + 1) % tools.length : (idx - 1 + tools.length) % tools.length;
  return tools[nextIdx];
}

/**
 * Compute the new `scroll` value (lines above bottom) needed to bring
 * `bodyLine` inside the visible conversation viewport without hiding it under
 * the `"… N lines above"` banner. Returns `currentScroll` if already visible.
 */
export function scrollForBodyLine(
  bodyLine: number,
  bodyLength: number,
  room: number,
  currentScroll: number,
): number {
  const safeRoom = Math.max(1, Math.trunc(room));
  const maxScroll = Math.max(0, bodyLength - safeRoom);
  const clamped = Math.max(0, Math.min(maxScroll, currentScroll));
  const from = Math.max(0, bodyLength - safeRoom - clamped);
  const hasAbove = from > 0;
  const minVisible = hasAbove ? from + 1 : from;
  const maxVisible = from + safeRoom - 1;
  if (bodyLine >= minVisible && bodyLine <= maxVisible) return clamped;
  if (bodyLine < minVisible) {
    const desiredFrom = Math.max(0, bodyLine - 1);
    return Math.max(0, Math.min(maxScroll, bodyLength - safeRoom - desiredFrom));
  }
  // Below viewport: place `bodyLine` near the bottom.
  const desiredFrom = Math.max(0, bodyLine - safeRoom + 1);
  return Math.max(0, Math.min(maxScroll, bodyLength - safeRoom - desiredFrom));
}

// ---------------------------------------------------------------------------
// On-demand detail cache (never fetches up front)
// ---------------------------------------------------------------------------

export interface ToolDetailFetcher {
  fetchToolDetail(sessionId: string, stableId: string): Promise<ToolCallDetailWire>;
}

export interface ToolDetailState {
  loading: boolean;
  detail?: ToolCallDetailWire;
  error?: string;
}

/**
 * Decide whether `syncToolMeta` should stop paging `/sessions/{id}/transcript?role=tool`.
 * During scrollback (`stopBeforePos` set to the oldest position already synced),
 * paging stops as soon as the page reaches or crosses `stopBeforePos` instead of
 * re-fetching already-synced newer tools all the way to `latest_seq`.
 */
export function shouldStopToolMetaPaging(opts: {
  itemCount: number;
  limit: number;
  cursorSeq: number;
  nextSeq: number;
  maxItemPos: number | null;
  stopBeforePos?: number;
}): boolean {
  if (opts.itemCount < opts.limit || opts.nextSeq <= opts.cursorSeq) return true;
  if (opts.stopBeforePos !== undefined) {
    if (opts.maxItemPos !== null && opts.maxItemPos >= opts.stopBeforePos) return true;
    if (opts.nextSeq >= opts.stopBeforePos) return true;
  }
  return false;
}

/**
 * On-demand LRU cache for `GET /sessions/{id}/items/{stable_id}/detail`.
 * Fetches ONLY when `load()` is explicitly called on opening a tool call.
 * Caches up to `maxEntries` (default `MAX_TOOL_DETAIL_CACHE = 32`) completed
 * details, evicting least-recently-used entries; re-fetches running tools on
 * reopen; deduplicates concurrent fetches for the same key.
 */
export class ToolDetailCache {
  private readonly fetcher: ToolDetailFetcher;
  private readonly onUpdate?: () => void;
  private readonly maxEntries: number;
  private readonly cache = new Map<string, { detail: ToolCallDetailWire; complete: boolean }>();
  private readonly inFlight = new Map<string, Promise<ToolCallDetailWire | undefined>>();
  private readonly errors = new Map<string, string>();

  constructor(opts: { fetcher: ToolDetailFetcher; onUpdate?: () => void; maxEntries?: number }) {
    this.fetcher = opts.fetcher;
    this.onUpdate = opts.onUpdate;
    this.maxEntries = Math.max(1, Math.trunc(opts.maxEntries ?? MAX_TOOL_DETAIL_CACHE));
  }

  get size(): number {
    return this.cache.size;
  }

  private key(sessionId: string, stableId: string): string {
    return `${sessionId}\0${stableId}`;
  }

  private touch(k: string, value: { detail: ToolCallDetailWire; complete: boolean }): void {
    this.cache.delete(k);
    this.cache.set(k, value);
    while (this.cache.size > this.maxEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
      this.errors.delete(oldest);
    }
  }

  /** Inspect current cached/in-flight state without triggering any network request. */
  peek(sessionId: string, stableId: string): ToolDetailState {
    const k = this.key(sessionId, stableId);
    return {
      loading: this.inFlight.has(k),
      detail: this.cache.get(k)?.detail,
      error: this.errors.get(k),
    };
  }

  /**
   * Load full detail on demand when the user opens a tool call.
   * Returns cached data immediately for completed tools unless `force` is true.
   * Incomplete snapshots fetched while a tool was still running are refreshed on
   * subsequent opens so completed output is never missed.
   */
  async load(
    sessionId: string,
    stableId: string,
    opts: { isRunning?: boolean; force?: boolean } = {},
  ): Promise<ToolCallDetailWire | undefined> {
    const k = this.key(sessionId, stableId);
    const existing = this.cache.get(k);
    if (existing && existing.complete && !opts.isRunning && !opts.force) {
      this.touch(k, existing);
      return existing.detail;
    }
    const pending = this.inFlight.get(k);
    if (pending) return pending;

    this.errors.delete(k);
    const promise = (async (): Promise<ToolCallDetailWire | undefined> => {
      try {
        const res = await this.fetcher.fetchToolDetail(sessionId, stableId);
        const wireStatus = res.status === "full" ? (res.call?.status ?? res.entry?.tool_status) : undefined;
        const complete = !(opts.isRunning || isToolRunning(wireStatus));
        this.touch(k, { detail: res, complete });
        return res;
      } catch (err) {
        this.errors.set(k, cleanName((err as Error)?.message ?? String(err)) || "request failed");
        return undefined;
      } finally {
        this.inFlight.delete(k);
        this.onUpdate?.();
      }
    })();

    this.inFlight.set(k, promise);
    this.onUpdate?.();
    return promise;
  }

  /** Clear cached entries for one session (e.g. on detach or `/clear`) or all sessions (on shutdown). */
  clear(sessionId?: string): void {
    if (!sessionId) {
      this.cache.clear();
      this.inFlight.clear();
      this.errors.clear();
      return;
    }
    const prefix = `${sessionId}\0`;
    for (const map of [this.cache, this.inFlight, this.errors] as const) {
      for (const k of map.keys()) {
        if (k.startsWith(prefix)) map.delete(k);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Detail formatting (strict sanitization + size cap + `mj transcript` hint)
// ---------------------------------------------------------------------------

/** Format a tool call's duration cleanly (`85ms`, `1.4s`, `2m05s`). */
export function formatToolDuration(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`;
  const totalSec = Math.floor(ms / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}m${String(secs).padStart(2, "0")}s`;
}

/** Exact CLI hint for viewing full uncapped tool output when truncated. */
export function transcriptHintCommand(sessionId: string, position?: number): string {
  const shortId = cleanName(sessionId).slice(0, 8);
  const base = `mj transcript --session ${shortId} --role tool`;
  if (typeof position === "number" && Number.isFinite(position) && position > 0) {
    return `${base} --after-seq ${Math.max(0, Math.trunc(position) - 1)}`;
  }
  return base;
}

/**
 * Clean a multi-line untrusted string WHOLE first (`cleanMessage`) so OSC 52,
 * DCS, APC, and other control strings spanning newlines are removed completely
 * without leaking subsequent lines' payload text, then split and pass every
 * line through `cleanLine`.
 */
function splitCleanLines(text: string): string[] {
  return cleanMessage(String(text ?? ""))
    .split("\n")
    .map((line) => cleanLine(line));
}

function formatJsonLines(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (typeof value === "string") return splitCleanLines(value);
  try {
    return splitCleanLines(JSON.stringify(value, null, 2));
  } catch {
    return splitCleanLines(String(value));
  }
}

/**
 * Colour classifier for unified diff lines, matching `/mj diff`'s `mj-diff`
 * entry renderer (`dim` for file headers, `accent` for `@@` hunks, `success`
 * for `+` additions, `error` for `-` deletions, `plain` for context).
 */
export function diffLineTone(line: string): DetailTone {
  if (/^(diff --git|index |--- |\+\+\+ |new file|deleted file|similarity|rename )/.test(line)) {
    return "dim";
  }
  if (line.startsWith("@@")) return "accent";
  if (line.startsWith("+")) return "success";
  if (line.startsWith("-")) return "error";
  return "plain";
}

/** Extract a clean display path for a `DiffPatchWire` from `+++`/`---` headers or fallback locations. */
export function extractDiffPath(diff: DiffPatchWire, fallbackPath?: string): string {
  if (typeof diff.text === "string" && diff.text.length > 0) {
    const lines = splitCleanLines(diff.text);
    for (const line of lines) {
      const m = /^\+\+\+ (?:b\/)?(.+?)(?:\t.*)?$/.exec(line);
      if (m && m[1] && m[1] !== "/dev/null") return cleanName(m[1]);
    }
    for (const line of lines) {
      const m = /^--- (?:a\/)?(.+?)(?:\t.*)?$/.exec(line);
      if (m && m[1] && m[1] !== "/dev/null") return cleanName(m[1]);
    }
  }
  if (diff.path) return cleanName(diff.path);
  if (fallbackPath) return cleanName(fallbackPath);
  return "diff";
}

function normalizeForDedup(text: string): string {
  return cleanMessage(text).replace(/\s+/g, " ").trim();
}

function extractContentChunkText(chunk: unknown): string {
  if (typeof chunk === "string") return chunk;
  const rec = asRecord(chunk);
  if (rec && typeof rec.text === "string") return rec.text;
  return "";
}

/**
 * Format an opened tool call's full detail for the scrollable reader pane and
 * clipboard copy. Every single line is strictly cleaned via `display.ts`
 * (`cleanMessage` / `cleanName` / `cleanLine`), and outputs exceeding `maxLines`
 * or `maxBytes` are capped with an explicit omission notice and `mj transcript`
 * command.
 */
export function formatToolDetail(opts: {
  sessionId: string;
  tool: ToolCallRef;
  detail?: ToolCallDetailWire;
  loading?: boolean;
  error?: string;
  maxLines?: number;
  maxBytes?: number;
}): FormattedToolDetail {
  const maxLines = Math.max(10, Math.trunc(opts.maxLines ?? MAX_TOOL_DETAIL_LINES));
  const maxBytes = Math.max(1024, Math.trunc(opts.maxBytes ?? MAX_TOOL_DETAIL_BYTES));
  const { tool, detail } = opts;

  const full = detail && detail.status === "full" ? detail : undefined;
  const call = full?.call ?? full?.body?.call;
  const entry = full?.entry;
  const pres =
    full?.body?.presentation ??
    entry?.tool_presentation ??
    (detail && detail.status === "unavailable" ? detail.summary?.presentation : undefined);
  const terms = full?.terminal_outputs ?? full?.body?.terminal_outputs ?? [];
  const diffs = full?.diffs ?? [];

  const status = cleanName(entry?.tool_status ?? call?.status ?? tool.status) || "completed";
  const outputIsError = Boolean(pres?.output_is_error || tool.outputIsError);
  const { glyph: statusGlyph, tone: statusTone } = toolStatusGlyph(status, outputIsError);

  const startedAt = entry?.recorded_at_ms ?? tool.startedAtMs;
  const endedAt = tool.endedAtMs;
  const durationText =
    startedAt !== undefined && endedAt !== undefined && endedAt >= startedAt
      ? formatToolDuration(endedAt - startedAt)
      : "";

  const exitParts: string[] = [];
  for (const t of terms) {
    if (typeof t.exit_code === "number") exitParts.push(`exit ${t.exit_code}`);
    else if (t.signal) exitParts.push(`signal ${cleanName(t.signal)}`);
  }

  const rawToolName = shortToolName(call?.name ?? tool.toolName);
  const title = cleanName(tool.summary || rawToolName);
  const subParts = [rawToolName, status, ...exitParts, durationText].filter(Boolean);
  const subtitle = subParts.join(" · ");

  // Collect all raw body lines before applying the line/byte cap.
  const allLines: FormattedDetailLine[] = [];
  const pushSection = (heading: string, sectionLines: FormattedDetailLine[]) => {
    if (!sectionLines.length) return;
    if (allLines.length > 0) allLines.push({ text: "", tone: "plain" });
    allLines.push({ text: cleanLine(heading), tone: "accent" });
    allLines.push(...sectionLines);
  };

  if (opts.loading && !detail) {
    allLines.push({ text: "… loading full tool output…", tone: "dim" });
  } else if (opts.error && !detail) {
    allLines.push({ text: cleanLine(`Could not load full tool detail: ${opts.error}`), tone: "error" });
  } else if (detail && detail.status === "unavailable") {
    const reason = cleanLine(detail.unavailable_reason ?? "full tool call detail is unavailable");
    allLines.push({ text: reason, tone: "warning" });
    const summaryText = cleanLine(detail.summary?.presentation?.summary ?? "");
    if (summaryText) {
      pushSection("Summary", [{ text: summaryText, tone: "plain" }]);
    }
  } else if (full) {
    // 1. Command / Arguments
    const rawInput = call?.rawInput ?? call?.raw_input ?? entry?.tool_input;
    const kind = cleanName(call?.kind ?? pres?.tool_kind ?? "").toLowerCase();
    const isShell = kind === "execute" || SHELL_NAMES.has(rawToolName.toLowerCase());
    const termCmd = terms.find((t) => t.command)?.command;
    const inputCmd = isShell ? pickStringArg(rawInput, SHELL_ARG_KEYS) : undefined;
    if (isShell && (termCmd || inputCmd)) {
      const cmdLines = splitCleanLines(termCmd ?? inputCmd ?? "");
      pushSection(
        "Command",
        cmdLines.map((text) => ({ text, tone: "plain" })),
      );
      // Include any extra non-command fields (e.g. timeout, cwd) if present.
      const rec = asRecord(rawInput);
      if (rec) {
        const rest: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(rec)) {
          if (!SHELL_ARG_KEYS.includes(k) && v !== undefined) rest[k] = v;
        }
        if (Object.keys(rest).length > 0) {
          pushSection(
            "Options",
            formatJsonLines(rest).map((text) => ({ text, tone: "dim" })),
          );
        }
      }
    } else if (rawInput !== undefined && rawInput !== null) {
      const argLines = formatJsonLines(rawInput);
      if (argLines.length > 0 && !(argLines.length === 1 && argLines[0] === "{}")) {
        pushSection(
          "Arguments",
          argLines.map((text) => ({ text, tone: "plain" })),
        );
      }
    }

    // 2. Terminal outputs (stdout/stderr + exit status)
    const seenOutputs = new Set<string>();
    for (let i = 0; i < terms.length; i++) {
      const term = terms[i];
      const exitLabel =
        typeof term.exit_code === "number"
          ? ` (exit ${term.exit_code})`
          : term.signal
            ? ` (signal ${cleanName(term.signal)})`
            : "";
      const heading = terms.length > 1 ? `Output #${i + 1}${exitLabel}` : `Output${exitLabel}`;
      const rawOut = term.output ?? "";
      const outLines = rawOut.length > 0 ? splitCleanLines(rawOut) : ["(no output)"];
      const norm = normalizeForDedup(rawOut);
      if (norm) seenOutputs.add(norm);
      const sectionLines: FormattedDetailLine[] = outLines.map((text) => ({
        text,
        tone: rawOut.length === 0 ? "dim" : "plain",
      }));
      if (term.truncated) {
        sectionLines.push({ text: "… (truncated by daemon terminal capture)", tone: "warning" });
      }
      pushSection(heading, sectionLines);
    }

    // 3. Entry tool_content (deduplicated against terminal_outputs modulo whitespace)
    const contentLines: FormattedDetailLine[] = [];
    for (const chunk of entry?.tool_content ?? []) {
      const rawChunk = extractContentChunkText(chunk);
      const norm = normalizeForDedup(rawChunk);
      if (!norm || seenOutputs.has(norm)) continue;
      seenOutputs.add(norm);
      for (const line of splitCleanLines(rawChunk)) {
        contentLines.push({ text: line, tone: "plain" });
      }
    }
    if (contentLines.length > 0) {
      pushSection(terms.length > 0 ? "Result" : "Output", contentLines);
    }

    // 4. Diffs (real Mjolnir unified `DiffPatch` shape + fallback for old_text/new_text)
    const locations = call?.locations ?? entry?.tool_locations ?? [];
    const fallbackFile = pickStringArg(rawInput, FILE_ARG_KEYS);
    for (let i = 0; i < diffs.length; i++) {
      const diff = diffs[i];
      const locPath = locations[i]?.path ?? locations[0]?.path ?? fallbackFile;
      const diffPath = extractDiffPath(diff, locPath);
      const createdTag = diff.created ? " [new]" : "";
      const stats =
        typeof diff.insertions === "number" || typeof diff.deletions === "number"
          ? ` (+${diff.insertions ?? 0} -${diff.deletions ?? 0})`
          : "";
      const diffLines: FormattedDetailLine[] = [];
      if (typeof diff.text === "string" && diff.text.length > 0) {
        const cleaned = splitCleanLines(diff.text);
        if (cleaned.length > 1 && cleaned[cleaned.length - 1] === "") cleaned.pop();
        for (const l of cleaned) {
          diffLines.push({ text: l, tone: diffLineTone(l) });
        }
        if (diff.truncated) {
          diffLines.push({
            text: "… (diff truncated by daemon; counts above cover the full edit)",
            tone: "warning",
          });
        }
      } else {
        if (typeof diff.old_text === "string" && diff.old_text.length > 0) {
          for (const l of splitCleanLines(diff.old_text)) {
            diffLines.push({ text: `- ${l}`, tone: "error" });
          }
        }
        if (typeof diff.new_text === "string" && diff.new_text.length > 0) {
          for (const l of splitCleanLines(diff.new_text)) {
            diffLines.push({ text: `+ ${l}`, tone: "success" });
          }
        }
      }
      if (diffLines.length > 0) {
        pushSection(`Diff · ${diffPath}${createdTag}${stats}`, diffLines);
      }
    }

    // 5. Fallback to call.rawOutput / raw_output when no terminal or tool_content existed
    if (terms.length === 0 && contentLines.length === 0) {
      const rawOutput = call?.rawOutput ?? call?.raw_output;
      if (rawOutput !== undefined && rawOutput !== null) {
        const outLines = formatJsonLines(rawOutput);
        if (outLines.length > 0) {
          pushSection(
            "Output",
            outLines.map((text) => ({ text, tone: "plain" })),
          );
        }
      }
    }

    if (allLines.length === 0) {
      allLines.push({ text: "(no arguments or output recorded for this tool call)", tone: "dim" });
    }
  } else {
    // No stableId / no detail available — show any cleaned fallback lines we already have.
    const fb = (tool.fallbackLines ?? []).map((l) => cleanLine(l)).filter((l) => l.length > 0);
    if (fb.length > 0) {
      pushSection(
        "Summary",
        fb.map((text) => ({ text, tone: "plain" })),
      );
      allLines.push({ text: "", tone: "plain" });
      allLines.push({
        text: `Full output is loading or not linked; run: ${transcriptHintCommand(opts.sessionId, tool.position)}`,
        tone: "dim",
      });
    } else {
      allLines.push({ text: "(no output available)", tone: "dim" });
    }
  }

  // Enforce line and byte caps.
  const kept: FormattedDetailLine[] = [];
  let keptBytes = 0;
  let truncated = false;
  let cutIndex = allLines.length;

  for (let i = 0; i < allLines.length; i++) {
    const line = allLines[i];
    const lineBytes = Buffer.byteLength(line.text, "utf8") + 1;
    if (kept.length >= maxLines || (kept.length > 0 && keptBytes + lineBytes > maxBytes)) {
      truncated = true;
      cutIndex = i;
      break;
    }
    kept.push(line);
    keptBytes += lineBytes;
  }

  let omittedLines = 0;
  let omittedBytes = 0;
  if (truncated) {
    omittedLines = allLines.length - cutIndex;
    for (let i = cutIndex; i < allLines.length; i++) {
      omittedBytes += Buffer.byteLength(allLines[i].text, "utf8") + 1;
    }
    const hint = transcriptHintCommand(opts.sessionId, tool.position);
    kept.push(
      { text: "", tone: "plain" },
      {
        text: `… output capped: ${omittedLines} more ${omittedLines === 1 ? "line" : "lines"} (${formatByteSize(omittedBytes)}) omitted`,
        tone: "warning",
      },
      { text: `  see full output: ${hint}`, tone: "dim" },
    );
  }

  const plainParts = [`${statusGlyph} ${title}`, subtitle, "", ...kept.map((l) => l.text)];
  const plainText = plainParts.join("\n");

  return {
    title,
    subtitle,
    statusGlyph,
    statusTone,
    lines: kept,
    plainText,
    truncated,
    omittedLines,
    omittedBytes,
  };
}

// ---------------------------------------------------------------------------
// Full-screen scrollable detail overlay renderer
// ---------------------------------------------------------------------------

const GRAPHEME_SEG = new Intl.Segmenter("en", { granularity: "grapheme" });

/**
 * Wrap a single cleaned plain-text line to fit within `width` display columns
 * without splitting grapheme clusters or overflowing wide CJK/emoji characters.
 */
export function wrapCleanLine(
  line: string,
  width: number,
  measure: MeasureFn = displayWidth,
): string[] {
  const limit = Math.max(4, Math.trunc(width));
  if (!line || measure(line) <= limit) return [line];
  const out: string[] = [];
  let cur = "";
  let curW = 0;
  for (const { segment } of GRAPHEME_SEG.segment(line)) {
    const w = measure(segment);
    if (cur.length > 0 && curW + w > limit) {
      out.push(cur);
      cur = segment;
      curW = w;
    } else {
      cur += segment;
      curW += w;
    }
  }
  if (cur.length > 0 || out.length === 0) out.push(cur);
  return out;
}

export interface DetailOverlayRenderResult {
  lines: string[];
  maxScroll: number;
  clampedScroll: number;
  /** Clickable `[× close]` region on row 0 (0-based columns). */
  closeHit: { screenY: number; startX: number; endX: number };
}

/**
 * Render the full-screen scrollable tool detail reader pane (`rows` tall by
 * `width` wide) inside `showThread`.
 */
export function renderToolDetailOverlay(
  formatted: FormattedToolDetail,
  opts: {
    width: number;
    rows: number;
    scroll: number;
    theme?: HeaderTheme;
    measure?: MeasureFn;
    truncate?: TruncateFn;
    flash?: { text: string; tone: "accent" | "warning" | "error" };
    toolPosition?: { index: number; total: number };
  },
): DetailOverlayRenderResult {
  const width = Math.max(20, Math.trunc(opts.width));
  const rows = Math.max(6, Math.trunc(opts.rows));
  const theme = opts.theme ?? PLAIN_THEME;
  const measure = opts.measure ?? displayWidth;
  const truncate = opts.truncate ?? truncatePlain;

  // Row 0: header with right-aligned clickable `[× close]`
  const closeLabel = "[× close]";
  const closeW = measure(closeLabel);
  const posTag =
    opts.toolPosition && opts.toolPosition.total > 1
      ? ` (${opts.toolPosition.index + 1}/${opts.toolPosition.total})`
      : "";
  const leftRaw = `${formatted.statusGlyph} ${formatted.title}${posTag} · ${formatted.subtitle}`;
  const leftBudget = Math.max(6, width - closeW - 2);
  const leftFitted = measure(leftRaw) > leftBudget ? truncate(leftRaw, leftBudget) : leftRaw;
  const leftW = measure(leftFitted);
  const gap = Math.max(1, width - leftW - closeW);
  const glyphLen = formatted.statusGlyph.length;
  const styledLeft =
    theme.fg(formatted.statusTone, leftFitted.slice(0, glyphLen)) +
    theme.fg("accent", leftFitted.slice(glyphLen));
  const headerLine = styledLeft + " ".repeat(gap) + theme.fg("dim", closeLabel);
  const closeHit = { screenY: 0, startX: leftW + gap, endX: leftW + gap + closeW };

  const rule = theme.fg("dim", "─".repeat(width));

  // Wrap every formatted body line to `width` display columns.
  const wrapped: string[] = [];
  for (const item of formatted.lines) {
    const parts = wrapCleanLine(item.text, width, measure);
    for (const part of parts) {
      wrapped.push(item.tone === "plain" ? part : theme.fg(item.tone, part));
    }
  }

  // Layout: header (1) + top rule (1) + body (room) + bottom rule (1) + footer (1) = rows
  const room = Math.max(1, rows - 4);
  const maxScroll = Math.max(0, wrapped.length - room);
  const clampedScroll = Math.max(0, Math.min(maxScroll, Math.trunc(opts.scroll)));
  const visible = wrapped.slice(clampedScroll, clampedScroll + room);
  while (visible.length < room) visible.push("");

  const rangeTag =
    wrapped.length > room
      ? `[${clampedScroll + 1}-${Math.min(wrapped.length, clampedScroll + room)}/${wrapped.length}]`
      : "";
  let footer: string;
  if (opts.flash) {
    footer = theme.fg(opts.flash.tone, cleanLine(opts.flash.text));
  } else {
    const hints = "esc/q/enter close · ↑↓/pgup/pgdn/wheel scroll · c copy · tab/shift+tab tools";
    if (rangeTag) {
      const rangeW = measure(rangeTag);
      const hintBudget = Math.max(6, width - rangeW - 2);
      const hintFitted = measure(hints) > hintBudget ? truncate(hints, hintBudget) : hints;
      const footerGap = Math.max(1, width - measure(hintFitted) - rangeW);
      footer = theme.fg("dim", hintFitted) + " ".repeat(footerGap) + theme.fg("dim", rangeTag);
    } else {
      footer = theme.fg("dim", hints);
    }
  }

  const fit = (line: string): string => {
    const cut = measure(line) > width ? truncate(line, width) : line;
    const pad = Math.max(0, width - measure(cut));
    return cut + " ".repeat(pad);
  };

  return {
    lines: [headerLine, rule, ...visible, rule, footer].map(fit).slice(0, rows),
    maxScroll,
    clampedScroll,
    closeHit,
  };
}
