// Round-3 verification and defect tests for #172 (contrib/pi-mj/attention.ts & mj.ts).
// Run: node --test contrib/pi-mj/attention.r3.check.test.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  BellController,
  collectAttentionState,
  computeThreadAttentionMaxRows,
  computeThreadSubagentBudget,
  findAttentionHitAtPoint,
  renderAttentionStrip,
  type AttentionItem,
  type AttentionSessionRow,
} from "./attention.ts";
import { aboardSubagents, MAX_ABOARD_SUBAGENT_ROWS, renderThreadHeader } from "./header.ts";

const HERE = dirname(fileURLToPath(import.meta.url));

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

function makeSubRows(count: number, rootId: string, now: number) {
  return Array.from({ length: count }, (_, i) => ({
    id: `sub-${i}`,
    title: `Subagent ${i}`,
    subagent_parent_id: rootId,
    subagent_task_name: `worker-${i}`,
    state: "running",
    lifecycle: "live",
    chat_phase: "running" as const,
    attention: "working",
    last_activity_at_ms: now - i * 100,
  }));
}

function makeItems(count: number, now: number, includeForm: boolean): AttentionItem[] {
  return Array.from({ length: count }, (_, i) => {
    const isForm = includeForm && i === 0;
    return {
      id: isForm ? `form:root:req-${i}` : `card:root:question:${100 + i}`,
      kind: isForm ? "form" : "question",
      sessionId: "root",
      holderId: "root",
      who: "Glyph Construct",
      tag: isForm ? "form" : "reply waiting",
      glyph: "?",
      text: `Attention item ${i}`,
      timestampMs: now - i * 1000,
      tone: "warning",
      opensDialog: isForm,
      daemonDismissible: !isForm,
      dismissAllEligible: !isForm,
      bellEligible: true,
      ...(isForm ? { formRequestId: `req-${i}` } : { dismissalTarget: { stack: { revision: 100 + i } } }),
    };
  });
}

/** Mirror showThread's exact vertical layout and hitbox projection math from mj.ts. */
function layoutShowThread(opts: {
  rows: number;
  width: number;
  subCount: number;
  inputRows: number;
  items: AttentionItem[];
  locallyHiddenCount?: number;
  officerTitle?: string;
  now: number;
}) {
  const { rows, width, subCount, inputRows, items, now } = opts;
  const locallyHiddenCount = opts.locallyHiddenCount ?? 0;
  const hasAttentionItems = items.length > 0 || locallyHiddenCount > 0;
  const maxSubRows = computeThreadSubagentBudget({
    rows,
    inputRows,
    hasAttentionItems,
    maxSubagentCap: MAX_ABOARD_SUBAGENT_ROWS,
  });
  const subs = makeSubRows(subCount, "root", now);
  const aboard =
    maxSubRows > 0
      ? aboardSubagents(subs, "root", { now, stamps: new Map(), officers: new Map(), maxRows: maxSubRows })
      : { shown: [], overflow: 0, total: 0 };
  const headerLines = renderThreadHeader({
    sessionId: "9af81c3f02e8ed26db6d9521bde86dff",
    sessionTitle: "Glyph Construct",
    phase: "idle",
    officer: opts.officerTitle ? { title: opts.officerTitle, place: "Main Bridge, the conn", machine: "exocomp02" } : undefined,
    aboard,
    width,
  });
  const topRows = headerLines.length + 1;
  const maxAttentionRows = computeThreadAttentionMaxRows({
    rows,
    topRows,
    inputRows,
    hasAttentionItems,
  });
  const strip = renderAttentionStrip(items, {
    width,
    maxRows: maxAttentionRows,
    now,
    screenYOffset: 0,
    locallyHiddenCount,
  });
  const showStripTopRule = strip.lines.length > 0 && rows - topRows - strip.lines.length - inputRows - 2 >= 2;
  const stripBlockRows = strip.lines.length + (showStripTopRule ? 1 : 0);
  const room = Math.max(1, rows - topRows - stripBlockRows - inputRows - 2);
  const stripTopRuleRow = showStripTopRule ? topRows + room : null;
  const attentionStartRow = topRows + room + (showStripTopRule ? 1 : 0);
  const visibleAttentionHits = strip.hits.map((h) => ({ ...h, y: h.y + attentionStartRow }));
  const editorStartRow = attentionStartRow + strip.lines.length + 1;
  const totalRendered = headerLines.length + 1 + room + stripBlockRows + 1 + inputRows + 1;
  return {
    maxSubRows,
    headerLines,
    topRows,
    maxAttentionRows,
    strip,
    showStripTopRule,
    stripTopRuleRow,
    room,
    attentionStartRow,
    visibleAttentionHits,
    editorStartRow,
    totalRendered,
  };
}

