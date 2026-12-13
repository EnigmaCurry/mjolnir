// node --test contrib/pi-mj/elicitation.test.ts (node 23.6 or later: it runs TypeScript itself)
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildOptionLabels,
  createAutoAskTracker,
  createThreadOverlayGate,
  formatFailureSummary,
  formatNoticeGist,
  formatOptionPreviews,
  isAlreadyResolvedError,
  isElicitationOpenInRow,
  pendingFormsInRow,
  runGuardedElicitation,
  sanitizeTerminalLine,
  sanitizeTerminalText,
  submitElicitationIfOpen,
  watchOpenElicitation,
  type ElicitationAnswer,
  type ElicitationClient,
  type ElicitationRow,
  type ElicitationSummary,
  type ElicitationWatch,
} from "./elicitation.ts";

class FakeHttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A fake blocking dialog that resolves to `undefined` when aborted, or to a manual answer. */
function makeDialog() {
  let resolveDialog!: (value: Record<string, string> | "decline" | "closed" | undefined) => void;
  let readyResolve!: () => void;
  let started = false;
  let aborted = false;
  const ready = new Promise<void>((resolveReady) => {
    readyResolve = resolveReady;
  });

  const fill = (signal: AbortSignal) => {
    started = true;
    readyResolve();
    if (signal.aborted) {
      aborted = true;
      return Promise.resolve("closed" as const);
    }
    return new Promise<Record<string, string> | "decline" | "closed" | undefined>((resolve) => {
      resolveDialog = resolve;
      signal.addEventListener(
        "abort",
        () => {
          aborted = true;
          resolve("closed");
        },
        { once: true },
      );
    });
  };

  return {
    fill,
    ready,
    get started() {
      return started;
    },
    get aborted() {
      return aborted;
    },
    resolve: (v: Record<string, string> | "decline" | undefined) => resolveDialog(v),
  };
}

test("isElicitationOpenInRow reads full rows, summary rows, and missing rows", () => {
  assert.equal(isElicitationOpenInRow(undefined, "q1"), false);
  assert.equal(isElicitationOpenInRow({ id: "s1" }, "q1"), false);
  assert.equal(isElicitationOpenInRow({ id: "s1", pending_elicitations: [] }, "q1"), false);
  assert.equal(isElicitationOpenInRow({ id: "s1", pending_elicitations: [{ id: "q2" }] }, "q1"), false);
  assert.equal(isElicitationOpenInRow({ id: "s1", pending_elicitations: [{ id: "q1" }] }, "q1"), true);
  assert.equal(isElicitationOpenInRow({ id: "s1", detail: false, pending_elicitation_ids: ["q1"] }, "q1"), true);
  assert.equal(isElicitationOpenInRow({ id: "s1", detail: false, pending_elicitation_ids: [] }, "q1"), false);
  assert.equal(isElicitationOpenInRow({ id: "s1", detail: false }, "q1"), false);
});

test("isAlreadyResolvedError matches 404, 409, and 410 only", () => {
  assert.equal(isAlreadyResolvedError(new FakeHttpError(404, "unknown elicitation")), true);
  assert.equal(isAlreadyResolvedError(new FakeHttpError(409, "session not live")), true);
  assert.equal(isAlreadyResolvedError(new FakeHttpError(410, "gone")), true);
  assert.equal(isAlreadyResolvedError(new FakeHttpError(400, "bad request")), false);
  assert.equal(isAlreadyResolvedError(new FakeHttpError(500, "server error")), false);
  assert.equal(isAlreadyResolvedError(new FakeHttpError(503, "unavailable")), false);
  assert.equal(isAlreadyResolvedError(new Error("network")), false);
  assert.equal(isAlreadyResolvedError(null), false);
});

