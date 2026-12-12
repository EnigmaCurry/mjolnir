// Tests for Mjolnir v3.4.0 scoped `/api/v1/viewer/events` + `/api/v1/viewer/sessions`
// hydration in `contrib/pi-mj` (backlog #178).
// node --test contrib/pi-mj/feed.v340.test.ts

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { collectAttentionState, collectScopedSessionIds, DecisionCardStore } from "./attention.ts";
import { cleanRow } from "./display.ts";
import {
  classifyFrame,
  parseViewerSessionsPage,
  resolveSessionInterned,
  SCOPED_REFRESH_INTERVAL_MS,
  ScopedFeedStore,
  SseParser,
  type DeltaFrame,
  type ScopedChangeEvent,
  type ScopedSessionRow,
  type SnapshotFrame,
} from "./feed.ts";
import { foldChildren, foldText, orderRows, stampRows, type Stamps } from "./order.ts";

interface FakeRow extends ScopedSessionRow {
  id: string;
  title: string;
  workspace_id: string;
  profile_id: string;
  target_id: string;
  state: string;
  lifecycle?: string;
  chat_phase?: "idle" | "running" | "closing" | "closed";
  attention?: string;
  notifications_ignored?: boolean;
  notification_card?: {
    since_ms?: number;
    badge: string;
    entries?: { completed_ordinal: number; completed_at_ms?: number; kind?: string; message: string | { found: string } }[];
    dismissal: unknown;
    holder?: string | null;
    form?: { request_id: string; raised_at_ms?: number; message?: string } | null;
  } | null;
  preview?: string[];
  transitioning?: boolean;
  subagent_parent_id?: string | null;
  subagent_session_ids?: string[];
  reviewer_session_ids?: string[];
  subagent_task_name?: string;
  activity?: string;
  config_options_ref?: string;
  capabilities_ref?: string;
  capabilities?: { resume?: boolean; [key: string]: unknown };
  detail?: boolean;
  given_title?: string;
  project_label?: string;
  display_location?: string;
  storage_problem?: string;
  launch_error?: string;
  updated_at?: string;
  last_activity_at_ms?: number;
}

class FakeNotFoundError extends Error {
  readonly status = 404;
  constructor(message = "HTTP 404") {
    super(message);
  }
}

function makeRow(id: string, overrides: Partial<FakeRow> = {}): FakeRow {
  return {
    id,
    title: `Session ${id}`,
    workspace_id: "ws-1",
    profile_id: "claude",
    target_id: "localhost",
    state: "running",
    lifecycle: "live",
    chat_phase: "idle",
    attention: "idle",
    subagent_parent_id: null,
    updated_at: "2026-12-12T10:00:00Z",
    last_activity_at_ms: 1_797_100_000_000,
    ...overrides,
  };
}

/**
 * Faithful fake Mjolnir v3.4.0 backend implementing `browserFeedScopeOf` and
 * `GET /api/v1/viewer/sessions?scope=stopped|children` with interned refs + pagination.
 */
class FakeV340Server {
  readonly allSessions = new Map<string, FakeRow>();
  readonly requests: string[] = [];
  serverPageLimit = 50;
  private seq = 0;
  private readonly incarnation = "inc-340";

  put(row: FakeRow): void {
    this.allSessions.set(row.id, { ...row });
  }

  delete(id: string): void {
    this.allSessions.delete(id);
  }

  isStopped(row: FakeRow): boolean {
    return (
      row.state === "suspended" ||
      row.state === "lost" ||
      row.state === "destroyed-with-data-loss" ||
      (row.subagent_parent_id != null && row.state === "parked")
    );
  }

  isInLiveFeed(row: FakeRow): boolean {
    if (row.transitioning || row.notification_card || row.attention === "needs_input") return true;
    return !this.isStopped(row);
  }

  private wireProject(row: FakeRow, interned: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = { ...row, detail: false };
    if (row.capabilities) {
      const ref = `cap-${row.capabilities.resume ? "resume" : "no-resume"}`;
      interned[ref] = row.capabilities;
      delete out.capabilities;
      out.capabilities_ref = ref;
    }
    return out;
  }

  snapshotFrame(): SnapshotFrame<FakeRow> {
    this.seq += 1;
    const interned: Record<string, unknown> = {};
    const liveRows: FakeRow[] = [];
    for (const row of this.allSessions.values()) {
      if (this.isInLiveFeed(row)) {
        liveRows.push(this.wireProject(row, interned) as unknown as FakeRow);
      }
    }
    return {
      kind: "snapshot",
      cursor: { incarnation: this.incarnation, sequence: this.seq },
      snapshot: {
        workspaces: [{ id: "ws-1", name: "mjolnir" }],
        sessions: liveRows,
        interned,
      },
    };
  }

