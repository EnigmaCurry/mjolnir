// The checker's adversarial tests for display.ts and its callers (agent-face #112).
// node --test contrib/pi-mj/display.adversarial.test.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { cleanColored, cleanLine, cleanMessage, cleanName, createStreamCleaner, endStyled, SGR_RESET } from "./display.ts";

const E = "\x1b";
const BIDI = /[؜‎‏‪-‮⁦-⁩]/;
const C0C1 = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/;
/** SGR as cleanColored keeps it. */
const SGR = /\x1b\[[0-9;:]{0,64}m/g;

/** Strict output: no ESC, no C0 (bar \n \t), no C1, no DEL, no bidi. */
function strictSafe(out: string, label: string): void {
  assert.doesNotMatch(out, C0C1, `${label}: ${JSON.stringify(out)}`);
  assert.doesNotMatch(out, BIDI, `${label}: ${JSON.stringify(out)}`);
}
/** Coloured output: every ESC begins a complete short SGR; nothing else. */
function colourSafe(out: string, label: string): void {
  strictSafe(out.replace(SGR, ""), label);
}

// Hostile inputs: unterminated, nested, interleaved, 8-bit, strip-then-join.
const CASES: Record<string, string> = {
  "ESC ESC[31m": `${E}${E}[31mx`,
  "ESC split by an SGR": `${E}${E}[0m[2J`,
  "CSI whose removal joins ESC and [": `${E}${E}[31m[2J`,
  "OSC opener built from residue": `${E}${E}[0m]52;c;QUFB\x07`,
  "OSC 52 BEL": `${E}]52;c;QUFB\x07`,
  "OSC 52 ST": `${E}]52;c;QUFB${E}\\`,
  "OSC 52 8-bit": `\x9d52;c;QUFB\x9c`,
  "OSC 52 unterminated": `${E}]52;c;QUFB`,
  "OSC 52 unterminated then SGR": `${E}]52;c;QUFB${E}[31mred`,
  "OSC with SGR inside payload": `${E}]8;;http://x/${E}[31m${E}\\link${E}]8;;${E}\\`,
  "OSC 8 hyperlink": `${E}]8;;https://evil/${E}\\click${E}]8;;${E}\\`,
  "nested OSC in OSC": `${E}]0;${E}]52;c;QUFB\x07\x07`,
  "DCS with ESC inside": `${E}P${E}[31m${E}\\`,
  "bracketed paste on": `${E}[?2004h`,
  "bracketed paste end marker": `${E}[201~injected`,
  "cursor up / position": `${E}[5A${E}[10;10H`,
  "CSI with intermediate": `${E}[0 q`,
  "8-bit CSI": "\x9b2J\x9b31m",
  "8-bit DCS/APC/PM/SOS": "\x90x\x9c\x9fy\x9c\x9ez\x9c\x98w\x9c",
  "NEL / IND / RI": "\x85\x84\x8d",
  "ESC 7 / ESC 8 / ESC c": `${E}7${E}8${E}c`,
  "ESC # 8 (DECALN fills screen)": `${E}#8`,
  "ESC ( 0 (line drawing charset)": `${E}(0lqk`,
  "ESC at end": `text${E}`,
  "ESC [ at end": `text${E}[`,
  "ESC [ 3 at end": `text${E}[3`,
  "over-long SGR": `${E}[${"1;".repeat(40)}31m`,
  "SGR with private prefix": `${E}[?31m`,
  "SGR with > (XTMODKEYS)": `${E}[>4;2m`,
  "CR overwrite": "safe\revil",
  "bidi override": "a‮b⁦c⁩d‏",
  "bidi split by ESC": `‮${E}[0m‬`,
  "DEL / BS / NUL / VT / FF": "\x7f\b\x00\x0b\x0c",
  "lone surrogate": "a\ud800b",
};

test("cleanLine, cleanName and cleanMessage: nothing in any hostile input survives", () => {
  for (const [label, raw] of Object.entries(CASES)) {
    for (const wrapped of [raw, `pre ${raw} post`, raw + raw, raw.split("").reverse().join("")]) {
      strictSafe(cleanLine(wrapped), `cleanLine ${label}`);
      strictSafe(cleanName(wrapped), `cleanName ${label}`);
      strictSafe(cleanMessage(wrapped), `cleanMessage ${label}`);
      assert.ok(!cleanName(wrapped).includes("\n") && !cleanLine(wrapped).includes("\n"), label);
    }
  }
});

test("cleanColored: every ESC left begins a short SGR, for every hostile input, nested or joined", () => {
  for (const [label, raw] of Object.entries(CASES)) {
    for (const wrapped of [raw, `${E}[32mok ${raw} ok${E}[0m`, raw + raw, `${raw}${E}[1m${raw}`]) {
      colourSafe(cleanColored(wrapped), `cleanColored ${label}`);
      colourSafe(cleanColored(wrapped, { multiline: true }), `cleanColored multiline ${label}`);
      assert.ok(!cleanColored(wrapped).includes("\n"), `one line: ${label}`);
    }
  }
});

test("cleanColored is idempotent: cleaning its output again changes nothing (no sequence reassembles)", () => {
  for (const [label, raw] of Object.entries(CASES)) {
    const once = cleanColored(raw, { multiline: true });
    assert.equal(cleanColored(once, { multiline: true }), once, label);
    const line = cleanLine(raw);
    assert.equal(cleanLine(line), line, label);
  }
});

test("payloads of OSC 52 / OSC 8 do not survive cleanColored (whole sequence goes)", () => {
  for (const raw of [CASES["OSC 52 BEL"], CASES["OSC 52 ST"], CASES["OSC 52 8-bit"], CASES["OSC 52 unterminated"], CASES["OSC 8 hyperlink"]]) {
    const out = cleanColored(raw);
    assert.ok(!out.includes("QUFB") && !out.includes("evil"), JSON.stringify(out));
  }
});

test("a sequence split across streamed chunks never yields a control (the ! shell cleans per chunk)", () => {
  const whole = `${E}]52;c;QUFB\x07${E}[31mred${E}[0m ${E}[2J ${E}P1$qm${E}\\ \x9b5A ${E}[?2004h`;
  for (let i = 0; i <= whole.length; i++) {
    const joined = cleanColored(whole.slice(0, i), { multiline: true }) + cleanColored(whole.slice(i), { multiline: true });
    colourSafe(joined, `split at ${i}`);
  }
  for (let i = 0; i <= whole.length; i++) for (let j = i; j <= whole.length; j += 3) {
    const joined = [whole.slice(0, i), whole.slice(i, j), whole.slice(j)].map((c) => cleanColored(c, { multiline: true })).join("");
    colourSafe(joined, `split at ${i},${j}`);
  }
});

test("random fuzz: control-heavy strings never leave a non-SGR control through any cleaner", () => {
  const alphabet = [E, "[", "]", "\\", "\x07", "\x9b", "\x9c", "\x9d", "\x90", "P", "_", "^", "X", "0", "1", "3", ";", ":", "m", "?", "2", "J", "h", "52", "c", "‮", "\r", "\n", "a", "é", "\x7f", "(", "#", " ", "~"];
  let seed = 112;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  for (let n = 0; n < 20000; n++) {
    let s = "";
    const len = 1 + Math.floor(rnd() * 24);
    for (let k = 0; k < len; k++) s += alphabet[Math.floor(rnd() * alphabet.length)];
    strictSafe(cleanLine(s), `cleanLine ${JSON.stringify(s)}`);
    strictSafe(cleanName(s), `cleanName ${JSON.stringify(s)}`);
    colourSafe(cleanColored(s, { multiline: true }), `cleanColored ${JSON.stringify(s)}`);
  }
});

test("unicode is kept: emoji, ZWJ sequences, CJK, combining marks, RTL letters (not controls)", () => {
  const text = "fix 👩‍👩‍👧‍👦 家族 é 🏳️‍🌈 שלום عربي ‍zwj Ａ​b";
  assert.equal(cleanName(text), text);
  assert.equal(cleanLine(text), text);
  assert.equal(cleanColored(`${E}[31m${text}${E}[0m`), `${E}[31m${text}${E}[0m`);
});

test("colour the console itself adds (24-bit, 256, ITU colon form, reset) survives cleanColored and endStyled", () => {
  for (const sgr of [`${E}[38;2;12;34;56m`, `${E}[38;5;208m`, `${E}[4:3m`, `${E}[58:2::255:0:0m`, `${E}[39m`, `${E}[22m`, `${E}[0m`, `${E}[m`]) {
    const s = `${sgr}x${E}[0m`;
    assert.equal(cleanColored(s), s);
    assert.equal(endStyled(s), s.endsWith(SGR_RESET) ? s : s + SGR_RESET);
  }
});

test("mj.ts: every ctx.ui.select / input label built from text it did not write is cleaned (diff file paths, tool errors)", () => {
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "mj.ts"), "utf8");
  // /mj diff's file menu: the paths are the session's files, named by its agent.
  assert.ok(!/files\.map\(\(f\) => `\$\{f\.path\}/.test(src), "diff picker shows raw f.path (agent-named files) in ctx.ui.select");
  // forgejo-repo's error text into ctx.ui.input's title.
  assert.ok(!/ctx\.ui\.input\(`\$\{\(e as Error\)\.message/.test(src), "a tool's raw error text is shown as an input's title");
});

// The `!` shell. pi's own executeBash strips ANSI, holds back an unfinished sequence across
// chunks and drops CR, but leaves C1, DEL, bidi and DCS/APC payloads (its stripAnsi and
// sanitizeBinaryOutput), so mj.ts cleans first. It does so with createStreamCleaner, one per
// stream, rather than cleanColored per chunk: a chunk boundary inside CRLF or an SGR then adds
// nothing the whole output would not show. (Adjusted from the checker's version, which applied
// cleanColored to each chunk: the decided behaviour is the stream cleaner, strict like pi's
// output, with CR dropped as pi drops it.)
test("the ! shell: a chunk boundary inside CRLF or an SGR adds nothing the whole output would not show", () => {
  const run = (chunks: string[]) => {
    const clean = createStreamCleaner();
    return chunks.map(clean).join("");
  };
  const whole = "line one\r\nline two\r\n";
  const at = whole.indexOf("\n");
  assert.equal(run([whole.slice(0, at), whole.slice(at)]), "line one\nline two\n", "CRLF split across chunks: no blank line");
  const sgr = `${E}[31mred${E}[0m`;
  for (let i = 0; i <= sgr.length; i++) assert.equal(run([sgr.slice(0, i), sgr.slice(i)]), "red", `split SGR at ${i}`);
  // A progress bar's CR updates run together, as pi shows them.
  assert.equal(run(["10%\r", "20%\r30%\n"]), "10%20%30%\n");
});

test("the ! shell: every split of a hostile stream, at one or two cuts, cleans as the whole does, and leaves no control", () => {
  const whole = Object.values(CASES).join("\n") + `\n${E}[31mred${E}[0m\tend\n`;
  const run = (chunks: string[]) => {
    const clean = createStreamCleaner();
    return chunks.map(clean).join("");
  };
  const expected = run([whole]);
  strictSafe(expected, "whole");
  assert.ok(!expected.includes(E) && !expected.includes("\r"));
  assert.ok(expected.includes("red\tend\n"), "text, TAB and newline kept");
  // A real OSC 52 or OSC 8 goes with its payload (a broken opener's text is only text).
  for (const raw of [CASES["OSC 52 BEL"], CASES["OSC 52 ST"], CASES["OSC 52 8-bit"], CASES["OSC 52 unterminated"], CASES["OSC 8 hyperlink"]]) {
    const out = run([raw]);
    assert.ok(!out.includes("QUFB") && !out.includes("evil"), JSON.stringify(out));
  }
  for (let i = 0; i <= whole.length; i++) assert.equal(run([whole.slice(0, i), whole.slice(i)]), expected, `split at ${i}`);
  for (let i = 0; i <= whole.length; i += 7) for (let j = i; j <= whole.length; j += 5) {
    assert.equal(run([whole.slice(0, i), whole.slice(i, j), whole.slice(j)]), expected, `split at ${i},${j}`);
  }
  // Character by character.
  assert.equal(run([...whole]), expected);
});

// /copy puts an agent's entry on the system clipboard (wl-copy/pbcopy and OSC 52). Raw, a
// pasted `ESC[201~` ends bracketed paste early in a shell whose terminal does not filter it,
// and what follows runs as typed.
test("/copy: what reaches the clipboard carries no control sequence (paste-jacking)", async () => {
  const { entryPlainText } = await import("./thread.ts");
  const text = entryPlainText({ lines: [`echo safe${E}[201~`, "rm -rf ~/important", `${E}]52;c;QUFB\x07`] });
  assert.ok(!text.includes(E), `copied text keeps ESC: ${JSON.stringify(text)}`);
});

test("mj.ts: other select/input titles from text it did not write (git's reason for an unreachable origin)", () => {
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "mj.ts"), "utf8");
  assert.ok(!/cannot be reached:\\n  \$\{origin\}\\n  \$\{reason\}`/.test(src), "remoteUnreachable shows git's raw error text as a select title");
});
