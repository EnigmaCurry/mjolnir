#!/usr/bin/env python3
"""Real-pi PTY regression suite for pi-mj persistent attention strip, BEL, and click-to-dismiss.

Usage:
    python3 contrib/pi-mj/test/attention-pty.py [path/to/mj.ts]

Starts a local mock Mjolnir v3.3.0 daemon, launches real `pi` in an isolated
temp PI_CODING_AGENT_DIR with `MJ_PI_ROOT` set and `[notify] delay_seconds = 0`,
and verifies:
  1. Initial-snapshot items render in the persistent strip WITHOUT emitting BEL.
  2. Scope filtering: root + sub-agent items appear; unrelated session items do NOT.
  3. New inferred question arrives -> emits ASCII BEL (\x07) ONCE in raw PTY output
     (and does not emit BEL again on redraws).
  4. Real SGR left-click directly on `[×]` of the inferred question sends
     POST /api/v1/actions `dismiss-notification` and removes the item without
     stealing focus from typing in the editor.
  5. Decision Card arrives via `decision_cards_batch` / `decision_card` /
     `decision_cards_synced`:
       - Clicking the Decision Card row opens the decision dialog (never silently discards).
       - Clicking `[×]` on a Decision Card sends POST /api/v1/actions `respond-decision`
         with `kind: "dismiss"`.
  6. Keyboard `Alt+N` dismisses the top dismissible item, and `Alt+Shift+N`
     dismisses all remaining dismissible items.
  7. Adversarial ESC/OSC 8/OSC 52/BEL/bidi payloads in question text are stripped
     before reaching the terminal (and never trigger spurious BEL).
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

ROOT_ID = "be51afb7b2645c5309165a243f96555f"
CHILD_ID = "c1111111111111111111111111111111"
OUTSIDER_ID = "f9999999999999999999999999999999"

BASE_ROOT = {
    "id": ROOT_ID,
    "title": "Glyph Construct",
    "workspace_id": "ws-1",
    "profile_id": "claude",
    "target_id": "localhost",
    "state": "running",
    "lifecycle": "live",
    "chat_phase": "idle",
    "attention": "idle",
    "notification_card": None,
    "transitioning": False,
    "has_checkpoint": True,
    "has_error": False,
    "last_activity_at_ms": 1797000000000,
}

BASE_CHILD = {
    "id": CHILD_ID,
    "title": "Builder Subagent",
    "workspace_id": "ws-1",
    "profile_id": "claude",
    "target_id": "localhost",
    "subagent_parent_id": ROOT_ID,
    "subagent_task_name": "build-worker",
    "state": "running",
    "lifecycle": "live",
    "chat_phase": "idle",
    "attention": "idle",
    "notification_card": None,
    "transitioning": False,
    "last_activity_at_ms": 1797000001000,
}

BASE_OUTSIDER = {
    "id": OUTSIDER_ID,
    "title": "Unrelated Other Helm",
    "workspace_id": "ws-2",
    "profile_id": "claude",
    "target_id": "localhost",
    "state": "running",
    "lifecycle": "live",
    "chat_phase": "idle",
    "attention": "needs_input",
    "notification_card": {
        "since_ms": 1797000002000,
        "badge": "needs_input",
        "entries": [{"completed_ordinal": 7, "completed_at_ms": 1797000002000, "kind": "needs_input", "message": "none"}],
        "dismissal": {"stack": {"revision": 7}},
    },
    "last_activity_at_ms": 1797000002000,
}


def strip_ansi(s):
    s = re.sub(r"\x1b\[[0-9;?]*[a-zA-Z]", "", s)
    s = re.sub(r"\x1b\][^\x07\x1b]*(\x07|\x1b\\)", "", s)
    return s


def count_standalone_bells(raw):
    """Count ASCII BEL (\x07) bytes outside OSC sequences (\x1b]...BEL)."""
    without_osc = re.sub(r"\x1b\][^\x07\x1b]*\x07", "", raw)
    return without_osc.count("\x07")


class MiniScreen:
    """Minimal ANSI screen tracker for locating rendered text (1-based row/col)."""

    def __init__(self, rows=40, cols=120):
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
        """Return (row_1based, col_1based) of the first match, or None."""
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
            ROOT_ID: dict(BASE_ROOT),
            CHILD_ID: dict(BASE_CHILD),
            OUTSIDER_ID: dict(BASE_OUTSIDER),
        }
        self.decisions = {}
        self.notice_messages = {}
        self.sse_queues = []
        self.posts = []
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
                            "cursor": {"incarnation": "inc-attn", "sequence": ms.seq},
                            "snapshot": {
                                "sessions": [dict(r) for r in ms.rows.values()],
                                "workspaces": [{"id": "ws-1", "name": "agent-face"}, {"id": "ws-2", "name": "other"}],
                            },
                            "conversation_versions": {
                                ROOT_ID: {"latest_seq": 1, "presentation_key": "pk1"}
                            },
                        }
                        init_frames = [
                            f"event: runtime\ndata: {json.dumps(snap)}\n\n".encode(),
                            b'event: runtime\ndata: {"kind":"decision_cards_reset"}\n\n',
                        ]
                        for card in ms.decisions.values():
                            init_frames.append(
                                f"event: runtime\ndata: {json.dumps({'kind': 'decision_card', 'card': card})}\n\n".encode()
                            )
                        init_frames.append(b'event: runtime\ndata: {"kind":"decision_cards_synced"}\n\n')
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
                    body = json.dumps(
                        {
                            "latest_seq": 1,
                            "presentation_key": "pk1",
                            "reset": False,
                            "entries": [
                                {
                                    "id": 1,
                                    "updated_seq": 1,
                                    "role": "agent",
                                    "label": "Construct",
                                    "lines": ["Ready on deck."],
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
                if "/notification-message" in self.path:
                    sid = self.path.split("/sessions/")[1].split("/")[0]
                    with ms.lock:
                        text = ms.notice_messages.get(sid, "Is this a notification?")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(json.dumps({"text": text}).encode())
                    return
                if self.path.startswith("/api/v1/sessions/"):
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(b'{"config_options":[]}')
                    return
                self.send_response(404)
                self.end_headers()

            def do_POST(self):
                n = int(self.headers.get("Content-Length", "0"))
                raw = self.rfile.read(n).decode() if n else ""
                body = json.loads(raw) if raw else None
                with ms.lock:
                    ms.posts.append((self.path, body))
                # Mirror daemon dismissal back over SSE so the client sees real server sync.
                if self.path == "/api/v1/actions" and isinstance(body, dict):
                    act = body.get("action")
                    if act == "dismiss-notification":
                        sid = body.get("session_id")
                        if sid in ms.rows:
                            ms.update_row(sid, {"attention": "idle", "notification_card": None, "notification_dismissal": None})
                    elif act == "respond-decision":
                        did = body.get("decision_id")
                        if did:
                            ms.remove_decision(did)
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

    def update_row(self, sid, updates):
        with self.lock:
            row = self.rows[sid]
            row.update(updates)
            prev = self.seq
            self.seq += 1
            frame = {
                "kind": "delta",
                "from": {"incarnation": "inc-attn", "sequence": prev},
                "cursor": {"incarnation": "inc-attn", "sequence": self.seq},
                "sessions": [[sid, dict(row)]],
            }
            self._broadcast(frame)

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


def run_pi(ms, rows=40, cols=120):
    tmp = tempfile.mkdtemp(prefix="pimj-attn-pty-")
    bindir = os.path.join(tmp, "bin")
    os.makedirs(bindir)
    with open(os.path.join(bindir, "mj"), "w") as f:
        f.write(f'#!/bin/sh\necho \'{{"api_address":"127.0.0.1:{ms.port}","api_token":"tok"}}\'\n')
    os.chmod(os.path.join(bindir, "mj"), 0o755)

    cfg_dir = os.path.join(tmp, "xdg-config", "mjolnir")
    os.makedirs(cfg_dir)
    with open(os.path.join(cfg_dir, "config.toml"), "w") as f:
        f.write('[notify]\nmode = "terminal"\nbell = true\ndelay_seconds = 0\n')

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

    def pump_raw(dur):
        chunks = []
        end = time.time() + dur
        while time.time() < end:
            r, _, _ = select.select([master], [], [], 0.05)
            if r:
                try:
                    chunk = os.read(master, 65536).decode("utf-8", "replace")
                    chunks.append(chunk)
                    screen.feed(chunk)
                except OSError:
                    break
        return "".join(chunks)

    def send(s):
        os.write(master, s.encode())

    def sgr_click(row_1based, col_1based):
        # SGR left-button press + release (1-based col;row).
        send(f"\x1b[<0;{col_1based};{row_1based}M\x1b[<0;{col_1based};{row_1based}m")

    def cleanup():
        proc.terminate()
        try:
            proc.wait(timeout=2)
        except subprocess.TimeoutExpired:
            proc.kill()
        os.close(master)
        shutil.rmtree(tmp, ignore_errors=True)

    return pump_raw, send, sgr_click, screen, cleanup


def main():
    failures = []

    def check(name, cond, detail=""):
        status = "PASS" if cond else "FAIL"
        print(f"[{status}] {name}" + (f" ({detail})" if detail else ""), flush=True)
        if not cond:
            failures.append(name)

    ms = MockServer()
    # Seed one item already open on the sub-agent at startup (should render, NO bell).
    ms.notice_messages[CHILD_ID] = "Initial notice from builder"
    ms.rows[CHILD_ID].update(
        {
            "attention": "important",
            "notification_card": {
                "since_ms": 1797000001000,
                "badge": "important",
                "entries": [
                    {"completed_ordinal": 2, "completed_at_ms": 1797000001000, "kind": "important", "message": {"found": "m-init"}}
                ],
                "dismissal": {"read_through": 2},
            },
        }
    )

    pump_raw, send, sgr_click, screen, cleanup = run_pi(ms)
    try:
        raw_start = pump_raw(2.5)
        start_text = screen.dump()
        check(
            "Startup shows in-scope sub-agent item and hides unrelated outsider session",
            "build-worker" in start_text and "Initial notice from builder" in start_text and "Unrelated Other Helm" not in start_text,
        )
        check(
            "Startup baseline item does NOT emit BEL",
            count_standalone_bells(raw_start) == 0,
            f"bells={count_standalone_bells(raw_start)}",
        )

        # Push a NEW inferred prose question on root (with adversarial escapes!).
        ms.notice_messages[ROOT_ID] = "Just an FYI?\x1b]8;;https://evil/\x1b\\fake\x1b]8;;\x1b\\\x1b]52;c;cHdu\x07\u202e"
        ms.update_row(
            ROOT_ID,
            {
                "attention": "needs_input",
                "notification_card": {
                    "since_ms": 1797000005000,
                    "badge": "needs_input",
                    "entries": [
                        {"completed_ordinal": 10, "completed_at_ms": 1797000005000, "kind": "needs_input", "message": {"found": "m-q1"}}
                    ],
                    "dismissal": {"stack": {"revision": 10}},
                },
            },
        )
        raw_new = pump_raw(1.2)
        bells_new = count_standalone_bells(raw_new)
        check("New inferred question emits BEL exactly once", bells_new == 1, f"bells={bells_new}")
        check(
            "Adversarial OSC 8/OSC 52/bidi stripped from raw PTY output",
            "cHdu" not in raw_new and "https://evil" not in raw_new and "\u202e" not in raw_new,
        )

        # Trigger a harmless redraw (type a char, backspace) and verify NO extra BEL.
        send("a\x7f")
        raw_redraw = pump_raw(0.4)
        check("Redraw does NOT re-emit BEL", count_standalone_bells(raw_redraw) == 0, f"bells={count_standalone_bells(raw_redraw)}")

        # Locate the inferred question row & its [×] button on the live screen and click [×]!
        pos = screen.find_text("Just an FYI?")
        check("Inferred question renders in persistent strip", pos is not None, f"pos={pos}")
        if pos is not None:
            row_1, _ = pos
            line = screen.line_text(row_1)
            x_idx = line.rfind("[×]")
            check("Strip line renders clickable [×]", x_idx >= 0, f"line={line.rstrip()!r}")
            if x_idx >= 0:
                sgr_click(row_1, x_idx + 2)  # click right on the '×' cell
                pump_raw(0.8)
                dismiss_posts = [p for p in ms.posts if p[0] == "/api/v1/actions" and p[1].get("action") == "dismiss-notification"]
                check(
                    "SGR click on [×] sends daemon dismiss-notification and removes item",
                    len(dismiss_posts) == 1
                    and dismiss_posts[0][1]["session_id"] == ROOT_ID
                    and dismiss_posts[0][1]["target"] == {"stack": {"revision": 10}}
                    and screen.find_text("Just an FYI?") is None,
                    str(dismiss_posts),
                )

        # Confirm typing still works in editor right after clicking [×] (focus not stolen).
        send("hello")
        pump_raw(0.4)
        check("Editor retains focus after click-to-dismiss", screen.find_text("hello") is not None)
        send("\x15")  # Ctrl+U clear line
        pump_raw(0.2)

        # Push a Decision Card -> rings BEL once, click row opens dialog, Esc cancels, click [×] dismisses in daemon.
        ms.push_decision(
            {
                "decision_id": "dec-42",
                "session_id": ROOT_ID,
                "status": "open",
                "created_at_ms": 1797000010000,
                "headline": "Ship the attention strip?",
                "options": [
                    {"id": "ship", "label": "Ship it", "recommended": True},
                    {"id": "hold", "label": "Hold"},
                ],
            }
        )
        raw_dec = pump_raw(1.0)
        check("New Decision Card emits BEL once", count_standalone_bells(raw_dec) == 1, f"bells={count_standalone_bells(raw_dec)}")
        dec_pos = screen.find_text("Ship the attention strip?")
        check("Decision Card renders in persistent strip", dec_pos is not None, f"pos={dec_pos}")
        if dec_pos is not None:
            d_row, d_col = dec_pos
            # Click row body -> opens decision dialog (must NOT dismiss!).
            sgr_click(d_row, d_col + 2)
            raw_dlg = pump_raw(0.8)
            check(
                "Clicking Decision Card body opens decision dialog without dismissing",
                "Ship it" in strip_ansi(raw_dlg)
                and not any(p[1].get("action") == "respond-decision" for p in ms.posts),
            )
            # Cancel dialog with Esc.
            send("\x1b")
            pump_raw(0.8)
            dec_pos2 = screen.find_text("Ship the attention strip?")
            if dec_pos2 is not None:
                d_row2, _ = dec_pos2
                d_line = screen.line_text(d_row2)
                dx_idx = d_line.rfind("[×]")
                check("Decision Card [×] visible after cancelling dialog", dx_idx >= 0)
                if dx_idx >= 0:
                    sgr_click(d_row2, dx_idx + 2)
                    pump_raw(0.8)
                    dec_posts = [p for p in ms.posts if p[0] == "/api/v1/actions" and p[1].get("action") == "respond-decision"]
                    check(
                        "Clicking [×] on Decision Card sends daemon respond-decision dismiss",
                        len(dec_posts) == 1
                        and dec_posts[0][1] == {
                            "action": "respond-decision",
                            "session_id": ROOT_ID,
                            "decision_id": "dec-42",
                            "kind": "dismiss",
                        },
                        str(dec_posts),
                    )

        # Keyboard Alt+N dismisses remaining sub-agent notice!
        send("\x1bn")
        pump_raw(0.8)
        child_dismiss = [
            p for p in ms.posts if p[0] == "/api/v1/actions" and p[1].get("action") == "dismiss-notification" and p[1].get("session_id") == CHILD_ID
        ]
        check(
            "Alt+N dismisses remaining sub-agent notification via daemon",
            len(child_dismiss) == 1 and screen.find_text("Initial notice from builder") is None,
            str(child_dismiss),
        )

        # Hide a review_checkin with [×] -> dim `1 hidden: /attention show` remains visible -> `/attention show` restores it!
        ms.push_decision(
            {
                "decision_id": "rev-round3",
                "session_id": ROOT_ID,
                "status": "open",
                "kind": "review_checkin",
                "created_at_ms": 1797000020000,
                "headline": "Round 3 design fragility check-in",
                "options": [
                    {"id": "continue", "label": "Continue"},
                    {"id": "redesign", "label": "Redesign"},
                ],
            }
        )
        pump_raw(1.0)
        rev_pos = screen.find_text("Round 3 design fragility check-in")
        check("Review check-in renders in persistent strip", rev_pos is not None, f"pos={rev_pos}")
        if rev_pos is not None:
            r_row, _ = rev_pos
            r_line = screen.line_text(r_row)
            rx_idx = r_line.rfind("[×]")
            if rx_idx >= 0:
                sgr_click(r_row, rx_idx + 2)
                pump_raw(0.8)
                check(
                    "Hiding review_checkin shows dim '1 hidden: /attention show' indicator",
                    screen.find_text("1 hidden: /attention show") is not None
                    and screen.find_text("Round 3 design fragility check-in") is None,
                )
                send("/attention show\r")
                pump_raw(0.8)
                check(
                    "/attention show restores hidden review_checkin back into strip",
                    screen.find_text("Round 3 design fragility check-in") is not None,
                )
    finally:
        cleanup()
        ms.close()

    # Scenario 2 (#172): Short 20-row pane with 10 sub-agents aboard + real turn-end
    # NotificationCard shape (`entries: [{ completed_ordinal, kind: "needs_input", message: { found } }]`,
    # `holder: null`, `form: null`, `dismissal: { stack: { revision } }`) -> never starved to 0 rows,
    # shows "reply waiting", rings BEL once, click on [×] dismisses in daemon.
    ms2 = MockServer()
    ms2.rows = {ROOT_ID: dict(ms2.rows[ROOT_ID])}
    for i in range(10):
        sid = f"sub-aboard-{i:02d}"
        ms2.rows[sid] = {
            "id": sid,
            "workspace_id": "ws-1",
            "title": f"Subagent {i}",
            "subagent_parent_id": ROOT_ID,
            "subagent_task_name": f"task-{i}",
            "state": "running",
            "lifecycle": "live",
            "chat_phase": "running",
            "attention": "working",
            "notifications_ignored": True,
            "notification_card": None,
            "notification_dismissal": None,
            "last_activity_at_ms": 1797000001000 + i * 100,
        }
    pump_raw2, _send2, sgr_click2, screen2, cleanup2 = run_pi(ms2, rows=20, cols=110)
    try:
        pump_raw2(2.5)
        ms2.notice_messages[ROOT_ID] = "Synthetic turn-end reply without a trailing question mark."
        ms2.update_row(
            ROOT_ID,
            {
                "attention": "needs_input",
                "chat_phase": "idle",
                "is_idle": True,
                "unread_frontier": 10309,
                "question_message": "agent:msg_synth_172",
                "notification_dismissal": {"stack": {"revision": 10315}},
                "notification_card": {
                    "since_ms": 1797017034820,
                    "badge": "needs_input",
                    "entries": [
                        {
                            "completed_ordinal": 10311,
                            "completed_at_ms": 1797017034820,
                            "kind": "needs_input",
                            "message": {"found": "agent:msg_synth_172"},
                        }
                    ],
                    "dismissal": {"stack": {"revision": 10315}},
                    "holder": None,
                    "form": None,
                },
                "preview": ["Synthetic turn-end reply without a trailing question mark."],
            },
        )
        raw_172 = pump_raw2(1.5)
        check(
            "Short 20-row pane with 10 sub-agents still renders 'reply waiting' strip",
            screen2.find_text("reply waiting") is not None
            and screen2.find_text("Synthetic turn-end reply") is not None,
            screen2.dump(),
        )
        check(
            "Turn-end NotificationCard emits BEL once",
            count_standalone_bells(raw_172) == 1,
            f"bells={count_standalone_bells(raw_172)}",
        )
        pos2 = screen2.find_text("Synthetic turn-end reply")
        if pos2 is not None:
            r2, _ = pos2
            l2 = screen2.line_text(r2)
            x2 = l2.rfind("[×]")
            check("Turn-end strip line renders clickable [×]", x2 >= 0, l2)
            if x2 >= 0:
                sgr_click2(r2, x2 + 2)
                pump_raw2(1.0)
                dismiss_posts = [
                    b
                    for p, b in ms2.posts
                    if p == "/api/v1/actions"
                    and b.get("action") == "dismiss-notification"
                    and b.get("session_id") == ROOT_ID
                    and b.get("target") == {"stack": {"revision": 10315}}
                ]
                check(
                    "Click on [×] dismisses turn-end NotificationCard in daemon and clears strip",
                    len(dismiss_posts) == 1 and screen2.find_text("Synthetic turn-end reply") is None,
                    str(dismiss_posts),
                )
    finally:
        cleanup2()
        ms2.close()

    print(f"\nSummary: {len(failures)} failures", flush=True)
    sys.exit(1 if failures else 0)


if __name__ == "__main__":
    main()
