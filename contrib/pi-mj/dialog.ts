// Docked in-thread dialogs for pi-mj's showThread view:
//   - layout budget arithmetic keeping the conversation visible above the dialog
//   - pure state + rendering for select, checklist, confirm, and input dialogs
//   - form context formatting (long messages and long option previews rendered
//     in the scrollable conversation body above the dialog)
//
// Kept free of pi imports so `node --test contrib/pi-mj/dialog.test.ts` can
// exercise all logic directly.

import { cleanLine, cleanMessage } from "./display.ts";

export interface DialogTheme {
  fg(color: string, text: string): string;
  bold?(text: string): string;
}

export interface DialogLayoutBudget {
  /** Minimum conversation rows guaranteed whenever terminal height permits. */
  minConvRows: number;
  /** Maximum rows the docked dialog may occupy. */
  maxDialogRows: number;
  /** Actual rows allocated to the docked dialog. */
  dialogRows: number;
  /** Remaining rows available for the conversation body above the dialog. */
  convRows: number;
}

/**
 * Minimum terminal rows needed to dock a usable dialog inside `showThread`
 * (2 header+rule rows + >=1 conversation row + 1 dialog rule + >=1 dialog row + 1 help row).
 * Below this threshold, callers fall back to hiding the thread overlay and using pi's native dialogs.
 */
export const MIN_DOCK_ROWS = 6;

export const TOO_SMALL_DIALOG_NOTICE = "Window too small to answer — resize taller, or press Esc to cancel";

export interface DockFlowLease {
  readonly owner: string;
  readonly active: boolean;
  release(): void;
}

export interface DockFlowHold {
  readonly isHeld: boolean;
  readonly holder: string | undefined;
  tryAcquire(owner: string): DockFlowLease | null;
  isOwner(lease: DockFlowLease | null | undefined): boolean;
  run<T>(
    owner: string,
    fn: (lease: DockFlowLease) => Promise<T>,
  ): Promise<{ acquired: true; value: T } | { acquired: false; holder: string }>;
  releaseAll(): void;
}

/**
 * Single owner of the docked-dialog flow hold.
 *
 * At most one multi-step dialog flow (a whole question form, a whole decision
 * card including its note input, `/copy pick`, hidden-attention restore, or a
 * resume confirmation) may hold the dock at a time. No cross-flow queue exists:
 * a second caller is refused immediately (or deferred by auto-ask until
 * `onRelease`), and `run()` always releases the lease in `finally` across
 * normal completion, abort, view close, detach, shutdown, and thrown errors.
 */
export function createDockFlowHold(opts: { onRelease?: () => void } = {}): DockFlowHold {
  let current: { owner: string; released: boolean; lease: DockFlowLease } | undefined;

  const tryAcquire = (owner: string): DockFlowLease | null => {
    if (current && !current.released) return null;
    const entry: { owner: string; released: boolean; lease: DockFlowLease } = {
      owner,
      released: false,
      lease: null as unknown as DockFlowLease,
    };
    const lease: DockFlowLease = {
      get owner() {
        return entry.owner;
      },
      get active() {
        return !entry.released && current === entry;
      },
      release() {
        if (entry.released) return;
        entry.released = true;
        if (current === entry) {
          current = undefined;
          opts.onRelease?.();
        }
      },
    };
    entry.lease = lease;
    current = entry;
    return lease;
  };

  return {
    get isHeld() {
      return current !== undefined && !current.released;
    },
    get holder() {
      return current && !current.released ? current.owner : undefined;
    },
    tryAcquire,
    isOwner(lease) {
      return Boolean(lease && current && !current.released && current.lease === lease);
    },
    async run<T>(owner: string, fn: (lease: DockFlowLease) => Promise<T>) {
      const lease = tryAcquire(owner);
      if (!lease) {
        return { acquired: false as const, holder: current?.owner ?? "" };
      }
      try {
        const value = await fn(lease);
        return { acquired: true as const, value };
      } finally {
        lease.release();
      }
    },
    releaseAll() {
      current?.lease.release();
    },
  };
}

/**
 * Render the single plain notice shown in place of a docked dialog when the
 * terminal is resized below `canDockDialog(rows, topRows)`.
 */
