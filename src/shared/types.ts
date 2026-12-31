/**
 * halugraph shared data model.
 *
 * This file is THE contract between the shared model library, the server, the UI and
 * (via JSON) the python agent client. See docs/spec.md for the prose version.
 * Everything here is plain data (JSON-serializable).
 */

// ---------------------------------------------------------------------------
// Project files
// ---------------------------------------------------------------------------

/** Contents of the `.hlg` marker file at the project root (YAML). */
export interface HlgFile {
  /** halugraph version that created / last migrated the project, e.g. "0.1.0". */
  halugraph: string;
  /** Human project name. */
  name: string;
  /** Free-form description of what the user is building. */
  description: string;
  /** Name of the entry graph (graphs/<main>.yml). Default "main". */
  main: string;
  /** ISO timestamp of initialization. */
  created?: string;
  /** Unknown keys, preserved on round-trip. */
  extra?: Record<string, unknown>;
}

export type Side = 'input' | 'output';

/**
 * A port on a node instance. `connection` is always normalized to an array of link
 * strings in memory (YAML allows a single string, a list, or "" / missing for none).
 * Link syntax: `<nodeId>.<portName>` or `<nodeId>.#<index>` when the peer port has no name.
 */
export interface Port {
  name: string;
  connection: string[];
  /** Optional free-form note about the port (kept on round-trip). */
  description?: string;
  /** Unknown port keys (e.g. an agent's `type:` hint), preserved on round-trip. */
  extra?: Record<string, unknown>;
}

export interface Position {
  x: number;
  y: number;
}

