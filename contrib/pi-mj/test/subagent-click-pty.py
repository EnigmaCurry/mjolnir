#!/usr/bin/env python3
"""Real-pi PTY regression suite for clickable aboard sub-agent rows and Esc return stack (#203).

Usage:
    python3 contrib/pi-mj/test/subagent-click-pty.py [path/to/mj.ts]

Starts a local mock Mjolnir daemon, launches real `pi` in an isolated temp
PI_CODING_AGENT_DIR with `MJ_PI_ROOT` set, and verifies end-to-end with real
SGR mouse clicks and Esc keypresses:
  1. Sub-agent rows render with quiet `[open]` hint; overflow line (`… N more`) does not.
  2. Clicking header row 1, blank space between text and `[open]`, overflow line,
     or rule line does nothing (stays on root view).
  3. Clicking a sub-agent row opens its view (same attach path as F1 map) with
     `esc back to <PARENT>` on the help line; clicking a grandchild's `[open]`
     drills down another level with `esc back to <CHILD>`.
  4. Pressing Esc twice unwinds Grandchild -> Child -> Root.
  5. While a docked dialog owns the screen, `[open]` hides and clicking a
     sub-agent row does NOT fire or navigate away.
  6. When an intermediate parent disappears while viewing a grandchild, Esc
     skips the gone parent, returns to the surviving ancestor (Root), and shows
     a plain status line.
"""
import fcntl
import http.server
import json
import os
import pty
import queue
import re
import select
import shutil
import socketserver
import struct
import subprocess
import sys
import tempfile
import termios
import threading
import time
from pathlib import Path

DEFAULT_MJ_TS = str((Path(__file__).resolve().parent.parent / "mj.ts"))
MJ_TS = sys.argv[1] if len(sys.argv) > 1 else DEFAULT_MJ_TS

ROOT_ID = "aa111111111111111111111111111111"
CHILD_ID = "bb222222222222222222222222222222"
GRAND_ID = "cc333333333333333333333333333333"


def make_row(sid, title, parent_id=None, task_name=None, phase="running", last_ms=1797000000000):
    row = {
        "id": sid,
        "title": title,
        "workspace_id": "ws-1",
        "profile_id": "claude",
        "target_id": "localhost",
        "state": "running",
        "lifecycle": "live",
        "chat_phase": phase,
        "attention": "working" if phase == "running" else "idle",
        "notification_card": None,
        "transitioning": False,
        "has_checkpoint": True,
        "has_error": False,
        "last_activity_at_ms": last_ms,
    }
    if parent_id:
        row["subagent_parent_id"] = parent_id
    if task_name:
        row["subagent_task_name"] = task_name
    return row


class MiniScreen:
    """Minimal ANSI screen tracker for locating rendered text (1-based row/col)."""

    def __init__(self, rows=32, cols=120):
        self.rows = rows
        self.cols = cols
        self.grid = [[" "] * cols for _ in range(rows)]
        self.r = 0
        self.c = 0

    def feed(self, data):
        i = 0
        n = len(data)
        while i < n:
            ch = data[i]
            if ch == "\x1b":
                if i + 1 < n and data[i + 1] == "[":
                    m = re.match(r"\x1b\[([0-9;?><!]*)([a-zA-Z@`])", data[i:])
                    if m:
                        params, cmd = m.group(1), m.group(2)
                        i += len(m.group(0))
                        if cmd in ("H", "f"):
                            parts = [p for p in params.split(";") if p.isdigit()]
                            self.r = max(0, min(self.rows - 1, (int(parts[0]) - 1) if len(parts) >= 1 else 0))
                            self.c = max(0, min(self.cols - 1, (int(parts[1]) - 1) if len(parts) >= 2 else 0))
                        elif cmd == "G":
                            col = int(params) if params.isdigit() else 1
                            self.c = max(0, min(self.cols - 1, col - 1))
                        elif cmd == "A":
                            self.r = max(0, self.r - (int(params) if params.isdigit() else 1))
                        elif cmd == "B":
                            self.r = min(self.rows - 1, self.r + (int(params) if params.isdigit() else 1))
                        elif cmd == "C":
                            self.c = min(self.cols - 1, self.c + (int(params) if params.isdigit() else 1))
                        elif cmd == "D":
                            self.c = max(0, self.c - (int(params) if params.isdigit() else 1))
                        elif cmd == "J":
                            mode = int(params) if params.isdigit() else 0
                            if mode in (2, 3):
                                self.grid = [[" "] * self.cols for _ in range(self.rows)]
                        elif cmd == "K":
                            mode = int(params) if params.isdigit() else 0
                            if mode == 0:
                                for x in range(self.c, self.cols):
                                    self.grid[self.r][x] = " "
                            elif mode == 2:
                                self.grid[self.r] = [" "] * self.cols
                        continue
                elif i + 1 < n and data[i + 1] == "]":
                    m = re.match(r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)", data[i:])
                    if m:
                        i += len(m.group(0))
                        continue
                i += 1
                continue
            if ch == "\r":
                self.c = 0
            elif ch == "\n":
                self.r = min(self.rows - 1, self.r + 1)
            elif ch >= " ":
                if 0 <= self.r < self.rows and 0 <= self.c < self.cols:
                    self.grid[self.r][self.c] = ch
                self.c = min(self.cols - 1, self.c + 1)
            i += 1

    def find_text(self, needle):
        for r in range(self.rows):
            line = "".join(self.grid[r])
            idx = line.find(needle)
            if idx >= 0:
                return (r + 1, idx + 1)
        return None

    def line_text(self, row_1based):
        return "".join(self.grid[row_1based - 1])

    def dump(self):
        return "\n".join(f"{r+1:02d}: {''.join(self.grid[r]).rstrip()}" for r in range(self.rows))


