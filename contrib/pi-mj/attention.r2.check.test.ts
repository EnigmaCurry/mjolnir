// Round-2 verification tests for contrib/pi-mj/attention.ts & mj.ts:
// - Real two-process concurrency hammering LocalDismissalStore
// - Stale lock recovery, fresh lock worst-case UI bound, read-only / unwritable FS degradation
// - Hidden real form recovery, dim indicator, snapshot-gated pruning
// - Bell quiet interval (2 s minIntervalMs) must not swallow a later genuine item
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  BellController,
  collectAttentionState,
  executeDismissItem,
  findAttentionHitAtPoint,
  LocalDismissalStore,
  renderAttentionStrip,
  type AttentionSessionRow,
} from "./attention.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const ATTENTION_URL = new URL("./attention.ts", import.meta.url).href;

function runWorker(script: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += String(d); });
    child.stderr.on("data", (d) => { stderr += String(d); });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

test("LocalDismissalStore: two real Node processes hammering dismiss() concurrently preserve all writes cleanly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pimj-r2-fork-"));
  const statePath = join(dir, "dismissed-attention.json");
  try {
    const perProc = 40;
    const makeScript = (prefix: string) => `
      import { LocalDismissalStore } from ${JSON.stringify(ATTENTION_URL)};
      const store = new LocalDismissalStore(${JSON.stringify(statePath)});
      const base = Date.now();
      for (let i = 0; i < ${perProc}; i++) {
        store.dismiss(${JSON.stringify(prefix)} + ":" + i, base + i);
      }
    `;

    const [r1, r2] = await Promise.all([runWorker(makeScript("procA")), runWorker(makeScript("procB"))]);
    assert.equal(r1.code, 0, `procA failed: ${r1.stderr}`);
    assert.equal(r2.code, 0, `procB failed: ${r2.stderr}`);

    // Lockfile must be released after both exit.
    assert.equal(existsSync(`${statePath}.lock`), false, "stale lockfile left behind after concurrent writers exited");

    // Disk JSON must be valid and contain ALL 80 entries (zero lost updates).
    const parsed = JSON.parse(readFileSync(statePath, "utf8")) as { version: number; items: Record<string, number> };
    assert.equal(parsed.version, 1);
    const keys = Object.keys(parsed.items);
    const missingA = [];
    const missingB = [];
    for (let i = 0; i < perProc; i++) {
      if (!( `procA:${i}` in parsed.items)) missingA.push(`procA:${i}`);
      if (!( `procB:${i}` in parsed.items)) missingB.push(`procB:${i}`);
    }
    assert.deepEqual(missingA, [], `lost procA writes: ${missingA.slice(0, 5)}`);
    assert.deepEqual(missingB, [], `lost procB writes: ${missingB.slice(0, 5)}`);
    assert.equal(keys.length, perProc * 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("LocalDismissalStore: recovers stale lock, bounds fresh-lock wait, and degrades to in-memory on read-only/unwritable FS", () => {
  const dir = mkdtempSync(join(tmpdir(), "pimj-r2-lock-"));
  try {
    // 1. Stale lock (>5s old, left by killed pi): recovers immediately and persists.
    const statePath = join(dir, "dismissed-attention.json");
    const lockPath = `${statePath}.lock`;
    writeFileSync(lockPath, "", { mode: 0o600 });
    const oldTime = new Date(Date.now() - 10_000);
    utimesSync(lockPath, oldTime, oldTime);

    const t0 = Date.now();
    const store1 = new LocalDismissalStore(statePath);
    store1.dismiss("item:stale-lock");
    const staleMs = Date.now() - t0;
    assert.ok(staleMs < 150, `stale lock recovery took ${staleMs}ms, should be immediate`);
    assert.equal(store1.isDismissed("item:stale-lock"), true);
    assert.equal(new LocalDismissalStore(statePath).isDismissed("item:stale-lock"), true);
    assert.equal(existsSync(lockPath), false, "lock must be released after recovery");

    // 2. Fresh lock (<5s old, e.g. process died 1s ago): bounded wait (~200ms), never throws, degrades gracefully.
    writeFileSync(lockPath, "", { mode: 0o600 });
    const t1 = Date.now();
    store1.dismiss("item:fresh-lock");
    const freshMs = Date.now() - t1;
    assert.ok(freshMs < 1000, `fresh lock wait took ${freshMs}ms, must be tightly bounded (~200ms)`);
    assert.equal(store1.isDismissed("item:fresh-lock"), true);
    rmSync(lockPath, { force: true });

    // 3. Read-only directory: fails open with ~0ms lock spin, degrades to in-memory, never throws.
    const roDir = join(dir, "readonly");
    mkdirSync(roDir, { mode: 0o700 });
    const roPath = join(roDir, "dismissed-attention.json");
    chmodSync(roDir, 0o500);
    try {
      const t2 = Date.now();
      const roStore = new LocalDismissalStore(roPath);
      roStore.dismiss("item:ro-1");
      const roMs = Date.now() - t2;
      assert.ok(roMs < 100, `read-only dir took ${roMs}ms, should not spin on non-EEXIST`);
      assert.equal(roStore.isDismissed("item:ro-1"), true, "must still track dismissal in memory");
      assert.equal(roStore.unhide("item:ro-1"), true, "unhide must still work in memory");
      assert.equal(roStore.isDismissed("item:ro-1"), false);
    } finally {
      chmodSync(roDir, 0o700);
    }

    // 4. Unwritable parent path (/dev/null/...): immediate in-memory degradation, never throws.
    const t3 = Date.now();
    const badStore = new LocalDismissalStore("/dev/null/pi-mj-impossible/dismissed-attention.json");
    badStore.dismiss("item:bad-path");
    assert.ok(Date.now() - t3 < 100);
    assert.equal(badStore.isDismissed("item:bad-path"), true);

    // 5. Target path is a directory (simulating rename/write failure): degrades to in-memory, never throws.
    const dirTarget = join(dir, "is-a-dir");
    mkdirSync(dirTarget);
    const dirStore = new LocalDismissalStore(dirTarget);
    dirStore.dismiss("item:dir-target");
    assert.equal(dirStore.isDismissed("item:dir-target"), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Hidden real form: hiding shows dim recovery line, /attention show restores it, and inline banner guard checks attachedFormInStrip", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pimj-r2-hidden-form-"));
  const statePath = join(dir, "dismissed-attention.json");
  try {
    const now = () => 1_700_000_000_000;
    const store = new LocalDismissalStore(statePath, now);
    const sessions = new Map<string, AttentionSessionRow>([
      [
        "root",
        {
          id: "root",
          title: "Construct",
          state: "running",
          lifecycle: "live",
          attention: "needs_input",
          last_activity_at_ms: now(),
          notification_card: {
            since_ms: now(),
            badge: "needs_input",
            entries: [],
            dismissal: null,
            holder: "root",
            form: { request_id: "req-live", raised_at_ms: now(), message: "Approve production deploy?" },
          },
          pending_elicitations: [{ id: "req-live", message: "Approve production deploy?" }],
        },
      ],
    ]);

    const s0 = collectAttentionState({ sessions, decisionCards: [], rootSessionId: "root", locallyDismissed: store });
    assert.equal(s0.visible.length, 1);
    assert.equal(s0.visible[0].kind, "form");

    // Hide real form via [×] -> local hide (no daemon POST).
    const res = await executeDismissItem(s0.visible[0], {
      postAction: async () => { throw new Error("must not POST decline for form [x]"); },
      localStore: store,
      now,
    });
    assert.equal(res.ok, true);
    assert.equal(res.via, "local");

    const s1 = collectAttentionState({ sessions, decisionCards: [], rootSessionId: "root", locallyDismissed: store });
    assert.equal(s1.visible.length, 0);
    assert.equal(s1.hidden.length, 1);

    // Strip displays clickable `1 hidden: /attention show` even when 0 visible items remain.
    const strip = renderAttentionStrip(s1.visible, { width: 80, maxRows: 4, now: now(), locallyHiddenCount: s1.hidden.length });
    assert.equal(strip.lines.length, 1);
    assert.match(strip.lines[0], /1 hidden: \/attention show/);
    assert.equal(findAttentionHitAtPoint(strip.hits, 3, 0)?.action, "show_hidden");

    // Restore via unhideMany (what `/attention show` and `/unhide` call).
    assert.equal(store.unhideMany(s1.hidden.map((i) => i.id)), 1);
    const s2 = collectAttentionState({ sessions, decisionCards: [], rootSessionId: "root", locallyDismissed: store });
    assert.equal(s2.visible.length, 1);
    assert.equal(s2.visible[0].id, "form:root:req-live");
    assert.equal(s2.hidden.length, 0);

    // Verify mj.ts inline form fallback checks `!attachedFormInStrip` (not `strip.lines.length === 0`).
    const mjSrc = readFileSync(join(HERE, "mj.ts"), "utf8");
    assert.match(mjSrc, /if \(pendingForm && !answering && !attachedFormInStrip\)/);
    // Verify pruning is gated on initialSnapshotSeen.
    assert.match(mjSrc, /if \(initialSnapshotSeen\)[\s\S]{0,1200}pruneMissing\(allLiveIds/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("BellController: 2 s minimum interval coalesces bursts without swallowing a later genuine item", async () => {
  let clock = 10_000;
  let bells = 0;
  let probes = 0;
  const scheduled: { fn: () => void; ms: number; dueAt: number; cleared: boolean }[] = [];

  const ctrl = new BellController({
    readConfig: () => ({ mode: "terminal", bell: true, delayMs: 0 }),
    isWindowActive: async () => {
      probes += 1;
      return false;
    },
    writeBell: () => {
      bells += 1;
    },
    minIntervalMs: 2000,
    now: () => clock,
    setTimer: (fn, ms) => {
      const entry = { fn, ms, dueAt: clock + ms, cleared: false };
      scheduled.push(entry);
      return entry as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: (h) => {
      (h as unknown as { cleared: boolean }).cleared = true;
    },
  });

  ctrl.observe([], true);

  // T = 10_000: Item A arrives -> rings immediately (bell #1).
  ctrl.observe([{ id: "card:s1:question:1", kind: "question", bellEligible: true }], false);
  await new Promise((r) => setImmediate(r));
  assert.equal(bells, 1);
  assert.equal(probes, 1);

  // T = 10_500 (during 2 s quiet interval): genuine new Item B arrives -> must schedule for T = 12_000, NOT drop!
  clock = 10_500;
  ctrl.observe(
    [
      { id: "card:s1:question:1", kind: "question", bellEligible: true },
      { id: "card:s2:question:2", kind: "question", bellEligible: true },
    ],
    false,
  );
  await new Promise((r) => setImmediate(r));
  assert.equal(bells, 1, "must wait out remaining quiet interval");
  const activeTimers1 = scheduled.filter((t) => !t.cleared);
  assert.equal(activeTimers1.length, 1);
  assert.equal(activeTimers1[0].ms, 1500, "should wait remaining 1500 ms until cooldown ends");

  // T = 11_000 (still in quiet interval): Item C also arrives -> coalesces into the same timer at T = 12_000.
  clock = 11_000;
  ctrl.observe(
    [
      { id: "card:s1:question:1", kind: "question", bellEligible: true },
      { id: "card:s2:question:2", kind: "question", bellEligible: true },
      { id: "card:s3:question:3", kind: "question", bellEligible: true },
    ],
    false,
  );
  assert.equal(scheduled.filter((t) => !t.cleared).length, 1, "burst during quiet interval should reuse existing timer");

  // T = 12_000: Quiet interval ends -> timer fires -> B & C ring ONCE (bell #2, probe #2).
  clock = 12_000;
  activeTimers1[0].fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(bells, 2, "genuine item arriving during quiet interval must ring once after cooldown");
  assert.equal(probes, 2);

  // T = 12_500: Item D arrives during new quiet interval, then vanishes at T = 13_000 before cooldown ends -> cancelled, 0 extra bells!
  clock = 12_500;
  ctrl.observe(
    [
      { id: "card:s1:question:1", kind: "question", bellEligible: true },
      { id: "card:s4:question:4", kind: "question", bellEligible: true },
    ],
    false,
  );
  const timerD = scheduled[scheduled.length - 1];
  assert.equal(timerD.cleared, false);
  clock = 13_000;
  ctrl.observe([{ id: "card:s1:question:1", kind: "question", bellEligible: true }], false);
  assert.equal(timerD.cleared, true, "ephemeral item dismissed during quiet interval must cancel timer");
  assert.equal(bells, 2);
});