test("SSE delta clearing pending_elicitations closes the open form immediately without polling or POSTing", async () => {
  let row: ElicitationRow | undefined = { id: "s1", pending_elicitations: [{ id: "q1" }] };
  let listCalls = 0;
  const posts: ElicitationAnswer[] = [];
  const client: ElicitationClient = {
    async list() {
      listCalls++;
      return [];
    },
    async respond(_s, _r, body) {
      posts.push(body);
    },
  };

  let watch: ElicitationWatch | undefined;
  const dialog = makeDialog();
  const pending = runGuardedElicitation({
    client,
    sessionId: "s1",
    requestId: "q1",
    getRow: () => row,
    isFeedLive: () => true,
    onWatch: (w) => {
      watch = w;
    },
    fill: dialog.fill,
    pollMs: 15,
  });

  await dialog.ready;
  // Another request on the same session would not close q1; here we add q2 then remove only q2.
  row = { id: "s1", pending_elicitations: [{ id: "q1" }, { id: "q2" }] };
  watch!.sync();
  assert.equal(dialog.aborted, false);
  row = { id: "s1", pending_elicitations: [{ id: "q1" }] };
  watch!.sync();
  assert.equal(dialog.aborted, false);

  // Now q1 is answered elsewhere: daemon omits pending_elicitations (empty vec).
  row = { id: "s1" };
  watch!.sync();

  const outcome = await pending;
  assert.deepEqual(outcome, { kind: "answered_elsewhere" });
  assert.equal(dialog.aborted, true);
  assert.equal(listCalls, 0);
  assert.equal(posts.length, 0);
  assert.equal(watch, undefined);
});

test("SSE delta showing stopped session (summary row) or destroyed session closes the form without POSTing", async () => {
  for (const nextRow of [{ id: "s1", detail: false, pending_elicitation_ids: [] }, undefined] as (
    | ElicitationRow
    | undefined
  )[]) {
    let row: ElicitationRow | undefined = { id: "s1", pending_elicitations: [{ id: "q1" }] };
    const posts: ElicitationAnswer[] = [];
    const client: ElicitationClient = {
      async list() {
        return [];
      },
      async respond(_s, _r, body) {
        posts.push(body);
      },
    };
    let watch: ElicitationWatch | undefined;
    const dialog = makeDialog();
    const pending = runGuardedElicitation({
      client,
      sessionId: "s1",
      requestId: "q1",
      getRow: () => row,
      isFeedLive: () => true,
      onWatch: (w) => {
        watch = w;
      },
      fill: dialog.fill,
      pollMs: 15,
    });

    await dialog.ready;
    row = nextRow;
    watch!.sync();

    const outcome = await pending;
    assert.deepEqual(outcome, { kind: "answered_elsewhere" });
    assert.equal(dialog.aborted, true);
    assert.equal(posts.length, 0);
  }
});

test("fallback poll closes the form when SSE is down, tolerates transient errors, and stops polling after close", async () => {
  const row: ElicitationRow = { id: "s1", pending_elicitations: [{ id: "q1" }] };
  let polls = 0;
  let open: ElicitationSummary[] = [{ id: "q1" }];
  const posts: ElicitationAnswer[] = [];
  const client: ElicitationClient = {
    async list() {
      polls++;
      if (polls === 1) return open;
      if (polls === 2) throw new FakeHttpError(503, "daemon busy");
      return [];
    },
    async respond(_s, _r, body) {
      posts.push(body);
    },
  };

  const dialog = makeDialog();
  const outcome = await runGuardedElicitation({
    client,
    sessionId: "s1",
    requestId: "q1",
    getRow: () => row,
    isFeedLive: () => false,
    fill: dialog.fill,
    pollMs: 10,
  });

  assert.deepEqual(outcome, { kind: "answered_elsewhere" });
  assert.equal(dialog.aborted, true);
  assert.equal(polls, 3);
  assert.equal(posts.length, 0);

  // Confirm the poll timer stopped and does not fire again.
  const pollsAtClose = polls;
  await wait(40);
  assert.equal(polls, pollsAtClose);
});

test("fallback poll treats 404/409/410 from GET as closed elsewhere", async () => {
  const dialog = makeDialog();
  const client: ElicitationClient = {
    async list() {
      throw new FakeHttpError(404, "unknown session");
    },
    async respond() {
      assert.fail("respond must not be called");
    },
  };

  const outcome = await runGuardedElicitation({
    client,
    sessionId: "s1",
    requestId: "q1",
    getRow: () => undefined,
    isFeedLive: () => false,
    fill: dialog.fill,
    pollMs: 10,
  });

  assert.deepEqual(outcome, { kind: "answered_elsewhere" });
  assert.equal(dialog.aborted, true);
});

