# pi-mj

A minimal developer console for the Mjolnir daemon inside
[pi](https://pi.dev): list sessions, attach to one, prompt it, and watch its
conversation stream in.

```sh
pi -e contrib/pi-mj/mj.ts
```

| Command | What it does |
| --- | --- |
| `/mj` or `/mj ls` | Lists sessions by workspace, with their state. |
| `/mj new [flags] [PROMPT]` | Creates a session on pi's folder with `mj new` and attaches to it. The flags `--target`, `--profile`, `--model`, `--effort`, `--title` and `--workspace` pass through; without them it uses the saved defaults, and the folder's workspace or a menu. |
| `/mj attach [ref]` | Follows a session. `ref` is an id prefix or part of a title; without one, a menu opens. |
| `/mj say TEXT` | Prompts the attached session. |
| `/mj stop` | Interrupts the attached session's turn. |
| `/mj resume [ref] [--target T] [--profile P]` | Resumes a suspended or failed session (`mj resume --session`) and follows it. |
| `/mj suspend [ref]` | Saves a recovery copy and releases the environment, after a preview of what would be lost (uncommitted files, stashes, a Git operation in progress, a running turn). |
| `/mj restart [ref]` | Restarts a running session's agent (`mj restart`). |
| `/mj move [ref] [--target T] [--profile P]` | Moves a running session (`mj move`, after its dry run); without flags, menus of targets and profiles. A suspended session is resumed there instead. |
| `/mj cancel [ref]` | Cancels the lifecycle operation under way. |
| `/mj destroy [ref]` | Permanently destroys a session (the attached one, or a menu, when no ref is given), after asking; keeping it is the default answer. |
| `/mj detach` | Stops following. |

Without a ref, the lifecycle commands (`resume` to `destroy`) act on the
attached session, or open a menu. Suspend, restart, move and destroy ask
first; where something would be lost or interrupted, the first answer, the
one Enter takes, keeps things as they are.

Suspend consents to discarding exactly the items its preview showed (as the
web viewer does): a file that appears after the preview makes the daemon
refuse, and `/mj suspend` again shows it. Move goes through `mj move`, whose
`--discard-untracked` covers whatever is untracked when it runs.

While attached, anything typed that is not a `/command` or `!shell` line is a
prompt for the attached session, not for pi. The footer says where input goes
and how each session stands.

Attaching to a session that is not running asks whether to resume it, and
typing to one does too: what you typed is sent once it is running. Prompts
typed while a resume is under way wait for it the same way.

Settled entries are written into pi's chat as TUI-only entries (never part of
pi's model context); the entry still growing or a tool still running stays in
a live panel above the editor.

## For pi's own model

The `/mj` commands are yours; pi's model cannot call them. It gets two
things instead:

- the skill `mjolnir` (`skills/mjolnir/SKILL.md`, which the extension adds
  to pi's skills): how to drive sessions with the `mj` CLI from its shell
  (`mj sessions`, `mj new`, `mj prompt`, `mj message`, `mj wait`,
  `mj transcript`, `mj interrupt-turn`), and to leave `mj destroy` and
  `mj suspend` to you;
- the tool `mj_peek` (`session`, `lines`): a session's state and the last
  lines of its conversation, so it can check on a long turn while it runs.
  A shell command still running shows as its command; its output arrives
  when it finishes.

## How it talks to the daemon

It uses the daemon's private viewer API, the one the web viewer uses
(`web/src/api/client.ts`, `web/src/api/events.ts`), with the bearer token:

- `GET /api/v1/viewer/events?format=changes[&since=INCARNATION:SEQ]`: SSE, a
  snapshot of the session rows and then deltas, each with the conversations'
  `latest_seq`;
- `GET /api/v1/conversations/{id}?after_seq=N&presentation_key=K`: the
  entries changed since `N`, or all of them with `reset: true`;
- `POST /api/v1/actions` with `prompt` (with a fresh `command_id`) or
  `interrupt-turn`;
- `POST /api/v1/sessions/{id}/destroy` with `{}`;
- `GET /api/v1/sessions/{id}/suspend-preflight`, `POST
  /api/v1/sessions/{id}/suspend-resolve-blockers`, and `POST /api/v1/actions`
  with `suspend` (with `Shown` consent) or `cancel`;
- `GET /api/v1/options` for the move menus.

Resume, restart and move run the `mj` CLI, which waits and reports.

The address and token come from `mj daemon endpoint --json --existing`, which
never starts a daemon. Set `MJ_PI_INSTANCE=NAME` to use `mj --instance NAME`.
Nothing connects until the first `/mj` command.

These routes are not the stable `/api/v1` contract: after updating Mjolnir,
check `web/src/api/types.ts` for changes to the shapes in `mj.ts`.

## Not done

- Answering an agent's structured questions, from `/mj` or from the model:
  `/mj` shows the question and sends you to `mj` or the web viewer.
- Changing a running session's model from `/mj` (`/mj move --profile` changes its profile).
- Peeking at a session that is not running (`mj transcript` reads it).