  deltaFrame(
    changes: [string, FakeRow | null][],
    opts: { suspended_sessions_changed?: boolean; children_changed_parents?: string[] } = {},
  ): DeltaFrame<FakeRow> {
    const fromSeq = this.seq;
    this.seq += 1;
    const interned: Record<string, unknown> = {};
    const wireChanges: [string, FakeRow | null][] = changes.map(([id, row]) => [
      id,
      row ? (this.wireProject(row, interned) as unknown as FakeRow) : null,
    ]);
    return {
      kind: "delta",
      from: { incarnation: this.incarnation, sequence: fromSeq },
      cursor: { incarnation: this.incarnation, sequence: this.seq },
      sessions: wireChanges,
      interned,
      ...(opts.suspended_sessions_changed ? { suspended_sessions_changed: true } : {}),
      ...(opts.children_changed_parents?.length ? { children_changed_parents: opts.children_changed_parents } : {}),
    };
  }

  async fetchViewerSessions(query: URLSearchParams, _signal: AbortSignal): Promise<unknown> {
    this.requests.push(query.toString());
    const scope = query.get("scope");
    const limit = Math.min(Number(query.get("limit") ?? "50"), this.serverPageLimit);
    const cursorIdx = query.has("cursor") ? Number(Buffer.from(query.get("cursor")!, "base64url").toString("utf8")) : 0;

    let matching: FakeRow[] = [];
    if (scope === "stopped") {
      for (const row of this.allSessions.values()) {
        if (row.subagent_parent_id == null && (row.lifecycle === "suspended" || row.capabilities?.resume === true || this.isStopped(row))) {
          matching.push(row);
        }
      }
    } else if (scope === "children") {
      const parentId = query.get("parent_id") ?? "";
      const parent = this.allSessions.get(parentId);
      if (!parent) throw new FakeNotFoundError("Session not found");
      for (const cid of parent.subagent_session_ids ?? []) {
        const child = this.allSessions.get(cid);
        if (child && !this.isInLiveFeed(child)) matching.push(child);
      }
    } else {
      throw new Error(`unexpected scope: ${scope}`);
    }

    const total = matching.length;
    const slice = matching.slice(cursorIdx, cursorIdx + limit);
    const hasMore = cursorIdx + limit < total;
    const interned: Record<string, unknown> = {};
    const sessions = slice.map((r) => this.wireProject(r, interned));
    return {
      sessions,
      interned,
      total,
      has_more: hasMore,
      ...(hasMore ? { next_cursor: Buffer.from(String(cursorIdx + limit), "utf8").toString("base64url") } : {}),
    };
  }
}

test("v3.4.0 connect hydrates paginated suspended/stopped roots and parked children, resolves interned capabilities, and skips childless parents", async () => {
  const srv = new FakeV340Server();
  srv.serverPageLimit = 3; // force multi-page cursor pagination

  const parkedIds = ["c2", "c3", "c4", "c5", "c6", "c7", "c8"];
  srv.put(makeRow("p1", { title: "Lead", subagent_session_ids: ["c1", ...parkedIds] }));
  srv.put(makeRow("p2", { title: "Solo root" })); // no sub-agents: must NOT trigger scope=children
  srv.put(makeRow("c1", { title: "Active worker", subagent_parent_id: "p1", chat_phase: "running" }));
  parkedIds.forEach((cid, i) => {
    srv.put(
      makeRow(cid, {
        title: `Parked ${cid}`,
        state: "parked",
        lifecycle: "live",
        subagent_parent_id: "p1",
        last_activity_at_ms: 1_797_100_000_000 + i * 1000,
      }),
    );
  });
  srv.put(
    makeRow("s1", {
      title: "Suspended Feature",
      state: "suspended",
      lifecycle: "suspended",
      capabilities: { resume: true },
      config_options_ref: "cfg-s1",
      subagent_session_ids: ["sc1"],
    }),
  );
  srv.put(
    makeRow("sc1", {
      title: "Parked under suspended",
      state: "parked",
      lifecycle: "live",
      subagent_parent_id: "s1",
    }),
  );
  srv.put(
    makeRow("l1", {
      title: "Lost Session",
      state: "lost",
      lifecycle: "failed",
      capabilities: { resume: false },
    }),
  );

  const store = new ScopedFeedStore<FakeRow>({
    fetchPage: (q, sig) => srv.fetchViewerSessions(q, sig),
    isNotFound: (e) => e instanceof FakeNotFoundError,
    cleanRow,
  });

  store.applySnapshot(srv.snapshotFrame());
  // Immediately after snapshot, only live rows are present.
  assert.deepEqual([...store.liveSessions.keys()].sort(), ["c1", "p1", "p2"]);

  await store.waitForInitialSync();
  await store.flush();

  // All 13 sessions (3 live + 2 stopped roots + 7 parked under p1 + 1 parked under s1) are unified.
  assert.equal(store.sessions.size, 13);
  assert.equal(store.sessions.get("s1")?.lifecycle, "suspended");
  assert.equal(store.sessions.get("s1")?.capabilities?.resume, true);
  assert.equal(store.sessions.get("s1")?.config_options_ref, "cfg-s1");
  assert.equal(store.sessions.get("l1")?.capabilities?.resume, false);
  assert.equal(store.sessions.get("sc1")?.subagent_parent_id, "s1");

  // Multi-page pagination ran for p1's 7 parked children (pages of 3: 3 + 3 + 1 = 3 calls).
  const p1ChildCalls = srv.requests.filter((r) => r.includes("scope=children") && r.includes("parent_id=p1"));
  assert.equal(p1ChildCalls.length, 3);
  // Childless p2 triggered ZERO scope=children requests.
  assert.equal(srv.requests.filter((r) => r.includes("parent_id=p2")).length, 0);
  // Suspended root s1's parked child sc1 was also hydrated.
  assert.equal(srv.requests.filter((r) => r.includes("parent_id=s1")).length, 1);

  // Verify F1 map ordering + `f` fold under p1 (1 live + 7 parked -> 3 newest parked shown, 4 folded).
  const stamps: Stamps = new Map();
  stampRows(store.sessions.values(), stamps, 1_797_100_999_000);
  const p1Kids = [...store.sessions.values()].filter((r) => r.subagent_parent_id === "p1");
  const ordered = orderRows(p1Kids, stamps);
  const foldedCollapsed = foldChildren(ordered, false);
  assert.equal(foldedCollapsed.shown.length, 4); // c1 + 3 newest parked
  assert.equal(foldedCollapsed.folded.length, 4); // 4 older parked
  assert.equal(foldText(foldedCollapsed.folded, false), "… 4 more parked (f)");
  const foldedOpen = foldChildren(ordered, true);
  assert.equal(foldedOpen.shown.length, 8);
  assert.equal(foldText(foldedOpen.folded, true), "▴ fold 4 parked (f)");
});

