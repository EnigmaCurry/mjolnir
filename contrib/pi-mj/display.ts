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

/**
 * A row of the daemon's feed or `/viewer/sessions` as pi-mj keeps it: its
 * human-readable text fields cleaned of terminal controls, everything else
 * (including ids) as it came.
 */
export function cleanRow<
  R extends {
    title: string;
    activity?: string;
    subagent_task_name?: string;
    given_title?: string;
    project_label?: string;
    display_location?: string;
    storage_problem?: string;
    question_message?: string;
    launch_error?: string;
    preview?: string[];
  },
>(row: R): R {
  const title = cleanName(row.title ?? "");
  const activity = row.activity === undefined ? undefined : cleanName(row.activity);
  const subagentTaskName = row.subagent_task_name === undefined ? undefined : cleanName(row.subagent_task_name);
  const givenTitle = row.given_title === undefined ? undefined : cleanName(row.given_title);
  const projectLabel = row.project_label === undefined ? undefined : cleanName(row.project_label);
  const displayLocation = row.display_location === undefined ? undefined : cleanName(row.display_location);
  const storageProblem = row.storage_problem === undefined ? undefined : cleanName(row.storage_problem);
  const questionMessage = row.question_message === undefined ? undefined : cleanName(row.question_message);
  const launchError = row.launch_error === undefined ? undefined : cleanMessage(row.launch_error);
  let preview = row.preview;
  if (Array.isArray(row.preview)) {
    let previewChanged = false;
    const cleanedPreview = row.preview.map((line) => {
      const next = cleanName(line);
      if (next !== line) previewChanged = true;
      return next;
    });
    if (previewChanged) preview = cleanedPreview;
  }
  if (
    title === row.title &&
    activity === row.activity &&
    subagentTaskName === row.subagent_task_name &&
    givenTitle === row.given_title &&
    projectLabel === row.project_label &&
    displayLocation === row.display_location &&
    storageProblem === row.storage_problem &&
    questionMessage === row.question_message &&
    launchError === row.launch_error &&
    preview === row.preview
  ) {
    return row;
  }
  return {
    ...row,
    title,
    ...(row.activity === undefined ? {} : { activity }),
    ...(row.subagent_task_name === undefined ? {} : { subagent_task_name: subagentTaskName }),
    ...(row.given_title === undefined ? {} : { given_title: givenTitle }),
    ...(row.project_label === undefined ? {} : { project_label: projectLabel }),
    ...(row.display_location === undefined ? {} : { display_location: displayLocation }),
    ...(row.storage_problem === undefined ? {} : { storage_problem: storageProblem }),
    ...(row.question_message === undefined ? {} : { question_message: questionMessage }),
    ...(row.launch_error === undefined ? {} : { launch_error: launchError }),
    ...(row.preview === undefined ? {} : { preview }),
  };
}

/** A session's settings ("model", "effort", ...) as shown: keys and values cleaned. */
export function cleanSettings(options: { key: string; current?: string }[]): Map<string, string> {
  return new Map(options.flatMap((o) => (o.current ? [[cleanName(o.key), cleanName(o.current)] as const] : [])));
}

