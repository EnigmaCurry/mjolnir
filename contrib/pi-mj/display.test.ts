// node --test contrib/pi-mj/display.test.ts (node 23.6 or later: it runs TypeScript itself)
//
// What pi-mj puts on the terminal from the daemon, the CLI and agent-face
// (titles, workspace names, settings, officers, error text) carries no
// control sequence. The first tests drive hostile text through display.ts the
// way mj.ts uses it; the last reads mj.ts and checks that each place it hands
// such text to the terminal goes through those helpers.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { cleanColored, cleanLine, cleanMessage, cleanName, cleanOfficer, cleanRow, cleanSettings, endStyled, SGR_RESET } from "./display.ts";

const ESC = "\x1b";
const BEL = "\x07";
const ST = `${ESC}\\`;
// One of everything a terminal acts on.
const HOSTILE = [
  `${ESC}]52;c;cHduZWQ=${BEL}`, // OSC 52: write the clipboard (BEL-terminated)
  `${ESC}]52;p;ZXZpbA==${ST}`, // OSC 52 (ST-terminated)
  `${ESC}]8;;https://evil.example/${ST}click${ESC}]8;;${ST}`, // OSC 8 hyperlink
  `${ESC}]0;window title${BEL}`, // OSC 0: the window's title
  `${ESC}[2J${ESC}[H`, // CSI: clear the screen, home
  `${ESC}[31;1m`, // SGR
  `${ESC}P1$qm${ST}`, // DCS
  `${ESC}_apc${ST}`, // APC
  `${ESC}7${ESC}8`, // save/restore cursor
  "\x9b2J", // C1 CSI
  "\x9d0;c1 title\x9c", // C1 OSC
  "\r", // CR: overwrite the line
  BEL,
  "\b\x00\x0b\x0c\x1a\x7f\x85",
  "‮⁦", // bidi override, isolate
].join("");

/** Anything a terminal would act on: C0 (but newline and tab), DEL, C1, ESC, bidi controls. */
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f؜‎‏‪-‮⁦-⁩]/;
const CONTROL_ONE_LINE = /[\x00-\x1f\x7f-\x9f؜‎‏‪-‮⁦-⁩]/;

function printable(text: string, oneLine = true): void {
  assert.doesNotMatch(text, oneLine ? CONTROL_ONE_LINE : CONTROL, JSON.stringify(text));
  // Sequence payloads go with their sequence, not left behind as text.
  for (const payload of ["cHduZWQ=", "ZXZpbA==", "evil.example", "window title", "c1 title", "1$qm", "apc"]) {
    assert.ok(!text.includes(payload), `${payload} left in ${JSON.stringify(text)}`);
  }
}

const hostileTitle = `fix ${HOSTILE}the login${HOSTILE}`;
const hostileWorkspace = `agent${HOSTILE}-face`;
const hostileError = `mj: refused:${HOSTILE} the target ${HOSTILE}is gone\nsecond line${HOSTILE}\tend`;

test("a feed row's title and activity are kept clean, its ids as they came", () => {
  const raw = {
    id: "0123456789abcdef",
    title: hostileTitle,
    activity: `running ${HOSTILE}cargo`,
    workspace_id: "ws-1",
    profile_id: "claude",
    target_id: "localhost",
  };
  const row = cleanRow(raw);
  assert.equal(row.title, "fix click the loginclick");
  assert.equal(row.activity, "running click cargo");
  printable(row.title);
  printable(row.activity!);
  assert.equal(row.id, raw.id);
  assert.equal(row.workspace_id, raw.workspace_id);
  assert.equal(raw.title, hostileTitle, "the frame itself is not changed");
  // A clean row is kept as it is (no copy for every frame).
  const tidy = { id: "x", title: "plain title" };
  assert.equal(cleanRow(tidy), tidy);
  // (No activity stays no activity.)
  assert.ok(!("activity" in cleanRow({ id: "y", title: `a${ESC}[1mb` })));
});