test("v3.4.0 /mj suspend watcher completes when session leaves live feed as suspended, and [id, null] is never misread as destroyed", async () => {
  const srv = new FakeV340Server();
  const root = makeRow("r1", { title: "Feature Branch", state: "running", lifecycle: "live" });
  srv.put(root);

  const notes: string[] = [];
  const lifecycles = new Map<string, { verb: string; expect: string; title: string; moved: boolean }>();
  const destroying = new Map<string, string>();
  const confirmedGone: string[] = [];

  function watch(row: FakeRow): void {
    const w = lifecycles.get(row.id);
    if (!w) return;
    if (row.transitioning || row.lifecycle !== "live") w.moved = true;
    if (!w.moved || row.transitioning) return;
    lifecycles.delete(row.id);
    notes.push(
      row.lifecycle === w.expect
        ? `${w.verb}: ${row.id} ${row.title} is ${row.lifecycle}`
        : `${w.verb} did not finish: ${row.id} ${row.title}`,
    );
  }

  const store = new ScopedFeedStore<FakeRow>({
    fetchPage: (q, sig) => srv.fetchViewerSessions(q, sig),
    isNotFound: (e) => e instanceof FakeNotFoundError,
    cleanRow,
    onChange: (ev: ScopedChangeEvent<FakeRow>) => {
      if (ev.kind !== "snapshot") {
        for (const r of ev.updated) watch(r);
        for (const g of ev.confirmedRemoved) {
          confirmedGone.push(g.id);
          lifecycles.delete(g.id);
          const title = destroying.get(g.id);
          if (title !== undefined) {
            destroying.delete(g.id);
            notes.push(`destroyed ${g.id} ${title}`);
          }
        }
      }
    },
  });

  store.applySnapshot(srv.snapshotFrame());
  await store.flush();

  // User starts `/mj suspend r1`.
  lifecycles.set("r1", { verb: "suspend", expect: "suspended", title: "Feature Branch", moved: false });

  // Intermediate delta: transitioning=true.
  const suspending = makeRow("r1", { title: "Feature Branch", state: "running", lifecycle: "suspending", transitioning: true });
  srv.put(suspending);
  store.applyDelta(srv.deltaFrame([["r1", suspending]]));
  assert.equal(lifecycles.has("r1"), true);
  assert.equal(notes.length, 0);

  // Suspend finishes: v3.4.0 emits [r1, null] + suspended_sessions_changed: true.
  const suspended = makeRow("r1", {
    title: "Feature Branch",
    state: "suspended",
    lifecycle: "suspended",
    transitioning: false,
    capabilities: { resume: true },
  });
  srv.put(suspended);
  store.applyDelta(srv.deltaFrame([["r1", null]], { suspended_sessions_changed: true }));

  // Immediately after [r1, null], r1 is NOT confirmed removed and does not flicker out of sessions.
  assert.deepEqual(confirmedGone, []);
  assert.ok(store.sessions.has("r1"));

  await store.flush();

  // After scope=stopped completes: r1 is suspended in sessions, watcher finished and cleaned up, zero false destroys!
  assert.deepEqual(confirmedGone, []);
  assert.equal(store.sessions.get("r1")?.lifecycle, "suspended");
  assert.equal(store.sessions.get("r1")?.capabilities?.resume, true);
  assert.equal(lifecycles.size, 0, "lifecycle watcher must not leak");
  assert.deepEqual(notes, ["suspend: r1 Feature Branch is suspended"]);

  // Coalesced suspend (daemon skips transitioning=true and goes straight to [r2, null]) also finishes cleanly.
  const r2Live = makeRow("r2", { title: "Fast Suspend", state: "running", lifecycle: "live" });
  srv.put(r2Live);
  store.applyDelta(srv.deltaFrame([["r2", r2Live]]));
  lifecycles.set("r2", { verb: "suspend", expect: "suspended", title: "Fast Suspend", moved: false });
  const r2Susp = makeRow("r2", { title: "Fast Suspend", state: "suspended", lifecycle: "suspended", capabilities: { resume: true } });
  srv.put(r2Susp);
  store.applyDelta(srv.deltaFrame([["r2", null]], { suspended_sessions_changed: true }));
  await store.flush();
  assert.equal(lifecycles.size, 0);
  assert.deepEqual(notes, ["suspend: r1 Feature Branch is suspended", "suspend: r2 Fast Suspend is suspended"]);
});