export function renderTooSmallDialogLine(opts: {
  width: number;
  theme: DialogTheme;
  truncate: (text: string, width: number) => string;
}): string {
  const width = Math.max(1, Math.trunc(opts.width));
  return opts.truncate(` ${opts.theme.fg("warning", TOO_SMALL_DIALOG_NOTICE)}`, width);
}

/**
 * Assemble a `showThread` frame when a dialog is already docked and the
 * terminal has been resized below `canDockDialog(rows, topRows)`.
 * Always fits within `rows` and always keeps `noticeLine` visible on screen.
 */
export function layoutTooSmallDialogFrame(opts: {
  rows: number;
  headerLines: readonly string[];
  rule: string;
  dialogRule: string;
  noticeLine: string;
  bodyLines: readonly string[];
  scroll: number;
}): { lines: string[]; convRows: number; maxScroll: number; clampedScroll: number } {
  const rows = Math.max(1, Math.trunc(opts.rows));
  if (rows === 1) {
    return { lines: [opts.noticeLine], convRows: 0, maxScroll: opts.bodyLines.length, clampedScroll: 0 };
  }
  if (rows === 2) {
    const head = opts.headerLines[0] ?? opts.dialogRule;
    return { lines: [head, opts.noticeLine], convRows: 0, maxScroll: opts.bodyLines.length, clampedScroll: 0 };
  }
  const topLines = [...opts.headerLines, opts.rule];
  const maxTopRows = Math.max(1, rows - 2);
  const keptTop = topLines.length <= maxTopRows ? topLines : topLines.slice(0, maxTopRows);
  const convRows = Math.max(0, rows - keptTop.length - 2);
  const maxScroll = Math.max(0, opts.bodyLines.length - convRows);
  const clampedScroll = Math.min(Math.max(0, opts.scroll), maxScroll);
  const from = convRows > 0 ? Math.max(0, opts.bodyLines.length - convRows - clampedScroll) : opts.bodyLines.length;
  const shown = convRows > 0 ? opts.bodyLines.slice(from, from + convRows) : [];
  while (shown.length < convRows) shown.unshift("");
  const lines = [...keptTop, ...shown, opts.dialogRule, opts.noticeLine].slice(0, rows);
  return { lines, convRows, maxScroll, clampedScroll };
}

/**
 * Whether a terminal of `rows` height with `topRows` header+rule rows has
 * enough room to dock a dialog with at least 1 conversation row and 1 dialog
 * control row above the help bar.
 */
export function canDockDialog(rows: number, topRows = 2): boolean {
  const safeRows = Math.trunc(rows);
  const safeTop = Math.max(0, Math.trunc(topRows));
  return safeRows >= MIN_DOCK_ROWS && safeRows - safeTop - 2 >= 2;
}

/**
 * Compute how many aboard-subagent header rows may be shown while a docked
 * dialog is open, keeping enough room for both conversation lines and the
 * dialog on short terminals (e.g. 80x24).
 */
export function computeThreadSubagentBudgetForDialog(opts: {
  rows: number;
  maxSubagentCap: number;
}): number {
  const rows = Math.max(0, Math.trunc(opts.rows));
  const cap = Math.max(0, Math.trunc(opts.maxSubagentCap));
  // Reserve 2 rows for primary header + top rule, 2 rows for dialog rule + help,
  // and at least 16 rows for conversation + dialog combined before giving rows
  // to aboard sub-agents.
  const spare = Math.max(0, rows - 20);
  return Math.min(cap, spare);
}

/**
 * Allocate vertical rows inside `showThread` when a docked dialog replaces the
 * bottom editor. Guarantees `topRows + convRows + 1 + dialogRows + 1 <= rows`
 * whenever `rows >= topRows + 2`, keeps conversation lines visible above the
 * dialog when room allows, and lets conversation give way before the dialog's
 * control row on tiny terminals.
 */
