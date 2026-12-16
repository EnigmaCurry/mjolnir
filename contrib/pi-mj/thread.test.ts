// node --test contrib/pi-mj/thread.test.ts (node 23.6 or later: it runs TypeScript itself)
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  applyScrollDelta,
  buildCopyPickChoices,
  buildVisibleConversation,
  compactLinesForCopyAll,
  copyToClipboard,
  detectMultiplexer,
  dispatchHandOver,
  earlierEntriesBanner,
  formatCopyNotice,
  formatHandOverError,
  historyItemToEntry,
  HistoryWindow,
  matchSlashCommandArgs,
  unescapeHandoverCommand,
  mergeHistoryPage,
  osc52Sequence,
  parseCopyCommand,
  reconcileHistoryOnTranscript,
  routeThreadMouse,
  SAFE_OSC52_ENCODED_BYTES,
  selectCopyTarget,
  type HistoryItem,
  type HistoryPagingState,
  type ThreadEntry,
  type ThreadMouseEvent,
} from "./thread.ts";

function makeEntry(id: number, role: string, lines: string[], label?: string): ThreadEntry {
  return {
    id,
    updated_seq: id,
    role,
    label: label ?? (role === "agent" ? "Agent" : role === "user" ? "You" : role),
    lines,
    glyph: role === "agent" ? "●" : role === "user" ? "❯" : "─",
    tone: role,
  };
}

