/**
 * HTTP + WebSocket API contract between the vibegraph server, the web UI and the python
 * agent client (tools/cmd/vibegraph-client). See docs/spec.md §5 for semantics.
 *
 * All mutating requests (POST/PUT/DELETE) MUST send `Content-Type: application/json`.
 * Errors are returned as `ApiError` with a 4xx/5xx status.
 */
import type {
  AgentEvent,
  CommitInfo,
  CompileRecord,
  Diagnostic,
  DiagnosticInput,
  DialogEntry,
  DialogInputSpec,
  FileChange,
  GraphDoc,
  LogLevel,
  NodeTypeDef,
  NotificationEntry,
  NotificationLevel,
  ProjectInfo,
  ResolvedGraph,
  ServerState,
  StatusEntry,
  StatusState,
  VgFile,
} from './types';

export interface ApiError {
  error: string;
  /** Optional hint for humans / agents on how to fix the problem. */
  hint?: string;
}

/** Header the python agent client sends on every request; marks the request as agent activity. */
export const AGENT_CLIENT_HEADER = 'x-vibegraph-client';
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
/** PUT /api/graph?name=<name>  (writes the file, no commit) */
export interface PutGraphRequest {
  graph?: GraphDoc;
  /** Alternatively raw YAML text (written verbatim after a parse check). */
  text?: string;
}

/** GET /api/node?name=<name> */
export interface NodeResponse {
  name: string;
  file: string;
  text: string;
  nodeType: NodeTypeDef;
  diagnostics: Diagnostic[];
}
/** PUT /api/node?name=<name> */
export interface PutNodeRequest {
  nodeType?: NodeTypeDef;
  text?: string;
}

/** GET /api/all — bulk load for the UI. */
export interface AllResponse {
  vg: VgFile;
  graphs: Record<string, { file: string; text: string; graph: GraphDoc; diagnostics: Diagnostic[] }>;
  nodes: Record<string, { file: string; text: string; nodeType: NodeTypeDef; diagnostics: Diagnostic[] }>;
}

/** POST /api/save — write everything given, delete what's listed, then `git add -A && git commit`. */
export interface SaveRequest {
  message?: string;
  graphs?: Record<string, GraphDoc>;
  nodes?: Record<string, NodeTypeDef>;
  deleted?: { graphs?: string[]; nodes?: string[] };
  vg?: VgFile;
}
export interface SaveResponse {
  /** Full sha of the new commit, or null when there was nothing to commit. */
  commit: string | null;
  message: string;
  /** Project-relative files written / deleted. */
  written: string[];
  deleted: string[];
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

/** POST /api/compile (UI) */
export interface CompileRequest {
  /** Graph to compile; defaults to the main graph. */
  graph?: string;
}
export interface CompileResponse {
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
/** POST /api/compile/start (agent) */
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

/** POST /api/agent/message (UI) — user → agent chat / instruction. */
export interface AgentMessageRequest {
  text: string;
  context?: { graph?: string; nodes?: string[]; nodeType?: string };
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

/** POST /api/agent/log (agent) */
export interface LogRequest {
  text: string;
  level?: LogLevel;
}

// ---- diagnostics ------------------------------------------------------------

/** POST /api/diagnostics (agent) — report problems to the errors window. */
export interface DiagnosticsPostRequest {
  diagnostics: DiagnosticInput[];
}
export interface DiagnosticsResponse {
  diagnostics: Diagnostic[];
}
// GET /api/diagnostics → DiagnosticsResponse (agent/server-reported only)
// DELETE /api/diagnostics[?compileId=<id>]  → clears agent diagnostics (optionally only one compile's)
// DELETE /api/diagnostics/:id               → dismiss one (UI)

// ---- dialogs ----------------------------------------------------------------

/** POST /api/dialogs (agent) */
export interface DialogRequest {
  title: string;
  markdown: string;
  /** Defaults to ["OK"]. Must be non-empty strings. */
  actions?: string[];
  input?: DialogInputSpec | null;
  /** Seconds to block waiting for the answer (0 = return immediately). Clamped to [0, 3600]. */
  wait?: number;
}
export interface DialogResponse {
  dialog: DialogEntry;
}
// GET /api/dialogs/:id[?wait=<seconds>] → DialogResponse (long-poll until answered/cancelled or timeout)
// DELETE /api/dialogs/:id → cancel (agent)

/** POST /api/dialogs/:id/answer (UI) */
export interface DialogAnswerRequest {
  action: string;
  text?: string;
}

// ---- WebSocket (/ws), server → UI only --------------------------------------

export type WsMessage =
  | { type: 'state'; state: ServerState }
  | { type: 'files'; changes: FileChange[] }
  | { type: 'notification'; notification: NotificationEntry }
  | { type: 'saved'; commit: string | null; message: string }
  | { type: 'compile'; compile: CompileRecord };
