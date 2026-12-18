# pi-mj

A minimal developer console for the Mjolnir daemon inside
[pi](https://pi.dev): list sessions, attach to one, prompt it, and watch its
conversation stream in.

```sh
pi -e contrib/pi-mj/mj.ts
```

## Set it up with an agent

Give this to any coding agent on the machine that runs Mjolnir (`mj` and `pi`
installed):

> Set up pi to drive Mjolnir: if `mj` or `pi` is not installed, stop and tell me. If https://github.com/EnigmaCurry/mjolnir is not already cloned on this machine, clone it. Make the host ready for Mjolnir by following `mj doctor instructions --platform linux` (or `macos`): the `mj doctor --json` loop, fixing each `fixable` check, then `mj doctor --json --smoke`; ask me before installing packages, using sudo, or changing system settings, and ask which harness profiles I use rather than signing in every one (a profile I don't use may stay `fixable`). If nothing starts the Mjolnir daemon at boot yet (no systemd user unit for it in `systemctl --user list-unit-files`), install that clone's `contrib/pi-mj/mjolnir.service` as described in its header comment: copy it to `~/.config/systemd/user/`, replace `MJ` with the output of `command -v mj`, run `loginctl enable-linger "$USER"` (ask me if that is refused), `systemctl --user daemon-reload`, `systemctl --user enable --now mjolnir`, and check `mj daemon status`; do not replace a unit or daemon setup that already exists. Then add the absolute path of its `contrib/pi-mj/mj.ts` to the `extensions` array in `~/.pi/agent/settings.json`, creating the array if needed and keeping every other setting; then start pi in a terminal you can read (for example in tmux) and confirm that its startup screen lists `mj.ts` under Extensions and `mjolnir` under Skills, and that typing `/mj ls` lists the daemon's sessions. Read `contrib/pi-mj/README.md` in that clone for details, and report what you changed.

To also have new projects published to a Forgejo on the same machine, follow
[`contrib/forgejo`](../forgejo/README.md); the skill uses it when
`~/.config/forgejo/url` exists.

| Command | What it does |
| --- | --- |
| `/mj` or F1 | Opens the map (F1 again, or Esc, closes it). Its first line is this pi session: Enter there detaches, so typed input goes to pi again: a live tree of workspaces, their sessions and sub-agents, with each session's profile, model, effort (when not the default) and target and the selected session's last lines. Sessions under a workspace, and sub-agents under their parent, are in order of activity: working, then needing you (a question, a permission, a failure of a live session), then idle, then parked, then suspended or stopped (dim; a failed one keeps its `✖`), the newest into each group first; a row moves only when its group changes, and the selection stays on its session. Under a parent with more than five parked or stopped sub-agents, the three newest of those are shown and the rest fold into one line (`… 27 more parked`): Enter there, or `f` on it, its parent or a sibling, shows or folds them (kept while the map is open); the attached session and one with an active sub-agent of its own never fold (the order and the fold: `order.ts`, tried by `node --test contrib/pi-mj/order.test.ts`). Arrows (or `j`/`k`) move; Enter attaches; `n` starts a session, asking which project: the selected session's folder, the selected workspace's own folder (the one it is named after), other folders its sessions use, pi's folder, or another, the most specific first (pi-mj records them in `~/.local/state/pi-mj/folders.json` as it creates sessions), then as `/mj new`; `x` stops a running turn; `?` answers the selected session's question form (as `/mj answer`); `s` suspend, `r` resume, `R` restart, `m` move, `c` cancel, `d` destroy (each asks as its command does, then the map reopens); `d` on a workspace removes it once it holds no session (destroy its sessions first), after asking; Esc, F1 or `q` closes the map; the attachment stays as it was. |
| `/mj answer [ref]` | Answers a session's question form (the agent's structured question, or a permission request; the attached session, or a menu): its question and choices appear docked at the bottom of the session's view (keeping the conversation visible and scrollable with `PgUp`/`PgDn` or mouse wheel above it, or in pi's dialogs when outside the thread view), one per question, with "Type your own answer…" where the form takes one, or "Decline to answer". Esc declines it too. Sent through the API's elicitations route (`POST /sessions/{id}/elicitations/{request_id}`). |
| `/mj plan [on\|off] [ref]` | Plan mode for a session (the attached one, or a menu; without on or off, toggles): its agent plans, and asks you to approve the plan before it changes anything. The footer says `plan mode` while it is on. |
| `/mj model [MODEL]` | Changes the attached session's model live (a menu of sessions when none is attached), through the API's `PATCH /sessions/{id}/config`, which waits until the change is applied. Without MODEL, a menu of the models its agent offers, with the current one marked; MODEL is one of their values or names (`/mj model sonnet`). The footer shows the new model. |
| `/mj effort [LEVEL]` | The same for its reasoning effort (`/mj effort high`; without LEVEL, a menu). The footer shows the effort when it is not the default. |
| `/mj fast [on\|off]` | The same for fast mode; without on or off, toggles. The footer says `fast` while it is on. |
| `/mj diff [PATH]` | What the attached session (or one from a menu) has changed since it started (`mj diff`): its diffstat in the chat, then a menu of the changed files; each one picked has its diff written into the chat, coloured (long ones open with Ctrl+O), until Esc. With PATH, that file's diff at once. |
| `/mj export` | Gets its work out (`mj export`): a patch (for `git apply`) or a git bundle, saved in pi's folder as `TITLE.patch` or `TITLE.bundle` unless you type another path (asking before replacing a file), or its work pushed to the project's remote as a branch (`mj/TITLE` unless you name one), after asking. |
| `/mj dismiss [ref]` | Dismisses a session's notification, as the web Inbox does (a failure, a question in a reply, an important reply; an open form cannot be dismissed: answer or decline it). |
| `/mj dismiss-all` | Dismisses all currently visible dismissible notifications (leaving open blocking forms and review check-in gates to be answered). |
| `/mj attention [show]` | Lists locally hidden notifications to restore one or all (`/attention show` or `/unhide` restores all hidden items in scope). |
| `/mj ls` | Lists sessions by workspace, with their state, as text. |
| `/mj new [flags] [PROMPT]` | Creates a session on pi's folder with `mj new` and attaches to it. The flags `--target`, `--profile`, `--model`, `--effort`, `--title` and `--workspace` pass through; without `--target` it asks where the session runs (the targets the daemon reports available; the folder's last target first, else Mjolnir's saved default); without `--profile` or `--model` it asks which harness runs it (Mjolnir's profiles, by their harness: the folder's last one first, else the saved default; not asked when there is only one); in a workspace it asks for: the folder's own first (named after it, created the first time), any other, or a new one. |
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

