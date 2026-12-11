import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { classifyFrame, FeedModel, HEALTHY_STREAM_MS, KNOWN_IGNORED_FRAME_KINDS, ReconnectBackoff, SseParser } from "./feed.ts";

interface TestRow {
  id: string;
  title: string;
  workspace_id: string;
  state: string;
  lifecycle?: string;
  subagent_parent_id?: string | null;
}

function sseBlock(event: string, data: unknown, id?: string): string {
  const lines: string[] = [];
  if (event) lines.push(`event: ${event}`);
  if (id) lines.push(`id: ${id}`);
  lines.push(`data: ${typeof data === "string" ? data : JSON.stringify(data)}`);
  return `${lines.join("\n")}\n\n`;
}

test("v3.3.0 recorded-style sequence: snapshot -> decision_cards_* -> delta -> unknown -> delta keeps model exact and logs unknown once", () => {
  const debugLogs: string[] = [];
  const parser = new SseParser({ debug: (m) => debugLogs.push(m) });
  const model = new FeedModel<TestRow>({ debug: (m) => debugLogs.push(m) });

  const stream = [
    sseBlock(
      "runtime",
      {
        kind: "snapshot",
        cursor: { alert_sequence: 0, incarnation: "inc-330", sequence: 1 },
        snapshot: {
          workspaces: [{ id: "ws-1", name: "mjolnir" }],
          sessions: [
            { id: "s1", title: "Root", workspace_id: "ws-1", state: "running", lifecycle: "live" },
            { id: "s2", title: "Worker", workspace_id: "ws-1", state: "running", lifecycle: "live", subagent_parent_id: "s1" },
          ],
        },
        conversation_versions: { s1: { latest_seq: 10, presentation_key: "p1" } },
      },
      "inc-330:1",
    ),
    // Immediately after snapshot, v3.3.0 emits decision_cards_reset -> cards -> decision_cards_synced on event: runtime.
    sseBlock("runtime", { kind: "decision_cards_reset" }, "inc-330:1"),
    sseBlock("runtime", { kind: "decision_card", card: { decision_id: "dc-1", session_id: "s1" } }, "inc-330:1"),
    sseBlock("runtime", { kind: "decision_cards_synced" }, "inc-330:1"),
    ": \n\n", // keep-alive comment
    sseBlock(
      "runtime",
      {
        kind: "delta",
        from: { alert_sequence: 0, incarnation: "inc-330", sequence: 1 },
        cursor: { alert_sequence: 0, incarnation: "inc-330", sequence: 2 },
        metadata: { revision: 2, server_time_ms: 1700000000000, generated_at: "2026-12-10T00:00:00Z" },
        sessions: [
          ["s2", { id: "s2", title: "Worker done", workspace_id: "ws-1", state: "parked", lifecycle: "live", subagent_parent_id: "s1" }],
        ],
        detail_changed: [],
        interned: {},
        conversation_versions: { s2: { latest_seq: 4, presentation_key: "p2" } },
        decision_cards_changed: true,
      },
      "inc-330:2",
    ),
    sseBlock("runtime", { kind: "decision_cards_batch" }, "inc-330:2"),
    sseBlock("runtime", { kind: "decision_card_removed", decision_id: "dc-1" }, "inc-330:2"),
    sseBlock("runtime", { kind: "decision_cards_synced" }, "inc-330:2"),
    // Future unknown frame kind repeated multiple times on event: runtime: ignored without throwing, logged once.
    sseBlock("runtime", { kind: "future_banner_v2", payload: { text: "hello" } }, "inc-330:2"),
    sseBlock("runtime", { kind: "future_banner_v2", payload: { text: "again" } }, "inc-330:2"),
    sseBlock(
      "runtime",
      {
        kind: "delta",
        from: { alert_sequence: 0, incarnation: "inc-330", sequence: 2 },
        cursor: { alert_sequence: 0, incarnation: "inc-330", sequence: 3 },
        metadata: { workspaces: [{ id: "ws-1", name: "mjolnir" }, { id: "ws-2", name: "agent-face" }] },
        sessions: [
          ["s2", null],
          ["s3", { id: "s3", title: "Fresh", workspace_id: "ws-2", state: "running", lifecycle: "live" }],
        ],
        detail_changed: [],
        interned: {},
        conversation_versions: { s3: { latest_seq: 1, presentation_key: "p3" } },
      },
      "inc-330:3",
    ),
  ].join("");

  // Deliver in small arbitrary chunks to verify SSE buffering across boundaries.
  const results: string[] = [];
  for (let i = 0; i < stream.length; i += 37) {
    for (const frame of parser.push(stream.slice(i, i + 37))) {
      const r = model.apply(frame);
      assert.notEqual(r.status, "resync", `unexpected resync: ${r.reason}`);
      results.push(`${r.status}:${r.kind}`);
    }
  }

  assert.deepEqual(results, [
    "applied:snapshot",
    "ignored:decision_cards_reset",
    "ignored:decision_card",
    "ignored:decision_cards_synced",
    "applied:delta",
    "ignored:decision_cards_batch",
    "ignored:decision_card_removed",
    "ignored:decision_cards_synced",
    "ignored:future_banner_v2",
    "ignored:future_banner_v2",
    "applied:delta",
  ]);

  assert.deepEqual(model.cursor, { alert_sequence: 0, incarnation: "inc-330", sequence: 3 });
  assert.deepEqual([...model.sessions.keys()].sort(), ["s1", "s3"]);
  assert.equal(model.sessions.get("s3")?.title, "Fresh");
  assert.deepEqual([...model.workspaces.entries()], [
    ["ws-1", "mjolnir"],
    ["ws-2", "agent-face"],
  ]);
  assert.equal(model.versions.get("s1"), 10);
  assert.equal(model.versions.get("s2"), 4);
  assert.equal(model.versions.get("s3"), 1);

  // Known v3.3.0 decision_cards_* frames are silent; repeated unknown kind logs once.
  assert.equal(debugLogs.length, 1);
  assert.match(debugLogs[0], /future_banner_v2/);

  // A second distinct unknown kind logs once more.
  const rExtra = model.apply({ kind: "another_unknown_kind" });
  assert.deepEqual(rExtra, { status: "ignored", kind: "another_unknown_kind" });
  assert.equal(debugLogs.length, 2);
  assert.match(debugLogs[1], /another_unknown_kind/);
});

