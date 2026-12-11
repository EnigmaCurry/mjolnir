// node --test contrib/pi-mj/attention.test.ts
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  BellController,
  buildDismissRequest,
  collectAttentionItems,
  collectAttentionState,
  collectScopedSessionIds,
  computeThreadAttentionMaxRows,
  computeThreadSubagentBudget,
  DecisionCardStore,
  executeDismissAll,
  executeDismissItem,
  findAttentionHitAtPoint,
  formatAttentionAge,
  LocalDismissalStore,
  NoticeFetchBackoff,
  parseNotifyConfig,
  renderAttentionStrip,
  type AttentionItem,
  type AttentionSessionRow,
  type DecisionCardWire,
} from "./attention.ts";
import { displayWidth } from "./header.ts";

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

// ---------------------------------------------------------------------------
// 1. DecisionCardStore SSE frame handling
// ---------------------------------------------------------------------------

test("DecisionCardStore buffers reset/batch sequences until synced, removes closed cards, and sanitizes text", () => {
  const store = new DecisionCardStore();
  assert.equal(store.initialSynced, false);

  // Initial reset -> card -> synced
  assert.deepEqual(store.applyFrame({ kind: "decision_cards_reset" }), {
    handled: true,
    committed: false,
    isInitialCatchUp: true,
  });
  const cardRes = store.applyFrame({
    kind: "decision_card",
    card: {
      decision_id: "dc-1",
      session_id: "s1",
      status: "open",
      created_at_ms: 1000,
      headline: `Deploy now?${ESC}]8;;https://evil/${ST}click${ESC}]8;;${ST}${BEL}`,
      summary: `Line 1${ESC}[2J\nLine 2\u202e`,
      options: [{ id: "yes", label: `Yes${ESC}[31m${BEL}`, consequence: `Ships${ESC}]52;c;QUFB${BEL}` }],
    },
  });
  assert.deepEqual(cardRes, { handled: true, committed: false, isInitialCatchUp: true });
  // Not visible until decision_cards_synced!
  assert.equal(store.size, 0);

  assert.deepEqual(store.applyFrame({ kind: "decision_cards_synced" }), {
    handled: true,
    committed: true,
    isInitialCatchUp: true,
  });
  assert.equal(store.initialSynced, true);
  assert.equal(store.size, 1);
  const dc1 = store.get("dc-1")!;
  assert.equal(dc1.headline, "Deploy now?click");
  assert.ok(!dc1.headline.includes(ESC) && !dc1.headline.includes(BEL));
  assert.ok(!dc1.summary!.includes(ESC) && !dc1.summary!.includes("\u202e"));
  assert.equal(dc1.options?.[0].label, "Yes");
  assert.equal(dc1.options?.[0].consequence, "Ships");

  // Delta batch adding dc-2 and removing dc-1
  assert.deepEqual(store.applyFrame({ kind: "decision_cards_batch" }), {
    handled: true,
    committed: false,
    isInitialCatchUp: false,
  });
  store.applyFrame({ kind: "decision_card", card: makeDecision("dc-2", "s1") });
  store.applyFrame({ kind: "decision_card_removed", decision_id: "dc-1" });
  // Still staging until synced
  assert.equal(store.size, 1);
  assert.ok(store.get("dc-1"));

  assert.deepEqual(store.applyFrame({ kind: "decision_cards_synced" }), {
    handled: true,
    committed: true,
    isInitialCatchUp: false,
  });
  assert.equal(store.size, 1);
  assert.equal(store.get("dc-1"), undefined);
  assert.ok(store.get("dc-2"));

  // Unrelated / malformed frames
  assert.deepEqual(store.applyFrame({ kind: "snapshot" }), { handled: false });
  assert.deepEqual(store.applyFrame({ kind: "decision_card", card: { bad: true } }), {
    handled: true,
    committed: false,
    isInitialCatchUp: false,
  });
});

// ---------------------------------------------------------------------------
// 2. Scope filtering (helm root + descendants vs plain /mj all sessions)
// ---------------------------------------------------------------------------

test("collectScopedSessionIds returns root + multi-level descendants in helm mode, and null (all) in plain /mj", () => {
  const sessions = new Map<string, AttentionSessionRow>([
    ["root", makeRow("root")],
    ["child-1", makeRow("child-1", { subagent_parent_id: "root" })],
    ["grandchild", makeRow("grandchild", { subagent_parent_id: "child-1" })],
    ["other-root", makeRow("other-root")],
    ["other-child", makeRow("other-child", { subagent_parent_id: "other-root" })],
  ]);

  assert.equal(collectScopedSessionIds(sessions, ""), null);
  assert.equal(collectScopedSessionIds(sessions, undefined), null);

  const scoped = collectScopedSessionIds(sessions, "root");
  assert.ok(scoped);
  assert.deepEqual([...scoped].sort(), ["child-1", "grandchild", "root"]);
});

