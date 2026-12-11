// Checker tests for Backlog #153 (tool-calls: tools.ts, thread.ts, mj.ts).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { routeThreadMouse } from "./thread.ts";
import {
  extractToolMeta,
  findToolAtPoint,
  formatToolDetail,
  projectToolHits,
  renderToolDetailOverlay,
  renderToolRow,
  resolveEntryTools,
  type ToolCallDetailWire,
  type ToolCallMeta,
  type ToolCallRef,
} from "./tools.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TOOLS_SRC = fs.readFileSync(path.join(__dirname, "tools.ts"), "utf8");
const ESC = "\x1b";
const BEL = "\x07";
const ST = `${ESC}\\`;
const CONTROL_ANY = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

test("DEFECT: formatToolDetail must render real Mjolnir DiffPatch ({ text, insertions, deletions, created, truncated })", () => {
  // Exact wire shape emitted by both Rust (mj-core/src/diff.rs:53) and Go 3.3.0 (go/internal/core/diff.go:66)
  // and verified live on Construct Write, b36d1ce3 write_file, and 897a3c9a edit_file.
  const detail = {
    status: "full" as const,
    stable_id: "tool:edit-1",
    call: {
      name: "edit_file",
      kind: "edit",
      status: "completed",
      locations: [{ path: "contrib/pi-mj/header.ts" }],
      rawInput: { Path: "contrib/pi-mj/header.ts" },
    },
    diffs: [
      {
        text: "--- a/contrib/pi-mj/header.ts\n+++ b/contrib/pi-mj/header.ts\n@@ -1,2 +1,2 @@\n-const oldVal = 1;\n+const newVal = 2;\n",
        insertions: 1,
        deletions: 1,
      },
    ],
    terminal_outputs: [],
  } as unknown as ToolCallDetailWire;

  const tool: ToolCallRef = {
    key: "tool:edit-1",
    stableId: "tool:edit-1",
    position: 42,
    entryId: 42,
    summary: "edit contrib/pi-mj/header.ts",
    toolName: "edit_file",
    status: "completed",
  };

  const formatted = formatToolDetail({ sessionId: "9af81c3f02e8ed26", tool, detail });
  const hasDiffHeading = formatted.lines.some((l) => l.tone === "accent" && l.text.startsWith("Diff"));
  assert.ok(
    hasDiffHeading && formatted.plainText.includes("-const oldVal = 1;") && formatted.plainText.includes("+const newVal = 2;"),
    `expected Diff section with unified patch lines from DiffPatch.text, got headings=${JSON.stringify(
      formatted.lines.filter((l) => l.tone === "accent").map((l) => l.text),
    )}`,
  );
});

test("DEFECT: multi-line OSC 52 / DCS payload in tool output must not leak payload text across lines", () => {
  const detail: ToolCallDetailWire = {
    status: "full",
    stable_id: "tool:hostile-1",
    call: {
      name: "Bash",
      kind: "execute",
      status: "completed",
      rawInput: { command: `echo ${ESC}]52;c;cHduZWQ=${BEL}ok\u202e\x00\tcol` },
    },
    terminal_outputs: [
      {
        terminal_id: "t1",
        exit_code: 0,
        output: `line1${ESC}]52;c;cHdu\nZWQ=${BEL}after\r\n${ESC}P1$qm\nLEAKED_DCS${ST}done\t\u202e\x00\x9b2J`,
      },
    ],
  };
  const tool: ToolCallRef = {
    key: "tool:hostile-1",
    stableId: "tool:hostile-1",
    position: 10,
    entryId: 10,
    summary: `$ echo ${ESC}[31mred${ESC}[0m${ESC}]52;c;ZXZpbA==${ST}`,
    toolName: "Bash",
    status: "completed",
  };
  const formatted = formatToolDetail({ sessionId: `9af8${ESC}[2J1c3f`, tool, detail });
  // No control characters may survive anywhere in plainText or overlay lines.
  assert.doesNotMatch(formatted.plainText, CONTROL_ANY);
  assert.ok(!formatted.plainText.includes("cHduZWQ="));
  assert.ok(!formatted.plainText.includes("ZXZpbA=="));
  // Multi-line OSC 52 / DCS payloads must also be stripped whole (splitCleanLines currently splits before cleanLine).
  assert.ok(!formatted.plainText.includes("ZWQ="), `multi-line OSC 52 payload leaked: ${JSON.stringify(formatted.plainText)}`);
  assert.ok(!formatted.plainText.includes("LEAKED_DCS"), `multi-line DCS payload leaked: ${JSON.stringify(formatted.plainText)}`);

  const overlay = renderToolDetailOverlay(formatted, { width: 80, rows: 24, scroll: 0 });
  for (const line of overlay.lines) {
    assert.doesNotMatch(stripAnsi(line), CONTROL_ANY);
  }
});