Mjolnir's notifications reach pi too. A persistent compact attention strip sits
directly above the editor (in the thread view and as an `mj-attention` widget
at pi's prompt): in a single-session helm (`MJ_PI_ROOT`) it shows items for
that session and its sub-agents; in a plain `/mj` pi session it shows all
sessions. Each line shows who needs you, the kind (`reply waiting`, `notice`,
`form`, `decision`, `review`, `failed`, `offline`), the first line of the
message, age, and `[×]` (capped at 4 rows with `+N more` and `[× all]`). Sending
the next prompt to a session clears its turn-end notice automatically in the
daemon. When a new item
appears after startup (honouring `[notify]` `mode`, `bell`, and `delay_seconds`),
pi-mj writes ASCII BEL (`\x07`) once — the same signal Mjolnir's TUI uses so
tmux raises `window_bell_flag` on inactive tabs — skipping BEL when this tmux
window is currently active in an attached client. Left-clicking a turn-end question, notice, or failure (or clicking `[×]` on any
item, or pressing `Alt+N` / `/dismiss`) dismisses it in the daemon so it clears
in Mjolnir's TUI and web viewer too: failures use `dismiss-notification`,
Decision Cards use `respond-decision` (`dismiss`), and turn-end completions
(classified from per-message `relevance.answer` when present, or from
`GET /api/v1/sessions/{id}` `assessment` on v3.13.0 daemons where `relevance` is
absent) advance Mjolnir's Activity read frontier via
`POST /api/v1/activity/read` (`{through_seq, incarnation}`) whenever the
dismissed entries cover a contiguous prefix after `activity_feed.read_through_seq`.
Local completion dismissals are tracked strictly by `(incarnation, seq)` — never
by `completed_ordinal <= dismissed` — so a completion promoted to an Answer at a
new `seq` with the same `completed_ordinal`, or a late lower `completed_ordinal`
published at a higher `seq`, always appears as new attention (with its own toast
and one bell; resumed messages at the same `seq` refresh their cached text via
`message_revision` without double-alerting) and is never collateral-cleared.
Open Answers carried in `activity_feed.answers[]` are shown as `? reply waiting`
rows (respecting mute and `MJ_PI_ROOT` scope) even after `read_through_seq`
advances or their `entries[]` slot is evicted, disappear at once when cleared in
Web/TUI, and send `POST /api/v1/actions` `dismiss-notification` with
`{answer: {completed_ordinal}}` once when dismissed here (HTTP 409 stale counts
as done; non-409 failures surface the row for retry).
Dismissing a completion on a session that also has a live `work_complete` entry
also sends the daemon's own dismissal (`POST /api/v1/actions`
`dismiss-notification` with `{work_complete: {episode_id}}`) so the daemon marks
that `work_complete` historical and clears Web/TUI Priority consistently. A live
`work_complete` for a session with no visible completion (orphan) appears as its
own dismissible `! work complete` row (notice styling, no toast or bell of its
own, respecting mute and `MJ_PI_ROOT` scope; it collapses into a completion row
if one is present or arrives later). Dismissing a completion out of order — or
behind an earlier open decision, live form, live failure, or live `work_complete`
— hides that exact `seq` locally in memory for the current pi process without
clearing earlier unread items. In a console (`MJ_PI_ROOT`), dismissals sync to
the daemon only while no other session has older unread activity; local hiding
always works immediately. Once earlier blockers resolve, pi automatically advances
the daemon frontier (`/attention show` restores locally hidden items and clears
any `activity sync paused` cap state).

