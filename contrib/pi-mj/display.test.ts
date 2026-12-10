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
import { cleanLine, cleanMessage, cleanName, cleanOfficer, cleanRow, cleanSettings } from "./display.ts";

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
  for (const s of src.match(/\bworkspaces\.set\([^;]*;/g) ?? []) assert.match(s, /workspaces\.set\(w\.id, cleanName\(w\.name\)\)/, s);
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

  // A confirmation's question (suspend's blockers and lost files) is cleaned in choose().
  assert.match(src, /ctx\.ui\.select\(cleanMessage\(question\), safeFirst/);
});
