// Run with:
//   PATH="$(dirname "$(mise which node)"):$PATH" node --test contrib/pi-mj/worktime.test.ts

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  aboardSubagents,
  displayWidth,
  isRedundantSessionTitle,
  MIN_TIMES_WIDTH,
  renderThreadHeader,
  type SubagentRow,
} from "./header.ts";
import {
  computeSessionTokens,
  createHeaderClock,
  currentTurnStartedAtMs,
  formatDuration,
  formatTimeCell,
  formatTokens,
  isTurnStartItem,
  sumTranscriptWorkMs,
  USAGE_SUMMARY_ONLY_AFTER_SEQ,
  WorkTimeCache,
  type HeaderClockTimers,
  type TranscriptItemWire,
  type TranscriptPageWire,
  type UsagePageWire,
  type WorkTimeRow,
} from "./worktime.ts";

const T0 = Date.UTC(2026, 11, 10, 22, 0, 0);

function subRow(id: string, parentId: string, overrides: Partial<SubagentRow & WorkTimeRow> = {}): SubagentRow & WorkTimeRow {
  return {
    id,
    title: `Task ${id}`,
    state: "running",
    lifecycle: "live",
    chat_phase: "running",
    subagent_parent_id: parentId,
    last_activity_at_ms: T0,
    ...overrides,
  };
}

test("formatDuration formats seconds, minutes, hours, days, and clamps invalid inputs", () => {
  assert.equal(formatDuration(-5000), "0s");
  assert.equal(formatDuration(Number.NaN), "0s");
  assert.equal(formatDuration(0), "0s");
  assert.equal(formatDuration(999), "0s");
  assert.equal(formatDuration(45_000), "45s");
  assert.equal(formatDuration(59_999), "59s");
  assert.equal(formatDuration(60_000), "1m");
  assert.equal(formatDuration(12 * 60_000 + 34_000), "12m");
  assert.equal(formatDuration(59 * 60_000 + 59_000), "59m");
  assert.equal(formatDuration(60 * 60_000), "1h00m");
  assert.equal(formatDuration(65 * 60_000 + 20_000), "1h05m");
  assert.equal(formatDuration((23 * 60 + 59) * 60_000), "23h59m");
  assert.equal(formatDuration(24 * 60 * 60_000), "1d00h");
  assert.equal(formatDuration((2 * 24 + 5) * 60 * 60_000 + 40 * 60_000), "2d05h");
});

test("currentTurnStartedAtMs reads activity_details, falls back to activity_state, and returns null when idle or stopped", () => {
  assert.equal(currentTurnStartedAtMs(undefined), null);
  assert.equal(
    currentTurnStartedAtMs({
      id: "s1",
      state: "running",
      lifecycle: "live",
      activity_details: { kind: "turn", turn_started_at_ms: T0 - 45_000 },
    }),
    T0 - 45_000,
  );
  // Tool-only harness without explicit turn wrapper uses step_started_at_ms.
  assert.equal(
    currentTurnStartedAtMs({
      id: "s2",
      state: "running",
      lifecycle: "live",
      activity_details: { kind: "step", step_started_at_ms: T0 - 15_000 },
    }),
    T0 - 15_000,
  );
  // Idle, background, and lifecycle details report no active turn even if activity_state were stale.
  assert.equal(
    currentTurnStartedAtMs({
      id: "s3",
      state: "running",
      lifecycle: "live",
      activity_details: { kind: "idle", idle_since_ms: T0 - 5_000 },
      activity_state: { state: "turn", started_at_ms: T0 - 10_000 },
    }),
    null,
  );
  assert.equal(
    currentTurnStartedAtMs({
      id: "s4",
      state: "running",
      lifecycle: "live",
      activity_details: { kind: "background", background_started_at_ms: T0 - 30_000 },
    }),
    null,
  );
  // Fallback to activity_state (including unknown -> last_known unwrap).
  assert.equal(
    currentTurnStartedAtMs({
      id: "s5",
      state: "running",
      lifecycle: "live",
      activity_state: { state: "unknown", last_known: { state: "turn", started_at_ms: T0 - 20_000 } },
    }),
    T0 - 20_000,
  );
  // Parked / stopped / non-live / closed never report an active turn.
  for (const stopped of [
    { id: "p1", state: "parked", lifecycle: "live", activity_details: { kind: "turn", turn_started_at_ms: T0 - 5_000 } },
    { id: "p2", state: "stopped", lifecycle: "stopped", activity_details: { kind: "turn", turn_started_at_ms: T0 - 5_000 } },
    { id: "p3", state: "running", lifecycle: "live", chat_phase: "closed", activity_details: { kind: "turn", turn_started_at_ms: T0 - 5_000 } },
  ]) {
    assert.equal(currentTurnStartedAtMs(stopped), null);
  }
});

test("sumTranscriptWorkMs sums user and harness turns, uses /usage completion for tool-ending turns, ignores idle notices, and excludes open turn", () => {
  assert.equal(isTurnStartItem({ role: "user", stable_id: "user:1" }), true);
  assert.equal(isTurnStartItem({ role: "user", stable_id: "elicitation-reply:1" }), false);
  assert.equal(isTurnStartItem({ role: "system", stable_id: "harness-turn:wake-1" }), true);
  assert.equal(isTurnStartItem({ role: "system", stable_id: "system:mailbox:delivered:1" }), false);

  // Deliberately unsorted (as update_ordinal ordering can place updated agent items later).
  const items: TranscriptItemWire[] = [
    // Turn 1: user prompt at +0s, agent last chunk at +30s, then unrelated mailbox notice during idle gap at +500s.
    { stable_id: "agent:1", position: 2, seq: 15, role: "agent", created_at_ms: T0 + 5_000, last_changed_at_ms: T0 + 30_000 },
    { stable_id: "user:1", position: 1, seq: 1, role: "user", created_at_ms: T0, last_changed_at_ms: T0 },
    { stable_id: "system:mailbox:delivered:9", position: 3, seq: 16, role: "system", created_at_ms: T0 + 500_000, last_changed_at_ms: T0 + 500_000 },
    // Turn 2: autonomous harness-turn at +600s, ended via tool call (handback) with no agent text; /usage has exact completed_at_ms at +690s (90s).
    { stable_id: "harness-turn:wake-2", position: 10, seq: 20, role: "system", created_at_ms: T0 + 600_000, last_changed_at_ms: T0 + 600_000 },
    // Turn 3: interrupted user turn at +1000s, interrupted at +1020s (20s), no usage record.
    { stable_id: "user:3", position: 20, seq: 30, role: "user", created_at_ms: T0 + 1_000_000, last_changed_at_ms: T0 + 1_000_000 },
    { stable_id: "system:turn-interrupted:3", position: 22, seq: 32, role: "system", created_at_ms: T0 + 1_020_000, last_changed_at_ms: T0 + 1_020_000 },
    // Turn 4: currently open turn started at +1200s (must be excluded when activeTurnStartMs matches).
    { stable_id: "user:4", position: 30, seq: 40, role: "user", created_at_ms: T0 + 1_200_000, last_changed_at_ms: T0 + 1_200_000 },
    { stable_id: "agent:4", position: 31, seq: 41, role: "agent", created_at_ms: T0 + 1_205_000, last_changed_at_ms: T0 + 1_215_000 },
  ];
  const usageTurns = [
    { command_id: "cmd-1", turn_start_position: 1, completed_ordinal: 2, completed_at_ms: T0 + 35_000 }, // 35s
    { command_id: "cmd-2", turn_start_position: 10, completed_ordinal: 14, completed_at_ms: T0 + 690_000 }, // 90s
  ];

  // With Turn 4 open: Turn 1 (35s) + Turn 2 (90s) + Turn 3 (20s) = 145s.
  const whileOpen = sumTranscriptWorkMs(items, usageTurns, T0 + 1_200_000);
  assert.equal(whileOpen.completedMs, 145_000);
  assert.equal(whileOpen.openTurnStartMs, T0 + 1_200_000);
  assert.equal(whileOpen.maxCompletedStartMs, T0 + 1_000_000);

  // When idle (no active turn): Turn 4 also counts (15s) -> 160s.
  const whenIdle = sumTranscriptWorkMs(items, usageTurns, null);
  assert.equal(whenIdle.completedMs, 160_000);
  assert.equal(whenIdle.openTurnStartMs, null);
});