test("an older SSE frame before seenInFeed does not falsely close a new form; once SSE sees it, polling disarms", async () => {
  let row: ElicitationRow | undefined = { id: "s1" }; // SSE has not observed q1 yet
  let polls = 0;
  const watch = watchOpenElicitation({
    sessionId: "s1",
    requestId: "q1",
    getRow: () => row,
    isFeedLive: () => true,
    list: async () => {
      polls++;
      return [{ id: "q1" }];
    },
    pollMs: 25,
  });

  try {
    // An older in-flight delta without q1 must not prematurely abort.
    watch.sync();
    assert.equal(watch.signal.aborted, false);

    // SSE catches up and observes q1 -> fallback poll disarms.
    row = { id: "s1", pending_elicitations: [{ id: "q1" }] };
    watch.sync();
    const pollsAfterSeen = polls;
    await wait(60);
    assert.equal(polls, pollsAfterSeen);
    assert.equal(watch.signal.aborted, false);

    // Now a subsequent SSE delta removes q1 -> closes immediately.
    row = { id: "s1" };
    watch.sync();
    assert.equal(watch.signal.aborted, true);
    assert.equal(watch.closedElsewhere, true);
  } finally {
    watch.stop();
  }
});

test("SSE disconnecting mid-form arms the fallback poll and closes once resolved", async () => {
  const row: ElicitationRow = { id: "s1", pending_elicitations: [{ id: "q1" }] };
  let feedLive = true;
  let polls = 0;
  let watch: ElicitationWatch | undefined;
  const dialog = makeDialog();

  const pending = runGuardedElicitation({
    client: {
      async list() {
        polls++;
        return [];
      },
      async respond() {
        assert.fail("respond must not be called");
      },
    },
    sessionId: "s1",
    requestId: "q1",
    getRow: () => row,
    isFeedLive: () => feedLive,
    onWatch: (w) => {
      watch = w;
    },
    fill: dialog.fill,
    pollMs: 10,
  });

  await dialog.ready;
  await wait(30);
  assert.equal(polls, 0, "no polls while SSE is live and synced");

  // SSE drops while form is open -> fallback poll kicks in and closes it.
  feedLive = false;
  watch!.sync();

  const outcome = await pending;
  assert.deepEqual(outcome, { kind: "answered_elsewhere" });
  assert.equal(polls, 1);
});

test("Esc or submit on an already-closed request sends NO POST and returns already_resolved", async () => {
  for (const userAction of [undefined, { choice: "a" }] as const) {
    const row: ElicitationRow = { id: "s1", pending_elicitations: [{ id: "q1" }] };
    let listCalls = 0;
    const posts: ElicitationAnswer[] = [];
    const client: ElicitationClient = {
      async list() {
        listCalls++;
        return []; // already resolved before SSE delta arrived
      },
      async respond(_s, _r, body) {
        posts.push(body);
      },
    };

    const dialog = makeDialog();
    const pending = runGuardedElicitation({
      client,
      sessionId: "s1",
      requestId: "q1",
      getRow: () => row,
      isFeedLive: () => true,
      fill: dialog.fill,
      pollMs: 100,
    });

    await dialog.ready;
    dialog.resolve(userAction);

    const outcome = await pending;
    assert.deepEqual(outcome, { kind: "already_resolved" });
    assert.equal(listCalls, 1, "checked daemon before POSTing");
    assert.equal(posts.length, 0, "never POSTed to a closed request");
  }
});

test("POST racing with external resolution treats 404, 409, and 410 quietly as already_resolved", async () => {
  for (const status of [404, 409, 410]) {
    const client: ElicitationClient = {
      async list() {
        return [{ id: "q1" }];
      },
      async respond() {
        throw new FakeHttpError(status, `HTTP ${status}`);
      },
    };

    const outcome = await submitElicitationIfOpen(client, "s1", "q1", { action: "decline" });
    assert.deepEqual(outcome, { kind: "already_resolved" });
  }
});