How each Mjolnir v3.13.0+ `activity_feed` entry kind is classified as live vs
resolved on the wire (from `go/internal/daemon/daemon_activity_feed.go`,
`web/src/stores/activityFeed.ts`, and `go/internal/tui/activity_feed.go`) and
handled by pi-mj's covered-prefix rule:

| Activity kind | Go wire shape when resolved/history | Prefix rule in pi-mj |
| --- | --- | --- |
| `launch` | Always `historical: false` (browser-local, skipped in Web/TUI `sequences`) | Stepped over (never blocks, never advances alone) |
| `response` | Arrives `historical: true` (Decision Card receipt) | Stepped over (never blocks, never advances alone) |
| `decision` | Always `historical: false` for retained rows; resolved when absent from open `decisionCards` (or paired with a `response` receipt) | Open decision blocks; resolved decision stepped over (never advances alone) |
| `form` | `historical: false` while open; `historical: true` once resolved or replaced | Live (`!historical`) blocks; `historical: true` stepped over |
| `failure` | `historical: false` while live; `historical: true` once dismissed or replaced | Live (`!historical`) blocks; `historical: true` stepped over |
| `work_complete` | `historical: false` while live; `historical: true` once dismissed via `POST /actions`, session resumes, stops, or mutes | Live (`!historical`) blocks until daemon confirms `historical: true`; `historical: true` stepped over |
| `completion` | Always `historical: false`; cleared when `read_through_seq >= seq`; promoted Answers re-slot to a new `seq` and also appear in `answers[]` until `dismiss-notification` (`answer_dismissed: true`) | Covered only when that exact `seq` was dismissed in pi (target never advances beyond the last dismissed completion); remotely dismissed Answers (`answer_dismissed: true` / cleared from `answers[]`) are stepped over without advancing alone |
| unknown kind | Future daemon kind not in the 7 known kinds above | Logged quietly once and stepped over (never blocks forever, never advances alone) |

Stepping over an unknown-kind entry means that after an unknown kind at `seq` 1, dismissing a later completion at `seq` 2 marks `seq` 1 read too — because pi-mj cannot show an unknown kind, it must not block the prefix forever. Unmatched pre-feed dismissals are matched by exact `(session, completed_ordinal, published_ordinal, answer)` tuple and bounded to 256 entries oldest-first (and pruned when superseded by a newer entry for the session or when the session leaves).