test("v3.4.0 distinguishes parking vs destroying for sub-agents and destroying live vs suspended roots", async () => {
  const srv = new FakeV340Server();
  srv.put(makeRow("p1", { title: "Parent", subagent_session_ids: ["c-park", "c-kill", "c-already-parked"] }));
  srv.put(makeRow("c-park", { title: "Will Park", subagent_parent_id: "p1", chat_phase: "running" }));
  srv.put(makeRow("c-kill", { title: "Will Die", subagent_parent_id: "p1", chat_phase: "running" }));
  srv.put(makeRow("c-already-parked", { title: "Already Parked", state: "parked", subagent_parent_id: "p1" }));
  srv.put(makeRow("r-live-kill", { title: "Doomed Live Root" }));
  srv.put(makeRow("r-susp-kill", { title: "Doomed Suspended Root", state: "suspended", lifecycle: "suspended", capabilities: { resume: true } }));

  const destroyedLog: string[] = [];
  const store = new ScopedFeedStore<FakeRow>({
    fetchPage: (q, sig) => srv.fetchViewerSessions(q, sig),
    isNotFound: (e) => e instanceof FakeNotFoundError,
    cleanRow,
    onChange: (ev) => {
      for (const gone of ev.confirmedRemoved) destroyedLog.push(gone.id);
    },
  });

  store.applySnapshot(srv.snapshotFrame());
  await store.flush();
  assert.equal(store.sessions.size, 6);

  // 1. Sub-agent c-park parks -> [c-park, null] + children_changed_parents: ["p1"]. Must NOT be marked destroyed.
  srv.put(makeRow("c-park", { title: "Will Park", state: "parked", lifecycle: "live", subagent_parent_id: "p1" }));
  store.applyDelta(srv.deltaFrame([["c-park", null]], { children_changed_parents: ["p1"] }));
  await store.flush();
  assert.deepEqual(destroyedLog, []);
  assert.equal(store.sessions.get("c-park")?.state, "parked");

  // 2. Live sub-agent c-kill is destroyed -> [c-kill, null] + children_changed_parents: ["p1"]. Confirmed destroyed.
  srv.delete("c-kill");
  srv.put(makeRow("p1", { title: "Parent", subagent_session_ids: ["c-park", "c-already-parked"] }));
  store.applyDelta(srv.deltaFrame([["c-kill", null]], { children_changed_parents: ["p1"] }));
  await store.flush();
  assert.deepEqual(destroyedLog, ["c-kill"]);
  assert.equal(store.sessions.has("c-kill"), false);

  // 3. Already-parked sub-agent c-already-parked is destroyed -> sessions: [] + children_changed_parents: ["p1"].
  srv.delete("c-already-parked");
  srv.put(makeRow("p1", { title: "Parent", subagent_session_ids: ["c-park"] }));
  store.applyDelta(srv.deltaFrame([], { children_changed_parents: ["p1"] }));
  await store.flush();
  assert.deepEqual(destroyedLog, ["c-kill", "c-already-parked"]);
  assert.equal(store.sessions.has("c-already-parked"), false);

  // 4. Live root r-live-kill is destroyed -> [r-live-kill, null]. Confirmed destroyed.
  srv.delete("r-live-kill");
  store.applyDelta(srv.deltaFrame([["r-live-kill", null]]));
  await store.flush();
  assert.deepEqual(destroyedLog, ["c-kill", "c-already-parked", "r-live-kill"]);
  assert.equal(store.sessions.has("r-live-kill"), false);

  // 5. Suspended root r-susp-kill (not in live feed) is destroyed -> sessions: [] + suspended_sessions_changed: true.
  srv.delete("r-susp-kill");
  store.applyDelta(srv.deltaFrame([], { suspended_sessions_changed: true }));
  await store.flush();
  assert.deepEqual(destroyedLog, ["c-kill", "c-already-parked", "r-live-kill", "r-susp-kill"]);
  assert.equal(store.sessions.has("r-susp-kill"), false);

  // 6. Live row always wins if a suspended root is resumed (appears in live feed before scope=stopped finishes).
  const resumed = makeRow("s-resume", { title: "Resuming", state: "suspended", lifecycle: "suspended", capabilities: { resume: true } });
  srv.put(resumed);
  store.applyDelta(srv.deltaFrame([], { suspended_sessions_changed: true }));
  await store.flush();
  assert.equal(store.sessions.get("s-resume")?.lifecycle, "suspended");
  const nowLive = makeRow("s-resume", { title: "Resuming", state: "running", lifecycle: "live", chat_phase: "running" });
  srv.put(nowLive);
  store.applyDelta(srv.deltaFrame([["s-resume", nowLive]], { suspended_sessions_changed: true }));
  // Even BEFORE flush completes, live row wins immediately!
  assert.equal(store.sessions.get("s-resume")?.lifecycle, "live");
  assert.equal(store.sessions.get("s-resume")?.chat_phase, "running");
  await store.flush();
  assert.equal(store.sessions.get("s-resume")?.lifecycle, "live");
});

