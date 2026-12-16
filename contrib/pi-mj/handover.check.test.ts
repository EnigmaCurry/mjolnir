import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { matchSlashCommandArgs } from "./thread.ts";

const dir = dirname(fileURLToPath(import.meta.url));
const mjSrc = readFileSync(join(dir, "mj.ts"), "utf8");

test("DEFECT 1: matchSlashCommandArgs must not swallow multi-line prompts starting with /backlog or /memory", () => {
  // Multi-line prompts pasted or typed into the view must go to the session,
  // never be swallowed into a no-arg helm overlay and cleared from the editor.
  assert.equal(matchSlashCommandArgs("/memory check the notes:\n- keep A\n- drop B", "/memory"), null);
  assert.equal(matchSlashCommandArgs("/backlog pick up #205\nand run the tests", "/backlog"), null);
  assert.equal(matchSlashCommandArgs("/backlog \nfirst line had trailing space", "/backlog"), null);
  assert.equal(matchSlashCommandArgs("/memory\t\nfirst line had trailing tab", "/memory"), null);
});

test("DEFECT 2: mj.ts must not match /backlog or /memory with trailing arguments that helm.ts ignores", () => {
  // Unlike /face (which parses args such as `/face settings`), helm.ts ignores
  // `ask.args` for `ship:backlog` and `ship:memcore` (just like `ship:rooms` and
  // `ship:post`, which use exact `text === "/rooms"` / `text === "/post"`).
  // Matching `/backlog <args>` or `/memory <args>` via matchSlashCommandArgs
  // swallows real agent prompts like `/backlog pick up #205` and silently drops
  // the arguments.
  assert.equal(
    /matchSlashCommandArgs\(text,\s*"\/backlog"\)/.test(mjSrc),
    false,
    "mj.ts matches /backlog with trailing args even though helm.ts ship:backlog ignores ask.args",
  );
  assert.equal(
    /matchSlashCommandArgs\(text,\s*"\/memory"\)/.test(mjSrc),
    false,
    "mj.ts matches /memory with trailing args even though helm.ts ship:memcore ignores ask.args",
  );
});

test("characterization: case sensitivity, prefix collisions, bare newline, and leading spaces", () => {
  // Case-sensitive: uppercase/mixed-case are not matched.
  for (const raw of ["/MEMORY", "/BACKLOG", "/Memory", "/Backlog", "/MEMORY foo", "/BACKLOG 201"]) {
    assert.equal(matchSlashCommandArgs(raw, "/memory"), null, raw);
    assert.equal(matchSlashCommandArgs(raw, "/backlog"), null, raw);
  }
  // Prefix collisions are not matched.
  for (const raw of ["/backlog-item", "/backlog2", "/backlog/1", "/backlog:1", "/memory-leak", "/memory_dump", "/mem"]) {
    assert.equal(matchSlashCommandArgs(raw, "/backlog"), null, raw);
    assert.equal(matchSlashCommandArgs(raw, "/memory"), null, raw);
  }
  // Bare command followed immediately by newline (no space/tab) is not matched.
  assert.equal(matchSlashCommandArgs("/backlog\nline 2", "/backlog"), null);
  assert.equal(matchSlashCommandArgs("/memory\nline 2", "/memory"), null);
  // Leading whitespace is trimmed and DOES match (so leading space is NOT an escape).
  assert.equal(matchSlashCommandArgs("  /backlog", "/backlog"), "");
  assert.equal(matchSlashCommandArgs("  /memory", "/memory"), "");
  // Zero remaining ship:memory emissions in mj.ts.
  assert.doesNotMatch(mjSrc, /ship:memory/);
});