test("row budget matrix: strip never starves across rows 12..50, 0..66 sub-agents, 1..6-row editor, and 1..9 items", () => {
  const now = 1_700_000_000_000;
  for (const rows of [12, 16, 20, 24, 30, 50]) {
    for (const subCount of [0, 3, 10, 66]) {
      for (const inputRows of [1, 3, 6]) {
        for (const itemCount of [1, 4, 9]) {
          for (const includeForm of [false, true]) {
            const items = makeItems(itemCount, now, includeForm);
            const lay = layoutShowThread({ rows, width: 100, subCount, inputRows, items, now });
            assert.ok(
              lay.strip.lines.length >= 1,
              `strip starved at rows=${rows} subs=${subCount} input=${inputRows} items=${itemCount}`,
            );
            assert.ok(lay.headerLines.length >= 1, "officer header line must never be lost");
            assert.ok(lay.room >= 1, "conversation must keep >= 1 row");
            assert.equal(
              lay.totalRendered,
              rows,
              `layout overflow/underflow at rows=${rows} subs=${subCount} input=${inputRows}: got ${lay.totalRendered}`,
            );
            assert.equal(lay.editorStartRow + inputRows, rows - 1, "editor and help must not overlap or clip");
            if (lay.stripTopRuleRow !== null) {
              assert.equal(lay.stripTopRuleRow, lay.topRows + lay.room);
              assert.equal(lay.attentionStartRow, lay.stripTopRuleRow + 1);
            }
          }
        }
        // Hidden-only recovery line also never starves.
        const hiddenOnly = layoutShowThread({ rows, width: 100, subCount, inputRows, items: [], locallyHiddenCount: 2, now });
        assert.equal(hiddenOnly.strip.lines.length, 1);
        assert.match(hiddenOnly.strip.lines[0], /2 hidden: \/attention show/);
        assert.equal(hiddenOnly.totalRendered, rows);
      }
    }
  }

  // Exact breaking point for a 6-text-line bordered pi Editor (`inputRows = 8`):
  // fixed chrome is 4 + 8 = 12 rows, so rows <= 13 cannot hold conv(1)+strip(1) (inline fallback takes over);
  // rows >= 14 shows >= 1 strip line (without top rule at 14, with top rule at >= 15).
  const tight13 = layoutShowThread({ rows: 13, width: 100, subCount: 66, inputRows: 8, items: makeItems(1, now, true), now });
  assert.equal(tight13.strip.lines.length, 0);
  const tight14 = layoutShowThread({ rows: 14, width: 100, subCount: 66, inputRows: 8, items: makeItems(1, now, true), now });
  assert.equal(tight14.strip.lines.length, 1);
  assert.equal(tight14.showStripTopRule, false);
  assert.equal(tight14.totalRendered, 14);
  const tight15 = layoutShowThread({ rows: 15, width: 100, subCount: 66, inputRows: 8, items: makeItems(1, now, true), now });
  assert.equal(tight15.strip.lines.length, 1);
  assert.equal(tight15.showStripTopRule, true);
  assert.equal(tight15.totalRendered, 15);
});

