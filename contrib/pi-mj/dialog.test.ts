// node --test contrib/pi-mj/dialog.test.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { isDecisionCardOpen } from "./attention.ts";
import {
  canDockDialog,
  ChecklistDialogModel,
  computeListViewport,
  computeThreadDialogBudget,
  computeThreadSubagentBudgetForDialog,
  ConfirmDialogModel,
  createDockFlowHold,
  formatFormContextLines,
  layoutDialogTitle,
  layoutInputDialog,
  layoutTooSmallDialogFrame,
  MIN_DOCK_ROWS,
  renderTooSmallDialogLine,
  SelectDialogModel,
  TOO_SMALL_DIALOG_NOTICE,
  type DialogTheme,
} from "./dialog.ts";

const plainTheme: DialogTheme = {
  fg: (_c, t) => t,
};

function simpleWrap(text: string, width: number): string[] {
  const w = Math.max(1, width);
  if (text.length <= w) return [text];
  const out: string[] = [];
  for (let i = 0; i < text.length; i += w) {
    out.push(text.slice(i, i + w));
  }
  return out;
}

function simpleTruncate(text: string, width: number): string {
  const w = Math.max(1, width);
  return text.length <= w ? text : `${text.slice(0, Math.max(0, w - 1))}…`;
}

test("computeThreadDialogBudget keeps conversation visible across normal and small terminals", () => {
  // 120x40 with a small 8-row dialog -> dialog gets 8 rows, conversation gets 28 rows
  const normal = computeThreadDialogBudget({ rows: 40, topRows: 2, desiredDialogRows: 8 });
  assert.equal(normal.dialogRows, 8);
  assert.equal(normal.convRows, 28);
  assert.equal(2 + normal.convRows + 1 + normal.dialogRows + 1, 40);

  // 80x24 with a small 8-row dialog -> dialog gets 8 rows, conversation gets 12 rows
  const small = computeThreadDialogBudget({ rows: 24, topRows: 2, desiredDialogRows: 8 });
  assert.equal(small.dialogRows, 8);
  assert.equal(small.convRows, 12);
  assert.equal(2 + small.convRows + 1 + small.dialogRows + 1, 24);

  // 80x24 with a huge 30-row dialog -> capped so conversation keeps minConvRows (6)
  const hugeSmall = computeThreadDialogBudget({ rows: 24, topRows: 2, desiredDialogRows: 30 });
  assert.equal(hugeSmall.convRows, 6);
  assert.equal(hugeSmall.dialogRows, 14);
  assert.equal(2 + hugeSmall.convRows + 1 + hugeSmall.dialogRows + 1, 24);

  // Tiny terminal matrix: never overflows total rows and always keeps >= 1 conv row & >= 1 dialog row
  for (const rows of [8, 10, 12, 16, 20, 24, 30, 40]) {
    for (const desired of [1, 4, 10, 40]) {
      const b = computeThreadDialogBudget({ rows, topRows: 2, desiredDialogRows: desired });
      assert.ok(b.convRows >= 1, `rows=${rows} desired=${desired} convRows=${b.convRows}`);
      assert.ok(b.dialogRows >= 1, `rows=${rows} desired=${desired} dialogRows=${b.dialogRows}`);
      assert.ok(b.convRows >= b.minConvRows || rows - 4 < b.minConvRows);
      assert.ok(2 + b.convRows + 1 + b.dialogRows + 1 <= rows, `rows=${rows} overflow`);
    }
  }
});

test("computeThreadSubagentBudgetForDialog shrinks aboard sub-agents on short terminals", () => {
  assert.equal(computeThreadSubagentBudgetForDialog({ rows: 40, maxSubagentCap: 8 }), 8);
  assert.equal(computeThreadSubagentBudgetForDialog({ rows: 24, maxSubagentCap: 8 }), 4);
  assert.equal(computeThreadSubagentBudgetForDialog({ rows: 20, maxSubagentCap: 8 }), 0);
  assert.equal(computeThreadSubagentBudgetForDialog({ rows: 14, maxSubagentCap: 8 }), 0);
});

