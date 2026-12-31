/**
 * HTTP + WebSocket API contract between the halugraph server, the web UI and the python
 * agent client (tools/cmd/halugraph-client). See docs/spec.md §5 for semantics.
 *
 * All mutating requests (POST/PUT/DELETE) MUST send `Content-Type: application/json` — except the asset
 * upload `PUT /api/assets` *(M3)*, which sends the raw bytes with a non-CORS-safelisted content type
 * (`application/octet-stream` or the file's own type; text/plain, multipart/form-data and
 * application/x-www-form-urlencoded → 415), so a cross-site page still cannot send it without a preflight.
 * Errors are returned as `ApiError` with a 4xx/5xx status.
 *
 * **Previews live on their own origin.** Generated apps (and their npm dependencies) must not be able to
 * call this API, so builds are served by a second listener of the same server on another port:
 * `ProjectInfo.previewBaseUrl` (e.g. `http://127.0.0.1:4748/preview/`). `CompileRecord.previewUrl` and
 * `CompileEvent.previewUrl` stay the *path* `/preview/<id>/` — resolve them against the preview origin:
 *
 *   new URL(record.previewUrl, project.previewBaseUrl).href   // → http://127.0.0.1:4748/preview/<id>/
 *   new URL('latest/', project.previewBaseUrl).href            // → the newest successful build
 *
 * The API origin answers `/preview/*` with a 302 to the preview origin (old links keep working), and it
 * refuses requests whose `Origin` is the preview origin (403) — a preview page cannot use the API. No-cors
 * requests of other origins (`<img>`, `fetch(…, {mode: 'no-cors'})`, no Origin header) are refused by
 * their Fetch Metadata (403), responses say `Cross-Origin-Resource-Policy: same-origin`, and the UI may
 * only be framed by itself (`frame-ancestors 'self'`).
 */
import type { AttoMessage } from './atto/contract';
import type { ConversationEntry, ConversationFrom } from './conversation';
import type {
  AgentTask,
  TaskState,
  AgentCli,
  AgentCliInfo,
  AgentEvent,
  AssetInfo,
  CommitInfo,
  CompileRecord,
  CompileState,
  ConversationState,
  Diagnostic,
  DiagnosticInput,
  DialogEntry,
  DialogInputSpec,
  DialogKind,
  DialogState,
  FileChange,
  GraphDoc,
  GraphChange,
  GraphEditChange,
  GraphEditOp,
  LogEntry,
  LogLevel,
  MessageEvent,
  MessageOrigin,
  MessageView,
  NodeTypeDef,
  NotificationEntry,
  NotificationLevel,
  ProjectInfo,
  ResolvedGraph,
  ServerState,
  TerminalInfo,
  TerminalShellKind,
  Via,
  StatusEntry,
  StatusState,
  HlgFile,
} from './types';
import type { DependencyStatus, DesktopOs } from './desktop';
import type { OfferedAi } from './offeredAgents';

export interface ApiError {
  error: string;
  /** Optional hint for humans / agents on how to fix the problem. */
  hint?: string;
  /** *(M7)* Machine-readable reason, e.g. a `GitErrorCode` from the git routes (spec §5.3, §13.8). */
  code?: string;
  /** Code `stale` (spec §5.5): what of a refused save changed on disk since its `base` (`hlg`: field names). */
  stale?: { graphs?: string[]; nodes?: string[]; hlg?: string[] };
  /** *(spec §13.3 Sign-up with a CD-Key)* The form field the problem is about (`key`, `login`, `password`), for the page's focus. */
  field?: string;
}

/** Header the python agent client sends on every request; marks the request as agent activity. */
export const AGENT_CLIENT_HEADER = 'x-halugraph-client';
/** *(tracked prompts, spec §6.7)* The halugraph terminal an agent request comes from: the session id in `HALUGRAPH_TERMINAL`. */
export const AGENT_TERMINAL_HEADER = 'x-halugraph-terminal';
export const AGENT_CLIENT_VALUE = 'agent';

// ---- project & files ------------------------------------------------------

/** GET /api/project */
export type ProjectResponse = ProjectInfo;
/** GET /api/state */
export type StateResponse = ServerState;

export interface EntryInfo {
  name: string;
  /** Project-relative file path. */
  file: string;
}

/** GET /api/graphs */
export interface GraphListResponse {
  graphs: EntryInfo[];
}
/** GET /api/nodes */
export interface NodeListResponse {
  nodes: (EntryInfo & { category?: string })[];
}

/** GET /api/graph?name=<name> */
export interface GraphResponse {
  name: string;
  file: string;
  text: string;
  graph: GraphDoc;
  diagnostics: Diagnostic[];
}
/**
 * PUT /api/graph?name=<name>  (writes the file, no commit). The UI learns about it through a
 * `{type:'files'}` WebSocket message. A new name that differs only in case from an existing graph
 * (`Main` next to `main`) → 409: it would collide on macOS / Windows file systems. *(M4)* A new name
 * Windows cannot store (a reserved device segment such as `con` / `aux.v2`, or a segment ending in a dot —
 * `nonPortableNameProblem` in names.ts) → 400, on every platform. Names are looked up by their exact
 * spelling (`Main` never finds `main.yml` on a case-insensitive disk). A file another program still holds
 * after the Windows retries → 409 "another program is holding the file" (spec §5.4).
 */
export interface PutGraphRequest {
  graph?: GraphDoc;
  /** Alternatively raw YAML text (written verbatim after a parse check). */
  text?: string;
}
/** PUT /api/graph response: the graph as now on disk. */
export interface PutGraphResponse extends GraphResponse {
  /** The file did not exist before. */
  created: boolean;
  /** The content on disk changed (false when identical content was already there). */
  changed: boolean;
}

