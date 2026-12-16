#!/usr/bin/env python3
"""Real-pi PTY regression suite for pi-mj ship handover keys/commands (F4/F5, /backlog, /memory, /sound, // escape).

Usage:
    python3 contrib/pi-mj/test/handover-pty.py [path/to/mj.ts]

Starts a local mock Mjolnir daemon, launches real `pi` in an isolated temp
PI_CODING_AGENT_DIR with `MJ_PI_ROOT` set, and verifies:
  1. F5 (`ship:sound`) and F4 (`ship:backlog`) hand over from the session view
     and return cleanly to the view on Esc.
  2. Exact single-line `/backlog`, `/memory`, and `/sound` hand over (`ship:backlog`,
     `ship:memcore`, `ship:sound`) without sending session prompts, while trailing-arg
     prompts (`/backlog pick up #205`, `/memory check X`, `/sound 50`), multi-line
     prompts, and prefix-colliding commands (`/backlog-item`, `/memory-leak`,
     `/soundboard`) go to the session as prompts.
  3. `//<cmd>` escapes handed-over commands (`//backlog` -> `/backlog`, `//memory foo`
     -> `/memory foo`, `//face settings` -> `/face settings`), while unrelated `//...`
     text (`// comment`, `//other`) goes to the session verbatim.
  4. F5 and F4 also hand over while the tool-detail reader pane (`openTool`) is open.
  5. Without a listener (no helm, or older helm lacking `ship:backlog`/`ship:memcore`),
     F4 and F5 report "nothing in this pi session answers it", while typed `/backlog`
     and `/memory` fall through to the session's agent as normal prompts.
  6. Interaction with docked questions (#181): F4 and F5 while a question is docked
     do not yank away the dialog, and F5 opened during a slow GET /elicitations
     defers the question until F5 closes.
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
    "workspace_id": "ws-1",
    "title": "Glyph Construct",
    "state": "idle",
    "lifecycle": "live",
    "chat_phase": "idle",
    "attention": "idle",
    "target_id": "local",
    "profile_id": "claude",
}


def make_elic(req_id, message, opts=None):
    return {
        "id": req_id,
        "title": "Agent question",
        "message": message,
        "fields": [
            {
                "id": "question_0",
                "title": "Pick one",
                "required": True,
                "secret": False,
                "kind": "single_select",
                "options": opts
                or [
                    {"value": "A", "title": "Option A"},
                    {"value": "B", "title": "Option B"},
                ],
            }
        ],
    }


def strip_ansi(s):
    s = re.sub(r"\x1b\[[0-9;?]*[a-zA-Z]", "", s)
    s = re.sub(r"\x1b\][^\x07\x1b]*(\x07|\x1b\\)", "", s)
    return s


class MockServer:
    def __init__(self, elic_delay=0.0, entries=None):
        self.seq = 1
        self.row = dict(BASE_ROW)
        self.elicitations = []
        self.entries = entries or [
            {
                "id": 1,
                "updated_seq": 1,
                "role": "agent",
                "label": "Construct",
                "lines": ["CONVERSATION_MARKER_READY"],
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
                if "/elicitations" in self.path:
                    if ms.elic_delay:
                        time.sleep(ms.elic_delay)
                    with ms.lock:
                        data = list(ms.elicitations)
                    body = json.dumps(data).encode()
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(body)
                    return
                if "/detail" in self.path:
                    body = json.dumps(
                        {
                            "tool_name": "Bash",
                            "summary": "$ echo hi",
                            "status": "completed",
                            "input": {"command": "echo hi"},
                            "output": "TOOL_DETAIL_BODY_OK",
                        }
                    ).encode()
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(body)
                    return
                if self.path.startswith("/api/v1/sessions/"):
                    body = json.dumps(ms.row).encode()
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(body)
                    return
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(b"{}")

            def do_POST(self):
                ln = int(self.headers.get("Content-Length", "0"))
                raw = self.rfile.read(ln).decode() if ln else ""
                try:
                    parsed = json.loads(raw) if raw else {}
                except Exception:
                    parsed = raw
                with ms.lock:
                    ms.posts.append((self.path, parsed))
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(b"{}")

        self.s = THS(("127.0.0.1", 0), H)
        self.port = self.s.server_address[1]
        threading.Thread(target=self.s.serve_forever, daemon=True).start()

    def set_elic(self, elic):
        with self.lock:
            self.seq += 1
            self.elicitations = [elic]
            self.row.update(
                {
                    "chat_phase": "running",
                    "attention": "needs_input",
                    "pending_elicitations": [elic],
                    "notification_card": {
                        "badge": "?",
                        "holder": self.row["id"],
                        "form": {"request_id": elic["id"], "raised_at_ms": 1, "message": elic["message"]},
                    },
                }
            )
            delta = {
                "kind": "delta",
                "cursor": {"incarnation": "inc1", "sequence": self.seq},
                "updated_sessions": [dict(self.row)],
                "removed_session_ids": [],
                "conversation_versions": {
                    self.row["id"]: {"latest_seq": len(self.entries), "presentation_key": "pk1"}
                },
            }
            payload = f"event: runtime\ndata: {json.dumps(delta)}\n\n".encode()
            for q in list(self.sse_queues):
                q.put(payload)

    def clear_elic(self):
        with self.lock:
            self.seq += 1
            self.elicitations = []
            self.row.update(
                {
                    "chat_phase": "idle",
                    "attention": "idle",
                    "pending_elicitations": None,
                    "notification_card": None,
                }
            )
            delta = {
                "kind": "delta",
                "cursor": {"incarnation": "inc1", "sequence": self.seq},
                "updated_sessions": [dict(self.row)],
                "removed_session_ids": [],
                "conversation_versions": {
                    self.row["id"]: {"latest_seq": len(self.entries), "presentation_key": "pk1"}
                },
            }
            payload = f"event: runtime\ndata: {json.dumps(delta)}\n\n".encode()
            for q in list(self.sse_queues):
                q.put(payload)

    def close(self):
        with self.lock:
            for q in self.sse_queues:
                q.put(None)
        self.s.shutdown()


HELM_STUB = """
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { matchesKey } from "@earendil-works/pi-tui";

