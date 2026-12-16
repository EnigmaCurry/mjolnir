// Independent checker tests for #203 (clickable aboard sub-agent rows + Esc return stack).
// node --test contrib/pi-mj/subagent-click.check.test.ts

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { cleanLine, cleanName, cleanOfficer, cleanRow } from "./display.ts";
import {
  aboardSubagents,
  displayWidth,
  findSubagentHitAtPoint,
  formatReturnHint,
  MAX_RETURN_TITLE_COLS,
  PLAIN_THEME,
  renderThreadHeader,
  renderThreadHeaderWithHits,
  sessionDisplayLabel,
  SUBAGENT_CLICK_HINT,
  ThreadReturnStack,
  type ShipOfficer,
  type SubagentRow,
} from "./header.ts";
import { findAttentionHitAtPoint, renderAttentionStrip, type AttentionItem } from "./attention.ts";
import { routeThreadMouse, unescapeHandoverCommand, type ThreadMouseEvent } from "./thread.ts";

const ESC = "\x1b";
const CONTROL_ONE_LINE = /[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
const T0 = 1_796_952_530_000;
const DIR = dirname(fileURLToPath(import.meta.url));
const MJ_SRC = readFileSync(join(DIR, "mj.ts"), "utf8");

function subRow(id: string, parentId: string, overrides: Partial<SubagentRow> = {}): SubagentRow {
  return {
    id,
    title: overrides.title ?? id,
    state: overrides.state ?? "running",
    lifecycle: overrides.lifecycle ?? "live",
    chat_phase: overrides.chat_phase ?? "running",
    subagent_parent_id: parentId,
    last_activity_at_ms: T0,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 1. Defect reproductions
// ---------------------------------------------------------------------------

test("DEFECT 1: mj.ts how.kind==='subagent' must not restore stale returnStack when attached switched to another session mid-flight", () => {
  // Extract the `if (live && attached?.id !== how.id)` fallback block in showThread.
  const m = MJ_SRC.match(
    /if \(live && attached\?\.id !== how\.id\) \{([\s\S]*?)return;\s*\}/,
  );
  assert.ok(m, "expected attached?.id !== how.id guard in showThread");
  const block = m[1];
  // `returnStack.restore(prevEntries)` must only run when `!attached` (we are restoring
  // the originating parent because nothing else took over). Running it unconditionally
  // re-injects stale parent entries into a session opened concurrently via F1 or /mj attach.
  const restoreIdx = block.indexOf("returnStack.restore(prevEntries)");
  const notAttachedIdx = block.indexOf("if (!attached");
  assert.ok(restoreIdx >= 0 && notAttachedIdx >= 0, "expected restore and !attached branch");
  assert.ok(
    restoreIdx > notAttachedIdx,
    "returnStack.restore(prevEntries) runs unconditionally before checking `!attached`, poisoning concurrent F1 / /mj attach views",
  );
});

test("DEFECT 2: mj.ts how.kind==='back' catch path must release() and clear returnStack before falling back to home(ctx)", () => {
  const m = MJ_SRC.match(
    /catch \(e\) \{\s*notify\(ctx, `mj: could not return to \$\{target\.title\}:[\s\S]*?\}\s*\} else if \(popped\.skipped\.length > 0\)/,
  );
  assert.ok(m, "expected catch block in how.kind === 'back'");
  const catchBlock = m[0];
  // If follow(ctx, target.sessionId) throws after attachTo() set `attached` to target (!== ROOT),
  // home(ctx) exits early at `if (attached && attached.id !== ROOT) return;` stranding an MJ_PI_ROOT
  // console at pi's prompt, and in plain pi (`!ROOT`) any remaining ancestors stay stale on returnStack.
  assert.match(
    catchBlock,
    /returnStack\.clear\(\)/,
    "catch path in how.kind === 'back' leaves remaining ancestors on returnStack when falling back to home(ctx)",
  );
  assert.match(
    catchBlock,
    /release\(\)/,
    "catch path in how.kind === 'back' does not release() a half-attached target before calling home(ctx)",
  );
});

test("DEFECT 3: mj.ts dockFlowHold.onRelease must trigger threadRedraw so [open] and hitboxes recover after dock release", () => {
  const m = MJ_SRC.match(/const dockFlowHold = createDockFlowHold\(\{([\s\S]*?)\}\);/);
  assert.ok(m, "expected createDockFlowHold call in mj.ts");
  const body = m[1];
  // render() computes `clickable: !activeDialog && !overlayGate.isHidden && !dockFlowHold.isHeld`,
  // and in dockOrAsideFlow both host.setFormContext([]) and overlayGate.aside's onRestore fire
  // BEFORE dockFlowHold.run's finally calls lease.release(). Without threadRedraw?.() in onRelease,
  // any render scheduled while dockFlowHold.isHeld is still true leaves [open] hidden and
  // visibleSubagentHits empty until an unrelated event forces a redraw.
  assert.match(
    body,
    /threadRedraw\?\.\(\)/,
    "dockFlowHold.onRelease omits threadRedraw?.() even though render() gates clickable on !dockFlowHold.isHeld",
  );
});

test("DEFECT 4: formatReturnHint must respect maxHintCols even on ultra-narrow widths (< 16 cols)", () => {
  const out14 = formatReturnHint("Glyph Construct", 14);
  assert.ok(
    displayWidth(out14) <= 14,
    `formatReturnHint("Glyph Construct", 14) returned ${displayWidth(out14)} cols (> 14): ${JSON.stringify(out14)}`,
  );
  const out10 = formatReturnHint("Glyph Construct", 10);
  assert.ok(
    displayWidth(out10) <= 10,
    `formatReturnHint("Glyph Construct", 10) returned ${displayWidth(out10)} cols (> 10): ${JSON.stringify(out10)}`,
  );
});

test("DEFECT 5: mj.ts how.kind==='subagent' must clear returnStack (not restore prevEntries) when parent is also gone before calling home(ctx)", () => {
  const m = MJ_SRC.match(
    /catch \(e\) \{\s*const msg = `could not open[\s\S]*?await home\(ctx\);\s*\}\s*return;\s*\}/,
  );
  assert.ok(m, "expected catch block in how.kind === 'subagent'");
  const elsePart = m[0].split("} else {")[1] ?? "";
  // When parent `a.id` is gone and we fall back to `home(ctx)`, in plain pi (`!ROOT`) or
  // when `ROOT` is also gone `home(ctx)` returns immediately without clearing `returnStack`,
  // leaving restored `prevEntries` stale while detached at pi's prompt.
  assert.match(
    elsePart,
    /returnStack\.clear\(\)/,
    "subagent catch fallback to home(ctx) leaves restored prevEntries on returnStack when !ROOT or ROOT is gone",
  );
});

// ---------------------------------------------------------------------------
// 2. Hitbox accuracy, wide/CJK/emoji, height invariance, and clickable=false parity
// ---------------------------------------------------------------------------

test("renderThreadHeaderWithHits: hitbox columns match actual rendered glyphs across widths 3..140 with CJK, emoji, and overflow", () => {
  const parent = "9af81c3f02e8ed26db6d9521bde86dff";
  const rows: SubagentRow[] = [
    subRow("sub-cjk", parent, {
      title: "日本語の長いタスク説明 🚀 テスト",
      subagent_task_name: "漢字ワーカー🔥",
      last_activity_at_ms: T0,
    }),
    subRow("sub-short", parent, {
      title: "🚀",
      attention: "needs_input",
      chat_phase: "idle",
      subagent_task_name: "a",
      last_activity_at_ms: T0 - 1_000,
    }),
    subRow("sub-notask", parent, {
      title: "",
      state: "parked",
      chat_phase: "idle",
      subagent_task_name: "b",
      last_activity_at_ms: T0 - 2_000,
    }),
    ...Array.from({ length: 8 }, (_, i) =>
      subRow(`extra-${i}`, parent, {
        title: `Extra ${i}`,
        subagent_task_name: `extra-${i}`,
        last_activity_at_ms: T0 - 3_000 - i * 100,
      }),
    ),
  ];
  const officers = new Map<string, ShipOfficer>([["sub-cjk", { title: "漢字漢字漢字漢字" }]]);
  const aboard = aboardSubagents(rows, parent, {
    now: T0,
    officers,
    shipAboard: null,
    workTimes: (r) => (r.id === "sub-notask" ? { turn: "", total: "", tokens: "" } : { turn: "1m", total: "5m", tokens: "12.0k" }),
    models: (r) => (r.id === "sub-cjk" ? "gemini-4-neon" : ""),
  });
  assert.equal(aboard.shown.length, 7);
  assert.equal(aboard.overflow, 4);

  for (let width = 3; width <= 140; width++) {
    const clickableRes = renderThreadHeaderWithHits({
      sessionId: parent,
      sessionTitle: "Glyph Construct",
      phase: "working",
      officer: { title: "Glyph Construct" },
      aboard,
      width,
      screenYOffset: 2,
      clickable: true,
      theme: PLAIN_THEME,
    });
    const nonClickableLines = renderThreadHeader({
      sessionId: parent,
      sessionTitle: "Glyph Construct",
      phase: "working",
      officer: { title: "Glyph Construct" },
      aboard,
      width,
      clickable: false,
      theme: PLAIN_THEME,
    });
    // Height never grows when clickable is enabled.
    assert.equal(clickableRes.lines.length, nonClickableLines.length, `height changed at width ${width}`);
    // Header line (y=2) and overflow line (y=2+8) never have hits.
    assert.equal(clickableRes.hits.filter((h) => h.y === 2).length, 0);
    assert.equal(clickableRes.hits.filter((h) => h.y === 2 + aboard.shown.length + 1).length, 0);

    for (let rowIdx = 1; rowIdx <= aboard.shown.length; rowIdx++) {
      const line = clickableRes.lines[rowIdx];
      const lineW = displayWidth(line);
      assert.ok(lineW <= width, `overflow at width=${width} row=${rowIdx}: ${line}`);
      const rowHits = clickableRes.hits.filter((h) => h.y === 2 + rowIdx);
      const hasHint = line.endsWith(SUBAGENT_CLICK_HINT);
      if (hasHint) {
        const withoutHint = line.slice(0, line.length - SUBAGENT_CLICK_HINT.length);
        const expectedLeftEnd = displayWidth(withoutHint.trimEnd());
        const expectedHintStart = displayWidth(withoutHint);
        assert.equal(rowHits.length, 2, `expected 2 hits at width=${width} row=${rowIdx}`);
        assert.equal(rowHits[0].startX, 2);
        assert.equal(rowHits[0].endX, expectedLeftEnd);
        assert.equal(rowHits[1].startX, expectedHintStart);
        assert.equal(rowHits[1].endX, lineW);
        // Blank gap between row text and [open] is strictly un-clickable.
        for (let gx = expectedLeftEnd; gx < expectedHintStart; gx++) {
          assert.equal(findSubagentHitAtPoint(clickableRes.hits, gx, 2 + rowIdx), undefined);
        }
      } else {
        const expectedLeftEnd = displayWidth(line.trimEnd());
        assert.equal(rowHits.length, 1, `expected 1 hit at width=${width} row=${rowIdx}`);
        assert.equal(rowHits[0].startX, Math.min(2, expectedLeftEnd));
        assert.equal(rowHits[0].endX, expectedLeftEnd);
      }
      // Every hit is keyed to the exact sub-agent drawn on that row.
      for (const h of rowHits) {
        assert.equal(h.sessionId, aboard.shown[rowIdx - 1].id);
      }
    }
  }
});

// ---------------------------------------------------------------------------
// 3. Adversarial sanitization (OSC 8, OSC 52, BEL, CSI, DCS, bidi, newlines)
// ---------------------------------------------------------------------------

test("adversarial escapes in return labels, hints, stack titles, and sub-agent hit names are completely stripped", () => {
  const payloads = [
    `${ESC}]52;c;cHduZWQ=\x07`,
    `${ESC}]52;p;ZXZpbA==${ESC}\\`,
    `${ESC}]8;;https://evil.invalid${ESC}\\link${ESC}]8;;${ESC}\\`,
    `${ESC}[2J${ESC}[31m`,
    `${ESC}P1$qm${ESC}\\`,
    "\nsecond\r\nthird\tfourth\x00\x7f\x9b2J",
    "\u202e\u2066\u2069\u200f\u200e\u061c",
  ];
  for (const hostile of payloads) {
    const off = cleanOfficer({ title: `Lt. ${hostile} Hale` });
    const row = cleanRow(subRow("sub-hostile", "root-1", { title: `Task ${hostile}`, subagent_task_name: `W ${hostile}` }));
    const aboard = aboardSubagents([row], "root-1", {
      now: T0,
      officers: new Map([["sub-hostile", off]]),
      shipAboard: new Set(["sub-hostile"]),
    });
    const rendered = renderThreadHeaderWithHits({
      sessionId: "root-1",
      sessionTitle: `Root ${hostile}`,
      phase: "working",
      officer: off,
      aboard,
      width: 120,
      clickable: true,
      theme: PLAIN_THEME,
    });
    for (const line of rendered.lines) {
      assert.doesNotMatch(line, CONTROL_ONE_LINE);
      assert.ok(!line.includes("cHduZWQ=") && !line.includes("ZXZpbA==") && !line.includes("evil.invalid"));
    }
    for (const hit of rendered.hits) {
      assert.doesNotMatch(hit.name, CONTROL_ONE_LINE);
      assert.ok(!hit.name.includes("cHduZWQ=") && !hit.name.includes("ZXZpbA==") && !hit.name.includes("evil.invalid"));
    }

    const label = sessionDisplayLabel({ id: `id${hostile}`, officerTitle: `Off ${hostile}` });
    assert.doesNotMatch(label, CONTROL_ONE_LINE);
    assert.ok(!label.includes("cHduZWQ=") && !label.includes("evil.invalid"));

    const hint = formatReturnHint(`Parent ${hostile}`, 80);
    assert.doesNotMatch(hint, CONTROL_ONE_LINE);
    assert.ok(displayWidth(hint) <= displayWidth("esc back to ") + MAX_RETURN_TITLE_COLS);

    const stack = new ThreadReturnStack();
    stack.push({ sessionId: "p1", title: `Stack ${hostile}` }, "c1");
    assert.doesNotMatch(stack.peek()!.title, CONTROL_ONE_LINE);
    const flash = cleanLine(`${stack.peek()!.title} is gone`);
    assert.doesNotMatch(flash, CONTROL_ONE_LINE);
  }
});

// ---------------------------------------------------------------------------
// 4. Mouse routing: sub-agent hits + attention hits + non-left/wheel/drag
// ---------------------------------------------------------------------------

test("routeThreadMouse: sub-agent click, attention click, wheel, drag, and right/middle clicks do not interfere", () => {
  const parent = "parent-1";
  const aboard = aboardSubagents([subRow("sub-1", parent, { title: "Work" })], parent, {
    now: T0,
    shipAboard: new Set(["sub-1"]),
  });
  const header = renderThreadHeaderWithHits({
    sessionId: parent,
    sessionTitle: "Root",
    phase: "working",
    aboard,
    width: 100,
    clickable: true,
    theme: PLAIN_THEME,
  });
  const item: AttentionItem = {
    id: "q:parent-1:1",
    sessionId: parent,
    who: "Root",
    kind: "question",
    tag: "reply waiting",
    glyph: "?",
    tone: "warning",
    text: "Need answer?",
    createdAtMs: T0 - 1000,
    dismissKind: "notification",
    dismissTarget: { read_through: 1 },
  };
  const strip = renderAttentionStrip([item], { width: 100, maxRows: 4, now: T0, screenYOffset: 10 });
  const events: string[] = [];
  const makeEv = (overrides: Partial<ThreadMouseEvent>): ThreadMouseEvent => ({
    type: "click",
    button: "left",
    x: 4,
    y: 1,
    screenX: 4,
    screenY: 1,
    width: 100,
    height: 20,
    shift: false,
    alt: false,
    ctrl: false,
    ...overrides,
  });
  const dispatch = (ev: ThreadMouseEvent) =>
    routeThreadMouse(
      ev,
      { editorStartRow: 12, editorHeight: 3 },
      {
        onWheel: () => {
          events.push("wheel");
          return true;
        },
        onClick: (e) => {
          const sub = findSubagentHitAtPoint(header.hits, e.x, e.y);
          if (sub) {
            events.push(`sub:${sub.sessionId}`);
            return true;
          }
          const attn = findAttentionHitAtPoint(strip.hits, e.x, e.y);
          if (attn) {
            events.push(`attn:${attn.action}`);
            return true;
          }
          return false;
        },
      },
    );

  // Left click on sub-agent row -> consumed once by sub-agent handler.
  assert.deepEqual(dispatch(makeEv({ x: 4, y: 1 })), { handled: true, render: true });
  // Left click on attention row -> consumed once by attention handler.
  assert.deepEqual(dispatch(makeEv({ x: 4, y: 10 })), { handled: true, render: true });
  // Right click, middle click, and drag on sub-agent row -> ignored (returns undefined).
  assert.equal(dispatch(makeEv({ button: "right", x: 4, y: 1 })), undefined);
  assert.equal(dispatch(makeEv({ button: "middle", x: 4, y: 1 })), undefined);
  assert.equal(dispatch(makeEv({ type: "drag", button: "left", x: 4, y: 1 })), undefined);
  // Wheel on sub-agent row -> scrolls, never clicks sub-agent.
  assert.deepEqual(dispatch(makeEv({ type: "wheel", button: "none", wheelDelta: -3, x: 4, y: 1 })), {
    handled: true,
    render: true,
  });
  assert.deepEqual(events, ["sub:sub-1", "attn:dismiss", "wheel"]);
});

// ---------------------------------------------------------------------------
// 5. /back & handover non-collision
// ---------------------------------------------------------------------------

test("/back does not collide with //NAME handover escaping or #201 exact single-line commands", () => {
  assert.equal(unescapeHandoverCommand("//back"), null);
  assert.equal(unescapeHandoverCommand("//backlog"), "/backlog");
  assert.equal(unescapeHandoverCommand("//backlog pick #203"), "/backlog pick #203");
  assert.equal(unescapeHandoverCommand("//memory"), "/memory");
  // /back was already in editor.onSubmit before #203; it is now split from /detach into end({ kind: "back" }).
  assert.match(MJ_SRC, /if \(\["\/detach", "\/mj detach"\]\.includes\(text\)\)/);
  assert.match(MJ_SRC, /if \(\["\/back", "\/exit"\]\.includes\(text\)\)/);
});