/** GET /api/node?name=<name> */
export interface NodeResponse {
  name: string;
  file: string;
  text: string;
  nodeType: NodeTypeDef;
  diagnostics: Diagnostic[];
}
/** PUT /api/node?name=<name> (same rules as PUT /api/graph, incl. the case-collision 409 and the *(M4)* non-portable-name 400). */
export interface PutNodeRequest {
  nodeType?: NodeTypeDef;
  text?: string;
}
/** PUT /api/node response: the node type as now on disk. */
export interface PutNodeResponse extends NodeResponse {
  created: boolean;
  changed: boolean;
}

/** DELETE /api/graph?name= and DELETE /api/node?name= (404 when nothing was deleted). */
export interface DeleteEntityResponse {
  /** Project-relative files removed (both extensions when both existed). */
  deleted: string[];
}

/** GET /api/all — bulk load for the UI. */
export interface AllResponse {
  hlg: HlgFile;
  /** *(M3)* Every file in `assets/`. */
  assets?: AssetInfo[];
  graphs: Record<string, { file: string; text: string; graph: GraphDoc; diagnostics: Diagnostic[] }>;
  nodes: Record<string, { file: string; text: string; nodeType: NodeTypeDef; diagnostics: Diagnostic[] }>;
}

/**
 * POST /api/save — write everything given, delete what's listed, then `git add -A && git commit`.
 * Deletions happen first, so renaming `Main` → `main` in one save works; creating a name that differs
 * only in case from one that stays → 409; *(M4)* creating a name Windows cannot store → 400 (nothing is
 * written in either case).
 */
export interface SaveRequest {
  message?: string;
  graphs?: Record<string, GraphDoc>;
  nodes?: Record<string, NodeTypeDef>;
  deleted?: { graphs?: string[]; nodes?: string[] };
  /** Merged into the existing `.hlg`: only the fields given change (e.g. `{ main: 'synth' }`). */
  hlg?: Partial<HlgFile>;
  /** Nothing is written when a file changed since: 409 `stale` (spec §5.5). Without it a save overwrites. */
  base?: SaveBase;
}
/** What the sender last saw on disk (the files' text), for each name it writes or deletes. null = there was no such file. */
export interface SaveBase {
  graphs?: Record<string, string | null>;
  nodes?: Record<string, string | null>;
  hlg?: Partial<HlgFile>;
}
export interface SaveResponse {
  /** Full sha of the new commit, or null when there was nothing to commit. */
  commit: string | null;
  message: string;
  /** Project-relative files written / deleted. */
  written: string[];
  deleted: string[];
}

/** POST /api/graphs/edit: a batch of graph operations, applied in order, all or nothing. */
export interface GraphEditRequest {
  ops: GraphEditOp[];
  /** One line for the user, cut at 200 characters. */
  summary?: string;
}
export interface GraphEditResponse {
  /** Empty when nothing changed on disk. */
  changes: GraphEditChange[];
  /**
   * The problems this batch brought: in the changed graphs, the graphs that call them and the maps that link to them. Also
   * what it cost without being asked: `wires-removed` (of callers) and `comments-removed` (YAML comments of a file).
   */
  diagnostics: Diagnostic[];
  /** The user undid a change of the agent since: said once. */
  note?: string;
}

/** POST /api/graph-changes/undo (UI only): all of these changes, or none. */
export interface GraphChangeUndoRequest {
  ids: string[];
}
export interface GraphChangeUndoResponse {
  /** The undo, a change itself. */
  change: GraphChange;
}

/** GET /api/history?limit=50 */
export interface HistoryResponse {
  commits: CommitInfo[];
}

/** GET /api/validate[?graph=<name>] — validator + yaml diagnostics computed from disk. */
export interface ValidateResponse {
  diagnostics: Diagnostic[];
}

/** GET /api/resolved?name=<graph>[&compile=<id>] — resolved graph (from the compile snapshot when compile is given). */
export type ResolvedResponse = ResolvedGraph;

// ---- compile ----------------------------------------------------------------

/**
 * POST /api/compile (UI) — answers at once with the `queued` record. *(M2 addendum)* When a previous
 * successful compile's `app/` exists, the record first carries `preparingFrom` while that app is copied
 * into the new compile's `app/` in the background; the agent's `compile` event is queued only once the
 * copy ended (spec §5.6 "Seeded compile folders").
 */
export interface CompileRequest {
  /** Graph to compile; missing, null or "" → the `.hlg` main graph. */
  graph?: string;
}
/** Also the response of compile/start, compile/progress and compile/done. */
export interface CompileResponse {
  /** `previewUrl` (once succeeded) is a path: resolve it against `ProjectInfo.previewBaseUrl`. */
  compile: CompileRecord;
}
/** GET /api/compiles */
export interface CompileListResponse {
  compiles: CompileRecord[];
}
/** POST /api/compile/cancel (UI) */
export interface CompileCancelRequest {
  id: string;
}
export interface CompileCancelResponse {
  compile: CompileRecord;
  /**
   * True when it was queued / running and is now cancelled: a still-undelivered `compile` event is
   * withdrawn from the agent queue and a `cancel` event is queued. False otherwise (nothing queued).
   */
  cancelled: boolean;
}
/**
 * DELETE /api/compiles/<id> (UI) — delete a finished compile: its folder `agents/compiles/<id>/` (snapshot,
 * app, plan, log, record) and its build `agents/compiles/build/<id>/`. Unknown id → 404. Refused with 409
 * for a queued (incl. preparing) or running compile, for the build currently served as `latest`, for a
 * compile whose app is being copied into a new compile, for the `previous` of a queued/running compile (its
 * agent diffs against it), for a compile a request in flight has just chosen as `previous`, and while
 * another delete of it is running. Broadcasts `state` (the record is gone).
 */
export interface CompileDeleteResponse {
  /** The deleted compile's id. */
  deleted: string;
  /** Project-relative folders that were removed (those that existed). */
  removed: string[];
}
/**
 * *(agent compiles)* POST /api/compile/request (agent) — the agent requests a compile while it handles the artist's
 * typed `message` (spec §5.6 "Compiles the agent requests"); also the MCP tool `compile_request`. Refusals: 400 (a
 * graph that is unknown, invalid or has no App node; a reason that is not a string), 409 (no turn, working on a
 * compile, a generated message), 429 (a fifth request for one message), *(hosted)* 507 (the disk) — each with a hint.
 */
