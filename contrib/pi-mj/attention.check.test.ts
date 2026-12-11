// Independent verification and defect-reproduction tests for contrib/pi-mj/attention.ts & mj.ts.
// Run: node --test contrib/pi-mj/attention.check.test.ts
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  BellController,
  collectAttentionItems,
  DecisionCardStore,
  executeDismissItem,
  findAttentionHitAtPoint,
  isTmuxWindowActive,
  LocalDismissalStore,
  renderAttentionStrip,
  type AttentionItem,
  type AttentionSessionRow,
  type DecisionCardWire,
} from "./attention.ts";
import { displayWidth } from "./header.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const ESC = "\x1b";
const BEL = "\x07";
const ST = "\x1b\\";

function makeRow(id: string, extra: Partial<AttentionSessionRow> = {}): AttentionSessionRow {
  return {
    id,
    title: `Session ${id}`,
    state: "running",
    lifecycle: "live",
    attention: "idle",
    last_activity_at_ms: 1_700_000_000_000,
    ...extra,
  };
}

function makeDecision(id: string, sessionId: string, extra: Partial<DecisionCardWire> = {}): DecisionCardWire {
  return {
    decision_id: id,
    session_id: sessionId,
    status: "open",
    created_at_ms: 1_700_000_010_000,
    headline: `Decision ${id}`,
    options: [
      { id: "opt_a", label: "Option A", recommended: true },
      { id: "opt_b", label: "Option B" },
    ],
    ...extra,
  };
}

// ===========================================================================
// Verified behaviors (should pass)
// ===========================================================================

test("scope isolation: two helms never show or ring for each other's items, and parent helm sees promoted sub-agent form", () => {
  const sessions = new Map<string, AttentionSessionRow>([
    [
      "helm-a",
      makeRow("helm-a", {
        title: "Helm A",
        attention: "needs_input",
        notification_card: {
          since_ms: 5000,
          badge: "needs_input",
          entries: [],
          dismissal: null,
          holder: "sub-a",
          form: { request_id: "req-a", raised_at_ms: 5000, message: "Sub-A permission?" },
        },
      }),
    ],
    [
      "sub-a",
      makeRow("sub-a", {
        title: "Sub A",
        subagent_parent_id: "helm-a",
        subagent_task_name: "worker-a",
        notifications_ignored: true,
        attention: "needs_input",
        pending_elicitations: [{ id: "req-a", message: "Sub-A permission?" }],
      }),
    ],
    [
      "helm-b",
      makeRow("helm-b", {
        title: "Helm B",
        attention: "needs_input",
        notification_card: {
          since_ms: 6000,
          badge: "needs_input",
          entries: [{ completed_ordinal: 9, completed_at_ms: 6000, kind: "needs_input", message: { found: "m-b" } }],
          dismissal: { stack: { revision: 9 } },
        },
      }),
    ],
  ]);

  const itemsA = collectAttentionItems({ sessions, decisionCards: [], rootSessionId: "helm-a" });
  const itemsB = collectAttentionItems({ sessions, decisionCards: [], rootSessionId: "helm-b" });

  assert.deepEqual(
    itemsA.map((i) => ({ id: i.id, who: i.who })),
    [{ id: "form:sub-a:req-a", who: "worker-a" }],
  );
  assert.deepEqual(
    itemsB.map((i) => ({ id: i.id, who: i.who })),
    [{ id: "card:helm-b:question:9", who: "Helm B" }],
  );
});