test("hit boxes with top rule map every drawn row to its item across geometries, resize, and long officer names; clicking top rule does nothing", () => {
  const now = 1_700_000_000_000;
  const items = makeItems(4, now, true);
  const longOfficer = "Commander " + "VeryLongOfficerName".repeat(6);

  for (const [rows, width, subCount, inputRows] of [
    [50, 120, 66, 3],
    [30, 80, 66, 3],
    [24, 60, 10, 6],
    [20, 110, 66, 3],
    [16, 80, 66, 3],
    [12, 80, 66, 3],
  ] as const) {
    const lay = layoutShowThread({ rows, width, subCount, inputRows, items, officerTitle: longOfficer, now });
    // Officer line always stays 1 row even with a very long officer name.
    assert.ok(lay.headerLines.length <= 1 + lay.maxSubRows + 1);
    // Clicking the top rule itself must return undefined.
    if (lay.stripTopRuleRow !== null) {
      assert.equal(findAttentionHitAtPoint(lay.visibleAttentionHits, 0, lay.stripTopRuleRow), undefined);
      assert.equal(findAttentionHitAtPoint(lay.visibleAttentionHits, Math.floor(width / 2), lay.stripTopRuleRow), undefined);
      assert.equal(findAttentionHitAtPoint(lay.visibleAttentionHits, width - 2, lay.stripTopRuleRow), undefined);
    }
    // Every drawn item row maps to its exact drawn item ID.
    for (let k = 0; k < lay.strip.visibleCount; k++) {
      const y = lay.attentionStartRow + k;
      const bodyHit = findAttentionHitAtPoint(lay.visibleAttentionHits, 2, y);
      const xHit = findAttentionHitAtPoint(lay.visibleAttentionHits, width - 2, y);
      assert.ok(bodyHit, `missing body hit at row=${y} for rows=${rows}, width=${width}`);
      assert.ok(xHit, `missing [×] hit at row=${y} for rows=${rows}, width=${width}`);
      assert.equal(bodyHit.item?.id, items[k].id);
      assert.equal(xHit.item?.id, items[k].id);
      assert.equal(xHit.action, "dismiss");
      assert.equal(bodyHit.action, items[k].opensDialog ? "primary" : "dismiss");
    }
  }
});

test("stale revision safety: locator revision bump keeps item.id for retry, while a newer reply changes item.id so retry cannot clear unseen entry", () => {
  const ROOT = "root-1";
  const sessions = new Map<string, AttentionSessionRow>([
    [
      ROOT,
      makeRow(ROOT, {
        attention: "needs_input",
        notification_dismissal: { stack: { revision: 10313 } },
        notification_card: {
          since_ms: 1000,
          badge: "needs_input",
          entries: [{ completed_ordinal: 10311, completed_at_ms: 1000, kind: "needs_input", message: "locating" }],
          dismissal: { stack: { revision: 10313 } },
          holder: null,
          form: null,
        },
      }),
    ],
  ]);
  const clicked = collectAttentionState({ sessions, decisionCards: [], rootSessionId: ROOT }).visible[0];
  assert.equal(clicked.id, `card:${ROOT}:question:10311`);

  // Case 1: Locator resolves same entry -> revision advances 10313 -> 10315, same item.id -> safe to retry once.
  sessions.set(
    ROOT,
    makeRow(ROOT, {
      attention: "needs_input",
      notification_dismissal: { stack: { revision: 10315 } },
      notification_card: {
        since_ms: 1000,
        badge: "needs_input",
        entries: [{ completed_ordinal: 10311, completed_at_ms: 1000, kind: "needs_input", message: { found: "agent:msg_1" } }],
        dismissal: { stack: { revision: 10315 } },
        holder: null,
        form: null,
      },
    }),
  );
  const freshSame = collectAttentionState({ sessions, decisionCards: [], rootSessionId: ROOT }).visible.find(
    (i) => i.id === clicked.id,
  );
  assert.ok(freshSame, "same entry with bumped locator revision must match clicked.id");
  assert.deepEqual(freshSame.dismissalTarget, { stack: { revision: 10315 } });

  // Case 2: A NEW reply finishes at ordinal 10320 between draw and click -> item.id changes -> retry MUST NOT match!
  sessions.set(
    ROOT,
    makeRow(ROOT, {
      attention: "needs_input",
      notification_dismissal: { stack: { revision: 10322 } },
      notification_card: {
        since_ms: 1000,
        badge: "needs_input",
        entries: [
          { completed_ordinal: 10311, completed_at_ms: 1000, kind: "needs_input", message: { found: "agent:msg_1" } },
          { completed_ordinal: 10320, completed_at_ms: 2000, kind: "needs_input", message: { found: "agent:msg_2" } },
        ],
        dismissal: { stack: { revision: 10322 } },
        holder: null,
        form: null,
      },
    }),
  );
  const freshNewer = collectAttentionState({ sessions, decisionCards: [], rootSessionId: ROOT }).visible.find(
    (i) => i.id === clicked.id,
  );
  assert.equal(freshNewer, undefined, "a new unseen reply arriving before click must NOT match clicked.id for retry");
});

