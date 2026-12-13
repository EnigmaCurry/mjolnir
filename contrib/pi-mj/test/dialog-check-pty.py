#!/usr/bin/env python3
"""Real-pi PTY checker tests proving defects in pi-mj docked dialogs (#181).

Usage:
    python3 contrib/pi-mj/test/dialog-check-pty.py [path/to/mj.ts]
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
                        self.wfile.write(f"event: runtime\ndata: {json.dumps({'kind': 'decision_cards_synced'})}\n\n".encode())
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
                    if ms.elic_delay:
                        time.sleep(ms.elic_delay)
                    with ms.lock:
                        body = list(ms.elicitations)
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(json.dumps(body).encode())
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


def make_elic(req_id, msg, opts=None):
    return {
        "id": req_id,
        "message": msg,
        "fields": [
            {
                "id": "question_0",
                "kind": "single_select",
                "title": "Choice",
                "required": True,
                "options": opts
                or [
                    {"value": "A", "title": "ALPHA_OPT"},
                    {"value": "B", "title": "BETA_OPT"},
                ],
            }
        ],
    }


def run_pi(ms, rows=24, cols=80, extra_ext_code=None):
    tmp = tempfile.mkdtemp(prefix="pimj-check-pty-")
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

    def cleanup():
        proc.terminate()
        try:
            proc.wait(timeout=2)
        except subprocess.TimeoutExpired:
            proc.kill()
        os.close(master)
        shutil.rmtree(tmp, ignore_errors=True)

    return pump, send, cleanup, tmp


def main():
    failures = []

    def check(name, cond, detail=""):
        if cond:
            print(f"[PASS] {name}" + (f" ({detail})" if detail else ""), flush=True)
        else:
            print(f"[FAIL] {name}" + (f" ({detail})" if detail else ""), flush=True)
            failures.append((name, detail))

    # --- Scenario 1: threadClose / release() (/mj detach or /reload) while question is docked ---
    ms = MockServer()
    trigger_dir = tempfile.mkdtemp(prefix="pimj-trig-")
    trigger_file = os.path.join(trigger_dir, "go")
    helper_code = f"""
import {{ existsSync }} from "node:fs";
import type {{ ExtensionAPI }} from "@earendil-works/pi-coding-agent";
export default function (pi: ExtensionAPI) {{
  pi.on("session_start", () => {{
    const t = setInterval(() => {{
      if (existsSync({json.dumps(trigger_file)})) {{
        clearInterval(t);
        pi.sendUserMessage("/mj detach", {{ expandPromptTemplates: true }});
      }}
    }}, 50);
  }});
}}
"""
    pump, send, cleanup, _ = run_pi(ms, rows=24, cols=80, extra_ext_code=helper_code)
    try:
        pump(2.0)
        ms.set_elic(make_elic("q-detach", "Detach Q?"))
        out = pump(1.2)
        check("Scenario 1 setup: docked question rendered", "Detach Q?" in out and "ALPHA_OPT" in out)
        # Close showThread via /mj detach -> release() -> threadClose() -> end("gone") -> activeDialog.cancel().
        # User did NOT press Esc to decline; the question must remain open on the daemon!
        with open(trigger_file, "w") as f:
            f.write("1")
        pump(1.5)
        decline_posts = [p for p in ms.posts if "elicitations/q-detach" in p[0] and p[1] == {"action": "decline"}]
        check(
            "DEFECT: closing thread view (release/threadClose) with a docked question must NOT POST decline",
            len(decline_posts) == 0,
            f"posts={ms.posts}",
        )
    finally:
        cleanup()
        shutil.rmtree(trigger_dir, ignore_errors=True)
        ms.close()

    # --- Scenario 2: in-flight GET /elicitations races with Alt+N Decision Card ---
    ms = MockServer(elic_delay=1.0)
    pump, send, cleanup, _ = run_pi(ms, rows=24, cols=80)
    try:
        pump(2.0)
        ms.push_decision(
            {
                "decision_id": "dec-race",
                "session_id": BASE_ROW["id"],
                "status": "open",
                "kind": "review_checkin",
                "created_at_ms": 1797000010000,
                "headline": "Approve race cutover?",
                "options": [{"id": "approve", "label": "Approve cutover"}],
            }
        )
        pump(0.8)
        # Question arrives -> starts GET /elicitations (1.0s delay) inside dockDialog.
        ms.set_elic(make_elic("q-race", "RACING_QUESTION"))
        time.sleep(0.2)
        # User opens the Decision Card with Alt+N while GET /elicitations is still in flight.
        send("\x1bn")
        out_dec = pump(0.4)
        check("Scenario 2 setup: Decision Card opened docked", "Approve race cutover?" in out_dec)
        # Wait for GET /elicitations to resolve; it must NOT clobber/cancel the open Decision Card!
        out_after = pump(1.0)
        # Press Enter to confirm the Decision Card's first option ("Approve cutover").
        send("\r")
        pump(1.0)
        dec_posts = [p for p in ms.posts if p[0] == "/api/v1/actions" and p[1].get("decision_id") == "dec-race"]
        elic_posts = [p for p in ms.posts if "elicitations/q-race" in p[0]]
        check(
            "DEFECT: late GET /elicitations must not cancel/replace an active Decision Card dialog",
            len(dec_posts) == 1 and len(elic_posts) == 0 and "RACING_QUESTION" not in out_after,
            f"posts={ms.posts}",
        )
    finally:
        cleanup()
        ms.close()

    # --- Scenario 3: pressing F1 while GET /elicitations is in flight ---
    ms = MockServer(elic_delay=1.0)
    pump, send, cleanup, _ = run_pi(ms, rows=24, cols=80)
    try:
        pump(2.0)
        ms.set_elic(make_elic("q-f1-race", "F1_RACE_QUESTION"))
        time.sleep(0.2)
        # User opens F1 map while GET /elicitations is still in flight.
        send("\x1bOP")  # F1
        out_map = pump(0.5)
        check("Scenario 3 setup: F1 map opened", "agent-face" in out_map)
        # Wait for GET /elicitations to resolve while F1 map is open.
        out_wait = pump(1.0)
        # Close F1 map with Esc (returns to ROOT showThread).
        send("\x1b")
        out_back = pump(1.0)
        # Press Enter: if F1_RACE_QUESTION was popped as a native dialog behind showThread or
        # declined on Esc while map was open, inspect posts and visibility.
        check(
            "DEFECT: F1 map opened during GET /elicitations must not let Esc/F1 silently decline or clash with native select",
            len(ms.posts) == 0 and ("F1_RACE_QUESTION" not in out_wait),
            f"posts={ms.posts} q_in_map={'F1_RACE_QUESTION' in out_wait}",
        )
    finally:
        cleanup()
        ms.close()

    # --- Scenario 4: very small terminal (80x6) cuts off selected option in docked Select ---
    ms = MockServer()
    pump, send, cleanup, _ = run_pi(ms, rows=6, cols=80)
    try:
        pump(2.0)
        ms.set_elic(make_elic("q-tiny", "Tiny terminal Q?"))
        out_tiny = pump(1.2)
        check(
            "DEFECT: 80x6 terminal docked Select must still render the selected option ALPHA_OPT",
            "ALPHA_OPT" in out_tiny,
            f"screen={out_tiny!r}",
        )
    finally:
        cleanup()
        ms.close()

    print(f"\nSummary: {len(failures)} failures", flush=True)
    sys.exit(1 if failures else 0)


if __name__ == "__main__":
    main()