test("attention strip, reply waiting items, suspended decision cards, and helm scoping keep working with v3.4.0 feed", async () => {
  const srv = new FakeV340Server();
  srv.put(
    makeRow("root-1", {
      title: "Construct",
      attention: "needs_input",
      subagent_session_ids: ["sub-parked"],
      notification_card: {
        since_ms: 1_797_100_000_000,
        badge: "needs_input",
        entries: [{ completed_ordinal: 7, completed_at_ms: 1_797_100_005_000, kind: "needs_input", message: "Approve cutover?" }],
        dismissal: { stack: { revision: 1 } },
      },
      preview: ["Approve cutover?"],
    }),
  );
  srv.put(makeRow("sub-parked", { title: "Parked Worker", state: "parked", lifecycle: "live", subagent_parent_id: "root-1" }));
  srv.put(
    makeRow("susp-1", {
      title: "Paused Migration",
      state: "suspended",
      lifecycle: "suspended",
      capabilities: { resume: true },
    }),
  );

  const store = new ScopedFeedStore<FakeRow>({
    fetchPage: (q, sig) => srv.fetchViewerSessions(q, sig),
    isNotFound: (e) => e instanceof FakeNotFoundError,
    cleanRow,
  });
  const decisionCards = new DecisionCardStore();

  store.applySnapshot(srv.snapshotFrame());
  decisionCards.applyFrame({ kind: "decision_cards_reset" });
  decisionCards.applyFrame({
    kind: "decision_card",
    card: {
      decision_id: "dc-susp",
      session_id: "susp-1",
      status: "open",
      headline: "Pick target",
      summary: "Choose deployment target",
      created_at_ms: 1_797_100_001_000,
      suspended: true,
    },
  });
  decisionCards.applyFrame({ kind: "decision_cards_synced" });
  await store.flush();

  const attn = collectAttentionState({
    sessions: store.sessions,
    decisionCards: decisionCards.values(),
  });

  // Live "reply waiting" item is present with its exact tag and snippet.
  const replyWaiting = attn.visible.find((i) => i.sessionId === "root-1" && i.kind === "question");
  assert.ok(replyWaiting, "reply waiting item should be present");
  assert.equal(replyWaiting.tag, "reply waiting");
  assert.match(replyWaiting.text, /Approve cutover\?/);

  // Suspended session's Decision Card resolves its real title from hydrated scope=stopped row.
  const suspCard = attn.visible.find((i) => i.sessionId === "susp-1" && i.kind === "decision");
  assert.ok(suspCard, "suspended decision card should be present");
  assert.equal(suspCard.who, "Paused Migration");
  assert.equal(suspCard.bellEligible, false);

  // Parked sub-agent produces no phantom attention item, while helm scope includes it under root-1.
  assert.equal(attn.visible.some((i) => i.sessionId === "sub-parked"), false);
  const helmIds = collectScopedSessionIds(store.sessions, "root-1");
  assert.ok(helmIds?.has("root-1"));
  assert.ok(helmIds?.has("sub-parked"));
});

test("hostile control sequences in /api/v1/viewer/sessions responses are sanitized on ingest", async () => {
  const ESC = "\x1b";
  const BEL = "\x07";
  const ST = `${ESC}\\`;
  const HOSTILE = `${ESC}]52;c;cHduZWQ=${BEL}${ESC}]8;;https://evil.example/${ST}click${ESC}]8;;${ST}${ESC}[2J\r\x9b31m\u202e`;
  const CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;

  const page = parseViewerSessionsPage<FakeRow>(
    {
      sessions: [
        {
          id: "susp-evil",
          workspace_id: "ws-1",
          profile_id: "claude",
          target_id: "localhost",
          state: "suspended",
          lifecycle: "suspended",
          title: `Bad ${HOSTILE}Title`,
          activity: `doing ${HOSTILE}stuff`,
          subagent_task_name: `task ${HOSTILE}name`,
          given_title: `given ${HOSTILE}title`,
          project_label: `proj ${HOSTILE}label`,
          display_location: `/tmp/${HOSTILE}dir`,
          storage_problem: `disk ${HOSTILE}full`,
          launch_error: `boom ${HOSTILE}\nline2`,
          preview: [`preview ${HOSTILE}line`],
          capabilities_ref: "cap1",
        },
        null, // malformed entry skipped safely
        { title: "no-id" }, // missing id skipped safely
      ],
      interned: { cap1: { resume: true } },
      total: 1,
      has_more: false,
    },
    cleanRow,
  );

  assert.equal(page.sessions.length, 1);
  const row = page.sessions[0];
  assert.equal(row.id, "susp-evil");
  assert.equal(row.capabilities?.resume, true);
  for (const field of [
    row.title,
    row.activity!,
    row.subagent_task_name!,
    row.given_title!,
    row.project_label!,
    row.display_location!,
    row.storage_problem!,
    row.preview![0],
  ]) {
    assert.doesNotMatch(field, CONTROL, `control survived in ${JSON.stringify(field)}`);
    assert.ok(!field.includes("cHduZWQ="));
    assert.ok(!field.includes("evil.example"));
  }
  assert.doesNotMatch(row.launch_error!, CONTROL);
  assert.ok(row.launch_error!.includes("\nline2"), "launch_error keeps newlines while stripping controls");
});