function makeMouseEvent(overrides: Partial<ThreadMouseEvent>): ThreadMouseEvent {
  return {
    type: "wheel",
    button: "none",
    x: 10,
    y: 5,
    screenX: 10,
    screenY: 5,
    width: 80,
    height: 40,
    shift: false,
    alt: false,
    ctrl: false,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 1. Mouse wheel and scroll routing
// ---------------------------------------------------------------------------

test("applyScrollDelta moves up/down, clamps at bottom, and reports top hits accurately", () => {
  assert.deepEqual(applyScrollDelta(0, 5, 20), { scroll: 5, changed: true, action: "none" });
  assert.deepEqual(applyScrollDelta(5, -3, 20), { scroll: 2, changed: true, action: "none" });
  assert.deepEqual(applyScrollDelta(2, -10, 20), { scroll: 0, changed: true, action: "none" });
  assert.deepEqual(applyScrollDelta(0, -3, 20), { scroll: 0, changed: false, action: "none" });

  // Scrolling past maxScroll with synchronous local expansion keeps desired unclamped until next render.
  let topCalls = 0;
  const expanded = applyScrollDelta(18, 5, 20, () => {
    topCalls++;
    return "expanded";
  });
  assert.equal(topCalls, 1);
  assert.deepEqual(expanded, { scroll: 23, changed: true, action: "expanded" });

  // Async server loading clamps to maxScroll so scrolling back down responds immediately.
  const loading = applyScrollDelta(20, 3, 20, () => "loading");
  assert.deepEqual(loading, { scroll: 20, changed: true, action: "loading" });

  // At very top with nothing more to load: clamped and unchanged.
  const atTop = applyScrollDelta(20, 3, 20, () => "none");
  assert.deepEqual(atTop, { scroll: 20, changed: false, action: "none" });
});

test("routeThreadMouse scrolls on wheel, consumes boundary wheels, leaves selection alone, and forwards editor clicks", () => {
  const layout = { editorStartRow: 35, editorHeight: 4 };
  const wheelDeltas: number[] = [];
  const editorEvents: ThreadMouseEvent[] = [];

  // Wheel up (wheelDelta = -3) -> deltaUp = +3.
  const up = routeThreadMouse(makeMouseEvent({ type: "wheel", y: 10, wheelDelta: -3 }), layout, {
    onWheel: (d) => {
      wheelDeltas.push(d);
      return true;
    },
  });
  assert.deepEqual(up, { handled: true, render: true });
  assert.deepEqual(wheelDeltas, [3]);

  // Wheel down at bottom (onWheel returns false) still consumes event so pi's hidden transcript does not scroll.
  const downAtBottom = routeThreadMouse(makeMouseEvent({ type: "wheel", y: 10, wheelDelta: 3 }), layout, {
    onWheel: (d) => {
      wheelDeltas.push(d);
      return false;
    },
  });
  assert.deepEqual(downAtBottom, { handled: true, render: false });
  assert.deepEqual(wheelDeltas, [3, -3]);

  // Left press/drag/release in conversation area returns undefined so pi-tui text selection and links keep working.
  for (const type of ["press", "drag", "release", "click", "move"] as const) {
    const res = routeThreadMouse(makeMouseEvent({ type, button: "left", y: 12 }), layout, {
      onWheel: () => true,
    });
    assert.equal(res, undefined, `${type} in conversation should not be intercepted`);
  }

  // Click inside editor rows is re-anchored and forwarded to the editor.
  const editorClick = routeThreadMouse(makeMouseEvent({ type: "click", button: "left", y: 37 }), layout, {
    forwardToEditor: (e) => {
      editorEvents.push(e);
      return { handled: true, focus: true };
    },
    onWheel: () => true,
  });
  assert.deepEqual(editorClick, { handled: true, focus: true });
  assert.equal(editorEvents.length, 1);
  assert.equal(editorEvents[0].y, 2);
  assert.equal(editorEvents[0].height, 4);

  // Wheel over editor when editor ignores it (no autocomplete open) falls through to scroll the conversation.
  const wheelOverEditor = routeThreadMouse(makeMouseEvent({ type: "wheel", y: 36, wheelDelta: -2 }), layout, {
    forwardToEditor: () => undefined,
    onWheel: (d) => {
      wheelDeltas.push(d);
      return true;
    },
  });
  assert.deepEqual(wheelOverEditor, { handled: true, render: true });
  assert.deepEqual(wheelDeltas, [3, -3, 2]);
});

// ---------------------------------------------------------------------------
// 2. /copy command, entry selection, and clipboard delivery
// ---------------------------------------------------------------------------

test("parseCopyCommand recognizes /copy forms and rejects bad arguments without matching other commands", () => {
  assert.deepEqual(parseCopyCommand("/copy"), { kind: "answer", index: 1 });
  assert.deepEqual(parseCopyCommand("  /copy   last "), { kind: "answer", index: 1 });
  assert.deepEqual(parseCopyCommand("/copy 1"), { kind: "answer", index: 1 });
  assert.deepEqual(parseCopyCommand("/copy 4"), { kind: "answer", index: 4 });
  assert.deepEqual(parseCopyCommand("/copy all"), { kind: "all" });
  assert.deepEqual(parseCopyCommand("/copy ALL"), { kind: "all" });
  assert.deepEqual(parseCopyCommand("/copy pick"), { kind: "pick" });
  assert.deepEqual(parseCopyCommand("/copy list"), { kind: "pick" });
  assert.deepEqual(parseCopyCommand("/copy ?"), { kind: "pick" });
  assert.deepEqual(parseCopyCommand("/copy 0"), { kind: "usage" });
  assert.deepEqual(parseCopyCommand("/copy -2"), { kind: "usage" });
  assert.deepEqual(parseCopyCommand("/copy bogus"), { kind: "usage" });
  assert.equal(parseCopyCommand("/compact"), null);
  assert.equal(parseCopyCommand("copy that"), null);
});

test("selectCopyTarget copies multi-screen answers whole, indexes replies from the end, and formats /copy all", () => {
  const longLines = Array.from({ length: 400 }, (_, i) => `Line ${i + 1}: ${"x".repeat(300)}`);
  const entries: ThreadEntry[] = [
    makeEntry(1, "user", ["First question"]),
    makeEntry(2, "agent", ["First reply line 1", "First reply line 2"]),
    makeEntry(3, "tool", ["grep foo", "match 1"]),
    makeEntry(4, "plan-proposal", ["Step 1", "Step 2"], "Proposed plan"),
    makeEntry(5, "agent", longLines),
  ];

  // /copy (index 1) returns the full 400-line answer intact (~125 KB).
  const latest = selectCopyTarget(entries, { kind: "answer", index: 1 });
  assert.ok(!("error" in latest));
  assert.equal(latest.text, longLines.join("\n"));
  assert.ok(Buffer.byteLength(latest.text, "utf8") > 120_000);
  assert.equal(latest.description, "last reply");

  // /copy 2 returns the plan-proposal; /copy 3 returns the first reply; /copy 4 errors cleanly.
  const second = selectCopyTarget(entries, { kind: "answer", index: 2 });
  assert.ok(!("error" in second));
  assert.equal(second.text, "Step 1\nStep 2");

  const third = selectCopyTarget(entries, { kind: "answer", index: 3 });
  assert.ok(!("error" in third));
  assert.equal(third.text, "First reply line 1\nFirst reply line 2");

  const oob = selectCopyTarget(entries, { kind: "answer", index: 4 });
  assert.ok("error" in oob);
  assert.match(oob.error, /only 3 replies/);

  // /copy all includes headings with officer name on agent entries.
  const all = selectCopyTarget(entries.slice(0, 2), { kind: "all" }, "Lt. Tova Hale");
  assert.ok(!("error" in all));
  assert.equal(all.text, "❯ You\nFirst question\n\n● Lt. Tova Hale\nFirst reply line 1\nFirst reply line 2");

  // /copy when no agent replies exist falls back to last non-empty entry.
  const userOnly = selectCopyTarget([makeEntry(1, "user", ["Hello"])], { kind: "answer", index: 1 });
  assert.ok(!("error" in userOnly));
  assert.equal(userOnly.text, "Hello");

  // buildCopyPickChoices orders newest first with preview and size.
  const choices = buildCopyPickChoices(entries.slice(0, 3), "Lt. Tova Hale");
  assert.equal(choices.length, 3);
  assert.equal(choices[0].entry.id, 3);
  assert.equal(choices[1].entry.id, 2);
  assert.match(choices[1].label, /^2\. ● Lt\. Tova Hale · First reply line 1 \(2L, /);
});

test("copyToClipboard handles local Wayland (small and >100KB), SSH OSC 52 (any size), and fallback", async () => {
  // Local Wayland small text: runs wl-copy AND emits OSC 52.
  const calls: { cmd: string; args: string[]; input: string }[] = [];
  const stdout: string[] = [];
  const smallRes = await copyToClipboard("hello world", {
    platform: "linux",
    env: { WAYLAND_DISPLAY: "wayland-1" },
    isTTY: true,
    writeStdout: (s) => stdout.push(s),
    runCommand: async (cmd, args, input) => {
      calls.push({ cmd, args, input });
      return true;
    },
  });
  assert.equal(smallRes.ok, true);
  assert.equal(smallRes.via, "wl-copy");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, "wl-copy");
  assert.equal(calls[0].input, "hello world");
  assert.deepEqual(stdout, [osc52Sequence("hello world")]);

  // Local Wayland HUGE text (>100KB base64): wl-copy gets full text; skips OSC 52 so a smaller terminal cap cannot clobber it.
  const huge = "A".repeat(SAFE_OSC52_ENCODED_BYTES); // ~133 KB base64
  const hugeStdout: string[] = [];
  const hugeCalls: { cmd: string; len: number }[] = [];
  const hugeLocal = await copyToClipboard(huge, {
    platform: "linux",
    env: { WAYLAND_DISPLAY: "wayland-1" },
    isTTY: true,
    writeStdout: (s) => hugeStdout.push(s),
    runCommand: async (cmd, _args, input) => {
      hugeCalls.push({ cmd, len: input.length });
      return true;
    },
  });
  assert.equal(hugeLocal.ok, true);
  assert.equal(hugeLocal.via, "wl-copy");
  assert.equal(hugeLocal.largeOsc52, undefined);
  assert.deepEqual(hugeCalls, [{ cmd: "wl-copy", len: huge.length }]);
  assert.equal(hugeStdout.length, 0);

  // Remote SSH (even if WAYLAND_DISPLAY happens to be set on remote host): NEVER runs local clipboard tool; emits OSC 52 for any size.
  const sshCalls: string[] = [];
  const sshStdout: string[] = [];
  const hugeSsh = await copyToClipboard(huge, {
    platform: "linux",
    env: { SSH_CONNECTION: "1.2.3.4 5678 5.6.7.8 22", WAYLAND_DISPLAY: "wayland-1" },
    isTTY: true,
    writeStdout: (s) => sshStdout.push(s),
    runCommand: async (cmd) => {
      sshCalls.push(cmd);
      return true;
    },
  });
  assert.equal(hugeSsh.ok, true);
  assert.equal(hugeSsh.via, "OSC 52");
  assert.equal(hugeSsh.largeOsc52, true);
  assert.equal(sshCalls.length, 0);
  assert.deepEqual(sshStdout, [osc52Sequence(huge)]);
  assert.match(formatCopyNotice("last reply", hugeSsh), /via OSC 52.*over 75 KB/);

  // Local X11 where xclip is missing falls back to xsel; when both fail, falls back to OSC 52.
  const tried: string[] = [];
  const oscFallback: string[] = [];
  const fb = await copyToClipboard("fallback text", {
    platform: "linux",
    env: { DISPLAY: ":0" },
    isTTY: true,
    writeStdout: (s) => oscFallback.push(s),
    runCommand: async (cmd) => {
      tried.push(cmd);
      return false;
    },
  });
  assert.deepEqual(tried, ["xclip", "xsel"]);
  assert.equal(fb.ok, true);
  assert.equal(fb.via, "OSC 52");
  assert.deepEqual(oscFallback, [osc52Sequence("fallback text")]);

  // Non-TTY with no clipboard tool returns a clear failure.
  const fail = await copyToClipboard("nope", {
    platform: "linux",
    env: {},
    isTTY: false,
    writeStdout: () => {},
    runCommand: async () => false,
  });
  assert.equal(fail.ok, false);
  assert.match(formatCopyNotice("last reply", fail), /could not copy last reply/);
});

// ---------------------------------------------------------------------------
// 3. Top-of-conversation earlier entries banner & progressive history loading
// ---------------------------------------------------------------------------

test("HistoryWindow + buildVisibleConversation show ATTACH_HISTORY entries, keep top anchored on live arrivals, and expand on scroll", () => {
  const win = new HistoryWindow(30);
  const live = Array.from({ length: 85 }, (_, i) => makeEntry(i + 1, i % 2 === 0 ? "user" : "agent", [`msg ${i + 1}`]));

  // Initial attach: 30 shown, 55 hidden locally -> banner belongs at the TOP.
  let conv = buildVisibleConversation(live, [], win.visibleCount);
  let limit = win.sync(conv.all.length, conv.clearMarkId, conv.all[0].id);
  assert.equal(limit, 30);
  assert.equal(conv.all.length - limit, 55);
  assert.equal(
    earlierEntriesBanner({
      title: "Fix scroll",
      hiddenLocal: 55,
      loadingHistory: false,
      confirmedMoreHistory: false,
    }),
    "… 55 earlier entries of Fix scroll not shown (scroll up to load)",
  );

  // Two new live entries arrive -> visibleCount grows by +2 so oldest shown entry stays put and hiddenLocal stays 55.
  live.push(makeEntry(86, "user", ["new 86"]), makeEntry(87, "agent", ["new 87"]));
  conv = buildVisibleConversation(live, [], win.visibleCount);
  limit = win.sync(conv.all.length, conv.clearMarkId, conv.all[0].id);
  assert.equal(limit, 32);
  assert.equal(conv.all.length - limit, 55);

  // Scroll up past top reveals 30 more (55 -> 25), then remaining 25 (25 -> 0).
  assert.equal(win.revealMore(conv.all.length, 30), true);
  assert.equal(win.visibleCount, 62);
  assert.equal(conv.all.length - win.visibleCount, 25);

  assert.equal(win.revealMore(conv.all.length, 30), true);
  assert.equal(win.visibleCount, 87);
  assert.equal(conv.all.length - win.visibleCount, 0);
  assert.equal(win.revealMore(conv.all.length, 30), false);
});

test("mergeHistoryPage converts /sessions/{id}/history items, deduplicates, stops at Context cleared, and does not collapse HistoryWindow", () => {
  const item = historyItemToEntry({
    stable_id: "p1",
    position: 10,
    role: "plan_proposal",
    text: "Plan A\nPlan B",
  });
  assert.equal(item.role, "plan-proposal");
  assert.equal(item.id, 10);
  assert.deepEqual(item.lines, ["Plan A", "Plan B"]);

  const live = Array.from({ length: 40 }, (_, i) => makeEntry(100 + i, "agent", [`live ${100 + i}`]));
  const win = new HistoryWindow(30);
  let conv = buildVisibleConversation(live, [], win.visibleCount);
  win.sync(conv.all.length, conv.clearMarkId, conv.all[0].id);
  // Reveal all 40 live entries.
  win.revealMore(conv.all.length, 30);
  assert.equal(win.visibleCount, 40);

  // Fetch an older server history page that includes an old Context cleared mark at position 80
  // plus overlapping item at position 100 (which must be filtered out).
  const pageItems: HistoryItem[] = [
    { stable_id: "h70", position: 70, role: "user", text: "before clear" },
    { stable_id: "h80", position: 80, role: "system", text: "Context cleared — a new conversation starts here." },
    { stable_id: "h90", position: 90, role: "user", text: "after clear" },
    { stable_id: "h95", position: 95, role: "agent", text: "older reply" },
    { stable_id: "h100", position: 100, role: "agent", text: "duplicate of live 100" },
  ];
  const merged = mergeHistoryPage([], pageItems, 100);
  assert.equal(merged.hitClear, true);
  assert.equal(merged.added, 3);
  assert.deepEqual(
    merged.olderEntries.map((e) => e.id),
    [80, 90, 95],
  );

  // Discovering the OLD clear mark at id=80 while scrolling back MUST NOT collapse visibleCount back to 30!
  conv = buildVisibleConversation(live, merged.olderEntries, win.visibleCount);
  const limit = win.sync(conv.all.length, conv.clearMarkId, conv.all[0].id);
  assert.equal(conv.all.length, 43);
  assert.equal(limit, 43);
  assert.equal(conv.hasClearMark, true);

  // By contrast, a NEW forward /clear at id=200 DOES reset the window to initialLimit.
  live.push(makeEntry(200, "system", ["Context cleared — a new conversation starts here."]));
  live.push(makeEntry(201, "user", ["fresh start"]));
  conv = buildVisibleConversation(live, merged.olderEntries, win.visibleCount);
  const afterClear = win.sync(conv.all.length, conv.clearMarkId, conv.all[0].id);
  assert.equal(conv.all.length, 2);
  assert.equal(afterClear, 30);
});

test("earlierEntriesBanner stays quiet on short sessions and reports loading, error, and confirmed server pages", () => {
  assert.equal(
    earlierEntriesBanner({ title: "S", hiddenLocal: 0, loadingHistory: false, confirmedMoreHistory: false }),
    null,
  );
  assert.equal(
    earlierEntriesBanner({ title: "S", hiddenLocal: 1, loadingHistory: false, confirmedMoreHistory: false }),
    "… 1 earlier entry of S not shown (scroll up to load)",
  );
  assert.equal(
    earlierEntriesBanner({ title: "S", hiddenLocal: 0, loadingHistory: true, confirmedMoreHistory: false }),
    "… loading earlier entries of S…",
  );
  assert.equal(
    earlierEntriesBanner({
      title: "S",
      hiddenLocal: 0,
      loadingHistory: false,
      historyError: "503",
      confirmedMoreHistory: false,
    }),
    "… could not load earlier entries of S: 503 (scroll up to retry)",
  );
  assert.equal(
    earlierEntriesBanner({ title: "S", hiddenLocal: 0, loadingHistory: false, confirmedMoreHistory: true }),
    "… earlier entries of S available (scroll up to load)",
  );
});

test("OSC 52 wraps in tmux and GNU screen DCS passthrough and surfaces honest passthrough notices", async () => {
  const b64 = Buffer.from("hello", "utf8").toString("base64");

  // tmux wraps with \x1bPtmux; ... \x1b\\ and doubles every inner \x1b.
  assert.equal(detectMultiplexer({ TMUX: "/tmp/tmux-1000/default,123,0" }), "tmux");
  assert.equal(
    osc52Sequence("hello", { TMUX: "/tmp/tmux-1000/default,123,0" }),
    `\x1bPtmux;\x1b\x1b]52;c;${b64}\x07\x1b\\`,
  );

  // GNU screen wraps with \x1bP ... \x1b\\ and chunks long payloads <= 512 bytes per DCS block.
  assert.equal(detectMultiplexer({ STY: "1234.pts-0.host" }), "screen");
  assert.equal(
    osc52Sequence("hello", { STY: "1234.pts-0.host" }),
    `\x1bP\x1b]52;c;${b64}\x07\x1b\\`,
  );
  const longText = "Z".repeat(900);
  const screenLong = osc52Sequence(longText, { STY: "1234.pts-0.host" });
  const chunks = screenLong.match(/\x1bP[\s\S]*?\x1b\\/g) ?? [];
  assert.ok(chunks.length >= 3, `expected >=3 screen DCS chunks, got ${chunks.length}`);
  const unwrapped = chunks.map((c) => c.slice(2, -2)).join("");
  assert.equal(unwrapped, osc52Sequence(longText));

  // SSH + tmux: emits wrapped OSC 52, sets multiplexer: "tmux", and flash says "sent" + "allow-passthrough" rather than claiming "copied".
  const tmuxOut: string[] = [];
  const tmuxRes = await copyToClipboard("secret-free answer", {
    platform: "linux",
    env: { SSH_TTY: "/dev/pts/1", TMUX: "/tmp/tmux-1000/default,123,0" },
    isTTY: true,
    writeStdout: (s) => tmuxOut.push(s),
    runCommand: async () => {
      throw new Error("should not call local clipboard over SSH");
    },
  });
  assert.equal(tmuxRes.ok, true);
  assert.equal(tmuxRes.multiplexer, "tmux");
  assert.deepEqual(tmuxOut, [osc52Sequence("secret-free answer", { TMUX: "1" })]);
  const tmuxNotice = formatCopyNotice("last reply", tmuxRes);
  assert.match(tmuxNotice, /^sent last reply via tmux OSC 52 passthrough/);
  assert.match(tmuxNotice, /allow-passthrough/);

  // SSH + screen: emits screen DCS passthrough and honest notice.
  const screenOut: string[] = [];
  const screenRes = await copyToClipboard("hello screen", {
    platform: "linux",
    env: { SSH_CONNECTION: "1.2.3.4 1 5.6.7.8 22", STY: "99.pts-0.host" },
    isTTY: true,
    writeStdout: (s) => screenOut.push(s),
    runCommand: async () => false,
  });
  assert.equal(screenRes.ok, true);
  assert.equal(screenRes.multiplexer, "screen");
  assert.deepEqual(screenOut, [osc52Sequence("hello screen", { STY: "99.pts-0.host" })]);
  assert.match(formatCopyNotice("last reply", screenRes), /^sent last reply via screen OSC 52 passthrough/);

  // Local Wayland inside tmux: wl-copy succeeds directly (no multiplexer caveat on result), secondary OSC 52 is still tmux-wrapped.
  const localMuxOut: string[] = [];
  const localMuxRes = await copyToClipboard("hi", {
    platform: "linux",
    env: { WAYLAND_DISPLAY: "wayland-1", TMUX: "/tmp/tmux-1000/default,123,0" },
    isTTY: true,
    writeStdout: (s) => localMuxOut.push(s),
    runCommand: async () => true,
  });
  assert.equal(localMuxRes.ok, true);
  assert.equal(localMuxRes.via, "wl-copy");
  assert.equal(localMuxRes.multiplexer, undefined);
  assert.deepEqual(localMuxOut, [osc52Sequence("hi", { TMUX: "1" })]);
  assert.match(formatCopyNotice("last reply", localMuxRes), /^copied last reply .* via wl-copy\)$/);
});

test("/copy all compacts tool, terminal, thought, and mailbox evidence blocks while keeping full replies", () => {
  const entries: ThreadEntry[] = [
    makeEntry(1, "user", ["Summarize the diff"]),
    makeEntry(2, "thought", Array.from({ length: 12 }, (_, i) => `thought ${i + 1}`), "Thinking"),
    makeEntry(3, "tool", Array.from({ length: 20 }, (_, i) => `tool line ${i + 1}`), "Tool · done"),
    makeEntry(4, "terminal", Array.from({ length: 15 }, (_, i) => `term line ${i + 1}`), "Terminal"),
    makeEntry(5, "user", [
      "Mailbox events:",
      "  - Child task abc completed",
      "    State: parked",
      "    Report directory: /tmp/report",
      "    Line 1",
      "    Line 2",
      "    Line 3",
      "    Line 4",
      "    Line 5",
      "    Line 6",
      "    Line 7 secret",
    ]),
    makeEntry(6, "agent", Array.from({ length: 15 }, (_, i) => `reply line ${i + 1}`)),
  ];

  assert.equal(compactLinesForCopyAll(entries[1]).length, 7);
  assert.equal(compactLinesForCopyAll(entries[2])[6], "… 14 more lines");
  assert.equal(compactLinesForCopyAll(entries[3])[6], "… 9 more lines");

  const all = selectCopyTarget(entries, { kind: "all" });
  assert.ok(!("error" in all));
  assert.match(all.description, /loaded thread since clear \(6 entries, compacted\)/);
  assert.doesNotMatch(all.text, /thought 12/);
  assert.doesNotMatch(all.text, /tool line 20/);
  assert.doesNotMatch(all.text, /term line 15/);
  assert.doesNotMatch(all.text, /State: parked/);
  assert.doesNotMatch(all.text, /Line 7 secret/);
  assert.match(all.text, /reply line 15/);
});

test("reconcileHistoryOnTranscript clears olderEntries/cursor/hasMoreHistory on /clear and resets cleanly on server reset", () => {
  const state: HistoryPagingState = {
    olderEntries: [makeEntry(10, "user", ["old"]), makeEntry(11, "agent", ["old reply"])],
    historyCursor: { position: 10, stable_id: "h10" },
    hasMoreHistory: true,
    loadingHistory: true,
    historyError: "503",
    historyGeneration: 0,
    liveClearId: null,
  };

  // Normal delta with no clear mark leaves loaded older history intact.
  const live: ThreadEntry[] = [makeEntry(50, "user", ["hi"]), makeEntry(51, "agent", ["hello"])];
  assert.equal(reconcileHistoryOnTranscript(state, live, false), false);
  assert.equal(state.olderEntries.length, 2);
  assert.equal(state.hasMoreHistory, true);
  assert.equal(state.historyGeneration, 0);

  // /clear arrives in live entries: drops olderEntries/cursor/error/loading, sets hasMoreHistory = false, bumps generation.
  live.push(makeEntry(60, "system", ["Context cleared — a new conversation starts here."]));
  assert.equal(reconcileHistoryOnTranscript(state, live, false), true);
  assert.deepEqual(state.olderEntries, []);
  assert.equal(state.historyCursor, null);
  assert.equal(state.hasMoreHistory, false);
  assert.equal(state.loadingHistory, false);
  assert.equal(state.historyError, undefined);
  assert.equal(state.historyGeneration, 1);
  assert.equal(state.liveClearId, 60);

  // Subsequent delta after the same /clear does NOT reset again.
  live.push(makeEntry(61, "user", ["fresh prompt"]));
  assert.equal(reconcileHistoryOnTranscript(state, live, false), false);
  assert.equal(state.historyGeneration, 1);
  assert.equal(state.hasMoreHistory, false);

  // A second /clear at id=80 resets again and bumps generation.
  live.push(makeEntry(80, "system", ["Context cleared — a new conversation starts here."]));
  assert.equal(reconcileHistoryOnTranscript(state, live, false), true);
  assert.equal(state.liveClearId, 80);
  assert.equal(state.historyGeneration, 2);
  assert.equal(state.hasMoreHistory, false);

  // Server transcript reset without any live clear mark clears stale cache and re-arms hasMoreHistory.
  state.olderEntries = [makeEntry(5, "user", ["stale"])];
  state.historyCursor = { position: 5, stable_id: "h5" };
  const afterReset = [makeEntry(90, "user", ["restarted window"])];
  assert.equal(reconcileHistoryOnTranscript(state, afterReset, true), true);
  assert.deepEqual(state.olderEntries, []);
  assert.equal(state.historyCursor, null);
  assert.equal(state.hasMoreHistory, true);
  assert.equal(state.liveClearId, null);
  assert.equal(state.historyGeneration, 3);
});

test("matchSlashCommandArgs matches exact commands and arguments without prefix collisions", () => {
  assert.equal(matchSlashCommandArgs("/sound", "/sound"), "");
  assert.equal(matchSlashCommandArgs("  /sound  ", "/sound"), "");
  assert.equal(matchSlashCommandArgs("/sound 50", "/sound"), "50");
  assert.equal(matchSlashCommandArgs("/sound\tmute  ", "/sound"), "mute");
  assert.equal(matchSlashCommandArgs("/soundboard", "/sound"), null);
  assert.equal(matchSlashCommandArgs("/sound-check", "/sound"), null);

  assert.equal(matchSlashCommandArgs("/backlog", "/backlog"), "");
  assert.equal(matchSlashCommandArgs("/backlog 201", "/backlog"), "201");
  assert.equal(matchSlashCommandArgs("/backlog-item", "/backlog"), null);

  assert.equal(matchSlashCommandArgs("/memory", "/memory"), "");
  assert.equal(matchSlashCommandArgs("/memory bridge notes", "/memory"), "bridge notes");
  assert.equal(matchSlashCommandArgs("/memory-leak", "/memory"), null);

  assert.equal(matchSlashCommandArgs("/face", "/face"), "");
  assert.equal(matchSlashCommandArgs("/face settings", "/face"), "settings");
  assert.equal(matchSlashCommandArgs("/facebook", "/face"), null);

  // Multi-line inputs (LF or CR) are never matched as slash commands.
  assert.equal(matchSlashCommandArgs("/face settings\nline 2", "/face"), null);
  assert.equal(matchSlashCommandArgs("/face\r\nline 2", "/face"), null);
  assert.equal(matchSlashCommandArgs("\n/face settings", "/face"), null);
  assert.equal(matchSlashCommandArgs("/sound 50\nline 2", "/sound"), null);
});

test("unescapeHandoverCommand strips one leading slash only for handed-over command names", () => {
  for (const name of ["rooms", "post", "sound", "face", "backlog", "memory"]) {
    assert.equal(unescapeHandoverCommand(`//${name}`), `/${name}`);
    assert.equal(unescapeHandoverCommand(`//${name} arg1 arg2`), `/${name} arg1 arg2`);
    assert.equal(unescapeHandoverCommand(`//${name}\nline 2`), `/${name}\nline 2`);
    assert.equal(unescapeHandoverCommand(`  //${name}`), `  /${name}`);
  }
  // Unrelated // text, prefix collisions, triple slash, and wrong case stay verbatim (null).
  for (const raw of [
    "// comment in code",
    "//other",
    "//backlog-item",
    "//memory-leak",
    "//soundboard",
    "//facebook",
    "//rooms/1",
    "///backlog",
    "//BACKLOG",
    "/backlog",
    "\n//backlog",
  ]) {
    assert.equal(unescapeHandoverCommand(raw), null, raw);
  }
});

test("mj.ts hands over F4/F5 and exact single-line /backlog, /memory, /sound plus // escape", () => {
  const dir = dirname(fileURLToPath(import.meta.url));
  const src = readFileSync(join(dir, "mj.ts"), "utf8");
  assert.doesNotMatch(src, /handOver\("ship:memory"/);
  assert.doesNotMatch(src, /matchSlashCommandArgs\([^,]+,\s*"\/backlog"\)/);
  assert.doesNotMatch(src, /matchSlashCommandArgs\([^,]+,\s*"\/memory"\)/);
  assert.doesNotMatch(src, /matchSlashCommandArgs\([^,]+,\s*"\/sound"\)/);
  assert.match(src, /unescapeHandoverCommand\(value\)/);
  assert.match(src, /!value\.includes\("\\n"\) && !value\.includes\("\\r"\)/);
  assert.match(src, /matchSlashCommandArgs\(value, "\/face"\)[\s\S]{0,120}handOver\("ship:face", faceArgs, "\/face"\)/);
  assert.match(src, /if \(text === "\/backlog"\) return handOver\("ship:backlog", "", "\/backlog", undefined, value\);/);
  assert.match(src, /if \(text === "\/memory"\) return handOver\("ship:memcore", "", "\/memory", undefined, value\);/);
  assert.match(src, /if \(text === "\/sound"\) return handOver\("ship:sound", "", "\/sound"\);/);
  // Tool-detail key handler
  assert.match(src, /if \(openTool\) \{[\s\S]{0,800}matchesKey\(data, "f4"\)[\s\S]{0,120}handOver\("ship:backlog", "", "F4"\)/);
  assert.match(src, /if \(openTool\) \{[\s\S]{0,950}matchesKey\(data, "f5"\)[\s\S]{0,120}handOver\("ship:sound", "", "F5"\)/);
  // Main thread key handler (after activeDialog guard)
  assert.match(src, /if \(matchesKey\(data, "f4"\)\) return handOver\("ship:backlog", "", "F4"\);/);
  assert.match(src, /if \(matchesKey\(data, "f5"\)\) return handOver\("ship:sound", "", "F5"\);/);
  // Footer hint
  assert.match(src, /F1 map · F2 rooms · F3 post · F4 backlog · F5 sound/);
  // Session-bound say() and dispatchHandOver() wiring (R2-1, R2-2, R2-3)
  assert.match(src, /async function say\(ctx: ExtensionContext, text: string, target: Attached \| undefined = attached\)/);
  assert.match(src, /void dispatchHandOver\(/);
  assert.match(src, /void say\(ctx, text, targetSession\);/);
});

test("dispatchHandOver: R2-1 no-listener fallback skips aside() and binds strictly to originating view/session", async () => {
  // (a) Same view stays open: sends fallback with zero aside() calls (no flicker).
  let asideCalls = 0;
  const sent: string[] = [];
  const restored: string[] = [];
  const dropped: string[] = [];
  const notes: Array<{ msg: string; inView: boolean }> = [];
  await dispatchHandOver({
    event: "ship:backlog",
    args: "",
    what: "/backlog",
    ctx: { ui: { custom: async () => {} } },
    emit: () => {},
    aside: async (fn) => {
      asideCalls++;
      await fn();
    },
    isLive: () => true,
    isSameView: () => true,
    isViewOpen: () => true,
    fallbackToSession: "/backlog",
    sendFallback: (t) => sent.push(t),
    restoreFallbackToEditor: (t) => restored.push(t),
    onFallbackDropped: (m) => dropped.push(m),
    onNote: (msg, inView) => notes.push({ msg, inView }),
  });
  assert.equal(asideCalls, 0);
  assert.deepEqual(sent, ["/backlog"]);
  assert.deepEqual(restored, []);
  assert.deepEqual(dropped, []);
  assert.deepEqual(notes, []);

  // (b) View still open (!closed) but attached switched away before decision:
  //     must NOT send to either session; restores text into the originating editor.
  let sameView = true;
  const sentB: string[] = [];
  const restoredB: string[] = [];
  const droppedB: string[] = [];
  const pB = dispatchHandOver({
    event: "ship:memcore",
    args: "",
    what: "/memory",
    ctx: {},
    emit: () => {},
    aside: async (fn) => {
      asideCalls++;
      await fn();
    },
    isLive: () => true,
    isSameView: () => sameView,
    isViewOpen: () => true,
    fallbackToSession: "/memory",
    sendFallback: (t) => sentB.push(t),
    restoreFallbackToEditor: (t) => restoredB.push(t),
    onFallbackDropped: (m) => droppedB.push(m),
    onNote: () => {},
  });
  sameView = false;
  await pB;
  assert.equal(asideCalls, 0);
  assert.deepEqual(sentB, []);
  assert.deepEqual(restoredB, ["/memory"]);
  assert.deepEqual(droppedB, []);

  // (c) View closed before decision: must NOT send, must NOT touch editor, drops with visible note.
  let viewOpen = true;
  const sentC: string[] = [];
  const restoredC: string[] = [];
  const droppedC: string[] = [];
  const pC = dispatchHandOver({
    event: "ship:backlog",
    args: "",
    what: "/backlog",
    ctx: {},
    emit: () => {},
    aside: async (fn) => {
      asideCalls++;
      await fn();
    },
    isLive: () => true,
    isSameView: () => viewOpen,
    isViewOpen: () => viewOpen,
    fallbackToSession: "/backlog",
    sendFallback: (t) => sentC.push(t),
    restoreFallbackToEditor: (t) => restoredC.push(t),
    onFallbackDropped: (m) => droppedC.push(m),
    onNote: () => {},
  });
  viewOpen = false;
  await pC;
  assert.equal(asideCalls, 0);
  assert.deepEqual(sentC, []);
  assert.deepEqual(restoredC, []);
  assert.equal(droppedC.length, 1);
  assert.match(droppedC[0], /\/backlog: not sent/);

  // (d) Non-fallback hand-over (F4 and /sound) with no listener skips aside() and emits note.
  const notesD: Array<{ msg: string; inView: boolean }> = [];
  await dispatchHandOver({
    event: "ship:sound",
    args: "",
    what: "/sound",
    ctx: {},
    emit: () => {},
    aside: async (fn) => {
      asideCalls++;
      await fn();
    },
    isLive: () => true,
    isSameView: () => true,
    isViewOpen: () => true,
    onNote: (msg, inView) => notesD.push({ msg, inView }),
  });
  assert.equal(asideCalls, 0);
  assert.equal(notesD.length, 1);
  assert.equal(notesD[0].inView, true);
  assert.match(notesD[0].msg, /use \/\/sound for the session/);
});

test("dispatchHandOver: R2-2 rejected ask.wait never causes unhandledRejection, restores view, and shows one-line note", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    const events: string[] = [];
    const notes: Array<{ msg: string; inView: boolean }> = [];
    const sent: string[] = [];
    let onDoneCalls = 0;

    await dispatchHandOver({
      event: "ship:backlog",
      args: "",
      what: "/backlog",
      ctx: {},
      emit: (_ev, ask) => {
        ask.wait(Promise.reject(new Error("boom\n\x1b[31mred-escape")));
      },
      aside: async (fn) => {
        events.push("hide");
        try {
          await fn();
        } finally {
          events.push("restore");
        }
      },
      isLive: () => true,
      isSameView: () => true,
      isViewOpen: () => true,
      onDone: () => {
        onDoneCalls++;
      },
      fallbackToSession: "/backlog",
      sendFallback: (t) => sent.push(t),
      onNote: (msg, inView) => notes.push({ msg, inView }),
    });

    // Give Node a macrotask tick to surface any stray unhandledRejection.
    await new Promise((r) => setTimeout(r, 10));

    assert.deepEqual(unhandled, []);
    assert.deepEqual(events, ["hide", "restore"]);
    assert.deepEqual(sent, []);
    assert.equal(onDoneCalls, 0);
    assert.equal(notes.length, 1);
    assert.equal(notes[0].inView, true);
    assert.equal(notes[0].msg, "/backlog: failed (boom red-escape)");
    assert.equal(formatHandOverError(new Error("")), "hand-over failed");
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("dispatchHandOver: R2-3 reads live ask.taken for microtask listeners, hides before modal UI, and never double-fires", async () => {
  // (a) Microtask-delayed listener takes the event -> overlay runs, no fall-through.
  const order: string[] = [];
  const sent: string[] = [];
  await dispatchHandOver({
    event: "ship:memcore",
    args: "",
    what: "/memory",
    ctx: {
      ui: {
        custom: async () => {
          order.push("ui.custom");
        },
      },
    },
    emit: (_ev, ask) => {
      Promise.resolve().then(() => {
        ask.wait(ask.ctx.ui.custom());
      });
    },
    aside: async (fn) => {
      order.push("aside:hide");
      try {
        await fn();
      } finally {
        order.push("aside:restore");
      }
    },
    isLive: () => true,
    isSameView: () => true,
    isViewOpen: () => true,
    fallbackToSession: "/memory",
    sendFallback: (t) => sent.push(t),
    onNote: () => {},
  });
  assert.deepEqual(sent, []);
  assert.deepEqual(order, ["aside:hide", "ui.custom", "aside:restore"]);

  // (b) Synchronous listener calling ask.ctx.ui.custom() BEFORE ask.wait():
  //     aside must hide BEFORE ui.custom() executes.
  const syncOrder: string[] = [];
  let finishModal!: () => void;
  const pSync = dispatchHandOver({
    event: "ship:sound",
    args: "",
    what: "F5",
    ctx: {
      ui: {
        custom: () => {
          syncOrder.push("ui.custom");
          return new Promise<void>((r) => {
            finishModal = r;
          });
        },
      },
    },
    emit: (_ev, ask) => {
      ask.wait(ask.ctx.ui.custom());
    },
    aside: async (fn) => {
      syncOrder.push("aside:hide");
      try {
        await fn();
      } finally {
        syncOrder.push("aside:restore");
      }
    },
    isLive: () => true,
    isSameView: () => true,
    isViewOpen: () => true,
    onNote: () => {},
  });
  assert.deepEqual(syncOrder, ["aside:hide", "ui.custom"]);
  finishModal();
  await pSync;
  assert.deepEqual(syncOrder, ["aside:hide", "ui.custom", "aside:restore"]);

  // (c) Very late macrotask listener after fallback already ran -> fallback ran once,
  //     late ask.wait is ignored and its rejection does not crash.
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    const sentLate: string[] = [];
    let lateAsideCalls = 0;
    await dispatchHandOver({
      event: "ship:backlog",
      args: "",
      what: "/backlog",
      ctx: {},
      emit: (_ev, ask) => {
        setTimeout(() => {
          ask.wait(Promise.reject(new Error("too-late")));
        }, 5);
      },
      aside: async (fn) => {
        lateAsideCalls++;
        await fn();
      },
      isLive: () => true,
      isSameView: () => true,
      isViewOpen: () => true,
      fallbackToSession: "/backlog",
      sendFallback: (t) => sentLate.push(t),
      onNote: () => {},
    });
    await new Promise((r) => setTimeout(r, 25));
    assert.deepEqual(sentLate, ["/backlog"]);
    assert.equal(lateAsideCalls, 0);
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});
