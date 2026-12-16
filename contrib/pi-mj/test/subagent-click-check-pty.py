#!/usr/bin/env python3
"""Independent real-pi PTY checker suite for #203 (sub-agent click + Esc return stack).

Covers paths omitted or weakly asserted in subagent-click-pty.py:
  1. Right-click, middle-click, wheel, and left-drag on sub-agent rows do not navigate.
  2. Esc in open tool reader (Ctrl+O) and Esc with Tab-selected tool chip while returnStack
     is NON-EMPTY stay in the child view and preserve returnStack.
  3. Esc inside a docked Decision Card dialog while returnStack is NON-EMPTY cancels only
     the dialog and preserves returnStack; clicking sub-agent rows during openTool is ignored.
  4. Ctrl+D on empty line, /back, and /detach from Grandchild.
  5. F1 map opened from Grandchild (NON-EMPTY returnStack) attaching to Child verifies
     Child body actually loads, 'esc back to' is cleared, and Esc returns straight to Root.
  6. Clicking a suspended sub-agent opens Resume confirm; Esc declines, opens view with
     return hint, and Esc returns to Root.
  7. Plain pi (MJ_PI_ROOT unset): /mj attach -> 3-level drill-down -> Esc unwinds to pi;
     parent-gone Esc returns to pi with plain warning.
  8. Hostile OSC 8 / OSC 52 / BEL / CSI / bidi / newlines in titles never leak to raw PTY.
  9. Live terminal resize (120x32 -> 60x14 + SIGWINCH) drops [open], shrinks header rows,
     and clicking the resized row opens the right sub-agent.
"""
import fcntl
import importlib.util
import json
import os
import pty
import select
import shutil
import signal
import struct
import subprocess
import sys
import tempfile
import termios
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("sc", str(HERE / "subagent-click-pty.py"))
sc = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sc)


def run_pi_env(ms, rows=32, cols=120, root_id=sc.ROOT_ID):
    tmp = tempfile.mkdtemp(prefix="pimj-subcheck-pty-")
    bindir = os.path.join(tmp, "bin")
    os.makedirs(bindir)
    with open(os.path.join(bindir, "mj"), "w") as f:
        f.write(f'#!/bin/sh\necho \'{{"api_address":"127.0.0.1:{ms.port}","api_token":"tok"}}\'\n')
    os.chmod(os.path.join(bindir, "mj"), 0o755)
    cfg_dir = os.path.join(tmp, "xdg-config", "mjolnir")
    os.makedirs(cfg_dir)
    with open(os.path.join(cfg_dir, "config.toml"), "w") as f:
        f.write('[notify]\nmode = "terminal"\nbell = false\ndelay_seconds = 0\n')
    state_dir = os.path.join(tmp, "xdg-state")
    os.makedirs(state_dir)
    agent_dir = os.path.join(tmp, "pi-agent")
    os.makedirs(agent_dir)

    env = dict(os.environ)
    env.pop("TMUX", None)
    env.pop("TMUX_PANE", None)
    env.pop("MJ_PI_ROOT", None)
    env.update(
        PATH=f"{bindir}:{os.environ.get('PATH', '')}",
        PI_CODING_AGENT_DIR=agent_dir,
        XDG_CONFIG_HOME=os.path.join(tmp, "xdg-config"),
        XDG_STATE_HOME=state_dir,
        AGENT_FACE_AGENT="none",
        TERM="xterm-256color",
    )
    if root_id is not None:
        env["MJ_PI_ROOT"] = root_id

    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
    proc = subprocess.Popen(
        ["pi", "--no-session", "--no-extensions", "--no-mcp", "--offline", "-e", sc.MJ_TS],
        stdin=slave,
        stdout=slave,
        stderr=slave,
        env=env,
        close_fds=True,
    )
    os.close(slave)
    screen = sc.MiniScreen(rows, cols)
    raw_chunks = []

    def pump(dur):
        end = time.time() + dur
        while time.time() < end:
            r, _, _ = select.select([master], [], [], 0.05)
            if r:
                try:
                    chunk = os.read(master, 65536).decode("utf-8", "replace")
                    raw_chunks.append(chunk)
                    screen.feed(chunk)
                except OSError:
                    break

    def wait_for(needle, timeout=4.0):
        deadline = time.time() + timeout
        while time.time() < deadline:
            pos = screen.find_text(needle)
            if pos is not None:
                return pos
            pump(0.1)
        return None

    def send(s):
        os.write(master, s.encode())

    def sgr_click(row_1based, col_1based):
        send(f"\x1b[<0;{col_1based};{row_1based}M\x1b[<0;{col_1based};{row_1based}m")

    def resize(new_rows, new_cols):
        screen.rows = new_rows
        screen.cols = new_cols
        screen.grid = [[" "] * new_cols for _ in range(new_rows)]
        screen.r = 0
        screen.c = 0
        fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", new_rows, new_cols, 0, 0))
        os.kill(proc.pid, signal.SIGWINCH)

    def cleanup():
        proc.terminate()
        try:
            proc.wait(timeout=2)
        except subprocess.TimeoutExpired:
            proc.kill()
        os.close(master)
        shutil.rmtree(tmp, ignore_errors=True)

    return pump, wait_for, send, sgr_click, resize, screen, raw_chunks, cleanup