test("WorkTimeCache seeds once per session, adds live turn time without refetching, and keeps total when idle", async () => {
  let transcriptFetches = 0;
  let usageFetches = 0;
  let updates = 0;

  const cache = new WorkTimeCache({
    fetcher: {
      async fetchTranscriptPage(_id, afterSeq): Promise<TranscriptPageWire> {
        transcriptFetches += 1;
        assert.equal(afterSeq, 0);
        return {
          next_after_seq: 10,
          latest_seq: 10,
          items: [
            { stable_id: "user:1", position: 1, seq: 1, role: "user", created_at_ms: T0 - 600_000, last_changed_at_ms: T0 - 600_000 },
            { stable_id: "agent:1", position: 2, seq: 2, role: "agent", created_at_ms: T0 - 590_000, last_changed_at_ms: T0 - 300_000 }, // 5m completed
            { stable_id: "user:2", position: 3, seq: 3, role: "user", created_at_ms: T0 - 45_000, last_changed_at_ms: T0 - 45_000 }, // open turn
          ],
        };
      },
      async fetchUsagePage(): Promise<UsagePageWire> {
        usageFetches += 1;
        return {
          next_after_seq: 2,
          latest_seq: 2,
          turns: [{ turn_start_position: 1, completed_ordinal: 2, completed_at_ms: T0 - 300_000 }],
        };
      },
    },
    onUpdate: () => {
      updates += 1;
    },
  });

  const activeRow: WorkTimeRow = {
    id: "sess-a",
    state: "running",
    lifecycle: "live",
    activity_details: { kind: "turn", turn_started_at_ms: T0 - 45_000 },
  };

  // Before seeding finishes, snapshot shows approximate live turn time ("≥45s").
  const p1 = cache.ensureSeeded("sess-a", activeRow, T0);
  const whileLoading = cache.snapshot("sess-a", activeRow, T0);
  assert.equal(whileLoading.turnText, "45s");
  assert.equal(whileLoading.totalText, "≥45s");
  assert.equal(whileLoading.approximate, true);

  // Repeated ensureSeeded calls never trigger a second fetch.
  assert.equal(cache.ensureSeeded("sess-a", activeRow, T0 + 1_000), undefined);
  await p1;
  assert.equal(transcriptFetches, 1);
  assert.equal(usageFetches, 1);
  assert.equal(updates, 1);
  assert.equal(cache.statusOf("sess-a"), "seeded");

  // Snapshot after seeding: 5m completed + 45s live = 5m45s -> "5m" (exact, no "≥").
  const at0 = cache.snapshot("sess-a", activeRow, T0);
  assert.equal(at0.turnText, "45s");
  assert.equal(at0.totalText, "5m");
  assert.equal(at0.approximate, false);

  // Advance clock by 20s -> turn is 65s ("1m"), total is 6m05s ("6m"), still zero refetches.
  const at20 = cache.snapshot("sess-a", activeRow, T0 + 20_000);
  assert.equal(at20.turnText, "1m");
  assert.equal(at20.totalText, "6m");
  assert.equal(cache.ensureSeeded("sess-a", activeRow, T0 + 20_000), undefined);
  assert.equal(transcriptFetches, 1);

  // Turn finishes at T0 + 75s (turn lasted 2m = 120s). Observe idle row: turn becomes blank, total kept at 7m!
  const idleRow: WorkTimeRow = {
    id: "sess-a",
    state: "running",
    lifecycle: "live",
    activity_details: { kind: "idle", idle_since_ms: T0 + 75_000 },
  };
  cache.observeRow(idleRow, T0 + 75_000);
  const idleSnap = cache.snapshot("sess-a", idleRow, T0 + 120_000);
  assert.equal(idleSnap.turnMs, null);
  assert.equal(idleSnap.turnText, "");
  assert.equal(idleSnap.totalMs, 420_000);
  assert.equal(idleSnap.totalText, "7m");
  assert.equal(idleSnap.approximate, false);
  assert.equal(transcriptFetches, 1);
});

test("WorkTimeCache falls back honestly with leading '≥' when history fetch fails or truncates", async () => {
  const failing = new WorkTimeCache({
    fetcher: {
      async fetchTranscriptPage(): Promise<TranscriptPageWire> {
        throw new Error("503 unavailable");
      },
    },
  });
  const active: WorkTimeRow = {
    id: "sess-fail",
    state: "running",
    lifecycle: "live",
    activity_details: { kind: "turn", turn_started_at_ms: T0 - 30_000 },
  };
  await failing.ensureSeeded("sess-fail", active, T0);
  assert.equal(failing.statusOf("sess-fail"), "fallback");
  assert.equal(failing.snapshot("sess-fail", active, T0).turnText, "30s");
  assert.equal(failing.snapshot("sess-fail", active, T0).totalText, "≥30s");

  // Turn finishes at T0 + 30s (60s total) -> idle still shows "≥1m", blank turn.
  const idle: WorkTimeRow = {
    id: "sess-fail",
    state: "running",
    lifecycle: "live",
    activity_details: { kind: "idle", idle_since_ms: T0 + 30_000 },
  };
  failing.observeRow(idle, T0 + 30_000);
  assert.equal(failing.snapshot("sess-fail", idle, T0 + 90_000).turnText, "");
  assert.equal(failing.snapshot("sess-fail", idle, T0 + 90_000).totalText, "≥1m");

  // Multi-page truncation at maxPages=2 also marks total approximate with "≥".
  let pagesRead = 0;
  const truncated = new WorkTimeCache({
    maxPages: 2,
    pageLimit: 2,
    fetcher: {
      async fetchTranscriptPage(_id, afterSeq): Promise<TranscriptPageWire> {
        pagesRead += 1;
        return {
          next_after_seq: afterSeq + 2,
          latest_seq: 100,
          items: [
            { stable_id: `user:${pagesRead}`, position: pagesRead * 10, seq: afterSeq + 1, role: "user", created_at_ms: T0 - 200_000 + pagesRead * 60_000, last_changed_at_ms: T0 - 200_000 + pagesRead * 60_000 },
            { stable_id: `agent:${pagesRead}`, position: pagesRead * 10 + 1, seq: afterSeq + 2, role: "agent", created_at_ms: T0 - 190_000 + pagesRead * 60_000, last_changed_at_ms: T0 - 170_000 + pagesRead * 60_000 },
          ],
        };
      },
    },
  });
  await truncated.ensureSeeded("sess-trunc", { id: "sess-trunc", state: "running", lifecycle: "live", activity_details: { kind: "idle" } }, T0);
  assert.equal(pagesRead, 2);
  const snap = truncated.snapshot("sess-trunc", { id: "sess-trunc", state: "running", lifecycle: "live", activity_details: { kind: "idle" } }, T0);
  assert.equal(snap.approximate, true);
  assert.equal(snap.totalText, "≥1m");
});

