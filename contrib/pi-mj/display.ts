// Text from the daemon, the `mj` CLI and agent-face that pi-mj puts on the
// terminal: session titles (the user's, or a titler model's), workspace
// names, model and setting names, officers, and error messages. None of it
// is ours, so none of it may carry a control sequence to the terminal (an
// OSC 52 that writes the clipboard, an OSC 8 link, a CSI that moves the
// cursor or clears the screen, a bare CR that overwrites the line).
//
// Two boundaries, so that no single call site has to remember:
//
//   - what is kept (a row of the feed, a workspace name, a session's
//     settings, an officer) is cleaned once, as it comes in, by the helpers
//     here, so every place that shows it shows the clean copy;
//   - what is said once (a notification, a note in pi's chat, the status
//     line, a session's problem, an error line) is cleaned as it goes out,
//     by `cleanMessage` or `cleanLine`.
//
// Ids (session, workspace, profile, target) are not touched: they go back
// to the daemon as they came, and the daemon's own configuration names them.

import { sanitizeTerminalLine, sanitizeTerminalText, stripTerminalStrings } from "./elicitation.ts";

/** Text for a multi-line message (a notification, a problem): newlines and tabs kept, every control sequence gone. */
export function cleanMessage(text: string): string {
  return sanitizeTerminalText(String(text ?? ""), { preserveNewlines: true });
}

/**
 * Text for one line that keeps its own indent (a note line, the status
 * line, the map's message): newlines and tabs become spaces, every control
 * sequence gone, nothing trimmed.
 */
export function cleanLine(text: string): string {
  return sanitizeTerminalText(String(text ?? ""), { preserveNewlines: false });
}

/** A short name (a title, a workspace, a model, an officer's place): one trimmed line. */
export function cleanName(text: string): string {
  return sanitizeTerminalLine(String(text ?? ""));
}

/** A row of the daemon's feed as pi-mj keeps it: its title and activity cleaned, everything else as it came. */
export function cleanRow<R extends { title: string; activity?: string }>(row: R): R {
  const title = cleanName(row.title ?? "");
  const activity = row.activity === undefined ? undefined : cleanName(row.activity);
  if (title === row.title && activity === row.activity) return row;
  return { ...row, title, ...(row.activity === undefined ? {} : { activity }) };
}

/** A session's settings ("model", "effort", ...) as shown: keys and values cleaned. */
export function cleanSettings(options: { key: string; current?: string }[]): Map<string, string> {
  return new Map(options.flatMap((o) => (o.current ? [[cleanName(o.key), cleanName(o.current)] as const] : [])));
}

/** An officer from `agent-face away`: what is shown cleaned; `name`, the key the ship knows them by, kept. */
export function cleanOfficer<O extends { title: string; place?: string; machine?: string }>(o: O): O {
  return {
    ...o,
    title: cleanName(o.title),
    place: o.place === undefined ? undefined : cleanName(o.place) || undefined,
    machine: o.machine === undefined ? undefined : cleanName(o.machine) || undefined,
  };
}

// ---- conversation entries: colour kept, nothing else -----------------------

/**
 * The longest SGR parameter string kept. Real colour codes are short: a
 * 24-bit foreground and background with bold and underline style is
 * `1;4:3;38;2;255;255;255;48;2;255;255;255` (39 characters); 64 leaves room
 * and refuses a run of digits sent to make the terminal parse at length.
 */
const SGR_PARAMS_MAX = 64;
/** SGR only: ESC [ parameters m, the parameters digits, `;` and `:` (ITU T.416 colour). */
const SGR_SPLIT_RE = new RegExp(`(\\x1b\\[[0-9;:]{0,${SGR_PARAMS_MAX}}m)`);
const SGR_RE = new RegExp(`^\\x1b\\[[0-9;:]{0,${SGR_PARAMS_MAX}}m$`);
/** Resets every style a line's own SGR may have left open. */
export const SGR_RESET = "\x1b[0m";

/**
 * A conversation entry's text (an agent's or a tool's output, a label) with
 * its colours kept and everything else the strict cleaning removes gone:
 * OSC of every kind, DCS/SOS/PM/APC, every CSI but SGR (cursor movement,
 * erase, modes), the C1 CSI, the other ESC sequences, C0 controls but TAB
 * (and newline when `multiline`), C1, DEL and bidi controls. A CR becomes a
 * line break (multiline) or a space. Whoever draws it ends each line with
 * SGR_RESET, so a colour left open does not run on.
 */
export function cleanColored(text: string, opts: { multiline?: boolean } = {}): string {
  const multiline = opts.multiline ?? false;
  // OSC and string sequences first, on the whole text, so that an SGR inside
  // one's payload goes with it.
  const unwrapped = stripTerminalStrings(String(text ?? ""));
  return unwrapped
    .split(SGR_SPLIT_RE)
    .map((part, i) => {
      if (i % 2 === 1 && SGR_RE.test(part)) return part;
      const strict = sanitizeTerminalText(part, { preserveNewlines: true });
      return multiline ? strict : strict.replace(/\n/g, " ");
    })
    .join("");
}

/** A drawn line that may carry an entry's own colour, reset at its end. */
export function endStyled(line: string): string {
  return line.endsWith(SGR_RESET) ? line : line + SGR_RESET;
}