export interface CompileRequestRequest {
  /** Graph to compile; missing, null or blank → the `.hlg` main graph (what F5 compiles). */
  graph?: string | null;
  /** One line the artist reads (normalised; longer than 200 characters → the first 199 and `…`). */
  reason?: string;
}
/** *(agent compiles)* The answer to POST /api/compile/request (and the `structuredContent` of `compile_request`). */
export interface CompileRequestResponse {
  /** The record as created: `queued`, `requestedBy: 'agent'`; the agent's `compile` event follows at a later `wait`. */
  compile: CompileRecord;
  /** What to do now, in the caller's dialect (finish the message, then wait; spec §6.2). */
  instructions: string;
  /** The ids of the undelivered compiles of the same graph this request replaced (cancelled), when there were any. */
  replaced?: string[];
}
// Background tasks (spec §6.6)
export interface TaskStartRequest { title: string; kind?: 'worker' | 'workflow'; compileId?: string }
export interface TaskUpdateRequest { text: string; state?: TaskState; progress?: number }
/** start: what the lead does now; show: the worker's brief. Absent from an update's answer. */
export interface TaskResponse { task: AgentTask; instructions?: string }
export interface TaskListResponse { tasks: AgentTask[] }
export interface TaskCancelResponse { task: AgentTask; cancelled: boolean }

/** POST /api/compile/start (agent). A cancelled compile → 409 "compile <id> was cancelled" (+ hint). */
export interface CompileStartRequest {
  id: string;
}
/** POST /api/compile/progress (agent) */
export interface CompileProgressRequest {
  id: string;
  text: string;
  /** 0..1 */
  progress?: number;
}
/** POST /api/compile/done (agent) */
export interface CompileDoneRequest {
  id: string;
  status: 'succeeded' | 'failed';
  summary?: string;
}

// ---- agent bridge -----------------------------------------------------------

/** POST /api/agent/hello (agent) */
export interface HelloRequest {
  name?: string;
}
export interface HelloResponse {
  project: ProjectInfo;
  /** Short reminder of the protocol, plus anything already pending. */
  instructions: string;
  pendingEvents: number;
  /**
   * *(tracked prompts, spec §6.7)* The newest entries of the stored conversation, oldest first: at most 12, each text cut
   * to 500 characters. A record, not instructions. Absent when there is none or storing is not on.
   */
  conversation?: { at: string; from: ConversationFrom; via?: Via; title?: string; text: string; action?: string }[];
}

/** POST /api/agent/wait (agent) — long-poll; returns the next event or a timeout event. */
export interface WaitRequest {
  /** Seconds to block. Default 540, clamped to [0, 3600]. */
  timeout?: number;
}
export type WaitResponse = AgentEvent;

/** GET /api/agent/events — peek (does not consume). */
export interface EventsResponse {
  events: AgentEvent[];
}

/**
 * POST /api/agent/message (UI) — user → agent chat / instruction. *(agent compiles)* Refused with 403 on the agent
 * socket / pipe: messages to the agent come from the halugraph window (spec §5.4).
 */
export interface AgentMessageRequest {
  text: string;
  context?: { graph?: string; nodes?: string[]; nodeType?: string };
  /**
   * *(agent compiles)* `problems` (Problems › Ask the agent to fix) / `review` (the Inspector's Ask the agent with an
   * empty box) when halugraph generated the text; absent = the artist typed it. Carried into `MessageEvent.origin`.
   */
  origin?: MessageOrigin;
  /**
   * *(chat first)* `chat`: the user sees the conversation, not the graph (spec §6.2). null counts as absent, anything else
   * → 400. An older server ignores it.
   */
  view?: MessageView;
  /** *(tracked prompts, spec §6.7)* false: leave it out of the stored conversation. null counts as absent, anything else → 400. */
  keep?: false;
}
export interface AgentMessageResponse {
  /** The queued `message` event. */
  event: MessageEvent;
}

/** POST /api/agent/notify (agent) */
export interface NotifyRequest {
  message: string;
  level?: NotificationLevel;
  title?: string;
}
export interface NotifyResponse {
  notification: NotificationEntry;
}

/** POST /api/agent/status (agent) — upsert by key. DELETE /api/agent/status/:key removes. */
export interface StatusRequest {
  key: string;
  text: string;
  /** Default "busy". */
  state?: StatusState;
  progress?: number;
}
export interface StatusResponse {
  status: StatusEntry;
}

/** DELETE /api/agent/status/:key — 200 also for an unknown key (idempotent). */
export interface StatusDeleteResponse {
  removed: boolean;
}

/**
 * POST /api/agent/log (agent). Exactly `{text, level?}`: *(compile updates, spec §6.4)* a `compileId` in the
 * body is ignored — the server ties the line to the compile the agent is working on itself.
 */
export interface LogRequest {
  text: string;
  level?: LogLevel;
}
/** *(compile updates, spec §6.4)* During a compile `entry.compileId` names it (the line is a compile update). */
export interface LogResponse {
  entry: LogEntry;
}

// ---- diagnostics ------------------------------------------------------------

/**
 * POST /api/diagnostics (agent) — report problems to the errors window.
 *
 * A `port` given by name only (`{ side, name }`) gets its index from the graph on disk. When the graph,
 * node or port is unknown the stored `Diagnostic.port.index` is **-1**, meaning "unknown": show / match
 * the port by `port.name` then.
 */
export interface DiagnosticsPostRequest {
  diagnostics: DiagnosticInput[];
}
/** GET / POST /api/diagnostics. `port.index === -1` means the index is unknown (use `port.name`). */
export interface DiagnosticsResponse {
  diagnostics: Diagnostic[];
}
// GET /api/diagnostics → DiagnosticsResponse (agent/server-reported only)
// DELETE /api/diagnostics[?compileId=<id>]  → DiagnosticsClearResponse
// DELETE /api/diagnostics/:id               → DiagnosticDismissResponse (UI)

