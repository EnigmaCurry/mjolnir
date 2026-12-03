#!/usr/bin/env python3
"""A throwaway Mjolnir daemon with Mjolnir's scripted test agent, for trying pi-mj.

    lab.py start   start the lab: its own daemon, config and data (never the
                   default instance), one session titled "lab", and
                   Mjolnir's guardian off, so permission requests reach you
    lab.py pi      run pi against the lab (any arguments go on to pi)
    lab.py env     print the environment that points mj and pi at the lab
    lab.py stop    stop the lab's daemon and delete everything it made

In the lab's pi, `/mj attach lab`, then type one of the test agent's prompts
(`help` lists them in the session):

    help               the agent lists its prompts
    live permission    a permission request (Allow once / Reject once)
    live elicitation   a form with every kind of field
    live tool call     a tool call with output
    live slow turn     a 20-second turn, to interrupt with /mj stop

Anything else gets a short reply. The agent is the fake ACP agent of
Mjolnir's end-to-end tests (tests/e2e/reliability_lab.py), so this needs
this repository's checkout and spends no tokens. It uses the `mj` and
`mj-worker` on PATH.
"""
import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO / "tests" / "e2e"))

STATE_DIR = Path(os.environ.get("XDG_STATE_HOME") or Path.home() / ".local" / "state") / "pi-mj"
STATE = STATE_DIR / "lab.json"


def binary(name):
    found = shutil.which(name)
    if not found:
        raise SystemExit(f"lab: {name} is not on PATH")
    return Path(found).resolve()


def lab_env(state):
    return dict(os.environ, MJ_CONFIG_DIR=state["config"], MJ_DATA_DIR=state["data"])


def start():
    if STATE.exists():
        raise SystemExit(f"lab: one is running already ({STATE}); `lab.py stop` first")
    import reliability_lab

    mj = binary("mj")
    lab = reliability_lab.Lab(mj, "pimj-lab", 1, watchdog=False)
    lab.prepare()
    # Permission requests go to the person instead of Mjolnir's guardian.
    with (lab.config / "config.toml").open("a") as config:
        config.write("\n[guardian]\nenabled = false\n")
    env = dict(lab.environment(), MJ_WORKER_BINARY=str(binary("mj-worker")))
    state = {"root": str(lab.runtime_root), "artifacts": str(lab.root),
             "config": str(lab.config), "data": str(lab.data)}
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    STATE.write_text(json.dumps(state))  # written first, so stop can clean up a failed start

    def cli(*args):
        result = subprocess.run([str(mj), *args], env=env, capture_output=True, text=True, timeout=180)
        if result.returncode != 0:
            raise SystemExit(f"lab: mj {' '.join(args)} failed (`lab.py stop` cleans up):\n{result.stderr or result.stdout}")
        return result.stdout

    cli("workspaces", "create", "Lab", "--json")
    session = json.loads(cli("new", "--workspace", "Lab", "--profile", "fake", "--target", "localhost",
                             "--project-directory", str(lab.project), "--subagents", "none",
                             "--title", "lab", "--json"))["session_id"]
    for _ in range(120):
        if any(line.startswith(session) and "running" in line for line in cli("sessions").splitlines()):
            break
        time.sleep(1)
    else:
        raise SystemExit("lab: the session did not start (`lab.py stop` cleans up)")
    state["session"] = session
    STATE.write_text(json.dumps(state))
    print(f"lab started: session {session[:8]} \"lab\"")
    print(f"  {Path(__file__).name} pi    then /mj attach lab, and type: help")
    print(f"  {Path(__file__).name} stop  when done")


def load():
    if not STATE.exists():
        raise SystemExit("lab: none is running (`lab.py start`)")
    return json.loads(STATE.read_text())


def run_pi(args):
    state = load()
    os.execvpe("pi", ["pi", *args], lab_env(state))


def print_env():
    state = load()
    print(f"export MJ_CONFIG_DIR={state['config']}")
    print(f"export MJ_DATA_DIR={state['data']}")


def stop():
    state = load()
    env = lab_env(state)
    mj = binary("mj")
    if state.get("session"):
        subprocess.run([str(mj), "destroy", "--session", state["session"]], env=env, capture_output=True, timeout=120)
    subprocess.run([str(mj), "daemon", "stop"], env=env, capture_output=True, timeout=120)
    shutil.rmtree(state["root"], ignore_errors=True)
    shutil.rmtree(state["artifacts"], ignore_errors=True)
    STATE.unlink()
    print("lab stopped and removed")


def main():
    command = sys.argv[1] if len(sys.argv) > 1 else "help"
    if command == "start":
        start()
    elif command == "pi":
        run_pi(sys.argv[2:])
    elif command == "env":
        print_env()
    elif command == "stop":
        stop()
    else:
        print(__doc__.strip())


if __name__ == "__main__":
    main()
