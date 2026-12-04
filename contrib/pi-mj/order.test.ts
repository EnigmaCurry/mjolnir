// node --test contrib/pi-mj/order.test.ts (node 23.6 or later: it runs TypeScript itself)
import assert from "node:assert/strict";
import { test } from "node:test";
import { foldChildren, foldText, orderRows, stampRows, type OrderRow, type Stamps } from "./order.ts";

const row = (id: string, how: Partial<OrderRow>, at = 0): OrderRow => ({
  id,
  title: id,
  state: "running",
  lifecycle: "live",
  chat_phase: "idle",
  last_activity_at_ms: at,
  ...how,
});

const working = { chat_phase: "running" };
const asks = { attention: "needs_input", chat_phase: "running" };
const parked = { state: "parked" };
const suspended = { lifecycle: "suspended", chat_phase: "idle" };

test("siblings go working, needing you, idle, parked, stopped; newest first within each; and stay put while nothing changes", () => {
  const rows = [
    row("old-parked", parked, 10),
    row("suspended", suspended, 90),
    row("idle", {}, 50),
    row("new-parked", parked, 80),
    row("asks", asks, 20),
    row("worker", working, 30),
    row("failed", { attention: "failed" }, 40),
  ];
  const stamps: Stamps = new Map();
  stampRows(rows, stamps, 1000);
  const ids = () => orderRows(rows, stamps).map((r) => r.id);
  const first = ids();
  assert.deepEqual(first, ["worker", "failed", "asks", "idle", "new-parked", "old-parked", "suspended"]);

  // A running turn's activity time moves on every event: the order does not.
  rows.find((r) => r.id === "old-parked")!.last_activity_at_ms = 5000;
  rows.find((r) => r.id === "worker")!.last_activity_at_ms = 6000;
  stampRows(rows, stamps, 2000);
  assert.deepEqual(ids(), first);

  // A row that changes group goes to the top of its new one; nothing else moves.
  Object.assign(rows.find((r) => r.id === "old-parked")!, { state: "running", chat_phase: "running" });
  stampRows(rows, stamps, 3000);
  assert.deepEqual(ids(), ["old-parked", "worker", "failed", "asks", "idle", "new-parked", "suspended"]);

  // The gone are forgotten.
  stampRows(rows.slice(1), stamps, 4000);
  assert.equal(stamps.has("old-parked"), false);
});

test("more than five inactive children fold to the three newest, the active ones all shown", () => {
  const kids = [
    row("w", working),
    row("q", asks),
    ...Array.from({ length: 8 }, (_, i) => row(`p${i}`, parked, 100 - i)),
    row("s", suspended, 1),
  ];
  const stamps: Stamps = new Map();
  stampRows(kids, stamps, 1000);
  const ordered = orderRows(kids, stamps);

  const closed = foldChildren(ordered, false);
  assert.deepEqual(closed.shown.map((r) => r.id), ["w", "q", "p0", "p1", "p2"]);
  assert.deepEqual(closed.folded.map((r) => r.id), ["p3", "p4", "p5", "p6", "p7", "s"]);
  assert.equal(foldText(closed.folded, false), "… 6 more parked or stopped (f)");

  const open = foldChildren(ordered, true);
  assert.deepEqual(open.shown.map((r) => r.id), ordered.map((r) => r.id));
  assert.equal(open.folded.length, 6);

  // A kept child (attached, or with active children of its own) never folds.
  const kept = foldChildren(ordered, false, (r) => r.id === "p7");
  assert.ok(kept.shown.some((r) => r.id === "p7"));
  assert.deepEqual(kept.folded.map((r) => r.id), ["p3", "p4", "p5", "p6", "s"]);
});

test("a failed or unreachable session needs you only while live: suspended or stopped, it is stale and folds with the stopped", () => {
  const rows = [
    row("live-failed", { attention: "failed" }, 10),
    row("live-unreachable", { attention: "unreachable" }, 20),
    row("stale-failed", { attention: "failed", lifecycle: "suspended" }, 90),
    row("stale-unreachable", { attention: "unreachable", lifecycle: "stopped" }, 80),
    row("idle", {}, 50),
  ];
  const stamps: Stamps = new Map();
  stampRows(rows, stamps, 1000);
  assert.deepEqual(orderRows(rows, stamps).map((r) => r.id), ["live-unreachable", "live-failed", "idle", "stale-failed", "stale-unreachable"]);

  const kids = [row("w", working), ...Array.from({ length: 6 }, (_, i) => row(`f${i}`, { attention: "failed", lifecycle: "suspended" }, 100 - i))];
  const { folded } = foldChildren(orderRows(kids, new Map()), false);
  assert.deepEqual(folded.map((r) => r.id), ["f3", "f4", "f5"]);
});

test("five inactive children or fewer do not fold", () => {
  const kids = Array.from({ length: 5 }, (_, i) => row(`p${i}`, parked, i));
  const { shown, folded } = foldChildren(orderRows(kids, new Map()), false);
  assert.equal(shown.length, 5);
  assert.equal(folded.length, 0);
});
