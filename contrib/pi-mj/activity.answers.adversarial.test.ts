// Adversarial and sibling regression tests for backlog #210 (pi-mj-answer-ordinals-210).
// Covers all 7 DEFECT scenarios and 3 PASS-CHECK scenarios from the independent checker,
// plus sibling concurrency, frame-order, work_complete, decision-card, and dismiss-all tests.

import assert from "node:assert/strict";
import test from "node:test";
import {
  ActivityReadTracker,
  BellController,
  buildAlertKey,
  buildAnswerDismissBody,
  buildWorkCompleteDismissBody,
  collectAttentionState,
  createV313AttentionRuntime,
  DecisionCardStore,
  executeDismissAll,
  executeDismissItem,
  MAX_PENDING_PRE_FEED_DISMISSALS,
  resolveEffectiveAttention,
  type ActivityFeedEntryWire,
  type ActivityFeedWire,
  type AttentionSessionRow,
  type NotificationStackEntryWire,
} from "./attention.ts";

function rated(
  ord: number,
  opts: { pub?: number; rev?: number; answer: boolean; importance?: number; msg?: string } = { answer: false },
): NotificationStackEntryWire {
  return {
    completed_ordinal: ord,
    completed_at_ms: 1_770_000_000_000 + ord * 100,
    ...(opts.pub !== undefined ? { published_ordinal: opts.pub } : {}),
    ...(opts.rev !== undefined ? { message_revision: opts.rev } : {}),
    kind: "important",
    message: opts.msg ? { found: opts.msg } : "none",
    relevance: { answer: opts.answer, importance: opts.importance ?? (opts.answer ? 4 : 3) },
  };
}

function feedComp(
  seq: number,
  sessionId: string,
  completion: NotificationStackEntryWire,
  extra: Partial<ActivityFeedEntryWire> = {},
): ActivityFeedEntryWire {
  return {
    seq,
    kind: "completion",
    session_id: sessionId,
    created_at_ms: completion.completed_at_ms ?? 1_770_000_000_000 + seq * 1_000,
    completion,
    ...extra,
  };
}

function feedOf(entries: ActivityFeedEntryWire[], opts: Partial<Omit<ActivityFeedWire, "entries">> = {}): ActivityFeedWire {
  const maxSeq = [...entries, ...(opts.answers ?? [])].reduce((m, e) => Math.max(m, e.seq), opts.read_through_seq ?? 0);
  return {
    incarnation: opts.incarnation ?? "inc-1",
    revision: opts.revision ?? 1,
    read_through_seq: opts.read_through_seq ?? 0,
    high_water_seq: opts.high_water_seq ?? maxSeq,
    entries,
    ...(opts.answers !== undefined ? { answers: opts.answers } : {}),
  };
}

function cardRow(id: string, entries: NotificationStackEntryWire[], extra: Partial<AttentionSessionRow> = {}): AttentionSessionRow {
  const sorted = [...entries].sort((a, b) => a.completed_ordinal - b.completed_ordinal);
  return {
    id,
    title: id,
    state: "running",
    lifecycle: "live",
    chat_phase: "idle",
    attention: sorted.length > 0 ? "important" : "idle",
    notifications_ignored: false,
    preview: [`Preview ${id}`],
    last_activity_at_ms: 1_770_000_000_000,
    notification_card:
      sorted.length > 0
        ? { since_ms: sorted[0].completed_at_ms ?? 1_770_000_000_000, badge: "important", entries: sorted, dismissal: null }
        : null,
    ...extra,
  };
}

