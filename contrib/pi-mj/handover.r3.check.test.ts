import assert from "node:assert/strict";
import test from "node:test";

import { createThreadOverlayGate } from "./elicitation.ts";
import { dispatchHandOver, formatHandOverError, type HandOverAsk } from "./thread.ts";

test("R3 real-listener shape: sync ask.wait with real timer I/O (>2 microtasks) before ctx.ui.custom (pi-face /face settings & ship:post)", async () => {
  const gate = createThreadOverlayGate();
  const events: string[] = [];
  gate.mount({
    setHidden: (h) => events.push(h ? "hide" : "show"),
  });

  const rawUi = {
    tag: "raw-ui",
    theme: { fg: (_t: string, s: string) => s },
    notify(msg: string) {
      events.push(`notify:${this.tag}:${msg}`);
    },
    async custom() {
      events.push(`custom:${this.tag}`);
      await new Promise((r) => setTimeout(r, 10));
      return true;
    },
  };
  const rawCtx = {
    hasUI: true,
    ui: rawUi,
  };

  let fallbackSent = 0;
  let notes: string[] = [];
  let doneCount = 0;

  await dispatchHandOver({
    event: "ship:face",
    args: "settings",
    what: "/face",
    ctx: rawCtx,
    emit: (_ev, ask) => {
      // Mirrors pi-face.ts:247 + pi/settings.ts:84: sync ask.wait, then child-process I/O before ctx.ui.custom.
      ask.wait(
        (async () => {
          await new Promise((r) => setTimeout(r, 25));
          await ask.ctx.ui.custom();
          await new Promise((r) => setTimeout(r, 10));
          ask.ctx.ui.notify("kept");
        })(),
      );
    },
    aside: (fn) => gate.aside(fn),
    isLive: () => true,
    isSameView: () => true,
    isViewOpen: () => true,
    onDone: () => doneCount++,
    fallbackToSession: "/face settings",
    sendFallback: () => fallbackSent++,
    onNote: (m) => notes.push(m),
  });

  assert.equal(fallbackSent, 0);
  assert.deepEqual(notes, []);
  assert.equal(doneCount, 1);
  assert.deepEqual(events, ["hide", "custom:raw-ui", "notify:raw-ui:kept", "show"]);
});

test("R3 real-listener shape: helm multi-step rooms_ loop stays hidden across sequential ctx.ui.custom calls", async () => {
  const gate = createThreadOverlayGate();
  const events: string[] = [];
  gate.mount({ setHidden: (h) => events.push(h ? "hide" : "show") });

  const rawCtx = {
    hasUI: true,
    ui: {
      async custom() {
        events.push("custom");
        await new Promise((r) => setTimeout(r, 5));
        return null;
      },
    },
  };

  await dispatchHandOver({
    event: "ship:rooms",
    args: "",
    what: "F2",
    ctx: rawCtx,
    emit: (_ev, ask) => {
      ask.wait(
        (async () => {
          await ask.ctx.ui.custom();
          await new Promise((r) => setTimeout(r, 5));
          await ask.ctx.ui.custom();
        })(),
      );
    },
    aside: (fn) => gate.aside(fn),
    isLive: () => true,
    isSameView: () => true,
    isViewOpen: () => true,
    onNote: () => assert.fail("unexpected note"),
  });

  assert.deepEqual(events, ["hide", "custom", "custom", "show"]);
});

test("R3 Proxy: covers all 5 modal methods, binds this on non-modal and future methods, and tolerates post-handover ctx reuse", async () => {
  const gate = createThreadOverlayGate();
  let hideCount = 0;
  let showCount = 0;
  gate.mount({
    setHidden: (h) => (h ? hideCount++ : showCount++),
  });

  let savedCtx: typeof rawCtx | undefined;
  const calls: string[] = [];
  const rawUi = {
    id: "ui-receiver",
    theme: { name: "dark" },
    custom() {
      calls.push(`custom:${this.id}`);
      return Promise.resolve("c");
    },
    select() {
      calls.push(`select:${this.id}`);
      return Promise.resolve("s");
    },
    confirm() {
      calls.push(`confirm:${this.id}`);
      return Promise.resolve(true);
    },
    input() {
      calls.push(`input:${this.id}`);
      return Promise.resolve("i");
    },
    editor() {
      calls.push(`editor:${this.id}`);
      return Promise.resolve("e");
    },
    notify(m: string) {
      calls.push(`notify:${this.id}:${m}`);
    },
    setStatus(k: string) {
      calls.push(`setStatus:${this.id}:${k}`);
    },
    futurePiMethod(x: number) {
      calls.push(`future:${this.id}:${x}`);
      return x * 2;
    },
  };
  const rawCtx = {
    id: "ctx-receiver",
    hasUI: true,
    ui: rawUi,
    ctxMethod() {
      return this.id;
    },
  };

  await dispatchHandOver({
    event: "ship:backlog",
    args: "",
    what: "/backlog",
    ctx: rawCtx,
    emit: (_ev, ask: HandOverAsk<typeof rawCtx>) => {
      savedCtx = ask.ctx;
      ask.wait(
        (async () => {
          assert.equal(ask.ctx.hasUI, true);
          assert.equal(ask.ctx.ctxMethod(), "ctx-receiver");
          assert.equal(ask.ctx.ui.theme.name, "dark");
          assert.equal(ask.ctx.ui.futurePiMethod(21), 42);
          ask.ctx.ui.notify("hi");
          ask.ctx.ui.setStatus("k");
          assert.equal(await ask.ctx.ui.custom(), "c");
          assert.equal(await ask.ctx.ui.select(), "s");
          assert.equal(await ask.ctx.ui.confirm(), true);
          assert.equal(await ask.ctx.ui.input(), "i");
          assert.equal(await ask.ctx.ui.editor(), "e");
        })(),
      );
    },
    aside: (fn) => gate.aside(fn),
    isLive: () => true,
    isSameView: () => true,
    isViewOpen: () => true,
    onNote: () => assert.fail("unexpected note"),
  });

  assert.equal(hideCount, 1);
  assert.equal(showCount, 1);

  // Reusing savedCtx AFTER hand-over ended must work cleanly without re-hiding or crashing.
  assert.ok(savedCtx);
  savedCtx.ui.notify("later");
  assert.equal(await savedCtx.ui.custom(), "c");
  assert.equal(hideCount, 1);
  assert.equal(showCount, 1);
  assert.ok(calls.includes("notify:ui-receiver:later"));
});

test("R3 formatHandOverError strips ANSI/OSC/BEL/bidi/newlines, never leaks stack, handles escape-only and >160 chars", () => {
  const hostile = new Error("bad\x1b[31mRED\x1b]52;c;YWJj\x07\x1b]8;;https://evil\x07link\x1b]8;;\x07\nline2\r\u202eevil");
  hostile.stack = "Error: bad\n    at secretFrame (/secret/path.ts:1:1)";
  const formatted = formatHandOverError(hostile);
  assert.equal(/[\x00-\x1f\x7f\u202e]/.test(formatted), false, formatted);
  assert.equal(formatted.includes("secretFrame"), false);
  assert.equal(formatted.includes("\n"), false);
  assert.equal(formatted.includes("RED"), true);

  assert.equal(formatHandOverError(new Error("\x1b[31m\x1b]52;c;abc\x07\r\n")), "hand-over failed");
  const longMsg = formatHandOverError(new Error("a".repeat(300)));
  assert.equal(longMsg.length, 158);
  assert.equal(longMsg.endsWith("…"), true);
});
