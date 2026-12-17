// Tests for Mjolnir v3.13.0 Activity feed dismissal, assessment-backed
// question-vs-notice classification, deferred completion toasts, and alertKey
// distinctness in contrib/pi-mj.
//
// Fixture provenance (derived directly from v3.13.0 Go structs, JSON tags,
// and Go server tests):
// - `ActivityFeed` / `ActivityFeedEntry`: `go/internal/core/activity_feed.go:4-53`
//   and `go/internal/server/server_viewer_store_test.go:228-234`.
// - `Summary` (`assessment` on `GET /api/v1/sessions/{id}`):
//   `go/internal/core/assessment.go:307-331,436-443` and
//   `go/internal/server/server_api_sessions.go:232-235`.
// - `NotificationCard` / `NotificationStackEntry` on SSE rows:
//   `go/internal/daemon/daemon_attention.go:1061-1114` (`attention: "important"`,
//   `badge: "important"`, `entries[i].kind: "important"`, `dismissal: null`).
// - `POST /api/v1/activity/read` request/response:
//   `go/internal/server/server_api_dashboard.go:507-522` and
//   `go/internal/server/server_api_dashboard_routes_test.go:197`.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  ActivityReadTracker,
  BellController,
  buildAlertKey,
  classifyCompletionFromAssessment,
  collectAttentionState,
  CompletionAlertGate,
  CompletionClassifier,
  executeDismissAll,
  executeDismissItem,
  parseActivityFeed,
  type ActivityFeedEntryWire,
  type ActivityFeedWire,
  type ActivityReadResultWire,
  type AttentionSessionRow,
  type DecisionCardWire,
  type SessionAssessmentSummaryWire,
  type SessionDetailAssessmentWire,
} from "./attention.ts";
import { classifyFrame } from "./feed.ts";

const HERE = dirname(fileURLToPath(import.meta.url));

function makeCompletionRow(
  id: string,
  title: string,
  ordinals: number[],
  extra: Partial<AttentionSessionRow> = {},
): AttentionSessionRow {
  const entries = ordinals.map((ord, idx) => ({
    completed_ordinal: ord,
    completed_at_ms: 1_770_000_000_000 + ord * 1_000 + idx,
    // v3.13.0 daemon_attention.go:1061-1065 overwrites every entry kind to "important"
    kind: "important" as const,
    message: { found: `agent:${ord}` },
  }));
  return {
    id,
    title,
    state: "running",
    lifecycle: "live",
    chat_phase: "idle",
    attention: "important",
    notifications_ignored: false,
    preview: [`Reply from ${title} turn ${ordinals[ordinals.length - 1]}`],
    last_activity_at_ms: 1_770_000_000_000 + (ordinals[ordinals.length - 1] ?? 0) * 1_000,
    notification_card: {
      since_ms: entries[0]?.completed_at_ms ?? 1_770_000_000_000,
      badge: "important",
      entries,
      // v3.13.0 daemon_attention.go:1088 sets dismissal: null for completions
      dismissal: null,
    },
    ...extra,
  };
}

function makeFeed(
  entries: ActivityFeedEntryWire[],
  opts: Partial<Omit<ActivityFeedWire, "entries">> = {},
): ActivityFeedWire {
  const maxSeq = entries.reduce((m, e) => Math.max(m, e.seq), 0);
  return {
    incarnation: opts.incarnation ?? "inc-v313-1",
    revision: opts.revision ?? 1,
    read_through_seq: opts.read_through_seq ?? 0,
    high_water_seq: opts.high_water_seq ?? maxSeq,
    entries,
  };
}

function completionEntry(seq: number, sessionId: string, ordinal: number): ActivityFeedEntryWire {
  return {
    seq,
    kind: "completion",
    session_id: sessionId,
    created_at_ms: 1_770_000_000_000 + seq * 1000,
    completion: {
      completed_ordinal: ordinal,
      completed_at_ms: 1_770_000_000_000 + seq * 1000,
      kind: "important",
      message: { found: `agent:${ordinal}` },
    },
  };
}

