---
name: mjolnir
description: Drive Mjolnir coding-agent sessions with the `mj` CLI - list sessions, create one on a folder, prompt it, wait for or check on its turn, and read what it did. Use when the user asks you to hand work to a Mjolnir session, start or prompt one, or check on one.
---

# Mjolnir from pi

Mjolnir runs coding agents in sessions, each on a target (this machine, a
container, a remote host). Its daemon is already running here. Drive it with
the `mj` CLI through your shell tool, and use the `mj_peek` tool to see how a
long turn is going.

`mj <command> --help` is the reference for any flag. If `MJ_PI_INSTANCE` is
set in your environment, add `--instance "$MJ_PI_INSTANCE"` to every `mj`
command.

## Find sessions

```sh
mj sessions                       # top-level sessions: id, state, title, target, profile
mj sessions --all                 # with sub-agents
mj sessions --session ID          # one session, with how its last turn ended
mj workspaces list                # where sessions can be created
```

A session id may be shortened to a unique prefix of 8 or more hex characters.
When you talk to the user, call a session by its title, not its id.

## Create one

```sh
mj new --json --workspace NAME --project-directory DIR --title "TITLE" "FIRST PROMPT"
```

- It answers as soon as the session is accepted, with `session_id`; the
  session then starts (a container can take a minute or more).
- Without `--target` and `--profile` it uses the user's saved defaults. Pass
  them only when the user asks for a particular one.
- `mj new` explains what it is missing when it cannot decide something (for
  example the workspace). Ask the user rather than guessing a workspace.

## Prompt one

- Short task, answer expected soon:
  `mj prompt --session ID --timeout 300 "TEXT"` sends it and waits for the
  turn to end, then prints how it ended and the reply.
- Long task: `mj message --session ID "TEXT"` sends it and returns at once.
  Then check on it with `mj_peek` (it shows the last lines and what the
  session is doing) and wait with `mj wait --session ID --timeout 600`, which
  prints how the turn ended or `timeout`. Repeat the wait rather than using
  one very long timeout, so you can tell the user how it is going.
- Add `--return-on-input` to `mj prompt` or `mj wait` to stop waiting when
  the agent asks a structured question. You cannot answer those from here:
  tell the user, who answers in `mj`, the web viewer, or with `mj respond`.
- A session that is suspended must be resumed first: `mj resume --session ID`.
  Ask the user before resuming one you did not create.

## Read what it did

```sh
mj transcript --session ID --role agent --limit 5   # recent agent messages
mj diff --session ID                                # what it changed
```

Prefer `mj_peek` while a turn runs; `mj transcript` pages from the start and
suits finished work.

## Stop and clean up

- `mj interrupt-turn --session ID` cancels the turn it is running.
- Do not run `mj destroy` (permanent) or `mj suspend` unless the user asks
  for it, and never on a session you did not create without asking.