test("workspace names, settings and officers are kept clean", () => {
  const ws = cleanName(hostileWorkspace);
  assert.equal(ws, "agentclick -face");
  printable(ws);

  const settings = cleanSettings([
    { key: "model", current: `claude-${HOSTILE}opus` },
    { key: "effort", current: `high${ESC}[0m` },
    { key: "fast" }, // no current value: left out
  ]);
  assert.deepEqual([...settings], [["model", "claude-click opus"], ["effort", "high"]]);
  for (const v of settings.values()) printable(v);

  const officer = cleanOfficer({ title: `Lt. ${HOSTILE}Hale`, name: "hale", place: `Bridge${HOSTILE}`, machine: `${ESC}]0;x${BEL}` });
  assert.equal(officer.title, "Lt. click Hale");
  assert.equal(officer.place, "Bridgeclick");
  assert.equal(officer.machine, undefined, "nothing printable left: no machine");
  assert.equal(officer.name, "hale");
});

test("error text: a notification keeps its lines, a line keeps its indent, neither keeps a control", () => {
  const message = cleanMessage(hostileError);
  printable(message, false);
  // (The hostile text's own CR becomes a line break: it can no longer overwrite one.)
  assert.equal(message.replace(/\n/g, "|"), "mj: refused:click| the target click|is gone|second lineclick|\tend");

  const line = cleanLine(`    ${hostileError}`);
  printable(line);
  assert.ok(line.startsWith("    mj: refused:"), "the indent stays");

  // A CRLF from a CLI's stderr ends the line; a lone CR cannot overwrite it.
  assert.equal(cleanMessage("one\r\ntwo\rthree"), "one\ntwo\nthree");
  assert.equal(cleanLine("one\r\ntwo"), "one two");
});

test("the lines pi-mj composes from them are printable (status, footer, map, notes, notification)", () => {
  const row = cleanRow({ id: "0123456789abcdef", title: hostileTitle, activity: `doing ${HOSTILE}` });
  const ws = cleanName(hostileWorkspace);
  const model = cleanSettings([{ key: "model", current: `m${HOSTILE}` }]).get("model");
  const officer = cleanOfficer({ title: `Lt. ${HOSTILE}`, place: `p${HOSTILE}` });
  const short = row.id.slice(0, 8);
  // As refresh() builds the status line, and setStatus is handed cleanLine of it.
  printable(cleanLine(`mj → ${row.title} [working] · 1 failed`));
  printable(cleanLine(`mj: reconnecting (${cleanName(hostileError)})`));
  // As the footer and the map draw a session.
  printable(`mj → ${ws} on localhost → ${short} ${row.title} → working · ${row.activity}`);
  printable(["claude", model].join(" · "));
  printable(`◆ ${officer.title} · ${short} ${row.title} → idle · ${officer.place}`);
  // As note() keeps its lines (mj ls, a refused move, a failed restart).
  for (const l of [`  ${short} idle       ${row.title}  (claude@localhost)`, ...`restart failed:\n${hostileError}`.split("\n")].map(cleanLine)) {
    printable(l);
  }
  // As notify() shows a notification (several lines: suspend blockers).
  printable(cleanMessage([`"${row.title}" cannot be suspended yet:`, `  untracked: src/${HOSTILE}x.rs`].join("\n")), false);
  // A session's problem, as the widget and the session's view draw it.
  printable(cleanLine(`resume failed: ${hostileError}`));
});