test("isTmuxWindowActive fails open cleanly outside tmux, with missing tmux binary, or when tmux hangs past timeout", async () => {
  // Outside tmux -> immediate false (ring BEL)
  assert.equal(await isTmuxWindowActive({ PATH: process.env.PATH }), false);

  // Missing tmux binary -> false (does not throw)
  assert.equal(
    await isTmuxWindowActive({ PATH: "/nonexistent-dir-only", TMUX: "/tmp/fake,1,0", TMUX_PANE: "%1" }),
    false,
  );

  // Hung tmux binary -> times out at 500ms and resolves false without hanging UI
  const dir = mkdtempSync(join(tmpdir(), "pimj-hung-tmux-"));
  try {
    const fakeTmux = join(dir, "tmux");
    writeFileSync(fakeTmux, "#!/bin/sh\nsleep 10\n", { mode: 0o755 });
    chmodSync(fakeTmux, 0o755);
    const t0 = Date.now();
    const active = await isTmuxWindowActive({ PATH: `${dir}:${process.env.PATH ?? ""}`, TMUX: "/tmp/fake,1,0", TMUX_PANE: "%1" });
    const elapsed = Date.now() - t0;
    assert.equal(active, false);
    assert.ok(elapsed < 2000, `hung tmux took ${elapsed}ms; must time out quickly`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("single-row click hitboxes are keyed to the item drawn at that position even if items reorder before click", () => {
  const itemA: AttentionItem = {
    id: "card:s1:question:1",
    kind: "question",
    sessionId: "s1",
    holderId: "s1",
    who: "Alpha",
    tag: "asked",
    glyph: "?",
    text: "Old question",
    timestampMs: 1000,
    tone: "warning",
    opensDialog: false,
    daemonDismissible: true,
    dismissAllEligible: true,
    dismissalTarget: { stack: { revision: 1 } },
  };
  const itemB: AttentionItem = {
    id: "card:s2:question:2",
    kind: "question",
    sessionId: "s2",
    holderId: "s2",
    who: "Beta",
    tag: "asked",
    glyph: "?",
    text: "Newer question",
    timestampMs: 2000,
    tone: "warning",
    opensDialog: false,
    daemonDismissible: true,
    dismissAllEligible: true,
    dismissalTarget: { stack: { revision: 2 } },
  };

  // Frame drawn when only itemA was present at row 0.
  const drawn = renderAttentionStrip([itemA], { width: 80, maxRows: 4, now: 3000, screenYOffset: 10 });
  // Suppose itemB arrives in the feed before the next render, shifting row 0 in live state.
  // Clicking row 0 against the drawn hitboxes must STILL target itemA, never itemB.
  const hit = findAttentionHitAtPoint(drawn.hits, 78, 10);
  assert.ok(hit);
  assert.equal(hit.action, "dismiss");
  assert.equal(hit.item?.id, itemA.id);
  assert.notEqual(hit.item?.id, itemB.id);
});

test("hostile titles/notices (newlines, unicode line separators, very long strings, CSI/OSC/BEL/bidi) stay single-line and bounded", () => {
  const huge = "Z".repeat(50_000);
  const hostile = `Line1\nLine2\r\nLine3\u2028Line4\u2029${ESC}]8;;https://evil/${ST}click${ESC}]8;;${ST}${ESC}[2J${BEL}\u202e`;
  const sessions = new Map<string, AttentionSessionRow>([
    [
      "s1",
      makeRow("s1", {
        title: hostile,
        attention: "needs_input",
        notification_card: {
          since_ms: 1000,
          badge: "needs_input",
          entries: [{ completed_ordinal: 1, completed_at_ms: 1000, kind: "needs_input", message: "none" }],
          dismissal: { stack: { revision: 1 } },
        },
      }),
    ],
    [
      "s2",
      makeRow("s2", {
        title: huge,
        attention: "needs_input",
        notification_card: {
          since_ms: 2000,
          badge: "needs_input",
          entries: [{ completed_ordinal: 2, completed_at_ms: 2000, kind: "needs_input", message: "none" }],
          dismissal: { stack: { revision: 2 } },
        },
      }),
    ],
  ]);
  const items = collectAttentionItems({ sessions, decisionCards: [], resolveNoticeText: (r) => (r.id === "s1" ? hostile : huge) });
  const strip = renderAttentionStrip(items, { width: 80, maxRows: 4, now: 3000 });
  for (const line of strip.lines) {
    assert.ok(displayWidth(line) <= 80, `overflowed 80 cols: ${displayWidth(line)}`);
    assert.ok(!line.includes("\n") && !line.includes("\r") && !line.includes("\u2028") && !line.includes("\u2029"));
    assert.ok(!line.includes(ESC) && !line.includes(BEL) && !line.includes("\u202e"));
  }
});

test("LocalDismissalStore recovers from corrupt JSON, enforces mode 0600, and caps at 500 entries", () => {
  const dir = mkdtempSync(join(tmpdir(), "pimj-state-check-"));
  const statePath = join(dir, "dismissed-attention.json");
  try {
    writeFileSync(statePath, "{not valid json!!!", "utf8");
    const store = new LocalDismissalStore(statePath, () => 1_700_000_000_000);
    assert.equal(store.size(), 0);

    for (let i = 0; i < 550; i++) {
      store.dismiss(`item:${i}`, 1_700_000_000_000 + i);
    }
    assert.equal(store.size(), 500);
    const mode = statSync(statePath).mode & 0o777;
    assert.equal(mode, 0o600, `expected 0600 file mode, got 0${mode.toString(8)}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ===========================================================================
// DEFECTS (failing tests proving concrete bugs in the current implementation)
// ===========================================================================

test("DEFECT: locally hidden form or review_checkin must have an unhide/show-hidden recovery mechanism in LocalDismissalStore and mj.ts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pimj-defect-unhide-"));
  const statePath = join(dir, "dismissed-attention.json");
  try {
    const store = new LocalDismissalStore(statePath, () => 1_700_000_000_000);
    const reviewItem: AttentionItem = {
      id: "decision:rev-3",
      kind: "review_checkin",
      sessionId: "root",
      holderId: "root",
      who: "Construct",
      tag: "review",
      glyph: "?",
      text: "Round 3 fragility check-in",
      timestampMs: 1_700_000_000_000,
      tone: "warning",
      opensDialog: true,
      daemonDismissible: false,
      dismissAllEligible: false,
      decisionCard: makeDecision("rev-3", "root", { kind: "review_checkin" }),
    };

    // Clicking [×] on a review_checkin hides it locally in dismissed-attention.json for 30 days.
    await executeDismissItem(reviewItem, {
      postAction: async () => {
        throw new Error("should not call daemon for review_checkin");
      },
      localStore: store,
      now: () => 1_700_000_000_000,
    });
    assert.equal(store.isDismissed("decision:rev-3"), true);

    // LocalDismissalStore must offer a method to restore/clear hidden items, and mj.ts must
    // wire a user-accessible command (e.g. /unhide or /mj hidden) so a hidden review_checkin
    // or pending form cannot leave an agent/review blocked forever.
    const storeProto = LocalDismissalStore.prototype as unknown as Record<string, unknown>;
    const hasRestoreApi =
      typeof storeProto.unhide === "function" ||
      typeof storeProto.restore === "function" ||
      typeof storeProto.clear === "function" ||
      typeof storeProto.clearAll === "function";
    const mjSrc = readFileSync(join(HERE, "mj.ts"), "utf8");
    const hasUnhideCommand = /\/(unhide|show-hidden|hidden)\b|"unhide"|"show-hidden"|"hidden"/.test(mjSrc);
    assert.ok(
      hasRestoreApi && hasUnhideCommand,
      "clicking [×] on a blocking form or review_checkin hides it for 30 days with no LocalDismissalStore restore API and no /unhide command in mj.ts",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("DEFECT: two concurrent LocalDismissalStore instances (two pi helms) must not clobber each other's local dismissals", () => {
  const dir = mkdtempSync(join(tmpdir(), "pimj-defect-concurrent-"));
  const statePath = join(dir, "dismissed-attention.json");
  try {
    const now = () => 1_700_000_000_000;
    const helmA = new LocalDismissalStore(statePath, now);
    const helmB = new LocalDismissalStore(statePath, now);

    // Helm A locally dismisses item A and writes disk.
    helmA.dismiss("unreachable:sess-a:1000", now());
    // Helm B (started earlier with empty in-memory map) locally dismisses item B and writes disk.
    helmB.dismiss("unreachable:sess-b:2000", now() + 1);

    // A fresh process reading disk must see BOTH dismissals preserved.
    const reloaded = new LocalDismissalStore(statePath, now);
    assert.equal(reloaded.isDismissed("unreachable:sess-a:1000"), true, "Helm B clobbered Helm A's local dismissal");
    assert.equal(reloaded.isDismissed("unreachable:sess-b:2000"), true, "Helm B's local dismissal missing");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("DEFECT: unreachable and cardless failure item IDs must stay stable when updated_at/last_activity_at_ms bumps during the same outage", () => {
  const sessions1 = new Map<string, AttentionSessionRow>([
    [
      "s1",
      makeRow("s1", {
        attention: "unreachable",
        last_activity_at_ms: 1_700_000_001_000,
      }),
    ],
    [
      "s2",
      makeRow("s2", {
        state: "running",
        attention: "failed",
        notification_dismissal: null,
        last_activity_at_ms: 1_700_000_001_000,
      }),
    ],
  ]);
  const sessions2 = new Map<string, AttentionSessionRow>([
    [
      "s1",
      makeRow("s1", {
        attention: "unreachable",
        last_activity_at_ms: 1_700_000_060_000, // timestamp ticked during same outage
      }),
    ],
    [
      "s2",
      makeRow("s2", {
        state: "running",
        attention: "failed",
        notification_dismissal: null,
        last_activity_at_ms: 1_700_000_060_000, // timestamp ticked during same current-condition failure
      }),
    ],
  ]);

  const items1 = collectAttentionItems({ sessions: sessions1, decisionCards: [] });
  const items2 = collectAttentionItems({ sessions: sessions2, decisionCards: [] });

  const id1Unreach = items1.find((i) => i.sessionId === "s1")!.id;
  const id2Unreach = items2.find((i) => i.sessionId === "s1")!.id;
  assert.equal(id2Unreach, id1Unreach, `unreachable ID drifted across timestamp tick (${id1Unreach} -> ${id2Unreach}), causing repeat BEL and broken local dismissal`);

  const id1Fail = items1.find((i) => i.sessionId === "s2")!.id;
  const id2Fail = items2.find((i) => i.sessionId === "s2")!.id;
  assert.equal(id2Fail, id1Fail, `cardless failure ID drifted across timestamp tick (${id1Fail} -> ${id2Fail}), causing repeat BEL and broken local dismissal`);
});

test("DEFECT: BellController must not ring BEL for failed, unreachable, or suspended Decision Cards (matching Mjolnir TUI alert_events)", async () => {
  const sessions = new Map<string, AttentionSessionRow>([
    ["s-fail", makeRow("s-fail", { attention: "failed", notification_dismissal: { failure: { generation: 1, state: "error", last_error: "boom" } } })],
    ["s-off", makeRow("s-off", { attention: "unreachable" })],
    ["s-susp", makeRow("s-susp", { state: "suspended", lifecycle: "suspended", attention: "inactive" })],
  ]);
  const decisions: DecisionCardWire[] = [
    makeDecision("dec-susp", "s-susp", { suspended: true, headline: "Suspended decision" }),
  ];

  const items = collectAttentionItems({ sessions, decisionCards: decisions });
  assert.equal(items.length, 3, "sanity: strip displays failed, unreachable, and suspended decision");

  let bells = 0;
  const ctrl = new BellController({
    readConfig: () => ({ mode: "terminal", bell: true, delayMs: 0 }),
    isWindowActive: async () => false,
    writeBell: () => {
      bells += 1;
    },
  });
  ctrl.observe([], true); // baseline empty
  ctrl.observe(items, false);
  await new Promise((r) => setImmediate(r));

  assert.equal(
    bells,
    0,
    `Mjolnir TUI alert_events never rings BEL for failed/unreachable/suspended-decision items, but BellController rang ${bells} times`,
  );
});

test("DEFECT: BellController must rate-limit/coalesce BEL bursts and tmux probes when an agent floods questions", async () => {
  let bells = 0;
  let tmuxProbes = 0;
  const ctrl = new BellController({
    readConfig: () => ({ mode: "terminal", bell: true, delayMs: 0 }),
    isWindowActive: async () => {
      tmuxProbes += 1;
      return false;
    },
    writeBell: () => {
      bells += 1;
    },
  });
  ctrl.observe([], true);

  // Flood 20 new items at once (e.g. burst of questions/decisions).
  const burst = Array.from({ length: 20 }, (_, i) => ({ id: `decision:flood-${i}` }));
  ctrl.observe(burst, false);
  await new Promise((r) => setImmediate(r));

  assert.ok(bells <= 1, `expected burst of 20 simultaneous items to coalesce to <= 1 BEL, got ${bells}`);
  assert.ok(tmuxProbes <= 1, `expected <= 1 tmux probe for simultaneous burst, spawned ${tmuxProbes}`);
});

test("DEFECT: collectAttentionItems must not fabricate a phantom question item on an ancestor with inherited attention='needs_input' and notification_card=null", () => {
  // Mirrors go/internal/daemon/daemon_attention.go:799-823: parent inherits attention='needs_input'
  // from a child that owns its own card, so daemon intentionally publishes parent.notification_card = null.
  const sessions = new Map<string, AttentionSessionRow>([
    [
      "parent",
      makeRow("parent", {
        title: "Parent Helm",
        attention: "needs_input",
        notification_card: null,
      }),
    ],
    [
      "child",
      makeRow("child", {
        title: "Unmuted Child",
        subagent_parent_id: "parent",
        attention: "needs_input",
        notification_card: {
          since_ms: 5000,
          badge: "needs_input",
          entries: [],
          dismissal: null,
          holder: "child",
          form: { request_id: "req-1", raised_at_ms: 5000, message: "Child question" },
        },
        pending_elicitations: [{ id: "req-1", message: "Child question" }],
      }),
    ],
  ]);

  const items = collectAttentionItems({ sessions, decisionCards: [], rootSessionId: "parent" });
  assert.deepEqual(
    items.map((i) => ({ id: i.id, kind: i.kind })),
    [{ id: "form:child:req-1", kind: "form" }],
    `fabricated phantom item(s): ${JSON.stringify(items.map((i) => ({ id: i.id, kind: i.kind, text: i.text })))}`,
  );
});

test("DEFECT: collectAttentionItems must not leak a muted suspended sub-agent's non-review Decision Card when its summary row omits notifications_ignored", () => {
  // Mirrors go/internal/server/server_viewer_wire.go:70-115: summary rows (detail:false) omit
  // notifications_ignored even though all sub-agents are created with NotificationsIgnored=true.
  const sessions = new Map<string, AttentionSessionRow>([
    ["root", makeRow("root", { title: "Construct" })],
    [
      "sub-susp",
      makeRow("sub-susp", {
        title: "Parked Subagent",
        subagent_parent_id: "root",
        detail: false,
        state: "suspended",
        lifecycle: "suspended",
        attention: "inactive",
        // notifications_ignored intentionally omitted by Go server's summaryFields
      }),
    ],
  ]);
  const decisions: DecisionCardWire[] = [
    makeDecision("dec-sub", "sub-susp", { suspended: true, headline: "Old subagent decision" }),
  ];

  const items = collectAttentionItems({ sessions, decisionCards: decisions, rootSessionId: "root" });
  assert.equal(
    items.length,
    0,
    `muted suspended sub-agent's non-review Decision Card leaked through summary row: ${JSON.stringify(items.map((i) => i.id))}`,
  );
});

test("DEFECT: mj.ts must not recreate the mj-attention widget factory (resetting widgetHits) on every refresh() call", () => {
  const mjSrc = readFileSync(join(HERE, "mj.ts"), "utf8");
  // In refresh(), check whether setWidget("mj-attention", (tui, theme) => ...) is guarded against
  // recreating the widget on every refresh when already mounted (like footerShown guards setFooter).
  const widgetBlock = /setWidget\("mj-attention",\s*\(tui,\s*theme\)\s*=>\s*\{[\s\S]{0,800}\}\);/.exec(mjSrc)?.[0] ?? "";
  assert.ok(widgetBlock.length > 0, "expected mj-attention widget registration in mj.ts");
  // Check the surrounding 10 lines before setWidget("mj-attention", ...) for a mounted guard or redraw hook.
  const idx = mjSrc.indexOf('setWidget("mj-attention", (tui, theme)');
  const preceding = mjSrc.slice(Math.max(0, idx - 400), idx);
  const hasMountGuard = /attentionWidgetShown|attentionWidgetRedraw|attentionWidgetMounted/.test(preceding);
  assert.ok(
    hasMountGuard,
    "refresh() calls ui.ui.setWidget(\"mj-attention\", factory) unconditionally on every feed delta, resetting widgetHits = [] until the next render",
  );
});

test("DEFECT: mj.ts noticeText must not return card.form.message when resolving text for a stack entry on a card that also has a form", () => {
  const mjSrc = readFileSync(join(HERE, "mj.ts"), "utf8");
  // In current mj.ts, collectAttentionItems passes resolveNoticeText: (r) => noticeText(r as Row),
  // and noticeText() returns card.form.message first whenever card.form is non-null, so a row with
  // BOTH card.form and card.entries shows the form's message on the stack-entry question/notice row.
  const resolveMatch = /resolveNoticeText:\s*\(r\)\s*=>\s*noticeText\(r as Row\)/.test(mjSrc);
  const noticeFn = /function noticeText\(r: Row\)[\s\S]{0,400}/.exec(mjSrc)?.[0] ?? "";
  const formWinsFirst = /if \(card\.form\?\.message\)/.test(noticeFn);
  assert.ok(
    !(resolveMatch && formWinsFirst),
    "resolveNoticeText delegates to noticeText(row) which unconditionally returns card.form.message ahead of card.entries",
  );
});

test("DEFECT: DecisionCardStore must not leave a stale staging buffer trapped if SSE reconnects mid-batch without decision_cards_reset", () => {
  const store = new DecisionCardStore();
  store.applyFrame({ kind: "decision_cards_reset" });
  store.applyFrame({ kind: "decision_card", card: makeDecision("d1", "s1") });
  store.applyFrame({ kind: "decision_cards_synced" });
  assert.equal(store.size, 1);

  // Connection drops right after decision_cards_batch (before decision_cards_synced).
  store.applyFrame({ kind: "decision_cards_batch" });
  // On reconnect without reset, if there is no abortBatch()/discardStaging() hook called in runFeed,
  // a standalone decision_card frame is trapped in staging instead of committing.
  const hasAbortStaging = typeof (store as unknown as Record<string, unknown>).abortStaging === "function"
    || typeof (store as unknown as Record<string, unknown>).discardStaging === "function"
    || typeof (store as unknown as Record<string, unknown>).resetStaging === "function";
  assert.ok(
    hasAbortStaging,
    "DecisionCardStore has no discardStaging/abortStaging method to recover if SSE drops between decision_cards_batch and decision_cards_synced",
  );
});
