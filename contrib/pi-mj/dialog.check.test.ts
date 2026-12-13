// Checker regression tests proving defects in pi-mj docked dialogs (#181).
// Run: node --test contrib/pi-mj/dialog.check.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ChecklistDialogModel,
  computeThreadDialogBudget,
  ConfirmDialogModel,
  layoutInputDialog,
  SelectDialogModel,
  type DialogTheme,
} from "./dialog.ts";
import { createThreadOverlayGate } from "./elicitation.ts";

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

test("DEFECT: SelectDialogModel.render with maxRows=1 must keep the selected option visible and keep itemHits in bounds", () => {
  const sel = new SelectDialogModel("Pick one", ["Alpha", "Beta", "Gamma"]);
  sel.moveTo(1);
  const out = sel.render({
    width: 60,
    maxRows: 1,
    theme: plainTheme,
    wrap: simpleWrap,
    truncate: simpleTruncate,
  });
  assert.ok(out.lines.length <= 1, `expected <= 1 line, got ${out.lines.length}`);
  assert.ok(
    out.lines.some((line) => line.includes("Beta")),
    `selected option "Beta" was cut off screen: ${JSON.stringify(out.lines)}`,
  );
  for (const hit of out.itemHits) {
    assert.ok(
      hit.dialogRow >= 0 && hit.dialogRow < out.lines.length,
      `itemHit dialogRow=${hit.dialogRow} out of bounds for lines.length=${out.lines.length}`,
    );
  }
});

test("DEFECT: ChecklistDialogModel.render with maxRows=1 must keep the selected item visible and keep itemHits in bounds", () => {
  const cl = new ChecklistDialogModel("Pick regions", ["eu-west", "us-east", "ap-south"]);
  cl.move(1);
  const out = cl.render({
    width: 60,
    maxRows: 1,
    theme: plainTheme,
    wrap: simpleWrap,
    truncate: simpleTruncate,
  });
  assert.ok(out.lines.length <= 1, `expected <= 1 line, got ${out.lines.length}`);
  assert.ok(
    out.lines.some((line) => line.includes("us-east")),
    `selected item "us-east" was cut off screen: ${JSON.stringify(out.lines)}`,
  );
  for (const hit of out.itemHits) {
    assert.ok(
      hit.dialogRow >= 0 && hit.dialogRow < out.lines.length,
      `itemHit dialogRow=${hit.dialogRow} out of bounds for lines.length=${out.lines.length}`,
    );
  }
});

test("DEFECT: ConfirmDialogModel.render must respect maxRows=1 without overflowing caller row budget", () => {
  const cf = new ConfirmDialogModel('Resume "lab"?', "It is suspended.");
  const out = cf.render({
    width: 60,
    maxRows: 1,
    theme: plainTheme,
    wrap: simpleWrap,
    truncate: simpleTruncate,
  });
  assert.ok(out.lines.length <= 1, `ConfirmDialogModel overflowed maxRows=1: got ${out.lines.length} lines`);
  assert.ok(
    out.lines.some((line) => line.includes("[Yes]") && line.includes("[No]")),
    `Yes/No choices missing at maxRows=1: ${JSON.stringify(out.lines)}`,
  );
  for (const hit of out.choiceHits) {
    assert.ok(
      hit.dialogRow >= 0 && hit.dialogRow < out.lines.length,
      `choiceHit dialogRow=${hit.dialogRow} out of bounds for lines.length=${out.lines.length}`,
    );
  }
});

test("DEFECT: layoutInputDialog with maxRows=1 must leave a row for the Input widget", () => {
  const laid = layoutInputDialog({
    title: "Enter your custom answer",
    placeholder: "Enter to skip",
    width: 60,
    maxRows: 1,
    theme: plainTheme,
    wrap: simpleWrap,
    truncate: simpleTruncate,
  });
  // mj.ts renders `[...laid.titleLines, ...inputLines].slice(0, maxRows)` where inputLines has 1 row.
  assert.ok(
    laid.titleLines.length + 1 <= 1,
    `layoutInputDialog left 0 rows for Input at maxRows=1 (titleLines.length=${laid.titleLines.length})`,
  );
});

test("DEFECT: computeThreadDialogBudget must not overflow terminal height on tiny terminals or tall headers", () => {
  for (const { rows, topRows } of [
    { rows: 5, topRows: 2 },
    { rows: 8, topRows: 6 },
  ]) {
    const b = computeThreadDialogBudget({ rows, topRows, desiredDialogRows: 4 });
    const total = topRows + b.convRows + 1 + b.dialogRows + 1;
    assert.ok(
      total <= rows,
      `budget overflowed rows=${rows} (topRows=${topRows}): conv=${b.convRows}, dialog=${b.dialogRows}, total=${total}`,
    );
  }
});

test("DEFECT: ThreadOverlayGate.aside({ hideOverlay: false }) must hide a later-mounted overlay if the original overlay unmounted mid-scope", async () => {
  const gate = createThreadOverlayGate({ schedule: (fn) => fn() });
  let hidden1 = false;
  let hidden2 = false;
  const h1 = {
    setHidden(v: boolean) {
      hidden1 = v;
    },
  };
  const h2 = {
    setHidden(v: boolean) {
      hidden2 = v;
    },
  };

  gate.mount(h1);

  let release!: () => void;
  const scope = gate.aside(
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    { hideOverlay: false },
  );

  // Scope started docked on h1, so h1 stays visible.
  assert.equal(hidden1, false);
  assert.equal(gate.isAside, true);

  // Mid-scope, h1 unmounts (e.g. user pressed F1 / detached while GET /elicitations was in flight),
  // so the scope must fall back to pi's native dialog.
  gate.unmount(h1);

  // While the native dialog is still open, a new thread overlay mounts (e.g. home() after closing F1).
  // The gate must hide h2 so the fullscreen thread overlay cannot cover the open native dialog.
  gate.mount(h2);
  assert.equal(hidden2, true, "newly mounted overlay was NOT hidden while an aside scope was active after unmount");

  release();
  await scope;
  assert.equal(hidden2, false);
});