function makeFakeTimers() {
  let now = 10_000;
  let nextId = 1;
  const tasks = new Map<number, { due: number; fn: () => void }>();
  return {
    now: () => now,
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
  for (let i = 0; i < 12; i++) await Promise.resolve();
}

// ---------------------------------------------------------------------------
// DEFECT 1 (BLOCKING): Concurrent double-dismiss on an Answer prematurely marks
// seq dismissed and POSTs /api/v1/activity/read while the first POST /actions
// is still in flight — even when POST /actions fails with HTTP 503!
// ---------------------------------------------------------------------------

test("DEFECT 1 (BLOCKING): concurrent second dismiss on an in-flight Answer must NOT mark seq read before POST /actions succeeds", async () => {
  const readPosts: number[] = [];
  const actionBodies: Record<string, unknown>[] = [];
  const tracker = new ActivityReadTracker({
    markRead: async (seq) => {
      readPosts.push(seq);
      return { read_through_seq: seq, high_water_seq: seq };
    },
  });

  // Answer is at seq=1 (head of feed, read_through_seq=0)
  const ans = rated(15, { pub: 18, answer: true, msg: "agent:15" });
  const fe = feedComp(1, "S", ans);
  tracker.observeFeed(feedOf([fe], { answers: [fe] }));
  const sessions = new Map([["S", cardRow("S", [ans])]]);
  const item = collectAttentionState({ sessions, decisionCards: [], activityTracker: tracker }).visible[0];

  let rejectFirst!: (err: Error) => void;
  const postAction = async (body: Record<string, unknown>) => {
    actionBodies.push(body);
    await new Promise<void>((_res, rej) => {
      rejectFirst = rej;
    });
  };

  // Call 1 starts POST /actions {answer:{completed_ordinal:15}}
  const p1 = executeDismissItem(item, { postAction, localStore: { dismiss: () => {} }, activityTracker: tracker });
  // Call 2 races while Call 1 is still in flight
  const p2 = executeDismissItem(item, { postAction, localStore: { dismiss: () => {} }, activityTracker: tracker });
  await flushMicrotasks();

  // While POST /actions is still in flight, /activity/read MUST NOT have been posted!
  assert.deepEqual(readPosts, [], "concurrent dismiss must not POST /activity/read while POST /actions is still in flight");

  // Now Call 1 fails with HTTP 503
  rejectFirst(Object.assign(new Error("HTTP 503 Service Unavailable"), { status: 503 }));
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(actionBodies.length, 1);
  assert.equal(r1.ok, false);
  assert.equal(r2.ok, false, "concurrent caller must not claim success when the in-flight Answer dismissal fails");
  assert.deepEqual(readPosts, [], "failed Answer dismissal must never have marked seq=1 read on daemon");

  tracker.stop();
});

// ---------------------------------------------------------------------------
// DEFECT 2 (BLOCKING): Double-toast AND double-bell for the SAME completion
// when notification_card arrives in a session delta before activity_feed assigns seq
// (breaks BOTH v3.13.0 A6 and post-v3.13.0 A2).
// ---------------------------------------------------------------------------

test("DEFECT 2 (BLOCKING): completion arriving on notification_card before activity_feed seq must NOT double-bell or double-toast once seq arrives", async () => {
  const timers = makeFakeTimers();
  let bells = 0;
  const toasts: string[] = [];
  const sessions = new Map<string, AttentionSessionRow>();
  const decisionCards = new DecisionCardStore();

  const bell = new BellController({
    readConfig: () => ({ mode: "terminal", bell: true, delayMs: 0 }),
    isWindowActive: async () => false,
    writeBell: () => { bells += 1; },
    minIntervalMs: 0,
    now: timers.now,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  const rt = createV313AttentionRuntime({
    sessions,
    decisionCards,
    knownIgnoredSessions: new Set(),
    isLive: () => true,
    alertDelayMs: () => 0,
    request: async <T,>(): Promise<T> => ({ assessment: { status: "assessed", action: "await_input", reason: "user_input_required" } } as T),
    onFireAlert: (_id, key) => { toasts.push(key); },
    onReconcileAndRefresh: () => {
      const vis = collectAttentionState({
        sessions,
        decisionCards: decisionCards.values(),
        activityTracker: rt.activityTracker,
      }).visible;
      bell.observe(vis, false);
    },
    onRefreshStatus: () => {},
    now: timers.now,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  // Initial empty idle snapshot
  sessions.set("S", cardRow("S", []));
  rt.applySnapshotActivity(feedOf([], { incarnation: "inc-d2", revision: 1 }));
  rt.onSnapshotSessions();
  bell.observe([], true);

  // Frame 1 (v3.13.0 shape, no published_ordinal/relevance): session row arrives with card BEFORE activity_feed includes seq=10
  const v313Entry: NotificationStackEntryWire = { completed_ordinal: 100, completed_at_ms: 5_000, kind: "important", message: { found: "agent:m1" } };
  const rowWithCard = cardRow("S", [v313Entry]);
  sessions.set("S", rowWithCard);
  rt.onDeltaSessions([rowWithCard], [], { initial: false, scoped: false });
  await flushMicrotasks();
  bell.observe(
    collectAttentionState({ sessions, decisionCards: [], activityTracker: rt.activityTracker }).visible,
    false,
  );
  await flushMicrotasks();
  assert.equal(toasts.length, 1, "first toast fires once classification settles");
  assert.equal(bells, 1, "first bell rings once");

  // Frame 2: activity_feed delta arrives assigning seq=10 to that EXACT SAME completion (ord=100)
  rt.applyDeltaActivity(feedOf([feedComp(10, "S", v313Entry)], { incarnation: "inc-d2", revision: 2 }));
  rt.observeActivityAlerts();
  bell.observe(
    collectAttentionState({ sessions, decisionCards: [], activityTracker: rt.activityTracker }).visible,
    false,
  );
  await flushMicrotasks();

  assert.equal(toasts.length, 1, "arriving activity_feed seq for the same completion must NOT fire a second toast");
  assert.equal(bells, 1, "arriving activity_feed seq for the same completion must NOT ring a second bell");

  rt.stop();
  bell.stop();
});

// ---------------------------------------------------------------------------
// DEFECT 3 (BLOCKING): mj.ts calls applyDeltaActivity() BEFORE scopedFeed.applyDelta(),
// and applyDeltaActivity() immediately calls observeActivityAlerts() against STALE
// opts.sessions — firing a toast for a session that this exact delta just MUTED!
// ---------------------------------------------------------------------------

test("DEFECT 3 (BLOCKING): applyDeltaActivity called before session update (mj.ts:2321-2333 order) must NOT toast for a session muted in the same delta", async () => {
  const toasts: string[] = [];
  const sessions = new Map<string, AttentionSessionRow>();
  const decisionCards = new DecisionCardStore();

  const rt = createV313AttentionRuntime({
    sessions,
    decisionCards,
    knownIgnoredSessions: new Set(),
    isLive: () => true,
    alertDelayMs: () => 0,
    request: async <T,>(): Promise<T> => undefined as T,
    onFireAlert: (id) => { toasts.push(id); },
    onReconcileAndRefresh: () => {},
    onRefreshStatus: () => {},
  });

  // Initial snapshot: S is idle & unmuted
  sessions.set("S", cardRow("S", [], { notifications_ignored: false }));
  rt.applySnapshotActivity(feedOf([], { incarnation: "inc-d3", revision: 1 }));
  rt.onSnapshotSessions();

  // Single SSE delta arrives containing BOTH:
  //   delta.metadata.activity_feed: Answer for S at seq=10
  //   delta.sessions: S now muted (notifications_ignored: true)
  // Exact mj.ts:2321-2333 call order:
  //   1. rt.applyDeltaActivity(delta.metadata.activity_feed)  <-- sessions still has old unmuted row!
  //   2. sessions.set("S", mutedRow)                          <-- scopedFeed.applyDelta(delta)
  //   3. rt.observeActivityAlerts()
  const ans = rated(100, { pub: 105, answer: true, msg: "agent:100" });
  const fe = feedComp(10, "S", ans);
  rt.applyDeltaActivity(feedOf([fe], { incarnation: "inc-d3", revision: 2, answers: [fe] }));
  const mutedRow = cardRow("S", [], { notifications_ignored: true });
  sessions.set("S", mutedRow);
  rt.onDeltaSessions([mutedRow], [], { initial: false, scoped: false });
  rt.observeActivityAlerts();
  await flushMicrotasks();

  assert.deepEqual(toasts, [], "muted session must NEVER fire a toast even when activity_feed is applied before sessions in the same delta");

  rt.stop();
});

// ---------------------------------------------------------------------------
// DEFECT 4A (MODERATE/HIGH): Pre-feed dismissal hides a promoted Answer before
// activity_feed delivers its seq.
// ---------------------------------------------------------------------------

test("DEFECT 4A: pre-feed non-answer dismissal must NOT hide a promoted Answer on notification_card before activity_feed arrives", () => {
  const tracker = new ActivityReadTracker({ markRead: async () => undefined });
  tracker.observeFeed(feedOf([], { incarnation: "inc-d4a", revision: 1 }));

  // User dismisses non-answer update (ord=100, pub=105, answer=false) before activity_feed sees it
  const initialUpdate = rated(100, { pub: 105, answer: false, msg: "agent:m" });
  tracker.markCompletionDismissed("S", 100, undefined, initialUpdate);

  // Session delta promotes card entry to Answer (ord=100, pub=120, answer=true) BEFORE activity_feed updates
  const promoted = rated(100, { pub: 120, answer: true, msg: "agent:m" });
  const sessions = new Map([["S", cardRow("S", [promoted])]]);
  const vis = collectAttentionState({ sessions, decisionCards: [], activityTracker: tracker }).visible;

  assert.equal(vis.length, 1, "promoted Answer must be visible immediately even before activity_feed assigns its seq");
  assert.equal(vis[0].isAnswer, true);

  tracker.stop();
});

// ---------------------------------------------------------------------------
// DEFECT 4B (MODERATE): Unmatched pendingPreFeedDismissals leaks indefinitely
// for live sessions (never pruned by pruneReadLocalState or enforceMapBounds).
// ---------------------------------------------------------------------------

test("DEFECT 4B: unmatched pre-feed dismissal on a live session must not leak forever after later feed updates", () => {
  const tracker = new ActivityReadTracker({ markRead: async () => undefined });
  tracker.observeFeed(feedOf([], { incarnation: "inc-d4b", revision: 1 }));
  tracker.pruneSessions(new Set(["S"]));

  // Pre-feed dismissal for ord=100 on live session S; ord=100 never appears in activity_feed
  tracker.markCompletionDismissed("S", 100, undefined, rated(100, { pub: 105, answer: false }));
  // Feed advances far past it with other entries
  tracker.observeFeed(
    feedOf([feedComp(50, "S", rated(200, { pub: 205, answer: false }))], {
      incarnation: "inc-d4b",
      revision: 2,
      read_through_seq: 50,
    }),
  );

  // Even after S's ord=100 never entered the feed and read_through_seq moved on,
  // unhideAllLocal() should report 0 stale leaked pre-feed dismissals (or prune it).
  assert.equal(
    tracker.isCompletionLocallyHidden("S", 100),
    false,
    "stale pre-feed dismissal that never appeared in feed should not remain stuck hidden forever",
  );

  tracker.stop();
});

// ---------------------------------------------------------------------------
// DEFECT 5 (MODERATE): executeDismissAll still sends companion work_complete
// dismissal when the session's only Answer dismissal fails with HTTP 503.
// ---------------------------------------------------------------------------

test("DEFECT 5: executeDismissAll must NOT send companion work_complete dismissal when the session's Answer dismissal fails (503)", async () => {
  const tracker = new ActivityReadTracker({ markRead: async () => undefined });
  const ans = rated(15, { pub: 18, answer: true, msg: "agent:15" });
  const fe = feedComp(1, "S", ans);
  const wc: ActivityFeedEntryWire = { seq: 2, kind: "work_complete", session_id: "S", created_at_ms: 2_000, episode_id: "ep-1" };
  tracker.observeFeed(feedOf([fe, wc], { answers: [fe] }));
  const sessions = new Map([["S", cardRow("S", [ans])]]);
  const items = collectAttentionState({ sessions, decisionCards: [], activityTracker: tracker }).visible;
  assert.equal(items.length, 1);
  assert.equal(items[0].companionWorkCompleteEpisodeId, "ep-1");

  const sent: Record<string, unknown>[] = [];
  const outcome = await executeDismissAll(items, {
    postAction: async (body) => {
      sent.push(body);
      const target = body.target as Record<string, unknown>;
      if ("answer" in target) {
        throw Object.assign(new Error("HTTP 503"), { status: 503 });
      }
    },
    localStore: { dismiss: () => {} },
    activityTracker: tracker,
  });

  assert.equal(outcome.failed, 1);
  assert.deepEqual(
    sent,
    [buildAnswerDismissBody("S", 15)],
    "when Answer dismissal fails, executeDismissAll must not still dismiss companion work_complete",
  );
  assert.notEqual(
    JSON.stringify(sent).includes(JSON.stringify(buildWorkCompleteDismissBody("S", "ep-1"))),
    true,
  );

  tracker.stop();
});

// ---------------------------------------------------------------------------
// DEFECT 6 (MINOR): resolveEffectiveAttention ignores knownIgnored for muted
// top-level summary rows (detail:false) that still have a pre-mute Answer.
// ---------------------------------------------------------------------------

test("DEFECT 6 (MINOR): resolveEffectiveAttention agrees with collectAttentionState on muted detail:false summary row with pre-mute Answer", () => {
  const tracker = new ActivityReadTracker({ markRead: async () => undefined });
  const ans = rated(10, { pub: 12, answer: true, msg: "agent:10" });
  const fe = feedComp(1, "S", ans);
  tracker.observeFeed(feedOf([fe], { answers: [fe] }));
  const summaryMutedRow: AttentionSessionRow = {
    id: "S",
    title: "Muted Top-Level",
    state: "running",
    attention: "idle",
    detail: false,
    // notifications_ignored omitted on detail:false summary row!
  };
  const knownIgnored = new Set(["S"]);
  const vis = collectAttentionState({
    sessions: new Map([["S", summaryMutedRow]]),
    decisionCards: [],
    knownIgnored,
    activityTracker: tracker,
  }).visible;
  assert.equal(vis.length, 0);
  assert.equal(buildAlertKey(summaryMutedRow, { activityTracker: tracker, knownIgnored }), null);
  assert.equal(
    resolveEffectiveAttention(summaryMutedRow, { activityTracker: tracker, knownIgnored }),
    "idle",
    "resolveEffectiveAttention should not upgrade muted summary row to needs_input",
  );
  // Also verify createV313AttentionRuntime wires knownIgnoredSessions into effectiveAttention.
  const rt = createV313AttentionRuntime({
    sessions: new Map([["S", summaryMutedRow]]),
    decisionCards: new DecisionCardStore(),
    knownIgnoredSessions: knownIgnored,
    isLive: () => true,
    alertDelayMs: () => 0,
    request: async () => undefined as never,
    onFireAlert: () => {},
    onReconcileAndRefresh: () => {},
    onRefreshStatus: () => {},
  });
  rt.applySnapshotActivity(feedOf([fe], { answers: [fe] }));
  assert.equal(rt.effectiveAttention(summaryMutedRow), "idle");
  rt.stop();

  tracker.stop();
});

// ---------------------------------------------------------------------------
// PASS-CHECK 7: Promotion during in-flight POST /activity/read, incarnation
// change reusing seq numbers, and HTTP /snapshot refetch isolation (R17).
// ---------------------------------------------------------------------------

test("PASS-CHECK 7: promotion mid-POST, incarnation change with reused seqs, and HTTP /snapshot refetch stay safe", async () => {
  const readPosts: Array<{ seq: number; inc: string }> = [];
  let releasePost!: () => void;
  const tracker = new ActivityReadTracker({
    markRead: async (seq, inc) => {
      readPosts.push({ seq, inc });
      if (readPosts.length === 1) {
        await new Promise<void>((r) => { releasePost = r; });
      }
      return { read_through_seq: seq, high_water_seq: Math.max(15, seq) };
    },
  });

  // 1. Promotion arrives while POST /activity/read {through_seq: 10} is in flight
  const upd10 = rated(100, { pub: 105, answer: false, msg: "agent:m" });
  const fe10 = feedComp(10, "S", upd10);
  tracker.observeFeed(feedOf([fe10], { incarnation: "inc-A", revision: 1 }));
  tracker.markCompletionDismissed("S", 100, 10, upd10);
  const syncPromise = tracker.syncRead({ userTriggered: true });
  await flushMicrotasks();
  assert.deepEqual(readPosts, [{ seq: 10, inc: "inc-A" }]);

  const ans15 = rated(100, { pub: 120, answer: true, msg: "agent:m" });
  const fe15 = feedComp(15, "S", ans15);
  tracker.observeFeed(feedOf([fe15], { incarnation: "inc-A", revision: 2, answers: [fe15] }));
  releasePost();
  const res = await syncPromise;
  assert.equal(res.synced, true);
  assert.equal(tracker.currentReadThroughSeq, 10);
  assert.equal(tracker.isCompletionLocallyHidden("S", 100), false);
  assert.equal(tracker.computePrefixTargetSeq(), 10, "must NOT advance past unseen promoted seq=15");
  assert.equal(readPosts.length, 1);

  // 2. Incarnation change reusing seq=10 must NOT hide new seq=10
  tracker.markCompletionDismissed("S", 100, 15, ans15);
  assert.equal(tracker.isCompletionLocallyHidden("S", 100), true);
  tracker.observeFeed(feedOf([feedComp(15, "S", ans15)], { incarnation: "inc-B", revision: 1, answers: [feedComp(15, "S", ans15)] }));
  assert.equal(tracker.isCompletionLocallyHidden("S", 100), false, "new incarnation clears dismissedSeqs even for reused seq=15");

  // 3. Out-of-band HTTP /snapshot refetch (fromSse: false) does not bump sseHighSeq
  tracker.observeFeed(feedOf([feedComp(20, "S", ans15)], { incarnation: "inc-B", revision: 2, answers: [feedComp(20, "S", ans15)] }), {
    markDecisionCardsPending: true,
    fromSse: false,
  });
  assert.equal(tracker.lastSseHighSeq, 15);
  assert.equal(tracker.isDecisionCardsPending, true);

  tracker.stop();
});

// ---------------------------------------------------------------------------
// PASS-CHECK 8: Reconnect with 20 open answers[] causes ZERO bell/toast storm.
// ---------------------------------------------------------------------------

test("PASS-CHECK 8: SSE reconnect with 20 open answers[] causes zero bell or toast storm", async () => {
  const timers = makeFakeTimers();
  let bells = 0;
  const toasts: string[] = [];
  const sessions = new Map<string, AttentionSessionRow>();
  const decisionCards = new DecisionCardStore();

  const bell = new BellController({
    readConfig: () => ({ mode: "terminal", bell: true, delayMs: 0 }),
    isWindowActive: async () => false,
    writeBell: () => { bells += 1; },
    minIntervalMs: 0,
    now: timers.now,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  const rt = createV313AttentionRuntime({
    sessions,
    decisionCards,
    knownIgnoredSessions: new Set(),
    isLive: () => true,
    alertDelayMs: () => 0,
    request: async <T,>(): Promise<T> => undefined as T,
    onFireAlert: (id) => { toasts.push(id); },
    onReconcileAndRefresh: () => {},
    onRefreshStatus: () => {},
    now: timers.now,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  const ansEntries: ActivityFeedEntryWire[] = [];
  for (let i = 1; i <= 20; i++) {
    const id = `s-${i}`;
    const comp = rated(10, { pub: 12, answer: true, msg: `agent:${i}` });
    sessions.set(id, cardRow(id, [comp]));
    ansEntries.push(feedComp(i, id, comp));
  }

  // Initial snapshot (baseline)
  rt.applySnapshotActivity(feedOf(ansEntries, { incarnation: "inc-rec-1", revision: 1, answers: ansEntries }));
  rt.onSnapshotSessions();
  bell.observe(collectAttentionState({ sessions, decisionCards: [], activityTracker: rt.activityTracker }).visible, true);
  await flushMicrotasks();
  assert.equal(bells, 0);
  assert.equal(toasts.length, 0);

  // Disconnect & reconnect snapshot with same 20 open answers (even on new incarnation with same SQLite seqs)
  rt.onDisconnect();
  rt.applySnapshotActivity(feedOf(ansEntries, { incarnation: "inc-rec-2", revision: 1, answers: ansEntries }));
  rt.onSnapshotSessions();
  bell.observe(collectAttentionState({ sessions, decisionCards: [], activityTracker: rt.activityTracker }).visible, false);
  await flushMicrotasks();

  assert.equal(bells, 0, "reconnect with 20 existing open answers must ring 0 bells");
  assert.equal(toasts.length, 0, "reconnect with 20 existing open answers must fire 0 toasts");

  rt.stop();
  bell.stop();
});

// ---------------------------------------------------------------------------
// PASS-CHECK 9: Step-over chains (answer_dismissed + unknown kinds) never
// advance alone and never pass an undismissed known completion.
// ---------------------------------------------------------------------------

test("PASS-CHECK 9: step-over chain of answer_dismissed + unknown kind never advances alone or over undismissed completion", async () => {
  const readPosts: number[] = [];
  const tracker = new ActivityReadTracker({
    markRead: async (seq) => {
      readPosts.push(seq);
      return { read_through_seq: seq, high_water_seq: 10 };
    },
  });

  const ans1 = rated(10, { pub: 12, answer: true });
  const comp3 = rated(20, { pub: 22, answer: false });
  const comp4 = rated(30, { pub: 32, answer: false });
  tracker.observeFeed(
    feedOf([
      feedComp(1, "s1", ans1, { answer_dismissed: true }),
      { seq: 2, kind: "future_unknown_kind", session_id: "s0", created_at_ms: 2_000 },
      feedComp(3, "s3", comp3), // UNDismissed!
      feedComp(4, "s4", comp4),
    ]),
  );

  // Dismiss only seq=4 (behind undismissed seq=3): MUST NOT pass seq=3!
  tracker.markCompletionDismissed("s4", 30, 4, comp4);
  assert.equal(tracker.computePrefixTargetSeq(), 0);
  assert.equal((await tracker.syncRead({ userTriggered: true })).synced, false);
  assert.deepEqual(readPosts, []);

  // Dismiss seq=3 -> steps over seq=1 (answer_dismissed) and seq=2 (unknown kind), advances to seq=4!
  tracker.markCompletionDismissed("s3", 20, 3, comp3);
  assert.equal(tracker.computePrefixTargetSeq(), 4);
  assert.equal((await tracker.syncRead({ userTriggered: true })).synced, true);
  assert.deepEqual(readPosts, [4]);

  tracker.stop();
});

// ---------------------------------------------------------------------------
// SIBLING 1A (B1): All 3 dismiss callers (executeDismissItem, executeDismissAll,
// dismissSessionRow) join one in-flight Answer promise; no orphan work_complete
// flash while in flight; shared failure leaves everything unmarked; shared 409
// succeeds once with single companion work_complete and single /activity/read.
// ---------------------------------------------------------------------------

test("SIBLING B1 (Answer): item, dismiss-all, and session-row callers join one in-flight Answer promise (503 failure & 409 success) without orphan flash", async () => {
  const actionBodies: Record<string, unknown>[] = [];
  const readPosts: number[] = [];
  let settleAnswer!: (outcome: "ok" | "409" | "503") => void;

  const ans = rated(100, { pub: 120, answer: true, msg: "agent:100" });
  const row = cardRow("S", [ans]);
  const sessions = new Map<string, AttentionSessionRow>([["S", row]]);

  const rt = createV313AttentionRuntime({
    sessions,
    decisionCards: new DecisionCardStore(),
    knownIgnoredSessions: new Set(),
    isLive: () => true,
    alertDelayMs: () => 0,
    request: async <T,>(method: string, path: string, body?: unknown): Promise<T> => {
      if (method === "POST" && path === "/activity/read") {
        const b = body as { through_seq: number };
        readPosts.push(b.through_seq);
        return { read_through_seq: b.through_seq, high_water_seq: b.through_seq } as T;
      }
      if (method === "POST" && path === "/actions") {
        const rec = body as Record<string, unknown>;
        actionBodies.push(rec);
        const target = rec.target as { answer?: unknown; work_complete?: unknown } | undefined;
        if (target?.answer) {
          return new Promise<T>((resolve, reject) => {
            settleAnswer = (outcome) => {
              if (outcome === "ok") resolve({ ok: true } as T);
              else if (outcome === "409") {
                const err = new Error("notification is no longer current") as Error & { status?: number };
                err.status = 409;
                reject(err);
              } else {
                const err = new Error("HTTP 503 Service Unavailable") as Error & { status?: number };
                err.status = 503;
                reject(err);
              }
            };
          });
        }
        return { ok: true } as T;
      }
      return undefined as T;
    },
    onFireAlert: () => {},
    onReconcileAndRefresh: () => {},
    onRefreshStatus: () => {},
  });

  const fe = feedComp(1, "S", ans);
  const wc: ActivityFeedEntryWire = { seq: 2, kind: "work_complete", session_id: "S", created_at_ms: 2_000, episode_id: "ep-1" };
  rt.applySnapshotActivity(feedOf([fe, wc], { incarnation: "inc-sb1", revision: 1, answers: [fe] }));
  rt.onSnapshotSessions();

  const items = collectAttentionState({ sessions, decisionCards: [], activityTracker: rt.activityTracker }).visible;
  assert.equal(items.length, 1);
  assert.equal(items[0].isAnswer, true);
  assert.equal(items[0].companionWorkCompleteEpisodeId, "ep-1");

  const deps = {
    postAction: (body: Record<string, unknown>) =>
      rt.activityTracker ? (async () => {
        actionBodies.push(body);
        const target = body.target as { answer?: unknown } | undefined;
        if (target?.answer) {
          return new Promise((resolve, reject) => {
            settleAnswer = (outcome) => {
              if (outcome === "ok") resolve({ ok: true });
              else if (outcome === "409") {
                const err = new Error("notification is no longer current") as Error & { status?: number };
                err.status = 409;
                reject(err);
              } else {
                const err = new Error("HTTP 503 Service Unavailable") as Error & { status?: number };
                err.status = 503;
                reject(err);
              }
            };
          });
        }
        return { ok: true };
      })() : Promise.resolve(),
    localStore: { dismiss: () => {} },
    activityTracker: rt.activityTracker,
  };

  // 1. All 3 callers race concurrently while the single Answer POST is in flight.
  const pItem = executeDismissItem(items[0], deps);
  const pAll = executeDismissAll(items, deps);
  const pRow = rt.dismissSessionRow(row, { failureTarget: null, hasOpenForm: false });

  // Only ONE POST /actions { answer } sent; zero work_complete; zero /activity/read.
  assert.equal(actionBodies.length, 1);
  assert.deepEqual(actionBodies[0], buildAnswerDismissBody("S", 100));
  assert.deepEqual(readPosts, []);
  // Mid-flight redraw must NOT flash an orphan "! work complete" row!
  const midFlight = collectAttentionState({ sessions, decisionCards: [], activityTracker: rt.activityTracker }).visible;
  assert.equal(midFlight.length, 0, "no orphan work_complete flash while Answer dismissal is in flight");

  // Reject with 503 -> EVERY joined caller gets failure, nothing marked, 0 /activity/read, 0 work_complete, row returns!
  settleAnswer("503");
  const [rItem, rAll, rRow] = await Promise.all([pItem, pAll, pRow]);
  assert.equal(rItem.ok, false);
  assert.equal(rAll.failed, 1);
  assert.equal(rAll.cleared, 0);
  assert.match(rRow, /^could not dismiss:/);
  assert.equal(actionBodies.length, 1, "zero companion work_complete sent after 503");
  assert.deepEqual(readPosts, [], "zero /activity/read after 503");
  const afterFail = collectAttentionState({ sessions, decisionCards: [], activityTracker: rt.activityTracker }).visible;
  assert.equal(afterFail.length, 1);
  assert.equal(afterFail[0].isAnswer, true);

  // 2. Retry concurrently across item + session-row and resolve with HTTP 409 (stale = done).
  const pRetryItem = executeDismissItem(afterFail[0], deps);
  const pRetryRow = rt.dismissSessionRow(row, { failureTarget: null, hasOpenForm: false });
  assert.equal(actionBodies.length, 2, "joined retry still sends only one Answer POST");
  settleAnswer("409");
  const [rrItem, rrRow] = await Promise.all([pRetryItem, pRetryRow]);
  assert.equal(rrItem.ok, true);
  assert.match(rrRow, /^dismissed /);
  const wcPosts = actionBodies.filter((b) => (b.target as { work_complete?: unknown })?.work_complete != null);
  assert.equal(wcPosts.length, 1, "companion work_complete sent once even with two joined callers");
  assert.deepEqual(wcPosts[0], buildWorkCompleteDismissBody("S", "ep-1"));
  assert.deepEqual(readPosts, [1], "read prefix advances once through seq=1 after 409");

  rt.stop();
});

// ---------------------------------------------------------------------------
// SIBLING 1B (B1): Concurrent orphan work_complete dismissal joins in-flight
// promise — caller 2 never skips ahead and falsely reports success on 503!
// ---------------------------------------------------------------------------

test("SIBLING B1 (work_complete): concurrent orphan work_complete callers join one in-flight promise on 503 failure and 409 stale", async () => {
  const actionBodies: Record<string, unknown>[] = [];
  let settleWC!: (outcome: "409" | "503") => void;

  const idleRow = cardRow("S", []);
  const sessions = new Map<string, AttentionSessionRow>([["S", idleRow]]);

  const rt = createV313AttentionRuntime({
    sessions,
    decisionCards: new DecisionCardStore(),
    knownIgnoredSessions: new Set(),
    isLive: () => true,
    alertDelayMs: () => 0,
    request: async <T,>(_method: string, _path: string, body?: unknown): Promise<T> => {
      actionBodies.push(body as Record<string, unknown>);
      return new Promise<T>((resolve, reject) => {
        settleWC = (outcome) => {
          if (outcome === "409") {
            const err = new Error("notification is no longer current") as Error & { status?: number };
            err.status = 409;
            reject(err);
          } else {
            const err = new Error("HTTP 503 Service Unavailable") as Error & { status?: number };
            err.status = 503;
            reject(err);
          }
        };
      });
    },
    onFireAlert: () => {},
    onReconcileAndRefresh: () => {},
    onRefreshStatus: () => {},
  });

  rt.applySnapshotActivity(
    feedOf([{ seq: 1, kind: "work_complete", session_id: "S", created_at_ms: 1_000, episode_id: "ep-orphan" }], {
      incarnation: "inc-wc",
      revision: 1,
    }),
  );
  rt.onSnapshotSessions();

  const items = collectAttentionState({ sessions, decisionCards: [], activityTracker: rt.activityTracker }).visible;
  assert.equal(items.length, 1);
  assert.equal(items[0].kind, "work_complete");

  const deps = {
    postAction: (body: Record<string, unknown>) => {
      actionBodies.push(body);
      return new Promise((_resolve, reject) => {
        settleWC = (outcome) => {
          const err = new Error(outcome === "409" ? "notification is no longer current" : "HTTP 503 Service Unavailable") as Error & {
            status?: number;
          };
          err.status = outcome === "409" ? 409 : 503;
          reject(err);
        };
      });
    },
    localStore: { dismiss: () => {} },
    activityTracker: rt.activityTracker,
  };

  // Race executeDismissItem + executeDismissItem + dismissSessionRow on the same orphan work_complete
  const p1 = executeDismissItem(items[0], deps);
  const p2 = executeDismissItem(items[0], deps);
  const p3 = rt.dismissSessionRow(idleRow, { failureTarget: null, hasOpenForm: false });
  assert.equal(actionBodies.length, 1, "only one work_complete POST sent for 3 concurrent callers");

  settleWC("503");
  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.equal(r1.ok, false, "caller 1 fails on 503");
  assert.equal(r2.ok, false, "caller 2 joined promise and ALSO fails on 503 (never skips ahead!)");
  assert.match(r3, /^could not dismiss:/, "dismissSessionRow joined promise and ALSO reports failure on 503");

  // Orphan row reappears for retry; retry with 409 stale -> both callers succeed with 1 POST
  const retryItems = collectAttentionState({ sessions, decisionCards: [], activityTracker: rt.activityTracker }).visible;
  assert.equal(retryItems.length, 1);
  const p4 = executeDismissItem(retryItems[0], deps);
  const p5 = rt.dismissSessionRow(idleRow, { failureTarget: null, hasOpenForm: false });
  assert.equal(actionBodies.length, 2);
  settleWC("409");
  const [r4, r5] = await Promise.all([p4, p5]);
  assert.equal(r4.ok, true);
  assert.match(r5, /^dismissed /);

  rt.stop();
});

// ---------------------------------------------------------------------------
// SIBLING 2 (B2): Post-v3.13.0 card-first with delayMs > 0 -> seq arrival
// mid-delay fires ONCE; synthetic same-base re-slot (seq=10 -> seq=15) fires
// a second toast and bell.
// ---------------------------------------------------------------------------

test("SIBLING B2: post-v3.13.0 card-first with delayMs > 0 fires once when seq arrives mid-delay; same-base re-slot to new seq fires new alert", async () => {
  const timers = makeFakeTimers();
  const sessions = new Map<string, AttentionSessionRow>([["S", cardRow("S", [])]]);
  const toasts: string[] = [];
  let bells = 0;

  const bell = new BellController({
    readConfig: () => ({ mode: "all", bell: true, delayMs: 0 }),
    isWindowActive: async () => false,
    writeBell: () => {
      bells += 1;
    },
    now: timers.now,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    minIntervalMs: 0,
  });

  const rt = createV313AttentionRuntime({
    sessions,
    decisionCards: new DecisionCardStore(),
    knownIgnoredSessions: new Set(),
    isLive: () => true,
    alertDelayMs: () => 2_000,
    request: async () => undefined as never,
    onFireAlert: (_id, key) => toasts.push(key),
    onReconcileAndRefresh: () => {},
    onRefreshStatus: () => {},
    now: timers.now,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  rt.applySnapshotActivity(feedOf([], { incarnation: "inc-sb2", revision: 1 }));
  rt.onSnapshotSessions();
  bell.observe([], true);

  // 1. Card arrives first with pub=105 (no feed seq yet), delayMs=2000.
  const entry = rated(100, { pub: 105, answer: false, msg: "agent:100" });
  const row = cardRow("S", [entry]);
  sessions.set("S", row);
  rt.onDeltaSessions([row], [], { initial: false, scoped: false });
  bell.observe(collectAttentionState({ sessions, decisionCards: [], activityTracker: rt.activityTracker }).visible, false);
  await flushMicrotasks();
  assert.equal(bells, 1);
  assert.equal(toasts.length, 0, "toast waiting for 2000ms delay");

  // 2. At t=+500ms, activity_feed arrives assigning seq=10 to the SAME entry.
  timers.advance(500);
  rt.applyDeltaActivity(feedOf([feedComp(10, "S", entry)], { incarnation: "inc-sb2", revision: 2 }));
  rt.observeActivityAlerts();
  bell.observe(collectAttentionState({ sessions, decisionCards: [], activityTracker: rt.activityTracker }).visible, false);
  await flushMicrotasks();
  assert.equal(bells, 1, "first seq binding must NOT re-bell");
  assert.equal(toasts.length, 0, "still waiting for original 2000ms delay");

  // 3. Remaining 1500ms passes -> fires ONCE!
  timers.advance(1_500);
  await flushMicrotasks();
  assert.equal(toasts.length, 1, "card-first + mid-delay seq arrival fires exactly 1 toast");
  assert.equal(bells, 1);

  // 4. Synthetic same-base re-slot at a DIFFERENT seq=15 after seq=10 was already bound -> NEW toast + NEW bell!
  rt.applyDeltaActivity(feedOf([feedComp(15, "S", entry)], { incarnation: "inc-sb2", revision: 3 }));
  rt.observeActivityAlerts();
  bell.observe(collectAttentionState({ sessions, decisionCards: [], activityTracker: rt.activityTracker }).visible, false);
  await flushMicrotasks();
  assert.equal(bells, 2, "re-slot to different seq=15 after seq=10 was bound must ring a 2nd bell");
  timers.advance(2_000);
  await flushMicrotasks();
  assert.equal(toasts.length, 2, "re-slot to different seq=15 after seq=10 was bound must fire a 2nd toast");

  rt.stop();
  bell.stop();
});

// ---------------------------------------------------------------------------
// SIBLING 3 (B3): Clearing persistent sync failure inside applyDeltaActivity
// in the same delta that mutes a session with an Answer must NOT ring BEL via
// synchronous onChange(), AND reverse call order (onDeltaSessions before
// applyDeltaActivity) is equally silent.
// ---------------------------------------------------------------------------

test("SIBLING B3: clearing activity sync failure in a delta that mutes a session produces 0 bells & 0 toasts in both call orders", async () => {
  const timers = makeFakeTimers();
  const s1 = cardRow("S1", [rated(10, { pub: 10, answer: false })]);
  const s2 = cardRow("S2", []);
  const sessions = new Map<string, AttentionSessionRow>([
    ["S1", s1],
    ["S2", s2],
  ]);
  const toasts: string[] = [];
  let bells = 0;

  const bell = new BellController({
    readConfig: () => ({ mode: "all", bell: true, delayMs: 0 }),
    isWindowActive: async () => false,
    writeBell: () => {
      bells += 1;
    },
    now: timers.now,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    minIntervalMs: 0,
  });

  const rt = createV313AttentionRuntime({
    sessions,
    decisionCards: new DecisionCardStore(),
    knownIgnoredSessions: new Set(),
    isLive: () => true,
    alertDelayMs: () => 0,
    request: async <T,>(method: string, path: string): Promise<T> => {
      if (method === "POST" && path === "/activity/read") {
        throw new Error("HTTP 503 transient");
      }
      return undefined as T;
    },
    onFireAlert: (_id, key) => toasts.push(key),
    onReconcileAndRefresh: () => {
      bell.observe(collectAttentionState({ sessions, decisionCards: [], activityTracker: rt.activityTracker }).visible, false);
    },
    onRefreshStatus: () => {},
    now: timers.now,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  rt.applySnapshotActivity(feedOf([feedComp(1, "S1", rated(10, { pub: 10, answer: false }))], { incarnation: "inc-sb3", revision: 1 }));
  rt.onSnapshotSessions();
  bell.observe(collectAttentionState({ sessions, decisionCards: [], activityTracker: rt.activityTracker }).visible, true);

  // Trigger 2 failed POST /activity/read attempts so persistentFailureMessage is active ("activity sync paused").
  rt.activityTracker.markCompletionDismissed("S1", 10, 1);
  await rt.activityTracker.syncRead({ userTriggered: true });
  timers.advance(2_500);
  await rt.activityTracker.syncRead({ userTriggered: true });
  assert.ok(rt.activityTracker.syncFailureNotice !== null, "persistent sync failure notice is active");

  // Real mj.ts order: delta advances read_through_seq=1 (clearing persistent failure!) AND introduces
  // an Answer for S2 while ALSO flipping S2.notifications_ignored = true in the same delta.
  const ansS2 = rated(20, { pub: 25, answer: true, msg: "agent:20" });
  const feS2 = feedComp(2, "S2", ansS2);
  rt.applyDeltaActivity(
    feedOf([feedComp(1, "S1", rated(10, { pub: 10, answer: false })), feS2], {
      incarnation: "inc-sb3",
      revision: 2,
      read_through_seq: 1,
      answers: [feS2],
    }),
  );
  assert.equal(rt.activityTracker.syncFailureNotice, null, "failure notice cleared silently");
  const s2Muted = cardRow("S2", [ansS2], { notifications_ignored: true });
  sessions.set("S2", s2Muted);
  rt.onDeltaSessions([s2Muted], [], { initial: false, scoped: false });
  rt.observeActivityAlerts();
  bell.observe(collectAttentionState({ sessions, decisionCards: [], activityTracker: rt.activityTracker }).visible, false);
  await flushMicrotasks();

  assert.equal(bells, 0, "clearFailureState inside observeFeed must NOT synchronously ring BEL against stale unmuted S2");
  assert.equal(toasts.length, 0, "muted S2 must produce 0 toasts");

  // Reverse call order check: S3 muted BEFORE applyDeltaActivity adds Answer -> still 0 bells & 0 toasts.
  const s3Muted = cardRow("S3", [], { notifications_ignored: true });
  sessions.set("S3", s3Muted);
  rt.onDeltaSessions([s3Muted], [], { initial: false, scoped: false });
  const ansS3 = rated(30, { pub: 35, answer: true, msg: "agent:30" });
  const feS3 = feedComp(3, "S3", ansS3);
  rt.applyDeltaActivity(
    feedOf([feedComp(1, "S1", rated(10, { pub: 10, answer: false })), feS2, feS3], {
      incarnation: "inc-sb3",
      revision: 3,
      read_through_seq: 1,
      answers: [feS2, feS3],
    }),
  );
  rt.observeActivityAlerts();
  bell.observe(collectAttentionState({ sessions, decisionCards: [], activityTracker: rt.activityTracker }).visible, false);
  timers.advance(0);
  await flushMicrotasks();

  assert.equal(bells, 0);
  assert.equal(toasts.length, 0);

  rt.stop();
  bell.stop();
});

// ---------------------------------------------------------------------------
// SIBLING 4 (B4): MAX_PENDING_PRE_FEED_DISMISSALS (256) oldest-first cap on
// live sessions + exact 4-tuple check across every visibility helper.
// ---------------------------------------------------------------------------

test("SIBLING B4: unmatched pre-feed dismissals are capped at MAX_PENDING_PRE_FEED_DISMISSALS (256) oldest-first and exact-tuple checked everywhere", () => {
  const tracker = new ActivityReadTracker({ markRead: async () => undefined });
  tracker.observeFeed(feedOf([], { incarnation: "inc-sb4", revision: 1 }));
  const liveIds = new Set<string>(["S"]);
  for (let i = 0; i < MAX_PENDING_PRE_FEED_DISMISSALS + 20; i++) {
    liveIds.add(`live-${i}`);
  }
  tracker.pruneSessions(liveIds);

  // 1. Exact 4-tuple check: pre-feed non-answer (pub=undefined) must NOT hide pub=120 or answer=true
  // across collectAttentionState, resolveEffectiveAttention, and buildAlertKey.
  const v313NonAns: NotificationStackEntryWire = { completed_ordinal: 100, kind: "important", message: "none" };
  tracker.markCompletionDismissed("S", 100, undefined, v313NonAns);
  const pubChanged = rated(100, { pub: 120, answer: false });
  const rowPubChanged = cardRow("S", [pubChanged]);
  assert.equal(tracker.isCompletionLocallyHidden("S", 100, undefined, v313NonAns), true);
  assert.equal(tracker.isCompletionLocallyHidden("S", 100, undefined, pubChanged), false, "different published_ordinal must NOT match");
  assert.equal(collectAttentionState({ sessions: new Map([["S", rowPubChanged]]), decisionCards: [], activityTracker: tracker }).visible.length, 1);
  assert.equal(resolveEffectiveAttention(rowPubChanged, { activityTracker: tracker }), "important");
  assert.ok(buildAlertKey(rowPubChanged, { activityTracker: tracker }) !== null);

  // 2. Insert MAX_PENDING_PRE_FEED_DISMISSALS + 20 unmatched pre-feed dismissals on live sessions.
  for (let i = 0; i < MAX_PENDING_PRE_FEED_DISMISSALS + 20; i++) {
    tracker.markCompletionDismissed(`live-${i}`, 1, undefined, { completed_ordinal: 1, kind: "important", message: "none" });
  }
  // Oldest ones (including "S" and live-0..live-19) must have been evicted oldest-first; newest 256 retained.
  assert.equal(tracker.isCompletionLocallyHidden("S", 100, undefined, v313NonAns), false, "oldest entry evicted at cap");
  assert.equal(tracker.isCompletionLocallyHidden("live-0", 1), false, "live-0 evicted oldest-first at cap");
  assert.equal(tracker.isCompletionLocallyHidden("live-19", 1), false, "live-19 evicted oldest-first at cap");
  assert.equal(tracker.isCompletionLocallyHidden("live-20", 1), true, "live-20 is oldest retained within cap");
  assert.equal(tracker.isCompletionLocallyHidden(`live-${MAX_PENDING_PRE_FEED_DISMISSALS + 19}`, 1), true, "newest retained");
  assert.equal(tracker.unhideAllLocal(), MAX_PENDING_PRE_FEED_DISMISSALS, "total unmatched pre-feed dismissals strictly bounded by 256");

  tracker.stop();
});

// ---------------------------------------------------------------------------
// SIBLING 5 (B5): Multi-session executeDismissAll with Answer failure (503) on
// session A, healthy completion + companion work_complete on session B, and
// failing Decision Card at seq=1 blocking /activity/read over session B.
// ---------------------------------------------------------------------------

test("SIBLING B5: multi-session dismiss-all isolates A's Answer 503 failure, sends B's companion work_complete, and keeps failing Decision Card blocking read sync", async () => {
  const decisionCards = new DecisionCardStore();
  decisionCards.applyFrame({ kind: "decision_cards_reset" });
  decisionCards.applyFrame({
    kind: "decision_card",
    card: { decision_id: "dec-1", session_id: "D", status: "open", created_at_ms: 1_000, headline: "Deploy?" },
  });
  decisionCards.applyFrame({ kind: "decision_cards_synced" });

  const actionBodies: Record<string, unknown>[] = [];
  const readPosts: number[] = [];
  const tracker = new ActivityReadTracker({
    markRead: async (seq) => {
      readPosts.push(seq);
      return { read_through_seq: seq, high_water_seq: seq };
    },
    isDecisionOpen: (id, sid) => {
      const c = decisionCards.get(id);
      return c !== undefined && c.status === "open" && c.session_id === sid;
    },
    initialDecisionCardsPending: false,
  });

  const ansA = rated(10, { pub: 12, answer: true });
  const compB = rated(20, { pub: 22, answer: false });
  const feA = feedComp(2, "A", ansA);
  const feB = feedComp(3, "B", compB);
  tracker.observeFeed(
    feedOf(
      [
        { seq: 1, kind: "decision", session_id: "D", created_at_ms: 1_000, decision_id: "dec-1", headline: "Deploy?" },
        feA,
        feB,
        { seq: 4, kind: "work_complete", session_id: "A", created_at_ms: 4_000, episode_id: "ep-A" },
        { seq: 5, kind: "work_complete", session_id: "B", created_at_ms: 5_000, episode_id: "ep-B" },
      ],
      { incarnation: "inc-sb5", revision: 1, answers: [feA] },
    ),
  );
  tracker.notifyDecisionCardsSynced();

  const sessions = new Map<string, AttentionSessionRow>([
    ["D", cardRow("D", [])],
    ["A", cardRow("A", [ansA])],
    ["B", cardRow("B", [compB])],
  ]);
  const items = collectAttentionState({
    sessions,
    decisionCards: decisionCards.values(),
    activityTracker: tracker,
  }).visible;
  assert.equal(items.length, 3); // dec-1, A Answer, B notice

  const outcome = await executeDismissAll(items, {
    postAction: async (body) => {
      actionBodies.push(body);
      if (body.action === "respond-decision") {
        throw new Error("HTTP 503 decision backend unavailable");
      }
      if (body.session_id === "A" && (body.target as { answer?: unknown })?.answer) {
        throw new Error("HTTP 503 answer backend unavailable");
      }
      return { ok: true };
    },
    localStore: { dismiss: () => {} },
    activityTracker: tracker,
  });

  // Session B cleared (1); Session A Answer failed + dec-1 failed (2 failed).
  assert.equal(outcome.cleared, 1);
  assert.equal(outcome.failed, 2);
  // Session A's companion work_complete MUST NOT have been sent; Session B's MUST have been sent!
  assert.equal(
    actionBodies.some((b) => JSON.stringify(b) === JSON.stringify(buildWorkCompleteDismissBody("A", "ep-A"))),
    false,
    "failed Answer session A must NOT send companion work_complete",
  );
  assert.equal(
    actionBodies.some((b) => JSON.stringify(b) === JSON.stringify(buildWorkCompleteDismissBody("B", "ep-B"))),
    true,
    "succeeded session B must still send its companion work_complete",
  );
  // Open dec-1 at seq=1 and failed Answer A at seq=2 both block advancing /activity/read over B (seq=3).
  assert.deepEqual(readPosts, [], "failing dec-1 and A's failed Answer must prevent posting /activity/read over seq=3");
  // Visible items still include dec-1 and A's Answer (B is hidden locally).
  const remaining = collectAttentionState({
    sessions,
    decisionCards: decisionCards.values(),
    activityTracker: tracker,
  }).visible;
  assert.deepEqual(
    remaining.map((i) => `${i.sessionId}:${i.kind}`).sort(),
    ["A:question", "D:decision"],
  );

  tracker.stop();
});
