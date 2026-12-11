// Checker tests for Backlog #164 (header-times: worktime.ts, header.ts, mj.ts).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { displayWidth, MIN_TIMES_WIDTH, renderThreadHeader, type AboardSubagentsResult } from "./header.ts";

const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
import {
  createHeaderClock,
  currentTurnStartedAtMs,
  sumTranscriptWorkMs,
  WorkTimeCache,
  type TranscriptItemWire,
  type UsageTurnWire,
} from "./worktime.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MJ_SOURCE = fs.readFileSync(path.join(__dirname, "mj.ts"), "utf8");

function item(
  position: number,
  role: string,
  stable_id: string,
  created_at_ms: number,
  last_changed_at_ms = created_at_ms,
): TranscriptItemWire {
  return { position, seq: position, role, stable_id, created_at_ms, last_changed_at_ms };
}

test("DEFECT: sumTranscriptWorkMs must not double-count an in-flight turn when a steering user prompt arrives mid-turn", () => {
  // Exact shape observed on live session b36d1ce3:
  //   - Completed turn 1: pos 10 -> usage completed at +60 s
  //   - Active turn 2 started at pos 100 (T = 1_000_000 = activeTurnStartMs),
  //     produced an agent item at T + 120 s, then received a mid-turn steering
  //     user message at pos 120 (T + 227 s) while turn 2 is STILL running.
  const T0 = 1_000_000;
  const items: TranscriptItemWire[] = [
    item(10, "user", "user:turn-1", T0 - 300_000),
    item(15, "agent", "agent:turn-1", T0 - 240_000),
    item(100, "user", "user:turn-2-start", T0),
    item(110, "agent", "agent:turn-2-progress", T0 + 120_000),
    item(120, "user", "user:turn-2-steer", T0 + 227_000),
  ];
  const usage: UsageTurnWire[] = [
    { turn_start_position: 10, completed_ordinal: 15, completed_at_ms: T0 - 240_000 },
  ];

  // Turn 2 is STILL IN FLIGHT (activeTurnStartMs = T0), so completedMs must be ONLY turn 1 (60 s),
  // never 60 s + 120 s = 180 s (which snapshot() then adds to `now - T0`, double-counting 120 s!).
  const summed = sumTranscriptWorkMs(items, usage, T0);
  assert.equal(
    summed.completedMs,
    60_000,
    `expected only completed turn 1 (60000 ms), got ${summed.completedMs} ms (in-flight turn at pos 100 was counted as completed because steering prompt at pos 120 made isLast=false)`,
  );
});

test("correctness: elicitation reply, suspend/resume idle gap, and tool-only handback via /usage", () => {
  const T0 = 10_000_000;
  const items: TranscriptItemWire[] = [
    // Turn 1: user prompt -> elicitation reply (NOT a turn start) -> tool-only handback (no agent text), ended by /usage at +90 s
    item(10, "user", "user:prompt-1", T0),
    item(20, "user", "elicitation-reply:req-1", T0 + 30_000),
    // 2-hour idle + suspend/restart gap (NOT counted!)
    item(50, "system", "system:session-restarted", T0 + 7_200_000),
    // Turn 2: autonomous mailbox-wake turn, +45 s
    item(60, "system", "harness-turn:mailbox-wake-abc", T0 + 7_201_000),
    item(70, "agent", "agent:70", T0 + 7_246_000),
    // 1-hour idle gap, then turn 3 currently in flight
    item(80, "user", "user:prompt-3", T0 + 10_800_000),
    item(85, "agent", "agent:85", T0 + 10_820_000),
  ];
  const usage: UsageTurnWire[] = [
    { turn_start_position: 10, completed_ordinal: 25, completed_at_ms: T0 + 90_000 },
    { turn_start_position: 60, completed_ordinal: 70, completed_at_ms: T0 + 7_246_000 },
  ];

  const res = sumTranscriptWorkMs(items, usage, T0 + 10_800_000);
  assert.equal(res.completedMs, 90_000 + 45_000);
  assert.equal(res.openTurnStartMs, T0 + 10_800_000);
});