test("wrapped chip click hit-testing and mouse pass-through for non-chip clicks", () => {
  const chips: ToolCallRef[] = [
    { key: "t1", stableId: "t1", position: 1, entryId: 1, summary: "$ git status --short", toolName: "Bash", status: "completed" },
    { key: "t2", stableId: "t2", position: 2, entryId: 1, summary: "read contrib/pi-mj/header.ts", toolName: "Read", status: "completed" },
    { key: "t3", stableId: "t3", position: 3, entryId: 1, summary: "mcp 日本語テスト tool", toolName: "say", status: "failed", outputIsError: true },
  ];
  const rendered = renderToolRow(chips, { width: 55 });
  assert.ok(rendered.lines.length >= 2, "expected chips to wrap onto multiple lines at width 55");

  const bodyHits = rendered.hits.map((h) => ({ bodyLine: 5 + h.lineOffset, startX: h.startX, endX: h.endX, tool: h.tool }));
  // Viewport: topRows=3, room=10, from=4 (so bodyLine 4 is replaced by "… 4 lines above", bodyLine 5 -> screenY 4).
  const screenHits = projectToolHits(bodyHits, { topRows: 3, room: 10, from: 4, padTop: 0, hasAboveBanner: true });
  assert.equal(screenHits.length, 3);
  for (const h of screenHits) {
    assert.equal(findToolAtPoint(screenHits, h.startX, h.screenY)?.key, h.tool.key);
    assert.equal(findToolAtPoint(screenHits, h.endX - 1, h.screenY)?.key, h.tool.key);
    assert.equal(findToolAtPoint(screenHits, h.endX, h.screenY), undefined);
  }
  // Click on chip hits; click on empty area returns undefined so selection/links/paste stay untouched.
  let opened: string | null = null;
  const hitRes = routeThreadMouse(
    { type: "click", button: "left", x: screenHits[2].startX + 1, y: screenHits[2].screenY },
    { editorStartRow: 15, editorHeight: 2 },
    {
      onWheel: () => false,
      onClick: (e) => {
        const hit = findToolAtPoint(screenHits, e.x, e.y);
        if (!hit) return false;
        opened = hit.key;
        return true;
      },
    },
  );
  assert.deepEqual(hitRes, { handled: true, render: true });
  assert.equal(opened, "t3");

  const missRes = routeThreadMouse(
    { type: "click", button: "left", x: 0, y: 3 },
    { editorStartRow: 15, editorHeight: 2 },
    {
      onWheel: () => false,
      onClick: (e) => Boolean(findToolAtPoint(screenHits, e.x, e.y)),
    },
  );
  assert.equal(missRes, undefined);
});

test("extractToolMeta drops output blobs, tools.ts writes nothing to disk, and grouped streaks unpack cleanly", () => {
  const bigOutput = "SECRET_TOKEN_XYZ ".repeat(5000);
  const meta = extractToolMeta({
    seq: 101,
    position: 100,
    stable_id: "tool:mcp-1",
    role: "tool",
    created_at_ms: 1000,
    last_changed_at_ms: 2500,
    body: {
      call: {
        name: "mcp__mj-agents__spawn_worker",
        kind: "other",
        status: "running",
        rawInput: { task_name: "audit-worker", prompt: "A".repeat(10_000) },
        rawOutput: { secret: bigOutput },
        content: [{ type: "text", text: bigOutput }],
      },
      terminal_outputs: [{ terminal_id: "t1", output: bigOutput }],
      presentation: { output_line_count: 500, output_is_error: false },
    },
  });
  const serialized = JSON.stringify(meta);
  assert.ok(!serialized.includes("SECRET_TOKEN_XYZ"), "output blobs must not be retained in ToolCallMeta");
  assert.ok(serialized.length < 512, `ToolCallMeta too large: ${serialized.length} bytes`);
  assert.equal(meta.shortName, "spawn_worker");
  assert.equal(meta.summary, "spawn_worker audit-worker");

  // Grouped streak unpacking with running + failed + unavailable detail.
  const byId = new Map<string, ToolCallMeta>([[meta.stableId, meta]]);
  const byPos = new Map<number, ToolCallMeta>([[meta.position, meta]]);
  const unpacked = resolveEntryTools(
    { id: 100, role: "tool", label: "Tool", lines: ["spawn_worker;"], tool_status: "running" },
    null,
    byId,
    byPos,
  );
  assert.equal(unpacked.length, 1);
  assert.equal(unpacked[0].stableId, "tool:mcp-1");
  assert.equal(unpacked[0].status, "running");

  const unavail = formatToolDetail({
    sessionId: "9af81c3f",
    tool: unpacked[0],
    detail: { status: "unavailable", stable_id: "tool:mcp-1", unavailable_reason: "archived" },
  });
  assert.ok(unavail.plainText.includes("archived"));

  // tools.ts must perform zero disk writes or console logging.
  assert.doesNotMatch(TOOLS_SRC, /\bnode:fs\b|\bwriteFile|\bappendFile|\bconsole\./);
});