export function computeThreadDialogBudget(opts: {
  rows: number;
  topRows: number;
  desiredDialogRows: number;
}): DialogLayoutBudget {
  const rows = Math.max(0, Math.trunc(opts.rows));
  const topRows = Math.max(0, Math.trunc(opts.topRows));
  const desired = Math.max(1, Math.trunc(opts.desiredDialogRows));
  // Bottom chrome: 1 separator rule above the dialog + 1 help/hint line below.
  const inner = Math.max(0, rows - topRows - 2);
  if (inner === 0) {
    return { minConvRows: 0, maxDialogRows: 0, dialogRows: 0, convRows: 0 };
  }
  if (inner === 1) {
    return { minConvRows: 0, maxDialogRows: 1, dialogRows: 1, convRows: 0 };
  }
  let minConvRows: number;
  if (inner >= 18) {
    minConvRows = Math.min(8, Math.floor(inner / 3));
  } else if (inner >= 9) {
    minConvRows = Math.max(3, Math.floor(inner / 3));
  } else {
    minConvRows = Math.max(1, Math.floor(inner / 3));
  }
  minConvRows = Math.min(minConvRows, inner - 1);
  const maxDialogRows = Math.max(1, inner - minConvRows);
  const dialogRows = Math.max(1, Math.min(desired, maxDialogRows));
  const convRows = Math.max(0, inner - dialogRows);
  return { minConvRows, maxDialogRows, dialogRows, convRows };
}

/**
 * Wrap a dialog title (which may contain multiple lines/paragraphs) to `width`
 * and cap it to `maxRows` lines. If capping is needed, collapses blank lines
 * first and then preserves the first line (speaker/heading) and the trailing
 * lines (the active field prompt) with a `…` marker between them.
 */
export function layoutDialogTitle(
  title: string,
  width: number,
  maxRows: number,
  wrap: (text: string, width: number) => string[],
): string[] {
  const safeWidth = Math.max(1, Math.trunc(width));
  const safeMax = Math.max(1, Math.trunc(maxRows));
  const cleaned = cleanMessage(title).trimEnd();
  if (!cleaned) return [];
  const rawLines = cleaned.split("\n");
  const wrapped: string[] = [];
  for (const line of rawLines) {
    if (!line.trim()) {
      if (wrapped.length > 0 && wrapped[wrapped.length - 1] !== "") wrapped.push("");
      continue;
    }
    wrapped.push(...wrap(line, safeWidth));
  }
  while (wrapped.length > 0 && wrapped[wrapped.length - 1] === "") wrapped.pop();
  if (wrapped.length <= safeMax) return wrapped;

  // Compact away internal blank lines first so short terminals keep full text.
  const compact = wrapped.filter((l) => l.length > 0);
  if (compact.length <= safeMax) return compact;
  if (safeMax === 1) return [compact[compact.length - 1]];
  if (safeMax === 2) return [compact[0], compact[compact.length - 1]];
  const tailCount = safeMax - 2;
  return [compact[0], "…", ...compact.slice(-tailCount)];
}

export interface ListViewport {
  start: number;
  end: number;
  above: number;
  below: number;
  scrollable: boolean;
}

/**
 * Compute the visible slice of a selectable list of `totalItems` for a
 * viewport of `maxRows`, keeping `selectedIndex` in view. When the list
 * overflows `maxRows`, reserves 1 row for a scroll summary indicator.
 */
export function computeListViewport(totalItems: number, selectedIndex: number, maxRows: number): ListViewport {
  const total = Math.max(0, Math.trunc(totalItems));
  const cap = Math.max(1, Math.trunc(maxRows));
  if (total === 0) return { start: 0, end: 0, above: 0, below: 0, scrollable: false };
  if (total <= cap) return { start: 0, end: total, above: 0, below: 0, scrollable: false };

  const visibleSlots = Math.max(1, cap - 1);
  const clamped = Math.max(0, Math.min(total - 1, Math.trunc(selectedIndex)));
  let start = Math.max(0, clamped - Math.floor(visibleSlots / 2));
  if (start + visibleSlots > total) start = Math.max(0, total - visibleSlots);
  const end = Math.min(total, start + visibleSlots);
  return {
    start,
    end,
    above: start,
    below: Math.max(0, total - end),
    scrollable: true,
  };
}

function formatScrollIndicator(vp: ListViewport): string {
  const parts: string[] = [];
  if (vp.above > 0) parts.push(`↑ ${vp.above} above`);
  if (vp.below > 0) parts.push(`↓ ${vp.below} below`);
  return `  ${parts.join(" · ")}`;
}

export interface DialogItemHit {
  /** 0-based row offset within the rendered dialog lines. */
  dialogRow: number;
  /** Option/item index in the underlying array. */
  index: number;
}

export interface RenderedListDialog {
  lines: string[];
  help: string;
  itemHits: DialogItemHit[];
  scrollable: boolean;
}