Any non-2xx failure from
`POST /api/v1/activity/read` (including HTTP 500 `"Activity feed changed"` on a
daemon restart) refetches `GET /api/v1/snapshot` once, resets if the incarnation
changed, and otherwise backs off with a per-target retry cap and a quiet status
indicator (`activity sync paused`, cleared at once on success, external
`read_through_seq` reaching the target, incarnation change, or `/attention show`).
Kinds with no daemon dismissal (`offline`, local-hidden forms/review gates) still
persist in `~/.local/state/pi-mj/dismissed-attention.json`. Clicking the body of a real
form or Decision Card opens its answer dialog instead of discarding it, and
`Alt+Shift+N` / `[× all]` / `/dismiss-all` clears all currently shown
dismissible items using the same covered-prefix rule (never marking open forms,
review gates, open decisions, live failures, or unseen completions read). Nothing steals
focus from typing or pops a modal on its own (`attention.ts`, tried by
`node --test contrib/pi-mj/attention.test.ts contrib/pi-mj/activity.v313.test.ts contrib/pi-mj/activity.answers.test.ts contrib/pi-mj/activity.answers.adversarial.test.ts`
and `python3 contrib/pi-mj/test/attention-pty.py`). The footer also counts each
kind, and in the map rows are marked
(`✖` failed, `⚠` unreachable, `!` needs you, `★` important, `•` unread), the
preview starts with the notification (the text of the agent's message, read
from `GET /api/v1/sessions/{id}/notification-message` as the Inbox does, and
how to answer or dismiss it), `o` jumps to the next session needing
attention in Mjolnir's order (failed, unreachable, needs you, important,
unread), and `z` dismisses the selected session's notification.

**Officers on agent-face's ship.** Where
[agent-face](https://github.com/EnigmaCurry/agent-face) is installed (its
`agent-face` on the PATH), each Claude Code session Mjolnir runs comes aboard
its ship as an officer of its own. pi-mj reads away officers from
`agent-face away` every few seconds while the map is open or a session is
attached, and resolves native local officers (such as Glyph Construct's own
session, which talks directly to the local face instead of the away link) from
`AGENT_FACE_CONSOLE_OF` (for `MJ_PI_ROOT`), `~/.config/agent-face/construct-session`,
and `agent-face post` (polled every 15 seconds while a native officer's session
is attached or the map is open, and refreshed immediately when the away list
changes or after F3 / `/post` returns): the map shows each session's officer and where they are
on the ship after its line (`⚑ Lt. Tova Hale · Main Bridge, the conn`), and the
thread header and agent lines in the attached session, the map's preview and
pi's own chat use the officer's name instead of `Agent` (`You` stays; a session
with no officer still says `Agent`, and a sub-agent's own view uses that
sub-agent's officer rather than its parent's). Without agent-face, nothing
changes.