test("rate-limiting, single-flight coalescing, modest periodic fallback, and 3.3.0 404 compatibility", async () => {
  const srv = new FakeV340Server();
  srv.put(makeRow("p1", { title: "Busy Parent", subagent_session_ids: ["c1"] }));
  srv.put(makeRow("c1", { title: "Parked", state: "parked", subagent_parent_id: "p1" }));
  srv.put(makeRow("s1", { title: "Susp", state: "suspended", lifecycle: "suspended", capabilities: { resume: true } }));

  const store = new ScopedFeedStore<FakeRow>({
    fetchPage: (q, sig) => srv.fetchViewerSessions(q, sig),
    isNotFound: (e) => e instanceof FakeNotFoundError,
    cleanRow,
    periodicIntervalMs: SCOPED_REFRESH_INTERVAL_MS,
  });

  const t0 = 1_000_000;
  store.applySnapshot(srv.snapshotFrame(), t0);
  await store.flush();
  const afterConnectCount = srv.requests.length;
  assert.equal(afterConnectCount, 2); // 1 scope=stopped + 1 scope=children&parent_id=p1

  // 20 rapid turn-activity deltas on p1 must trigger ZERO extra /viewer/sessions requests.
  for (let i = 0; i < 20; i++) {
    const busy = makeRow("p1", { title: "Busy Parent", activity: `Turn ${i}s`, subagent_session_ids: ["c1"] });
    srv.put(busy);
    store.applyDelta(srv.deltaFrame([["p1", busy]]));
  }
  await store.flush();
  assert.equal(srv.requests.length, afterConnectCount, "active turn deltas must not hammer /viewer/sessions");

  // Periodic tick before 60s does nothing.
  assert.equal(store.periodicTick(t0 + SCOPED_REFRESH_INTERVAL_MS - 1), false);
  assert.equal(srv.requests.length, afterConnectCount);

  // Silent server-side change (no SSE delta) is picked up once >= 60s elapses.
  srv.put(makeRow("s2", { title: "Silent Suspended", state: "suspended", lifecycle: "suspended", capabilities: { resume: true } }));
  assert.equal(store.periodicTick(t0 + SCOPED_REFRESH_INTERVAL_MS), true);
  await store.flush();
  assert.equal(store.sessions.get("s2")?.title, "Silent Suspended");

  // Single-flight coalescing: 5 bursts of suspended_sessions_changed while 1 fetch is pending -> at most 2 fetches.
  let releaseGate!: () => void;
  let burstCalls = 0;
  const burstStore = new ScopedFeedStore<FakeRow>({
    fetchPage: async (q, sig) => {
      if (q.get("scope") === "stopped") {
        burstCalls += 1;
        if (burstCalls === 2) {
          await new Promise<void>((r) => {
            releaseGate = r;
          });
        }
      }
      return srv.fetchViewerSessions(q, sig);
    },
    isNotFound: (e) => e instanceof FakeNotFoundError,
    cleanRow,
  });
  burstStore.applySnapshot(srv.snapshotFrame());
  await burstStore.flush();
  assert.equal(burstCalls, 1);
  for (let i = 0; i < 5; i++) {
    burstStore.applyDelta(srv.deltaFrame([], { suspended_sessions_changed: true }));
  }
  releaseGate();
  await burstStore.flush();
  assert.equal(burstCalls, 3, "5 concurrent triggers should coalesce into 1 in-flight + 1 trailing fetch");

  // 404 on scope=children (parent deleted) must NOT disable /viewer/sessions globally.
  const srv2 = new FakeV340Server();
  srv2.put(makeRow("p-ok", { title: "Parent", subagent_session_ids: ["c-ok"] }));
  srv2.put(makeRow("c-ok", { title: "Child", state: "parked", subagent_parent_id: "p-ok" }));
  const store2 = new ScopedFeedStore<FakeRow>({
    fetchPage: (q, sig) => srv2.fetchViewerSessions(q, sig),
    isNotFound: (e) => e instanceof FakeNotFoundError,
    cleanRow,
  });
  store2.applySnapshot(srv2.snapshotFrame());
  await store2.flush();
  // Remove parent on server before scope=children runs -> 404 for parent only.
  srv2.delete("p-ok");
  store2.applyDelta(srv2.deltaFrame([], { children_changed_parents: ["p-ok"] }));
  await store2.flush();
  assert.equal(store2.viewerSessionsSupported, true, "404 on missing parent must not mark endpoint unsupported");

  // 404 on scope=stopped (v3.3.0 daemon) disables /viewer/sessions cleanly without hammering.
  let v330Calls = 0;
  const v330Removed: string[] = [];
  const store330 = new ScopedFeedStore<FakeRow>({
    fetchPage: async () => {
      v330Calls += 1;
      throw new FakeNotFoundError();
    },
    isNotFound: (e) => e instanceof FakeNotFoundError,
    cleanRow,
    onChange: (ev) => {
      for (const r of ev.confirmedRemoved) v330Removed.push(r.id);
    },
  });
  store330.applySnapshot({
    kind: "snapshot",
    cursor: { incarnation: "inc-330", sequence: 1 },
    snapshot: { sessions: [makeRow("old-1")] },
  });
  await store330.waitForInitialSync();
  await store330.flush();
  assert.equal(store330.viewerSessionsSupported, false);
  assert.equal(v330Calls, 1);
  // Subsequent [id, null] on 3.3.0 daemon confirms removal immediately with 0 extra HTTP requests.
  store330.applyDelta({
    kind: "delta",
    from: { incarnation: "inc-330", sequence: 1 },
    cursor: { incarnation: "inc-330", sequence: 2 },
    sessions: [["old-1", null]],
  });
  assert.deepEqual(v330Removed, ["old-1"]);
  assert.equal(store330.periodicTick(Date.now() + SCOPED_REFRESH_INTERVAL_MS * 10), false);
  assert.equal(v330Calls, 1);
});

