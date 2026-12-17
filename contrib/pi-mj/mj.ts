// pi-mj: a minimal developer console for the Mjolnir daemon inside pi.
//
//   /mj                 the map: workspaces, sessions and sub-agents, live; keys act on them
//   /mj ls              list sessions as text
//   /mj attach [ref]    follow a session's conversation live; typed input goes to it
//   /mj detach          stop following; typed input goes to pi again
//   /mj say TEXT        prompt the attached session (the same as typing while attached)
//   /mj stop            interrupt the attached session's turn
//   /mj resume [ref] [--target T] [--profile P]
//                       resume a suspended session (attaching to one offers this too)
//   /mj suspend [ref]   save a recovery copy and release its environment, after a preview
//   /mj restart [ref]   restart a running session's agent
//   /mj move [ref] [--target T] [--profile P]   move it, after a preview
//   /mj cancel [ref]    cancel the lifecycle operation under way
//   /mj destroy [ref]   permanently destroy a session, after asking
//   (no ref: the attached session, or a menu)
//   /mj new [--target T] [--profile P] [--model M] [--effort E] [--title T] [--workspace W] [PROMPT]
//                       create a session on pi's folder (`mj new`) and attach to it
//
// For pi's own model: the tool `mj_peek` (the last lines of a session's
// conversation) and the skill `mjolnir` (skills/mjolnir/SKILL.md), which
// teaches it the `mj` CLI for everything else.
//
// Where docs/src/content/docs/api-reference.md (the stable contract) has a
// route, it uses that route:
//
//   POST  /api/v1/sessions/{id}/prompt   {text, command_id}
//   POST  /api/v1/sessions/{id}/interrupt-turn
//   GET   /api/v1/sessions/{id}   (config_options)
//   PATCH /api/v1/sessions/{id}/config   {key, value}
//   GET   /api/v1/sessions/{id}/elicitations, POST .../elicitations/{request_id}
//   GET   /api/v1/sessions/{id}/suspend-preflight, POST .../suspend-resolve-blockers
//   POST  /api/v1/sessions/{id}/suspend   {discard_untracked, abort_operations}
//   POST  /api/v1/sessions/{id}/destroy   {}
//   GET   /api/v1/options   (targets and profiles for /mj move)
//
// For the rest it uses routes only the web viewer uses (web/src/api/client.ts,
// web/src/api/events.ts), which the contract does not cover:
//
//   GET  /api/v1/viewer/events?format=changes[&since=INC:SEQ]   SSE: snapshot, then deltas
//   GET  /api/v1/snapshot   fresh snapshot (activity_feed resync on incarnation mismatch)
//   GET  /api/v1/viewer/sessions?scope=stopped|children[&parent_id=ID]   v3.4.0+ omitted rows
//   GET  /api/v1/conversations/{id}?after_seq=N&presentation_key=K
//   GET  /api/v1/sessions/{id}/row   (launch_error), .../notification-message
//   POST /api/v1/activity/read   {through_seq, incarnation}   v3.13.0+ Activity read frontier
//   POST /api/v1/actions   {action: "set-plan-mode" | "run-shell" | "cancel-shell"
//                           | "dismiss-notification" | "cancel" | "check-availability", ...}
//
// and runs `mj resume`, `mj restart` and `mj move`, which wait and report.
//
// The endpoint and bearer token come from `mj daemon endpoint --json --existing`
// (set MJ_PI_INSTANCE to use `mj --instance NAME`). Nothing is started until
// the first /mj command, and everything stops with the pi session.

import { getMarkdownTheme, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Editor, type EditorTheme, Input, Markdown, matchesKey, Text, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import {
  ActivityReadTracker,
  BellController,
  buildAlertKey,
  collectAttentionItems,
  collectAttentionState,
  collectScopedSessionIds,
  CompletionAlertGate,
  CompletionClassifier,
  computeThreadAttentionMaxRows,
  computeThreadSubagentBudget,
  DecisionCardStore,
  executeDismissAll,
  executeDismissItem,
  findAttentionHitAtPoint,
  isDecisionCardOpen,
  LocalDismissalStore,
  MAX_ATTENTION_ROWS,
  NoticeFetchBackoff,
  renderAttentionStrip,
  resolveEffectiveAttention,
  type ActivityReadResultWire,
  type AttentionHit,
  type AttentionItem,
  type AttentionState,
  type DecisionCardWire,
  type SessionDetailAssessmentWire,
} from "./attention.ts";
import {
  buildOptionLabels,
  createAutoAskTracker,
  createThreadOverlayGate,
  formatFailureSummary,
  formatNoticeGist,
  formatOptionPreviews,
  isElicitationStillOpen,
  pendingFormsInRow,
  runGuardedElicitation,
  sanitizeTerminalLine,
  sanitizeTerminalText,
  type ElicitationClient,
  type ElicitationWatch,
  type ThreadOverlayHandle,
} from "./elicitation.ts";
import { cleanColored, cleanLine, cleanMessage, cleanName, cleanOfficer, cleanRow, cleanSettings, createStreamCleaner, endStyled } from "./display.ts";
import {
  canDockDialog,
  ChecklistDialogModel,
  computeThreadDialogBudget,
  computeThreadSubagentBudgetForDialog,
  ConfirmDialogModel,
  createDockFlowHold,
  formatFormContextLines,
  layoutInputDialog,
  layoutTooSmallDialogFrame,
  renderTooSmallDialogLine,
  SelectDialogModel,
  type ConfirmChoiceHit,
  type DialogItemHit,
  type DockFlowLease,
  type FormContextBlock,
} from "./dialog.ts";
import {
  classifyFrame,
  HEALTHY_STREAM_MS,
  ReconnectBackoff,
  SCOPED_REFRESH_INTERVAL_MS,
  ScopedFeedStore,
  SseParser,
  type FeedConversationVersion,
  type FeedCursor,
  type FeedFrame,
  type FeedWorkspace,
  type ScopedChangeEvent,
} from "./feed.ts";
import {
  aboardSubagents,
  entrySpeakerLabel,
  findSubagentHitAtPoint,
  formatReturnHint,
  LOCAL_POST_POLL_MS,
  MAX_ABOARD_SUBAGENT_ROWS,
  nextSubagentExpiryMs,
  renderThreadHeaderWithHits,
  resolveSessionOfficer,
  sessionDisplayLabel,
  shouldPollLocalPosts,
  ThreadReturnStack,
  type AboardSubagentsResult,
  type ShipOfficer,
  type SubagentHit,
} from "./header.ts";
import { foldChildren, foldText, isInactive, orderRows, stampRows, type Stamps } from "./order.ts";
import {
  applyScrollDelta,
  buildCopyPickChoices,
  buildVisibleConversation,
  compactMailboxLines,
  copyToClipboard,
  dispatchHandOver,
  earlierEntriesBanner,
  entryPlainText,
  formatCopyNotice,
  HistoryWindow,
  matchSlashCommandArgs,
  unescapeHandoverCommand,
  mergeHistoryPage,
  parseCopyCommand,
  reconcileHistoryOnTranscript,
  routeThreadMouse,
  selectCopyTarget,
  type HistoryCursor,
  type HistoryPage,
  type ThreadMouseEvent,
  type ThreadMouseResult,
  type TopScrollAction,
} from "./thread.ts";
import {
  createHeaderClock,
  currentTurnStartedAtMs,
  WorkTimeCache,
  type ActivityDetailsWire,
  type ActivityStateWire,
  type TranscriptPageWire,
  type UsagePageWire,
} from "./worktime.ts";
import {
  cycleToolSelection,
  diffLineTone,
  extractToolMeta,
  findToolAtPoint,
  formatToolDetail,
  isToolRunning,
  projectToolHits,
  renderToolDetailOverlay,
  renderToolRow,
  resolveEntryTools,
  scrollForBodyLine,
  shouldStopToolMetaPaging,
  ToolDetailCache,
  type BodyToolPlacement,
  type ScreenToolHit,
  type ToolCallDetailWire,
  type ToolCallMeta,
  type ToolCallRef,
  type ToolTranscriptPageWire,
} from "./tools.ts";

// ---------------------------------------------------------------------------
// Wire types (the subset this console reads; see web/src/api/types.ts)
// ---------------------------------------------------------------------------

type Cursor = FeedCursor;

type ConversationVersion = FeedConversationVersion;

interface Row {
  id: string;
  title: string;
  workspace_id: string;
  profile_id: string;
  target_id: string;
  state: string;
  lifecycle?: string;
  chat_phase?: "idle" | "running" | "closing" | "closed";
  /** failed, unreachable, needs_input, important, unread, working, idle, ... */
  attention?: string;
  notifications_ignored?: boolean;
  /** What the Inbox shows for the session: its question or important reply. */
  notification_card?: {
    since_ms?: number;
    badge: string;
    /** `message.found` is the id of the agent's message, not its text: see noticeText. */
    entries?: { completed_ordinal: number; completed_at_ms?: number; kind?: string; message: string | { found: string } }[];
    dismissal: unknown;
    holder?: string | null;
    form?: { request_id: string; raised_at_ms?: number; message?: string } | null;
  } | null;
  /** What dismissing a failure sends back (when there is no card). */
  notification_dismissal?: { failure?: { generation?: number; state?: string; last_error?: string } } | Record<string, unknown> | null;
  transitioning?: boolean;
  /** Plan mode: the agent plans and asks for approval before it changes anything. */
  plan_mode_active?: boolean;
  /** A locator of the question's message (`agent:msg_...`), not its text. */
  question_message?: string;
  /** Preview lines of the latest reply carried on SSE rows. */
  preview?: string[];
  /** A summary row (a session not running) counts its queue... */
  queued_prompt_count?: number;
  /** ...and a full row (a running one) lists it (web/src/api/types.ts). */
  queued_prompts?: { id: string; text: string }[];
  /** False on a summary row (stopped/suspended/not open); absent on a full row. */
  detail?: boolean;
  /** Full rows carry the live open question forms (omitted when empty). */
  pending_elicitations?: ElicitationRequest[];
  /** Summary rows carry only the ids of open question forms. */
  pending_elicitation_ids?: string[];
  subagent_parent_id?: string | null;
  subagent_session_ids?: string[];
  reviewer_session_ids?: string[];
  subagent_task_name?: string;
  activity?: string;
  activity_details?: ActivityDetailsWire | null;
  activity_state?: ActivityStateWire | null;
  /** Changes whenever the session's config options (model, effort, ...) do. */
  config_options_ref?: string;
  /** Resolved config options from `interned` (model, effort, fast, ...). */
  config_options?: ConfigOption[];
  /** Resolved capabilities from `interned` (including `resume` on v3.4.0+ summary rows). */
  capabilities?: { resume?: boolean; [key: string]: unknown };
  capabilities_ref?: string;
  given_title?: string;
  project_label?: string;
  display_location?: string;
  storage_problem?: string;
  launch_error?: string;
  launch_error_kind?: string;
  /** Whether a verified checkpoint exists to resume from. */
  has_checkpoint?: boolean;
  has_error?: boolean;
  updated_at?: string;
  last_activity_at_ms?: number;
  last_message_at_ms?: number;
  [key: string]: unknown;
}

/** One of a session's settings, from its `config_options` (`GET /sessions/{id}`). */
interface ConfigOption {
  key: string;
  label: string;
  current?: string;
  choices?: { value: string; name: string; description?: string | null }[];
}

type Workspace = FeedWorkspace;

type Frame = FeedFrame<Row>;

interface Entry {
  id: number;
  updated_seq: number;
  role: string;
  label: string;
  lines: string[];
  glyph: string;
  tone: string;
  tool_status?: string;
  /** Set on the entry of a shell command (`run-shell`): the command's id. */
  command_id?: string;
  /** Daemon item identifier for on-demand detail fetches (`GET /sessions/{id}/items/{stable_id}/detail`). */
  stable_id?: string;
  recorded_at_ms?: number;
  tool_ended_at_ms?: number;
  tool_detail_trimmed?: boolean;
  diffstats?: { insertions: number; deletions: number };
}

interface Checkout {
  repository_id: string;
  checkout_path: string;
}

interface UntrackedPath {
  checkout: Checkout;
  path: string;
  bytes: number;
  identity: unknown;
}

/** `SuspendPreflight` in web/src/api/types.ts (the fields read here). */
interface SuspendPreflight {
  untracked: UntrackedPath[];
  nested_repositories: UntrackedPath[];
  untracked_stashes: { checkout: Checkout; commit: string; message: string }[];
  keep_dir_entries: UntrackedPath[];
  operations: { checkout: Checkout; kind: string }[];
  interrupting: boolean;
  children_not_handed_back: string[];
  owning_children_to_suspend?: number;
  blockers: { kind: string; paths: string[]; remedy: string }[];
  existing_checkpoint?: { verified: boolean };
}

interface LaunchOptions {
  profiles: { id: string; harness: string }[];
  targets: {
    id: string;
    kind: string;
    host?: string | null;
    runtime_missing?: unknown;
    /** "ready", "unavailable", or "unknown" until the daemon checks. */
    availability?: string;
    /** True for targets that run in the folder itself (bare); false for
     * containers and others that clone the project from its Git remote. */
    requires_project_directory?: boolean;
  }[];
  default?: { profile_id?: string; target_id?: string } | null;
}

/** A structured question (an ACP elicitation), as `GET /sessions/{id}/elicitations` lists it. */
interface ElicitationField {
  id: string;
  title: string;
  description?: string;
  required: boolean;
  /** A text field answering beside or instead of the select it names. */
  custom_answer_for?: string;
  /** Absent: Alternative; ALONGSIDE: Alongside; else Detail, for that one option. */
  custom_answer_option?: string;
  kind: "text" | "single_select" | "multi_select" | "boolean" | "integer" | "number";
  options?: { value: string; title: string; description?: string; preview?: string }[];
  minimum?: number;
  maximum?: number;
}

interface ElicitationRequest {
  id: string;
  message: string;
  title?: string;
  description?: string;
  fields: ElicitationField[];
}

/** `custom_answer_option` for a companion that rides beside a pick (web/src/api/types.ts). */
const ALONGSIDE_OPTION = "\u001falongside";

interface Transcript {
  latest_seq: number;
  presentation_key: string;
  reset: boolean;
  entries: Entry[];
}

// ---------------------------------------------------------------------------
// Daemon access
// ---------------------------------------------------------------------------

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

interface Endpoint {
  base: string;
  token: string;
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    });
  });

/**
 * The one session this pi is the console of (MJ_PI_ROOT, its id): attached
 * to from the start, and home: leaving another session's view or the map
 * comes back to its view, never to pi's own prompt (Esc in its view does
 * nothing; /quit or Ctrl+D on an empty line ends pi). Neither it nor its
 * workspace is destroyed from here. agent-face's
 * `agent-construct` sets it: Glyph Construct's own session.
 */
const ROOT = (process.env.MJ_PI_ROOT ?? "").trim();
/**
 * Local ship officer key when pi is launched as a native officer's console
 * (`AGENT_FACE_CONSOLE_OF=construct` in `agent-construct`; `"session"` in
 * `agent-officer`, whose officer comes from `agent-face away` instead).
 */
const CONSOLE_OF = (process.env.AGENT_FACE_CONSOLE_OF ?? "").trim();

function constructSessionFile(): string {
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "agent-face", "construct-session");
}

class Daemon {
  private endpoint: Promise<Endpoint> | undefined;

  /** Ask `mj` where the running daemon is. Never starts one. */
  private discover(): Promise<Endpoint> {
    const instance = process.env.MJ_PI_INSTANCE;
    const args = [...(instance ? ["--instance", instance] : []), "daemon", "endpoint", "--json", "--existing"];
    return new Promise((resolve, reject) => {
      execFile("mj", args, { timeout: 30_000 }, (error, stdout, stderr) => {
        if (error) {
          reject(new Error(`mj daemon endpoint: ${(stderr || error.message).trim()}`));
          return;
        }
        try {
          const parsed = JSON.parse(stdout) as { api_address?: string; api_token?: string };
          if (!parsed.api_address || !parsed.api_token) throw new Error("no api_address or api_token");
          resolve({ base: `http://${parsed.api_address}/api/v1`, token: parsed.api_token });
        } catch (e) {
          reject(new Error(`mj daemon endpoint: ${(e as Error).message}`));
        }
      });
    });
  }

  async current(): Promise<Endpoint> {
    if (!this.endpoint) {
      this.endpoint = this.discover();
      this.endpoint.catch(() => (this.endpoint = undefined));
    }
    return this.endpoint;
  }

  /** The daemon moved or rotated its token: look it up again next time. */
  forget(): void {
    this.endpoint = undefined;
  }

  /**
   * One request. A 503 marked `x-mj-upgrade: pending` means the daemon did not
   * accept it during an upgrade handoff, so the identical request (same
   * command_id) is sent again once the new daemon answers. Nothing else is
   * retried: a lost answer does not make a mutation safe to replay.
   */
  async request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    let delay = 250;
    for (;;) {
      const ep = await this.current();
      let res: Response;
      try {
        res = await fetch(ep.base + path, {
          method,
          headers: {
            Authorization: `Bearer ${ep.token}`,
            ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal,
        });
      } catch (e) {
        if (!signal?.aborted) this.forget();
        throw e;
      }
      if (res.status === 503 && res.headers.get("x-mj-upgrade") === "pending") {
        this.forget();
        await sleep(delay, signal);
        if (signal?.aborted) throw new Error("aborted");
        delay = Math.min(delay * 2, 5_000);
        continue;
      }
      const text = await res.text();
      if (!res.ok) {
        if (res.status === 401) this.forget();
        let message = text || res.statusText;
        try {
          message = (JSON.parse(text) as { error?: string }).error ?? message;
        } catch {
          // not JSON: keep the text
        }
        throw new HttpError(res.status, message);
      }
      return (text ? JSON.parse(text) : undefined) as T;
    }
  }
}

// ---------------------------------------------------------------------------
// The console
// ---------------------------------------------------------------------------

/** How many settled entries an attach brings into pi's chat as history. */
const ATTACH_HISTORY = 30;

interface Attached {
  id: string;
  title: string;
  entries: Map<number, Entry>;
  /** Highest entry id already written into pi's chat. */
  committedThrough: number;
  /** Entries after committedThrough already in pi's chat: proposed plans, written ahead of an open step. */
  ahead: Set<number>;
  afterSeq: number | null;
  presentationKey: string | null;
  /** The newest version the feed announced; fetches run until they reach it. */
  wanted: number;
  fetching: boolean;
  first: boolean;
  /** The session was live at the last frame: going live again starts a fetch. */
  wasLive: boolean;
  /** A resume this console started is under way. */
  resuming: boolean;
  /**
   * Prompts typed while the session was not running, in order, sent once the
   * daemon takes them. Each keeps its command id, so sending it again after a
   * refusal can never make two prompts of one.
   */
  pending: { text: string; commandId: string }[];
  /** A pending prompt's request is in flight. */
  sending: boolean;
  problem?: string;
  /** What pi-mj itself says of it while its view is up (notes, shell lines sent), newest last. */
  notes: string[][];
  /** Older entries loaded on demand from `GET /sessions/{id}/history`, ascending by position. */
  olderEntries: Entry[];
  /** Cursor for the next older `/sessions/{id}/history` page (`null` until first fetch or exhausted). */
  historyCursor: HistoryCursor | null;
  /** Whether `/sessions/{id}/history` may still hold entries before the oldest loaded one. */
  hasMoreHistory: boolean;
  /** A `/sessions/{id}/history` request is currently in flight. */
  loadingHistory: boolean;
  /** Last error from loading earlier history (cleared on next attempt). */
  historyError?: string;
  /** Bumped when history state is reset (e.g. /clear) so stale in-flight fetches are ignored. */
  historyGeneration: number;
  /** Highest live `Context cleared` entry id already reconciled. */
  liveClearId: number | null;
  /** Lightweight per-tool metadata from `/sessions/{id}/transcript?role=tool`, keyed by stable_id and position. */
  toolMeta: Map<string, ToolCallMeta>;
  toolMetaByPos: Map<number, ToolCallMeta>;
  /** Highest transcript seq already synced for `toolMeta` (`null` until first sync). */
  toolAfterSeq: number | null;
  /** True while a `/sessions/{id}/transcript?role=tool` metadata sync is in flight. */
  fetchingTools: boolean;
  /** Bumped whenever `toolMeta` changes so tool rows re-render cleanly. */
  toolMetaRevision: number;
}

