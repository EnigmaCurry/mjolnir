// Checker tests for console officer names and aboard sub-agent header rows.
// node --test contrib/pi-mj/header.check.test.ts

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { cleanOfficer, cleanRow } from "./display.ts";
import {
  aboardSubagents,
  entrySpeakerLabel,
  isSubagentAboard,
  MAX_ABOARD_SUBAGENT_ROWS,
  nextSubagentExpiryMs,
  PLAIN_THEME,
  renderThreadHeader,
  resolveSessionOfficer,
  sessionAgentLabel,
  subagentStateLabel,
  truncatePlain,
  type ShipOfficer,
  type SubagentRow,
} from "./header.ts";
import { stampRows, type Stamps } from "./order.ts";
import { applyScrollDelta, buildCopyPickChoices, formatAllEntriesText, routeThreadMouse, type ThreadEntry, type ThreadMouseEvent } from "./thread.ts";

const ESC = "\x1b";
const CONTROL_ONE_LINE = /[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
const T0 = 1_796_952_530_000;

function subRow(id: string, parentId: string, overrides: Partial<SubagentRow> = {}): SubagentRow {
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

/** Approximate East Asian / Emoji display width (wide = 2, combining/ZW = 0, others = 1). */
function displayWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (
      cp === 0x200b ||
      cp === 0x200c ||
      cp === 0x200d ||
      cp === 0xfeff ||
      (cp >= 0x0300 && cp <= 0x036f) ||
      (cp >= 0xfe00 && cp <= 0xfe0f)
    ) {
      continue;
    }
    if (
      (cp >= 0x1100 && cp <= 0x115f) ||
      (cp >= 0x2e80 && cp <= 0xa4cf) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe10 && cp <= 0xfe6f) ||
      (cp >= 0xff01 && cp <= 0xff60) ||
      (cp >= 0x1f300 && cp <= 0x1faff)
    ) {
      width += 2;
    } else {
      width += 1;
    }
  }
  return width;
}

// ---------------------------------------------------------------------------
// 1. Name resolution correctness against live-shaped ship + Mjolnir snapshot
// ---------------------------------------------------------------------------

test("live-shaped snapshot: Construct name never leaks to sub-agents, other sessions, or other consoles", () => {
  const constructId = "9af81c3f02e8ed26db6d9521bde86dff";
  const eskelId = "b36d1ce3a5ee8b7e2cf9670b704959c8";
  const kaitoId = "aa3158fa0a34e4d021650045d526c247";
  const maddoxId = "897a3c9a201ccf0e0b2eecad738d2bda";
  const failedId = "8927ac88000000000000000000000000";
  const otherTopId = "00112233445566778899aabbccddeeff";
  const parkedSubId = "09463008f73a6f2b42333ca97542f671";

  const away = new Map<string, ShipOfficer>([
    [eskelId, { title: "Lt. Cmdr. Vesna Eskel", name: "eskel", place: "Main Bridge, science 2", machine: "m2mini" }],
    [kaitoId, { title: "Lt. Glyph Bot Kaito", name: "kaito", place: "Main Bridge, science 1", machine: "m2mini" }],
    [maddoxId, { title: "Lt. Glyph Bot Maddox", name: "maddox", place: "Cargo Bay", machine: "m2mini" }],
  ]);
  const localPlaces = new Map<string, string>([["construct", "Cargo Bay"]]);

  const constructConsole = { rootSessionId: constructId, consoleOf: "construct", constructSessionId: constructId, localPlaces };
  const officerConsole = { rootSessionId: eskelId, consoleOf: "session", constructSessionId: constructId, localPlaces };
  const plainPi = { constructSessionId: constructId, localPlaces };

  // Construct's own session resolves to Glyph Construct everywhere.
  for (const ctx of [constructConsole, officerConsole, plainPi]) {
    const o = resolveSessionOfficer(constructId, away, ctx);
    assert.equal(o?.title, "Glyph Construct");
    assert.equal(o?.place, "Cargo Bay");
  }

  // Sub-agents (aboard or parked), failed sessions, and other top-level sessions NEVER get "Glyph Construct".
  for (const ctx of [constructConsole, officerConsole, plainPi]) {
    assert.equal(sessionAgentLabel(resolveSessionOfficer(eskelId, away, ctx)), "Lt. Cmdr. Vesna Eskel");
    assert.equal(sessionAgentLabel(resolveSessionOfficer(kaitoId, away, ctx)), "Lt. Glyph Bot Kaito");
    assert.equal(sessionAgentLabel(resolveSessionOfficer(maddoxId, away, ctx)), "Lt. Glyph Bot Maddox");
    assert.equal(sessionAgentLabel(resolveSessionOfficer(failedId, away, ctx)), "Agent");
    assert.equal(sessionAgentLabel(resolveSessionOfficer(otherTopId, away, ctx)), "Agent");
    assert.equal(sessionAgentLabel(resolveSessionOfficer(parkedSubId, away, ctx)), "Agent");
  }
});