test("layoutDialogTitle wraps cleanly and preserves heading + active question when capped", () => {
  const full = layoutDialogTitle("Construct asks:\nHow to proceed?\n\n1 of 2: Strategy", 60, 10, simpleWrap);
  assert.deepEqual(full, ["Construct asks:", "How to proceed?", "", "1 of 2: Strategy"]);

  // Compacts blank lines first before eliding content
  const compact = layoutDialogTitle("Construct asks:\nHow to proceed?\n\n1 of 2: Strategy", 60, 3, simpleWrap);
  assert.deepEqual(compact, ["Construct asks:", "How to proceed?", "1 of 2: Strategy"]);

  // When still taller than maxRows, keeps first line + ellipsis + trailing lines (the field prompt)
  const longTitle = "Construct asks:\nLine 2\nLine 3\nLine 4\nLine 5\n1 of 2: Final question?";
  const capped = layoutDialogTitle(longTitle, 60, 4, simpleWrap);
  assert.deepEqual(capped, ["Construct asks:", "…", "Line 5", "1 of 2: Final question?"]);

  // Strips terminal control sequences
  const dirty = layoutDialogTitle("Hello \x1b]52;c;cHdu\x07\x1b[31mred\x1b[0m\u202e", 60, 4, simpleWrap);
  assert.deepEqual(dirty, ["Hello red"]);
});

test("computeListViewport fits without indicator when items fit and scrolls with selected index when overflowing", () => {
  assert.deepEqual(computeListViewport(4, 0, 4), { start: 0, end: 4, above: 0, below: 0, scrollable: false });
  assert.deepEqual(computeListViewport(4, 2, 10), { start: 0, end: 4, above: 0, below: 0, scrollable: false });

  // 10 items in 5 rows -> 4 visible slots + 1 scroll indicator row
  const top = computeListViewport(10, 0, 5);
  assert.deepEqual(top, { start: 0, end: 4, above: 0, below: 6, scrollable: true });

  const mid = computeListViewport(10, 5, 5);
  assert.equal(mid.scrollable, true);
  assert.ok(mid.start <= 5 && 5 < mid.end);
  assert.equal(mid.end - mid.start, 4);
  assert.equal(mid.above, mid.start);
  assert.equal(mid.below, 10 - mid.end);

  const bot = computeListViewport(10, 9, 5);
  assert.deepEqual(bot, { start: 6, end: 10, above: 6, below: 0, scrollable: true });
});

test("SelectDialogModel navigates, wraps, renders compactly, and maps hit rows accurately", () => {
  const sel = new SelectDialogModel("Construct asks:\nPick one", ["Alpha", "Beta", "Gamma"]);
  assert.equal(sel.currentOption(), "Alpha");
  sel.move(-1); // wraps to end
  assert.equal(sel.selectedIndex, 2);
  assert.equal(sel.currentOption(), "Gamma");
  sel.move(1); // wraps to start
  assert.equal(sel.selectedIndex, 0);

  const out = sel.render({ width: 60, maxRows: 10, theme: plainTheme, wrap: simpleWrap, truncate: simpleTruncate });
  assert.equal(out.scrollable, false);
  assert.match(out.help, /↑↓ navigate/);
  assert.match(out.help, /pgup\/pgdn scroll/);
  assert.equal(out.lines.length, 5);
  assert.equal(out.lines[2], " → Alpha");
  assert.equal(out.lines[3], "   Beta");
  assert.equal(out.lines[4], "   Gamma");
  assert.deepEqual(out.itemHits, [
    { dialogRow: 2, index: 0 },
    { dialogRow: 3, index: 1 },
    { dialogRow: 4, index: 2 },
  ]);

  // Many options in small maxRows -> scrolls and stays within maxRows
  const many = new SelectDialogModel("Choose", Array.from({ length: 20 }, (_, i) => `Opt ${i + 1}`));
  many.moveTo(12);
  const capped = many.render({ width: 60, maxRows: 7, theme: plainTheme, wrap: simpleWrap, truncate: simpleTruncate });
  assert.equal(capped.scrollable, true);
  assert.ok(capped.lines.length <= 7);
  assert.ok(capped.lines.some((l) => l.includes("→ Opt 13")));
  assert.ok(capped.lines[capped.lines.length - 1].includes("above"));
});