test("pre-check GET returning 404/409/410 skips POST and returns already_resolved", async () => {
  for (const status of [404, 409, 410]) {
    let posted = false;
    const client: ElicitationClient = {
      async list() {
        throw new FakeHttpError(status, `HTTP ${status}`);
      },
      async respond() {
        posted = true;
      },
    };

    const outcome = await submitElicitationIfOpen(client, "s1", "q1", { action: "decline" });
    assert.deepEqual(outcome, { kind: "already_resolved" });
    assert.equal(posted, false);
  }
});

test("Esc and submit on a still-open request POST decline or accept as before", async () => {
  const row: ElicitationRow = { id: "s1", pending_elicitations: [{ id: "q1" }] };

  const declinePosts: ElicitationAnswer[] = [];
  const escDialog = makeDialog();
  const escPending = runGuardedElicitation({
    client: {
      async list() {
        return [{ id: "q1" }];
      },
      async respond(_s, _r, body) {
        declinePosts.push(body);
      },
    },
    sessionId: "s1",
    requestId: "q1",
    getRow: () => row,
    isFeedLive: () => true,
    fill: escDialog.fill,
  });
  await escDialog.ready;
  escDialog.resolve(undefined);
  assert.deepEqual(await escPending, { kind: "declined" });
  assert.deepEqual(declinePosts, [{ action: "decline" }]);

  const acceptPosts: ElicitationAnswer[] = [];
  const acceptDialog = makeDialog();
  const acceptPending = runGuardedElicitation({
    client: {
      async list() {
        return [{ id: "q1" }];
      },
      async respond(_s, _r, body) {
        acceptPosts.push(body);
      },
    },
    sessionId: "s1",
    requestId: "q1",
    getRow: () => row,
    isFeedLive: () => true,
    fill: acceptDialog.fill,
  });
  await acceptDialog.ready;
  acceptDialog.resolve({ color: "blue" });
  assert.deepEqual(await acceptPending, { kind: "answered" });
  assert.deepEqual(acceptPosts, [{ action: "accept", content: { color: "blue" } }]);
});

test("non-gone POST errors (e.g. 400 or 500) are still surfaced to the caller", async () => {
  for (const status of [400, 500]) {
    const client: ElicitationClient = {
      async list() {
        return [{ id: "q1" }];
      },
      async respond() {
        throw new FakeHttpError(status, `HTTP ${status}`);
      },
    };
    await assert.rejects(
      () => submitElicitationIfOpen(client, "s1", "q1", { action: "accept", content: { a: "b" } }),
      (err: unknown) => err instanceof FakeHttpError && err.status === status,
    );
  }
});

test("ThreadOverlayGate waits for mount before auto-asking (startup / returning from F1 map) and hides the overlay while answering", async () => {
  const events: string[] = [];
  const scheduled: (() => void)[] = [];
  let hidden = false;
  let focused = 0;

  const gate = createThreadOverlayGate({
    onRestore: () => events.push("restore"),
    onReadyToAsk: () => events.push("ready"),
    schedule: (fn) => scheduled.push(fn),
  });

  // Before showThread mounts its overlay handle, auto-ask must wait so the
  // fullscreen overlay cannot mount on top of ctx.ui.select().
  assert.equal(gate.isMounted, false);
  assert.equal(gate.canAutoAsk(true), false);
  assert.equal(gate.canAutoAsk(false), true);

  const handle = {
    setHidden(v: boolean) {
      hidden = v;
      events.push(v ? "hide" : "show");
    },
    focus() {
      focused++;
      events.push("focus");
    },
  };

  gate.mount(handle);
  assert.equal(gate.isMounted, true);
  assert.equal(gate.canAutoAsk(true), true);
  assert.equal(scheduled.length, 1);

  // Scheduled onReadyToAsk opens the pending question under aside().
  scheduled.shift()!();
  assert.deepEqual(events, ["ready"]);

  await gate.aside(async () => {
    assert.equal(hidden, true, "overlay is hidden before dialog renders");
    assert.equal(gate.isAside, true);
    assert.equal(gate.canAutoAsk(true), false);
  });

  assert.equal(hidden, false, "overlay is restored after dialog closes");
  assert.equal(focused, 1);
  assert.equal(gate.isAside, false);
  assert.equal(gate.canAutoAsk(true), true);
  assert.deepEqual(events, ["ready", "hide", "show", "focus", "restore"]);
  // Closing aside also schedules onReadyToAsk so a queued question can open.
  assert.equal(scheduled.length, 1);
});

