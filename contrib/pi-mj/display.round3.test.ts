// The checker's round 3 tests (createStreamCleaner and clipboard text), and the fix's own.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createStreamCleaner } from "./display.ts";
import { clipboardText } from "./thread.ts";

const E = "\x1b";

test("! shell: an OSC/DCS that is never terminated does not hide the rest of the command's output for ever", () => {
  const clean = createStreamCleaner();
  let out = clean(`before\n${E}]0;half a title\n`);
  for (let i = 0; i < 200; i++) out += clean(`line ${i} of the build output\n`);
  out += clean("error: the build FAILED\n");
  assert.ok(out.includes("error: the build FAILED"), `everything after the unterminated OSC was swallowed: ${JSON.stringify(out.slice(0, 120))}`);
});

test("! shell: binary output (cat of a binary file) recovers and passes later text", () => {
  const clean = createStreamCleaner();
  const bin = Array.from({ length: 4096 }, (_, i) => String.fromCharCode((i * 7919) % 256)).join("");
  const out = clean(bin) + clean("\nDONE-MARKER\n");
  assert.ok(out.includes("DONE-MARKER"));
  assert.doesNotMatch(out, /[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
});

test("! shell cleaner: 4 MiB of plain output is fast enough", () => {
  const clean = createStreamCleaner();
  const chunk = "    Compiling some-crate v1.2.3 (/home/user/project) 家族 é\n".repeat(1000);
  const t = performance.now();
  let n = 0;
  while (n < 4 * 1024 * 1024) { n += clean(chunk).length; }
  const ms = performance.now() - t;
  console.log(`stream cleaner: ${(n / 1024 / 1024).toFixed(1)} MiB in ${ms.toFixed(0)} ms`);
  assert.ok(ms < 2000, `${ms} ms`);
});

test("clipboard text keeps code, tabs, unicode and long text; drops controls", () => {
  const code = "```rust\nfn main() {\n\tprintln!(\"hi {}\", 1);\n}\n```\n| a | b |\n👩‍👩‍👧 家族 é שלום";
  assert.equal(clipboardText(code), code);
  const long = "x".repeat(200_000) + "\nend";
  assert.equal(clipboardText(long), long);
  assert.equal(clipboardText(`a${E}[31mred${E}[0m\r\nb${E}[201~c`), "ared\nbc");
});

// ---- the fix: where an open control string ends -----------------------------

const CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f؜‎‏‪-‮⁦-⁩]/;
const run = (chunks: string[]) => {
  const clean = createStreamCleaner();
  return chunks.map(clean).join("");
};

test("! shell: an open string ends at a newline, shown once as […]; a terminated one leaves no marker", () => {
  assert.equal(run([`a${E}]0;half a title\nnext\n`]), "a[…]\nnext\n");
  assert.equal(run([`a${E}]0;ti`, "tle\nnext\n"]), "a[…]\nnext\n", "split across chunks");
  assert.equal(run([`a${E}]0;title\x07b\n`]), "ab\n");
  assert.equal(run([`a${E}]0;title${E}\\b\n`]), "ab\n");
});

test("! shell: CAN and SUB abort any open sequence (ECMA-48)", () => {
  assert.equal(run([`a${E}]52;c;QUFB\x18b\n`]), "a[…]b\n");
  assert.equal(run([`a${E}P1$q\x1ab\n`]), "a[…]b\n");
  assert.equal(run([`a${E}[31\x18mb`]), "amb", "CSI aborted: what follows is text");
  assert.equal(run([`a${E}\x1a[2Jb`]), "a[2Jb");
  assert.equal(run(["a\x18\x1ab"]), "ab", "in ground they are dropped controls");
});

test("! shell: at 256 characters an open string is cut, marked once, and its remainder cannot form a sequence", () => {
  const payload = "A".repeat(256);
  // '52;c;' and 251 'A' are the 256 swallowed; the 5 'A' after them are text again.
  assert.equal(run([`x${E}]52;c;${payload}`]), "x[…]AAAAA");
  // The remainder carries its own ESC, C1 and OSC openers: all cleaned from ground.
  const tail = `${E}]0;again\x07${E}[2J\x9b5A\x9d0;x\x9c${E}[31mred`;
  const out = run([`${E}]52;c;${"B".repeat(300)}${tail}\nafter\n`]);
  assert.doesNotMatch(out, CONTROL, JSON.stringify(out));
  assert.ok(!out.includes(E));
  assert.ok(out.includes("red\nafter\n"));
  assert.equal(out.split("[…]").length, 2, "one marker");
});

test("! shell: a never-ending string over many chunks costs one marker per line, never output after it", () => {
  const chunks = [`${E}P`, ...Array.from({ length: 50 }, (_, i) => `noise ${i} `), "\nreal output\n"];
  const out = run(chunks);
  assert.ok(out.endsWith("real output\n"), JSON.stringify(out));
  assert.doesNotMatch(out, CONTROL);
});