// ---------------------------------------------------------------------------
// 2. Untrusted text sanitization across header, rows, and speaker labels
// ---------------------------------------------------------------------------

test("untrusted text: ESC, OSC 52, OSC 8, newlines, tabs, RTL bidi, and very long strings are sanitized", () => {
  const payloads = [
    `${ESC}]52;c;cHduZWQ=\x07`,
    `${ESC}]52;p;ZXZpbA==${ESC}\\`,
    `${ESC}]8;;https://evil.invalid${ESC}\\link${ESC}]8;;${ESC}\\`,
    `${ESC}[2J${ESC}[31m`,
    `${ESC}P1$qm${ESC}\\`,
    "\nsecond\r\nthird\tfourth\x00\x7f\x9b2J",
    "\u202e\u2066\u2069\u200f\u200e\u061c",
    "X".repeat(10_000),
  ];

  for (const hostile of payloads) {
    const off = cleanOfficer({
      title: `Lt. ${hostile} Name`,
      place: `Bridge ${hostile}`,
      machine: `host ${hostile}`,
      task: `Task ${hostile}`,
    });
    const row = cleanRow({
      ...subRow("sub-x", "parent-x", {
        title: `Title ${hostile}`,
        subagent_task_name: `TaskName ${hostile}`,
      }),
      activity: `Act ${hostile}`,
    });
    const aboard = aboardSubagents([row], "parent-x", {
      now: T0,
      officers: new Map([["sub-x", off]]),
      shipAboard: new Set(["sub-x"]),
    });
    const lines = renderThreadHeader({
      sessionId: "9af81c3f02e8ed26",
      sessionTitle: `Session ${hostile}`,
      phase: `working ${hostile}`,
      officer: off,
      aboard,
      width: 60,
      theme: PLAIN_THEME,
    });
    assert.equal(lines.length, 2);
    for (const l of lines) {
      assert.doesNotMatch(l, CONTROL_ONE_LINE, JSON.stringify(l));
      assert.ok(!l.includes("cHduZWQ=") && !l.includes("ZXZpbA==") && !l.includes("evil.invalid"));
      assert.ok([...l].length <= 60);
    }

    const spk = entrySpeakerLabel("agent", "Agent", off.title);
    assert.doesNotMatch(spk, CONTROL_ONE_LINE);
    assert.equal(entrySpeakerLabel("user", "You", off.title), "You");

    const entries: ThreadEntry[] = [
      { id: 1, updated_seq: 1, role: "user", label: "You", lines: ["hi"], glyph: "❯", tone: "user" },
      { id: 2, updated_seq: 2, role: "agent", label: "Agent", lines: ["ok"], glyph: "●", tone: "agent" },
    ];
    const copied = formatAllEntriesText(entries, off.title);
    assert.doesNotMatch(copied, /[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/);
    const picks = buildCopyPickChoices(entries, off.title);
    for (const p of picks) assert.doesNotMatch(p.label, CONTROL_ONE_LINE);
  }
});

// ---------------------------------------------------------------------------
// 3. Aboard rule transitions, many parked sub-agents, small terminals, byte-identity
// ---------------------------------------------------------------------------

test("aboard rule: working -> finished -> working again -> finished (with stampRows)", () => {
  const parent = "p-cycle";
  const stamps: Stamps = new Map();

  const w1 = subRow("c1", parent, { state: "running", lifecycle: "live", chat_phase: "running", last_activity_at_ms: T0 });
  stampRows([w1], stamps, T0);
  assert.equal(isSubagentAboard(w1, { now: T0, stamps, shipAboard: null }), true);

  // Finishes at T0 + 10s
  const p1 = subRow("c1", parent, { state: "parked", lifecycle: "live", chat_phase: "idle", last_activity_at_ms: T0 });
  stampRows([p1], stamps, T0 + 10_000);
  assert.equal(isSubagentAboard(p1, { now: T0 + 70_000, stamps, shipAboard: null }), true, "60s after finishing");
  assert.equal(isSubagentAboard(p1, { now: T0 + 310_000, stamps, shipAboard: null }), false, "5m after finishing");

  // Wakes up and works again at T0 + 400s
  const w2 = subRow("c1", parent, { state: "running", lifecycle: "live", chat_phase: "running", last_activity_at_ms: T0 });
  stampRows([w2], stamps, T0 + 400_000);
  assert.equal(isSubagentAboard(w2, { now: T0 + 400_000, stamps, shipAboard: null }), true, "working again");

  // Finishes a second time at T0 + 450s
  const p2 = subRow("c1", parent, { state: "parked", lifecycle: "live", chat_phase: "idle", last_activity_at_ms: T0 });
  stampRows([p2], stamps, T0 + 450_000);
  assert.equal(isSubagentAboard(p2, { now: T0 + 510_000, stamps, shipAboard: null }), true, "60s after 2nd finish");
  assert.equal(isSubagentAboard(p2, { now: T0 + 750_000, stamps, shipAboard: null }), false, "5m after 2nd finish");
});

test("aboard rule: 50 parked sub-agents produce zero rows, zero count, and header byte-identical to master", () => {
  const parent = "9af81c3f02e8ed26db6d9521bde86dff";
  const parked = Array.from({ length: 50 }, (_, i) =>
    subRow(`old-${i}`, parent, {
      title: `Old task ${i}`,
      state: "parked",
      lifecycle: "live",
      chat_phase: "idle",
      last_activity_at_ms: T0 - (300_000 + i * 60_000),
    }),
  );

  for (const shipAboard of [null, new Set<string>()]) {
    const res = aboardSubagents(parked, parent, { now: T0, shipAboard });
    assert.equal(res.shown.length, 0);
    assert.equal(res.overflow, 0);
    assert.equal(res.total, 0);
    assert.equal(nextSubagentExpiryMs(parked, parent, { now: T0, shipAboard }), null);

    // Byte-identical comparison against master (92d900ad3) mj.ts:3548-3552 renderer.
    const theme = { fg: (c: string, t: string) => `<${c}>${t}</${c}>` };
    const officer: ShipOfficer = { title: "Lt. Cmdr. Vesna Eskel", place: "Main Bridge, science 2", machine: "m2mini" };
    const sessionTitle = "Ratchet";
    const phase = "working";
    const oldMasterHead =
      theme.fg("accent", `◆ ${officer.title ?? "Agent"}`) +
      theme.fg("dim", ` · ${parent.slice(0, 8)} ${sessionTitle} → ${phase}`) +
      (officer.place ? theme.fg("dim", ` · ${officer.place}`) : "") +
      (officer.machine ? theme.fg("dim", ` · ${officer.machine}`) : "");

    const newLines = renderThreadHeader({
      sessionId: parent,
      sessionTitle,
      phase,
      officer,
      aboard: res,
      width: 200,
      theme,
      truncate: (s) => s,
    });
    assert.deepEqual(newLines, [oldMasterHead]);
  }
});

test("aboard rule: ship list answering late switches cleanly from 120s fallback to authoritative shipAboard", () => {
  const parent = "p-late";
  // Finished 30s ago, already left the ship.
  const leftEarly = subRow("s-early", parent, {
    state: "parked",
    lifecycle: "live",
    chat_phase: "idle",
    last_activity_at_ms: T0 - 30_000,
  });
  // Before ship list answers (shipAboard === null): shown via 120s fallback.
  assert.equal(aboardSubagents([leftEarly], parent, { now: T0, shipAboard: null }).total, 1);
  assert.equal(nextSubagentExpiryMs([leftEarly], parent, { now: T0, shipAboard: null }), 90_050);

  // Once ship list answers empty: immediately hidden and fallback timer disarmed.
  assert.equal(aboardSubagents([leftEarly], parent, { now: T0, shipAboard: new Set() }).total, 0);
  assert.equal(nextSubagentExpiryMs([leftEarly], parent, { now: T0, shipAboard: new Set() }), null);
});

test("layout and mouse math: dynamic header height preserves editorStartRow and scroll bounds on 20x60 terminal", () => {
  const rows = 20;
  const width = 60;
  const inputHeight = 1;
  const bodyLength = 100;

  for (const aboardCount of [0, 3, 8, 12]) {
    const subs = Array.from({ length: aboardCount }, (_, i) =>
      subRow(`w-${i}`, "p", { title: `Sub-agent task number ${i} with a long title` }),
    );
    const subBudget = Math.max(0, rows - 4 - inputHeight - 4);
    const maxSubRows = Math.min(MAX_ABOARD_SUBAGENT_ROWS, subBudget);
    const aboard = aboardSubagents(subs, "p", { now: T0, maxRows: maxSubRows });
    const headerLines = renderThreadHeader({
      sessionId: "9af81c3f02e8ed26",
      sessionTitle: "Glyph Construct",
      phase: "idle",
      officer: { title: "Glyph Construct", place: "Cargo Bay" },
      aboard,
      width,
    });
    const topRows = headerLines.length + 1;
    const room = Math.max(1, rows - topRows - inputHeight - 2);
    const editorStartRow = topRows + room + 1;
    const totalRendered = headerLines.length + 1 + room + 1 + inputHeight + 1;
    assert.equal(totalRendered, rows, `aboard=${aboardCount} fits exact 20 rows`);

    // Editor click lands on editorStartRow.
    let forwarded = false;
    const clickEvent: ThreadMouseEvent = {
      type: "click",
      button: "left",
      x: 2,
      y: editorStartRow,
      screenX: 2,
      screenY: editorStartRow,
      width,
      height: rows,
      shift: false,
      alt: false,
      ctrl: false,
    };
    routeThreadMouse(
      clickEvent,
      { editorStartRow, editorHeight: inputHeight },
      {
        forwardToEditor: () => {
          forwarded = true;
          return { handled: true };
        },
        onWheel: () => false,
      },
    );
    assert.equal(forwarded, true, `editor click routed correctly for aboard=${aboardCount}`);

    // Scroll clamps cleanly to bodyLength - room.
    const maxScroll = Math.max(0, bodyLength - room);
    const scrolled = applyScrollDelta(0, 200, maxScroll);
    assert.equal(scrolled.scroll, maxScroll);
  }
});

// ---------------------------------------------------------------------------
// 4. Concrete defect reproducers found by checker
// ---------------------------------------------------------------------------

test("DEFECT 1: readOfficers() must not run synchronous readFileSync on every render/officerOf() call", () => {
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "mj.ts"), "utf8");
  const fnMatch = src.match(/function readOfficers\(\): void \{([\s\S]*?)\n  \}/);
  assert.ok(fnMatch, "readOfficers() found in mj.ts");
  const body = fnMatch[1];
  const syncCallIdx = body.indexOf("readConstructSessionId()");
  const throttleIdx = body.indexOf("Date.now() - officersRead < 3000");
  assert.ok(
    syncCallIdx === -1 || (throttleIdx !== -1 && syncCallIdx > throttleIdx),
    "readConstructSessionId() (readFileSync) runs BEFORE the 3000ms throttle, blocking pi's UI render thread on every frame and every F1 map row",
  );
});

