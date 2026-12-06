// node --test contrib/pi-mj/thread.test.ts (node 23.6 or later: it runs TypeScript itself)
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  applyScrollDelta,
  buildCopyPickChoices,
  buildVisibleConversation,
  copyToClipboard,
  earlierEntriesBanner,
  formatCopyNotice,
  historyItemToEntry,
  HistoryWindow,
  mergeHistoryPage,
  osc52Sequence,
  parseCopyCommand,
  routeThreadMouse,
  SAFE_OSC52_ENCODED_BYTES,
  selectCopyTarget,
  type HistoryItem,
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