export default function (pi: ExtensionAPI) {
  const showOverlay = (ask: any, label: string) => {
    ask.wait(
      ask.ctx.ui.custom<void>((_tui: any, _theme: any, _kb: any, done: () => void) => ({
        invalidate() {},
        render() {
          const argLine = ask.args ? `${label} args=${ask.args}` : label;
          return [argLine, "Press Esc to close"];
        },
        handleInput(data: string) {
          if (matchesKey(data, "escape")) done();
        },
      })),
    );
  };
  pi.events.on("ship:sound", (ask: any) => showOverlay(ask, "SOUND_HANDOVER_SCREEN"));
  pi.events.on("ship:backlog", (ask: any) => showOverlay(ask, "BACKLOG_HANDOVER_SCREEN"));
  pi.events.on("ship:memcore", (ask: any) => showOverlay(ask, "MEMCORE_HANDOVER_SCREEN"));
  pi.events.on("ship:face", (ask: any) => showOverlay(ask, "FACE_HANDOVER_SCREEN"));
}
"""

EDGE_HELM_STUB = """
import { matchesKey } from "@earendil-works/pi-tui";
export default function (pi: any) {
  const showOverlay = (ask: any, label: string) => {
    ask.wait(
      ask.ctx.ui.custom<void>((_tui: any, _theme: any, _kb: any, done: () => void) => ({
        invalidate() {},
        render() {
          return [label, "Press Esc to close"];
        },
        handleInput(data: string) {
          if (matchesKey(data, "escape")) done();
        },
      })),
    );
  };
  // R2-2: rejecting hand-overs (async delayed F5 that hides the view first,
  // and immediate Promise.reject on /backlog) must never crash pi
  pi.events.on("ship:sound", (ask: any) => {
    ask.wait(new Promise((_res, rej) => setTimeout(() => rej(new Error("boom-async-sound")), 200)));
  });
  pi.events.on("ship:backlog", (ask: any) => {
    ask.wait(Promise.reject(new Error("boom-sync-backlog")));
  });
  // R2-3: microtask-delayed listener must take the event and prevent fall-through
  pi.events.on("ship:memcore", (ask: any) => {
    Promise.resolve().then(() => showOverlay(ask, "LATE_MEMCORE_SCREEN"));
  });
}
"""


def run_pi(ms, rows=24, cols=160, extra_ext_code=None):
    tmp = tempfile.mkdtemp(prefix="pimj-handover-")
    bindir = os.path.join(tmp, "bin")
    os.makedirs(bindir)
    with open(os.path.join(bindir, "mj"), "w") as f:
        f.write(f'#!/bin/sh\necho \'{{"api_address":"127.0.0.1:{ms.port}","api_token":"tok"}}\'\n')
    os.chmod(os.path.join(bindir, "mj"), 0o755)
    agent_dir = os.path.join(tmp, "pi-agent")
    os.makedirs(agent_dir)
    cmd = ["pi", "--no-session", "--no-extensions", "--no-mcp", "--offline", "-e", MJ_TS]
    if extra_ext_code:
        ext_path = os.path.join(tmp, "helm-stub.ts")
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
    proc = subprocess.Popen(cmd, stdin=slave, stdout=slave, stderr=slave, env=env, close_fds=True)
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

    return pump, send, cleanup


def main():
    failures = []

    def check(name, cond, detail=""):
        status = "PASS" if cond else "FAIL"
        print(f"[{status}] {name}" + (f" ({detail})" if detail else ""), flush=True)
        if not cond:
            failures.append(name)

    # 1. F5, F4, /sound [args], /memory [args], prefix collision /soundboard, and openTool F5/F4
    tool_entries = [
        {
            "id": 1,
            "updated_seq": 1,
            "role": "agent",
            "label": "Construct",
            "lines": ["CONVERSATION_MARKER_READY"],
            "glyph": "◆",
            "tone": "agent",
        },
        {
            "id": 2,
            "updated_seq": 2,
            "role": "tool",
            "label": "Tool · done",
            "lines": ["$ echo hi"],
            "glyph": "✓",
            "tone": "done",
            "stable_id": "tool-1",
        },
    ]
    ms = MockServer(entries=tool_entries)
    pump, send, cleanup = run_pi(ms, rows=24, cols=200, extra_ext_code=HELM_STUB)
    try:
        out_init = pump(2.0)
        check(
            "Session view opens and footer includes F4 backlog and F5 sound",
            "CONVERSATION_MARKER_READY" in out_init and "F4 backlog" in out_init and "F5 sound" in out_init,
        )

        # F5 hands over on ship:sound and returns to thread view on Esc
        send("\x1b[15~")
        out_f5 = pump(0.8)
        check("F5 hands over to ship:sound", "SOUND_HANDOVER_SCREEN" in out_f5)
        send("\x1b")
        out_back = pump(0.8)
        check("Esc closes F5 handover and returns to session view", "CONVERSATION_MARKER_READY" in out_back and "enter send" in out_back)

        # F4 hands over on ship:backlog and returns to thread view on Esc
        send("\x1bOS")
        out_f4 = pump(0.8)
        check("F4 hands over to ship:backlog", "BACKLOG_HANDOVER_SCREEN" in out_f4)
        send("\x1b")
        out_back4 = pump(0.8)
        check("Esc closes F4 handover and returns to session view", "CONVERSATION_MARKER_READY" in out_back4 and "enter send" in out_back4)

        # Exact /sound, /backlog, /memory, and single-line /face settings hand over without sending prompt
        send("/sound\r")
        out_snd = pump(0.8)
        check("/sound hands over to ship:sound and sends no prompt", "SOUND_HANDOVER_SCREEN" in out_snd and len(ms.posts) == 0, str(ms.posts))
        send("\x1b")
        pump(0.6)

        send("/backlog\r")
        out_bl = pump(0.8)
        check("/backlog hands over to ship:backlog and sends no prompt", "BACKLOG_HANDOVER_SCREEN" in out_bl and len(ms.posts) == 0, str(ms.posts))
        send("\x1b")
        pump(0.6)

        send("/memory\r")
        out_mem_bare = pump(0.8)
        check("/memory hands over to ship:memcore and sends no prompt", "MEMCORE_HANDOVER_SCREEN" in out_mem_bare and len(ms.posts) == 0, str(ms.posts))
        send("\x1b")
        pump(0.6)

        send("/face settings\r")
        out_face = pump(0.8)
        check("/face settings hands over with args and sends no prompt", "FACE_HANDOVER_SCREEN args=settings" in out_face and len(ms.posts) == 0, str(ms.posts))
        send("\x1b")
        pump(0.6)

        # Prompts with trailing args on no-arg helm commands, // escapes, unrelated //, and prefix collisions go to session
        expected_prompts = [
            ("/backlog pick up #205", "/backlog pick up #205"),
            ("/memory check X", "/memory check X"),
            ("/sound 50", "/sound 50"),
            ("//backlog", "/backlog"),
            ("//memory check Y", "/memory check Y"),
            ("//face settings", "/face settings"),
            ("// comment verbatim", "// comment verbatim"),
            ("/backlog-item", "/backlog-item"),
            ("/memory-leak", "/memory-leak"),
            ("/soundboard", "/soundboard"),
        ]
        for idx, (typed, want_text) in enumerate(expected_prompts, start=1):
            send(f"{typed}\r")
            pump(0.8)
            prompt_posts = [p for p in ms.posts if p[0].endswith("/prompt")]
            check(
                f"{typed!r} sends {want_text!r} to session",
                len(prompt_posts) == idx and prompt_posts[idx - 1][1].get("text") == want_text,
                str(prompt_posts[-1:] if prompt_posts else []),
            )

        # Multi-line prompt pasted with bracketed paste starting with /face settings is NOT swallowed
        multiline_prompt = "/face settings\nsecond line for agent"
        send(f"\x1b[200~{multiline_prompt}\x1b[201~")
        pump(0.4)
        send("\r")
        out_ml = pump(0.8)
        prompt_posts = [p for p in ms.posts if p[0].endswith("/prompt")]
        check(
            "Multi-line /face settings prompt goes to session untouched",
            "FACE_HANDOVER_SCREEN" not in out_ml
            and len(prompt_posts) == len(expected_prompts) + 1
            and prompt_posts[-1][1].get("text") == multiline_prompt,
            str(prompt_posts[-1:] if prompt_posts else []),
        )

        # Open tool detail pane (Ctrl+O), verify F5 and F4 hand over there too
        send("\x0f")  # Ctrl+O
        out_tool = pump(0.8)
        check("Tool detail pane opens", "TOOL_DETAIL_BODY_OK" in out_tool or "$ echo hi" in out_tool)
        send("\x1b[15~")  # F5 inside openTool
        out_tool_f5 = pump(0.8)
        check("F5 hands over while tool detail pane is open", "SOUND_HANDOVER_SCREEN" in out_tool_f5)
        send("\x1b")
        pump(0.6)
        send("\x1bOS")  # F4 inside openTool
        out_tool_f4 = pump(0.8)
        check("F4 hands over to ship:backlog while tool detail pane is open", "BACKLOG_HANDOVER_SCREEN" in out_tool_f4)
        send("\x1b")
        pump(0.6)
        send("\x1b")  # close tool detail
        pump(0.5)

        # Docked question (#181): F4 and F5 do not yank away active docked dialog
        ms.set_elic(make_elic("q-dock-f5", "DOCKED_F5_Q", opts=[{"value": "OK", "title": "DOCKED_F5_OPT"}]))
        out_q = pump(1.0)
        check("Docked question opens", "DOCKED_F5_OPT" in out_q)
        send("\x1bOS")  # F4 while docked
        out_after_f4 = pump(0.6)
        check("F4 while question is docked does NOT open backlog screen", "BACKLOG_HANDOVER_SCREEN" not in out_after_f4)
        send("\x1b[15~")  # F5 while docked
        out_after_f5 = pump(0.6)
        check("F5 while question is docked does NOT open sound screen", "SOUND_HANDOVER_SCREEN" not in out_after_f5)
        send("\r")
        pump(0.8)
        elic_posts = [p for p in ms.posts if "elicitations/q-dock-f5" in p[0]]
        check("Docked question answers cleanly after F4/F5", len(elic_posts) == 1 and elic_posts[0][1]["action"] == "accept", str(elic_posts))
        ms.clear_elic()
        pump(0.5)
    finally:
        cleanup()
        ms.close()

    # 2. No listener loaded (no helm / older helm): F5 and F4 note "nothing in this pi session answers it",
    #    while typed /backlog and /memory fall through to the session's agent as normal prompts.
    ms = MockServer()
    pump, send, cleanup = run_pi(ms, rows=24, cols=120, extra_ext_code=None)
    try:
        pump(2.0)
        send("\x1b[15~")
        out_no5 = pump(0.8)
        check("F5 without helm writes nothing-answers note", "F5: nothing in this pi session answers it" in out_no5)
        send("\x1bOS")
        out_no4 = pump(0.8)
        check("F4 without helm writes nothing-answers note", "F4: nothing in this pi session answers it" in out_no4)
        send("/backlog\r")
        out_nobl = pump(0.8)
        prompt_posts = [p for p in ms.posts if p[0].endswith("/prompt")]
        check(
            "/backlog without helm falls through to session as prompt",
            "/backlog: nothing in this pi session answers it" not in out_nobl
            and len(prompt_posts) == 1
            and prompt_posts[0][1].get("text") == "/backlog",
            str(prompt_posts),
        )
        send("/memory\r")
        out_nomem = pump(0.8)
        prompt_posts = [p for p in ms.posts if p[0].endswith("/prompt")]
        check(
            "/memory without helm falls through to session as prompt",
            "/memory: nothing in this pi session answers it" not in out_nomem
            and len(prompt_posts) == 2
            and prompt_posts[1][1].get("text") == "/memory",
            str(prompt_posts),
        )
    finally:
        cleanup()
        ms.close()

    # 3. F5 opened during slow GET /elicitations defers question until F5 closes (#181 parity with F2)
    ms = MockServer(elic_delay=0.8)
    pump, send, cleanup = run_pi(ms, rows=24, cols=100, extra_ext_code=HELM_STUB)
    try:
        pump(2.0)
        ms.set_elic(make_elic("q-f5-race", "F5_RACE_QUESTION", opts=[{"value": "F5A", "title": "F5_RACE_OPT"}]))
        pump(0.2)
        send("\x1b[15~")  # F5 while GET /elicitations is in flight
        out_f5_race = pump(1.0)
        check(
            "F5 during slow GET /elicitations keeps sound screen clear and sends no POST",
            "SOUND_HANDOVER_SCREEN" in out_f5_race and "F5_RACE_OPT" not in out_f5_race and len(ms.posts) == 0,
            str(ms.posts),
        )
        send("\x1b")  # close sound screen
        out_after = pump(1.8)
        check(
            "Closing F5 opens deferred question docked",
            "F5_RACE_QUESTION" in out_after and "F5_RACE_OPT" in out_after and "↑↓ navigate" in out_after,
        )
        send("\r")
        pump(0.9)
        check(
            "F5-deferred question submits accept cleanly",
            len(ms.posts) == 1 and ms.posts[0][1] == {"action": "accept", "content": {"question_0": "F5A"}},
            str(ms.posts),
        )
    finally:
        cleanup()
        ms.close()

    # 4. R2-2 (rejected ask.wait must restore view, show one-line note, keep console alive)
    #    and R2-3 (microtask-delayed listener must prevent fall-through, never both)
    ms = MockServer(entries=[
        {
            "id": 1,
            "updated_seq": 1,
            "role": "agent",
            "label": "Construct",
            "lines": ["EDGE_VIEW_READY"],
            "glyph": "◆",
            "tone": "agent",
        },
    ])
    pump, send, cleanup = run_pi(ms, rows=24, cols=160, extra_ext_code=EDGE_HELM_STUB)
    try:
        out_edge_init = pump(2.0)
        check("Edge helm view opens cleanly", "EDGE_VIEW_READY" in out_edge_init)

        # R2-2: async-rejecting F5 hides then restores view, shows one-line note, keeps console alive
        send("\x1b[15~")
        out_rej5 = pump(1.2)
        check(
            "R2-2: async-rejecting F5 keeps console alive, restores view, and shows one-line note",
            "F5: failed (boom-async-sound)" in out_rej5 and "enter send" in out_rej5,
            repr(out_rej5[-200:]),
        )

        # R2-2: immediate-rejecting /backlog -> no fall-through prompt, console alive, note shown
        send("/backlog\r")
        out_rejbl = pump(1.0)
        prompt_posts = [p for p in ms.posts if p[0].endswith("/prompt")]
        check(
            "R2-2: immediate-rejecting /backlog keeps console alive, shows note, and does not fall through",
            "/backlog: failed (boom-sync-backlog)" in out_rejbl and len(prompt_posts) == 0,
            str(prompt_posts),
        )

        # R2-3: microtask-delayed listener for /memory -> overlay opens and zero prompt POSTs
        send("/memory\r")
        out_late = pump(1.0)
        prompt_posts = [p for p in ms.posts if p[0].endswith("/prompt")]
        check(
            "R2-3: microtask-delayed /memory listener opens overlay and prevents fall-through",
            "LATE_MEMCORE_SCREEN" in out_late and len(prompt_posts) == 0,
            str(prompt_posts),
        )
        send("\x1b")
        out_after_late = pump(0.8)
        check(
            "R2-3: Esc closes microtask-delayed overlay and restores view",
            "EDGE_VIEW_READY" in out_after_late and "enter send" in out_after_late,
        )

        # Console still alive: a normal prompt still sends cleanly
        send("still alive after rejections\r")
        pump(0.8)
        prompt_posts = [p for p in ms.posts if p[0].endswith("/prompt")]
        check(
            "Console remains responsive and sends normal prompts after rejected hand-overs",
            len(prompt_posts) == 1 and prompt_posts[0][1].get("text") == "still alive after rejections",
            str(prompt_posts),
        )
    finally:
        cleanup()
        ms.close()

    print(f"\nSummary: {len(failures)} failures", flush=True)
    sys.exit(1 if failures else 0)


if __name__ == "__main__":
    main()