test("DEFECT 2: readLocalPosts() must pass AGENT_FACE_AWAY=0 so agent-face post works when MJ_SESSION_ID is set", () => {
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "mj.ts"), "utf8");
  const postCall = src.match(/execFile\("agent-face",\s*\["post"\][^)]*\)/);
  assert.ok(postCall, "agent-face post execFile call found");
  assert.match(
    postCall[0],
    /AGENT_FACE_AWAY:\s*["']0["']/,
    "agent-face post is refused when MJ_SESSION_ID is set unless AGENT_FACE_AWAY=0 is passed",
  );
});

test("DEFECT 3: freshly-failed aboard sub-agent (state=error, lifecycle=failed, attention=failed) should show 'failed', not 'finishing'", () => {
  // Exact row shape observed live from `mj sessions --all --json` (session 8927ac88).
  const failedSub = subRow("8927ac88", "9af81c3f", {
    title: "Visor must fit every head",
    state: "error",
    lifecycle: "failed",
    chat_phase: "idle",
    attention: "failed",
    last_activity_at_ms: T0 - 30_000,
  });
  const label = subagentStateLabel(failedSub);
  assert.deepEqual(label, { text: "failed", tone: "error" });
});

test("DEFECT 4: truncatePlain and renderThreadHeader must count terminal display width for wide CJK and emoji", () => {
  const cjk = "日本語テスト".repeat(12); // 72 code points, 144 terminal columns
  const emoji = "🚀".repeat(40); // 40 code points, 80 terminal columns

  const cutCjk = truncatePlain(cjk, 60);
  assert.ok(
    displayWidth(cutCjk) <= 60,
    `CJK line overflowed 60 cols: displayWidth=${displayWidth(cutCjk)} (codepoints=${[...cutCjk].length})`,
  );

  const cutEmoji = truncatePlain(emoji, 60);
  assert.ok(
    displayWidth(cutEmoji) <= 60,
    `emoji line overflowed 60 cols: displayWidth=${displayWidth(cutEmoji)} (codepoints=${[...cutEmoji].length})`,
  );

  const row = subRow("sub-wide", "p", { title: cjk });
  const aboard = aboardSubagents([row], "p", {
    now: T0,
    officers: new Map([["sub-wide", { title: "Lt. 🚀🚀🚀" }]]),
    shipAboard: new Set(["sub-wide"]),
  });
  const lines = renderThreadHeader({
    sessionId: "9af81c3f02e8ed26",
    sessionTitle: cjk,
    phase: "working",
    officer: { title: "Glyph Construct" },
    aboard,
    width: 60,
  });
  for (const l of lines) {
    assert.ok(displayWidth(l) <= 60, `header line overflowed 60 cols (displayWidth=${displayWidth(l)}): ${l}`);
  }
});