test("ChecklistDialogModel toggles items, clamps navigation, and renders within maxRows", () => {
  const cl = new ChecklistDialogModel("Pick regions", ["eu-west", "us-east", "ap-south"], "decline to answer");
  assert.equal(cl.move(-1), false);
  assert.equal(cl.move(1), true);
  assert.equal(cl.toggle(), true);
  assert.deepEqual(cl.checked, [false, true, false]);

  const out = cl.render({ width: 60, maxRows: 10, theme: plainTheme, wrap: simpleWrap, truncate: simpleTruncate });
  assert.equal(out.lines.length, 4);
  assert.equal(out.lines[1], "   [ ] eu-west");
  assert.equal(out.lines[2], " › [x] us-east");
  assert.equal(out.lines[3], "   [ ] ap-south");
  assert.match(out.help, /esc decline to answer/);
  assert.match(out.help, /pgup\/pgdn scroll/);
});

test("ConfirmDialogModel toggles Yes/No and exposes clickable hit spans", () => {
  const cf = new ConfirmDialogModel('Resume "lab"?', "It is suspended. Resuming restores its checkpoint.");
  assert.equal(cf.selected, true);
  const r1 = cf.render({ width: 80, maxRows: 6, theme: plainTheme, wrap: simpleWrap, truncate: simpleTruncate });
  assert.equal(r1.lines.length, 3);
  assert.ok(r1.lines[2].includes("→ [Yes]"));
  assert.ok(r1.lines[2].includes("  [No]"));
  assert.equal(r1.choiceHits.length, 2);
  assert.equal(r1.choiceHits[0].value, true);
  assert.equal(r1.choiceHits[1].value, false);

  cf.toggle();
  assert.equal(cf.selected, false);
  const r2 = cf.render({ width: 80, maxRows: 6, theme: plainTheme, wrap: simpleWrap, truncate: simpleTruncate });
  assert.ok(r2.lines[2].includes("  [Yes]"));
  assert.ok(r2.lines[2].includes("→ [No]"));
});

test("layoutInputDialog reserves input row and includes placeholder and scroll hints", () => {
  const res = layoutInputDialog({
    title: "Other: Type your own answer",
    placeholder: "Enter to skip",
    width: 60,
    maxRows: 4,
    theme: plainTheme,
    wrap: simpleWrap,
    truncate: simpleTruncate,
  });
  assert.deepEqual(res.titleLines, [" Other: Type your own answer"]);
  assert.match(res.help, /Enter to skip/);
  assert.match(res.help, /pgup\/pgdn scroll/);
});

test("formatFormContextLines strips control sequences and wraps long option previews", () => {
  const lines = formatFormContextLines(
    [
      {
        heading: "Options — option previews \x1b]0;bad\x07",
        text: "line 01: preview\x1b]52;c;bG9uZw==\x07\nline 02: safe\u202e",
      },
    ],
    { width: 60, theme: plainTheme, wrap: simpleWrap },
  );
  const joined = lines.join("\n");
  assert.ok(joined.includes("? Options — option previews"));
  assert.ok(joined.includes("  line 01: preview"));
  assert.ok(joined.includes("  line 02: safe"));
  assert.equal(joined.includes("bG9uZw=="), false);
  assert.equal(joined.includes("\x1b"), false);
  assert.equal(joined.includes("\u202e"), false);
});