**Attaching opens the session's own view.** It covers the whole screen, over
pi's chat, with an input line of its own: the session's conversation (from its
last context clear), its header line (`◆ Officer · model · host · id title → state · turn/total · tokens · place`,
falling back to the session's `target_id` when the officer has no machine, omitting
unknown model or a redundant session title, and dropping title, then place, then id
first on narrow terminals so officer, model, host and state stay visible),
questions and problems. When sub-agents
of the attached session are currently aboard (working, needing you, or finished
and still listed by `agent-face away` — or finished within 120 seconds when the
ship's list is unavailable), the header expands an aligned table
under the header line — one row per aboard sub-agent with its name (lieutenant
name where known, else its task name), short model name (where room allows),
state (`working`, `needs you`, `failed`,
`idle`/`finishing`), time (`turn/total` in a turn, `total` when idle),
session work tokens (new input + output + cache writes, excluding cache reads;
blank when unrecorded, `≥` when some turns lack usage records),
and task title — ordered working first, then needing you,
then just-finished, capped at 8 rows total
(counting `… N more` inside the budget, and scaled down on small terminals so
the conversation keeps at least 4 lines; on narrow terminals the dim `[open]`
click hint drops first when space is tight (before the model cell, time/tokens,
name, or shrinking the task column below 20 columns), then the model cell
drops, then the task column truncates further, then time/tokens drop below 70
columns before the name is capped; with no sub-agent aboard the header is a
single line; `header.ts` and `worktime.ts`, tried by `node --test
contrib/pi-mj/header.test.ts contrib/pi-mj/worktime.test.ts`).
Left-clicking an aboard sub-agent's row (or its `[open]` hint, outside dialogs
and overlays; clicking `… N more`, rules, or blank space does nothing) opens
that sub-agent's own view through the same attach path as F1's map; pressing
`Esc` (or `Ctrl+D` on an empty line, or `/back`) returns to the parent view it
was opened from (nested across child and grandchild views, with the help line
naming `esc back to PARENT TITLE`, skipping any ancestor gone meanwhile), while
views reached via F1's map or `/mj attach` keep returning straight to home/pi.
Historical turn totals and initial token counts are seeded once per displayed
session from Mjolnir's `/sessions/{id}/transcript` turn boundaries and
`/sessions/{id}/usage` (omitting `role=agent` when `/usage` is non-empty,
cached in memory, falling back to `≥`-prefixed accumulation if unavailable);
tokens refresh via one summary-only `/usage` GET per completed turn, and a
1 Hz clock ticks the header only while an officer shown there is in a turn,
with zero requests or process spawns per tick. pi's chat
stays pi's own agent's thread: nothing of the session is written into it, and
pi's agent goes on working underneath while the view is up. Esc (or Ctrl+D
on an empty input line, or `/detach`) pops out: back to pi, the session going on in the background as it
always does. F1 (or `/map`) pops out to the map. In the view, Enter sends what
is typed to the session, slash commands too (`/compact`, `/clear`), but
`/answer`, which answers its question form, and `/face ...`, which is
agent-face's command in this pi (`/face settings` there is the session's
officer's: their uniform, face and voice); F2–F5 and exact single-line `/rooms`,
`/post`, `/backlog`, `/memory`, and `/sound` are handed over to agent-face's
helm too: the ship's rooms (F2 / `/rooms`), where the session's officer is
posted (F3 / `/post`), the officer's Forgejo backlog (F4 / `/backlog`), Memory
Core (`/memory`), and the ship's speakers and volume (F5 / `/sound`).
Multi-line prompts and prompts with arguments after `/rooms`, `/post`,
`/backlog`, `/memory`, or `/sound` (for example `/backlog pick up #205`) are
never swallowed and go straight to the session. When no helm listener answers
`ship:backlog` or `ship:memcore` (helm not loaded or an older helm), typed
`/backlog` and `/memory` fall through to the session's agent (F4 and the other
hand-overs show a local `nothing in this pi session answers it` note). To send
any handed-over command directly to the session's agent even with the helm
loaded, double the leading slash (`//backlog`, `//memory`, `//rooms`, `//post`,
`//sound`, `//face ...` strip one slash and keep any arguments; any other
`//...` text is sent verbatim). `!command` runs in the session's
checkout and its block shows in the conversation; PgUp and PgDn scroll.

**Tool calls in the thread view.** Consecutive tool calls pack onto compact
lines (`✓ $ git status --short  ·  ✓ read contrib/pi-mj/header.ts  ·  ✖ $ cargo test`):
shell tools show the first words of the command, file tools the verb and path,
and other tools their name and first argument (summaries come incrementally from
`GET /api/v1/sessions/{id}/transcript?role=tool`; output payloads are discarded
until opened). Click any tool chip — or cycle with `Tab`/`Shift+Tab` on an empty
input line and press `Enter` (or `Ctrl+O` for the selected/newest tool) — to
open a full-screen scrollable reader pane showing the full command or arguments,
output, exit status, diffs, and duration (`GET /api/v1/sessions/{id}/items/{stable_id}/detail`,
fetched only on demand and cached for completed calls). Every line passes
through `display.ts` cleaners so terminal escape sequences in tool output are
neutralised; very large outputs are capped (500 lines / 64 KB) with a
`mj transcript` command to inspect the rest (`tools.ts`, tried by
`node --test contrib/pi-mj/tools.test.ts`).