test("WorkTimeCache avoids double-counting or dropping a turn that closes while seeding is in flight", async () => {
  let resolveSeed!: (p: TranscriptPageWire) => void;
  const cache = new WorkTimeCache({
    fetcher: {
      fetchTranscriptPage(): Promise<TranscriptPageWire> {
        return new Promise((resolve) => {
          resolveSeed = resolve;
        });
      },
    },
  });

  const turn2Start = T0 - 30_000;
  const active: WorkTimeRow = {
    id: "sess-race",
    state: "running",
    lifecycle: "live",
    activity_details: { kind: "turn", turn_started_at_ms: turn2Start },
  };
  const seedPromise = cache.ensureSeeded("sess-race", active, T0);

  // Turn 2 finishes at T0 + 30s (60s duration) BEFORE the seed resolves.
  const idle: WorkTimeRow = {
    id: "sess-race",
    state: "running",
    lifecycle: "live",
    activity_details: { kind: "idle", idle_since_ms: T0 + 30_000 },
  };
  cache.observeRow(idle, T0 + 30_000);

  // Seed returns a snapshot taken BEFORE Turn 2 committed (only Turn 1 = 120s).
  resolveSeed({
    next_after_seq: 2,
    latest_seq: 2,
    items: [
      { stable_id: "user:1", position: 1, seq: 1, role: "user", created_at_ms: T0 - 500_000, last_changed_at_ms: T0 - 500_000 },
      { stable_id: "agent:1", position: 2, seq: 2, role: "agent", created_at_ms: T0 - 490_000, last_changed_at_ms: T0 - 380_000 }, // 2m
    ],
  });
  await seedPromise;

  // Turn 1 (2m) + folded Turn 2 (1m) = 3m.
  assert.equal(cache.snapshot("sess-race", idle, T0 + 40_000).totalMs, 180_000);
  assert.equal(cache.snapshot("sess-race", idle, T0 + 40_000).totalText, "3m");
});

test("createHeaderClock ticks at most once per second with fake time, skips unchanged minutes, and stops when idle", () => {
  let fakeNow = T0;
  let active = false;
  const turnStart = T0 - 45_000; // starts at 45s
  let ticks = 0;
  let scheduledFn: (() => void) | null = null;
  let scheduledMs = 0;
  let clearCount = 0;

  const timers: HeaderClockTimers = {
    setInterval(fn, ms) {
      scheduledFn = fn;
      scheduledMs = ms;
      return { id: 1 };
    },
    clearInterval() {
      scheduledFn = null;
      clearCount += 1;
    },
  };

  const clock = createHeaderClock({
    now: () => fakeNow,
    hasActiveTurn: () => active,
    clockSignature: (now) => (active ? formatDuration(now - turnStart) : ""),
    onTick: () => {
      ticks += 1;
    },
    timers,
  });

  // Idle: does not arm an interval.
  clock.sync();
  assert.equal(clock.isRunning(), false);
  assert.equal(scheduledFn, null);

  // Becomes active at 45s -> arms 1000ms interval.
  active = true;
  clock.sync();
  assert.equal(clock.isRunning(), true);
  assert.equal(scheduledMs, 1000);
  assert.equal(ticks, 0);

  // Same second (45.4s): tick fires, signature still "45s" -> no redundant render.
  fakeNow = T0 + 400;
  scheduledFn!();
  assert.equal(ticks, 0);

  // Next second (46s): signature flips "45s" -> "46s" -> 1 render.
  fakeNow = T0 + 1_000;
  scheduledFn!();
  assert.equal(ticks, 1);

  // Cross into 1m (60s): flips "46s" -> "1m" -> render #2.
  fakeNow = T0 + 15_000;
  scheduledFn!();
  assert.equal(ticks, 2);

  // Next 10 seconds inside 1m (70s): still "1m" -> zero extra renders!
  for (let s = 1; s <= 10; s++) {
    fakeNow = T0 + 15_000 + s * 1_000;
    scheduledFn!();
  }
  assert.equal(ticks, 2);

  // Minute boundary (120s -> "2m"): render #3.
  fakeNow = T0 + 75_000;
  scheduledFn!();
  assert.equal(ticks, 3);

  // Goes idle: next sync stops and clears interval immediately.
  active = false;
  clock.sync();
  assert.equal(clock.isRunning(), false);
  assert.equal(clearCount, 1);
  assert.equal(scheduledFn, null);
});