def main():
    failures = []

    def check(name, cond, detail=""):
        status = "PASS" if cond else "FAIL"
        print(f"[{status}] {name}" + (f" ({detail})" if detail else ""), flush=True)
        if not cond:
            failures.append(name)

    # Part 1: Root console - mouse buttons, tool overlay, non-empty stack dialog/F1/Ctrl+D/back/detach/suspended
    ms = sc.MockServer()
    susp_id = "ee444444444444444444444444444444"
    now_ms = int(time.time() * 1000)
    ms.rows = {
        sc.ROOT_ID: sc.make_row(sc.ROOT_ID, "Glyph Construct", phase="idle", last_ms=now_ms - 5000),
        sc.CHILD_ID: sc.make_row(sc.CHILD_ID, "Builder Child", parent_id=sc.ROOT_ID, task_name="child-worker", last_ms=now_ms - 2000),
        sc.GRAND_ID: sc.make_row(sc.GRAND_ID, "Inspector Grandchild", parent_id=sc.CHILD_ID, task_name="grand-worker", last_ms=now_ms - 1000),
        susp_id: {
            **sc.make_row(susp_id, "Suspended Sub", parent_id=sc.ROOT_ID, task_name="susp-worker", phase="idle", last_ms=now_ms - 1000),
            "state": "stopped",
            "lifecycle": "suspended",
            "attention": "idle",
        },
    }
    orig_cls = ms.s.RequestHandlerClass
    orig_get = orig_cls.do_GET

    def custom_get(self):
        if self.path.startswith(f"/api/v1/conversations/{sc.CHILD_ID}"):
            body = json.dumps({
                "latest_seq": 2,
                "presentation_key": "pk-child",
                "reset": False,
                "entries": [
                    {"id": 1, "updated_seq": 1, "role": "agent", "label": "Agent", "lines": ["CHILD_BODY_MARKER: Building."], "glyph": "◆", "tone": "agent"},
                    {"id": 2, "updated_seq": 2, "role": "tool", "label": "bash", "lines": ["✓ $ echo hello"], "glyph": "·", "tone": "tool", "stable_id": "tool-1", "tool_status": "done"},
                ],
            }).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(body)
            return
        if "/items/tool-1/detail" in self.path:
            body = json.dumps({"stable_id": "tool-1", "title": "$ echo hello", "status": "done", "output": {"stdout": "TOOL_DETAIL_OK"}}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(body)
            return
        return orig_get(self)

    orig_cls.do_GET = custom_get
    pump, wait_for, send, sgr_click, resize, screen, _raw, cleanup = run_pi_env(ms, root_id=sc.ROOT_ID)
    try:
        check("Root view opens", wait_for("ROOT_BODY_MARKER", 5.0) is not None)
        cpos = wait_for("child-worker", 2.0)
        assert cpos is not None
        r, c = cpos[0], cpos[1] + 2
        send(f"\x1b[<2;{c};{r}M\x1b[<2;{c};{r}m")
        send(f"\x1b[<1;{c};{r}M\x1b[<1;{c};{r}m")
        send(f"\x1b[<64;{c};{r}M\x1b[<65;{c};{r}M")
        send(f"\x1b[<0;{c};{r}M\x1b[<32;{c+8};{r}M\x1b[<0;{c+8};{r}m")
        pump(0.4)
        check("Right/middle/wheel/drag on sub-agent row stay on Root", screen.find_text("ROOT_BODY_MARKER") is not None)

        # Drill Root -> Child, test Ctrl+O tool overlay & Tab selection Esc with non-empty returnStack
        sgr_click(r, c)
        check("Click opens Child", wait_for("CHILD_BODY_MARKER", 4.0) is not None)
        send("\x0f")
        check("Ctrl+O opens tool reader in Child", wait_for("[× close]", 3.0) is not None)
        sgr_click(2, 10)
        pump(0.3)
        check("Click over header row during openTool does not navigate", screen.find_text("[× close]") is not None and screen.find_text("GRAND_BODY_MARKER") is None)
        send("\x1b")
        pump(0.4)
        check("Esc in openTool closes only tool reader and preserves returnStack", screen.find_text("CHILD_BODY_MARKER") is not None and screen.find_text("esc back to Glyph Construct") is not None)
        send("\t")
        pump(0.2)
        send("\x1b")
        pump(0.3)
        check("Esc with Tab-selected tool chip stays in Child", screen.find_text("CHILD_BODY_MARKER") is not None)

        # Drill Child -> Grandchild, test Esc in docked dialog while returnStack is [Root, Child]
        gpos = wait_for("grand-worker", 2.0)
        assert gpos is not None
        pump(0.6)
        sgr_click(gpos[0], gpos[1] + 2)
        check("Click opens Grandchild", wait_for("GRAND_BODY_MARKER", 4.0) is not None)
        ms.push_decision({
            "decision_id": "dec-grand",
            "session_id": sc.GRAND_ID,
            "status": "open",
            "created_at_ms": now_ms,
            "headline": "Grandchild decision?",
            "options": [{"id": "y", "label": "ApproveGrand"}, {"id": "n", "label": "HoldGrand"}],
        })
        dpos = wait_for("Grandchild decision?", 3.0)
        assert dpos is not None
        sgr_click(dpos[0], dpos[1] + 2)
        check("Decision dialog opens docked in Grandchild", wait_for("HoldGrand", 3.0) is not None)
        send("\x1b")
        pump(0.4)
        check("Esc in dialog with non-empty returnStack stays in Grandchild", screen.find_text("GRAND_BODY_MARKER") is not None and screen.find_text("esc back to child-worker") is not None)
        ms.remove_decision("dec-grand")
        pump(0.3)

        # Ctrl+D unwinds Grandchild -> Child, /back unwinds Child -> Root
        send("\x04")
        check("Ctrl+D on empty line returns Grandchild -> Child", wait_for("CHILD_BODY_MARKER", 3.0) is not None)
        send("/back\r")
        check("/back returns Child -> Root", wait_for("ROOT_BODY_MARKER", 3.0) is not None)

        # F1 opened from Grandchild (non-empty stack) attaching to Child clears stack
        cpos2 = wait_for("child-worker", 2.0)
        pump(0.6)
        sgr_click(cpos2[0], cpos2[1] + 2)
        assert wait_for("CHILD_BODY_MARKER", 3.0) is not None
        gpos2 = wait_for("grand-worker", 2.0)
        pump(0.6)
        sgr_click(gpos2[0], gpos2[1] + 2)
        assert wait_for("GRAND_BODY_MARKER", 3.0) is not None
        send("\x1bOP")
        assert wait_for("enter attach", 3.0) is not None
        send("\x1b[A\r")
        check("F1 from Grandchild opens Child body directly", wait_for("CHILD_BODY_MARKER", 4.0) is not None)
        check("F1-attached Child clears 'esc back to' hint", screen.find_text("esc back to ") is None and screen.find_text("esc or ctrl+d back") is not None)
        send("\x1b")
        check("Esc in F1-attached Child returns straight to Root", wait_for("ROOT_BODY_MARKER", 3.0) is not None)

        # /detach from Grandchild clears stack and returns straight to Root
        cpos3 = wait_for("child-worker", 2.0)
        pump(0.6)
        sgr_click(cpos3[0], cpos3[1] + 2)
        assert wait_for("CHILD_BODY_MARKER", 3.0) is not None
        gpos3 = wait_for("grand-worker", 2.0)
        pump(0.6)
        sgr_click(gpos3[0], gpos3[1] + 2)
        assert wait_for("GRAND_BODY_MARKER", 3.0) is not None
        send("/detach\r")
        check("/detach from Grandchild returns straight to Root", wait_for("ROOT_BODY_MARKER", 3.0) is not None)

        # Suspended sub-agent click -> Resume confirm -> Esc -> view opens with return hint -> Esc to Root
        spos = wait_for("susp-worker", 2.0)
        assert spos is not None
        pump(0.6)
        sgr_click(spos[0], spos[1] + 2)
        check("Clicking suspended sub-agent shows Resume confirm", wait_for("Resume", 3.0) is not None)
        send("\x1b")
        pump(0.5)
        check("Declining resume opens view with 'esc back to Glyph Construct'", screen.find_text("the session is not running") is not None and screen.find_text("esc back to Glyph Construct") is not None)
        send("\x1b")
        check("Esc from suspended sub-agent returns to Root", wait_for("ROOT_BODY_MARKER", 3.0) is not None)
    finally:
        cleanup()
        ms.close()

    # Part 2: Plain pi (NO MJ_PI_ROOT)
    ms2 = sc.MockServer()
    pump, wait_for, send, sgr_click, resize, screen, _raw2, cleanup = run_pi_env(ms2, root_id=None)
    try:
        pump(1.2)
        send("/mj attach Glyph\r")
        check("Plain pi /mj attach opens Root", wait_for("ROOT_BODY_MARKER", 5.0) is not None)
        cpos = wait_for("child-worker", 2.0)
        assert cpos is not None
        sgr_click(cpos[0], cpos[1] + 2)
        assert wait_for("CHILD_BODY_MARKER", 4.0) is not None
        gpos = wait_for("grand-worker", 2.0)
        pump(0.6)
        sgr_click(gpos[0], gpos[1] + 2)
        assert wait_for("GRAND_BODY_MARKER", 4.0) is not None
        send("\x1b")
        check("Plain pi Esc1 returns Grandchild -> Child", wait_for("CHILD_BODY_MARKER", 3.0) is not None)
        send("\x1b")
        check("Plain pi Esc2 returns Child -> Root", wait_for("ROOT_BODY_MARKER", 3.0) is not None)
        send("\x1b")
        pump(0.8)
        check("Plain pi Esc3 returns Root -> pi prompt", screen.find_text("ROOT_BODY_MARKER") is None)

        send("/mj attach Glyph\r")
        assert wait_for("ROOT_BODY_MARKER", 4.0) is not None
        cpos2 = wait_for("child-worker", 2.0)
        pump(0.6)
        sgr_click(cpos2[0], cpos2[1] + 2)
        assert wait_for("CHILD_BODY_MARKER", 4.0) is not None
        ms2.delete_row(sc.ROOT_ID)
        pump(0.3)
        send("\x1b")
        pump(0.8)
        check("Plain pi Esc when parent gone returns to pi with warning", screen.find_text("CHILD_BODY_MARKER") is None and screen.find_text("is gone") is not None)
    finally:
        cleanup()
        ms2.close()

    # Part 3: Hostile escapes + live resize (120x32 -> 60x14)
    ms3 = sc.MockServer()
    esc = "\x1b"
    hostile_root = f"{esc}]52;c;cHduZWQ=\x07{esc}]8;;https://evil.invalid{esc}\\RootClean{esc}]8;;{esc}\\\u202e\nLine2"
    hostile_child = f"{esc}]52;p;ZXZpbA=={esc}\\{esc}[31mChildClean\x07\u202e\r\nBad"
    ms3.rows = {
        sc.ROOT_ID: sc.make_row(sc.ROOT_ID, hostile_root, phase="idle", last_ms=now_ms - 5000),
        sc.CHILD_ID: sc.make_row(sc.CHILD_ID, hostile_child, parent_id=sc.ROOT_ID, task_name=hostile_child, last_ms=now_ms - 1000),
        sc.GRAND_ID: sc.make_row(sc.GRAND_ID, "Grand Clean", parent_id=sc.CHILD_ID, task_name="grand-clean", last_ms=now_ms - 500),
    }
    for i in range(6):
        sid = f"ff{i:030d}"
        ms3.rows[sid] = sc.make_row(sid, f"Resize Task {i}", parent_id=sc.ROOT_ID, task_name=f"rz-{i}", last_ms=now_ms - 2000 - i * 100)

    pump, wait_for, send, sgr_click, resize, screen, raw3, cleanup = run_pi_env(ms3, rows=32, cols=120, root_id=sc.ROOT_ID)
    try:
        assert wait_for("ROOT_BODY_MARKER", 5.0) is not None
        assert wait_for("ChildClean", 2.0) is not None
        resize(14, 60)
        pump(0.8)
        cpos_n = screen.find_text("ChildClean")
        check("After resize 60x14, ChildClean visible and [open] dropped", cpos_n is not None and "[open]" not in screen.line_text(cpos_n[0]))
        check("After resize 60x14, header shrank with overflow line", screen.find_text("… 5 more") is not None)
        if cpos_n is not None:
            sgr_click(cpos_n[0], cpos_n[1] + 2)
            check("Click on resized 60x14 row opens Child", wait_for("CHILD_BODY_MARKER", 4.0) is not None)
            gpos_n = wait_for("grand-clean", 2.0)
            assert gpos_n is not None
            pump(0.6)
            sgr_click(gpos_n[0], gpos_n[1] + 2)
            assert wait_for("GRAND_BODY_MARKER", 4.0) is not None
            ms3.delete_row(sc.CHILD_ID)
            pump(0.3)
            send("\x1b")
            assert wait_for("ROOT_BODY_MARKER", 4.0) is not None
            check("Parent-gone flash with hostile child title displays safely", screen.find_text("is gone") is not None)
        raw_all = "".join(raw3)
        check(
            "Zero hostile OSC 52 / OSC 8 / bidi payloads in raw PTY stream",
            all(bad not in raw_all for bad in ["cHduZWQ=", "ZXZpbA==", "evil.invalid", "\u202e", "\x1b]52;", "\x1b]8;;https://evil"]),
        )
    finally:
        cleanup()
        ms3.close()

    print(f"\nSummary: {len(failures)} failures", flush=True)
    sys.exit(1 if failures else 0)


if __name__ == "__main__":
    main()