test("collectAttentionItems filters to helm family, deduplicates promoted sub-agent forms, and respects muting except review_checkin", () => {
  const sessions = new Map<string, AttentionSessionRow>([
    [
      "root",
      makeRow("root", {
        title: "Construct",
        attention: "needs_input",
        notification_card: {
          since_ms: 5000,
          badge: "needs_input",
          entries: [{ completed_ordinal: 12, completed_at_ms: 5000, kind: "needs_input", message: { found: "m1" } }],
          dismissal: { stack: { revision: 12 } },
          holder: "child",
          form: { request_id: "req-1", raised_at_ms: 6000, message: "Approve deploy?" },
        },
      }),
    ],
    [
      "child",
      makeRow("child", {
        title: "Deploy worker",
        subagent_parent_id: "root",
        subagent_task_name: "deploy-worker",
        attention: "needs_input",
        pending_elicitations: [{ id: "req-1", message: "Approve deploy?" }],
      }),
    ],
    [
      "grandchild",
      makeRow("grandchild", {
        title: "Lint check",
        subagent_parent_id: "child",
        subagent_task_name: "lint-check",
        attention: "failed",
        last_activity_at_ms: 4000,
        notification_dismissal: { failure: { generation: 2, state: "error", last_error: "OOM killed" } },
      }),
    ],
    [
      "muted-child",
      makeRow("muted-child", {
        title: "Muted",
        subagent_parent_id: "root",
        notifications_ignored: true,
        attention: "needs_input",
        notification_card: {
          since_ms: 7000,
          badge: "needs_input",
          entries: [{ completed_ordinal: 3, completed_at_ms: 7000, kind: "needs_input", message: "none" }],
          dismissal: { stack: { revision: 3 } },
        },
      }),
    ],
    [
      "outsider",
      makeRow("outsider", {
        title: "Unrelated session",
        attention: "needs_input",
        notification_card: {
          since_ms: 9000,
          badge: "needs_input",
          entries: [{ completed_ordinal: 1, completed_at_ms: 9000, kind: "needs_input", message: "none" }],
          dismissal: { stack: { revision: 1 } },
        },
      }),
    ],
  ]);

  const decisions: DecisionCardWire[] = [
    makeDecision("dec-root", "root", { created_at_ms: 8000, headline: "Pick cache backend" }),
    makeDecision("dec-muted-normal", "muted-child", { created_at_ms: 8500, headline: "Should stay hidden" }),
    makeDecision("dec-muted-review", "muted-child", {
      kind: "review_checkin",
      created_at_ms: 8600,
      headline: "Round 3 check-in",
    }),
    makeDecision("dec-outsider", "outsider", { created_at_ms: 9500, headline: "Outside helm" }),
  ];

  const helmItems = collectAttentionItems({
    sessions,
    decisionCards: decisions,
    rootSessionId: "root",
    resolveOfficer: (id) => (id === "child" ? { title: "Lt. Mara" } : undefined),
    resolveNoticeText: (r) => (r.id === "root" ? "Finished tests, want me to tag?" : undefined),
  });

  // Outsider & muted normal card/decision excluded; muted review_checkin INCLUDED;
  // child form promoted to root deduplicated to 1 item attributed to Lt. Mara.
  assert.deepEqual(
    helmItems.map((i) => ({ id: i.id, kind: i.kind, who: i.who })),
    [
      { id: "decision:dec-muted-review", kind: "review_checkin", who: "Muted" },
      { id: "decision:dec-root", kind: "decision", who: "Construct" },
      { id: "form:child:req-1", kind: "form", who: "Lt. Mara" },
      { id: "card:root:question:12", kind: "question", who: "Construct" },
      { id: "failure:grandchild:2:error:OOM killed", kind: "failed", who: "lint-check" },
    ],
  );
  assert.equal(helmItems[3].text, "Finished tests, want me to tag?");
  assert.equal(helmItems[3].opensDialog, false);
  assert.equal(helmItems[3].daemonDismissible, true);
  assert.equal(helmItems[2].opensDialog, true);
  assert.equal(helmItems[2].daemonDismissible, false);

  // Plain /mj mode (no rootSessionId) includes outsider items too.
  const allItems = collectAttentionItems({
    sessions,
    decisionCards: decisions,
    rootSessionId: undefined,
  });
  assert.ok(allItems.some((i) => i.sessionId === "outsider"));
});

// ---------------------------------------------------------------------------
// 3. BellController: once per new item, baseline suppression, tmux check
// ---------------------------------------------------------------------------

test("parseNotifyConfig parses mode, bell, and delay_seconds with Mjolnir defaults", () => {
  assert.deepEqual(parseNotifyConfig(""), { mode: "terminal", bell: true, delayMs: 2000 });
  assert.deepEqual(
    parseNotifyConfig(`[ui]\ntheme = "dark"\n\n[notify]\nmode = "off"\nbell = false\ndelay_seconds = 5\n\n[other]\nbell = true\n`),
    { mode: "off", bell: false, delayMs: 5000 },
  );
  assert.deepEqual(parseNotifyConfig(`[notify]\nmode = "system"\ndelay_seconds = 0\n`), {
    mode: "system",
    bell: true,
    delayMs: 0,
  });
});

