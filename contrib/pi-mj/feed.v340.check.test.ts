// Second-lieutenant adversarial check tests for v3.4.0 ScopedFeedStore
// (originated by checker Lt. Kaito on duty-sync-2026-12-12-99 @ 423acc077;
// kept verbatim without weakening any assertion).
// node --test contrib/pi-mj/feed.v340.check.test.ts

import assert from "node:assert/strict";
import test from "node:test";
import { cleanRow } from "./display.ts";
import { SCOPED_REFRESH_INTERVAL_MS, ScopedFeedStore, type ScopedSessionRow } from "./feed.ts";

interface TestRow extends ScopedSessionRow {
  id: string;
  title: string;
  state: string;
  lifecycle?: string;
  question_message?: string;
}

class NotFound404 extends Error {
  readonly status = 404;
  constructor(msg = "HTTP 404") {
    super(msg);
  }
}

function row(id: string, extra: Partial<TestRow> = {}): TestRow {
  return { id, title: `Session ${id}`, state: "running", lifecycle: "live", ...extra };
}

test("DEFECT 1B: transient 500 on initial scope=stopped must not permanently disable periodicTick()", async () => {
  let calls = 0;
  const store = new ScopedFeedStore<TestRow>({
    fetchPage: async (q) => {
      calls += 1;
      if (calls === 1 && q.get("scope") === "stopped") {
        throw new Error("HTTP 500 transient startup error");
      }
      return {
        sessions: [row("s1", { state: "suspended", lifecycle: "suspended", capabilities: { resume: true } })],
        interned: {},
        total: 1,
        has_more: false,
      };
    },
    isNotFound: (e) => e instanceof NotFound404,
    cleanRow,
    periodicIntervalMs: SCOPED_REFRESH_INTERVAL_MS,
  });

  const t0 = 1_000_000;
  store.applySnapshot(
    { kind: "snapshot", cursor: { incarnation: "i1", sequence: 1 }, snapshot: { sessions: [row("live-1")] } },
    t0,
  );
  await store.waitForInitialSync(500);
  await store.flush();

  // After 60s, periodicTick MUST schedule a retry and recover s1 even though initial fetch failed.
  const ran = store.periodicTick(t0 + SCOPED_REFRESH_INTERVAL_MS);
  assert.equal(ran, true, "periodicTick must still run after an initial non-404 failure");
  await store.flush();
  assert.equal(store.sessions.get("s1")?.lifecycle, "suspended");
});

test("DEFECT 1A: hung scope=stopped request must time out instead of wedging stoppedInFlight forever", async () => {
  let calls = 0;
  const store = new ScopedFeedStore<TestRow>({
    fetchPage: async (_q, signal) => {
      calls += 1;
      if (calls === 1) {
        // Simulate a stalled HTTP response that never completes unless signal aborts.
        return new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      }
      return {
        sessions: [row("s1", { state: "suspended", lifecycle: "suspended", capabilities: { resume: true } })],
        interned: {},
        total: 1,
        has_more: false,
      };
    },
    isNotFound: (e) => e instanceof NotFound404,
    cleanRow,
    // Keep test fast if store supports a requestTimeoutMs option; otherwise proves absence of timeout.
    ...({ requestTimeoutMs: 50 } as Record<string, unknown>),
  });

  store.applySnapshot({
    kind: "snapshot",
    cursor: { incarnation: "i1", sequence: 1 },
    snapshot: { sessions: [row("live-1")] },
  });

  const settled = await Promise.race([
    store.flush().then(() => true),
    new Promise<boolean>((r) => setTimeout(() => r(false), 200)),
  ]);
  store.stop();
  assert.equal(settled, true, "hung /viewer/sessions fetch must abort on per-request timeout instead of wedging stoppedInFlight forever");
});

