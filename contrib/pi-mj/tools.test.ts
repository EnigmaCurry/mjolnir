// node --test contrib/pi-mj/tools.test.ts (node 23.6 or later: it runs TypeScript itself)
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { displayWidth } from "./header.ts";
import { historyItemToEntry, routeThreadMouse, type ThreadMouseEvent } from "./thread.ts";
import {
  compactFilePath,
  cycleToolSelection,
  diffLineTone,
  extractDiffPath,
  extractToolMeta,
  findToolAtPoint,
  formatToolDetail,
  formatToolDuration,
  MAX_TOOL_DETAIL_BYTES,
  MAX_TOOL_DETAIL_CACHE,
  MAX_TOOL_DETAIL_LINES,
  projectToolHits,
  renderToolDetailOverlay,
  renderToolRow,
  resolveEntryTools,
  scrollForBodyLine,
  shortToolName,
  shouldStopToolMetaPaging,
  summarizeToolCall,
  ToolDetailCache,
  transcriptHintCommand,
  type ToolCallDetailWire,
  type ToolCallMeta,
  type ToolCallRef,
  type ToolTranscriptItemWire,
} from "./tools.ts";

const ESC = "\x1b";
const BEL = "\x07";
const ST = `${ESC}\\`;
const HOSTILE = [
  `${ESC}]52;c;cHduZWQ=${BEL}`,
  `${ESC}]8;;https://evil.example/${ST}click${ESC}]8;;${ST}`,
  `${ESC}]0;pwned-title${BEL}`,
  `${ESC}[2J${ESC}[H`,
  `${ESC}[31;1m`,
  `${ESC}P1$qm${ST}`,
  `${ESC}_apc${ST}`,
  "\x9b2J",
  "\x9d0;c1title\x9c",
  "\r",
  BEL,
  "\b\x00\x0b\x0c\x1a\x7f\x85",
  "\u202e\u2066",
].join("");