/** One node instance inside a graph file. */
export interface GraphNode {
  /** Unique within the graph. Matches /^[A-Za-z_][A-Za-z0-9_-]*$/. */
  id: string;
  /** Node type name; maps to nodes/<type>.yaml (e.g. "ui/slider", "output"). */
  type: string;
  /** What the user wants this node to do — the "source code" the AI compiles. May be "". */
  action: string;
  inputs: Port[];
  outputs: Port[];
  /** Canvas position (UI layout). */
  position?: Position;
  /** Optional display title (defaults to id). */
  label?: string;
  /** For `subgraph` nodes: the called graph's name (e.g. "synth/voice"). */
  graph?: string;
  /** For `freeform` nodes: inline definition (same meaning as NodeTypeDef fields). */
  function?: string;
  approach?: string;
  deliverables?: string;
  preconditions?: string;
  /** Optional size (comment nodes / resized nodes). */
  size?: { width: number; height: number };
  /**
   * *(M3)* Files attached to this node instance (spec §12): reference material for the agent (sketches,
   * screenshots, example sounds) or content embedded in the app (a sample, a picture, a data file).
   * Written after `outputs`; omitted when empty.
   */
  attachments?: Attachment[];
  /** *(maps)* What an idea is; absent = `idea`. Only in a map: elsewhere a `status` key is an unknown key (`extra`). */
  status?: IdeaStatus;
  /** *(maps)* What an idea turned into: `graph#node` or `graph`. Only in a map, like `status`. */
  became?: string[];
  /** Unknown keys, preserved on round-trip. */
  extra?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Attachments (M3, spec §12)
// ---------------------------------------------------------------------------

/**
 * Project folder holding attached files, content-addressed: `assets/<sha256[0:16]>-<sanitized name>`
 * (`assetFileName` / `isAssetPath` in attachments.ts). Only such files are assets; anything else in the
 * folder (README.md, dot files, sub-folders) is ignored.
 */
export const ASSETS_DIR = 'assets';

/**
 * `reference` — guidance for the agent (layout sketch, screenshot, mood board, example sound); never shipped.
 * `embed` — shipped in the generated app as a static asset, read at runtime through `ctx.attachment(name)`.
 */
export type AttachmentRole = 'reference' | 'embed';

/**
 * One attachment of a node instance (graph YAML key `attachments`, list items; written `file, name, role,
 * mime, description`, then `extra`).
 */
export interface Attachment {
  /**
   * Project-relative path of the file, directly under `assets/` (e.g. "assets/3cc0cd5b86f24ceb-layout.sketch.png").
   * A path that fails `isAssetPath` is reported (`invalid-attachment-path`) and never opened.
   */
  file: string;
  /**
   * Display name, unique per node by its key — trimmed, NFC, ignoring case (the key `ctx.attachment(name)`
   * matches with); one line. Defaults to the original file name, numbered before the extension ("shot 2.png").
   */
  name: string;
  role: AttachmentRole;
  /** MIME type as sniffed at upload (e.g. "image/png", "audio/webm"); a sketch is "image/png". */
  mime?: string;
  /** What this attachment shows / is for — read by the agent (essential for audio references). */
  description?: string;
  /** Unknown attachment keys, preserved on round-trip. */
  extra?: Record<string, unknown>;
}

/** Node type hint for attachments (node type YAML key `attachments`; written `accepts, role, hint`). */
export interface AttachmentHint {
  /**
   * Accepted MIME patterns for embeds: exact types, `type/*`, or a catch-all `*\/*` (any file may be embedded
   * without attachment-role-mismatch; a catch-all never picks the node type for a dropped file). In YAML also
   * one comma-separated string.
   */
  accepts?: string[];
  /** Default role of new attachments on this type (default: reference). */
  role?: AttachmentRole;
  /** Short UI hint, e.g. "The sound to play". */
  hint?: string;
  extra?: Record<string, unknown>;
}

/** Facts about one file in `assets/` (server-computed: sniffed from the bytes, cached by name + size + mtime). */
export interface AssetInfo {
  /** Project-relative path, "assets/<hash16>-<name>". */
  file: string;
  size: number;
  mime: string;
  /** Full hex sha256 of the bytes. */
  sha256: string;
  /** Images / video: pixel size when known. */
  width?: number;
  height?: number;
  /** Audio / video: duration in seconds when known. */
  duration?: number;
}

/** A graph file graphs/<name>.yml. */
export interface GraphDoc {
  /** *(maps)* `map`: ideas, questions and decisions, never compiled (maps.ts). Any other value stays in `extra`. */
  kind?: 'map';
  description: string;
  nodes: GraphNode[];
  /** Unknown top-level keys, preserved on round-trip. */
  extra?: Record<string, unknown>;
}

/** A default port declared by a node type. */
export interface PortSpec {
  name: string;
  description?: string;
  /** Unknown port keys (e.g. `default: 440`), preserved on round-trip. */
  extra?: Record<string, unknown>;
}

/**
 * A node type definition nodes/<name>.yaml. The name is inferred from the file path
 * relative to nodes/ without extension (e.g. nodes/audio/dac.yaml -> "audio/dac").
 * The four core fields are free-form text (markdown allowed).
 */
export interface NodeTypeDef {
  /** Role of the node in the system. */
  function: string;
  /** How to reach that function. */
  approach: string;
  /** What to deliver. */
  deliverables: string;
  /** What this node requires in order to be valid. */
  preconditions: string;
  // ---- optional halugraph extensions (UI hints / defaults) ----
  /** One-line summary shown in the library palette. */
  description?: string;
  /** Palette category, e.g. "Audio". Defaults to the first folder segment, title-cased, or "Core". */
  category?: string;
  /** Header color, CSS color string. */
  color?: string;
  /** Material icon name hint (e.g. "graphic_eq"). */
  icon?: string;
  /** Default input ports for new instances. */
  inputs?: PortSpec[];
  /** Default output ports for new instances. */
  outputs?: PortSpec[];
  /** *(M3)* What attachments make sense on instances of this type (default role, accepted embeds). */
  attachments?: AttachmentHint;
  /** Unknown keys, preserved on round-trip. */
  extra?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Special node types (exact type names)
// ---------------------------------------------------------------------------

export const OUTPUT_TYPE = 'output';
export const FREEFORM_TYPE = 'freeform';
export const GRAPH_INPUT_TYPE = 'graph-input';
export const GRAPH_OUTPUT_TYPE = 'graph-output';
export const SUBGRAPH_TYPE = 'subgraph';
export const COMMENT_TYPE = 'comment';
/** Title of the server's warning about a compile that waits (its message has the shell command; the plain chat says it itself). */
export const NO_AGENT_TITLE = 'No agent connected';

export const SPECIAL_TYPES = [
  OUTPUT_TYPE,
  FREEFORM_TYPE,
  GRAPH_INPUT_TYPE,
  GRAPH_OUTPUT_TYPE,
  SUBGRAPH_TYPE,
  COMMENT_TYPE,
] as const;

// ---------------------------------------------------------------------------
// Graph structure helpers
// ---------------------------------------------------------------------------

/** Address of a port by node id + side + index. */
export interface PortRef {
  node: string;
  side: Side;
  index: number;
}

/** A wire from an output port to an input port (derived from the connection lists). */
export interface Edge {
  /** Stable id: `${source.node}.${source.index}->${target.node}.${target.index}` */
  id: string;
  source: { node: string; index: number }; // output side
  target: { node: string; index: number }; // input side
}

/** A graph's call interface, derived from its graph-input / graph-output nodes (in node order). */
export interface GraphInterface {
  inputs: PortSpec[];
  outputs: PortSpec[];
}

/** Everything the validator / resolver needs to know about a project. */
export interface ProjectContext {
  graphs: Record<string, GraphDoc>;
  nodeTypes: Record<string, NodeTypeDef>;
  /** Entry graph name (from .hlg). */
  main?: string;
  /**
   * *(M3)* Files present in `assets/`, keyed by project-relative path. When absent the validator skips
   * attachment existence checks (`missing-attachment`) and `unused-asset`.
   */
  assets?: Record<string, AssetInfo>;
}

// ---------------------------------------------------------------------------
// Graph edits: operations on graphs, applied all or nothing (graphEdit.ts, spec §3.5)
// ---------------------------------------------------------------------------

/** What an idea in a map is. */
export type IdeaStatus = 'idea' | 'question' | 'decision';

/** A node to add: `GraphNode`'s own field names. Ports are extra ones, never with a connection. */
export interface NewNode {
  id?: string;
  type: string;
  action?: string;
  label?: string;
  /** What a `subgraph` node calls. */
  graph?: string;
  position?: Position;
  function?: string;
  approach?: string;
  deliverables?: string;
  preconditions?: string;
  inputs?: PortSpec[];
  outputs?: PortSpec[];
  /** Maps: absent = `idea`. */
  status?: IdeaStatus;
  /** Maps: what it became, `graph#node` or `graph`. */
  became?: string[];
}

/** New values for a node's fields; null removes one. */
export type NodePatch = { [K in Exclude<keyof NewNode, 'id' | 'type' | 'inputs' | 'outputs'>]?: NewNode[K] | null };

/** One operation. Ports in `connect`, `disconnect` and `order` are written `node.port`. */
export type GraphEditOp =
  | { op: 'create_graph'; graph: string; description?: string; kind?: 'map' }
  | { op: 'set_graph'; graph: string; description: string }
  | { op: 'rename_graph'; graph: string; to: string }
  | { op: 'delete_graph'; graph: string }
  | { op: 'add_node'; graph: string; node: NewNode }
  | { op: 'set_node'; graph: string; id: string; set: NodePatch }
  | { op: 'set_type'; graph: string; id: string; type: string }
  | { op: 'rename_node'; graph: string; id: string; to: string }
  | { op: 'remove_node'; graph: string; id: string }
  | { op: 'set_port'; graph: string; id: string; side: Side; port: string; name?: string; description?: string }
  | { op: 'remove_port'; graph: string; id: string; side: Side; port: string }
  | { op: 'connect' | 'disconnect'; graph: string; from: string; to: string }
  /** `from`: the wires of the input `to` in their new order. */
  | { op: 'order'; graph: string; to: string; from: string[] }
  | { op: 'extract'; graph: string; nodes: string[]; to: string }
  | { op: 'tidy'; graph: string };

/** What a batch of operations did to one graph: node ids. */
export interface GraphEditChange {
  graph: string;
  event: FileChange['event'];
  added: string[];
  changed: string[];
  removed: string[];
}

/** One batch of the agent, or the user's undo of some, as the user sees it and finds it in the log (`LogEntry.changeId`). */
export interface GraphChange {
  id: string;
  /** ISO time. */
  at: string;
  /** One line for the user. */
  summary: string;
  changes: GraphEditChange[];
  /** The last message handed to an agent before it. */
  messageId?: string;
  /** The commit (short sha) that holds it, once saved; null: a save found nothing of it left to commit. */
  commit?: string | null;
  /** The change that undid it. */
  undoneBy?: string;
  /** Set on an undo: the changes it undid. Undoing it brings them back. */
  undoes?: string[];
  /** Its former files are no longer kept: it cannot be undone. */
  final?: true;
}

// ---------------------------------------------------------------------------
// Diagnostics (errors window)
// ---------------------------------------------------------------------------

export type Severity = 'error' | 'warning' | 'info';
export type DiagnosticSource = 'validator' | 'yaml' | 'agent' | 'server';

export interface Diagnostic {
  /** Stable id. Validator/yaml: deterministic from (source, code, location). Agent/server: generated. */
  id: string;
  severity: Severity;
  /** Machine code, kebab-case, e.g. "unknown-type". */
  code: string;
  message: string;
  source: DiagnosticSource;
  graph?: string;
  node?: string;
  /** The port concerned; `index` -1 = unknown (a port the node does not have) — use `name` then. */
  port?: { side: Side; index: number; name?: string };
  /** For node-type-definition problems. */
  nodeType?: string;
  /** Project-relative file path, when relevant. */
  file?: string;
  /** *(M3)* The attachment concerned (its name on `node`), for attachment diagnostics — lets the UI open it. */
  attachment?: string;
  line?: number;
  column?: number;
  /** Compile this diagnostic belongs to (agent-reported during a compile). */
  compileId?: string;
  createdAt?: string;
}

/** What the agent sends when reporting a problem (server fills id/source/createdAt). */
export type DiagnosticInput = Omit<Diagnostic, 'id' | 'source' | 'createdAt' | 'code' | 'severity'> & {
  code?: string;
  severity?: Severity;
};

// ---------------------------------------------------------------------------
// Resolved graph (what the agent compiles from)
// ---------------------------------------------------------------------------

/** A port of a resolved node. */
export interface ResolvedPort extends Port {
  /**
   * `true` when the port is custom (spec §7.3): not declared by the node type on that side (for subgraph
   * nodes: not in the target graph's interface). Absent on defined ports. Implement a custom port from its
   * name, its `description` and the node's action.
   */
  custom?: boolean;
}

/**
 * *(M3)* An attachment as the agent sees it: the node's entry plus file facts from `ProjectContext.assets`
 * (when known; `mime` is filled from the asset when the entry has none).
 */
export interface ResolvedAttachment extends Attachment {
  size?: number;
  width?: number;
  height?: number;
  duration?: number;
}

export interface ResolvedNode extends GraphNode {
  /** The node type definition (inline one for freeform nodes). null when the type is unknown. */
  definition: NodeTypeDef | null;
  inputs: ResolvedPort[];
  outputs: ResolvedPort[];
  /**
   * *(M3)* With file facts from ProjectContext.assets. `file` stays project-relative; in a compile it lives at
   * `<paths.input>/<file>`. Only attachments whose `file` passes `isAssetPath` are listed; omitted when none.
   */
  attachments?: ResolvedAttachment[];
}

export interface ResolvedGraph {
  name: string;
  /** *(maps)* Present on a map. */
  kind?: 'map';
  description: string;
  nodes: ResolvedNode[];
  edges: Edge[];
  interface: GraphInterface;
  /** Transitive subgraph dependencies (names), depth-first, no duplicates, excluding self. */
  dependencies: string[];
  /** Resolved dependencies keyed by graph name (only present on the root of resolveProjectGraph). */
  subgraphs?: Record<string, ResolvedGraph>;
  diagnostics: Diagnostic[];
}

// ---------------------------------------------------------------------------
// Agent bridge: events, statuses, dialogs, notifications, log
// ---------------------------------------------------------------------------

export type AgentEventType = 'compile' | 'message' | 'answer' | 'cancel' | 'task' | 'timeout' | 'shutdown';

export interface AgentEventBase {
  id: string;
  type: AgentEventType;
  createdAt: string;
  /** Plain-text instructions telling the agent exactly what to do next. */
  instructions: string;
}

/** Project-relative paths for one compile. */
export interface CompilePaths {
  /** agents/compiles/<id> */
  root: string;
  /** agents/compiles/<id>/input  (snapshot of .hlg, graphs/, nodes/ — read-only) */
  input: string;
  /** agents/compiles/<id>/app    (generated Vite project incl. per-node source code) */
  app: string;
  /** agents/compiles/build/<id>  (vite build output) */
  build: string;
  /** agents/compiles/build/latest (server copies the successful build here) */
  latest: string;
  /** agents/compiles/<id>/plan.md (agent's interpretation / plan) */
  plan: string;
  /** agents/compiles/<id>/build.log */
  log: string;
}

export interface CompileEvent extends AgentEventBase {
  type: 'compile';
  compileId: string;
  graph: string;
  paths: CompilePaths;
  /** Validator diagnostics on the snapshot at request time. */
  diagnostics: Diagnostic[];
  /**
   * Id of the previous successful compile, if any (for incremental reuse): the succeeded compile of the
   * same graph that finished last, else the succeeded compile of any graph that finished last (spec §5.6).
   */
  previous?: string;
  /**
   * *(M2 addendum)* Set when `paths.app` is **pre-seeded**: halugraph copied that compile's `app/`
   * (sources, config, node_modules, caches — not dist/ or logs) into this compile's `app/` before queueing
   * the event. Always equal to `previous` when present. Absent → `app/` does not exist yet (copy the
   * template).
   */
  seededFrom?: string;
  /**
   * Where the build will be served once done: a path (`/preview/<id>/`) on the preview origin — resolve it with
   * `new URL(previewUrl, project.previewBaseUrl)`. *(M7)* In a hosted workspace `previewBaseUrl` is the artist's public
   * preview address, which opens only in their signed-in browser: the agent resolves it against
   * `project.hosted.localPreviewBaseUrl`, the preview address it can open (spec §13.7 Preview access).
   */
  previewUrl: string;
}

/**
 * *(agent compiles)* Where halugraph generated a message's text: `problems` = Problems › Ask the agent to fix,
 * `review` = the Inspector's Ask the agent with an empty box. Absent = the artist typed it (spec §5.6).
 */
export type MessageOrigin = 'problems' | 'review';

/** *(chat first)* Where the user wrote: 'chat' = they see the conversation (and the app), not the graph. */
export type MessageView = 'chat';

/** *(assistants, spec §13.19)* The user's own assistant (a voice assistant, for example) that passed something on for them. */
export interface Via {
  /** Its name as the site knows it, never as the caller says. */
  name: string;
}

export interface MessageEvent extends AgentEventBase {
  type: 'message';
  text: string;
  context?: { graph?: string; nodes?: string[]; nodeType?: string };
  /** *(agent compiles)* Set when halugraph generated the text; absent = typed by the artist (only then may the agent request a compile). */
  origin?: MessageOrigin;
  /** *(chat first)* As the message was sent; absent: the user sees the graph, or halugraph does not know. */
  view?: MessageView;
  /** *(tracked prompts, spec §6.7)* The user left it out of the stored conversation; so is what follows from it. */
  keep?: false;
  /** *(assistants, spec §13.19)* The assistant it came through; absent: the user in the window. The server sets it. */
  via?: Via;
}

export interface AnswerEvent extends AgentEventBase {
  type: 'answer';
  dialogId: string;
  title: string;
  action: string;
  text?: string;
  /** *(Agent says)* The dialog's kind (spec §6.3): `say` = the user read a message (nothing to continue unless a task waited for it). */
  kind?: DialogKind;
  /** *(tracked prompts, spec §6.7)* The user left it out of the stored conversation; so is what follows from it. */
  keep?: false;
  /** *(assistants, spec §13.19)* The assistant it came through; absent: the user in the window. The server sets it. */
  via?: Via;
}

export interface CancelEvent extends AgentEventBase {
  type: 'cancel';
  compileId: string;
}

/** *(background tasks, spec §6.6)* */
export type TaskState = 'running' | 'blocked' | 'done' | 'failed' | 'cancelled';
/** Work the lead handed to a background agent. Lives in the server's memory only. */
export interface AgentTask {
  /** "task-" + 8 random hex digits: never reused, also not after a restart. */
  id: string;
  /** A label for the user; the server treats both alike. */
  kind: 'worker' | 'workflow';
  /** One line, at most 120 characters. */
  title: string;
  state: TaskState;
  /** running: the newest update; blocked: the question; ended: the result. At most 2000 characters. */
  text?: string;
  /** 0..1; kept when an update leaves it out. */
  progress?: number;
  /** The compile this task builds. At most one open task has one. */
  compileId?: string;
  startedAt: string;
  updatedAt: string;
  /** done / failed / cancelled only. */
  finishedAt?: string;
  /** *(assistants, spec §13.19)* The message of the user this belongs to, as far as the server can tell. The server sets it. */
  messageId?: string;
  /**
   * *(tracked prompts, spec §6.7)* true: in the stored conversation; false: left out of it; absent: nothing was being
   * stored, or this is never stored. The server sets it.
   */
  stored?: boolean;
}
export interface TaskEvent extends AgentEventBase {
  type: 'task';
  taskId: string;
  title: string;
  state: Exclude<TaskState, 'running'>;
  text?: string;
  compileId?: string;
}

export interface TimeoutEvent extends AgentEventBase {
  type: 'timeout';
}

export interface ShutdownEvent extends AgentEventBase {
  type: 'shutdown';
}

export type AgentEvent = CompileEvent | MessageEvent | AnswerEvent | CancelEvent | TaskEvent | TimeoutEvent | ShutdownEvent;

export interface AgentPresence {
  /**
   * An agent is currently waiting, or made a request (<= 90 s ago) after its hello / first wait (spec §6.4).
   * *(M6)* Also while an MCP pipe whose agent greeted (hello / wait_for_event) is open; when the last such pipe
   * closes and `transport` is still `mcp`, the agent is disconnected at once, until its next request (§6.5).
   */
  connected: boolean;
  /** An agent is currently blocked in `wait`. */
  waiting: boolean;
  name?: string;
  lastSeen?: string;
  /**
   * *(M6)* How the agent talks to halugraph: `cli` (tools/cmd/halugraph-client over HTTP) or `mcp` (the MCP
   * relay tools/cmd/halugraph-mcp.mjs). Set by every hello / wait — the last one wins; other requests never
   * change it. Absent until the agent's first hello / wait; kept after the agent drops (the UI shows it only
   * while `connected`). Spec §6.4 / §6.5.
   */
  transport?: 'cli' | 'mcp';
}

export type StatusState = 'idle' | 'busy' | 'done' | 'error';

export interface StatusEntry {
  key: string;
  text: string;
  state: StatusState;
  /** 0..1 when determinate. */
  progress?: number;
  updatedAt: string;
}

export type NotificationLevel = 'info' | 'success' | 'warning' | 'error';

export interface NotificationEntry {
  id: string;
  level: NotificationLevel;
  title?: string;
  message: string;
  source: 'agent' | 'server';
  createdAt: string;
  /** *(assistants, spec §13.19)* The message of the user this belongs to, as far as the server can tell. The server sets it. */
  messageId?: string;
  /**
   * *(tracked prompts, spec §6.7)* true: in the stored conversation; false: left out of it; absent: nothing was being
   * stored, or this is never stored. The server sets it.
   */
  stored?: boolean;
}

export interface DialogInputSpec {
  placeholder?: string;
  multiline?: boolean;
  default?: string;
}

export type DialogState = 'open' | 'answered' | 'cancelled';

/**
 * *(Agent says, spec §6.3)* How the UI presents an agent dialog: `ask` = a question ("Agent asks"), `say` = a message
 * the artist must read now ("Agent says", usually one "OK"). Only the presentation and the `answer` event's text
 * differ: waits, answers and `answer` events work the same. A request without one gets `say` when the artist can only
 * acknowledge it (exactly one action and no text field), else `ask`.
 */
export type DialogKind = 'ask' | 'say';

export interface DialogEntry {
  id: string;
  title: string;
  /** Markdown body. */
  markdown: string;
  /** At least one action button label. */
  actions: string[];
  /** When present the dialog shows a text field whose value is returned with the answer. */
  input?: DialogInputSpec | null;
  /** *(Agent says)* `ask` ("Agent asks") or `say` ("Agent says"); always set by the server. Absent → `ask`. */
  kind?: DialogKind;
  source: 'agent' | 'server';
  createdAt: string;
  state: DialogState;
  /** `via` *(assistants, spec §13.19)*: the assistant that passed the answer on. */
  answer?: { action: string; text?: string; answeredAt: string; via?: Via };
  /** *(assistants, spec §13.19)* The message of the user this belongs to, as far as the server can tell. The server sets it. */
  messageId?: string;
  /** *(assistants, spec §6.3)* Only the project window may answer: the text began with `[in the window]`, which is removed. */
  pageOnly?: true;
  /**
   * *(tracked prompts, spec §6.7)* true: the question is in the stored conversation; false: left out of it; absent: nothing was being
   * stored, or this is never stored. The server sets it.
   */
  stored?: boolean;
}

export type LogLevel = 'debug' | 'info' | 'warning' | 'error';

export interface LogEntry {
  id: string;
  level: LogLevel;
  text: string;
  /** "user" = chat message the user sent to the agent. */
  source: 'agent' | 'server' | 'user';
  createdAt: string;
  /**
   * *(compile updates, spec §6.4)* The compile this line belongs to — a **compile update** of the agent, or a
   * server line about that compile (requested, prepared, seed-copy warning, cancelled, `Build … ready / failed`;
   * not `deleted`). The server sets it: an agent line written while the agent works on the compile (from the
   * `wait` that handed over its `compile` / `cancel` event, or a successful `compile start` / `progress` /
   * `done`, until `compile done`, a cancel of it, or the agent's next `wait` or `hello`). Absent otherwise; agents
   * cannot set it (§5.4).
   */
  compileId?: string;
  /** *(background tasks, spec §6.6)* The task whose `task update` wrote this line. The server sets it. */
  taskId?: string;
  /** The graph change (`GraphChange.id`) this line reports. The server sets it. */
  changeId?: string;
  /** *(assistants, spec §13.19)* A user line only: the assistant it came through. The server sets it. */
  via?: Via;
  /**
   * *(tracked prompts, spec §6.7)* true: in the stored conversation; false: left out of it; absent: nothing was being
   * stored, or this is never stored. The server sets it.
   */
  stored?: boolean;
}

export type CompileState = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';

export interface CompileRecord {
  /** Timestamp id YYYYMMDD-HHMMSS (local time), with -2, -3… suffix on collision. */
  id: string;
  graph: string;
  state: CompileState;
  requestedAt: string;
  startedAt?: string;
  finishedAt?: string;
  summary?: string;
  /** HEAD commit at request time. */
  commit?: string | null;
  progress?: { text: string; value?: number };
  /**
   * `/preview/<id>/` once succeeded: a path on the preview origin — resolve it with
   * `new URL(previewUrl, project.previewBaseUrl)`. *(M7)* In a hosted workspace an agent resolves it against
   * `project.hosted.localPreviewBaseUrl` instead, the preview address it can open (spec §13.7 Preview access).
   */
  previewUrl?: string;
  /**
   * *(M2 addendum)* While the compile is being **prepared** (state `queued`): the id of the compile whose
   * `app/` is being copied into this compile's `app/`. Its `compile` event is queued once the copy ends
   * (the field is then removed). Spec §5.6 "Seeded compile folders".
   */
  preparingFrom?: string;
  /** *(M2 addendum)* The compile whose `app/` this compile's `app/` was seeded from (see CompileEvent.seededFrom). */
  seededFrom?: string;
  /**
   * *(agent compiles)* Who requested it: `agent` = the agent's compile request while it handled the artist's typed
   * `message` (spec §5.6 "Compiles the agent requests"); absent = the artist (every record before this feature).
   * A malformed value in `compile.json` is dropped at load, the record kept.
   */
  requestedBy?: 'agent';
  /** *(agent compiles)* The agent's one-line reason (at most 200 characters; only with `requestedBy`). */
  requestReason?: string;
  /** *(agent compiles)* The first line of the artist's message the agent handled (at most 120 characters; only with `requestedBy`). */
  requestMessage?: string;
}

export interface CommitInfo {
  sha: string;
  short: string;
  message: string;
  author: string;
  date: string;
}

export interface ProjectInfo {
  /**
   * Absolute project root, canonical: symlinks resolved; *(M4)* on Windows the on-disk letter case with an
   * upper-case drive letter (a subst / mapped drive keeps its letter), e.g. `C:\Users\Ada\My Synth`.
   */
  root: string;
  hlg: HlgFile;
  /** Server (halugraph) version. */
  version: string;
  /** Base URL of the UI, e.g. http://127.0.0.1:4747/ */
  url: string;
  /** Absolute base URL for previews — their own origin (the same host, another port), e.g. http://127.0.0.1:4748/preview/ */
  previewBaseUrl: string;
  /**
   * The agent socket: a unix socket path, *(M4)* on Windows a named pipe path
   * (`\\.\pipe\halugraph-<hash>`, informative — the python client uses TCP there), or null when only
   * TCP is available.
   */
  socket: string | null;
  /**
   * *(M4)* The server's platform (Node's `process.platform`: "linux", "darwin", "win32", …), so the UI can
   * show commands for the right shell (cmd / PowerShell / Git Bash on Windows). Sent in every ProjectInfo
   * (GET /api/project, the state, the WebSocket state, the hello answer); absent from older servers — the
   * UI then guesses from `root` (a drive / UNC path means Windows) and the browser (`osFamilyOf`).
   */
  platform?: string;
  /** *(M3)* Upload limit for one attachment in bytes (`--max-attachment-mb`, default 50 MB), so the UI can refuse before uploading. */
  maxAttachmentBytes?: number;
  /** *(M5)* Whether this server can open terminals (spec §11), and why not. */
  terminal?: TerminalAvailability;
  /**
   * *(M7)* Present only when this server runs inside a cloud workspace (hosted mode, spec §13.1). The UI words its
   * hints for the cloud, shows usage, and handles sign-out from it. `url` stays the server's own TCP URL inside
   * the container; `previewBaseUrl` is the project's public preview origin (spec §13.7).
   */
  hosted?: HostedInfo;
  /**
   * *(installers, spec §14.7)* Present only when this server runs from an installed copy (`<B>/versions/<R>/`): the
   * release it runs, the release new starts use, and the update state — for Welcome's footer and the "ready" toast.
   */
  install?: InstallInfo;
  pid: number;
}

/** *(tracked prompts, spec §6.7)* Whether this copy of the project stores its conversation, and how that goes. */
export interface ConversationState {
  /** The user's choice, in the git config of this clone. `unset`: not asked yet. Only `on` stores. */
  choice: 'on' | 'off' | 'unset';
  /** Conversation files in `agents/conversation/` that git tracks or the next save commits, whatever the choice is. */
  files: number;
  /** Further ones git ignores (a `.gitignore` line): no save, push or .zip takes them. Absent: none. */
  ignored?: number;
  /**
   * A commit of this copy holds the folder: any branch, undone and amended commits too, also when `files` is 0. Found in
   * the background, so it can come later than the rest. Absent: none known.
   */
  committed?: true;
  /**
   * Only with `on`; entries are not reaching the disk. `disk-full` and `failed` are tried again; `full`: 32 MiB are
   * stored; `link`: the folder is not a normal folder.
   */
  problem?: 'disk-full' | 'full' | 'link' | 'failed';
}

/** Full server-side state pushed to the UI over the WebSocket. */
export interface ServerState {
  project: ProjectInfo;
  agent: AgentPresence;
  statuses: StatusEntry[];
  /** Agent/server-reported diagnostics (validator diagnostics are computed by the UI). */
  diagnostics: Diagnostic[];
  /** Open dialogs only, oldest first. */
  dialogs: DialogEntry[];
  /** Newest first. */
  compiles: CompileRecord[];
  /** Most recent 50, newest last. */
  notifications: NotificationEntry[];
  /** Most recent 500, oldest first. */
  log: LogEntry[];
  /** Events queued for the agent and not yet delivered. */
  pendingEvents: number;
  /** Short sha of HEAD, or null. */
  head: string | null;
  /** *(M3)* Every file in `assets/` (sorted by path); updated on upload, cleanup and external changes. */
  assets?: AssetInfo[];
  /** *(M5)* Open terminal sessions (oldest first), incl. exited ones until their tab is closed. */
  terminals?: TerminalInfo[];
  /** *(background tasks, spec §6.6)* Every open task and the 20 that ended last, oldest first; absent from an older server. */
  tasks?: AgentTask[];
  /** *(tracked prompts, spec §6.7)* Absent from an older server: the UI then shows nothing about storing. */
  conversation?: ConversationState;
  /** *(graphs by default, spec §5.5)* The newest graph changes, oldest first; absent from an older server. */
  graphChanges?: GraphChange[];
  /** git sees changes in `graphs/`, `nodes/` or `.hlg` that no commit has; absent from an older server. */
  uncommitted?: boolean;
}

export type FileKind = 'graph' | 'node' | 'project';

export interface FileChange {
  kind: FileKind;
  /** Graph / node type name; "" for project (.hlg). */
  name: string;
  event: 'add' | 'change' | 'unlink';
}

// ---------------------------------------------------------------------------
// Terminals & agent launcher (M5, spec §11)
// ---------------------------------------------------------------------------

/** Why terminals are (not) available on this server. */
export interface TerminalAvailability {
  available: boolean;
  /** The PTY backend in use, e.g. "@lydell/node-pty", "node-pty", "python-pty". */
  backend?: string;
  /** Why not (no backend could be loaded, --no-terminal, a non-loopback --host without --allow-remote-terminal, …). */
  reason?: string;
}

/** A shell the server can start a terminal with. */
export type TerminalShellKind = 'default' | 'bash' | 'zsh' | 'sh' | 'gitbash' | 'cmd' | 'powershell' | 'pwsh';

/**
 * The agent CLIs the launcher knows. *(OpenCode)* `opencode` was added later (spec §11.6, §11.10): an older UI drops
 * ids it does not know from the availability list and shows a terminal whose `agent` it does not know as a plain
 * agent terminal.
 */
export type AgentCli = 'claude' | 'codex' | 'opencode';

/** One server-side PTY session. */
export interface TerminalInfo {
  /** Opaque id (URL-safe), `t<n>-<6 hex>` e.g. "t3-9f2c1a" — never reused after a server restart. */
  id: string;
  /** Tab title: the shell or agent name, updated from the terminal's OSC 0 / 2 title when it sets one (sanitized, ≤ 200 characters). */
  title: string;
  /** What runs in it: a plain shell, or a shell that started an agent CLI. */
  kind: 'shell' | 'agent';
  agent?: AgentCli;
  shell: TerminalShellKind;
  cols: number;
  rows: number;
  /** false once the process exited (the tab shows the exit and can restart; kept listed until deleted, at most 16). */
  running: boolean;
  exitCode?: number | null;
  createdAt: string;
  /**
   * *(M7)* Last terminal input or output (ISO time), at most 10 s stale. A change of `lastIoAt` alone never
   * schedules a `state` broadcast (spec §11.2, §13.4 idle rules).
   */
  lastIoAt?: string;
  /**
   * *(halugraph AI, spec §11.6, §13.17)* `halugraph`: OpenCode started with halugraph AI (the workspace's launcher
   * `/tmp/halugraph-ai/opencode`); tab title "OpenCode · halugraph AI" (with the local model's name after it when it was started with that). Restarting the terminal starts it the same way.
   */
  ai?: 'halugraph';
  /** *(auto start, spec §13.17)* true: halugraph AI started by itself when the project was opened (`AgentLaunchRequest.auto`). */
  auto?: true;
  /**
   * *(halugraph AI)* The model it was started with; the user may have changed it since (`/models` in OpenCode). A Gemini model, absent where
   * the site lists none, or the local model's id (`isAiLocalModel`), which is always there.
   */
  aiModel?: string;
}

/** What the launcher found for an agent CLI on the server's PATH. */
export interface AgentCliInfo {
  id: AgentCli;
  found: boolean;
  /**
   * Parsed from `<cli> --version` (Claude Code: `X.Y.Z (Claude Code)`; Codex: `codex-cli X.Y.Z`; *(OpenCode)*
   * OpenCode: a bare `X.Y.Z`).
   */
  version?: string;
  /** Absolute path of the executable. */
  path?: string;
  /**
   * true when the CLI is too old to follow AGENTS.md (e.g. the 2025 TypeScript `codex` 0.1.x, which reads codex.md;
   * *(OpenCode)* an `opencode` 0.x — a pre-1.0 OpenCode or the archived Go program of that name — or an OpenCode
   * installed without its install script, whose placeholder cannot start; spec §11.6).
   */
  outdated?: boolean;
  /**
   * Install / update hint when missing or outdated; also a note for a found, current CLI (Codex hosted: the
   * sign-in; *(OpenCode)* no `opencode.json` in the project, an OpenCode older than the checked versions, no model
   * set up — spec §11.6).
   */
  hint?: string;
  /**
   * *(OpenCode)* false: the launch line carries no first prompt (OpenCode while no model is set up, spec §11.6 —
   * the artist sets one up and types the prompt); absent: it does.
   */
  firstPrompt?: boolean;
  /**
   * *(halugraph AI, spec §11.6, §13.17)* On the OpenCode entry of a hosted project server whose start options carry
   * halugraph AI and whose two files (the workspace's `opencode.json` and launcher) exist: OpenCode can start with
   * halugraph AI, this model (`AI_MODEL_RE`). Absent: it cannot (locally, other CLIs, a project started before `ai:`).
   * `models`: every Gemini model the project's files offer, the default `model` first; absent: only that one.
   * `local` *(the local model)*: the files offer it too, as `model` (`local-…`), named `name`; absent: not in this workspace (yet).
   */
  halugraphAi?: { model: string; models?: string[]; local?: { model: string; name: string } };
  /**
   * *(halugraph AI)* The model / sign-in hint of OpenCode (`OPENCODE_SIGN_IN_HINT` hosted, `OPENCODE_NO_MODEL_HINT`
   * locally), apart from `hint` (the no-config and version hints), so the launcher can hide it while halugraph AI is
   * chosen. A server older than halugraph AI keeps it in `hint`.
   */
  modelHint?: string;
}

// ---------------------------------------------------------------------------
// Desktop packages (installers, spec §14)
// ---------------------------------------------------------------------------

/** *(installers)* `ProjectInfo.install`: an installed copy and its updates (spec §14.7 What the editor shows). */
export interface InstallInfo {
  /** The release this server runs (`<app>/desktop/release.json`). */
  release: string;
  /** The release `<B>/current` names: what the next start uses. Differs from `release` when an update is ready. */
  current: string;
  /** `install.json` `autoUpdate` (`halugraph update --on` / `--off`). */
  autoUpdate: boolean;
  /** ISO time of the last update check (`update-state.json`). */
  lastCheck?: string;
  lastResult?: 'current' | 'installed' | 'failed';
  /** Failed checks in a row; the footer names the error from 3 on. */
  failures?: number;
  /** The last failure's one-line reason. */
  lastError?: string;
}

// ---------------------------------------------------------------------------
// Cloud mode (M7, spec §13)
// ---------------------------------------------------------------------------

/** *(M7)* What a hosted project server knows about its place in the cloud (spec §13.1, §13.6). */
export interface HostedInfo {
  /** The project UI as the browser sees it, e.g. "https://halugraph.com/skmp/my-synth/" (trailing slash). */
  publicUrl: string;
  /** Path prefix of the UI and its API without the trailing slash, e.g. "/skmp/my-synth". */
  basePath: string;
  /** Opaque per-project browser storage scope "<userId>.<projectId>" (also the `halugraph-storage-scope` meta). */
  storageScope: string;
  /** The owner's current GitHub login (lower case). */
  login: string;
  /** The project's slug (`~/projects/<slug>`). */
  project: string;
  /** The owner's dashboard, e.g. "https://halugraph.com/skmp/". */
  dashboardUrl: string;
  /** Where a signed-out page sends the user, e.g. "https://halugraph.com/_/auth/login?return=%2Fskmp%2Fmy-synth%2F". */
  signInUrl: string;
  /** The halugraph version of this workspace. */
  version: string;
  /**
   * *(M7, auth: password)* Where Push runs: `gateway` (absent: the GitHub App, a bound target) or `workspace` (as in local
   * mode, with the user's own git credentials inside the workspace; spec §13.8).
   */
  push?: 'gateway' | 'workspace';
  /**
   * *(Publishing, spec §13)* The project's public address on the publish domain, e.g.
   * "https://skmp.halugraph.cc/haluworld/" — where Publish puts the app, whether or not it is published yet; absent
   * when the site has no `publish_domain`. Set when the user may publish there (spec §13.13 `HostedInfo.publishUrl`),
   * as the project server starts. The App node's link previews use it when neither its `url` input nor its action
   * names an address.
   */
  publishUrl?: string;
  /**
   * *(M7, spec §13.7 Preview access)* The project server's own preview listener inside the workspace,
   * `http://127.0.0.1:<previewPort>/preview/` — the preview address the agent, curl and Playwright in the workspace can
   * open (the public `previewBaseUrl` opens only in the artist's signed-in browser). Its port changes when the project
   * server restarts. Set by a hosted project server; absent from older ones. It comes from the untrusted workspace: the
   * UI, the dashboard and the gateway never read, frame, link or follow it.
   */
  localPreviewBaseUrl?: string;
  /**
   * *(M7, spec §13.7 Agent texts)* The Playwright version installed in the workspace image, exactly x.y.z
   * (`HALUGRAPH_PLAYWRIGHT_VERSION`), with Chromium, Firefox and WebKit in `$PLAYWRIGHT_BROWSERS_PATH` and
   * `playwright` / `chromium` / `firefox` on the PATH: the hello and compile texts name it. Set by a hosted project
   * server from its own environment only (a value in the supervisor's info is dropped; the gateway never sets it);
   * absent when the variable is missing or not x.y.z (an image without Playwright, an older server).
   */
  playwrightVersion?: string;
}

/** *(M7)* Disk usage of one user's volume, from statfs on the host (spec §13.5). */
export interface CloudUsage {
  usedBytes: number;
  quotaBytes: number;
  inodesUsed?: number;
  inodesTotal?: number;
  /** max(bytes ratio, inode ratio), 0…1. */
  ratio: number;
  /** < 0.80 ok, ≥ 0.80 warn, ≥ 0.95 critical, ≥ 0.98 full. */
  level: 'ok' | 'warn' | 'critical' | 'full';
  /** ISO time of the measurement. */
  measuredAt: string;
}