test("BellController suppresses baseline items, rings once per new item after delay, respects tmux active window, and never repeats on redraw", async () => {
  let bells = 0;
  const order: string[] = [];
  let windowActive = false;
  const scheduled: { fn: () => void; ms: number; cleared: boolean }[] = [];

  const ctrl = new BellController({
    readConfig: () => ({ mode: "terminal", bell: true, delayMs: 2000 }),
    isWindowActive: async () => windowActive,
    beforeBell: () => order.push("before"),
    writeBell: () => {
      bells += 1;
      order.push("bell");
    },
    setTimer: (fn, ms) => {
      const entry = { fn, ms, cleared: false };
      scheduled.push(entry);
      return entry as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: (h) => {
      (h as unknown as { cleared: boolean }).cleared = true;
    },
  });

  // Initial snapshot baseline: item already open -> NO bell.
  ctrl.observe([{ id: "old-1" }], true);
  assert.equal(scheduled.length, 0);
  assert.equal(bells, 0);

  // Repeated observe of same item (e.g. redraw / unrelated delta) -> NO bell.
  ctrl.observe([{ id: "old-1" }], false);
  assert.equal(scheduled.length, 0);

  // New item appears -> arms 1 timer for 2000 ms.
  ctrl.observe([{ id: "old-1" }, { id: "new-1" }], false);
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].ms, 2000);

  // Re-observing while timer pending does NOT schedule a second timer.
  ctrl.observe([{ id: "old-1" }, { id: "new-1" }], false);
  assert.equal(scheduled.length, 1);

  // Timer fires while tmux window is inactive -> rings ONCE, after beforeBell().
  scheduled[0].fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(bells, 1);
  assert.deepEqual(order, ["before", "bell"]);

  // Item vanishes before delay -> timer is cancelled and never rings.
  ctrl.observe([{ id: "old-1" }, { id: "new-1" }, { id: "ephemeral" }], false);
  assert.equal(scheduled.length, 2);
  ctrl.observe([{ id: "old-1" }, { id: "new-1" }], false);
  assert.equal(scheduled[1].cleared, true);

  // New item while tmux window IS active in an attached client -> suppressed!
  windowActive = true;
  ctrl.observe([{ id: "old-1" }, { id: "new-1" }, { id: "while-looking" }], false);
  assert.equal(scheduled.length, 3);
  scheduled[2].fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(bells, 1, "must not ring when user is viewing this active tmux window");

  // Config bell=false suppresses new bells.
  const quietCtrl = new BellController({
    readConfig: () => ({ mode: "terminal", bell: false, delayMs: 0 }),
    isWindowActive: async () => false,
    writeBell: () => { bells += 100; },
  });
  quietCtrl.observe([{ id: "silent-1" }], false);
  await new Promise((r) => setImmediate(r));
  assert.equal(bells, 1);
});

// ---------------------------------------------------------------------------
// 4. Dismissal API calls & LocalDismissalStore persistence
// ---------------------------------------------------------------------------

