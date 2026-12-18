// Tests for post-v3.13.0 Mjolnir per-message ratings, ReadOrdinal(), re-slotted
// promoted Answers, out-of-order lower completed_ordinal at higher seq,
// activity_feed.answers[] lifecycle, message_revision notice caching,
// v3.13.0 backward compatibility, MJ_PI_ROOT scope, and unknown activity kinds.
//
// Upstream Go fixture provenance (read-only reference, post-v3.13.0):
// - `NotificationStackEntry` (`message_revision`, `published_ordinal`, `relevance`,
//   `ReadOrdinal()`): `go/internal/core/attention.go:28-65, 186-214`.
// - `ActivityFeed.Answers` (`answers,omitempty`), `ActivityFeedEntry.AnswerDismissed`
//   (`answer_dismissed,omitempty`): `go/internal/core/activity_feed.go:6-15, 52-73`.
// - Re-slotted promoted Answer (`reconcileActivity` deletes old slot and appends at
//   new seq): `go/internal/daemon/daemon_activity_feed.go:311-314`,
//   `TestActivityFeedFirstAnswerReplacesEvictedUpdate` (`daemon_activity_feed_test.go:893-926`).
// - Late lower `completed_ordinal` at higher `seq`:
//   `TestActivityFeedReadsInPublicationOrderWhenAnEarlierAnswerArrivesLate`
//   (`daemon_activity_feed_test.go:829-853`).
// - Resumed named message keeping same `seq` with bumped `message_revision`:
//   `TestActivityFeedResumedMessageKeepsReadAndDismissal` (`daemon_activity_feed_test.go:855-891`).
// - Independent Answer dismissal via `POST /api/v1/actions` `{answer:{completed_ordinal}}`
//   and 409 `"notification is no longer current"`:
//   `TestActivityAnswerDismissalIsIndependentOfReadAndEviction`
//   (`daemon_activity_feed_test.go:754-827`), `daemon_actions.go:122-123`,
//   `daemon_activity_feed.go:529-542`.
// - Wire ordering (`activity_feed` before `decision_cards_*`):
//   `go/internal/server/server_viewer_feed_test.go:582-609`.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  ActivityReadTracker,
  BellController,
  buildAlertKey,
  buildAnswerDismissBody,
  buildNoticeMessageCacheKey,
  buildWorkCompleteDismissBody,
  collectAttentionState,
  completionAlertKey,
  completionBellKey,
  CompletionClassifier,
  completionReadOrdinal,
  createV313AttentionRuntime,
  DecisionCardStore,
  executeDismissAll,
  executeDismissItem,
  NoticeFetchBackoff,
  parseActivityFeed,
  resolveEffectiveAttention,
  selectNoticeMessageSelector,
  type ActivityFeedEntryWire,
  type ActivityFeedWire,
  type AttentionSessionRow,
  type NotificationStackEntryWire,
  type SessionDetailAssessmentWire,
} from "./attention.ts";

const HERE = dirname(fileURLToPath(import.meta.url));

function makeRatedEntry(opts: {
  completedOrdinal: number;
  publishedOrdinal?: number;
  messageRevision?: number;
  answer: boolean;
  importance?: number;
  messageId?: string;
  completedAtMs?: number;
}): NotificationStackEntryWire {
  return {
    completed_ordinal: opts.completedOrdinal,
    completed_at_ms: opts.completedAtMs ?? 1_770_000_000_000 + opts.completedOrdinal * 100,
    ...(opts.publishedOrdinal !== undefined ? { published_ordinal: opts.publishedOrdinal } : {}),
    ...(opts.messageRevision !== undefined ? { message_revision: opts.messageRevision } : {}),
    kind: "important",
    message: opts.messageId ? { found: opts.messageId } : "none",
    relevance: { answer: opts.answer, importance: opts.importance ?? (opts.answer ? 4 : 3) },
  };
}

