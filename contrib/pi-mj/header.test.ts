// node --test contrib/pi-mj/header.test.ts (node 23.6 or later: it runs TypeScript itself)
//
// Thread view officer/speaker labels (Task A) and aboard sub-agent header rows (Task B):
// label selection, local Construct resolution, sub-agent view isolation, aboard rules
// (ship list preferred + 120 s Mjolnir fallback), ordering, cap, sanitization, and
// 80-column rendering against a fake session snapshot.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { cleanRow } from "./display.ts";
import {
  ABOARD_LINGER_MS,
  aboardSubagents,
  displayWidth,
  entrySpeakerLabel,
  isSubagentAboard,
  LOCAL_POST_POLL_MS,
  localOfficerTitle,
  MAX_ABOARD_SUBAGENT_ROWS,
  nextSubagentExpiryMs,
  PLAIN_THEME,
  renderThreadHeader,
  resolveSessionOfficer,
  sessionAgentLabel,
  shouldPollLocalPosts,
  subagentStateLabel,
  truncatePlain,
  type ShipOfficer,
  type SubagentRow,
} from "./header.ts";
import { stampRows, type Stamps } from "./order.ts";
import { formatAllEntriesText, type ThreadEntry } from "./thread.ts";

const ESC = "\x1b";
const CONTROL_ONE_LINE = /[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;

const T0 = 1_800_000_000_000;

function subRow(
  id: string,
  parentId: string,
  overrides: Partial<SubagentRow> = {},
): SubagentRow {
  return {
    id,
    title: overrides.title ?? id,
    state: overrides.state ?? "running",
    lifecycle: overrides.lifecycle ?? "live",
    chat_phase: overrides.chat_phase ?? "running",
    subagent_parent_id: parentId,
    last_activity_at_ms: T0,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Task A: officer resolution & speaker labels
// ---------------------------------------------------------------------------

test("label choice: away officer, local Construct console, unknown officer, and sub-agent view", () => {
  const constructId = "9af81c3f02e8ed26db6d9521bde86dff";
  const otherId = "11223344556677889900aabbccddeeff";
  const plainId = "aabbccddeeff00112233445566778899";
  const subAboardId = "897a3c9a201ccf0e0b2eecad738d2bda";
  const subGoneId = "deadbeef00112233445566778899aabb";

  const away = new Map<string, ShipOfficer>([
    [otherId, { title: "Lt. Cmdr. Vesna Eskel", name: "vesna", place: "Main Bridge, ops", machine: "m2mini" }],
    [subAboardId, { title: "Lt. Glyph Bot Quade", name: "quade", place: "Main Bridge, science 1", machine: "m2mini" }],
  ]);
  const localPlaces = new Map<string, string>([["construct", "Main Bridge, the conn"]]);

  // 1. Construct's own console (AGENT_FACE_CONSOLE_OF=construct, MJ_PI_ROOT=constructId):
  //    not in `agent-face away`, yet resolves to "Glyph Construct" with its post.
  const constructCtx = {
    rootSessionId: constructId,
    consoleOf: "construct",
    constructSessionId: constructId,
    localPlaces,
  };
  const constructOfficer = resolveSessionOfficer(constructId, away, constructCtx);
  assert.deepEqual(constructOfficer, {
    title: "Glyph Construct",
    name: "construct",
    place: "Main Bridge, the conn",
    machine: undefined,
  });
  assert.equal(sessionAgentLabel(constructOfficer), "Glyph Construct");
  assert.equal(entrySpeakerLabel("agent", "Agent", constructOfficer?.title), "Glyph Construct");
  assert.equal(entrySpeakerLabel("user", "You", constructOfficer?.title), "You");

  // 2. Construct's session recognized from construct-session file even from plain pi (no AGENT_FACE_CONSOLE_OF).
  const fromPlainPi = resolveSessionOfficer(constructId, away, { constructSessionId: constructId, localPlaces });
  assert.equal(fromPlainPi?.title, "Glyph Construct");
  assert.equal(fromPlainPi?.place, "Main Bridge, the conn");

  // 3. agent-officer session (AGENT_FACE_CONSOLE_OF=session): uses away officer, never fabricates a local one.
  const officerCtx = { rootSessionId: otherId, consoleOf: "session", constructSessionId: constructId };
  const vesna = resolveSessionOfficer(otherId, away, officerCtx);
  assert.equal(sessionAgentLabel(vesna), "Lt. Cmdr. Vesna Eskel");
  assert.equal(entrySpeakerLabel("agent", "Agent", vesna?.title), "Lt. Cmdr. Vesna Eskel");
  assert.equal(entrySpeakerLabel("user", "You", vesna?.title), "You");
  assert.equal(entrySpeakerLabel("tool", "Tool · done", vesna?.title), "Tool · done");

  // 4. Session with no officer still says "Agent"; "You" stays "You"; empty agent label falls back to "Agent".
  const none = resolveSessionOfficer(plainId, away, { rootSessionId: plainId, consoleOf: "session" });
  assert.equal(none, undefined);
  assert.equal(sessionAgentLabel(none), "Agent");
  assert.equal(entrySpeakerLabel("agent", "Agent", undefined), "Agent");
  assert.equal(entrySpeakerLabel("agent", "", undefined), "Agent");
  assert.equal(entrySpeakerLabel("user", "You", undefined), "You");

  // 5. Sub-agent's own view opened from Construct's console: shows THAT sub-agent's
  //    lieutenant name (never inherits "Glyph Construct"), and "Agent" if not aboard.
  const subAboard = resolveSessionOfficer(subAboardId, away, constructCtx);
  assert.equal(sessionAgentLabel(subAboard), "Lt. Glyph Bot Quade");
  assert.equal(entrySpeakerLabel("agent", "Agent", subAboard?.title), "Lt. Glyph Bot Quade");
  assert.equal(entrySpeakerLabel("user", "You", subAboard?.title), "You");

  const subGone = resolveSessionOfficer(subGoneId, away, constructCtx);
  assert.equal(subGone, undefined);
  assert.equal(sessionAgentLabel(subGone), "Agent");
  assert.equal(entrySpeakerLabel("agent", "Agent", undefined), "Agent");
});

test("localOfficerTitle maps native Construct keys and rejects session/empty", () => {
  assert.equal(localOfficerTitle("construct"), "Glyph Construct");
  assert.equal(localOfficerTitle("CONSTRUCT"), "Glyph Construct");
  assert.equal(localOfficerTitle("trevor-construct"), "Trevor Construct");
  assert.equal(localOfficerTitle("harper-construct"), "Harper Construct");
  assert.equal(localOfficerTitle("session"), undefined);
  assert.equal(localOfficerTitle(""), undefined);
  assert.equal(localOfficerTitle(undefined), undefined);
});

test("hostile terminal sequences in officer names, console env, and sub-agent titles are stripped", () => {
  const hostile = `${ESC}]52;c;cHduZWQ=\x07${ESC}[2J\r\u202e`;
  const away = new Map<string, ShipOfficer>([
    ["sub-1", { title: `Lt. ${hostile}Quade`, place: `Bridge${hostile}`, machine: `m2${hostile}` }],
  ]);
  const localOfficer = resolveSessionOfficer("root-1", new Map(), {
    rootSessionId: "root-1",
    consoleOf: `trevor${hostile}-construct`,
    localPlaces: new Map([["trevor-construct", `Engineering${hostile}`]]),
  });
  assert.ok(localOfficer);
  assert.doesNotMatch(localOfficer.title, CONTROL_ONE_LINE);
  assert.doesNotMatch(localOfficer.place ?? "", CONTROL_ONE_LINE);

  const row = cleanRow(subRow("sub-1", "root-1", { title: `Fix ${hostile}bug`, subagent_task_name: `task${hostile}` }));
  assert.doesNotMatch(row.title, CONTROL_ONE_LINE);
  assert.doesNotMatch(row.subagent_task_name ?? "", CONTROL_ONE_LINE);

  const aboard = aboardSubagents([row], "root-1", { now: T0, officers: away, shipAboard: new Set(["sub-1"]) });
  const lines = renderThreadHeader({
    sessionId: "root-1",
    sessionTitle: `Glyph ${hostile}Construct`,
    phase: `idle${hostile}`,
    officer: localOfficer,
    aboard,
    width: 80,
  });
  for (const l of lines) {
    assert.doesNotMatch(l, CONTROL_ONE_LINE, JSON.stringify(l));
    assert.ok(!l.includes("cHduZWQ="));
  }

  // `/copy all` also sanitizes officer names.
  const entries: ThreadEntry[] = [
    { id: 1, updated_seq: 1, role: "user", label: "You", lines: ["Status?"], glyph: "❯", tone: "user" },
    { id: 2, updated_seq: 2, role: "agent", label: "Agent", lines: ["All clear."], glyph: "●", tone: "agent" },
  ];
  const copied = formatAllEntriesText(entries, `Glyph ${hostile}Construct`);
  assert.ok(copied.includes("❯ You\nStatus?"));
  assert.ok(copied.includes("● Glyph Construct\nAll clear."));
  assert.doesNotMatch(copied, /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202e]/);
});

// ---------------------------------------------------------------------------
// Task B: aboard rule (Mjolnir fallback + ship list preference)
// ---------------------------------------------------------------------------

test("aboard rule (Mjolnir fallback): working, finished 60 s ago, finished 5 min ago, parked long ago", () => {
  const parent = "parent-1";
  const working = subRow("s-work", parent, {
    title: "Implement header",
    state: "running",
    lifecycle: "live",
    chat_phase: "running",
    last_activity_at_ms: T0 - 600_000, // started 10 min ago, still working
  });
  const needsYou = subRow("s-ask", parent, {
    title: "Needs approval",
    state: "running",
    lifecycle: "live",
    chat_phase: "idle",
    attention: "needs_input",
    last_activity_at_ms: T0 - 300_000,
  });
  const finished60s = subRow("s-60s", parent, {
    title: "Finished 60s ago",
    state: "parked",
    lifecycle: "stopped",
    chat_phase: "closed",
    last_activity_at_ms: T0 - 60_000,
  });
  const finished120s = subRow("s-120s", parent, {
    title: "Finished 120s ago",
    state: "parked",
    lifecycle: "stopped",
    chat_phase: "closed",
    last_activity_at_ms: T0 - ABOARD_LINGER_MS,
  });
  const finished5m = subRow("s-5m", parent, {
    title: "Finished 5 min ago",
    state: "parked",
    lifecycle: "stopped",
    chat_phase: "closed",
    last_activity_at_ms: T0 - 5 * 60_000,
  });
  const parkedLongAgo = subRow("s-old", parent, {
    title: "Parked yesterday",
    state: "parked",
    lifecycle: "stopped",
    chat_phase: "closed",
    last_activity_at_ms: T0 - 24 * 3600_000,
  });
  const parkedNoTime = subRow("s-notime", parent, {
    title: "Parked without timestamp",
    state: "parked",
    lifecycle: "stopped",
    chat_phase: "closed",
    last_activity_at_ms: undefined,
    updated_at: undefined,
  });
  const otherParentsChild = subRow("s-other", "someone-else", {
    title: "Not our child",
    state: "running",
    lifecycle: "live",
    chat_phase: "running",
  });

  assert.equal(isSubagentAboard(working, { now: T0 }), true);
  assert.equal(isSubagentAboard(needsYou, { now: T0 }), true);
  assert.equal(isSubagentAboard(finished60s, { now: T0 }), true);
  assert.equal(isSubagentAboard(finished120s, { now: T0 }), true);
  assert.equal(isSubagentAboard(finished5m, { now: T0 }), false);
  assert.equal(isSubagentAboard(parkedLongAgo, { now: T0 }), false);
  assert.equal(isSubagentAboard(parkedNoTime, { now: T0 }), false);

  const res = aboardSubagents(
    [working, needsYou, finished60s, finished120s, finished5m, parkedLongAgo, parkedNoTime, otherParentsChild],
    parent,
    { now: T0, shipAboard: null },
  );
  assert.deepEqual(
    res.shown.map((r) => r.id),
    ["s-work", "s-ask", "s-60s", "s-120s"],
  );
  assert.equal(res.total, 4);
  assert.equal(res.overflow, 0);

  // Next expiry in fallback mode points to the earliest lingering row (s-120s expires immediately -> ~50ms).
  assert.equal(nextSubagentExpiryMs([finished60s], parent, { now: T0, shipAboard: null }), 60_050);
  assert.equal(nextSubagentExpiryMs([finished60s], parent, { now: T0, shipAboard: new Set(["s-60s"]) }), null);
});

test("aboard rule prefers the ship's own officer list when available", () => {
  const parent = "parent-1";
  // Parked 30s ago, already beamed out of the ship (absent from shipAboard) -> NOT shown.
  const leftEarly = subRow("s-left", parent, {
    title: "Beamed out early",
    state: "parked",
    lifecycle: "stopped",
    last_activity_at_ms: T0 - 30_000,
  });
  // Parked 180s ago, still aboard on the ship (present in shipAboard) -> SHOWN.
  const stillReporting = subRow("s-report", parent, {
    title: "Still making report",
    state: "parked",
    lifecycle: "stopped",
    last_activity_at_ms: T0 - 180_000,
  });
  // Just spawned & working, not in shipAboard yet -> SHOWN immediately with task name.
  const justSpawned = subRow("s-new", parent, {
    title: "Check shader build",
    subagent_task_name: "Check shader build",
    state: "running",
    lifecycle: "live",
    chat_phase: "running",
  });

  const shipAboard = new Set(["s-report"]);
  const officers = new Map<string, ShipOfficer>([
    ["s-report", { title: "Lt. Glyph Bot Solis", name: "solis" }],
  ]);
  const res = aboardSubagents([leftEarly, stillReporting, justSpawned], parent, {
    now: T0,
    officers,
    shipAboard,
  });
  assert.deepEqual(
    res.shown.map((r) => [r.id, r.name, r.state.text, r.task]),
    [
      ["s-new", "Check shader build", "working", ""],
      ["s-report", "Lt. Glyph Bot Solis", "finishing", "Still making report"],
    ],
  );
});

test("stampRows tracks working -> parked transition time for the 120 s linger window", () => {
  const parent = "parent-1";
  const stamps: Stamps = new Map();
  const child = subRow("s-1", parent, {
    title: "Run tests",
    state: "running",
    lifecycle: "live",
    chat_phase: "running",
    last_activity_at_ms: T0 - 500_000,
  });
  stampRows([child], stamps, T0);
  // Child finishes at T0 + 10_000 (even if its own last_activity_at_ms hasn't moved yet).
  const parked = { ...child, state: "parked", lifecycle: "stopped", chat_phase: "closed" as const };
  stampRows([parked], stamps, T0 + 10_000);

  // 60 s after finishing -> still aboard.
  assert.equal(isSubagentAboard(parked, { now: T0 + 70_000, stamps }), true);
  // 125 s after finishing -> gone.
  assert.equal(isSubagentAboard(parked, { now: T0 + 135_000, stamps }), false);
});

// ---------------------------------------------------------------------------
// Task B: ordering and cap
// ---------------------------------------------------------------------------

test("ordering: working first, then needs-you, then just-finished (newest first in each group)", () => {
  const parent = "p";
  const rows: SubagentRow[] = [
    subRow("fin-old", parent, { title: "fin old", state: "parked", lifecycle: "stopped", last_activity_at_ms: T0 - 90_000 }),
    subRow("fin-new", parent, { title: "fin new", state: "running", lifecycle: "live", chat_phase: "idle", last_activity_at_ms: T0 - 15_000 }),
    subRow("ask-old", parent, { title: "ask old", state: "running", lifecycle: "live", chat_phase: "idle", attention: "needs_input", last_activity_at_ms: T0 - 50_000 }),
    subRow("ask-new", parent, { title: "ask new", state: "running", lifecycle: "live", chat_phase: "idle", attention: "failed", last_activity_at_ms: T0 - 5_000 }),
    subRow("wrk-old", parent, { title: "wrk old", state: "running", lifecycle: "live", chat_phase: "running", last_activity_at_ms: T0 - 40_000 }),
    subRow("wrk-new", parent, { title: "wrk new", state: "running", lifecycle: "live", chat_phase: "running", last_activity_at_ms: T0 - 2_000 }),
  ];

  const res = aboardSubagents(rows, parent, { now: T0, shipAboard: null });
  assert.deepEqual(
    res.shown.map((r) => [r.id, r.state.text]),
    [
      ["wrk-new", "working"],
      ["wrk-old", "working"],
      ["ask-new", "failed"],
      ["ask-old", "needs you"],
      ["fin-new", "idle"],
      ["fin-old", "finishing"],
    ],
  );
});

test("cap: at most 8 rows, then '… N more'; 0 aboard leaves the header untouched", () => {
  const parent = "p";
  // 0 aboard -> exactly 1 header line, identical to before.
  const none = aboardSubagents([], parent, { now: T0 });
  const headerAlone = renderThreadHeader({
    sessionId: "9af81c3f02e8ed26",
    sessionTitle: "Glyph Construct",
    phase: "idle",
    officer: { title: "Glyph Construct", place: "Main Bridge, the conn" },
    aboard: none,
    width: 80,
  });
  assert.deepEqual(headerAlone, ["◆ Glyph Construct · 9af81c3f Glyph Construct → idle · Main Bridge, the conn"]);

  // Exactly 8 aboard -> all 8 shown, no overflow line.
  const eightRows = Array.from({ length: MAX_ABOARD_SUBAGENT_ROWS }, (_, i) =>
    subRow(`w-${i}`, parent, { title: `Task ${i}`, last_activity_at_ms: T0 - i * 1000 }),
  );
  const eight = aboardSubagents(eightRows, parent, { now: T0 });
  assert.equal(eight.shown.length, 8);
  assert.equal(eight.overflow, 0);
  const eightLines = renderThreadHeader({
    sessionId: "9af81c3f02e8ed26",
    sessionTitle: "Glyph Construct",
    phase: "idle",
    officer: { title: "Glyph Construct" },
    aboard: eight,
    width: 80,
  });
  assert.equal(eightLines.length, 9); // 1 header + 8 sub-agents

  // 11 aboard -> 7 shown + "  … 4 more" (8 block lines total, counting overflow inside the cap).
  const elevenRows = Array.from({ length: 11 }, (_, i) =>
    subRow(`w-${i}`, parent, { title: `Task ${i}`, last_activity_at_ms: T0 - i * 1000 }),
  );
  const eleven = aboardSubagents(elevenRows, parent, { now: T0 });
  assert.equal(eleven.shown.length, 7);
  assert.equal(eleven.overflow, 4);
  assert.equal(eleven.total, 11);
  const elevenLines = renderThreadHeader({
    sessionId: "9af81c3f02e8ed26",
    sessionTitle: "Glyph Construct",
    phase: "idle",
    officer: { title: "Glyph Construct" },
    aboard: eleven,
    width: 80,
  });
  assert.equal(elevenLines.length, 9); // 1 header + 7 sub-agents + 1 overflow (8 block lines)
  assert.equal(elevenLines[8], "  … 4 more");
});

test("failed aboard sub-agent shows 'failed' (error tone), never 'finishing'", () => {
  for (const row of [
    subRow("f1", "p", { state: "error", lifecycle: "failed", chat_phase: "idle", attention: "failed" }),
    subRow("f2", "p", { state: "stopped", lifecycle: "failed", chat_phase: "closed" }),
    subRow("f3", "p", { state: "error", lifecycle: "stopped", chat_phase: "closed" }),
  ]) {
    assert.deepEqual(subagentStateLabel(row), { text: "failed", tone: "error" });
  }
});

test("displayWidth and truncatePlain handle CJK, emoji, ZWJ sequences, and combining marks without splitting", () => {
  assert.equal(displayWidth("日本語"), 6);
  assert.equal(displayWidth("🚀"), 2);
  assert.equal(displayWidth("👩‍👩‍👧‍👦"), 2);
  assert.equal(displayWidth("e\u0301"), 1);

  // Combining mark stays attached to its base character when truncated.
  const accented = "e\u0301".repeat(10); // 10 columns
  const cutAccented = truncatePlain(accented, 5);
  assert.equal(displayWidth(cutAccented), 5);
  assert.equal(cutAccented, "e\u0301e\u0301e\u0301e\u0301…");

  // ZWJ family emoji is never split mid-sequence.
  const families = "👩‍👩‍👧‍👦".repeat(10); // 20 columns
  const cutFamilies = truncatePlain(families, 7);
  assert.ok(displayWidth(cutFamilies) <= 7);
  assert.equal(cutFamilies, "👩‍👩‍👧‍👦👩‍👩‍👧‍👦👩‍👩‍👧‍👦…");
  assert.ok(!cutFamilies.endsWith("\u200d…"));
});

// ---------------------------------------------------------------------------
// Direct rendering test at 80 columns with a fake session snapshot
// ---------------------------------------------------------------------------

test("renderThreadHeader: header plus three aboard sub-agent rows at 80 columns", () => {
  const constructId = "9af81c3f02e8ed26db6d9521bde86dff";
  const rows: SubagentRow[] = [
    subRow("sub-fin", constructId, {
      title: "Audit display.ts terminal cleaners and stream boundary handling",
      state: "parked",
      lifecycle: "stopped",
      chat_phase: "closed",
      last_activity_at_ms: T0 - 45_000,
    }),
    subRow("sub-ask", constructId, {
      title: "Confirm shader fallback on Apple M1",
      state: "running",
      lifecycle: "live",
      chat_phase: "idle",
      attention: "needs_input",
      last_activity_at_ms: T0 - 20_000,
    }),
    subRow("sub-wrk", constructId, {
      title: "Console officer names and aboard sub-agent header rows",
      state: "running",
      lifecycle: "live",
      chat_phase: "running",
      last_activity_at_ms: T0 - 5_000,
    }),
    // Parked long ago and gone from ship -> excluded.
    subRow("sub-gone", constructId, {
      title: "Yesterday's build check",
      state: "parked",
      lifecycle: "stopped",
      chat_phase: "closed",
      last_activity_at_ms: T0 - 3600_000,
    }),
  ];
  const away = new Map<string, ShipOfficer>([
    ["sub-wrk", { title: "Lt. Glyph Bot Quade", name: "quade" }],
    ["sub-ask", { title: "Lt. Glyph Bot Abara", name: "abara" }],
    ["sub-fin", { title: "Lt. Glyph Bot Solis", name: "solis" }],
  ]);
  const constructOfficer = resolveSessionOfficer(constructId, away, {
    rootSessionId: constructId,
    consoleOf: "construct",
    localPlaces: new Map([["construct", "Main Bridge, the conn"]]),
  });
  const aboard = aboardSubagents(rows, constructId, {
    now: T0,
    officers: away,
    shipAboard: new Set(away.keys()),
  });
  const rendered = renderThreadHeader({
    sessionId: constructId,
    sessionTitle: "Glyph Construct",
    phase: "idle",
    officer: constructOfficer,
    aboard,
    width: 80,
    theme: PLAIN_THEME,
  });

  assert.equal(rendered.length, 4);
  for (const line of rendered) {
    assert.ok(displayWidth(line) <= 80, `exceeded 80 cols (${displayWidth(line)}): ${line}`);
    assert.doesNotMatch(line, CONTROL_ONE_LINE);
  }
  assert.equal(rendered[0], "◆ Glyph Construct · 9af81c3f Glyph Construct → idle · Main Bridge, the conn");
  assert.equal(rendered[1], "  ↳ Lt. Glyph Bot Quade  working    Console officer names and aboard sub-agent …");
  assert.equal(rendered[2], "  ↳ Lt. Glyph Bot Abara  needs you  Confirm shader fallback on Apple M1");
  assert.equal(rendered[3], "  ↳ Lt. Glyph Bot Solis  finishing  Audit display.ts terminal cleaners and stre…");

  // At 120 columns all three tasks fit untruncated and stay aligned.
  const rendered120 = renderThreadHeader({
    sessionId: constructId,
    sessionTitle: "Glyph Construct",
    phase: "idle",
    officer: constructOfficer,
    aboard,
    width: 120,
    theme: PLAIN_THEME,
  });
  assert.equal(rendered120.length, 4);
  for (const line of rendered120) assert.ok(displayWidth(line) <= 120);
  assert.equal(rendered120[0], "◆ Glyph Construct · 9af81c3f Glyph Construct → idle · Main Bridge, the conn");
  assert.equal(rendered120[1], "  ↳ Lt. Glyph Bot Quade  working    Console officer names and aboard sub-agent header rows");
  assert.equal(rendered120[2], "  ↳ Lt. Glyph Bot Abara  needs you  Confirm shader fallback on Apple M1");
  assert.equal(rendered120[3], "  ↳ Lt. Glyph Bot Solis  finishing  Audit display.ts terminal cleaners and stream boundary handling");
});

test("table alignment: varying name/state lengths, wide CJK/emoji, narrow 60/40 cols, 1 row, and 8 rows + overflow", () => {
  const parent = "9af81c3f02e8ed26db6d9521bde86dff";
  const colOf = (line: string, needle: string): number => {
    const idx = line.indexOf(needle);
    assert.ok(idx >= 0, `expected ${JSON.stringify(needle)} in ${JSON.stringify(line)}`);
    return displayWidth(line.slice(0, idx));
  };

  // 1. Varying name and state lengths align on exact display columns with two-space gutters.
  const mixedRows: SubagentRow[] = [
    subRow("s1", parent, { title: "Short task", state: "running", lifecycle: "live", chat_phase: "running", last_activity_at_ms: T0 - 1_000 }),
    subRow("s2", parent, { title: "Check bridge shaders", state: "running", lifecycle: "live", chat_phase: "idle", attention: "unreachable", last_activity_at_ms: T0 - 2_000 }),
    subRow("s3", parent, { title: "Verify idle row", state: "running", lifecycle: "live", chat_phase: "idle", last_activity_at_ms: T0 - 3_000 }),
    subRow("s4", parent, { title: "Crash triage", state: "error", lifecycle: "failed", chat_phase: "idle", attention: "failed", last_activity_at_ms: T0 - 4_000 }),
  ];
  const mixedOfficers = new Map<string, ShipOfficer>([
    ["s1", { title: "Lt. Hale" }],
    ["s2", { title: "Lt. Glyph Bot Castell" }],
    ["s3", { title: "Ens. Bo" }],
    ["s4", { title: "Lt. Glyph Bot Quade" }],
  ]);
  const mixedAboard = aboardSubagents(mixedRows, parent, {
    now: T0,
    officers: mixedOfficers,
    shipAboard: new Set(mixedOfficers.keys()),
  });
  const mixedLines = renderThreadHeader({
    sessionId: parent,
    sessionTitle: "Glyph Construct",
    phase: "idle",
    officer: { title: "Glyph Construct" },
    aboard: mixedAboard,
    width: 100,
  });
  assert.equal(mixedLines.length, 5);
  // Longest name is "Lt. Glyph Bot Castell" (21 cols) -> state starts at 4 + 21 + 2 = 27.
  // Longest state is "unreachable" (11 cols) -> task starts at 27 + 11 + 2 = 40.
  assert.equal(colOf(mixedLines[1], "working"), 27);
  assert.equal(colOf(mixedLines[2], "unreachable"), 27);
  assert.equal(colOf(mixedLines[3], "idle"), 27);
  assert.equal(colOf(mixedLines[4], "failed"), 27);
  assert.equal(colOf(mixedLines[1], "Short task"), 40);
  assert.equal(colOf(mixedLines[2], "Check bridge shaders"), 40);
  assert.equal(colOf(mixedLines[3], "Verify idle row"), 40);
  assert.equal(colOf(mixedLines[4], "Crash triage"), 40);

  // 2. Wide CJK, emoji, ZWJ sequences, and combining marks stay aligned by display width.
  const wideRows: SubagentRow[] = [
    subRow("w1", parent, { title: "日本語タスク", last_activity_at_ms: T0 - 1_000 }),
    subRow("w2", parent, { title: "Fix e\u0301clair build", state: "running", lifecycle: "live", chat_phase: "idle", attention: "needs_input", last_activity_at_ms: T0 - 2_000 }),
    subRow("w3", parent, { title: "Plain ASCII", last_activity_at_ms: T0 - 3_000 }),
  ];
  const wideOfficers = new Map<string, ShipOfficer>([
    ["w1", { title: "Lt. 🚀太郎" }], // display width 10 (code points 7)
    ["w2", { title: "Lt. 👩‍👩‍👧‍👦 e\u0301" }], // display width 8
    ["w3", { title: "Lt. Glyph Bot Quade" }], // display width 19
  ]);
  const wideAboard = aboardSubagents(wideRows, parent, {
    now: T0,
    officers: wideOfficers,
    shipAboard: new Set(wideOfficers.keys()),
  });
  const wideLines = renderThreadHeader({
    sessionId: parent,
    sessionTitle: "Glyph Construct",
    phase: "idle",
    officer: { title: "Glyph Construct" },
    aboard: wideAboard,
    width: 80,
  });
  // Max name width = 19 -> state at col 25, task at col 36 on every row regardless of CJK/emoji/ZWJ/combining marks.
  assert.equal(colOf(wideLines[1], "working"), 25);
  assert.equal(colOf(wideLines[2], "working"), 25);
  assert.equal(colOf(wideLines[3], "needs you"), 25);
  assert.equal(colOf(wideLines[1], "日本語タスク"), 36);
  assert.equal(colOf(wideLines[2], "Plain ASCII"), 36);
  assert.equal(colOf(wideLines[3], "Fix e\u0301clair build"), 36);

  // 3. Narrow terminal (60 cols): task truncates first; an oversized name caps at 28 cols before state is ever cut.
  const longNameRows: SubagentRow[] = [
    subRow("n1", parent, {
      title: "Investigate intermittent macOS test hang on apple-m1 runner",
      state: "running",
      lifecycle: "live",
      chat_phase: "running",
      last_activity_at_ms: T0 - 1_000,
    }),
    subRow("n2", parent, {
      title: "Confirm shader fallback on Apple M1 with extra detail",
      state: "running",
      lifecycle: "live",
      chat_phase: "idle",
      attention: "needs_input",
      last_activity_at_ms: T0 - 2_000,
    }),
  ];
  const longNameOfficers = new Map<string, ShipOfficer>([
    ["n1", { title: "Lt. Commander Very Long Officer Name Exceeding Cap" }], // 50 cols -> capped to 28
    ["n2", { title: "Lt. Quade" }], // 9 cols
  ]);
  const longNameAboard = aboardSubagents(longNameRows, parent, {
    now: T0,
    officers: longNameOfficers,
    shipAboard: new Set(longNameOfficers.keys()),
  });
  const narrow60 = renderThreadHeader({
    sessionId: parent,
    sessionTitle: "Glyph Construct",
    phase: "idle",
    officer: { title: "Glyph Construct" },
    aboard: longNameAboard,
    width: 60,
  });
  for (const l of narrow60) assert.ok(displayWidth(l) <= 60, `overflow at 60: ${displayWidth(l)} ${l}`);
  // Name capped at 28 -> state at 4 + 28 + 2 = 34, task at 34 + 9 + 2 = 45 (15 cols with ellipsis).
  assert.equal(colOf(narrow60[1], "working"), 34);
  assert.equal(colOf(narrow60[2], "needs you"), 34);
  assert.ok(narrow60[1].endsWith("…"));
  assert.ok(narrow60[2].endsWith("…"));

  // 4. Very narrow terminal (40 cols): name shrinks further so state ("needs you") is NEVER cut.
  const narrow40 = renderThreadHeader({
    sessionId: parent,
    sessionTitle: "Glyph Construct",
    phase: "idle",
    officer: { title: "Glyph Construct" },
    aboard: longNameAboard,
    width: 40,
  });
  for (const l of narrow40) assert.ok(displayWidth(l) <= 40, `overflow at 40: ${displayWidth(l)} ${l}`);
  assert.ok(narrow40[1].includes("working"), `state cut at 40 cols: ${narrow40[1]}`);
  assert.ok(narrow40[2].includes("needs you"), `state cut at 40 cols: ${narrow40[2]}`);
  assert.equal(colOf(narrow40[1], "working"), colOf(narrow40[2], "needs you"));

  // 40 cols with normal 19-col names still keeps name + state intact and truncates task with ellipsis.
  const normal40 = renderThreadHeader({
    sessionId: parent,
    sessionTitle: "Glyph Construct",
    phase: "idle",
    officer: { title: "Glyph Construct" },
    aboard: aboardSubagents(
      [
        subRow("a1", parent, { title: "Console officer names", last_activity_at_ms: T0 - 1_000 }),
        subRow("a2", parent, { title: "Confirm shader", state: "running", lifecycle: "live", chat_phase: "idle", attention: "needs_input", last_activity_at_ms: T0 - 2_000 }),
      ],
      parent,
      {
        now: T0,
        officers: new Map([
          ["a1", { title: "Lt. Glyph Bot Quade" }],
          ["a2", { title: "Lt. Glyph Bot Abara" }],
        ]),
        shipAboard: new Set(["a1", "a2"]),
      },
    ),
    width: 40,
  });
  for (const l of normal40) assert.ok(displayWidth(l) <= 40);
  assert.equal(normal40[1], "  ↳ Lt. Glyph Bot Quade  working    Con…");
  assert.equal(normal40[2], "  ↳ Lt. Glyph Bot Abara  needs you  Con…");

  // 5. One row (with task, and without task — no trailing spaces).
  const oneWithTask = renderThreadHeader({
    sessionId: parent,
    sessionTitle: "Glyph Construct",
    phase: "idle",
    officer: { title: "Glyph Construct" },
    aboard: aboardSubagents(
      [subRow("o1", parent, { title: "Run tests" })],
      parent,
      { now: T0, officers: new Map([["o1", { title: "Lt. Glyph Bot Quade" }]]), shipAboard: new Set(["o1"]) },
    ),
    width: 80,
  });
  assert.equal(oneWithTask[1], "  ↳ Lt. Glyph Bot Quade  working  Run tests");

  const oneNoTask = renderThreadHeader({
    sessionId: parent,
    sessionTitle: "Glyph Construct",
    phase: "idle",
    officer: { title: "Glyph Construct" },
    aboard: aboardSubagents([subRow("o2", parent, { title: "Check shader build", subagent_task_name: "Check shader build" })], parent, { now: T0 }),
    width: 80,
  });
  assert.equal(oneNoTask[1], "  ↳ Check shader build  working");

  // 6. Eight rows (all aligned, no overflow) and 11 rows (7 aligned + "  … 4 more").
  const eightSubs = Array.from({ length: 8 }, (_, i) =>
    subRow(`e-${i}`, parent, {
      title: `Task number ${i}`,
      state: "running",
      lifecycle: "live",
      chat_phase: i === 7 ? "idle" : "running",
      attention: i === 7 ? "needs_input" : undefined,
      last_activity_at_ms: T0 - i * 1_000,
    }),
  );
  const eightOfficers = new Map<string, ShipOfficer>(
    eightSubs.map((r, i) => [r.id, { title: i % 2 === 0 ? `Lt. Bot ${i}` : `Lt. Glyph Bot Longer${i}` }]),
  );
  const eightRendered = renderThreadHeader({
    sessionId: parent,
    sessionTitle: "Glyph Construct",
    phase: "idle",
    officer: { title: "Glyph Construct" },
    aboard: aboardSubagents(eightSubs, parent, { now: T0, officers: eightOfficers, shipAboard: new Set(eightOfficers.keys()) }),
    width: 80,
  });
  assert.equal(eightRendered.length, 9); // 1 header + 8 aligned rows
  const stateCol8 = colOf(eightRendered[1], "working");
  for (let i = 1; i <= 7; i++) assert.equal(colOf(eightRendered[i], "working"), stateCol8);
  assert.equal(colOf(eightRendered[8], "needs you"), stateCol8);

  const elevenSubs = Array.from({ length: 11 }, (_, i) =>
    subRow(`x-${i}`, parent, { title: `Overflow task ${i}`, last_activity_at_ms: T0 - i * 1_000 }),
  );
  const elevenRendered = renderThreadHeader({
    sessionId: parent,
    sessionTitle: "Glyph Construct",
    phase: "idle",
    officer: { title: "Glyph Construct" },
    aboard: aboardSubagents(elevenSubs, parent, { now: T0 }),
    width: 80,
  });
  assert.equal(elevenRendered.length, 9); // 1 header + 7 rows + 1 overflow
  assert.equal(elevenRendered[8], "  … 4 more");
  const stateCol11 = colOf(elevenRendered[1], "working");
  for (let i = 1; i <= 7; i++) assert.equal(colOf(elevenRendered[i], "working"), stateCol11);
});

test("local post poll throttle: 15 s routine cadence and immediate forced refresh", () => {
  assert.equal(LOCAL_POST_POLL_MS, 15_000);
  // First poll runs immediately when needed.
  assert.equal(
    shouldPollLocalPosts({ now: T0, lastReadAt: 0, inFlight: false, noFace: false, needed: true }),
    true,
  );
  // Routine polls inside 15 s are skipped (e.g. every 4 s away tick).
  for (const elapsed of [1_000, 4_000, 8_000, 12_000, 14_999]) {
    assert.equal(
      shouldPollLocalPosts({ now: T0 + elapsed, lastReadAt: T0, inFlight: false, noFace: false, needed: true }),
      false,
      `routine poll at +${elapsed} ms should be throttled`,
    );
  }
  // Routine poll runs again at 15 s.
  assert.equal(
    shouldPollLocalPosts({ now: T0 + 15_000, lastReadAt: T0, inFlight: false, noFace: false, needed: true }),
    true,
  );
  // Forced refresh (away list changed or F3 / /post returned) runs immediately inside 15 s.
  assert.equal(
    shouldPollLocalPosts({ now: T0 + 2_000, lastReadAt: T0, inFlight: false, noFace: false, needed: true, force: true }),
    true,
  );
  // Even forced refresh respects noFace, inFlight, and !needed.
  assert.equal(
    shouldPollLocalPosts({ now: T0 + 20_000, lastReadAt: T0, inFlight: true, noFace: false, needed: true, force: true }),
    false,
  );
  assert.equal(
    shouldPollLocalPosts({ now: T0 + 20_000, lastReadAt: T0, inFlight: false, noFace: true, needed: true, force: true }),
    false,
  );
  assert.equal(
    shouldPollLocalPosts({ now: T0 + 20_000, lastReadAt: T0, inFlight: false, noFace: false, needed: false, force: true }),
    false,
  );
});

test("mj.ts wires local officers, 15 s post throttle with immediate refresh, live guards, and shutdown cleanup", () => {
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "mj.ts"), "utf8");
  assert.match(src, /const CONSOLE_OF = \(process\.env\.AGENT_FACE_CONSOLE_OF \?\? ""\)\.trim\(\)/);
  assert.match(src, /resolveSessionOfficer\(/);
  assert.match(src, /threadRedraw\?\.\(\)/);
  assert.match(src, /redrawOfficers\(\)/);
  assert.match(src, /stampRows\(sessions\.values\(\), stamps, Date\.now\(\)\)/);
  assert.match(src, /renderThreadHeader\(/);
  assert.match(src, /aboardSubagents\(/);
  // 15 s throttle + immediate refresh on away change and after F3 / /post returns.
  assert.match(src, /intervalMs:\s*LOCAL_POST_POLL_MS/);
  assert.match(src, /if \(!same\) \{[\s\S]{0,250}postsRead = 0;\n\s+readLocalPosts\(true\);/);
  assert.match(src, /if \(text === "\/post"\) return handOver\("ship:post", "", "\/post", refreshPostsNow\);/);
  assert.match(src, /if \(matchesKey\(data, "f3"\)\) return handOver\("ship:post", "", "F3", refreshPostsNow\);/);
  // Live guards in both execFile callbacks and cleanup on session_shutdown.
  const postCb = src.match(/execFile\("agent-face",\s*\["post"\][\s\S]{0,260}\n\s+if \(!live\) return;/);
  assert.ok(postCb, "agent-face post callback guards on live");
  const awayCb = src.match(/execFile\("agent-face",\s*\["away"\][\s\S]{0,260}\n\s+if \(!live\) return;/);
  assert.ok(awayCb, "agent-face away callback guards on live");
  const shutdown = src.match(/pi\.on\("session_shutdown", async \(\) => \{([\s\S]*?)\n  \}\);/);
  assert.ok(shutdown, "session_shutdown handler found");
  assert.match(shutdown[1], /clearInterval\(officersTimer\)/);
  assert.match(shutdown[1], /threadClose\?\.\(\)/);
});