test("bell on turn-end reply rings once after delay, skips active tmux window, and rings again on a second stack entry (matching Mjolnir TUI ItemIdentity)", async () => {
  let clock = 50_000;
  let bells = 0;
  let active = false;
  const timers: { fn: () => void; ms: number; cleared: boolean }[] = [];
  const ctrl = new BellController({
    readConfig: () => ({ mode: "terminal", bell: true, delayMs: 2000 }),
    isWindowActive: async () => active,
    writeBell: () => { bells += 1; },
    minIntervalMs: 2000,
    now: () => clock,
    setTimer: (fn, ms) => {
      const t = { fn, ms, cleared: false };
      timers.push(t);
      return t as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: (h) => { (h as unknown as { cleared: boolean }).cleared = true; },
  });

  const ROOT = "root-bell";
  const sessions = new Map<string, AttentionSessionRow>([[ROOT, makeRow(ROOT, { attention: "idle", notification_card: null })]]);
  ctrl.observe(collectAttentionState({ sessions, decisionCards: [], rootSessionId: ROOT }).visible, true);

  // Entry 1 arrives ("locating").
  sessions.set(ROOT, makeRow(ROOT, {
    attention: "needs_input",
    notification_card: {
      since_ms: clock,
      badge: "needs_input",
      entries: [{ completed_ordinal: 100, completed_at_ms: clock, kind: "needs_input", message: "locating" }],
      dismissal: { stack: { revision: 101 } },
    },
  }));
  ctrl.observe(collectAttentionState({ sessions, decisionCards: [], rootSessionId: ROOT }).visible, false);
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 2000);

  // Transitions locating -> found before delay elapses: still same ID, no extra timer.
  clock += 500;
  sessions.set(ROOT, makeRow(ROOT, {
    attention: "needs_input",
    notification_card: {
      since_ms: 50_000,
      badge: "needs_input",
      entries: [{ completed_ordinal: 100, completed_at_ms: 50_000, kind: "needs_input", message: { found: "agent:m1" } }],
      dismissal: { stack: { revision: 102 } },
    },
  }));
  ctrl.observe(collectAttentionState({ sessions, decisionCards: [], rootSessionId: ROOT }).visible, false);
  assert.equal(timers.length, 1);

  // Delay elapses -> rings ONCE.
  clock = 52_000;
  timers[0].fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(bells, 1);

  // Second stack entry arrives on the same card (ordinal 110) -> Mjolnir TUI ItemIdentity treats it as a new alert event -> rings once after delay.
  clock = 55_000;
  sessions.set(ROOT, makeRow(ROOT, {
    attention: "needs_input",
    notification_card: {
      since_ms: 50_000,
      badge: "needs_input",
      entries: [
        { completed_ordinal: 100, completed_at_ms: 50_000, kind: "needs_input", message: { found: "agent:m1" } },
        { completed_ordinal: 110, completed_at_ms: 55_000, kind: "needs_input", message: { found: "agent:m2" } },
      ],
      dismissal: { stack: { revision: 111 } },
    },
  }));
  ctrl.observe(collectAttentionState({ sessions, decisionCards: [], rootSessionId: ROOT }).visible, false);
  assert.equal(timers.length, 2);
  clock = 57_000;
  timers[1].fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(bells, 2);

  // Third stack entry while helm's own tmux window IS active -> skipped!
  active = true;
  clock = 60_000;
  sessions.set(ROOT, makeRow(ROOT, {
    attention: "needs_input",
    notification_card: {
      since_ms: 50_000,
      badge: "needs_input",
      entries: [
        { completed_ordinal: 100, completed_at_ms: 50_000, kind: "needs_input", message: { found: "agent:m1" } },
        { completed_ordinal: 110, completed_at_ms: 55_000, kind: "needs_input", message: { found: "agent:m2" } },
        { completed_ordinal: 120, completed_at_ms: 60_000, kind: "needs_input", message: { found: "agent:m3" } },
      ],
      dismissal: { stack: { revision: 121 } },
    },
  }));
  ctrl.observe(collectAttentionState({ sessions, decisionCards: [], rootSessionId: ROOT }).visible, false);
  clock = 62_000;
  timers[2].fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(bells, 2, "must skip BEL when helm's own tmux window is active");
});