test("DEFECT 5: small terminal subBudget must account for the overflow line so conversation keeps >= 4 rows", () => {
  // Reproduces mj.ts:3644-3649 + 3731-3732 on a 20-row terminal with a 5-line prompt (or 10-row terminal with 1-line prompt).
  for (const { rows, inputHeight } of [
    { rows: 20, inputHeight: 5 },
    { rows: 10, inputHeight: 1 },
  ]) {
    const subs = Array.from({ length: 10 }, (_, i) => subRow(`w-${i}`, "p", { title: `Task ${i}` }));
    const subBudget = Math.max(0, rows - 4 - inputHeight - 4);
    const maxSubRows = Math.min(MAX_ABOARD_SUBAGENT_ROWS, subBudget);
    const aboard = aboardSubagents(subs, "p", { now: T0, maxRows: maxSubRows });
    const headerLines = renderThreadHeader({
      sessionId: "9af81c3f02e8ed26",
      sessionTitle: "Glyph Construct",
      phase: "idle",
      officer: { title: "Glyph Construct" },
      aboard,
      width: 60,
    });
    const topRows = headerLines.length + 1;
    const room = Math.max(1, rows - topRows - inputHeight - 2);
    assert.ok(
      room >= 4,
      `rows=${rows} input=${inputHeight} subBudget=${subBudget}: headerLines=${headerLines.length} left only room=${room} (< 4) because overflow line exceeded subBudget`,
    );
  }
});

test("DEFECT 6: mj.ts should use entrySpeakerLabel() rather than leaving it dead code with empty-label divergence", () => {
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "mj.ts"), "utf8");
  assert.ok(
    /\bentrySpeakerLabel\(/.test(src),
    "entrySpeakerLabel is exported from header.ts and tested in header.test.ts, but never called in mj.ts",
  );
});