test("SSE parser respects event: name, ignores non-runtime events and keep-alives, and handles CRLF", () => {
  const debugLogs: string[] = [];
  const parser = new SseParser({ debug: (m) => debugLogs.push(m) });

  const wire =
    ": keepalive\r\n\r\n" +
    "event: revision\r\ndata: 42\r\n\r\n" +
    'event: decision_cards\r\ndata: {"kind":"decision_cards_reset"}\r\n\r\n' +
    'event: decision_cards\r\ndata: {"kind":"decision_cards_synced"}\r\n\r\n' +
    'data: {"kind":"snapshot"}\r\n\r\n' + // default event: message (not runtime)
    "event: runtime\r\ndata: {not valid json\r\n\r\n" +
    'event: runtime\r\nid: inc:1\r\ndata: {"kind":"reset_required"}\r\n\r\n';

  const frames = parser.push(wire);
  assert.deepEqual(frames, [{ kind: "reset_required" }]);
  // Each unexpected non-runtime event name logged once (revision, decision_cards, message) + 1 malformed JSON.
  assert.equal(debugLogs.filter((m) => m.includes('"decision_cards"')).length, 1);
  assert.equal(debugLogs.filter((m) => m.includes('"revision"')).length, 1);
  assert.equal(debugLogs.filter((m) => m.includes('"message"')).length, 1);
});

test("v3.1.0 stream (snapshot -> delta -> reset_required) works unchanged", () => {
  const model = new FeedModel<TestRow>();
  const r1 = model.apply({
    kind: "snapshot",
    cursor: { incarnation: "inc-310", sequence: 10 },
    snapshot: {
      workspaces: [{ id: "w1", name: "alpha" }],
      sessions: [{ id: "a", title: "A", workspace_id: "w1", state: "running" }],
    },
  });
  assert.equal(r1.status, "applied");
  const r2 = model.apply({
    kind: "delta",
    from: { incarnation: "inc-310", sequence: 10 },
    cursor: { incarnation: "inc-310", sequence: 11 },
    sessions: [["a", { id: "a", title: "A updated", workspace_id: "w1", state: "running" }]],
  });
  assert.equal(r2.status, "applied");
  assert.equal(model.sessions.get("a")?.title, "A updated");
  const r3 = model.apply({ kind: "reset_required" });
  assert.deepEqual(r3, { status: "resync", reason: "reset required" });
  assert.equal(model.cursor, null);
});