/** DELETE /api/diagnostics[?compileId=<id>] — clears agent diagnostics (optionally only one compile's). */
export interface DiagnosticsClearResponse {
  /** How many were removed. */
  removed: number;
  /** What is left. */
  diagnostics: Diagnostic[];
}
/** DELETE /api/diagnostics/:id — dismiss one; 200 also for an unknown id (idempotent). */
export interface DiagnosticDismissResponse {
  removed: boolean;
}

// ---- dialogs ----------------------------------------------------------------

/** POST /api/dialogs (agent) */
export interface DialogRequest {
  title: string;
  markdown: string;
  /** Defaults to ["OK"]. Must be non-empty strings. */
  actions?: string[];
  input?: DialogInputSpec | null;
  /**
   * *(Agent says, spec §6.3)* `ask` ("Agent asks") or `say` ("Agent says"); anything else → 400. Absent or null →
   * `say` when the dialog has exactly one action and no text field, else `ask`.
   */
  kind?: DialogKind | null;
  /** Seconds to block waiting for the answer (0 = return immediately). Clamped to [0, 3600]. */
  wait?: number;
}
export interface DialogResponse {
  dialog: DialogEntry;
  /**
   * *(tracked prompts, spec §6.7)* Only for an agent that reads an answer the user left out of the stored conversation
   * (`POST /api/dialogs` with `wait`, `GET /api/dialogs/:id`): do not write it into any file. The client's `ask` and the
   * MCP tool `ask_user` pass it on. *(assistants, spec §13.19)* Also, on a line before it, what an answer that came through
   * the user's assistant is worth.
   */
  hint?: string;
}
/** GET /api/dialogs — the open dialogs, oldest first. */
export interface DialogListResponse {
  dialogs: DialogEntry[];
}
// GET /api/dialogs/:id[?wait=<seconds>] → DialogResponse (long-poll until answered/cancelled or timeout)
// DELETE /api/dialogs/:id → cancel (agent)

/**
 * POST /api/dialogs/:id/answer (UI) → DialogResponse. *(assistants, spec §13.19)* With the header `x-halugraph-via` the answer
 * came through the user's assistant (as for POST /api/agent/message; `via` in a body → 400).
 */
export interface DialogAnswerRequest {
  action: string;
  text?: string;
  /** *(tracked prompts, spec §6.7)* false: leave the answer out of the stored conversation. null counts as absent, anything else → 400. */
  keep?: false;
}

// ---- the brief *(assistants, spec §13.19)* ---------------------------------------

/** Answered as `api`: what this project server can do for the user's own assistant. */
export const BRIEF_API = 2;

/** At most what an answer holds; texts in characters (code points). */
export const BRIEF_LIMITS = {
  /** Seconds `wait` may take. */
  wait: 15,
  /** UTF-8 of the whole answer. */
  bytes: 32 * 1024,
  messages: 5,
  replies: 5,
  questions: 5,
  text: 600,
  title: 200,
  choices: 8,
  choice: 80,
  /** The title and the text of `GET /api/brief/item`, each. */
  itemText: 4000,
} as const;

export interface BriefMessage {
  /** The id of its `message` event. */
  id: string;
  at: string;
  /**
   * `queued`: no agent has it yet; `working`; `needs-you`: a question of it is open; `done`: every agent that had it waits
   * again, and nothing started for the message is open; `lost`: its agent is gone, or was started anew, before it was done.
   */
  state: 'queued' | 'working' | 'needs-you' | 'done' | 'lost';
  via?: Via;
}

/** A notification of the agent, or a dialog it only wants read (`say`). */
export interface BriefReply {
  id: string;
  /** The message it belongs to. */
  to?: string;
  at: string;
  title?: string;
  text: string;
  /** The title or the text is longer: `GET /api/brief/item?id=`. */
  cut: boolean;
  level?: 'warning' | 'error';
  /** The user keeps it out of the project's files: store it nowhere. */
  leftOut?: true;
}

export interface BriefQuestion {
  /** The dialog's id, for `POST /api/dialogs/<id>/answer`. */
  id: string;
  to?: string;
  at: string;
  title?: string;
  text: string;
  cut: boolean;
  /** Exactly as an answer must give them. */
  choices: string[];
  /** Choices left out, because they are too many or too long: only the window has them. */
  moreChoices?: number;
  takesText: boolean;
  /** An answer with `x-halugraph-via` is refused (403 `page-only`). */
  pageOnly: boolean;
  leftOut?: true;
}

export interface BriefBuild {
  id: string;
  state: CompileState;
  graph: string;
  /** The message it was requested for. */
  to?: string;
  progress?: number;
  /** What it does now, or how it ended. */
  note?: string;
  requestedAt: string;
  finishedAt?: string;
}

/** GET /api/brief[?since=<cursor>][&wait=<0-15>] (the user's side) */
export interface BriefResponse {
  api: typeof BRIEF_API;
  /** The project's name in `.hlg`. */
  project: string;
  agent: {
    /** `none`: not connected; `waiting`: for the next event; `quiet`: at work, without a sign for 5 minutes or longer. */
    state: 'none' | 'waiting' | 'working' | 'quiet';
    name?: string;
    quietMinutes: number;
  };
  /** The newest ones, oldest first; those of assistants before others. */
  messages: BriefMessage[];
  /** The newest ones, oldest first; with `since` only what came after it. */
  replies: BriefReply[];
  moreReplies: number;
  /** Open ones, oldest first. */
  questions: BriefQuestion[];
  moreQuestions: number;
  /** The one that runs, else the queued one that is next, else the newest. */
  build: BriefBuild | null;
  /** Errors in the graphs and those the agent reported. */
  problems: number;
  /** Changes on disk that no commit has. */
  unsaved: boolean;
  /** The project is open in a window, which may hold edits that are not on disk yet. */
  pageOpen: boolean;
  cursor: string;
  /** Something is new since `since` (without it: always true). */
  changed: boolean;
  /** `since` is of an earlier run of this server: its messages are gone, and everything here counts as new. */
  reset?: true;
}