const CONTROL_ONE_LINE = /[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
const CONTROL_MULTILINE = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;

function assertClean(text: string, multiline = false): void {
  assert.doesNotMatch(text, multiline ? CONTROL_MULTILINE : CONTROL_ONE_LINE, JSON.stringify(text));
  for (const payload of ["cHduZWQ=", "evil.example", "pwned-title", "c1title", "1$qm", "apc"]) {
    assert.ok(!text.includes(payload), `sequence payload ${payload} survived in ${JSON.stringify(text)}`);
  }
}

test("summarizeToolCall formats shell, file, and other tools clearly and truncates long values", () => {
  // Shell tools: first words of the command
  assert.equal(
    summarizeToolCall({ name: "Bash", kind: "execute", rawInput: { command: "git status --short" } }),
    "$ git status --short",
  );
  assert.equal(
    summarizeToolCall({
      name: "run_command",
      rawInput: { CommandLine: "node --test tools.test.ts\necho done" },
    }),
    "$ node --test tools.test.ts …",
  );
  const longCmd = summarizeToolCall({
    name: "Bash",
    kind: "execute",
    rawInput: { command: "cargo test --workspace --all-targets -- --nocapture very_long_test_name_here" },
  });
  assert.ok(longCmd.startsWith("$ cargo test "), longCmd);
  assert.ok(longCmd.endsWith("…"), longCmd);
  assert.ok(displayWidth(longCmd) <= 42);

  // File tools: verb + compact path keeping filename visible
  assert.equal(
    summarizeToolCall({
      name: "Read",
      kind: "read",
      rawInput: { file_path: "contrib/pi-mj/header.ts" },
    }),
    "read contrib/pi-mj/header.ts",
  );
  const deepEdit = summarizeToolCall({
    name: "edit_file",
    kind: "edit",
    rawInput: { Path: "/var/tmp/mj-console/contrib/pi-mj/really-long-subdir/header.ts" },
  });
  assert.ok(deepEdit.startsWith("edit …/"), deepEdit);
  assert.ok(deepEdit.endsWith("/header.ts"), deepEdit);
  assert.ok(displayWidth(deepEdit) <= 42);
  // Locations fallback when rawInput lacks path
  assert.equal(
    summarizeToolCall({
      name: "Write",
      kind: "edit",
      locations: [{ path: "contrib/pi-mj/tools.ts" }],
    }),
    "write contrib/pi-mj/tools.ts",
  );

  // Other tools: short name + first meaningful argument
  assert.equal(
    summarizeToolCall({
      name: "Grep",
      kind: "search",
      rawInput: { pattern: "renderThreadHeader", path: "contrib/pi-mj" },
    }),
    "Grep renderThreadHeader",
  );
  assert.equal(
    summarizeToolCall({
      name: "mcp__agent-face__beam_to",
      kind: "other",
      rawInput: { place: "captain", toolSummary: "Beam to captain chair" },
    }),
    "beam_to captain",
  );
  assert.equal(shortToolName("mcp__mj-agents__send_message"), "send_message");
  // No arguments: falls back to presentation summary or short name
  assert.equal(
    summarizeToolCall({ name: "mcp__agent-face__crew_roster" }, { summary: "Check bridge roster" }),
    "Check bridge roster",
  );
  assert.equal(summarizeToolCall({ name: "ToolSearch" }), "ToolSearch");
  assert.equal(compactFilePath("/a/b/c/d/file.ts", 14), "…/c/d/file.ts");
});

test("extractToolMeta and resolveEntryTools unpack grouped daemon streaks into individual selectable chips", () => {
  const items: ToolTranscriptItemWire[] = [
    {
      seq: 101,
      position: 100,
      stable_id: "tool:t1",
      role: "tool",
      created_at_ms: 1000,
      last_changed_at_ms: 1450,
      body: {
        call: { name: "Bash", kind: "execute", status: "completed", rawInput: { command: "git status --short" }, content: ["huge payload"] },
        presentation: { summary: "Bash", output_line_count: 12 },
        terminal_outputs: [{ output: "should not be retained in meta", exit_code: 0 }],
      },
    },
    {
      seq: 102,
      position: 104,
      stable_id: "tool:t2",
      role: "tool",
      created_at_ms: 2000,
      last_changed_at_ms: 2200,
      body: {
        call: { name: "Read", kind: "read", status: "completed", rawInput: { file_path: "contrib/pi-mj/mj.ts" } },
      },
    },
    {
      seq: 103,
      position: 109,
      stable_id: "tool:t3",
      role: "tool",
      created_at_ms: 3000,
      last_changed_at_ms: 4800,
      body: {
        call: { name: "Bash", kind: "execute", status: "failed", rawInput: { command: "node --test" } },
        presentation: { output_is_error: true },
      },
    },
  ];
  const byId = new Map<string, ToolCallMeta>();
  const byPos = new Map<number, ToolCallMeta>();
  for (const item of items) {
    const meta = extractToolMeta(item);
    // Lightweight metadata keeps no raw output blobs.
    assert.equal("terminal_outputs" in meta, false);
    assert.equal("content" in meta, false);
    byId.set(meta.stableId, meta);
    byPos.set(meta.position, meta);
  }

  // Grouped BrowserTranscript entry (`stable_id: undefined`, `lines: ["Bash, Read, Bash"]`) spanning positions [100, 120)
  const grouped = resolveEntryTools(
    { id: 100, role: "tool", label: "Tools", lines: ["Bash, Read, Bash"], tool_status: "completed" },
    120,
    byId,
    byPos,
  );
  assert.equal(grouped.length, 3);
  assert.deepEqual(
    grouped.map((t) => [t.stableId, t.summary, t.status]),
    [
      ["tool:t1", "$ git status --short", "completed"],
      ["tool:t2", "read contrib/pi-mj/mj.ts", "completed"],
      ["tool:t3", "$ node --test", "failed"],
    ],
  );
  assert.equal(grouped[0].startedAtMs, 1000);
  assert.equal(grouped[0].endedAtMs, 1450);

  // Single entry with direct `stable_id`
  const single = resolveEntryTools(
    {
      id: 104,
      role: "tool",
      label: "Read",
      lines: ["Read"],
      stable_id: "tool:t2",
      recorded_at_ms: 1990,
      tool_ended_at_ms: 2190,
    },
    null,
    byId,
    byPos,
  );
  assert.equal(single.length, 1);
  assert.equal(single[0].stableId, "tool:t2");
  assert.equal(single[0].summary, "read contrib/pi-mj/mj.ts");
  assert.equal(single[0].startedAtMs, 1990);
  assert.equal(single[0].endedAtMs, 2190);

  // Fallback before metadata arrives still yields a clickable chip when stable_id is known
  const early = resolveEntryTools(
    { id: 200, role: "tool", label: "Bash", lines: ["git diff"], stable_id: "tool:early" },
    null,
    new Map(),
    new Map(),
  );
  assert.equal(early.length, 1);
  assert.equal(early[0].stableId, "tool:early");
  assert.equal(early[0].summary, "git diff");
});

test("renderToolRow packs consecutive calls on one line where they fit, wraps cleanly, and hit-tests each chip", () => {
  const chips: ToolCallRef[] = [
    { key: "t1", stableId: "t1", entryId: 10, summary: "$ git status --short", toolName: "Bash", status: "completed" },
    { key: "t2", stableId: "t2", entryId: 10, summary: "read contrib/pi-mj/header.ts", toolName: "Read", status: "completed" },
    { key: "t3", stableId: "t3", entryId: 10, summary: "$ node --test tools.test.ts", toolName: "Bash", status: "failed" },
  ];

  // At 120 columns: all three fit on one line, each with disjoint hit bounds
  const wide = renderToolRow(chips, { width: 120, selectedKey: "t2" });
  assert.equal(wide.lines.length, 1);
  assert.ok(displayWidth(wide.lines[0]) <= 120);
  assert.equal(wide.hits.length, 3);
  assert.match(wide.lines[0], /\[✓ read contrib\/pi-mj\/header\.ts\]/);
  assert.ok(wide.hits[0].endX < wide.hits[1].startX);
  assert.ok(wide.hits[1].endX < wide.hits[2].startX);

  // At 80 columns: wraps onto 2 lines, every line <= 80 display columns
  const mid = renderToolRow(chips, { width: 80 });
  assert.equal(mid.lines.length, 2);
  for (const line of mid.lines) {
    assert.ok(displayWidth(line) <= 80, `overflow at 80: ${displayWidth(line)} (${line})`);
  }
  assert.equal(mid.hits[0].lineOffset, 0);
  assert.equal(mid.hits[1].lineOffset, 0);
  assert.equal(mid.hits[2].lineOffset, 1);

  // Project hits into viewport and click each chip individually (plus miss separator)
  const screenHits = projectToolHits(
    wide.hits.map((h) => ({ bodyLine: 5 + h.lineOffset, startX: h.startX, endX: h.endX, tool: h.tool })),
    { topRows: 2, room: 10, from: 0, padTop: 3, hasAboveBanner: false },
  );
  assert.equal(screenHits.length, 3);
  assert.equal(screenHits[0].screenY, 10);
  assert.equal(findToolAtPoint(screenHits, wide.hits[0].startX, 10)?.key, "t1");
  assert.equal(findToolAtPoint(screenHits, wide.hits[1].startX + 2, 10)?.key, "t2");
  assert.equal(findToolAtPoint(screenHits, wide.hits[2].startX, 10)?.key, "t3");
  // Clicking the separator between chips misses cleanly
  assert.equal(findToolAtPoint(screenHits, wide.hits[0].endX + 1, 10), undefined);

  // Row overwritten by "… N lines above" banner must NOT be clickable
  const hiddenByBanner = projectToolHits(
    [{ bodyLine: 4, startX: 0, endX: 20, tool: chips[0] }],
    { topRows: 2, room: 10, from: 4, padTop: 0, hasAboveBanner: true },
  );
  assert.equal(hiddenByBanner.length, 0);

  // Wide CJK/emoji summary respects display width without overflow
  const wideChars = renderToolRow(
    [{ key: "w1", entryId: 1, summary: "read 日本語/テスト/🚀ファイル名がとても長い.ts", toolName: "Read", status: "completed" }],
    { width: 28 },
  );
  assert.equal(wideChars.lines.length, 1);
  assert.ok(displayWidth(wideChars.lines[0]) <= 28);
});

test("routeThreadMouse invokes onClick only for left-clicks outside editor and leaves selection/non-hits untouched", () => {
  const mkEvent = (over: Partial<ThreadMouseEvent>): ThreadMouseEvent => ({
    type: "click",
    button: "left",
    x: 5,
    y: 10,
    screenX: 5,
    screenY: 10,
    width: 80,
    height: 30,
    shift: false,
    alt: false,
    ctrl: false,
    ...over,
  });
  let clicked = 0;
  const hit = routeThreadMouse(mkEvent({ x: 5, y: 10 }), { editorStartRow: 25, editorHeight: 4 }, {
    onWheel: () => false,
    onClick: (e) => {
      clicked += 1;
      return e.y === 10 && e.x === 5;
    },
  });
  assert.deepEqual(hit, { handled: true, render: true });
  assert.equal(clicked, 1);

  // Non-hit click returns undefined so OSC 8 links and selection keep working
  const miss = routeThreadMouse(mkEvent({ x: 50, y: 10 }), { editorStartRow: 25, editorHeight: 4 }, {
    onWheel: () => false,
    onClick: () => false,
  });
  assert.equal(miss, undefined);

  // Right-click never triggers tool open
  const right = routeThreadMouse(mkEvent({ button: "right", x: 5, y: 10 }), { editorStartRow: 25, editorHeight: 4 }, {
    onWheel: () => false,
    onClick: () => {
      throw new Error("right-click must not call onClick");
    },
  });
  assert.equal(right, undefined);
});

test("cycleToolSelection and scrollForBodyLine navigate tools cleanly in both directions", () => {
  const tools: ToolCallRef[] = [
    { key: "t1", entryId: 1, summary: "$ ls", toolName: "Bash", status: "completed" },
    { key: "t2", entryId: 2, summary: "read a.ts", toolName: "Read", status: "completed" },
    { key: "t3", entryId: 3, summary: "edit a.ts", toolName: "Edit", status: "completed" },
  ];

  assert.equal(cycleToolSelection([], null, "next"), null);
  assert.equal(cycleToolSelection(tools, null, "next")?.key, "t1");
  assert.equal(cycleToolSelection(tools, null, "prev")?.key, "t3");
  assert.equal(cycleToolSelection(tools, null, "next", "t2")?.key, "t2");
  assert.equal(cycleToolSelection(tools, "t1", "next")?.key, "t2");
  assert.equal(cycleToolSelection(tools, "t3", "next")?.key, "t1");
  assert.equal(cycleToolSelection(tools, "t1", "prev")?.key, "t3");
  assert.equal(cycleToolSelection(tools, "missing", "next")?.key, "t1");

  // Already visible line keeps current scroll
  assert.equal(scrollForBodyLine(45, 50, 10, 0), 0);
  // Line above viewport scrolls up enough to avoid "… N lines above" banner
  const scrolledUp = scrollForBodyLine(10, 50, 10, 0);
  const newFrom = 50 - 10 - scrolledUp;
  assert.ok(newFrom <= 9, `expected newFrom <= 9 so line 10 is below banner, got ${newFrom}`);
  // Line below viewport scrolls down so it is visible
  const scrolledDown = scrollForBodyLine(48, 50, 10, 35);
  const downFrom = 50 - 10 - scrolledDown;
  assert.ok(48 >= downFrom && 48 < downFrom + 10);
});

test("ToolDetailCache fetches strictly on demand, caches completed results, and refreshes running tools", async () => {
  let fetches = 0;
  let runningDone = false;
  const cache = new ToolDetailCache({
    fetcher: {
      async fetchToolDetail(_sid, stableId): Promise<ToolCallDetailWire> {
        fetches += 1;
        if (stableId === "tool:unavail") {
          return { status: "unavailable", stable_id: stableId, unavailable_reason: "archived checkpoint missing" };
        }
        if (stableId === "tool:run") {
          return {
            status: "full",
            stable_id: stableId,
            call: { name: "Bash", kind: "execute", status: runningDone ? "completed" : "running" },
            terminal_outputs: [{ output: runningDone ? "final output" : "partial...", exit_code: runningDone ? 0 : null }],
          };
        }
        return {
          status: "full",
          stable_id: stableId,
          call: { name: "Bash", kind: "execute", status: "completed", rawInput: { command: "echo hi" } },
          terminal_outputs: [{ output: "hi\n", exit_code: 0 }],
        };
      },
    },
  });

  // Zero fetches before opening
  assert.equal(cache.peek("s1", "tool:done").detail, undefined);
  assert.equal(fetches, 0);

  // First open fetches once; second open uses cache (0 extra requests)
  const d1 = await cache.load("s1", "tool:done");
  assert.equal(d1?.status, "full");
  assert.equal(fetches, 1);
  const d2 = await cache.load("s1", "tool:done");
  assert.equal(d2?.status, "full");
  assert.equal(fetches, 1);

  // Running tool snapshot is re-fetched when opened again after finishing
  await cache.load("s1", "tool:run", { isRunning: true });
  assert.equal(fetches, 2);
  runningDone = true;
  const finished = await cache.load("s1", "tool:run", { isRunning: false });
  assert.equal(fetches, 3);
  assert.equal(finished?.status === "full" && finished.terminal_outputs?.[0].output, "final output");
  // Now completed, subsequent open hits cache
  await cache.load("s1", "tool:run", { isRunning: false });
  assert.equal(fetches, 3);

  // Unavailable response is surfaced and cached
  const unavail = await cache.load("s1", "tool:unavail");
  assert.equal(unavail?.status, "unavailable");
  assert.equal(fetches, 4);

  cache.clear("s1");
  assert.equal(cache.peek("s1", "tool:done").detail, undefined);
});

test("formatToolDetail strictly neutralises hostile escape sequences in command, output, diffs, and plainText", () => {
  const tool: ToolCallRef = {
    key: "tool:evil",
    stableId: "tool:evil",
    position: 42,
    entryId: 42,
    summary: `$ echo ${HOSTILE}hi`,
    toolName: `Bash${HOSTILE}`,
    status: "completed",
    startedAtMs: 1000,
    endedAtMs: 2350,
  };
  const detail: ToolCallDetailWire = {
    status: "full",
    stable_id: "tool:evil",
    call: {
      name: `Bash${HOSTILE}`,
      kind: "execute",
      status: "completed",
      rawInput: { command: `printf '${HOSTILE}hello'` },
    },
    entry: {
      tool_content: [`extra ${HOSTILE} line`],
      tool_presentation: { output_is_error: false },
    },
    terminal_outputs: [
      {
        command: `printf '${HOSTILE}hello'`,
        output: `line1 ${HOSTILE} clean\r\nline2 ${ESC}[31mred${ESC}[0m ok`,
        exit_code: 0,
      },
    ],
    diffs: [
      {
        text: `--- a/src/${HOSTILE}app.ts\n+++ b/src/${HOSTILE}app.ts\n@@ -1 +1 @@\n-old ${HOSTILE} val\n+new ${HOSTILE} val\n`,
        insertions: 1,
        deletions: 1,
      },
    ],
  };

  const formatted = formatToolDetail({ sessionId: "9af81c3f02e8ed26", tool, detail });
  assertClean(formatted.title);
  assertClean(formatted.subtitle);
  assert.match(formatted.subtitle, /exit 0/);
  assert.match(formatted.subtitle, /1\.4s/);
  for (const l of formatted.lines) {
    assertClean(l.text);
    assert.ok(!l.text.includes(ESC), `raw ESC survived in ${JSON.stringify(l.text)}`);
  }
  assertClean(formatted.plainText, true);
  assert.ok(!formatted.plainText.includes(ESC));
  assert.ok(formatted.plainText.includes("line2 red ok"));
  assert.equal(formatToolDuration(85), "85ms");
  assert.equal(formatToolDuration(1350), "1.4s");
  assert.equal(formatToolDuration(125_000), "2m05s");
});

test("formatToolDetail caps very large outputs by line count and by byte size with mj transcript hint", () => {
  const tool: ToolCallRef = {
    key: "tool:big",
    stableId: "tool:big",
    position: 7524,
    entryId: 7524,
    summary: "$ cat huge.log",
    toolName: "Bash",
    status: "completed",
  };

  // Line cap (> MAX_TOOL_DETAIL_LINES)
  const manyLines = Array.from({ length: MAX_TOOL_DETAIL_LINES + 250 }, (_, i) => `log line ${i + 1}`).join("\n");
  const byLines = formatToolDetail({
    sessionId: "9af81c3f02e8ed26",
    tool,
    detail: {
      status: "full",
      stable_id: "tool:big",
      call: { name: "Bash", kind: "execute", status: "completed", rawInput: { command: "cat huge.log" } },
      terminal_outputs: [{ output: manyLines, exit_code: 0 }],
    },
  });
  assert.equal(byLines.truncated, true);
  assert.ok(byLines.omittedLines > 200);
  assert.ok(byLines.lines.length <= MAX_TOOL_DETAIL_LINES + 5);
  assert.match(byLines.plainText, /output capped: \d+ more lines/);
  assert.ok(byLines.plainText.includes(transcriptHintCommand("9af81c3f02e8ed26", 7524)));
  assert.equal(
    transcriptHintCommand("9af81c3f02e8ed26", 7524),
    "mj transcript --session 9af81c3f --role tool --after-seq 7523",
  );

  // Byte cap (> MAX_TOOL_DETAIL_BYTES even with fewer than 500 lines)
  const wideLine = "X".repeat(2048);
  const bigBytes = Array.from({ length: 60 }, () => wideLine).join("\n"); // ~120 KB
  assert.ok(Buffer.byteLength(bigBytes, "utf8") > MAX_TOOL_DETAIL_BYTES);
  const byBytes = formatToolDetail({
    sessionId: "9af81c3f02e8ed26",
    tool,
    detail: {
      status: "full",
      stable_id: "tool:big",
      call: { name: "Bash", kind: "execute", status: "completed", rawInput: { command: "cat wide.log" } },
      terminal_outputs: [{ output: bigBytes, exit_code: 0 }],
    },
  });
  assert.equal(byBytes.truncated, true);
  assert.ok(byBytes.omittedBytes > 40_000);
  assert.match(byBytes.plainText, /mj transcript --session 9af81c3f --role tool --after-seq 7523/);
});

test("renderToolDetailOverlay renders cleanly at 80 and 120 columns with exact row count, scrolling, and close hit", () => {
  const tool: ToolCallRef = {
    key: "tool:1",
    stableId: "tool:1",
    position: 50,
    entryId: 50,
    summary: "$ git diff --stat contrib/pi-mj/header.ts",
    toolName: "Bash",
    status: "completed",
    startedAtMs: 1000,
    endedAtMs: 1620,
  };
  const formatted = formatToolDetail({
    sessionId: "9af81c3f02e8ed26",
    tool,
    detail: {
      status: "full",
      stable_id: "tool:1",
      call: { name: "Bash", kind: "execute", status: "completed", rawInput: { command: "git diff --stat contrib/pi-mj/header.ts" } },
      terminal_outputs: [
        {
          output: Array.from({ length: 40 }, (_, i) => `line ${String(i + 1).padStart(2, "0")}: contrib/pi-mj/header.ts | +12 -4`).join("\n"),
          exit_code: 0,
        },
      ],
    },
  });

  for (const width of [80, 100, 120]) {
    const rendered = renderToolDetailOverlay(formatted, {
      width,
      rows: 16,
      scroll: 5,
      toolPosition: { index: 1, total: 4 },
    });
    assert.equal(rendered.lines.length, 16);
    assert.equal(rendered.clampedScroll, 5);
    assert.ok(rendered.maxScroll > 10);
    assert.equal(rendered.closeHit.screenY, 0);
    assert.ok(rendered.closeHit.endX <= width);
    assert.ok(rendered.lines[0].includes("[× close]"));
    assert.ok(rendered.lines[0].includes("(2/4)"));
    assert.ok(rendered.lines[15].includes("[6-17/"));
    for (const line of rendered.lines) {
      assert.equal(displayWidth(line), width, `expected exact width ${width}, got ${displayWidth(line)}: ${line}`);
    }
  }

  // Scroll beyond maxScroll clamps cleanly
  const clamped = renderToolDetailOverlay(formatted, { width: 80, rows: 16, scroll: 9999 });
  assert.equal(clamped.clampedScroll, clamped.maxScroll);
});

test("historyItemToEntry preserves stable_id and mj.ts wires tool metadata, on-demand detail, and click/key controls", () => {
  const entry = historyItemToEntry({
    stable_id: "tool:hist-1",
    position: 77,
    role: "tool",
    tool_detail_trimmed: true,
    recorded_at_ms: 12345,
    text: "Bash",
  });
  assert.equal(entry.stable_id, "tool:hist-1");
  assert.equal(entry.tool_detail_trimmed, true);
  assert.equal(entry.recorded_at_ms, 12345);

  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "mj.ts"), "utf8");
  assert.match(src, /new ToolDetailCache\(/);
  assert.match(src, /\/sessions\/\$\{encodeURIComponent\(id\)\}\/items\/\$\{encodeURIComponent\(stableId\)\}\/detail/);
  assert.match(src, /async function syncToolMeta\(/);
  assert.match(src, /shouldStopToolMetaPaging\(/);
  assert.match(src, /renderToolRow\(chips,/);
  assert.match(src, /renderToolDetailOverlay\(formatted,/);
  assert.match(src, /findToolAtPoint\(visibleToolHits,/);
  assert.match(src, /cycleToolSelection\(allThreadTools,/);
  assert.match(src, /toolDetails\.clear\(\);/);
  assert.ok((src.match(/toolDetails\.clear\(a\.id\);/g) ?? []).length >= 2, "toolDetails.clear(a.id) expected in release() and end()");
  // F2 and F3 stay active while the tool reader is open.
  assert.match(src, /if \(openTool\) \{[\s\S]{0,600}matchesKey\(data, "f2"\)[\s\S]{0,120}handOver\("ship:rooms"/);
  assert.match(src, /if \(openTool\) \{[\s\S]{0,700}matchesKey\(data, "f3"\)[\s\S]{0,120}handOver\("ship:post"/);
});

test("formatToolDetail renders real Mjolnir DiffPatch shapes (edit, created, truncated) with /mj diff tones", () => {
  // 1. Standard file edit (matches edit_file audit shape: {text, insertions, deletions})
  const editTool: ToolCallRef = {
    key: "tool:edit-1",
    stableId: "tool:edit-1",
    position: 120,
    entryId: 120,
    summary: "edit contrib/pi-mj/header.ts",
    toolName: "edit_file",
    status: "completed",
    startedAtMs: 10_000,
    endedAtMs: 10_420,
  };
  const editFormatted = formatToolDetail({
    sessionId: "9af81c3f02e8ed26",
    tool: editTool,
    detail: {
      status: "full",
      stable_id: "tool:edit-1",
      entry: { role: "tool", tool_status: "completed", tool_content: [], tool_locations: [{ path: "contrib/pi-mj/header.ts" }] },
      call: {
        name: "edit_file",
        kind: "edit",
        status: "completed",
        locations: [{ path: "contrib/pi-mj/header.ts" }],
        rawInput: { Path: "contrib/pi-mj/header.ts" },
      },
      diffs: [
        {
          text: [
            "--- a/contrib/pi-mj/header.ts",
            "+++ b/contrib/pi-mj/header.ts",
            "@@ -10,3 +10,4 @@",
            " const a = 1;",
            "-const b = 2;",
            "+const b = 3;",
            "+const c = 4;",
            "",
          ].join("\n"),
          insertions: 2,
          deletions: 1,
        },
      ],
      terminal_outputs: [],
    },
  });
  const diffHeading = editFormatted.lines.find((l) => l.tone === "accent" && l.text.startsWith("Diff"));
  assert.equal(diffHeading?.text, "Diff · contrib/pi-mj/header.ts (+2 -1)");
  assert.equal(editFormatted.lines.find((l) => l.text.startsWith("--- "))?.tone, "dim");
  assert.equal(editFormatted.lines.find((l) => l.text.startsWith("+++ "))?.tone, "dim");
  assert.equal(editFormatted.lines.find((l) => l.text.startsWith("@@ "))?.tone, "accent");
  assert.equal(editFormatted.lines.find((l) => l.text === "-const b = 2;")?.tone, "error");
  assert.equal(editFormatted.lines.find((l) => l.text === "+const b = 3;")?.tone, "success");
  assert.equal(editFormatted.lines.find((l) => l.text === " const a = 1;")?.tone, "plain");
  assert.equal(diffLineTone("diff --git a/x b/x"), "dim");

  // 2. Created + truncated file write (matches Write / write_file audit shape: {text, insertions, deletions, created, truncated})
  const writeFormatted = formatToolDetail({
    sessionId: "9af81c3f02e8ed26",
    tool: { ...editTool, summary: "write contrib/pi-mj/new.ts", toolName: "Write" },
    detail: {
      status: "full",
      stable_id: "tool:write-1",
      call: {
        name: "Write",
        kind: "edit",
        status: "completed",
        locations: [{ path: "contrib/pi-mj/new.ts" }],
      },
      diffs: [
        {
          text: "--- /dev/null\n+++ b/contrib/pi-mj/new.ts\n@@ -0,0 +1,2 @@\n+export const x = 1;\n",
          insertions: 400,
          deletions: 0,
          created: true,
          truncated: true,
        },
      ],
      terminal_outputs: [],
    },
  });
  const writeHeading = writeFormatted.lines.find((l) => l.tone === "accent" && l.text.startsWith("Diff"));
  assert.equal(writeHeading?.text, "Diff · contrib/pi-mj/new.ts [new] (+400 -0)");
  assert.ok(
    writeFormatted.lines.some((l) => l.tone === "warning" && l.text.includes("diff truncated by daemon")),
    "expected truncation notice for DiffPatch.truncated",
  );

  // 3. Fallback path from call.locations when diff text lacks +++ header
  assert.equal(extractDiffPath({ text: "@@ -1 +1 @@\n-a\n+b\n" }, "src/fallback.ts"), "src/fallback.ts");
  assert.equal(extractDiffPath({ text: "--- a/deleted.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-gone\n" }), "deleted.ts");
});

test("formatToolDetail deduplicates Output (exit N) and Result when they differ only by whitespace", () => {
  const tool: ToolCallRef = {
    key: "tool:sh-1",
    stableId: "tool:sh-1",
    position: 50,
    entryId: 50,
    summary: "$ cargo check",
    toolName: "Bash",
    status: "failed",
  };
  const sameText = formatToolDetail({
    sessionId: "9af81c3f",
    tool,
    detail: {
      status: "full",
      stable_id: "tool:sh-1",
      call: { name: "Bash", kind: "execute", status: "failed", rawInput: { command: "cargo check" } },
      terminal_outputs: [{ output: "error[E0308]: mismatched types\r\n  --> src/lib.rs:10\n", exit_code: 1 }],
      entry: {
        tool_status: "failed",
        tool_content: ["  error[E0308]: mismatched types\n  --> src/lib.rs:10  "],
      },
    },
  });
  const headingsSame = sameText.lines.filter((l) => l.tone === "accent").map((l) => l.text);
  assert.deepEqual(headingsSame, ["Command", "Output (exit 1)"]);

  // Distinct entry.tool_content still shows under Result
  const distinctText = formatToolDetail({
    sessionId: "9af81c3f",
    tool,
    detail: {
      status: "full",
      stable_id: "tool:sh-1",
      call: { name: "Bash", kind: "execute", status: "failed", rawInput: { command: "cargo check" } },
      terminal_outputs: [{ output: "stdout line\n", exit_code: 1 }],
      entry: {
        tool_status: "failed",
        tool_content: [{ type: "text", text: "Command exited with status 1 (additional note)" }],
      },
    },
  });
  const headingsDistinct = distinctText.lines.filter((l) => l.tone === "accent").map((l) => l.text);
  assert.deepEqual(headingsDistinct, ["Command", "Output (exit 1)", "Result"]);
});

test("ToolDetailCache enforces LRU cap and shouldStopToolMetaPaging stops scrollback at already-held positions", async () => {
  let fetches = 0;
  const cache = new ToolDetailCache({
    maxEntries: 3,
    fetcher: {
      async fetchToolDetail(_sid, stableId): Promise<ToolCallDetailWire> {
        fetches += 1;
        return { status: "full", stable_id: stableId, terminal_outputs: [{ output: stableId, exit_code: 0 }] };
      },
    },
  });
  assert.equal(MAX_TOOL_DETAIL_CACHE, 32);

  await cache.load("s1", "t1");
  await cache.load("s1", "t2");
  await cache.load("s1", "t3");
  assert.equal(cache.size, 3);
  // Touch t1 so t2 becomes least-recently-used
  await cache.load("s1", "t1");
  assert.equal(fetches, 3);
  // Loading t4 evicts t2 (keeping t1, t3, t4)
  await cache.load("s1", "t4");
  assert.equal(cache.size, 3);
  assert.equal(cache.peek("s1", "t2").detail, undefined);
  assert.ok(cache.peek("s1", "t1").detail);
  assert.ok(cache.peek("s1", "t3").detail);
  assert.ok(cache.peek("s1", "t4").detail);

  // Bounded scrollback paging stops once page crosses stopBeforePos
  assert.equal(
    shouldStopToolMetaPaging({ itemCount: 1000, limit: 1000, cursorSeq: 100, nextSeq: 1200, maxItemPos: 1190, stopBeforePos: 2000 }),
    false,
  );
  assert.equal(
    shouldStopToolMetaPaging({ itemCount: 1000, limit: 1000, cursorSeq: 1200, nextSeq: 2200, maxItemPos: 2050, stopBeforePos: 2000 }),
    true,
  );
  assert.equal(
    shouldStopToolMetaPaging({ itemCount: 1000, limit: 1000, cursorSeq: 1200, nextSeq: 2000, maxItemPos: 1995, stopBeforePos: 2000 }),
    true,
  );
});
