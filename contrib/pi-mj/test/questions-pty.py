#!/usr/bin/env python3
"""Real-pi PTY regression suite for pi-mj question (elicitation) handling.

Usage:
    python3 contrib/pi-mj/test/questions-pty.py [path/to/mj.ts]

Starts a local mock Mjolnir daemon, launches real `pi` in an isolated temp
PI_CODING_AGENT_DIR with `MJ_PI_ROOT` set, and verifies:
  1. Question already open at startup renders visibly (not covered by showThread).
  2. Question arriving while F1 map is open renders visibly after closing F1
     (including slow GET /elicitations), and accepts Enter cleanly.
  3. Question arriving while an aside modal (/copy pick) is open opens
     immediately when that modal closes.
  4. Null notification_card (muted/failure-masked) + transient 503 GET retry
     surfaces the question, shows `? answers it` in the F1 map detail panel,
     and renders inline option previews.
  5. Question answered elsewhere closes without POSTing.
  6. Long option previews render above the select dialog via mj-form.
  7. Malicious ESC/OSC/CSI/C0/bidi payloads in question message, field title,
     option title/description, and option preview are stripped before reaching
     the terminal.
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


def make_elic(eid, msg="How should we proceed?", kind="single_select", opts=None, field_title="Choice"):
    return {
        "id": eid,
        "message": msg,
        "fields": [
            {
                "id": "question_0",
                "title": field_title,
                "required": False,
                "secret": False,
                "kind": kind,
                "options": opts
                or [
                    {"value": "A", "title": "Option A", "description": "First choice"},
                    {"value": "B", "title": "Option B", "description": "Second choice"},
                ],
            },
            {
                "id": "question_0_custom",
                "title": "Other",
                "description": "Type your own answer (optional).",
                "required": False,
                "secret": False,
                "custom_answer_for": "question_0",
                "custom_answer_option": "\u001falongside",
                "kind": "text",
            },
        ],
    }


def strip_ansi(s):
    s = re.sub(r"\x1b\[[0-9;?]*[a-zA-Z]", "", s)
    s = re.sub(r"\x1b\][^\x07\x1b]*(\x07|\x1b\\)", "", s)
    return s


class MockServer:
    def __init__(self, elic_delay=0.0, fail_first_elic_get=0, entries=None):
        self.seq = 1
        self.row = dict(BASE_ROW)
        self.elicitations = []
        self.entries = entries or [
            {
                "id": 1,
                "updated_seq": 1,
                "role": "agent",
                "label": "Construct",
                "lines": ["Ready."],
                "glyph": "◆",
                "tone": "agent",
            }
        ]
        self.sse_queues = []
        self.posts = []
        self.elic_gets = 0
        self.elic_delay = elic_delay
        self.fail_first_elic_get = fail_first_elic_get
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
                        self.wfile.write(b'event: runtime\ndata: {"kind":"decision_cards_reset"}\n\n')
                        self.wfile.write(b'event: runtime\ndata: {"kind":"decision_cards_synced"}\n\n')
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
                            "latest_seq": len(ms.entries),
                            "presentation_key": "pk1",
                            "reset": False,
                            "entries": ms.entries,
                        }
                    ).encode()
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(body)
                    return
                if self.path.endswith("/elicitations"):
                    if ms.elic_delay:
                        time.sleep(ms.elic_delay)
                    with ms.lock:
                        ms.elic_gets += 1
                        if ms.fail_first_elic_get > 0:
                            ms.fail_first_elic_get -= 1
                            self.send_response(503)
                            self.end_headers()
                            self.wfile.write(b'{"error":"temporary busy"}')
                            return
                        body = json.dumps(ms.elicitations).encode()
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(body)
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

    def set_elic(self, elic, with_card=True, attention=None):
        self.set_elics([elic], with_card=with_card, attention=attention)

    def set_elics(self, elics, with_card=True, attention=None):
        first = elics[0]
        card = (
            {
                "badge": "needs_input",
                "entries": [],
                "dismissal": None,
                "holder": BASE_ROW["id"],
                "form": {
                    "request_id": first["id"],
                    "raised_at_ms": 1,
                    "message": first["message"],
                },
            }
            if with_card
            else None
        )
        self.push_delta(
            row_updates={
                "chat_phase": "running",
                "attention": attention or ("needs_input" if with_card else "working"),
                "pending_elicitations": list(elics),
                "notification_card": card,
            },
            elicitations=list(elics),
        )

    def clear_elic(self):
        self.push_delta(
            row_updates={
                "chat_phase": "idle",
                "attention": "idle",
                "pending_elicitations": None,
                "notification_card": None,
            },
            elicitations=[],
        )

    def push_decision(self, card):
        with self.lock:
            payload = f"event: runtime\ndata: {json.dumps({'kind': 'decision_card', 'card': card})}\n\n".encode()
            for q in list(self.sse_queues):
                q.put(payload)

    def remove_decision(self, decision_id):
        with self.lock:
            payload = f"event: runtime\ndata: {json.dumps({'kind': 'decision_card_removed', 'decision_id': decision_id})}\n\n".encode()
            for q in list(self.sse_queues):
                q.put(payload)

    def close(self):
        with self.lock:
            for q in self.sse_queues:
                q.put(None)
        self.s.shutdown()


def run_pi(ms, rows=40, cols=120, extra_ext_code=None):
    tmp = tempfile.mkdtemp(prefix="pimj-pty-")
    bindir = os.path.join(tmp, "bin")
    os.makedirs(bindir)
    with open(os.path.join(bindir, "mj"), "w") as f:
        f.write(f'#!/bin/sh\necho \'{{"api_address":"127.0.0.1:{ms.port}","api_token":"tok"}}\'\n')
    os.chmod(os.path.join(bindir, "mj"), 0o755)
    agent_dir = os.path.join(tmp, "pi-agent")
    os.makedirs(agent_dir)
    cmd = ["pi", "--no-session", "--no-extensions", "--no-mcp", "--offline", "-e", MJ_TS]
    if extra_ext_code:
        ext_path = os.path.join(tmp, "helper.ts")
        with open(ext_path, "w") as f:
            f.write(extra_ext_code)
        cmd.extend(["-e", ext_path])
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
        cmd,
        stdin=slave,
        stdout=slave,
        stderr=slave,
        env=env,
        close_fds=True,
    )
    os.close(slave)

    def pump_raw(dur):
        chunks = []
        end = time.time() + dur
        while time.time() < end:
            r, _, _ = select.select([master], [], [], 0.05)
            if r:
                try:
                    chunks.append(os.read(master, 65536).decode("utf-8", "replace"))
                except OSError:
                    break
        return "".join(chunks)

    def pump(dur):
        return strip_ansi(pump_raw(dur))

    def send(s):
        os.write(master, s.encode())

    def resize(new_rows, new_cols):
        fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", new_rows, new_cols, 0, 0))
        try:
            proc.send_signal(signal.SIGWINCH)
        except ProcessLookupError:
            pass

    send.resize = resize

    def cleanup():
        proc.terminate()
        try:
            proc.wait(timeout=2)
        except subprocess.TimeoutExpired:
            proc.kill()
        os.close(master)
        shutil.rmtree(tmp, ignore_errors=True)

    return pump, pump_raw, send, cleanup


def main():
    failures = []

    def check(name, cond, detail=""):
        status = "PASS" if cond else "FAIL"
        print(f"[{status}] {name}" + (f" ({detail})" if detail else ""), flush=True)
        if not cond:
            failures.append(name)

    # 1. Startup with question already open
    q0 = make_elic("q-start", "Already open at startup?")
    ms = MockServer()
    ms.row.update(
        {
            "chat_phase": "running",
            "attention": "needs_input",
            "pending_elicitations": [q0],
            "notification_card": {
                "badge": "needs_input",
                "entries": [],
                "dismissal": None,
                "holder": BASE_ROW["id"],
                "form": {"request_id": q0["id"], "raised_at_ms": 1, "message": q0["message"]},
            },
        }
    )
    ms.elicitations = [q0]
    pump, _pump_raw, send, cleanup = run_pi(ms)
    try:
        out = pump(2.5)
        check("Startup open question renders select dialog", "Already open at startup?" in out and "↑↓ navigate" in out)
        send("\r")
        out2 = pump(1.0)
        check(
            "Startup open question accepts Enter and returns to thread",
            len(ms.posts) == 1 and ms.posts[0][1]["action"] == "accept" and "enter send" in out2,
            str(ms.posts),
        )
    finally:
        cleanup()
        ms.close()

    # 2. F1 map -> question arrives (with null notification_card) -> map detail panel hints `? answers it` -> close F1 (slow GET) -> renders visibly
    ms = MockServer(elic_delay=0.3)
    pump, _pump_raw, send, cleanup = run_pi(ms)
    try:
        pump(2.0)
        send("\x1bOP")  # F1
        out = pump(1.0)
        check("F1 map opens", "enter attach" in out)
        ms.set_elic(make_elic("q-map", "Arrived in F1 map?"), with_card=False, attention="needs_input")
        out_map = pump(0.8)
        check("F1 map detail panel hints '? answers it' when notification_card is null", "? answers it" in out_map)
        send("\x1b")  # Esc closes F1
        out = pump(2.0)
        check("After closing F1 map, question renders visibly", "Arrived in F1 map?" in out and "↑↓ navigate" in out)
        send("\r")
        out2 = pump(1.0)
        check(
            "After closing F1 map, Enter accepts Option A and returns to thread",
            len(ms.posts) == 1
            and ms.posts[0][1] == {"action": "accept", "content": {"question_0": "A"}}
            and "enter send" in out2,
            str(ms.posts),
        )
    finally:
        cleanup()
        ms.close()

    # 3. Aside (/copy pick) -> question arrives -> Esc closes aside -> question immediately renders visibly
    ms = MockServer()
    pump, _pump_raw, send, cleanup = run_pi(ms)
    try:
        pump(2.0)
        send("/copy pick\r")
        out = pump(1.0)
        check("Aside (/copy pick) opens", "Copy which entry?" in out)
        ms.set_elic(make_elic("q-aside", "Arrived during aside?"))
        pump(0.5)
        send("\x1b")  # Esc closes /copy pick
        out = pump(1.5)
        check("After closing aside, question immediately renders visibly", "Arrived during aside?" in out and "↑↓ navigate" in out)
        send("\r")
        pump(1.0)
        check("Aside-deferred question submits answer", len(ms.posts) == 1 and ms.posts[0][1]["action"] == "accept", str(ms.posts))
    finally:
        cleanup()
        ms.close()

    # 4. Null notification_card + 503 retry + inline preview + ESC/OSC/bidi sanitization + answered elsewhere + long preview
    ms = MockServer(fail_first_elic_get=1)
    pump, pump_raw, send, cleanup = run_pi(ms)
    try:
        pump(2.0)
        ms.set_elic(
            make_elic(
                "q-nocard",
                "Muted card with preview? \x1b]52;c;cHdu\x07\u202e",
                field_title="Choice \x1b]0;badtitle\x07",
                opts=[
                    {
                        "value": "P1",
                        "title": "Framed\u202e",
                        "description": "80px borders\x07",
                        "preview": "+--------+\n|  2400  |\x1b]52;c;ZGF0YQ==\x07\n+--------+",
                    },
                    {"value": "P2", "title": "Crop", "description": "Cut edges", "preview": "[ cropped ]"},
                ],
            ),
            with_card=False,
        )
        raw = pump_raw(3.5)
        out = strip_ansi(raw)
        check(
            "Null notification_card + 503 retry renders question + inline preview",
            "Muted card with preview?" in out and "2400" in out and "↑↓ navigate" in out,
            f"gets={ms.elic_gets}",
        )
        check(
            "ESC/OSC/bidi payloads stripped from raw PTY output",
            "cHdu" not in raw and "ZGF0YQ==" not in raw and "badtitle" not in raw and "\u202e" not in raw,
        )
        send("\r")
        pump(1.0)
        check(
            "Preview question submits value P1",
            len(ms.posts) == 1 and ms.posts[0][1] == {"action": "accept", "content": {"question_0": "P1"}},
            str(ms.posts),
        )
        ms.clear_elic()
        pump(0.5)

        ms.set_elic(make_elic("q-elsewhere", "Answered in TUI?"))
        out = pump(1.2)
        check("Elsewhere Q opens", "Answered in TUI?" in out and "↑↓ navigate" in out)
        ms.clear_elic()
        out2 = pump(1.2)
        check("Elsewhere Q closes cleanly without POST", "enter send" in out2 and len(ms.posts) == 1, f"posts={len(ms.posts)}")

        long_preview = "\n".join(f"line {i:02d}: preview diagram content here\x1b]52;c;bG9uZw==\x07" for i in range(1, 18))
        ms.set_elic(
            make_elic(
                "q-longprev",
                "Long preview question?",
                opts=[
                    {"value": "L1", "title": "Long One", "preview": long_preview},
                    {"value": "L2", "title": "Short Two", "preview": "tiny"},
                ],
            )
        )
        raw3 = pump_raw(1.5)
        out3 = strip_ansi(raw3)
        check(
            "Long preview Q renders above dialog and strips OSC",
            "Long preview question?" in out3
            and "see option previews above" in out3
            and "line 17" in out3
            and "↑↓ navigate" in out3
            and "bG9uZw==" not in raw3,
        )
        send("\r")
        pump(1.0)
        check(
            "Long preview Q submits value L1",
            len(ms.posts) == 2 and ms.posts[1][1] == {"action": "accept", "content": {"question_0": "L1"}},
            str(ms.posts),
        )
    finally:
        cleanup()
        ms.close()

    # 5. Docked question & decision card at 80x24: conversation stays visible above,
    #    PgUp/PgDn scrolls conversation while question is open, every field kind works
    #    (single_select + Other text, multi_select, boolean, text, integer with invalid retry),
    #    Esc declines, and Decision Card + Write a note keeps conversation visible.
    conv_entries = [
        {
            "id": i,
            "updated_seq": i,
            "role": "agent" if i % 2 == 0 else "user",
            "label": "Construct" if i % 2 == 0 else "You",
            "lines": [f"History turn #{i:02d}: earlier context marker {i:02d}."],
            "glyph": "●" if i % 2 == 0 else "❯",
            "tone": "agent" if i % 2 == 0 else "user",
        }
        for i in range(1, 18)
    ]
    conv_entries.append(
        {
            "id": 18,
            "updated_seq": 18,
            "role": "agent",
            "label": "Construct",
            "lines": ["FINAL_CONTEXT_LINE: check this right above the question."],
            "glyph": "●",
            "tone": "agent",
        }
    )
    ms = MockServer(entries=conv_entries)
    pump, _pump_raw, send, cleanup = run_pi(ms, rows=24, cols=80)
    try:
        pump(2.2)
        all_fields_elic = {
            "id": "q-all-kinds",
            "message": "Complete rollout parameters",
            "fields": [
                {
                    "id": "mode",
                    "title": "Mode",
                    "required": True,
                    "secret": False,
                    "kind": "single_select",
                    "options": [
                        {"value": "fast", "title": "Fast"},
                        {"value": "safe", "title": "Safe"},
                    ],
                },
                {
                    "id": "mode_custom",
                    "title": "Other mode",
                    "required": False,
                    "secret": False,
                    "custom_answer_for": "mode",
                    "custom_answer_option": "\u001falongside",
                    "kind": "text",
                },
                {
                    "id": "regions",
                    "title": "Regions",
                    "required": False,
                    "secret": False,
                    "kind": "multi_select",
                    "options": [
                        {"value": "eu", "title": "EU"},
                        {"value": "us", "title": "US"},
                    ],
                },
                {"id": "dry_run", "title": "Dry run", "required": True, "secret": False, "kind": "boolean"},
                {"id": "note", "title": "Release note", "required": False, "secret": False, "kind": "text"},
                {"id": "retries", "title": "Retries", "required": True, "secret": False, "kind": "integer", "minimum": 1},
            ],
        }
        ms.set_elic(all_fields_elic)
        out_open = pump(1.2)
        check(
            "80x24 docked question keeps conversation visible above question",
            "FINAL_CONTEXT_LINE" in out_open and "Complete rollout parameters" in out_open and "↑↓ navigate" in out_open,
        )
        # PgUp scrolls conversation while question stays open!
        send("\x1b[5~\x1b[5~")  # PgUp x2
        out_pgup = pump(0.8)
        check(
            "PgUp scrolls earlier conversation history while question stays open",
            "History turn #10" in out_pgup or "History turn #09" in out_pgup or "History turn #11" in out_pgup,
        )
        send("\x1b[6~\x1b[6~")  # PgDn x2 back to bottom
        pump(0.5)

        # Field 1: pick "Type your own answer…" (Down, Down, Enter), then type "custom-canary"
        send("\x1b[B\x1b[B\r")
        out_other = pump(0.7)
        check("Other text input keeps conversation visible above", "Other mode" in out_other and "enter submit" in out_other)
        send("custom-canary\r")
        out_multi = pump(0.7)
        check("Multi-select opens after Other text", "Regions" in out_multi and "space toggle" in out_multi)
        # Field 2: Down to US, Space to toggle, Enter
        send("\x1b[B \r")
        out_bool = pump(0.7)
        check("Boolean field opens after multi-select", "Dry run" in out_bool and "Yes" in out_bool)
        # Field 3: Down to No, Enter
        send("\x1b[B\r")
        out_text = pump(0.7)
        check("Free text field opens after boolean", "Release note" in out_text and "enter submit" in out_text)
        # Field 4: type free text + Enter
        send("ship it\r")
        out_int = pump(0.7)
        check("Integer field opens after free text", "Retries" in out_int)
        # Field 5: invalid text -> warning flash, then valid integer 3
        send("abc\r")
        out_warn = pump(0.7)
        check("Invalid integer shows validation warning", "whole number" in out_warn)
        send("3\r")
        pump(1.0)
        check(
            "All field kinds submitted exact expected payload",
            len(ms.posts) == 1
            and ms.posts[0][1]
            == {
                "action": "accept",
                "content": {
                    "mode_custom": "custom-canary",
                    "regions": ["us"],
                    "dry_run": False,
                    "note": "ship it",
                    "retries": 3,
                },
            },
            str(ms.posts),
        )
        ms.clear_elic()
        pump(0.5)

        # Esc declines cleanly
        ms.set_elic(make_elic("q-esc", "Decline me?"))
        pump(1.0)
        send("\x1b")
        pump(1.0)
        check(
            "Esc in docked question submits decline",
            len(ms.posts) == 2 and ms.posts[1][1] == {"action": "decline"},
            str(ms.posts),
        )
        ms.clear_elic()
        pump(0.5)

        # Decision Card keeps conversation visible above + Write a note submits
        ms.push_decision(
            {
                "decision_id": "dec-docked",
                "session_id": BASE_ROW["id"],
                "status": "open",
                "kind": "review_checkin",
                "created_at_ms": 1797000010000,
                "headline": "Approve docked cutover?",
                "options": [{"id": "yes", "label": "Approve"}],
            }
        )
        pump(1.0)
        send("\x1bn")  # Alt+N opens review_checkin decision card
        out_dec = pump(0.8)
        check(
            "Decision card opens docked with conversation visible above",
            "Approve docked cutover?" in out_dec and "↑↓ navigate" in out_dec,
        )
        # Down to "Write a note…", Enter, type note, Enter
        send("\x1b[B\r")
        out_note = pump(0.7)
        check("Decision card note input opens docked", "Write a note" in out_note or "note for" in out_note)
        send("proceed with canary\r")
        pump(1.0)
        dec_posts = [p for p in ms.posts if p[0] == "/api/v1/actions" and p[1].get("action") == "respond-decision"]
        check(
            "Decision card note submits respond-decision note",
            len(dec_posts) == 1
            and dec_posts[0][1]
            == {
                "action": "respond-decision",
                "session_id": BASE_ROW["id"],
                "decision_id": "dec-docked",
                "kind": "note",
                "note": "proceed with canary",
            },
            str(dec_posts),
        )
    finally:
        cleanup()
        ms.close()

    # 6a. Multi-request form + threadClose (/mj detach): neither request is declined,
    #     q-multi-2 does NOT open natively, and q-multi-1 is auto-offered again on re-attach.
    ms = MockServer()
    trig_dir = tempfile.mkdtemp(prefix="pimj-multi-trig-")
    trig_file = os.path.join(trig_dir, "detach")
    detach_helper = f"""