function makeFakeTimers() {
  let now = 1_000;
  let nextId = 1;
  const tasks = new Map<number, { due: number; fn: () => void }>();
  return {
    now: () => now,
    setTimer: (fn: () => void, ms: number) => {
      const id = nextId++;
      tasks.set(id, { due: now + ms, fn });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: (h: ReturnType<typeof setTimeout>) => {
      tasks.delete(h as unknown as number);
    },
    advance(ms: number) {
      now += ms;
      for (;;) {
        const ready = [...tasks.entries()]
          .filter(([, t]) => t.due <= now)
          .sort((a, b) => a[1].due - b[1].due || a[0] - b[0]);
        if (!ready.length) break;
        const [id, task] = ready[0];
        tasks.delete(id);
        task.fn();
      }
    },
  };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i++) await Promise.resolve();
}

// ---------------------------------------------------------------------------
// 1. Question vs notice classification via GET /api/v1/sessions/{id} assessment
// ---------------------------------------------------------------------------

test("classifyCompletionFromAssessment matches authoritative v3.13.0 core.Summary fields", () => {
  const cases: Array<[SessionAssessmentSummaryWire | null | undefined, "question" | "important"]> = [
    // GLiDE-inferred prose question
    [{ turn_id: "cmd-1", revision: 2, status: "assessed", action: "await_input", reason: "input_required", retry_at_ms: null }, "question"],
    // Explicit harness InputRequired handoff (go/internal/core/relay_snapshot_assessment.go:518-534)
    [{ turn_id: "cmd-2", revision: 1, status: "assessed", action: null, reason: "explicit_handoff_or_cancellation", retry_at_ms: null }, "question"],
    // Finished work / notice
    [{ turn_id: "cmd-3", revision: 2, status: "assessed", action: "finished", reason: "work_finished", retry_at_ms: null }, "important"],
    // Uncertain / waiting / pending
    [{ turn_id: "cmd-4", revision: 1, status: "assessed", action: "uncertain", reason: "low_confidence", retry_at_ms: null }, "important"],
    [{ turn_id: "cmd-5", revision: 1, status: "pending", action: null, reason: "", retry_at_ms: null }, "important"],
    [null, "important"],
    [undefined, "important"],
  ];
  for (const [summary, expected] of cases) {
    assert.equal(classifyCompletionFromAssessment(summary), expected);
  }
});