export interface RenderListOptions {
  width: number;
  maxRows: number;
  theme: DialogTheme;
  wrap: (text: string, width: number) => string[];
  truncate: (text: string, width: number) => string;
}

/** Pure state + renderer for a docked single-choice list (`uiSelect`). */
export class SelectDialogModel {
  readonly title: string;
  readonly options: readonly string[];
  selectedIndex = 0;

  constructor(title: string, options: readonly string[]) {
    this.title = cleanMessage(title);
    this.options = options.map(cleanLine);
  }

  /** Move selection by `delta`; wraps on single-step keyboard moves when `wrapAround` is true. */
  move(delta: number, wrapAround = true): boolean {
    const n = this.options.length;
    if (n <= 1) return false;
    const prev = this.selectedIndex;
    if (wrapAround && (delta === 1 || delta === -1)) {
      this.selectedIndex = (prev + delta + n) % n;
    } else {
      this.selectedIndex = Math.max(0, Math.min(n - 1, prev + delta));
    }
    return this.selectedIndex !== prev;
  }

  moveTo(index: number): boolean {
    if (!this.options.length) return false;
    const next = Math.max(0, Math.min(this.options.length - 1, Math.trunc(index)));
    if (next === this.selectedIndex) return false;
    this.selectedIndex = next;
    return true;
  }

  currentOption(): string | undefined {
    return this.options[this.selectedIndex];
  }

  /** Uncapped row count the dialog wants at `width`. */
  desiredRows(width: number, wrap: (text: string, width: number) => string[]): number {
    const innerW = Math.max(1, width - 1);
    const titleLines = layoutDialogTitle(this.title, innerW, 100, wrap);
    return Math.max(1, titleLines.length + this.options.length);
  }

  render(opts: RenderListOptions): RenderedListDialog {
    const width = Math.max(1, Math.trunc(opts.width));
    const maxRows = Math.max(1, Math.trunc(opts.maxRows));
    const innerW = Math.max(1, width - 1);
    const n = this.options.length;
    const minOptionRows = n === 0 ? 0 : Math.min(n, Math.max(1, Math.min(5, maxRows - 1)));
    const maxTitleRows = n === 0 ? maxRows : Math.max(0, maxRows - minOptionRows);
    const titleLines = maxTitleRows > 0 ? layoutDialogTitle(this.title, innerW, maxTitleRows, opts.wrap) : [];
    const optionBudget = Math.max(1, maxRows - titleLines.length);
    const vp = computeListViewport(n, this.selectedIndex, optionBudget);

    const lines: string[] = [];
    const itemHits: DialogItemHit[] = [];
    for (const line of titleLines) {
      if (lines.length >= maxRows) break;
      lines.push(line ? opts.truncate(` ${opts.theme.fg("accent", line)}`, width) : "");
    }
    for (let i = vp.start; i < vp.end; i++) {
      if (lines.length >= maxRows) break;
      const selected = i === this.selectedIndex;
      const prefix = selected ? opts.theme.fg("accent", " → ") : "   ";
      const label = selected ? opts.theme.fg("accent", this.options[i]) : this.options[i];
      itemHits.push({ dialogRow: lines.length, index: i });
      lines.push(opts.truncate(prefix + label, width));
    }
    if (vp.scrollable && lines.length < maxRows) {
      lines.push(opts.truncate(opts.theme.fg("dim", formatScrollIndicator(vp)), width));
    }
    return {
      lines,
      help: "↑↓ navigate · enter select · esc cancel · pgup/pgdn scroll",
      itemHits,
      scrollable: vp.scrollable,
    };
  }
}

/** Pure state + renderer for a docked multi-choice checklist (`checklist`). */
export class ChecklistDialogModel {
  readonly title: string;
  readonly items: readonly string[];
  readonly escapeLabel: string;
  readonly checked: boolean[];
  selectedIndex = 0;

  constructor(title: string, items: readonly string[], escapeLabel = "skip") {
    this.title = cleanMessage(title);
    this.items = items.map(cleanLine);
    this.escapeLabel = cleanLine(escapeLabel) || "skip";
    this.checked = this.items.map(() => false);
  }