test("classifyFrame accepts v3.4.0 delta fields and SseParser streams them cleanly", () => {
  const parser = new SseParser();
  const wire =
    `event: runtime\ndata: ${JSON.stringify({
      kind: "delta",
      from: { incarnation: "i", sequence: 1 },
      cursor: { incarnation: "i", sequence: 2 },
      sessions: [["s1", null]],
      interned: { c1: { resume: true } },
      suspended_sessions_changed: true,
      children_changed_parents: ["p1"],
    })}\n\n`;
  const [raw] = parser.push(wire);
  const classified = classifyFrame<FakeRow>(raw, { incarnation: "i", sequence: 1 });
  assert.equal(classified.action, "delta");
  assert.equal(classified.frame.suspended_sessions_changed, true);
  assert.deepEqual(classified.frame.children_changed_parents, ["p1"]);

  // resolveSessionInterned preserves config_options_ref while populating capabilities.
  const resolved = resolveSessionInterned(
    { id: "x", config_options_ref: "cfg-1", capabilities_ref: "cap-1" },
    { "cap-1": { resume: true } },
  );
  assert.equal(resolved.config_options_ref, "cfg-1");
  assert.deepEqual(resolved.capabilities, { resume: true });
});

test("nested depth-2 parked sub-agents hydrate on initial sync and transient 500 avoids false destruction", async () => {
  const srv = new FakeV340Server();
  srv.put(makeRow("root", { title: "Root", subagent_session_ids: ["orch"] }));
  srv.put(makeRow("orch", { title: "Orchestrator", state: "parked", subagent_parent_id: "root", subagent_session_ids: ["leaf"] }));
  srv.put(makeRow("leaf", { title: "Grandchild", state: "parked", subagent_parent_id: "orch" }));

  let failNextStopped = false;
  const confirmedGone: string[] = [];
  const store = new ScopedFeedStore<FakeRow>({
    fetchPage: async (q, sig) => {
      if (failNextStopped && q.get("scope") === "stopped") {
        failNextStopped = false;
        throw new Error("HTTP 500");
      }
      return srv.fetchViewerSessions(q, sig);
    },
    isNotFound: (e) => e instanceof FakeNotFoundError,
    cleanRow,
    onChange: (ev) => {
      for (const r of ev.confirmedRemoved) confirmedGone.push(r.id);
    },
  });

  const t0 = 2_000_000;
  store.applySnapshot(srv.snapshotFrame(), t0);
  await store.waitForInitialSync();
  assert.equal(store.sessions.get("orch")?.state, "parked");
  assert.equal(store.sessions.get("leaf")?.state, "parked");
  assert.equal(store.sessions.get("leaf")?.subagent_parent_id, "orch");

  // Transient 500 during suspend must NOT falsely report root as destroyed, and periodic recovery resolves it.
  failNextStopped = true;
  srv.put(makeRow("root", { title: "Root", state: "suspended", lifecycle: "suspended", capabilities: { resume: true }, subagent_session_ids: ["orch"] }));
  store.applyDelta(srv.deltaFrame([["root", null]], { suspended_sessions_changed: true }));
  await store.flush();
  assert.deepEqual(confirmedGone, [], "transient 500 must not emit false destruction");
  assert.ok(store.sessions.has("root"), "root stays held pending confirmation");

  // Periodic tick succeeds and reconciles root as suspended cleanly.
  assert.equal(store.periodicTick(t0 + SCOPED_REFRESH_INTERVAL_MS), true);
  await store.flush();
  assert.deepEqual(confirmedGone, []);
  assert.equal(store.sessions.get("root")?.lifecycle, "suspended");
  assert.equal(store.sessions.get("leaf")?.state, "parked");
});

