#!/usr/bin/env python3
"""Real-pi PTY round-2 checker tests for pi-mj docked dialogs (#181, d25da002d).

Usage:
    python3 contrib/pi-mj/test/dialog-check-r2-pty.py [path/to/mj.ts]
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
import signal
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

BASE_ROW = {
    "id": "be51afb7b2645c5309165a243f96555f",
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
}


def strip_ansi(s):
    s = re.sub(r"\x1b\[[0-9;?]*[a-zA-Z]", "", s)
    s = re.sub(r"\x1b\][^\x07\x1b]*(\x07|\x1b\\)", "", s)
    return s


class MockServer:
    def __init__(self, elic_delay=0.0):
        self.seq = 1
        self.row = dict(BASE_ROW)
        self.elicitations = []
        self.entries = [
            {
                "id": 1,
                "updated_seq": 1,
                "role": "agent",
                "label": "Construct",
                "lines": ["Ready on deck."],
                "glyph": "◆",
                "tone": "agent",
            }
        ]
        self.sse_queues = []
        self.posts = []
        self.elic_gets = 0
        self.elic_delay = elic_delay
        self.lock = threading.Lock()
        ms = self

        class THS(socketserver.ThreadingMixIn, http.server.HTTPServer):
            daemon_threads = True
            allow_reuse_address = True

        class H(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_GET(self):
                p = self.path.split("?")[0]
                if p == "/api/v1/viewer/events":
                    self.send_response(200)
                    self.send_header("Content-Type", "text/event-stream")
                    self.send_header("Cache-Control", "no-cache")
                    self.end_headers()
                    q = queue.Queue()
                    with ms.lock:
                        snap = {
                            "kind": "snapshot",
                            "cursor": {"incarnation": "inc1", "sequence": ms.seq},
                            "snapshot": {
                                "sessions": [dict(ms.row)],
                                "workspaces": [{"id": "ws-1", "name": "agent-face"}],
                            },
                            "conversation_versions": {
                                ms.row["id"]: {"latest_seq": len(ms.entries), "presentation_key": "pk1"}
                            },
                        }
                        ms.sse_queues.append(q)
                    try:
                        self.wfile.write(f"event: runtime\ndata: {json.dumps(snap)}\n\n".encode())
                        self.wfile.write(
                            f"event: runtime\ndata: {json.dumps({'kind': 'decision_cards_synced'})}\n\n".encode()
                        )
                        self.wfile.flush()
                        while True:
                            msg = q.get()
                            if msg is None:
                                break
                            self.wfile.write(msg)
                            self.wfile.flush()
                    except Exception:
                        pass
                    finally:
                        with ms.lock:
                            if q in ms.sse_queues:
                                ms.sse_queues.remove(q)
                    return

                if p.startswith("/api/v1/conversations/"):
                    body = {
                        "entries": ms.entries,
                        "latest_seq": len(ms.entries),
                        "presentation_key": "pk1",
                        "reset": False,
                    }
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(json.dumps(body).encode())
                    return

                if p.endswith("/elicitations"):
                    with ms.lock:
                        ms.elic_gets += 1
                    if ms.elic_delay:
                        time.sleep(ms.elic_delay)
                    with ms.lock:
                        body = list(ms.elicitations)
                    try:
                        self.send_response(200)
                        self.send_header("Content-Type", "application/json")
                        self.end_headers()
                        self.wfile.write(json.dumps(body).encode())
                    except (BrokenPipeError, ConnectionResetError):
                        pass
                    return

                if p.endswith("/config") or p.endswith("/usage") or p.endswith("/transcript"):
                    body = {"options": []} if p.endswith("/config") else {"items": []}
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(json.dumps(body).encode())
                    return

                self.send_response(404)
                self.end_headers()

            def do_POST(self):
                n = int(self.headers.get("Content-Length", "0"))
                raw = self.rfile.read(n).decode() if n else ""
                with ms.lock:
                    ms.posts.append((self.path, json.loads(raw) if raw else None))
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(b"{}")

        self.s = THS(("127.0.0.1", 0), H)
        self.port = self.s.server_address[1]
        threading.Thread(target=self.s.serve_forever, daemon=True).start()

    def push_delta(self, row_updates=None, elicitations=None):
        with self.lock:
            if row_updates is not None:
                for k, v in row_updates.items():
                    if v is None and k == "pending_elicitations":
                        self.row.pop(k, None)
                    else:
                        self.row[k] = v
            if elicitations is not None:
                self.elicitations = list(elicitations)
            prev = self.seq
            self.seq += 1
            frame = {
                "kind": "delta",
                "from": {"incarnation": "inc1", "sequence": prev},
                "cursor": {"incarnation": "inc1", "sequence": self.seq},
                "sessions": [[self.row["id"], dict(self.row)]],
            }
            payload = f"event: runtime\ndata: {json.dumps(frame)}\n\n".encode()
            for q in list(self.sse_queues):
                q.put(payload)

    def set_elic(self, elic):
        card = {
            "badge": "needs_input",
            "entries": [],
            "dismissal": None,
            "holder": BASE_ROW["id"],
            "form": {
                "request_id": elic["id"],
                "raised_at_ms": 1,
                "message": elic["message"],
            },
        }
        self.push_delta(
            row_updates={
                "chat_phase": "running",
                "attention": "needs_input",
                "pending_elicitations": [elic],
                "notification_card": card,
            },
            elicitations=[elic],
        )

    def push_decision(self, card):
        with self.lock:
            payload = f"event: runtime\ndata: {json.dumps({'kind': 'decision_card', 'card': card})}\n\n".encode()
            for q in list(self.sse_queues):
                q.put(payload)

    def close(self):
        with self.lock:
            for q in self.sse_queues:
                q.put(None)
        self.s.shutdown()


def run_pi(ms, rows=24, cols=80):
    tmp = tempfile.mkdtemp(prefix="pimj-check-r2-")
    bindir = os.path.join(tmp, "bin")
    os.makedirs(bindir)
    with open(os.path.join(bindir, "mj"), "w") as f:
        f.write(f'#!/bin/sh\necho \'{{"api_address":"127.0.0.1:{ms.port}","api_token":"tok"}}\'\n')
    os.chmod(os.path.join(bindir, "mj"), 0o755)
    agent_dir = os.path.join(tmp, "pi-agent")
    os.makedirs(agent_dir)
    env = dict(
        os.environ,
        PATH=f"{bindir}:{os.environ.get('PATH', '')}",
        MJ_PI_ROOT=BASE_ROW["id"],
        PI_CODING_AGENT_DIR=agent_dir,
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

    def pump(dur):
        chunks = []
        end = time.time() + dur
        while time.time() < end:
            r, _, _ = select.select([master], [], [], 0.05)
            if r:
                try:
                    chunks.append(os.read(master, 65536).decode("utf-8", "replace"))
                except OSError:
                    break
        return strip_ansi("".join(chunks))

    def send(s):
        os.write(master, s.encode())

    def resize(new_rows, new_cols):
        fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", new_rows, new_cols, 0, 0))
        try:
            proc.send_signal(signal.SIGWINCH)
        except OSError:
            pass

    def cleanup():
        proc.terminate()
        try:
            proc.wait(timeout=2)
        except subprocess.TimeoutExpired:
            proc.kill()
        os.close(master)
        shutil.rmtree(tmp, ignore_errors=True)

    return pump, send, resize, cleanup


def main():
    failures = []

    def check(name, cond, detail=""):
        if cond:
            print(f"[PASS] {name}" + (f" ({detail})" if detail else ""), flush=True)
        else:
            print(f"[FAIL] {name}" + (f" ({detail})" if detail else ""), flush=True)
            failures.append((name, detail))

    # --- Scenario 1: Manual /answer racing with Decision Card interleaves multi-step dialogs
    #     and leaks formContextBlocks onto the active Decision Card ---
    ms = MockServer(elic_delay=0.9)
    ms.elicitations = [
        {
            "id": "q-manual",
            "title": "Manual form",
            "message": "\n".join(f"FORM_CONTEXT_LEAK_LINE_{i}" for i in range(1, 8)),
            "fields": [
                {
                    "id": "f1",
                    "kind": "single_select",
                    "title": "MANUAL_FIELD_1",
                    "required": True,
                    "options": [{"value": "OPT1", "title": "MANUAL_OPT_1"}],
                },
            ],
        }
    ]
    pump, send, resize, cleanup = run_pi(ms, rows=24, cols=80)
    try:
        pump(2.0)
        ms.push_decision(
            {
                "decision_id": "dec-interleave",
                "session_id": BASE_ROW["id"],
                "status": "open",
                "kind": "review_checkin",
                "created_at_ms": 1797000010000,
                "headline": "Approve interleave?",
                "options": [{"id": "approve", "label": "Approve"}],
            }
        )
        pump(0.8)
        # User runs manual /answer (opts.auto is false) -> GET /elicitations in flight for 0.9s.
        send("/answer\r")
        time.sleep(0.2)
        # User opens Decision Card via Alt+N while GET /elicitations is still in flight.
        send("\x1bn")
        out_dec = pump(0.4)
        check("Scenario 1 setup: Decision Card opened docked", "Approve interleave?" in out_dec)
        # Wait for GET /elicitations to resolve while Decision Card is STILL open.
        out_leak = pump(0.9)
        check(
            "DEFECT: queued form must NOT leak formContextBlocks onto an active Decision Card",
            "FORM_CONTEXT_LEAK_LINE_" not in out_leak,
            f"leaked={'FORM_CONTEXT_LEAK_LINE_' in out_leak}",
        )
        # User picks "Write a note…" (Down, Enter) on the Decision Card.
        send("\x1b[B\r")
        out_next = pump(0.8)
        check(
            "DEFECT: picking 'Write a note…' on Decision Card must open note Input, not interleave queued question",
            ("note for" in out_next or "Type your response" in out_next) and "MANUAL_OPT_1" not in out_next,
            f"screen_has_note={'note for' in out_next} screen_has_question={'MANUAL_OPT_1' in out_next}",
        )
        # User types their note + Enter, intending to send a Decision Card note.
        send("ship it\r")
        pump(0.9)
        dec_notes = [p for p in ms.posts if p[0] == "/api/v1/actions" and p[1].get("kind") == "note"]
        elic_posts = [p for p in ms.posts if "elicitations/q-manual" in p[0]]
        check(
            "DEFECT: typing note + Enter after 'Write a note…' must submit decision note, not answer interleaved question",
            len(dec_notes) == 1 and len(elic_posts) == 0,
            f"posts={ms.posts}",
        )
    finally:
        cleanup()
        ms.close()

    # --- Scenario 2: Stale Decision Card note prompt still pops up after card closed elsewhere while queued ---
    ms = MockServer(elic_delay=0.9)
    ms.elicitations = [
        {
            "id": "q-hold",
            "message": "Hold form",
            "fields": [
                {
                    "id": "f1",
                    "kind": "single_select",
                    "title": "HOLD_FIELD",
                    "required": True,
                    "options": [{"value": "H1", "title": "HOLD_OPT_1"}],
                },
            ],
        }
    ]
    pump, send, resize, cleanup = run_pi(ms, rows=24, cols=80)
    try:
        pump(2.0)
        ms.push_decision(
            {
                "decision_id": "dec-stale",
                "session_id": BASE_ROW["id"],
                "status": "open",
                "kind": "review_checkin",
                "created_at_ms": 1797000010000,
                "headline": "Stale decision headline",
                "options": [{"id": "approve", "label": "Approve"}],
            }
        )
        pump(0.8)
        send("/answer\r")
        time.sleep(0.2)
        send("\x1bn")
        pump(1.2)
        # Pick "Write a note…" -> q-hold cuts in front, pushing Decision Card note Input behind it in dialogQueue.
        send("\x1b[B\r")
        pump(0.6)
        # While q-hold is on screen, the Decision Card is resolved/closed elsewhere on the daemon!
        ms.push_decision(
            {
                "decision_id": "dec-stale",
                "session_id": BASE_ROW["id"],
                "status": "resolved",
                "kind": "review_checkin",
                "created_at_ms": 1797000010000,
                "headline": "Stale decision headline",
                "options": [{"id": "approve", "label": "Approve"}],
            }
        )
        pump(0.5)
        # Dismiss q-hold with Esc -> the queued Decision Card note prompt must NOT open for a closed card.
        send("\x1b")
        out_after_close = pump(0.8)
        check(
            "DEFECT: queued Decision Card note Input must NOT pop up after the Decision Card closed elsewhere",
            "Stale decision headline" not in out_after_close and "Type your response" not in out_after_close,
            f"stale_shown={'Stale decision headline' in out_after_close or 'Type your response' in out_after_close}",
        )
    finally:
        cleanup()
        ms.close()

    # --- Scenario 3: Resizing from 80x24 down to 80x4 while a dialog is docked makes it invisible
    #     while still capturing Enter to submit an unseen option ---
    ms = MockServer()
    pump, send, resize, cleanup = run_pi(ms, rows=24, cols=80)
    try:
        pump(2.0)
        ms.set_elic(
            {
                "id": "q-resize",
                "message": "Resize Q?",
                "fields": [
                    {
                        "id": "question_0",
                        "kind": "single_select",
                        "title": "Choice",
                        "required": True,
                        "options": [
                            {"value": "A", "title": "RESIZE_ALPHA"},
                            {"value": "B", "title": "RESIZE_BETA"},
                        ],
                    }
                ],
            }
        )
        out_open = pump(1.2)
        check("Scenario 3 setup: docked question visible at 80x24", "RESIZE_ALPHA" in out_open)
        # Shrink terminal across MIN_DOCK_ROWS down to 4 rows while dialog is docked.
        resize(4, 80)
        out_small = pump(1.0)
        # Press Enter while at 4 rows.
        send("\r")
        pump(1.0)
        # Either the selected option must remain visible at 4 rows, OR Enter must not silently submit an invisible option.
        visible_at_4 = "RESIZE_ALPHA" in out_small
        submitted_unseen = any("elicitations/q-resize" in p[0] and p[1].get("action") == "accept" for p in ms.posts)
        check(
            "DEFECT: resizing docked dialog to 4 rows must not hide all options while Enter still submits unseen choice",
            visible_at_4 or not submitted_unseen,
            f"visible_at_4={visible_at_4} submitted_unseen={submitted_unseen} screen={out_small!r}",
        )
    finally:
        cleanup()
        ms.close()

    print(f"\nSummary: {len(failures)} failures", flush=True)
    sys.exit(1 if failures else 0)


if __name__ == "__main__":
    main()