test("DEFECT 1C: failing scoped fetch must not hold [id, null] pendingRemoval as a ghost in sessions forever", async () => {
  const confirmed: string[] = [];
  let failStopped = false;
  const store = new ScopedFeedStore<TestRow>({
    fetchPage: async (q) => {
      if (failStopped && q.get("scope") === "stopped") {
        throw new Error("HTTP 500 persistent failure");
      }
      return { sessions: [], interned: {}, total: 0, has_more: false };
    },
    isNotFound: (e) => e instanceof NotFound404,
    cleanRow,
    onChange: (ev) => {
      for (const r of ev.confirmedRemoved) confirmed.push(r.id);
    },
  });

  store.applySnapshot({
    kind: "snapshot",
    cursor: { incarnation: "i1", sequence: 1 },
    snapshot: { sessions: [row("doomed")] },
  });
  await store.flush();

  failStopped = true;
  store.applyDelta({
    kind: "delta",
    from: { incarnation: "i1", sequence: 1 },
    cursor: { incarnation: "i1", sequence: 2 },
    sessions: [["doomed", null]],
    suspended_sessions_changed: true,
  });
  await store.flush();

  // Even after repeated failed refreshes, pendingRemoval must eventually expire / release instead of
  // stranding a destroyed session in `sessions` forever.
  for (let i = 1; i <= 5; i++) {
    store.periodicTick(Date.now() + SCOPED_REFRESH_INTERVAL_MS * i);
    await store.flush();
  }
  assert.equal(
    store.sessions.has("doomed"),
    false,
    "pendingRemoval must not remain stranded in sessions forever across repeated scoped fetch failures",
  );
  assert.deepEqual(confirmed, ["doomed"]);
});

test("DEFECT 2: 404 on scope=stopped while scope=children is queued must resolve queued childrenPromises so flush() does not hang", async () => {
  let releaseStopped!: () => void;
  const store = new ScopedFeedStore<TestRow>({
    maxChildConcurrency: 1,
    fetchPage: async (q) => {
      if (q.get("scope") === "stopped") {
        await new Promise<void>((r) => {
          releaseStopped = r;
        });
        throw new NotFound404("v3.3.0 has no /viewer/sessions");
      }
      // Child fetch 1 blocks briefly; child fetch 2 sits in childrenQueue when stopped 404 arrives.
      await new Promise((r) => setTimeout(r, 30));
      throw new NotFound404();
    },
    isNotFound: (e) => e instanceof NotFound404,
    cleanRow,
  });

  store.applySnapshot({
    kind: "snapshot",
    cursor: { incarnation: "i-330", sequence: 1 },
    snapshot: { sessions: [row("p1"), row("p2")] },
  });
  // Delta queues two parents (p1 active, p2 waiting in childrenQueue) before initial scope=stopped 404 returns.
  store.applyDelta({
    kind: "delta",
    from: { incarnation: "i-330", sequence: 1 },
    cursor: { incarnation: "i-330", sequence: 2 },
    sessions: [],
    children_changed_parents: ["p1", "p2"],
  });
  releaseStopped();

  const flushed = await Promise.race([
    store.flush().then(() => true),
    new Promise<boolean>((r) => setTimeout(() => r(false), 300)),
  ]);
  store.stop();
  assert.equal(flushed, true, "flush() must not hang when handleEndpointUnsupported() fires while childrenQueue is non-empty");
});

test("DEFECT 3: debug error logs from /viewer/sessions and cleanRow question_message must strip terminal controls", async () => {
  const HOSTILE = "\x1b]52;c;cHduZWQ=\x07\x1b[2J\r\n\u202e";
  const CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
  const debugLines: string[] = [];

  const store = new ScopedFeedStore<TestRow>({
    fetchPage: async () => {
      throw new Error(`server error ${HOSTILE}bad`);
    },
    isNotFound: () => false,
    cleanRow,
    debug: (m) => debugLines.push(m),
  });

  store.applySnapshot({
    kind: "snapshot",
    cursor: { incarnation: "i1", sequence: 1 },
    snapshot: { sessions: [row("live-1")] },
  });
  await store.flush();

  assert.ok(debugLines.length > 0, "expected debug log on failure");
  for (const line of debugLines) {
    assert.doesNotMatch(line, CONTROL, `debug log leaked raw control sequence: ${JSON.stringify(line)}`);
    assert.ok(!line.includes("cHduZWQ="), "debug log leaked OSC 52 payload");
    assert.ok(!line.includes("\n"), "debug log leaked raw newline");
  }

  const cleaned = cleanRow(row("r1", { question_message: `Approve ${HOSTILE}now?` }) as TestRow);
  assert.doesNotMatch(cleaned.question_message ?? "", CONTROL, "cleanRow must sanitize question_message");
});