class MockServer:
    def __init__(self):
        self.seq = 1
        self.rows = {
            ROOT_ID: make_row(ROOT_ID, "Glyph Construct", phase="idle", last_ms=1797000000000),
            CHILD_ID: make_row(CHILD_ID, "Builder Child", parent_id=ROOT_ID, task_name="child-worker", last_ms=1797000050000),
            GRAND_ID: make_row(GRAND_ID, "Inspector Grandchild", parent_id=CHILD_ID, task_name="grand-worker", last_ms=1797000060000),
        }
        # Extra working siblings under ROOT so ROOT shows an overflow line ("… 3 more").
        for i in range(9):
            sid = f"dd{i:030d}"
            self.rows[sid] = make_row(
                sid, f"Extra Task {i}", parent_id=ROOT_ID, task_name=f"extra-{i}", last_ms=1797000010000 + i * 100
            )
        self.conversations = {
            ROOT_ID: "ROOT_BODY_MARKER: Bridge ready.",
            CHILD_ID: "CHILD_BODY_MARKER: Building module.",
            GRAND_ID: "GRAND_BODY_MARKER: Inspecting logs.",
        }
        self.decisions = {}
        self.sse_queues = []
        self.lock = threading.Lock()
        ms = self

        class THS(socketserver.ThreadingMixIn, http.server.HTTPServer):
            daemon_threads = True

        class H(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_GET(self):
                if self.path.startswith("/api/v1/viewer/events"):
                    self.send_response(200)
                    self.send_header("Content-Type", "text/event-stream")
                    self.end_headers()
                    q = queue.Queue()
                    with ms.lock:
                        snap = {
                            "kind": "snapshot",
                            "cursor": {"incarnation": "inc-sub", "sequence": ms.seq},
                            "snapshot": {
                                "sessions": [dict(r) for r in ms.rows.values()],
                                "workspaces": [{"id": "ws-1", "name": "agent-face"}],
                            },
                            "conversation_versions": {
                                sid: {"latest_seq": 1, "presentation_key": f"pk-{sid[:8]}"} for sid in ms.rows
                            },
                        }
                        init_frames = [
                            f"event: runtime\ndata: {json.dumps(snap)}\n\n".encode(),
                            b'event: runtime\ndata: {"kind":"decision_cards_reset"}\n\n',
                            b'event: runtime\ndata: {"kind":"decision_cards_synced"}\n\n',
                        ]
                        ms.sse_queues.append(q)
                    try:
                        for payload in init_frames:
                            self.wfile.write(payload)
                        self.wfile.flush()
                        while True:
                            c = q.get()
                            if c is None:
                                break
                            self.wfile.write(c)
                            self.wfile.flush()
                    except Exception:
                        pass
                    return
                if self.path.startswith("/api/v1/conversations/"):
                    sid = self.path.split("/conversations/")[1].split("?")[0]
                    msg = ms.conversations.get(sid, f"BODY:{sid[:8]}")
                    body = json.dumps(
                        {
                            "latest_seq": 1,
                            "presentation_key": f"pk-{sid[:8]}",
                            "reset": False,
                            "entries": [
                                {
                                    "id": 1,
                                    "updated_seq": 1,
                                    "role": "agent",
                                    "label": "Agent",
                                    "lines": [msg],
                                    "glyph": "◆",
                                    "tone": "agent",
                                }
                            ],
                        }
                    ).encode()
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(body)
                    return
                if self.path.startswith("/api/v1/sessions/"):
                    if "/transcript" in self.path or "/usage" in self.path:
                        self.send_response(200)
                        self.send_header("Content-Type", "application/json")
                        self.end_headers()
                        self.wfile.write(b'{"items":[],"records":[]}')
                        return
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(b'{"config_options":[]}')
                    return
                self.send_response(404)
                self.end_headers()

            def do_POST(self):
                n = int(self.headers.get("Content-Length", "0"))
                if n:
                    self.rfile.read(n)
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(b"{}")

        self.s = THS(("127.0.0.1", 0), H)
        self.port = self.s.server_address[1]
        threading.Thread(target=self.s.serve_forever, daemon=True).start()

    def _broadcast(self, frame):
        payload = f"event: runtime\ndata: {json.dumps(frame)}\n\n".encode()
        for q in list(self.sse_queues):
            q.put(payload)

    def delete_row(self, sid):
        with self.lock:
            self.rows.pop(sid, None)
            prev = self.seq
            self.seq += 1
            self._broadcast(
                {
                    "kind": "delta",
                    "from": {"incarnation": "inc-sub", "sequence": prev},
                    "cursor": {"incarnation": "inc-sub", "sequence": self.seq},
                    "sessions": [[sid, None]],
                }
            )

    def push_decision(self, card):
        with self.lock:
            self.decisions[card["decision_id"]] = card
            self._broadcast({"kind": "decision_cards_batch"})
            self._broadcast({"kind": "decision_card", "card": card})
            self._broadcast({"kind": "decision_cards_synced"})

    def remove_decision(self, decision_id):
        with self.lock:
            self.decisions.pop(decision_id, None)
            self._broadcast({"kind": "decision_cards_batch"})
            self._broadcast({"kind": "decision_card_removed", "decision_id": decision_id})
            self._broadcast({"kind": "decision_cards_synced"})

    def close(self):
        with self.lock:
            for q in self.sse_queues:
                q.put(None)
        self.s.shutdown()


def run_pi(ms, rows=32, cols=120):
    tmp = tempfile.mkdtemp(prefix="pimj-subclick-pty-")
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
    env.update(
        PATH=f"{bindir}:{os.environ.get('PATH', '')}",
        MJ_PI_ROOT=ROOT_ID,
        PI_CODING_AGENT_DIR=agent_dir,
        XDG_CONFIG_HOME=os.path.join(tmp, "xdg-config"),
        XDG_STATE_HOME=state_dir,
        AGENT_FACE_AGENT="none",
        TERM="xterm-256color",
    )

    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
    proc = subprocess.Popen(
        ["pi", "--no-session", "--no-extensions", "--no-mcp", "--offline", "-e", MJ_TS],
        stdin=slave,
        stdout=slave,
        stderr=slave,
        env=env,
        close_fds=True,
    )
    os.close(slave)
    screen = MiniScreen(rows, cols)

    def pump(dur):
        end = time.time() + dur
        while time.time() < end:
            r, _, _ = select.select([master], [], [], 0.05)
            if r:
                try:
                    chunk = os.read(master, 65536).decode("utf-8", "replace")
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

    def cleanup():
        proc.terminate()
        try:
            proc.wait(timeout=2)
        except subprocess.TimeoutExpired:
            proc.kill()
        os.close(master)
        shutil.rmtree(tmp, ignore_errors=True)

    return pump, wait_for, send, sgr_click, screen, cleanup


def main():
    failures = []

    def check(name, cond, detail=""):
        status = "PASS" if cond else "FAIL"
        print(f"[{status}] {name}" + (f" ({detail})" if detail else ""), flush=True)
        if not cond:
            failures.append(name)

    ms = MockServer()
    pump, wait_for, send, sgr_click, screen, cleanup = run_pi(ms)
    try:
        root_pos = wait_for("ROOT_BODY_MARKER", 5.0)
        check("Root view opens with its own body", root_pos is not None, screen.dump() if not root_pos else "")

        child_pos = wait_for("child-worker", 2.0)
        overflow_pos = screen.find_text("… 3 more")
        check("Root header lists child-worker and overflow line", child_pos is not None and overflow_pos is not None)
        if child_pos is not None:
            child_line = screen.line_text(child_pos[0])
            check("Sub-agent row shows dim [open] hint", "[open]" in child_line, child_line.rstrip())
        if overflow_pos is not None:
            overflow_line = screen.line_text(overflow_pos[0])
            check("Overflow line has no [open] hint", "[open]" not in overflow_line, overflow_line.rstrip())

        # Non-hit clicks: header row 1, blank space between text and [open], overflow row, rule row.
        sgr_click(1, 10)
        pump(0.3)
        if child_pos is not None:
            sgr_click(child_pos[0], 75)  # blank gap before right-aligned [open]
            pump(0.3)
        if overflow_pos is not None:
            sgr_click(overflow_pos[0], 5)
            pump(0.3)
            sgr_click(overflow_pos[0] + 1, 10)  # horizontal rule
            pump(0.3)
        check("Clicks on header, blank space, overflow line, and rule stay on Root", screen.find_text("ROOT_BODY_MARKER") is not None)

        # Click child-worker row -> opens Child's view with Esc back to Glyph Construct!
        assert child_pos is not None
        sgr_click(child_pos[0], child_pos[1] + 2)
        child_body = wait_for("CHILD_BODY_MARKER", 4.0)
        check("Clicking child-worker row opens Child view", child_body is not None, screen.dump() if not child_body else "")
        check(
            "Child view help line shows 'esc back to Glyph Construct'",
            screen.find_text("esc back to Glyph Construct") is not None,
            screen.line_text(screen.rows).rstrip(),
        )

        # Child's header shows grand-worker with [open]; click its [open] tag -> opens Grandchild view!
        grand_pos = wait_for("grand-worker", 2.0)
        check("Child view header lists grand-worker", grand_pos is not None)
        if grand_pos is not None:
            grand_line = screen.line_text(grand_pos[0])
            open_idx = grand_line.rfind("[open]")
            check("grand-worker row renders [open]", open_idx >= 0, grand_line.rstrip())
            if open_idx >= 0:
                sgr_click(grand_pos[0], open_idx + 2)
                grand_body = wait_for("GRAND_BODY_MARKER", 4.0)
                check("Clicking grand-worker [open] opens Grandchild view", grand_body is not None)
                check(
                    "Grandchild view help line shows 'esc back to child-worker'",
                    screen.find_text("esc back to child-worker") is not None,
                    screen.line_text(screen.rows).rstrip(),
                )

        # Esc #1 from Grandchild -> back to Child!
        send("\x1b")
        back_child = wait_for("CHILD_BODY_MARKER", 4.0)
        check("First Esc returns from Grandchild to Child", back_child is not None)
        check(
            "After first Esc, help line shows 'esc back to Glyph Construct'",
            screen.find_text("esc back to Glyph Construct") is not None,
            screen.line_text(screen.rows).rstrip(),
        )

        # Esc #2 from Child -> back to Root!
        send("\x1b")
        back_root = wait_for("ROOT_BODY_MARKER", 4.0)
        check("Second Esc returns from Child to Root", back_root is not None)

        # Dialog suppression FROM A CHILD VIEW (non-empty returnStack = [Root]):
        # drill into Child, open a docked Decision Card, verify [open] hides on grand-worker,
        # clicking grand-worker does NOT navigate away, and Esc cancels dialog without popping returnStack!
        child_pos_dlg = wait_for("child-worker", 2.0)
        assert child_pos_dlg is not None, screen.dump()
        sgr_click(child_pos_dlg[0], child_pos_dlg[1] + 2)
        assert wait_for("CHILD_BODY_MARKER", 4.0) is not None, screen.dump()
        ms.push_decision(
            {
                "decision_id": "dec-subclick",
                "session_id": CHILD_ID,
                "status": "open",
                "created_at_ms": 1797000090000,
                "headline": "Approve dock dialog?",
                "options": [
                    {"id": "yes", "label": "Approve", "recommended": True},
                    {"id": "no", "label": "Hold"},
                ],
            }
        )
        dec_pos = wait_for("Approve dock dialog?", 3.0)
        check("Decision card renders in Child strip", dec_pos is not None)
        if dec_pos is not None:
            sgr_click(dec_pos[0], dec_pos[1] + 2)
            dlg_open = wait_for("Hold", 3.0)
            check("Decision dialog opens docked in Child (non-empty returnStack)", dlg_open is not None, screen.dump() if not dlg_open else "")
            pump(0.2)
            grand_during_dlg = screen.find_text("grand-worker")
            if grand_during_dlg is not None:
                dlg_grand_line = screen.line_text(grand_during_dlg[0])
                check("While dialog is open in Child, [open] hint is hidden on sub-agent rows", "[open]" not in dlg_grand_line, dlg_grand_line.rstrip())
                sgr_click(grand_during_dlg[0], grand_during_dlg[1] + 2)
                pump(0.5)
                check(
                    "Clicking sub-agent row while dialog owns screen does NOT navigate away",
                    screen.find_text("CHILD_BODY_MARKER") is not None and screen.find_text("GRAND_BODY_MARKER") is None,
                )
            # Cancel dialog with Esc -> stays in Child with returnStack intact AND [open] restored!
            send("\x1b")
            pump(0.5)
            ms.remove_decision("dec-subclick")
            pump(0.5)
            check(
                "Esc cancelling dialog in Child keeps Child open and returnStack intact",
                screen.find_text("CHILD_BODY_MARKER") is not None and screen.find_text("esc back to Glyph Construct") is not None,
                screen.line_text(screen.rows).rstrip(),
            )
            grand_after_dlg = screen.find_text("grand-worker")
            check(
                "After dialog closes, [open] hint recovers on sub-agent row",
                grand_after_dlg is not None and "[open]" in screen.line_text(grand_after_dlg[0]),
                screen.line_text(grand_after_dlg[0]).rstrip() if grand_after_dlg else "",
            )

        # F1 map from Child (non-empty returnStack = [Root]): select Grandchild via map,
        # assert GRAND_BODY_MARKER actually loads, verify drill-down stack was cleared, and Esc returns straight to Root!
        send("\x1bOP")  # F1
        map_open = wait_for("enter attach", 3.0)
        check("F1 opens the map from Child (non-empty returnStack)", map_open is not None)
        if map_open is not None:
            # Map starts selected on Child; pressing Down once moves to its direct child Grandchild; Enter attaches.
            send("\x1b[B\r")
            map_grand_body = wait_for("GRAND_BODY_MARKER", 4.0)
            check("F1 map Enter actually loads target session body (Grandchild)", map_grand_body is not None, screen.dump() if not map_grand_body else "")
            check(
                "View opened via F1 map from Child clears drill-down stack (no 'esc back to' hint)",
                screen.find_text("esc back to ") is None,
                screen.line_text(screen.rows).rstrip(),
            )
            send("\x1b")
            back_home = wait_for("ROOT_BODY_MARKER", 4.0)
            check("Esc in F1-attached Grandchild returns straight to Root (not Child)", back_home is not None)

        # Parent gone meanwhile: drill Root -> Child -> Grandchild, delete Child, press Esc -> returns to Root with plain status!
        child_pos2 = wait_for("child-worker", 2.0)
        assert child_pos2 is not None, screen.dump()
        sgr_click(child_pos2[0], child_pos2[1] + 2)
        assert wait_for("CHILD_BODY_MARKER", 4.0) is not None, screen.dump()
        grand_pos2 = wait_for("grand-worker", 2.0)
        assert grand_pos2 is not None, screen.dump()
        # Wait past pi-tui's double-click window when clicking the same (row, col) on the newly opened view.
        pump(0.6)
        sgr_click(grand_pos2[0], grand_pos2[1] + 2)
        grand_body2 = wait_for("GRAND_BODY_MARKER", 4.0)
        check("Second drill into Grandchild opens Grandchild view", grand_body2 is not None, screen.dump() if not grand_body2 else "")

        ms.delete_row(CHILD_ID)
        pump(0.4)
        send("\x1b")
        skipped_root = wait_for("ROOT_BODY_MARKER", 4.0)
        check("Esc in Grandchild after Child disappeared skips Child and returns to Root", skipped_root is not None)
        check(
            "Returning past a gone parent flashes a plain status line",
            screen.find_text("is gone") is not None,
            screen.line_text(screen.rows).rstrip(),
        )
    finally:
        cleanup()
        ms.close()

    print(f"\nSummary: {len(failures)} failures", flush=True)
    sys.exit(1 if failures else 0)


if __name__ == "__main__":
    main()