| Thread view key / mouse | What it does |
| --- | --- |
| Left-click an aboard sub-agent row / `[open]` | Opens that sub-agent's view (same attach path as F1's map); `Esc` (or `Ctrl+D` on an empty line) returns to the parent view it was opened from (nested across child and grandchild views) |
| Left-click a tool chip | Opens that tool call's full command/arguments and output |
| Left-click an attention item / `[×]` / `[× all]` | Dismisses inferred questions/notices/failures directly; opens the dialog for real forms/decisions (`[×]` dismisses Decision Cards in daemon, hides forms/review gates locally with a clickable `N hidden: /attention show` recovery line) |
| `Alt+N` / `Alt+Shift+N` (or `/dismiss`, `/dismiss-all`, `/attention show`) | Dismisses the newest dismissible notification / dismisses all dismissible notifications / restores locally hidden items |
| `Tab` / `Shift+Tab` (empty input) | Moves selection between tool calls (scrolling them into view) |
| `Enter` (with tool selected, empty input) | Opens the selected tool call |
| `Ctrl+O` | Opens the selected tool call, or the newest one in the thread |
| `PgUp` / `PgDn` / mouse wheel | Scrolls the conversation (or the opened tool output) |
| `c` / copy key (in opened tool) | Copies the cleaned tool detail to the clipboard |
| `Tab` / `Shift+Tab` or `]` / `[` (in opened tool) | Jumps to the next / previous tool call |
| `Esc` / `q` / `Enter` / click `[× close]` | Closes the opened tool reader (second `Esc` pops out of the thread) |
| `F1` / `F2` / `F3` / `F4` / `F5` | Map / ship rooms / officer post / backlog / speakers & volume |

A dialog it needs (a form's questions, a decision card, `/copy pick`, hidden notifications, or whether to resume it) docks at the bottom of the session's view in place of the input line, taking only the rows it needs so the conversation's last lines stay visible above it and remain scrollable with `PgUp`/`PgDn` or the mouse wheel (`dialog.ts`, tried by `node --test contrib/pi-mj/dialog.test.ts`). One dialog flow holds the dock from start to finish: a second user-requested dialog while one is open is refused with a one-line note (`answer the open question first`), while an auto-opened question waits and opens once the active dialog closes. Both question forms and decision cards close themselves if resolved elsewhere. On very short terminals (fewer than 6 rows, or when header chrome leaves under 2 inner rows), new dialogs fall back to hiding the view and using pi's native dialogs; resizing an already-docked dialog below that threshold shows a plain too-small notice and ignores answer keys (keeping `Esc`) until resized tall enough again. Long form messages and long option previews render in the scrollable conversation area directly above the dialog while the form is open. Only external full-screen extensions (`F2`–`F5`, `/rooms`, `/post`, `/backlog`, `/memory`, `/sound`, `/face`) hide the view while they are open. `/reload` typed in the view is pi's own,
not the session's: the view closes and pi reloads its extensions, skills and
settings as `/reload` at its prompt does (`/mj reload` is the same, from
anywhere), and is then back in pi, attached to nothing. (`THREAD_VIEW` in
`mj.ts`: false gives back the attachment in pi's chat that the rest of this section describes.)

**A console of one session.** With `MJ_PI_ROOT=SESSION-ID` in pi's
environment, pi is that session's console: it attaches to it as it starts,
and that session's view is home. Esc does nothing there; Esc (or Ctrl+D on
an empty line) in another session's view, closing the map, and `/mj detach` all come back to it,
never to pi's own prompt, and the map has no line for pi. `/quit` (or
`/exit`, or Ctrl+D on an empty line) ends the console; the session goes on.
`/reload` in any session's view reloads pi, and the console comes back to its
session's view by itself.
Neither it nor its workspace can be destroyed or removed from the map. agent-face's
`agent-construct` runs pi so, for Glyph Construct's own session.