test("renderThreadHeader: 5-column alignment (name, state, turn, total, task), officer times, wide chars, and narrow degradation", () => {
  const parent = "9af81c3f02e8ed26db6d9521bde86dff";
  const rows = [
    subRow("s1", parent, {
      title: "Add turn and total work-time columns to pi-mj header",
      state: "running",
      chat_phase: "running",
      last_activity_at_ms: T0 - 1_000,
    }),
    subRow("s2", parent, {
      title: "Verify Go 3.3.0 viewer feed and usage APIs",
      state: "running",
      chat_phase: "running",
      last_activity_at_ms: T0 - 2_000,
    }),
    subRow("s3", parent, {
      title: "Review ODN-DS fleet record timestamps",
      state: "running",
      chat_phase: "idle",
      attention: "needs_input",
      last_activity_at_ms: T0 - 5_000,
    }),
    subRow("s4", parent, {
      title: "Check header column alignment on narrow panes",
      state: "parked",
      chat_phase: "idle",
      last_activity_at_ms: T0 - 40_000,
    }),
  ];
  const officers = new Map([
    ["s1", { title: "Lt. Glyph Bot Quade" }],
    ["s2", { title: "Lt. Maren Solberg" }],
    ["s3", { title: "Ens. Tavi Olin" }],
    ["s4", { title: "Lt. Dax" }],
  ]);
  const fakeTimes = new Map<string, { turn: string; total: string; tokens?: string }>([
    ["s1", { turn: "45s", total: "12m", tokens: "276k" }],
    ["s2", { turn: "12m", total: "1h05m", tokens: "783k" }],
    ["s3", { turn: "", total: "24m", tokens: "12.3k" }],
    ["s4", { turn: "", total: "8m", tokens: "950" }],
  ]);

  const aboard = aboardSubagents(rows, parent, {
    now: T0,
    officers,
    shipAboard: new Set(["s1", "s2", "s3", "s4"]),
    workTimes: (r) => fakeTimes.get(r.id),
  });

  // 100 columns: officer line shows own turn/total and tokens; all 5 sub-agent columns aligned cleanly.
  const at100 = renderThreadHeader({
    sessionId: parent,
    sessionTitle: "Glyph Construct",
    phase: "working",
    officer: { title: "Glyph Construct", place: "Cargo Bay", machine: "m2mini" },
    workTime: { turn: "3m", total: "2h14m", tokens: "≥1.9M" },
    aboard,
    width: 100,
  });
  assert.equal(at100.length, 5);
  assert.match(at100[0], /◆ Glyph Construct · m2mini · 9af81c3f → working · 3m\/2h14m · ≥1\.9M tok · Cargo Bay/);
  for (const line of at100) assert.ok(displayWidth(line) <= 100, `overflow at 100: ${line}`);

  // All 4 sub-agent rows align state, time, tokens, and task at the exact same display-width columns.
  const sub100 = at100.slice(1);
  const stateCols = sub100.map((l) => displayWidth(l.slice(0, l.search(/(working|needs you|finishing)/))));
  assert.equal(new Set(stateCols).size, 1, `state misaligned:\n${sub100.join("\n")}`);
  const taskCols = sub100.map((l) => displayWidth(l.slice(0, l.search(/(Add turn|Verify Go|Review ODN|Check header)/))));
  assert.equal(new Set(taskCols).size, 1, `task misaligned:\n${sub100.join("\n")}`);
  // Combined time cells right-aligned ("45s/12m", "12m/1h05m", "24m", "8m").
  const timeEndCols = [
    displayWidth(sub100[0].slice(0, sub100[0].indexOf("45s/12m") + 7)),
    displayWidth(sub100[1].slice(0, sub100[1].indexOf("12m/1h05m") + 9)),
    displayWidth(sub100[2].slice(0, sub100[2].indexOf("24m") + 3)),
    displayWidth(sub100[3].slice(0, sub100[3].indexOf("8m") + 2)),
  ];
  assert.equal(new Set(timeEndCols).size, 1, `time right-edge misaligned:\n${sub100.join("\n")}`);
  // Token cells right-aligned ("276k", "783k", "12.3k", "950").
  const tokEndCols = [
    displayWidth(sub100[0].slice(0, sub100[0].indexOf("276k") + 4)),
    displayWidth(sub100[1].slice(0, sub100[1].indexOf("783k") + 4)),
    displayWidth(sub100[2].slice(0, sub100[2].indexOf("12.3k") + 5)),
    displayWidth(sub100[3].slice(0, sub100[3].indexOf("950") + 3)),
  ];
  assert.equal(new Set(tokEndCols).size, 1, `tokens right-edge misaligned:\n${sub100.join("\n")}`);

  // Officer idle: blank turn, total kept as "· total 2h14m · 45.6k tok".
  const idleHead = renderThreadHeader({
    sessionId: parent,
    sessionTitle: "Glyph Construct",
    phase: "idle",
    officer: { title: "Glyph Construct", place: "Cargo Bay" },
    workTime: { turn: "", total: "2h14m", tokens: "45.6k" },
    aboard: { shown: [], overflow: 0, total: 0 },
    width: 100,
  });
  assert.match(idleHead[0], /→ idle · total 2h14m · 45\.6k tok · Cargo Bay/);

  // 75 columns: keeps time and tokens, truncates task first with ellipsis.
  const at75 = renderThreadHeader({
    sessionId: parent,
    sessionTitle: "Glyph Construct",
    phase: "working",
    officer: { title: "Glyph Construct" },
    workTime: { turn: "3m", total: "2h14m", tokens: "45.6k" },
    aboard,
    width: 75,
  });
  for (const line of at75) assert.ok(displayWidth(line) <= 75, `overflow at 75: ${line}`);
  assert.ok(at75[1].includes("45s/12m") && at75[1].includes("276k") && at75[1].endsWith("…"));
  assert.ok(at75[2].includes("12m/1h05m") && at75[2].includes("783k"));

  // 68 and 60 columns (< MIN_TIMES_WIDTH = 70): drops time and tokens BEFORE capping name!
  assert.equal(MIN_TIMES_WIDTH, 70);
  for (const w of [68, 60]) {
    const narrow = renderThreadHeader({
      sessionId: parent,
      sessionTitle: "Glyph Construct",
      phase: "working",
      officer: { title: "Glyph Construct" },
      aboard,
      width: w,
    });
    for (const line of narrow) assert.ok(displayWidth(line) <= w, `overflow at ${w}: ${line}`);
    assert.ok(narrow[1].includes("Lt. Glyph Bot Quade"), `name stays uncapped at ${w} cols`);
    assert.ok(!narrow[1].includes("45s/12m") && !narrow[1].includes("276k"), `time/tokens dropped at ${w} cols`);
    assert.ok(!narrow[2].includes("1h05m") && !narrow[2].includes("783k"));
    assert.ok(narrow[1].includes("Add turn"), `task stays visible at ${w} cols`);
  }

  // 72 columns (>= 70) with an oversized 35-col name: keeping times would squeeze task below 12 cols
  // (4 + 35 + 2 + 7 + 2 + 3 + 2 + 5 + 2 + 12 = 74 > 72), so turn/total drop BEFORE capping name at 28!
  const longNameRows = [
    subRow("ln1", parent, { title: "Long task description that needs room to display cleanly" }),
  ];
  const longNameAboard = aboardSubagents(longNameRows, parent, {
    now: T0,
    officers: new Map([["ln1", { title: "Lt. Cmdr. Bartholomew Featherstoneh" }]]), // 35 cols
    shipAboard: new Set(["ln1"]),
    workTimes: () => ({ turn: "12m", total: "1h05m" }),
  });
  const at72Long = renderThreadHeader({
    sessionId: parent,
    sessionTitle: "Construct",
    phase: "working",
    officer: { title: "Glyph Construct" },
    aboard: longNameAboard,
    width: 72,
  });
  assert.ok(displayWidth(at72Long[1]) <= 72);
  assert.ok(at72Long[1].includes("Lt. Cmdr. Bartholomew Featherstoneh"), "times dropped before capping 35-col name");
  assert.ok(!at72Long[1].includes("1h05m"));

  // 40 columns: drops turn/total and shrinks name before state is ever cut.
  const at40 = renderThreadHeader({
    sessionId: parent,
    sessionTitle: "Construct",
    phase: "working",
    officer: { title: "Glyph Construct" },
    aboard: longNameAboard,
    width: 40,
  });
  assert.ok(displayWidth(at40[1]) <= 40);
  assert.ok(at40[1].includes("working"), "state is never cut at 40 cols");

  // Wide CJK + emoji alignment across 5 columns.
  const wideRows = [
    subRow("w1", parent, { title: "Alpha task" }),
    subRow("w2", parent, { title: "Beta task" }),
  ];
  const wideAboard = aboardSubagents(wideRows, parent, {
    now: T0,
    officers: new Map([
      ["w1", { title: "Lt. 日本語" }], // 10 cols
      ["w2", { title: "Lt. 🚀🚀" }], // 8 cols
    ]),
    shipAboard: new Set(["w1", "w2"]),
    workTimes: (r) => (r.id === "w1" ? { turn: "5s", total: "10m" } : { turn: "12m", total: "1h05m" }),
  });
  const wideRendered = renderThreadHeader({
    sessionId: parent,
    sessionTitle: "Wide",
    phase: "working",
    officer: { title: "Glyph Construct" },
    aboard: wideAboard,
    width: 100,
  });
  const wideTaskCols = wideRendered
    .slice(1)
    .map((l) => displayWidth(l.slice(0, l.search(/(Alpha|Beta)/))));
  assert.equal(new Set(wideTaskCols).size, 1, `wide 5-col misaligned:\n${wideRendered.join("\n")}`);
});