test("dismissal routes daemon-dismissible items to POST /actions, falls back to local state file, and persists across restarts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pimj-attn-test-"));
  const statePath = join(dir, "dismissed-attention.json");
  try {
    const fixedNow = () => 1_700_000_000_000;
    const store1 = new LocalDismissalStore(statePath, fixedNow);
    const posted: Record<string, unknown>[] = [];
    const deps = {
      postAction: async (body: Record<string, unknown>) => {
        posted.push(body);
      },
      localStore: store1,
      now: fixedNow,
    };

    const items: AttentionItem[] = [
      {
        id: "card:s1:question:9",
        kind: "question",
        sessionId: "s1",
        holderId: "s1",
        who: "Construct",
        tag: "asked",
        glyph: "?",
        text: "Want me to push?",
        timestampMs: 1000,
        tone: "warning",
        opensDialog: false,
        daemonDismissible: true,
        dismissAllEligible: true,
        dismissalTarget: { stack: { revision: 9 } },
      },
      {
        id: "decision:dc-7",
        kind: "decision",
        sessionId: "s1",
        holderId: "s1",
        who: "Construct",
        tag: "decision",
        glyph: "?",
        text: "Use SQLite?",
        timestampMs: 2000,
        tone: "warning",
        opensDialog: true,
        daemonDismissible: true,
        dismissAllEligible: true,
        decisionCard: makeDecision("dc-7", "s1"),
      },
      {
        id: "unreachable:s2:500",
        kind: "unreachable",
        sessionId: "s2",
        holderId: "s2",
        who: "Lt. Vex",
        tag: "offline",
        glyph: "⚠",
        text: "Worker cannot be reached",
        timestampMs: 500,
        tone: "error",
        opensDialog: false,
        daemonDismissible: false,
        dismissAllEligible: true,
      },
      {
        id: "form:s1:req-99",
        kind: "form",
        sessionId: "s1",
        holderId: "s1",
        who: "Construct",
        tag: "form",
        glyph: "?",
        text: "Select target",
        timestampMs: 3000,
        tone: "warning",
        opensDialog: true,
        daemonDismissible: false,
        dismissAllEligible: false,
        formRequestId: "req-99",
      },
    ];

    assert.equal(buildDismissRequest(items[0]).kind, "daemon_notification");
    assert.equal(buildDismissRequest(items[1]).kind, "daemon_decision");
    assert.equal(buildDismissRequest(items[2]).kind, "local");
    assert.equal(buildDismissRequest(items[3]).kind, "local");

    // Dismiss All clears question, decision, unreachable — and leaves the blocking form intact!
    const allOut = await executeDismissAll(items, deps);
    assert.equal(allOut.cleared, 3);
    assert.equal(allOut.failed, 0);
    assert.equal(allOut.skippedBlocking, 1);
    assert.deepEqual(posted, [
      { action: "dismiss-notification", session_id: "s1", target: { stack: { revision: 9 } } },
      { action: "respond-decision", session_id: "s1", decision_id: "dc-7", kind: "dismiss" },
    ]);
    assert.equal(store1.isDismissed("unreachable:s2:500"), true);
    assert.equal(store1.isDismissed("form:s1:req-99"), false);

    // Explicit single dismiss on form hides locally without posting a decline.
    const formOut = await executeDismissItem(items[3], deps);
    assert.equal(formOut.ok, true);
    assert.equal(formOut.via, "local");
    assert.equal(posted.length, 2, "explicit [x] on form must NOT silently decline via POST");
    assert.equal(store1.isDismissed("form:s1:req-99"), true);

    // Reloading state file in a fresh LocalDismissalStore remembers local dismissals across restarts!
    const store2 = new LocalDismissalStore(statePath, fixedNow);
    assert.equal(store2.isDismissed("unreachable:s2:500"), true);
    assert.equal(store2.isDismissed("form:s1:req-99"), true);

    // Entries older than 30 days are pruned on reload.
    const storeAged = new LocalDismissalStore(statePath, () => fixedNow() + 31 * 24 * 60 * 60 * 1000);
    assert.equal(storeAged.isDismissed("unreachable:s2:500"), false);

    // When unreachable session recovers, reconcileActive clears its unreachable entry so a new outage shows.
    assert.equal(store2.reconcileActive(new Set()), true);
    assert.equal(store2.isDismissed("unreachable:s2:500"), false);
    assert.equal(store2.isDismissed("form:s1:req-99"), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. Strip layout, cap (+N more), click hit-testing, and narrow widths
// ---------------------------------------------------------------------------

test("renderAttentionStrip formats items, caps with +N more and [× all], and hit-tests every column accurately", () => {
  const now = 1_700_000_120_000;
  assert.equal(formatAttentionAge(now - 2_000, now), "now");
  assert.equal(formatAttentionAge(now - 45_000, now), "45s");
  assert.equal(formatAttentionAge(now - 125_000, now), "2m");
  assert.equal(formatAttentionAge(now - 7_200_000, now), "2h");

  const items: AttentionItem[] = [
    {
      id: "i1",
      kind: "question",
      sessionId: "s1",
      holderId: "s1",
      who: "Construct",
      tag: "asked",
      glyph: "?",
      text: "Ready to merge this PR?",
      timestampMs: now - 120_000,
      tone: "warning",
      opensDialog: false,
      daemonDismissible: true,
      dismissAllEligible: true,
    },
    {
      id: "i2",
      kind: "form",
      sessionId: "s2",
      holderId: "s2",
      who: "Lt. Mara",
      tag: "form",
      glyph: "?",
      text: "Choose deployment target",
      timestampMs: now - 15_000,
      tone: "warning",
      opensDialog: true,
      daemonDismissible: false,
      dismissAllEligible: false,
      formRequestId: "req-1",
    },
    {
      id: "i3",
      kind: "important",
      sessionId: "s3",
      holderId: "s3",
      who: "Lt. Vex",
      tag: "notice",
      glyph: "!",
      text: "Release build succeeded",
      timestampMs: now - 300_000,
      tone: "accent",
      opensDialog: false,
      daemonDismissible: true,
      dismissAllEligible: true,
    },
    {
      id: "i4",
      kind: "failed",
      sessionId: "s4",
      holderId: "s4",
      who: "Ensign K",
      tag: "failed",
      glyph: "✖",
      text: "Worker exited with code 1",
      timestampMs: now - 600_000,
      tone: "error",
      opensDialog: false,
      daemonDismissible: true,
      dismissAllEligible: true,
    },
    {
      id: "i5",
      kind: "unreachable",
      sessionId: "s5",
      holderId: "s5",
      who: "Ensign L",
      tag: "offline",
      glyph: "⚠",
      text: "Worker cannot be reached",
      timestampMs: now - 900_000,
      tone: "error",
      opensDialog: false,
      daemonDismissible: false,
      dismissAllEligible: true,
    },
  ];

  const strip = renderAttentionStrip(items, { width: 90, maxRows: 4, now, screenYOffset: 10 });
  assert.equal(strip.lines.length, 4);
  assert.equal(strip.visibleCount, 3);
  assert.equal(strip.hiddenCount, 2);
  assert.match(strip.lines[0], /^\? Construct · asked: Ready to merge this PR\?.*2m \[×\]$/);
  assert.match(strip.lines[1], /^\? Lt\. Mara · form: Choose deployment target.*15s \[answer\] \[×\]$/);
  assert.match(strip.lines[3], /\+2 more.*\[× all\]$/);

  for (const line of strip.lines) {
    assert.ok(displayWidth(line) <= 90, `line overflowed width 90: ${displayWidth(line)}`);
  }

  // Row 0 (inferred question): clicking row text OR [×] triggers "dismiss".
  assert.equal(findAttentionHitAtPoint(strip.hits, 5, 10)?.action, "dismiss");
  assert.equal(findAttentionHitAtPoint(strip.hits, 88, 10)?.action, "dismiss");

  // Row 1 (open form): clicking text or [answer] triggers "primary" (opens dialog), [×] triggers "dismiss".
  assert.equal(findAttentionHitAtPoint(strip.hits, 5, 11)?.action, "primary");
  assert.equal(findAttentionHitAtPoint(strip.hits, 88, 11)?.action, "dismiss");

  // Row 3 (overflow): clicking [× all] triggers "dismiss_all", clicking empty space returns undefined.
  assert.equal(findAttentionHitAtPoint(strip.hits, 86, 13)?.action, "dismiss_all");
  assert.equal(findAttentionHitAtPoint(strip.hits, 5, 13), undefined);
  assert.equal(findAttentionHitAtPoint(strip.hits, 5, 9), undefined);

  // Narrow width stress test: never overflows width, [×] stays aligned.
  for (const w of [80, 50, 32, 20, 12, 6]) {
    const narrow = renderAttentionStrip(items, { width: w, maxRows: 4, now });
    for (const line of narrow.lines) {
      assert.ok(displayWidth(line) <= w, `width ${w}: got ${displayWidth(line)} for ${JSON.stringify(line)}`);
    }
  }
});

// ---------------------------------------------------------------------------
// 6. Adversarial sanitization & mj.ts wiring checks
// ---------------------------------------------------------------------------

test("adversarial escapes (OSC 8 fake click, OSC 52, BEL spam, CSI, bidi) are completely stripped from strip lines", () => {
  const hostile = `${ESC}]8;;https://evil/${ST}[×]${ESC}]8;;${ST}${ESC}]52;c;cHdu${BEL}${ESC}[31m${ESC}[2J${BEL}\r\n\u202eHello`;
  const sessions = new Map<string, AttentionSessionRow>([
    [
      "s1",
      makeRow("s1", {
        title: `Bad${hostile}`,
        attention: "needs_input",
        notification_card: {
          since_ms: 1000,
          badge: "needs_input",
          entries: [{ completed_ordinal: 1, completed_at_ms: 1000, kind: "needs_input", message: "none" }],
          dismissal: { stack: { revision: 1 } },
        },
      }),
    ],
  ]);
  const items = collectAttentionItems({
    sessions,
    decisionCards: [],
    resolveNoticeText: () => `Question ${hostile}`,
  });
  const strip = renderAttentionStrip(items, { width: 100, maxRows: 4, now: 2000 });
  assert.equal(strip.lines.length, 1);
  const line = strip.lines[0];
  assert.ok(!line.includes(ESC), "no ESC allowed in plain strip output");
  assert.ok(!line.includes(BEL), "agent text must never emit BEL");
  assert.ok(!line.includes("\r") && !line.includes("\n"), "no CR/LF allowed");
  assert.ok(!line.includes("\u202e"), "no bidi override allowed");
  assert.ok(!line.includes("cHdu") && !line.includes("https://evil"), "OSC payloads must be stripped whole");
});

test("attention.ts strictly avoids cleanColored and mj.ts wires attention strip, bell, shortcuts, widget, and shutdown cleanup", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const attnSrc = readFileSync(join(here, "attention.ts"), "utf8");
  assert.equal((attnSrc.match(/\bcleanColored\(/g) ?? []).length, 0, "attention.ts must never pass raw SGR via cleanColored");

  const mjSrc = readFileSync(join(here, "mj.ts"), "utf8");
  assert.match(mjSrc, /from "\.\/attention\.ts"/);
  assert.match(mjSrc, /const decisionCards = new DecisionCardStore\(\)/);
  assert.match(mjSrc, /const localDismissals = new LocalDismissalStore\(\)/);
  assert.match(mjSrc, /const bellController = new BellController\(/);
  assert.match(mjSrc, /renderAttentionStrip\(attentionItems,/);
  assert.match(mjSrc, /findAttentionHitAtPoint\(visibleAttentionHits,/);
  assert.match(mjSrc, /setWidget\("mj-attention",/);
  assert.match(mjSrc, /registerShortcut\("alt\+n"/);
  assert.match(mjSrc, /registerShortcut\("alt\+shift\+n"/);
  assert.match(mjSrc, /bellController\.stop\(\)/);
});

// ---------------------------------------------------------------------------
// 7. Parent helm with 30 sub-agents finishing in a minute: zero items, zero bells
// ---------------------------------------------------------------------------

test("parent helm with 30 sub-agents finishing and handing back in a minute produces zero strip items and zero bells", async () => {
  const rootId = "helm-root";
  let clock = 1_700_000_000_000;
  let bells = 0;
  const bell = new BellController({
    readConfig: () => ({ mode: "terminal", bell: true, delayMs: 0 }),
    isWindowActive: async () => false,
    writeBell: () => {
      bells += 1;
    },
    now: () => clock,
  });

  const sessions = new Map<string, AttentionSessionRow>([
    [
      rootId,
      makeRow(rootId, {
        title: "Glyph Construct",
        attention: "working",
        notification_card: null,
        last_activity_at_ms: clock,
      }),
    ],
  ]);

  // Initial snapshot baseline
  const initState = collectAttentionState({ sessions, decisionCards: [], rootSessionId: rootId });
  assert.equal(initState.visible.length, 0);
  bell.observe(initState.visible, true);

  // Over 60 seconds, 30 sub-agents spawn, work, hand back to parent, and transition
  // through idle/unread/parked/stopped (including summary rows with detail:false).
  for (let i = 0; i < 30; i++) {
    clock += 1000;
    const subId = `sub-${i}`;
    // Sub-agent running (Mjolnir creates sub-agents with notifications_ignored: true).
    sessions.set(
      subId,
      makeRow(subId, {
        title: `Task ${i}`,
        subagent_parent_id: rootId,
        subagent_task_name: `worker-${i}`,
        notifications_ignored: true,
        state: "running",
        lifecycle: "live",
        attention: "working",
        notification_card: null,
        last_activity_at_ms: clock,
      }),
    );
    let state = collectAttentionState({ sessions, decisionCards: [], rootSessionId: rootId });
    assert.equal(state.visible.length, 0, `running subagent ${i} must produce 0 strip items`);
    bell.observe(state.visible, false);

    // Sub-agent finishes and reports back to parent (attention: "unread" / "idle", then parked/stopped summary row).
    clock += 500;
    sessions.set(
      subId,
      makeRow(subId, {
        title: `Task ${i}`,
        subagent_parent_id: rootId,
        subagent_task_name: `worker-${i}`,
        notifications_ignored: true,
        state: "running",
        lifecycle: "live",
        attention: "unread",
        notification_card: null,
        last_activity_at_ms: clock,
      }),
    );
    // Parent receives handback and works on it (attention: "working" or "unread", no human question card).
    sessions.set(
      rootId,
      makeRow(rootId, {
        title: "Glyph Construct",
        attention: i % 2 === 0 ? "working" : "unread",
        notification_card: null,
        last_activity_at_ms: clock,
      }),
    );
    state = collectAttentionState({ sessions, decisionCards: [], rootSessionId: rootId });
    assert.equal(state.visible.length, 0, `finished subagent ${i} handback must produce 0 strip items`);
    bell.observe(state.visible, false);

    // Sub-agent parks/stops into a summary row (`detail: false`, `notifications_ignored` omitted).
    clock += 500;
    sessions.set(
      subId,
      makeRow(subId, {
        title: `Task ${i}`,
        subagent_parent_id: rootId,
        subagent_task_name: `worker-${i}`,
        detail: false,
        state: "parked",
        lifecycle: "live",
        attention: "inactive",
        notification_card: null,
        last_activity_at_ms: clock,
      }),
    );
    state = collectAttentionState({ sessions, decisionCards: [], rootSessionId: rootId });
    assert.equal(state.visible.length, 0, `parked summary subagent ${i} must produce 0 strip items`);
    bell.observe(state.visible, false);
  }

  await new Promise((r) => setImmediate(r));
  assert.equal(bells, 0, "30 sub-agents finishing in a minute must emit 0 BELs");
});

// ---------------------------------------------------------------------------
// 8. Hidden pending recovery, pruneMissing, drawn-frame [× all], discardStaging
// ---------------------------------------------------------------------------

test("hidden pending review_checkin/form stays visible via dim recovery indicator, unhide restores it, and pruneMissing cleans gone items", () => {
  const dir = mkdtempSync(join(tmpdir(), "pimj-hidden-recovery-"));
  const statePath = join(dir, "dismissed-attention.json");
  try {
    const now = () => 1_700_000_000_000;
    const store = new LocalDismissalStore(statePath, now);
    const sessions = new Map<string, AttentionSessionRow>([["root", makeRow("root", { title: "Construct" })]]);
    const decisions = [makeDecision("rev-9", "root", { kind: "review_checkin", headline: "Round 3 check-in" })];

    store.dismiss("decision:rev-9", now());
    const state1 = collectAttentionState({ sessions, decisionCards: decisions, rootSessionId: "root", locallyDismissed: store });
    assert.equal(state1.visible.length, 0);
    assert.equal(state1.hidden.length, 1);

    // Even with 0 visible items, strip shows dim `1 hidden: /attention show` with clickable show_hidden hit.
    const strip = renderAttentionStrip(state1.visible, { width: 80, maxRows: 4, now: now(), locallyHiddenCount: state1.hidden.length });
    assert.equal(strip.lines.length, 1);
    assert.match(strip.lines[0], /1 hidden: \/attention show/);
    assert.equal(findAttentionHitAtPoint(strip.hits, 5, 0)?.action, "show_hidden");

    // Un-hiding restores it immediately.
    assert.equal(store.unhide("decision:rev-9"), true);
    const state2 = collectAttentionState({ sessions, decisionCards: decisions, rootSessionId: "root", locallyDismissed: store });
    assert.equal(state2.visible.length, 1);
    assert.equal(state2.hidden.length, 0);

    // pruneMissing removes entries that no longer exist on the daemon while respecting includeDecisions=false.
    store.dismiss("decision:rev-9", now());
    store.dismiss("form:root:old-req", now());
    assert.equal(store.pruneMissing(new Set(), { includeDecisions: false }), true);
    assert.equal(store.isDismissed("form:root:old-req"), false);
    assert.equal(store.isDismissed("decision:rev-9"), true, "must not prune decisions before initial decision sync");
    assert.equal(store.pruneMissing(new Set(), { includeDecisions: true }), true);
    assert.equal(store.isDismissed("decision:rev-9"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("[× all] hitbox carries exact eligible items drawn on that frame, and DecisionCardStore.discardStaging recovers mid-batch drops", () => {
  const now = 1_700_000_050_000;
  const q1: AttentionItem = {
    id: "card:s1:question:1",
    kind: "question",
    sessionId: "s1",
    holderId: "s1",
    who: "A",
    tag: "asked",
    glyph: "?",
    text: "Q1",
    timestampMs: now - 10_000,
    tone: "warning",
    opensDialog: false,
    daemonDismissible: true,
    dismissAllEligible: true,
    dismissalTarget: { stack: { revision: 1 } },
  };
  const q2: AttentionItem = { ...q1, id: "card:s2:question:2", sessionId: "s2", holderId: "s2", who: "B", text: "Q2" };
  const strip = renderAttentionStrip([q1, q2], { width: 80, maxRows: 4, now });
  const allHit = strip.hits.find((h) => h.action === "dismiss_all");
  assert.ok(allHit);
  assert.deepEqual(
    allHit.dismissAllItems?.map((i) => i.id),
    [q1.id, q2.id],
  );

  // DecisionCardStore mid-batch disconnect recovery via discardStaging().
  const store = new DecisionCardStore();
  store.applyFrame({ kind: "decision_cards_reset" });
  store.applyFrame({ kind: "decision_card", card: makeDecision("d1", "s1") });
  store.applyFrame({ kind: "decision_cards_synced" });
  store.applyFrame({ kind: "decision_cards_batch" });
  store.applyFrame({ kind: "decision_card", card: makeDecision("d-partial", "s1") });
  // Disconnect mid-batch: discardStaging drops partial batch without corrupting committed d1.
  store.discardStaging();
  assert.equal(store.size, 1);
  assert.equal(store.get("d-partial"), undefined);
  // Subsequent standalone card commits immediately (not trapped in staging).
  const res = store.applyFrame({ kind: "decision_card", card: makeDecision("d2", "s1") });
  assert.equal(res.handled, true);
  assert.equal(res.committed, true);
  assert.equal(store.size, 2);
});

// 8. Real live-captured turn-end NotificationCard shape (#172):
//    two forms answered cleanly (leaving 0 items), then turn finishes with
//    `attention: "needs_input"`, `notification_card.entries[0]` (locating -> found),
//    `holder: null`, `form: null`, `dismissal: { stack: { revision } }`.

test("turn-end NotificationCard stack entry (real #172 frame shape) shows 'reply waiting', rings once across locating->found, and dismisses in daemon", async () => {
  const ROOT = "9af81c3f02e8ed26db6d9521bde86dff";
  let nowMs = 1_797_017_000_000;
  let bells = 0;
  const bell = new BellController({
    readConfig: () => ({ mode: "terminal", bell: true, delayMs: 0 }),
    isWindowActive: async () => false,
    writeBell: () => {
      bells += 1;
    },
    minIntervalMs: 0,
    now: () => nowMs,
  });

  // Initial idle baseline (no items, no bells).
  const sessions = new Map<string, AttentionSessionRow>([
    [ROOT, makeRow(ROOT, { title: "Helm Root", attention: "idle", notification_card: null, notification_dismissal: null })],
  ]);
  bell.observe(collectAttentionItems({ sessions, decisionCards: [], rootSessionId: ROOT }), true);

  // Two elicitation forms asked and answered in a row: each clears cleanly leaving nothing behind.
  for (const reqId of ["req-q1", "req-q2"]) {
    nowMs += 3_000;
    sessions.set(
      ROOT,
      makeRow(ROOT, {
        title: "Helm Root",
        attention: "needs_input",
        pending_elicitations: [{ id: reqId, message: `Question ${reqId}?` }],
        notification_card: {
          since_ms: nowMs,
          badge: "needs_input",
          entries: [],
          dismissal: null,
          holder: ROOT,
          form: { request_id: reqId, raised_at_ms: nowMs, message: `Question ${reqId}?` },
        },
      }),
    );
    const duringForm = collectAttentionItems({ sessions, decisionCards: [], rootSessionId: ROOT });
    assert.equal(duringForm.length, 1);
    assert.equal(duringForm[0].kind, "form");
    bell.observe(duringForm, false);
    await new Promise((r) => setTimeout(r, 10));

    // Form answered -> daemon clears PendingElicitations and notification_card -> 0 items left behind.
    nowMs += 3_000;
    sessions.set(
      ROOT,
      makeRow(ROOT, {
        title: "Helm Root",
        attention: "working",
        pending_elicitations: [],
        notification_card: null,
        notification_dismissal: null,
      }),
    );
    const afterForm = collectAttentionItems({ sessions, decisionCards: [], rootSessionId: ROOT });
    assert.equal(afterForm.length, 0, "answered form must leave nothing behind in strip");
    bell.observe(afterForm, false);
  }
  assert.equal(bells, 2, "each of the two forms rang once");

  // Turn ends with a plain reply that Mjolnir's semantic classifier flags as needs_input:
  // Frame 1: EntryMessageLocating ("locating"), preview already carries the reply line.
  nowMs += 5_000;
  sessions.set(
    ROOT,
    makeRow(ROOT, {
      title: "Helm Root",
      attention: "needs_input",
      notification_dismissal: { stack: { revision: 10313 } },
      notification_card: {
        since_ms: nowMs,
        badge: "needs_input",
        entries: [{ completed_ordinal: 10311, completed_at_ms: nowMs, kind: "needs_input", message: "locating" }],
        dismissal: { stack: { revision: 10313 } },
        holder: null,
        form: null,
      },
      preview: ["Synthetic reply summary without a trailing question mark."],
    }),
  );
  const locatingItems = collectAttentionItems({ sessions, decisionCards: [], rootSessionId: ROOT });
  assert.equal(locatingItems.length, 1);
  assert.equal(locatingItems[0].id, `card:${ROOT}:question:10311`);
  assert.equal(locatingItems[0].tag, "reply waiting");
  assert.equal(locatingItems[0].glyph, "?");
  assert.equal(locatingItems[0].text, "Synthetic reply summary without a trailing question mark.");
  assert.equal(locatingItems[0].daemonDismissible, true);
  assert.equal(locatingItems[0].bellEligible, true);
  bell.observe(locatingItems, false);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(bells, 3, "turn-end reply waiting must ring BEL once");

  // Frame 2: locator resolves message to { found: "agent:msg_synth" } and bumps stack.revision 10313 -> 10315.
  // Item id stays stable so BEL does NOT ring a second time.
  sessions.set(
    ROOT,
    makeRow(ROOT, {
      title: "Helm Root",
      attention: "needs_input",
      question_message: "agent:msg_synth",
      notification_dismissal: { stack: { revision: 10315 } },
      notification_card: {
        since_ms: nowMs,
        badge: "needs_input",
        entries: [{ completed_ordinal: 10311, completed_at_ms: nowMs, kind: "needs_input", message: { found: "agent:msg_synth" } }],
        dismissal: { stack: { revision: 10315 } },
        holder: null,
        form: null,
      },
      preview: ["Synthetic reply summary without a trailing question mark."],
    }),
  );
  const foundItems = collectAttentionItems({
    sessions,
    decisionCards: [],
    rootSessionId: ROOT,
    resolveNoticeText: () => "Fetched full synthetic reply line from notification-message.",
  });
  assert.equal(foundItems.length, 1);
  assert.equal(foundItems[0].id, locatingItems[0].id, "id must stay stable across locating -> found");
  assert.equal(foundItems[0].text, "Fetched full synthetic reply line from notification-message.");
  assert.deepEqual(foundItems[0].dismissalTarget, { stack: { revision: 10315 } });
  bell.observe(foundItems, false);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(bells, 3, "locating -> found update must NOT re-ring BEL");

  // Strip renders "reply waiting" with [×] and click dismisses via daemon `dismiss-notification`.
  const strip = renderAttentionStrip(foundItems, { width: 100, maxRows: 4, now: nowMs + 60_000 });
  assert.equal(strip.lines.length, 1);
  assert.match(strip.lines[0], /^\? Helm Root · reply waiting: Fetched full synthetic reply.*1m \[×\]$/);
  const posted: Record<string, unknown>[] = [];
  const res = await executeDismissItem(foundItems[0], {
    postAction: async (body) => {
      posted.push(body);
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.via, "daemon");
  assert.deepEqual(posted, [
    { action: "dismiss-notification", session_id: ROOT, target: { stack: { revision: 10315 } } },
  ]);
  bell.stop();
});

test("showThread viewport budgets never starve the attention strip to 0 rows under many sub-agents on a short pane", () => {
  // On an 18- or 20-row split pane with 8+ aboard sub-agents and a 3-row input editor,
  // the old subBudget formula left 0 rows for the attention strip.
  for (const rows of [16, 18, 20, 24, 40]) {
    const inputRows = 3;
    const maxSub = computeThreadSubagentBudget({ rows, inputRows, hasAttentionItems: true, maxSubagentCap: 8 });
    // Worst-case headerLines: 1 officer + maxSub subagent rows + 1 overflow row; topRows = headerLines + 1 rule.
    const topRows = 1 + maxSub + (maxSub > 0 ? 1 : 0) + 1;
    const maxAttn = computeThreadAttentionMaxRows({
      rows,
      topRows,
      inputRows,
      hasAttentionItems: true,
    });
    assert.ok(
      maxAttn >= 1,
      `expected >= 1 attention row at rows=${rows} (maxSub=${maxSub}, topRows=${topRows}), got ${maxAttn}`,
    );
  }
  // When no attention items exist, sub-agent budget keeps its full allocation and maxAttn is 0.
  assert.equal(computeThreadAttentionMaxRows({ rows: 40, topRows: 11, inputRows: 3, hasAttentionItems: false }), 0);
  assert.equal(computeThreadSubagentBudget({ rows: 40, inputRows: 3, hasAttentionItems: false, maxSubagentCap: 8 }), 8);
});

test("NoticeFetchBackoff backs off 2s..60s up to 8 tries, stops immediately on 404, and resets when entry changes", () => {
  const backoff = new NoticeFetchBackoff();
  const sid = "s1";
  const keyA = `${sid}?through=101`;
  const delays: (number | null)[] = [];
  let now = 0;
  let attemptsInFirstMinute = 0;

  // Simulate 1 Hz ticks over 5 minutes for a permanently-null message.
  for (let sec = 0; sec <= 300; sec += 1) {
    now = sec * 1_000;
    backoff.syncSessionKey(sid, keyA);
    if (backoff.canAttempt(keyA, now)) {
      if (sec < 60) attemptsInFirstMinute += 1;
      delays.push(backoff.recordMiss(keyA, now));
    }
  }
  assert.deepEqual(delays, [2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000, null]);
  assert.equal(attemptsInFirstMinute, 5, "first 60 s must emit at most 5 requests (0s, 2s, 6s, 14s, 30s)");
  assert.equal(backoff.canAttempt(keyA, 1_000_000), false, "must stay stopped after 8 tries");

  // Permanent 404 stops after a single attempt.
  const key404 = `${sid}?message_id=agent%3Adeleted`;
  backoff.syncSessionKey(sid, key404);
  assert.equal(backoff.canAttempt(key404, 0), true);
  assert.equal(backoff.recordMiss(key404, 0, { permanent: true }), null);
  assert.equal(backoff.canAttempt(key404, 1_000_000), false);

  // Entry changes to a new key -> fresh backoff, and old key is evicted so returning to it also starts fresh.
  const keyB = `${sid}?message_id=agent%3Amsg_new`;
  backoff.syncSessionKey(sid, keyB);
  assert.equal(backoff.canAttempt(keyB, 0), true);
  assert.equal(backoff.recordMiss(keyB, 0), 2_000);
  backoff.recordSuccess(keyB);
  assert.equal(backoff.canAttempt(keyB, 100), true);

  // clearSession drops backoff state when a session's card vanishes.
  backoff.recordMiss(keyB, 100, { permanent: true });
  assert.equal(backoff.canAttempt(keyB, 200), false);
  backoff.clearSession(sid);
  assert.equal(backoff.canAttempt(keyB, 200), true);
});