While attached, anything typed that is not a `/command` is a prompt for the
attached session, not for pi. When Mjolnir reads the agent's last reply as a
question for you, a line under it says so: type your answer, or `/mj dismiss`
to clear it. Plan reviews and permission requests are forms too. A proposed
plan goes into the chat whole, rendered, as soon as it is proposed, and its
review's dialog points to it; a permission request shows the command it asks
to run. When it asks with a form, pi puts the form's questions to you
at once (once per form; not while the map is open), docked at the bottom of
the session's view so the conversation stays visible and scrollable above the
question (or in pi's dialogs when answering outside the thread view);
Escape declines it, as its "Decline to answer" choice does, and the agent's
turn goes on. A form that was not put to you (it came while the map was
open) stays listed under the session until `/mj answer`. Anything typed while
a turn runs is queued and sent when the turn ends; pi says so. The footer
says where input goes and how each session stands.

`/new`, `/clear` and `/reset` mean the same. Typed in a session's view
(and so in a console of one session), they give that session's agent a fresh
context (Mjolnir's `/clear`) in place: the view stays up and starts again at
Mjolnir's "Context cleared — a new conversation starts here." At pi's prompt
they start a new pi session, with a clear screen; while attached, the
session's agent also starts with a fresh context, and the new pi session
stays attached to it, beginning with Mjolnir's "Context cleared" (the
attachment is handed over through `~/.local/state/pi-mj/new-PID.json`, since
pi writes no session file before its first message). pi's `/compact`, typed
while attached, compacts the session's context instead of pi's.

`!command` (and `!!command`) also runs in the attached session, not on this
machine: in its checkout, inside its container for a container target, as the
web viewer's `!` does (the `run-shell` action). The output streams into pi's
usual shell block under a first line saying where it ran (workspace, session
id, title, target); Escape cancels it there. As in Mjolnir, the result is added
to the session agent's next prompt (`!!` keeps it out of pi's own context
only). A session that is not running refuses it; `/mj detach` gives `!` back
to this machine.

Attaching to a session that is not running asks whether to resume it, and
typing to one does too: what you typed is sent once it is running. Prompts
typed while a resume is under way wait for it the same way.

A container target clones the project from its Git remote. When pi's folder
is not a Git repository, has no commit, or has no remote, `/mj new` says so and
offers to prepare it (`git init`, a first commit after showing its files, and
a private repository on your Forgejo through `forgejo-repo`, with an optional
description), to run on this machine instead, or to stop.

For a container target, when the project has no tool recipe (`mise.toml`,
`.tool-versions`, `rust-toolchain.toml`, `.nvmrc`, `.python-version` and the
like), `/mj new` offers a checklist (Rust, Go, Python, Node.js, Svelte, Deno,
Bun, Java, Ruby, Zig, C/C++), shows the `mise.toml` it makes, and commits it
alone and pushes it (the container clones from the remote), or only writes
it, or skips. Container sessions install what the recipe names when they
start (Mjolnir's project environments).

Preparing a new project also asks how agents treat its default branch: work on
a branch per task and push it while you merge, or commit and push straight to
it. The answer becomes a `## Git` section in the project's `AGENTS.md` (with a
`CLAUDE.md` that imports it), so every session's agent reads it. Your usual
answer goes first: put it in `~/.config/pi-mj/settings.json` as
`{"branchRule": "branch"}` or `{"branchRule": "default"}`.

While attached, pi's footer (its own model and usage) is replaced by the
session's: workspace and target, then the session (id and title), then its state,
what it is doing (its turn and step
times) and prompts queued, and on the right its profile,
model, effort and fast mode, read from the session
(`GET /api/v1/sessions/{id}`) and again whenever they change. Other
extensions' footer statuses keep a line below. Detaching restores pi's footer.

Attaching to a session while pi's chat shows another one starts a new pi
session first, so the screen holds only the session attached to and nothing
on it seems to be that session's when it was not (attaching again to the
same session keeps the screen). An attach, and the map's preview, start at
the session's last context clear: what came before it is not its
conversation any more. Not when the chat holds a conversation with
pi's own model: that stays, and every entry names its session.

The attachment is kept in pi's session: after `/reload`, or when the pi
session is resumed later, it attaches again and continues after the last
entry already in the chat. `/mj detach` ends it for good.

A child's hand-back report ("Mailbox events: Child task … finished") shows as
its event line and the child's own words; Ctrl+O (pi's expand) shows
Mjolnir's evidence block too (state, processes, working tree, report
directory).

Settled entries are written into pi's chat as TUI-only entries (never part of
pi's model context); the entry still growing or a tool still running stays in
a live panel above the editor.

## Trying it without real agents: `lab.py`

`lab.py` starts a throwaway Mjolnir daemon (its own config and data, never
the default instance) with Mjolnir's scripted test agent (the fake ACP agent
of `tests/e2e/reliability_lab.py`), one session titled `lab`, and Mjolnir's
guardian off, so permission requests reach you. It spends no tokens.

```sh
contrib/pi-mj/lab.py start   # the lab and its session
contrib/pi-mj/lab.py pi      # pi pointed at the lab; then /mj attach lab
contrib/pi-mj/lab.py stop    # stop it and delete everything it made
```