test("CompletionClassifier renders notice immediately, upgrades to '? reply waiting', and rings BEL once", async () => {
  const timers = makeFakeTimers();
  let resolveFetch!: (v: SessionDetailAssessmentWire) => void;
  const fetched: string[] = [];
  const resolvedEvents: Array<{ id: string; ord: number; cls: string }> = [];

  const classifier = new CompletionClassifier({
    fetchSession: (id) => {
      fetched.push(id);
      return new Promise<SessionDetailAssessmentWire>((res) => {
        resolveFetch = res;
      });
    },
    onResolved: (id, ord, cls) => resolvedEvents.push({ id, ord, cls }),
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  const row = makeCompletionRow("sess-q1", "Feature work", [7]);
  const sessions = new Map([[row.id, row]]);
  const tracker = new ActivityReadTracker({ markRead: async () => ({ read_through_seq: 0, high_water_seq: 1 }) });
  tracker.observeFeed(makeFeed([completionEntry(1, row.id, 7)]));

  let bellCount = 0;
  const bell = new BellController({
    readConfig: () => ({ mode: "terminal", bell: true, delayMs: 2000 }),
    isWindowActive: async () => false,
    writeBell: () => { bellCount += 1; },
    now: timers.now,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  // Start observation: renders immediately as "! notice" while fetch is in flight.
  classifier.observeRows(sessions.values(), { isReadOnDaemon: (id, ord) => tracker.isCompletionReadOnDaemon(id, ord) });
  await flushMicrotasks();
  assert.equal(classifier.isPending(row.id, 7), true);
  assert.deepEqual(fetched, ["sess-q1"]);

  const before = collectAttentionState({
    sessions,
    decisionCards: [],
    classifyCompletion: (r, e) => classifier.classify(r.id, e.completed_ordinal),
    activityTracker: tracker,
  }).visible;
  assert.equal(before.length, 1);
  assert.equal(before[0].kind, "important");
  assert.equal(before[0].glyph, "!");
  assert.equal(before[0].tag, "notice");
  assert.equal(before[0].activitySeq, 1);
  bell.observe(before, false);

  // Repeated observeRows on the same (session, ordinal) must NOT refetch.
  classifier.observeRows(sessions.values(), { isReadOnDaemon: (id, ord) => tracker.isCompletionReadOnDaemon(id, ord) });
  assert.equal(fetched.length, 1);

  // Assessment resolves as await_input -> upgrades to "? reply waiting" with warning tone.
  resolveFetch({
    assessment: {
      turn_id: "turn-7",
      revision: 3,
      status: "assessed",
      action: "await_input",
      reason: "input_required",
      retry_at_ms: null,
    },
  });
  await flushMicrotasks();

  assert.equal(classifier.isPending(row.id, 7), false);
  assert.deepEqual(resolvedEvents, [{ id: "sess-q1", ord: 7, cls: "question" }]);

  const after = collectAttentionState({
    sessions,
    decisionCards: [],
    classifyCompletion: (r, e) => classifier.classify(r.id, e.completed_ordinal),
    activityTracker: tracker,
  }).visible;
  assert.equal(after.length, 1);
  assert.equal(after[0].kind, "question");
  assert.equal(after[0].glyph, "?");
  assert.equal(after[0].tag, "reply waiting");
  assert.equal(after[0].tone, "warning");
  // Same bellKey across upgrade -> BellController rings ONCE, not twice.
  assert.equal(after[0].bellKey, before[0].bellKey);
  bell.observe(after, false);

  timers.advance(2500);
  await flushMicrotasks();
  assert.equal(bellCount, 1);
  bell.stop();
  classifier.stop();
});

test("CompletionClassifier handles errors, timeouts, invalidation on working/newer ordinal, bounded concurrency, and unmuted sub-agents", async () => {
  const timers = makeFakeTimers();
  let inFlight = 0;
  let maxObservedConcurrency = 0;
  const requests: string[] = [];
  const resolvers = new Map<string, { resolve: (v: SessionDetailAssessmentWire) => void; reject: (e: Error) => void; signal: AbortSignal }>();

  const classifier = new CompletionClassifier({
    maxConcurrency: 3,
    timeoutMs: 2500,
    fetchSession: (id, signal) => {
      requests.push(id);
      inFlight += 1;
      maxObservedConcurrency = Math.max(maxObservedConcurrency, inFlight);
      return new Promise<SessionDetailAssessmentWire>((resolve, reject) => {
        const onAbort = () => reject(new Error("aborted"));
        signal.addEventListener("abort", onAbort, { once: true });
        resolvers.set(id, {
          resolve: (v) => {
            signal.removeEventListener("abort", onAbort);
            resolve(v);
          },
          reject: (e) => {
            signal.removeEventListener("abort", onAbort);
            reject(e);
          },
          signal,
        });
      }).finally(() => {
        inFlight -= 1;
      });
    },
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  // 5 unmuted sessions + 1 muted sub-agent + 1 unmuted sub-agent
  const rows: AttentionSessionRow[] = [
    makeCompletionRow("s1", "One", [1]),
    makeCompletionRow("s2", "Two", [1]),
    makeCompletionRow("s3", "Three", [1]),
    makeCompletionRow("s4", "Four", [1]),
    makeCompletionRow("s5", "Five", [1]),
    makeCompletionRow("sub-muted", "Muted Sub", [1], { subagent_parent_id: "s1", notifications_ignored: true }),
    makeCompletionRow("sub-live", "Unmuted Sub", [1], { subagent_parent_id: "s1", notifications_ignored: false }),
  ];

  classifier.observeRows(rows);
  await flushMicrotasks();
  assert.equal(maxObservedConcurrency, 3, "must bound concurrency to 3");
  assert.equal(requests.length, 3);
  assert.ok(!requests.includes("sub-muted"), "must not fetch for muted sub-agent");

  // s1 fails with HTTP error -> settles to "important", no retry on re-observe
  resolvers.get("s1")!.reject(new Error("500 server error"));
  // s2 resolves as question
  resolvers.get("s2")!.resolve({ assessment: { status: "assessed", action: "await_input", reason: "input_required" } });
  // s3 hangs until timeout (2500 ms)
  await flushMicrotasks();

  // Queue drained s4 and s5 into the freed slots
  assert.equal(maxObservedConcurrency, 3);
  assert.equal(requests.length, 5);
  assert.equal(classifier.classify("s1", 1), "important");
  assert.equal(classifier.classify("s2", 1), "question");

  // Resolve s4, s5, then sub-live (unmuted sub-agent classifies the same way)
  resolvers.get("s4")!.resolve({ assessment: { status: "assessed", action: "finished", reason: "done" } });
  resolvers.get("s5")!.resolve({ assessment: null });
  await flushMicrotasks();
  assert.ok(requests.includes("sub-live"), "unmuted sub-agent is fetched");
  resolvers.get("sub-live")!.resolve({
    assessment: { status: "assessed", action: null, reason: "explicit_handoff_or_cancellation" },
  });
  await flushMicrotasks();
  assert.equal(classifier.classify("sub-live", 1), "question");

  // Timeout s3 after 2500ms -> settles to "important" and does NOT retry
  timers.advance(2500);
  await flushMicrotasks();
  assert.equal(classifier.isPending("s3", 1), false);
  assert.equal(classifier.classify("s3", 1), "important");
  const countBeforeReobserve = requests.length;
  classifier.observeRows(rows);
  assert.equal(requests.length, countBeforeReobserve, "must not retry failed/timed-out entries until ordinal changes");

  // s2 goes back to working -> cached question classification is dropped
  const workingS2 = makeCompletionRow("s2", "Two", [1], { chat_phase: "running", attention: "working" });
  classifier.observeRows([workingS2]);
  assert.equal(classifier.classify("s2", 1), "important");

  // s1 gets a newer turn (ordinal 2) -> fetches again
  const newerS1 = makeCompletionRow("s1", "One", [2]);
  classifier.observeRows([newerS1]);
  await flushMicrotasks();
  assert.equal(requests.filter((r) => r === "s1").length, 2);
  resolvers.get("s1")!.resolve({ assessment: { status: "assessed", action: "await_input" } });
  await flushMicrotasks();
  assert.equal(classifier.classify("s1", 2), "question");

  classifier.stop();
});

test("CompletionAlertGate fires completion toast once after both delay and classification settle", () => {
  const timers = makeFakeTimers();
  const fired: Array<{ id: string; key: string; at: number }> = [];
  const gate = new CompletionAlertGate({
    onFire: (id, key) => fired.push({ id, key, at: timers.now() }),
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  // 1. Baseline startup never fires
  gate.observe("s0", "completion:s0:ord:1", { initial: true, delayMs: 2000, pendingClassification: false });
  timers.advance(5000);
  assert.equal(fired.length, 0);

  // 2. Fast classification (50ms) before 2000ms delay -> fires ONCE at +2000ms
  gate.observe("s1", "completion:s1:ord:1", { initial: false, delayMs: 2000, pendingClassification: true });
  timers.advance(50);
  gate.notifyClassified("s1", "completion:s1:ord:1");
  assert.equal(fired.length, 0, "waits for delayMs even after fast classification");
  timers.advance(1950);
  assert.equal(fired.length, 1);
  assert.equal(fired[0].id, "s1");

  // 3. Slow classification / timeout (2500ms) after 2000ms delay -> fires ONCE at +2500ms
  const startSlow = timers.now();
  gate.observe("s2", "completion:s2:ord:1", { initial: false, delayMs: 2000, pendingClassification: true });
  timers.advance(2000);
  assert.equal(fired.length, 1, "waits for classification before toasting");
  timers.advance(500);
  gate.notifyClassified("s2", "completion:s2:ord:1");
  assert.equal(fired.length, 2);
  assert.equal(fired[1].id, "s2");
  assert.equal(fired[1].at - startSlow, 2500);

  // 4. Session goes idle/dismissed before classification finishes -> cancelled, never fires
  gate.observe("s3", "completion:s3:ord:1", { initial: false, delayMs: 2000, pendingClassification: true });
  timers.advance(1000);
  gate.observe("s3", null, { initial: false, delayMs: 2000, pendingClassification: false });
  gate.notifyClassified("s3", "completion:s3:ord:1");
  timers.advance(3000);
  assert.equal(fired.length, 2);

  gate.stop();
});

// ---------------------------------------------------------------------------
// 2. Covered-prefix POST /api/v1/activity/read sync (2A)
// ---------------------------------------------------------------------------

test("ActivityReadTracker dismisses single completion with exact {through_seq, incarnation} POST", async () => {
  const calls: Array<{ through_seq: number; incarnation: string }> = [];
  const tracker = new ActivityReadTracker({
    markRead: async (through_seq, incarnation): Promise<ActivityReadResultWire> => {
      calls.push({ through_seq, incarnation });
      return { read_through_seq: through_seq, high_water_seq: 12 };
    },
  });
  tracker.observeFeed(makeFeed([completionEntry(12, "s1", 3)], { incarnation: "inc-abc", read_through_seq: 5, high_water_seq: 12 }));

  const row = makeCompletionRow("s1", "Alpha", [3]);
  const state = collectAttentionState({ sessions: new Map([[row.id, row]]), decisionCards: [], activityTracker: tracker });
  assert.equal(state.visible.length, 1);
  assert.equal(state.visible[0].activitySeq, 12);

  const actionCalls: Record<string, unknown>[] = [];
  const localDismissed = new Set<string>();
  const outcome = await executeDismissItem(state.visible[0], {
    postAction: async (body) => { actionCalls.push(body); },
    localStore: { dismiss: (id) => { localDismissed.add(id); } },
    activityTracker: tracker,
  });

  assert.equal(outcome.ok, true);
  assert.equal(outcome.via, "daemon");
  assert.deepEqual(calls, [{ through_seq: 12, incarnation: "inc-abc" }]);
  assert.equal(actionCalls.length, 0, "completions use /activity/read, not /actions");
  assert.equal(localDismissed.size, 0);
  assert.equal(tracker.currentReadThroughSeq, 12);
  assert.equal(tracker.isCompletionReadOnDaemon("s1", 3), true);

  const after = collectAttentionState({ sessions: new Map([[row.id, row]]), decisionCards: [], activityTracker: tracker });
  assert.equal(after.visible.length, 0);
  assert.equal(after.hidden.length, 0);
});

test("ActivityReadTracker covered-prefix rule holds out-of-order dismissal locally and advances once prefix completes", async () => {
  const calls: Array<{ through_seq: number; incarnation: string }> = [];
  const tracker = new ActivityReadTracker({
    markRead: async (through_seq, incarnation) => {
      calls.push({ through_seq, incarnation });
      return { read_through_seq: through_seq, high_water_seq: 3 };
    },
  });
  tracker.observeFeed(
    makeFeed([
      completionEntry(1, "s1", 1),
      completionEntry(2, "s2", 1),
      completionEntry(3, "s3", 1),
    ]),
  );

  const sessions = new Map([
    ["s1", makeCompletionRow("s1", "One", [1])],
    ["s2", makeCompletionRow("s2", "Two", [1])],
    ["s3", makeCompletionRow("s3", "Three", [1])],
  ]);

  // Dismiss s2 (seq 2) while s1 (seq 1) is still unread -> local hide only, NO POST!
  const before = collectAttentionState({ sessions, decisionCards: [], activityTracker: tracker });
  const s2Item = before.visible.find((i) => i.sessionId === "s2")!;
  const res2 = await executeDismissItem(s2Item, {
    postAction: async () => {},
    localStore: { dismiss: () => {} },
    activityTracker: tracker,
  });
  assert.equal(res2.ok, true);
  assert.equal(res2.via, "local");
  assert.equal(calls.length, 0, "must NOT advance past unread seq 1");

  const mid = collectAttentionState({ sessions, decisionCards: [], activityTracker: tracker });
  assert.deepEqual(mid.visible.map((i) => i.sessionId).sort(), ["s1", "s3"]);
  assert.deepEqual(mid.hidden.map((i) => i.sessionId), ["s2"]);

  // Now dismiss s1 (seq 1) -> contiguous prefix covers seq 1 AND seq 2 (stops before s3 seq 3)!
  const s1Item = mid.visible.find((i) => i.sessionId === "s1")!;
  const res1 = await executeDismissItem(s1Item, {
    postAction: async () => {},
    localStore: { dismiss: () => {} },
    activityTracker: tracker,
  });
  assert.equal(res1.ok, true);
  assert.equal(res1.via, "daemon");
  assert.deepEqual(calls, [{ through_seq: 2, incarnation: "inc-v313-1" }]);
  assert.equal(tracker.currentReadThroughSeq, 2);

  // s1 and s2 are now read on daemon; s3 remains unread and visible.
  const end = collectAttentionState({ sessions, decisionCards: [], activityTracker: tracker });
  assert.deepEqual(end.visible.map((i) => i.sessionId), ["s3"]);
  assert.equal(end.hidden.length, 0);
});

test("ActivityReadTracker skips launch entries but stops before decision, form, failure, work_complete, and response", async () => {
  // 1. launch entries are skipped without blocking a dismissed completion (and never advance on their own)
  const launchCalls: number[] = [];
  const launchTracker = new ActivityReadTracker({
    markRead: async (through_seq) => {
      launchCalls.push(through_seq);
      return { read_through_seq: through_seq, high_water_seq: 4 };
    },
  });
  launchTracker.observeFeed(
    makeFeed([
      { seq: 1, kind: "launch", session_id: "", launch_id: "l1", launch_workspace_id: "w1", created_at_ms: 1000 },
      completionEntry(2, "s1", 1),
      { seq: 3, kind: "launch", session_id: "", launch_id: "l2", launch_workspace_id: "w1", created_at_ms: 2000 },
      completionEntry(4, "s2", 1),
    ]),
  );
  // Before dismissing anything, prefix target stays 0 (never advances solely for launch)
  assert.equal(launchTracker.computePrefixTargetSeq(), 0);
  launchTracker.markCompletionDismissed("s1", 1, 2);
  assert.equal(launchTracker.computePrefixTargetSeq(), 2);
  await launchTracker.syncRead();
  assert.deepEqual(launchCalls, [2]);

  // 2. Every non-launch, non-completion ActivityKind blocks the prefix so Web/TUI never lose unread items
  for (const blockerKind of ["decision", "form", "failure", "work_complete", "response"] as const) {
    const calls: number[] = [];
    const tracker = new ActivityReadTracker({
      markRead: async (through_seq) => {
        calls.push(through_seq);
        return { read_through_seq: through_seq, high_water_seq: 2 };
      },
    });
    tracker.observeFeed(
      makeFeed([
        { seq: 1, kind: blockerKind, session_id: "s-other", created_at_ms: 1000 },
        completionEntry(2, "s1", 1),
      ]),
    );
    tracker.markCompletionDismissed("s1", 1, 2);
    assert.equal(tracker.computePrefixTargetSeq(), 0, `${blockerKind} must block covered-prefix advance`);
    const sync = await tracker.syncRead();
    assert.equal(sync.synced, false);
    assert.equal(calls.length, 0);

    // Once Web/TUI marks seq 1 read externally, pi automatically advances through its locally dismissed seq 2!
    tracker.observeFeed(
      makeFeed(
        [
          { seq: 1, kind: blockerKind, session_id: "s-other", created_at_ms: 1000 },
          completionEntry(2, "s1", 1),
        ],
        { read_through_seq: 1 },
      ),
    );
    await flushMicrotasks();
    assert.deepEqual(calls, [2], `clearing ${blockerKind} externally unlocks locally dismissed seq 2`);
  }
});

test("ActivityReadTracker handles unscoped vs scoped dismiss-all, incarnation reset, external read_through_seq, and 4xx/409 resync", async () => {
  // 1. Unscoped dismiss-all advances through newestKnownSeq even with non-completion entries present
  const unscopedCalls: number[] = [];
  const unscopedTracker = new ActivityReadTracker({
    markRead: async (through_seq) => {
      unscopedCalls.push(through_seq);
      return { read_through_seq: through_seq, high_water_seq: 10 };
    },
  });
  unscopedTracker.observeFeed(
    makeFeed(
      [
        { seq: 8, kind: "work_complete", session_id: "s0", created_at_ms: 1000 },
        completionEntry(9, "s1", 1),
      ],
      { high_water_seq: 10 },
    ),
  );
  const s1Row = makeCompletionRow("s1", "One", [1]);
  const s1Items = collectAttentionState({ sessions: new Map([["s1", s1Row]]), decisionCards: [], activityTracker: unscopedTracker }).visible;
  await executeDismissAll(s1Items, {
    postAction: async () => {},
    localStore: { dismiss: () => {} },
    activityTracker: unscopedTracker,
    unscopedDismissAll: true,
  });
  assert.deepEqual(unscopedCalls, [10]);

  // 2. Scoped dismiss-all obeys the covered-prefix rule (does not clear another root's earlier entry)
  const scopedCalls: number[] = [];
  const scopedTracker = new ActivityReadTracker({
    markRead: async (through_seq) => {
      scopedCalls.push(through_seq);
      return { read_through_seq: through_seq, high_water_seq: 2 };
    },
  });
  scopedTracker.observeFeed(makeFeed([completionEntry(1, "other-root", 1), completionEntry(2, "my-root", 1)]));
  const myRow = makeCompletionRow("my-root", "Mine", [1]);
  const scopedItems = collectAttentionState({
    sessions: new Map([["my-root", myRow], ["other-root", makeCompletionRow("other-root", "Other", [1])]]),
    decisionCards: [],
    rootSessionId: "my-root",
    activityTracker: scopedTracker,
  }).visible;
  await executeDismissAll(scopedItems, {
    postAction: async () => {},
    localStore: { dismiss: () => {} },
    activityTracker: scopedTracker,
    unscopedDismissAll: false,
  });
  assert.equal(scopedCalls.length, 0, "scoped dismiss-all must not clear other-root seq 1");
  assert.equal(scopedTracker.isCompletionLocallyHidden("my-root", 1), true);

  // 3. Incarnation change drops local dismissed state and resyncs cleanly
  const resetRes = scopedTracker.observeFeed(
    makeFeed([completionEntry(1, "other-root", 1), completionEntry(2, "my-root", 1)], { incarnation: "inc-restarted" }),
  );
  assert.equal(resetRes.incarnationChanged, true);
  assert.equal(scopedTracker.isCompletionLocallyHidden("my-root", 1), false);

  // 4. External read_through_seq advance from Web/TUI hides read entries in pi immediately
  scopedTracker.observeFeed(
    makeFeed([completionEntry(1, "other-root", 1), completionEntry(2, "my-root", 1)], {
      incarnation: "inc-restarted",
      read_through_seq: 2,
    }),
  );
  assert.equal(scopedTracker.isCompletionReadOnDaemon("my-root", 1), true);

  // 5. 409 / 4xx / "Activity feed changed" triggers onStaleFeed resync without retrying blindly
  let markAttempts = 0;
  let staleRefetches = 0;
  const staleTracker = new ActivityReadTracker({
    markRead: async () => {
      markAttempts += 1;
      const err = Object.assign(new Error("Activity feed changed"), { status: 409 });
      throw err;
    },
    onStaleFeed: () => { staleRefetches += 1; },
  });
  staleTracker.observeFeed(makeFeed([completionEntry(1, "s1", 1)], { incarnation: "inc-old" }));
  staleTracker.markCompletionDismissed("s1", 1, 1);
  const staleOutcome = await staleTracker.syncRead();
  assert.equal(staleOutcome.synced, false);
  assert.equal(staleOutcome.staleFeed, true);
  assert.equal(markAttempts, 1, "must not blindly retry on 409");
  assert.equal(staleRefetches, 1, "must trigger snapshot resync on 409");
});

test("Failures and Decision Cards keep their existing POST /api/v1/actions dismissal paths unchanged", async () => {
  const actionBodies: Record<string, unknown>[] = [];
  const readCalls: number[] = [];
  const tracker = new ActivityReadTracker({
    markRead: async (through_seq) => {
      readCalls.push(through_seq);
      return { read_through_seq: through_seq, high_water_seq: through_seq };
    },
  });
  tracker.observeFeed(makeFeed([]));

  const failedRow: AttentionSessionRow = {
    id: "s-fail",
    title: "Broken",
    state: "failed",
    lifecycle: "failed",
    attention: "failed",
    notification_card: null,
    notification_dismissal: { failure: { generation: 4, state: "failed", last_error: "container exited" } },
  };
  const decisionRow: AttentionSessionRow = {
    id: "s-dec",
    title: "Reviewer",
    state: "running",
    lifecycle: "live",
    attention: "needs_input",
    notification_card: null,
  };
  const decisionCard: DecisionCardWire = {
    decision_id: "dec-99",
    session_id: "s-dec",
    status: "open",
    created_at_ms: 1_770_000_005_000,
    headline: "Approve schema migration?",
  };

  const state = collectAttentionState({
    sessions: new Map([["s-fail", failedRow], ["s-dec", decisionRow]]),
    decisionCards: [decisionCard],
    activityTracker: tracker,
  });
  assert.equal(state.visible.length, 2);

  for (const item of state.visible) {
    const res = await executeDismissItem(item, {
      postAction: async (body) => { actionBodies.push(body); },
      localStore: { dismiss: () => {} },
      activityTracker: tracker,
    });
    assert.equal(res.ok, true);
    assert.equal(res.via, "daemon");
  }

  assert.equal(readCalls.length, 0, "failures and decisions must NOT call /activity/read");
  assert.deepEqual(actionBodies, [
    { action: "respond-decision", session_id: "s-dec", decision_id: "dec-99", kind: "dismiss" },
    {
      action: "dismiss-notification",
      session_id: "s-fail",
      target: { failure: { generation: 4, state: "failed", last_error: "container exited" } },
    },
  ]);
});

// ---------------------------------------------------------------------------
// 3. alertKey distinctness & feed/mj.ts wiring
// ---------------------------------------------------------------------------

test("buildAlertKey distinguishes consecutive dismissal:null completions and stays stable across notice->question upgrade", () => {
  const turn1 = makeCompletionRow("s1", "Alpha", [1]);
  const turn2 = makeCompletionRow("s1", "Alpha", [2]);

  const k1 = buildAlertKey(turn1);
  const k2 = buildAlertKey(turn2);
  assert.ok(k1 && k2);
  assert.notEqual(k1, k2, "consecutive completions with dismissal:null and entries.length===1 must not collide");

  // Upgrading attention from important -> needs_input for the same completed_ordinal keeps the same key
  const turn1Upgraded: AttentionSessionRow = { ...turn1, attention: "needs_input" };
  assert.equal(buildAlertKey(turn1Upgraded), k1);

  // Read or locally hidden completions yield null so they do not alert again
  const tracker = new ActivityReadTracker({ markRead: async () => ({ read_through_seq: 0, high_water_seq: 1 }) });
  tracker.observeFeed(makeFeed([completionEntry(1, "s1", 1)], { read_through_seq: 1 }));
  assert.equal(buildAlertKey(turn1, { activityTracker: tracker }), null);

  // Forms and failures produce distinct keys
  const formA: AttentionSessionRow = {
    id: "s2",
    title: "Form",
    attention: "needs_input",
    notification_card: { badge: "needs_input", dismissal: null, holder: "s2", form: { request_id: "req-1" } },
  };
  const formB: AttentionSessionRow = {
    id: "s2",
    title: "Form",
    attention: "needs_input",
    notification_card: { badge: "needs_input", dismissal: null, holder: "s2", form: { request_id: "req-2" } },
  };
  assert.notEqual(buildAlertKey(formA), buildAlertKey(formB));
});

test("feed.ts classifyFrame preserves activity_feed on snapshot/delta and tolerates missing activity_feed", () => {
  const feed = makeFeed([completionEntry(1, "s1", 1)], { incarnation: "inc-feed-1" });
  const snap = classifyFrame(
    {
      kind: "snapshot",
      cursor: { incarnation: "inc-feed-1", sequence: 1 },
      snapshot: { workspaces: [], sessions: [], activity_feed: feed },
    },
    null,
  );
  assert.equal(snap.action, "snapshot");
  if (snap.action === "snapshot") {
    assert.deepEqual(parseActivityFeed(snap.frame.snapshot.activity_feed), feed);
  }

  const delta = classifyFrame(
    {
      kind: "delta",
      from: { incarnation: "inc-feed-1", sequence: 1 },
      cursor: { incarnation: "inc-feed-1", sequence: 2 },
      sessions: [],
      metadata: { activity_feed: makeFeed([completionEntry(1, "s1", 1)], { incarnation: "inc-feed-1", read_through_seq: 1 }) },
    },
    { incarnation: "inc-feed-1", sequence: 1 },
  );
  assert.equal(delta.action, "delta");
  if (delta.action === "delta") {
    assert.equal(parseActivityFeed(delta.frame.metadata?.activity_feed)?.read_through_seq, 1);
  }

  // Missing activity_feed (pre-3.13.0 shape) does not crash
  assert.equal(parseActivityFeed(undefined), null);
  assert.equal(parseActivityFeed(null), null);
});

test("mj.ts wires ActivityReadTracker, CompletionClassifier, CompletionAlertGate, /activity/read, /snapshot resync, and shutdown cleanup", () => {
  const mjSrc = readFileSync(join(HERE, "mj.ts"), "utf8");
  assert.match(mjSrc, /new ActivityReadTracker\(/);
  assert.match(mjSrc, /"POST",\s*"\/activity\/read",\s*\{\s*through_seq,\s*incarnation\s*\}/);
  assert.match(mjSrc, /"GET",\s*"\/snapshot"/);
  assert.match(mjSrc, /new CompletionClassifier\(/);
  assert.match(mjSrc, /`\/sessions\/\$\{encodeURIComponent\(id\)\}`/);
  assert.match(mjSrc, /new CompletionAlertGate\(/);
  assert.match(mjSrc, /function effectiveAttention\(/);
  assert.match(mjSrc, /activityTracker\.observeFeed\(/);
  assert.match(mjSrc, /completionAlertGate\.stop\(\)/);
  assert.match(mjSrc, /completionClassifier\.stop\(\)/);
  assert.match(mjSrc, /activityTracker\.reset\(\)/);
});