test("mj.ts wires WorkTimeCache, 1 Hz headerClock with cleanup, fallback reset on reconnect, role=agent omission, and Row activity fields", () => {
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "mj.ts"), "utf8");
  assert.match(src, /activity_details\?:\s*ActivityDetailsWire/);
  assert.match(src, /activity_state\?:\s*ActivityStateWire/);
  assert.match(src, /new WorkTimeCache\(/);
  assert.match(src, /opts\?\.includeAgent === false \? "role=user&role=system" : "role=user&role=agent&role=system"/);
  assert.match(src, /workTimes\.resetFallbacks\(\)/);
  assert.match(src, /workTimes\.observeRow\(/);
  assert.match(src, /workTimes\.ensureSeeded\(/);
  assert.match(src, /workTimes\.snapshot\(/);
  assert.match(src, /createHeaderClock\(/);
  assert.match(src, /headerClock\.sync\(\)/);
  assert.match(src, /headerClock\.stop\(\)/);
  assert.match(src, /workTimes\.clear\(\)/);
});

test("mid-turn steering: skips active turn + steering prompts, absorbs completed steered turns without false '≥'", () => {
  // Active turn 2 started at T0, steered twice mid-turn (T0+60s, T0+120s).
  // Completed turn 1 started at pos 10, steered at pos 15, ended in /usage at completed_ordinal 20 (90s).
  const items: TranscriptItemWire[] = [
    { stable_id: "user:1", position: 10, seq: 10, role: "user", created_at_ms: T0 - 400_000, last_changed_at_ms: T0 - 400_000 },
    { stable_id: "user:1-steer", position: 15, seq: 15, role: "user", created_at_ms: T0 - 360_000, last_changed_at_ms: T0 - 360_000 },
    { stable_id: "user:2", position: 100, seq: 100, role: "user", created_at_ms: T0, last_changed_at_ms: T0 },
    { stable_id: "agent:2a", position: 110, seq: 110, role: "agent", created_at_ms: T0 + 40_000, last_changed_at_ms: T0 + 40_000 },
    { stable_id: "user:2-steer-1", position: 120, seq: 120, role: "user", created_at_ms: T0 + 60_000, last_changed_at_ms: T0 + 60_000 },
    { stable_id: "agent:2b", position: 130, seq: 130, role: "agent", created_at_ms: T0 + 100_000, last_changed_at_ms: T0 + 100_000 },
    { stable_id: "user:2-steer-2", position: 140, seq: 140, role: "user", created_at_ms: T0 + 120_000, last_changed_at_ms: T0 + 120_000 },
  ];
  const usage = [{ turn_start_position: 10, completed_ordinal: 20, completed_at_ms: T0 - 310_000 }];
  const res = sumTranscriptWorkMs(items, usage, T0);
  assert.equal(res.completedMs, 90_000);
  assert.equal(res.openTurnStartMs, T0);
  assert.equal(res.hasUncountedTurn, false, "steering prompt inside completed turn 1 must not trigger false '≥'");
});

test("uncounted non-/usage tool-only turns mark total approximate ('≥') and role='message' counts as a turn work item", async () => {
  // Completed turn with NO /usage and NO work item (e.g. tool-only turn omitted by role filter): must set hasUncountedTurn=true.
  const toolOnlyItems: TranscriptItemWire[] = [
    { stable_id: "user:1", position: 10, seq: 10, role: "user", created_at_ms: T0 - 300_000, last_changed_at_ms: T0 - 300_000 },
    { stable_id: "user:2", position: 20, seq: 20, role: "user", created_at_ms: T0 - 120_000, last_changed_at_ms: T0 - 120_000 },
  ];
  const usageForTurn1 = [{ turn_start_position: 10, completed_ordinal: 15, completed_at_ms: T0 - 240_000 }];
  const summed = sumTranscriptWorkMs(toolOnlyItems, usageForTurn1, null);
  assert.equal(summed.completedMs, 60_000);
  assert.equal(summed.hasUncountedTurn, true);

  // role="message" within a turn counts as a turn work item.
  const msgItems: TranscriptItemWire[] = [
    { stable_id: "user:1", position: 10, seq: 10, role: "user", created_at_ms: T0 - 300_000, last_changed_at_ms: T0 - 300_000 },
    { stable_id: "message:1", position: 12, seq: 12, role: "message", created_at_ms: T0 - 255_000, last_changed_at_ms: T0 - 255_000 },
  ];
  const msgSummed = sumTranscriptWorkMs(msgItems, [], null);
  assert.equal(msgSummed.completedMs, 45_000);
  assert.equal(msgSummed.hasUncountedTurn, false);

  // WorkTimeCache surfaces hasUncountedTurn as approximate ("≥"), never silently low.
  const cache = new WorkTimeCache({
    fetcher: {
      async fetchUsagePage() {
        return { next_after_seq: 15, latest_seq: 15, turns: usageForTurn1 };
      },
      async fetchTranscriptPage() {
        return { next_after_seq: 20, latest_seq: 20, items: toolOnlyItems };
      },
    },
  });
  const idleRow: WorkTimeRow = { id: "s-uncounted", state: "running", lifecycle: "live", activity_details: { kind: "idle" } };
  await cache.ensureSeeded("s-uncounted", idleRow, T0);
  const snap = cache.snapshot("s-uncounted", idleRow, T0);
  assert.equal(snap.approximate, true);
  assert.equal(snap.totalText, "≥1m");
});

test("WorkTimeCache omits role=agent when /usage is non-empty, includes it when /usage is empty, and resetFallbacks recovers on reconnect", async () => {
  const includeAgentSeen: Array<boolean | undefined> = [];
  let failOnce = true;

  const cache = new WorkTimeCache({
    fetcher: {
      async fetchUsagePage(id) {
        if (id === "with-usage") {
          return {
            next_after_seq: 15,
            latest_seq: 15,
            turns: [{ turn_start_position: 10, completed_ordinal: 15, completed_at_ms: T0 - 240_000 }],
          };
        }
        return { next_after_seq: 0, latest_seq: 0, turns: [] };
      },
      async fetchTranscriptPage(id, _after, _limit, opts) {
        includeAgentSeen.push(opts?.includeAgent);
        if (id === "transient" && failOnce) {
          failOnce = false;
          throw new Error("503 restarting");
        }
        return {
          next_after_seq: 15,
          latest_seq: 15,
          items: [
            { stable_id: "user:1", position: 10, seq: 10, role: "user", created_at_ms: T0 - 300_000, last_changed_at_ms: T0 - 300_000 },
            ...(opts?.includeAgent !== false
              ? [{ stable_id: "agent:1", position: 15, seq: 15, role: "agent", created_at_ms: T0 - 240_000, last_changed_at_ms: T0 - 240_000 }]
              : []),
          ],
        };
      },
    },
  });

  const idle = (id: string): WorkTimeRow => ({ id, state: "running", lifecycle: "live", activity_details: { kind: "idle" } });

  // Non-empty /usage -> includeAgent: false.
  await cache.ensureSeeded("with-usage", idle("with-usage"), T0);
  assert.equal(includeAgentSeen[0], false);
  assert.equal(cache.snapshot("with-usage", idle("with-usage"), T0).totalText, "1m");

  // Empty /usage -> includeAgent: true.
  await cache.ensureSeeded("empty-usage", idle("empty-usage"), T0);
  assert.equal(includeAgentSeen[1], true);
  assert.equal(cache.snapshot("empty-usage", idle("empty-usage"), T0).totalText, "1m");

  // Transient error -> fallback ("≥"), then resetFallbacks() on SSE reconnect re-seeds cleanly (without touching already-seeded sessions).
  await cache.ensureSeeded("transient", idle("transient"), T0);
  assert.equal(cache.statusOf("transient"), "fallback");
  assert.equal(cache.resetFallbacks(), 1);
  assert.equal(cache.statusOf("transient"), "unseeded");
  assert.equal(cache.statusOf("with-usage"), "seeded");
  await cache.ensureSeeded("transient", idle("transient"), T0);
  assert.equal(cache.statusOf("transient"), "seeded");
  assert.equal(cache.snapshot("transient", idle("transient"), T0).totalText, "1m");
  assert.equal(cache.snapshot("transient", idle("transient"), T0).approximate, false);
});

test("renderThreadHeader: officer line at 80 columns truncates title first so phase, time, tokens, place, and host stay visible", () => {
  const empty = { shown: [], overflow: 0, total: 0 };
  // With a 41-char title + 79-char fixed suffix (Bridge · m2mini): title gives way before any metadata is clipped.
  const at80 = renderThreadHeader({
    sessionId: "9af81c3f02e8ed26",
    sessionTitle: "Long working task title that should truncate first",
    phase: "working",
    officer: { title: "Lt. Dax", place: "Bridge", machine: "exocomp01" },
    workTime: { turn: "4m", total: "1h43m", tokens: "45.6k" },
    aboard: empty,
    width: 80,
  });
  assert.equal(at80.length, 1);
  assert.ok(displayWidth(at80[0]) <= 80, `overflowed 80 cols: ${at80[0]}`);
  assert.ok(at80[0].includes("◆ Lt. Dax · exocomp01 · 9af81c3f "), `lead clipped: ${at80[0]}`);
  assert.ok(at80[0].includes("→ working · 4m/1h43m · 45.6k tok · Bridge"), `suffix was clipped: ${at80[0]}`);
  assert.ok(at80[0].includes("…"), `title should be truncated with ellipsis: ${at80[0]}`);

  // Even when Construct's fixed line fills 80 cols, title drops first so phase, time, tokens, and host stay visible.
  const construct80 = renderThreadHeader({
    sessionId: "9af81c3f02e8ed26",
    sessionTitle: "Long working task title that drops when tight",
    phase: "working",
    officer: { title: "Glyph Construct", place: "Bridge", machine: "m2mini" },
    workTime: { turn: "4m", total: "1h43m", tokens: "45.6k" },
    aboard: empty,
    width: 80,
  });
  assert.ok(displayWidth(construct80[0]) <= 80);
  assert.ok(construct80[0].includes("◆ Glyph Construct · m2mini · 9af81c3f"), `Construct lead clipped: ${construct80[0]}`);
  assert.ok(construct80[0].includes("→ working · 4m/1h43m · 45.6k tok · Bridge"), `Construct suffix clipped: ${construct80[0]}`);
});

test("formatTokens and formatTimeCell format compactly across boundaries", () => {
  assert.equal(formatTokens(-10), "0");
  assert.equal(formatTokens(Number.NaN), "0");
  assert.equal(formatTokens(0), "0");
  assert.equal(formatTokens(950), "950");
  assert.equal(formatTokens(999), "999");
  assert.equal(formatTokens(1_000), "1.0k");
  assert.equal(formatTokens(12_340), "12.3k");
  assert.equal(formatTokens(99_949), "99.9k");
  assert.equal(formatTokens(99_950), "100k");
  assert.equal(formatTokens(850_000), "850k");
  assert.equal(formatTokens(999_499), "999k");
  assert.equal(formatTokens(999_500), "1.0M");
  assert.equal(formatTokens(1_234_567), "1.2M");
  assert.equal(formatTokens(100_000_000), "100M");
  assert.equal(formatTokens(1_200_000_000), "1.2B");

  assert.equal(formatTimeCell("49m", "1h23m"), "49m/1h23m");
  assert.equal(formatTimeCell("49m", "≥1h23m"), "49m/≥1h23m");
  assert.equal(formatTimeCell("", "1h23m"), "1h23m");
  assert.equal(formatTimeCell("", "≥1h23m"), "≥1h23m");
  assert.equal(formatTimeCell("49m", ""), "49m");
  assert.equal(formatTimeCell("", ""), "");
});

test("computeSessionTokens handles Claude, Gemini/Antigravity, DSH, missing, and odd usage records", () => {
  // 1. Live Construct (Claude): uncached input + output + cache_write, partial 181/192 -> ≥1.9M.
  const construct = computeSessionTokens(
    {
      input_tokens: { tokens: 91_026, reported_turns: 181 },
      output_tokens: { tokens: 479_527, reported_turns: 181 },
      cached_write_tokens: { tokens: 1_342_140, reported_turns: 181 },
      cached_read_tokens: { tokens: 316_520_352, reported_turns: 181 },
      total_tokens: { tokens: 318_433_045, reported_turns: 181 },
    },
    { recorded_turns: 192, full_turn_reports: 181, missing_reports: 11, unfinished_turns: 0 },
  );
  assert.deepEqual(construct, { tokens: 1_912_693, approximate: true });
  assert.equal(formatTokens(construct!.tokens), "1.9M");

  // 2. Live Claude sub-agent (09463008): complete 2/2 -> 276k, exact.
  const claudeSub = computeSessionTokens(
    {
      input_tokens: { tokens: 3_109, reported_turns: 2 },
      output_tokens: { tokens: 62_613, reported_turns: 2 },
      cached_write_tokens: { tokens: 209_981, reported_turns: 2 },
      cached_read_tokens: { tokens: 11_234_713, reported_turns: 2 },
      total_tokens: { tokens: 11_510_416, reported_turns: 2 },
    },
    { recorded_turns: 2, full_turn_reports: 2, missing_reports: 0, unfinished_turns: 0 },
  );
  assert.deepEqual(claudeSub, { tokens: 275_703, approximate: false });
  assert.equal(formatTokens(claudeSub!.tokens), "276k");

  // 3. Live Gemini/Antigravity sub-agent (0258bee4): input + output (includes thought) + 0 cache_write -> 783k, exact.
  const geminiSub = computeSessionTokens(
    {
      input_tokens: { tokens: 629_213, reported_turns: 2 },
      output_tokens: { tokens: 153_677, reported_turns: 2 },
      thought_tokens: { tokens: 60_076, reported_turns: 2 },
      cached_write_tokens: { tokens: 0, reported_turns: 2 },
      cached_read_tokens: { tokens: 27_819_734, reported_turns: 2 },
      total_tokens: { tokens: 28_602_624, reported_turns: 2 },
    },
    { recorded_turns: 2, full_turn_reports: 2, missing_reports: 0, unfinished_turns: 0 },
  );
  assert.deepEqual(geminiSub, { tokens: 782_890, approximate: false });
  assert.equal(formatTokens(geminiSub!.tokens), "783k");

  // 4. Live DSH sub-agent (e5e0d66b): input includes cached_read (input+output==total) -> excludes cache_read -> 118k!
  const dshSub = computeSessionTokens(
    {
      input_tokens: { tokens: 4_396_239, reported_turns: 1 },
      output_tokens: { tokens: 36_897, reported_turns: 1 },
      cached_write_tokens: { tokens: 0, reported_turns: 1 },
      cached_read_tokens: { tokens: 4_314_880, reported_turns: 1 },
      total_tokens: { tokens: 4_433_136, reported_turns: 1 },
    },
    { recorded_turns: 1, full_turn_reports: 1, missing_reports: 0, unfinished_turns: 0 },
  );
  assert.deepEqual(dshSub, { tokens: 118_256, approximate: false });
  assert.equal(formatTokens(dshSub!.tokens), "118k");

  // 5. Running session with unfinished_turns=1 (its own active turn) is NOT approximate; idle with unfinished_turns=1 IS.
  const covActive = { recorded_turns: 7, full_turn_reports: 7, unfinished_turns: 1 };
  const sampleTotals = {
    input_tokens: { tokens: 10_000, reported_turns: 7 },
    output_tokens: { tokens: 2_300, reported_turns: 7 },
    total_tokens: { tokens: 12_300, reported_turns: 7 },
  };
  assert.equal(computeSessionTokens(sampleTotals, covActive, true)?.approximate, false);
  assert.equal(computeSessionTokens(sampleTotals, covActive, false)?.approximate, true);

  // 6. Missing / empty / zero-report records return null (blank cell).
  assert.equal(computeSessionTokens(undefined, undefined), null);
  assert.equal(computeSessionTokens({}, { recorded_turns: 2, full_turn_reports: 0, missing_reports: 2 }), null);
  assert.equal(computeSessionTokens(sampleTotals, { recorded_turns: 2, full_turn_reports: 0 }), null);

  // 7. Odd record: total_tokens absent, or partial counter reported_turns < full_turn_reports.
  const noTotal = computeSessionTokens(
    {
      input_tokens: { tokens: 400, reported_turns: 2 },
      output_tokens: { tokens: 550, reported_turns: 1 },
    },
    { recorded_turns: 2, full_turn_reports: 2 },
  );
  assert.deepEqual(noTotal, { tokens: 950, approximate: true });
});

test("WorkTimeCache refreshes tokens once per completed turn via summary-only /usage, zero per tick", async () => {
  const usageCalls: Array<{ afterSeq: number; limit: number }> = [];
  let turnCount = 1;
  let updates = 0;

  const cache = new WorkTimeCache({
    fetcher: {
      async fetchTranscriptPage() {
        return {
          next_after_seq: 10,
          latest_seq: 10,
          items: [
            { stable_id: "user:1", position: 1, seq: 1, role: "user", created_at_ms: T0 - 120_000, last_changed_at_ms: T0 - 120_000 },
          ],
        };
      },
      async fetchUsagePage(_id, afterSeq, limit) {
        usageCalls.push({ afterSeq, limit });
        return {
          next_after_seq: 10,
          latest_seq: 10,
          turns:
            afterSeq === 0
              ? [{ turn_start_position: 1, completed_ordinal: 2, completed_at_ms: T0 - 60_000 }]
              : [],
          totals: {
            input_tokens: { tokens: turnCount * 10_000, reported_turns: turnCount },
            output_tokens: { tokens: turnCount * 2_300, reported_turns: turnCount },
            cached_write_tokens: { tokens: 0, reported_turns: turnCount },
            cached_read_tokens: { tokens: turnCount * 500_000, reported_turns: turnCount },
            total_tokens: { tokens: turnCount * 512_300, reported_turns: turnCount },
          },
          coverage: { recorded_turns: turnCount, full_turn_reports: turnCount, unfinished_turns: 0 },
        };
      },
    },
    onUpdate: () => {
      updates += 1;
    },
  });

  const active1: WorkTimeRow = {
    id: "tok-1",
    state: "running",
    lifecycle: "live",
    activity_details: { kind: "turn", turn_started_at_ms: T0 },
  };

  // Initial seed fetches /usage once (populates tokens at zero extra request cost).
  await cache.ensureSeeded("tok-1", active1, T0 + 10_000);
  assert.equal(usageCalls.length, 1);
  assert.deepEqual(usageCalls[0], { afterSeq: 0, limit: 1000 });
  assert.equal(cache.snapshot("tok-1", active1, T0 + 10_000).tokensText, "12.3k");
  assert.equal(cache.snapshot("tok-1", active1, T0 + 10_000).timeText, "10s/1m");

  // Repeated ticks / renders while turn runs make ZERO /usage requests.
  for (let s = 1; s <= 15; s++) {
    assert.equal(cache.ensureSeeded("tok-1", active1, T0 + (10 + s) * 1_000), undefined);
    cache.snapshot("tok-1", active1, T0 + (10 + s) * 1_000);
  }
  assert.equal(usageCalls.length, 1);

  // Turn completes -> observeRow marks tokens dirty -> next ensureSeeded sends ONE summary-only /usage request!
  turnCount = 2;
  const idle1: WorkTimeRow = {
    id: "tok-1",
    state: "running",
    lifecycle: "live",
    activity_details: { kind: "idle", idle_since_ms: T0 + 30_000 },
  };
  cache.observeRow(idle1, T0 + 30_000);
  await cache.ensureSeeded("tok-1", idle1, T0 + 30_000);
  assert.equal(usageCalls.length, 2);
  assert.deepEqual(usageCalls[1], { afterSeq: USAGE_SUMMARY_ONLY_AFTER_SEQ, limit: 1 });
  assert.equal(cache.snapshot("tok-1", idle1, T0 + 30_000).tokensText, "24.6k");
  assert.equal(updates, 2);

  // Subsequent idle renders send ZERO requests.
  assert.equal(cache.ensureSeeded("tok-1", idle1, T0 + 60_000), undefined);
  assert.equal(usageCalls.length, 2);
});

test("isRedundantSessionTitle and renderThreadHeader omit redundant or empty session titles on officer and sub-agent views", () => {
  const empty = { shown: [], overflow: 0, total: 0 };

  // Equal, equal-but-for-case/whitespace, rank-stripped, and empty -> redundant (omitted).
  assert.equal(isRedundantSessionTitle("Glyph Construct", "Glyph Construct"), true);
  assert.equal(isRedundantSessionTitle("  glyph construct  ", "Glyph Construct"), true);
  assert.equal(isRedundantSessionTitle("Vesna Eskel", "Lt. Cmdr. Vesna Eskel"), true);
  assert.equal(isRedundantSessionTitle("glyph bot quade", "Lt. Glyph Bot Quade"), true);
  assert.equal(isRedundantSessionTitle("", "Glyph Construct"), true);
  assert.equal(isRedundantSessionTitle("   ", undefined), true);

  // Differing or no officer -> kept.
  assert.equal(isRedundantSessionTitle("Ratchet", "Lt. Cmdr. Vesna Eskel"), false);
  assert.equal(isRedundantSessionTitle("Fix header tokens", "Lt. Glyph Bot Quade"), false);
  assert.equal(isRedundantSessionTitle("Glyph Construct", undefined), false);

  // Rendered officer line: equal -> omits duplicate title.
  const dup = renderThreadHeader({
    sessionId: "9af81c3f02e8ed26",
    sessionTitle: "Glyph Construct",
    phase: "needs you",
    officer: { title: "Glyph Construct", place: "Main Bridge, science 1" },
    workTime: { turn: "", total: "≥1h45m", tokens: "≥1.9M" },
    aboard: empty,
    width: 120,
  });
  assert.equal(dup[0], "◆ Glyph Construct · 9af81c3f → needs you · total ≥1h45m · ≥1.9M tok · Main Bridge, science 1");

  // Equal-but-for-case -> omitted.
  const caseDup = renderThreadHeader({
    sessionId: "9af81c3f02e8ed26",
    sessionTitle: "  glyph construct ",
    phase: "idle",
    officer: { title: "Glyph Construct" },
    aboard: empty,
    width: 120,
  });
  assert.equal(caseDup[0], "◆ Glyph Construct · 9af81c3f → idle");

  // Sub-agent own view: rank-stripped match omitted, differing task title kept.
  const subSame = renderThreadHeader({
    sessionId: "1e568d8100000000",
    sessionTitle: "Glyph Bot Quade",
    phase: "working",
    officer: { title: "Lt. Glyph Bot Quade" },
    aboard: empty,
    width: 120,
  });
  assert.equal(subSame[0], "◆ Lt. Glyph Bot Quade · 1e568d81 → working");

  const subDiff = renderThreadHeader({
    sessionId: "1e568d8100000000",
    sessionTitle: "Fix header tokens",
    phase: "working",
    officer: { title: "Lt. Glyph Bot Quade" },
    aboard: empty,
    width: 120,
  });
  assert.equal(subDiff[0], "◆ Lt. Glyph Bot Quade · 1e568d81 Fix header tokens → working");

  // Differing officer & title (e.g. Vesna Eskel / Ratchet) -> keeps both.
  const diff = renderThreadHeader({
    sessionId: "9af81c3f02e8ed26",
    sessionTitle: "Ratchet",
    phase: "working",
    officer: { title: "Lt. Cmdr. Vesna Eskel" },
    aboard: empty,
    width: 120,
  });
  assert.equal(diff[0], "◆ Lt. Cmdr. Vesna Eskel · 9af81c3f Ratchet → working");

  // Empty title -> omits title with no double space.
  const blank = renderThreadHeader({
    sessionId: "9af81c3f02e8ed26",
    sessionTitle: "   ",
    phase: "idle",
    officer: { title: "Lt. Cmdr. Vesna Eskel" },
    aboard: empty,
    width: 120,
  });
  assert.equal(blank[0], "◆ Lt. Cmdr. Vesna Eskel · 9af81c3f → idle");
});

test("two short completed turns back to back within 10 s before the active turn are both counted", () => {
  // Turn 1: T0 .. T0+2s (2 s), Turn 2: T0+3s .. T0+6s (3 s), Active Turn 3: T0+8s (with mid-turn steer at T0+30s).
  // All three start within 8 s (< 10 s tolerance) of activeTurnStartMs.
  const items: TranscriptItemWire[] = [
    { stable_id: "user:short-1", position: 10, seq: 10, role: "user", created_at_ms: T0, last_changed_at_ms: T0 },
    { stable_id: "agent:short-1", position: 12, seq: 12, role: "agent", created_at_ms: T0 + 2_000, last_changed_at_ms: T0 + 2_000 },
    { stable_id: "user:short-2", position: 20, seq: 20, role: "user", created_at_ms: T0 + 3_000, last_changed_at_ms: T0 + 3_000 },
    { stable_id: "agent:short-2", position: 22, seq: 22, role: "agent", created_at_ms: T0 + 6_000, last_changed_at_ms: T0 + 6_000 },
    { stable_id: "user:active-3", position: 30, seq: 30, role: "user", created_at_ms: T0 + 8_000, last_changed_at_ms: T0 + 8_000 },
    { stable_id: "agent:active-3", position: 32, seq: 32, role: "agent", created_at_ms: T0 + 20_000, last_changed_at_ms: T0 + 20_000 },
    { stable_id: "user:active-3-steer", position: 35, seq: 35, role: "user", created_at_ms: T0 + 30_000, last_changed_at_ms: T0 + 30_000 },
  ];
  const usage = [
    { turn_start_position: 10, completed_ordinal: 12, completed_at_ms: T0 + 2_000 },
    { turn_start_position: 20, completed_ordinal: 22, completed_at_ms: T0 + 6_000 },
  ];

  // With /usage records: both short turns counted (2s + 3s = 5s), active turn 3 + steer skipped.
  const withUsage = sumTranscriptWorkMs(items, usage, T0 + 8_000);
  assert.equal(withUsage.completedMs, 5_000);
  assert.equal(withUsage.openTurnStartMs, T0 + 8_000);
  assert.equal(withUsage.hasUncountedTurn, false);

  // Without /usage records: Turn 3 is closer to activeTurnStartMs than Turn 1 and Turn 2, so both still count (5s).
  const withoutUsage = sumTranscriptWorkMs(items, [], T0 + 8_000);
  assert.equal(withoutUsage.completedMs, 5_000);
  assert.equal(withoutUsage.openTurnStartMs, T0 + 8_000);
  assert.equal(withoutUsage.hasUncountedTurn, false);

  // Also when Turn 3 has not landed in SQLite yet, /usage ends <= activeTurnStartMs keep both short turns counted.
  const beforeActiveLanded = sumTranscriptWorkMs(items.slice(0, 4), usage, T0 + 8_000);
  assert.equal(beforeActiveLanded.completedMs, 5_000);
  assert.equal(beforeActiveLanded.openTurnStartMs, null);
  assert.equal(beforeActiveLanded.hasUncountedTurn, false);
});