Type one of the test agent's prompts to the attached session (`help` lists
them there too):

| Prompt | What happens |
| --- | --- |
| `help` | The agent lists its prompts |
| `live permission` | A permission request to run a command (Allow once / Reject once) |
| `live elicitation` | A form with every kind of field: text, yes/no, one choice, several |
| `live tool call` | A tool call with its output |
| `live slow turn` | A 20-second turn, to interrupt with `/mj stop` |

`lab.py env` prints the two variables (`MJ_CONFIG_DIR`, `MJ_DATA_DIR`) that
point `mj` and pi at the lab. It needs this checkout, and the `mj` and
`mj-worker` on PATH.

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

It talks to the daemon's HTTP API with the bearer token. The
[HTTP API reference](../../docs/src/content/docs/api-reference.md) says the
routes it documents are the stable contract, so pi-mj uses those wherever
one exists:

- `POST /api/v1/sessions/{id}/prompt` (with a fresh `command_id`) and
  `POST /api/v1/sessions/{id}/interrupt-turn`;
- `GET /api/v1/sessions/{id}` for the session's settings (`config_options`) and
  latest-turn `assessment` (distinguishing prose questions from important notices
  for unread completions), and `PATCH /api/v1/sessions/{id}/config` to change
  model, effort or fast mode;
- `GET /api/v1/sessions/{id}/elicitations` and
  `POST /api/v1/sessions/{id}/elicitations/{request_id}` for question forms;
- `GET /api/v1/sessions/{id}/suspend-preflight`,
  `POST /api/v1/sessions/{id}/suspend-resolve-blockers`, and
  `POST /api/v1/sessions/{id}/suspend` (with `Shown` consent);
- `POST /api/v1/sessions/{id}/destroy` with `{}`;
- `GET /api/v1/options` for the new and move menus.

The rest uses routes that only the web viewer uses (`web/src/api/client.ts`,
`web/src/api/events.ts`) and the contract does not cover:

- `GET /api/v1/viewer/events?format=changes[&since=INCARNATION:SEQ]`: SSE, a
  snapshot of the session rows (and `activity_feed`) and then deltas, each with
  the conversations' `latest_seq`;
- `GET /api/v1/snapshot`: fresh snapshot fetched once per failed Activity read
  target (for example on HTTP 500 `"Activity feed changed"` after a daemon
  restart) to resync `activity_feed`;
- `POST /api/v1/activity/read` with `{through_seq, incarnation}`: advances the
  daemon's Activity read frontier strictly across covered prefixes of dismissed
  completions (for both individual dismissal and dismiss-all);
- `GET /api/v1/conversations/{id}?after_seq=N&presentation_key=K`: the
  entries changed since `N`, or all of them with `reset: true`;
- `GET /api/v1/sessions/{id}/transcript?role=tool&after_seq=N&limit=1000`:
  lightweight per-tool metadata (`stable_id`, name, kind, arguments) for the
  attached session's tool chips;
- `GET /api/v1/sessions/{id}/items/{stable_id}/detail`: full tool call arguments,
  terminal outputs, exit status, and diffs, fetched only when a tool is opened;
- `GET /api/v1/sessions/{id}/row` for a launch error, and
  `GET /api/v1/sessions/{id}/notification-message` (cached with
  `message_revision` when present while keeping the HTTP query string strict);
- `POST /api/v1/actions` with `set-plan-mode`, `run-shell` and `cancel-shell`
  (the shell's output arrives as its conversation entry, which carries its
  `command_id`), `dismiss-notification`, `cancel`, and `check-availability`.

After updating Mjolnir, check `web/src/api/types.ts` for changes to these
shapes in `mj.ts`. The `discard_untracked` consent that `suspend` takes is not
described in the reference either.

Resume, restart and move run the `mj` CLI, which waits and reports.

The address and token come from `mj daemon endpoint --json --existing`, which
never starts a daemon. Set `MJ_PI_INSTANCE=NAME` to use `mj --instance NAME`.
Nothing connects until the first `/mj` command.

## Not done

- Answering structured questions from pi's model (`/mj answer` is yours; the
  model can use `mj elicitations` and `mj respond`).
- Peeking at a session that is not running (`mj transcript` reads it).