test("ThreadOverlayGate hides a thread overlay that mounts mid-aside and wakes pending questions when another aside closes", async () => {
  const events: string[] = [];
  const scheduled: (() => void)[] = [];
  const gate = createThreadOverlayGate({
    onRestore: () => events.push("restore"),
    onReadyToAsk: () => events.push("ready"),
    schedule: (fn) => scheduled.push(fn),
  });

  let releaseOuter!: () => void;
  const outer = gate.aside(
    () =>
      new Promise<void>((resolve) => {
        releaseOuter = resolve;
      }),
  );

  assert.equal(gate.isAside, true);
  let hidden = false;
  const handle = {
    setHidden(v: boolean) {
      hidden = v;
      events.push(v ? "hide" : "show");
    },
    focus() {
      events.push("focus");
    },
  };

  // Overlay mounts while an aside modal is already open -> immediately hidden.
  gate.mount(handle);
  assert.equal(hidden, true);
  assert.equal(scheduled.length, 0, "must not auto-ask while aside is active");

  // Nested aside (e.g. confirm inside F2/F3) must not restore early.
  await gate.aside(async () => {
    assert.equal(hidden, true);
  });
  assert.equal(hidden, true);
  assert.equal(gate.isAside, true);

  // Outer aside (F2/F3/copy-pick) finishes -> overlay restores and triggers onReadyToAsk.
  releaseOuter();
  await outer;
  assert.equal(hidden, false);
  assert.equal(gate.isAside, false);
  assert.equal(scheduled.length, 1);
  scheduled.shift()!();
  assert.deepEqual(events, ["hide", "show", "focus", "restore", "ready"]);

  // Stale unmount of an old handle does not clobber a newer handle.
  const newer = { setHidden() {} };
  gate.mount(newer);
  gate.unmount(handle);
  assert.equal(gate.isMounted, true);
  gate.unmount(newer);
  assert.equal(gate.isMounted, false);
});

test("ThreadOverlayGate aside({ hideOverlay: false }) keeps mounted overlay visible while blocking concurrent auto-ask", async () => {
  const events: string[] = [];
  const scheduled: (() => void)[] = [];
  let hidden = false;
  const gate = createThreadOverlayGate({
    onRestore: () => events.push("restore"),
    onReadyToAsk: () => events.push("ready"),
    schedule: (fn) => scheduled.push(fn),
  });

  gate.mount({
    setHidden(v) {
      hidden = v;
      events.push(v ? "hide" : "show");
    },
    focus() {
      events.push("focus");
    },
  });
  scheduled.shift()!(); // initial ready
  assert.deepEqual(events, ["ready"]);

  await gate.aside(
    async () => {
      assert.equal(hidden, false, "overlay stays visible for docked dialog");
      assert.equal(gate.isAside, true, "modal exclusivity still active");
      assert.equal(gate.isHidden, false);
      assert.equal(gate.canAutoAsk(true), false, "concurrent auto-ask blocked");

      // Nested full-screen aside (hideOverlay: true) still hides & restores cleanly.
      await gate.aside(async () => {
        assert.equal(hidden, true);
        assert.equal(gate.isHidden, true);
      });
      assert.equal(hidden, false);
      assert.equal(gate.isHidden, false);
      assert.equal(gate.isAside, true, "outer docked scope still holds modal gate");
      assert.equal(scheduled.length, 0, "onReadyToAsk waits for outermost scope");
    },
    { hideOverlay: false },
  );

  assert.equal(hidden, false);
  assert.equal(gate.isAside, false);
  assert.equal(gate.isHidden, false);
  assert.equal(gate.canAutoAsk(true), true);
  assert.equal(scheduled.length, 1);
  scheduled.shift()!();
  assert.deepEqual(events, ["ready", "hide", "show", "focus", "restore", "ready"]);
});