/** GET /api/brief/item?id=<id of a reply or a question> → 404, code `unknown-item`, once the server no longer has it. */
export interface BriefItemResponse {
  api: typeof BRIEF_API;
  item: ({ kind: 'reply' } & BriefReply) | ({ kind: 'question'; state: DialogState } & BriefQuestion);
}

// ---- stored conversation *(tracked prompts, spec §6.7)* -----------------------
// The three routes answer 403 on the agent socket / pipe, like POST /api/agent/message.

/** GET /api/conversation (UI): the newest entries, oldest first. Empty unless the choice is `on`. */
export interface ConversationResponse {
  entries: ConversationEntry[];
  /** Older entries exist in `agents/conversation/`. */
  more: boolean;
}

/** POST /api/conversation (UI): the user's choice for this copy of the project. 409 without a git repository. */
export interface ConversationChoiceRequest {
  store: boolean;
}
export interface ConversationChoiceResponse {
  conversation: ConversationState;
}

/**
 * POST /api/conversation/delete (UI). Exactly one of the two, else 400; an id no file here holds → 404
 * (`ConversationDeleteNotFound`); the folder is a link, or a file too large to read may hold the id → 409. After any other
 * answer than 200 and 404 the live entry is still there.
 */
export type ConversationDeleteRequest = { id: string } | { all: true };
export interface ConversationDeleteResponse {
  /** Entries deleted by id, or files deleted by `all`. */
  deleted: number;
  /**
   * A commit of this copy holds one of the changed files (`all`: anything of the folder), undone and amended commits
   * included: deleting does not take the text out of the history. Also true when git cannot say.
   */
  inHistory: boolean;
}
/** The 404 of a delete by id: nothing was deleted from the files. */
export interface ConversationDeleteNotFound extends ApiError {
  /** A commit of this copy holds the folder, so an earlier commit or another branch may still have the message. */
  inHistory: boolean;
}

// ---- lifecycle ----------------------------------------------------------------

/** POST /api/shutdown — answered first, then the server stops. */
export interface ShutdownResponse {
  ok: true;
}

// ---- WebSocket (/ws), server → UI only --------------------------------------

// ---------------------------------------------------------------------------
// Attachments / assets (M3, spec §12)
// ---------------------------------------------------------------------------

/**
 * PUT /api/assets?name=<original file name> (UI) — body: the raw bytes (see the header comment for the
 * content type rule). Stores the file content-addressed in `assets/` (not committed until a saved graph
 * references it) and answers its facts. The same bytes and name → the same `file` (`existed: true`); the same
 * bytes under a name differing only in case → the existing file's spelling. `name` missing / blank / given
 * twice / over 1024 characters → 400; over the size limit (`ProjectInfo.maxAttachmentBytes`, default 50 MB,
 * `--max-attachment-mb`) → 413; a CORS-safelisted, missing or malformed content type → 415; disk full → 507.
 * The MIME type is sniffed from the bytes (the declared type is only a fallback).
 */
export interface AssetUploadResponse extends AssetInfo {
  /** true when this exact file was already in `assets/`. */
  existed: boolean;
}

/**
 * GET /api/assets (UI, agent) — every content-addressed file in `assets/` (sorted) and where the graphs on
 * disk reference it (a reference in another Unicode form or case counts).
 */
export interface AssetListResponse {
  assets: (AssetInfo & { referencedBy: { graph: string; node: string; name: string }[] })[];
}

/**
 * GET|HEAD /api/assets/<file name> — the bytes: sniffed Content-Type, `X-Content-Type-Options: nosniff`,
 * `Content-Security-Policy: sandbox; frame-ancestors 'self'` for everything except raster images, audio,
 * video and fonts, `ETag: "<sha256>"`, immutable caching, Range support. Only listed files directly inside
 * `assets/`; anything else (traversal in any encoding, symlinks) → 404. Error answers are JSON, `no-store`.
 */

/**
 * POST /api/assets/cleanup {files?} (UI) — delete unreferenced files from `assets/` (all of them, or the
 * listed ones) and commit the removal of tracked ones (alone). A listed file a graph on disk references →
 * 409 "<file> is still used"; one a graph file with errors (or an ignored graph file) mentions → 409
 * "<file> may still be used"; unknown → 404; not an asset path → 400. Nothing is deleted on an error.
 */
export interface AssetCleanupRequest {
  files?: string[];
}
export interface AssetCleanupResponse {
  removed: string[];
  /** Commit of the removal, or null when nothing tracked was removed. */
  commit: string | null;
}

// ---------------------------------------------------------------------------
// Terminals & agent launcher (M5, spec §11)
// ---------------------------------------------------------------------------
//
// Terminal routes are guarded twice: the usual Origin/Host checks, AND a per-launch secret token that the
// server embeds in every UI page it serves over TCP (index.html, app routes, the "UI not built" page; never
// cached) as <meta name="halugraph-terminal-token" content="…">. REST calls send it as the header
// `x-halugraph-terminal-token`; the WebSocket as exactly one query `?token=`. Missing / wrong → 403.
// Terminal routes never answer on the agent socket / pipe (404) and never on the preview origin. When
// terminals are unavailable (ProjectInfo.terminal.available false) /api/terminals* and the WebSocket answer
// 503 with the reason as hint; /api/agents/* need only TCP + the token (listing CLIs works without terminals).