  move(delta: number): boolean {
    const n = this.items.length;
    if (n <= 1) return false;
    const next = Math.max(0, Math.min(n - 1, this.selectedIndex + Math.trunc(delta)));
    if (next === this.selectedIndex) return false;
    this.selectedIndex = next;
    return true;
  }

  toggle(index = this.selectedIndex): boolean {
    if (index < 0 || index >= this.items.length) return false;
    this.selectedIndex = index;
    this.checked[index] = !this.checked[index];
    return true;
  }

  desiredRows(width: number, wrap: (text: string, width: number) => string[]): number {
    const innerW = Math.max(1, width - 1);
    const titleLines = layoutDialogTitle(this.title, innerW, 100, wrap);
    return Math.max(1, titleLines.length + this.items.length);
  }

  render(opts: RenderListOptions): RenderedListDialog {
    const width = Math.max(1, Math.trunc(opts.width));
    const maxRows = Math.max(1, Math.trunc(opts.maxRows));
    const innerW = Math.max(1, width - 1);
    const n = this.items.length;
    const minItemRows = n === 0 ? 0 : Math.min(n, Math.max(1, Math.min(5, maxRows - 1)));
    const maxTitleRows = n === 0 ? maxRows : Math.max(0, maxRows - minItemRows);
    const titleLines = maxTitleRows > 0 ? layoutDialogTitle(this.title, innerW, maxTitleRows, opts.wrap) : [];
    const itemBudget = Math.max(1, maxRows - titleLines.length);
    const vp = computeListViewport(n, this.selectedIndex, itemBudget);

    const lines: string[] = [];
    const itemHits: DialogItemHit[] = [];
    for (const line of titleLines) {
      if (lines.length >= maxRows) break;
      lines.push(line ? opts.truncate(` ${opts.theme.fg("accent", line)}`, width) : "");
    }
    for (let i = vp.start; i < vp.end; i++) {
      if (lines.length >= maxRows) break;
      const selected = i === this.selectedIndex;
      const pointer = selected ? opts.theme.fg("accent", " › ") : "   ";
      const box = this.checked[i] ? opts.theme.fg("accent", "[x] ") : "[ ] ";
      itemHits.push({ dialogRow: lines.length, index: i });
      lines.push(opts.truncate(pointer + box + this.items[i], width));
    }
    if (vp.scrollable && lines.length < maxRows) {
      lines.push(opts.truncate(opts.theme.fg("dim", formatScrollIndicator(vp)), width));
    }
    return {
      lines,
      help: `↑↓ move · space toggle · enter accept · esc ${this.escapeLabel} · pgup/pgdn scroll`,
      itemHits,
      scrollable: vp.scrollable,
    };
  }
}

export interface ConfirmChoiceHit {
  dialogRow: number;
  startX: number;
  endX: number;
  value: boolean;
}

export interface RenderedConfirmDialog {
  lines: string[];
  help: string;
  choiceHits: ConfirmChoiceHit[];
}

/** Pure state + renderer for a docked yes/no confirmation (`uiConfirm`). */
export class ConfirmDialogModel {
  readonly title: string;
  readonly message: string;
  selected = true;

  constructor(title: string, message: string, defaultValue = true) {
    this.title = cleanMessage(title);
    this.message = cleanMessage(message);
    this.selected = defaultValue;
  }

  toggle(): void {
    this.selected = !this.selected;
  }

  setSelected(value: boolean): boolean {
    if (this.selected === value) return false;
    this.selected = value;
    return true;
  }

  desiredRows(width: number, wrap: (text: string, width: number) => string[]): number {
    const innerW = Math.max(1, width - 1);
    const combined = this.message ? `${this.title}\n${this.message}` : this.title;
    const textLines = layoutDialogTitle(combined, innerW, 100, wrap);
    return Math.max(2, textLines.length + 1);
  }