test("ThreadOverlayGate aside({ hideOverlay: false }) started while unmounted still hides an overlay that mounts mid-dialog", async () => {
  const gate = createThreadOverlayGate({ schedule: (fn) => fn() });
  let hidden = false;
  let release!: () => void;
  const pending = gate.aside(
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    { hideOverlay: false },
  );

  assert.equal(gate.isAside, true);
  assert.equal(gate.isHidden, true, "unmounted start protects native pi dialog from late mount");
  gate.mount({
    setHidden(v) {
      hidden = v;
    },
  });
  assert.equal(hidden, true);

  release();
  await pending;
  assert.equal(hidden, false);
  assert.equal(gate.isAside, false);
  assert.equal(gate.isHidden, false);
});

test("pendingFormsInRow finds elicitations with or without notification_card and respects sub-agent ownership", () => {
  assert.deepEqual(pendingFormsInRow(undefined), []);

  // Full row with notification_card omitted (muted or masked by failure):
  assert.deepEqual(
    pendingFormsInRow({
      id: "s1",
      notification_card: null,
      pending_elicitations: [
        { id: "q1", message: "First?" },
        { id: "q2", message: "Second?" },
      ],
    }),
    [
      { requestId: "q1", holder: "s1", message: "First?" },
      { requestId: "q2", holder: "s1", message: "Second?" },
    ],
  );

  // Summary row with notification_card omitted:
  assert.deepEqual(
    pendingFormsInRow({
      id: "s1",
      detail: false,
      notification_card: null,
      pending_elicitation_ids: ["q1"],
    }),
    [{ requestId: "q1", holder: "s1" }],
  );

  // Delegated form via notification_card.holder + own pending form, deduplicated:
  assert.deepEqual(
    pendingFormsInRow({
      id: "parent",
      notification_card: {
        holder: "child",
        form: { request_id: "q-child", message: "Allow?" },
      },
      pending_elicitations: [{ id: "q-child", message: "Allow?" }, { id: "q-own", message: "Own?" }],
    }),
    [
      { requestId: "q-child", holder: "child", message: "Allow?" },
      { requestId: "q-own", holder: "parent", message: "Own?" },
    ],
  );

  // Managed sub-agent: ordinary pending_elicitations belong to its parent agent,
  // not to auto-pop in pi unless explicitly published in notification_card.form.
  assert.deepEqual(
    pendingFormsInRow({
      id: "child",
      subagent_parent_id: "parent",
      notification_card: null,
      pending_elicitations: [{ id: "q-for-parent", message: "Ask parent" }],
    }),
    [],
  );
  assert.deepEqual(
    pendingFormsInRow({
      id: "child",
      subagent_parent_id: "parent",
      notification_card: { holder: "child", form: { request_id: "q-perm", message: "Permission?" } },
      pending_elicitations: [{ id: "q-perm", message: "Permission?" }],
    }),
    [{ requestId: "q-perm", holder: "child", message: "Permission?" }],
  );
});

test("AutoAskTracker retries after transient fetch errors and advances across multiple questions in a row", () => {
  const tracker = createAutoAskTracker();
  const q1 = { requestId: "q1", holder: "s1" };
  const q2 = { requestId: "q2", holder: "s1" };

  // First pick selects q1.
  assert.deepEqual(tracker.pickNext([q1], 1000), q1);

  // Transient GET error defers q1 without permanently suppressing it.
  tracker.markRetryAfter("q1", 3000);
  assert.equal(tracker.hasAsked("q1"), false);
  assert.equal(tracker.pickNext([q1], 1500), undefined);
  assert.equal(tracker.nextRetryAt([q1], 1500), 3000);

  // Once cooldown elapses, q1 is retried automatically.
  assert.deepEqual(tracker.pickNext([q1], 3000), q1);
  assert.equal(tracker.nextRetryAt([q1], 3000), undefined);

  // Once actually presented, q1 is marked asked and q2 is picked next.
  tracker.markAsked("q1");
  assert.equal(tracker.hasAsked("q1"), true);
  assert.equal(tracker.pickNext([q1], 5000), undefined);
  assert.deepEqual(tracker.pickNext([q1, q2], 5000), q2);

  // Unmarking q1 (e.g. thread view closed locally before user answered) allows re-offering it.
  tracker.unmarkAsked("q1");
  assert.equal(tracker.hasAsked("q1"), false);
  assert.deepEqual(tracker.pickNext([q1, q2], 5000), q1);
});