/** GET /api/terminals (UI) */
export interface TerminalListResponse {
  terminals: TerminalInfo[];
}
/** POST /api/terminals (UI) — open a terminal in the project root. */
export interface TerminalCreateRequest {
  /** Default: the user's login shell ($SHELL) on POSIX; Git Bash if installed, else PowerShell (else cmd), on Windows. */
  shell?: TerminalShellKind;
  /** Whole numbers 1…1000 (else 400). */
  cols: number;
  rows: number;
}
export interface TerminalCreateResponse {
  terminal: TerminalInfo;
}
/** DELETE /api/terminals/<id> (UI) — kill the process tree (answered once it is dead) and forget the session; its sockets close with 1000. */
export interface TerminalDeleteResponse {
  deleted: string;
}
/** GET /api/agents/available[?refresh=1] (UI) — which agent CLIs are on the server's PATH (cached ~10 s; `refresh` looks again). */
export interface AgentsAvailableResponse {
  agents: AgentCliInfo[];
  /**
   * *(M7, zip; spec §11.6, §13.15 Agent files)* Hosted project servers only, and only while the project holds an
   * agent-files record: it was imported (from a `.zip` or from GitHub) with agent files that differ from halugraph's
   * own. A local server never sends it. Untrusted on the page: shape-check it (`asAgentFilesInfo`, zipRules.ts).
   */
  agentFiles?: AgentFilesInfo;
  /**
   * *(brands, spec §13.18)* Only on a site whose brand lists its AIs: that list. `agents` then has only the programs it needs
   * (OpenCode for `opencode` or `site`), and `POST /api/agents/launch` refuses the others.
   */
  offered?: OfferedAi[];
  /**
   * *(auto start, spec §13.17)* Hosted only: `POST /api/agents/launch` with `auto: true` would be accepted now. Absent: this server
   * does not start halugraph AI by itself (an older one, a local one, or the reasons listed there); the page then never asks.
   */
  autoStart?: true;
}
/**
 * *(auto start, spec §13.17)* POST /api/agents/auto-start (UI, hosted only; the launcher's guard): whether halugraph AI may start by
 * itself in this project, kept in the clone's git config, so that it holds for every browser of the user. A launch sets it too:
 * halugraph AI by hand → true, anything else → false. A local server answers 404.
 */
export interface AutoStartRequest {
  allowed: boolean;
}
export interface AutoStartResponse {
  allowed: boolean;
}
/**
 * *(M7, zip; spec §13.15 Agent files)* Agent files (settings, MCP configuration, rules, instructions, the procedures and
 * the client) that differ from every version halugraph has seeded. `changed`: at most 20 project paths in path order;
 * `count`: all of them. On a hosted page (`AgentsAvailableResponse.agentFiles`) also where the project came from, and
 * `unknown: true` when the record exists but cannot be read (then `changed` is empty and `count` 0). Also the download
 * check's `CloudZipCheckResponse.agentFiles` (src/shared/cloudApi.ts), without `source`.
 */
export interface AgentFilesInfo {
  changed: string[];
  count: number;
  /** `pull`: *(auto start)* a pull brought them. */
  source?: 'upload' | 'github' | 'pull';
  unknown?: true;
}
/**
 * *(M7, zip; spec §11.6)* POST /api/agents/agent-files/dismiss `{}` (UI, hosted only; the launcher's guard) — **Hide this
 * note**: removes the project's agent-files record. A local server answers 404.
 */
export interface AgentFilesDismissResponse {
  ok: true;
}
/**
 * POST /api/agents/launch (UI) — open a terminal running the agent CLI with the standard first prompt
 * ("Read AGENTS.md and strictly follow it."; *(OpenCode)* `--prompt "<prompt>"`, or none while no model is set
 * up — `AgentCliInfo.firstPrompt`, checked again at launch time) inside the default shell, so the tab stays usable
 * after the agent exits. 409 when that CLI is not found / outdated (re-checked without the cache; hint says how to
 * install / update). The command is typed into the shell once its prompt is out (spec §11.2, §11.6).
 */
export interface AgentLaunchRequest {
  agent: AgentCli;
  /** 1…1000 (else 400). */
  cols: number;
  /** 1…500 (else 400). */
  rows: number;
  /**
   * *(halugraph AI, spec §11.6, §13.17)* `halugraph`: start OpenCode with halugraph AI — the typed line is
   * `/tmp/halugraph-ai/opencode --prompt "Read AGENTS.md and strictly follow it."` (POSIX shells; hosted terminals are
   * bash), always with the first prompt. Only with `agent: 'opencode'` (else 400); another value → 400; 409 when
   * this project server has no halugraph AI (`AgentCliInfo.halugraphAi` absent) or the default shell is not POSIX.
   */
  ai?: 'halugraph';
  /**
   * *(auto start, spec §13.17)* The page starts halugraph AI by itself, nobody clicked. Only with `ai: 'halugraph'` (else 400). At most
   * one is accepted in a run of the project server; 409 (code `auto-start-refused`) when an agent was launched or heard in this
   * run, the project has an agent-files note, or the user chose something else for it.
   */
  auto?: true;
  /**
   * *(halugraph AI)* The model to start with, one of `AgentCliInfo.halugraphAi.models` or its `local.model`; only with `ai`. Absent: the
   * default, always a Gemini model, so whoever wants the local one has to name it. One that this workspace does not offer → 409, never
   * another in its place; the local one together with `auto` → 409 (`auto-start-refused`).
   */
  aiModel?: string;
}
export interface AgentLaunchResponse {
  terminal: TerminalInfo;
  /**
   * *(OpenCode, spec §11.3 / §11.6)* false: the typed line carries no first prompt — OpenCode without a model set
   * up at launch time (the model is checked again then, so this can differ from `AgentCliInfo.firstPrompt`);
   * absent: it does.
   */
  firstPrompt?: false;
  /** *(halugraph AI)* Echoes the request's `ai`: the terminal runs OpenCode with halugraph AI (`TerminalInfo.ai`). */
  ai?: 'halugraph';
  /** *(halugraph AI)* The model it was started with (`TerminalInfo.aiModel`). */
  aiModel?: string;
}

/**
 * WebSocket /ws/terminal/<id>?token=<t> (UI). Binary frames both ways carry raw PTY bytes (UTF-8).
 * Text frames are JSON control messages:
 *   client → server: { type: 'resize', cols, rows }   (debounced by the client; equal sizes are not sent)
 *   server → client: { type: 'replay', phase: 'start' | 'end' }   — on attach, the WHOLE replay buffer (the
 *                    last ~1 MiB of output, in binary frames of ≤ 64 KiB) is sent between these; the client
 *                    must NOT answer terminal queries found in it (drop xterm's onData until it has parsed it)
 *                  | { type: 'exit', code: number | null, signal: string | null }   (also right after replay
 *                    end for a session that already exited)
 *                  | { type: 'title', title: string }
 * Several clients may attach to one session (e.g. two browser tabs); input from any is written. Frames from
 * the client are limited to 1 MiB (the UI splits input at 256 KiB); clients are pinged every 30 s. See spec
 * §11.3.
 */