test("header clock: single timer, zero ticks when idle, <= 1 render/s, stops on detach/shutdown, restarts after reload", () => {
  let now = 1_000_000;
  let active = true;
  let ticks = 0;
  let intervalCreates = 0;
  let intervalClears = 0;
  let activeCb: (() => void) | null = null;

  const timers = {
    setInterval(fn: () => void, _ms: number) {
      intervalCreates++;
      activeCb = fn;
      return { id: intervalCreates };
    },
    clearInterval(_h: unknown) {
      intervalClears++;
      activeCb = null;
    },
  };

  let turnStart = now; // starts at 0s
  const clock = createHeaderClock({
    now: () => now,
    hasActiveTurn: () => active,
    clockSignature: (t) => {
      const s = Math.floor((t - turnStart) / 1000);
      return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m`;
    },
    onTick: () => {
      ticks++;
    },
    timers,
  });

  // Repeated sync() while running must never create a second timer.
  clock.sync();
  clock.sync();
  clock.sync();
  assert.equal(intervalCreates, 1);
  assert.equal(clock.isRunning(), true);

  // Under 1 minute: renders once per second change.
  now += 1000;
  activeCb?.();
  assert.equal(ticks, 1);
  // Same second: skipped.
  activeCb?.();
  assert.equal(ticks, 1);

  // Past 1 minute: ticks every second but renders only when minute changes.
  now = turnStart + 61_000;
  activeCb?.();
  assert.equal(ticks, 2);
  for (let i = 0; i < 50; i++) {
    now += 1000;
    activeCb?.();
  }
  assert.equal(ticks, 2); // still "1m", zero redundant renders

  // Idle stops timer automatically on tick.
  active = false;
  now += 1000;
  activeCb?.();
  assert.equal(clock.isRunning(), false);
  assert.equal(intervalClears, 1);

  // Reload / reattach: active again -> sync() arms fresh timer cleanly, stop() disarms it.
  active = true;
  clock.sync();
  assert.equal(intervalCreates, 2);
  assert.equal(clock.isRunning(), true);
  clock.stop();
  assert.equal(clock.isRunning(), false);
  assert.equal(intervalClears, 2);
});

test("rendering: 5-column alignment, right-aligned times, narrow widths (<70 drops times), 80-col officer line no overflow, zero rows identical", () => {
  // 1. Zero rows + no times is byte-identical to omitted workTime.
  const emptyAboard: AboardSubagentsResult = { shown: [], overflow: 0, total: 0 };
  const withoutWorkTime = renderThreadHeader({
    sessionId: "9af81c3f02e8ed26",
    sessionTitle: "Glyph Construct",
    phase: "idle",
    officer: { title: "Glyph Construct", place: "Bridge", machine: "exocomp01" },
    aboard: emptyAboard,
    width: 100,
  });
  const withEmptyWorkTime = renderThreadHeader({
    sessionId: "9af81c3f02e8ed26",
    sessionTitle: "Glyph Construct",
    phase: "idle",
    officer: { title: "Glyph Construct", place: "Bridge", machine: "exocomp01" },
    workTime: { turn: "", total: "" },
    aboard: emptyAboard,
    width: 100,
  });
  assert.deepEqual(withEmptyWorkTime, withoutWorkTime);
  assert.equal(withoutWorkTime.length, 1);

  // 2. Officer header line at 80 columns with place and host never overflows 80 cols.
  const head80 = renderThreadHeader({
    sessionId: "9af81c3f02e8ed26",
    sessionTitle: "Glyph Construct",
    phase: "working",
    officer: { title: "Glyph Construct", place: "Bridge", machine: "exocomp01" },
    workTime: { turn: "4m", total: "1h43m" },
    aboard: emptyAboard,
    width: 80,
  });
  assert.equal(head80.length, 1);
  assert.ok(displayWidth(stripAnsi(head80[0])) <= 80);

  // 3. 5-column alignment with right-aligned turn/total at 100 cols.
  const aboard: AboardSubagentsResult = {
    shown: [
      {
        id: "1111",
        bucket: 0,
        at: 300,
        name: "Lt. Cmdr. Vesna Eskel",
        task: "Check SSE feed",
        state: { text: "working", tone: "accent" },
        turn: "5s",
        total: "45m",
      },
      {
        id: "2222",
        bucket: 1,
        at: 200,
        name: "Lt. Glyph Bot Quade",
        task: "Fix header times",
        state: { text: "needs you", tone: "warning" },
        turn: "12m",
        total: "1h05m",
      },
      {
        id: "3333",
        bucket: 2,
        at: 100,
        name: "Ensign Tendi",
        task: "Audit logs",
        state: { text: "idle", tone: "dim" },
        turn: "",
        total: "8m",
      },
    ],
    overflow: 0,
    total: 3,
  };
  const wide = renderThreadHeader({
    sessionId: "9af81c3f",
    sessionTitle: "Construct",
    phase: "idle",
    officer: { title: "Glyph Construct" },
    aboard,
    width: 100,
  });
  assert.equal(wide.length, 4);
  const rows100 = wide.slice(1).map(stripAnsi);
  // Task column starts at the exact same display column across all 3 rows.
  const taskCols = [
    rows100[0].indexOf("Check SSE feed"),
    rows100[1].indexOf("Fix header times"),
    rows100[2].indexOf("Audit logs"),
  ];
  assert.equal(taskCols[0], taskCols[1]);
  assert.equal(taskCols[1], taskCols[2]);
  // Right-aligned turn: end of "5s" equals end of "12m".
  assert.equal(rows100[0].indexOf("5s") + 2, rows100[1].indexOf("12m") + 3);
  // Right-aligned total: end of "45m", "1h05m", and "8m" match.
  assert.equal(rows100[0].indexOf("45m") + 3, rows100[1].indexOf("1h05m") + 5);
  assert.equal(rows100[1].indexOf("1h05m") + 5, rows100[2].indexOf("8m") + 2);

  // 4. Below MIN_TIMES_WIDTH (69 cols): times drop, state stays intact, every line <= width.
  const narrow69 = renderThreadHeader({
    sessionId: "9af81c3f",
    sessionTitle: "Construct",
    phase: "idle",
    officer: { title: "Glyph Construct" },
    aboard,
    width: MIN_TIMES_WIDTH - 1,
  });
  for (const line of narrow69) {
    assert.ok(displayWidth(stripAnsi(line)) <= MIN_TIMES_WIDTH - 1);
  }
  assert.ok(!stripAnsi(narrow69[2]).includes("1h05m"));
  assert.ok(stripAnsi(narrow69[2]).includes("needs you"));

  // 5. Very narrow (40 cols): state never cut, name capped, every line <= 40.
  const narrow40 = renderThreadHeader({
    sessionId: "9af81c3f",
    sessionTitle: "Construct",
    phase: "idle",
    officer: { title: "Glyph Construct" },
    aboard,
    width: 40,
  });
  for (const line of narrow40) {
    assert.ok(displayWidth(stripAnsi(line)) <= 40);
  }
  assert.ok(stripAnsi(narrow40[1]).includes("working"));
  assert.ok(stripAnsi(narrow40[2]).includes("needs you"));
  assert.ok(stripAnsi(narrow40[3]).includes("idle"));
});

test("WorkTimeCache: seeding only fires once per displayed session and shutdown clears cache in mj.ts", async () => {
  let transcriptCalls = 0;
  let usageCalls = 0;
  const cache = new WorkTimeCache({
    fetcher: {
      async fetchTranscriptPage(_id, _after, _limit) {
        transcriptCalls++;
        return { next_after_seq: 10, latest_seq: 10, items: [] };
      },
      async fetchUsagePage(_id, _after, _limit) {
        usageCalls++;
        return { next_after_seq: 10, latest_seq: 10, turns: [] };
      },
    },
  });
  await cache.ensureSeeded("s1", { id: "s1", state: "idle" }, 1000);
  // Subsequent ensureSeeded calls are no-ops.
  assert.equal(cache.ensureSeeded("s1", { id: "s1", state: "idle" }, 2000), undefined);
  assert.equal(transcriptCalls, 1);
  assert.equal(usageCalls, 1);

  // Verify mj.ts wires headerClock.stop() in end() and workTimes.clear() in session_shutdown.
  assert.match(MJ_SOURCE, /headerClock\.stop\(\)/);
  assert.match(MJ_SOURCE, /workTimes\.clear\(\)/);
  assert.equal(currentTurnStartedAtMs({ id: "s1", state: "suspended", lifecycle: "suspended", activity_details: { kind: "turn", turn_started_at_ms: 500 } }), null);
});
