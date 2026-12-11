// Checker tests for viewer SSE frame dispatch and Mjolnir 3.1.0 / 3.3.0 compatibility.
// node --test contrib/pi-mj/feed.check.test.ts

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { classifyFrame, FeedModel, SseParser } from "./feed.ts";

function sse(event: string, data: unknown, id?: string): string {
  const lines: string[] = [];
  if (event) lines.push(`event: ${event}`);
  if (id) lines.push(`id: ${id}`);
  lines.push(`data: ${typeof data === "string" ? data : JSON.stringify(data)}`);
  return `${lines.join("\n")}\n\n`;
}

test("recorded live 3.1.0 frame shapes (snapshot -> delta -> transcript-only delta) apply cleanly", () => {
  const parser = new SseParser();
  const model = new FeedModel<{
    id: string;
    title: string;
    state: string;
    lifecycle: string;
    attention: string;
    subagent_parent_id?: string | null;
    profile_id: string;
    target_id: string;
    activity?: string;
    updated_at: string;
    config_options_ref?: string;
  }>();

  // Synthetic payload matching the exact wire keys captured from live Mjolnir 3.1.0.
  const wire =
    sse(
      "runtime",
      {
        kind: "snapshot",
        cursor: { alert_sequence: 0, incarnation: "inc-310-live", sequence: 100 },
        snapshot: {
          auto_afk_minutes: 5,
          bundles: [{ id: "b1", primary_repository: "repo" }],
          capacity: [],
          cursor: { alert_sequence: 0, incarnation: "inc-310-live", sequence: 100 },
          generated_at: "2026-12-10T21:00:00Z",
          interned: {},
          operator_away: false,
          revision: 100,
          server_time_ms: 1796952000000,
          server_version: "3.1.0",
          workspaces: [{ id: "w1", name: "ws" }],
          sessions: [
            {
              id: "s1",
              title: "Root",
              state: "running",
              lifecycle: "live",
              attention: "working",
              subagent_parent_id: null,
              profile_id: "claude",
              target_id: "localhost",
              activity: "Turn 1m",
              updated_at: "2026-12-10T21:00:00Z",
              config_options_ref: "ref-1",
            },
          ],
        },
        conversation_versions: { s1: { latest_seq: 12, presentation_key: "pk1" } },
      },
      "inc-310-live:100",
    ) +
    sse(
      "runtime",
      {
        kind: "delta",
        from: { alert_sequence: 0, incarnation: "inc-310-live", sequence: 100 },
        cursor: { alert_sequence: 0, incarnation: "inc-310-live", sequence: 101 },
        detail_changed: [],
        interned: {},
        metadata: { generated_at: "2026-12-10T21:00:01Z", revision: 101, server_time_ms: 1796952001000 },
        sessions: [
          [
            "s1",
            {
              id: "s1",
              title: "Root",
              state: "running",
              lifecycle: "live",
              attention: "idle",
              subagent_parent_id: null,
              profile_id: "claude",
              target_id: "localhost",
              activity: "[idle]",
              updated_at: "2026-12-10T21:00:01Z",
              config_options_ref: "ref-1",
            },
          ],
        ],
      },
      "inc-310-live:101",
    ) +
    sse(
      "runtime",
      {
        kind: "delta",
        from: { alert_sequence: 0, incarnation: "inc-310-live", sequence: 101 },
        cursor: { alert_sequence: 0, incarnation: "inc-310-live", sequence: 101 },
        detail_changed: [],
        interned: {},
        metadata: { generated_at: "2026-12-10T21:00:02Z", revision: 101, server_time_ms: 1796952002000 },
        sessions: [],
        conversation_versions: { s1: { latest_seq: 13, presentation_key: "pk1" } },
      },
      "inc-310-live:101",
    );

  const outcomes = parser.push(wire).map((f) => model.apply(f));
  assert.deepEqual(
    outcomes.map((o) => `${o.status}:${o.kind}`),
    ["applied:snapshot", "applied:delta", "applied:delta"],
  );
  assert.equal(model.sessions.get("s1")?.attention, "idle");
  assert.equal(model.versions.get("s1"), 13);
  assert.equal(model.cursor?.sequence, 101);
});