export type TerminalControlMessage =
  | { type: 'resize'; cols: number; rows: number }
  | { type: 'replay'; phase: 'start' | 'end' }
  | { type: 'exit'; code: number | null; signal: string | null }
  | { type: 'title'; title: string };

/** Name of the <meta> tag carrying the terminal token in the UI's index.html. */
export const TERMINAL_TOKEN_META = 'halugraph-terminal-token';
/** Header carrying the terminal token on REST terminal routes. */
export const TERMINAL_TOKEN_HEADER = 'x-halugraph-terminal-token';

// ---------------------------------------------------------------------------
// MCP transport (M6, spec §6.5)
// ---------------------------------------------------------------------------
//
// The project's relay (tools/cmd/halugraph-mcp.mjs, started by the agent CLI as `node tools/cmd/halugraph-mcp.mjs`)
// opens `GET /mcp` with `Connection: Upgrade` + `Upgrade: halugraph-mcp` on the agent socket / named pipe (TCP
// fallback with the §5.3 Host / Origin checks). The server answers `101 Switching Protocols`; from then on the
// connection carries MCP's stdio framing — one JSON-RPC 2.0 message per line (UTF-8, `\n`, at most 11 MB), both
// directions — and the server is the MCP server for that connection. The relay never interprets the protocol.
// Only agents connect: an upgrade with any `Origin` or `Sec-Fetch-*` header → 403; a plain request to `/mcp`
// without the upgrade → 426 (spec §5.3, §5.4, §6.5). The relay mirrors these constants (it cannot import this
// file) and is frozen in every project: change none of them, and never drop a protocol version.

/** Path of the MCP upgrade endpoint. */
export const MCP_PATH = '/mcp';
/** Value of the `Upgrade` header the relay sends. */
export const MCP_UPGRADE_PROTOCOL = 'halugraph-mcp';
/** Request header with the relay's generation (`1` since M6), so the server can tell relay generations apart. */
export const MCP_RELAY_HEADER = 'x-halugraph-relay';
/**
 * Request header with the relay's view of its environment, as JSON (only these keys, all optional):
 * `{ "autoBackgroundMs": "<CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS>", "toolTimeoutSec": "<HALUGRAPH_MCP_TOOL_TIMEOUT_SEC>" }`.
 * The relay always sends it (`{}` when neither is set), each value cut to 64 characters, in printable ASCII. The
 * server reads it as untrusted input (at most 1 KB, a number or a string of ≤ 64 characters per key, anything
 * else = not reported) and, with the client's `clientInfo.name`, caps the blocking tools (`wait_for_event`,
 * `ask_user`, `show_dialog`, `dialog_wait`) below the client's own limits (spec §6.5).
 */
export const MCP_ENV_HEADER = 'x-halugraph-mcp-env';
/**
 * MCP protocol versions the server negotiates (newest first); anything else is answered with the first (never a
 * 2026-era version: `server/discover` gets -32601, so such a client falls back to `initialize`). Seeded relays
 * echo these offline, so a version is never removed (spec §6.5).
 */
export const MCP_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const;

export type WsMessage =
  | { type: 'state'; state: ServerState }
  | { type: 'files'; changes: FileChange[] }
  | { type: 'notification'; notification: NotificationEntry }
  | { type: 'saved'; commit: string | null; message: string }
  | { type: 'compile'; compile: CompileRecord }
  | AttoMessage;

// ---------------------------------------------------------------------------
// Push, pull and activity (M7, spec §13.8, §13.4) — the same routes locally and in the cloud
// ---------------------------------------------------------------------------

/** Why a git operation was refused or failed (`ApiError.code`, `GitOperation.error.code`). */
export type GitErrorCode =
  | 'no-git'
  | 'no-remote'
  | 'no-target'
  | 'detached-head'
  | 'nothing-to-push'
  | 'busy'
  | 'rejected'
  | 'auth-required'
  | 'auth-failed'
  | 'dirty'
  | 'merge-conflict'
  | 'repo-missing'
  | 'not-a-project'
  | 'full'
  | 'timeout'
  | 'failed';

/** `GET /api/git/remote`. */
export interface GitRemoteInfo {
  /** Current branch; null when HEAD is detached or there is no repository. */
  branch: string | null;
  /** Full sha of HEAD; null without commits. */
  head: string | null;
  /** The repository's top folder (POSIX separators) and whether it encloses the project (spec §2.2). */
  repoRoot: string | null;
  nested: boolean;
  /** The remote a push goes to (local mode); null when none. In the cloud: "github". */
  remote: string | null;
  /** That remote's URL with any credentials stripped; in the cloud the target's https URL. */
  url: string | null;
  /** The remote-tracking ref of the branch, e.g. "origin/main" or "github/main"; null when none. */
  upstream: string | null;
  /** Commits ahead / behind the remote-tracking ref (no fetch); null without one. */
  ahead: number | null;
  behind: number | null;
  /** Files with uncommitted changes (they are not pushed). */
  uncommitted: number;
  /**
   * *(tracked prompts, spec §13.8)* A commit that HEAD reaches holds the stored conversation, so a push sends it. Absent:
   * no commit yet, git could not say, or an older server.
   */
  conversation?: boolean;
  /** The last finished push of this server (or of the gateway, in the cloud). */
  lastPush?: GitPushResult & { at: string };
  /** *(cloud)* The project's GitHub target; absent locally. */
  github?: {
    /** null when no repository is bound yet (Push opens the dashboard's picker). */
    target: { owner: string; repo: string; htmlUrl: string } | null;
    /** Whether the session holds a usable user token; else the UI sends the user to `authorizeUrl`. */
    authorized: boolean;
    authorizeUrl?: string;
    /** The dashboard page where a target is bound. */
    targetUrl: string;
  };
}