test("malformed delta frames and cursor gaps trigger resync instead of throwing", () => {
  const cases: Array<[string, unknown]> = [
    ["missing all fields", { kind: "delta" }],
    ["missing from", { kind: "delta", cursor: { incarnation: "i", sequence: 2 }, sessions: [] }],
    ["from missing sequence", { kind: "delta", from: { incarnation: "i" }, cursor: { incarnation: "i", sequence: 2 }, sessions: [] }],
    ["missing cursor", { kind: "delta", from: { incarnation: "i", sequence: 1 }, sessions: [] }],
    ["missing sessions", { kind: "delta", from: { incarnation: "i", sequence: 1 }, cursor: { incarnation: "i", sequence: 2 } }],
    ["non-array sessions", { kind: "delta", from: { incarnation: "i", sequence: 1 }, cursor: { incarnation: "i", sequence: 2 }, sessions: {} }],
    ["malformed session tuple", { kind: "delta", from: { incarnation: "i", sequence: 1 }, cursor: { incarnation: "i", sequence: 2 }, sessions: [["s1"]] }],
    ["invalid metadata.workspaces", { kind: "delta", from: { incarnation: "i", sequence: 1 }, cursor: { incarnation: "i", sequence: 2 }, sessions: [], metadata: { workspaces: "bad" } }],
    ["cursor sequence gap", { kind: "delta", from: { incarnation: "i", sequence: 99 }, cursor: { incarnation: "i", sequence: 100 }, sessions: [] }],
    ["cursor incarnation mismatch", { kind: "delta", from: { incarnation: "other", sequence: 1 }, cursor: { incarnation: "other", sequence: 2 }, sessions: [] }],
  ];

  for (const [label, frame] of cases) {
    const model = new FeedModel<TestRow>();
    model.apply({
      kind: "snapshot",
      cursor: { incarnation: "i", sequence: 1 },
      snapshot: { sessions: [{ id: "s1", title: "S1", workspace_id: "w1", state: "running" }] },
    });
    const res = model.apply(frame);
    assert.equal(res.status, "resync", `${label}: expected resync`);
    assert.equal(model.cursor, null, `${label}: cursor should be cleared for resync`);
  }

  // Malformed snapshot (missing sessions or invalid session entries) triggers resync without throwing.
  for (const bad of [
    { kind: "snapshot", cursor: { incarnation: "i", sequence: 1 } },
    { kind: "snapshot", cursor: { incarnation: "i", sequence: 1 }, snapshot: { sessions: [null, {}] } },
    { kind: "snapshot", cursor: { incarnation: "i", sequence: 1 }, snapshot: { sessions: [{ id: "" }] } },
    { kind: "delta", from: { incarnation: "i", sequence: 1 }, cursor: { incarnation: "i", sequence: 2 }, sessions: [["s1", {}]] },
  ]) {
    assert.equal(classifyFrame(bad, null).action, "resync");
  }

  // Non-object or missing-kind frames are ignored without throwing, logged once.
  const logs: string[] = [];
  const seen = new Set<string>();
  assert.equal(classifyFrame(null, null, { seenUnknownKinds: seen, debug: (m) => logs.push(m) }).action, "ignore");
  assert.equal(classifyFrame({}, null, { seenUnknownKinds: seen, debug: (m) => logs.push(m) }).action, "ignore");
  assert.equal(logs.length, 1);

  // All 5 v3.3.0 decision card kinds are recognized as known-ignored.
  for (const kind of [
    "decision_cards_reset",
    "decision_cards_batch",
    "decision_card",
    "decision_cards_synced",
    "decision_card_removed",
  ]) {
    assert.ok(KNOWN_IGNORED_FRAME_KINDS.has(kind), `missing known ignored kind ${kind}`);
  }
});

test("ReconnectBackoff grows across snapshot+malformed-delta cycles and resets only on valid delta or 10 s healthy stretch", () => {
  const backoff = new ReconnectBackoff(250, 30_000, HEALTHY_STREAM_MS);
  const waits: number[] = [];
  let now = 1_000;
  for (let i = 0; i < 9; i++) {
    backoff.onAttemptStart();
    assert.equal(backoff.onApplied("snapshot", now), false);
    waits.push(backoff.onFailure(now + 10));
    now += 1_000;
  }
  assert.deepEqual(waits, [250, 500, 1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]);

  // A valid delta resets backoff back to initialMs.
  backoff.onAttemptStart();
  assert.equal(backoff.onApplied("snapshot", now), false);
  assert.equal(backoff.onApplied("delta", now + 20), true);
  assert.equal(backoff.delayMs, 250);
  assert.equal(backoff.onFailure(now + 50), 250);

  // Stay connected quietly for >= 10 s after snapshot: resets backoff on failure/close.
  backoff.onAttemptStart();
  backoff.onApplied("snapshot", now + 100);
  assert.equal(backoff.delayMs, 500);
  assert.equal(backoff.onFailure(now + 100 + HEALTHY_STREAM_MS), 250);
});

test("mj.ts wires SseParser, classifyFrame, and ReconnectBackoff with explicit snapshot/delta/resync/ignore dispatch", () => {
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "mj.ts"), "utf8");
  assert.match(src, /import \{[\s\S]*classifyFrame[\s\S]*ReconnectBackoff[\s\S]*SseParser[\s\S]*\} from "\.\/feed\.ts"/);
  assert.match(src, /const backoff = new ReconnectBackoff\(250, 30_000, HEALTHY_STREAM_MS\);/);
  assert.match(src, /const parser = new SseParser\(/);
  assert.match(src, /const applied = applyFrame\(frame\);\n\s+if \(!applied\) continue;/);
  assert.match(src, /const classified = classifyFrame<Row>\(/);
  assert.match(src, /if \(classified\.action === "resync"\)/);
  assert.match(src, /if \(classified\.action === "ignore"\) \{\n\s+return null;/);
  assert.match(src, /if \(classified\.action === "snapshot"\)/);
  assert.match(src, /\} else if \(classified\.action === "delta"\)/);
});