function makeFeedCompletion(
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

function makeCardRow(
  id: string,
  title: string,
  entries: NotificationStackEntryWire[],
  extra: Partial<AttentionSessionRow> = {},
): AttentionSessionRow {
  // Go sorts NotificationStack.Entries by completed_ordinal ascending (`attention.go:161`).
  const sorted = [...entries].sort((a, b) => a.completed_ordinal - b.completed_ordinal);
  return {
    id,
    title,
    state: "running",
    lifecycle: "live",
    chat_phase: "idle",
    attention: sorted.length > 0 ? "important" : "idle",
    notifications_ignored: false,
    preview: [`Preview for ${title}`],
    last_activity_at_ms: 1_770_000_000_000,
    notification_card:
      sorted.length > 0
        ? {
            since_ms: sorted[0].completed_at_ms ?? 1_770_000_000_000,
            badge: "important",
            entries: sorted,
            dismissal: null,
          }
        : null,
    ...extra,
  };
}

function makeIdleRow(id: string, title: string, extra: Partial<AttentionSessionRow> = {}): AttentionSessionRow {
  return makeCardRow(id, title, [], extra);
}

function makeFeed(
  entries: ActivityFeedEntryWire[],
  opts: Partial<Omit<ActivityFeedWire, "entries">> = {},
): ActivityFeedWire {
  const maxSeq = [...entries, ...(opts.answers ?? [])].reduce((m, e) => Math.max(m, e.seq), opts.read_through_seq ?? 0);
  return {
    incarnation: opts.incarnation ?? "inc-ans-1",
    revision: opts.revision ?? 1,
    read_through_seq: opts.read_through_seq ?? 0,
    high_water_seq: opts.high_water_seq ?? maxSeq,
    entries,
    ...(opts.answers !== undefined ? { answers: opts.answers } : {}),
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
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

// ---------------------------------------------------------------------------
// 1. Checker Scenario A: promoted Answer re-slotted at new seq (A1, A2, A3)
// ---------------------------------------------------------------------------

test("Scenario A (A1/A2/A3): promoted Answer re-slotted at new seq with same completed_ordinal is shown and never collateral-cleared when blocker resolves", async () => {
  const readPosts: Array<{ through_seq: number; incarnation: string }> = [];
  const actions: Record<string, unknown>[] = [];
  const tracker = new ActivityReadTracker({
    markRead: async (through_seq, incarnation) => {
      readPosts.push({ through_seq, incarnation });
      return { read_through_seq: through_seq, high_water_seq: Math.max(15, through_seq) };
    },
  });

  // Step 1: Blocker form at seq=5; session S publishes non-answer update (ord=100, pub=105) at seq=10.
  const blockerForm: ActivityFeedEntryWire = {
    seq: 5,
    kind: "form",
    session_id: "s-blocker",
    created_at_ms: 1_770_000_005_000,
    holder: "s-blocker",
    request_id: "req-5",
    form_message: "Approve deploy?",
  };
  const initialUpdate = makeRatedEntry({
    completedOrdinal: 100,
    publishedOrdinal: 105,
    messageRevision: 105,
    answer: false,
    importance: 3,
    messageId: "agent:build",
  });
  tracker.observeFeed(
    makeFeed([blockerForm, makeFeedCompletion(10, "S", initialUpdate)], { incarnation: "inc-scen-a", revision: 1 }),
  );

  const sessions = new Map<string, AttentionSessionRow>([
    ["S", makeCardRow("S", "Builder", [initialUpdate])],
  ]);
  const beforeItems = collectAttentionState({ sessions, decisionCards: [], activityTracker: tracker }).visible;
  assert.equal(beforeItems.length, 1);
  assert.equal(beforeItems[0].kind, "important");
  assert.equal(beforeItems[0].tag, "notice");
  assert.equal(beforeItems[0].isAnswer, undefined);
  assert.equal(beforeItems[0].activitySeq, 10);

  // Step 2: Captain dismisses S's notice at seq=10 (held locally behind seq=5).
  const dismissRes = await executeDismissItem(beforeItems[0], {
    postAction: async (b) => { actions.push(b); },
    localStore: { dismiss: () => {} },
    activityTracker: tracker,
  });
  assert.equal(dismissRes.ok, true);
  assert.equal(dismissRes.via, "local");
  assert.equal(readPosts.length, 0);
  assert.equal(actions.length, 0, "non-answer dismissal must NOT send answer dismiss-notification");
  assert.equal(collectAttentionState({ sessions, decisionCards: [], activityTracker: tracker }).visible.length, 0);

  // Step 3: S resumes named message and GLiDE promotes it to an Answer at seq=15
  // (SAME completed_ordinal=100, published_ordinal=120, answer=true); daemon deleted seq=10.
  const promotedAnswer = makeRatedEntry({
    completedOrdinal: 100,
    publishedOrdinal: 120,
    messageRevision: 120,
    answer: true,
    importance: 4,
    messageId: "agent:build",
  });
  const promotedEntry = makeFeedCompletion(15, "S", promotedAnswer);
  sessions.set("S", makeCardRow("S", "Builder", [promotedAnswer]));
  tracker.observeFeed(
    makeFeed([blockerForm, promotedEntry], {
      incarnation: "inc-scen-a",
      revision: 2,
      answers: [promotedEntry],
    }),
  );

  // Must NOT be hidden; must appear as "? reply waiting" with seq=15!
  assert.equal(tracker.isCompletionLocallyHidden("S", 100), false);
  const afterPromotion = collectAttentionState({ sessions, decisionCards: [], activityTracker: tracker });
  assert.equal(afterPromotion.hidden.length, 0);
  assert.equal(afterPromotion.visible.length, 1);
  assert.equal(afterPromotion.visible[0].kind, "question");
  assert.equal(afterPromotion.visible[0].glyph, "?");
  assert.equal(afterPromotion.visible[0].tag, "reply waiting");
  assert.equal(afterPromotion.visible[0].isAnswer, true);
  assert.equal(afterPromotion.visible[0].activitySeq, 15);
  assert.notEqual(afterPromotion.visible[0].bellKey, beforeItems[0].bellKey);

  // Step 4: Blocker at seq=5 resolves (historical:true).
  // pi-mj MUST NOT post /activity/read over unseen Answer seq=15!
  tracker.observeFeed(
    makeFeed([{ ...blockerForm, historical: true }, promotedEntry], {
      incarnation: "inc-scen-a",
      revision: 3,
      answers: [promotedEntry],
    }),
  );
  await flushMicrotasks();
  assert.equal(tracker.computePrefixTargetSeq(), 0);
  assert.deepEqual(readPosts, [], "must NEVER post /activity/read through unseen promoted Answer at seq=15");
  assert.equal(collectAttentionState({ sessions, decisionCards: [], activityTracker: tracker }).visible.length, 1);

  tracker.stop();
});

// ---------------------------------------------------------------------------
// 2. Checker Scenario B: lower completed_ordinal at higher seq (A1, A3)
// ---------------------------------------------------------------------------

test("Scenario B (A1/A3): late lower completed_ordinal at higher seq is shown and prefix advances only through the dismissed seq", async () => {
  // Mirrors Go TestActivityFeedReadsInPublicationOrderWhenAnEarlierAnswerArrivesLate
  // (daemon_activity_feed_test.go:829-853): ord=20 (pub=25) at seq=10, then late ord=10 (pub=30) at seq=15.
  const readPosts: number[] = [];
  const tracker = new ActivityReadTracker({
    markRead: async (seq) => {
      readPosts.push(seq);
      return { read_through_seq: seq, high_water_seq: 15 };
    },
  });

  const blockerForm: ActivityFeedEntryWire = {
    seq: 5,
    kind: "form",
    session_id: "s-blocker",
    created_at_ms: 1_770_000_005_000,
    holder: "s-blocker",
    request_id: "req-5",
    form_message: "Hold?",
  };
  const firstEntry = makeRatedEntry({
    completedOrdinal: 20,
    publishedOrdinal: 25,
    messageRevision: 25,
    answer: false,
    importance: 3,
    messageId: "agent:20",
  });
  const feedEntry10 = makeFeedCompletion(10, "parent", firstEntry);
  tracker.observeFeed(makeFeed([blockerForm, feedEntry10], { incarnation: "inc-scen-b", revision: 1 }));

  const sessions = new Map<string, AttentionSessionRow>([
    ["parent", makeCardRow("parent", "Parent", [firstEntry])],
  ]);

  // Dismiss ord=20 at seq=10 behind blocker seq=5.
  const initialItem = collectAttentionState({ sessions, decisionCards: [], activityTracker: tracker }).visible[0];
  assert.equal(initialItem.completionOrdinal, 20);
  await executeDismissItem(initialItem, {
    postAction: async () => {},
    localStore: { dismiss: () => {} },
    activityTracker: tracker,
  });
  assert.deepEqual(readPosts, []);

  // Late rating for earlier message ord=10 (pub=30) arrives at seq=15.
  // Note: Go keeps card.entries sorted by completed_ordinal ascending: [ord=10, ord=20]!
  const lateEntry = makeRatedEntry({
    completedOrdinal: 10,
    publishedOrdinal: 30,
    messageRevision: 30,
    answer: true,
    importance: 4,
    messageId: "agent:10",
  });
  const feedEntry15 = makeFeedCompletion(15, "parent", lateEntry);
  sessions.set("parent", makeCardRow("parent", "Parent", [lateEntry, firstEntry]));
  assert.equal(sessions.get("parent")!.notification_card!.entries![0].completed_ordinal, 10);
  assert.equal(sessions.get("parent")!.notification_card!.entries![1].completed_ordinal, 20);

  tracker.observeFeed(
    makeFeed([blockerForm, feedEntry10, feedEntry15], {
      incarnation: "inc-scen-b",
      revision: 2,
      answers: [feedEntry15],
    }),
  );

  // ord=10 (seq=15) MUST be visible (not hidden by ord=20 dismissal, not shadowed by ord=20 at tail of card.entries)!
  assert.equal(tracker.isCompletionLocallyHidden("parent", 20), true);
  assert.equal(tracker.isCompletionLocallyHidden("parent", 10), false);
  const state = collectAttentionState({ sessions, decisionCards: [], activityTracker: tracker });
  assert.equal(state.visible.length, 1);
  assert.equal(state.visible[0].completionOrdinal, 10);
  assert.equal(state.visible[0].activitySeq, 15);
  assert.equal(state.visible[0].kind, "question");
  assert.equal(state.visible[0].isAnswer, true);

  // Blocker seq=5 clears -> prefix MUST advance ONLY through dismissed seq=10, NEVER through unseen seq=15!
  tracker.observeFeed(
    makeFeed([{ ...blockerForm, historical: true }, feedEntry10, feedEntry15], {
      incarnation: "inc-scen-b",
      revision: 3,
      answers: [feedEntry15],
    }),
  );
  await flushMicrotasks();
  assert.deepEqual(readPosts, [10], "must post read only through dismissed seq=10, leaving unseen seq=15 unread");
  assert.equal(tracker.currentReadThroughSeq, 10);

  // Same guarantee holds even when late lower-ordinal entry at seq=15 is a non-answer update!
  const readPosts2: number[] = [];
  const tracker2 = new ActivityReadTracker({
    markRead: async (seq) => { readPosts2.push(seq); return { read_through_seq: seq, high_water_seq: 15 }; },
  });
  const lateNonAnswer = makeRatedEntry({
    completedOrdinal: 10,
    publishedOrdinal: 30,
    messageRevision: 30,
    answer: false,
    importance: 3,
    messageId: "agent:10-update",
  });
  tracker2.observeFeed(makeFeed([blockerForm, feedEntry10], { incarnation: "inc-scen-b2", revision: 1 }));
  tracker2.markCompletionDismissed("parent", 20, 10, firstEntry);
  const sessions2 = new Map([["parent", makeCardRow("parent", "Parent", [lateNonAnswer, firstEntry])]]);
  tracker2.observeFeed(
    makeFeed([blockerForm, feedEntry10, makeFeedCompletion(15, "parent", lateNonAnswer)], {
      incarnation: "inc-scen-b2",
      revision: 2,
    }),
  );
  const vis2 = collectAttentionState({ sessions: sessions2, decisionCards: [], activityTracker: tracker2 }).visible;
  assert.equal(vis2.length, 1);
  assert.equal(vis2[0].completionOrdinal, 10);
  assert.equal(vis2[0].activitySeq, 15);
  assert.equal(vis2[0].kind, "important");

  tracker2.observeFeed(
    makeFeed([{ ...blockerForm, historical: true }, feedEntry10, makeFeedCompletion(15, "parent", lateNonAnswer)], {
      incarnation: "inc-scen-b2",
      revision: 3,
    }),
  );
  await flushMicrotasks();
  assert.deepEqual(readPosts2, [10]);

  tracker.stop();
  tracker2.stop();
});

// ---------------------------------------------------------------------------
// 3. Promoted Answer bells & toasts ONCE; resumed same-seq never double-alerts;
//    duplicate old-seq + new-seq collapses to ONE row (A2)
// ---------------------------------------------------------------------------

test("A2: promoted Answer bells & toasts once (even after earlier notice was read), resumed same-seq never double-alerts, and duplicate old/new seq shows one row", async () => {
  const timers = makeFakeTimers();
  let bells = 0;
  const toasts: Array<{ id: string; key: string; eff: string }> = [];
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

  const observeBell = (baseline: boolean) => {
    const vis = collectAttentionState({
      sessions,
      decisionCards: decisionCards.values(),
      activityTracker: rt.activityTracker,
    }).visible;
    bell.observe(vis, baseline);
    return vis;
  };

  const rt = createV313AttentionRuntime({
    sessions,
    decisionCards,
    knownIgnoredSessions: new Set(),
    isLive: () => true,
    alertDelayMs: () => 0,
    request: async <T,>(method: string, path: string, body?: unknown): Promise<T> => {
      if (method === "POST" && path === "/activity/read") {
        const b = body as { through_seq: number };
        return { read_through_seq: b.through_seq, high_water_seq: b.through_seq } as T;
      }
      return undefined as T;
    },
    onFireAlert: (id, key) => {
      const row = sessions.get(id);
      if (row) toasts.push({ id, key, eff: rt.effectiveAttention(row) });
    },
    onReconcileAndRefresh: () => { observeBell(false); },
    onRefreshStatus: () => {},
    now: timers.now,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  // Initial empty snapshot (Go sends snapshot before decision_cards_reset..synced)
  const sIdle = makeIdleRow("S", "Architect");
  sessions.set("S", sIdle);
  rt.applySnapshotActivity(makeFeed([], { incarnation: "inc-a2", revision: 1 }));
  rt.onSnapshotSessions();
  observeBell(true);
  decisionCards.applyFrame({ kind: "decision_cards_reset" });
  decisionCards.applyFrame({ kind: "decision_cards_synced" });
  rt.onDecisionCardsCommitted();

  // 1. Non-answer update at seq=10 (ord=100, pub=105) -> 1 toast + 1 bell
  const upd10 = makeRatedEntry({
    completedOrdinal: 100,
    publishedOrdinal: 105,
    messageRevision: 105,
    answer: false,
    importance: 3,
    messageId: "agent:m1",
  });
  const row10 = makeCardRow("S", "Architect", [upd10]);
  sessions.set("S", row10);
  rt.applyDeltaActivity(makeFeed([makeFeedCompletion(10, "S", upd10)], { incarnation: "inc-a2", revision: 2 }));
  rt.onDeltaSessions([row10], [], { initial: false, scoped: false });
  observeBell(false);
  await flushMicrotasks();
  assert.equal(bells, 1);
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].eff, "important");

  // Dismiss seq=10 -> read on daemon (read_through_seq = 10)
  await rt.dismissSessionRow(row10, { failureTarget: null, hasOpenForm: false });
  assert.equal(rt.activityTracker.currentReadThroughSeq, 10);
  sessions.set("S", makeIdleRow("S", "Architect"));
  rt.applyDeltaActivity(
    makeFeed([makeFeedCompletion(10, "S", upd10)], { incarnation: "inc-a2", revision: 3, read_through_seq: 10 }),
  );
  observeBell(false);

  // 2. Same message (ord=100) promoted to Answer at NEW seq=15 (pub=120, rev=120)!
  const ans15 = makeRatedEntry({
    completedOrdinal: 100,
    publishedOrdinal: 120,
    messageRevision: 120,
    answer: true,
    importance: 4,
    messageId: "agent:m1",
  });
  const feedAns15 = makeFeedCompletion(15, "S", ans15);
  const row15 = makeCardRow("S", "Architect", [ans15]);
  sessions.set("S", row15);
  // Even if activity_feed updates without repeating session in delta.sessions, toast + bell fire once!
  rt.applyDeltaActivity(
    makeFeed([feedAns15], { incarnation: "inc-a2", revision: 4, read_through_seq: 10, answers: [feedAns15] }),
  );
  rt.observeClassifierRows();
  rt.observeActivityAlerts();
  const visAfterPromote = observeBell(false);
  await flushMicrotasks();
  assert.equal(visAfterPromote.length, 1);
  assert.equal(visAfterPromote[0].kind, "question");
  assert.equal(visAfterPromote[0].tag, "reply waiting");
  assert.equal(bells, 2, "promoted Answer at new seq=15 must ring BEL once even though ord=100 previously rang at seq=10");
  assert.equal(toasts.length, 2, "promoted Answer at new seq=15 must fire its own toast");
  assert.equal(toasts[1].eff, "needs_input");

  // 3. Resumed message at SAME seq=15 (message_revision bumps 120 -> 135) -> NO double bell, NO double toast!
  const ans15Resumed = makeRatedEntry({
    completedOrdinal: 100,
    publishedOrdinal: 120,
    messageRevision: 135,
    answer: true,
    importance: 4,
    messageId: "agent:m1",
  });
  const feedAns15Resumed = makeFeedCompletion(15, "S", ans15Resumed);
  const row15Resumed = makeCardRow("S", "Architect", [ans15Resumed]);
  sessions.set("S", row15Resumed);
  rt.applyDeltaActivity(
    makeFeed([feedAns15Resumed], { incarnation: "inc-a2", revision: 5, read_through_seq: 10, answers: [feedAns15Resumed] }),
  );
  rt.onDeltaSessions([row15Resumed], [], { initial: false, scoped: false });
  observeBell(false);
  await flushMicrotasks();
  assert.equal(bells, 2, "resumed message at same seq=15 must NOT double-bell");
  assert.equal(toasts.length, 2, "resumed message at same seq=15 must NOT double-toast");

  // 4. Both old-seq (seq=10) AND new-seq (seq=15) present in feed for same (S, ord=100) -> ONE row (the newer), not two!
  rt.applyDeltaActivity(
    makeFeed([makeFeedCompletion(10, "S", upd10), feedAns15Resumed], {
      incarnation: "inc-a2",
      revision: 6,
      read_through_seq: 0,
      answers: [feedAns15Resumed],
    }),
  );
  const deduped = collectAttentionState({ sessions, decisionCards: [], activityTracker: rt.activityTracker }).visible;
  assert.equal(deduped.length, 1, "old-seq and new-seq for same (S, ord=100) must render ONE row");
  assert.equal(deduped[0].activitySeq, 15, "must keep the newer seq=15 row");
  assert.equal(deduped[0].kind, "question");
  assert.equal(deduped[0].isAnswer, true);

  // Also check bell/alert keys distinguish published_ordinal/answer even without activitySeq
  assert.notEqual(completionBellKey("S", upd10), completionBellKey("S", ans15));
  assert.notEqual(completionAlertKey("S", upd10), completionAlertKey("S", ans15));
  assert.equal(completionBellKey("S", ans15, 15), completionBellKey("S", ans15Resumed, 15));
  assert.equal(completionAlertKey("S", ans15, 15), completionAlertKey("S", ans15Resumed, 15));

  rt.stop();
  bell.stop();
});

// ---------------------------------------------------------------------------
// 4. Answer dismissal via POST /api/v1/actions {answer:{completed_ordinal}},
//    in-flight/done guards, HTTP 409 final, HTTP 503 retry (A4)
// ---------------------------------------------------------------------------

test("A4: dismissing an Answer sends {answer:{completed_ordinal}} once, 409 is final, non-409 surfaces row for retry", async () => {
  const actionBodies: Record<string, unknown>[] = [];
  const readPosts: number[] = [];
  const tracker = new ActivityReadTracker({
    markRead: async (seq) => { readPosts.push(seq); return { read_through_seq: seq, high_water_seq: 10 }; },
  });

  const ans1 = makeRatedEntry({ completedOrdinal: 12, publishedOrdinal: 14, answer: true, messageId: "12" });
  const ans2 = makeRatedEntry({ completedOrdinal: 15, publishedOrdinal: 18, answer: true, messageId: "15" });
  const fe1 = makeFeedCompletion(1, "parent", ans1);
  const fe2 = makeFeedCompletion(2, "parent", ans2);
  tracker.observeFeed(makeFeed([fe1, fe2], { incarnation: "inc-a4", answers: [fe1, fe2] }));

  const sessions = new Map([["parent", makeCardRow("parent", "Parent", [ans1, ans2])]]);
  const vis = collectAttentionState({ sessions, decisionCards: [], activityTracker: tracker }).visible;
  // Both distinct Answers (ord=12 and ord=15) appear as separate dismissible Answer rows
  assert.equal(vis.length, 2);
  const item15 = vis.find((i) => i.completionOrdinal === 15)!;
  const item12 = vis.find((i) => i.completionOrdinal === 12)!;
  assert.equal(item15.isAnswer, true);
  assert.equal(item12.isAnswer, true);

  // 1. In-flight guard: concurrent clicks send POST /actions ONCE and hide row mid-flight
  let releaseFirst!: () => void;
  let calls = 0;
  const postOnce = async (body: Record<string, unknown>) => {
    actionBodies.push(body);
    calls += 1;
    if (calls === 1) {
      await new Promise<void>((r) => { releaseFirst = r; });
    }
  };
  const p1 = executeDismissItem(item15, { postAction: postOnce, localStore: { dismiss: () => {} }, activityTracker: tracker });
  // Mid-flight: item15 is suppressed (no flash!), item12 stays visible
  const midVis = collectAttentionState({ sessions, decisionCards: [], activityTracker: tracker }).visible;
  assert.deepEqual(midVis.map((i) => i.completionOrdinal), [12]);
  // Concurrent second dismiss on item15 must NOT send another POST /actions
  const p2 = executeDismissItem(item15, { postAction: postOnce, localStore: { dismiss: () => {} }, activityTracker: tracker });
  assert.equal(calls, 1, "in-flight guard blocks duplicate answer dismissal");

  releaseFirst();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.deepEqual(actionBodies, [buildAnswerDismissBody("parent", 15)]);
  // Behind unread seq=1 (ord=12), read_through_seq must NOT advance to 2 yet!
  assert.deepEqual(readPosts, []);

  // Third click after 200 OK before SSE confirms must still NOT resend
  await executeDismissItem(item15, { postAction: postOnce, localStore: { dismiss: () => {} }, activityTracker: tracker });
  assert.equal(calls, 1, "done guard blocks post-200 resend before SSE clears answers[]");

  // 2. Non-409 failure (HTTP 503) on item12 releases suppression -> item12 stays visible & unread -> retry succeeds!
  let failOnce = true;
  const flakyPost = async (body: Record<string, unknown>) => {
    actionBodies.push(body);
    if (failOnce) {
      failOnce = false;
      throw Object.assign(new Error("HTTP 503 Service Unavailable"), { status: 503 });
    }
  };
  const rFail = await executeDismissItem(item12, { postAction: flakyPost, localStore: { dismiss: () => {} }, activityTracker: tracker });
  assert.equal(rFail.ok, false);
  assert.equal(rFail.via, "error");
  assert.deepEqual(readPosts, [], "failed answer dismissal must not advance /activity/read");
  assert.deepEqual(
    collectAttentionState({ sessions, decisionCards: [], activityTracker: tracker }).visible.map((i) => i.completionOrdinal),
    [12],
    "item12 reappears for retry after non-409 error",
  );

  // Retry succeeds -> sends answer dismiss, then advances /activity/read through seq=2!
  const rRetry = await executeDismissItem(item12, { postAction: flakyPost, localStore: { dismiss: () => {} }, activityTracker: tracker });
  assert.equal(rRetry.ok, true);
  assert.equal(rRetry.via, "daemon");
  assert.deepEqual(readPosts, [2], "once both seq=1 and seq=2 dismissed, prefix advances to 2");

  // 3. HTTP 409 stale-answer response is final (no reappear, no resend)
  const tracker409 = new ActivityReadTracker({
    markRead: async (seq) => ({ read_through_seq: seq, high_water_seq: 5 }),
  });
  const ansStale = makeRatedEntry({ completedOrdinal: 30, publishedOrdinal: 32, answer: true, messageId: "30" });
  const feStale = makeFeedCompletion(5, "parent", ansStale);
  tracker409.observeFeed(makeFeed([feStale], { incarnation: "inc-409", read_through_seq: 5, answers: [feStale] }));
  const staleSessions = new Map([["parent", makeIdleRow("parent", "Parent")]]);
  const staleItem = collectAttentionState({ sessions: staleSessions, decisionCards: [], activityTracker: tracker409 }).visible[0];
  assert.equal(staleItem.isAnswer, true);
  assert.equal(staleItem.answerOnly, true);

  let staleCalls = 0;
  const stale409 = async () => {
    staleCalls += 1;
    throw Object.assign(new Error("notification is no longer current"), { status: 409 });
  };
  const r409 = await executeDismissItem(staleItem, { postAction: stale409, localStore: { dismiss: () => {} }, activityTracker: tracker409 });
  assert.equal(r409.ok, true);
  assert.equal(r409.via, "daemon");
  assert.equal(staleCalls, 1);
  assert.equal(collectAttentionState({ sessions: staleSessions, decisionCards: [], activityTracker: tracker409 }).visible.length, 0);
  // Retrying must NOT resend
  await executeDismissItem(staleItem, { postAction: stale409, localStore: { dismiss: () => {} }, activityTracker: tracker409 });
  assert.equal(staleCalls, 1, "409 stale answer dismissal is final and never resent");

  tracker.stop();
  tracker409.stop();
});

// ---------------------------------------------------------------------------
// 5. Open answers[] after read/eviction & remote clearance in Web/TUI (A4)
// ---------------------------------------------------------------------------

test("A4: answers[] open after read/eviction are shown and remotely cleared answers disappear cleanly", async () => {
  // Mirrors TestActivityAnswerDismissalIsIndependentOfReadAndEviction (daemon_activity_feed_test.go:754-827)
  const readPosts: number[] = [];
  const actions: Record<string, unknown>[] = [];
  const tracker = new ActivityReadTracker({
    markRead: async (seq) => { readPosts.push(seq); return { read_through_seq: seq, high_water_seq: 10 }; },
  });

  const ans12 = makeRatedEntry({ completedOrdinal: 12, publishedOrdinal: 12, answer: true, messageId: "12" });
  const ans15 = makeRatedEntry({ completedOrdinal: 15, publishedOrdinal: 15, answer: true, messageId: "15" });
  const fe12 = makeFeedCompletion(1, "parent", ans12);
  const fe15 = makeFeedCompletion(2, "parent", ans15);

  // Case 1: Both read on daemon (read_through_seq=2), notification_card is null, entries evicted -> answers[] STILL holds ord=12!
  const sessions = new Map([["parent", makeIdleRow("parent", "Parent")]]);
  tracker.observeFeed(
    makeFeed(
      [{ seq: 3, kind: "decision", session_id: "other", created_at_ms: 3000, decision_id: "d1", headline: "Other" }],
      { incarnation: "inc-evict", revision: 1, read_through_seq: 2, high_water_seq: 3, answers: [fe12] },
    ),
  );
  const visAfterEvict = collectAttentionState({ sessions, decisionCards: [], activityTracker: tracker }).visible;
  assert.equal(visAfterEvict.length, 1);
  assert.equal(visAfterEvict[0].completionOrdinal, 12);
  assert.equal(visAfterEvict[0].isAnswer, true);
  assert.equal(visAfterEvict[0].answerOnly, true);
  assert.equal(resolveEffectiveAttention(sessions.get("parent"), { activityTracker: tracker }), "needs_input");

  // Dismissing the answers[]-only row sends POST /actions {answer:{completed_ordinal:12}} without posting /activity/read
  const res = await executeDismissItem(visAfterEvict[0], {
    postAction: async (b) => { actions.push(b); },
    localStore: { dismiss: () => {} },
    activityTracker: tracker,
  });
  assert.equal(res.ok, true);
  assert.equal(res.via, "daemon");
  assert.deepEqual(actions, [buildAnswerDismissBody("parent", 12)]);
  assert.deepEqual(readPosts, [], "answers[]-only dismissal must not send /activity/read");

  // Case 2: Remote dismissal in Web/TUI (Go wire shape: answer_dismissed:true on entries[] + `answers` omitted, read_through_seq=0)
  const trackerRemote = new ActivityReadTracker({
    markRead: async (seq) => { readPosts.push(seq); return { read_through_seq: seq, high_water_seq: 10 }; },
  });
  const s2 = makeRatedEntry({ completedOrdinal: 1, publishedOrdinal: 5, answer: false, importance: 3, messageId: "s2-1" });
  const feS2 = makeFeedCompletion(3, "s2", s2);
  const sessions2 = new Map([
    ["parent", makeCardRow("parent", "Parent", [ans15])],
    ["s2", makeCardRow("s2", "Sibling", [s2])],
  ]);
  trackerRemote.observeFeed(
    makeFeed([fe15, feS2], { incarnation: "inc-rem", revision: 1, read_through_seq: 0, answers: [fe15] }),
  );
  assert.equal(
    collectAttentionState({ sessions: sessions2, decisionCards: [], activityTracker: trackerRemote }).visible.length,
    2,
  );

  // Web/TUI dismisses ord=15: Go emits entries:[{...fe15, answer_dismissed:true}, feS2] and OMITS `answers` (omitempty)!
  trackerRemote.observeFeed(
    makeFeed([{ ...fe15, answer_dismissed: true }, feS2], { incarnation: "inc-rem", revision: 2, read_through_seq: 0 }),
  );
  await flushMicrotasks();
  const afterRemote = collectAttentionState({ sessions: sessions2, decisionCards: [], activityTracker: trackerRemote }).visible;
  assert.deepEqual(afterRemote.map((i) => i.sessionId), ["s2"], "remotely dismissed Answer disappears immediately");
  assert.deepEqual(readPosts, [], "remote Answer dismissal alone must NOT trigger /activity/read");

  // Now dismissing sibling s2 at seq=3 is NOT wedged by the remotely dismissed Answer at seq=2!
  await executeDismissItem(afterRemote[0], {
    postAction: async () => {},
    localStore: { dismiss: () => {} },
    activityTracker: trackerRemote,
  });
  assert.deepEqual(readPosts, [3], "remotely dismissed Answer steps over cleanly when later completion is dismissed");

  // Case 3: Remote dismissal via dropping from answers[] without answer_dismissed flag (defensive check)
  const trackerDrop = new ActivityReadTracker({ markRead: async (seq) => ({ read_through_seq: seq, high_water_seq: 5 }) });
  trackerDrop.observeFeed(makeFeed([fe15], { incarnation: "inc-drop", revision: 1, answers: [fe15] }));
  assert.equal(collectAttentionState({ sessions: sessions2, decisionCards: [], activityTracker: trackerDrop }).visible.some((i) => i.sessionId === "parent"), true);
  trackerDrop.observeFeed(makeFeed([fe15], { incarnation: "inc-drop", revision: 2, answers: [] }));
  assert.equal(collectAttentionState({ sessions: sessions2, decisionCards: [], activityTracker: trackerDrop }).visible.some((i) => i.sessionId === "parent"), false);

  tracker.stop();
  trackerRemote.stop();
  trackerDrop.stop();
});

// ---------------------------------------------------------------------------
// 6. Notification-message cache key with message_revision (A5)
// ---------------------------------------------------------------------------

test("A5: notification-message cache keys with message_revision while HTTP selector stays strict, and mj.ts wires it", () => {
  const entryRev10 = makeRatedEntry({
    completedOrdinal: 5,
    publishedOrdinal: 10,
    messageRevision: 10,
    answer: true,
    messageId: "agent:a",
  });
  const entryRev20 = makeRatedEntry({
    completedOrdinal: 5,
    publishedOrdinal: 10,
    messageRevision: 20,
    answer: true,
    messageId: "agent:a",
  });
  const entryV313: NotificationStackEntryWire = {
    completed_ordinal: 5,
    kind: "important",
    message: { found: "agent:a" },
  };

  const sel10 = selectNoticeMessageSelector(entryRev10)!;
  const sel20 = selectNoticeMessageSelector(entryRev20)!;
  const selV313 = selectNoticeMessageSelector(entryV313)!;
  // HTTP query selector MUST NOT include message_revision (Go ExtractQuery strict=true!)
  assert.deepEqual(sel10, { message_id: "agent:a" });
  assert.deepEqual(sel20, { message_id: "agent:a" });
  assert.deepEqual(selV313, { message_id: "agent:a" });
  assert.equal(selectNoticeMessageSelector({ completed_ordinal: 5, message: "locating" }), undefined);

  const keyRev10 = buildNoticeMessageCacheKey("s1", sel10, entryRev10.message_revision);
  const keyRev20 = buildNoticeMessageCacheKey("s1", sel20, entryRev20.message_revision);
  const keyV313 = buildNoticeMessageCacheKey("s1", selV313, entryV313.message_revision);
  assert.notEqual(keyRev10, keyRev20, "bumping message_revision must produce a fresh cache key");
  assert.equal(keyV313, "s1?message_id=agent%3Aa", "absent message_revision keeps exact v3.13.0 cache key");
  assert.equal(keyRev10, "s1?message_id=agent%3Aa#rev=10");
  assert.equal(keyRev20, "s1?message_id=agent%3Aa#rev=20");

  // NoticeFetchBackoff drops old rev backoff when message_revision advances on the same slot,
  // and keeps two distinct ordinals on the same session independent.
  const backoff = new NoticeFetchBackoff({ baseMs: 2_000, maxAttempts: 4 });
  backoff.syncSessionKey("s1:ord:5", keyRev10);
  backoff.recordMiss(keyRev10, 1_000);
  assert.equal(backoff.canAttempt(keyRev10, 1_500), false);
  backoff.syncSessionKey("s1:ord:5", keyRev20);
  assert.equal(backoff.canAttempt(keyRev20, 1_500), true, "new message_revision starts fresh immediately");
  backoff.recordMiss(keyRev20, 1_500);
  // Another ordinal on the same session must not clobber ord:5's backoff
  backoff.syncSessionKey("s1:ord:9", "s1?message_id=agent%3Ab#rev=30");
  assert.equal(backoff.canAttempt(keyRev20, 1_600), false);
  backoff.clearSession("s1");
  assert.equal(backoff.canAttempt(keyRev20, 1_600), true, "clearSession clears per-ordinal slots too");

  // Verify mj.ts wires buildNoticeMessageCacheKey and passes message_revision
  const mjSrc = readFileSync(join(HERE, "mj.ts"), "utf8");
  assert.match(mjSrc, /buildNoticeMessageCacheKey\(sessionId,\s*selector,\s*messageRevision\)/);
  assert.match(mjSrc, /fetchNoticeText\(r\.id,\s*selector,\s*target\.message_revision/);
});

// ---------------------------------------------------------------------------
// 7. v3.13.0-shaped feed (all new fields absent) unchanged (A6)
// ---------------------------------------------------------------------------

test("A6: v3.13.0-shaped feed (published_ordinal, message_revision, relevance, answers absent) behaves identically to v3.13.0", async () => {
  const rawV313Feed = {
    incarnation: "inc-v313",
    revision: 4,
    read_through_seq: 0,
    high_water_seq: 2,
    entries: [
      {
        seq: 1,
        kind: "completion",
        session_id: "s1",
        created_at_ms: 1_770_000_001_000,
        completion: { completed_ordinal: 1, completed_at_ms: 1_770_000_001_000, kind: "important", message: { found: "agent:1" } },
      },
      {
        seq: 2,
        kind: "completion",
        session_id: "s2",
        created_at_ms: 1_770_000_002_000,
        completion: { completed_ordinal: 2, completed_at_ms: 1_770_000_002_000, kind: "important", message: "none" },
      },
    ],
  };
  const parsed = parseActivityFeed(rawV313Feed)!;
  assert.equal("answers" in parsed, false, "parseActivityFeed omits answers key when absent on v3.13.0");
  assert.equal(parsed.entries[0].completion!.published_ordinal, undefined);
  assert.equal(parsed.entries[0].completion!.message_revision, undefined);
  assert.equal(parsed.entries[0].completion!.relevance, undefined);
  assert.equal(parsed.entries[0].answer_dismissed, undefined);

  // Absent optional fields are never treated as zero in comparisons
  assert.equal(completionReadOrdinal({ completed_ordinal: 0 }), 0);
  assert.equal(completionReadOrdinal({ completed_ordinal: 7 }), 7);
  assert.equal(completionBellKey("s1", { completed_ordinal: 7 }), "card:s1:ord:7");
  assert.equal(completionAlertKey("s1", { completed_ordinal: 7 }), "completion:s1:ord:7");

  // CompletionClassifier STILL fetches GET /sessions/{id} assessment on v3.13.0 (when relevance is absent),
  // and SKIPS fetching when relevance IS present.
  const fetched: string[] = [];
  const classifier = new CompletionClassifier({
    fetchSession: async (id): Promise<SessionDetailAssessmentWire> => {
      fetched.push(id);
      return { assessment: { status: "assessed", action: "await_input", reason: "user_input_required" } };
    },
  });
  const v313Row = makeCardRow("s1", "Legacy", [{ completed_ordinal: 1, completed_at_ms: 1000, kind: "important", message: { found: "agent:1" } }]);
  const ratedRow = makeCardRow("s-rated", "Rated", [makeRatedEntry({ completedOrdinal: 1, publishedOrdinal: 5, answer: false })]);
  classifier.observeRows([v313Row, ratedRow]);
  await flushMicrotasks();
  assert.deepEqual(fetched, ["s1"], "fetches assessment for v3.13.0 unrated completion, skips wire-rated completion");
  assert.equal(classifier.classify("s1", 1), "question");

  // Dismissal on v3.13.0 posts ONLY /activity/read and NEVER POST /actions {answer:...}
  const actions: Record<string, unknown>[] = [];
  const readPosts: number[] = [];
  const tracker = new ActivityReadTracker({
    markRead: async (seq) => { readPosts.push(seq); return { read_through_seq: seq, high_water_seq: 2 }; },
  });
  tracker.observeFeed(rawV313Feed);
  const sessions = new Map([["s1", v313Row]]);
  const items = collectAttentionState({
    sessions,
    decisionCards: [],
    classifyCompletion: (r, e) => classifier.classify(r.id, e.completed_ordinal),
    activityTracker: tracker,
  }).visible;
  assert.equal(items.length, 1);
  assert.equal(items[0].kind, "question");
  assert.equal(items[0].isAnswer, undefined);

  const res = await executeDismissItem(items[0], {
    postAction: async (b) => { actions.push(b); },
    localStore: { dismiss: () => {} },
    activityTracker: tracker,
  });
  assert.equal(res.via, "daemon");
  assert.deepEqual(actions, []);
  assert.deepEqual(readPosts, [1]);

  classifier.stop();
  tracker.stop();
});

// ---------------------------------------------------------------------------
// 8. MJ_PI_ROOT scope & muted sessions with Answers (A3, A4)
// ---------------------------------------------------------------------------

test("MJ_PI_ROOT scope and mute isolation for Answers and covered-prefix sync", async () => {
  const readPosts: number[] = [];
  const actions: Record<string, unknown>[] = [];
  const tracker = new ActivityReadTracker({
    markRead: async (seq) => { readPosts.push(seq); return { read_through_seq: seq, high_water_seq: 4 }; },
  });

  const otherAns = makeRatedEntry({ completedOrdinal: 10, publishedOrdinal: 12, answer: true, messageId: "other" });
  const rootAns = makeRatedEntry({ completedOrdinal: 20, publishedOrdinal: 22, answer: true, messageId: "root" });
  const childAns = makeRatedEntry({ completedOrdinal: 30, publishedOrdinal: 32, answer: true, messageId: "child" });
  const mutedAns = makeRatedEntry({ completedOrdinal: 40, publishedOrdinal: 42, answer: true, messageId: "muted" });

  const feOther = makeFeedCompletion(1, "other-root", otherAns);
  const feRoot = makeFeedCompletion(2, "my-root", rootAns);
  const feChild = makeFeedCompletion(3, "my-child", childAns);
  const feMuted = makeFeedCompletion(4, "my-muted", mutedAns);

  tracker.observeFeed(
    makeFeed([feOther, feRoot, feChild, feMuted], {
      incarnation: "inc-scope",
      answers: [feOther, feRoot, feChild, feMuted],
    }),
  );

  const sessions = new Map<string, AttentionSessionRow>([
    ["other-root", makeCardRow("other-root", "Other", [otherAns])],
    ["my-root", makeCardRow("my-root", "My Root", [rootAns])],
    ["my-child", makeIdleRow("my-child", "Child", { subagent_parent_id: "my-root", notifications_ignored: false })],
    ["my-muted", makeIdleRow("my-muted", "Muted", { subagent_parent_id: "my-root", notifications_ignored: true })],
  ]);

  const scoped = collectAttentionState({
    sessions,
    decisionCards: [],
    rootSessionId: "my-root",
    activityTracker: tracker,
  }).visible;
  assert.deepEqual(
    scoped.map((i) => i.sessionId).sort(),
    ["my-child", "my-root"],
    "MJ_PI_ROOT shows root + unmuted descendant Answers, excludes other-root and muted child",
  );
  assert.equal(buildAlertKey(sessions.get("my-muted")!, { activityTracker: tracker }), null);

  // Scoped dismiss-all dismisses my-root & my-child Answers via POST /actions,
  // but MUST NOT post /activity/read past other-root's unread Answer at seq=1!
  const outcome = await executeDismissAll(scoped, {
    postAction: async (b) => { actions.push(b); },
    localStore: { dismiss: () => {} },
    activityTracker: tracker,
  });
  assert.equal(outcome.cleared, 2);
  assert.equal(outcome.failed, 0);
  assert.equal(actions.length, 2);
  assert.deepEqual(readPosts, [], "scoped dismiss-all must NEVER collateral-clear other-root at seq=1");
  assert.equal(tracker.isCompletionReadOnDaemon("other-root", 10), false);

  tracker.stop();
});

// ---------------------------------------------------------------------------
// 9. Unknown activity kind & unknown fields (A7)
// ---------------------------------------------------------------------------

test("A7: unknown activity kind and unknown fields never crash, never block prefix forever, and never advance prefix alone", async () => {
  const readPosts: number[] = [];
  const tracker = new ActivityReadTracker({
    markRead: async (seq) => { readPosts.push(seq); return { read_through_seq: seq, high_water_seq: 5 }; },
  });

  const rawFeedWithUnknowns = {
    incarnation: "inc-a7",
    revision: 1,
    read_through_seq: 0,
    high_water_seq: 5,
    future_top_level_field: { nested: [1, 2, 3] },
    entries: [
      {
        seq: 1,
        kind: "future_telemetry_event",
        session_id: "s0",
        created_at_ms: 1_000,
        arbitrary_payload: { flags: ["a", "b"] },
      },
      {
        seq: 2,
        kind: "completion",
        session_id: "s1",
        created_at_ms: 2_000,
        unknown_entry_field: true,
        completion: {
          completed_ordinal: 1,
          completed_at_ms: 2_000,
          kind: "important",
          message: { found: "agent:1" },
          future_completion_field: "ignored",
        },
      },
      {
        seq: 3,
        kind: "future_trailing_event",
        session_id: "s0",
        created_at_ms: 3_000,
      },
    ],
  };

  const parsed = parseActivityFeed(rawFeedWithUnknowns);
  assert.ok(parsed);
  assert.equal(parsed.entries.length, 3);
  assert.equal(parsed.entries[0].kind, "future_telemetry_event");

  tracker.observeFeed(rawFeedWithUnknowns);
  // Before dismissing s1: unknown kind at seq=1 must NOT advance prefix alone!
  assert.equal(tracker.computePrefixTargetSeq(), 0);
  assert.equal((await tracker.syncRead({ userTriggered: true })).synced, false);
  assert.deepEqual(readPosts, []);

  // After dismissing s1 at seq=2: unknown kind at seq=1 is stepped over -> advances strictly to seq=2 (NOT trailing seq=3)!
  tracker.markCompletionDismissed("s1", 1, 2);
  assert.equal(tracker.computePrefixTargetSeq(), 2);
  const res = await tracker.syncRead({ userTriggered: true });
  assert.equal(res.synced, true);
  assert.deepEqual(readPosts, [2], "steps over leading unknown kind, never advances past last dismissed completion into trailing unknown kind");

  tracker.stop();
});

// ---------------------------------------------------------------------------
// 10. Real Go wire order (activity_feed before decision_cards_*) with Answers
//     and executeDismissAll / incarnation reset
// ---------------------------------------------------------------------------

test("Go wire order (activity_feed before decision_cards_*) with open Decision Card blocking Answer read sync, plus executeDismissAll and incarnation reset", async () => {
  const sessions = new Map<string, AttentionSessionRow>();
  const decisionCards = new DecisionCardStore();
  const readPosts: number[] = [];
  const actions: Record<string, unknown>[] = [];

  const rt = createV313AttentionRuntime({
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
      if (method === "POST" && path === "/actions") {
        actions.push(body as Record<string, unknown>);
        return undefined as T;
      }
      return undefined as T;
    },
    onFireAlert: () => {},
    onReconcileAndRefresh: () => {},
    onRefreshStatus: () => {},
  });

  const ans = makeRatedEntry({ completedOrdinal: 100, publishedOrdinal: 120, messageRevision: 120, answer: true, messageId: "agent:ans" });
  const feAns = makeFeedCompletion(2, "s1", ans);
  sessions.set("s0", makeIdleRow("s0", "Decider", { attention: "needs_input" }));
  sessions.set("s1", makeCardRow("s1", "Answerer", [ans]));

  // Snapshot arrives BEFORE decision_cards_reset..synced (real Go SSE wire order)
  rt.applySnapshotActivity(
    makeFeed(
      [
        { seq: 1, kind: "decision", session_id: "s0", created_at_ms: 1_000, decision_id: "dec-1", headline: "Ship?" },
        feAns,
        { seq: 3, kind: "work_complete", session_id: "s1", created_at_ms: 3_000, episode_id: "ep-s1" },
      ],
      { incarnation: "inc-wire-1", revision: 1, answers: [feAns] },
    ),
  );
  rt.onSnapshotSessions();
  decisionCards.applyFrame({ kind: "decision_cards_reset" });
  decisionCards.applyFrame({
    kind: "decision_card",
    card: { decision_id: "dec-1", session_id: "s0", status: "open", created_at_ms: 1_000, headline: "Ship?" },
  });
  decisionCards.applyFrame({ kind: "decision_cards_synced" });
  rt.onDecisionCardsCommitted();

  // Dismiss Answer on s1 via dismissSessionRow -> sends BOTH answer dismissal AND companion work_complete dismissal;
  // /activity/read stays blocked behind open dec-1 at seq=1!
  const msg = await rt.dismissSessionRow(sessions.get("s1")!, { failureTarget: null, hasOpenForm: false });
  assert.match(msg, /earlier unread activity still open/);
  assert.deepEqual(actions, [
    buildAnswerDismissBody("s1", 100),
    buildWorkCompleteDismissBody("s1", "ep-s1"),
  ]);
  assert.deepEqual(readPosts, []);

  // dec-1 closes via delta(decision_cards_changed:true) -> batch -> removed -> synced -> unlocks seq=2!
  rt.markDecisionCardsPending();
  decisionCards.applyFrame({ kind: "decision_cards_batch" });
  decisionCards.applyFrame({ kind: "decision_card_removed", decision_id: "dec-1" });
  decisionCards.applyFrame({ kind: "decision_cards_synced" });
  rt.onDecisionCardsCommitted();
  await flushMicrotasks();
  assert.deepEqual(readPosts, [2]);

  // Daemon restart (new incarnation) clears dismissedSeqs & answer dismissal suppression cleanly
  rt.applySnapshotActivity(
    makeFeed([makeFeedCompletion(2, "s1", ans)], { incarnation: "inc-wire-2", revision: 1, answers: [makeFeedCompletion(2, "s1", ans)] }),
  );
  assert.equal(rt.activityTracker.isCompletionLocallyHidden("s1", 100), false);
  assert.equal(rt.activityTracker.isAnswerSuppressed("s1", 100), false);

  rt.stop();
});

test("A1/A3 edge case: pre-feed dismissal of non-answer update never swallows a promoted Answer arriving at its first feed seq", async () => {
  const readPosts: number[] = [];
  const tracker = new ActivityReadTracker({
    markRead: async (seq) => { readPosts.push(seq); return { read_through_seq: seq, high_water_seq: seq }; },
  });
  tracker.observeFeed(makeFeed([], { incarnation: "inc-prefeed", revision: 1 }));

  // User dismissed an ordinary update (ord=100, pub=105, answer=false) before activity_feed captured it.
  const preFeedUpdate = makeRatedEntry({ completedOrdinal: 100, publishedOrdinal: 105, answer: false, messageId: "agent:m" });
  tracker.markCompletionDismissed("S", 100, undefined, preFeedUpdate);
  assert.equal(tracker.isCompletionLocallyHidden("S", 100), true);

  // Feed arrives with that message ALREADY promoted to an Answer (ord=100, pub=120, answer=true) at seq=15.
  const promoted = makeRatedEntry({ completedOrdinal: 100, publishedOrdinal: 120, answer: true, messageId: "agent:m" });
  const fePromoted = makeFeedCompletion(15, "S", promoted);
  tracker.observeFeed(makeFeed([fePromoted], { incarnation: "inc-prefeed", revision: 2, answers: [fePromoted] }));
  await flushMicrotasks();

  assert.equal(tracker.isCompletionLocallyHidden("S", 100), false, "promoted Answer must not be swallowed by pre-feed non-answer dismissal");
  assert.equal(tracker.computePrefixTargetSeq(), 0);
  assert.deepEqual(readPosts, []);

  tracker.stop();
});