/** `POST /api/git/remote` (local mode only). */
export interface GitRemoteSetRequest {
  url: string;
  /** Default "origin". */
  name?: string;
}

/** `POST /api/git/push`. */
export interface GitPushRequest {
  /** Push to a new branch `halugraph/<yyyymmdd-hhmm>` instead (after a rejected push). */
  asNewBranch?: boolean;
}

/** `POST /api/git/pull`. `bundle` / `branch` only in hosted mode from a loopback peer (spec §13.8). */
export interface GitPullRequest {
  bundle?: string;
  branch?: string;
}

export interface GitPushResult {
  /** false when the remote already had this commit. */
  pushed: boolean;
  remote: string;
  branch: string;
  /** The remote branch's sha before the push; null for a new branch. */
  from: string | null;
  to: string;
  /** A page for the pushed branch, when known (GitHub). */
  url?: string;
}

export interface GitPullResult {
  /** false when there was nothing new. */
  merged: boolean;
  fastForward: boolean;
  /** HEAD after the pull. */
  head: string;
}

/** A push / pull / import in progress or finished (`GET /api/git/operations/<id>`); kept 1 h after it ends. */
export interface GitOperation {
  id: string;
  kind: 'push' | 'pull' | 'import';
  state: 'running' | 'done' | 'failed';
  startedAt: string;
  endedAt?: string;
  /** Latest human-readable progress line ("Counting objects…", "Uploading 3.1 MB…"). */
  progress?: string;
  result?: GitPushResult | GitPullResult;
  error?: { code: GitErrorCode; message: string; hint?: string };
}

/** `GET /api/activity` — read by the cloud supervisor every 60 s (spec §13.4). */
export interface ActivityResponse {
  /** Last terminal input or output of any session; null when none. */
  lastIoAt: string | null;
  /** Last agent request other than hello / ping / wait / list_events / wait_for_event (client or MCP); null when none. */
  lastAgentActivityAt: string | null;
  /** A compile is queued or running. */
  compileActive: boolean;
  /** Open UI WebSocket connections (`/ws`). */
  uiClients: number;
}

// ---------------------------------------------------------------------------
// Desktop packages (installers, spec §14)
// ---------------------------------------------------------------------------

/** *(installers)* A link to an official page (spec §14.2: every link opens it; nothing is downloaded or run). */
export interface DependencyLink {
  /** `Get Node.js`, or for the agent row the agent's name (`Claude Code`). */
  label: string;
  url: string;
}

/** *(installers)* One row of the dependency report (spec §14.2): `node`, `git`, `python`, or the one `agent` row. */
export interface DependencyRow {
  id: 'node' | 'git' | 'python' | 'agent';
  /** `Node.js 22 or newer`, `Git`, `Python 3.8 or newer`, `an AI agent` (`dependencyLabel`, `DESKTOP_TEXT.agentRowLabel`). */
  label: string;
  /** true for node / git / python; false for the agent row (recommended, not required). */
  required: boolean;
  /** `ok`, `missing`, or `old` (below the minimum). */
  status: DependencyStatus;
  /** What was found: a version (`22.20.0`); for the agent row the agents found (`Claude Code 2.1.76, Codex 0.159.3`). */
  found?: string;
  /** Why halugraph needs it (§14.2 "why"). */
  why: string;
  /** A problem beyond missing / old, e.g. `DESKTOP_TEXT.gitBashMissing`; the row is then `missing`. */
  problem?: string;
  /** The official pages for this computer's OS (`dependencyLink`): one, or three for the agent row. */
  links: DependencyLink[];
}

/** *(installers)* GET /api/dependencies[?refresh=1] and `halugraph check --json` (spec §14.2). */
export interface DependencyReport {
  /** node, git, python, agent — in this order. */
  rows: DependencyRow[];
  /** Every required row is ok (`halugraph check` exits 0). */
  ok: boolean;
  /** The OS the links and notes were chosen for. */
  os: DesktopOs;
  /** ISO time of the check (once per server start, again with `?refresh=1`). */
  checkedAt: string;
}

/** *(installers)* The start page (spec §14.6): GET /start/api/folders?path=<abs> — subfolders only, sorted. */
export interface StartFoldersResponse {
  path: string;
  /** null at a file-system root. */
  parent: string | null;
  folders: string[];
}

/** *(installers)* GET /start/api/recent — the folders of `recent.json` that still exist, newest first. */
export interface StartRecentResponse {
  folders: string[];
}

/** *(installers)* POST /start/api/open. */
export interface StartOpenRequest {
  path: string;
  /** A folder to create inside `path` first (§10's portable-name rules). */
  newFolder?: string;
  /** The user answered the question (`confirmYes`). */
  confirm?: true;
}

/** *(installers)* POST /start/api/open → 200: the project's URL (also of an instance already running). */
export interface StartOpenResponse {
  url: string;
}

/** *(installers)* POST /start/api/open → 409: the folder needs the question; `ask` is the filled confirm text. 400 is an `ApiError`. */
export interface StartOpenAsk {
  ask: string;
}

// ---------------------------------------------------------------------------
// Cloud mode UI constants (M7, spec §13.6)
// ---------------------------------------------------------------------------

/** Meta tag the gateway injects into the project page: the browser storage scope "<userId>.<projectId>". */
export const STORAGE_SCOPE_META = 'halugraph-storage-scope';
/**
 * *(brands, spec §13.18)* The gateway's meta on a project page of a brand with an `agents` list: the ids of the offered AIs,
 * separated by spaces, in the brand's order (empty: none). Absent = no list, everything is offered.
 */
export const OFFERED_META = 'halugraph-offered-ais';
/** WebSocket close codes the gateway uses on proxied sockets. */
export const WS_CLOSE_SIGNED_OUT = 4401;
export const WS_CLOSE_ACCESS_REMOVED = 4403;
export const WS_CLOSE_WORKSPACE_STOPPING = 4503;