test("DEFECT: notification-message fetch retry must use exponential backoff or a retry cap instead of polling every 2 s forever on null/deleted messages", () => {
  const mjSrc = readFileSync(join(HERE, "mj.ts"), "utf8");
  const stackFn = /function stackEntryNoticeText\(r: Row\)[\s\S]{0,1800}/.exec(mjSrc)?.[0] ?? "";
  const noticeFn = /function noticeText\(r: Row\)[\s\S]{0,1800}/.exec(mjSrc)?.[0] ?? "";
  assert.ok(stackFn.length > 0 && noticeFn.length > 0, "expected stackEntryNoticeText and noticeText in mj.ts");

  // Currently both noticeText and stackEntryNoticeText set a flat `noticeRetryAt.set(key, Date.now() + 2_000)`
  // on `{ text: null }` and flat `Date.now() + 5_000` on errors (including HTTP 404 deleted messages) with no
  // attempt counter, no exponential backoff, and no cap — causing 30 HTTP requests/min forever on `{ text: null }`
  // (measured live in pi PTY: 4 requests in 7 s at 0.0s, 2.03s, 4.04s, 6.05s) and 12 requests/min forever on 404.
  const hasFlat2sStack = /noticeRetryAt\.set\(key,\s*Date\.now\(\)\s*\+\s*2_000\)/.test(stackFn);
  const hasFlat2sNotice = /noticeRetryAt\.set\(key,\s*Date\.now\(\)\s*\+\s*2_000\)/.test(noticeFn);
  const hasFlat5sStack = /noticeRetryAt\.set\(key,\s*Date\.now\(\)\s*\+\s*5_000\)/.test(stackFn);
  const hasFlat5sNotice = /noticeRetryAt\.set\(key,\s*Date\.now\(\)\s*\+\s*5_000\)/.test(noticeFn);
  assert.equal(
    hasFlat2sStack || hasFlat2sNotice || hasFlat5sStack || hasFlat5sNotice,
    false,
    "noticeText/stackEntryNoticeText retries { text: null } on a flat 2 s timer (30 req/min forever) and errors/404 on a flat 5 s timer (12 req/min forever) with no exponential backoff or cap",
  );
});