test("Go 3.3.0: all 8 viewerFrame kinds, keepalive, event: revision, and cursor continuity across ignored frames", () => {
  const logs: string[] = [];
  const parser = new SseParser({ debug: (m) => logs.push(m) });
  const model = new FeedModel<{ id: string; title: string }>({ debug: (m) => logs.push(m) });

  const wire =
    ": \n\n" +
    sse("revision", "42") +
    sse(
      "runtime",
      {
        kind: "snapshot",
        cursor: { alert_sequence: 0, incarnation: "go-330", sequence: 5 },
        snapshot: { sessions: [{ id: "a", title: "A" }], workspaces: [{ id: "w1", name: "W1" }] },
      },
      "go-330:5",
    ) +
    sse("runtime", { kind: "decision_cards_reset" }, "go-330:5") +
    sse("runtime", { kind: "decision_card", card: { decision_id: "d1" } }, "go-330:5") +
    sse("runtime", { kind: "decision_cards_synced" }, "go-330:5") +
    sse(
      "runtime",
      {
        kind: "delta",
        from: { alert_sequence: 0, incarnation: "go-330", sequence: 5 },
        cursor: { alert_sequence: 0, incarnation: "go-330", sequence: 6 },
        metadata: { revision: 6, server_time_ms: 1796952000000, generated_at: "2026-12-10T21:00:00Z" },
        sessions: [["a", { id: "a", title: "A2" }]],
        detail_changed: [],
        interned: {},
        decision_cards_changed: true,
      },
      "go-330:6",
    ) +
    sse("runtime", { kind: "decision_cards_batch" }, "go-330:6") +
    sse("runtime", { kind: "decision_card_removed", decision_id: "d1" }, "go-330:6") +
    sse("runtime", { kind: "decision_cards_synced" }, "go-330:6");

  const results = parser.push(wire).map((f) => model.apply(f));
  assert.deepEqual(
    results.map((r) => `${r.status}:${r.kind}`),
    [
      "applied:snapshot",
      "ignored:decision_cards_reset",
      "ignored:decision_card",
      "ignored:decision_cards_synced",
      "applied:delta",
      "ignored:decision_cards_batch",
      "ignored:decision_card_removed",
      "ignored:decision_cards_synced",
    ],
  );
  assert.equal(model.cursor?.sequence, 6);
  assert.equal(model.sessions.get("a")?.title, "A2");

  // Cursor gap after ignored frames still triggers resync.
  const gap = model.apply({
    kind: "delta",
    from: { alert_sequence: 0, incarnation: "go-330", sequence: 99 },
    cursor: { alert_sequence: 0, incarnation: "go-330", sequence: 100 },
    sessions: [],
  });
  assert.equal(gap.status, "resync");
  assert.equal(model.cursor, null);
});

test("DEFECT 1: runFeed() must not reset reconnect backoff immediately on a single snapshot before malformed delta", () => {
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "mj.ts"), "utf8");
  const loop = src.match(/async function runFeed\([\s\S]*?\n  \}/);
  assert.ok(loop, "runFeed found in mj.ts");
  // Resetting `delay = 250` unconditionally inside `if (link !== "live")` right after a single snapshot
  // causes a 250ms tight reconnect storm if the server sends a valid snapshot followed by a malformed delta.
  assert.ok(
    !/if \(link !== "live"\) \{\s*link = "live";\s*delay = 250;/.test(loop[0]),
    "runFeed() resets delay = 250 immediately on first snapshot; valid snapshot + malformed delta causes a 250ms tight reconnect loop without backoff",
  );
});

test("DEFECT 2: malformed snapshot session elements (null / missing id) must resync instead of throwing", () => {
  const bad = classifyFrame(
    {
      kind: "snapshot",
      cursor: { incarnation: "i", sequence: 1 },
      snapshot: { sessions: [null, {}] },
    },
    null,
  );
  assert.equal(bad.action, "resync", "snapshot with null/id-less session entry should trigger resync, not throw TypeError in applyFrame");
});
