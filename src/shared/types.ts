/**
 * vibegraph shared data model.
 *
 * This file is THE contract between the shared model library, the server, the UI and
 * (via JSON) the python agent client. See docs/spec.md for the prose version.
 * Everything here is plain data (JSON-serializable).
 */

// ---------------------------------------------------------------------------
// Project files
// ---------------------------------------------------------------------------

/** Contents of the `.vg` marker file at the project root (YAML). */
export interface VgFile {
  /** vibegraph version that created / last migrated the project, e.g. "0.1.0". */
  vibegraph: string;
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
  /** Unknown keys, preserved on round-trip. */
  extra?: Record<string, unknown>;
}

/** A graph file graphs/<name>.yml. */
export interface GraphDoc {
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
  // ---- optional vibegraph extensions (UI hints / defaults) ----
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
  /** Entry graph name (from .vg). */
  main?: string;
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

export interface ResolvedNode extends GraphNode {
  /** The node type definition (inline one for freeform nodes). null when the type is unknown. */
  definition: NodeTypeDef | null;
  inputs: ResolvedPort[];
  outputs: ResolvedPort[];
}

export interface ResolvedGraph {
  name: string;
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

export type AgentEventType = 'compile' | 'message' | 'answer' | 'cancel' | 'timeout' | 'shutdown';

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
  /** agents/compiles/<id>/input  (snapshot of .vg, graphs/, nodes/ — read-only) */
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
   * *(M2 addendum)* Set when `paths.app` is **pre-seeded**: vibegraph copied that compile's `app/`
   * (sources, config, node_modules, caches — not dist/ or logs) into this compile's `app/` before queueing
   * the event. Always equal to `previous` when present. Absent → `app/` does not exist yet (copy the
   * template).
   */
  seededFrom?: string;
  /** Where the build will be served once done: a path (`/preview/<id>/`) on the preview origin — resolve it with `new URL(previewUrl, project.previewBaseUrl)`. */
  previewUrl: string;
}

export interface MessageEvent extends AgentEventBase {
  type: 'message';
  text: string;
  context?: { graph?: string; nodes?: string[]; nodeType?: string };
}

export interface AnswerEvent extends AgentEventBase {
  type: 'answer';
  dialogId: string;
  title: string;
  action: string;
  text?: string;
}

export interface CancelEvent extends AgentEventBase {
  type: 'cancel';
  compileId: string;
}

export interface TimeoutEvent extends AgentEventBase {
  type: 'timeout';
}

export interface ShutdownEvent extends AgentEventBase {
  type: 'shutdown';
}

export type AgentEvent = CompileEvent | MessageEvent | AnswerEvent | CancelEvent | TimeoutEvent | ShutdownEvent;

export interface AgentPresence {
  /** An agent is currently waiting, or made a request (<= 90 s ago) after its hello / first wait (spec §6.4). */
  connected: boolean;
  /** An agent is currently blocked in `wait`. */
  waiting: boolean;
  name?: string;
  lastSeen?: string;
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
}

export interface DialogInputSpec {
  placeholder?: string;
  multiline?: boolean;
  default?: string;
}

export type DialogState = 'open' | 'answered' | 'cancelled';

export interface DialogEntry {
  id: string;
  title: string;
  /** Markdown body. */
  markdown: string;
  /** At least one action button label. */
  actions: string[];
  /** When present the dialog shows a text field whose value is returned with the answer. */
  input?: DialogInputSpec | null;
  source: 'agent' | 'server';
  createdAt: string;
  state: DialogState;
  answer?: { action: string; text?: string; answeredAt: string };
}

export type LogLevel = 'debug' | 'info' | 'warning' | 'error';

export interface LogEntry {
  id: string;
  level: LogLevel;
  text: string;
  /** "user" = chat message the user sent to the agent. */
  source: 'agent' | 'server' | 'user';
  createdAt: string;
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
  /** `/preview/<id>/` once succeeded: a path on the preview origin — resolve it with `new URL(previewUrl, project.previewBaseUrl)`. */
  previewUrl?: string;
  /**
   * *(M2 addendum)* While the compile is being **prepared** (state `queued`): the id of the compile whose
   * `app/` is being copied into this compile's `app/`. Its `compile` event is queued once the copy ends
   * (the field is then removed). Spec §5.6 "Seeded compile folders".
   */
  preparingFrom?: string;
  /** *(M2 addendum)* The compile whose `app/` this compile's `app/` was seeded from (see CompileEvent.seededFrom). */
  seededFrom?: string;
}

export interface CommitInfo {
  sha: string;
  short: string;
  message: string;
  author: string;
  date: string;
}

export interface ProjectInfo {
  /** Absolute project root. */
  root: string;
  vg: VgFile;
  /** Server (vibegraph) version. */
  version: string;
  /** Base URL of the UI, e.g. http://127.0.0.1:4747/ */
  url: string;
  /** Absolute base URL for previews — their own origin (the same host, another port), e.g. http://127.0.0.1:4748/preview/ */
  previewBaseUrl: string;
  /** Unix socket path, or null when only TCP is available. */
  socket: string | null;
  pid: number;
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
}

export type FileKind = 'graph' | 'node' | 'project';

export interface FileChange {
  kind: FileKind;
  /** Graph / node type name; "" for project (.vg). */
  name: string;
  event: 'add' | 'change' | 'unlink';
}
