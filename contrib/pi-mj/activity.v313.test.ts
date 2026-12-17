// Tests for Mjolnir v3.13.0 Activity feed dismissal, assessment-backed
// question-vs-notice classification, deferred completion toasts/bells,
// alertKey distinctness, Decision Card & work_complete prefix rules,
// failure backoff/cap clearing, live-safe bounds, and real mj.ts runtime wiring.
//
// Fixture provenance (ONLY shapes Go v3.13.0 actually emits):
// - `ActivityFeed` / `ActivityFeedEntry`: `go/internal/core/activity_feed.go:4-53`,
//   `go/internal/server/server_viewer_store_test.go:228-234`.
// - Retained `decision` NEVER has `historical: true` even after resolution:
//   `TestActivityDecisionSurvivesSessionFailureAndResolution`
//   (`go/internal/daemon/daemon_activity_feed_test.go:472-498`).
// - `form`, `failure`, `work_complete` transition `historical: false -> true` via
//   `finishActivity`; `response` arrives `historical: true`:
//   `TestActivityHistorySurvivesSlotReuseAndRestart`
//   (`go/internal/daemon/daemon_activity_feed_test.go:500-585`).
// - `work_complete` dismissal via `POST /api/v1/actions`:
//   `go/internal/server/server_actions.go:227-244`,
//   `go/internal/core/attention.go:169-192`,
//   `go/internal/daemon/daemon_actions.go:122-137`.
// - `Summary` (`assessment` on `GET /api/v1/sessions/{id}`):
//   `go/internal/core/assessment.go:307-331,436-443`,
//   `go/internal/worker/relay_verdict.go:137-155`,
//   `go/internal/core/relay_snapshot_assessment.go:519-522`.
// - `POST /api/v1/activity/read` & HTTP 500 `"Activity feed changed"`:
//   `go/internal/server/server_api_dashboard.go:507-522`,
//   `go/internal/server/server_api_dashboard_routes_test.go:197`,
//   `go/internal/daemon/daemon_dashboard_api.go:257-266`,
//   `go/internal/server/server_api_failure.go:208`.