test("mj.ts hands daemon, CLI and agent-face text to the terminal only through display.ts", () => {
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "mj.ts"), "utf8");
  const count = (re: RegExp) => (src.match(re) ?? []).length;

  // Notifications: one call of pi's notify, in notify(), which cleans.
  assert.equal(count(/\.ui\.notify\(/g), 1);
  assert.match(src, /ctx\.ui\.notify\(cleanMessage\(message\), type\)/);
  assert.ok(count(/\bnotify\((?:ctx|ui),/g) > 50, "the console's notifications go through notify()");

  // Feed rows and workspace names are cleaned as they are kept.
  const sets = src.match(/\bsessions\.set\([^)]*\)/g) ?? [];
  assert.ok(sets.length >= 2);
  for (const s of sets) assert.match(s, /sessions\.set\(\w+(?:\.id)?, clean\)/, s);
  // Workspace names are kept REAL (they go back to the daemon and to `mj new --workspace`) and cleaned where shown.
  for (const s of src.match(/\bworkspaces\.set\([^;]*;/g) ?? []) assert.match(s, /workspaces\.set\(w\.id, w\.name\)/, s);
  assert.match(src, /const workspaceLabel = \(id: string\) => cleanName\(workspaces\.get\(id\)/);
  // Every other read of a real name: list() (into note(), which cleans), a sort key, a comparison, the map's lines (drawn cleaned).
  assert.equal(count(/workspaces\.get\(/g), 5, "a new read of a workspace's real name: show it through workspaceLabel or cleanName");
  assert.match(src, /theme\.fg\("accent", cleanName\(l\.workspace \?\? ""\)\)/);
  assert.match(src, /`workspace \$\{cleanName\(current\.workspace \?\? ""\)\}`/);
  assert.equal(count(/--workspace "\$\{/g), 0, "the real name goes to mj as an argument, never quoted into text");
  assert.match(src, /return create\(ctx, "", chosen\.folder, chosen\.workspace\)/);
  assert.match(src, /const values = cleanSettings\(session\.config_options\)/);
  assert.match(src, /next\.set\(o\.session, cleanOfficer\(/);

  // The status line, the session's problem, history errors, the map's lines.
  assert.equal(count(/setStatus\("mj", /g), 1);
  assert.match(src, /setStatus\("mj", cleanLine\(status\)\)/);
  assert.equal(count(/wrapIndented\(a\.problem/g), 0, "a.problem is drawn only through cleanLine");
  assert.equal(count(/wrapIndented\(cleanLine\(a\.problem\)/g), 2);
  assert.match(src, /historyError: a\.historyError === undefined \? undefined : cleanLine\(a\.historyError\)/);
  assert.match(src, /link = `reconnecting \(\$\{cleanName\(\(e as Error\)\.message\)\}\)`/);
  assert.match(src, /theme\.fg\("warning", cleanLine\(message\)\)/);
  assert.match(src, /theme\.fg\("dim", cleanLine\(shownPreview\.note\)\)/);

  // Notes: pi.appendEntry("mj-note") only from note(), which cleans each line; and its renderer cleans old ones.
  assert.equal(count(/appendEntry\("mj-note"/g), 1);
  assert.match(src, /function note\(raw: string\[\]\): void \{\n\s+if \(!live\) return;\n(?:\s+\/\/.*\n)?\s+const lines = raw\.map\(cleanLine\);/);
  assert.match(src, /registerEntryRenderer\("mj-note"[\s\S]{0,300}cleanLine\(l\)/);

  // Conversation entries: every renderer draws them through entryLines, which keeps colour only and resets each line.
  assert.match(src, /const label = entrySpeakerLabel\(entry\.role, entry\.label, officer\);/);
  const headerSrc = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "header.ts"), "utf8");
  assert.match(headerSrc, /const clean = officerTitle \? cleanName\(officerTitle\) : "";[\s\S]{0,120}cleanColored\(rawLabel \?\? ""\)/);
  assert.match(src, /`\$\{cleanColored\(entry\.glyph \?\? ""\)\} \$\{label\}`/);
  assert.match(src, /const raw = entry\.lines\.map\(\(line\) => cleanColored\(line\)\);/);
  assert.match(src, /return \[truncateToWidth\(head, width\), \.\.\.body\]\.map\(endStyled\);/);
  for (const kind of ["mj-entry"]) assert.match(src, new RegExp(`registerEntryRenderer\\("${kind}"[\\s\\S]{0,400}entryLines\\(`));
  assert.equal(count(/\bentry\.lines\b|\be\.lines\b/g), 6, "a new reader of an entry's lines: draw it through entryLines, or clean it");
  // A `!` command's output, streamed from the session: one stream cleaner a stream (out, err), nothing raw.
  assert.match(src, /const cleaners = \{ out: createStreamCleaner\(\), err: createStreamCleaner\(\) \}/);
  assert.match(src, /onData\(Buffer\.from\(cleaners\[k\]\(now\.slice\(was\.length\)\)\)\)/);
  assert.match(src, /onData\(Buffer\.from\(`\\n\[…\]\\n\$\{cleaners\[k\]\(now\)\}`\)\)/);
  assert.equal(count(/onData\(Buffer\.from\(/g), 4, "a new write to the ! shell's output: clean it");
  // The session view's flash line and /copy pick's menu.
  assert.match(src, /flash = \{ text: cleanLine\(text\), tone \}/);
  assert.match(src, /const labels = choices\.map\(\(c\) => cleanLine\(c\.label\)\)/);
  // mj_peek is read by a model: strict, no colour.
  assert.match(src, /lines\.push\(cleanLine\(`\$\{e\.glyph\} \$\{e\.label\}\$\{status\}`\), \.\.\.e\.lines\.map\(\(l\) => cleanLine\(`  \$\{l\}`\)\)\)/);
  assert.match(src, /text: \[cleanLine\(head\), \.\.\.body\.map\(cleanLine\)\]\.join\("\\n"\)/);

  // A confirmation's question (suspend's blockers and lost files) is cleaned in choose().
  // pi's dialogs: one raw call each, in the wrappers, which clean titles, options, placeholders and messages.
  assert.equal(count(/\.ui\.select\(/g), 1, "a raw ctx.ui.select: use uiSelect");
  assert.equal(count(/\.ui\.input\(/g), 1, "a raw ctx.ui.input: use uiInput");
  assert.equal(count(/\.ui\.confirm\(/g), 1, "a raw ctx.ui.confirm: use uiConfirm");
  assert.match(src, /const shown = options\.map\(cleanLine\);\n\s+const picked = await ctx\.ui\.select\(cleanMessage\(title\), shown, opts\);/);
  assert.match(src, /return ctx\.ui\.input\(cleanMessage\(title\), placeholder === undefined \? undefined : cleanLine\(placeholder\), opts\)/);
  assert.match(src, /return ctx\.ui\.confirm\(cleanMessage\(title\), cleanMessage\(message\), opts\)/);
  // pi's custom components draw whatever they are given: an allow-list, so a new one is looked at.
  // The question form's checklist, the session's view and the map; each draws through entryLines and the cleaners.
  const customs = [...src.matchAll(/\.ui\.custom<([^>]*)>\(/g)].map((m) => m[1]);
  assert.deepEqual(customs, ["boolean[] | undefined", '"back" | "map" | "gone"', "MapAction"], "a new ctx.ui.custom: check what it draws is cleaned, then add it here");
  assert.equal(count(/\.ui\.custom\b/g), 3);
  assert.ok(count(/\buiSelect\(ctx,/g) >= 20 && count(/\buiInput\(ctx,/g) >= 9 && count(/\buiConfirm\(ctx,/g) >= 1);

  // Tool rows, tool detail overlay, diff renderer, and tool clipboard copy: every draw path goes through display.ts.
  const toolsSrc = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "tools.ts"), "utf8");
  assert.match(toolsSrc, /import \{ cleanLine, cleanMessage, cleanName \} from "\.\/display\.ts";/);
  assert.match(toolsSrc, /function splitCleanLines\(text: string\): string\[\] \{\n\s+return cleanMessage\(String\(text \?\? ""\)\)\n\s+\.split\("\\n"\)\n\s+\.map\(\(line\) => cleanLine\(line\)\);/);
  assert.match(toolsSrc, /const whole = cleanMessage\(v\);/);
  assert.match(toolsSrc, /const rawLabel = `\$\{glyph\} \$\{cleanName\(chip\.summary\)\}`;/);
  assert.match(toolsSrc, /allLines\.push\(\{ text: cleanLine\(heading\), tone: "accent" \}\);/);
  assert.match(toolsSrc, /footer = theme\.fg\(opts\.flash\.tone, cleanLine\(opts\.flash\.text\)\);/);
  assert.equal((toolsSrc.match(/\bcleanColored\(/g) ?? []).length, 0, "tools.ts must strictly neutralise escapes, never pass raw SGR");
  assert.match(src, /const all = cleanMessage\(data\?\.text \?\? ""\)\.split\("\\n"\)\.map\(cleanLine\);/);
  assert.match(src, /const res = await copyToClipboard\(lastOpenPlainText\);/);
  assert.match(src, /const rendered = renderToolRow\(chips,/);
  assert.match(src, /const overlay = renderToolDetailOverlay\(formatted,/);
});

// ---- conversation entries: colour kept, nothing else ------------------------

const RED = `${ESC}[31m`;
const BOLD_TRUECOLOR = `${ESC}[1;38;2;255;128;0m`;
const UNDERCURL = `${ESC}[4:3m`;
/** SGR sequences, the one thing cleanColored keeps. */
const SGR_ANY = /\x1b\[[0-9;:]*m/g;

function onlyColour(text: string, multiline = false): void {
  printable(text.replace(SGR_ANY, ""), !multiline);
}

test("colour survives: a red word stays red, and each drawn line is reset at its end", () => {
  const line = `ok ${RED}red${ESC}[0m and ${BOLD_TRUECOLOR}bold orange${ESC}[22;39m ${UNDERCURL}wavy${ESC}[24m`;
  assert.equal(cleanColored(line), line);
  const label = cleanColored(`${RED}Bash${ESC}[39m`);
  assert.equal(label, `${RED}Bash${ESC}[39m`);
  // A colour left open does not run on into the next line or the UI.
  assert.ok(endStyled(cleanColored(`${RED}open red`)).endsWith(SGR_RESET));
  assert.equal(endStyled(`x${SGR_RESET}`), `x${SGR_RESET}`, "not reset twice");
});

test("every other control is removed from an entry's label and lines, colour kept beside it", () => {
  const label = cleanColored(`${RED}Read${ESC}[0m ${HOSTILE}file`);
  onlyColour(label);
  assert.ok(label.startsWith(`${RED}Read${ESC}[0m`));
  for (const kind of [
    `${ESC}]52;c;cHduZWQ=${BEL}`,
    `${ESC}]8;;https://evil.example/${ST}`,
    `${ESC}]0;window title${BEL}`,
    `${ESC}[2J`, `${ESC}[10;10H`, `${ESC}[?1049h`, `${ESC}[5A`, `${ESC}[K`,
    `${ESC}P1$qm${ST}`, `${ESC}_apc${ST}`, `${ESC}^pm${ST}`, `${ESC}Xsos${ST}`,
    `${ESC}7`, `${ESC}8`, `${ESC}=`, `${ESC}c`, `${ESC}M`,
    "\x9b2J", "\x9d0;c1 title\x9c", "\x9b31m",
    "\r", BEL, "\b", "\x00", "\x0b", "\x0c", "\x7f", "\x85",
    "\u202e", "\u2066",
  ]) {
    const out = cleanColored(`a${RED}b${kind}c${ESC}[0md`);
    onlyColour(out);
    assert.ok(out.includes(`${RED}b`) && out.includes(`c${ESC}[0md`), `${JSON.stringify(kind)}: colour kept, got ${JSON.stringify(out)}`);
  }
  // An OSC whose payload holds an ESC is cut there (as a terminal does): no OSC reaches it.
  const cut = cleanColored(`x${ESC}]0;${RED}title${BEL}y`);
  assert.ok(!cut.includes(`${ESC}]`));
  onlyColour(cut);
  // TAB stays; a newline is a line break only where one is meant.
  assert.equal(cleanColored("a\tb"), "a\tb");
  assert.equal(cleanColored("a\nb\r\nc"), "a b c");
  assert.equal(cleanColored(`a\n${RED}b\r\nc`, { multiline: true }), `a\n${RED}b\nc`);
  onlyColour(cleanColored(`one${HOSTILE}\ntwo`, { multiline: true }), true);
});

test("an unterminated SGR and an over-long parameter string are not passed on", () => {
  for (const tail of [`${ESC}[31`, `${ESC}[`, `${ESC}`, `${ESC}[38;2;255`]) {
    const out = cleanColored(`text${tail}`);
    assert.ok(!out.includes(ESC), `${JSON.stringify(tail)} left ${JSON.stringify(out)}`);
  }
  // Not an SGR: a run of parameters past any real colour, removed whole.
  const long = `${ESC}[${"1;".repeat(100)}31m`;
  assert.equal(cleanColored(`a${long}b`), "ab");
  // The longest kept is well past a real 24-bit colour with style.
  const real = `${ESC}[1;4:3;38;2;255;255;255;48;2;255;255;255m`;
  assert.equal(cleanColored(`a${real}b`), `a${real}b`);
  // Bytes other than digits, ';' and ':' make it no SGR (private modes, intermediates).
  for (const notSgr of [`${ESC}[?31m`, `${ESC}[ 31m`, `${ESC}[>4;2m`]) {
    const out = cleanColored(`a${notSgr}b`);
    assert.ok(!out.includes(ESC), `${JSON.stringify(notSgr)} left ${JSON.stringify(out)}`);
  }
});

test("mj_peek's text (for a model) has no escape at all, colour neither", () => {
  // As tail() and mj_peek clean each line.
  const lines = [`⚙ ${RED}Bash${ESC}[0m (done)`, `  ${RED}error${ESC}[0m: ${HOSTILE}`].map(cleanLine);
  for (const l of lines) {
    assert.ok(!l.includes(ESC));
    printable(l);
  }
  assert.equal(lines[0], "⚙ Bash (done)");
});