  render(opts: RenderListOptions): RenderedConfirmDialog {
    const width = Math.max(1, Math.trunc(opts.width));
    const maxRows = Math.max(1, Math.trunc(opts.maxRows));
    const innerW = Math.max(1, width - 1);
    const maxTextRows = Math.max(0, maxRows - 1);
    const titleBudget = maxTextRows > 0 ? Math.max(1, maxTextRows - (this.message && maxTextRows > 1 ? 1 : 0)) : 0;
    const titleLines = titleBudget > 0 ? layoutDialogTitle(this.title, innerW, titleBudget, opts.wrap) : [];
    const remainingTextRows = Math.max(0, maxTextRows - titleLines.length);
    const messageLines =
      this.message && remainingTextRows > 0 ? layoutDialogTitle(this.message, innerW, remainingTextRows, opts.wrap) : [];

    const lines: string[] = [];
    for (const line of titleLines) {
      lines.push(line ? opts.truncate(` ${opts.theme.fg("accent", line)}`, width) : "");
    }
    for (const line of messageLines) {
      lines.push(line ? opts.truncate(` ${line}`, width) : "");
    }
    const dialogRow = lines.length;
    const yesPlain = this.selected ? "→ [Yes]" : "  [Yes]";
    const noPlain = !this.selected ? "→ [No]" : "  [No]";
    const gap = "   ";
    const yesStyled = this.selected ? opts.theme.fg("accent", yesPlain) : opts.theme.fg("dim", yesPlain);
    const noStyled = !this.selected ? opts.theme.fg("accent", noPlain) : opts.theme.fg("dim", noPlain);
    lines.push(opts.truncate(` ${yesStyled}${gap}${noStyled}`, width));

    const yesStart = 1;
    const yesEnd = yesStart + yesPlain.length;
    const noStart = yesEnd + gap.length;
    const noEnd = noStart + noPlain.length;
    const choiceHits = [
      { dialogRow, startX: Math.min(yesStart, width), endX: Math.min(yesEnd, width), value: true },
      { dialogRow, startX: Math.min(noStart, width), endX: Math.min(noEnd, width), value: false },
    ].filter((h) => h.startX < h.endX);
    return {
      lines,
      help: "←→/↑↓ choose · enter confirm · y/n · esc cancel · pgup/pgdn scroll",
      choiceHits,
    };
  }
}

export interface RenderedInputDialogLayout {
  titleLines: string[];
  help: string;
}

/**
 * Compute title lines and help hint for a docked single-line text input dialog.
 * Reserves 1 row for the `Input` component itself (so at `maxRows=1`, `titleLines` is empty).
 */
export function layoutInputDialog(opts: {
  title: string;
  placeholder?: string;
  width: number;
  maxRows: number;
  theme: DialogTheme;
  wrap: (text: string, width: number) => string[];
  truncate: (text: string, width: number) => string;
}): RenderedInputDialogLayout {
  const width = Math.max(1, Math.trunc(opts.width));
  const maxRows = Math.max(1, Math.trunc(opts.maxRows));
  const innerW = Math.max(1, width - 1);
  const titleMax = Math.max(0, maxRows - 1);
  const rawTitle = titleMax > 0 ? layoutDialogTitle(opts.title, innerW, titleMax, opts.wrap) : [];
  const titleLines = rawTitle.map((line) => (line ? opts.truncate(` ${opts.theme.fg("accent", line)}`, width) : ""));
  const placeholder = opts.placeholder ? cleanLine(opts.placeholder) : "";
  const help = placeholder
    ? `${placeholder} · enter submit · esc cancel · pgup/pgdn scroll`
    : "enter submit · esc cancel · pgup/pgdn scroll";
  return { titleLines, help };
}

export interface FormContextBlock {
  heading: string;
  text: string;
}

/**
 * Format long form messages or long option previews as sanitized, wrapped
 * lines to display at the bottom of `showThread`'s scrollable conversation
 * body while the form is open.
 */
export function formatFormContextLines(
  blocks: readonly FormContextBlock[],
  opts: {
    width: number;
    theme: DialogTheme;
    wrap: (text: string, width: number) => string[];
  },
): string[] {
  if (!blocks.length) return [];
  const width = Math.max(1, Math.trunc(opts.width));
  const out: string[] = [];
  for (const block of blocks) {
    const heading = cleanLine(block.heading);
    const body = cleanMessage(block.text).trimEnd();
    if (!heading && !body) continue;
    if (heading) {
      out.push(...opts.wrap(`? ${heading}`, width).map((l) => opts.theme.fg("accent", l)));
    }
    if (body) {
      for (const rawLine of body.split("\n")) {
        if (!rawLine) {
          out.push("");
          continue;
        }
        out.push(...opts.wrap(rawLine, Math.max(1, width - 2)).map((l) => `  ${l}`));
      }
    }
    out.push("");
  }
  return out;
}