test("hung scope=children requests time out and unblock queued parents, unsafe next_cursor is rejected, and released scope-changed sessions recover cleanly", async () => {
  const srv = new FakeV340Server();
  for (let i = 1; i <= 5; i++) {
    srv.put(makeRow(`p${i}`, { title: `Parent ${i}`, subagent_session_ids: [`c${i}`] }));
    srv.put(makeRow(`c${i}`, { title: `Child ${i}`, state: "parked", subagent_parent_id: `p${i}` }));
  }

  const debugLines: string[] = [];
  const store = new ScopedFeedStore<FakeRow>({
    maxChildConcurrency: 4,
    requestTimeoutMs: 40,
    fetchPage: async (q, signal) => {
      const pid = q.get("parent_id");
      if (q.get("scope") === "children" && pid && pid !== "p5") {
        // First 4 parents hang until aborted by per-request timeout.
        return new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("timed out")), { once: true });
        });
      }
      return srv.fetchViewerSessions(q, signal);
    },
    isNotFound: (e) => e instanceof FakeNotFoundError,
    cleanRow,
    debug: (m) => debugLines.push(m),
  });

  store.applySnapshot(srv.snapshotFrame());
  await store.flush();
  store.stop();

  // After the 4 hung child requests time out, p5 ran in a freed slot and hydrated c5!
  assert.equal(store.sessions.get("c5")?.state, "parked");
  assert.equal(debugLines.filter((l) => l.includes("scope=children")).length, 4);

  // Unsafe next_cursor with control chars / newline is rejected so pagination stops cleanly.
  const pageWithBadCursor = parseViewerSessionsPage<FakeRow>(
    {
      sessions: [makeRow("s1", { state: "suspended", lifecycle: "suspended" })],
      interned: {},
      total: 2,
      has_more: true,
      next_cursor: "abc\x1b[2J\ndef",
    },
    cleanRow,
  );
  assert.equal(pageWithBadCursor.hasMore, false);
  assert.equal(pageWithBadCursor.nextCursor, undefined);

  // Pending removal released after age TTL reappears cleanly when /viewer/sessions recovers.
  const srvRec = new FakeV340Server();
  srvRec.put(makeRow("r-rec", { title: "Recoverable", state: "running", lifecycle: "live" }));
  let failStopped = false;
  const released: string[] = [];
  const storeRec = new ScopedFeedStore<FakeRow>({
    fetchPage: async (q, sig) => {
      if (failStopped && q.get("scope") === "stopped") throw new Error("HTTP 503");
      return srvRec.fetchViewerSessions(q, sig);
    },
    isNotFound: (e) => e instanceof FakeNotFoundError,
    cleanRow,
    maxPendingRemovalFailures: 10,
    pendingRemovalMaxAgeMs: 60_000,
    onChange: (ev) => {
      for (const r of ev.confirmedRemoved) released.push(r.id);
    },
  });
  const t0 = 5_000_000;
  storeRec.applySnapshot(srvRec.snapshotFrame(), t0);
  await storeRec.flush();
  failStopped = true;
  srvRec.put(makeRow("r-rec", { title: "Recoverable", state: "suspended", lifecycle: "suspended", capabilities: { resume: true } }));
  storeRec.applyDelta(srvRec.deltaFrame([["r-rec", null]], { suspended_sessions_changed: true }), t0 + 1000);
  await storeRec.flush();
  assert.deepEqual(released, []);
  // Periodic tick past pendingRemovalMaxAgeMs releases pending removal as removed.
  assert.equal(storeRec.periodicTick(t0 + 1000 + 60_000), true);
  await storeRec.flush();
  assert.deepEqual(released, ["r-rec"]);
  assert.equal(storeRec.sessions.has("r-rec"), false);
  // Once /viewer/sessions recovers on the next tick, r-rec reappears as suspended!
  failStopped = false;
  assert.equal(storeRec.periodicTick(t0 + 1000 + 120_000), true);
  await storeRec.flush();
  assert.equal(storeRec.sessions.get("r-rec")?.lifecycle, "suspended");
});

test("mj.ts wires ScopedFeedStore, periodic refresh teardown, waitForInitialSync, and summary resume check", () => {
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "mj.ts"), "utf8");
  assert.match(src, /new ScopedFeedStore<Row>\(/);
  assert.match(src, /\/viewer\/sessions\?\$\{query\.toString\(\)\}/);
  assert.match(src, /scopedFeed\.applySnapshot\(snap, frameNow\)/);
  assert.match(src, /scopedFeed\.applyDelta\(delta\)/);
  assert.match(src, /scopedFeed\.periodicTick\(\)/);
  assert.match(src, /scopedFeed\.resetConnection\(\)/);
  assert.match(src, /scopedFeed\.stop\(\)/);
  assert.match(src, /scopedFeed\.waitForInitialSync\(/);
  assert.match(src, /row\.capabilities\?\.resume === false/);
});