import assert from "node:assert/strict";
import test from "node:test";
import {
  ActivityReadTracker,
  BellController,
  buildAlertKey,
  buildWorkCompleteDismissBody,
  classifyCompletionFromAssessment,
  collectAttentionState,
  CompletionAlertGate,
  CompletionClassifier,
  createV313AttentionRuntime,
  DecisionCardStore,
  executeDismissAll,
  executeDismissItem,
  parseActivityFeed,
  resolveEffectiveAttention,
  type ActivityFeedEntryWire,
  type ActivityFeedWire,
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

function makeIdleRow(id: string, title: string, extra: Partial<AttentionSessionRow> = {}): AttentionSessionRow {
  return {
    id,
    title,
    state: "running",
    lifecycle: "live",
    chat_phase: "idle",
    attention: "idle",
    notifications_ignored: false,
    notification_card: null,
    last_activity_at_ms: 1_770_000_000_000,
    ...extra,
  };
}

function makeFeed(
  entries: ActivityFeedEntryWire[],
  opts: Partial<Omit<ActivityFeedWire, "entries">> = {},
): ActivityFeedWire {
  const maxSeq = entries.reduce((m, e) => Math.max(m, e.seq), opts.read_through_seq ?? 0);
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
      tasks.set(id, { due: now + Math.max(0, ms), fn });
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
// 1. Assessment classification (1A / R4 / R5)
// ---------------------------------------------------------------------------

test("classifyCompletionFromAssessment matches real Go core.Summary values", () => {
  const cases: Array<[SessionAssessmentSummaryWire | null | undefined, "question" | "important"]> = [
    [{ turn_id: "cmd-1", revision: 2, status: "assessed", action: "await_input", reason: "user_input_required", retry_at_ms: null }, "question"],
    [{ turn_id: "cmd-2", revision: 1, status: "superseded", action: null, reason: "explicit_handoff_or_cancellation", retry_at_ms: null }, "question"],
    [{ turn_id: "cmd-3", revision: 2, status: "assessed", action: "finished", reason: "work_finished", retry_at_ms: null }, "important"],
    [{ turn_id: "cmd-4", revision: 1, status: "assessed", action: "uncertain", reason: "assessment_uncertain", retry_at_ms: null }, "important"],
    [{ turn_id: "cmd-5", revision: 1, status: "pending", action: null, reason: "", retry_at_ms: null }, "important"],
    [null, "important"],
    [undefined, "important"],
  ];
  for (const [summary, expected] of cases) {
    assert.equal(classifyCompletionFromAssessment(summary), expected);
  }
});

test("CompletionClassifier renders notice immediately, upgrades to '? reply waiting', and defers BEL until settled (R5)", async () => {
  const timers = makeFakeTimers();
  let resolveFetch!: (v: SessionDetailAssessmentWire) => void;
  const fetched: string[] = [];

  const classifier = new CompletionClassifier({
    fetchSession: (id) => {
      fetched.push(id);
      return new Promise<SessionDetailAssessmentWire>((res) => { resolveFetch = res; });
    },
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  const row = makeCompletionRow("sess-q1", "Feature work", [7]);
  const sessions = new Map([[row.id, row]]);
  const tracker = new ActivityReadTracker({ markRead: async () => ({ read_through_seq: 0, high_water_seq: 1 }) });
  tracker.observeFeed(makeFeed([completionEntry(1, row.id, 7)]));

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
  assert.deepEqual(fetched, ["sess-q1"]);

  const before = collectAttentionState({
    sessions,
    decisionCards: [],
    classifyCompletion: (r, e) => classifier.classify(r.id, e.completed_ordinal),
    isClassificationPending: (r, e) => classifier.isPending(r.id, e.completed_ordinal),
    activityTracker: tracker,
  }).visible;
  assert.equal(before[0].tag, "notice");
  assert.equal(before[0].classificationPending, true);

  bell.observe(before, false);
  timers.advance(500);
  await flushMicrotasks();
  assert.equal(bellCount, 0, "BEL waits for classification even at delayMs=0");

  resolveFetch({
    assessment: { turn_id: "turn-7", revision: 3, status: "assessed", action: "await_input", reason: "user_input_required", retry_at_ms: null },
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
  assert.equal(after[0].bellKey, before[0].bellKey);

  bell.observe(after, false);
  await flushMicrotasks();
  assert.equal(bellCount, 1);

  bell.stop();
  classifier.stop();
});

test("R4 (Adv H): CompletionClassifier scopes fetches to root + descendants under MJ_PI_ROOT, including late sub-agent hydration", async () => {
  const fetched: string[] = [];
  const classifier = new CompletionClassifier({
    fetchSession: async (id) => {
      fetched.push(id);
      return { assessment: { status: "assessed", action: "await_input", reason: "user_input_required" } };
    },
  });

  const root = makeCompletionRow("root", "Root", [1]);
  const other = makeCompletionRow("other", "Other", [1]);
  const child = makeCompletionRow("child", "Child", [1], { subagent_parent_id: "root", notifications_ignored: false });
  const mutedChild = makeCompletionRow("muted-child", "Muted", [1], { subagent_parent_id: "root", notifications_ignored: true });
  const grandchild = makeCompletionRow("grandchild", "Grand", [1], { subagent_parent_id: "child", notifications_ignored: false });

  classifier.observeRows([root, other, grandchild], { rootSessionId: "root" });
  await flushMicrotasks();
  assert.deepEqual(fetched, ["root"]);

  classifier.observeRows([root, other, child, mutedChild, grandchild], { rootSessionId: "root" });
  await flushMicrotasks();
  assert.deepEqual(fetched, ["root", "child", "grandchild"]);
  assert.equal(classifier.classify("child", 1), "question");
  assert.equal(classifier.classify("grandchild", 1), "question");
  classifier.stop();
});

test("CompletionClassifier bounds concurrency, caches errors/timeouts without retry, and drops cache on working or newer ordinal", async () => {
  const timers = makeFakeTimers();
  let inFlight = 0;
  let maxConcurrency = 0;
  const requests: string[] = [];
  const resolvers = new Map<string, { resolve: (v: SessionDetailAssessmentWire) => void; reject: (e: Error) => void }>();

  const classifier = new CompletionClassifier({
    maxConcurrency: 3,
    timeoutMs: 2500,
    fetchSession: (id, signal) => {
      requests.push(id);
      inFlight += 1;
      maxConcurrency = Math.max(maxConcurrency, inFlight);
      return new Promise<SessionDetailAssessmentWire>((resolve, reject) => {
        const onAbort = () => reject(new Error("aborted"));
        signal.addEventListener("abort", onAbort, { once: true });
        resolvers.set(id, {
          resolve: (v) => { signal.removeEventListener("abort", onAbort); resolve(v); },
          reject: (e) => { signal.removeEventListener("abort", onAbort); reject(e); },
        });
      }).finally(() => { inFlight -= 1; });
    },
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  const rows = [
    makeCompletionRow("s1", "One", [1]),
    makeCompletionRow("s2", "Two", [1]),
    makeCompletionRow("s3", "Three", [1]),
    makeCompletionRow("s4", "Four", [1]),
    makeCompletionRow("s5", "Five", [1]),
  ];
  classifier.observeRows(rows);
  await flushMicrotasks();
  assert.equal(maxConcurrency, 3);
  assert.equal(requests.length, 3);

  resolvers.get("s1")!.reject(new Error("HTTP 500"));
  resolvers.get("s2")!.resolve({ assessment: { status: "assessed", action: "await_input", reason: "user_input_required" } });
  await flushMicrotasks();
  resolvers.get("s4")!.resolve({ assessment: { status: "assessed", action: "finished", reason: "work_finished" } });
  resolvers.get("s5")!.resolve({ assessment: null });
  await flushMicrotasks();
  timers.advance(2500); // s3 times out
  await flushMicrotasks();

  assert.equal(classifier.classify("s1", 1), "important");
  assert.equal(classifier.classify("s2", 1), "question");
  assert.equal(classifier.classify("s3", 1), "important");
  assert.equal(classifier.isPending("s3", 1), false);

  const countBefore = requests.length;
  classifier.observeRows(rows);
  assert.equal(requests.length, countBefore, "must not retry failed/timed-out entries");

  classifier.observeRows([makeCompletionRow("s2", "Two", [1], { chat_phase: "running", attention: "working" })]);
  assert.equal(classifier.classify("s2", 1), "important");

  classifier.observeRows([makeCompletionRow("s1", "One", [2])]);
  await flushMicrotasks();
  assert.equal(requests.filter((id) => id === "s1").length, 2);
  classifier.stop();
});

test("R5: CompletionAlertGate never wedges on aborted fetch and re-classifies on return to idle", async () => {
  const timers = makeFakeTimers();
  const fired: string[] = [];
  let fetchCalls = 0;
  let resolveSecond!: (v: SessionDetailAssessmentWire) => void;

  const gate = new CompletionAlertGate({
    onFire: (id, key) => fired.push(`${id}:${key}`),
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
          resolveSecond = (v) => { signal.removeEventListener("abort", onAbort); resolve(v); };
        }
      });
    },
    onResolved: (id, ord) => gate.notifyClassified(id, `completion:${id}:ord:${ord}`),
    onAborted: (id, ord) => gate.notifyClassified(id, `completion:${id}:ord:${ord}`),
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  const idleRow = makeCompletionRow("s1", "Alpha", [1]);
  classifier.observeRows([idleRow]);
  await flushMicrotasks();
  const k1 = buildAlertKey(idleRow)!;
  gate.observe("s1", k1, { initial: false, delayMs: 2000, pendingClassification: classifier.isPending("s1", 1) });

  // Flicker to running -> aborts fetch 1
  classifier.observeRows([makeCompletionRow("s1", "Alpha", [1], { chat_phase: "running" })]);
  gate.observe("s1", k1, { initial: false, delayMs: 2000, pendingClassification: classifier.isPending("s1", 1) });

  // Return to idle with ord=1 still on card -> re-classifies (fetch 2)
  classifier.observeRows([idleRow]);
  await flushMicrotasks();
  assert.equal(fetchCalls, 2);
  gate.observe("s1", k1, { initial: false, delayMs: 2000, pendingClassification: true });

  timers.advance(2000);
  assert.equal(fired.length, 0);
  resolveSecond({ assessment: { status: "assessed", action: "await_input", reason: "user_input_required" } });
  await flushMicrotasks();
  assert.deepEqual(fired, ["s1:completion:s1:ord:1"]);

  // Pure running flicker without returning to idle -> still settles and fires after delay
  const s2Idle = makeCompletionRow("s2", "Beta", [1]);
  const s2Run = makeCompletionRow("s2", "Beta", [1], { chat_phase: "running" });
  classifier.observeRows([s2Idle]);
  await flushMicrotasks();
  gate.observe("s2", buildAlertKey(s2Idle), { initial: false, delayMs: 2000, pendingClassification: true });
  classifier.observeRows([s2Run]);
  gate.observe("s2", buildAlertKey(s2Run), { initial: false, delayMs: 2000, pendingClassification: false });
  timers.advance(2000);
  assert.equal(fired.length, 2);

  classifier.stop();
  gate.stop();
});

test("R5: buildAlertKey suppresses muted sessions and distinguishes consecutive dismissal:null completions", () => {
  const muted: AttentionSessionRow = {
    id: "s-muted",
    title: "Muted",
    attention: "important",
    notifications_ignored: true,
    notification_card: null,
  };
  assert.equal(buildAlertKey(muted), null);
  assert.equal(buildAlertKey({ ...muted, notifications_ignored: undefined, detail: false }, { knownIgnored: new Set(["s-muted"]) }), null);

  const turn1 = makeCompletionRow("s1", "Alpha", [1]);
  const turn2 = makeCompletionRow("s1", "Alpha", [2]);
  assert.notEqual(buildAlertKey(turn1), buildAlertKey(turn2));
  assert.equal(buildAlertKey({ ...turn1, attention: "needs_input" }), buildAlertKey(turn1));
});

// ---------------------------------------------------------------------------
// 2. Covered-prefix rules (R1, R2, R8, R9)
// ---------------------------------------------------------------------------

test("R1: unscoped dismiss-all uses covered-prefix rule and never collateral-clears open forms, gates, failures, or unseen entries", async () => {
  const posts: number[] = [];
  const tracker = new ActivityReadTracker({
    markRead: async (seq) => { posts.push(seq); return { read_through_seq: seq, high_water_seq: 5 }; },
  });
  tracker.observeFeed(
    makeFeed([
      completionEntry(1, "s1", 1),
      { seq: 2, kind: "form", session_id: "s2", created_at_ms: 2000, holder: "s2", request_id: "req-open", form_message: "Approve?" },
      { seq: 3, kind: "decision", session_id: "s3", created_at_ms: 3000, decision_id: "rev-1", review_checkin: true, headline: "Review gate" },
      { seq: 4, kind: "failure", session_id: "s-fail", created_at_ms: 4000, failure_gen: 1, failure_attention: "failed" },
      completionEntry(5, "s4", 1),
    ]),
  );
  const sessions = new Map<string, AttentionSessionRow>([
    ["s1", makeCompletionRow("s1", "One", [1])],
    ["s2", { id: "s2", title: "Two", state: "running", lifecycle: "live", attention: "needs_input", notification_card: { badge: "needs_input", entries: [], dismissal: null, holder: "s2", form: { request_id: "req-open", message: "Approve?" } } }],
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
  assert.deepEqual(posts, [1]);
  assert.equal(tracker.isCompletionReadOnDaemon("s4", 1), false);
});

test("R1: scoped MJ_PI_ROOT dismiss-all obeys covered-prefix rule and never clears another root's earlier unread completion", async () => {
  const posts: number[] = [];
  const tracker = new ActivityReadTracker({
    markRead: async (seq) => { posts.push(seq); return { read_through_seq: seq, high_water_seq: 2 }; },
  });
  tracker.observeFeed(makeFeed([completionEntry(1, "other-root", 1), completionEntry(2, "my-root", 1)]));
  const scopedItems = collectAttentionState({
    sessions: new Map([
      ["my-root", makeCompletionRow("my-root", "Mine", [1])],
      ["other-root", makeCompletionRow("other-root", "Other", [1])],
    ]),
    decisionCards: [],
    rootSessionId: "my-root",
    activityTracker: tracker,
  }).visible;

  await executeDismissAll(scopedItems, {
    postAction: async () => {},
    localStore: { dismiss: () => {} },
    activityTracker: tracker,
  });
  assert.equal(posts.length, 0, "must not mark other-root seq=1 read");
  assert.equal(tracker.isCompletionLocallyHidden("my-root", 1), true);
  assert.equal(tracker.isCompletionReadOnDaemon("other-root", 1), false);
});

test("R2: out-of-order completion dismissal hides locally and advances through both once earlier completion is dismissed", async () => {
  const posts: Array<{ through_seq: number; incarnation: string }> = [];
  const tracker = new ActivityReadTracker({
    markRead: async (through_seq, incarnation) => {
      posts.push({ through_seq, incarnation });
      return { read_through_seq: through_seq, high_water_seq: 3 };
    },
  });
  tracker.observeFeed(
    makeFeed([completionEntry(1, "s1", 1), completionEntry(2, "s2", 1), completionEntry(3, "s3", 1)], {
      incarnation: "inc-ooo",
    }),
  );
  const sessions = new Map([
    ["s1", makeCompletionRow("s1", "One", [1])],
    ["s2", makeCompletionRow("s2", "Two", [1])],
    ["s3", makeCompletionRow("s3", "Three", [1])],
  ]);

  const s2Item = collectAttentionState({ sessions, decisionCards: [], activityTracker: tracker }).visible.find((i) => i.sessionId === "s2")!;
  const r2 = await executeDismissItem(s2Item, { postAction: async () => {}, localStore: { dismiss: () => {} }, activityTracker: tracker });
  assert.equal(r2.via, "local");
  assert.equal(posts.length, 0);

  const s1Item = collectAttentionState({ sessions, decisionCards: [], activityTracker: tracker }).visible.find((i) => i.sessionId === "s1")!;
  const r1 = await executeDismissItem(s1Item, { postAction: async () => {}, localStore: { dismiss: () => {} }, activityTracker: tracker });
  assert.equal(r1.via, "daemon");
  assert.deepEqual(posts, [{ through_seq: 2, incarnation: "inc-ooo" }]);
  assert.equal(tracker.currentReadThroughSeq, 2);
});

test("R2: external read_through_seq advance from Web/TUI automatically unlocks locally hidden completions behind it", async () => {
  const posts: number[] = [];
  const tracker = new ActivityReadTracker({
    markRead: async (seq) => { posts.push(seq); return { read_through_seq: seq, high_water_seq: 2 }; },
  });
  const entries = [completionEntry(1, "s1", 1), completionEntry(2, "s2", 1)];
  tracker.observeFeed(makeFeed(entries, { read_through_seq: 0 }));

  tracker.markCompletionDismissed("s2", 1, 2);
  assert.equal((await tracker.syncRead({ userTriggered: true })).synced, false);
  assert.equal(posts.length, 0);

  // External Web/TUI read advances read_through_seq to 1 -> pi automatically advances to 2!
  tracker.observeFeed(makeFeed(entries, { revision: 2, read_through_seq: 1 }));
  await flushMicrotasks();
  assert.deepEqual(posts, [2]);
  assert.equal(tracker.currentReadThroughSeq, 2);
});

test("R8 (Adv A fixed): resolved Decision Card (always historical:false in Go) is stepped over while open Decision Card blocks", async () => {
  // Fixture from Go TestActivityDecisionSurvivesSessionFailureAndResolution (daemon_activity_feed_test.go:472-498):
  // Go NEVER sets historical:true on retained `decision` entries.
  // Real Go SSE wire order (server_viewer_feed_test.go:582-609): snapshot -> reset/card/synced;
  // then delta(decision_cards_changed) -> batch/removed/synced.
  const openCards = new DecisionCardStore();
  const posts: number[] = [];
  const tracker = new ActivityReadTracker({
    markRead: async (seq) => { posts.push(seq); return { read_through_seq: seq, high_water_seq: 3 }; },
    isDecisionOpen: (decisionId, sessionId) => {
      if (!openCards.initialSynced || openCards.isStaging) return true;
      const c = openCards.get(decisionId);
      return c !== undefined && c.status === "open" && c.session_id === sessionId;
    },
    isDecisionCardsStaging: () => openCards.isStaging,
  });

  // 1. Snapshot arrives first, then decision_cards_reset -> decision_card -> decision_cards_synced
  tracker.observeFeed(
    makeFeed([
      { seq: 1, kind: "decision", session_id: "parent", created_at_ms: 1000, decision_id: "pending", headline: "Which region?" },
      completionEntry(2, "s1", 1),
    ]),
    { markDecisionCardsPending: true, resetSyncedSeq: true },
  );
  openCards.applyFrame({ kind: "decision_cards_reset" });
  openCards.applyFrame({
    kind: "decision_card",
    card: { decision_id: "pending", session_id: "parent", status: "open", created_at_ms: 1000, headline: "Which region?" },
  });
  openCards.applyFrame({ kind: "decision_cards_synced" });
  tracker.notifyDecisionCardsSynced();

  // Open decision at seq=1 (historical omitted/false) MUST block seq=2 completion!
  tracker.markCompletionDismissed("s1", 1, 2);
  assert.equal(tracker.computePrefixTargetSeq(), 0);
  assert.equal((await tracker.syncRead({ userTriggered: true })).synced, false);

  // 2. Card is resolved: leaves DecisionCardStore via batch..synced, while seq=1 STILL has historical:false!
  openCards.applyFrame({ kind: "decision_cards_batch" });
  openCards.applyFrame({ kind: "decision_card_removed", decision_id: "pending" });
  openCards.applyFrame({ kind: "decision_cards_synced" });
  tracker.notifyDecisionCardsSynced();
  await flushMicrotasks();
  assert.deepEqual(posts, [2], "resolved decision with historical:false is stepped over once absent from open cards");

  // Even without isDecisionOpen callback, a paired response receipt unlocks the resolved decision!
  const posts2: number[] = [];
  const tracker2 = new ActivityReadTracker({
    markRead: async (seq) => { posts2.push(seq); return { read_through_seq: seq, high_water_seq: 3 }; },
  });
  tracker2.observeFeed(
    makeFeed([
      { seq: 1, kind: "decision", session_id: "s0", created_at_ms: 1000, decision_id: "dec-1", headline: "Ship?" },
      { seq: 2, kind: "response", session_id: "s0", created_at_ms: 2000, historical: true, decision_id: "dec-1", headline: "Ship?" },
      completionEntry(3, "s1", 1),
    ]),
  );
  tracker2.markCompletionDismissed("s1", 1, 3);
  assert.equal(tracker2.computePrefixTargetSeq(), 3);
  await tracker2.syncRead({ userTriggered: true });
  assert.deepEqual(posts2, [3]);
});

test("R8: launch, response, and historical form/failure/work_complete are stepped over without advancing alone or beyond last dismissed completion", async () => {
  // Fixture shapes from daemon_activity_feed_test.go (TestActivityHistorySurvivesSlotReuseAndRestart):
  const posts: number[] = [];
  const tracker = new ActivityReadTracker({
    markRead: async (seq) => { posts.push(seq); return { read_through_seq: seq, high_water_seq: 9 }; },
  });
  tracker.observeFeed(
    makeFeed([
      { seq: 1, kind: "launch", session_id: "", launch_id: "l1", launch_workspace_id: "w1", created_at_ms: 1000 },
      { seq: 2, kind: "form", session_id: "s0", created_at_ms: 2000, historical: true, holder: "s0", request_id: "r1" },
      { seq: 3, kind: "response", session_id: "s0", created_at_ms: 3000, historical: true, decision_id: "d1" },
      { seq: 4, kind: "failure", session_id: "s0", created_at_ms: 4000, historical: true, failure_gen: 1, failure_attention: "failed" },
      { seq: 5, kind: "work_complete", session_id: "s0", created_at_ms: 5000, historical: true, episode_id: "1:1000:1:1" },
      completionEntry(6, "s1", 1),
      { seq: 7, kind: "response", session_id: "s0", created_at_ms: 7000, historical: true, decision_id: "d2" },
      { seq: 8, kind: "launch", session_id: "", launch_id: "l2", launch_workspace_id: "w1", created_at_ms: 8000 },
      completionEntry(9, "s2", 1),
    ]),
  );

  assert.equal(tracker.computePrefixTargetSeq(), 0, "never advances alone");
  tracker.markCompletionDismissed("s1", 1, 6);
  assert.equal(tracker.computePrefixTargetSeq(), 6, "never advances past last dismissed completion into trailing 7..8");
  await tracker.syncRead({ userTriggered: true });
  assert.deepEqual(posts, [6]);

  tracker.markCompletionDismissed("s2", 1, 9);
  await tracker.syncRead({ userTriggered: true });
  assert.deepEqual(posts, [6, 9]);
});

test("R8: live form, failure, and work_complete block prefix until daemon marks them historical:true", async () => {
  for (const kind of ["form", "failure", "work_complete"] as const) {
    const posts: number[] = [];
    const tracker = new ActivityReadTracker({
      markRead: async (seq) => { posts.push(seq); return { read_through_seq: seq, high_water_seq: 2 }; },
    });
    const liveEntry: ActivityFeedEntryWire =
      kind === "form"
        ? { seq: 1, kind: "form", session_id: "s0", created_at_ms: 1000, holder: "s0", request_id: "r1", form_message: "Q?" }
        : kind === "failure"
          ? { seq: 1, kind: "failure", session_id: "s0", created_at_ms: 1000, failure_gen: 1, failure_attention: "failed" }
          : { seq: 1, kind: "work_complete", session_id: "s0", created_at_ms: 1000, episode_id: "1:1000:1:1" };

    tracker.observeFeed(makeFeed([liveEntry, completionEntry(2, "s1", 1)]));
    tracker.markCompletionDismissed("s1", 1, 2);
    assert.equal(tracker.computePrefixTargetSeq(), 0, `live ${kind} blocks`);
    assert.equal((await tracker.syncRead({ userTriggered: true })).synced, false);

    tracker.observeFeed(makeFeed([{ ...liveEntry, historical: true }, completionEntry(2, "s1", 1)], { revision: 2 }));
    await flushMicrotasks();
    assert.deepEqual(posts, [2], `${kind} turning historical:true unlocks seq=2`);
  }
});

test("R9 (Adv B fixed): dismissing a completion sends companion work_complete dismiss-notification and unblocks once historical", async () => {
  const actionBodies: Record<string, unknown>[] = [];
  const readPosts: number[] = [];
  const tracker = new ActivityReadTracker({
    markRead: async (seq) => { readPosts.push(seq); return { read_through_seq: seq, high_water_seq: 4 }; },
  });
  const feed1 = makeFeed([
    completionEntry(1, "sess-A", 1),
    { seq: 2, kind: "work_complete", session_id: "sess-A", created_at_ms: 2000, episode_id: "1:1000:1:1" },
  ]);
  tracker.observeFeed(feed1);

  const sessions = new Map([["sess-A", makeCompletionRow("sess-A", "Alpha", [1])]]);
  const items = collectAttentionState({ sessions, decisionCards: [], activityTracker: tracker }).visible;
  // Collapsed to ONE row (completion + companion work_complete, NOT two rows!)
  assert.equal(items.length, 1);
  assert.equal(items[0].kind, "important");
  assert.equal(items[0].companionWorkCompleteEpisodeId, "1:1000:1:1");

  const outcome = await executeDismissItem(items[0], {
    postAction: async (body) => { actionBodies.push(body); },
    localStore: { dismiss: () => {} },
    activityTracker: tracker,
  });
  assert.equal(outcome.ok, true);
  assert.deepEqual(actionBodies, [buildWorkCompleteDismissBody("sess-A", "1:1000:1:1")]);
  assert.deepEqual(readPosts, [1]);

  // Daemon confirms work_complete dismissed -> seq=2 turns historical:true!
  // Now sibling sess-B completion at seq=3 syncs cleanly without being blocked by idle sess-A!
  tracker.observeFeed(
    makeFeed(
      [
        completionEntry(1, "sess-A", 1),
        { seq: 2, kind: "work_complete", session_id: "sess-A", created_at_ms: 2000, historical: true, episode_id: "1:1000:1:1" },
        completionEntry(3, "sess-B", 1),
      ],
      { revision: 2, read_through_seq: 1 },
    ),
  );
  tracker.markCompletionDismissed("sess-B", 1, 3);
  const resB = await tracker.syncRead({ userTriggered: true });
  assert.equal(resB.synced, true);
  assert.deepEqual(readPosts, [1, 3]);
});

test("R9: orphan live work_complete shows as dismissible '! work complete' row (no bell/toast, respects mute & MJ_PI_ROOT) and collapses with completion", async () => {
  const tracker = new ActivityReadTracker({ markRead: async () => ({ read_through_seq: 0, high_water_seq: 3 }) });
  tracker.observeFeed(
    makeFeed([
      { seq: 1, kind: "work_complete", session_id: "root", created_at_ms: 1000, episode_id: "ep-root" },
      { seq: 2, kind: "work_complete", session_id: "muted", created_at_ms: 2000, episode_id: "ep-muted" },
      { seq: 3, kind: "work_complete", session_id: "other", created_at_ms: 3000, episode_id: "ep-other" },
    ]),
  );
  const sessions = new Map<string, AttentionSessionRow>([
    ["root", makeIdleRow("root", "Root")],
    ["muted", makeIdleRow("muted", "Muted", { notifications_ignored: true })],
    ["other", makeIdleRow("other", "Other")],
  ]);

  // Under MJ_PI_ROOT="root": only root's orphan work_complete appears (muted & out-of-scope omitted)
  const scoped = collectAttentionState({ sessions, decisionCards: [], rootSessionId: "root", activityTracker: tracker }).visible;
  assert.equal(scoped.length, 1);
  assert.equal(scoped[0].kind, "work_complete");
  assert.equal(scoped[0].glyph, "!");
  assert.equal(scoped[0].tag, "work complete");
  assert.equal(scoped[0].tone, "accent");
  assert.equal(scoped[0].bellEligible, false);
  assert.equal(buildAlertKey(sessions.get("root")!, { activityTracker: tracker }), null, "no toast of its own");

  // BellController must NOT ring for work_complete
  let bells = 0;
  const bell = new BellController({
    readConfig: () => ({ mode: "terminal", bell: true, delayMs: 0 }),
    isWindowActive: async () => false,
    writeBell: () => { bells += 1; },
  });
  bell.observe(scoped, false);
  await flushMicrotasks();
  assert.equal(bells, 0);
  bell.stop();

  // If a companion completion appears later on root (while ep-root is still undismissed),
  // they collapse to ONE row carrying companionWorkCompleteEpisodeId!
  sessions.set("root", makeCompletionRow("root", "Root", [2]));
  const collapsed = collectAttentionState({ sessions, decisionCards: [], rootSessionId: "root", activityTracker: tracker }).visible;
  assert.equal(collapsed.length, 1);
  assert.equal(collapsed[0].kind, "important");
  assert.equal(collapsed[0].companionWorkCompleteEpisodeId, "ep-root");

  // Restore idle root and dismiss the orphan directly -> sends exact daemon work_complete dismissal
  sessions.set("root", makeIdleRow("root", "Root"));
  const actions: Record<string, unknown>[] = [];
  const res = await executeDismissItem(scoped[0], {
    postAction: async (body) => { actions.push(body); },
    localStore: { dismiss: () => {} },
    activityTracker: tracker,
  });
  assert.equal(res.ok, true);
  assert.equal(res.via, "daemon");
  assert.deepEqual(actions, [{ action: "dismiss-notification", session_id: "root", target: { work_complete: { episode_id: "ep-root" } } }]);
  // Once dismissed, orphan stays hidden even before SSE marks it historical:true
  assert.equal(
    collectAttentionState({ sessions, decisionCards: [], rootSessionId: "root", activityTracker: tracker }).visible.length,
    0,
  );
});

// ---------------------------------------------------------------------------
// 3. Failure backoff, R10 error message, R11 cap clearing, 3-caller race
// ---------------------------------------------------------------------------

test("R3: HTTP 500 'Activity feed changed' refetches ONCE, never loops, backs off via timer, caps attempts, and surfaces quietly once", async () => {
  const timers = makeFakeTimers();
  let postCount = 0;
  let refetchCount = 0;
  const persistentAlerts: Array<{ err: string; target: number }> = [];
  const sameFeed = makeFeed([completionEntry(1, "s1", 1)], { incarnation: "inc-same", read_through_seq: 0 });

  const tracker = new ActivityReadTracker({
    markRead: async () => {
      postCount += 1;
      throw Object.assign(new Error("Activity feed changed"), { status: 500 });
    },
    onRefetchSnapshot: () => {
      refetchCount += 1;
      queueMicrotask(() => tracker.observeFeed(sameFeed));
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

  const r1 = await tracker.syncRead({ userTriggered: true });
  await flushMicrotasks();
  assert.equal(r1.refetched, true);
  assert.equal(postCount, 1);
  assert.equal(refetchCount, 1);
  assert.equal(timers.pendingCount(), 0);

  // Rapid user trigger inside backoff schedules timer (never loops without timer)
  const rBackoff = await tracker.syncRead({ userTriggered: true });
  assert.ok((rBackoff.backoffMs ?? 0) > 0);
  assert.equal(postCount, 1);

  timers.advance(2_000);
  await flushMicrotasks();
  assert.equal(postCount, 2);
  assert.equal(refetchCount, 1);
  assert.equal(persistentAlerts.length, 1);
  assert.ok(tracker.syncFailureNotice);

  timers.advance(4_000);
  await tracker.syncRead({ userTriggered: true });
  await flushMicrotasks();
  assert.equal(postCount, 3);
  assert.equal(persistentAlerts.length, 1);

  timers.advance(120_000);
  assert.equal((await tracker.syncRead({ userTriggered: true })).capped, true);
  assert.equal(postCount, 3);
  tracker.stop();
});

test("R10 (Adv I fixed): first POST /activity/read error shows real sync failure text, not 'earlier unread activity still open'", async () => {
  const tracker = new ActivityReadTracker({
    markRead: async () => { throw new Error("HTTP 500: internal error"); },
    onRefetchSnapshot: () => {},
  });
  tracker.observeFeed(makeFeed([completionEntry(1, "s1", 1)]));
  const item = collectAttentionState({
    sessions: new Map([["s1", makeCompletionRow("s1", "Alpha", [1])]]),
    decisionCards: [],
    activityTracker: tracker,
  }).visible[0];

  const outcome = await executeDismissItem(item, {
    postAction: async () => {},
    localStore: { dismiss: () => {} },
    activityTracker: tracker,
  });
  assert.equal(outcome.via, "local");
  assert.match(outcome.message, /daemon sync failed: HTTP 500: internal error/);
  assert.doesNotMatch(outcome.message, /earlier unread activity still open/);
  tracker.stop();
});

test("R11 (Adv D fixed): cap state and 'activity sync paused' clear on /attention show, external read_through_seq, incarnation change, and successful sync", async () => {
  const timers = makeFakeTimers();
  let shouldFail = true;
  let posts = 0;
  const tracker = new ActivityReadTracker({
    markRead: async (seq) => {
      posts += 1;
      if (shouldFail) throw new Error("HTTP 503");
      return { read_through_seq: seq, high_water_seq: 3 };
    },
    baseBackoffMs: 1_000,
    maxAttemptsPerTarget: 2,
    now: timers.now,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });
  const entries = [completionEntry(1, "s1", 1), completionEntry(2, "s2", 1)];
  tracker.observeFeed(makeFeed(entries));
  tracker.markCompletionDismissed("s1", 1, 1);

  await tracker.syncRead({ userTriggered: true });
  timers.advance(1_000);
  await tracker.syncRead({ userTriggered: true }); // capped (2/2)
  assert.ok(tracker.syncFailureNotice !== null);

  // 1. /attention show (unhideAllLocal) clears cap & syncFailureNotice immediately -> re-dismissing succeeds!
  shouldFail = false;
  tracker.unhideAllLocal();
  assert.equal(tracker.syncFailureNotice, null, "/attention show clears activity sync paused at once");
  tracker.markCompletionDismissed("s1", 1, 1);
  const res1 = await tracker.syncRead({ userTriggered: true });
  assert.equal(res1.synced, true);
  assert.equal(posts, 3);

  // 2. Cap again on seq=2, then external read_through_seq reaching target=2 clears notice at once!
  shouldFail = true;
  tracker.markCompletionDismissed("s2", 1, 2);
  await tracker.syncRead({ userTriggered: true });
  timers.advance(1_000);
  await tracker.syncRead({ userTriggered: true });
  assert.ok(tracker.syncFailureNotice !== null);
  tracker.observeFeed(makeFeed(entries, { revision: 2, read_through_seq: 2 }));
  assert.equal(tracker.syncFailureNotice, null, "external read_through_seq reaching target clears pause notice");

  // 3. Cap again on seq=3, then incarnation change clears notice & cap!
  const entries3 = [...entries, completionEntry(3, "s3", 1)];
  tracker.observeFeed(makeFeed(entries3, { revision: 3, read_through_seq: 2 }));
  tracker.markCompletionDismissed("s3", 1, 3);
  await tracker.syncRead({ userTriggered: true });
  timers.advance(1_000);
  await tracker.syncRead({ userTriggered: true });
  assert.ok(tracker.syncFailureNotice !== null);
  tracker.observeFeed(makeFeed(entries3, { incarnation: "inc-2", revision: 1, read_through_seq: 0 }));
  assert.equal(tracker.syncFailureNotice, null, "incarnation change clears pause notice");
  tracker.stop();
});

test("Finding 8 (Adv C): ActivityReadTracker serializes 3+ overlapping syncRead callers, upgrades false->true, and settles queuedSync on reset()", async () => {
  const posts: number[] = [];
  let releaseFirst!: () => void;
  let first = true;
  const tracker = new ActivityReadTracker({
    markRead: async (seq) => {
      posts.push(seq);
      if (first) { first = false; await new Promise<void>((r) => { releaseFirst = r; }); }
      return { read_through_seq: seq, high_water_seq: 2 };
    },
  });
  tracker.observeFeed(makeFeed([completionEntry(1, "s1", 1), completionEntry(2, "s2", 1)]));
  tracker.markCompletionDismissed("s1", 1, 1);
  const p1 = tracker.syncRead({ userTriggered: true });
  await flushMicrotasks();

  tracker.markCompletionDismissed("s2", 1, 2);
  const p2 = tracker.syncRead({ userTriggered: false });
  const p3 = tracker.syncRead({ userTriggered: true });
  releaseFirst();
  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.equal(r1.synced, true);
  assert.equal(r2.synced, true);
  assert.equal(r3.synced, true);
  assert.deepEqual(posts, [1, 2]);

  // reset() mid-flight settles queuedSync cleanly instead of hanging
  let releaseHang!: () => void;
  const t2 = new ActivityReadTracker({
    markRead: async () => new Promise((r) => { releaseHang = () => r({ read_through_seq: 1, high_water_seq: 2 }); }),
  });
  t2.observeFeed(makeFeed([completionEntry(1, "s1", 1), completionEntry(2, "s2", 1)]));
  t2.markCompletionDismissed("s1", 1, 1);
  const q1 = t2.syncRead({ userTriggered: true });
  await flushMicrotasks();
  t2.markCompletionDismissed("s2", 1, 2);
  const q2 = t2.syncRead({ userTriggered: true });
  t2.reset();
  assert.equal((await q2).synced, false);
  releaseHang();
  assert.equal((await q1).synced, false);
});

// ---------------------------------------------------------------------------
// 4. Pruning, live-safe bounds, deferred bell transient vanish, mixed stack (R6, R12)
// ---------------------------------------------------------------------------

test("R6: ActivityReadTracker and CompletionAlertGate prune evicted, destroyed, and removed sessions", () => {
  const tracker = new ActivityReadTracker({ markRead: async () => ({ read_through_seq: 0, high_water_seq: 0 }) });
  tracker.observeFeed(makeFeed([completionEntry(1, "blocker", 1), completionEntry(2, "ephemeral", 1)]));
  tracker.markCompletionDismissed("ephemeral", 1, 2);
  assert.equal(tracker.isCompletionLocallyHidden("ephemeral", 1), true);

  tracker.observeFeed(makeFeed([completionEntry(1, "blocker", 1)], { revision: 2, high_water_seq: 2 }));
  assert.equal(tracker.isCompletionLocallyHidden("ephemeral", 1), false);

  tracker.markCompletionDismissed("ghost", 1);
  tracker.pruneSessions(new Set(["blocker"]));
  assert.equal(tracker.isCompletionLocallyHidden("ghost", 1), false);

  const gate = new CompletionAlertGate({ onFire: () => {} });
  gate.observe("alive", "k1", { initial: true, delayMs: 2000, pendingClassification: false });
  gate.observe("gone", "k2", { initial: true, delayMs: 2000, pendingClassification: false });
  gate.pruneSessions(new Set(["alive"]));
  assert.equal(gate.hasSeen("gone"), false);
  assert.equal(gate.hasSeen("alive"), true);
  gate.stop();
});

test("R12 (Adv E fixed): bounds evict only gone/read entries and preserve >1000/>2000 live state without re-toasting, re-fetching, or losing dismissals", async () => {
  // 1. CompletionAlertGate keeps >2000 live sessions without spurious re-toast, while pruning dead ones
  const toasts: string[] = [];
  const gate = new CompletionAlertGate({ onFire: (id, key) => toasts.push(`${id}:${key}`) });
  gate.observe("s-0", "completion:s-0:ord:1", { initial: true, delayMs: 0, pendingClassification: false });
  for (let i = 1; i <= 2005; i++) {
    gate.observe(`s-${i}`, `completion:s-${i}:ord:1`, { initial: true, delayMs: 0, pendingClassification: false });
  }
  assert.equal(gate.hasSeen("s-0"), true, "live s-0 must NOT be evicted");
  gate.observe("s-0", "completion:s-0:ord:1", { initial: false, delayMs: 0, pendingClassification: false });
  assert.equal(toasts.length, 0, "no spurious re-toast for live s-0");
  gate.pruneSessions(new Set(["s-0"]));
  assert.equal(gate.hasSeen("s-2005"), false, "gone sessions ARE pruned");
  gate.stop();

  // 2. CompletionClassifier keeps >1000 live unread sessions without re-fetch loop on identical tick
  let fetches = 0;
  const classifier = new CompletionClassifier({
    fetchSession: async () => { fetches += 1; return { assessment: { status: "assessed", action: "finished", reason: "work_finished" } }; },
    maxConcurrency: 100,
  });
  const rows1001: AttentionSessionRow[] = [];
  for (let i = 0; i < 1001; i++) rows1001.push(makeCompletionRow(`c-${i}`, `C${i}`, [1]));
  classifier.observeRows(rows1001);
  await new Promise((r) => setTimeout(r, 40));
  const afterTick1 = fetches;
  classifier.observeRows(rows1001);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(fetches, afterTick1, "identical tick with 1001 live rows must NOT re-fetch");
  classifier.stop();

  // 3. ActivityReadTracker keeps >1000 live dismissed completions without resurrecting d-0
  const tracker = new ActivityReadTracker({ markRead: async () => ({ read_through_seq: 0, high_water_seq: 0 }) });
  const entries: ActivityFeedEntryWire[] = [
    { seq: 1, kind: "form", session_id: "blocker", created_at_ms: 1000, holder: "blocker", request_id: "r1", form_message: "Q?" },
  ];
  for (let i = 0; i < 1001; i++) entries.push(completionEntry(i + 2, `d-${i}`, 1));
  tracker.observeFeed(makeFeed(entries));
  for (let i = 0; i < 1001; i++) tracker.markCompletionDismissed(`d-${i}`, 1, i + 2);
  assert.equal(tracker.isCompletionLocallyHidden("d-0", 1), true, "live dismissed d-0 must NOT resurrect");
  assert.equal(tracker.isCompletionLocallyHidden("d-1000", 1), true);

  // 4. BellController.seenIds evicts inactive keys above 2000 while keeping active live keys
  const bell = new BellController({
    readConfig: () => ({ mode: "off", bell: false, delayMs: 0 }),
    isWindowActive: async () => false,
    writeBell: () => {},
  });
  const batch1 = Array.from({ length: 2005 }, (_, i) => ({ id: `old-${i}`, kind: "important" as const }));
  bell.observe(batch1, true);
  // All 2005 are live in batch1 -> retained; once replaced by 1 active item, inactive keys prune to <= 2000
  bell.observe([{ id: "active-only", kind: "important" }], true);
  assert.ok((bell as unknown as { seenIds: Set<string> }).seenIds.size <= 2000);
  assert.equal((bell as unknown as { seenIds: Set<string> }).seenIds.has("active-only"), true);
  bell.stop();
});

test("R12 (Adv F fixed): BellController coalesces probeInFlight and still rings once after transient disappearance while deferred", async () => {
  const timers = makeFakeTimers();
  let bells = 0;
  let releaseProbe!: (active: boolean) => void;
  let probeCalls = 0;
  const bell = new BellController({
    readConfig: () => ({ mode: "terminal", bell: true, delayMs: 1000 }),
    isWindowActive: async () => {
      probeCalls += 1;
      if (probeCalls === 1) return new Promise<boolean>((r) => { releaseProbe = r; });
      return false;
    },
    writeBell: () => { bells += 1; },
    now: timers.now,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  // Coalesce deferred B settling while A's probe is in flight
  bell.observe([
    { id: "a", bellKey: "a", kind: "important", bellEligible: true },
    { id: "b", bellKey: "b", kind: "important", bellEligible: true, classificationPending: true },
  ], false);
  timers.advance(1000);
  assert.equal(probeCalls, 1);
  bell.observe([
    { id: "a", bellKey: "a", kind: "important", bellEligible: true },
    { id: "b", bellKey: "b", kind: "question", bellEligible: true, classificationPending: false },
  ], false);
  releaseProbe(false);
  await flushMicrotasks();
  assert.equal(bells, 1);

  // Transient disappearance while deferred MUST still ring once when C returns settled
  timers.advance(3000); // past minIntervalMs cooldown
  bell.observe([{ id: "c", bellKey: "card:c:ord:1", kind: "important", bellEligible: true, classificationPending: true }], false);
  bell.observe([], false);
  bell.observe([{ id: "c", bellKey: "card:c:ord:1", kind: "question", bellEligible: true, classificationPending: false }], false);
  timers.advance(1000);
  await flushMicrotasks();
  assert.equal(bells, 2, "transiently vanished deferred item still rings once upon return");
  bell.stop();
});

test("R12 (Adv G fixed): resolveEffectiveAttention agrees with collectAttentionState on mixed legacy stacks, read rows, and muted rows", () => {
  const tracker = new ActivityReadTracker({ markRead: async () => ({ read_through_seq: 0, high_water_seq: 0 }) });
  tracker.observeFeed(makeFeed([completionEntry(1, "s1", 1)], { read_through_seq: 1 }));
  assert.equal(resolveEffectiveAttention(makeCompletionRow("s1", "One", [1]), { activityTracker: tracker }), "idle");

  const mixedRow: AttentionSessionRow = {
    id: "mix",
    title: "Mix",
    state: "running",
    lifecycle: "live",
    attention: "important",
    notification_card: {
      badge: "important",
      dismissal: null,
      entries: [
        { completed_ordinal: 1, kind: "needs_input", message: "none" },
        { completed_ordinal: 2, kind: "important", message: "none" },
      ],
    },
  };
  const collected = collectAttentionState({ sessions: new Map([["mix", mixedRow]]), decisionCards: [] }).visible;
  assert.equal(collected[0]?.kind, "question");
  assert.equal(resolveEffectiveAttention(mixedRow), "needs_input");
});

// ---------------------------------------------------------------------------
// 5. Unchanged failure/decision paths, feed.ts unit test, and real mj.ts wiring (R13)
// ---------------------------------------------------------------------------

test("Failures and Decision Cards keep POST /api/v1/actions dismissal paths unchanged", async () => {
  const actionBodies: Record<string, unknown>[] = [];
  const readCalls: number[] = [];
  const tracker = new ActivityReadTracker({
    markRead: async (seq) => { readCalls.push(seq); return { read_through_seq: seq, high_water_seq: seq }; },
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
  const decisionRow = makeIdleRow("s-dec", "Reviewer", { attention: "needs_input" });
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
    assert.equal(res.via, "daemon");
  }
  assert.equal(readCalls.length, 0);
  assert.deepEqual(actionBodies, [
    { action: "respond-decision", session_id: "s-dec", decision_id: "dec-99", kind: "dismiss" },
    { action: "dismiss-notification", session_id: "s-fail", target: { failure: { generation: 4, state: "failed", last_error: "container exited" } } },
  ]);
});

test("feed.ts classifyFrame preserves activity_feed on snapshot and delta and tolerates missing activity_feed", () => {
  const feed = makeFeed([completionEntry(1, "s1", 1)], { incarnation: "inc-feed-1" });
  const snap = classifyFrame(
    { kind: "snapshot", cursor: { incarnation: "inc-feed-1", sequence: 1 }, snapshot: { workspaces: [], sessions: [], activity_feed: feed } },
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

  assert.equal(parseActivityFeed(undefined), null);
  assert.equal(parseActivityFeed(null), null);
});

test("R13: real mj.ts wiring via createV313AttentionRuntime drives decision resolution, companion & orphan work_complete, classification, and /snapshot resync", async () => {
  const timers = makeFakeTimers();
  const sessions = new Map<string, AttentionSessionRow>();
  const decisionCards = new DecisionCardStore();
  const knownIgnored = new Set<string>();
  const requests: Array<{ method: string; path: string; body?: unknown }> = [];
  const firedToasts: Array<{ id: string; attention: string }> = [];
  let bells = 0;

  let assessmentResolver!: (v: SessionDetailAssessmentWire) => void;
  let failNextRead = false;
  let snapshotFeed = makeFeed([], { incarnation: "inc-real" });

  const bell = new BellController({
    readConfig: () => ({ mode: "terminal", bell: true, delayMs: 500 }),
    isWindowActive: async () => false,
    writeBell: () => { bells += 1; },
    now: timers.now,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  const reconcileBell = (baseline: boolean) => {
    const vis = collectAttentionState({
      sessions,
      decisionCards: decisionCards.values(),
      knownIgnored,
      classifyCompletion: (r, e) => runtime.completionClassifier.classify(r.id, e.completed_ordinal),
      isClassificationPending: (r, e) => runtime.completionClassifier.isPending(r.id, e.completed_ordinal),
      activityTracker: runtime.activityTracker,
    }).visible;
    bell.observe(vis, baseline);
  };

  const runtime = createV313AttentionRuntime({
    sessions,
    decisionCards,
    knownIgnoredSessions: knownIgnored,
    isLive: () => true,
    alertDelayMs: () => 500,
    request: async <T,>(method: string, path: string, body?: unknown): Promise<T> => {
      requests.push({ method, path, body });
      if (method === "GET" && path.startsWith("/sessions/")) {
        return new Promise<T>((res) => { assessmentResolver = res as (v: SessionDetailAssessmentWire) => void; });
      }
      if (method === "POST" && path === "/activity/read") {
        if (failNextRead) {
          failNextRead = false;
          throw Object.assign(new Error("Activity feed changed"), { status: 500 });
        }
        const b = body as { through_seq: number };
        return { read_through_seq: b.through_seq, high_water_seq: b.through_seq } as T;
      }
      if (method === "GET" && path === "/snapshot") {
        return { activity_feed: snapshotFeed } as T;
      }
      return undefined as T;
    },
    onFireAlert: (id, key) => {
      const row = sessions.get(id);
      if (!row || runtime.alertKey(row) !== key) return;
      firedToasts.push({ id, attention: runtime.effectiveAttention(row) });
    },
    onReconcileAndRefresh: () => reconcileBell(false),
    onRefreshStatus: () => {},
    now: timers.now,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  // 1. Real Go SSE wire order (go/internal/server/server_viewer_feed_test.go:582-609):
  // snapshot (with activity_feed) arrives FIRST, followed by decision_cards_reset ->
  // decision_card -> decision_cards_synced on the same stream.
  sessions.set("s0", makeIdleRow("s0", "Zero", { attention: "needs_input" }));
  runtime.applySnapshotActivity(
    makeFeed([{ seq: 1, kind: "decision", session_id: "s0", created_at_ms: 1000, decision_id: "dec-1", headline: "Approve?" }], {
      incarnation: "inc-real",
    }),
  );
  runtime.onSnapshotSessions();
  reconcileBell(true);
  decisionCards.applyFrame({ kind: "decision_cards_reset" });
  decisionCards.applyFrame({
    kind: "decision_card",
    card: { decision_id: "dec-1", session_id: "s0", status: "open", created_at_ms: 1000, headline: "Approve?" },
  });
  decisionCards.applyFrame({ kind: "decision_cards_synced" });
  runtime.onDecisionCardsCommitted();
  reconcileBell(true);

  // 2. Delta: s1 completes ord=1 (seq=2) + live work_complete (seq=3)
  const s1 = makeCompletionRow("s1", "Navigator", [1]);
  sessions.set("s1", s1);
  runtime.applyDeltaActivity(
    makeFeed(
      [
        { seq: 1, kind: "decision", session_id: "s0", created_at_ms: 1000, decision_id: "dec-1", headline: "Approve?" },
        completionEntry(2, "s1", 1),
        { seq: 3, kind: "work_complete", session_id: "s1", created_at_ms: 3000, episode_id: "ep-s1" },
      ],
      { incarnation: "inc-real", revision: 2 },
    ),
  );
  runtime.onDeltaSessions([s1], [], { initial: false, scoped: false });
  reconcileBell(false);
  await flushMicrotasks();

  // Delay passes while assessment pending -> 0 toasts, 0 bells
  timers.advance(600);
  await flushMicrotasks();
  assert.equal(firedToasts.length, 0);
  assert.equal(bells, 0);

  // Assessment resolves as await_input -> upgrades to needs_input, 1 toast, 1 bell
  assessmentResolver({
    assessment: { turn_id: "t1", revision: 1, status: "assessed", action: "await_input", reason: "user_input_required", retry_at_ms: null },
  });
  await flushMicrotasks();
  assert.equal(runtime.effectiveAttention(s1), "needs_input");
  assert.deepEqual(firedToasts, [{ id: "s1", attention: "needs_input" }]);
  assert.equal(bells, 1);

  // 3. Dismiss s1 via real dismissSessionRow -> sends companion work_complete dismiss, held locally behind open dec-1
  const msg1 = await runtime.dismissSessionRow(s1, { failureTarget: null, hasOpenForm: false });
  assert.match(msg1, /earlier unread activity still open/);
  assert.ok(
    requests.some((r) => r.method === "POST" && r.path === "/actions" && JSON.stringify(r.body) === JSON.stringify(buildWorkCompleteDismissBody("s1", "ep-s1"))),
    "dismissSessionRow sends companion work_complete dismissal",
  );

  // 4. dec-1 is answered/removed in real Go wire order (server_viewer_feed_test.go:582-586):
  // delta(decision_cards_changed:true) -> decision_cards_batch -> decision_card_removed -> decision_cards_synced!
  runtime.markDecisionCardsPending();
  decisionCards.applyFrame({ kind: "decision_cards_batch" });
  decisionCards.applyFrame({ kind: "decision_card_removed", decision_id: "dec-1" });
  decisionCards.applyFrame({ kind: "decision_cards_synced" });
  runtime.onDecisionCardsCommitted();
  await flushMicrotasks();
  assert.ok(
    requests.some((r) => r.method === "POST" && r.path === "/activity/read" && (r.body as { through_seq: number }).through_seq === 2),
    "resolving dec-1 via batch..synced immediately unlocks and posts through_seq=2",
  );

  // 5. Orphan work_complete on s2 dismissed cleanly via dismissSessionRow
  const s2 = makeIdleRow("s2", "Orphan");
  sessions.set("s2", s2);
  runtime.applyDeltaActivity(
    makeFeed(
      [
        { seq: 1, kind: "decision", session_id: "s0", created_at_ms: 1000, decision_id: "dec-1", headline: "Approve?" },
        completionEntry(2, "s1", 1),
        { seq: 3, kind: "work_complete", session_id: "s1", created_at_ms: 3000, historical: true, episode_id: "ep-s1" },
        { seq: 4, kind: "work_complete", session_id: "s2", created_at_ms: 4000, episode_id: "ep-s2" },
      ],
      { incarnation: "inc-real", revision: 3, read_through_seq: 2 },
    ),
  );
  const msgOrphan = await runtime.dismissSessionRow(s2, { failureTarget: null, hasOpenForm: false });
  assert.match(msgOrphan, /work complete/);
  assert.ok(
    requests.some((r) => r.method === "POST" && r.path === "/actions" && JSON.stringify(r.body) === JSON.stringify(buildWorkCompleteDismissBody("s2", "ep-s2"))),
  );

  // 6. First POST /activity/read HTTP 500 surfaces real error + triggers single GET /snapshot resync
  const s3 = makeCompletionRow("s3", "ErrSess", [1]);
  sessions.set("s3", s3);
  snapshotFeed = makeFeed([completionEntry(5, "s3", 1)], { incarnation: "inc-real", revision: 4, read_through_seq: 4 });
  runtime.applyDeltaActivity(snapshotFeed);
  failNextRead = true;
  const msgErr = await runtime.dismissSessionRow(s3, { failureTarget: null, hasOpenForm: false });
  await flushMicrotasks();
  assert.match(msgErr, /daemon sync failed: Activity feed changed/);
  assert.equal(requests.filter((r) => r.method === "GET" && r.path === "/snapshot").length, 1);

  runtime.stop();
  bell.stop();
});

// ---------------------------------------------------------------------------
// 7. R14 (Decision Card wire order & safety net) & R15 (work_complete lifecycle)
// ---------------------------------------------------------------------------

test("R14 (Adv R3-1): live delta with decision_cards_changed:true never POSTs before decision_cards_batch..synced", async () => {
  // Real Go wire order (go/internal/server/server_viewer_feed_test.go:582-586):
  // delta(decision_cards_changed:true) -> decision_cards_batch -> decision_card -> decision_cards_synced.
  const sessions = new Map<string, AttentionSessionRow>([
    ["s0", makeIdleRow("s0", "Blocker")],
    ["s1", makeCompletionRow("s1", "Worker", [1])],
    ["s2", makeIdleRow("s2", "Decider")],
  ]);
  const decisionCards = new DecisionCardStore();
  const readPosts: number[] = [];

  const runtime = createV313AttentionRuntime({
    sessions,
    decisionCards,
    knownIgnoredSessions: new Set(),
    isLive: () => true,
    alertDelayMs: () => 0,
    request: async <T,>(method: string, path: string, body?: unknown): Promise<T> => {
      if (method === "POST" && path === "/activity/read") {
        const b = body as { through_seq: number };
        readPosts.push(b.through_seq);
        return { read_through_seq: b.through_seq, high_water_seq: b.through_seq } as T;
      }
      return undefined as T;
    },
    onFireAlert: () => {},
    onReconcileAndRefresh: () => {},
    onRefreshStatus: () => {},
  });

  // Initial snapshot -> decision_cards_reset -> decision_cards_synced
  runtime.applySnapshotActivity(
    makeFeed(
      [
        { seq: 1, kind: "form", session_id: "s0", created_at_ms: 1000, holder: "s0", request_id: "f1" },
        completionEntry(3, "s1", 1),
      ],
      { incarnation: "inc-r14-1", revision: 1, read_through_seq: 0 },
    ),
  );
  decisionCards.applyFrame({ kind: "decision_cards_reset" });
  decisionCards.applyFrame({ kind: "decision_cards_synced" });
  runtime.onDecisionCardsCommitted();

  // User dismisses s1 completion (held behind live form at seq=1)
  runtime.activityTracker.markCompletionDismissed("s1", 1, 3);
  assert.equal((await runtime.activityTracker.syncRead({ userTriggered: true })).synced, false);
  assert.deepEqual(readPosts, []);

  // Live delta: form seq=1 turns historical:true AND a brand-new open decision d_new arrives at seq=2,
  // with decision_cards_changed:true — card frame arrives AFTER this delta on SSE!
  runtime.applyDeltaActivity(
    makeFeed(
      [
        { seq: 1, kind: "form", session_id: "s0", created_at_ms: 1000, historical: true, holder: "s0", request_id: "f1" },
        { seq: 2, kind: "decision", session_id: "s2", created_at_ms: 2000, decision_id: "d_new", headline: "Approve?" },
        completionEntry(3, "s1", 1),
      ],
      { incarnation: "inc-r14-1", revision: 2, read_through_seq: 0 },
    ),
    { decisionCardsChanged: true },
  );
  await flushMicrotasks();
  assert.equal(runtime.activityTracker.isDecisionCardsPending, true);
  assert.deepEqual(readPosts, [], "must NOT POST during delta before decision_cards_synced");

  // Mid-batch frames arrive: still staging, still zero POSTs
  decisionCards.applyFrame({ kind: "decision_cards_batch" });
  decisionCards.applyFrame({
    kind: "decision_card",
    card: { decision_id: "d_new", session_id: "s2", status: "open", created_at_ms: 2000, headline: "Approve?" },
  });
  await flushMicrotasks();
  assert.deepEqual(readPosts, [], "must NOT POST while decision_cards_batch is staging");

  // decision_cards_synced commits d_new as open -> d_new still blocks seq=3!
  decisionCards.applyFrame({ kind: "decision_cards_synced" });
  runtime.onDecisionCardsCommitted();
  await flushMicrotasks();
  assert.equal(runtime.activityTracker.isDecisionCardsPending, false);
  assert.deepEqual(readPosts, [], "open d_new blocks seq=3 after decision_cards_synced");

  runtime.stop();
});

test("R14 (Adv R3-2): reconnect snapshot (same incarnation) never POSTs before decision_cards_reset..synced", async () => {
  // Real Go wire order (go/internal/server/server_viewer_feed_test.go:603-609):
  // snapshot -> decision_cards_reset -> decision_card* -> decision_cards_synced.
  const sessions = new Map<string, AttentionSessionRow>([
    ["s0", makeIdleRow("s0", "Blocker")],
    ["s1", makeCompletionRow("s1", "Worker", [1])],
    ["s2", makeIdleRow("s2", "Decider")],
  ]);
  const decisionCards = new DecisionCardStore();
  const readPosts: number[] = [];

  const runtime = createV313AttentionRuntime({
    sessions,
    decisionCards,
    knownIgnoredSessions: new Set(),
    isLive: () => true,
    alertDelayMs: () => 0,
    request: async <T,>(method: string, path: string, body?: unknown): Promise<T> => {
      if (method === "POST" && path === "/activity/read") {
        const b = body as { through_seq: number };
        readPosts.push(b.through_seq);
        return { read_through_seq: b.through_seq, high_water_seq: b.through_seq } as T;
      }
      return undefined as T;
    },
    onFireAlert: () => {},
    onReconcileAndRefresh: () => {},
    onRefreshStatus: () => {},
  });

  // Initial connection synced
  runtime.applySnapshotActivity(
    makeFeed(
      [
        { seq: 1, kind: "form", session_id: "s0", created_at_ms: 1000, holder: "s0", request_id: "f1" },
        completionEntry(3, "s1", 1),
      ],
      { incarnation: "inc-reconn", revision: 1, read_through_seq: 0 },
    ),
  );
  decisionCards.applyFrame({ kind: "decision_cards_reset" });
  decisionCards.applyFrame({ kind: "decision_cards_synced" });
  runtime.onDecisionCardsCommitted();
  runtime.activityTracker.markCompletionDismissed("s1", 1, 3);

  // SSE disconnects and reconnects with SAME incarnation: form seq=1 is now historical,
  // but new open decision d_reconn is at seq=2; card catch-up follows snapshot.
  decisionCards.discardStaging();
  runtime.onDisconnect();
  assert.equal(runtime.activityTracker.isDecisionCardsPending, true);

  runtime.applySnapshotActivity(
    makeFeed(
      [
        { seq: 1, kind: "form", session_id: "s0", created_at_ms: 1000, historical: true, holder: "s0", request_id: "f1" },
        { seq: 2, kind: "decision", session_id: "s2", created_at_ms: 2000, decision_id: "d_reconn", headline: "Ship?" },
        completionEntry(3, "s1", 1),
      ],
      { incarnation: "inc-reconn", revision: 2, read_through_seq: 0 },
    ),
  );
  await flushMicrotasks();
  assert.deepEqual(readPosts, [], "must NOT POST during reconnect snapshot before reset..synced");

  decisionCards.applyFrame({ kind: "decision_cards_reset" });
  decisionCards.applyFrame({
    kind: "decision_card",
    card: { decision_id: "d_reconn", session_id: "s2", status: "open", created_at_ms: 2000, headline: "Ship?" },
  });
  decisionCards.applyFrame({ kind: "decision_cards_synced" });
  runtime.onDecisionCardsCommitted();
  await flushMicrotasks();
  assert.deepEqual(readPosts, [], "d_reconn blocks seq=3 once reset..synced completes");

  runtime.stop();
});

test("R14 (Adv R3-3): GET /snapshot refetch marks decision cards pending and waits for next SSE decision_cards_synced", async () => {
  const sessions = new Map<string, AttentionSessionRow>([
    ["s1", makeCompletionRow("s1", "First", [1])],
    ["s2", makeCompletionRow("s2", "Second", [1])],
    ["s3", makeIdleRow("s3", "Decider")],
  ]);
  const decisionCards = new DecisionCardStore();
  const readPosts: number[] = [];
  let failOnce = true;

  // Snapshot returned by GET /api/v1/snapshot has NO decision_cards (server_viewer_types.go:221-224)
  // and introduces open decision d_refetch at seq=2 ahead of s2's dismissed completion at seq=3.
  const refetchedFeed = makeFeed(
    [
      { seq: 2, kind: "decision", session_id: "s3", created_at_ms: 2000, decision_id: "d_refetch", headline: "Hold?" },
      completionEntry(3, "s2", 1),
    ],
    { incarnation: "inc-refetch", revision: 2, read_through_seq: 1 },
  );

  const runtime = createV313AttentionRuntime({
    sessions,
    decisionCards,
    knownIgnoredSessions: new Set(),
    isLive: () => true,
    alertDelayMs: () => 0,
    request: async <T,>(method: string, path: string, body?: unknown): Promise<T> => {
      if (method === "POST" && path === "/activity/read") {
        const b = body as { through_seq: number };
        readPosts.push(b.through_seq);
        if (failOnce) {
          failOnce = false;
          throw Object.assign(new Error("Activity feed changed"), { status: 500 });
        }
        return { read_through_seq: b.through_seq, high_water_seq: b.through_seq } as T;
      }
      if (method === "GET" && path === "/snapshot") {
        return { activity_feed: refetchedFeed } as T;
      }
      return undefined as T;
    },
    onFireAlert: () => {},
    onReconcileAndRefresh: () => {},
    onRefreshStatus: () => {},
  });

  // Initial synced state
  runtime.applySnapshotActivity(
    makeFeed([completionEntry(1, "s1", 1), completionEntry(3, "s2", 1)], { incarnation: "inc-refetch", revision: 1 }),
  );
  decisionCards.applyFrame({ kind: "decision_cards_reset" });
  decisionCards.applyFrame({ kind: "decision_cards_synced" });
  runtime.onDecisionCardsCommitted();

  // Dismiss s2 (seq=3) and s1 (seq=1) -> POST through_seq=3 fails 500 -> triggers GET /snapshot
  runtime.activityTracker.markCompletionDismissed("s2", 1, 3);
  runtime.activityTracker.markCompletionDismissed("s1", 1, 1);
  await runtime.activityTracker.syncRead({ userTriggered: true });
  await flushMicrotasks();

  assert.deepEqual(readPosts, [3], "only the initial failing POST occurred; GET /snapshot refetch must NOT POST past d_refetch");
  assert.equal(runtime.activityTracker.isDecisionCardsPending, true);

  // Next SSE batch arrives carrying d_refetch open -> synced clears pending, d_refetch still blocks seq=3
  decisionCards.applyFrame({ kind: "decision_cards_batch" });
  decisionCards.applyFrame({
    kind: "decision_card",
    card: { decision_id: "d_refetch", session_id: "s3", status: "open", created_at_ms: 2000, headline: "Hold?" },
  });
  decisionCards.applyFrame({ kind: "decision_cards_synced" });
  runtime.onDecisionCardsCommitted();
  await flushMicrotasks();
  assert.deepEqual(readPosts, [3], "d_refetch is open after synced, so seq=3 remains blocked");

  // Later SSE batch closes d_refetch -> synced unlocks and advances to seq=3!
  decisionCards.applyFrame({ kind: "decision_cards_batch" });
  decisionCards.applyFrame({ kind: "decision_card_removed", decision_id: "d_refetch" });
  decisionCards.applyFrame({ kind: "decision_cards_synced" });
  runtime.onDecisionCardsCommitted();
  await flushMicrotasks();
  assert.deepEqual(readPosts, [3, 3], "closing d_refetch via decision_cards_synced re-evaluates and syncs seq=3");

  runtime.stop();
});

test("R14: newer-seq safety net blocks unknown decisions above last syncedHighSeq and never POSTs if synced never arrives", async () => {
  const decisionCards = new DecisionCardStore();
  const readPosts: number[] = [];
  const tracker = new ActivityReadTracker({
    markRead: async (seq) => {
      readPosts.push(seq);
      return { read_through_seq: seq, high_water_seq: seq };
    },
    isDecisionOpen: (decisionId, sessionId) => {
      if (!decisionCards.initialSynced || decisionCards.isStaging) return true;
      const c = decisionCards.get(decisionId);
      return c !== undefined && c.status === "open" && c.session_id === sessionId;
    },
    isDecisionCardsStaging: () => decisionCards.isStaging,
  });

  // Initial snapshot (seq=1) -> synced -> syncedHighSeq = 1
  tracker.observeFeed(makeFeed([completionEntry(1, "s0", 1)], { incarnation: "inc-belt", read_through_seq: 1 }), {
    markDecisionCardsPending: true,
    resetSyncedSeq: true,
  });
  decisionCards.applyFrame({ kind: "decision_cards_reset" });
  decisionCards.applyFrame({ kind: "decision_cards_synced" });
  tracker.notifyDecisionCardsSynced();
  assert.equal(tracker.isDecisionCardsPending, false);
  assert.equal(tracker.lastDecisionCardsSyncedSeq, 1);

  // Delta WITHOUT markDecisionCardsPending introduces unknown decision at seq=2 (> syncedHighSeq=1)
  // before dismissed completion at seq=3. Belt-and-braces must STILL block seq=2!
  tracker.observeFeed(
    makeFeed(
      [
        { seq: 2, kind: "decision", session_id: "s1", created_at_ms: 2000, decision_id: "d_unseen", headline: "Surprise?" },
        completionEntry(3, "s2", 1),
      ],
      { incarnation: "inc-belt", revision: 2, read_through_seq: 1 },
    ),
  );
  tracker.markCompletionDismissed("s2", 1, 3);
  assert.equal(tracker.computePrefixTargetSeq(), 1, "unknown decision with seq > syncedHighSeq blocks even when pending=false");
  assert.equal((await tracker.syncRead({ userTriggered: true })).synced, false);
  assert.deepEqual(readPosts, []);

  // Even if pending is set and decision_cards_synced NEVER arrives, result is no sync, never a POST
  tracker.markDecisionCardsPending();
  assert.equal((await tracker.syncRead({ userTriggered: true })).synced, false);
  assert.deepEqual(readPosts, []);

  tracker.stop();
});

test("R15 (Adv R3-4): dismissing completion with companion work_complete flashes no orphan while in flight or after 200 before SSE", async () => {
  const tracker = new ActivityReadTracker({
    markRead: async (seq) => ({ read_through_seq: seq, high_water_seq: 2 }),
  });
  tracker.observeFeed(
    makeFeed(
      [
        completionEntry(1, "s1", 1),
        { seq: 2, kind: "work_complete", session_id: "s1", created_at_ms: 2000, episode_id: "ep-no-flash" },
      ],
      { incarnation: "inc-r15-1" },
    ),
  );
  const sessions = new Map([["s1", makeCompletionRow("s1", "Alpha", [1])]]);
  const pendingDismissals = new Set<string>();

  const before = collectAttentionState({ sessions, decisionCards: [], pendingDismissals, activityTracker: tracker }).visible;
  assert.equal(before.length, 1);
  assert.equal(before[0].companionWorkCompleteEpisodeId, "ep-no-flash");

  let resolveAction!: () => void;
  const actionPromise = new Promise<void>((r) => {
    resolveAction = r;
  });

  // Start dismissal with pendingDismissals set (exact mj.ts flow)
  pendingDismissals.add(before[0].id);
  const dismissDone = executeDismissItem(before[0], {
    postAction: async () => actionPromise,
    localStore: { dismiss: () => {} },
    activityTracker: tracker,
  });

  // While POST /actions is in flight: NO orphan work_complete row may appear!
  const midFlight = collectAttentionState({ sessions, decisionCards: [], pendingDismissals, activityTracker: tracker }).visible;
  assert.deepEqual(midFlight, [], "no orphan work_complete flash while companion POST /actions is in flight");

  // Resolve HTTP 200 OK (still BEFORE SSE flips work_complete to historical:true)
  resolveAction();
  const outcome = await dismissDone;
  pendingDismissals.delete(before[0].id);
  assert.equal(outcome.ok, true);

  // After HTTP 200 OK before SSE delta: STILL no orphan work_complete row!
  const after200BeforeSSE = collectAttentionState({ sessions, decisionCards: [], pendingDismissals, activityTracker: tracker }).visible;
  assert.deepEqual(after200BeforeSSE, [], "no orphan work_complete flash after HTTP 200 before SSE marks historical:true");

  // SSE delta finally marks ep-no-flash historical:true -> pruned cleanly, still 0 rows
  tracker.observeFeed(
    makeFeed(
      [
        completionEntry(1, "s1", 1),
        { seq: 2, kind: "work_complete", session_id: "s1", created_at_ms: 2000, historical: true, episode_id: "ep-no-flash" },
      ],
      { incarnation: "inc-r15-1", revision: 2, read_through_seq: 1 },
    ),
  );
  assert.equal(tracker.isWorkCompleteSuppressed("s1", "ep-no-flash"), false, "pruned once feed marks historical:true");
  assert.deepEqual(collectAttentionState({ sessions, decisionCards: [], activityTracker: tracker }).visible, []);
  tracker.stop();
});

test("R15: work_complete dismissal is never sent twice while in flight or after done", async () => {
  const tracker = new ActivityReadTracker({
    markRead: async (seq) => ({ read_through_seq: seq, high_water_seq: 2 }),
  });
  tracker.observeFeed(
    makeFeed(
      [
        completionEntry(1, "s1", 1),
        { seq: 2, kind: "work_complete", session_id: "s1", created_at_ms: 2000, episode_id: "ep-once" },
      ],
      { incarnation: "inc-r15-2" },
    ),
  );
  const sessions = new Map([["s1", makeCompletionRow("s1", "Alpha", [1])]]);
  const item = collectAttentionState({ sessions, decisionCards: [], activityTracker: tracker }).visible[0];

  let actionCalls = 0;
  let resolveFirst!: () => void;
  const postAction = async (): Promise<void> => {
    actionCalls += 1;
    if (actionCalls === 1) {
      await new Promise<void>((r) => {
        resolveFirst = r;
      });
    }
  };

  // First dismiss starts (in flight)
  const first = executeDismissItem(item, { postAction, localStore: { dismiss: () => {} }, activityTracker: tracker });
  // Second attempt while first is still in flight -> must NOT send a second POST /actions
  const second = executeDismissItem(item, { postAction, localStore: { dismiss: () => {} }, activityTracker: tracker });
  assert.equal(actionCalls, 1, "in-flight guard blocks concurrent second POST /actions");

  resolveFirst();
  await Promise.all([first, second]);

  // Third attempt after HTTP 200 done (before SSE marks historical) -> still must NOT resend
  await executeDismissItem(item, { postAction, localStore: { dismiss: () => {} }, activityTracker: tracker });
  assert.equal(actionCalls, 1, "done guard blocks post-200 resend before SSE marks historical");
  tracker.stop();
});

test("R15: HTTP 409 stale-episode response counts as done (no orphan row, no retry)", async () => {
  const tracker = new ActivityReadTracker({
    markRead: async (seq) => ({ read_through_seq: seq, high_water_seq: 2 }),
  });
  tracker.observeFeed(
    makeFeed(
      [
        completionEntry(1, "s1", 1),
        { seq: 2, kind: "work_complete", session_id: "s1", created_at_ms: 2000, episode_id: "ep-stale" },
      ],
      { incarnation: "inc-r15-409" },
    ),
  );
  const sessions = new Map([["s1", makeCompletionRow("s1", "Alpha", [1])]]);
  const item = collectAttentionState({ sessions, decisionCards: [], activityTracker: tracker }).visible[0];

  let actionCalls = 0;
  const stale409 = async (): Promise<void> => {
    actionCalls += 1;
    throw Object.assign(new Error("notification is no longer current"), { status: 409 });
  };

  const res = await executeDismissItem(item, {
    postAction: stale409,
    localStore: { dismiss: () => {} },
    activityTracker: tracker,
  });
  assert.equal(res.ok, true);
  assert.equal(actionCalls, 1);
  assert.equal(tracker.isWorkCompleteSuppressed("s1", "ep-stale"), true, "409 marks episode done");
  assert.deepEqual(
    collectAttentionState({ sessions, decisionCards: [], activityTracker: tracker }).visible,
    [],
    "409 must not surface an orphan row",
  );

  // Retrying the same item must not resend POST /actions
  await executeDismissItem(item, { postAction: stale409, localStore: { dismiss: () => {} }, activityTracker: tracker });
  assert.equal(actionCalls, 1, "409-done episode is never sent again");
  tracker.stop();
});

test("R15 (Adv R3-5): non-409 companion POST /actions failure surfaces orphan row for retry and retry succeeds", async () => {
  const tracker = new ActivityReadTracker({
    markRead: async (seq) => ({ read_through_seq: seq, high_water_seq: 2 }),
  });
  tracker.observeFeed(
    makeFeed(
      [
        completionEntry(1, "s1", 1),
        { seq: 2, kind: "work_complete", session_id: "s1", created_at_ms: 2000, episode_id: "ep-retry" },
      ],
      { incarnation: "inc-r15-retry" },
    ),
  );
  const sessions = new Map([["s1", makeCompletionRow("s1", "Alpha", [1])]]);
  const item = collectAttentionState({ sessions, decisionCards: [], activityTracker: tracker }).visible[0];

  let rejectFirst!: (err: Error) => void;
  let calls = 0;
  const postAction = async (): Promise<void> => {
    calls += 1;
    if (calls === 1) {
      await new Promise<void>((_, rej) => {
        rejectFirst = rej;
      });
    }
  };

  // Start dismissal; while in flight, orphan must NOT appear yet
  const firstDone = executeDismissItem(item, { postAction, localStore: { dismiss: () => {} }, activityTracker: tracker });
  assert.deepEqual(
    collectAttentionState({ sessions, decisionCards: [], activityTracker: tracker }).visible,
    [],
    "no orphan row while first request is still in flight",
  );

  // First POST /actions fails with HTTP 503 (non-409)
  rejectFirst(Object.assign(new Error("HTTP 503 Service Unavailable"), { status: 503 }));
  await firstDone;
  assert.equal(calls, 1);

  // Once failure is known, orphan '! work complete' row MUST appear so user can retry!
  const afterFailure = collectAttentionState({ sessions, decisionCards: [], activityTracker: tracker }).visible;
  assert.equal(afterFailure.length, 1);
  assert.equal(afterFailure[0].kind, "work_complete");
  assert.equal(afterFailure[0].sessionId, "s1");

  // User clicks retry on the orphan row -> 2nd POST /actions succeeds (200 OK) -> orphan vanishes
  const retryRes = await executeDismissItem(afterFailure[0], {
    postAction,
    localStore: { dismiss: () => {} },
    activityTracker: tracker,
  });
  assert.equal(retryRes.ok, true);
  assert.equal(retryRes.via, "daemon");
  assert.equal(calls, 2);
  assert.deepEqual(
    collectAttentionState({ sessions, decisionCards: [], activityTracker: tracker }).visible,
    [],
    "successful retry suppresses orphan until SSE marks historical:true",
  );
  tracker.stop();
});

test("R17 (Adv R4-3): out-of-band GET /snapshot(N+1) resolving before SSE decision_cards_synced(N) never bumps sseHighSeq or POSTs over d_new", async () => {
  // Strictly monotonic seqs: SSE delta(N) reaches seq=5; out-of-band HTTP GET /snapshot(N+1)
  // resolves with seq=7 (NEW OPEN d_new) and seq=8 (comp s2) BEFORE SSE delivers decision_cards_synced(N).
  const sessions = new Map<string, AttentionSessionRow>([
    ["s1", makeCompletionRow("s1", "One", [1])],
    ["s2", makeCompletionRow("s2", "Two", [1])],
  ]);
  const decisionCards = new DecisionCardStore();
  const readPosts: number[] = [];
  let resolveSnapshot!: (v: unknown) => void;
  let firstRead = true;

  const rt = createV313AttentionRuntime({
    sessions,
    decisionCards,
    knownIgnoredSessions: new Set(),
    isLive: () => true,
    alertDelayMs: () => 0,
    request: async <T,>(method: string, path: string, body?: unknown): Promise<T> => {
      if (method === "POST" && path === "/activity/read") {
        const b = body as { through_seq: number };
        if (firstRead) {
          firstRead = false;
          throw new Error("HTTP 503 transient");
        }
        readPosts.push(b.through_seq);
        return { read_through_seq: b.through_seq, high_water_seq: b.through_seq } as T;
      }
      if (method === "GET" && path === "/snapshot") {
        return new Promise<T>((res) => {
          resolveSnapshot = res as (v: unknown) => void;
        });
      }
      return undefined as T;
    },
    onFireAlert: () => {},
    onReconcileAndRefresh: () => {},
    onRefreshStatus: () => {},
  });

  // Initial SSE connect synced at seq=1
  rt.applySnapshotActivity(makeFeed([completionEntry(1, "s1", 1)], { incarnation: "inc-r17", revision: 1 }));
  decisionCards.applyFrame({ kind: "decision_cards_reset" });
  decisionCards.applyFrame({ kind: "decision_cards_synced" });
  rt.onDecisionCardsCommitted();

  // User has pre-feed dismissal for s2, then dismisses s1 -> 503 -> fires out-of-band GET /snapshot
  rt.activityTracker.markCompletionDismissed("s2", 1);
  await rt.dismissSessionRow(sessions.get("s1")!, { failureTarget: null, hasOpenForm: false });

  // SSE delivers delta(N) (high_water_seq=5, decision_cards_changed:true) and starts batch N
  rt.applyDeltaActivity(
    makeFeed([completionEntry(1, "s1", 1)], { incarnation: "inc-r17", revision: 2, high_water_seq: 5 }),
    { decisionCardsChanged: true },
  );
  decisionCards.applyFrame({ kind: "decision_cards_batch" });

  // Out-of-band HTTP GET /snapshot resolves with newer N+1 (seq=7 open d_new, seq=8 comp s2)
  resolveSnapshot({
    activity_feed: makeFeed(
      [
        completionEntry(1, "s1", 1),
        { seq: 7, kind: "decision", session_id: "s0", created_at_ms: 7000, decision_id: "d_new", headline: "Allow prod?" },
        completionEntry(8, "s2", 1),
      ],
      { incarnation: "inc-r17", revision: 3, high_water_seq: 8 },
    ),
  });
  await flushMicrotasks();
  assert.equal(rt.activityTracker.lastSseHighSeq, 5, "HTTP GET /snapshot must never bump sseHighSeq");

  // SSE finishes decision_cards_synced(N) (covers only seq <= 5, does NOT know d_new at seq=7!)
  decisionCards.applyFrame({ kind: "decision_cards_synced" });
  rt.onDecisionCardsCommitted();
  await flushMicrotasks();

  assert.equal(rt.activityTracker.lastDecisionCardsSyncedSeq, 5, "syncedHighSeq advances only to sseHighSeq=5");
  assert.deepEqual(readPosts, [], "zero POSTs over d_new (seq=7 > syncedHighSeq=5)");

  rt.stop();
});

test("R17: sync resumes cleanly after SSE delivers delta(N+1) and its decision_cards_synced", async () => {
  const sessions = new Map<string, AttentionSessionRow>([
    ["s1", makeCompletionRow("s1", "One", [1])],
    ["s2", makeCompletionRow("s2", "Two", [1])],
  ]);
  const decisionCards = new DecisionCardStore();
  const readPosts: number[] = [];
  let resolveSnapshot!: (v: unknown) => void;
  let firstRead = true;

  const rt = createV313AttentionRuntime({
    sessions,
    decisionCards,
    knownIgnoredSessions: new Set(),
    isLive: () => true,
    alertDelayMs: () => 0,
    request: async <T,>(method: string, path: string, body?: unknown): Promise<T> => {
      if (method === "POST" && path === "/activity/read") {
        const b = body as { through_seq: number };
        if (firstRead) {
          firstRead = false;
          throw new Error("HTTP 503 transient");
        }
        readPosts.push(b.through_seq);
        return { read_through_seq: b.through_seq, high_water_seq: b.through_seq } as T;
      }
      if (method === "GET" && path === "/snapshot") {
        return new Promise<T>((res) => {
          resolveSnapshot = res as (v: unknown) => void;
        });
      }
      return undefined as T;
    },
    onFireAlert: () => {},
    onReconcileAndRefresh: () => {},
    onRefreshStatus: () => {},
  });

  // Initial SSE connect synced at seq=1
  rt.applySnapshotActivity(makeFeed([completionEntry(1, "s1", 1)], { incarnation: "inc-r17-resume", revision: 1 }));
  decisionCards.applyFrame({ kind: "decision_cards_reset" });
  decisionCards.applyFrame({ kind: "decision_cards_synced" });
  rt.onDecisionCardsCommitted();

  // Trigger HTTP GET /snapshot(N+1) racing with SSE batch N
  rt.activityTracker.markCompletionDismissed("s2", 1);
  await rt.dismissSessionRow(sessions.get("s1")!, { failureTarget: null, hasOpenForm: false });
  rt.applyDeltaActivity(
    makeFeed([completionEntry(1, "s1", 1)], { incarnation: "inc-r17-resume", revision: 2, high_water_seq: 5 }),
    { decisionCardsChanged: true },
  );
  decisionCards.applyFrame({ kind: "decision_cards_batch" });
  const feedN1 = makeFeed(
    [
      completionEntry(1, "s1", 1),
      { seq: 7, kind: "decision", session_id: "s0", created_at_ms: 7000, decision_id: "d_new", headline: "Allow prod?" },
      completionEntry(8, "s2", 1),
    ],
    { incarnation: "inc-r17-resume", revision: 3, high_water_seq: 8 },
  );
  resolveSnapshot({ activity_feed: feedN1 });
  await flushMicrotasks();

  // decision_cards_synced(N) arrives -> held at syncedHighSeq=5, zero POSTs
  decisionCards.applyFrame({ kind: "decision_cards_synced" });
  rt.onDecisionCardsCommitted();
  await flushMicrotasks();
  assert.deepEqual(readPosts, []);

  // Now SSE catches up with delta(N+1) (high_water_seq=8, decision_cards_changed:true) and opens d_new
  rt.applyDeltaActivity(feedN1, { decisionCardsChanged: true });
  decisionCards.applyFrame({ kind: "decision_cards_batch" });
  decisionCards.applyFrame({
    kind: "decision_card",
    card: { decision_id: "d_new", session_id: "s0", status: "open", created_at_ms: 7000, headline: "Allow prod?" },
  });
  decisionCards.applyFrame({ kind: "decision_cards_synced" });
  rt.onDecisionCardsCommitted();
  await flushMicrotasks();
  assert.equal(rt.activityTracker.lastSseHighSeq, 8);
  assert.equal(rt.activityTracker.lastDecisionCardsSyncedSeq, 8);
  assert.deepEqual(readPosts, [], "d_new is open in DecisionCardStore, so seq=8 stays blocked");

  // Once d_new closes via SSE batch + decision_cards_synced, sync resumes and advances to seq=8!
  rt.markDecisionCardsPending();
  decisionCards.applyFrame({ kind: "decision_cards_batch" });
  decisionCards.applyFrame({ kind: "decision_card_removed", decision_id: "d_new" });
  decisionCards.applyFrame({ kind: "decision_cards_synced" });
  rt.onDecisionCardsCommitted();
  await flushMicrotasks();
  assert.deepEqual(readPosts, [8], "sync resumes and posts through_seq=8 once N+1 SSE decision_cards_synced confirms d_new closed");

  rt.stop();
});