test("runGuardedElicitation returns interrupted with zero GET/POST calls when thread closes locally", async () => {
  let listCalls = 0;
  let respondCalls = 0;
  const outcome = await runGuardedElicitation({
    client: {
      async list() {
        listCalls++;
        return [{ id: "q1" }];
      },
      async respond() {
        respondCalls++;
      },
    },
    sessionId: "s1",
    requestId: "q1",
    getRow: () => ({ id: "s1", pending_elicitations: [{ id: "q1" }] }),
    isFeedLive: () => true,
    fill: async () => "interrupted",
  });
  assert.deepEqual(outcome, { kind: "interrupted" });
  assert.equal(listCalls, 0);
  assert.equal(respondCalls, 0);
});

test("buildOptionLabels normalizes multiline text and avoids collisions with duplicates or reserved choices", () => {
  const reserved = ["Type your own answer…", "(leave it unanswered)", "Decline to answer"];
  const labels = buildOptionLabels(
    [
      { value: "v1", title: "Native\n+ framed", description: "Line 1\n  Line 2" },
      { value: "v2", title: "Same", description: "Desc" },
      { value: "v3", title: "Same", description: "Desc" },
      { value: "v4", title: "Decline to answer" },
    ],
    reserved,
  );
  assert.deepEqual(labels, [
    "Native + framed: Line 1 Line 2",
    "Same: Desc",
    "Same: Desc [v3]",
    "Decline to answer [v4]",
  ]);
  assert.equal(new Set(labels).size, labels.length);
  for (const l of labels) {
    assert.equal(l.includes("\n"), false);
    assert.equal(reserved.includes(l), false);
  }
});

test("formatOptionPreviews inlines short previews and formats long previews as Markdown", () => {
  assert.equal(formatOptionPreviews([{ value: "a", title: "A" }]), undefined);

  const short = formatOptionPreviews([
    { value: "a", title: "Framed", preview: "+------+\n| 2400 |\n+------+" },
    { value: "b", title: "Crop" },
  ]);
  assert.ok(short);
  assert.equal(short.inline, true);
  assert.match(short.text, /Previews:/);
  assert.match(short.text, /• Framed/);
  assert.match(short.text, /\| 2400 \|/);

  const longBody = Array.from({ length: 15 }, (_, i) => `row ${i + 1} with \`\`\`fence\`\`\``).join("\n");
  const long = formatOptionPreviews([{ value: "a", title: "Big", preview: longBody }]);
  assert.ok(long);
  assert.equal(long.inline, false);
  assert.match(long.text, /\*\*Big\*\*/);
  assert.match(long.text, /````/);
});