import {{ existsSync }} from "node:fs";
import type {{ ExtensionAPI }} from "@earendil-works/pi-coding-agent";
export default function (pi: ExtensionAPI) {{
  pi.on("session_start", () => {{
    const t = setInterval(() => {{
      if (existsSync({json.dumps(trig_file)})) {{
        clearInterval(t);
        pi.sendUserMessage("/mj detach", {{ expandPromptTemplates: true }});
      }}
    }}, 50);
  }});
}}
"""
    pump, _pump_raw, send, cleanup = run_pi(ms, rows=24, cols=80, extra_ext_code=detach_helper)
    try:
        pump(2.0)
        ms.set_elics([
            make_elic("q-multi-1", "MULTI_FIRST_Q"),
            make_elic("q-multi-2", "MULTI_SECOND_Q", opts=[{"value": "S1", "title": "SECOND_ONLY_OPT"}]),
        ])
        out1 = pump(1.2)
        check("Multi-request Q1 opens docked", "MULTI_FIRST_Q" in out1)
        with open(trig_file, "w") as f:
            f.write("1")
        out_re = pump(2.0)
        check(
            "Multi-request threadClose sends ZERO decline POSTs and does not open Q2 natively",
            len(ms.posts) == 0 and "SECOND_ONLY_OPT" not in out_re,
            f"posts={ms.posts}",
        )
        check("Multi-request Q1 is re-offered automatically on re-attach", "MULTI_FIRST_Q" in out_re)
        send("\r")
        pump(1.0)
        check(
            "Re-offered Q1 submits accept cleanly",
            len(ms.posts) == 1 and ms.posts[0][0].endswith("/q-multi-1") and ms.posts[0][1]["action"] == "accept",
            str(ms.posts),
        )
    finally:
        cleanup()
        shutil.rmtree(trig_dir, ignore_errors=True)
        ms.close()

    # 6b. F2 (/rooms handover -> aside()) during slow GET /elicitations: question must NOT pop
    #     over /rooms and must open docked immediately after /rooms closes.
    ms = MockServer(elic_delay=0.8)
    rooms_helper = """
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { matchesKey } from "@earendil-works/pi-tui";
export default function (pi: ExtensionAPI) {
  pi.events.on("ship:rooms", (ask: { ctx: any; wait: (p: Promise<unknown>) => void }) => {
    ask.wait(
      ask.ctx.ui.custom<void>((_tui: any, _theme: any, _kb: any, done: () => void) => ({
        invalidate() {},
        render() { return ["ROOMS_HANDOVER_SCREEN", "Press Esc to close"]; },
        handleInput(data: string) { if (matchesKey(data, "escape")) done(); },
      })),
    );
  });
}
"""
    pump, _pump_raw, send, cleanup = run_pi(ms, rows=24, cols=80, extra_ext_code=rooms_helper)
    try:
        pump(2.0)
        ms.set_elic(make_elic("q-f2-race", "F2_RACE_QUESTION", opts=[{"value": "F2A", "title": "F2_RACE_OPT"}]))
        pump(0.2)  # drain pre-F2 attention strip update while GET /elicitations is still in flight
        send("\x1bOQ")  # F2
        out_f2 = pump(1.0)
        check(
            "F2 handover during slow GET /elicitations keeps /rooms clear and sends no POST",
            "ROOMS_HANDOVER_SCREEN" in out_f2 and "F2_RACE_OPT" not in out_f2 and len(ms.posts) == 0,
            f"posts={ms.posts}",
        )
        send("\x1b")  # close /rooms
        out_after_f2 = pump(1.8)
        check(
            "Closing F2 handover opens deferred question docked",
            "F2_RACE_QUESTION" in out_after_f2 and "F2_RACE_OPT" in out_after_f2 and "↑↓ navigate" in out_after_f2,
        )
        send("\r")
        pump(1.0)
        check(
            "F2-deferred question submits accept cleanly",
            len(ms.posts) == 1 and ms.posts[0][1] == {"action": "accept", "content": {"question_0": "F2A"}},
            str(ms.posts),
        )
    finally:
        cleanup()
        ms.close()

    # 6c. Tiny terminal (rows=5, below MIN_DOCK_ROWS=6): falls back to native dialog and submits cleanly.
    ms = MockServer()
    pump, _pump_raw, send, cleanup = run_pi(ms, rows=5, cols=80)
    try:
        pump(2.0)
        ms.set_elic(make_elic("q-rows5", "TINY_5_ROW_Q"))
        pump(1.2)
        send("\r")
        pump(1.0)
        check(
            "5-row terminal falls back to native dialog without tight-looping and submits accept cleanly",
            len(ms.posts) == 1
            and ms.posts[0][1] == {"action": "accept", "content": {"question_0": "A"}}
            and ms.elic_gets <= 4,
            f"posts={ms.posts} gets={ms.elic_gets}",
        )
    finally:
        cleanup()
        ms.close()

    # 6d. Single dock flow hold (Decision B): user-requested dialog while held refuses with one-line
    #     note, while auto-ask backs off unmarked and retries automatically once the holder releases.
    ms = MockServer()
    pump, _pump_raw, send, cleanup = run_pi(ms, rows=24, cols=80)
    try:
        pump(2.0)
        ms.push_decision(
            {
                "decision_id": "dec-hold-b",
                "session_id": BASE_ROW["id"],
                "status": "open",
                "kind": "review_checkin",
                "created_at_ms": 1797000010000,
                "headline": "Approve hold B?",
                "options": [{"id": "approve", "label": "Approve B"}],
            }
        )
        pump(0.8)
        send("\x1bn")  # Alt+N opens Decision Card and acquires dock hold
        out_dec = pump(0.6)
        check("6d setup: Decision Card holds the dock", "Approve hold B?" in out_dec)
        # Auto-ask arrives while Decision Card holds the dock -> backs off without disturbing it.
        ms.set_elic(make_elic("q-auto-b", "AUTO_B_Q", opts=[{"value": "AB1", "title": "AUTO_B_OPT"}]))
        out_during = pump(0.8)
        check(
            "6d: auto-ask backs off while Decision Card holds dock (no clobber, no POST)",
            "AUTO_B_OPT" not in out_during and len(ms.posts) == 0,
            f"posts={ms.posts}",
        )
        # User presses Alt+N while Decision Card is open -> refused at once with one-line note.
        send("\x1bn")
        out_refused = pump(0.5)
        check(
            "6d: user-requested dialog while dock is held shows one-line refusal note",
            "answer the open question first" in out_refused,
            f"screen={out_refused!r}",
        )
        # Answer Decision Card -> releases dock hold -> deferred auto-ask opens automatically!
        send("\r")
        out_retry = pump(1.5)
        dec_posts = [p for p in ms.posts if p[0] == "/api/v1/actions" and p[1].get("decision_id") == "dec-hold-b"]
        check(
            "6d: releasing dock hold submits Decision Card and auto-retries deferred question",
            len(dec_posts) == 1 and "AUTO_B_Q" in out_retry and "AUTO_B_OPT" in out_retry,
            f"posts={ms.posts}",
        )
        send("\r")
        pump(1.0)
        elic_posts = [p for p in ms.posts if "elicitations/q-auto-b" in p[0]]
        check(
            "6d: retried auto-ask submits accept cleanly",
            len(elic_posts) == 1 and elic_posts[0][1] == {"action": "accept", "content": {"question_0": "AB1"}},
            str(elic_posts),
        )
    finally:
        cleanup()
        ms.close()

    # 6e. Live Decision Card auto-close (Decision C): resolving/removing a Decision Card elsewhere
    #     closes the docked dialog immediately and sends nothing.
    ms = MockServer()
    pump, _pump_raw, send, cleanup = run_pi(ms, rows=24, cols=80)
    try:
        pump(2.0)
        ms.push_decision(
            {
                "decision_id": "dec-live-c",
                "session_id": BASE_ROW["id"],
                "status": "open",
                "kind": "review_checkin",
                "created_at_ms": 1797000010000,
                "headline": "Live close decision?",
                "options": [{"id": "approve", "label": "Approve C"}],
            }
        )
        pump(0.8)
        send("\x1bn")
        out_open = pump(0.6)
        check("6e setup: Decision Card opens docked", "Live close decision?" in out_open)
        ms.remove_decision("dec-live-c")
        out_closed = pump(0.8)
        check(
            "6e: removing Decision Card elsewhere closes docked dialog with answered-elsewhere note",
            "answered elsewhere" in out_closed and "Approve C" not in out_closed,
            f"screen={out_closed!r}",
        )
        send("\r")
        pump(0.5)
        dec_posts = [p for p in ms.posts if p[0] == "/api/v1/actions" and p[1].get("decision_id") == "dec-live-c"]
        check("6e: closed Decision Card sends ZERO respond-decision POSTs", len(dec_posts) == 0, str(ms.posts))
    finally:
        cleanup()
        ms.close()

    # 6f. Resize while docked (Decision D): shrinking to 4 rows shows plain notice and ignores
    #     answer keys (Enter, Space, digits, text), resizing back resumes cleanly, and Esc at 4 rows declines.
    ms = MockServer()
    pump, _pump_raw, send, cleanup = run_pi(ms, rows=24, cols=80)
    try:
        pump(2.0)
        ms.set_elic(
            {
                "id": "q-resize-d",
                "message": "Resize multi-field Q",
                "fields": [
                    {
                        "id": "choice",
                        "kind": "single_select",
                        "title": "Pick one",
                        "required": True,
                        "options": [
                            {"value": "D1", "title": "OPT_D1"},
                            {"value": "D2", "title": "OPT_D2"},
                        ],
                    },
                    {
                        "id": "note",
                        "kind": "text",
                        "title": "Resize note",
                        "required": True,
                    },
                ],
            }
        )
        out_open = pump(1.2)
        check("6f setup: multi-field question docked at 80x24", "OPT_D1" in out_open)
        send.resize(4, 80)
        out_small = pump(0.8)
        check(
            "6f: shrinking to 4 rows shows plain too-small notice and hides options",
            "Window too small to answer" in out_small and "OPT_D1" not in out_small,
            f"screen={out_small!r}",
        )
        # Answer keys (Enter, Space, digits, letters) do nothing while too small.
        send("\r 1x")
        pump(0.8)
        check("6f: Enter/Space/digits/letters do not submit while at 4 rows", len(ms.posts) == 0, str(ms.posts))
        # Resize back to 24 rows -> same docked dialog resumes cleanly (no switch to native).
        send.resize(24, 80)
        out_big = pump(0.8)
        check("6f: resizing back to 24 rows restores docked select", "OPT_D1" in out_big and "↑↓ navigate" in out_big)
        send("\r")  # picks OPT_D1 -> advances to text field "Resize note"
        out_field2 = pump(0.8)
        check("6f: Enter after resize-back advances to field 2 text input", "Resize note" in out_field2 and "enter submit" in out_field2)
        # Shrink again to 4 rows during text input -> typed text + Enter ignored, Esc declines!
        send.resize(4, 80)
        pump(0.6)
        send("ignored_text\r")
        pump(0.6)
        check("6f: typing + Enter on text input ignored while at 4 rows", len(ms.posts) == 0, str(ms.posts))
        send("\x1b")  # Esc keeps its meaning: declines the form!
        pump(1.0)
        check(
            "6f: Esc while at 4 rows declines the form cleanly",
            len(ms.posts) == 1 and ms.posts[0][1] == {"action": "decline"},
            str(ms.posts),
        )
    finally:
        cleanup()
        ms.close()

    print(f"\nSummary: {len(failures)} failures", flush=True)
    sys.exit(1 if failures else 0)


if __name__ == "__main__":
    main()