/** An officer from `agent-face away`: what is shown cleaned; `name`, the key the ship knows them by, kept. */
export function cleanOfficer<O extends { title: string; place?: string; machine?: string; task?: string }>(o: O): O {
  return {
    ...o,
    title: cleanName(o.title),
    place: o.place === undefined ? undefined : cleanName(o.place) || undefined,
    machine: o.machine === undefined ? undefined : cleanName(o.machine) || undefined,
    ...(o.task === undefined ? {} : { task: cleanName(o.task) || undefined }),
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

// ---- a streamed command's output ---------------------------------------------

/**
 * Cleans a command's output as it streams in, chunk by chunk, so that a
 * sequence or a CRLF split between two chunks is treated as it is whole.
 * A small state machine of the terminal's own (ECMA-48: ground, ESC, CSI,
 * and the control strings OSC/DCS/SOS/PM/APC) that keeps printable text,
 * TAB and newline and drops everything else: every escape sequence, colour
 * included (pi strips colour from this output anyway), C0, C1, DEL, bidi
 * controls and CR (pi drops CR too, so a progress bar's updates run
 * together as before). Nothing is held back: a sequence still open at the
 * end of a chunk is remembered as a state, not as text, so no buffer grows.
 *
 * A control string that is never terminated must not hide the rest of the
 * command's output: it ends at a newline, after STRING_MAX characters, or
 * at CAN/SUB (which abort any sequence, ECMA-48 §8.3.6, §8.3.148), and what
 * it swallowed is shown as one "[…]", so nothing is lost silently. What
 * follows is cleaned from ground like any other text: no part of it can
 * form a sequence.
 */
export function createStreamCleaner(): (chunk: string) => string {
  type State = "ground" | "esc" | "csi" | "string" | "stringEsc";
  let state: State = "ground";
  /** Characters swallowed by the open control string. */
  let swallowed = 0;
  const BIDI = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
  const CAN = 0x18;
  const SUB = 0x1a;
  return (chunk: string): string => {
    let out = "";
    /** An open string cut short: back to ground, its payload shown as one marker. */
    const abandon = () => {
      state = "ground";
      swallowed = 0;
      out += TRUNCATED;
    };
    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk[i];
      const c = ch.charCodeAt(0);
      if (state !== "ground" && (c === CAN || c === SUB)) {
        // CAN and SUB abort whatever sequence is open (and are not shown).
        if (state === "string" || state === "stringEsc") abandon();
        else state = "ground";
        continue;
      }
      switch (state) {
        case "esc":
          if (ch === "[") state = "csi";
          else if (ch === "]" || ch === "P" || ch === "X" || ch === "^" || ch === "_") {
            state = "string";
            swallowed = 0;
          } else if (c >= 0x20 && c <= 0x2f) state = "esc"; // intermediates: wait for the final byte
          else if (c >= 0x30 && c <= 0x7e) state = "ground"; // the final byte ends it
          else if (c === 0x1b) state = "esc";
          else {
            state = "ground";
            i--; // a control inside an escape: taken as itself, in ground
          }
          continue;
        case "csi":
          if (c >= 0x20 && c <= 0x3f) continue; // parameters and intermediates
          if (c >= 0x40 && c <= 0x7e) {
            state = "ground";
            continue;
          }
          state = "ground";
          i--;
          continue;
        case "string":
        case "stringEsc":
          if (state === "stringEsc") {
            if (ch === "\\") {
              state = "ground";
              continue;
            }
            // An ESC that is not ST ends the string and starts a sequence of its own.
            state = "esc";
            i--;
            continue;
          }
          if (c === 0x07 || c === 0x9c) {
            state = "ground";
            continue;
          }
          if (c === 0x1b) {
            state = "stringEsc";
            continue;
          }
          if (ch === "\n") {
            abandon();
            i--; // the newline itself is output
            continue;
          }
          if (++swallowed > STRING_MAX) {
            abandon();
            i--; // this character and the rest are text again, cleaned from ground
          }
          continue;
        default:
          break;
      }
      if (c === 0x1b) state = "esc";
      else if (c === 0x9b) state = "csi";
      else if (c === 0x9d || c === 0x90 || c === 0x98 || c === 0x9e || c === 0x9f) {
        state = "string";
        swallowed = 0;
      } else if (ch === "\n" || ch === "\t") out += ch;
      else if (c < 0x20 || (c >= 0x7f && c <= 0x9f) || BIDI.test(ch)) continue;
      else out += ch;
    }
    return out;
  };
}

/**
 * The longest control string the stream cleaner waits on for its end: pi's
 * own bound for an unfinished sequence in a command's output
 * (MAX_PENDING_ANSI_LENGTH, 256, in pi 1.9.0's executeBash). A real title or
 * hyperlink is shorter; an OSC 52 payload longer than this is cut and shown
 * as "[…]" (its remainder is printable base64, shown as text).
 */
const STRING_MAX = 256;
/** What an abandoned control string leaves in the output, once. */
const TRUNCATED = "[…]";
