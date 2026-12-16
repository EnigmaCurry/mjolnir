import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createThreadOverlayGate } from "./elicitation.ts";
import { matchSlashCommandArgs, unescapeHandoverCommand } from "./thread.ts";

const dir = dirname(fileURLToPath(import.meta.url));
const mjSrc = readFileSync(join(dir, "mj.ts"), "utf8");

function extractHandOverSource(src: string): string {
  const start = src.indexOf("const handOver = (");
  assert.notEqual(start, -1, "could not locate handOver in mj.ts");
  const end = src.indexOf("const refreshPostsNow", start);
  assert.notEqual(end, -1, "could not locate end of handOver in mj.ts");
  return src.slice(start, end);
}

test("DEFECT R2-1: handOver fall-through must guard closed and attached === a so a detached/switched view never sends to the wrong session", async () => {
  // Show that aside().finally() runs asynchronously: if attached switches from A to B
  // before .finally() runs, checking only `if (!live) return;` sends A's fallback to B.
  const gate = createThreadOverlayGate();
  let currentAttached: string | undefined = "session-A";
  const sentTo: string[] = [];
  const live = true;
  const fallbackPromise = gate
    .aside(
      () =>
        new Promise<void>((resolve) => {
          // No listener takes the event -> resolves synchronously, but aside() is async.
          resolve();
        }),
    )
    .finally(() => {
      if (!live) return;
      if (currentAttached) sentTo.push(currentAttached);
    });
  // Before the microtask runs, the user/feed switches attached session to session-B.
  currentAttached = "session-B";
  await fallbackPromise;
  assert.deepEqual(sentTo, ["session-B"], "precondition: demonstrates async window between aside() and .finally()");

  // Now check mj.ts's handOver implementation: its fallback guard must check `closed` or `attached !== a`.
  const handOverSrc = extractHandOverSource(mjSrc);
  const guardsSessionIdentity =
    /attached\s*!==\s*a|attached\s*===\s*a/.test(handOverSrc) && /\bclosed\b/.test(handOverSrc);
  assert.equal(
    guardsSessionIdentity,
    true,
    "handOver() .finally() checks only `if (!live) return;` without verifying `!closed && attached === a` before calling say(ctx, fallbackToSession)",
  );
});

test("DEFECT R2-2: handOver ask.wait(p) must catch rejected promises so a failing listener cannot crash pi with an unhandled rejection", () => {
  const handOverSrc = extractHandOverSource(mjSrc);
  // `void Promise.resolve(p).finally(resolve)` creates an unhandled rejected Promise
  // whenever `p` rejects (proven to crash real pi / Bun v1.4.4).
  const hasUnguardedFinally = /Promise\.resolve\(p\)\.finally\(resolve\)/.test(handOverSrc);
  assert.equal(
    hasUnguardedFinally,
    false,
    "handOver ask.wait(p) calls Promise.resolve(p).finally(resolve) without catching rejections, crashing pi when a listener rejects",
  );
});

test("DEFECT R2-3: handOver fall-through should inspect live ask.taken rather than a stale synchronous snapshot", () => {
  const handOverSrc = extractHandOverSource(mjSrc);
  const snapshotsStaleTaken = /\blet taken = false\b[\s\S]*\btaken = Boolean\(ask\.taken\)/.test(handOverSrc);
  assert.equal(
    snapshotsStaleTaken,
    false,
    "handOver snapshots `taken = Boolean(ask.taken)` synchronously, so an async listener calling ask.wait() on a microtask before .finally() still triggers fallback say()",
  );
});

test("characterization R2: // escape only strips at very start, preserves args/body, and trim is consistent across all six hand-overs", () => {
  assert.equal(unescapeHandoverCommand("//face settings"), "/face settings");
  assert.equal(
    unescapeHandoverCommand("//backlog pick up #205\nline 2\n//memory stays verbatim"),
    "/backlog pick up #205\nline 2\n//memory stays verbatim",
  );
  assert.equal(unescapeHandoverCommand("//backlog //memory"), "/backlog //memory");
  assert.equal(unescapeHandoverCommand("foo //backlog"), null);
  assert.equal(unescapeHandoverCommand("  //face settings"), "  /face settings");
  assert.equal(matchSlashCommandArgs("  /face settings  ", "/face"), "settings");
  assert.equal(matchSlashCommandArgs("  /face\r\nsettings", "/face"), null);
  assert.equal(matchSlashCommandArgs("/face settings\r", "/face"), null);
});
