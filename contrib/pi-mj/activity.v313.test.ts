// Tests for Mjolnir v3.13.0 Activity feed dismissal, assessment-backed
// question-vs-notice classification, deferred completion toasts/bells,
// alertKey distinctness, scope isolation, failure backoff, and map pruning.
//
// Fixture provenance (derived directly from v3.13.0 Go structs, JSON tags,
// and Go server/worker code):
// - `ActivityFeed` / `ActivityFeedEntry`: `go/internal/core/activity_feed.go:4-53`
//   and `go/internal/server/server_viewer_store_test.go:228-234`.
// - `Summary` (`assessment` on `GET /api/v1/sessions/{id}`):
//   `go/internal/core/assessment.go:307-331,436-443`,
//   `go/internal/worker/relay_verdict.go:137-155` ("user_input_required",
//   "work_finished", "assessment_uncertain"),
//   `go/internal/core/relay_snapshot_assessment.go:519-522` (status "superseded",
//   reason "explicit_handoff_or_cancellation"),
//   and `go/internal/server/server_api_sessions.go:232-235`.
// - `NotificationCard` / `NotificationStackEntry` on SSE rows:
//   `go/internal/daemon/daemon_attention.go:942-945,1061-1114`.
// - `POST /api/v1/activity/read` request/response & incarnation mismatch HTTP 500:
//   `go/internal/server/server_api_dashboard.go:507-522`,
//   `go/internal/server/server_api_dashboard_routes_test.go:197`,
//   `go/internal/daemon/daemon_dashboard_api.go:257-266`,
//   and `go/internal/server/server_api_failure.go:208`.

import assert from "node:assert/strict";
import test from "node:test";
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
  resolveEffectiveAttention,
  type ActivityFeedEntryWire,
  type ActivityFeedWire,
  type ActivityReadResultWire,
  type AttentionSessionRow,
  type DecisionCardWire,
  type SessionAssessmentSummaryWire,
  type SessionDetailAssessmentWire,
} from "./attention.ts";
import { classifyFrame } from "./feed.ts";

