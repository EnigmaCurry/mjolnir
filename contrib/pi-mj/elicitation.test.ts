// node --test contrib/pi-mj/elicitation.test.ts (node 23.6 or later: it runs TypeScript itself)
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  isAlreadyResolvedError,
  isElicitationOpenInRow,
  runGuardedElicitation,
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