test("dialog.ts strictly avoids cleanColored and routes all untrusted strings through display.ts cleaners", () => {
  const dir = dirname(fileURLToPath(import.meta.url));
  const src = readFileSync(join(dir, "dialog.ts"), "utf8");
  assert.match(src, /import \{ cleanLine, cleanMessage \} from "\.\/display\.ts";/);
  assert.equal((src.match(/\bcleanColored\(/g) ?? []).length, 0);
});

test("canDockDialog enforces MIN_DOCK_ROWS and header room before docking", () => {
  assert.equal(MIN_DOCK_ROWS, 6);
  assert.equal(canDockDialog(4, 2), false);
  assert.equal(canDockDialog(5, 2), false);
  assert.equal(canDockDialog(6, 2), true);
  assert.equal(canDockDialog(24, 2), true);
  assert.equal(canDockDialog(8, 6), false);
  assert.equal(canDockDialog(10, 6), true);
});

test("ConfirmDialogModel clips choiceHits strictly within narrow terminal widths", () => {
  const cf = new ConfirmDialogModel("Resume?", "Suspended.");
  for (const width of [4, 10, 14, 16, 40]) {
    const out = cf.render({ width, maxRows: 3, theme: plainTheme, wrap: simpleWrap, truncate: simpleTruncate });
    for (const hit of out.choiceHits) {
      assert.ok(hit.startX >= 0 && hit.startX < hit.endX && hit.endX <= width, `width=${width} bad hit ${JSON.stringify(hit)}`);
    }
  }
});

test("createDockFlowHold acquires, refuses concurrent flows, checks lease ownership, and releases cleanly on every exit", async () => {
  let releases = 0;
  const hold = createDockFlowHold({
    onRelease: () => {
      releases += 1;
    },
  });
  assert.equal(hold.isHeld, false);
  assert.equal(hold.holder, undefined);

  // Manual acquire, refusal, forged lease rejection, and idempotent release
  const lease1 = hold.tryAcquire("decision");
  assert.ok(lease1);
  assert.equal(hold.isHeld, true);
  assert.equal(hold.holder, "decision");
  assert.equal(hold.isOwner(lease1), true);
  assert.equal(hold.tryAcquire("form"), null);
  assert.equal(
    hold.isOwner({ owner: "decision", active: true, release() {} }),
    false,
    "forged lease must never pass isOwner",
  );
  let ranSecond = false;
  const refused = await hold.run("form", async () => {
    ranSecond = true;
    return "nope";
  });
  assert.deepEqual(refused, { acquired: false, holder: "decision" });
  assert.equal(ranSecond, false);

  lease1.release();
  lease1.release(); // idempotent
  assert.equal(hold.isHeld, false);
  assert.equal(lease1.active, false);
  assert.equal(hold.isOwner(lease1), false);
  assert.equal(releases, 1);

  // Normal return via run()
  const ok = await hold.run("form", async (lease) => {
    assert.equal(hold.isHeld, true);
    assert.equal(hold.isOwner(lease), true);
    return 42;
  });
  assert.deepEqual(ok, { acquired: true, value: 42 });
  assert.equal(hold.isHeld, false);
  assert.equal(releases, 2);

  // Abort exit via run()
  const ac = new AbortController();
  const aborted = await hold.run("form-abort", async () => {
    return await new Promise<string>((resolve) => {
      ac.signal.addEventListener("abort", () => resolve("aborted"), { once: true });
      ac.abort();
    });
  });
  assert.deepEqual(aborted, { acquired: true, value: "aborted" });
  assert.equal(hold.isHeld, false);
  assert.equal(releases, 3);

  // View close / detach resolving early
  let closeView!: () => void;
  const viewClosePromise = hold.run("form-close", async () => {
    await new Promise<void>((resolve) => {
      closeView = resolve;
    });
    return "interrupted";
  });
  assert.equal(hold.isHeld, true);
  closeView();
  assert.deepEqual(await viewClosePromise, { acquired: true, value: "interrupted" });
  assert.equal(hold.isHeld, false);
  assert.equal(releases, 4);

  // Thrown error still releases hold so next flow can acquire
  await assert.rejects(
    () =>
      hold.run("form-throw", async () => {
        throw new Error("boom");
      }),
    /boom/,
  );
  assert.equal(hold.isHeld, false);
  assert.equal(releases, 5);

  // Shutdown releaseAll() clears any active manual lease
  const leaseShut = hold.tryAcquire("copy-pick");
  assert.ok(leaseShut);
  hold.releaseAll();
  assert.equal(hold.isHeld, false);
  assert.equal(leaseShut.active, false);
  assert.equal(releases, 6);

  // Re-acquirable after every exit mode
  const finalRes = await hold.run("confirm", async () => true);
  assert.deepEqual(finalRes, { acquired: true, value: true });
  assert.equal(hold.isHeld, false);
  assert.equal(releases, 7);
});

test("renderTooSmallDialogLine and layoutTooSmallDialogFrame fit within rows and keep notice visible across tiny heights", () => {
  const notice = renderTooSmallDialogLine({ width: 80, theme: plainTheme, truncate: simpleTruncate });
  assert.ok(notice.includes(TOO_SMALL_DIALOG_NOTICE));

  const narrow = renderTooSmallDialogLine({ width: 20, theme: plainTheme, truncate: simpleTruncate });
  assert.ok(narrow.length <= 20);

  for (const rows of [1, 2, 3, 4, 5]) {
    const frame = layoutTooSmallDialogFrame({
      rows,
      headerLines: ["HEADER"],
      rule: "----",
      dialogRule: "====",
      noticeLine: notice,
      bodyLines: ["conv-1", "conv-2", "conv-3"],
      scroll: 0,
    });
    assert.ok(frame.lines.length <= rows, `rows=${rows} overflowed (${frame.lines.length})`);
    assert.ok(frame.lines.includes(notice), `rows=${rows} omitted notice: ${JSON.stringify(frame.lines)}`);
  }

  // Tall header (e.g. aboard sub-agents on an 8-row or 6-row terminal)
  for (const rows of [6, 8]) {
    const frame = layoutTooSmallDialogFrame({
      rows,
      headerLines: ["H0", "H1", "H2", "H3", "H4"],
      rule: "----",
      dialogRule: "====",
      noticeLine: notice,
      bodyLines: ["conv-1"],
      scroll: 0,
    });
    assert.ok(frame.lines.length <= rows, `tall header rows=${rows} overflowed (${frame.lines.length})`);
    assert.ok(frame.lines.includes(notice), `tall header rows=${rows} omitted notice`);
  }
});

test("isDecisionCardOpen distinguishes open vs resolved, removed, or suspended cards", () => {
  const base = {
    decision_id: "d1",
    session_id: "s1",
    status: "open",
    created_at_ms: 1,
    headline: "Approve?",
  };
  assert.equal(isDecisionCardOpen(base), true);
  assert.equal(isDecisionCardOpen({ ...base, status: "resolved" }), false);
  assert.equal(isDecisionCardOpen({ ...base, status: "dismissed" }), false);
  assert.equal(isDecisionCardOpen({ ...base, suspended: true }), false);
  assert.equal(isDecisionCardOpen(undefined), false);
});

test("mj.ts uses single-flow dockFlowHold without cross-flow dialogQueue", () => {
  const dir = dirname(fileURLToPath(import.meta.url));
  const src = readFileSync(join(dir, "mj.ts"), "utf8");
  assert.equal(src.includes("dialogQueue"), false, "cross-flow dialogQueue must be removed");
  assert.equal(src.includes("activateNextDialog"), false, "activateNextDialog must be removed");
  assert.match(src, /const dockFlowHold = createDockFlowHold\(/);
  assert.match(src, /function dockOrAsideFlow</);
  assert.match(src, /const activeDecisionWatches = new Set<\(\) => void>\(\);/);
});