function makeCompletionRow(
  id: string,
  title: string,
  ordinals: number[],
  extra: Partial<AttentionSessionRow> = {},
): AttentionSessionRow {
  const entries = ordinals.map((ord, idx) => ({
    completed_ordinal: ord,
    completed_at_ms: 1_770_000_000_000 + ord * 1_000 + idx,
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
    pendingCount: () => tasks.size,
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
  for (let i = 0; i < 8; i++) await Promise.resolve();
}

// ---------------------------------------------------------------------------
// 1. Question vs notice classification (real Go core.Summary fixture values)
// ---------------------------------------------------------------------------

test("classifyCompletionFromAssessment matches real v3.13.0 Go core.Summary values", () => {
  const cases: Array<[SessionAssessmentSummaryWire | null | undefined, "question" | "important"]> = [
    // GLiDE-inferred prose question (relay_verdict.go:144 -> "user_input_required")
    [{ turn_id: "cmd-1", revision: 2, status: "assessed", action: "await_input", reason: "user_input_required", retry_at_ms: null }, "question"],
    // Explicit harness InputRequired handoff (relay_snapshot_assessment.go:520-521 -> status "superseded")
    [{ turn_id: "cmd-2", revision: 1, status: "superseded", action: null, reason: "explicit_handoff_or_cancellation", retry_at_ms: null }, "question"],
    // Finished work / notice (relay_verdict.go:146)
    [{ turn_id: "cmd-3", revision: 2, status: "assessed", action: "finished", reason: "work_finished", retry_at_ms: null }, "important"],
    // Uncertain / pending (relay_verdict.go:152)
    [{ turn_id: "cmd-4", revision: 1, status: "assessed", action: "uncertain", reason: "assessment_uncertain", retry_at_ms: null }, "important"],
    [{ turn_id: "cmd-5", revision: 1, status: "pending", action: null, reason: "", retry_at_ms: null }, "important"],
    [null, "important"],
    [undefined, "important"],
  ];
  for (const [summary, expected] of cases) {
    assert.equal(classifyCompletionFromAssessment(summary), expected);
  }
});

test("CompletionClassifier renders notice immediately, upgrades to '? reply waiting', and defers BEL until settled (R5 / Bug 6b)", async () => {
  const timers = makeFakeTimers();
  let resolveFetch!: (v: SessionDetailAssessmentWire) => void;
  const fetched: string[] = [];

  const classifier = new CompletionClassifier({
    fetchSession: (id) => {
      fetched.push(id);
      return new Promise<SessionDetailAssessmentWire>((res) => {
        resolveFetch = res;
      });
    },
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  const row = makeCompletionRow("sess-q1", "Feature work", [7]);
  const sessions = new Map([[row.id, row]]);
  const tracker = new ActivityReadTracker({ markRead: async () => ({ read_through_seq: 0, high_water_seq: 1 }) });
  tracker.observeFeed(makeFeed([completionEntry(1, row.id, 7)]));

  // Use delayMs = 0 to prove BellController STILL waits for classification to settle (Bug 6b).
  let bellCount = 0;
  const bell = new BellController({
    readConfig: () => ({ mode: "terminal", bell: true, delayMs: 0 }),
    isWindowActive: async () => false,
    writeBell: () => { bellCount += 1; },
    now: timers.now,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  classifier.observeRows(sessions.values(), { isReadOnDaemon: (id, ord) => tracker.isCompletionReadOnDaemon(id, ord) });
  await flushMicrotasks();
  assert.equal(classifier.isPending(row.id, 7), true);
  assert.deepEqual(fetched, ["sess-q1"]);

  const before = collectAttentionState({
    sessions,
    decisionCards: [],
    classifyCompletion: (r, e) => classifier.classify(r.id, e.completed_ordinal),
    isClassificationPending: (r, e) => classifier.isPending(r.id, e.completed_ordinal),
    activityTracker: tracker,
  }).visible;
  assert.equal(before[0].kind, "important");
  assert.equal(before[0].glyph, "!");
  assert.equal(before[0].tag, "notice");
  assert.equal(before[0].classificationPending, true);

  bell.observe(before, false);
  timers.advance(500);
  await flushMicrotasks();
  assert.equal(bellCount, 0, "BEL must NOT ring before classification settles even when delayMs=0");

  // Repeated observeRows on same (session, ordinal) must not refetch.
  classifier.observeRows(sessions.values(), { isReadOnDaemon: (id, ord) => tracker.isCompletionReadOnDaemon(id, ord) });
  assert.equal(fetched.length, 1);

  // Resolve assessment as await_input -> upgrades to "? reply waiting" and rings BEL ONCE.
  resolveFetch({
    assessment: {
      turn_id: "turn-7",
      revision: 3,
      status: "assessed",
      action: "await_input",
      reason: "user_input_required",
      retry_at_ms: null,
    },
  });
  await flushMicrotasks();

  const after = collectAttentionState({
    sessions,
    decisionCards: [],
    classifyCompletion: (r, e) => classifier.classify(r.id, e.completed_ordinal),
    isClassificationPending: (r, e) => classifier.isPending(r.id, e.completed_ordinal),
    activityTracker: tracker,
  }).visible;
  assert.equal(after[0].kind, "question");
  assert.equal(after[0].glyph, "?");
  assert.equal(after[0].tag, "reply waiting");
  assert.equal(after[0].tone, "warning");
  assert.equal(after[0].classificationPending, undefined);
  assert.equal(after[0].bellKey, before[0].bellKey);

  bell.observe(after, false);
  await flushMicrotasks();
  assert.equal(bellCount, 1, "BEL rings exactly once after classification settles");

  // Redraws / re-observes never ring a second time.
  bell.observe(after, false);
  timers.advance(5000);
  await flushMicrotasks();
  assert.equal(bellCount, 1);

  bell.stop();
  classifier.stop();
});

test("CompletionClassifier respects MJ_PI_ROOT scope (R4), bounds concurrency, handles errors/timeouts, and classifies unmuted sub-agents", async () => {
  const timers = makeFakeTimers();
  let inFlight = 0;
  let maxObservedConcurrency = 0;
  const requests: string[] = [];
  const resolvers = new Map<string, { resolve: (v: SessionDetailAssessmentWire) => void; reject: (e: Error) => void }>();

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
        });
      }).finally(() => {
        inFlight -= 1;
      });
    },
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  // R4: Under rootSessionId = "helm-a", out-of-scope sessions MUST NOT be fetched.
  const helmRows: AttentionSessionRow[] = [
    makeCompletionRow("helm-a", "Helm A", [1]),
    makeCompletionRow("helm-a-child", "Child A", [1], { subagent_parent_id: "helm-a", notifications_ignored: false }),
    makeCompletionRow("helm-a-muted", "Muted Child A", [1], { subagent_parent_id: "helm-a", notifications_ignored: true }),
    makeCompletionRow("helm-b", "Helm B (out of scope)", [1]),
    makeCompletionRow("helm-c", "Helm C (out of scope)", [1]),
  ];
  classifier.observeRows(helmRows, { rootSessionId: "helm-a" });
  await flushMicrotasks();
  assert.deepEqual(requests.slice().sort(), ["helm-a", "helm-a-child"]);
  assert.ok(!requests.includes("helm-b"), "must not classify out-of-scope session helm-b under MJ_PI_ROOT");
  assert.ok(!requests.includes("helm-c"), "must not classify out-of-scope session helm-c under MJ_PI_ROOT");
  assert.ok(!requests.includes("helm-a-muted"), "must not classify muted sub-agent");

  resolvers.get("helm-a")!.resolve({ assessment: { status: "assessed", action: "await_input", reason: "user_input_required" } });
  resolvers.get("helm-a-child")!.resolve({
    assessment: { status: "superseded", action: null, reason: "explicit_handoff_or_cancellation" },
  });
  await flushMicrotasks();
  assert.equal(classifier.classify("helm-a", 1), "question");
  assert.equal(classifier.classify("helm-a-child", 1), "question");

  // Unscoped bounded concurrency + error + timeout + invalidation on working & newer ordinal
  requests.length = 0;
  const rows: AttentionSessionRow[] = [
    makeCompletionRow("s1", "One", [1]),
    makeCompletionRow("s2", "Two", [1]),
    makeCompletionRow("s3", "Three", [1]),
    makeCompletionRow("s4", "Four", [1]),
    makeCompletionRow("s5", "Five", [1]),
  ];
  classifier.observeRows(rows);
  await flushMicrotasks();
  assert.equal(maxObservedConcurrency, 3);
  assert.equal(requests.length, 3);

  resolvers.get("s1")!.reject(new Error("500 server error"));
  resolvers.get("s2")!.resolve({ assessment: { status: "assessed", action: "await_input", reason: "user_input_required" } });
  // s3 hangs until timeout (2500ms)
  await flushMicrotasks();
  assert.equal(requests.length, 5);
  resolvers.get("s4")!.resolve({ assessment: { status: "assessed", action: "finished", reason: "work_finished" } });
  resolvers.get("s5")!.resolve({ assessment: null });
  await flushMicrotasks();

  timers.advance(2500);
  await flushMicrotasks();
  assert.equal(classifier.classify("s1", 1), "important");
  assert.equal(classifier.classify("s2", 1), "question");
  assert.equal(classifier.classify("s3", 1), "important");
  assert.equal(classifier.isPending("s3", 1), false);

  // Re-observing must not retry failed/timed-out entries
  const beforeReobserve = requests.length;
  classifier.observeRows(rows);
  assert.equal(requests.length, beforeReobserve);

  // s2 returns to working -> cached classification dropped
  classifier.observeRows([makeCompletionRow("s2", "Two", [1], { chat_phase: "running", attention: "working" })]);
  assert.equal(classifier.classify("s2", 1), "important");

  // s1 gets newer ordinal 2 -> fetches again
  classifier.observeRows([makeCompletionRow("s1", "One", [2])]);
  await flushMicrotasks();
  assert.equal(requests.filter((id) => id === "s1").length, 2);

  classifier.stop();
});

test("CompletionAlertGate never wedges on aborted fetch, re-classifies on return to idle, and skips muted sessions (R5 / Bug 4 & 6a)", async () => {
  const timers = makeFakeTimers();
  const fired: Array<{ id: string; key: string; at: number }> = [];
  let fetchCalls = 0;
  let resolveSecondFetch!: (v: SessionDetailAssessmentWire) => void;

  const gate = new CompletionAlertGate({
    onFire: (id, key) => fired.push({ id, key, at: timers.now() }),
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });
  const classifier = new CompletionClassifier({
    fetchSession: (_id, signal) => {
      fetchCalls += 1;
      return new Promise<SessionDetailAssessmentWire>((resolve, reject) => {
        const onAbort = () => reject(new Error("aborted"));
        signal.addEventListener("abort", onAbort, { once: true });
        if (fetchCalls === 2) {
          resolveSecondFetch = (v) => {
            signal.removeEventListener("abort", onAbort);
            resolve(v);
          };
        }
      });
    },
    onResolved: (id, ord) => gate.notifyClassified(id, `completion:${id}:ord:${ord}`),
    onAborted: (id, ord) => gate.notifyClassified(id, `completion:${id}:ord:${ord}`),
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  // Case A (Bug 4): idle -> running mid-fetch aborts fetch; gate MUST settle and fire after delay (never wedge!)
  const idleRow = makeCompletionRow("s1", "Alpha", [1], { chat_phase: "idle" });
  classifier.observeRows([idleRow]);
  await flushMicrotasks();
  const k1 = buildAlertKey(idleRow)!;
  gate.observe("s1", k1, { initial: false, delayMs: 2000, pendingClassification: classifier.isPending("s1", 1) });

  timers.advance(100);
  const runningRow = makeCompletionRow("s1", "Alpha", [1], { chat_phase: "running" });
  classifier.observeRows([runningRow]); // aborts fetch #1
  gate.observe("s1", buildAlertKey(runningRow), {
    initial: false,
    delayMs: 2000,
    pendingClassification: classifier.isPending("s1", 1),
  });

  // Case B: before delay expires, session returns to idle with ord=1 STILL on card -> re-classifies (fetch #2)!
  timers.advance(100);
  classifier.observeRows([idleRow]);
  await flushMicrotasks();
  assert.equal(fetchCalls, 2, "returning to idle with same entry still on card re-classifies it");
  assert.equal(classifier.isPending("s1", 1), true);
  gate.observe("s1", k1, { initial: false, delayMs: 2000, pendingClassification: classifier.isPending("s1", 1) });

  // Delay expires while fetch #2 is in flight -> waits for fetch #2
  timers.advance(2000);
  assert.equal(fired.length, 0);

  // Fetch #2 resolves -> fires ONCE!
  resolveSecondFetch({ assessment: { status: "assessed", action: "await_input", reason: "user_input_required" } });
  await flushMicrotasks();
  assert.equal(fired.length, 1);
  assert.equal(classifier.classify("s1", 1), "question");

  // Case C (pure running flicker without returning to idle): still fires, never wedges
  const s2Idle = makeCompletionRow("s2", "Beta", [1], { chat_phase: "idle" });
  const s2Run = makeCompletionRow("s2", "Beta", [1], { chat_phase: "running" });
  classifier.observeRows([s2Idle]);
  await flushMicrotasks();
  gate.observe("s2", buildAlertKey(s2Idle), { initial: false, delayMs: 2000, pendingClassification: true });
  timers.advance(50);
  classifier.observeRows([s2Run]);
  gate.observe("s2", buildAlertKey(s2Run), { initial: false, delayMs: 2000, pendingClassification: false });
  timers.advance(2000);
  assert.equal(fired.length, 2, "aborted fetch without returning to idle still fires after delay (not wedged)");

  // Case D (Bug 6a): muted session with attention="important", notification_card=null returns null alertKey
  const mutedRow: AttentionSessionRow = {
    id: "s-muted",
    title: "Muted",
    attention: "important",
    notifications_ignored: true,
    notification_card: null,
  };
  assert.equal(buildAlertKey(mutedRow), null);
  assert.equal(buildAlertKey({ ...mutedRow, notifications_ignored: undefined, detail: false }, { knownIgnored: new Set(["s-muted"]) }), null);

  classifier.stop();
  gate.stop();
});

// ---------------------------------------------------------------------------
// 2. Covered-prefix rules (R1 & R2)
// ---------------------------------------------------------------------------

test("R1 (Bug 2 fixed): dismiss-all (even unscoped) NEVER posts newestKnownSeq or collateral-clears open forms, review gates, decisions, failures, or unseen completions", async () => {
  const posts: number[] = [];
  const tracker = new ActivityReadTracker({
    markRead: async (seq) => {
      posts.push(seq);
      return { read_through_seq: seq, high_water_seq: 5 };
    },
  });
  // seq=1 completion (shown), seq=2 open blocking form (skipped),
  // seq=3 open review_checkin (skipped), seq=4 live failure (shown),
  // seq=5 unseen completion that arrived after strip draw.
  tracker.observeFeed(
    makeFeed([
      completionEntry(1, "s1", 1),
      { seq: 2, kind: "form", session_id: "s2", created_at_ms: 2000, holder: "s2", request_id: "req-open", form_message: "Approve prod?" },
      { seq: 3, kind: "decision", session_id: "s3", created_at_ms: 3000, decision_id: "rev-1", review_checkin: true, headline: "Review gate" },
      { seq: 4, kind: "failure", session_id: "s-fail", created_at_ms: 4000, failure_gen: 1, failure_attention: "failed" },
      completionEntry(5, "s4", 1),
    ]),
  );

  const sessions = new Map<string, AttentionSessionRow>([
    ["s1", makeCompletionRow("s1", "One", [1])],
    ["s2", { id: "s2", title: "Two", state: "running", lifecycle: "live", attention: "needs_input", notification_card: { badge: "needs_input", entries: [], dismissal: null, holder: "s2", form: { request_id: "req-open", message: "Approve prod?" } } }],
    ["s3", { id: "s3", title: "Three", state: "running", lifecycle: "live", attention: "needs_input", notification_card: null }],
  ]);
  const reviewCard: DecisionCardWire = { decision_id: "rev-1", session_id: "s3", status: "open", kind: "review_checkin", created_at_ms: 3000, headline: "Review gate" };
  const drawn = collectAttentionState({ sessions, decisionCards: [reviewCard], activityTracker: tracker }).visible;

  const outcome = await executeDismissAll(drawn, {
    postAction: async () => {},
    localStore: { dismiss: () => {} },
    activityTracker: tracker,
  });
  assert.equal(outcome.skippedBlocking, 2);
  // Advances ONLY through seq=1 (the dismissed completion), stopping before open form seq=2!
  assert.deepEqual(posts, [1]);
  assert.equal(tracker.currentReadThroughSeq, 1);
  assert.equal(tracker.isCompletionReadOnDaemon("s4", 1), false, "unseen s4 at seq=5 remains unread");
});

test("R2 (Bug 1 fixed): historical entries, launch, and live response are stepped over without advancing alone; live decision/form/failure/work_complete block", async () => {
  // 1. Historical form/decision/failure/work_complete + launch + live response NEVER block a later dismissed completion,
  //    NEVER advance on their own, and NEVER advance beyond the last dismissed completion!
  const posts: number[] = [];
  const tracker = new ActivityReadTracker({
    markRead: async (seq) => {
      posts.push(seq);
      return { read_through_seq: seq, high_water_seq: 10 };
    },
  });
  tracker.observeFeed(
    makeFeed([
      { seq: 1, kind: "launch", session_id: "", launch_id: "l1", launch_workspace_id: "w1", created_at_ms: 1000 },
      { seq: 2, kind: "form", session_id: "s0", created_at_ms: 2000, historical: true, holder: "s0", request_id: "r1" },
      { seq: 3, kind: "decision", session_id: "s0", created_at_ms: 3000, historical: true, decision_id: "d1" },
      { seq: 4, kind: "response", session_id: "s0", created_at_ms: 4000, decision_id: "d1" }, // live response receipt
      { seq: 5, kind: "failure", session_id: "s0", created_at_ms: 5000, historical: true, failure_gen: 1, failure_attention: "failed" },
      { seq: 6, kind: "work_complete", session_id: "s0", created_at_ms: 6000, historical: true, episode_id: "ep1" },
      completionEntry(7, "s1", 1),
      { seq: 8, kind: "response", session_id: "s0", created_at_ms: 8000, historical: true, decision_id: "d2" },
      { seq: 9, kind: "launch", session_id: "", launch_id: "l2", launch_workspace_id: "w1", created_at_ms: 9000 },
      completionEntry(10, "s2", 1),
    ]),
  );

  // Before dismissing any completion: must stay 0 (never advances alone for launch/historical/response).
  assert.equal(tracker.computePrefixTargetSeq(), 0);

  // Dismiss s1 (seq=7): advances strictly to seq=7 (carries past seq 1..6, does NOT advance into trailing seq 8..9!).
  tracker.markCompletionDismissed("s1", 1, 7);
  assert.equal(tracker.computePrefixTargetSeq(), 7);
  const res = await tracker.syncRead({ userTriggered: true });
  assert.equal(res.synced, true);
  assert.deepEqual(posts, [7]);

  // Dismiss s2 (seq=10): carries past seq 8..9 to seq=10.
  tracker.markCompletionDismissed("s2", 1, 10);
  await tracker.syncRead({ userTriggered: true });
  assert.deepEqual(posts, [7, 10]);

  // 2. Every LIVE (non-historical) actionable kind (decision, form, failure, work_complete) blocks the prefix!
  for (const liveKind of ["decision", "form", "failure", "work_complete"] as const) {
    const kPosts: number[] = [];
    const t = new ActivityReadTracker({
      markRead: async (seq) => {
        kPosts.push(seq);
        return { read_through_seq: seq, high_water_seq: 2 };
      },
    });
    t.observeFeed(
      makeFeed([
        { seq: 1, kind: liveKind, session_id: "s-other", created_at_ms: 1000 },
        completionEntry(2, "s1", 1),
      ]),
    );
    t.markCompletionDismissed("s1", 1, 2);
    assert.equal(t.computePrefixTargetSeq(), 0, `live ${liveKind} must block covered prefix`);
    const s = await t.syncRead({ userTriggered: true });
    assert.equal(s.synced, false);
    assert.equal(kPosts.length, 0);

    // Once that live entry transitions to historical:true on the next delta, pi automatically advances through seq=2!
    t.observeFeed(
      makeFeed(
        [
          { seq: 1, kind: liveKind, session_id: "s-other", created_at_ms: 1000, historical: true },
          completionEntry(2, "s1", 1),
        ],
        { revision: 2 },
      ),
    );
    await flushMicrotasks();
    assert.deepEqual(kPosts, [2], `${liveKind} becoming historical unlocks locally dismissed seq=2`);
  }
});

// ---------------------------------------------------------------------------
// 3. Sync failure handling, no-loop guarantee, exponential backoff & cap (R3 / Bug 3)
// ---------------------------------------------------------------------------

test("R3 (Bug 3 fixed): HTTP 500 'Activity feed changed' or same-incarnation non-2xx refetches ONCE, never loops, backs off, caps attempts, and surfaces quietly once", async () => {
  const timers = makeFakeTimers();
  let postCount = 0;
  let refetchCount = 0;
  const persistentAlerts: Array<{ err: string; target: number }> = [];
  const sameFeed = makeFeed([completionEntry(1, "s1", 1)], { incarnation: "inc-same", read_through_seq: 0 });

  const tracker = new ActivityReadTracker({
    markRead: async () => {
      postCount += 1;
      // Real Go error for incarnation mismatch: HTTP 500 {"error":"Activity feed changed"}
      throw Object.assign(new Error("Activity feed changed"), { status: 500 });
    },
    onRefetchSnapshot: () => {
      refetchCount += 1;
      queueMicrotask(() => {
        tracker.observeFeed(sameFeed);
      });
    },
    onPersistentFailure: (err, target) => persistentAlerts.push({ err, target }),
    baseBackoffMs: 2_000,
    maxBackoffMs: 16_000,
    maxAttemptsPerTarget: 3,
    now: timers.now,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  tracker.observeFeed(sameFeed);
  tracker.markCompletionDismissed("s1", 1, 1);

  // Attempt 1 fails -> refetches ONCE -> sameFeed observed -> MUST NOT loop!
  const r1 = await tracker.syncRead({ userTriggered: true });
  await flushMicrotasks();
  assert.equal(r1.synced, false);
  assert.equal(r1.refetched, true);
  assert.equal(postCount, 1, "exactly 1 POST on first failure — zero loop");
  assert.equal(refetchCount, 1, "exactly 1 snapshot refetch on first failure — zero loop");
  assert.equal(timers.pendingCount(), 0, "no background retry loop without a new user trigger");

  // Extra feed updates with same incarnation & same target still do NOT retry automatically.
  tracker.observeFeed({ ...sameFeed, revision: 2 });
  await flushMicrotasks();
  assert.equal(postCount, 1);
  assert.equal(refetchCount, 1);

  // Rapid user dismissal inside 2000ms backoff schedules ONE timer instead of hammering immediately.
  const rDuringBackoff = await tracker.syncRead({ userTriggered: true });
  assert.equal(rDuringBackoff.synced, false);
  assert.ok((rDuringBackoff.backoffMs ?? 0) > 0);
  assert.equal(postCount, 1);

  // Advance 2000ms -> backoff timer fires Attempt 2 (no second snapshot refetch; persistent failure surfaced ONCE).
  timers.advance(2_000);
  await flushMicrotasks();
  assert.equal(postCount, 2);
  assert.equal(refetchCount, 1, "must NOT refetch snapshot again for the same target");
  assert.equal(persistentAlerts.length, 1, "persistent failure surfaced quietly once");
  assert.ok(tracker.syncFailureNotice);

  // Advance 4000ms (2x exponential backoff) + user trigger -> Attempt 3 (reaches hard cap = 3).
  timers.advance(4_000);
  await tracker.syncRead({ userTriggered: true });
  await flushMicrotasks();
  assert.equal(postCount, 3);
  assert.equal(persistentAlerts.length, 1, "still only surfaced once");

  // Further user triggers after cap are refused without posting even after huge time jump.
  timers.advance(120_000);
  const rCapped = await tracker.syncRead({ userTriggered: true });
  assert.equal(rCapped.capped, true);
  assert.equal(postCount, 3, "hard cap stops all further POSTs for the same target");

  // New incarnation arrives via snapshot -> resets local dismissals AND failure state cleanly!
  const newInc = tracker.observeFeed(
    makeFeed([completionEntry(1, "s1", 1)], { incarnation: "inc-new", read_through_seq: 0 }),
  );
  assert.equal(newInc.incarnationChanged, true);
  assert.equal(tracker.syncFailureNotice, null);
  assert.equal(tracker.isCompletionLocallyHidden("s1", 1), false);

  tracker.stop();
});

test("ActivityReadTracker serializes 3+ overlapping syncRead callers without premature return (Finding 8)", async () => {
  const posts: number[] = [];
  let releaseFirst!: () => void;
  let firstStarted = false;

  const tracker = new ActivityReadTracker({
    markRead: async (seq) => {
      posts.push(seq);
      if (!firstStarted) {
        firstStarted = true;
        await new Promise<void>((r) => { releaseFirst = r; });
      }
      return { read_through_seq: seq, high_water_seq: 3 };
    },
  });
  tracker.observeFeed(makeFeed([completionEntry(1, "s1", 1), completionEntry(2, "s2", 1), completionEntry(3, "s3", 1)]));

  tracker.markCompletionDismissed("s1", 1, 1);
  const p1 = tracker.syncRead({ userTriggered: true });
  await flushMicrotasks();

  // While p1 (seq=1) is in flight, two more callers dismiss s2 and s3 concurrently.
  tracker.markCompletionDismissed("s2", 1, 2);
  const p2 = tracker.syncRead({ userTriggered: true });
  tracker.markCompletionDismissed("s3", 1, 3);
  const p3 = tracker.syncRead({ userTriggered: true });

  releaseFirst();
  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.equal(r1.synced, true);
  assert.equal(r2.synced, true, "caller 2 receives follow-up sync result");
  assert.equal(r3.synced, true, "caller 3 receives follow-up sync result instead of premature false");
  assert.deepEqual(posts, [1, 3]);
  assert.equal(tracker.currentReadThroughSeq, 3);
});

// ---------------------------------------------------------------------------
// 4. Memory pruning & bounds (R6 / Bug 5)
// ---------------------------------------------------------------------------

test("R6 (Bug 5 fixed): ActivityReadTracker and CompletionAlertGate prune evicted/destroyed sessions and stay bounded", () => {
  const tracker = new ActivityReadTracker({ markRead: async () => ({ read_through_seq: 0, high_water_seq: 0 }) });
  tracker.observeFeed(makeFeed([completionEntry(1, "blocker", 1), completionEntry(2, "ephemeral", 1)]));
  tracker.markCompletionDismissed("ephemeral", 1, 2);
  assert.equal(tracker.isCompletionLocallyHidden("ephemeral", 1), true);

  // Session "ephemeral" is destroyed/archived/evicted -> disappears from feed.entries:
  tracker.observeFeed(makeFeed([completionEntry(1, "blocker", 1)], { revision: 2, high_water_seq: 2 }));
  assert.equal(tracker.isCompletionLocallyHidden("ephemeral", 1), false, "evicted/destroyed session is pruned from local dismissals");

  // pruneSessions also drops pre-feed dismissals when sessions leave the snapshot
  tracker.markCompletionDismissed("ghost", 1);
  assert.equal(tracker.isCompletionLocallyHidden("ghost", 1), true);
  tracker.pruneSessions(new Set(["blocker"]));
  assert.equal(tracker.isCompletionLocallyHidden("ghost", 1), false);

  // CompletionAlertGate.pruneSessions cleans seenKeys for sessions absent from new snapshot
  const gate = new CompletionAlertGate({ onFire: () => {} });
  gate.observe("alive", "completion:alive:ord:1", { initial: true, delayMs: 2000, pendingClassification: false });
  gate.observe("gone", "completion:gone:ord:1", { initial: true, delayMs: 2000, pendingClassification: false });
  assert.equal(gate.hasSeen("gone"), true);
  gate.pruneSessions(new Set(["alive"]));
  assert.equal(gate.hasSeen("gone"), false);
  assert.equal(gate.hasSeen("alive"), true);
  gate.stop();
});

// ---------------------------------------------------------------------------
// 5. Failures, Decision Cards, alertKey distinctness, and full behavioural pipeline (R7)
// ---------------------------------------------------------------------------

test("Failures and Decision Cards keep POST /api/v1/actions dismissal unchanged, and buildAlertKey stays distinct", async () => {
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
  for (const item of state.visible) {
    const res = await executeDismissItem(item, {
      postAction: async (body) => { actionBodies.push(body); },
      localStore: { dismiss: () => {} },
      activityTracker: tracker,
    });
    assert.equal(res.ok, true);
    assert.equal(res.via, "daemon");
  }
  assert.equal(readCalls.length, 0);
  assert.deepEqual(actionBodies, [
    { action: "respond-decision", session_id: "s-dec", decision_id: "dec-99", kind: "dismiss" },
    {
      action: "dismiss-notification",
      session_id: "s-fail",
      target: { failure: { generation: 4, state: "failed", last_error: "container exited" } },
    },
  ]);

  // Consecutive dismissal:null completions do not collide; notice->question keeps the same key
  const turn1 = makeCompletionRow("s1", "Alpha", [1]);
  const turn2 = makeCompletionRow("s1", "Alpha", [2]);
  assert.notEqual(buildAlertKey(turn1), buildAlertKey(turn2));
  assert.equal(buildAlertKey({ ...turn1, attention: "needs_input" }), buildAlertKey(turn1));
});

test("End-to-end behavioural v3.13.0 SSE pipeline: snapshot -> delta -> classify -> toast/bell once -> dismiss -> external read", async () => {
  const timers = makeFakeTimers();
  const readPosts: Array<{ through_seq: number; incarnation: string }> = [];
  const toasts: Array<{ id: string; attention: string }> = [];
  let bells = 0;

  const sessions = new Map<string, AttentionSessionRow>();
  let cursor: { incarnation: string; sequence: number } | null = null;
  const resolvers = new Map<string, (v: SessionDetailAssessmentWire) => void>();

  const tracker = new ActivityReadTracker({
    markRead: async (through_seq, incarnation) => {
      readPosts.push({ through_seq, incarnation });
      return { read_through_seq: through_seq, high_water_seq: through_seq };
    },
    now: timers.now,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  const bell = new BellController({
    readConfig: () => ({ mode: "terminal", bell: true, delayMs: 500 }),
    isWindowActive: async () => false,
    writeBell: () => { bells += 1; },
    now: timers.now,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  const gate = new CompletionAlertGate({
    onFire: (id, key) => {
      const row = sessions.get(id);
      if (!row || buildAlertKey(row, { activityTracker: tracker }) !== key) return;
      toasts.push({
        id,
        attention: resolveEffectiveAttention(row, {
          activityTracker: tracker,
          classifyCompletion: (r, e) => classifier.classify(r.id, e.completed_ordinal),
        }),
      });
    },
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  const classifier = new CompletionClassifier({
    fetchSession: (id) => new Promise<SessionDetailAssessmentWire>((res) => { resolvers.set(id, res); }),
    onResolved: (id, ord) => {
      gate.notifyClassified(id, `completion:${id}:ord:${ord}`);
      reconcile(false);
    },
    onAborted: (id, ord) => {
      gate.notifyClassified(id, `completion:${id}:ord:${ord}`);
      reconcile(false);
    },
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  function reconcile(baseline: boolean) {
    const visible = collectAttentionState({
      sessions,
      decisionCards: [],
      classifyCompletion: (r, e) => classifier.classify(r.id, e.completed_ordinal),
      isClassificationPending: (r, e) => classifier.isPending(r.id, e.completed_ordinal),
      activityTracker: tracker,
    }).visible;
    bell.observe(visible, baseline);
    return visible;
  }

  function applySseFrame(raw: unknown) {
    const cls = classifyFrame<AttentionSessionRow>(raw, cursor);
    assert.ok(cls.action === "snapshot" || cls.action === "delta");
    cursor = cls.frame.cursor;
    const isSnap = cls.action === "snapshot";
    if (isSnap) {
      tracker.observeFeed(cls.frame.snapshot.activity_feed);
      sessions.clear();
      for (const r of cls.frame.snapshot.sessions) sessions.set(r.id, r);
      const liveIds = new Set(sessions.keys());
      tracker.pruneSessions(liveIds);
      gate.pruneSessions(liveIds);
    } else {
      if (cls.frame.metadata && "activity_feed" in cls.frame.metadata) {
        tracker.observeFeed(cls.frame.metadata.activity_feed);
      }
      for (const [id, r] of cls.frame.sessions) {
        if (r === null) sessions.delete(id);
        else sessions.set(id, r);
      }
    }
    classifier.observeRows(sessions.values(), {
      isReadOnDaemon: (id, ord) => tracker.isCompletionReadOnDaemon(id, ord),
    });
    for (const r of sessions.values()) {
      const key = buildAlertKey(r, { activityTracker: tracker });
      const ord = key?.startsWith(`completion:${r.id}:ord:`) ? Number(key.slice(`completion:${r.id}:ord:`.length)) : NaN;
      gate.observe(r.id, key, {
        initial: isSnap,
        delayMs: 500,
        pendingClassification: Number.isFinite(ord) && classifier.isPending(r.id, ord),
      });
    }
    return reconcile(isSnap);
  }

  // 1. Initial snapshot with no unread entries (and verify missing activity_feed toleration separately)
  assert.equal(parseActivityFeed(undefined), null);
  applySseFrame({
    kind: "snapshot",
    cursor: { incarnation: "inc-e2e", sequence: 1 },
    snapshot: { workspaces: [], sessions: [], activity_feed: makeFeed([], { incarnation: "inc-e2e" }) },
  });

  // 2. Delta arrives: historical form at seq=1 + completion on s1 at seq=2
  const s1 = makeCompletionRow("s1", "Navigator", [3]);
  const vis1 = applySseFrame({
    kind: "delta",
    from: { incarnation: "inc-e2e", sequence: 1 },
    cursor: { incarnation: "inc-e2e", sequence: 2 },
    sessions: [["s1", s1]],
    metadata: {
      activity_feed: makeFeed(
        [
          { seq: 1, kind: "form", session_id: "s0", created_at_ms: 1000, historical: true, holder: "s0", request_id: "r0" },
          completionEntry(2, "s1", 3),
        ],
        { incarnation: "inc-e2e", revision: 2 },
      ),
    },
  });
  await flushMicrotasks();
  assert.equal(vis1[0].tag, "notice");
  assert.equal(resolveEffectiveAttention(s1, { activityTracker: tracker, classifyCompletion: (r, e) => classifier.classify(r.id, e.completed_ordinal) }), "important");

  // Delay elapses while assessment is still pending -> NEITHER toast NOR bell fires yet
  timers.advance(600);
  await flushMicrotasks();
  assert.equal(toasts.length, 0);
  assert.equal(bells, 0);

  // Assessment resolves as await_input -> upgrades to needs_input / "? reply waiting", fires 1 toast + 1 bell!
  resolvers.get("s1")!({
    assessment: { turn_id: "t3", revision: 1, status: "assessed", action: "await_input", reason: "user_input_required", retry_at_ms: null },
  });
  await flushMicrotasks();
  assert.equal(resolveEffectiveAttention(s1, { activityTracker: tracker, classifyCompletion: (r, e) => classifier.classify(r.id, e.completed_ordinal) }), "needs_input");
  assert.deepEqual(toasts, [{ id: "s1", attention: "needs_input" }]);
  assert.equal(bells, 1);

  // 3. Dismiss s1 -> steps over historical form (seq=1) and posts through_seq=2!
  const visAfterResolve = reconcile(false);
  const dismissRes = await executeDismissItem(visAfterResolve[0], {
    postAction: async () => {},
    localStore: { dismiss: () => {} },
    activityTracker: tracker,
  });
  assert.equal(dismissRes.via, "daemon");
  assert.deepEqual(readPosts, [{ through_seq: 2, incarnation: "inc-e2e" }]);
  assert.equal(resolveEffectiveAttention(s1, { activityTracker: tracker }), "idle");

  // 4. Delta with external read_through_seq advance hides a new completion on s2 immediately
  const s2 = makeCompletionRow("s2", "Science", [1]);
  const visExternal = applySseFrame({
    kind: "delta",
    from: { incarnation: "inc-e2e", sequence: 2 },
    cursor: { incarnation: "inc-e2e", sequence: 3 },
    sessions: [["s2", s2]],
    metadata: {
      activity_feed: makeFeed(
        [
          { seq: 1, kind: "form", session_id: "s0", created_at_ms: 1000, historical: true, holder: "s0", request_id: "r0" },
          completionEntry(2, "s1", 3),
          completionEntry(3, "s2", 1),
        ],
        {
          incarnation: "inc-e2e",
          revision: 3,
          read_through_seq: 3,
          high_water_seq: 3,
        },
      ),
    },
  });
  assert.equal(visExternal.length, 0);
  assert.equal(resolveEffectiveAttention(s2, { activityTracker: tracker }), "idle");

  bell.stop();
  gate.stop();
  classifier.stop();
  tracker.stop();
});
