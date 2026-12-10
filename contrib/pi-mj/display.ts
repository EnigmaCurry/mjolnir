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

import { sanitizeTerminalLine, sanitizeTerminalText } from "./elicitation.ts";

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