export default function (pi: ExtensionAPI) {
  const daemon = new Daemon();
  const sessions = new Map<string, Row>();
  /**
   * Mjolnir v3.4.0+ scopes `/viewer/events` to live/exceptional sessions and
   * moves suspended/stopped roots and parked sub-agents to `/viewer/sessions`.
   * `scopedFeed` combines both with live-wins precedence and avoids misreading
   * `[id, null]` scope transitions as session destruction.
   */
  const scopedFeed = new ScopedFeedStore<Row>({
    fetchPage: (query, signal) => daemon.request<unknown>("GET", `/viewer/sessions?${query.toString()}`, undefined, signal),
    isNotFound: (err) => err instanceof HttpError && err.status === 404,
    cleanRow,
    onChange: (event) => applyScopedChange(event),
  });
  let scopedRefreshTimer: ReturnType<typeof setInterval> | undefined;
  /** Monotonic counter bumped whenever `sessions` changes in `applyFrame` or scoped sync. */
  let feedRevision = 0;
  /** Direct children indexed by `subagent_parent_id`, rebuilt once per feed frame. */
  const childrenByParent = new Map<string, Row[]>();
  /** Per-session historical + live work-time cache (seeded once per displayed session, never on a timer). */
  const workTimes = new WorkTimeCache({
    fetcher: {
      fetchTranscriptPage: (id, afterSeq, limit, opts) => {
        const roles = opts?.includeAgent === false ? "role=user&role=system" : "role=user&role=agent&role=system";
        return daemon.request<TranscriptPageWire>(
          "GET",
          `/sessions/${encodeURIComponent(id)}/transcript?${roles}&after_seq=${afterSeq}&limit=${limit}`,
        );
      },
      fetchUsagePage: (id, afterSeq, limit) =>
        daemon.request<UsagePageWire>(
          "GET",
          `/sessions/${encodeURIComponent(id)}/usage?after_seq=${afterSeq}&limit=${limit}`,
        ),
    },
    onUpdate: () => {
      if (live) threadRedraw?.();
    },
  });
  /** On-demand full tool output cache (`GET /sessions/{id}/items/{stable_id}/detail`, fetched only when opened). */
  const toolDetails = new ToolDetailCache({
    fetcher: {
      fetchToolDetail: (id, stableId) =>
        daemon.request<ToolCallDetailWire>(
          "GET",
          `/sessions/${encodeURIComponent(id)}/items/${encodeURIComponent(stableId)}/detail`,
          undefined,
          feed?.signal,
        ),
    },
    onUpdate: () => {
      if (live) threadRedraw?.();
    },
  });
  /**
   * Workspace id → its REAL name, as the daemon has it: what goes back to
   * the daemon and `mj` (`--workspace`). Shown only through workspaceLabel.
   */
  const workspaces = new Map<string, string>();
  /** A workspace's name as shown: cleaned of control sequences (display.ts). */
  const workspaceLabel = (id: string) => cleanName(workspaces.get(id) ?? "") || id.slice(0, 8);
  let cursor: Cursor | null = null;
  const seenUnknownFrameKinds = new Set<string>();
  const seenUnknownSseEvents = new Set<string>();
  let feed: AbortController | undefined;
  let link = "connecting";
  let ui: ExtensionContext | undefined;
  /**
   * False once pi has replaced this session (/new, a clear-screen attach,
   * /resume, /reload): pi then loads this extension afresh, and the old
   * instance's pi and ctx throw if used. Late timers and fetches of the old
   * instance check this before they touch pi.
   */
  let live = true;
  let attached: Attached | undefined;
  /** Stack of parent views to return to on Esc after clicking into a sub-agent header row. */
  const returnStack = new ThreadReturnStack();
  /** Monotonic generation bumped whenever `attached` is released or a new navigation starts. */
  let navEpoch = 0;
  /** Sanitized display label for a session in return-stack hints and status notes. */
  const returnLabelOf = (id: string, fallbackTitle?: string): string => {
    const r = sessions.get(id);
    const o = officerOf(id);
    return sessionDisplayLabel({
      id,
      officerTitle: o?.title,
      taskName: r?.subagent_task_name,
      title: r?.title ?? fallbackTitle,
    });
  };
  /** Each session's newest conversation sequence, from the feed. */
  const versions = new Map<string, number>();
  /** Redraws the open map, when one is open. */
  let mapRedraw: (() => void) | undefined;
  /** Redraws the attached session's widget, when there is one. */
  let widgetRedraw: (() => void) | undefined;

  // ---- display -------------------------------------------------------------

  const short = (id: string) => id.slice(0, 8);

  /**
   * Every notification pi-mj shows goes through here: it carries titles,
   * names and the daemon's or the CLI's error text, cleaned of control
   * sequences at this one boundary (display.ts).
   */
  function notify(ctx: Pick<ExtensionContext, "ui">, message: string, type?: Parameters<ExtensionContext["ui"]["notify"]>[1]): void {
    ctx.ui.notify(cleanMessage(message), type);
  }

  /**
   * pi's dialogs, the same way: every title, option, placeholder and message
   * is cleaned (display.ts) at this one boundary, since they carry titles,
   * paths, names and tools' error text. A menu answers with the caller's own
   * option, mapped back by position, so values and ids go on untouched.
   */
  async function uiSelect(
    ctx: Pick<ExtensionContext, "ui">,
    title: string,
    options: string[],
    opts?: Parameters<ExtensionContext["ui"]["select"]>[2],
    forcedHost?: ThreadDialogHost,
  ): Promise<string | undefined> {
    const host = forcedHost;
    if (host) {
      if (host.isClosed) return undefined;
      const shown = options.map(cleanLine);
      const picked = await host.select(cleanMessage(title), shown, opts?.signal);
      if (picked === undefined) return undefined;
      const at = shown.indexOf(picked);
      return at < 0 ? undefined : options[at];
    }
    const shown = options.map(cleanLine);
    const picked = await ctx.ui.select(cleanMessage(title), shown, opts);
    if (picked === undefined) return undefined;
    const at = shown.indexOf(picked);
    return at < 0 ? undefined : options[at];
  }

  function uiInput(
    ctx: Pick<ExtensionContext, "ui">,
    title: string,
    placeholder?: string,
    opts?: Parameters<ExtensionContext["ui"]["input"]>[2],
    forcedHost?: ThreadDialogHost,
  ): Promise<string | undefined> {
    const host = forcedHost;
    if (host) {
      if (host.isClosed) return Promise.resolve(undefined);
      return host.input(cleanMessage(title), placeholder === undefined ? undefined : cleanLine(placeholder), opts?.signal);
    }
    return ctx.ui.input(cleanMessage(title), placeholder === undefined ? undefined : cleanLine(placeholder), opts);
  }

  function uiConfirm(
    ctx: Pick<ExtensionContext, "ui">,
    title: string,
    message: string,
    opts?: Parameters<ExtensionContext["ui"]["confirm"]>[2],
    forcedHost?: ThreadDialogHost,
  ): Promise<boolean> {
    const host = forcedHost;
    if (host) {
      if (host.isClosed) return Promise.resolve(false);
      return host.confirm(cleanMessage(title), cleanMessage(message), opts?.signal);
    }
    return ctx.ui.confirm(cleanMessage(title), cleanMessage(message), opts);
  }

  function phase(row: Row | undefined): string {
    if (!row) return "gone";
    if (row.transitioning) return row.lifecycle ?? "moving";
    // A sub-agent that finished its task waits, parked, for its parent.
    if (row.state === "parked") return "parked";
    // A stopped session's chat phase is stale: its lifecycle says what it is.
    if (row.lifecycle && row.lifecycle !== "live") return row.lifecycle;
    if (effectiveAttention(row) === "needs_input") return "needs you";
    if (row.chat_phase === "running") return "working";
    if (row.chat_phase === "idle") return "idle";
    return row.lifecycle ?? row.state;
  }

  function isLive(row: Row | undefined): boolean {
    return row?.lifecycle === "live" && !row.transitioning;
  }

  /** Prompts waiting behind the session's turn, from whichever kind of row it is. */
  function queuedCount(row: Row | undefined): number {
    return row?.queued_prompts?.length ?? row?.queued_prompt_count ?? 0;
  }

  function toneColor(tone: string): string {
    switch (tone) {
      case "user":
        return "accent";
      case "agent":
        return "toolTitle";
      case "done":
        return "success";
      case "error":
      case "failed":
        return "error";
      case "running":
      case "pending":
        return "warning";
      default:
        return "muted";
    }
  }

  /** Wrap `line` to `width`, continuation lines keeping its indent plus `indent`. */
  function wrapIndented(line: string, width: number, indent: string): string[] {
    const lead = indent + (/^ */.exec(line)?.[0] ?? "");
    const rest = line.slice(lead.length - indent.length);
    return wrapTextWithAnsi(rest, Math.max(10, width - visibleWidth(lead))).map((part) => lead + part);
  }

  // ---- officers on agent-face's ship -----------------------------------------

  /**
   * A session's officer on agent-face's ship: agent-face (an animated face
   * with a voice, on a starship's bridge) brings each Claude Code session
   * Mjolnir runs aboard as an officer of its own. Who they are ("Lt. Tova
   * Hale") and where they are on the ship ("Main Bridge, the conn"), from
   * `agent-face away` on this computer; nothing where agent-face is not
   * installed. Native local officers (such as Glyph Construct's own session,
   * which connects directly to the local face with `AGENT_FACE_AWAY=0` and
   * therefore never appears in `agent-face away`) are resolved from
   * `AGENT_FACE_CONSOLE_OF` (for `ROOT`) and `~/.config/agent-face/construct-session`,
   * with their post read from `agent-face post` when available.
   */
  type Officer = ShipOfficer;
  const officers = new Map<string, Officer>();
  const localPlaces = new Map<string, string>();
  let constructSessionId: string | undefined;
  let constructReading = false;
  let officersRevision = 0;
  let shipAboardSet: ReadonlySet<string> | null = null;
  let officersRead = 0;
  let officersReading = false;
  let officersReady = false;
  let postsRead = 0;
  let postsReading = false;
  let postsRefreshPending = false;
  let noFace = false;
  let officersTimer: ReturnType<typeof setInterval> | undefined;
  function currentOfficerOf(id: string | undefined): Officer | undefined {
    return resolveSessionOfficer(id, officers, {
      rootSessionId: ROOT || undefined,
      consoleOf: CONSOLE_OF || undefined,
      constructSessionId,
      localPlaces,
    });
  }
  /**
   * Tells pi's other extensions whose officer the attached session is (or
   * that none is: null), on `ship:officer`: agent-face's helm shows it on its
   * status line in place of this pi session's own, while attached.
   */
  let announced = "";
  function announce(): void {
    const o = attached ? currentOfficerOf(attached.id) : undefined;
    const now = o ? { ...o, session: attached!.id } : null;
    const key = JSON.stringify(now);
    if (key === announced) return;
    announced = key;
    pi.events.emit("ship:officer", now);
  }
  function redrawOfficers(): void {
    officersRevision += 1;
    announce();
    mapRedraw?.();
    widgetRedraw?.();
    threadRedraw?.();
  }
  function refreshConstructSessionId(): void {
    if (constructReading) return;
    constructReading = true;
    void readFile(constructSessionFile(), "utf8")
      .then(
        (raw) => raw.trim() || undefined,
        () => undefined,
      )
      .then((next) => {
        constructReading = false;
        if (!live || next === constructSessionId) return;
        constructSessionId = next;
        redrawOfficers();
      });
  }
  // Prime the Construct session id asynchronously at startup (never synchronously on render).
  refreshConstructSessionId();
  function needsLocalPosts(): boolean {
    const hasConsoleLocal = Boolean(CONSOLE_OF && CONSOLE_OF.toLowerCase() !== "session");
    const hasConstruct = Boolean(constructSessionId);
    if (!hasConsoleLocal && !hasConstruct) return false;
    if (mapRedraw) return true;
    return Boolean(
      attached &&
        ((hasConsoleLocal && attached.id === ROOT) || (hasConstruct && attached.id === constructSessionId)),
    );
  }
  function clearLocalPlaces(): void {
    if (localPlaces.size > 0) {
      localPlaces.clear();
      redrawOfficers();
    }
  }
  function readLocalPosts(force = false): void {
    if (!live) return;
    const needed = needsLocalPosts();
    if (force && postsReading && !noFace && needed) {
      postsRefreshPending = true;
      return;
    }
    if (
      !shouldPollLocalPosts({
        now: Date.now(),
        lastReadAt: postsRead,
        inFlight: postsReading,
        noFace,
        needed,
        force,
        intervalMs: LOCAL_POST_POLL_MS,
      })
    ) {
      return;
    }
    postsReading = true;
    postsRefreshPending = false;
    // AGENT_FACE_AWAY=0: `agent-face post` talks to the local face even when MJ_SESSION_ID is set.
    execFile("agent-face", ["post"], { timeout: 3000, env: { ...process.env, AGENT_FACE_AGENT: "none", AGENT_FACE_AWAY: "0" } }, (error, stdout) => {
      postsReading = false;
      if (!live) return;
      postsRead = Date.now();
      const rerun = postsRefreshPending;
      postsRefreshPending = false;
      if (error) {
        clearLocalPlaces();
      } else {
        try {
          const places = (JSON.parse(stdout).places ?? []) as { name?: string; who?: string | null; crowd?: string[] }[];
          const next = new Map<string, string>();
          for (const p of places) {
            const placeName = cleanName(p.name ?? "");
            if (!placeName) continue;
            if (typeof p.who === "string" && p.who.trim()) next.set(p.who.trim().toLowerCase(), placeName);
            if (Array.isArray(p.crowd)) {
              for (const member of p.crowd) {
                if (typeof member === "string" && member.trim()) next.set(member.trim().toLowerCase(), placeName);
              }
            }
          }
          const same = next.size === localPlaces.size && [...next].every(([k, v]) => localPlaces.get(k) === v);
          if (!same) {
            localPlaces.clear();
            for (const [k, v] of next) localPlaces.set(k, v);
            redrawOfficers();
          }
        } catch {
          clearLocalPlaces();
          // (Not JSON: an older agent-face. Nothing to show.)
        }
      }
      if (rerun) {
        postsRead = 0;
        readLocalPosts(true);
      }
    });
  }
  function readOfficers(): void {
    if (!live || officersReading || Date.now() - officersRead < 3000) return;
    refreshConstructSessionId();
    if (noFace) {
      officersRead = Date.now();
      return;
    }
    officersReading = true;
    // (As nobody's: run from pi, the face would take pi for an agent of its own.)
    execFile("agent-face", ["away"], { timeout: 3000, env: { ...process.env, AGENT_FACE_AGENT: "none" } }, (error, stdout) => {
      officersReading = false;
      if (!live) return;
      officersRead = Date.now();
      if (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") noFace = true;
        if (officersReady) {
          officersReady = false;
          shipAboardSet = null;
          clearLocalPlaces();
          redrawOfficers();
        }
        return;
      }
      try {
        const list = (JSON.parse(stdout).officers ?? []) as { session?: string; from?: string; machine?: string; title?: string; name?: string; task?: string; place?: { name?: string } }[];
        const next = new Map<string, Officer>();
        for (const o of list) {
          if (o.session && (o.from ?? "mjolnir") === "mjolnir") next.set(o.session, cleanOfficer({ title: o.title || o.name || "", name: o.name || undefined, place: o.place?.name, machine: o.machine || undefined, task: o.task || undefined }));
        }
        const wasReady = officersReady;
        officersReady = true;
        const same = wasReady && next.size === officers.size && [...next].every(([k, v]) => officers.get(k)?.title === v.title && officers.get(k)?.place === v.place && officers.get(k)?.machine === v.machine && officers.get(k)?.task === v.task);
        if (!same) {
          officers.clear();
          for (const [k, v] of next) officers.set(k, v);
          shipAboardSet = new Set(officers.keys());
          redrawOfficers();
          postsRead = 0;
          readLocalPosts(true);
        } else {
          readLocalPosts(false);
        }
      } catch {
        if (officersReady) {
          officersReady = false;
          shipAboardSet = null;
          clearLocalPlaces();
          redrawOfficers();
        }
        // (Not JSON: an older agent-face. Nothing to show.)
      }
    });
    if (!officersTimer) {
      officersTimer = setInterval(() => {
        if (live && (mapRedraw || attached)) readOfficers();
      }, 4000);
      officersTimer.unref?.();
    }
  }
  /** Session `id`'s officer on the ship, if it has one aboard (cached; polls asynchronously). */
  function officerOf(id: string | undefined): Officer | undefined {
    readOfficers();
    return currentOfficerOf(id);
  }

  /**
   * One conversation entry at `width`: its heading, then an agent's or the
   * user's message as Markdown (formatted and wrapped the way pi shows its
   * own replies), or a tool's or Mjolnir's lines wrapped with their indent.
   */
  function entryLines(
    entry: Entry,
    theme: ExtensionContext["ui"]["theme"],
    width: number,
    title?: string,
    expanded = true,
    officer?: string,
  ): string[] {
    // (An agent's line is its officer's, rank and name, when it has one aboard.)
    // Everything of the entry's is the daemon's: its colours are kept, every
    // other control sequence goes (display.ts), and each drawn line ends with
    // a reset so a colour it left open runs on into nothing.
    const label = entrySpeakerLabel(entry.role, entry.label, officer);
    const head = theme.fg(toneColor(entry.tone) as never, `${cleanColored(entry.glyph ?? "")} ${label}`) +
      (title ? theme.fg("dim", ` · ${title}`) : "");
    const raw = entry.lines.map((line) => cleanColored(line));
    let lines = raw;
    if (!expanded) lines = compactMailbox(lines);
    if (entry.role === "tool" && !expanded && lines.length > 6) {
      lines = [...lines.slice(0, 6), `… ${raw.length - 6} more lines`];
    }
    let body: string[];
    if (entry.role === "agent" || entry.role === "user" || entry.role === "plan-proposal" || entry.role === "plan") {
      body = new Markdown(lines.join("\n"), 2, 0, getMarkdownTheme()).render(width);
    } else {
      const color = entry.role === "tool" ? "muted" : "dim";
      body = lines.flatMap((line) => wrapIndented(line, width, "  ").map((part) => theme.fg(color, part)));
    }
    return [truncateToWidth(head, width), ...body].map(endStyled);
  }

  /**
   * A child's hand-back in a "Mailbox events:" entry, as its event line and
   * the child's own report, without Mjolnir's evidence block (state, the
   * observation note, processes, working tree, changes, report directory);
   * Ctrl+O shows it all. Other events stay as they are.
   */
  function compactMailbox(lines: string[]): string[] {
    return compactMailboxLines(lines);
  }

  function note(raw: string[]): void {
    if (!live) return;
    // (Notes carry daemon and CLI error text: cleaned here, once, for pi's chat and the session's view.)
    const lines = raw.map(cleanLine);
    // (While a session's view is up, its notes are shown there, not in pi's chat.)
    if (attached && THREAD_VIEW) {
      attached.notes.push(lines);
      if (attached.notes.length > 20) attached.notes.shift();
      threadRedraw?.();
      return;
    }
    pi.appendEntry("mj-note", { lines });
  }

  // While attached, pi's footer (its own model and usage) describes the wrong
  // agent: replace it with the attached session's, and put pi's back after.
  let footerShown = false;
  let footerRender: (() => void) | undefined;

  function footer(): void {
    if (!ui?.hasUI) return;
    if (!attached) {
      if (footerShown) ui.ui.setFooter(undefined);
      footerShown = false;
      return;
    }
    if (footerShown) return footerRender?.();
    footerShown = true;
    ui.ui.setFooter((tui, theme, footerData) => {
      footerRender = () => tui.requestRender();
      return {
        invalidate() {},
        dispose() {
          footerRender = undefined;
        },
        render(width: number): string[] {
          const a = attached;
          if (!a) return [];
          const row = sessions.get(a.id);
          // From the outside in: workspace and target, the session, its state.
          const where = row ? `${workspaceLabel(row.workspace_id)} on ${row.target_id} → ` : "";
          const activity = row?.activity && !/^\[?idle\]?$/i.test(row.activity) ? ` · ${row.activity}` : "";
          // The daemon's queue, and prompts this console holds until it takes them.
          const waiting = queuedCount(row) + a.pending.length;
          const queued = waiting ? ` · ${waiting} queued` : "";
          const plan = row?.plan_mode_active ? " · plan mode" : "";
          const state = ` → ${phase(row)}${activity}${queued}`;
          // Narrow (a phone-shaped movie, a split pane): the state must stay
          // on screen, so the title gives way first, then where it runs.
          const compose = (place: string, title: string) =>
            theme.fg("dim", `mj → ${place}`) + theme.fg("accent", `${short(a.id)} ${title}`) +
            theme.fg("dim", state) + (plan ? theme.fg("warning", plan) : "");
          const fixed = (place: string) => visibleWidth(`mj → ${place}${short(a.id)} ${state}${plan}`);
          const fit = (place: string, room: number) => {
            const space = room - fixed(place);
            if (space >= visibleWidth(a.title)) return compose(place, a.title);
            if (space >= 8) return compose(place, truncateToWidth(a.title, space, "…"));
            return undefined;
          };
          const config = settingsOf(a.id);
          const model = config?.get("model");
          const effort = config?.get("effort");
          const right = theme.fg(
            "dim",
            [
              row?.profile_id,
              model,
              effort && effort !== "default" ? `effort ${effort}` : undefined,
              config?.get("fast") === "on" ? "fast" : undefined,
            ]
              .filter(Boolean)
              .join(" · "),
          );
          const whole = fit(where, width);
          const oneLine = whole !== undefined && visibleWidth(whole) + 1 + visibleWidth(right) <= width;
          const lines: string[] = [];
          if (oneLine) {
            lines.push(whole + " ".repeat(Math.max(1, width - visibleWidth(whole) - visibleWidth(right))) + right);
          } else {
            // The model on a line of its own, right-aligned, under the session.
            const left = whole ?? fit("", width) ?? compose("", a.title);
            lines.push(truncateToWidth(left, width));
            if (visibleWidth(right)) lines.push(" ".repeat(Math.max(0, width - visibleWidth(right))) + truncateToWidth(right, width));
          }
          const statuses = footerData.getExtensionStatuses() as unknown;
          const others = [...(statuses instanceof Map ? statuses.entries() : Object.entries(statuses ?? {}))]
            .filter(([key]) => key !== "mj")
            .map(([, text]) => String(text));
          if (others.length) lines.push(truncateToWidth(theme.fg("dim", others.join("  ")), width));
          return lines;
        },
      };
    });
  }

  /**
   * Each session's settings ("model", "effort", "fast", ...), resolved directly
   * from the feed's interned `row.config_options` when present (updating live
   * whenever `config_options_ref` changes), or read via `GET /sessions/{id}`
   * when the feed row carries only `config_options_ref`.
   */
  const settings = new Map<string, { ref: string | undefined; raw?: ConfigOption[]; values?: Map<string, string> }>();

  /** "profile · model · effort high" for a session; effort only when not the default. */
  function modelText(r: Row): string {
    const config = settingsOf(r.id);
    const effort = config?.get("effort");
    return [r.profile_id, config?.get("model"), effort && effort !== "default" ? `effort ${effort}` : undefined]
      .filter(Boolean)
      .join(" · ");
  }

  /** A session's settings as last read; updates synchronously from interned `row.config_options` or refetches when `config_options_ref` changes. */
  function settingsOf(id: string): Map<string, string> | undefined {
    const row = sessions.get(id);
    const ref = row?.config_options_ref;
    const inline = Array.isArray(row?.config_options) && row.config_options.length > 0 ? row.config_options : undefined;
    const known = settings.get(id);
    if (inline) {
      if (!known || known.ref !== ref || known.raw !== inline || !known.values) {
        const values = cleanSettings(inline);
        settings.set(id, { ref, raw: inline, values });
        return values;
      }
      return known.values;
    }
    if (!known || known.ref !== ref) void readSettings(id, ref, known?.values);
    return settings.get(id)?.values;
  }

  async function readSettings(id: string, ref: string | undefined, previous?: Map<string, string>): Promise<void> {
    // One read per (session, ref); the previous values show meanwhile.
    settings.set(id, { ref, values: previous });
    try {
      const session = await daemon.request<{ config_options?: ConfigOption[] }>("GET", `/sessions/${id}`);
      // A session that is not running reports no settings; the previous values stay.
      if (session.config_options?.length) {
        const values = cleanSettings(session.config_options);
        if (settings.get(id)?.ref === ref) settings.set(id, { ref, values });
      }
    } catch {
      // Unreadable for now: the previous values stay.
    }
    refresh();
    mapRedraw?.();
  }

  // ---- attention (Mjolnir's notifications) --------------------------------------

  /** Attention that calls for the person, in Mjolnir's attention-walk order. */
  const ATTENTION_ORDER = ["failed", "unreachable", "needs_input", "important", "unread"];

  function attentionMark(r: Row, theme: ExtensionContext["ui"]["theme"]): string {
    switch (effectiveAttention(r)) {
      case "failed":
        return theme.fg("error", "✖ ");
      case "unreachable":
        return theme.fg("error", "⚠ ");
      case "needs_input":
        return theme.fg("warning", "! ");
      case "important":
        return theme.fg("accent", "★ ");
      case "unread":
        return theme.fg("accent", "• ");
      default:
        return "  ";
    }
  }

  /** Texts of notification cards, by session and selector; null while it is fetched or when it failed. */
  const notices = new Map<string, string | null>();
  const noticeFetches = new Map<string, Promise<void>>();
  const noticeBackoff = new NoticeFetchBackoff();

  /** Open question forms, by request id; null while one is read. */
  const forms = new Map<string, ElicitationRequest | null>();

  /**
   * The questions of a session's open form, one line each ("Drinks: Do you
   * like drinks? (Yes / No)"): a form's message is often only "Please answer
   * the following questions", and the questions are its fields. Read from
   * the holder's row the first time; empty until then.
   */
  function formQuestions(r: Row): string[] {
    const target = pendingFormsInRow(r)[0];
    if (!target) return [];
    const id = target.requestId;
    if (!forms.has(id)) {
      const inline = r.pending_elicitations?.find((req) => req.id === id);
      if (inline?.fields) {
        forms.set(id, inline);
      } else {
        forms.set(id, null);
        daemon
          .request<ElicitationRequest[]>("GET", `/sessions/${target.holder}/elicitations`)
          .then((got) => {
            for (const request of got ?? []) forms.set(request.id, request);
            refresh();
            mapRedraw?.();
          })
          .catch(() => forms.delete(id));
      }
    }
    const request = forms.get(id);
    if (!request) return [];
    const fields = request.fields ?? [];
    return fields
      .filter((f) => !(f.custom_answer_for && fields.some((p) => p.id === f.custom_answer_for)))
      .map((f) => {
        const title = sanitizeTerminalLine(f.title);
        const desc = f.description ? sanitizeTerminalLine(f.description) : "";
        const choices = f.kind === "boolean" ? ["Yes", "No"] : (f.options ?? []).map((o) => sanitizeTerminalLine(o.title));
        return `${title}${desc ? `: ${desc}` : ""}${choices.length ? ` (${choices.join(" / ")})` : ""}`;
      });
  }

  /**
   * Shared bounded-backoff fetcher for `GET /sessions/{id}/notification-message`
   * used by both `noticeText` and `stackEntryNoticeText`.
   */
  function fetchNoticeText(sessionId: string, selector: Record<string, string | number>): string | undefined {
    const query = new URLSearchParams(Object.entries(selector).map(([k, v]) => [k, String(v)])).toString();
    const key = `${sessionId}?${query}`;
    const cached = notices.get(key);
    if (cached) return gist(cached) || undefined;
    noticeBackoff.syncSessionKey(sessionId, key);
    if (!noticeFetches.has(key) && noticeBackoff.canAttempt(key, Date.now())) {
      const p = daemon
        .request<{ text: string | null }>("GET", `/sessions/${sessionId}/notification-message?${query}`)
        .then((m) => {
          if (m.text) {
            notices.set(key, m.text);
            noticeBackoff.recordSuccess(key);
            refresh();
          } else {
            noticeBackoff.recordMiss(key, Date.now());
          }
        })
        .catch((e) => {
          const permanent = e instanceof HttpError && e.status === 404;
          noticeBackoff.recordMiss(key, Date.now(), { permanent });
        })
        .finally(() => {
          noticeFetches.delete(key);
        });
      noticeFetches.set(key, p);
    }
    return undefined;
  }

  /**
   * The text the Inbox shows for a session's card: its open form, or the
   * message of its newest entry. The card names the message; its text comes
   * from `GET /sessions/{id}/notification-message`, as the web viewer reads it.
   */
  function noticeText(r: Row): string | undefined {
    const card = r.notification_card;
    if (!card) return undefined;
    if (card.form?.message) {
      return gist([sanitizeTerminalLine(card.form.message.split("\n")[0]), ...formQuestions(r)].join(" ")) || undefined;
    }
    const newest = card.entries?.[card.entries.length - 1];
    const selector: Record<string, string | number> | undefined =
      card.form?.raised_at_ms != null
        ? { holder: card.holder ?? r.id, request_id: card.form.request_id, raised_at_ms: card.form.raised_at_ms }
        : newest
          ? newest.message === "locating"
            ? undefined
            : newest.message !== null && typeof newest.message === "object" && "found" in newest.message
              ? { message_id: newest.message.found }
              : { through: newest.completed_ordinal }
          : undefined;
    if (!selector) return undefined;
    return fetchNoticeText(r.id, selector);
  }

  /**
   * Notice text strictly for a card's newest stack entry (`card.entries`),
   * never substituting `card.form.message` when a card carries both a form and
   * stack entries (used by the attention strip's stack-entry row).
   */
  function stackEntryNoticeText(r: Row): string | undefined {
    const card = r.notification_card;
    const newest = card?.entries?.[card.entries.length - 1];
    if (!newest) return undefined;
    // EntryMessageLocating always yields `{ text: null }` on the server; wait for
    // the locator delta (`{ found }` or `"none"`) while preview text fills in.
    if (newest.message === "locating") return undefined;
    const selector: Record<string, string | number> =
      newest.message !== null && typeof newest.message === "object" && "found" in newest.message
        ? { message_id: newest.message.found }
        : { through: newest.completed_ordinal };
    return fetchNoticeText(r.id, selector);
  }

  /** attentionText, once the card's text has been read. */
  async function attentionTextNow(r: Row): Promise<string | undefined> {
    noticeText(r);
    await Promise.all(noticeFetches.values());
    return attentionText(r);
  }

  /**
   * A message on one line, cut short and stripped of terminal controls. Mjolnir
   * marks the whole reply as the question; the question itself can be anywhere
   * in it, with or without "?".
   */
  function gist(text: string): string {
    return formatNoticeGist(text);
  }

  /** The words of a session's notification: its card's message, or its failure. */
  function attentionText(r: Row): string | undefined {
    const notice = noticeText(r);
    if (notice) return notice;
    const failure = (r.notification_dismissal as { failure?: { last_error?: string } } | null)?.failure;
    return formatFailureSummary(failure?.last_error);
  }

  /** What dismissing this session's notification sends, as the Inbox does. */
  function dismissalTarget(r: Row): unknown {
    if (r.notification_card) return r.notification_card.dismissal;
    if (r.attention !== "failed" && r.attention !== "unreachable") return null;
    return r.notification_dismissal ?? null;
  }

  /** Mjolnir's `[notify] delay_seconds`: how long a state must last before an alert. */
  function alertDelayMs(): number {
    try {
      const config = readFileSync(join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "mjolnir", "config.toml"), "utf8");
      const section = /^\[notify\]\s*$([\s\S]*?)(?=^\[|(?![\s\S]))/m.exec(config)?.[1] ?? "";
      const seconds = Number(/^\s*delay_seconds\s*=\s*(\d+)/m.exec(section)?.[1]);
      if (Number.isFinite(seconds)) return seconds * 1000;
    } catch {
      // no config: Mjolnir's default
    }
    return 2000; // Mjolnir's documented default
  }

  /** v3.13.0 Activity read frontier tracker (covered-prefix POST /api/v1/activity/read + in-memory local hides). */
  let snapshotRefetchInFlight = false;
  function refetchSnapshotActivityFeed(): void {
    if (!live || snapshotRefetchInFlight) return;
    snapshotRefetchInFlight = true;
    void daemon
      .request<{ activity_feed?: unknown }>("GET", "/snapshot", undefined, feed?.signal)
      .then(
        (snap) => {
          if (!live || !snap) return;
          const res = activityTracker.observeFeed(snap.activity_feed);
          if (res.incarnationChanged) {
            completionClassifier.reset();
            completionClassifier.observeRows(sessions.values(), {
              rootSessionId: ROOT || undefined,
              knownIgnored: knownIgnoredSessions,
              isReadOnDaemon: (id, ord) => activityTracker.isCompletionReadOnDaemon(id, ord),
            });
          }
          if (res.changed) {
            reconcileAttention(false);
            refresh();
            mapRedraw?.();
          }
        },
        () => {
          // Quietly ignore; next SSE snapshot/delta will reconcile.
        },
      )
      .finally(() => {
        snapshotRefetchInFlight = false;
      });
  }

  const activityTracker = new ActivityReadTracker({
    markRead: (through_seq, incarnation) =>
      daemon.request<ActivityReadResultWire>("POST", "/activity/read", { through_seq, incarnation }, feed?.signal),
    onRefetchSnapshot: () => refetchSnapshotActivityFeed(),
    onPersistentFailure: () => {
      if (live) refresh();
    },
    onChange: () => {
      if (!live) return;
      reconcileAttention(false);
      refresh();
      mapRedraw?.();
    },
  });

  /** v3.13.0 lazy question-vs-notice classifier over `GET /api/v1/sessions/{id}` `assessment`. */
  const completionClassifier = new CompletionClassifier({
    fetchSession: (id, signal) =>
      daemon.request<SessionDetailAssessmentWire>("GET", `/sessions/${encodeURIComponent(id)}`, undefined, signal),
    onResolved: (sessionId, ordinal) => {
      handleCompletionClassified(sessionId, ordinal);
    },
    onAborted: (sessionId, ordinal) => {
      handleCompletionClassified(sessionId, ordinal);
    },
  });

  /** Deferred toast alert gate: completion alerts fire once after both delay and classification settle. */
  const completionAlertGate = new CompletionAlertGate({
    onFire: (sessionId, key) => {
      fireSessionAlert(sessionId, key);
    },
  });

  function effectiveAttention(r: Row | undefined): string {
    return resolveEffectiveAttention(r, {
      activityTracker,
      classifyCompletion: (row, entry) => completionClassifier.classify(row.id, entry.completed_ordinal),
    });
  }

  function alertKey(r: Row): string | null {
    return buildAlertKey(r, { activityTracker, knownIgnored: knownIgnoredSessions });
  }

  function fireSessionAlert(sessionId: string, key: string): void {
    const now = sessions.get(sessionId);
    if (!now || alertKey(now) !== key || attached?.id === sessionId || !ui?.hasUI) return;
    const eff = effectiveAttention(now);
    const what =
      eff === "needs_input"
        ? "needs you"
        : eff === "important"
          ? "has an important reply"
          : eff === "failed"
            ? "failed"
            : "is unreachable";
    const text = attentionText(now);
    const safeTitle = sanitizeTerminalLine(now.title) || short(now.id);
    notify(
      ui,
      `mj: ${safeTitle} ${what}${text ? `: ${truncateToWidth(text, 160)}` : ""} (F1)`,
      eff === "failed" || eff === "unreachable" ? "error" : "warning",
    );
    refresh();
  }

  function handleCompletionClassified(sessionId: string, ordinal: number): void {
    if (!live) return;
    completionAlertGate.notifyClassified(sessionId, `completion:${sessionId}:ord:${ordinal}`);
    reconcileAttention(false);
    refresh();
    mapRedraw?.();
  }

  /** Open Decision Cards from Mjolnir v3.3.0's `decision_cards_*` SSE frames. */
  const decisionCards = new DecisionCardStore();
  /** Live watchers notified whenever `decisionCards` commits a change or clears. */
  const activeDecisionWatches = new Set<() => void>();
  function syncDecisionWatches(): void {
    for (const sync of [...activeDecisionWatches]) sync();
  }
  /** Locally dismissed attention items (persisted across pi restarts for kinds with no daemon dismissal). */
  const localDismissals = new LocalDismissalStore();
  /** Optimistically hidden item IDs while a daemon dismissal request is in flight or awaiting the next feed delta. */
  const pendingDismissals = new Set<string>();
  /** Sessions previously observed with `notifications_ignored: true` (preserved across `detail: false` summary rows). */
  const knownIgnoredSessions = new Set<string>();
  let initialSnapshotSeen = false;
  let attentionWidgetShown = false;
  let attentionWidgetRedraw: (() => void) | undefined;
  let attentionWidgetHits: AttentionHit[] = [];
  const bellController = new BellController({
    beforeBell: () => {
      refresh();
    },
  });

  function currentAttentionState(includePending = false): AttentionState {
    return collectAttentionState({
      sessions,
      decisionCards: decisionCards.values(),
      rootSessionId: ROOT || undefined,
      resolveOfficer: officerOf,
      resolveNoticeText: (r) => stackEntryNoticeText(r as Row),
      locallyDismissed: localDismissals,
      pendingDismissals: includePending ? undefined : pendingDismissals,
      knownIgnored: knownIgnoredSessions,
      classifyCompletion: (r, entry) => completionClassifier.classify(r.id, entry.completed_ordinal),
      isClassificationPending: (r, entry) => completionClassifier.isPending(r.id, entry.completed_ordinal),
      activityTracker,
    });
  }

  function currentAttentionItems(includePending = false): AttentionItem[] {
    return currentAttentionState(includePending).visible;
  }

  function reconcileAttention(baseline: boolean): void {
    const rawState = currentAttentionState(true);
    const rawIds = new Set([...rawState.visible, ...rawState.hidden].map((i) => i.id));
    for (const id of [...pendingDismissals]) {
      if (!rawIds.has(id)) pendingDismissals.delete(id);
    }

    // Never reconcile or prune disk dismissals before the first snapshot arrives
    // (otherwise an early decision_cards_synced with empty `sessions` wipes state).
    if (initialSnapshotSeen) {
      const activeUnreachable = new Set<string>();
      for (const r of sessions.values()) {
        if (r.attention === "unreachable") activeUnreachable.add(`unreachable:${r.id}`);
      }
      localDismissals.reconcileActive(activeUnreachable);

      // Prune locally hidden items that no longer exist anywhere on the daemon
      // (unscoped across all sessions so Helm A never wipes Helm B's live hidden items).
      const daemonWide = collectAttentionItems({
        sessions,
        decisionCards: decisionCards.values(),
        knownIgnored: knownIgnoredSessions,
        classifyCompletion: (r, entry) => completionClassifier.classify(r.id, entry.completed_ordinal),
        isClassificationPending: (r, entry) => completionClassifier.isPending(r.id, entry.completed_ordinal),
        activityTracker,
      });
      const allLiveIds = new Set(daemonWide.map((i) => i.id));
      localDismissals.pruneMissing(allLiveIds, { includeDecisions: decisionCards.initialSynced });
    }

    const visible = currentAttentionItems();
    for (const item of visible) {
      if (item.kind === "question" || item.kind === "important") {
        const row = sessions.get(item.sessionId);
        if (row) stackEntryNoticeText(row);
      }
    }
    bellController.observe(visible, baseline);
  }

  type AttentionFlash = (text: string, tone?: "accent" | "warning" | "error") => void;

  function reportAttention(ctx: ExtensionContext, text: string, tone: "accent" | "warning" | "error", flashCb?: AttentionFlash): void {
    if (flashCb) flashCb(text, tone);
    else notify(ctx, `mj: ${text}`, tone === "accent" ? "info" : tone);
  }

  async function dismissAttentionItem(ctx: ExtensionContext, item: AttentionItem, flashCb?: AttentionFlash): Promise<void> {
    const isActivityCompletion =
      (item.kind === "question" || item.kind === "important") &&
      item.completionOrdinal != null &&
      item.dismissalTarget == null;
    pendingDismissals.add(item.id);
    refresh();
    let res = await executeDismissItem(item, {
      postAction: (body) => daemon.request("POST", "/actions", body),
      localStore: localDismissals,
      activityTracker,
    });
    // If Mjolnir's locator advanced `notification_card.dismissal.stack.revision`
    // while the click was in flight, retry once with the fresh target for the same item id.
    if (!res.ok && item.daemonDismissible && item.kind !== "decision" && item.kind !== "review_checkin") {
      const fresh = currentAttentionState(true).visible.find((i) => i.id === item.id);
      if (
        fresh &&
        fresh.daemonDismissible &&
        fresh.dismissalTarget != null &&
        JSON.stringify(fresh.dismissalTarget) !== JSON.stringify(item.dismissalTarget)
      ) {
        res = await executeDismissItem(fresh, {
          postAction: (body) => daemon.request("POST", "/actions", body),
          localStore: localDismissals,
          activityTracker,
        });
      }
    }
    if (!res.ok) {
      pendingDismissals.delete(item.id);
      reportAttention(ctx, res.message, "error", flashCb);
    } else {
      if (res.via === "local" || isActivityCompletion) pendingDismissals.delete(item.id);
      reportAttention(ctx, res.message, "accent", flashCb);
    }
    reconcileAttention(false);
    refresh();
    mapRedraw?.();
  }

  async function dismissAllAttentionItems(
    ctx: ExtensionContext,
    flashCb?: AttentionFlash,
    drawnItems?: readonly AttentionItem[],
  ): Promise<void> {
    const items = drawnItems ? [...drawnItems] : currentAttentionItems();
    const eligible = items.filter((i) => i.dismissAllEligible);
    for (const item of eligible) pendingDismissals.add(item.id);
    refresh();
    const outcome = await executeDismissAll(items, {
      postAction: (body) => daemon.request("POST", "/actions", body),
      localStore: localDismissals,
      activityTracker,
    });
    if (outcome.failed > 0) {
      // Clear pending flags so any failed items reappear until the feed settles.
      for (const item of eligible) pendingDismissals.delete(item.id);
      reportAttention(ctx, outcome.message, "warning", flashCb);
    } else {
      for (const item of eligible) {
        const isActivityCompletion =
          (item.kind === "question" || item.kind === "important") &&
          item.completionOrdinal != null &&
          item.dismissalTarget == null;
        if (!item.daemonDismissible || isActivityCompletion) pendingDismissals.delete(item.id);
      }
      reportAttention(ctx, outcome.message, "accent", flashCb);
    }
    reconcileAttention(false);
    refresh();
    mapRedraw?.();
  }

  /**
   * List locally hidden pending items in scope and un-hide one or all
   * (`/attention`, `/attention show`, `/unhide`, or clicking `N hidden`).
   */
  async function showHiddenAttention(ctx: ExtensionContext, arg: string, flashCb?: AttentionFlash): Promise<void> {
    const { hidden } = currentAttentionState();
    const mode = arg.trim().toLowerCase();
    if (!hidden.length) {
      return reportAttention(ctx, "no hidden notifications", "accent", flashCb);
    }
    if (mode === "show" || mode === "all") {
      const nLocal = localDismissals.unhideMany(hidden.map((i) => i.id));
      const nActivity = activityTracker.unhideAllLocal();
      const n = Math.max(nLocal + nActivity, hidden.length);
      reconcileAttention(false);
      refresh();
      mapRedraw?.();
      return reportAttention(ctx, `restored ${n} hidden notification${n === 1 ? "" : "s"}`, "accent", flashCb);
    }
    const showAllLabel = `Show all hidden (${hidden.length})`;
    const cancelLabel = "Cancel";
    const itemLabels = buildOptionLabels(
      hidden.map((item) => ({
        value: item.id,
        title: cleanLine(`${item.glyph} ${item.who} · ${item.tag}`),
        description: cleanLine(item.text),
      })),
      [showAllLabel, cancelLabel],
    );
    const labels = [...itemLabels, showAllLabel, cancelLabel];
    const flow = await dockOrAsideFlow("hidden-attention", async (host): Promise<AttentionItem | "all" | undefined> => {
      const picked = await uiSelect(ctx, `Hidden notifications (${hidden.length}) — pick to restore`, labels, undefined, host);
      if (host?.isClosed) return undefined;
      if (!picked || picked === cancelLabel) return undefined;
      if (picked === showAllLabel) return "all";
      const idx = itemLabels.indexOf(picked);
      return idx >= 0 ? hidden[idx] : undefined;
    });
    if (!flow.acquired) {
      reportDialogBusy(ctx, flashCb);
      return;
    }
    const chosen = flow.value;
    if (!chosen) return;
    if (chosen === "all") {
      const nLocal = localDismissals.unhideMany(hidden.map((i) => i.id));
      const nActivity = activityTracker.unhideAllLocal();
      const n = Math.max(nLocal + nActivity, hidden.length);
      reconcileAttention(false);
      refresh();
      mapRedraw?.();
      reportAttention(ctx, `restored ${n} hidden notification${n === 1 ? "" : "s"}`, "accent", flashCb);
      return;
    }
    localDismissals.unhide(chosen.id);
    if (chosen.completionOrdinal != null && chosen.dismissalTarget == null) {
      activityTracker.unhideSession(chosen.sessionId);
    }
    reconcileAttention(false);
    refresh();
    mapRedraw?.();
    if (chosen.kind === "form") {
      void answer(ctx, chosen.sessionId, { holder: chosen.holderId, targetRequestId: chosen.formRequestId });
    } else if (chosen.kind === "decision" || chosen.kind === "review_checkin") {
      void openDecisionDialog(ctx, chosen, flashCb);
    } else {
      reportAttention(ctx, `restored ${chosen.who}'s ${chosen.tag}`, "accent", flashCb);
    }
  }

  async function openDecisionDialog(ctx: ExtensionContext, item: AttentionItem, flashCb?: AttentionFlash): Promise<void> {
    const decisionId = item.decisionCard?.decision_id ?? "";
    if (!decisionId) return;
    const card: DecisionCardWire | undefined = decisionCards.get(decisionId);
    if (!card || card.status !== "open") {
      return reportAttention(ctx, `${item.who}'s decision was answered elsewhere`, "accent", flashCb);
    }
    if (card.suspended) {
      return reportAttention(ctx, `${item.who}: session is suspended — resume it to answer this decision`, "warning", flashCb);
    }
    const isReview = card.kind === "review_checkin";
    const opts = card.options ?? [];
    const noteChoice = "Write a note…";
    const dismissChoice = isReview ? null : "Dismiss decision (just a notification)";
    const cancelChoice = "Cancel";
    const reserved = [noteChoice, ...(dismissChoice ? [dismissChoice] : []), cancelChoice];
    // Disambiguate agent-supplied option labels against reserved controls and duplicates.
    const optionLabels = buildOptionLabels(
      opts.map((o) => ({
        value: o.id,
        title: `${o.label}${o.recommended ? " (recommended)" : ""}`,
        description: o.consequence,
      })),
      reserved,
    );
    const labels = [...optionLabels, ...reserved];
    const headerParts = [cleanName(card.headline) || "Decision"];
    if (card.recommendation) headerParts.push(`Recommendation: ${cleanLine(card.recommendation)}`);
    else if (card.summary) headerParts.push(cleanLine(card.summary.split(/\r?\n/)[0] ?? ""));
    const title = `${item.who} — ${headerParts.join("\n")}`;

    const isStillOpen = (): boolean => isDecisionCardOpen(decisionCards.get(decisionId));

    const flow = await dockOrAsideFlow("decision", async (host): Promise<void> => {
      const ac = new AbortController();
      let closedElsewhere = false;
      const sync = (): void => {
        if (!isStillOpen() && !ac.signal.aborted) {
          closedElsewhere = true;
          ac.abort();
        }
      };
      activeDecisionWatches.add(sync);
      try {
        sync();
        if (closedElsewhere) {
          reportAttention(ctx, `${item.who}'s decision was answered elsewhere`, "accent", flashCb);
          return;
        }
        const picked = await uiSelect(ctx, title, labels, { signal: ac.signal }, host);
        if (host?.isClosed) return;
        sync();
        if (closedElsewhere || ac.signal.aborted) {
          reportAttention(ctx, `${item.who}'s decision was answered elsewhere`, "accent", flashCb);
          return;
        }
        if (!picked || picked === cancelChoice) return;
        if (dismissChoice && picked === dismissChoice) {
          await dismissAttentionItem(ctx, item, flashCb);
          return;
        }
        if (picked === noteChoice) {
          sync();
          if (closedElsewhere || !isStillOpen()) {
            reportAttention(ctx, `${item.who}'s decision was answered elsewhere`, "accent", flashCb);
            return;
          }
          const noteText = await uiInput(
            ctx,
            `${item.who}: note for "${cleanName(card.headline) || "decision"}"`,
            "Type your response…",
            { signal: ac.signal },
            host,
          );
          if (host?.isClosed) return;
          sync();
          if (closedElsewhere || ac.signal.aborted) {
            reportAttention(ctx, `${item.who}'s decision was answered elsewhere`, "accent", flashCb);
            return;
          }
          if (!noteText || !noteText.trim()) return;
          try {
            pendingDismissals.add(item.id);
            refresh();
            await daemon.request("POST", "/actions", {
              action: "respond-decision",
              session_id: card.session_id,
              decision_id: card.decision_id,
              kind: "note",
              note: noteText.trim(),
            });
            reportAttention(ctx, `sent decision note to ${item.who}`, "accent", flashCb);
          } catch (e) {
            pendingDismissals.delete(item.id);
            reportAttention(ctx, `could not send decision note: ${(e as Error).message}`, "error", flashCb);
          }
          refresh();
          return;
        }
        const chosenIdx = optionLabels.indexOf(picked);
        const chosenOpt = chosenIdx >= 0 ? opts[chosenIdx] : undefined;
        if (!chosenOpt) return;
        sync();
        if (closedElsewhere || !isStillOpen()) {
          reportAttention(ctx, `${item.who}'s decision was answered elsewhere`, "accent", flashCb);
          return;
        }
        try {
          pendingDismissals.add(item.id);
          refresh();
          await daemon.request("POST", "/actions", {
            action: "respond-decision",
            session_id: card.session_id,
            decision_id: card.decision_id,
            kind: "option",
            option_id: chosenOpt.id,
          });
          reportAttention(ctx, `answered ${item.who}'s decision`, "accent", flashCb);
        } catch (e) {
          pendingDismissals.delete(item.id);
          reportAttention(ctx, `could not answer decision: ${(e as Error).message}`, "error", flashCb);
        }
        refresh();
      } finally {
        activeDecisionWatches.delete(sync);
      }
    });
    if (!flow.acquired) {
      reportDialogBusy(ctx, flashCb);
    }
  }

  function activateAttentionHit(ctx: ExtensionContext, hit: AttentionHit, flashCb?: AttentionFlash): void {
    if (hit.action === "show_hidden") {
      void showHiddenAttention(ctx, "", flashCb);
      return;
    }
    if (hit.action === "dismiss_all") {
      void dismissAllAttentionItems(ctx, flashCb, hit.dismissAllItems);
      return;
    }
    const item = hit.item;
    if (!item) return;
    if (hit.action === "dismiss") {
      void dismissAttentionItem(ctx, item, flashCb);
      return;
    }
    if (item.kind === "form") {
      void answer(ctx, item.sessionId, { holder: item.holderId, targetRequestId: item.formRequestId });
      return;
    }
    if (item.kind === "decision" || item.kind === "review_checkin") {
      void openDecisionDialog(ctx, item, flashCb);
      return;
    }
    void dismissAttentionItem(ctx, item, flashCb);
  }

  function dismissTopAttentionItem(ctx: ExtensionContext, flashCb?: AttentionFlash): void {
    const items = currentAttentionItems();
    if (!items.length) {
      reportAttention(ctx, "no notifications to dismiss", "accent", flashCb);
      return;
    }
    const dismissible = items.find((i) => i.dismissAllEligible);
    if (dismissible) {
      void dismissAttentionItem(ctx, dismissible, flashCb);
      return;
    }
    // Only blocking forms or review check-ins remain: open the top one's dialog instead of discarding.
    const top = items[0];
    if (top.kind === "form") {
      void answer(ctx, top.sessionId, { holder: top.holderId, targetRequestId: top.formRequestId });
      return;
    }
    if (top.kind === "review_checkin" || top.kind === "decision") {
      void openDecisionDialog(ctx, top, flashCb);
      return;
    }
    void dismissAttentionItem(ctx, top, flashCb);
  }

  /**
   * Alert in pi when a top-level session starts needing the person (a
   * question, a failure, an unreachable worker, an important reply), unless
   * it is the attached session. States seen in the first snapshot are not
   * news. Sub-agents' questions go to their parent, so they do not alert.
   * In a single-session helm (`ROOT`), alerts stay scoped to its session tree.
   */
  function checkAlert(r: Row, initial: boolean): void {
    const scoped = ROOT ? collectScopedSessionIds(sessions, ROOT) : null;
    if (scoped && !scoped.has(r.id)) return;
    const key = r.subagent_parent_id ? null : alertKey(r);
    let pendingClassification = false;
    if (key && key.startsWith(`completion:${r.id}:ord:`)) {
      const ord = Number(key.slice(`completion:${r.id}:ord:`.length));
      if (Number.isFinite(ord)) pendingClassification = completionClassifier.isPending(r.id, ord);
    }
    if (!initial && key !== null) noticeText(r); // read its text now, so the alert has it
    completionAlertGate.observe(r.id, key, {
      initial,
      delayMs: alertDelayMs(),
      pendingClassification,
    });
  }

  /** Send the Inbox's dismiss for a session's notification (or v3.13.0 Activity read). */
  async function dismiss(ctx: ExtensionContext, r: Row): Promise<string> {
    const target = dismissalTarget(r);
    if (target) {
      try {
        await daemon.request("POST", "/actions", { action: "dismiss-notification", session_id: r.id, target });
        return `dismissed ${r.title}'s notification`;
      } catch (e) {
        return `could not dismiss: ${(e as Error).message}`;
      }
    }
    const rawEntries = r.notification_card?.entries ?? [];
    const unreadEntries = rawEntries.filter(
      (e) =>
        !activityTracker.isCompletionReadOnDaemon(r.id, e.completed_ordinal) &&
        !activityTracker.isCompletionLocallyHidden(r.id, e.completed_ordinal),
    );
    if (unreadEntries.length > 0) {
      const newest = unreadEntries[unreadEntries.length - 1];
      const seq = activityTracker.seqForCompletion(r.id, newest.completed_ordinal);
      activityTracker.markCompletionDismissed(r.id, newest.completed_ordinal, seq);
      reconcileAttention(false);
      refresh();
      mapRedraw?.();
      const sync = await activityTracker.syncRead({ userTriggered: true });
      reconcileAttention(false);
      refresh();
      mapRedraw?.();
      if (sync.synced) return `dismissed ${r.title}'s notification`;
      if (sync.error && !sync.refetched) return `hid ${r.title}'s notification locally (daemon sync failed: ${sync.error})`;
      return `dismissed ${r.title}'s notification locally (earlier unread activity still open)`;
    }
    return pendingFormsInRow(r).length > 0
      ? `${r.title}: an open question form cannot be dismissed; /mj answer answers it (or declines it)`
      : `${r.title} has no notification to dismiss`;
  }

  /** Forms already put to the person on their own (once each), retry cooldowns, and whether a form is open. */
  const autoAsk = createAutoAskTracker();
  let autoAskRetryTimer: ReturnType<typeof setTimeout> | undefined;
  let answering = false;
  let activeFormWatch: ElicitationWatch | undefined;

  function clearAutoAskRetry(): void {
    if (autoAskRetryTimer !== undefined) {
      clearTimeout(autoAskRetryTimer);
      autoAskRetryTimer = undefined;
    }
  }

  /**
   * The attached session asks with a form: put its questions to the person
   * at once, once per form (not over the map, not over another modal, and not
   * before `showThread` has mounted its handle so the overlay never covers the
   * dialog).
   */
  function askAttachedForm(): void {
    const a = attached;
    const row = a ? sessions.get(a.id) : undefined;
    if (!a || !row || !ui?.hasUI || answering || dockFlowHold.isHeld || mapRedraw || !overlayGate.canAutoAsk(THREAD_VIEW)) return;
    const pending = pendingFormsInRow(row);
    if (!pending.length) {
      clearAutoAskRetry();
      return;
    }
    const now = Date.now();
    const next = autoAsk.pickNext(pending, now);
    if (next) {
      clearAutoAskRetry();
      void answer(ui, a.id, { holder: next.holder, targetRequestId: next.requestId, auto: true });
      return;
    }
    const retryAt = autoAsk.nextRetryAt(pending, now);
    if (retryAt !== undefined && autoAskRetryTimer === undefined) {
      autoAskRetryTimer = setTimeout(() => {
        autoAskRetryTimer = undefined;
        if (live) askAttachedForm();
      }, Math.max(50, retryAt - now));
      autoAskRetryTimer.unref?.();
    }
  }

  function refresh(): void {
    if (!ui?.hasUI) return;
    askAttachedForm();
    const others = [...sessions.values()].filter((r) => r.id !== attached?.id && !r.subagent_parent_id);
    const count = (attention: string) => others.filter((r) => effectiveAttention(r) === attention).length;
    let status: string;
    if (link !== "live") status = `mj: ${link}`;
    else if (attached) status = `mj → ${attached.title} [${phase(sessions.get(attached.id))}]`;
    else status = `mj: ${sessions.size} sessions`;
    for (const [attention, label] of [
      ["needs_input", "need you"],
      ["failed", "failed"],
      ["unreachable", "unreachable"],
      ["important", "important"],
      ["unread", "unread"],
    ] as const) {
      const n = count(attention);
      if (n) status += ` · ${n} ${label}`;
    }
    if (activityTracker.syncFailureNotice) status += " · activity sync paused";
    ui.ui.setStatus("mj", cleanLine(status));
    footer();

    if (!attached || THREAD_VIEW) {
      ui.ui.setWidget("mj", undefined);
      if (attached && THREAD_VIEW) {
        if (attentionWidgetShown) {
          ui.ui.setWidget("mj-attention", undefined);
          attentionWidgetShown = false;
          attentionWidgetRedraw = undefined;
          attentionWidgetHits = [];
        }
      } else {
        const attn = currentAttentionState();
        if (!attn.visible.length && !attn.hidden.length) {
          if (attentionWidgetShown) {
            ui.ui.setWidget("mj-attention", undefined);
            attentionWidgetShown = false;
            attentionWidgetRedraw = undefined;
            attentionWidgetHits = [];
          }
        } else if (!attentionWidgetShown) {
          attentionWidgetShown = true;
          ui.ui.setWidget("mj-attention", (tui, theme) => {
            attentionWidgetRedraw = () => tui.requestRender();
            return {
              invalidate() {},
              render(width: number): string[] {
                const state = currentAttentionState();
                const strip = renderAttentionStrip(state.visible, {
                  width,
                  maxRows: MAX_ATTENTION_ROWS,
                  now: Date.now(),
                  screenYOffset: 0,
                  locallyHiddenCount: state.hidden.length,
                  theme,
                  measure: visibleWidth,
                  truncate: truncateToWidth,
                });
                attentionWidgetHits = strip.hits;
                return strip.lines;
              },
              handleMouse(event: ThreadMouseEvent): ThreadMouseResult | undefined {
                if (event.type !== "click" || event.button !== "left" || !ui) return undefined;
                const hit = findAttentionHitAtPoint(attentionWidgetHits, event.x, event.y);
                if (!hit) return undefined;
                activateAttentionHit(ui, hit);
                tui.requestRender();
                return { handled: true, render: true };
              },
            };
          });
        } else {
          attentionWidgetRedraw?.();
        }
      }
      threadRedraw?.();
      return;
    }
    const a = attached;
    const row = sessions.get(a.id);
    ui.ui.setWidget("mj", (tui, theme) => {
      // (Its officer may come aboard, or move, between the session's events.)
      widgetRedraw = () => tui.requestRender();
      return {
      invalidate() {},
      render(width: number): string[] {
      const out: string[] = [];
      const pending = [...a.entries.values()]
        .filter((e) => e.id > a.committedThrough && !a.ahead.has(e.id) && !ranHere(e))
        .sort((x, y) => x.id - y.id);
      for (const entry of pending) out.push(...entryLines(entry, theme, width, undefined, false, officerOf(a.id)?.title));
      // While its dialogs are open they ask the questions: no list of them too.
      const pendingForm = row ? pendingFormsInRow(row)[0] : undefined;
      if (((row && effectiveAttention(row) === "needs_input") || pendingForm) && !(answering && pendingForm)) {
        // The reply it asks in is in the chat just above; a form is not.
        const lines = pendingForm
          ? [
              `? ${truncateToWidth(sanitizeTerminalLine((pendingForm.message ?? "the agent has a question for you").split("\n")[0]) || "the agent has a question for you", 200)} (/mj answer to answer it)`,
              ...formQuestions(row!).map((q) => `  · ${q}`),
            ]
          : ["? the agent's reply above asks you something: type your answer, or /mj dismiss to clear this"];
        for (const line of lines) out.push(...wrapIndented(line, width, "").map((part) => theme.fg("warning", part)));
      }
      if (a.problem) out.push(...wrapIndented(cleanLine(a.problem), width, "").map((part) => theme.fg("error", part)));
      // Where input goes and how the session stands is the footer's (footer()).
      const rows = typeof tui?.terminal?.rows === "number" ? tui.terminal.rows : process.stdout.rows || 40;
      const budget = Math.max(6, Math.floor(rows / 2));
      const lines = out;
      const tail = lines.length > budget ? [theme.fg("dim", `… ${lines.length - budget} lines above`), ...lines.slice(-budget)] : lines;
      return tail;
      },
      };
    });
  }

  // ---- the feed ------------------------------------------------------------

  function ensureFeed(): void {
    if (feed) return;
    feed = new AbortController();
    if (!scopedRefreshTimer) {
      scopedRefreshTimer = setInterval(() => {
        if (live && link === "live") scopedFeed.periodicTick();
      }, SCOPED_REFRESH_INTERVAL_MS);
      scopedRefreshTimer.unref?.();
    }
    void runFeed(feed.signal);
  }

  async function runFeed(signal: AbortSignal): Promise<void> {
    const backoff = new ReconnectBackoff(250, 30_000, HEALTHY_STREAM_MS);
    while (!signal.aborted) {
      // One connection per pass: a frame that forces a reconnect closes it.
      backoff.onAttemptStart();
      const conn = new AbortController();
      const onAbort = () => conn.abort();
      signal.addEventListener("abort", onAbort);
      let healthyTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        const ep = await daemon.current();
        const since = cursor ? `&since=${encodeURIComponent(`${cursor.incarnation}:${cursor.sequence}`)}` : "";
        const res = await fetch(`${ep.base}/viewer/events?format=changes${since}`, {
          headers: { Authorization: `Bearer ${ep.token}`, Accept: "text/event-stream" },
          signal: conn.signal,
        });
        if (!res.ok || !res.body) {
          if (res.status === 401 || res.status === 503) daemon.forget();
          if (res.status === 400) cursor = null; // a cursor this daemon does not know
          throw new Error(`events: HTTP ${res.status}`);
        }
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        const parser = new SseParser({ seenUnknownEvents: seenUnknownSseEvents });
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          for (const frame of parser.push(decoder.decode(value, { stream: true }))) {
            const applied = applyFrame(frame);
            if (!applied) continue;
            if (backoff.onApplied(applied) && healthyTimer) {
              clearTimeout(healthyTimer);
              healthyTimer = undefined;
            }
            if (link !== "live") {
              link = "live";
              if (workTimes.resetFallbacks() > 0) feedRevision += 1;
              if (!backoff.isHealthy() && !healthyTimer) {
                healthyTimer = setTimeout(() => {
                  healthyTimer = undefined;
                  backoff.markHealthy();
                }, HEALTHY_STREAM_MS);
                healthyTimer.unref?.();
              }
              activeFormWatch?.sync();
              refresh();
            }
          }
        }
        throw new Error("events: the daemon closed the stream");
      } catch (e) {
        if (signal.aborted) return;
        if (!(e instanceof Error && e.message.startsWith("events:"))) daemon.forget();
        link = `reconnecting (${cleanName((e as Error).message)})`; // (shown on the status line and the map)
        activeFormWatch?.sync();
        refresh();
      } finally {
        if (healthyTimer) clearTimeout(healthyTimer);
        decisionCards.discardStaging();
        scopedFeed.resetConnection();
        conn.abort();
        signal.removeEventListener("abort", onAbort);
      }
      await sleep(backoff.onFailure(), signal);
    }
  }

  function applyScopedChange(event: ScopedChangeEvent<Row>): void {
    if (!live) return;
    const frameNow = Date.now();
    if (event.kind === "snapshot") {
      sessions.clear();
      // States already there when the console connects are not news.
      for (const row of scopedFeed.sessions.values()) {
        const clean = cleanRow(row);
        if (clean.notifications_ignored === true) knownIgnoredSessions.add(clean.id);
        else if (clean.notifications_ignored === false) knownIgnoredSessions.delete(clean.id);
        sessions.set(clean.id, clean);
        workTimes.observeRow(clean, frameNow);
      }
      for (const id of [...knownIgnoredSessions]) {
        if (!sessions.has(id)) knownIgnoredSessions.delete(id);
      }
      const liveIds = new Set(sessions.keys());
      activityTracker.pruneSessions(liveIds);
      completionAlertGate.pruneSessions(liveIds);
      completionClassifier.observeRows(sessions.values(), {
        rootSessionId: ROOT || undefined,
        knownIgnored: knownIgnoredSessions,
        isReadOnDaemon: (id, ord) => activityTracker.isCompletionReadOnDaemon(id, ord),
      });
      for (const clean of sessions.values()) {
        checkAlert(clean, !completionAlertGate.hasSeen(clean.id));
      }
    } else {
      for (const id of [...sessions.keys()]) {
        if (!scopedFeed.sessions.has(id)) sessions.delete(id);
      }
      for (const row of scopedFeed.sessions.values()) {
        const clean = cleanRow(row);
        sessions.set(clean.id, clean);
      }
      for (const row of event.updated) {
        const clean = sessions.get(row.id) ?? cleanRow(row);
        if (clean.notifications_ignored === true) knownIgnoredSessions.add(clean.id);
        else if (clean.notifications_ignored === false) knownIgnoredSessions.delete(clean.id);
        if (!clean.notification_card) noticeBackoff.clearSession(clean.id);
        workTimes.observeRow(clean, frameNow);
        watch(clean);
      }
      completionClassifier.observeRows(sessions.values(), {
        rootSessionId: ROOT || undefined,
        knownIgnored: knownIgnoredSessions,
        isReadOnDaemon: (id, ord) => activityTracker.isCompletionReadOnDaemon(id, ord),
      });
      for (const row of event.updated) {
        const clean = sessions.get(row.id) ?? cleanRow(row);
        checkAlert(clean, event.kind === "scoped" ? (event.initial || !completionAlertGate.hasSeen(clean.id)) : false);
      }
      for (const gone of event.confirmedRemoved) {
        knownIgnoredSessions.delete(gone.id);
        noticeBackoff.clearSession(gone.id);
        activityTracker.dropSession(gone.id);
        completionClassifier.dropSession(gone.id);
        completionAlertGate.dropSession(gone.id);
        workTimes.delete(gone.id);
        settings.delete(gone.id);
        lifecycles.delete(gone.id);
        const title = destroying.get(gone.id);
        if (title !== undefined) {
          destroying.delete(gone.id);
          note([`destroyed ${short(gone.id)} ${title}`]);
        }
      }
    }
    feedRevision += 1;
    childrenByParent.clear();
    for (const r of sessions.values()) {
      if (!r.subagent_parent_id) continue;
      let list = childrenByParent.get(r.subagent_parent_id);
      if (!list) {
        list = [];
        childrenByParent.set(r.subagent_parent_id, list);
      }
      list.push(r);
    }
    stampRows(sessions.values(), stamps, Date.now());
    activeFormWatch?.sync();
    reconcileAttention(event.initial);
    mapRedraw?.();
    if (attached) {
      const a = attached;
      const row = sessions.get(a.id);
      if (row) a.title = row.title;
      if (row) settingsOf(a.id);
      const isNowLive = isLive(row);
      if (isNowLive && !a.wasLive) wentLive(a);
      // A prompt the daemon refused for now goes again at each change of the row.
      else if (isNowLive && a.pending.length) void sendPending(a);
      if (row?.lifecycle === "failed" && !a.problem?.startsWith("failed")) {
        a.problem = "failed";
        void explainFailure(a);
      }
      a.wasLive = isNowLive;
      if (event.kind === "scoped") settle(a);
    }
    if (event.kind === "scoped") refresh();
  }

  function applyFrame(rawFrame: unknown): "snapshot" | "delta" | null {
    const dec = decisionCards.applyFrame(rawFrame);
    if (dec.handled) {
      if (dec.committed) {
        feedRevision += 1;
        syncDecisionWatches();
        reconcileAttention(dec.isInitialCatchUp);
        mapRedraw?.();
        refresh();
      }
      return null;
    }
    const classified = classifyFrame<Row>(rawFrame, cursor, { seenUnknownKinds: seenUnknownFrameKinds });
    if (classified.action === "resync") {
      decisionCards.discardStaging();
      cursor = null;
      throw new Error(`events: ${classified.reason}`);
    }
    if (classified.action === "ignore") {
      return null;
    }
    const frameNow = Date.now();
    const frame = classified.frame;
    cursor = frame.cursor;
    for (const [id, version] of Object.entries(frame.conversation_versions ?? {})) {
      versions.set(id, version.latest_seq);
    }
    if (classified.action === "snapshot") {
      decisionCards.discardStaging();
      initialSnapshotSeen = true;
      const snap = classified.frame;
      const feedRes = activityTracker.observeFeed(snap.snapshot.activity_feed);
      if (feedRes.incarnationChanged) completionClassifier.reset();
      workspaces.clear();
      for (const w of snap.snapshot.workspaces ?? []) workspaces.set(w.id, w.name);
      scopedFeed.applySnapshot(snap, frameNow);
    } else if (classified.action === "delta") {
      const delta = classified.frame;
      let activityChanged = false;
      if (delta.metadata && "activity_feed" in delta.metadata) {
        const feedRes = activityTracker.observeFeed(delta.metadata.activity_feed);
        activityChanged = feedRes.changed;
        if (feedRes.incarnationChanged) completionClassifier.reset();
      }
      // When a change carries the workspaces, it carries all of them (the web
      // viewer replaces its list with it): a workspace left out was removed.
      if (delta.metadata?.workspaces) {
        workspaces.clear();
        for (const w of delta.metadata.workspaces) workspaces.set(w.id, w.name);
      }
      scopedFeed.applyDelta(delta);
      if (activityChanged) {
        completionClassifier.observeRows(sessions.values(), {
          rootSessionId: ROOT || undefined,
          knownIgnored: knownIgnoredSessions,
          isReadOnDaemon: (id, ord) => activityTracker.isCompletionReadOnDaemon(id, ord),
        });
        reconcileAttention(false);
        mapRedraw?.();
      }
    }
    if (attached) {
      const version = frame.conversation_versions?.[attached.id];
      if (version && version.latest_seq > attached.wanted) {
        attached.wanted = version.latest_seq;
        void pump(attached);
      } else {
        settle(attached); // the turn may have ended without new entries
      }
    }
    refresh();
    return classified.action;
  }

  // ---- the attached conversation --------------------------------------------

  /** One fetch at a time per attachment; it keeps going until it has what the feed announced. */
  async function pump(a: Attached): Promise<void> {
    if (a.fetching) return;
    a.fetching = true;
    try {
      do {
        const query = a.afterSeq === null
          ? ""
          : `?after_seq=${a.afterSeq}&presentation_key=${encodeURIComponent(a.presentationKey ?? "")}`;
        let t: Transcript;
        try {
          t = await daemon.request<Transcript>("GET", `/conversations/${a.id}${query}`, undefined, feed?.signal);
        } catch (e) {
          a.problem = e instanceof HttpError && e.status === 409
            ? "the session is changing state; waiting for it"
            : e instanceof HttpError && e.status === 404
              ? "the session is not running: /mj resume starts it, or type to it and say yes"
              : `could not read the conversation: ${(e as Error).message}`;
          break;
        }
        if (attached !== a) return;
        a.problem = undefined;
        if (t.reset) {
          a.entries.clear();
          a.toolMeta.clear();
          a.toolMetaByPos.clear();
          a.toolAfterSeq = null;
          a.toolMetaRevision += 1;
          toolDetails.clear(a.id);
        }
        for (const entry of t.entries) {
          a.entries.set(entry.id, entry);
          if (entry.command_id) shells.get(entry.command_id)?.update(entry);
        }
        const resetHistory = reconcileHistoryOnTranscript(a, a.entries.values(), Boolean(t.reset));
        if (resetHistory && !t.reset) {
          a.toolMeta.clear();
          a.toolMetaByPos.clear();
          a.toolAfterSeq = null;
          a.toolMetaRevision += 1;
          toolDetails.clear(a.id);
        }
        a.afterSeq = t.latest_seq;
        a.presentationKey = t.presentation_key;
        if (a.wanted < t.latest_seq) a.wanted = t.latest_seq;
        settle(a);
      } while (attached === a && (a.afterSeq ?? 0) < a.wanted);
      if (attached === a) void syncToolMeta(a);
    } finally {
      a.fetching = false;
      refresh();
    }
  }

  /**
   * Fetch lightweight per-tool metadata (`stable_id`, name, kind, args summary)
   * for the attached session's visible window from `/sessions/{id}/transcript?role=tool`,
   * incrementally by `after_seq`. Output payloads are discarded immediately; full
   * tool output is fetched only on demand when a tool call is opened.
   */
  async function syncToolMeta(a: Attached, fromPos?: number, stopBeforePos?: number): Promise<void> {
    if (a.fetchingTools || attached !== a) return;
    let startAfter: number;
    if (fromPos !== undefined) {
      startAfter = Math.max(0, Math.trunc(fromPos) - 1);
    } else if (a.toolAfterSeq === null) {
      const liveSorted = sinceClear([...a.entries.values()].sort((x, y) => x.id - y.id));
      let minToolId: number | null = null;
      for (const item of liveSorted) {
        if (item.role === "tool" && (minToolId === null || item.id < minToolId)) {
          minToolId = item.id;
        }
      }
      if (minToolId === null) return;
      startAfter = Math.max(0, minToolId - 1);
    } else {
      if (a.afterSeq !== null && a.afterSeq <= a.toolAfterSeq) return;
      let hasTool = false;
      for (const item of a.entries.values()) {
        if (item.role === "tool") {
          hasTool = true;
          break;
        }
      }
      if (!hasTool) return;
      startAfter = a.toolAfterSeq;
    }

    a.fetchingTools = true;
    let changed = false;
    try {
      let cursorSeq = startAfter;
      const limit = 1000;
      for (let pageCount = 0; pageCount < 8 && attached === a; pageCount++) {
        const page = await daemon.request<ToolTranscriptPageWire>(
          "GET",
          `/sessions/${encodeURIComponent(a.id)}/transcript?role=tool&after_seq=${cursorSeq}&limit=${limit}`,
          undefined,
          feed?.signal,
        );
        if (attached !== a) return;
        const items = page.items ?? [];
        let maxItemPos: number | null = null;
        for (const item of items) {
          if (item.role !== "tool" || !item.stable_id) continue;
          if (maxItemPos === null || item.position > maxItemPos) maxItemPos = item.position;
          if (stopBeforePos !== undefined && item.position >= stopBeforePos && a.toolMetaByPos.has(item.position)) {
            continue;
          }
          const meta = extractToolMeta(item);
          const prev = a.toolMeta.get(meta.stableId);
          if (!prev || prev.seq !== meta.seq || prev.status !== meta.status || prev.summary !== meta.summary) {
            changed = true;
          }
          a.toolMeta.set(meta.stableId, meta);
          a.toolMetaByPos.set(meta.position, meta);
        }
        const nextSeq = page.next_after_seq ?? page.latest_seq ?? cursorSeq;
        if (fromPos === undefined) {
          const latest = Math.max(nextSeq, page.latest_seq ?? 0);
          a.toolAfterSeq = a.toolAfterSeq === null ? latest : Math.max(a.toolAfterSeq, latest);
        }
        if (
          shouldStopToolMetaPaging({
            itemCount: items.length,
            limit,
            cursorSeq,
            nextSeq,
            maxItemPos,
            stopBeforePos,
          })
        ) {
          break;
        }
        cursorSeq = nextSeq;
      }
    } catch {
      // Tool metadata is best-effort; fallback chips stay clickable via entry.stable_id.
    } finally {
      a.fetchingTools = false;
      if (changed && attached === a) {
        a.toolMetaRevision += 1;
        threadRedraw?.();
      }
      // If a newer transcript update arrived while we were syncing, catch up once.
      if (fromPos === undefined && attached === a && a.afterSeq !== null && a.toolAfterSeq !== null && a.afterSeq > a.toolAfterSeq) {
        void syncToolMeta(a);
      }
    }
  }

  /**
   * Move entries that will not change any more into pi's chat, in order; the
   * rest stay in the live widget.
   *
   * The transcript decides. An entry followed by another is final, unless it
   * is a tool still waiting for its result. The last entry is final only once
   * the turn is over and the transcript holds a record after its last change
   * (the turn's end). The session row's phase alone is not enough: it travels
   * on another path and can say the turn is over before the transcript has
   * the reply's last words, which is how a reply was once cut off here.
   *
   * Mjolnir does not always write a record after the turn's last reply. So
   * a last entry that has not changed for QUIET_MS while the session is not
   * running is final too: a reply still arriving changes its version and
   * starts the wait again. Until then it stays in the live panel, which pi
   * draws just above the input, far below the chat when the screen is not full.
   */
  function settle(a: Attached): void {
    const running = sessions.get(a.id)?.chat_phase === "running";
    const ids = [...a.entries.keys()].filter((id) => id > a.committedThrough).sort((x, y) => x - y);
    const last = Math.max(...a.entries.keys());
    const ready: Entry[] = [];
    let through = a.committedThrough;
    let stoppedAt: number | undefined;
    for (const id of ids) {
      const entry = a.entries.get(id)!;
      if (a.ahead.has(id)) {
        through = id;
        continue;
      }
      const toolOpen = entry.role === "tool" && /running|pending|started/.test(entry.tool_status ?? "");
      if ((running && toolOpen) || (shellOpen(entry) && !ranHere(entry))) {
        stoppedAt = id;
        break;
      }
      // A proposed plan does not change once proposed, and the person reads it
      // before answering its review: into the chat whole, at once.
      if (id === last && entry.role !== "plan-proposal" && (running || ((a.afterSeq ?? 0) <= entry.updated_seq && !quietFor(a, entry)))) break;
      ready.push(entry);
      through = id;
    }
    // A plan proposed behind a step still open (the review waiting for the
    // person is such a step) goes into the chat ahead of it, whole.
    const plans =
      stoppedAt === undefined
        ? []
        : ids.map((id) => a.entries.get(id)!).filter((e) => e.id > stoppedAt! && e.role === "plan-proposal" && !a.ahead.has(e.id));
    const writeAhead = () => {
      for (const entry of plans) {
        commit(a, [entry]);
        a.ahead.add(entry.id);
      }
    };
    if (!ready.length) {
      a.committedThrough = through;
      if (plans.length) a.first = false;
      writeAhead();
      return;
    }
    let shown = ready;
    // What came before the session's last context clear is not its
    // conversation any more: an attach starts at the clear.
    if (a.first) shown = sinceClear(ready);
    if (a.first && shown.length > ATTACH_HISTORY) {
      if (!THREAD_VIEW) note([`… ${shown.length - ATTACH_HISTORY} earlier entries of ${a.title} not shown`]);
      shown = shown.slice(-ATTACH_HISTORY);
    }
    a.first = false;
    commit(a, shown);
    a.committedThrough = through;
    for (const id of a.ahead) if (id <= through) a.ahead.delete(id);
    writeAhead();
  }

  /** How long an idle session's last entry stays unchanged before it counts as final. */
  const QUIET_MS = 3000;
  const quiet = new Map<string, { key: string; since: number; timer?: ReturnType<typeof setTimeout> }>();

  /** Whether the entry has been unchanged for QUIET_MS; if not, settle again then. */
  function quietFor(a: Attached, entry: Entry): boolean {
    const key = `${entry.id}:${entry.updated_seq}`;
    const known = quiet.get(a.id);
    if (known?.key === key) return Date.now() - known.since >= QUIET_MS;
    if (known?.timer) clearTimeout(known.timer);
    const timer = setTimeout(() => {
      if (attached === a) {
        settle(a);
        refresh();
      }
    }, QUIET_MS + 50);
    quiet.set(a.id, { key, since: Date.now(), timer });
    return false;
  }

  /** Mjolnir's mark of a context clear (`/clear`, or /new in pi). */
  function isClearMark(entry: Entry): boolean {
    return entry.role === "system" && /^Context cleared\b/.test(entry.lines[0] ?? "");
  }

  /** The entries from the last context clear on (all of them when there was none). */
  function sinceClear(entries: Entry[]): Entry[] {
    for (let i = entries.length - 1; i >= 0; i--) if (isClearMark(entries[i])) return entries.slice(i);
    return entries;
  }

  /**
   * Leave the attached session, keeping what the widget showed in pi's chat.
   * Single choke point for ending/replacing an attachment: clears `returnStack`
   * and advances `navEpoch` unless the caller is an active click/back stack
   * transition passing `keepReturnStack: true` (and its owning `navToken`).
   */
  function release(opts?: { keepReturnStack?: boolean; navToken?: number }): void {
    if (!opts?.keepReturnStack) returnStack.clear();
    if (opts?.navToken === undefined || opts.navToken !== navEpoch) navEpoch += 1;
    clearAutoAskRetry();
    const a = attached;
    attached = undefined;
    announce();
    if (!a) return;
    for (const shell of shells.values()) shell.fail(new Error(`detached from ${a.title}; the command may still be running there`));
    toolDetails.clear(a.id);
    threadClose?.();
    if (!THREAD_VIEW) {
      const rest = [...a.entries.values()].filter((e) => e.id > a.committedThrough && !a.ahead.has(e.id)).sort((x, y) => x.id - y.id);
      commit(a, rest);
      note([`detached from ${a.title}`]);
      pi.appendEntry("mj-state", { attached: null });
    }
  }

  function commit(a: Attached, entries: Entry[]): void {
    // (An attached session is shown in its own view, never in pi's chat,
    // which is pi's own agent's: see showThread.)
    if (!live || THREAD_VIEW) return;
    // (With its officer as they are now: the line is theirs, though they go.)
    const officer = officerOf(a.id)?.title;
    for (const entry of entries.filter((e) => !ranHere(e))) pi.appendEntry("mj-entry", { session: a.id, title: a.title, entry, officer });
  }

  // ---- commands --------------------------------------------------------------

  function resolve(ref: string): Row | string {
    const rows = [...sessions.values()];
    const byId = rows.filter((r) => r.id.startsWith(ref));
    if (byId.length === 1) return byId[0];
    const needle = ref.toLowerCase();
    const byTitle = rows.filter((r) => r.title.toLowerCase().includes(needle));
    if (byTitle.length === 1) return byTitle[0];
    const hits = byId.length ? byId : byTitle;
    return hits.length
      ? `"${ref}" matches ${hits.length} sessions: ${hits.map((r) => `${short(r.id)} ${r.title}`).join(", ")}`
      : `no session matches "${ref}"`;
  }

  async function waitForSnapshot(): Promise<void> {
    for (let i = 0; i < 100 && !cursor; i++) await sleep(100);
    if (!cursor) throw new Error(`the daemon is not reached: ${link}`);
    await scopedFeed.waitForInitialSync(5_000);
  }

  function list(): void {
    const byWorkspace = new Map<string, Row[]>();
    for (const row of sessions.values()) {
      const name = workspaces.get(row.workspace_id) ?? short(row.workspace_id);
      byWorkspace.set(name, [...(byWorkspace.get(name) ?? []), row]);
    }
    const lines: string[] = [];
    for (const [name, rows] of [...byWorkspace].sort()) {
      lines.push(`${name}`);
      for (const r of rows.sort((x, y) => x.title.localeCompare(y.title))) {
        const child = r.subagent_parent_id ? "  ↳" : "";
        lines.push(`  ${short(r.id)}${child} ${phase(r).padEnd(10)} ${r.title}  (${r.profile_id}@${r.target_id})`);
      }
    }
    note(lines.length ? lines : ["no sessions"]);
  }

  /** The session `ref` names, or the one picked from a menu when there is no ref. */
  async function pick(ctx: ExtensionContext, ref: string, question: string): Promise<Row | undefined> {
    if (ref) {
      const hit = resolve(ref);
      if (typeof hit === "string") {
        notify(ctx, hit, "warning");
        return undefined;
      }
      return hit;
    }
    const place = (r: Row) => workspaces.get(r.workspace_id) ?? "";
    const rows = [...sessions.values()].sort(
      (x, y) => place(x).localeCompare(place(y)) || x.title.localeCompare(y.title),
    );
    if (!rows.length) {
      notify(ctx, "no sessions", "warning");
      return undefined;
    }
    // The title is the agent's to change, so also say where the session is:
    // its workspace (named after its folder by /mj new) and its target.
    const labels = rows.map(
      (r) =>
        `${short(r.id)}  ${phase(r).padEnd(10)} ${r.title}  ·  ${workspaceLabel(r.workspace_id)} on ${r.target_id}`,
    );
    const picked = await uiSelect(ctx, question, labels);
    return picked ? rows[labels.indexOf(picked)] : undefined;
  }

  async function attach(ctx: ExtensionContext, ref: string, offer = true): Promise<void> {
    const row = await pick(ctx, ref, "Attach to which session?");
    if (row) await follow(ctx, row.id, offer);
  }

  /**
   * Lifecycle actions the daemon accepted and runs in the background: once the
   * session has been seen changing and stops, say how it ended.
   */
  const lifecycles = new Map<string, { verb: string; expect: string; title: string; moved: boolean }>();

  function watch(row: Row): void {
    const w = lifecycles.get(row.id);
    if (!w) return;
    if (row.transitioning || row.lifecycle !== "live") w.moved = true;
    if (!w.moved || row.transitioning) return;
    lifecycles.delete(row.id);
    note([row.lifecycle === w.expect
      ? `${w.verb}: ${short(row.id)} ${row.title} is ${row.lifecycle}`
      : `${w.verb} did not finish: ${short(row.id)} ${row.title} is ${phase(row)}; \`mj notices --session ${short(row.id)}\` says why`]);
  }

  /** Run `mj ARGS` beside pi; resolves with its output, rejects with its last error lines. */
  function runMj(args: string[]): Promise<string> {
    const instance = process.env.MJ_PI_INSTANCE;
    return new Promise((resolve, reject) => {
      // Diffs and exports can be large: the default 1 MiB would cut them off.
      execFile("mj", [...(instance ? ["--instance", instance] : []), ...args], { maxBuffer: 256 * 1024 * 1024 }, (error, stdout, stderr) => {
        if (error) reject(new Error((stderr || stdout || error.message).trim()));
        else resolve(stdout);
      });
    });
  }

  /** `--name value` flags from `names`, anywhere in `arg`; the rest is the ref. */
  function takeFlags(arg: string, names: string[]): { flags: Record<string, string>; ref: string } {
    const flags: Record<string, string> = {};
    const ref = arg.replace(/--([a-z]+)\s+("([^"]*)"|\S+)/g, (all, name: string, raw: string, quoted?: string) => {
      if (!names.includes(name)) return all;
      flags[name] = quoted ?? raw;
      return "";
    }).trim();
    return { flags, ref };
  }

  /** The session a lifecycle command acts on: `ref`, else the attached one, else a menu. */
  async function chosen(ctx: ExtensionContext, ref: string, question: string): Promise<Row | undefined> {
    if (ref || !attached) return pick(ctx, ref, question);
    const row = sessions.get(attached.id);
    if (!row) notify(ctx, "the attached session is gone", "info");
    return row;
  }

  /** A menu whose first answer is the safe one, unless `safeFirst` is false. */
  async function choose(ctx: ExtensionContext, question: string, go: string, stay: string, safeFirst: boolean): Promise<boolean> {
    // (The question can list the daemon's paths, remedies and stash messages: uiSelect cleans it.)
    const answer = await uiSelect(ctx, question, safeFirst ? [stay, go] : [go, stay]);
    return answer === go;
  }

  function lostLines(p: SuspendPreflight): string[] {
    const where = (c: Checkout) => (c.checkout_path ? `${c.checkout_path}/` : "");
    return [
      ...p.untracked.map((u) => `${where(u.checkout)}${u.path}`),
      ...p.nested_repositories.map((u) => `${where(u.checkout)}${u.path} (nested repository)`),
      ...p.untracked_stashes.map((st) => `stash ${st.commit.slice(0, 8)} ${st.message}`),
      ...p.keep_dir_entries.map((u) => `.mj/keep/${u.path}`),
    ];
  }

  function listed(lines: string[], max = 12): string[] {
    const shown = lines.slice(0, max).map((l) => `  - ${l}`);
    return lines.length > max ? [...shown, `  … and ${lines.length - max} more`] : shown;
  }

  /**
   * Suspend the way the web viewer does: read the preflight, show what would
   * be lost, and consent to discarding exactly those items (`Shown`), so a
   * file that appears after the preview is refused rather than lost.
   */
  async function suspend(ctx: ExtensionContext, ref: string): Promise<void> {
    const row = await chosen(ctx, ref, "Suspend which session?");
    if (!row) return;
    if (!isLive(row)) return notify(ctx, `"${row.title}" is ${phase(row)}: there is nothing to suspend`, "info");
    let p: SuspendPreflight;
    try {
      p = await daemon.request<SuspendPreflight>("GET", `/sessions/${row.id}/suspend-preflight`);
      while (p.blockers.length) {
        const fix = await choose(
          ctx,
          [`"${row.title}" cannot be suspended yet:`, ...p.blockers.flatMap((b) => [`  ${b.kind}: ${b.paths.join(", ")}`, `    ${b.remedy}`])].join("\n"),
          "Fix them (mj suspend --fix-blockers does the same), then check again",
          "Leave it running",
          true,
        );
        if (!fix) return;
        p = (await daemon.request<{ preflight: SuspendPreflight }>("POST", `/sessions/${row.id}/suspend-resolve-blockers`)).preflight;
      }
    } catch (e) {
      return notify(ctx, `mj: suspend check failed: ${(e as Error).message}`, "error");
    }
    const lost = lostLines(p);
    const children = p.owning_children_to_suspend ?? 0;
    const details = [
      `Suspend "${row.title}"? It saves a recovery copy and releases its environment on ${row.target_id}; /mj resume brings it back.`,
      ...(p.interrupting ? ["Its running turn is interrupted."] : []),
      ...(children ? [`${children} sub-agent${children > 1 ? "s are" : " is"} suspended with it.`] : []),
      ...(p.children_not_handed_back.length ? [`Sub-agents whose work is not handed back: ${p.children_not_handed_back.map(short).join(", ")}`] : []),
      ...(lost.length ? ["Not kept, so lost (commit or `git add` what you want kept):", ...listed(lost)] : []),
      ...(p.operations.length ? [`Git operation in progress, aborted: ${p.operations.map((o) => o.kind).join(", ")}`] : []),
    ];
    const risky = p.interrupting || lost.length > 0 || p.operations.length > 0;
    const go = lost.length || p.operations.length ? "Suspend, losing what is listed" : "Suspend it";
    if (!(await choose(ctx, details.join("\n"), go, "Keep it running", risky))) return;
    const consent: Record<string, unknown> = {};
    if (lost.length) {
      consent.discard_untracked = {
        Shown: [
          ...p.untracked.map((u) => ({ Path: { checkout: u.checkout, path: u.path, identity: u.identity } })),
          ...p.nested_repositories.map((u) => ({ NestedRepository: { checkout: u.checkout, path: u.path, identity: u.identity } })),
          ...p.untracked_stashes.map((st) => ({ Stash: st })),
          ...p.keep_dir_entries.map((u) => ({ KeepDirFile: { checkout: u.checkout, path: u.path, identity: u.identity } })),
        ],
      };
    }
    if (p.operations.length) consent.abort_operations = { Shown: p.operations };
    try {
      const done = await daemon.request<{ warning?: string }>("POST", `/sessions/${row.id}/suspend`, consent);
      if (done?.warning) note([`suspend: ${done.warning}`]);
    } catch (e) {
      // Consent covers only what was shown: anything new is refused, not lost.
      note([`suspend refused: ${(e as Error).message}`, "Its files changed since the preview: /mj suspend again shows them."]);
      return notify(ctx, `mj: suspend of ${row.title} refused`, "error");
    }
    lifecycles.set(row.id, { verb: "suspend", expect: "suspended", title: row.title, moved: false });
    note([`suspending ${short(row.id)} ${row.title}`]);
  }

  async function restart(ctx: ExtensionContext, ref: string): Promise<void> {
    const row = await chosen(ctx, ref, "Restart which session's agent?");
    if (!row) return;
    if (!isLive(row)) return notify(ctx, `"${row.title}" is ${phase(row)}: /mj resume starts it`, "info");
    const running = row.chat_phase === "running";
    const ok = await choose(
      ctx,
      `Restart the agent of "${row.title}"? Its harness process is started again; the session, its files and its conversation stay.` +
        (running ? "\nIts running turn is interrupted." : ""),
      "Restart it",
      "Leave it",
      running,
    );
    if (!ok) return;
    note([`restarting ${short(row.id)} ${row.title}`]);
    runMj(["restart", "--session", row.id]).then(
      (out) => note([`restart: ${out.trim() || "done"}`]),
      (e) => {
        note(["restart failed:", ...(e as Error).message.split("\n")]);
        notify(ctx, `mj: restart of ${row.title} failed`, "error");
      },
    );
  }

  /** Move to another target or profile, through `mj move` after its dry run. */
  async function move(ctx: ExtensionContext, arg: string): Promise<void> {
    const { flags, ref } = takeFlags(arg, ["target", "profile"]);
    const row = await chosen(ctx, ref, "Move which session?");
    if (!row) return;
    let target = flags.target;
    let profile = flags.profile;
    if (!target && !profile) {
      let options: LaunchOptions;
      try {
        options = await daemon.request<LaunchOptions>("GET", "/options");
      } catch (e) {
        return notify(ctx, `mj: ${(e as Error).message}`, "error");
      }
      const targets = options.targets.filter((t) => !t.runtime_missing);
      const tLabels = targets.map((t) => `${t.id} (${t.kind})${t.id === row.target_id ? " · where it is" : ""}`);
      const t = await uiSelect(ctx, `Move "${row.title}" to which target?`, tLabels);
      if (!t) return;
      target = targets[tLabels.indexOf(t)].id;
      const profiles = [row.profile_id, ...options.profiles.map((p) => p.id).filter((id) => id !== row.profile_id)];
      const pLabels = profiles.map((id) => (id === row.profile_id ? `${id} · keep it` : id));
      const pr = await uiSelect(ctx, "On which profile?", pLabels);
      if (!pr) return;
      profile = profiles[pLabels.indexOf(pr)];
    }
    if ((target ?? row.target_id) === row.target_id && (profile ?? row.profile_id) === row.profile_id) {
      return notify(ctx, `"${row.title}" is already on ${row.profile_id}@${row.target_id}`, "info");
    }
    const to = [...(target ? ["--target", target] : []), ...(profile ? ["--profile", profile] : [])];
    if (!isLive(row)) {
      // Only a running session moves; a stopped one is resumed where it is to go.
      if (row.transitioning) return notify(ctx, `"${row.title}" is ${phase(row)}; move it once that is done`, "info");
      // A failed or lost session still has its environment: the daemon repairs
      // it only where it is, with its own profile and target, and moves it after.
      if (row.lifecycle !== "suspended") {
        return note([
          `"${row.title}" is ${phase(row)}: Mjolnir repairs it where it is (${row.profile_id}@${row.target_id}) before it can move.`,
          "/mj resume it first, then /mj move it.",
        ]);
      }
      const dest = `${profile ?? row.profile_id}@${target ?? row.target_id}`;
      const ok = await choose(
        ctx,
        `"${row.title}" is ${phase(row)}, and only a running session moves. Resume it on ${dest} instead? It restores its checkpoint there.`,
        `Resume it on ${dest}`,
        "Leave it",
        false,
      );
      if (!ok) return;
      if (row.id !== attached?.id) await follow(ctx, row.id, false);
      if (attached) startResume(ctx, attached, to);
      return;
    }
    const base = ["move", "--session", row.id, ...to];
    let preview: string;
    try {
      preview = (await runMj([...base, "--dry-run"])).trim();
    } catch (e) {
      return note([`move to ${profile ?? row.profile_id}@${target ?? row.target_id} is not possible:`, ...(e as Error).message.split("\n")]);
    }
    const lossy = /would be lost/i.test(preview);
    const interrupting = row.chat_phase === "running";
    const where = `${profile ?? row.profile_id}@${target ?? row.target_id}`;
    const ok = await choose(
      ctx,
      [`Move "${row.title}" from ${row.profile_id}@${row.target_id} to ${where}?`,
        ...(interrupting ? ["Its running turn is interrupted."] : []),
        ...(preview ? preview.split("\n").slice(0, 16).map((l) => `  ${l}`) : [])].join("\n"),
      lossy ? "Move it, losing what is listed" : "Move it",
      "Leave it where it is",
      lossy || interrupting,
    );
    if (!ok) return;
    note([`moving ${short(row.id)} ${row.title} to ${where} (this can take a few minutes)`]);
    runMj([...base, "--yes", ...(lossy ? ["--discard-untracked"] : [])]).then(
      () => note([`moved ${short(row.id)} ${row.title} to ${where}`]),
      (e) => {
        note(["move failed:", ...(e as Error).message.split("\n")]);
        notify(ctx, `mj: move of ${row.title} failed`, "error");
      },
    );
  }

  async function cancel(ctx: ExtensionContext, ref: string): Promise<void> {
    const row = await chosen(ctx, ref, "Cancel which session's operation?");
    if (!row) return;
    if (!row.transitioning) return notify(ctx, `"${row.title}" is ${phase(row)}: nothing is under way`, "info");
    if (await act(ctx, "/actions", { action: "cancel", session_id: row.id })) note([`cancelling what ${short(row.id)} ${row.title} was doing`]);
  }

  /** Sessions this console asked the daemon to destroy, until their rows go. */
  const destroying = new Map<string, string>();

  /**
   * Destroy a session after the user confirms. It cannot be undone, so it is
   * never done without asking, and the question says what goes with it. The
   * daemon accepts it and works in the background; the session's row leaving
   * the feed says it is done.
   */
  async function destroy(ctx: ExtensionContext, ref: string): Promise<void> {
    const row = await chosen(ctx, ref, "Destroy which session?");
    if (!row) return;
    if (row.id === ROOT) return notify(ctx, "mj: this is the console's root session: it is not destroyed from here", "warning");
    if (!ctx.hasUI) return notify(ctx, "mj: destroy asks first, and there is no UI to ask in", "error");
    const children = [...sessions.values()].filter((r) => r.subagent_parent_id === row.id).length;
    // A menu, not confirm(): confirm's cursor starts on Yes, and one stray
    // Enter must not destroy anything. Keeping it is the first choice.
    const keep = "No, keep it";
    const answer = await uiSelect(ctx,
      `Destroy "${row.title}"? It is ${phase(row)} on ${row.target_id}. This permanently removes the session, ` +
        `its environment and its recovery copy` +
        (children ? `, and its ${children} sub-agent${children > 1 ? "s" : ""}` : "") +
        ". Work not pushed or exported is lost. It cannot be undone.",
      [keep, "Yes, destroy it"],
    );
    if (!answer || answer === keep) return;
    try {
      await daemon.request("POST", `/sessions/${row.id}/destroy`, {});
    } catch (e) {
      return notify(ctx, `mj: destroy refused: ${(e as Error).message}`, "error");
    }
    if (attached?.id === row.id) release();
    destroying.set(row.id, row.title);
    note([`destroying ${short(row.id)} ${row.title}`]);
    refresh();
  }

  /**
   * Remove an empty workspace (the map's `d` on it): Mjolnir's
   * `POST /workspaces/{id}/close`, which deletes the workspace record. The
   * map offers it only when the workspace holds no session at all; the daemon
   * refuses it anyway while one is active.
   */
  async function removeWorkspace(ctx: ExtensionContext, id: string, name: string): Promise<void> {
    if (ROOT && sessions.get(ROOT)?.workspace_id === id) return notify(ctx, `mj: ${name} holds the console's root session: it is not removed from here`, "warning");
    if (!ctx.hasUI) return notify(ctx, "mj: removing a workspace asks first, and there is no UI to ask in", "error");
    if ([...sessions.values()].some((r) => r.workspace_id === id)) {
      return notify(ctx, `mj: ${name} holds sessions again: destroy them first`, "warning");
    }
    // As for destroy: keeping it is the first choice, so a stray Enter keeps it.
    const keep = "No, keep it";
    const answer = await uiSelect(ctx, `Remove the empty workspace "${cleanName(name)}"?`, [keep, "Yes, remove it"]);
    if (!answer || answer === keep) return;
    try {
      await daemon.request("POST", `/workspaces/${encodeURIComponent(id)}/close`);
    } catch (e) {
      return notify(ctx, `mj: removing ${name} refused: ${(e as Error).message}`, "error");
    }
    workspaces.delete(id);
    note([`removed the workspace ${name}`]);
    refresh();
  }

  /** Follow one session by id; its row may not have reached the feed yet. */
  async function follow(
    ctx: ExtensionContext,
    id: string,
    offer = true,
    restored?: { committedThrough: number },
    opts?: {
      keepReturnStack?: boolean;
      navToken?: number;
      initialFlash?: { text: string; tone?: "accent" | "warning" | "error" };
    },
  ): Promise<void> {
    if (!opts?.keepReturnStack) returnStack.clear();
    if (opts?.navToken === undefined || opts.navToken !== navEpoch) navEpoch += 1;
    const token = navEpoch;
    await attachTo(ctx, id, offer, restored, Boolean(opts?.keepReturnStack), token);
    // Its own view, over pi's chat, until popped out of (it goes on in the background).
    if (THREAD_VIEW && attached?.id === id && navEpoch === token) showThread(ctx, opts?.initialFlash);
  }

  async function attachTo(
    ctx: ExtensionContext,
    id: string,
    offer: boolean,
    restored?: { committedThrough: number },
    keepReturnStack = false,
    navToken?: number,
  ): Promise<void> {
    if (!THREAD_VIEW && !restored && (await freshScreen(ctx, id, offer))) return;
    const row = sessions.get(id);
    release({ keepReturnStack, navToken });
    const a: Attached = {
      id,
      title: row?.title ?? "new session",
      entries: new Map(),
      committedThrough: restored?.committedThrough ?? 0,
      ahead: new Set(),
      afterSeq: null,
      presentationKey: null,
      wanted: 0,
      fetching: false,
      // A restored attachment's history is already in pi's chat.
      first: !restored,
      wasLive: isLive(row),
      resuming: false,
      pending: [],
      sending: false,
      notes: [],
      olderEntries: [],
      historyCursor: null,
      hasMoreHistory: true,
      loadingHistory: false,
      historyGeneration: 0,
      liveClearId: null,
      toolMeta: new Map(),
      toolMetaByPos: new Map(),
      toolAfterSeq: null,
      fetchingTools: false,
      toolMetaRevision: 0,
    };
    attached = a;
    announce();
    // (At once, not at the next reading: whose officer this is.)
    officersRead = 0;
    postsRead = 0;
    readOfficers();
    // Remembered in pi's session, so a /reload or a resumed pi attaches again.
    // (Not with the view: a reload is back in pi, the session in the background.)
    if (!THREAD_VIEW) pi.appendEntry("mj-state", { attached: id });
    if (row) settingsOf(id);
    if (!restored && !THREAD_VIEW) {
      note([`attached to ${short(id)} ${a.title}: what you type now goes to it; /mj detach to stop`]);
    }
    refresh();
    if (!row || a.wasLive || row.transitioning) {
      // A session that is starting or moving is fetched when it goes live.
      if (a.wasLive) await pump(a);
      else a.problem = `the session is ${row ? phase(row) : "being created"}; following it`;
      return refresh();
    }
    if (offer) await offerResume(ctx, a);
  }

  /**
   * A session that is not running cannot show or take anything. Rather than
   * leave the user there, offer to resume it; on no, say how to do it later.
   */
  /**
   * Why a session failed, from its full row (`launch_error`), first lines
   * only; shown in the panel so a failed session is never a mystery.
   */
  async function explainFailure(a: Attached): Promise<void> {
    try {
      const { row } = await daemon.request<{ row: { launch_error?: string } }>("GET", `/sessions/${a.id}/row`);
      const why = formatFailureSummary(row.launch_error, { maxLines: 3, dropCloningLines: true });
      if (attached === a && why) {
        a.problem = `failed while starting: ${why}`;
        refresh();
      }
    } catch {
      // the row says no more than the state does
    }
  }

  async function offerResume(ctx: ExtensionContext, a: Attached, prompt?: string): Promise<void> {
    if (a.resuming) {
      if (prompt) {
        a.pending.push({ text: prompt, commandId: randomUUID() });
        notify(ctx, "queued: it is sent once the session is running", "info");
      }
      return;
    }
    const row = sessions.get(a.id);
    if (row && (row.has_checkpoint === false || (row.has_checkpoint === undefined && row.capabilities?.resume === false))) {
      // It never got as far as a checkpoint (it failed while starting), so a
      // resume has nothing to restore: say so, and what to do instead.
      if (prompt) notify(ctx, "mj: not sent: the session is not running", "warning");
      await explainFailure(a);
      a.problem = `${a.problem ?? `it is ${phase(row)}`}. There is nothing to resume: /mj destroy removes it; /mj new again once the cause is fixed.`;
      return refresh();
    }
    const where = row ? ` on ${row.target_id}` : "";
    let yes = false;
    if (ctx.hasUI) {
      const flow = await dockOrAsideFlow("confirm", (host) => uiConfirm(ctx,
        `Resume "${a.title}"?`,
        `It is ${phase(row)}. Resuming restores its checkpoint${where}` +
          (prompt ? ", then sends what you typed." : "."),
        undefined,
        host,
      ));
      if (!flow.acquired) {
        reportDialogBusy(ctx);
        return;
      }
      yes = flow.value;
    }
    if (attached !== a) return;
    if (!yes) {
      a.problem = "the session is not running: /mj resume starts it";
      return refresh();
    }
    if (prompt) a.pending.push({ text: prompt, commandId: randomUUID() });
    startResume(ctx, a);
  }

  function startResume(ctx: ExtensionContext, a: Attached, flags: string[] = []): void {
    if (a.resuming) return;
    a.resuming = true;
    a.problem = "resuming: restoring its checkpoint (this can take a few minutes)";
    refresh();
    // Runs beside pi; the event stream says when the session is live.
    runMj(["resume", "--session", a.id, ...flags]).catch((error: Error) => {
      a.resuming = false;
      const dropped = a.pending.length;
      a.pending = [];
      const why = error.message.split("\n").pop() ?? "";
      a.problem = `resume failed: ${why}${dropped ? ` (${dropped} unsent prompt${dropped > 1 ? "s" : ""} dropped)` : ""}`;
      if (attached === a) notify(ctx, `mj: ${a.problem}`, "error");
      refresh();
    });
  }

  /** The attached session is running again: read it, and send what waited. */
  function wentLive(a: Attached): void {
    a.resuming = false;
    a.problem = undefined;
    void pump(a);
    void sendPending(a);
  }

  /**
   * Send the attached session's pending prompts, in order. The daemon alone
   * decides when a session takes a prompt: a resumed session reads live a
   * moment before it does (its conversation is still closed), and the daemon
   * answers 409 then. A refused prompt stays pending, and the next change to
   * the session's row (applyFrame) tries it again. Any other failure is final
   * for that prompt and is written into the chat.
   */
  async function sendPending(a: Attached): Promise<void> {
    if (a.sending) return;
    a.sending = true;
    try {
      while (a.pending.length && attached === a) {
        const next = a.pending[0];
        try {
          await daemon.request("POST", `/sessions/${a.id}/prompt`, { text: next.text, command_id: next.commandId });
        } catch (e) {
          if (e instanceof HttpError && e.status === 409) return;
          note([`not sent to ${a.title}: "${next.text}"`, (e as Error).message]);
        }
        a.pending.shift();
        refresh();
      }
    } finally {
      a.sending = false;
    }
  }

  /** Flags of `mj new` that /mj new passes on; everything after them is the first prompt. */
  const NEW_FLAGS = ["target", "profile", "model", "effort", "title", "workspace"];

  function parseNew(arg: string): { flags: string[]; prompt: string; workspace: boolean } {
    const flags: string[] = [];
    let rest = arg.trim();
    let workspace = false;
    for (;;) {
      const m = /^--([a-z]+)\s+("([^"]*)"|\S+)\s*/.exec(rest);
      if (!m || !NEW_FLAGS.includes(m[1])) break;
      flags.push(`--${m[1]}`, m[3] ?? m[2]);
      if (m[1] === "workspace") workspace = true;
      rest = rest.slice(m[0].length);
    }
    return { flags, prompt: rest, workspace };
  }

  function runNew(cwd: string, flags: string[], prompt: string): Promise<{ id: string; notice?: string }> {
    const instance = process.env.MJ_PI_INSTANCE;
    const args = [
      ...(instance ? ["--instance", instance] : []),
      "new", "--json", "--project-directory", cwd, ...flags, ...(prompt ? ["--", prompt] : []),
    ];
    return new Promise((resolve, reject) => {
      execFile("mj", args, { cwd }, (error, stdout, stderr) => {
        if (error) return reject(new Error((stderr || error.message).trim()));
        try {
          const r = JSON.parse(stdout) as { session_id: string; notice?: string };
          resolve({ id: r.session_id, notice: r.notice });
        } catch (e) {
          reject(new Error(`mj new: ${(e as Error).message}`));
        }
      });
    });
  }

  /**
   * Create a session on pi's folder and attach to it, in the workspace named
   * after the folder unless `--workspace` names another. it asks for the
   * target and the harness (a profile) unless flags name them.
   */
  /** What running on a target means, for the target menu. */
  function targetMeaning(kind: string, host?: string | null): string {
    if (kind === "local-bare") return "on this machine, in this folder";
    if (kind === "local-podman") return "in a Podman container here (cloned from the project's Git remote)";
    if (kind === "local-docker") return "in a Docker container here (cloned from the project's Git remote)";
    if (kind.startsWith("ssh")) return `on ${host ?? "a remote host"} (${kind})`;
    return kind;
  }

  /** Ask which target the new session runs on; the saved default comes first. */
  async function chooseTarget(ctx: ExtensionContext, folder: string): Promise<string | undefined> {
    let options: LaunchOptions;
    try {
      options = await daemon.request<LaunchOptions>("GET", "/options");
      if (options.targets.some((t) => t.availability === "unknown")) {
        // The daemon checks targets only when asked; the answer comes back
        // in the options. Show the menu after a few seconds regardless, with
        // the targets still unchecked marked as such.
        notify(ctx, "mj: checking which targets are available…", "info");
        await daemon.request("POST", "/actions", { action: "check-availability" });
        for (let i = 0; i < 20 && options.targets.some((t) => t.availability === "unknown"); i++) {
          await sleep(500);
          options = await daemon.request<LaunchOptions>("GET", "/options");
        }
      }
    } catch (e) {
      notify(ctx, `mj: ${(e as Error).message}`, "error");
      return undefined;
    }
    // This folder's last target first, else Mjolnir's saved default.
    const preferred = knownFolders().targets[folder] ?? options.default?.target_id;
    const targets = options.targets
      .filter((t) => !t.runtime_missing && t.availability !== "unavailable")
      .sort((a, b) => Number(b.id === preferred) - Number(a.id === preferred));
    if (!targets.length) {
      notify(ctx, "mj: no target is available (mj doctor says why)", "error");
      return undefined;
    }
    if (targets.length === 1) return targets[0].id;
    const labels = targets.map(
      (t) =>
        `${t.id}: ${targetMeaning(t.kind, t.host)}${t.availability === "unknown" ? " (not checked yet)" : ""}`,
    );
    const picked = await uiSelect(ctx, "Where should the session run?", labels);
    return picked ? targets[labels.indexOf(picked)].id : undefined;
  }

  /** A harness kind as people call it, for the harness menu. */
  function harnessName(kind: string): string {
    const names: Record<string, string> = {
      claude: "Claude Code",
      codex: "Codex",
      kimi: "Kimi Code",
      grok: "Grok Build",
      muse: "Muse Code",
      "open-code": "OpenCode",
      opencode: "OpenCode",
      dsh: "DSH",
      antigravity: "Antigravity",
    };
    return names[kind.toLowerCase()] ?? kind;
  }

  /**
   * Ask which harness the new session runs: one of Mjolnir's profiles (a
   * harness and an account), this folder's last one first, else Mjolnir's
   * saved default. `null`: there is nothing to ask (one profile, or the
   * daemon could not say), and `mj new` picks. `undefined`: cancelled.
   */
  async function chooseProfile(ctx: ExtensionContext, folder: string): Promise<string | null | undefined> {
    let options: LaunchOptions;
    try {
      options = await daemon.request<LaunchOptions>("GET", "/options");
    } catch {
      return null; // mj new uses the saved default, or says what it needs
    }
    const preferred = knownFolders().profiles[folder] ?? options.default?.profile_id;
    const profiles = [...options.profiles].sort((a, b) => Number(b.id === preferred) - Number(a.id === preferred));
    if (profiles.length < 2) return null;
    const width = Math.max(...profiles.map((p) => harnessName(p.harness).length));
    const labels = profiles.map((p) => {
      const name = harnessName(p.harness);
      // The profile's id only where it says more than the harness does.
      const same = p.id.replace(/[^a-z]/gi, "").toLowerCase() === p.harness.replace(/[^a-z]/gi, "").toLowerCase();
      return same ? name : `${name.padEnd(width)}   (profile ${p.id})`;
    });
    const picked = await uiSelect(ctx, "Which harness should run it?", labels);
    return picked ? profiles[labels.indexOf(picked)].id : undefined;
  }

  /** Whether a target clones the project into a container (not a bare one). */
  async function isContainerTarget(id: string): Promise<boolean> {
    try {
      const options = await daemon.request<LaunchOptions>("GET", "/options");
      const target = options.targets.find((t) => t.id === id);
      return !!target && !target.requires_project_directory;
    } catch {
      return false;
    }
  }

  /** Run `git ARGS` in `cwd`: its trimmed output, or an error with Git's message. */
  function git(cwd: string, args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      execFile("git", args, { cwd }, (error, stdout, stderr) => {
        if (error) reject(new Error((stderr || error.message).trim()));
        else resolve(stdout.trim());
      });
    });
  }

  const succeeds = (promise: Promise<unknown>) => promise.then(() => true, () => false);

  /** A remote Mjolnir can clone from: a network URL, not a path or loopback. */
  function isNetworkRemote(url: string): boolean {
    const scp = /^[^/:@]+@[^/:]+:/.test(url) || /^[A-Za-z0-9.-]+:[^/]/.test(url);
    const scheme = /^(https?|ssh|git):\/\/([^/@]*@)?([^/:]+)/.exec(url);
    if (scheme) return !/^(localhost|127\.|\[?::1\]?$)/.test(scheme[3]);
    return scp && !url.startsWith("/");
  }

  /**
   * A container session clones the project from its Git remote, so the
   * folder must be a Git repository with a commit and a network remote.
   * When it is not, say what is missing and offer to fix it (with the
   * user's Forgejo, `contrib/forgejo`), to run on this machine instead, or
   * to stop: never leave the user at Mjolnir's error.
   */
  async function readyForTarget(
    ctx: ExtensionContext,
    targetId: string,
    cwd: string,
  ): Promise<"ok" | "cancel" | { local: string }> {
    let options: LaunchOptions;
    try {
      options = await daemon.request<LaunchOptions>("GET", "/options");
    } catch {
      return "ok"; // mj new reports what it needs
    }
    const target = options.targets.find((t) => t.id === targetId);
    if (!target || target.requires_project_directory) return "ok";
    const isRepo = await succeeds(git(cwd, ["rev-parse", "--is-inside-work-tree"]));
    const hasCommit = isRepo && (await succeeds(git(cwd, ["rev-parse", "--verify", "HEAD"])));
    const origin = isRepo ? await git(cwd, ["remote", "get-url", "origin"]).catch(() => "") : "";
    if (isRepo && hasCommit && origin && isNetworkRemote(origin)) {
      // The container clones from origin: make sure it can (it does not
      // exist any more, the server is down, credentials are missing).
      const reach = await git(cwd, ["ls-remote", "origin", "HEAD"]).then(
        () => "",
        (e: Error) => e.message.split("\n").filter(Boolean).slice(-1)[0] ?? e.message,
      );
      if (!reach) return "ok";
      return remoteUnreachable(ctx, cwd, options, target.id, origin, reach);
    }

    const local = options.targets.find((t) => t.requires_project_directory && t.availability !== "unavailable");
    const forge = await succeeds(
      new Promise<void>((resolve, reject) =>
        execFile("sh", ["-c", "command -v forgejo-repo"], (error) => (error ? reject(error) : resolve())),
      ),
    );
    const missing = !isRepo
      ? "This folder is not a Git repository."
      : !hasCommit
        ? "This repository has no commits yet."
        : origin
          ? `Its origin (${origin}) is not a network remote.`
          : "This repository has no remote.";
    const why = `${target.id} runs in a container, which clones the project from its Git remote. ${missing}`;
    const PREPARE = "Prepare it: commit and publish it to your Forgejo (private)";
    const LOCAL = local ? `Run on ${local.id} instead (this folder, on this machine)` : undefined;
    const CANCEL = "Cancel";
    const canPrepare = forge && !(origin && !isNetworkRemote(origin));
    const choices = [...(canPrepare ? [PREPARE] : []), ...(LOCAL ? [LOCAL] : []), CANCEL];
    const hint = canPrepare
      ? ""
      : forge
        ? "\nFix or remove that origin to publish it."
        : "\nTo publish new projects to a Forgejo of your own, see contrib/forgejo in the Mjolnir fork.";
    const answer = await uiSelect(ctx, `${why}${hint}`, choices);
    if (answer === LOCAL && local) return { local: local.id };
    if (answer !== PREPARE) return "cancel";
    return (await prepareAndPublish(ctx, cwd, isRepo, hasCommit)) ? "ok" : "cancel";
  }

  /** Origin cannot be reached: publish it again to the user's Forgejo, run locally, or stop. */
  async function remoteUnreachable(
    ctx: ExtensionContext,
    cwd: string,
    options: LaunchOptions,
    targetId: string,
    origin: string,
    reason: string,
  ): Promise<"ok" | "cancel" | { local: string }> {
    const local = options.targets.find((t) => t.requires_project_directory && t.availability !== "unavailable");
    let forgeBase = "";
    try {
      forgeBase = readFileSync(join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "forgejo", "url"), "utf8").trim();
    } catch {
      // no Forgejo of the user's own
    }
    const onForge = forgeBase !== "" && origin.startsWith(forgeBase.replace(/\/$/, "") + "/");
    const REPUBLISH = "Publish it to your Forgejo again (the push recreates the repository)";
    const LOCAL = local ? `Run on ${local.id} instead (this folder, on this machine)` : undefined;
    const choices = [...(onForge ? [REPUBLISH] : []), ...(LOCAL ? [LOCAL] : []), "Cancel"];
    const answer = await uiSelect(ctx,
      `${targetId} clones the project from origin, which cannot be reached:\n  ${cleanLine(origin)}\n  ${cleanLine(reason)}`,
      choices,
    );
    if (answer === LOCAL && local) return { local: local.id };
    if (answer !== REPUBLISH) return "cancel";
    try {
      notify(ctx, `mj: publishing to ${origin}…`, "info");
      await git(cwd, ["push", "-u", "origin", "HEAD"]);
    } catch (e) {
      note([`could not publish to ${origin}:`, ...(e as Error).message.split("\n")]);
      return "cancel";
    }
    note([`published ${basename(cwd)} to ${origin} again (private)`]);
    return "ok";
  }

  async function prepareAndPublish(
    ctx: ExtensionContext,
    cwd: string,
    isRepo: boolean,
    hasCommit: boolean,
  ): Promise<boolean> {
    const fail = (what: string, e: unknown) => {
      note([`${what}:`, ...String((e as Error).message ?? e).split("\n")]);
      return false;
    };
    try {
      if (!isRepo) {
        // The user's own init.defaultBranch names the first branch.
        await git(cwd, ["init"]);
        // Mjolnir keeps its own working files in .mj; they are not the project.
        const exclude = join(cwd, ".git", "info", "exclude");
        mkdirSync(dirname(exclude), { recursive: true });
        appendFileSync(exclude, "\n# Mjolnir's working files\n.mj/\n");
      }
      if (!hasCommit) {
        // How agents treat the default branch goes into the project, so every
        // session's agent reads it; it appears in the first commit's list.
        if (!(await writeBranchRule(ctx, cwd))) return false;
        const status = await git(cwd, ["status", "--porcelain", "--untracked-files=all"]);
        const files = status ? status.split("\n").map((line) => line.slice(3)) : [];
        if (files.length) {
          const shown = files.slice(0, 15).map((f) => `  ${f}`);
          if (files.length > 15) shown.push(`  … and ${files.length - 15} more`);
          const COMMIT = files.length === 1 ? "Commit this file" : `Commit these ${files.length} files`;
          const answer = await uiSelect(ctx,
            ["The first commit would contain (leave out build output and secrets with a .gitignore first):", ...shown].join("\n"),
            ["Cancel (the folder stays a Git repository; nothing is committed)", COMMIT],
          );
          if (answer !== COMMIT) return false;
          await git(cwd, ["add", "-A"]);
          await git(cwd, ["commit", "-m", "Initial commit"]);
        } else {
          await git(cwd, ["commit", "--allow-empty", "-m", "Initial commit"]);
        }
      }
    } catch (e) {
      return fail("could not prepare the repository", e);
    }
    // A name for the repository: the folder's, unless taken or not valid.
    let name = basename(cwd);
    let url = "";
    for (;;) {
      try {
        url = await runTool("forgejo-repo", ["check", name]);
        break;
      } catch (e) {
        const typed = (
          await uiInput(ctx, `${cleanName((e as Error).message.replace(/^forgejo-repo: /, ""))}. Repository name:`, name)
        )?.trim();
        if (!typed) return false;
        name = typed;
      }
    }
    const description = (await uiInput(ctx, `One-line description of ${name} (optional)`, ""))?.trim();
    try {
      await git(cwd, ["remote", "add", "origin", url]);
      notify(ctx, `mj: publishing to ${url}…`, "info");
      await git(cwd, ["push", "-u", "origin", "HEAD"]);
      if (description) await runTool("forgejo-repo", ["describe", name, description]);
    } catch (e) {
      return fail(`could not publish to ${url}`, e);
    }
    note([`published ${name} to ${url} (private)${description ? `: ${description}` : ""}`]);
    return true;
  }

  type BranchRule = "branch" | "default";

  /** `branchRule` in ~/.config/pi-mj/settings.json: "branch", "default" or "ask". */
  function defaultBranchRule(): BranchRule | "ask" {
    try {
      const path = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "pi-mj", "settings.json");
      const rule = (JSON.parse(readFileSync(path, "utf8")) as { branchRule?: string }).branchRule;
      return rule === "branch" || rule === "default" ? rule : "ask";
    } catch {
      return "ask";
    }
  }

  function branchRuleText(rule: BranchRule, branch: string): string {
    return rule === "branch"
      ? [
          "## Git",
          "",
          `- The default branch is \`${branch}\`. Do not commit to it or push it: only the`,
          "  project's owner merges into it.",
          "- Do each task on a branch of its own, named for the task (for example",
          "  `fix-login-timeout`), with clear commit messages.",
          "- Push that branch to `origin` when the work is ready or when asked, and say",
          "  which branch it is.",
          "",
        ].join("\n")
      : [
          "## Git",
          "",
          `- Commit to the default branch \`${branch}\` with clear commit messages, and push`,
          "  it to `origin` when the work is ready or when asked.",
          "- Do not create other branches unless asked.",
          "",
        ].join("\n");
  }

  /**
   * Ask how agents treat the default branch (the user's default first) and
   * write it into AGENTS.md, with a CLAUDE.md that imports AGENTS.md since
   * Claude Code reads CLAUDE.md. False when the user cancels.
   */
  async function writeBranchRule(ctx: ExtensionContext, cwd: string): Promise<boolean> {
    const branch = (await git(cwd, ["symbolic-ref", "--short", "HEAD"]).catch(() => "")) || "main";
    const BRANCH = `Agents work on a branch per task and push it; you merge into ${branch}`;
    const DEFAULT = `Agents commit and push straight to ${branch}`;
    const preferred = defaultBranchRule();
    const choices = preferred === "default" ? [DEFAULT, BRANCH] : [BRANCH, DEFAULT];
    const answer = await uiSelect(ctx,
      `How should agents treat ${branch}? This is written into AGENTS.md, which every session's agent reads.`,
      [...choices, "Cancel"],
    );
    if (answer !== BRANCH && answer !== DEFAULT) return false;
    const text = branchRuleText(answer === BRANCH ? "branch" : "default", branch);
    const agents = join(cwd, "AGENTS.md");
    if (!existsSync(agents)) writeFileSync(agents, `# ${basename(cwd)}\n\n${text}`);
    else if (!/^## Git\s*$/m.test(readFileSync(agents, "utf8"))) appendFileSync(agents, `\n${text}`);
    const claude = join(cwd, "CLAUDE.md");
    if (!existsSync(claude)) writeFileSync(claude, "@AGENTS.md\n");
    else if (!readFileSync(claude, "utf8").includes("@AGENTS.md")) appendFileSync(claude, "\n@AGENTS.md\n");
    return true;
  }

  /** Run a helper on the PATH: its trimmed output, or its error message. */
  function runTool(command: string, args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      execFile(command, args, (error, stdout, stderr) => {
        if (error) reject(new Error((stderr || error.message).trim()));
        else resolve(stdout.trim());
      });
    });
  }

  /** Where pi-mj remembers which folder each workspace it created is for. */
  const foldersFile = join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "pi-mj", "folders.json");

  /**
   * Which folder each session pi-mj created is for, and each workspace's
   * home folder (the folder it is named after). A workspace can hold
   * sessions from any folder, so it gets a home folder only from its
   * namesake, never from a session merely filed in it.
   */
  interface Folders {
    sessions: Record<string, string>;
    workspaces: Record<string, string>;
    /** The target each folder's last session ran on, offered first next time. */
    targets: Record<string, string>;
    /** The profile (harness and account) each folder's last session ran on. */
    profiles: Record<string, string>;
  }

  function knownFolders(): Folders {
    try {
      const data = JSON.parse(readFileSync(foldersFile, "utf8")) as Partial<Folders> & Record<string, unknown>;
      if (data.sessions || data.workspaces || data.targets || data.profiles) {
        return {
          sessions: data.sessions ?? {},
          workspaces: data.workspaces ?? {},
          targets: data.targets ?? {},
          profiles: data.profiles ?? {},
        };
      }
      // The first format mapped workspace names to folders; keep namesakes.
      const workspaces: Record<string, string> = {};
      for (const [name, folder] of Object.entries(data)) {
        if (typeof folder === "string" && basename(folder) === name) workspaces[name] = folder;
      }
      return { sessions: {}, workspaces, targets: {}, profiles: {} };
    } catch {
      return { sessions: {}, workspaces: {}, targets: {}, profiles: {} };
    }
  }

  function rememberFolder(sessionId: string, workspace: string, folder: string, target: string, profile?: string): void {
    try {
      const known = knownFolders();
      known.sessions[sessionId] = folder;
      known.targets[folder] = target;
      if (profile) known.profiles[folder] = profile;
      if (basename(folder) === workspace) known.workspaces[workspace] = folder;
      mkdirSync(dirname(foldersFile), { recursive: true });
      writeFileSync(foldersFile, JSON.stringify(known, null, 2) + "\n");
    } catch {
      // Only a convenience for the map's next new session.
    }
  }

  /** "~/x" for a path under the home folder. */
  const tidy = (path: string) => (path.startsWith(homedir() + "/") ? `~${path.slice(homedir().length)}` : path);

  /**
   * Which project a new session from the map is for, the most specific
   * first: the selected session's folder, the selected workspace's home
   * folder, other folders its sessions use, pi's folder, or another.
   */
  async function chooseFolder(
    ctx: ExtensionContext,
    workspace: string | undefined,
    sessionId: string | undefined,
  ): Promise<{ folder: string; workspace?: string } | undefined> {
    const known = knownFolders();
    // `workspace` on a choice: the selected workspace it belongs to, which
    // then holds the new session without asking again.
    const choices: { label: string; folder?: string; workspace?: string }[] = [];
    const offer = (folder: string | undefined, why: string, belongs?: string) => {
      if (!folder || !existsSync(folder) || choices.some((c) => c.folder === folder)) return;
      choices.push({ label: `${basename(folder)}   ${tidy(folder)}   (${why})`, folder, workspace: belongs });
    };
    // A sub-agent's folder is its top-level parent's.
    let root = sessionId ? sessions.get(sessionId) : undefined;
    while (root?.subagent_parent_id && sessions.has(root.subagent_parent_id)) root = sessions.get(root.subagent_parent_id);
    if (root) offer(known.sessions[root.id], `the selected session's folder`, workspace);
    if (workspace) {
      offer(known.workspaces[workspace], `${cleanName(workspace)}'s folder`, workspace);
      for (const r of sessions.values()) {
        if (workspaces.get(r.workspace_id) === workspace) offer(known.sessions[r.id], `used in ${cleanName(workspace)}`, workspace);
      }
    }
    offer(ctx.cwd, "pi's folder");
    choices.push({ label: "Another folder…" });
    const answer = await uiSelect(ctx, "New session for which project?", choices.map((c) => c.label));
    const choice = choices.find((c) => c.label === answer);
    if (!choice) return undefined;
    if (choice.folder) return { folder: choice.folder, workspace: choice.workspace };
    const typed = (await uiInput(ctx, "Folder for the new session", tidy(ctx.cwd)))?.trim();
    if (!typed) return undefined;
    const folder = typed.startsWith("~") ? join(homedir(), typed.slice(1)) : typed.startsWith("/") ? typed : join(ctx.cwd, typed);
    if (!existsSync(folder)) {
      notify(ctx, `mj: ${folder} does not exist`, "error");
      return undefined;
    }
    return { folder };
  }

  // ---- tools for container sessions (a mise recipe) ---------------------------

  /** Tool sets offered for a project's mise.toml. */
  // Versions follow mise: "latest" is the newest stable release, "lts" the
  // newest long-term-support one, and "3" the newest 3.x.
  const TOOLSETS: { name: string; summary: string; tools: Record<string, string>; packages: string[] }[] = [
    {
      name: "Rust",
      summary: "rust stable, C toolchain, pkg-config, OpenSSL headers",
      tools: { rust: "stable" },
      packages: ["build-essential", "pkg-config", "libssl-dev"],
    },
    { name: "Go", summary: "go, latest", tools: { go: "latest" }, packages: [] },
    { name: "Python", summary: "python 3 (newest), uv", tools: { python: "3", uv: "latest" }, packages: [] },
    { name: "Node.js", summary: "node LTS", tools: { node: "lts" }, packages: [] },
    { name: "Svelte", summary: "node LTS, the sv command", tools: { node: "lts", "npm:sv": "latest" }, packages: [] },
    { name: "Deno", summary: "deno, latest", tools: { deno: "latest" }, packages: [] },
    { name: "Bun", summary: "bun, latest", tools: { bun: "latest" }, packages: [] },
    { name: "Java", summary: "java 25 (LTS), maven", tools: { java: "25", maven: "latest" }, packages: [] },
    {
      name: "Ruby",
      summary: "ruby, latest (built from source: slow first start)",
      tools: { ruby: "latest" },
      packages: ["build-essential", "libssl-dev", "libyaml-dev", "zlib1g-dev", "libffi-dev"],
    },
    { name: "Zig", summary: "zig, latest", tools: { zig: "latest" }, packages: [] },
    {
      name: "C/C++",
      summary: "C/C++ compilers, cmake, ninja, pkg-config",
      tools: {},
      packages: ["build-essential", "cmake", "ninja-build", "pkg-config"],
    },
  ];

  /** Files mise reads as a project's tool recipe (Mjolnir's project environments). */
  const RECIPE_FILES = [
    "mise.toml",
    ".mise.toml",
    ".tool-versions",
    "rust-toolchain.toml",
    "rust-toolchain",
    ".nvmrc",
    ".node-version",
    ".python-version",
  ];

  /** A checklist: Space toggles, Enter accepts, Esc skips (resolves undefined). */
  function checklist(
    ctx: ExtensionContext,
    title: string,
    items: string[],
    escape = "skip",
    signal?: AbortSignal,
    forcedHost?: ThreadDialogHost,
  ): Promise<boolean[] | undefined> {
    if (signal?.aborted) return Promise.resolve(undefined);
    const host = forcedHost;
    if (host) {
      if (host.isClosed) return Promise.resolve(undefined);
      return host.checklist(cleanMessage(title), items.map(cleanLine), escape, signal);
    }
    return ctx.ui.custom<boolean[] | undefined>((tui, theme, keybindings, done) => {
      const checked = items.map(() => false);
      let at = 0;
      let finished = false;
      const finish = (value: boolean[] | undefined): void => {
        if (finished) return;
        finished = true;
        signal?.removeEventListener("abort", onAbort);
        done(value);
      };
      const onAbort = () => finish(undefined);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) queueMicrotask(onAbort);
      return {
        invalidate() {},
        render(width: number): string[] {
          return [
            ...title.split("\n").flatMap((line) => wrapIndented(line, width, "").map((part) => theme.fg("accent", part))),
            ...items.map(
              (item, i) =>
                truncateToWidth(
                  (i === at ? theme.fg("accent", "› ") : "  ") + (checked[i] ? theme.fg("accent", "[x] ") : "[ ] ") + item,
                  width,
                ),
            ),
            truncateToWidth(theme.fg("dim", `↑↓ move · space toggle · enter accept · esc ${escape}`), width),
          ];
        },
        handleInput(data: string): void {
          if (keybindings.matches(data, "tui.select.up")) at = Math.max(0, at - 1);
          else if (keybindings.matches(data, "tui.select.down")) at = Math.min(items.length - 1, at + 1);
          else if (data === " ") checked[at] = !checked[at];
          else if (keybindings.matches(data, "tui.select.confirm")) return finish(checked);
          else if (keybindings.matches(data, "tui.select.cancel")) return finish(undefined);
          else return;
          tui.requestRender();
        },
        dispose() {
          signal?.removeEventListener("abort", onAbort);
        },
      };
    });
  }

  /**
   * `/mj plan [on|off] [ref]`: plan mode for a session (the attached one, or
   * a menu): its agent plans, and asks for approval (a plan review, answered
   * with /mj answer) before it changes anything. Without on or off, toggles.
   */
  async function planMode(ctx: ExtensionContext, arg: string): Promise<void> {
    const words = arg.trim().split(/\s+/).filter(Boolean);
    const want = words[0] === "on" ? true : words[0] === "off" ? false : undefined;
    const ref = (want === undefined ? words : words.slice(1)).join(" ");
    const row = await chosen(ctx, ref, "Plan mode for which session?");
    if (!row) return;
    const active = want ?? !row.plan_mode_active;
    try {
      await daemon.request("POST", "/actions", { action: "set-plan-mode", session_id: row.id, active });
      notify(ctx,
        `mj: ${row.title}: plan mode ${active ? "on: it plans and asks you to approve before changing anything" : "off"}`,
        "info",
      );
    } catch (e) {
      notify(ctx, `mj: plan mode was not changed: ${(e as Error).message}`, "error");
    }
  }

  /**
   * `/mj model|effort|fast [VALUE]`: one of the attached session's settings
   * (or a menu of sessions when none is attached), changed live with
   * set-config, as the web viewer's pickers do. Without VALUE, a menu of the
   * choices its agent offers, the current one marked (an on/off setting
   * toggles instead); VALUE is a choice's value or name.
   */
  async function setSetting(ctx: ExtensionContext, key: string, arg: string): Promise<void> {
    const word = key === "fast" ? "fast mode" : key;
    const row = await chosen(ctx, "", `Change which session's ${word}?`);
    if (!row) return;
    let option: ConfigOption | undefined;
    // A session just made is still starting: its agent offers its settings
    // once it runs. Wait for that (a minute at most) rather than refuse.
    const starting = (r: Row | undefined) => r?.lifecycle === "starting" || (r?.lifecycle === "live" && !!r.transitioning);
    if (starting(sessions.get(row.id))) notify(ctx, `mj: ${row.title} is starting; the ${word} menu opens when it runs`, "info");
    for (let tries = 0; ; tries++) {
      try {
        const got = await daemon.request<{ config_options?: ConfigOption[] }>("GET", `/sessions/${row.id}`);
        option = got.config_options?.find((o) => o.key === key);
      } catch (e) {
        if (!starting(sessions.get(row.id))) {
          return notify(ctx, `mj: could not read ${row.title}'s settings: ${(e as Error).message}`, "error");
        }
      }
      if (option?.choices?.length || !starting(sessions.get(row.id)) || tries >= 60) break;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    const choices = option?.choices ?? [];
    if (!option || !choices.length) {
      return notify(ctx, `mj: ${row.title}'s agent offers no ${word} setting${isLive(row) ? "" : " while it is not running"}`, "info");
    }
    let value: string | undefined;
    const wanted = arg.trim().toLowerCase();
    const onOff = choices.length === 2 && choices.every((c) => c.value === "on" || c.value === "off");
    if (wanted) {
      value = choices.find((c) => c.value.toLowerCase() === wanted || c.name.toLowerCase() === wanted)?.value;
      if (!value) {
        return notify(ctx, `mj: no ${word} "${arg.trim()}" for ${row.title}: ${choices.map((c) => c.value).join(", ")}`, "warning");
      }
    } else if (onOff) {
      value = option.current === "on" ? "off" : "on";
    } else {
      const labels = choices.map(
        (c) => `${cleanName(c.name)}${c.description ? `: ${cleanName(c.description)}` : ""}${c.value === option!.current ? "  (current)" : ""}`,
      );
      const picked = await uiSelect(ctx, `${cleanName(option.label)} for ${row.title}`, labels);
      if (picked === undefined) return;
      value = choices[labels.indexOf(picked)].value;
    }
    if (value === option.current) return notify(ctx, `mj: ${row.title}'s ${word} is ${value} already`, "info");
    try {
      await daemon.request("PATCH", `/sessions/${row.id}/config`, { key, value });
      const name = choices.find((c) => c.value === value)?.name ?? value;
      notify(ctx,
        `mj: ${row.title}: ${word} ${name}${row.chat_phase === "running" ? " (from its next turn)" : ""}`,
        "info",
      );
    } catch (e) {
      notify(ctx, `mj: the ${word} was not changed: ${(e as Error).message}`, "error");
    }
  }

  // ---- a session's work: diff and export -----------------------------------------

  interface DiffSummary {
    diff: string;
    base: string;
    tracked_files?: { path: string; insertions: number; deletions: number; binary: boolean }[];
    untracked_total?: number;
  }

  /**
   * `/mj diff [PATH]`: what the attached session (or one from a menu) has
   * changed since it started (`mj diff`): its diffstat in the chat, then a
   * menu of the changed files, each one's diff written into the chat when
   * picked, until Esc. With PATH, that file's diff at once.
   */
  async function showDiff(ctx: ExtensionContext, arg: string): Promise<void> {
    const row = await chosen(ctx, "", "Show which session's changes?");
    if (!row) return;
    const path = arg.trim();
    if (path) return writeDiff(ctx, row, [path]);
    let summary: DiffSummary;
    try {
      summary = JSON.parse(await runMj(["diff", "--session", row.id, "--json"])) as DiffSummary;
    } catch (e) {
      return notify(ctx, `mj: could not read ${row.title}'s changes: ${(e as Error).message}`, "error");
    }
    const files = summary.tracked_files ?? [];
    const untracked = summary.untracked_total ?? 0;
    const more = untracked ? `\n${untracked} untracked file${untracked === 1 ? "" : "s"} (not in a diff; the agent can show them)` : "";
    if (!files.length) {
      return notify(ctx, `mj: ${row.title} has no changes to tracked files${more ? `; ${more.trim()}` : ""}`, "info");
    }
    if (live) {
      // Mjolnir's summary lists untracked files itself.
      pi.appendEntry("mj-diff", { title: row.title, heading: `changes since ${summary.base.slice(0, 8)}`, text: summary.diff.trimEnd() });
    }
    const all = `All ${files.length} files`;
    const labels = [...(files.length > 1 ? [all] : []), ...files.map((f) => `${cleanName(f.path)}  +${f.insertions} −${f.deletions}${f.binary ? " (binary)" : ""}`)];
    for (;;) {
      const picked = await uiSelect(ctx, `${row.title}: show the diff of (Esc when done)`, labels);
      if (picked === undefined) return;
      const paths = picked === all ? files.map((f) => f.path) : [files[labels.indexOf(picked) - (files.length > 1 ? 1 : 0)].path];
      await writeDiff(ctx, row, paths);
    }
  }

  async function writeDiff(ctx: ExtensionContext, row: Row, paths: string[]): Promise<void> {
    try {
      const text = await runMj(["diff", "--session", row.id, ...paths]);
      if (!text.trim()) return notify(ctx, `mj: no changes in ${paths.join(", ")}`, "info");
      if (live) pi.appendEntry("mj-diff", { title: row.title, heading: paths.length === 1 ? paths[0] : `${paths.length} files`, text: text.trimEnd() });
    } catch (e) {
      notify(ctx, `mj: could not read the diff: ${(e as Error).message}`, "error");
    }
  }

  /**
   * `/mj export`: get the attached session's work (or one from a menu) out
   * with `mj export`: a patch or a git bundle saved to a file (in pi's
   * folder, named after the session, unless another path is typed), or its
   * work pushed as a branch to the project's remote, after asking.
   */
  async function exportWork(ctx: ExtensionContext): Promise<void> {
    const row = await chosen(ctx, "", "Export which session's work?");
    if (!row) return;
    const kinds = [
      "Patch: a file of its changes, for git apply",
      "Branch: push its work to the project's remote as a branch",
      "Bundle: a git bundle of its commits",
    ];
    const picked = await uiSelect(ctx, `Export ${row.title}'s work as`, kinds);
    if (picked === undefined) return;
    const kind = (["patch", "branch", "bundle"] as const)[kinds.indexOf(picked)];
    const slug = row.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || short(row.id);
    if (kind === "branch") {
      const typed = (await uiInput(ctx, `Branch name (Enter: mj/${slug})`, `mj/${slug}`))?.trim();
      if (typed === undefined) return;
      const branch = typed || `mj/${slug}`;
      if (!(await choose(ctx, `Push ${row.title}'s work to its project's remote as ${branch}?`, "Push it", "Not now", true))) return;
      try {
        const out = await runMj(["export", "--session", row.id, "--kind", "branch", "--branch", branch]);
        note([`exported ${row.title} as branch ${branch}`, ...out.trim().split("\n").filter(Boolean)]);
      } catch (e) {
        notify(ctx, `mj: the branch was not pushed: ${(e as Error).message}`, "error");
      }
      return;
    }
    const fallback = join(ctx.cwd, `${slug}.${kind}`);
    const typed = (await uiInput(ctx, `Save the ${kind} to (Enter: ${fallback})`, fallback))?.trim();
    if (typed === undefined) return;
    const target = !typed
      ? fallback
      : typed.startsWith("~/")
        ? join(homedir(), typed.slice(2))
        : isAbsolute(typed)
          ? typed
          : join(ctx.cwd, typed);
    if (existsSync(target) && !(await choose(ctx, `${target} exists. Replace it?`, "Replace it", "Keep it", true))) return;
    try {
      const got = JSON.parse(await runMj(["export", "--session", row.id, "--kind", kind, "--out", target, "--json"])) as { path?: string; bytes?: number };
      note([`exported ${row.title}'s work as a ${kind}: ${got.path ?? target} (${got.bytes ?? "?"} bytes)`]);
    } catch (e) {
      notify(ctx, `mj: the ${kind} was not written: ${(e as Error).message}`, "error");
    }
  }

  // ---- structured questions ----------------------------------------------------

  interface AnswerOptions {
    holder?: string;
    targetRequestId?: string;
    auto?: boolean;
  }

  /**
   * Answer a session's open question form (an elicitation: the agent's
   * AskUserQuestion, a permission request) with pi's dialogs, field by field,
   * and send it through the API's elicitations route. Esc declines it. A
   * question asked in a reply's text has no form: the
   * answer to it is a prompt.
   */
  async function answer(ctx: ExtensionContext, ref: string, opts: AnswerOptions = {}): Promise<void> {
    if (answering) {
      if (!opts.auto) {
        if (threadDialogHost && !threadDialogHost.isClosed) threadDialogHost.flash(BUSY_DIALOG_MSG, "warning");
        else notify(ctx, "mj: a question form is already open", "info");
      }
      return;
    }
    if (dockFlowHold.isHeld) {
      if (!opts.auto) reportDialogBusy(ctx);
      return;
    }
    answering = true;
    refresh();
    try {
      await answerNow(ctx, ref, opts);
    } finally {
      answering = false;
      refresh();
    }
  }

  const elicitationClient: ElicitationClient = {
    list: async (sessionId, signal) =>
      (await daemon.request<ElicitationRequest[]>("GET", `/sessions/${sessionId}/elicitations`, undefined, signal)) ?? [],
    respond: async (sessionId, requestId, response) => {
      await daemon.request("POST", `/sessions/${sessionId}/elicitations/${encodeURIComponent(requestId)}`, response);
    },
  };

  async function answerNow(ctx: ExtensionContext, ref: string, opts: AnswerOptions = {}): Promise<void> {
    const row = await chosen(ctx, ref, "Answer which session's question?");
    if (!row) return;
    const pendingInRow = pendingFormsInRow(row);
    let holder = opts.holder ?? pendingInRow[0]?.holder ?? row.notification_card?.holder ?? row.id;
    let requests: ElicitationRequest[];
    try {
      requests = (await daemon.request<ElicitationRequest[]>("GET", `/sessions/${holder}/elicitations`)) ?? [];
      if (!requests.length && holder !== row.id && pendingInRow.some((f) => f.holder === row.id)) {
        holder = row.id;
        requests = (await daemon.request<ElicitationRequest[]>("GET", `/sessions/${holder}/elicitations`)) ?? [];
      }
    } catch (e) {
      if (opts.auto && opts.targetRequestId) {
        autoAsk.markRetryAfter(opts.targetRequestId, Date.now() + 2_000);
      }
      const msg = `mj: could not read ${row.title}'s question: ${(e as Error).message}`;
      if (THREAD_VIEW && attached?.id === row.id) note([msg]);
      return notify(ctx, msg, "error");
    }
    if (!requests.length) {
      if (opts.auto) {
        if (opts.targetRequestId) autoAsk.markRetryAfter(opts.targetRequestId, Date.now() + 1_500);
        return;
      }
      return notify(ctx,
        effectiveAttention(row) === "needs_input"
          ? `mj: ${row.title} asks in its last reply, not in a form: attach and type your answer (/mj dismiss clears it)`
          : `mj: ${row.title} has no open question`,
        "info",
      );
    }
    if (!live || !ctx.hasUI) return;
    // Decide where (or whether) to show the form right now, after GET /elicitations
    // resolved, rather than at answer() entry:
    // - Auto-opened forms never clobber an open dialog (Decision Card, /copy pick),
    //   never open behind the F1 map or over F2/F3/face, and never open after detach.
    //   Leaving the request unmarked in autoAsk lets onReadyToAsk / mount retry it.
    // - User-requested forms (/mj answer, ? in map) never open invisibly behind the
    //   map or a hidden handover screen.
    if (opts.auto) {
      if (
        mapRedraw ||
        overlayGate.isAside ||
        overlayGate.isHidden ||
        dockFlowHold.isHeld ||
        attached?.id !== row.id ||
        (THREAD_VIEW && !activeThreadDialogHost())
      ) {
        return;
      }
    } else if (mapRedraw || overlayGate.isHidden) {
      return;
    }
    const flow = await dockOrAsideFlow("form", async (targetHost) => {
      for (let i = 0; i < requests.length; i++) {
        const request = requests[i];
        if (targetHost?.isClosed) return;
        if (opts.auto && (!live || mapRedraw || (targetHost && overlayGate.isHidden) || attached?.id !== row.id)) return;
        if (i > 0) {
          try {
            if (!(await isElicitationStillOpen(elicitationClient.list, holder, request.id))) {
              autoAsk.markAsked(request.id);
              notify(ctx, `mj: ${row.title}'s question was answered elsewhere`, "info");
              continue;
            }
          } catch (e) {
            const msg = `mj: could not check ${row.title}'s question: ${(e as Error).message}`;
            if (THREAD_VIEW && attached?.id === row.id) note([msg]);
            return notify(ctx, msg, "error");
          }
          if (targetHost?.isClosed) return;
        }
        autoAsk.markAsked(request.id);
        try {
          // Esc in any of its dialogs (undefined) declines the form, as its
          // "Decline to answer" choice does; the turn then goes on. If the
          // request is resolved elsewhere while open, the dialog closes itself
          // and nothing is sent. If the thread view closes locally mid-form,
          // nothing is sent and autoAsk unmarks the request so it is offered again.
          const outcome = await runGuardedElicitation({
            client: elicitationClient,
            sessionId: holder,
            requestId: request.id,
            getRow: () => sessions.get(holder),
            isFeedLive: () => link === "live",
            onWatch: (watch) => {
              activeFormWatch = watch;
            },
            fill: (signal) => fillForm(ctx, row.title, request, row.id, signal, targetHost),
          });
          if (outcome.kind === "interrupted") {
            autoAsk.unmarkAsked(request.id);
            return;
          }
          if (outcome.kind === "answered_elsewhere") {
            notify(ctx, `mj: ${row.title}'s question was answered elsewhere`, "info");
          } else if (outcome.kind === "already_resolved") {
            notify(ctx, `mj: ${row.title}'s question was already resolved`, "info");
          } else {
            notify(ctx, `mj: ${outcome.kind === "declined" ? "declined" : "answered"} ${row.title}'s question`, "info");
          }
        } catch (e) {
          const msg = `mj: the answer was not taken: ${(e as Error).message}`;
          targetHost?.flash(msg, "error");
          if (THREAD_VIEW && attached?.id === row.id) note([msg]);
          return notify(ctx, msg, "error");
        }
      }
    });
    if (!flow.acquired && !opts.auto) {
      reportDialogBusy(ctx);
    }
  }

  /** Long form messages already written into the chat, by request id. */
  const formsWritten = new Set<string>();

  /**
   * One dialog per question. A select's companion text field (the first text
   * field naming it, as mj-core decides) is offered as "Type your own
   * answer…", or after picking the option it details. Only answered fields
   * are sent, as the web viewer does. Undefined: Esc, decline it; "closed":
   * aborted because the request closed elsewhere; "interrupted": the docked
   * thread view closed locally so nothing should be sent.
   */
  async function fillForm(
    ctx: ExtensionContext,
    title: string,
    request: ElicitationRequest,
    sessionId?: string,
    signal?: AbortSignal,
    formHost?: ThreadDialogHost,
  ): Promise<Record<string, string | number | boolean | string[]> | "decline" | "closed" | "interrupted" | undefined> {
    const content: Record<string, string | number | boolean | string[]> = {};
    const fields = request.fields ?? [];
    const companions = new Map<string, ElicitationField>();
    for (const f of fields) {
      if (f.kind === "text" && f.custom_answer_for && !companions.has(f.custom_answer_for) && fields.some((p) => p.id === f.custom_answer_for)) {
        companions.set(f.custom_answer_for, f);
      }
    }
    const companionIds = new Set([...companions.values()].map((f) => f.id));
    const safeSessionTitle = sanitizeTerminalLine(title);
    const reqTitle = request.title ? sanitizeTerminalLine(request.title) : undefined;
    const reqMessage = sanitizeTerminalText(request.message ?? "", { preserveNewlines: true });
    const reqDescription = request.description ? sanitizeTerminalText(request.description, { preserveNewlines: true }) : undefined;
    // A long message (a plan to review) does not fit in a dialog's title, and
    // would push its choices off the screen: it goes into the chat, rendered,
    // and the dialogs point to it. A plan review's plan is there already, as
    // the session's "Proposed plan".
    const long = reqMessage.split("\n").length > 4 || reqMessage.length > 300;
    // Mjolnir records the plan of every plan review as the session's
    // "Proposed plan", which the attached session's chat shows; it can come a
    // moment after the review, so it is not waited for here.
    const planShown = /^Review the agent's plan/.test(reqMessage) && sessionId !== undefined && attached?.id === sessionId;
    const baseContext: FormContextBlock[] = [];
    if (long && !planShown) {
      if (formHost) {
        baseContext.push({ heading: reqTitle || "A question", text: reqMessage });
      } else if (!formsWritten.has(request.id)) {
        formsWritten.add(request.id);
        if (live) pi.appendEntry("mj-form", { title: safeSessionTitle, heading: reqTitle || "A question", text: reqMessage });
      }
    }
    const head = long
      ? [`${safeSessionTitle} asks: ${reqTitle || "a question"} (${planShown ? "the proposed plan is above" : "read it above"})`, reqDescription]
          .filter(Boolean)
          .join("\n")
      : [`${safeSessionTitle} asks:`, reqTitle, reqMessage, reqDescription].filter(Boolean).join("\n");
    const OWN = "Type your own answer…";
    const SKIP = "(leave it unanswered)";
    const DECLINE = "Decline to answer";
    const text = async (f: ElicitationField, optional: boolean): Promise<string | undefined> => {
      activeFormWatch?.sync();
      if (signal?.aborted || formHost?.isClosed) return undefined;
      const fTitle = sanitizeTerminalLine(f.title);
      const fDesc = f.description ? sanitizeTerminalLine(f.description) : "";
      const got = await uiInput(ctx,
        `${fTitle}${fDesc ? `: ${fDesc}` : ""}${optional ? " (Enter to skip)" : ""}`,
        "",
        { signal },
        formHost,
      );
      return got?.trim();
    };
    // Which question of how many, when there are several; whether one may
    // be left unanswered shows as the "(leave it unanswered)" choice.
    const asked = fields.filter((f) => !companionIds.has(f.id));
    try {
      for (const f of fields) {
        activeFormWatch?.sync();
        if (signal?.aborted) return "closed";
        if (formHost?.isClosed) return "interrupted";
        if (companionIds.has(f.id)) continue;
        const count = asked.length > 1 ? `${asked.indexOf(f) + 1} of ${asked.length}: ` : "";
        const companion = companions.get(f.id);
        const detail = companion?.custom_answer_option != null && companion.custom_answer_option !== ALONGSIDE_OPTION;
        const fTitle = sanitizeTerminalLine(f.title);
        const fDesc = f.description ? sanitizeTerminalText(f.description, { preserveNewlines: true }) : "";
        const opts = f.options ?? [];
        const labels = buildOptionLabels(opts, [OWN, SKIP, DECLINE]);
        const previews = formatOptionPreviews(opts);
        const fieldContext = [...baseContext];
        let previewHint = "";
        if (previews) {
          if (previews.inline) {
            previewHint = `\n\n${previews.text}`;
          } else {
            if (formHost) {
              fieldContext.push({ heading: `${fTitle || "Options"} — option previews`, text: previews.text });
            } else {
              const previewKey = `${request.id}:${f.id}:previews`;
              if (!formsWritten.has(previewKey)) {
                formsWritten.add(previewKey);
                if (live) pi.appendEntry("mj-form", { title: safeSessionTitle, heading: `${fTitle || "Options"} — option previews`, text: previews.text });
              }
            }
            previewHint = " (see option previews above)";
          }
        }
        formHost?.setFormContext(fieldContext);
        const question = `${head}\n\n${count}${fTitle}${fDesc ? `: ${fDesc}` : ""}${previewHint}`;
        if (f.kind === "single_select" || f.kind === "boolean") {
          const choices = f.kind === "boolean" ? ["Yes", "No"] : labels;
          const extra = [...(companion && !detail ? [OWN] : []), ...(f.required ? [] : [SKIP]), DECLINE];
          const picked = await uiSelect(ctx, question, [...choices, ...extra], { signal }, formHost);
          if (signal?.aborted) return "closed";
          if (formHost?.isClosed) return "interrupted";
          if (picked === undefined) return undefined;
          if (picked === DECLINE) return "decline";
          if (picked === SKIP) continue;
          if (picked === OWN) {
            const own = await text(companion!, false);
            if (signal?.aborted) return "closed";
            if (formHost?.isClosed) return "interrupted";
            if (own === undefined) return undefined;
            if (own) content[companion!.id] = own;
            continue;
          }
          if (f.kind === "boolean") {
            content[f.id] = picked === "Yes";
            continue;
          }
          const idx = labels.indexOf(picked);
          if (idx < 0) return undefined;
          const option = opts[idx];
          content[f.id] = option.value;
          if (companion && detail && companion.custom_answer_option === option.value) {
            const more = await text(companion, true);
            if (signal?.aborted) return "closed";
            if (formHost?.isClosed) return "interrupted";
            if (more === undefined) return undefined;
            if (more) content[companion.id] = more;
          }
        } else if (f.kind === "multi_select") {
          const checked = await checklist(ctx, question, labels, "decline to answer", signal, formHost);
          if (signal?.aborted) return "closed";
          if (formHost?.isClosed) return "interrupted";
          if (checked === undefined) return undefined;
          const values = opts.filter((_, i) => checked[i]).map((o) => o.value);
          if (values.length) content[f.id] = values;
          if (companion && !detail) {
            const own = await text(companion, true);
            if (signal?.aborted) return "closed";
            if (formHost?.isClosed) return "interrupted";
            if (own === undefined) return undefined;
            if (own) content[companion.id] = own;
          }
        } else if (f.kind === "integer" || f.kind === "number") {
          for (;;) {
            if (signal?.aborted) return "closed";
            if (formHost?.isClosed) return "interrupted";
            const raw = await uiInput(ctx, question, f.required ? "" : "Enter to skip", { signal }, formHost);
            if (signal?.aborted) return "closed";
            if (formHost?.isClosed) return "interrupted";
            if (raw === undefined) return undefined;
            if (!raw.trim() && !f.required) break;
            const n = Number(raw.trim());
            const bad =
              !Number.isFinite(n) || (f.kind === "integer" && !Number.isInteger(n)) ||
              (f.minimum !== undefined && n < f.minimum) || (f.maximum !== undefined && n > f.maximum);
            if (!bad) {
              content[f.id] = n;
              break;
            }
            const warnMsg =
              `mj: ${fTitle} takes ${f.kind === "integer" ? "a whole number" : "a number"}` +
              `${f.minimum !== undefined ? ` from ${f.minimum}` : ""}${f.maximum !== undefined ? ` to ${f.maximum}` : ""}`;
            formHost?.flash(warnMsg, "warning");
            notify(ctx, warnMsg, "warning");
          }
        } else {
          const got = await uiInput(ctx, question, f.required ? "" : "Enter to skip", { signal }, formHost);
          if (signal?.aborted) return "closed";
          if (formHost?.isClosed) return "interrupted";
          if (got === undefined) return undefined;
          if (got.trim()) content[f.id] = got.trim();
        }
      }
      if (signal?.aborted) return "closed";
      if (formHost?.isClosed) return "interrupted";
      return content;
    } finally {
      formHost?.setFormContext([]);
    }
  }

  function recipeText(chosen: (typeof TOOLSETS)[number][]): string {
    const tools: Record<string, string> = {};
    const packages = new Set<string>();
    for (const set of chosen) {
      Object.assign(tools, set.tools);
      for (const p of set.packages) packages.add(p);
    }
    const lines = ["# Tools for this project's Mjolnir container sessions (and anyone using mise)."];
    if (Object.keys(tools).length) {
      lines.push(
        "[tools]",
        ...Object.entries(tools).map(([k, v]) => `${/^[a-z0-9_-]+$/.test(k) ? k : JSON.stringify(k)} = "${v}"`),
      );
    }
    if (packages.size) {
      if (lines.length > 1) lines.push("");
      lines.push("[bootstrap.packages]", ...[...packages].map((p) => `"apt:${p}" = "latest"`));
    }
    return lines.join("\n") + "\n";
  }

  /**
   * A container session installs the tools its project's mise recipe names.
   * When the project has none, offer to write one, then commit it alone and
   * push it, since the container clones from the remote. Skipping is fine.
   */
  async function offerTools(ctx: ExtensionContext, folder: string): Promise<boolean> {
    if (RECIPE_FILES.some((file) => existsSync(join(folder, file)))) return true;
    const picked = await checklist(
      ctx,
      `Tools for container sessions of ${basename(folder)} (written to mise.toml; Esc for none):`,
      TOOLSETS.map((t) => `${t.name.padEnd(8)} ${t.summary}`),
    );
    const chosen = TOOLSETS.filter((_, i) => picked?.[i]);
    if (!chosen.length) return true;
    const text = recipeText(chosen);
    const branch = (await git(folder, ["symbolic-ref", "--short", "HEAD"]).catch(() => "")) || "HEAD";
    const COMMIT = `Commit mise.toml and push it to origin ${branch}`;
    const answer = await uiSelect(ctx,
      ["mise.toml:", ...text.trimEnd().split("\n").map((l) => `  ${l}`)].join("\n"),
      [COMMIT, "Write it but do not commit (sessions get it once it is pushed)", "Cancel"],
    );
    if (answer === "Cancel" || !answer) return false;
    writeFileSync(join(folder, "mise.toml"), text);
    if (answer !== COMMIT) {
      note(["wrote mise.toml; commit and push it for container sessions to use it"]);
      return true;
    }
    try {
      await git(folder, ["add", "mise.toml"]);
      await git(folder, ["commit", "-m", "Add mise.toml: tools for container sessions", "--", "mise.toml"]);
      notify(ctx, `mj: pushing mise.toml to origin ${branch}…`, "info");
      await git(folder, ["push", "origin", "HEAD"]);
    } catch (e) {
      note(["could not commit and push mise.toml:", ...(e as Error).message.split("\n")]);
      return false;
    }
    note([`added mise.toml (${chosen.map((t) => t.name).join(", ")}) and pushed it to origin ${branch}`]);
    return true;
  }

  async function create(ctx: ExtensionContext, arg: string, folder = ctx.cwd, inWorkspace?: string): Promise<void> {
    const parsed = parseNew(arg);
    const { flags, prompt } = parsed;
    let workspace = parsed.workspace;
    if (inWorkspace !== undefined && !workspace) {
      flags.push("--workspace", inWorkspace);
      workspace = true;
    }
    if (!flags.includes("--target")) {
      const target = await chooseTarget(ctx, folder);
      if (!target) return;
      flags.push("--target", target);
    }
    const ready = await readyForTarget(ctx, flags[flags.indexOf("--target") + 1], folder);
    if (ready === "cancel") return;
    if (typeof ready === "object") flags[flags.indexOf("--target") + 1] = ready.local;
    else if (await isContainerTarget(flags[flags.indexOf("--target") + 1])) {
      if (!(await offerTools(ctx, folder))) return;
    }
    // `--model` has Mjolnir pick the profile (and `mj new` refuses both).
    if (!flags.includes("--profile") && !flags.includes("--model")) {
      const profile = await chooseProfile(ctx, folder);
      if (profile === undefined) return;
      if (profile) flags.push("--profile", profile);
    }
    if (!workspace) {
      // Ask which workspace, the folder's own first: named after the folder,
      // created the first time, reused after (`mj workspaces create` selects
      // an existing one).
      const own = folder.split("/").filter(Boolean).pop() ?? "home";
      const existing = [...workspaces.values()];
      // Shown cleaned; what is chosen is the real name.
      const others = existing.filter((w) => w !== own).sort();
      const otherLabels = others.map(cleanName);
      const NEW = "New workspace…";
      const ownLabel = `${cleanName(own)}   (this folder's${existing.includes(own) ? "" : ", new"})`;
      const answer = await uiSelect(ctx, "Which workspace?", [ownLabel, ...otherLabels, NEW]);
      if (!answer) return;
      let name = answer === ownLabel ? own : (others[otherLabels.indexOf(answer)] ?? answer);
      if (answer === NEW) {
        const typed = (await uiInput(ctx, `New workspace name (empty: ${own})`, own))?.trim();
        if (typed === undefined) return;
        name = typed || own;
      }
      try {
        await runMj(["workspaces", "create", name]);
      } catch (e) {
        return note([`could not create workspace ${name}:`, ...(e as Error).message.split("\n")]);
      }
      flags.push("--workspace", name);
    }
    notify(ctx, "mj: creating a session…", "info");
    let made: { id: string; notice?: string };
    try {
      made = await runNew(folder, flags, prompt);
    } catch (e) {
      return note(["mj new failed:", ...(e as Error).message.split("\n")]);
    }
    rememberFolder(
      made.id,
      flags[flags.indexOf("--workspace") + 1],
      folder,
      flags[flags.indexOf("--target") + 1],
      flags.includes("--profile") ? flags[flags.indexOf("--profile") + 1] : undefined,
    );
    if (made.notice) note([made.notice]);
    await follow(ctx, made.id, false);
  }

  /** POSTs to a daemon route; a failure is shown, and the answer is whether it was taken. */
  async function act(ctx: ExtensionContext, path: string, body?: Record<string, unknown>): Promise<boolean> {
    try {
      await daemon.request("POST", path, body);
      return true;
    } catch (e) {
      notify(ctx, `mj: ${(e as Error).message}`, "error");
      return false;
    }
  }

  async function say(ctx: ExtensionContext, text: string, target: Attached | undefined = attached): Promise<void> {
    if (!target) return notify(ctx, "attach to a session first: /mj attach", "warning");
    const targetId = target.id;
    const row = sessions.get(targetId);
    if (!isLive(row) && !row?.transitioning) return offerResume(ctx, target, text);
    if (!isLive(row)) {
      target.pending.push({ text, commandId: randomUUID() });
      return notify(ctx, "queued: it is sent once the session is running", "info");
    }
    const sent = await act(ctx, `/sessions/${targetId}/prompt`, { text, command_id: randomUUID() });
    // During a turn the daemon queues it; say so, and what the turn waits for.
    if (sent && row?.chat_phase === "running") {
      notify(ctx,
        `queued "${text.length > 60 ? `${text.slice(0, 57)}…` : text}": sent when its turn ends` +
          (row.notification_card?.form ? ", and the turn waits for its form: /mj answer to answer it" : ""),
        "info",
      );
    }
  }

  const SUBCOMMANDS = ["map", "ls", "answer", "attention", "unhide", "plan", "model", "effort", "fast", "diff", "export", "dismiss", "dismiss-all", "new", "attach", "detach", "say", "stop", "resume", "suspend", "restart", "move", "cancel", "destroy", "reload"];
  const TAKES_REF = ["answer", "plan", "dismiss", "attach", "resume", "suspend", "restart", "move", "cancel", "destroy"];

  async function resumeSession(ctx: ExtensionContext, arg: string): Promise<void> {
    const { flags, ref } = takeFlags(arg, ["target", "profile"]);
    const row = ref || !attached ? await pick(ctx, ref, "Resume which session?") : sessions.get(attached.id);
    if (!row) return;
    if (isLive(row)) return notify(ctx, `"${row.title}" is already running`, "info");
    if (row.id !== attached?.id) await follow(ctx, row.id, false);
    if (!attached) return;
    return startResume(ctx, attached, Object.entries(flags).flatMap(([k, v]) => [`--${k}`, v]));
  }

  // ---- an attached session's own view -------------------------------------------

  /**
   * Attaching shows the session in a view of its own, full screen over pi's
   * chat, with an input line of its own: pi's chat stays pi's own agent's
   * thread, and its agent works on underneath. Esc pops out (the session
   * goes on in the background, as it always does); F1 is the map.
   */
  interface ThreadDialogHost {
    readonly isClosed: boolean;
    readonly isBusy: boolean;
    canDock(): boolean;
    select(title: string, options: string[], signal?: AbortSignal): Promise<string | undefined>;
    checklist(title: string, items: string[], escapeLabel?: string, signal?: AbortSignal): Promise<boolean[] | undefined>;
    input(title: string, placeholder?: string, signal?: AbortSignal): Promise<string | undefined>;
    confirm(title: string, message: string, signal?: AbortSignal): Promise<boolean>;
    setFormContext(blocks: FormContextBlock[]): void;
    flash(text: string, tone?: "accent" | "warning" | "error"): void;
  }

  const THREAD_VIEW = true;
  const BUSY_DIALOG_MSG = "answer the open question first";
  let threadRedraw: (() => void) | undefined;
  let threadClose: (() => void) | undefined;
  let threadDialogHost: ThreadDialogHost | undefined;
  const overlayGate = createThreadOverlayGate({
    onRestore: () => threadRedraw?.(),
    onReadyToAsk: () => {
      if (live && !dockFlowHold.isHeld) askAttachedForm();
    },
  });
  const dockFlowHold = createDockFlowHold({
    onRelease: () => {
      if (live) threadRedraw?.();
      queueMicrotask(() => {
        if (live && !dockFlowHold.isHeld && !overlayGate.isAside) askAttachedForm();
      });
    },
  });

  function reportDialogBusy(ctx: ExtensionContext, flashCb?: AttentionFlash): void {
    if (flashCb) flashCb(BUSY_DIALOG_MSG, "warning");
    else if (threadDialogHost && !threadDialogHost.isClosed) threadDialogHost.flash(BUSY_DIALOG_MSG, "warning");
    else notify(ctx, `mj: ${BUSY_DIALOG_MSG}`, "info");
  }

  function activeThreadDialogHost(): ThreadDialogHost | undefined {
    return threadDialogHost && !threadDialogHost.isClosed && !overlayGate.isHidden ? threadDialogHost : undefined;
  }

  function scopeThreadDialogHost(host: ThreadDialogHost, lease: DockFlowLease): ThreadDialogHost {
    const owned = (): boolean => dockFlowHold.isOwner(lease) && !host.isClosed;
    return {
      get isClosed() {
        return host.isClosed;
      },
      get isBusy() {
        return host.isBusy;
      },
      canDock: () => host.canDock(),
      select: (title, options, signal) => (owned() ? host.select(title, options, signal) : Promise.resolve(undefined)),
      checklist: (title, items, escapeLabel, signal) =>
        owned() ? host.checklist(title, items, escapeLabel, signal) : Promise.resolve(undefined),
      input: (title, placeholder, signal) => (owned() ? host.input(title, placeholder, signal) : Promise.resolve(undefined)),
      confirm: (title, message, signal) => (owned() ? host.confirm(title, message, signal) : Promise.resolve(false)),
      setFormContext: (blocks) => {
        if (owned()) host.setFormContext(blocks);
      },
      flash: (text, tone) => {
        if (!host.isClosed) host.flash(text, tone);
      },
    };
  }

  /** An external full-screen screen over the view (F2–F5/face): hides the view while open and re-checks pending questions on close. */
  function aside<T>(fn: () => Promise<T>): Promise<T> {
    return overlayGate.aside(fn);
  }

  /**
   * Acquire the single dock flow hold and run one complete dialog flow either
   * docked inside the mounted thread (when `canDock()` holds) or via pi's
   * native dialogs (`overlayGate.aside` hiding the overlay). Refuses at once
   * if another flow already holds the dock — never queues or interleaves.
   */
  function dockOrAsideFlow<T>(
    owner: string,
    fn: (host: ThreadDialogHost | undefined) => Promise<T>,
  ): Promise<{ acquired: true; value: T } | { acquired: false; holder: string }> {
    return dockFlowHold.run(owner, async (lease) => {
      const host = activeThreadDialogHost();
      if (host && host.canDock()) {
        const scoped = scopeThreadDialogHost(host, lease);
        try {
          return await overlayGate.aside(() => fn(scoped), { hideOverlay: false });
        } finally {
          if (dockFlowHold.isOwner(lease) && !host.isClosed) {
            host.setFormContext([]);
          }
        }
      }
      return await overlayGate.aside(() => fn(undefined));
    });
  }

  /** Run a shell line in the attached session: its block shows in the conversation. */
  async function shellInSession(a: Attached, command: string): Promise<void> {
    if (!isLive(sessions.get(a.id))) return note([`not run: ${a.title} is not running (resume it first)`]);
    try {
      await daemon.request("POST", "/actions", { action: "run-shell", session_id: a.id, command_id: randomUUID(), command });
    } catch (e) {
      note([`! ${command}`, `not run: ${(e as Error).message}`]);
    }
  }

  /** Load one older page of stored transcript history from `GET /sessions/{id}/history`. */
  async function loadOlderHistory(a: Attached, oldestLiveId: number | null): Promise<void> {
    if (a.loadingHistory || !a.hasMoreHistory) return;
    const before = a.historyCursor ?? (oldestLiveId !== null ? { position: oldestLiveId, stable_id: "" } : null);
    if (!before) {
      a.hasMoreHistory = false;
      return;
    }
    const gen = a.historyGeneration;
    a.loadingHistory = true;
    a.historyError = undefined;
    threadRedraw?.();
    try {
      const qs = `?before_position=${before.position}&before_id=${encodeURIComponent(before.stable_id)}`;
      const page = await daemon.request<HistoryPage>("GET", `/sessions/${a.id}/history${qs}`, undefined, feed?.signal);
      if (attached !== a || a.historyGeneration !== gen) return;
      const merged = mergeHistoryPage(a.olderEntries, page.items ?? [], oldestLiveId);
      a.olderEntries = merged.olderEntries;
      a.historyCursor = page.before ?? null;
      a.hasMoreHistory = !merged.hitClear && page.before !== null;
      let minMissingToolPos: number | null = null;
      for (const oldItem of merged.olderEntries) {
        if (oldItem.role === "tool" && !a.toolMetaByPos.has(oldItem.id)) {
          if (minMissingToolPos === null || oldItem.id < minMissingToolPos) minMissingToolPos = oldItem.id;
        }
      }
      if (minMissingToolPos !== null) {
        let oldestHeldPos: number | undefined;
        for (const pos of a.toolMetaByPos.keys()) {
          if (oldestHeldPos === undefined || pos < oldestHeldPos) oldestHeldPos = pos;
        }
        void syncToolMeta(a, minMissingToolPos, oldestHeldPos);
      }
    } catch (e) {
      if (attached !== a || a.historyGeneration !== gen) return;
      if (e instanceof HttpError && e.status === 404) {
        a.hasMoreHistory = false;
      } else {
        a.historyError = (e as Error).message;
      }
    } finally {
      if (a.historyGeneration === gen) a.loadingHistory = false;
      threadRedraw?.();
    }
  }

  type ThreadExit =
    | { kind: "back" }
    | { kind: "detach" }
    | { kind: "map" }
    | { kind: "gone" }
    | { kind: "subagent"; id: string; name: string };

  function showThread(
    ctx: ExtensionContext,
    initialFlash?: { text: string; tone?: "accent" | "warning" | "error" },
  ): void {
    const a = attached;
    if (!ctx.hasUI || !a || threadClose) return;
    let closed = false;
    let handle: ThreadOverlayHandle | undefined;
    const options = {
      overlay: true,
      overlayOptions: { anchor: "center", width: "100%", maxHeight: "100%" },
      onHandle: (h: ThreadOverlayHandle) => {
        if (closed) return;
        handle = h;
        overlayGate.mount(h);
      },
    };
    const done = ctx.ui.custom<ThreadExit>((tui, theme, keybindings, finish) => {
      const editorTheme: EditorTheme = {
        borderColor: (t: string) => theme.fg("accent", t),
        selectList: {
          selectedPrefix: (t: string) => theme.fg("accent", t),
          selectedText: (t: string) => theme.fg("accent", t),
          description: (t: string) => theme.fg("muted", t),
          scrollInfo: (t: string) => theme.fg("dim", t),
          noMatch: (t: string) => theme.fg("warning", t),
        },
      };
      const editor = new Editor(tui, editorTheme);
      /** Lines scrolled up from the newest. */
      let scroll = 0;
      let lastMaxScroll = 0;
      let editorStartRow = 0;
      let editorHeight = 0;
      let lastAllLength = 0;
      let lastHasClearMark = false;
      let lastOldestLiveId: number | null = null;
      const historyWindow = new HistoryWindow(ATTACH_HISTORY);
      let renderCacheWidth = 0;
      let renderCacheOfficer: string | undefined;
      const renderedEntries = new Map<number, { seq: number; lines: string[] }>();
      let selectedToolKey: string | null = null;
      let openTool: ToolCallRef | null = null;
      let detailScroll = 0;
      let detailMaxScroll = 0;
      let detailCloseHit: { screenY: number; startX: number; endX: number } | null = null;
      let visibleToolHits: ScreenToolHit[] = [];
      let visibleAttentionHits: AttentionHit[] = [];
      let visibleSubagentHits: SubagentHit[] = [];
      let allThreadTools: ToolCallRef[] = [];
      let toolPlacements: BodyToolPlacement[] = [];
      let lastBodyLength = 0;
      let lastRoom = 1;
      let lastOpenPlainText = "";
      let flash: { text: string; tone: "accent" | "warning" | "error" } | undefined;
      let flashTimer: ReturnType<typeof setTimeout> | undefined;
      let subagentExpiryTimer: ReturnType<typeof setTimeout> | undefined;
      let cachedAboardKey = "";
      let cachedAboard: AboardSubagentsResult = { shown: [], overflow: 0, total: 0 };
      let cachedExpiryAt: number | null = null;
      let expiryGeneration = 0;
      const headerClock = createHeaderClock({
        now: () => Date.now(),
        hasActiveTurn: () => {
          if (currentTurnStartedAtMs(sessions.get(a.id)) !== null) return true;
          for (const sub of cachedAboard.shown) {
            if (currentTurnStartedAtMs(sessions.get(sub.id)) !== null) return true;
          }
          return false;
        },
        clockSignature: (now) => {
          const own = workTimes.snapshot(a.id, sessions.get(a.id), now);
          const parts = [`${own.turnText}/${own.totalText}`];
          for (const sub of cachedAboard.shown) {
            const s = workTimes.snapshot(sub.id, sessions.get(sub.id), now);
            parts.push(`${sub.id}:${s.turnText}/${s.totalText}`);
          }
          return parts.join("|");
        },
        onTick: () => {
          if (!closed) tui.requestRender();
        },
      });
      const showFlash = (text: string, tone: "accent" | "warning" | "error" = "accent"): void => {
        if (closed) return;
        flash = { text: cleanLine(text), tone };
        if (flashTimer) clearTimeout(flashTimer);
        flashTimer = setTimeout(() => {
          flashTimer = undefined;
          if (!closed) {
            flash = undefined;
            tui.requestRender();
          }
        }, 4000);
        flashTimer.unref?.();
        tui.requestRender();
      };
      if (initialFlash) {
        flash = { text: cleanLine(initialFlash.text), tone: initialFlash.tone ?? "warning" };
        flashTimer = setTimeout(() => {
          flashTimer = undefined;
          if (!closed) {
            flash = undefined;
            tui.requestRender();
          }
        }, 4000);
        flashTimer.unref?.();
      }
      type ActiveDockedDialog = {
        desiredRows(width: number): number;
        render(
          width: number,
          maxRows: number,
        ): {
          lines: string[];
          help: string;
          itemHits?: DialogItemHit[];
          confirmHits?: ConfirmChoiceHit[];
          scrollable?: boolean;
        };
        handleInput(data: string): void;
        handleClick?(dialogRow: number, x: number): boolean;
        handleWheel?(deltaUp: number): boolean;
        setFocused?(focused: boolean): void;
        cancel(): void;
      };
      let activeDialog: ActiveDockedDialog | undefined;
      let formContextBlocks: FormContextBlock[] = [];
      let dialogStartRow = 0;
      let dialogHeight = 0;
      let dialogItemHits: DialogItemHit[] = [];
      let dialogConfirmHits: ConfirmChoiceHit[] = [];
      let dialogScrollable = false;
      let dialogTooSmall = false;
      let lastTopRows = 2;
      const currentRows = (): number =>
        typeof tui?.terminal?.rows === "number" ? tui.terminal.rows : process.stdout.rows || 40;
      const isDialogTooSmallNow = (): boolean => !canDockDialog(currentRows(), lastTopRows);
      const wrapDialogLine = (text: string, width: number): string[] => wrapTextWithAnsi(text, Math.max(1, width));

      const mountDialog = <T>(
        signal: AbortSignal | undefined,
        defaultAbortValue: T,
        factory: (finish: (value: T) => void) => Omit<ActiveDockedDialog, "cancel">,
      ): Promise<T> => {
        if (closed || signal?.aborted || activeDialog) return Promise.resolve(defaultAbortValue);
        if (openTool) closeToolDetail();
        if (flash?.tone === "accent") {
          if (flashTimer) {
            clearTimeout(flashTimer);
            flashTimer = undefined;
          }
          flash = undefined;
        }
        return new Promise<T>((resolve) => {
          let settled = false;
          let dlg: ActiveDockedDialog | undefined;
          const finish = (value: T): void => {
            if (settled) return;
            settled = true;
            signal?.removeEventListener("abort", onAbort);
            if (dlg && activeDialog === dlg) {
              activeDialog.setFocused?.(false);
              activeDialog = undefined;
              if (!closed) {
                (editor as unknown as { focused: boolean }).focused = component.focused;
              }
            }
            if (!closed) tui.requestRender();
            resolve(value);
          };
          const onAbort = () => finish(defaultAbortValue);
          signal?.addEventListener("abort", onAbort, { once: true });
          const body = factory(finish);
          dlg = {
            ...body,
            cancel: () => finish(defaultAbortValue),
          };
          activeDialog = dlg;
          (editor as unknown as { focused: boolean }).focused = false;
          dlg.setFocused?.(component.focused);
          if (signal?.aborted) queueMicrotask(onAbort);
          tui.requestRender();
        });
      };

      const dialogHost: ThreadDialogHost = {
        get isClosed() {
          return closed;
        },
        get isBusy() {
          return activeDialog !== undefined || dockFlowHold.isHeld;
        },
        canDock() {
          return canDockDialog(currentRows(), 2);
        },
        select(title, options, signal) {
          return mountDialog<string | undefined>(signal, undefined, (finish) => {
            const model = new SelectDialogModel(title, options);
            return {
              desiredRows: (width) => model.desiredRows(width, wrapDialogLine),
              render: (width, maxRows) =>
                model.render({ width, maxRows, theme, wrap: wrapDialogLine, truncate: truncateToWidth }),
              handleInput(data) {
                if (keybindings.matches(data, "tui.select.up") || matchesKey(data, "up")) {
                  model.move(-1, true);
                } else if (keybindings.matches(data, "tui.select.down") || matchesKey(data, "down")) {
                  model.move(1, true);
                } else if (matchesKey(data, "home")) {
                  model.moveTo(0);
                } else if (matchesKey(data, "end")) {
                  model.moveTo(model.options.length - 1);
                } else if (keybindings.matches(data, "tui.select.confirm") || matchesKey(data, "enter")) {
                  finish(model.currentOption());
                } else if (
                  keybindings.matches(data, "tui.select.cancel") ||
                  matchesKey(data, "escape") ||
                  matchesKey(data, "ctrl+c")
                ) {
                  finish(undefined);
                }
              },
              handleClick(dialogRow) {
                const hit = dialogItemHits.find((h) => h.dialogRow === dialogRow);
                if (!hit) return false;
                model.moveTo(hit.index);
                finish(model.currentOption());
                return true;
              },
              handleWheel(deltaUp) {
                return model.move(deltaUp > 0 ? -1 : 1, false);
              },
            };
          });
        },
        checklist(title, items, escapeLabel = "skip", signal) {
          return mountDialog<boolean[] | undefined>(signal, undefined, (finish) => {
            const model = new ChecklistDialogModel(title, items, escapeLabel);
            return {
              desiredRows: (width) => model.desiredRows(width, wrapDialogLine),
              render: (width, maxRows) =>
                model.render({ width, maxRows, theme, wrap: wrapDialogLine, truncate: truncateToWidth }),
              handleInput(data) {
                if (keybindings.matches(data, "tui.select.up") || matchesKey(data, "up")) {
                  model.move(-1);
                } else if (keybindings.matches(data, "tui.select.down") || matchesKey(data, "down")) {
                  model.move(1);
                } else if (data === " ") {
                  model.toggle();
                } else if (keybindings.matches(data, "tui.select.confirm") || matchesKey(data, "enter")) {
                  finish([...model.checked]);
                } else if (
                  keybindings.matches(data, "tui.select.cancel") ||
                  matchesKey(data, "escape") ||
                  matchesKey(data, "ctrl+c")
                ) {
                  finish(undefined);
                }
              },
              handleClick(dialogRow) {
                const hit = dialogItemHits.find((h) => h.dialogRow === dialogRow);
                if (!hit) return false;
                model.toggle(hit.index);
                return true;
              },
              handleWheel(deltaUp) {
                return model.move(deltaUp > 0 ? -1 : 1);
              },
            };
          });
        },
        input(title, placeholder, signal) {
          return mountDialog<string | undefined>(signal, undefined, (finish) => {
            const inputField = new Input();
            inputField.onSubmit = (val) => finish(val);
            inputField.onEscape = () => finish(undefined);
            return {
              desiredRows: (width) =>
                layoutInputDialog({
                  title,
                  placeholder,
                  width,
                  maxRows: 100,
                  theme,
                  wrap: wrapDialogLine,
                  truncate: truncateToWidth,
                }).titleLines.length + 1,
              render: (width, maxRows) => {
                const laid = layoutInputDialog({
                  title,
                  placeholder,
                  width,
                  maxRows,
                  theme,
                  wrap: wrapDialogLine,
                  truncate: truncateToWidth,
                });
                const inputLines = inputField.render(Math.max(1, width - 2)).map((line) => ` ${line}`);
                return {
                  lines: [...laid.titleLines, ...inputLines].slice(0, maxRows),
                  help: laid.help,
                };
              },
              handleInput(data) {
                if (matchesKey(data, "ctrl+c")) {
                  finish(undefined);
                  return;
                }
                inputField.handleInput(data);
              },
              setFocused(focused) {
                (inputField as unknown as { focused: boolean }).focused = focused;
              },
            };
          });
        },
        confirm(title, message, signal) {
          return mountDialog<boolean>(signal, false, (finish) => {
            const model = new ConfirmDialogModel(title, message, true);
            return {
              desiredRows: (width) => model.desiredRows(width, wrapDialogLine),
              render: (width, maxRows) => {
                const rendered = model.render({ width, maxRows, theme, wrap: wrapDialogLine, truncate: truncateToWidth });
                return {
                  lines: rendered.lines,
                  help: rendered.help,
                  confirmHits: rendered.choiceHits,
                };
              },
              handleInput(data) {
                if (
                  matchesKey(data, "left") ||
                  matchesKey(data, "right") ||
                  matchesKey(data, "up") ||
                  matchesKey(data, "down") ||
                  matchesKey(data, "tab")
                ) {
                  model.toggle();
                } else if (data === "y" || data === "Y") {
                  finish(true);
                } else if (data === "n" || data === "N") {
                  finish(false);
                } else if (keybindings.matches(data, "tui.select.confirm") || matchesKey(data, "enter")) {
                  finish(model.selected);
                } else if (
                  keybindings.matches(data, "tui.select.cancel") ||
                  matchesKey(data, "escape") ||
                  matchesKey(data, "ctrl+c")
                ) {
                  finish(false);
                }
              },
              handleClick(dialogRow, x) {
                const hit = dialogConfirmHits.find((h) => h.dialogRow === dialogRow && x >= h.startX && x < h.endX);
                if (!hit) return false;
                finish(hit.value);
                return true;
              },
            };
          });
        },
        setFormContext(blocks) {
          formContextBlocks = blocks.slice();
          if (formContextBlocks.length > 0) scroll = 0;
          if (!closed) tui.requestRender();
        },
        flash(text, tone = "accent") {
          showFlash(text, tone);
        },
      };

      const end = (how: ThreadExit) => {
        if (closed) return;
        closed = true;
        headerClock.stop();
        toolDetails.clear(a.id);
        if (flashTimer) clearTimeout(flashTimer);
        flashTimer = undefined;
        if (subagentExpiryTimer) clearTimeout(subagentExpiryTimer);
        subagentExpiryTimer = undefined;
        if (threadDialogHost === dialogHost) threadDialogHost = undefined;
        formContextBlocks = [];
        activeDialog?.cancel();
        threadRedraw = undefined;
        threadClose = undefined;
        overlayGate.unmount(handle);
        handle = undefined;
        finish(how);
      };
      threadDialogHost = dialogHost;
      threadRedraw = () => tui.requestRender();
      threadClose = () => end({ kind: "gone" });
      // The console's own session (MJ_PI_ROOT): there is no pi to go back to.
      const atHome = Boolean(ROOT && a.id === ROOT);
      if (atHome) returnStack.clear();
      const quit = (): void => {
        end({ kind: "gone" });
        ctx.shutdown();
      };
      const onScrollPastTop = (): TopScrollAction => {
        if (historyWindow.revealMore(lastAllLength, ATTACH_HISTORY)) return "expanded";
        if (!lastHasClearMark && a.hasMoreHistory && !a.loadingHistory && lastOldestLiveId !== null) {
          void loadOlderHistory(a, lastOldestLiveId);
          return "loading";
        }
        return "none";
      };
      const stepScroll = (deltaUp: number): boolean => {
        const res = applyScrollDelta(scroll, deltaUp, lastMaxScroll, onScrollPastTop);
        scroll = res.scroll;
        return res.changed;
      };
      const openToolCall = (tool: ToolCallRef): void => {
        selectedToolKey = tool.key;
        openTool = tool;
        detailScroll = 0;
        detailMaxScroll = 0;
        if (tool.stableId) {
          void toolDetails.load(a.id, tool.stableId, { isRunning: isToolRunning(tool.status) });
        }
        tui.requestRender();
      };
      const closeToolDetail = (): void => {
        openTool = null;
        detailCloseHit = null;
        detailScroll = 0;
        detailMaxScroll = 0;
        tui.requestRender();
      };
      const selectAndScrollTool = (direction: "next" | "prev"): boolean => {
        if (!allThreadTools.length) return false;
        let preferred: string | null = null;
        if (selectedToolKey === null) {
          if (visibleToolHits.length > 0) {
            preferred =
              direction === "prev"
                ? visibleToolHits[visibleToolHits.length - 1].tool.key
                : visibleToolHits[0].tool.key;
          } else {
            preferred = allThreadTools[allThreadTools.length - 1].key;
          }
        }
        const next = cycleToolSelection(allThreadTools, selectedToolKey, direction, preferred);
        if (!next) return false;
        selectedToolKey = next.key;
        const place = toolPlacements.find((p) => p.tool.key === next.key);
        if (place) {
          scroll = scrollForBodyLine(place.bodyLine, lastBodyLength, lastRoom, scroll);
        }
        return true;
      };
      const copyOpenedTool = async (): Promise<void> => {
        if (!openTool || !lastOpenPlainText) return;
        const res = await copyToClipboard(lastOpenPlainText);
        showFlash(formatCopyNotice(openTool.summary, res), !res.ok ? "error" : res.multiplexer ? "warning" : "accent");
      };
      const runCopy = async (raw: string): Promise<void> => {
        const req = parseCopyCommand(raw);
        if (!req || req.kind === "usage") {
          showFlash("usage: /copy [N | all | pick] — copy last reply, Nth from last, whole thread, or pick", "warning");
          return;
        }
        const officerTitle = officerOf(a.id)?.title;
        const { all } = buildVisibleConversation(a.entries.values(), a.olderEntries, Number.MAX_SAFE_INTEGER);
        if (req.kind === "pick") {
          const choices = buildCopyPickChoices(all, officerTitle);
          if (!choices.length) {
            showFlash("nothing in this conversation to copy yet", "warning");
            return;
          }
          const labels = choices.map((c) => cleanLine(c.label));
          const flow = await dockOrAsideFlow("copy-pick", (host) => uiSelect(ctx, "Copy which entry?", labels, undefined, host));
          if (!flow.acquired) {
            reportDialogBusy(ctx, showFlash);
            return;
          }
          const chosenLabel = flow.value;
          if (!chosenLabel) return;
          const picked = choices[labels.indexOf(chosenLabel)];
          if (!picked) return;
          const who = entrySpeakerLabel(picked.entry.role, picked.entry.label, officerTitle);
          const res = await copyToClipboard(entryPlainText(picked.entry));
          showFlash(formatCopyNotice(who, res), !res.ok ? "error" : res.multiplexer ? "warning" : "accent");
          return;
        }
        const target = selectCopyTarget(all, req, officerTitle);
        if ("error" in target) {
          showFlash(target.error, "warning");
          return;
        }
        const res = await copyToClipboard(target.text);
        showFlash(formatCopyNotice(target.description, res), !res.ok ? "error" : res.multiplexer ? "warning" : "accent");
      };
      // Something of agent-face's in this pi (its `/face`, the helm's F2/F4/F5,
      // an officer's F3, or `/memory`), asked for from the view: handed to it on
      // `event`, hiding the view only if a listener opens UI or takes it.
      const handOver = (
        event: string,
        args: string,
        what: string,
        onDone?: () => void,
        fallbackToSession?: string,
      ): void => {
        const targetSession = a;
        const targetSessionId = a.id;
        void dispatchHandOver({
          event,
          args,
          what,
          ctx,
          emit: (ev, ask) => pi.events.emit(ev, ask),
          aside,
          isLive: () => live,
          isSameView: () => !closed && attached === a && targetSession.id === targetSessionId,
          isViewOpen: () => !closed,
          onDone,
          fallbackToSession,
          sendFallback: (text) => {
            if (!live || closed || attached !== a || targetSession.id !== targetSessionId) return;
            void say(ctx, text, targetSession);
          },
          restoreFallbackToEditor: (text) => {
            if (!live || closed) return;
            const current = editor.getText();
            editor.setText(current ? `${text}\n${current}` : text);
            tui.requestRender();
          },
          onFallbackDropped: (message) => {
            if (!live) return;
            notify(ctx, message, "warning");
            if (!attached) note([message]);
          },
          onNote: (message, inView) => {
            if (!live) return;
            if (inView && !closed && attached === a && THREAD_VIEW) {
              const lines = [cleanLine(message)];
              targetSession.notes.push(lines);
              if (targetSession.notes.length > 20) targetSession.notes.shift();
              tui.requestRender();
              return;
            }
            notify(ctx, message, "warning");
            if (!attached) note([message]);
          },
        });
      };
      const refreshPostsNow = (): void => {
        postsRead = 0;
        readLocalPosts(true);
      };
      editor.onSubmit = (value: string) => {
        const text = value.trim();
        editor.setText("");
        if (!text) {
          tui.requestRender();
          return;
        }
        if (attached !== a) return end({ kind: "gone" });
        // /copy preserves the current scroll position so reading older replies is uninterrupted.
        if (parseCopyCommand(text)) {
          tui.requestRender();
          return void runCopy(text);
        }
        scroll = 0;
        tui.requestRender();
        if (atHome && ["/quit", "/exit"].includes(text)) return quit();
        if (["/detach", "/mj detach"].includes(text)) {
          if (atHome) return void note(["this is the console's own session: /quit (or Ctrl+D) ends the console, and it goes on"]);
          return end({ kind: "detach" });
        }
        if (["/back", "/exit"].includes(text)) {
          if (atHome) return void note(["this is the console's own session: /quit (or Ctrl+D) ends the console, and it goes on"]);
          return end({ kind: "back" });
        }
        // pi's own /reload, not the session's: the view closed first, then
        // pi reloads as its /reload does (through `/mj reload`, since only a
        // command's context can reload pi). A console comes back home after.
        if (text === "/reload" || text === "/mj reload") {
          end({ kind: "gone" });
          return void pi.sendUserMessage("/mj reload", { expandPromptTemplates: true });
        }
        // /new, /reset and /clear mean what they mean at pi's prompt: a fresh
        // context for this session (Mjolnir knows only /clear). It is cleared
        // in place: the view stays up and starts again at Mjolnir's "Context
        // cleared" mark (sinceClear), so no new pi session is needed.
        if (["/new", "/reset", "/clear"].includes(text)) return void say(ctx, "/clear", a);
        if (text === "/answer" || text === "/mj answer") return void answer(ctx, a.id);
        if (text === "/dismiss" || text === "/mj dismiss") return void dismissTopAttentionItem(ctx, showFlash);
        if (text === "/dismiss-all" || text === "/mj dismiss-all") return void dismissAllAttentionItems(ctx, showFlash);
        if (text === "/attention" || text.startsWith("/attention ")) return void showHiddenAttention(ctx, text.slice(10).trim(), showFlash);
        if (text === "/mj attention" || text.startsWith("/mj attention ")) return void showHiddenAttention(ctx, text.slice(13).trim(), showFlash);
        if (text === "/unhide" || text === "/mj unhide") return void showHiddenAttention(ctx, "show", showFlash);
        if (text === "/map" || text === "/mj") return end({ kind: "map" });
        // Escape for handed-over commands (`//backlog` -> `/backlog`, etc.,
        // keeping arguments); any other `//...` text goes to the session verbatim.
        const escapedHandover = unescapeHandoverCommand(value);
        if (escapedHandover !== null) return void say(ctx, escapedHandover, a);
        // Never swallow a multi-line prompt into a hand-over.
        if (!value.includes("\n") && !value.includes("\r")) {
          // `/face ...` is agent-face's own command in this pi (face mode, and
          // `/face settings`, which is then this session's officer's): handed
          // to it on `ship:face`, with the view hidden while it has a screen up.
          const faceArgs = matchSlashCommandArgs(value, "/face");
          if (faceArgs !== null) return handOver("ship:face", faceArgs, "/face");
          // Single-line no-arg helm overlays: rooms (F2), officer post (F3),
          // Forgejo backlog (F4), Memory Core (`/memory`), and sound (F5).
          // Typed `/backlog` and `/memory` fall through to the session's agent
          // when no helm listener answers (helm absent or older helm).
          if (text === "/rooms") return handOver("ship:rooms", "", "/rooms");
          if (text === "/post") return handOver("ship:post", "", "/post", refreshPostsNow);
          if (text === "/backlog") return handOver("ship:backlog", "", "/backlog", undefined, value);
          if (text === "/memory") return handOver("ship:memcore", "", "/memory", undefined, value);
          if (text === "/sound") return handOver("ship:sound", "", "/sound");
        }
        if (text.startsWith("!")) return void shellInSession(a, text.replace(/^!+/, "").trim());
        // Anything else, slash commands too (/compact, /clear...), is for the session.
        void say(ctx, value, a);
      };
      const component = {
        _focused: false,
        get focused() {
          return this._focused;
        },
        set focused(v: boolean) {
          this._focused = v;
          if (activeDialog) {
            (editor as unknown as { focused: boolean }).focused = false;
            activeDialog.setFocused?.(v);
          } else {
            (editor as unknown as { focused: boolean }).focused = v;
          }
        },
        invalidate() {
          renderedEntries.clear();
          editor.invalidate?.();
        },
        render(width: number): string[] {
          const rows = typeof tui?.terminal?.rows === "number" ? tui.terminal.rows : process.stdout.rows || 40;
          if (openTool) {
            const openStableId = openTool.stableId;
            if (openStableId) {
              const latestMeta = a.toolMeta.get(openStableId);
              if (latestMeta) {
                const wasRunning = isToolRunning(openTool.status);
                const nowRunning = isToolRunning(latestMeta.status);
                openTool = {
                  ...openTool,
                  summary: latestMeta.summary,
                  status: latestMeta.status,
                  endedAtMs: nowRunning ? undefined : (openTool.endedAtMs ?? latestMeta.lastChangedAtMs),
                  outputLineCount: latestMeta.outputLineCount,
                  outputIsError: latestMeta.outputIsError,
                };
                if (wasRunning && !nowRunning) {
                  void toolDetails.load(a.id, openStableId, { isRunning: false, force: true });
                }
              }
            }
            const state = openStableId ? toolDetails.peek(a.id, openStableId) : { loading: false };
            const formatted = formatToolDetail({
              sessionId: a.id,
              tool: openTool,
              detail: state.detail,
              loading: state.loading,
              error: state.error,
            });
            lastOpenPlainText = formatted.plainText;
            const posIdx = allThreadTools.findIndex((t) => t.key === openTool!.key);
            const overlay = renderToolDetailOverlay(formatted, {
              width,
              rows,
              scroll: detailScroll,
              theme,
              measure: visibleWidth,
              truncate: truncateToWidth,
              flash,
              toolPosition: posIdx >= 0 ? { index: posIdx, total: allThreadTools.length } : undefined,
            });
            detailScroll = overlay.clampedScroll;
            detailMaxScroll = overlay.maxScroll;
            detailCloseHit = overlay.closeHit;
            visibleAttentionHits = [];
            visibleSubagentHits = [];
            editorStartRow = rows;
            editorHeight = 0;
            return overlay.lines;
          }
          const row = sessions.get(a.id);
          const officer = officerOf(a.id);
          const input = activeDialog ? [] : editor.render(width);
          const attentionState = currentAttentionState();
          const attentionItems = attentionState.visible;
          const hasAttentionItems = !activeDialog && (attentionItems.length > 0 || attentionState.hidden.length > 0);
          // Leave room for the header, rules, attention strip, input/dialog, help, and conversation.
          const maxSubRows = activeDialog
            ? computeThreadSubagentBudgetForDialog({ rows, maxSubagentCap: MAX_ABOARD_SUBAGENT_ROWS })
            : computeThreadSubagentBudget({
                rows,
                inputRows: input.length,
                hasAttentionItems,
                maxSubagentCap: MAX_ABOARD_SUBAGENT_ROWS,
              });
          const now = Date.now();
          const aboardKey = `${feedRevision}:${officersRevision}:${maxSubRows}:${expiryGeneration}`;
          if (aboardKey !== cachedAboardKey) {
            cachedAboardKey = aboardKey;
            const kids = childrenByParent.get(a.id) ?? [];
            cachedAboard =
              maxSubRows > 0
                ? aboardSubagents(kids, a.id, { now, stamps, officers, shipAboard: shipAboardSet, maxRows: maxSubRows })
                : { shown: [], overflow: 0, total: 0 };
            void workTimes.ensureSeeded(a.id, row, now);
            for (const sub of cachedAboard.shown) {
              void workTimes.ensureSeeded(sub.id, sessions.get(sub.id), now);
            }
            const expiryMs = nextSubagentExpiryMs(kids, a.id, { now, stamps, shipAboard: shipAboardSet });
            const nextExpiryAt = expiryMs === null ? null : now + expiryMs;
            if (nextExpiryAt === null) {
              if (subagentExpiryTimer) {
                clearTimeout(subagentExpiryTimer);
                subagentExpiryTimer = undefined;
              }
              cachedExpiryAt = null;
            } else if (cachedExpiryAt === null || Math.abs(nextExpiryAt - cachedExpiryAt) > 100) {
              if (subagentExpiryTimer) clearTimeout(subagentExpiryTimer);
              cachedExpiryAt = nextExpiryAt;
              if (!closed) {
                subagentExpiryTimer = setTimeout(() => {
                  subagentExpiryTimer = undefined;
                  cachedExpiryAt = null;
                  expiryGeneration += 1;
                  if (!closed) tui.requestRender();
                }, expiryMs!);
                subagentExpiryTimer.unref?.();
              }
            }
          }
          headerClock.sync();
          const ownSnap = workTimes.snapshot(a.id, row, now);
          const ownModel = settingsOf(a.id)?.get("model");
          const aboardWithTimes: AboardSubagentsResult =
            cachedAboard.shown.length > 0
              ? {
                  ...cachedAboard,
                  shown: cachedAboard.shown.map((sub) => {
                    const subRow = sessions.get(sub.id);
                    const s = workTimes.snapshot(sub.id, subRow, now);
                    const subModel = settingsOf(sub.id)?.get("model");
                    return { ...sub, turn: s.turnText, total: s.totalText, tokens: s.tokensText, model: subModel };
                  }),
                }
              : cachedAboard;
          const renderedHeader = renderThreadHeaderWithHits({
            sessionId: a.id,
            sessionTitle: a.title,
            phase: phase(row),
            model: ownModel,
            targetId: row?.target_id,
            officer,
            workTime: { turn: ownSnap.turnText, total: ownSnap.totalText, tokens: ownSnap.tokensText },
            aboard: aboardWithTimes,
            width,
            clickable: !activeDialog && !overlayGate.isHidden && !dockFlowHold.isHeld,
            theme,
            truncate: truncateToWidth,
            measure: visibleWidth,
          });
          const headerLines = renderedHeader.lines;
          const rule = theme.fg("dim", "─".repeat(width));
          // The conversation, from its last context clear (with any earlier pages loaded on demand).
          const body: string[] = [];
          const bodyToolHits: { bodyLine: number; startX: number; endX: number; tool: ToolCallRef }[] = [];
          allThreadTools = [];
          toolPlacements = [];
          const conv = buildVisibleConversation(a.entries.values(), a.olderEntries, historyWindow.visibleCount);
          const oldestVisibleId = conv.all.length ? conv.all[0].id : null;
          const limit = historyWindow.sync(conv.all.length, conv.clearMarkId, oldestVisibleId);
          const hiddenLocal = Math.max(0, conv.all.length - limit);
          const visible = hiddenLocal > 0 ? conv.all.slice(-limit) : conv.all;
          lastAllLength = conv.all.length;
          lastHasClearMark = conv.hasClearMark;
          lastOldestLiveId = conv.oldestLiveId;
          const banner = earlierEntriesBanner({
            title: a.title,
            hiddenLocal,
            loadingHistory: a.loadingHistory,
            historyError: a.historyError === undefined ? undefined : cleanLine(a.historyError),
            confirmedMoreHistory: !conv.hasClearMark && a.hasMoreHistory && a.historyCursor !== null,
          });
          if (banner) {
            body.push(...wrapIndented(banner, width, "").map((p) => theme.fg("dim", p)), "");
          }
          if (width !== renderCacheWidth || officer?.title !== renderCacheOfficer) {
            renderedEntries.clear();
            renderCacheWidth = width;
            renderCacheOfficer = officer?.title;
          }
          for (let i = 0; i < visible.length; i++) {
            const entry = visible[i];
            if (entry.role === "tool") {
              // Coalesce consecutive tool entries onto compact, individually clickable chip rows.
              const chips: ToolCallRef[] = [];
              let j = i;
              while (j < visible.length && visible[j].role === "tool") {
                const nextId = j + 1 < visible.length ? visible[j + 1].id : null;
                chips.push(...resolveEntryTools(visible[j], nextId, a.toolMeta, a.toolMetaByPos));
                j += 1;
              }
              const blockStart = body.length;
              const rendered = renderToolRow(chips, {
                width,
                selectedKey: selectedToolKey,
                theme,
                measure: visibleWidth,
                truncate: truncateToWidth,
              });
              body.push(...rendered.lines, "");
              for (const hit of rendered.hits) {
                const bodyLine = blockStart + hit.lineOffset;
                bodyToolHits.push({ bodyLine, startX: hit.startX, endX: hit.endX, tool: hit.tool });
                allThreadTools.push(hit.tool);
                toolPlacements.push({ bodyLine, tool: hit.tool });
              }
              i = j - 1;
              continue;
            }
            const cached = renderedEntries.get(entry.id);
            let lines: string[];
            if (cached && cached.seq === entry.updated_seq) {
              lines = cached.lines;
            } else {
              lines = entryLines(entry, theme, width, undefined, false, officer?.title);
              renderedEntries.set(entry.id, { seq: entry.updated_seq, lines });
            }
            body.push(...lines, "");
          }
          if (selectedToolKey !== null && !allThreadTools.some((t) => t.key === selectedToolKey)) {
            selectedToolKey = null;
          }
          if (renderedEntries.size > visible.length + 100) {
            const keep = new Set(visible.map((e) => e.id));
            for (const id of renderedEntries.keys()) if (!keep.has(id)) renderedEntries.delete(id);
          }
          if (!conv.all.length) body.push(theme.fg("dim", a.problem ? "" : "… reading its conversation"));
          const topRows = headerLines.length + 1;
          const maxAttentionRows = computeThreadAttentionMaxRows({
            rows,
            topRows,
            inputRows: input.length,
            hasAttentionItems,
            maxAttentionCap: MAX_ATTENTION_ROWS,
          });
          const strip = renderAttentionStrip(attentionItems, {
            width,
            maxRows: maxAttentionRows,
            now,
            screenYOffset: 0,
            locallyHiddenCount: attentionState.hidden.length,
            theme,
            measure: visibleWidth,
            truncate: truncateToWidth,
          });
          const shownAttentionItems = attentionItems.slice(0, strip.visibleCount);
          const pendingForm = row ? pendingFormsInRow(row)[0] : undefined;
          const attachedFormInStrip = pendingForm
            ? shownAttentionItems.some(
                (i) => i.kind === "form" && i.holderId === pendingForm.holder && i.formRequestId === pendingForm.requestId,
              )
            : false;
          const attachedQuestionInStrip = shownAttentionItems.some(
            (i) => i.sessionId === a.id && (i.kind === "question" || i.kind === "form"),
          );
          if (!activeDialog) {
            if (pendingForm && !answering && !attachedFormInStrip) {
              const asks = [
                `? ${sanitizeTerminalLine((pendingForm.message ?? "the agent has a question for you").split("\n")[0]) || "the agent has a question for you"} (/answer to answer it)`,
                ...formQuestions(row!).map((q) => `  · ${q}`),
              ];
              for (const line of asks) body.push(...wrapIndented(line, width, "").map((p) => theme.fg("warning", p)));
            } else if (!pendingForm && row && effectiveAttention(row) === "needs_input" && !answering && !attachedQuestionInStrip && row.notification_card !== null) {
              body.push(...wrapIndented("? its reply above asks you something: type your answer", width, "").map((p) => theme.fg("warning", p)));
            }
          }
          for (const lines of a.notes) for (const line of lines) body.push(...wrapIndented(line, width, "  ").map((p) => theme.fg("dim", p)));
          if (a.pending.length) body.push(theme.fg("dim", `${a.pending.length} prompt${a.pending.length > 1 ? "s" : ""} waiting to be sent`));
          if (a.problem) body.push(...wrapIndented(cleanLine(a.problem), width, "").map((p) => theme.fg("error", p)));
          if (formContextBlocks.length > 0) {
            body.push(...formatFormContextLines(formContextBlocks, { width, theme, wrap: wrapDialogLine }));
          }
          const fit = (line: string) => {
            const cut = truncateToWidth(line, width);
            return cut + " ".repeat(Math.max(0, width - visibleWidth(cut)));
          };
          if (activeDialog) {
            lastTopRows = topRows;
            const dialogRule = theme.fg("accent", "─".repeat(width));
            if (!canDockDialog(rows, topRows)) {
              dialogTooSmall = true;
              visibleAttentionHits = [];
              visibleSubagentHits = [];
              visibleToolHits = [];
              editorStartRow = rows;
              editorHeight = 0;
              dialogStartRow = rows;
              dialogHeight = 0;
              dialogItemHits = [];
              dialogConfirmHits = [];
              dialogScrollable = false;
              const noticeLine = renderTooSmallDialogLine({ width, theme, truncate: truncateToWidth });
              const frame = layoutTooSmallDialogFrame({
                rows,
                headerLines,
                rule,
                dialogRule,
                noticeLine,
                bodyLines: body,
                scroll,
              });
              lastBodyLength = body.length;
              lastRoom = frame.convRows;
              lastMaxScroll = frame.maxScroll;
              scroll = frame.clampedScroll;
              return frame.lines.map(fit).slice(0, rows);
            }
            dialogTooSmall = false;
            const desiredDialogRows = activeDialog.desiredRows(width);
            const budget = computeThreadDialogBudget({ rows, topRows, desiredDialogRows });
            const renderedDialog =
              budget.maxDialogRows > 0
                ? activeDialog.render(width, budget.maxDialogRows)
                : { lines: [], help: "", itemHits: [], confirmHits: [], scrollable: false };
            const dialogLines = renderedDialog.lines;
            const room = Math.max(0, rows - topRows - dialogLines.length - 2);
            visibleAttentionHits = [];
            visibleSubagentHits = [];
            editorStartRow = rows;
            editorHeight = 0;
            dialogStartRow = topRows + room + 1;
            dialogHeight = dialogLines.length;
            dialogItemHits = renderedDialog.itemHits ?? [];
            dialogConfirmHits = renderedDialog.confirmHits ?? [];
            dialogScrollable = Boolean(renderedDialog.scrollable);
            lastBodyLength = body.length;
            lastRoom = room;
            lastMaxScroll = Math.max(0, body.length - room);
            scroll = Math.min(scroll, lastMaxScroll);
            const from = room > 0 ? Math.max(0, body.length - room - scroll) : body.length;
            const shown = room > 0 ? body.slice(from, from + room) : [];
            const top = room > 0 && from > 0 ? theme.fg("dim", `… ${from} lines above`) : "";
            if (top && shown.length) shown[0] = top;
            const padTop = Math.max(0, room - shown.length);
            while (shown.length < room) shown.unshift("");
            visibleToolHits =
              room > 0
                ? projectToolHits(bodyToolHits, {
                    topRows,
                    room,
                    from,
                    padTop,
                    hasAboveBanner: from > 0,
                  })
                : [];
            const dialogHelp = flash ? theme.fg(flash.tone, flash.text) : theme.fg("dim", renderedDialog.help);
            return [...headerLines, rule, ...shown, dialogRule, ...dialogLines, dialogHelp].map(fit).slice(0, rows);
          }
          dialogTooSmall = false;
          lastTopRows = topRows;
          dialogStartRow = rows;
          dialogHeight = 0;
          dialogItemHits = [];
          dialogConfirmHits = [];
          dialogScrollable = false;
          const returnTarget = !atHome ? returnStack.peek() : undefined;
          const returnHint = returnTarget
            ? formatReturnHint(returnLabelOf(returnTarget.sessionId, returnTarget.title), width)
            : "";
          const leave = atHome
            ? "/quit ends the console (it goes on)"
            : ROOT
              ? "esc or ctrl+d back to the console's session (it goes on)"
              : "esc or ctrl+d back to pi (it goes on)";
          const helpText = returnHint
            ? `${returnHint} · enter send · click/tab tools · alt+n dismiss · !cmd · /answer · /copy · wheel/pgup/pgdn scroll · F1 map · F2 rooms · F3 post · F4 backlog · F5 sound`
            : `enter send · click/tab tools · alt+n dismiss · !cmd · /answer · /copy · wheel/pgup/pgdn scroll · ${leave} · F1 map · F2 rooms · F3 post · F4 backlog · F5 sound`;
          const help = flash ? theme.fg(flash.tone, flash.text) : theme.fg("dim", helpText);
          const showStripTopRule = strip.lines.length > 0 && rows - topRows - strip.lines.length - input.length - 2 >= 2;
          const stripBlockRows = strip.lines.length + (showStripTopRule ? 1 : 0);
          const room = Math.max(1, rows - topRows - stripBlockRows - input.length - 2);
          const attentionStartRow = topRows + room + (showStripTopRule ? 1 : 0);
          visibleSubagentHits = renderedHeader.hits.filter((h) => h.y < rows);
          visibleAttentionHits = strip.hits.map((h) => ({ ...h, y: h.y + attentionStartRow }));
          editorStartRow = attentionStartRow + strip.lines.length + 1;
          editorHeight = input.length;
          lastBodyLength = body.length;
          lastRoom = room;
          lastMaxScroll = Math.max(0, body.length - room);
          scroll = Math.min(scroll, lastMaxScroll);
          const from = Math.max(0, body.length - room - scroll);
          const shown = body.slice(from, from + room);
          const top = from > 0 ? theme.fg("dim", `… ${from} lines above`) : "";
          if (top && shown.length) shown[0] = top;
          const padTop = Math.max(0, room - shown.length);
          while (shown.length < room) shown.unshift("");
          visibleToolHits = projectToolHits(bodyToolHits, {
            topRows,
            room,
            from,
            padTop,
            hasAboveBanner: from > 0,
          });
          const stripBlock = showStripTopRule ? [rule, ...strip.lines] : strip.lines;
          return [...headerLines, rule, ...shown, ...stripBlock, rule, ...input, help].map(fit).slice(0, rows);
        },
        handleMouse(event: ThreadMouseEvent): ThreadMouseResult | undefined {
          if (openTool) {
            if (event.type === "wheel") {
              const delta = event.wheelDelta ?? 0;
              const next = Math.max(0, Math.min(detailMaxScroll, detailScroll + delta));
              const changed = next !== detailScroll;
              detailScroll = next;
              return { handled: true, render: changed };
            }
            if (
              event.type === "click" &&
              event.button === "left" &&
              detailCloseHit &&
              event.y === detailCloseHit.screenY &&
              event.x >= detailCloseHit.startX &&
              event.x < detailCloseHit.endX
            ) {
              closeToolDetail();
              return { handled: true, render: true };
            }
            return undefined;
          }
          if (activeDialog) {
            if (dialogTooSmall || isDialogTooSmallNow()) {
              if (event.type === "wheel" && lastRoom > 0) {
                const deltaUp = -(event.wheelDelta ?? 0);
                const changed = deltaUp !== 0 && stepScroll(deltaUp);
                return { handled: true, render: changed };
              }
              return undefined;
            }
            const inDialog = dialogHeight > 0 && event.y >= dialogStartRow && event.y < dialogStartRow + dialogHeight;
            if (event.type === "wheel") {
              const deltaUp = -(event.wheelDelta ?? 0);
              if (inDialog && dialogScrollable && activeDialog.handleWheel) {
                const changed = deltaUp !== 0 && activeDialog.handleWheel(deltaUp);
                return { handled: true, render: changed };
              }
              const changed = deltaUp !== 0 && stepScroll(deltaUp);
              return { handled: true, render: changed };
            }
            if (inDialog && event.type === "click" && event.button === "left") {
              const handled = Boolean(activeDialog.handleClick?.(event.y - dialogStartRow, event.x));
              if (handled) return { handled: true, render: true };
            }
            return undefined;
          }
          const editorMouse = (editor as unknown as { handleMouse?: (e: ThreadMouseEvent) => ThreadMouseResult | undefined }).handleMouse;
          return routeThreadMouse(
            event,
            { editorStartRow, editorHeight },
            {
              forwardToEditor: editorMouse ? (e) => editorMouse.call(editor, e) : undefined,
              onWheel: (deltaUp) => stepScroll(deltaUp),
              onClick: (e) => {
                if (!overlayGate.isHidden && !dockFlowHold.isHeld) {
                  const subHit = findSubagentHitAtPoint(visibleSubagentHits, e.x, e.y);
                  if (subHit) {
                    if (subHit.sessionId === a.id) return false;
                    if (!sessions.has(subHit.sessionId)) {
                      showFlash(`${subHit.name || short(subHit.sessionId)} is no longer available`, "warning");
                      return true;
                    }
                    end({ kind: "subagent", id: subHit.sessionId, name: subHit.name });
                    return true;
                  }
                }
                const attnHit = findAttentionHitAtPoint(visibleAttentionHits, e.x, e.y);
                if (attnHit) {
                  activateAttentionHit(ctx, attnHit, showFlash);
                  return true;
                }
                const hit = findToolAtPoint(visibleToolHits, e.x, e.y);
                if (!hit) return false;
                openToolCall(hit);
                return true;
              },
            },
          );
        },
        handleInput(data: string): void {
          if (openTool) {
            if (matchesKey(data, "escape") || matchesKey(data, "enter") || data === "q") {
              closeToolDetail();
              return;
            }
            if (matchesKey(data, "f1")) {
              closeToolDetail();
              return end({ kind: "map" });
            }
            if (matchesKey(data, "f2")) {
              handOver("ship:rooms", "", "F2");
              return;
            }
            if (matchesKey(data, "f3")) {
              handOver("ship:post", "", "F3", refreshPostsNow);
              return;
            }
            if (matchesKey(data, "f4")) {
              handOver("ship:backlog", "", "F4");
              return;
            }
            if (matchesKey(data, "f5")) {
              handOver("ship:sound", "", "F5");
              return;
            }
            if (keybindings.matches(data, "app.message.copy") || data === "c") {
              const t = tui as unknown as {
                hasActiveSelection?: () => boolean;
                copyActiveSelectionToClipboard?: () => Promise<boolean>;
              };
              if (t.hasActiveSelection?.()) void t.copyActiveSelectionToClipboard?.();
              else void copyOpenedTool();
              return;
            }
            if (matchesKey(data, "tab") || data === "]" || data === "n") {
              const next = cycleToolSelection(allThreadTools, openTool.key, "next");
              if (next && next.key !== openTool.key) openToolCall(next);
              return;
            }
            if (matchesKey(data, "shift+tab") || data === "[" || data === "p") {
              const prev = cycleToolSelection(allThreadTools, openTool.key, "prev");
              if (prev && prev.key !== openTool.key) openToolCall(prev);
              return;
            }
            if (keybindings.matches(data, "tui.select.up") || data === "k") {
              detailScroll = Math.max(0, detailScroll - 1);
            } else if (keybindings.matches(data, "tui.select.down") || data === "j") {
              detailScroll = Math.min(detailMaxScroll, detailScroll + 1);
            } else if (matchesKey(data, "pageUp") || data === "b") {
              detailScroll = Math.max(0, detailScroll - 12);
            } else if (matchesKey(data, "pageDown") || data === " ") {
              detailScroll = Math.min(detailMaxScroll, detailScroll + 12);
            } else if (matchesKey(data, "home") || data === "g") {
              detailScroll = 0;
            } else if (matchesKey(data, "end") || data === "G") {
              detailScroll = detailMaxScroll;
            }
            tui.requestRender();
            return;
          }
          if (activeDialog) {
            if (isDialogTooSmallNow()) {
              if (
                keybindings.matches(data, "tui.select.cancel") ||
                matchesKey(data, "escape") ||
                matchesKey(data, "ctrl+c")
              ) {
                activeDialog.cancel();
                tui.requestRender();
                return;
              }
              if (lastRoom > 0 && matchesKey(data, "pageUp")) {
                stepScroll(10);
                tui.requestRender();
                return;
              }
              if (lastRoom > 0 && matchesKey(data, "pageDown")) {
                stepScroll(-10);
                tui.requestRender();
                return;
              }
              return;
            }
            if (flash) {
              if (flashTimer) {
                clearTimeout(flashTimer);
                flashTimer = undefined;
              }
              flash = undefined;
            }
            if (matchesKey(data, "alt+n")) {
              reportDialogBusy(ctx, showFlash);
              return;
            }
            if (matchesKey(data, "pageUp")) {
              stepScroll(10);
              tui.requestRender();
              return;
            }
            if (matchesKey(data, "pageDown")) {
              stepScroll(-10);
              tui.requestRender();
              return;
            }
            activeDialog.handleInput(data);
            tui.requestRender();
            return;
          }
          if (matchesKey(data, "escape")) {
            if (selectedToolKey !== null) {
              selectedToolKey = null;
              tui.requestRender();
              return;
            }
            return atHome ? undefined : end({ kind: "back" });
          }
          // Ctrl+D on an empty line: ends the console at home, elsewhere is Esc.
          if (matchesKey(data, "ctrl+d") && !editor.getText()) return atHome ? quit() : end({ kind: "back" });
          if (matchesKey(data, "f1")) return end({ kind: "map" });
          if (matchesKey(data, "f2")) return handOver("ship:rooms", "", "F2");
          if (matchesKey(data, "f3")) return handOver("ship:post", "", "F3", refreshPostsNow);
          if (matchesKey(data, "f4")) return handOver("ship:backlog", "", "F4");
          if (matchesKey(data, "f5")) return handOver("ship:sound", "", "F5");
          if (matchesKey(data, "alt+n")) {
            dismissTopAttentionItem(ctx, showFlash);
            tui.requestRender();
            return;
          }
          if (matchesKey(data, "alt+shift+n")) {
            void dismissAllAttentionItems(ctx, showFlash);
            tui.requestRender();
            return;
          }
          if (matchesKey(data, "ctrl+o") && allThreadTools.length > 0) {
            const target =
              (selectedToolKey ? allThreadTools.find((t) => t.key === selectedToolKey) : undefined) ??
              allThreadTools[allThreadTools.length - 1];
            if (target) {
              openToolCall(target);
              return;
            }
          }
          if (!editor.getText()) {
            if (matchesKey(data, "tab") && selectAndScrollTool("next")) {
              tui.requestRender();
              return;
            }
            if (matchesKey(data, "shift+tab") && selectAndScrollTool("prev")) {
              tui.requestRender();
              return;
            }
            if (matchesKey(data, "enter") && selectedToolKey !== null) {
              const hit = allThreadTools.find((t) => t.key === selectedToolKey);
              if (hit) {
                openToolCall(hit);
                return;
              }
            }
          }
          if (keybindings.matches(data, "app.message.copy")) {
            const t = tui as unknown as {
              hasActiveSelection?: () => boolean;
              copyActiveSelectionToClipboard?: () => Promise<boolean>;
            };
            if (t.hasActiveSelection?.()) void t.copyActiveSelectionToClipboard?.();
            else void runCopy("/copy");
            return;
          }
          if (matchesKey(data, "pageUp")) stepScroll(10);
          else if (matchesKey(data, "pageDown")) stepScroll(-10);
          else {
            editor.handleInput(data);
            if (selectedToolKey !== null && editor.getText()) selectedToolKey = null;
          }
          tui.requestRender();
        },
      };
      return component;
    }, options as never);
    void Promise.resolve(done).then(async (how) => {
      // Popped out: the session goes on in the background.
      if (how.kind === "gone") return;
      if (attached && attached !== a) return;
      if (how.kind === "subagent") {
        const targetName = cleanName(how.name) || short(how.id);
        if (!sessions.has(how.id)) {
          const msg = `${targetName} is no longer available`;
          if (live && attached === a) {
            showThread(ctx, { text: msg, tone: "warning" });
          } else {
            if (!attached) returnStack.clear();
            notify(ctx, `mj: ${msg}`, "warning");
            await home(ctx);
          }
          return;
        }
        const parentEntry = { sessionId: a.id, title: returnLabelOf(a.id, a.title) };
        const prevEntries = returnStack.entries();
        const navToken = ++navEpoch;
        returnStack.push(parentEntry, how.id);
        if (attached === a) release({ keepReturnStack: true, navToken });
        refresh();
        try {
          await follow(ctx, how.id, true, undefined, { keepReturnStack: true, navToken });
        } catch (e) {
          const msg = `could not open ${targetName}: ${cleanLine((e as Error).message)}`;
          if (navEpoch !== navToken) return;
          if (attached) release({ keepReturnStack: true, navToken });
          if (live && sessions.has(a.id)) {
            returnStack.restore(prevEntries);
            await follow(ctx, a.id, false, undefined, {
              keepReturnStack: true,
              navToken,
              initialFlash: { text: msg, tone: "warning" },
            });
          } else {
            returnStack.clear();
            notify(ctx, `mj: ${msg}`, "warning");
            await home(ctx);
          }
          return;
        }
        if (live && attached?.id !== how.id) {
          if (navEpoch !== navToken) return;
          const msg = `${targetName} could not be attached`;
          if (!attached && sessions.has(a.id)) {
            returnStack.restore(prevEntries);
            await follow(ctx, a.id, false, undefined, {
              keepReturnStack: true,
              navToken,
              initialFlash: { text: msg, tone: "warning" },
            });
          } else if (!attached) {
            returnStack.clear();
            notify(ctx, `mj: ${msg}`, "warning");
            await home(ctx);
          }
        }
        return;
      }
      if (attached === a) release({ keepReturnStack: how.kind === "back" });
      refresh();
      if (how.kind === "map") {
        returnStack.clear();
        return openMap(ctx, a.id);
      }
      if (how.kind === "detach") {
        returnStack.clear();
        await home(ctx);
        return;
      }
      // how.kind === "back": pop back to the nearest surviving parent if opened via sub-agent click.
      const popped = returnStack.popSurviving((id) => sessions.has(id));
      if (popped.target) {
        const skippedNote =
          popped.skipped.length > 0
            ? `${popped.skipped.map((s) => s.title).join(", ")} ${popped.skipped.length === 1 ? "is" : "are"} gone`
            : undefined;
        const target = popped.target;
        const navToken = ++navEpoch;
        try {
          await follow(ctx, target.sessionId, target.sessionId !== ROOT, undefined, {
            keepReturnStack: true,
            navToken,
            initialFlash: skippedNote ? { text: skippedNote, tone: "warning" } : undefined,
          });
          return;
        } catch (e) {
          notify(ctx, `mj: could not return to ${target.title}: ${(e as Error).message}`, "warning");
          if (navEpoch !== navToken) return;
          release();
          returnStack.clear();
          refresh();
          if (ROOT && sessions.has(ROOT)) {
            await follow(ctx, ROOT, false, undefined, {
              keepReturnStack: false,
              initialFlash: { text: `could not return to ${target.title}: ${cleanLine((e as Error).message)}`, tone: "warning" },
            });
            return;
          }
        }
      } else if (popped.skipped.length > 0) {
        const skippedNames = popped.skipped.map((s) => s.title).join(", ");
        const msg = `${skippedNames} ${popped.skipped.length === 1 ? "is" : "are"} gone`;
        if (ROOT && sessions.has(ROOT)) {
          await follow(ctx, ROOT, false, undefined, {
            keepReturnStack: false,
            initialFlash: { text: msg, tone: "warning" },
          });
          return;
        }
        notify(ctx, `mj: ${msg}`, "warning");
      }
      await home(ctx);
    });
  }

  /**
   * A console of one session (MJ_PI_ROOT) shows that session whenever
   * nothing else is up: pi's own prompt is not a place to be left at.
   */
  async function home(ctx: ExtensionContext): Promise<void> {
    if (!ROOT || !THREAD_VIEW || !live || !ctx.hasUI || threadClose) return;
    if (attached && attached.id !== ROOT) return;
    if (!sessions.has(ROOT)) return notify(ctx, `mj: the root session ${short(ROOT)} is gone`, "warning");
    await follow(ctx, ROOT, false);
  }

  // ---- the map ---------------------------------------------------------------

  /** One line of the map: a workspace, or a session (with sub-agents nested). */
  interface MapLine {
    /** "root": this pi session itself, where Enter returns typed input to pi. */
    /** "fold": the line that stands for a parent's folded, inactive sub-agents. */
    kind: "root" | "workspace" | "session" | "fold";
    workspace: string;
    /** A workspace line's id (the one Mjolnir's routes take). */
    workspaceId?: string;
    row?: Row;
    depth: number;
    /** Tree lines drawn before a session: "├─ ", "└─ ", "│  ├─ ", ... */
    guide?: string;
    /** A fold line's parent session, its folded children, and whether they are shown. */
    parentId?: string;
    folded?: Row[];
    expanded?: boolean;
  }

  /** What keeps a line selected while lines come, go and reorder. */
  const lineKey = (l: MapLine | undefined): string =>
    !l ? "" : l.kind === "session" ? `s:${l.row!.id}` : l.kind === "fold" ? `f:${l.parentId}` : l.kind === "workspace" ? `w:${l.workspaceId}` : "root";

  /** When each session entered its activity group (order.ts): the map's order within a group. */
  const stamps: Stamps = new Map();

  /** A session's officer and where they are, for its line on the map. */
  function officerText(id: string, theme: ExtensionContext["ui"]["theme"]): string {
    const o = officerOf(id);
    if (!o) return "";
    return theme.fg("accent", `   ⚑ ${o.title}`) + (o.place ? theme.fg("dim", ` · ${o.place}`) : "");
  }

  /**
   * Workspaces in name order, each with its sessions, sub-agents under their
   * parents. Siblings go by activity (order.ts): working, needing you, idle,
   * parked, stopped; newest into its group first. A parent with many parked
   * or stopped sub-agents folds the older ones into one line, unless its id
   * is in `expanded`.
   */
  function mapLines(expanded: ReadonlySet<string> = new Set()): MapLine[] {
    // (A console of one session has no pi of its own to go back to: no first line.)
    const lines: MapLine[] = ROOT ? [] : [{ kind: "root", workspace: "", depth: 0 }];
    const rows = [...sessions.values()];
    stampRows(rows, stamps, Date.now());
    const children = new Map<string, Row[]>();
    for (const r of rows) {
      if (r.subagent_parent_id && sessions.has(r.subagent_parent_id)) {
        children.set(r.subagent_parent_id, [...(children.get(r.subagent_parent_id) ?? []), r]);
      }
    }
    // Never folded: the attached session, the console's own, and any with
    // an active sub-agent somewhere under it.
    const busyBelow = new Map<string, boolean>();
    const kept = (r: Row): boolean => {
      if (r.id === attached?.id || r.id === ROOT) return true;
      let busy = busyBelow.get(r.id);
      if (busy === undefined) {
        busyBelow.set(r.id, false); // (a cycle in bad data ends here)
        busy = (children.get(r.id) ?? []).some((c) => !isInactive(c) || kept(c));
        busyBelow.set(r.id, busy);
      }
      return busy;
    };
    // `above` is the tree lines of the levels above; `last` says whether
    // this session is the last at its level, which ends its branch.
    const add = (r: Row, workspace: string, depth: number, above: string, last: boolean) => {
      lines.push({ kind: "session", workspace, row: r, depth, guide: `${above}${last ? "└─ " : "├─ "}` });
      const open = expanded.has(r.id);
      const { shown, folded } = foldChildren(orderRows(children.get(r.id) ?? [], stamps), open, kept);
      const below = `${above}${last ? "   " : "│  "}`;
      shown.forEach((c, i) => add(c, workspace, depth + 1, below, i === shown.length - 1 && !folded.length));
      if (folded.length) {
        lines.push({ kind: "fold", workspace, depth: depth + 1, guide: `${below}└─ `, parentId: r.id, folded, expanded: open });
      }
    };
    const ids = new Set([...workspaces.keys(), ...rows.map((r) => r.workspace_id)]);
    const named = [...ids].map((id) => [id, workspaces.get(id) ?? short(id)] as const);
    for (const [id, name] of named.sort((x, y) => x[1].localeCompare(y[1]))) {
      lines.push({ kind: "workspace", workspace: name, workspaceId: id, depth: 0 });
      const top = rows.filter(
        (r) => r.workspace_id === id && !(r.subagent_parent_id && sessions.has(r.subagent_parent_id)),
      );
      const sorted = orderRows(top, stamps);
      sorted.forEach((r, i) => add(r, name, 1, "  ", i === sorted.length - 1));
    }
    return lines;
  }

  type MapAction =
    | { kind: "close" }
    | { kind: "root" }
    | { kind: "attach" | "suspend" | "resume" | "restart" | "move" | "destroy" | "cancel" | "answer"; id: string }
    | { kind: "new"; workspace?: string; sessionId?: string }
    | { kind: "remove-workspace"; id: string; name: string };

  /** The map's preview of the selected session: its last lines, fetched when it changes. */
  const previews = new Map<string, { seq: number | undefined; entries: Entry[]; note?: string }>();
  async function preview(id: string): Promise<void> {
    const seq = versions.get(id);
    const cached = previews.get(id);
    if (cached && cached.seq === seq) return;
    previews.set(id, { seq, entries: cached?.entries ?? [], note: cached ? cached.note : "…" });
    try {
      const t = await daemon.request<Transcript>("GET", `/conversations/${id}`);
      // The newest entries; the map renders as many as its preview area holds.
      previews.set(id, { seq, entries: sinceClear(t.entries.sort((x, y) => x.id - y.id)).slice(-30) });
    } catch (e) {
      const note = e instanceof HttpError && e.status === 404 ? "(not running)" : `(${(e as Error).message})`;
      previews.set(id, { seq, entries: [], note });
    }
    mapRedraw?.();
  }

  /**
   * `/mj`: a live map of the daemon's workspaces, sessions and sub-agents.
   * Arrows move, Enter attaches, letters act on the selected session. An
   * action that asks questions closes the map, runs the same code as its
   * command, and reopens the map on the same session.
   */
  async function openMap(ctx: ExtensionContext, selectId?: string): Promise<void> {
    returnStack.clear();
    await mapLoop(ctx, selectId);
    // (A console of one session: closing the map is back at that session.)
    await home(ctx);
  }

  async function mapLoop(ctx: ExtensionContext, selectId?: string): Promise<void> {
    // Parents whose folded sub-agents are shown: kept while the map is open,
    // across the times it closes for an action and reopens.
    const expanded = new Set<string>();
    for (;;) {
      const action = await showMap(ctx, expanded, selectId);
      if (action.kind === "close") return;
      if (action.kind === "root") {
        // Back to pi: typed input goes to pi's own model again.
        release();
        return refresh();
      }
      if (action.kind === "attach") return follow(ctx, action.id, true);
      if (action.kind === "new") {
        const chosen = await chooseFolder(ctx, action.workspace, action.sessionId);
        if (!chosen) {
          selectId = undefined;
          continue;
        }
        // A folder of the selected workspace goes there; any other asks.
        // (The real name, as an argument of its own: never quoted into text.)
        return create(ctx, "", chosen.folder, chosen.workspace);
      }
      if (action.kind === "remove-workspace") {
        await removeWorkspace(ctx, action.id, action.name);
        selectId = undefined;
        continue;
      }
      selectId = action.id;
      switch (action.kind) {
        case "suspend":
          await suspend(ctx, action.id);
          break;
        case "resume":
          await resumeSession(ctx, action.id);
          return; // it attaches, to follow the resume
        case "restart":
          await restart(ctx, action.id);
          break;
        case "move":
          await move(ctx, action.id);
          break;
        case "destroy":
          await destroy(ctx, action.id);
          break;
        case "cancel":
          await cancel(ctx, action.id);
          break;
        case "answer":
          await answer(ctx, action.id);
          break;
      }
    }
  }

  function showMap(ctx: ExtensionContext, expanded: Set<string>, selectId?: string): Promise<MapAction> {
    // Full screen, so the map is an uncluttered overview of its own.
    const options = { overlay: true, overlayOptions: { anchor: "center", width: "100%", maxHeight: "100%" } };
    return ctx.ui.custom<MapAction>((tui, theme, keybindings, done) => {
      // Start on the session asked for, else the attached one, else the
      // workspace of pi's own folder, else the top.
      const folder = basename(ctx.cwd);
      const wanted = selectId ?? attached?.id;
      // A session asked for that is folded away: open its parent's fold.
      const parentOfWanted = wanted ? sessions.get(wanted)?.subagent_parent_id : undefined;
      if (parentOfWanted && !mapLines(expanded).some((l) => l.row?.id === wanted)) expanded.add(parentOfWanted);
      const opening = mapLines(expanded);
      const atWanted = wanted === undefined ? -1 : opening.findIndex((l) => l.row?.id === wanted);
      const atFolder = opening.findIndex((l) => l.kind === "workspace" && l.workspace === folder);
      let selected = atWanted >= 0 ? atWanted : atFolder >= 0 ? atFolder : 0;
      // The selection follows its line (a session, a workspace, a fold), not
      // its index, as rows reorder; only a line that is gone falls back to
      // the index it had.
      let selectedKey = lineKey(opening[selected]);
      const locate = (lines: MapLine[]) => {
        const at = lines.findIndex((l) => lineKey(l) === selectedKey);
        selected = at >= 0 ? at : Math.max(0, Math.min(selected, lines.length - 1));
        selectedKey = lineKey(lines[selected]);
      };
      const select = (lines: MapLine[], at: number) => {
        selected = at;
        selectedKey = lineKey(lines[at]);
      };
      /** Folds or unfolds a parent's inactive sub-agents, keeping the selection in view. */
      const toggleFold = (parentId: string) => {
        if (expanded.has(parentId)) expanded.delete(parentId);
        else expanded.add(parentId);
        const lines = mapLines(expanded);
        if (!lines.some((l) => lineKey(l) === selectedKey)) select(lines, Math.max(0, lines.findIndex((l) => l.kind === "fold" && l.parentId === parentId)));
        else locate(lines);
      };
      let message = "";
      const finish = (action: MapAction) => {
        mapRedraw = undefined;
        done(action);
      };
      mapRedraw = () => tui.requestRender();
      // Needs you: warning; working: accent; not running: dim; idle: plain.
      const paint = (r: Row, text: string) =>
        effectiveAttention(r) === "needs_input"
          ? theme.fg("warning", text)
          : r.chat_phase === "running" && isLive(r)
            ? theme.fg("accent", text)
            : !isLive(r) || isInactive(r)
              ? theme.fg("dim", text)
              : text;
      return {
        invalidate() {},
        render(width: number): string[] {
          // A full-screen overlay with one framed panel in the middle. Every
          // region has a fixed height, padded when it has less to show, so
          // the panel neither moves nor changes size as content comes and goes.
          const lines = mapLines(expanded);
          locate(lines);
          // The targets each workspace's sessions run on: shown on its line, and
          // on a session's only when the workspace has more than one.
          const targetsIn = new Map<string, Set<string>>();
          for (const l of lines) {
            if (l.kind === "session" && l.row) {
              targetsIn.set(l.workspace, (targetsIn.get(l.workspace) ?? new Set()).add(l.row.target_id));
            }
          }
          const current = lines[selected];
          const screenRows = typeof tui?.terminal?.rows === "number" ? tui.terminal.rows : process.stdout.rows || 40;
          // Most of the screen; the list takes about 40% of the inside and
          // the preview the rest. Fixed for a given terminal size.
          const panelWidth = Math.max(20, Math.min(width - 4, Math.floor(width * 0.92)));
          const panelHeight = Math.max(16, Math.min(screenRows - 2, Math.floor(screenRows * 0.92)));
          const inner = panelWidth - 4; // frame and one space each side
          const usable = panelHeight - 2 /* frame */ - 2 /* title, blank */ - 1 /* rule */ - 3; /* message, help */
          const listHeight = Math.max(4, Math.floor(usable * 0.4));
          const PREVIEW = usable - listHeight;
          const fit = (line: string) => {
            const cut = truncateToWidth(line, inner);
            return cut + " ".repeat(Math.max(0, inner - visibleWidth(cut)));
          };

          const body: string[] = [];
          body.push(theme.fg("accent", "◆ Mjolnir") + theme.fg("dim", `  ${sessions.size} sessions · ${link}`), "");
          const start = Math.min(Math.max(0, selected - Math.floor(listHeight / 2)), Math.max(0, lines.length - listHeight));
          for (let i = start; i < start + listHeight; i++) {
            const l = lines[i];
            if (!l) {
              body.push("");
              continue;
            }
            const cursor = i === selected ? theme.fg("accent", "› ") : "  ";
            let text: string;
            if (l.kind === "root") {
              const model = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "";
              text =
                theme.fg("accent", "pi") +
                theme.fg("dim", `   this session   ${model}`) +
                (attached ? "" : theme.fg("accent", " ●"));
            } else if (l.kind === "fold") {
              text = theme.fg("dim", (l.guide ?? "") + "  " + foldText(l.folded ?? [], !!l.expanded));
            } else if (l.kind === "workspace") {
              const where = [...(targetsIn.get(l.workspace) ?? [])];
              text = theme.fg("accent", cleanName(l.workspace ?? "")) + (where.length ? theme.fg("dim", ` on ${where.join(", ")}`) : "");
            } else {
              const r = l.row!;
              const here = attached?.id === r.id ? theme.fg("accent", " ●") : "";
              // As the footer: (workspace, the line above) on target → id title → state.
              text =
                theme.fg("dim", l.guide ?? "") +
                attentionMark(r, theme) +
                theme.fg("dim", `${(targetsIn.get(l.workspace)?.size ?? 0) > 1 ? `on ${r.target_id} → ` : ""}${short(r.id)} `) +
                paint(r, r.title) +
                theme.fg("dim", " → ") +
                paint(r, phase(r)) +
                here +
                theme.fg("dim", `   ${modelText(r)}`) +
                officerText(r.id, theme);
            }
            body.push(cursor + text);
          }
          const position = lines.length > listHeight ? ` ${selected + 1}/${lines.length} ` : "";
          body.push(theme.fg("dim", "─".repeat(Math.max(0, inner - position.length)) + position));
          const detail: string[] = [];
          /** The notification, kept at the top however long the conversation below it. */
          const pinned: string[] = [];
          if (current?.row) {
            const r = current.row;
            void preview(r.id);
            // Its notification first, as the Inbox shows it.
            const said = attentionText(r);
            const labels: Record<string, [string, string]> = {
              failed: ["error", "failed"],
              unreachable: ["error", "unreachable"],
              needs_input: ["warning", "needs you"],
              important: ["accent", "important"],
            };
            const eff = effectiveAttention(r);
            const label = labels[eff];
            const pendingForm = pendingFormsInRow(r)[0];
            if (label || pendingForm) {
              const shownLabel = label ?? (["warning", "needs you"] as [string, string]);
              const how = eff === "needs_input" || pendingForm
                ? pendingForm
                  ? " (? answers it)"
                  : " (Enter, then type your answer; z dismisses)"
                : " (z dismisses)";
              const lines = pendingForm
                ? [
                    `${shownLabel[1]}: ${sanitizeTerminalLine((pendingForm.message ?? "a question").split("\n")[0]) || "a question"}${how}`,
                    ...formQuestions(r).map((q) => `  · ${q}`),
                  ]
                    .flatMap((line) => wrapIndented(line, inner, ""))
                    .slice(0, 8)
                : wrapIndented(`${shownLabel[1]}: ${said ?? ""}`.trim() + how, inner, "").slice(0, 4);
              for (const line of lines) pinned.push(theme.fg(shownLabel[0] as never, line));
              pinned.push("");
            }
            // Rendered the way the chat shows them (Markdown, wrapped).
            const shownPreview = previews.get(r.id);
            if (shownPreview?.note) detail.push(theme.fg("dim", cleanLine(shownPreview.note)));
            for (const entry of shownPreview?.entries ?? []) detail.push(...entryLines(entry, theme, inner, undefined, false, officerOf(r.id)?.title));
          } else if (current?.kind === "root") {
            detail.push(
              theme.fg(
                "dim",
                attached
                  ? `Enter returns to pi: what you type goes to pi's own model, not to ${attached.title}.`
                  : "What you type goes to pi's own model. Enter on a session attaches to it.",
              ),
            );
          } else if (current?.kind === "fold") {
            const parent = sessions.get(current.parentId ?? "");
            detail.push(
              theme.fg(
                "dim",
                `${current.folded?.length ?? 0} older parked or stopped sub-agents of ${parent?.title ?? "this session"}: ` +
                  `enter or f ${current.expanded ? "folds them away" : "shows them"}.`,
              ),
            );
          } else if (current) {
            detail.push(theme.fg("dim", `workspace ${cleanName(current.workspace ?? "")}`));
          }
          const shown = [...pinned, ...detail.slice(-(PREVIEW - pinned.length))];
          while (shown.length < PREVIEW) shown.push("");
          body.push(...shown);
          body.push(message ? theme.fg("warning", cleanLine(message)) : "");
          body.push(
            theme.fg("dim", "n new session · x stop turn · s suspend · r resume · R restart · m move · c cancel · d destroy (an empty workspace: remove)"),
            theme.fg("dim", "↑↓ move · enter attach · f fold/unfold old sub-agents · o next needing you · ? answer question · z dismiss · esc or F1 close"),
          );

          const frame = (left: string, fill: string, right: string) =>
            theme.fg("dim", left + fill.repeat(panelWidth - 2) + right);
          const panel = [
            frame("╭", "─", "╮"),
            ...body.map((line) => theme.fg("dim", "│") + " " + fit(line) + " " + theme.fg("dim", "│")),
            frame("╰", "─", "╯"),
          ];
          const margin = " ".repeat(Math.floor((width - panelWidth) / 2));
          const blank = " ".repeat(width);
          const top = Math.max(0, Math.floor((screenRows - panel.length) / 2));
          const screen: string[] = [];
          for (let i = 0; i < top; i++) screen.push(blank);
          for (const line of panel) {
            const placed = margin + line;
            screen.push(placed + " ".repeat(Math.max(0, width - visibleWidth(placed))));
          }
          while (screen.length < screenRows) screen.push(blank);
          return screen.slice(0, screenRows);
        },
        handleInput(data: string): void {
          const lines = mapLines(expanded);
          locate(lines);
          const row = lines[selected]?.row;
          const needRow = (kind: Exclude<MapAction["kind"], "close" | "new" | "root" | "remove-workspace">) => {
            if (row) finish({ kind, id: row.id } as MapAction);
            else if (lines[selected]?.kind === "root") message = "that is this pi session: select a Mjolnir session";
            else message = "select a session first";
          };
          message = "";
          const line = lines[selected];
          if (keybindings.matches(data, "tui.select.up") || data === "k") select(lines, Math.max(0, selected - 1));
          else if (keybindings.matches(data, "tui.select.down") || data === "j") select(lines, Math.min(lines.length - 1, selected + 1));
          // Esc, q and F1 close the map; the attachment stays as it was.
          else if (keybindings.matches(data, "tui.select.cancel") || data === "q" || matchesKey(data, "f1"))
            return finish({ kind: "close" });
          else if (line?.kind === "fold" && keybindings.matches(data, "tui.select.confirm")) toggleFold(line.parentId!);
          else if (data === "f") {
            // On a fold line, a parent with one, or one of its sub-agents.
            const ownFold = (id: string | undefined) => (id ? lines.find((l) => l.kind === "fold" && l.parentId === id) : undefined);
            const fold = line?.kind === "fold" ? line : ownFold(row?.id) ?? ownFold(row?.subagent_parent_id ?? undefined);
            if (fold) toggleFold(fold.parentId!);
            else message = "nothing folded here: f folds a session's old parked sub-agents (more than 5)";
          }
          else if (keybindings.matches(data, "tui.select.confirm") || data === "a") {
            if (lines[selected]?.kind === "root") return finish({ kind: "root" });
            return needRow("attach");
          }
          else if (data === "n") return finish({ kind: "new", workspace: lines[selected]?.workspace, sessionId: lines[selected]?.row?.id });
          else if (data === "o") {
            // The next session needing attention, in Mjolnir's order
            // (failed, unreachable, needs you, important, unread), after
            // the current one within the same kind.
            const ranked = lines
              .map((l, i) => ({ i, rank: l.row ? ATTENTION_ORDER.indexOf(effectiveAttention(l.row)) : -1 }))
              .filter((x) => x.rank >= 0)
              .sort((a, b) => a.rank - b.rank || a.i - b.i);
            if (!ranked.length) message = "nothing needs you";
            else {
              const at = ranked.findIndex((x) => x.i === selected);
              select(lines, ranked[(at + 1) % ranked.length].i);
            }
          } else if (data === "z") {
            if (!row) message = "select a session first";
            else {
              message = "dismissing…";
              void dismiss(ctx, row).then((result) => {
                message = result;
                tui.requestRender();
              });
            }
          }
          else if (data === "x") {
            if (row && row.chat_phase === "running") {
              void daemon
                .request("POST", `/sessions/${row.id}/interrupt-turn`)
                .then(() => (message = `interrupt sent to ${row.title}`))
                .catch((e) => (message = `interrupt failed: ${(e as Error).message}`))
                .finally(() => tui.requestRender());
            } else message = row ? "its turn is not running" : "select a session first";
          } else if (data === "s") return needRow("suspend");
          else if (data === "r") return needRow("resume");
          else if (data === "R") return needRow("restart");
          else if (data === "m") return needRow("move");
          else if (data === "c") return needRow("cancel");
          else if (data === "d") {
            // On a workspace: remove it, but only once it holds no session of
            // any kind (running, suspended or failed). Its sessions go first.
            if (line?.kind === "workspace" && line.workspaceId) {
              const held = [...sessions.values()].filter((r) => r.workspace_id === line.workspaceId).length;
              if (held) message = `${line.workspace} holds ${held} session${held > 1 ? "s" : ""}: destroy ${held > 1 ? "them" : "it"} first`;
              else return finish({ kind: "remove-workspace", id: line.workspaceId, name: line.workspace });
            } else return needRow("destroy");
          }
          else if (data === "?") return needRow("answer");
          else return;
          tui.requestRender();
        },
      };
    }, options as never);
  }

  // F1 opens the map from anywhere in pi (and closes it again).
  pi.registerShortcut("f1", {
    description: "Mjolnir: the map of workspaces, sessions and sub-agents",
    handler: async (ctx) => {
      ui = ctx;
      if (!ctx.hasUI) return;
      ensureFeed();
      try {
        await waitForSnapshot();
      } catch (e) {
        return notify(ctx, `mj: ${(e as Error).message}`, "error");
      }
      await openMap(ctx);
    },
  });

  // Alt+N / Alt+Shift+N dismiss notifications from pi's prompt (and inside showThread).
  pi.registerShortcut("alt+n", {
    description: "Mjolnir: dismiss the newest notification (or open a blocking question)",
    handler: async (ctx) => {
      ui = ctx;
      if (!ctx.hasUI || !feed) return;
      dismissTopAttentionItem(ctx);
    },
  });
  pi.registerShortcut("alt+shift+n", {
    description: "Mjolnir: dismiss all dismissible notifications",
    handler: async (ctx) => {
      ui = ctx;
      if (!ctx.hasUI || !feed) return;
      await dismissAllAttentionItems(ctx);
    },
  });

  pi.registerCommand("mj", {
    description: "Mjolnir: /mj (map) | ls | new [--target T …] [PROMPT] | attach [ref] | detach | say TEXT | stop | answer | plan [on|off] | model [MODEL] | effort [LEVEL] | fast [on|off] | diff [PATH] | export | dismiss | resume | suspend | restart | move | cancel | destroy [ref] | reload (pi's /reload)",
    getArgumentCompletions: (prefix: string) => {
      const [sub, ...rest] = prefix.split(" ");
      if (!rest.length) {
        const items = SUBCOMMANDS.filter((s) => s.startsWith(sub)).map((s) => ({ value: s, label: s }));
        return items.length ? items : null;
      }
      // plan and fast take on or off first: offering sessions there turned
      // "/mj plan on" + Enter into a session matching "on".
      if ((sub === "plan" || sub === "fast") && rest.length === 1) {
        const words = ["on", "off"].filter((w) => w.startsWith(rest[0]) && w !== rest[0]);
        if (words.length || ["on", "off"].includes(rest[0])) {
          return words.length ? words.map((w) => ({ value: `${sub} ${w}`, label: w })) : null;
        }
      }
      if (!TAKES_REF.includes(sub)) return null;
      const items = [...sessions.values()]
        .filter((r) => r.id.startsWith(rest.join(" ")) || r.title.toLowerCase().includes(rest.join(" ").toLowerCase()))
        .map((r) => ({ value: `${sub} ${short(r.id)}`, label: `${short(r.id)} ${r.title}`, description: phase(r) }));
      return items.length ? items : null;
    },
    handler: async (args, ctx) => {
      ui = ctx;
      // pi's /reload, for the session's view, where /reload is not pi's: on
      // success this instance is shut down and session_start of the new one
      // takes over; if pi refused (its agent is mid-reply), the view is back.
      if (args.trim() === "reload") {
        await ctx.reload();
        if (live && attached && !threadClose) showThread(ctx);
        return;
      }
      ensureFeed();
      const [sub = "map", ...rest] = args.trim().split(/\s+/).filter(Boolean);
      const arg = args.trim().slice(sub.length).trim();
      try {
        await waitForSnapshot();
      } catch (e) {
        return notify(ctx, `mj: ${(e as Error).message}`, "error");
      }
      switch (sub) {
        case "map":
          return ctx.hasUI ? openMap(ctx) : list();
        case "ls":
          return list();
        case "new":
          return create(ctx, arg);
        case "attach":
          return attach(ctx, rest.join(" "));
        case "detach":
          release();
          refresh();
          return home(ctx);
        case "say":
          return arg ? say(ctx, arg) : notify(ctx, "/mj say TEXT", "warning");
        case "stop":
          if (!attached) return notify(ctx, "not attached", "warning");
          if (await act(ctx, `/sessions/${attached.id}/interrupt-turn`)) notify(ctx, "interrupt sent", "info");
          return;
        case "destroy":
          return destroy(ctx, rest.join(" "));
        case "resume":
          return resumeSession(ctx, arg);
        case "suspend":
          return suspend(ctx, arg);
        case "restart":
          return restart(ctx, arg);
        case "move":
          return move(ctx, arg);
        case "cancel":
          return cancel(ctx, arg);
        case "answer":
          return answer(ctx, arg);
        case "attention":
          return showHiddenAttention(ctx, arg);
        case "unhide":
          return showHiddenAttention(ctx, "show");
        case "plan":
          return planMode(ctx, arg);
        case "model":
        case "effort":
        case "fast":
          return setSetting(ctx, sub, arg);
        case "diff":
          return showDiff(ctx, arg);
        case "export":
          return exportWork(ctx);
        case "dismiss": {
          const row = await chosen(ctx, arg, "Dismiss which session's notification?");
          if (row) notify(ctx, `mj: ${await dismiss(ctx, row)}`, "info");
          return;
        }
        case "dismiss-all":
          await dismissAllAttentionItems(ctx);
          return;
        default:
          return notify(ctx, `unknown: /mj ${sub} (${SUBCOMMANDS.join(", ")})`, "warning");
      }
    },
  });

  // ---- shell lines (!...) while attached ---------------------------------------

  /** Shell lines typed in pi that run in the attached session, by command id. */
  const shells = new Map<string, { update(entry: Entry): void; fail(error: Error): void }>();
  /** Command ids of those lines: pi shows their output itself, so the chat leaves them out. */
  const ranHereIds = new Set<string>();

  function ranHere(entry: Entry): boolean {
    return !!entry.command_id && ranHereIds.has(entry.command_id);
  }

  function shellOpen(entry: Entry): boolean {
    return /^Shell · (queued|running)\b/.test(entry.lines[0] ?? "");
  }

  /** A shell entry's status (`done`, `failed (exit 2)`, `running`...) and output so far. */
  function shellParts(entry: Entry): { status: string; out: string; err: string } {
    // "Shell · done · 12 ms", "Shell · failed (exit 2) · 5 ms", "Shell · running"
    const status = (/^Shell · (.*)/.exec(entry.lines[0] ?? "")?.[1] ?? "").split(" · ")[0];
    const text = entry.lines.join("\n");
    const o = text.indexOf("\n\nstdout:\n");
    const e = text.lastIndexOf("\n\nstderr:\n");
    const marker = "\n[output continues; final tail will be shown on completion]";
    const out = o < 0 ? "" : text.slice(o + 10, e > o ? e : undefined).replace(marker, "");
    const err = e < 0 || e < o ? "" : text.slice(e + 10).replace(marker, "");
    return { status, out, err };
  }

  /**
   * Run a shell line in the attached session (the action the web viewer's
   * composer sends for `!`): it runs in the session's checkout, and its result
   * goes into the agent's next prompt, as there. The output streams back
   * through the session's conversation, which the attachment already reads.
   */
  function runInSession(a: Attached, command: string, onData: (data: Buffer) => void, signal?: AbortSignal): Promise<{ exitCode: number | null }> {
    if (!isLive(sessions.get(a.id))) {
      return Promise.reject(new Error(`${a.title} is not running, so the command was not run: /mj resume starts it (/mj detach runs ! here)`));
    }
    const id = randomUUID();
    ranHereIds.add(id);
    pi.appendEntry("mj-shell", { command_id: id }); // so a /reload still leaves it out of the chat
    const sent = { out: "", err: "" };
    // One cleaner a stream, so a sequence or CRLF split between two updates is cleaned whole (display.ts).
    const cleaners = { out: createStreamCleaner(), err: createStreamCleaner() };
    // Say where it runs before anything else: the block looks like pi's own.
    const row = sessions.get(a.id)!;
    const workspace = workspaceLabel(row.workspace_id);
    onData(Buffer.from(`◆ in ${workspace} · ${short(a.id)} (${a.title}) on ${row.target_id}\n`));
    return new Promise((resolve, reject) => {
      const cancel = () =>
        void daemon.request("POST", "/actions", { action: "cancel-shell", session_id: a.id, shell_command_id: id }).catch(() => {});
      const done = () => {
        shells.delete(id);
        signal?.removeEventListener("abort", cancel);
      };
      signal?.addEventListener("abort", cancel, { once: true });
      shells.set(id, {
        update(entry) {
          const part = shellParts(entry);
          for (const k of ["out", "err"] as const) {
            const now = part[k];
            const was = sent[k];
            if (now === was) continue;
            // Long output is cut while it runs and replaced by its tail at the end:
            // that text starts afresh, and so does its cleaner.
            if (now.startsWith(was)) onData(Buffer.from(cleaners[k](now.slice(was.length))));
            else {
              cleaners[k] = createStreamCleaner();
              onData(Buffer.from(`\n[…]\n${cleaners[k](now)}`));
            }
            sent[k] = now;
          }
          if (/^(queued|running)\b/.test(part.status)) return;
          done();
          if (signal?.aborted) return reject(new Error("aborted"));
          const code = part.status === "done" ? 0 : Number(/exit (\d+)/.exec(part.status)?.[1] ?? NaN);
          if (Number.isNaN(code)) onData(Buffer.from(`\n[${cleanLine(part.status)}]\n`));
          resolve({ exitCode: Number.isNaN(code) ? null : code });
        },
        fail(error) {
          done();
          reject(error);
        },
      });
      daemon
        .request("POST", "/actions", { action: "run-shell", session_id: a.id, command_id: id, command })
        .catch((error: Error) => {
          done();
          reject(error);
        });
    });
  }

  // `!command` and `!!command` run in the attached session, not on this machine.
  pi.on("user_bash", (_event, ctx) => {
    const a = attached;
    if (!a) return undefined;
    ui = ctx;
    return { operations: { exec: (command, _cwd, { onData, signal }) => runInSession(a, command, onData, signal) } };
  });

  // pi's /new and /compact are built in, so no command of ours can take
  // them. /new while attached also gives the session a fresh context
  // (Mjolnir's /clear), and pi's new session, with a clear screen, attaches
  // to it again (session_start). /compact while attached compacts the
  // session's context instead of pi's.
  pi.on("session_before_switch", async (event, ctx) => {
    const a = attached;
    if (attachSwitch) {
      attachSwitch = false; // attaching elsewhere on a clear screen: the session keeps its context
      return undefined;
    }
    if (event.reason !== "new" || !a) return undefined;
    ui = ctx;
    await say(ctx, "/clear");
    // Everything up to now stays in the old chat; the new one starts after it.
    const committedThrough = Math.max(a.committedThrough, ...a.entries.keys());
    giveHandoff({ id: a.id, committedThrough });
    return undefined;
  });

  /** A new pi session started to attach on a clear screen, not by /new. */
  let attachSwitch = false;

  /**
   * Attaching to a session while pi's chat shows another's: start a new pi
   * session (a clear screen) and attach there, so nothing on screen seems to
   * be this session's when it was not. Not when pi's chat holds a
   * conversation with pi's own model: that is kept, and each entry names its
   * session. Only commands can start a pi session, so from the map (F1) this
   * goes through /mj attach.
   */
  async function freshScreen(ctx: ExtensionContext, id: string, offer: boolean): Promise<boolean> {
    if (!ctx.hasUI) return false;
    const branch = ctx.sessionManager.getBranch() as {
      type: string;
      customType?: string;
      message?: { role?: string };
      data?: { session?: string };
    }[];
    const ownTalk = branch.some((e) => e.type === "message" && (e.message?.role === "user" || e.message?.role === "assistant"));
    const another =
      (attached !== undefined && attached.id !== id) ||
      branch.some((e) => e.type === "custom" && e.customType === "mj-entry" && e.data?.session && e.data.session !== id);
    if (ownTalk || !another) return false;
    const start = (ctx as { newSession?: () => Promise<{ cancelled?: boolean } | undefined> }).newSession;
    if (!start) {
      pi.sendUserMessage(`/mj attach ${id}`, { expandPromptTemplates: true });
      return true;
    }
    giveHandoff({ id, fresh: true, offer });
    attachSwitch = true;
    const result = await start.call(ctx);
    if (result?.cancelled) {
      attachSwitch = false;
      takeHandoff();
      return false;
    }
    return true;
  }

  // /clear and /reset mean what /new means: the attached session's context
  // afresh, or else a new pi session.
  for (const name of ["clear", "reset"]) {
    pi.registerCommand(name, {
      description: "Same as /new: a fresh context for the attached Mjolnir session, or else a new pi session",
      handler: async (_arg, ctx) => {
        ui = ctx;
        await ctx.newSession(); // what /new does, attached or not (session_before_switch)
      },
    });
  }

  pi.on("session_before_compact", async (event, ctx) => {
    const a = attached;
    if (event.reason !== "manual" || !a) return undefined;
    ui = ctx;
    note([`/compact went to ${a.title}: its agent compacts its context (/mj detach first to compact pi's)`]);
    await say(ctx, `/compact ${event.customInstructions ?? ""}`.trim());
    return { cancel: true };
  });

  // While attached, plain typed input is a prompt for the attached session.
  // Commands (/...) still go to pi; shell lines (!...) go to pi's shell, which
  // runs them in the session (above).
  // agent-face's `/face settings` has the attached session write its
  // project's own file: a command for its checkout, and no other session's.
  pi.events.on("mj:shell", (ask: unknown) => {
    const { session, command } = (ask ?? {}) as { session?: string; command?: string };
    const a = attached;
    if (!a || a.id !== session || typeof command !== "string" || !command.trim()) return;
    void shellInSession(a, command);
  });

  pi.on("input", async (event, ctx) => {
    if (event.source !== "interactive") return { action: "continue" };
    const text = event.text.trim();
    if (!text || text.startsWith("/") || text.startsWith("!")) return { action: "continue" };
    // (A console of one session has no agent of pi's own to talk to: what is
    // typed at pi's prompt is for the root session, which it attaches to again.)
    if (!attached && ROOT) {
      ui = ctx;
      if (!sessions.has(ROOT)) {
        notify(ctx, `mj: the root session ${short(ROOT)} is gone: nothing was sent`, "warning");
        return { action: "handled" };
      }
      await follow(ctx, ROOT, false);
      await say(ctx, event.text);
      return { action: "handled" };
    }
    if (!attached) return { action: "continue" };
    ui = ctx;
    await say(ctx, event.text);
    return { action: "handled" };
  });

  pi.registerEntryRenderer("mj-entry", (entry, { expanded }, theme) => {
    const data = entry.data as { session?: string; title: string; entry: Entry; officer?: string } | undefined;
    if (!data) return new Text(theme.fg("warning", "[mj] missing entry"), 0, 0);
    return {
      invalidate() {},
      render: (width: number) => entryLines(data.entry, theme, width, cleanName(data.title ?? ""), expanded, data.officer == null ? officerOf(data.session)?.title : cleanName(data.officer)),
    };
  });

  // A diff or diffstat, coloured; long ones show their start until Ctrl+O.
  pi.registerEntryRenderer("mj-diff", (entry, { expanded }, theme) => {
    const data = entry.data as { title: string; heading: string; text: string } | undefined;
    return {
      invalidate() {},
      render: (width: number) => {
        // (Changed files' text, from the daemon: cleaned whole first so multi-line sequences drop cleanly.)
        const all = cleanMessage(data?.text ?? "").split("\n").map(cleanLine);
        const shown = !expanded && all.length > 60 ? all.slice(0, 60) : all;
        const paint = (line: string) => {
          const tone = diffLineTone(line);
          return tone === "plain" ? line : theme.fg(tone as never, line);
        };
        return [
          truncateToWidth(theme.fg("accent", `± ${cleanName(data?.heading ?? "") || "diff"}`) + theme.fg("dim", ` · ${cleanName(data?.title ?? "")}`), width),
          ...shown.map((line) => truncateToWidth(`  ${paint(line)}`, width)),
          ...(shown.length < all.length ? [theme.fg("dim", `  … ${all.length - shown.length} more lines (Ctrl+O)`)] : []),
        ];
      },
    };
  });

  pi.registerEntryRenderer("mj-form", (entry, _options, theme) => {
    const data = entry.data as { title: string; heading: string; text: string } | undefined;
    const heading = sanitizeTerminalLine(data?.heading ?? "") || "A question";
    const entryTitle = sanitizeTerminalLine(data?.title ?? "");
    const text = sanitizeTerminalText(data?.text ?? "", { preserveNewlines: true });
    return {
      invalidate() {},
      render: (width: number) => [
        truncateToWidth(theme.fg("warning", `? ${heading}`) + theme.fg("dim", ` · ${entryTitle}`), width),
        ...new Markdown(text, 2, 0, getMarkdownTheme()).render(width),
      ],
    };
  });

  pi.registerEntryRenderer("mj-note", (entry, _options, theme) => {
    const data = entry.data as { lines: string[] } | undefined;
    return new Text(theme.fg("dim", (data?.lines ?? []).map((l, i) => (i ? cleanLine(l) : `◆ ${cleanLine(l)}`)).join("\n")), 0, 0);
  });

  // ---- for pi's model ---------------------------------------------------------

  /** A conversation's last `count` lines, as plain text. */
  function tail(entries: Entry[], count: number): string[] {
    const lines: string[] = [];
    for (const e of entries.sort((x, y) => x.id - y.id)) {
      const status = e.tool_status && !e.label.toLowerCase().includes(e.tool_status.toLowerCase()) ? ` (${e.tool_status})` : "";
      // (For a model, not a terminal: no escape of any kind, colour neither.)
      lines.push(cleanLine(`${e.glyph} ${e.label}${status}`), ...e.lines.map((l) => cleanLine(`  ${l}`)));
    }
    return lines.length > count ? lines.slice(-count) : lines;
  }

  pi.registerTool({
    name: "mj_peek",
    label: "Mjolnir peek",
    description:
      "Show the last lines of a Mjolnir session's conversation and what it is doing now, without waiting for its turn to end. " +
      "`session` is an id prefix (8+ hex characters) or part of the title, as `mj sessions` lists them.",
    promptSnippet: "Peek at the last lines of a running Mjolnir session's conversation",
    promptGuidelines: [
      "Use mj_peek to check on a long Mjolnir turn while it runs, instead of blocking on `mj wait` or reading the whole transcript.",
    ],
    parameters: Type.Object({
      session: Type.String({ description: "Session id prefix or part of its title" }),
      lines: Type.Optional(Type.Number({ description: "How many lines from the end (default 30)" })),
    }),
    async execute(_id, params, signal) {
      ensureFeed();
      await waitForSnapshot();
      const hit = resolve(params.session);
      if (typeof hit === "string") throw new Error(hit);
      const count = Math.max(1, Math.floor(params.lines ?? 30));
      const eff = effectiveAttention(hit);
      const asked = eff === "needs_input" ? await attentionTextNow(hit) : undefined;
      const head = `${short(hit.id)} ${hit.title} · ${phase(hit)}` +
        (hit.activity && !/^\[?idle\]?$/i.test(hit.activity) ? ` · ${hit.activity}` : "") +
        (eff === "needs_input" ? ` · waiting for an answer: ${asked ?? "a question"}` : "");
      let body: string[];
      try {
        const t = await daemon.request<Transcript>("GET", `/conversations/${hit.id}`, undefined, signal);
        body = tail(t.entries, count);
      } catch (e) {
        if (!(e instanceof HttpError) || (e.status !== 404 && e.status !== 409)) throw e;
        body = [e.status === 404 ? "(not running: its conversation is readable with `mj transcript`)" : "(changing state)"];
      }
      return { content: [{ type: "text", text: [cleanLine(head), ...body.map(cleanLine)].join("\n") }], details: { session: hit.id } };
    },
  });

  // The skill that teaches pi's model the `mj` CLI ships beside this file.
  pi.on("resources_discover", async () => ({
    skillPaths: [join(dirname(fileURLToPath(import.meta.url)), "skills")],
  }));

  /**
   * /new while attached hands the attachment to pi's new session through
   * this file: pi writes a session file only once it has a message of its
   * own, so the new session cannot read the old one's. One per pi process.
   */
  const handoffFile = join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "pi-mj", `new-${process.pid}.json`);

  interface Handoff {
    id: string;
    /** /new: continue after this entry. */
    committedThrough?: number;
    /** An attach on a clear screen: show its recent history, as attaching does. */
    fresh?: boolean;
    offer?: boolean;
  }

  function giveHandoff(handoff: Handoff): void {
    mkdirSync(dirname(handoffFile), { recursive: true });
    writeFileSync(handoffFile, JSON.stringify(handoff));
  }

  function takeHandoff(): Handoff | undefined {
    try {
      const got = JSON.parse(readFileSync(handoffFile, "utf8")) as Handoff;
      rmSync(handoffFile, { force: true });
      return got;
    } catch {
      return undefined;
    }
  }

  pi.on("session_start", async (event, ctx) => {
    ui = ctx;
    // Attach again to the session this pi session was attached to when it
    // last stopped (a /reload, or pi resumed later), without repeating the
    // conversation already written into the chat.
    let id: string | null = null;
    // The newest entry of each session already in the chat, over the whole
    // branch: attaching to a session again continues after it.
    const written = new Map<string, number>();
    for (const entry of ctx.sessionManager.getBranch() as { type: string; customType?: string; data?: unknown }[]) {
      if (entry.type !== "custom") continue;
      if (entry.customType === "mj-state") {
        id = (entry.data as { attached?: string | null } | undefined)?.attached ?? null;
      } else if (entry.customType === "mj-shell") {
        const shell = (entry.data as { command_id?: string } | undefined)?.command_id;
        if (shell) ranHereIds.add(shell);
      } else if (entry.customType === "mj-entry") {
        const data = entry.data as { session?: string; entry?: Entry } | undefined;
        if (data?.session && data.entry) {
          written.set(data.session, Math.max(written.get(data.session) ?? 0, data.entry.id));
        }
      }
    }
    // A new pi session made by /new while attached: the same session, its
    // context cleared, on a clear screen, after what the old chat showed.
    const carried = (event as { reason?: string }).reason === "new" ? takeHandoff() : undefined;
    if (carried?.fresh) {
      // An attach on a clear screen (freshScreen): attach as /mj attach does.
      const target = carried.id;
      void (async () => {
        ensureFeed();
        try {
          await waitForSnapshot();
        } catch (e) {
          return notify(ctx, `mj: could not attach: ${(e as Error).message}`, "warning");
        }
        if (!sessions.has(target)) return note([`the session ${short(target)} is gone`]);
        await follow(ctx, target, carried.offer ?? true);
      })();
      return;
    }
    if (carried) {
      id = carried.id;
      written.set(id, carried.committedThrough ?? 0);
      pi.appendEntry("mj-state", { attached: id });
    }
    // A console of one session (MJ_PI_ROOT): attached to it from the start.
    if (ROOT && THREAD_VIEW && !attached) {
      void (async () => {
        ensureFeed();
        try {
          await waitForSnapshot();
        } catch (e) {
          return notify(ctx, `mj: could not attach to the root session: ${(e as Error).message}`, "warning");
        }
        if (!sessions.has(ROOT)) return notify(ctx, `mj: the root session ${short(ROOT)} is gone`, "warning");
        await follow(ctx, ROOT, false);
      })();
      return;
    }
    if (!id || THREAD_VIEW) return;
    const committedThrough = written.get(id) ?? 0;
    const restore = id;
    void (async () => {
      ensureFeed();
      try {
        await waitForSnapshot();
      } catch (e) {
        return notify(ctx, `mj: could not attach again: ${(e as Error).message}`, "warning");
      }
      if (!sessions.has(restore)) return note([`the attached session ${short(restore)} is gone`]);
      await follow(ctx, restore, false, { committedThrough });
    })();
  });

  pi.on("session_shutdown", async () => {
    live = false;
    if (officersTimer) {
      clearInterval(officersTimer);
      officersTimer = undefined;
    }
    if (scopedRefreshTimer) {
      clearInterval(scopedRefreshTimer);
      scopedRefreshTimer = undefined;
    }
    scopedFeed.stop();
    returnStack.clear();
    navEpoch += 1;
    threadClose?.();
    workTimes.clear();
    settings.clear();
    toolDetails.clear();
    bellController.stop();
    completionAlertGate.stop();
    completionClassifier.stop();
    activityTracker.stop();
    decisionCards.clear();
    syncDecisionWatches();
    activeDecisionWatches.clear();
    pendingDismissals.clear();
    knownIgnoredSessions.clear();
    noticeBackoff.clear();
    initialSnapshotSeen = false;
    attentionWidgetShown = false;
    attentionWidgetRedraw = undefined;
    attentionWidgetHits = [];
    ui = undefined; // refresh, footer, alerts and dialogs all need it
    mapRedraw = undefined;
    widgetRedraw = undefined;
    for (const q of quiet.values()) if (q.timer) clearTimeout(q.timer);
    quiet.clear();
    clearAutoAskRetry();
    activeFormWatch?.stop();
    activeFormWatch = undefined;
    threadDialogHost = undefined;
    dockFlowHold.releaseAll();
    overlayGate.unmount();
    for (const shell of shells.values()) shell.fail(new Error("pi's session was replaced"));
    feed?.abort();
    feed = undefined;
    attached = undefined;
    announce();
    cursor = null;
    link = "connecting";
  });
}