test("sanitizeTerminalText and sanitizeTerminalLine strip ESC/OSC/CSI/DCS/C0/C1/bidi while preserving layout newlines/tabs when requested", () => {
  const payload =
    "hello\x1b]52;c;cHdu\x07" +
    "\x1b]0;evil title\x1b\\" +
    "\x9d0;c1-osc\x9c" +
    "\x1b[31mred\x1b[0m" +
    "\x9b2J" +
    "\x1bPtmux;payload\x1b\\" +
    "\x1b_Ggraphics\x1b\\" +
    "\x1bc" +
    "\u202eSPOOF\u202c\u2066ISO\u2069\u200f\u061c" +
    "\x00\x07\x08\x0b\x0c\x1f\x7f\x85" +
    "\r\n\tindented\x1b";

  const multi = sanitizeTerminalText(payload, { preserveNewlines: true });
  assert.equal(multi, "helloredSPOOFISO\n\tindented");
  assert.equal(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(multi), false);

  const single = sanitizeTerminalLine(payload);
  assert.equal(single, "helloredSPOOFISO indented");
  assert.equal(/[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(single), false);
});

test("buildOptionLabels and formatOptionPreviews neutralize ESC/OSC/C0/C1/bidi payloads without breaking values", () => {
  const opts = [
    {
      value: "safe-value",
      title: "Option \x1b]52;c;ZGF0YQ==\x07\u202eOne\u202c",
      description: "Desc \x1b[31mbold\x1b[0m\x07\x9b2K",
      preview: "box:\n\t\x1b]0;pwn\x07\x1b[2J+---+\x1f\x7f\u202e|\u202c\n\t| A |\n\t+---+",
    },
    {
      value: "only-ctrl",
      title: "Clean",
      preview: "\x1b]52;c;e30=\x07\x00\x07\u202e",
    },
  ];

  const labels = buildOptionLabels(opts, ["Decline to answer"]);
  assert.deepEqual(labels, ["Option One: Desc bold", "Clean"]);
  assert.equal(opts[0].value, "safe-value", "option value stays intact for daemon submission");

  const shortPreview = formatOptionPreviews(opts);
  assert.ok(shortPreview);
  assert.equal(shortPreview.inline, true);
  assert.equal(shortPreview.text.includes("\x1b"), false);
  assert.equal(shortPreview.text.includes("\x07"), false);
  assert.equal(shortPreview.text.includes("\x1f"), false);
  assert.equal(shortPreview.text.includes("\u202e"), false);
  assert.equal(shortPreview.text.includes("pwn"), false);
  assert.match(shortPreview.text, /• Option One/);
  assert.match(shortPreview.text, /\t\+---\+\|/);
  // Option 2's preview was pure control/bidi bytes and is dropped cleanly.
  assert.equal(shortPreview.text.includes("• Clean"), false);

  const longPoisoned = formatOptionPreviews([
    {
      value: "long",
      title: "\x1b]0;title\x07Long\u202e",
      preview: Array.from({ length: 15 }, (_, i) => `row ${i + 1}\x1b]52;c;YWJj\x07\x9b31m\u202e`).join("\n"),
    },
  ]);
  assert.ok(longPoisoned);
  assert.equal(longPoisoned.inline, false);
  assert.equal(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e]/.test(longPoisoned.text), false);
  assert.equal(longPoisoned.text.includes("YWJj"), false);
  assert.match(longPoisoned.text, /\*\*Long\*\*/);
});

test("ThreadOverlayGate rolls back asideDepth if handle.setHidden throws", async () => {
  const gate = createThreadOverlayGate();
  let calls = 0;
  gate.mount({
    setHidden(v) {
      calls++;
      if (v) throw new Error("boom");
    },
  });
  await assert.rejects(() => gate.aside(async () => "never"), /boom/);
  assert.equal(gate.isAside, false);
  assert.equal(gate.canAutoAsk(true), true);
  assert.equal(calls, 2);
});

test("formatNoticeGist strips terminal controls and bidi from agent-reply notices and truncates cleanly", () => {
  const poisoned =
    "Can you confirm?\x1b]52;c;cHdu\x07\n\x1b[31mReady\x1b[0m \u202eSPOOF\u202c\x00\x07\x9b2J\tplease";
  const out = formatNoticeGist(poisoned);
  assert.equal(out, "Can you confirm? Ready SPOOF please");
  assert.equal(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(out), false);

  assert.equal(formatNoticeGist("\x1b]0;only-esc\x07\u202e\x07"), "");

  const long = "a".repeat(250);
  const cut = formatNoticeGist(long);
  assert.equal(cut.length, 240);
  assert.equal(cut.endsWith("…"), true);
});

test("formatFailureSummary strips ESC/OSC/C0/C1/bidi from failure.last_error and launch_error", () => {
  const err = [
    "\x1b]0;evil-title\x07Cloning into '/tmp/repo'... \x1b[31mfatal:\x1b[0m auth failed\u202e",
    "; full diagnostic at /tmp/diag.log",
    "permission \x1b]52;c;ZGF0YQ==\x07denied\x07",
    "third line ignored",
  ].join("\n");

  const summary = formatFailureSummary(err);
  assert.equal(summary, "fatal: auth failed permission denied");
  assert.equal(/[\x00-\x1f\x7f-\x9f\u202a-\u202e]/.test(summary!), false);

  const launch = formatFailureSummary(
    "Cloning into 'foo'\n\x1b[31merror:\x1b[0m missing binary\nsecond\nthird\nfourth",
    { maxLines: 3, dropCloningLines: true },
  );
  assert.equal(launch, "error: missing binary second third");

  assert.equal(formatFailureSummary("\x1b]52;c;abc\x07\x00\u202e"), undefined);
  assert.equal(formatFailureSummary(undefined), undefined);
});
