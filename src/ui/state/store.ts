/**
 * The UI store (zustand) — contract in docs/spec.md §7.2.
 *
 * Holds the in-memory project (graphs, node types, .hlg) with per-doc dirty tracking against the
 * last known disk version (`base`), per-graph undo/redo with coalescing, pending deletes, the live
 * ServerState pushed over the WebSocket, validation of the in-memory docs and git history.
 *
 * Every save says which version of each file it is based on (`baseText`). When the server refuses it because a file
 * changed meanwhile, the store fetches the new version, merges it into the unsaved edits (`mergeGraph`) and saves again;
 * what it cannot merge becomes a conflict, and nothing in conflict is ever sent (spec §7.2).
 *
 * `createAppStore(deps)` builds an isolated store (tests); `useStore` is the app's instance.
 */
import { create, type StoreApi, type UseBoundStore } from 'zustand';
import type { AgentMessageRequest, AllResponse, SaveBase, SaveRequest, SaveResponse, WsMessage } from '../../shared/api';
import {
  coerceHlgFile,
  emptyGraph,
  emptyNodeType,
  isValidEntityName,
  mergeGraph,
  nonPortableNameProblem,
  renameGraphReferences,
  renameTypeReferences,
  serializeGraphYaml,
  serializeNodeTypeYaml,
  unusedAssets,
  validateProject,
} from '../../shared';
import type { AttoListResponse } from '../../shared/atto/contract';
import { graphChangeOf } from '../../shared/graphEdit';
import type { MergeVersion } from '../../shared/graphMerge';
import { getOwn } from '../../shared/util';
import type {
  AssetInfo,
  CommitInfo,
  CompileRecord,
  Diagnostic,
  FileChange,
  GraphDoc,
  MessageOrigin,
  MessageView,
  NodeTypeDef,
  ProjectContext,
  ServerState,
  HlgFile,
} from '../../shared/types';
import { api as defaultApi, ApiRequestError, type ApiClient } from '../api/client';
import { connectWs as defaultConnectWs, type WsConnection } from '../api/ws';
import { onSessionEnded, sessionEndedByClose } from '../cloud/session';
import { deepEqual } from './equal';
import { emitUiEvent } from './events';
import { caseCollision } from './names';
import { isAllResponse, isAttoList } from './guards';
import { recordEdit, redoStep, undoStep, type EditOptions } from './history';
import { notify as defaultNotify, useUi, type NotifyOptions } from './ui';
import { sayTail } from '../../shared/siteNames';
import { BRAND, say } from '../brand';

// ---------------------------------------------------------------------------
// Types (spec §7.2)
// ---------------------------------------------------------------------------

export interface DocState<T> {
  name: string;
  doc: T;
  /** Last known disk version (what `dirty` compares against). */
  base: T;
  /** The file's text of that version, sent as the base of a save (undefined: unknown, the save is not checked). */
  baseText?: string;
  dirty: boolean;
  /** YAML parse diagnostics of the disk version (cleared once the doc is saved by the UI). */
  diagnostics: Diagnostic[];
  /** The file changed on disk while this doc had unsaved edits. */
  conflict: boolean;
  /** A file for this name exists on disk (false for docs created/renamed in the UI and not saved yet). */
  onDisk: boolean;
  /** Project-relative file path, when known. */
  file?: string;
  /**
   * Write the file on the next Save even when `doc` equals `base` (markForRewrite — e.g. the node type
   * editor repaired a file that was not valid YAML but whose readable part was complete).
   */
  rewrite?: boolean;
}

export interface GraphState extends DocState<GraphDoc> {
  past: GraphDoc[];
  future: GraphDoc[];
  /** Coalescing bookkeeping for undo (see state/history.ts). */
  lastEdit: { key: string; at: number } | null;
}

export interface Selection {
  graph: string | null;
  nodes: string[];
  edges: string[];
}

export type DocKind = 'graph' | 'node';

/** The file behind a pending delete, as last seen on disk. */
export interface DeletedDoc<T> {
  base: T;
  baseText?: string;
  file?: string;
  diagnostics: Diagnostic[];
  /** The file changed on disk after it was deleted here. */
  conflict: boolean;
}

/** Something a save would overwrite although it changed on disk. `version`: the disk version the user is asked about. */
export type Conflict =
  | { kind: DocKind; name: string; deletedHere: boolean; version: string | null | undefined }
  | { kind: 'hlg'; name: ''; deletedHere: false; version: HlgFile | null };

/** `store.save()` was called, or got, into a conflict: nothing was saved (spec §7.2). */
export class SaveConflictError extends Error {
  readonly hint = 'Nothing was saved. Choose which version to keep, then save again.';

  constructor(readonly conflicts: readonly Conflict[]) {
    super(`Changed on disk while you had unsaved edits: ${conflicts.map(conflictLabel).join(', ')}`);
    this.name = 'SaveConflictError';
  }
}

/** The toast after a merge (spec §7.2). */
export const MERGED_TEXT = "Merged the agent's change into your edits";
/** How often a save the server refused as stale is sent again before the user is asked. */
export const STALE_RETRIES = 3;

/** A document as read from disk, discriminated by kind. */
type DiskDoc =
  | { kind: 'graph'; doc: GraphDoc; text?: string; diagnostics: Diagnostic[]; file?: string }
  | { kind: 'node'; doc: NodeTypeDef; text?: string; diagnostics: Diagnostic[]; file?: string };

export interface Store {
  ready: boolean;
  loadError: string | null;
  wsConnected: boolean;
  server: ServerState | null;
  hlg: HlgFile | null;
  hlgDirty: boolean;
  /** .hlg as last loaded/saved (what hlgDirty compares against). */
  hlgBase: HlgFile | null;
  /** The same project setting changed here and on disk; a save waits for `resolveHlgConflict`. */
  hlgConflict: boolean;
  graphs: Record<string, GraphState>;
  nodeTypes: Record<string, DocState<NodeTypeDef>>;
  pendingDeletes: { graphs: string[]; nodes: string[] };
  /** What is known of the files behind `pendingDeletes`, by name. An entry without a pending delete means nothing. */
  deletedDocs: { graphs: Record<string, DeletedDoc<GraphDoc>>; nodes: Record<string, DeletedDoc<NodeTypeDef>> };
  selection: Selection;
  /**
   * Graph of the focused graph editor. Its tab stays when the graph's file is deleted or renamed outside
   * halugraph, so this may name a graph that is gone: use `liveActiveGraph()` (selectors) where the graph
   * must exist.
   */
  activeGraph: string | null;
  /** validateProject(in-memory docs) + YAML diagnostics of loaded docs; debounced (≤150 ms). */
  validation: Diagnostic[];
  history: CommitInfo[];
  /** A save request is in flight. */
  saving: boolean;
  /**
   * *(M3, spec §12)* Files in `assets/` keyed by project path (sorted), from `/api/all`, then every WS
   * `state` that carries `assets`, plus uploads noted at once (`noteAssets`). null = not known yet (an
   * older server): the validator then skips `missing-attachment` / `unused-asset`. The object is kept
   * while its content does not change, so selectors and validation do not churn on every state push.
   */
  assets: Record<string, AssetInfo> | null;
  /** *(atto view, spec §15.1)* The atto programs of the project; null: not known yet, or an older server. `state/atto.ts` has the open ones. */
  atto: AttoListResponse | null;

  // lifecycle
  init(): Promise<void>;
  /** Close the WebSocket and cancel timers (tests / hot reload). */
  dispose(): void;
  // graphs
  updateGraph(name: string, fn: (g: GraphDoc) => GraphDoc, opts?: EditOptions): void;
  undo(name: string): void;
  redo(name: string): void;
  createGraph(name: string, doc?: GraphDoc): boolean;
  deleteGraph(name: string): void;
  renameGraph(from: string, to: string): boolean;
  /**
   * Change a graph to `next`, which was written from an older version of it, `base` (text of the Source view): what
   * changed meanwhile is merged in, one undo step. False, with nothing changed: the two do not fit.
   */
  mergeGraphEdit(name: string, base: GraphDoc, next: GraphDoc): boolean;
  // node types
  updateNodeType(name: string, fn: (d: NodeTypeDef) => NodeTypeDef): void;
  createNodeType(name: string, def?: NodeTypeDef): boolean;
  deleteNodeType(name: string): void;
  renameNodeType(from: string, to: string): boolean;
  setHlg(patch: Partial<HlgFile>): void;
  /**
   * Ctrl+G: create graph `child` (content `childDoc`) and replace `parent`'s doc with `next` as ONE
   * undo step of `parent` — undoing it also removes the child (stashed with its edits and history),
   * redoing brings it back. False (nothing changed) for an unknown parent or an invalid / taken name.
   */
  extractGraph(parent: string, next: GraphDoc, child: string, childDoc: GraphDoc): boolean;
  /**
   * Edit several graphs as ONE undo step (spec §7.3: a subgraph node's `+` also adds a graph-input /
   * graph-output to its target graph). Each graph records its own step; undo / redo in ANY of them undoes /
   * redoes all of them, as long as none of them was edited since. `amend: true` folds the edits into the
   * linked step that produced the current doc of the first graph (a gesture that goes on, e.g. naming the
   * port just added); without such a step it records a new one. Unknown graphs are ignored. True when
   * anything changed.
   */
  updateGraphs(edits: Record<string, (g: GraphDoc) => GraphDoc>, opts?: { amend?: boolean }): boolean;
  /** Write this doc on the next Save even if its content equals the disk version (see DocState.rewrite). */
  markForRewrite(kind: DocKind, name: string): void;
  /**
   * Register a flusher run synchronously before every save / compile (and by the Save / Compile
   * commands before they look at dirty state): editors that buffer text until blur / apply (graph
   * Source view, Inspector fields …) apply it there, so Ctrl+S saves what is on screen. Returns an
   * unregister function.
   */
  onBeforeSave(flush: () => void): () => void;
  /** Run every beforeSave flusher now (a throwing one is logged and does not stop the others). */
  flushPendingEdits(): void;
  // persistence & agent
  isDirty(): boolean;
  /**
   * Save everything unsaved in one commit. Throws SaveConflictError, with nothing saved, when a doc to be saved is in
   * conflict, or gets there because its file changed meanwhile and cannot be merged.
   */
  save(message?: string): Promise<SaveResponse>;
  compile(graph?: string): Promise<CompileRecord>;
  cancelCompile(id: string): Promise<void>;
  /** *(background tasks, spec §6.6)* Cancel a task without a compile; false: it had already ended. */
  cancelTask(id: string): Promise<boolean>;
  /**
   * Queue a message for the agent. *(agent compiles)* `origin`: `problems` / `review` for a text halugraph generated
   * (Problems › Ask agent to fix, the Inspector's review); none for a text the artist typed (spec §7.2).
   * *(chat first)* `view`: `chat` when the user typed it where no graph is on screen (spec §6.2).
   */
  sendAgentMessage(text: string, context?: AgentMessageRequest['context'], origin?: MessageOrigin, keep?: false, view?: MessageView): Promise<void>;
  /** `keep: false` *(tracked prompts, spec §6.7)*, here and for a message: leave it out of the stored conversation. */
  answerDialog(id: string, action: string, text?: string, keep?: false): Promise<void>;
  dismissDiagnostic(id: string): Promise<void>;
  clearAgentDiagnostics(): Promise<void>;
  reloadFromDisk(kind: DocKind, name: string): Promise<void>;
  /** Resolve a disk conflict: 'reload' takes the disk version, 'keep' keeps the local edits. */
  resolveConflict(kind: DocKind, name: string, choice: 'reload' | 'keep'): Promise<void>;
  /** A file deleted here changed on disk: 'delete' it anyway, or 'keep' the disk version (the delete is dropped). */
  resolveDeleteConflict(kind: DocKind, name: string, choice: 'delete' | 'keep'): Promise<void>;
  /** The same project setting changed here and on disk. */
  resolveHlgConflict(choice: 'reload' | 'keep'): void;
  /** The user wants their version over these: clears each conflict that is still about the version they were shown. */
  overwrite(shown: readonly Conflict[]): void;
  /** Ask again about every conflict, except those `hasBanner` says the user sees in an open editor. These toasts stay until settled. */
  remindConflicts(hasBanner?: (c: Conflict) => boolean): void;
  refreshHistory(): Promise<void>;
  // selection / navigation
  setSelection(sel: Partial<Selection>): void;
  setActiveGraph(name: string | null): void;
  // assets (M3)
  /** Merge freshly uploaded files into `assets` (before the server's next state push arrives). */
  noteAssets(infos: AssetInfo[]): void;
  /** Drop removed files from `assets` (after "Clean up unused attachments"). */
  forgetAssets(files: string[]): void;
  /**
   * Start an upload-then-attach gesture (`state/attachments.ts`): until the returned `end()` runs, files
   * that appear in `assets` after this call are *pending* — never reported as `unused-asset`, never
   * offered by "Clean up unused attachments" — because their attach has not landed yet. `end()` is
   * idempotent and re-validates.
   */
  beginAssetGesture(): () => void;
  /** Whether `file` is pending: it appeared while an upload-then-attach gesture runs (see beginAssetGesture). */
  isPendingAsset(file: string): boolean;
}

export interface StoreDeps {
  api: ApiClient;
  /**
   * *(M7)* `sessionCheck`: asked after every close whether the cloud session ended (`sessionEndedByClose`: 4503, or
   * 4401 / 4403 / a failed attempt on a hosted page once the gateway confirms) — then the loop stops for good.
   */
  connectWs: (opts: { onReconnect?: () => void; sessionCheck?: (code: number | null, opened: boolean) => boolean | Promise<boolean> }) => WsConnection | null;
  notify: (message: string, level?: 'info' | 'success' | 'warning' | 'error', opts?: NotifyOptions) => string;
  /** Take a toast away. */
  dismiss: (id: string) => void;
  validate: (ctx: ProjectContext) => Diagnostic[];
  now: () => number;
  /** Validation debounce in ms (≤150). */
  validationDelay: number;
  /** How long a clean doc deleted on disk stays before it is checked again (default UNLINK_GRACE_MS). */
  unlinkGraceMs?: number;
}

export type AppStore = UseBoundStore<StoreApi<Store>>;

const HISTORY_LIMIT = 50;
const EMPTY_SELECTION: Selection = { graph: null, nodes: [], edges: [] };

/**
 * How long a clean doc whose file was deleted on disk stays before the store checks again and drops it
 * (spec §7.2). A file deleted and written again — an editor's or an agent's save by delete + create,
 * `git stash` / `pop` — is then a change: the doc keeps its undo history, selection and open tab, and the
 * new version is one undo step. A file event of the doc meanwhile cancels the check.
 */
export const UNLINK_GRACE_MS = 1500;

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

function isAssetInfo(v: unknown): v is AssetInfo {
  if (typeof v !== 'object' || v === null) return false;
  const a = v as Partial<AssetInfo>;
  return typeof a.file === 'string' && a.file.startsWith('assets/') && typeof a.size === 'number' && typeof a.mime === 'string';
}

/** A sorted `file → info` record of the well-formed entries; `prev` when the content is the same. */
function assetRecord(list: readonly unknown[], prev: Record<string, AssetInfo> | null): Record<string, AssetInfo> {
  const entries = list.filter(isAssetInfo).map((a): [string, AssetInfo] => [a.file, a]);
  entries.sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0));
  const next = Object.fromEntries(entries);
  return prev && deepEqual(prev, next) ? prev : next;
}

function isDocDirty<T>(doc: T, base: T, onDisk: boolean, rewrite = false): boolean {
  return rewrite || !onDisk || !deepEqual(doc, base);
}

function newGraphState(name: string, doc: GraphDoc, onDisk: boolean, extra: Partial<GraphState> = {}): GraphState {
  return {
    name,
    doc,
    base: doc,
    dirty: !onDisk,
    diagnostics: [],
    conflict: false,
    onDisk,
    past: [],
    future: [],
    lastEdit: null,
    ...extra,
  };
}

function newDocState<T>(name: string, doc: T, onDisk: boolean, extra: Partial<DocState<T>> = {}): DocState<T> {
  return { name, doc, base: doc, dirty: !onDisk, diagnostics: [], conflict: false, onDisk, ...extra };
}

function safeValidName(name: string): boolean {
  try {
    return isValidEntityName(name);
  } catch {
    return false;
  }
}

/**
 * A name a NEW graph / node type may take: valid, and storable on Windows (no device name, no segment
 * ending in a dot — the server's save refuses those on every platform, spec §10). Existing docs with
 * such names (hand-made files on Linux) still load; they just can't be created or renamed to.
 */
function safeNewName(name: string): boolean {
  return safeValidName(name) && nonPortableNameProblem(name) === null;
}

/**
 * True when `name` clashes (only in letter case, or in a folder's letter case) with a doc of that kind
 * or a pending delete — one file on macOS / Windows, and the server refuses it (state/names.ts).
 */
function caseClash(name: string, docs: Record<string, unknown>, pending: readonly string[], ignore?: string): boolean {
  return caseCollision(name, [...Object.keys(docs), ...pending], ignore !== undefined ? { ignore: [ignore] } : {}) !== null;
}

function withoutKey<T>(rec: Record<string, T>, key: string): Record<string, T> {
  const { [key]: _removed, ...rest } = rec;
  return rest;
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function kindLabel(kind: DocKind): string {
  return kind === 'graph' ? 'Graph' : 'Node type';
}

function conflictLabel(c: Conflict): string {
  if (c.kind === 'hlg') return 'project settings';
  return `${kindLabel(c.kind).toLowerCase()} "${c.name}"${c.deletedHere ? ' (deleted here)' : ''}`;
}

/** Everything the next save would write or delete although it changed on disk (spec §7.2). */
export function conflictsOf(s: Pick<Store, 'graphs' | 'nodeTypes' | 'pendingDeletes' | 'deletedDocs' | 'hlgBase' | 'hlgConflict'>): Conflict[] {
  const edited = (kind: DocKind, docs: Record<string, DocState<unknown>>): Conflict[] =>
    Object.values(docs)
      .filter((d) => d.conflict && d.dirty)
      .map((d) => ({ kind, name: d.name, deletedHere: false, version: d.onDisk ? d.baseText : null }));
  const deleted = (kind: DocKind, names: readonly string[], docs: Record<string, DeletedDoc<unknown>>): Conflict[] =>
    names.filter((n) => getDeleted(docs, n)?.conflict).map((name) => ({ kind, name, deletedHere: true, version: docs[name].baseText }));
  return [
    ...edited('graph', s.graphs),
    ...edited('node', s.nodeTypes),
    ...deleted('graph', s.pendingDeletes.graphs, s.deletedDocs.graphs),
    ...deleted('node', s.pendingDeletes.nodes, s.deletedDocs.nodes),
    ...(s.hlgConflict ? [{ kind: 'hlg', name: '', deletedHere: false, version: s.hlgBase } as const] : []),
  ];
}

function getDeleted<T>(docs: Record<string, DeletedDoc<T>>, name: string): DeletedDoc<T> | undefined {
  return Object.hasOwn(docs, name) ? docs[name] : undefined;
}

function hasErrors(diagnostics: readonly Diagnostic[]): boolean {
  return diagnostics.some((d) => d.severity === 'error');
}

/** What the server writes for this doc (it gets it as JSON). */
function savedText(kind: DocKind, doc: GraphDoc | NodeTypeDef): string {
  const sent: unknown = JSON.parse(JSON.stringify(doc));
  return kind === 'graph' ? serializeGraphYaml(sent as GraphDoc) : serializeNodeTypeYaml(sent as NodeTypeDef);
}

type HlgFields = Record<string, unknown>;

/** The fields of `.hlg` that differ. */
function changedHlgFields(a: HlgFile, b: HlgFile): string[] {
  const [x, y] = [a, b] as unknown as [HlgFields, HlgFields];
  return [...new Set([...Object.keys(x), ...Object.keys(y)])].filter((k) => !deepEqual(x[k], y[k]));
}

function staleFiles(e: unknown): { graphs: string[]; nodes: string[]; hlg: boolean } | null {
  if (!(e instanceof ApiRequestError) || e.status !== 409 || e.code !== 'stale') return null;
  const names = (v: unknown) => (Array.isArray(v) ? v.filter((n): n is string => typeof n === 'string') : []);
  const { graphs, nodes, hlg } = e.body.stale ?? {};
  return { graphs: names(graphs), nodes: names(nodes), hlg: names(hlg).length > 0 };
}

const docKey = (kind: FileChange['kind'], name: string): string => `${kind}\u0000${name}`;

/** The in-memory project for the validator. */
function contextOf(s: Pick<Store, 'graphs' | 'nodeTypes' | 'hlg' | 'assets'>): ProjectContext {
  return {
    graphs: Object.fromEntries(Object.entries(s.graphs).map(([n, g]) => [n, g.doc])),
    nodeTypes: Object.fromEntries(Object.entries(s.nodeTypes).map(([n, d]) => [n, d.doc])),
    ...(s.hlg ? { main: s.hlg.main } : {}),
    ...(s.assets ? { assets: s.assets } : {}),
  };
}

function docsFromAll(all: AllResponse) {
  const graphs: Record<string, GraphState> = {};
  for (const [name, g] of Object.entries(all.graphs)) {
    graphs[name] = newGraphState(name, g.graph, true, { baseText: g.text, diagnostics: g.diagnostics ?? [], file: g.file });
  }
  const nodeTypes: Record<string, DocState<NodeTypeDef>> = {};
  for (const [name, n] of Object.entries(all.nodes)) {
    nodeTypes[name] = newDocState(name, n.nodeType, true, { baseText: n.text, diagnostics: n.diagnostics ?? [], file: n.file });
  }
  return { graphs, nodeTypes };
}

// ---------------------------------------------------------------------------
// Store factory
// ---------------------------------------------------------------------------

export function defaultStoreDeps(): StoreDeps {
  return {
    api: defaultApi,
    connectWs: (opts) => defaultConnectWs(opts),
    notify: defaultNotify,
    dismiss: (id) => useUi.getState().dismissToast(id),
    validate: BRAND.names === null ? validateProject : (ctx) => validateProject(ctx).map((d) => ({ ...d, message: sayTail(say, d.message) })),
    now: () => Date.now(),
    validationDelay: 100,
  };
}

/** Create an isolated store instance. */
export function createAppStore(partial: Partial<StoreDeps> = {}): AppStore {
  const deps: StoreDeps = { ...defaultStoreDeps(), ...partial };
  const { api } = deps;

  let ws: WsConnection | null = null;
  let wsUnsubs: Array<() => void> = [];
  /** *(M7)* Stop listening for the end of the cloud session (set while a socket is open). */
  let offSessionEnd: (() => void) | null = null;
  let initPromise: Promise<void> | null = null;
  let validationTimer: ReturnType<typeof setTimeout> | null = null;
  let saveChain: Promise<unknown> = Promise.resolve();
  let fileQueue: Promise<void> = Promise.resolve();
  let validatorWarned = false;
  let historySeq = 0;
  let attoSeq = 0;
  /** Running upload-then-attach gestures: the asset files known when each began (beginAssetGesture). */
  const assetGestures = new Set<ReadonlySet<string>>();
  const isPendingAsset = (file: string) => {
    for (const known of assetGestures) if (!known.has(file)) return true;
    return false;
  };
  /** beforeSave flushers (functions are not state). */
  const flushers = new Set<() => void>();
  /**
   * Extract links: the parent doc right after an extract (object identity) → the child graph it
   * created, plus the child's state stashed while the extract is undone.
   */
  const extractLinks = new Map<GraphDoc, { child: string; stash: GraphState | null }>();
  /**
   * Linked steps of `updateGraphs`: each member's doc right after the step (object identity) → the step.
   * Undo / redo of one member applies to all while every member is still exactly at that step.
   */
  interface LinkedStep {
    members: { name: string; before: GraphDoc; after: GraphDoc }[];
  }
  const linkedSteps = new Map<GraphDoc, LinkedStep>();
  /**
   * *(agent compiles, spec §7.6)* Compile ids this tab has seen: an agent compile is announced
   * (`agentCompileRequested`) at most once, and never for what the page's first server state held.
   */
  const knownCompileIds = new Set<string>();
  /** Docs (and `.hlg`) of the save in flight, by docKey: their file events wait in `heldChanges` until it ended. */
  let inFlight: ReadonlySet<string> = new Set();
  const heldChanges = new Map<string, FileChange>();
  /**
   * Graphs and node types renamed here and not saved yet: the name in the files → the name now. The agent, who knows
   * only the files, still writes the old one (`followRenames`).
   */
  const renames: Record<DocKind, Map<string, string>> = { graph: new Map(), node: new Map() };
  /** The toast on screen that asks about a conflict, by docKey. */
  const askedIn = new Map<string, string>();
  /** Saves that succeeded: what was read from disk before one may be older than it. */
  let saveCount = 0;
  /** The next `state` message is the first of a reconnected socket (a resync). */
  let reconnectState = false;

  const store = create<Store>()((set, get) => {
    // ---- internal helpers (closures over set/get) --------------------------

    const collection = (kind: DocKind) => (kind === 'graph' ? get().graphs : get().nodeTypes);
    const pendingList = (kind: DocKind) => (kind === 'graph' ? get().pendingDeletes.graphs : get().pendingDeletes.nodes);

    const HLG_KEY = docKey('project', '');

    /** The file behind a pending delete, as last seen (undefined when nothing is known). */
    const deletedDoc = (kind: DocKind, name: string): DeletedDoc<GraphDoc | NodeTypeDef> | undefined =>
      kind === 'graph' ? getDeleted(get().deletedDocs.graphs, name) : getDeleted(get().deletedDocs.nodes, name);

    /** (The casts below: callers pass values of the same kind, as in patchDoc.) */
    const withDeleted = (s: Store, kind: DocKind, name: string, doc: DeletedDoc<GraphDoc | NodeTypeDef>): Store['deletedDocs'] =>
      kind === 'graph'
        ? { ...s.deletedDocs, graphs: { ...s.deletedDocs.graphs, [name]: doc as DeletedDoc<GraphDoc> } }
        : { ...s.deletedDocs, nodes: { ...s.deletedDocs.nodes, [name]: doc as DeletedDoc<NodeTypeDef> } };

    const asDeleted = (d: DocState<GraphDoc | NodeTypeDef>): DeletedDoc<GraphDoc | NodeTypeDef> => ({
      base: d.base,
      diagnostics: d.diagnostics,
      conflict: d.conflict,
      ...(d.baseText !== undefined ? { baseText: d.baseText } : {}),
      ...(d.file !== undefined ? { file: d.file } : {}),
    });

    /**
     * A doc that takes `name` (created, renamed, brought back by redo). While the delete of that name is pending its
     * file is still there: the doc replaces that version. Otherwise there is no file.
     */
    const takingName = <S extends DocState<GraphDoc> | DocState<NodeTypeDef>>(kind: DocKind, name: string, state: S): S => {
      const file = pendingList(kind).includes(name) ? deletedDoc(kind, name) : undefined;
      if (!file) return { ...state, name, onDisk: false, dirty: true, conflict: false, file: undefined, baseText: undefined, diagnostics: [] };
      const rewrite = hasErrors(file.diagnostics);
      return { ...state, name, onDisk: true, rewrite, file: undefined, baseText: undefined, ...file, dirty: isDocDirty<unknown>(state.doc, file.base, true, rewrite) };
    };

    const setPending = (kind: DocKind, names: string[]) =>
      set((s) => ({ pendingDeletes: kind === 'graph' ? { ...s.pendingDeletes, graphs: names } : { ...s.pendingDeletes, nodes: names } }));

    const patchGraph = (name: string, patch: Partial<GraphState>) =>
      set((s) => (s.graphs[name] ? { graphs: { ...s.graphs, [name]: { ...s.graphs[name], ...patch } } } : s));

    const patchNodeType = (name: string, patch: Partial<DocState<NodeTypeDef>>) =>
      set((s) => (s.nodeTypes[name] ? { nodeTypes: { ...s.nodeTypes, [name]: { ...s.nodeTypes[name], ...patch } } } : s));

    /**
     * Patch a doc of either kind. The casts are sound because callers only pass `doc`/`base` values
     * of the same kind (they come from that doc or from a DiskDoc of that kind).
     */
    const patchDoc = (kind: DocKind, name: string, patch: Partial<DocState<GraphDoc | NodeTypeDef>>) => {
      if (kind === 'graph') patchGraph(name, patch as Partial<GraphState>);
      else patchNodeType(name, patch as Partial<DocState<NodeTypeDef>>);
    };

    /**
     * Remove a doc from the store (optionally recording a pending delete). `external`: its file was deleted
     * outside halugraph — open tabs stay (they show the doc again if the file comes back).
     */
    const removeDoc = (kind: DocKind, name: string, recordDelete: boolean, external = false) => {
      const entry = collection(kind)[name];
      if (!entry) return;
      set((s) => {
        const next: Partial<Store> =
          kind === 'graph' ? { graphs: withoutKey(s.graphs, name) } : { nodeTypes: withoutKey(s.nodeTypes, name) };
        if (recordDelete && entry.onDisk) {
          const list = kind === 'graph' ? s.pendingDeletes.graphs : s.pendingDeletes.nodes;
          next.deletedDocs = withDeleted(s, kind, name, asDeleted(entry));
          if (!list.includes(name)) {
            next.pendingDeletes =
              kind === 'graph' ? { ...s.pendingDeletes, graphs: [...list, name] } : { ...s.pendingDeletes, nodes: [...list, name] };
          }
        }
        if (kind === 'graph') {
          // an external delete keeps the tab (see `external`): it stays the active editor (`liveActiveGraph`
          // is null meanwhile: no message context, no "Compile active graph" for a graph that is gone)
          if (s.activeGraph === name && !external) next.activeGraph = null;
          if (s.selection.graph === name) next.selection = EMPTY_SELECTION;
        }
        return next;
      });
      emitUiEvent('docRemoved', external ? { kind, name, external } : { kind, name });
    };

    /**
     * Apply a graph edit with undo bookkeeping. Edits that do not change the content (same or
     * structurally equal doc, e.g. a click that "moves" a node by 0 px) are ignored: no undo step,
     * no state change, no re-render.
     */
    const applyGraphEdit = (name: string, next: GraphDoc, opts: EditOptions = {}) => {
      const g = get().graphs[name];
      if (!g || next === g.doc || deepEqual(next, g.doc)) return;
      const undo = recordEdit({ past: g.past, future: g.future, lastEdit: g.lastEdit }, g.doc, opts, deps.now());
      patchGraph(name, { ...undo, doc: next, dirty: isDocDirty(next, g.base, g.onDisk, g.rewrite) });
    };

    /** Undo one graph's last step (an extract's undo also removes the graph it created). */
    const undoOne = (name: string) => {
      const g = get().graphs[name];
      if (!g) return;
      const step = undoStep(g, g.doc);
      if (!step) return;
      patchGraph(name, { ...step.state, doc: step.doc, dirty: isDocDirty(step.doc, g.base, g.onDisk, g.rewrite) });
      // Undoing an extract also removes the graph it created (kept aside for redo).
      const link = extractLinks.get(g.doc);
      const created = link ? get().graphs[link.child] : undefined;
      if (link && created) {
        link.stash = created;
        removeDoc('graph', link.child, true);
      }
    };

    /** Redo one graph's next step (an extract's redo restores the graph it created). */
    const redoOne = (name: string) => {
      const g = get().graphs[name];
      if (!g) return;
      const step = redoStep(g, g.doc);
      if (!step) return;
      const link = extractLinks.get(step.doc);
      if (link?.stash && !get().graphs[link.child]) {
        const restored = takingName('graph', link.child, link.stash);
        set((s) => ({
          graphs: { ...s.graphs, [restored.name]: restored },
          pendingDeletes: { ...s.pendingDeletes, graphs: s.pendingDeletes.graphs.filter((n) => n !== restored.name) },
        }));
      }
      if (link) link.stash = null;
      patchGraph(name, { ...step.state, doc: step.doc, dirty: isDocDirty(step.doc, g.base, g.onDisk, g.rewrite) });
    };

    // Toast buttons are fire-and-forget: report failures (e.g. server unreachable) as a toast.
    const reportReload = (kind: DocKind, name: string, done: Promise<void>) => {
      done.catch((e: unknown) => deps.notify(`Could not reload ${kindLabel(kind).toLowerCase()} "${name}": ${errorMessage(e)}`, 'error', { title: 'Reload failed' }));
    };

    /** Clears one conflict; the toast's "mine" button passes what it asked about (see `overwrite`). */
    const overwriteAsShown = (match: (c: Conflict) => boolean) => {
      const shown = conflictsOf(get()).filter(match);
      return () => get().overwrite(shown);
    };

    /** Ask about a conflict: the only toast about it, gone once it is settled. `persist`: it stays until then. */
    const ask = (key: string, message: string, actions: NotifyOptions['actions'], persist = false) => {
      const former = askedIn.get(key);
      if (former !== undefined) deps.dismiss(former);
      askedIn.set(key, deps.notify(message, 'warning', { title: 'External change', actions, ...(persist ? { persist } : {}) }));
    };

    const conflictToast = (kind: DocKind, name: string, deleted: boolean, persist = false) => {
      ask(
        docKey(kind, name),
        `${kindLabel(kind)} "${name}" ${deleted ? 'was deleted' : 'changed'} on disk while you have unsaved edits.`,
        [
          { label: deleted ? 'Discard mine' : 'Reload', run: () => reportReload(kind, name, get().resolveConflict(kind, name, 'reload')) },
          { label: 'Keep mine', run: overwriteAsShown((c) => c.kind === kind && c.name === name) },
        ],
        persist,
      );
    };

    const deleteConflictToast = (kind: DocKind, name: string, persist = false) => {
      ask(
        docKey(kind, name),
        `${kindLabel(kind)} "${name}" changed on disk after you deleted or renamed it.`,
        [
          { label: 'Delete anyway', run: overwriteAsShown((c) => c.kind === kind && c.name === name) },
          { label: 'Keep it', run: () => reportReload(kind, name, get().resolveDeleteConflict(kind, name, 'keep')) },
        ],
        persist,
      );
    };

    const hlgConflictToast = (persist = false) => {
      ask(
        HLG_KEY,
        'The project settings (.hlg) changed on disk while you have unsaved edits of the same ones.',
        [
          { label: 'Reload', run: () => get().resolveHlgConflict('reload') },
          { label: 'Keep mine', run: overwriteAsShown((c) => c.kind === 'hlg') },
        ],
        persist,
      );
    };

    const mergedToast = (title: string) => void deps.notify(MERGED_TEXT, 'info', { title });

    /** `doc` with the names its graphs and node types have here now. */
    const followRenames = (doc: GraphDoc): GraphDoc => {
      const steps = [
        ...[...renames.graph].map(([from, to]) => ({ from, to, rewrite: renameGraphReferences })),
        ...[...renames.node].map(([from, to]) => ({ from, to, rewrite: renameTypeReferences })),
      ];
      // over a name of its own each: two docs may have changed names with each other
      const between = (i: number) => `renaming.${i}.halugraph`;
      const parted = steps.reduce((g, { from, rewrite }, i) => rewrite(g, from, between(i)), doc);
      return steps.reduce((g, { to, rewrite }, i) => rewrite(g, between(i), to), parted);
    };

    /** The project as its files are, as far as known, under the names of here. */
    const filesContext = (): ProjectContext => {
      const s = get();
      const files = <T>(kind: DocKind, docs: Record<string, DocState<T>>, deleted: Record<string, DeletedDoc<T>>): [string, T][] => [
        ...Object.values(docs).flatMap((d): [string, T][] => (d.onDisk ? [[renames[kind].get(d.name) ?? d.name, d.base]] : [])),
        ...pendingList(kind).flatMap((name): [string, T][] => {
          const d = getDeleted(deleted, name);
          return d ? [[renames[kind].get(name) ?? name, d.base]] : [];
        }),
      ];
      const main = s.hlgBase && (renames.graph.get(s.hlgBase.main) ?? s.hlgBase.main);
      return {
        graphs: Object.fromEntries(files('graph', s.graphs, s.deletedDocs.graphs).map(([name, doc]) => [name, followRenames(doc)])),
        nodeTypes: Object.fromEntries(files('node', s.nodeTypes, s.deletedDocs.nodes)),
        ...(main ? { main } : {}),
        ...(s.assets ? { assets: s.assets } : {}),
      };
    };

    /** `mergeGraph` within this project; `theirs` is judged within `around`. Null when the validator fails too. */
    const mergeInProject = (name: string, base: GraphDoc, mine: GraphDoc, theirs: GraphDoc, around: () => ProjectContext): GraphDoc | null => {
      const errorsOf = (g: GraphDoc, version: MergeVersion): string[] => {
        const ctx = version === 'theirs' ? around() : contextOf(get());
        return deps
          .validate({ ...ctx, graphs: { ...ctx.graphs, [name]: g } })
          .filter((d) => d.severity === 'error')
          .map((d) => JSON.stringify([d.code, d.graph, d.node, d.port, d.message]));
      };
      try {
        return mergeGraph(base, mine, theirs, errorsOf);
      } catch (e) {
        console.warn(`halugraph: could not merge graph "${name}"`, e);
        return null;
      }
    };

    /** The content of a graph file here. One with YAML errors stays as it is: a changed graph would be written without its broken part. */
    const contentHere = (disk: { doc: GraphDoc; diagnostics: Diagnostic[] }): GraphDoc => (hasErrors(disk.diagnostics) ? disk.doc : followRenames(disk.doc));

    /** Replace doc + base with the disk version (graphs keep an undo step back to the old doc). */
    const takeDiskVersion = (name: string, disk: DiskDoc) => {
      const meta = { dirty: false, rewrite: false, conflict: false, onDisk: true, baseText: disk.text, diagnostics: disk.diagnostics, ...(disk.file !== undefined ? { file: disk.file } : {}) };
      if (disk.kind === 'graph') {
        applyGraphEdit(name, contentHere(disk));
        patchGraph(name, { base: disk.doc, ...meta, dirty: isDocDirty(get().graphs[name].doc, disk.doc, true) });
      } else {
        patchNodeType(name, { doc: disk.doc, base: disk.doc, ...meta });
      }
    };

    /**
     * Reconcile one doc with its disk version (null = gone on disk). Clean docs follow the disk. A graph with unsaved
     * edits gets the change merged in, as one undo step (`quiet`: without the toast); when that is not possible, and
     * for node types, it gets `conflict` (unless the disk already equals the local version).
     */
    const applyDiskVersion = (kind: DocKind, name: string, disk: DiskDoc | null, quiet = false) => {
      const pending = pendingList(kind);
      if (pending.includes(name)) {
        // The user deleted it locally; the save will delete it on disk. Forget it once it is gone.
        if (!disk) {
          setPending(kind, pending.filter((n) => n !== name));
          return;
        }
        const known = deletedDoc(kind, name);
        if (known && known.baseText === disk.text) return;
        const sameContent = known !== undefined && deepEqual(known.base, disk.doc) && !hasErrors(disk.diagnostics);
        const { doc, text, file, diagnostics } = disk;
        set((s) => ({ deletedDocs: withDeleted(s, kind, name, { base: doc, baseText: text, file, diagnostics, conflict: known?.conflict || !sameContent }) }));
        if (!sameContent) deleteConflictToast(kind, name);
        return;
      }
      const cur = collection(kind)[name];
      if (!cur) {
        if (!disk) return;
        const extra = { baseText: disk.text, diagnostics: disk.diagnostics, file: disk.file };
        renames[kind].delete(name); // a doc of its own again
        if (disk.kind === 'graph') {
          const doc = contentHere(disk);
          set((s) => ({ graphs: { ...s.graphs, [name]: newGraphState(name, doc, true, { ...extra, base: disk.doc, dirty: isDocDirty(doc, disk.doc, true) }) } }));
        } else set((s) => ({ nodeTypes: { ...s.nodeTypes, [name]: newDocState(name, disk.doc, true, extra) } }));
        return;
      }
      if (!disk) {
        if (!cur.dirty) removeDoc(kind, name, false, true);
        else if (cur.onDisk) {
          patchDoc(kind, name, { onDisk: false, conflict: true, dirty: true });
          conflictToast(kind, name, true);
        }
        return;
      }
      const fileInfo = { baseText: disk.text, ...(disk.file !== undefined ? { file: disk.file } : {}) };
      if (!cur.dirty) {
        if (deepEqual(cur.doc, disk.doc)) patchDoc(kind, name, { base: cur.doc, diagnostics: disk.diagnostics, onDisk: true, ...fileInfo });
        else takeDiskVersion(name, disk);
        return;
      }
      if (deepEqual(cur.doc, disk.doc)) {
        // A pending rewrite stays while the file on disk still has YAML errors.
        const rewrite = !!cur.rewrite && disk.diagnostics.some((d) => d.severity === 'error');
        patchDoc(kind, name, { base: cur.doc, dirty: rewrite, rewrite, conflict: false, onDisk: true, diagnostics: disk.diagnostics, ...fileInfo });
        return;
      }
      if (cur.onDisk && deepEqual(cur.base, disk.doc) && (disk.text === cur.baseText || !hasErrors(disk.diagnostics))) {
        patchDoc(kind, name, { diagnostics: disk.diagnostics, ...fileInfo }); // the same content (perhaps written differently)
        return;
      }
      if (kind === 'graph' && disk.kind === 'graph' && cur.onDisk && !cur.conflict && !hasErrors(cur.diagnostics) && !hasErrors(disk.diagnostics)) {
        const mine = get().graphs[name];
        const merged = mergeInProject(name, followRenames(mine.base), mine.doc, followRenames(disk.doc), filesContext);
        if (merged) {
          applyGraphEdit(name, merged);
          const { doc, rewrite } = get().graphs[name];
          patchGraph(name, { base: disk.doc, dirty: isDocDirty(doc, disk.doc, true, rewrite), onDisk: true, diagnostics: disk.diagnostics, ...fileInfo });
          if (doc !== mine.doc && !quiet) mergedToast(`Graph "${name}"`);
          return;
        }
      }
      patchDoc(kind, name, { base: disk.doc, onDisk: true, dirty: true, conflict: true, diagnostics: disk.diagnostics, ...fileInfo });
      conflictToast(kind, name, false);
    };

    const fetchDisk = async (kind: DocKind, name: string): Promise<DiskDoc | null> => {
      try {
        if (kind === 'graph') {
          const r = await api.getGraph(name);
          return { kind, doc: r.graph, text: r.text, diagnostics: r.diagnostics ?? [], file: r.file };
        }
        const r = await api.getNode(name);
        return { kind, doc: r.nodeType, text: r.text, diagnostics: r.diagnostics ?? [], file: r.file };
      } catch (e) {
        if (e instanceof ApiRequestError && e.status === 404) return null;
        throw e;
      }
    };

    /**
     * Reconcile the project settings with `.hlg` on disk: unsaved ones are kept, the others follow the disk. The same
     * one changed on both sides → `hlgConflict`.
     */
    const applyHlg = (disk: HlgFile, quiet = false) => {
      const { hlg, hlgBase, hlgDirty, hlgConflict } = get();
      if (!hlg || !hlgBase || !hlgDirty) {
        set({ hlg: disk, hlgBase: disk, hlgDirty: false, hlgConflict: false });
        return;
      }
      if (deepEqual(disk, hlgBase)) return;
      const mine = changedHlgFields(hlgBase, hlg);
      const theirs = changedHlgFields(hlgBase, disk);
      const merged: HlgFields = { ...disk };
      for (const k of mine) merged[k] = (hlg as unknown as HlgFields)[k];
      const next = merged as unknown as HlgFile;
      const clash = changedHlgFields(next, disk).some((k) => mine.includes(k) && theirs.includes(k));
      const dirty = !deepEqual(next, disk);
      const conflict = dirty && (hlgConflict || clash);
      set({ hlg: next, hlgBase: disk, hlgDirty: dirty, hlgConflict: conflict });
      if (conflict) hlgConflictToast();
      else if (!quiet && !deepEqual(next, hlg)) mergedToast('Project settings');
    };

    /**
     * Read from disk outside a save: again when a save ended meanwhile (the answer may be older than it); 'held' while
     * the save in flight has the doc (`holdChange`).
     */
    const readBesideSaves = async <T>(key: string, read: () => Promise<T>): Promise<T | 'held'> => {
      for (;;) {
        const before = saveCount;
        const value = await read();
        if (inFlight.has(key)) return 'held';
        if (before === saveCount) return value;
      }
    };

    /** True when the save in flight has this doc: its answer decides what the disk version is compared with, so wait. */
    const holdChange = (c: FileChange): boolean => {
      const key = docKey(c.kind, c.kind === 'project' ? '' : c.name);
      if (!inFlight.has(key)) return false;
      heldChanges.set(key, c);
      return true;
    };

    const reloadHlg = async (c: FileChange) => {
      const project = await readBesideSaves(HLG_KEY, () => api.getProject());
      if (project === 'held') holdChange(c);
      else applyHlg(project.hlg);
    };

    /**
     * The server refused a save because these files changed: fetch and reconcile them (all fetched first, so a failed
     * fetch changes nothing). `ask`: stop trying, whatever is still unsaved of them becomes a conflict.
     */
    const takeStale = async (stale: { graphs: string[]; nodes: string[]; hlg: boolean }, ask: boolean) => {
      const names = [...stale.graphs.map((n) => ['graph', n] as const), ...stale.nodes.map((n) => ['node', n] as const)];
      const [project, ...disks] = await Promise.all([stale.hlg ? api.getProject() : null, ...names.map(([kind, name]) => fetchDisk(kind, name))]);
      names.forEach(([kind, name], i) => {
        applyDiskVersion(kind, name, disks[i], ask);
        if (!ask) return;
        const cur = collection(kind)[name];
        const deleted = pendingList(kind).includes(name) ? deletedDoc(kind, name) : undefined;
        if (cur?.dirty && !cur.conflict) {
          patchDoc(kind, name, { conflict: true });
          conflictToast(kind, name, !cur.onDisk);
        } else if (deleted && !deleted.conflict) {
          set((s) => ({ deletedDocs: withDeleted(s, kind, name, { ...deleted, conflict: true }) }));
          deleteConflictToast(kind, name);
        }
      });
      if (!project) return;
      applyHlg(project.hlg, ask);
      if (ask && get().hlgDirty && !get().hlgConflict) {
        set({ hlgConflict: true });
        hlgConflictToast();
      }
    };

    /** One doc of a save request, and what was known of its file then. */
    interface SentDoc<T> {
      doc: T;
      text: string;
      baseText: string | undefined;
      onDisk: boolean;
    }

    /** The request for everything unsaved, with its base. Throws SaveConflictError when some of it is in conflict. */
    const buildSave = (message: string | undefined) => {
      const s = get();
      const conflicts = conflictsOf(s);
      if (conflicts.length) throw new SaveConflictError(conflicts);
      const collect = <T extends GraphDoc | NodeTypeDef>(kind: DocKind, docs: Record<string, DocState<T>>) =>
        new Map(
          Object.values(docs)
            .filter((d) => d.dirty)
            .map((d): [string, SentDoc<T>] => [d.name, { doc: d.doc, text: savedText(kind, d.doc), baseText: d.baseText, onDisk: d.onDisk }]),
        );
      const graphs = collect('graph', s.graphs);
      const nodes = collect('node', s.nodeTypes);
      const deletedGraphs = [...s.pendingDeletes.graphs];
      const deletedNodes = [...s.pendingDeletes.nodes];
      const baseOf = (sent: ReadonlyMap<string, SentDoc<unknown>>, deleted: readonly string[], known: Record<string, DeletedDoc<unknown>>) => {
        const texts: [string, string | null | undefined][] = [
          ...[...sent].map(([name, d]): [string, string | null | undefined] => [name, d.onDisk ? d.baseText : null]),
          ...deleted.map((name): [string, string | undefined] => [name, getDeleted(known, name)?.baseText]),
        ];
        return Object.fromEntries(texts.filter((e): e is [string, string | null] => e[1] !== undefined));
      };

      const req: SaveRequest = {};
      const base: SaveBase = {};
      if (message && message.trim()) req.message = message.trim();
      if (graphs.size) req.graphs = Object.fromEntries([...graphs].map(([n, d]) => [n, d.doc]));
      if (nodes.size) req.nodes = Object.fromEntries([...nodes].map(([n, d]) => [n, d.doc]));
      if (deletedGraphs.length || deletedNodes.length) {
        req.deleted = {};
        if (deletedGraphs.length) req.deleted.graphs = deletedGraphs;
        if (deletedNodes.length) req.deleted.nodes = deletedNodes;
      }
      if (graphs.size || deletedGraphs.length) base.graphs = baseOf(graphs, deletedGraphs, s.deletedDocs.graphs);
      if (nodes.size || deletedNodes.length) base.nodes = baseOf(nodes, deletedNodes, s.deletedDocs.nodes);
      let hlg: HlgFields | null = null;
      if (s.hlgDirty && s.hlg && s.hlgBase) {
        // as the server reads the file (the base may be what this page sent in an earlier save)
        const known = coerceHlgFile(s.hlgBase) as unknown as HlgFields;
        const fields = changedHlgFields(s.hlgBase, s.hlg);
        hlg = Object.fromEntries(fields.map((k) => [k, (s.hlg as unknown as HlgFields)[k] ?? null])); // null clears a field
        req.hlg = hlg as Partial<HlgFile>;
        base.hlg = Object.fromEntries(fields.filter((k) => known[k] !== undefined).map((k) => [k, known[k]])) as Partial<HlgFile>;
      }
      if (Object.keys(base).length) req.base = base;
      const keys = new Set([
        ...[...graphs.keys(), ...deletedGraphs].map((n) => docKey('graph', n)),
        ...[...nodes.keys(), ...deletedNodes].map((n) => docKey('node', n)),
        ...(hlg ? [HLG_KEY] : []),
      ]);
      const renamed = { graph: new Map(renames.graph), node: new Map(renames.node) };
      return { req, graphs, nodes, deletedGraphs, deletedNodes, hlg, keys, renamed };
    };

    /**
     * The disk now holds what was sent. A doc whose known file version changed during the save (Reload) keeps the newer
     * one: the next save is checked against it.
     */
    const applySaved = (sent: ReturnType<typeof buildSave>) => {
      for (const kind of ['graph', 'node'] as const) {
        const now = [...renames[kind]];
        renames[kind].clear();
        for (const [file, name] of now) {
          const saved = sent.renamed[kind].get(file) ?? file;
          if (saved !== name) renames[kind].set(saved, name);
        }
      }
      const saved = <T extends GraphDoc | NodeTypeDef, S extends DocState<T>>(docs: Record<string, S>, sentDocs: ReadonlyMap<string, SentDoc<T>>, gone: readonly string[], known: Record<string, DeletedDoc<T>>) => {
        const next = { ...docs };
        for (const [name, was] of sentDocs) {
          const d = next[name];
          if (!d || d.baseText !== was.baseText || d.onDisk !== was.onDisk) continue;
          next[name] = { ...d, base: was.doc, baseText: was.text, onDisk: true, conflict: false, diagnostics: [], rewrite: false, dirty: isDocDirty(d.doc, was.doc, true) };
        }
        // created again while the save deleted its file
        for (const name of gone) if (next[name]) next[name] = { ...next[name], onDisk: false, dirty: true, baseText: undefined, file: undefined };
        const deleted = { ...known };
        // deleted or renamed while the save wrote it: that version is the file now
        for (const [name, was] of sentDocs) {
          const d = getDeleted(deleted, name);
          if (d && !next[name] && d.baseText === was.baseText) deleted[name] = { ...d, base: was.doc, baseText: was.text, diagnostics: [] };
        }
        return { next, deleted };
      };
      set((st) => {
        const graphs = saved<GraphDoc, GraphState>(st.graphs, sent.graphs, sent.deletedGraphs, st.deletedDocs.graphs);
        const nodes = saved<NodeTypeDef, DocState<NodeTypeDef>>(st.nodeTypes, sent.nodes, sent.deletedNodes, st.deletedDocs.nodes);
        const patch: Partial<Store> = {
          graphs: graphs.next,
          nodeTypes: nodes.next,
          pendingDeletes: {
            graphs: st.pendingDeletes.graphs.filter((n) => !sent.deletedGraphs.includes(n)),
            nodes: st.pendingDeletes.nodes.filter((n) => !sent.deletedNodes.includes(n)),
          },
          deletedDocs: { graphs: graphs.deleted, nodes: nodes.deleted },
        };
        if (sent.hlg) {
          const base = { ...st.hlgBase, ...sent.hlg } as HlgFields;
          for (const k of Object.keys(base)) if (base[k] === null) delete base[k];
          patch.hlgBase = base as unknown as HlgFile;
          patch.hlgDirty = !deepEqual(st.hlg, base);
        }
        return patch;
      });
    };

    /** Run `apply`, which brings docs up to date with the disk, then tell which nodes of `graphs` changed with it. */
    const applyAndTell = (graphs: readonly string[], apply: () => void) => {
      const docs = () => new Map(graphs.map((name) => [name, getOwn(get().graphs, name)?.doc]));
      const before = docs();
      apply();
      for (const [name, doc] of docs()) {
        const change = doc && graphChangeOf(name, before.get(name), doc);
        if (change && change.added.length + change.changed.length > 0) emitUiEvent('graphReloaded', { graph: name, added: change.added, changed: change.changed });
      }
    };

    /** Pending checks of clean docs deleted on disk (UNLINK_GRACE_MS), by kind + name. */
    const unlinkChecks = new Map<string, ReturnType<typeof setTimeout>>();
    const cancelUnlinkCheck = (kind: DocKind, name: string) => {
      const key = docKey(kind, name);
      const t = unlinkChecks.get(key);
      if (t === undefined) return;
      clearTimeout(t);
      unlinkChecks.delete(key);
    };

    /** Reconcile `kind` / `name` with the disk (one fetch), in order with the file events. */
    const recheckDisk = (kind: DocKind, name: string) => {
      fileQueue = fileQueue.then(async () => {
        try {
          const disk = await readBesideSaves(docKey(kind, name), () => fetchDisk(kind, name));
          if (disk === 'held') holdChange({ kind, name, event: 'change' });
          else applyAndTell(kind === 'graph' ? [name] : [], () => applyDiskVersion(kind, name, disk));
        } catch (e) {
          console.warn(`halugraph: could not reload ${kindLabel(kind).toLowerCase()} "${name}"`, e);
        }
      });
    };

    /**
     * One `files` message (spec §7.2): every file of it is read first and all are applied together, so what belongs together
     * (a node that calls a new graph, and that graph) never shows half done. A file that cannot be read does not hold back
     * the others.
     */
    const handleFileChanges = async (changes: FileChange[]) => {
      const latest = new Map<string, FileChange>(); // the last event of a doc wins
      for (const c of changes) {
        if (c.kind !== 'graph' && c.kind !== 'node' && c.kind !== 'project') continue; // unknown kind from a newer server
        latest.set(`${c.kind}\u0000${c.name}`, c);
      }
      const all = [...latest.values()];
      const read = async (c: FileChange): Promise<(() => void) | null> => {
        try {
          if (c.kind === 'project') {
            const { hlg } = await api.getProject();
            return () => applyHlg(hlg);
          }
          if (c.event === 'unlink') return null;
          const kind: DocKind = c.kind;
          const disk = await fetchDisk(kind, c.name);
          return () => applyDiskVersion(kind, c.name, disk);
        } catch (e) {
          return () => {
            throw e;
          };
        }
      };
      for (const c of all) if (c.kind !== 'project') cancelUnlinkCheck(c.kind, c.name); // a newer event of the doc decides
      const first = saveCount;
      const saving = (c: FileChange) => inFlight.has(docKey(c.kind, c.kind === 'project' ? '' : c.name));
      let applies: ((() => void) | null)[];
      for (;;) {
        const before = saveCount;
        const unread = all.filter(saving); // `holdChange` keeps these for after the save
        applies = await Promise.all(all.map((c) => (unread.includes(c) ? null : read(c))));
        // a save ended meanwhile: these answers may be older than it, or, when it failed, some of the files were not read
        if (before === saveCount && unread.every(saving)) break;
      }

      const applyAll = () =>
        all.forEach((c, i) => {
          try {
            if (holdChange(c)) return;
            const apply = applies[i];
            if (apply) return apply();
            if (c.kind === 'project') return;
            const kind: DocKind = c.kind; // from here: its file is gone
            const cur = collection(kind)[c.name];
            // written again by a save since, or clean: look again in a moment — deleted and written again is a change (UNLINK_GRACE_MS)
            if (first !== saveCount || (cur && !cur.dirty && !pendingList(kind).includes(c.name))) {
              unlinkChecks.set(
                docKey(kind, c.name),
                setTimeout(() => {
                  unlinkChecks.delete(docKey(kind, c.name));
                  recheckDisk(kind, c.name);
                }, deps.unlinkGraceMs ?? UNLINK_GRACE_MS),
              );
              return;
            }
            applyDiskVersion(kind, c.name, null);
          } catch (e) {
            console.warn(`halugraph: could not reload ${c.kind} "${c.name}"`, e);
          }
        });
      applyAndTell(all.flatMap((c) => (c.kind === 'graph' ? [c.name] : [])), applyAll);
    };

    /** The listing of the atto programs. An older server has none (404); a message that came meanwhile is newer than the answer. */
    const loadAtto = async (): Promise<void> => {
      const mine = ++attoSeq;
      try {
        const res: unknown = await api.listAtto();
        if (mine === attoSeq && isAttoList(res)) set({ atto: { files: res.files, left: res.left } });
      } catch {
        // nothing of it is shown; the next change or reconnect tries again
      }
    };

    /** After a WebSocket reconnect: reconcile everything with /api/all (we may have missed file events). */
    const resync = async (): Promise<void> => {
      void loadAtto();
      let all: AllResponse;
      const before = saveCount;
      try {
        const res: unknown = await api.getAll();
        if (!isAllResponse(res)) throw new Error('unexpected /api/all response');
        all = res;
      } catch (e) {
        console.warn('halugraph: resync failed', e);
        return;
      }
      if (before !== saveCount) return resync(); // a save ended meanwhile: this answer may be older than it
      const apply = (kind: DocKind, name: string, disk: DiskDoc | null) => {
        if (!holdChange({ kind, name, event: disk ? 'change' : 'unlink' })) applyDiskVersion(kind, name, disk);
      };
      for (const [name, g] of Object.entries(all.graphs)) {
        apply('graph', name, { kind: 'graph', doc: g.graph, text: g.text, diagnostics: g.diagnostics ?? [], file: g.file });
      }
      for (const [name, n] of Object.entries(all.nodes)) {
        apply('node', name, { kind: 'node', doc: n.nodeType, text: n.text, diagnostics: n.diagnostics ?? [], file: n.file });
      }
      for (const [name, g] of Object.entries(get().graphs)) if (g.onDisk && !all.graphs[name]) apply('graph', name, null);
      for (const [name, n] of Object.entries(get().nodeTypes)) if (n.onDisk && !all.nodes[name]) apply('node', name, null);
      if (!holdChange({ kind: 'project', name: '', event: 'change' })) applyHlg(all.hlg);
      if (Array.isArray(all.assets)) set((s) => ({ assets: assetRecord(all.assets ?? [], s.assets) }));
      void get().refreshHistory();
    };

    /** The page's first server state (the WebSocket's or GET /api/state): what it holds is old news. */
    const noteFirstState = (st: ServerState) => {
      for (const c of Array.isArray(st.compiles) ? st.compiles : []) knownCompileIds.add(c.id);
    };

    /**
     * A later `state` (spec §7.6 "after a resync"): the agent compiles it brings that this tab had not seen,
     * queued or running, are announced while the tab has unsaved edits. A clean tab shows nothing after a
     * reconnect; a clean tab's ordinary state broadcast leaves an unseen agent compile to its own `compile`
     * message (the server sends that first, but a `state` built in between must not swallow the toast).
     */
    const noteLaterState = (st: ServerState, afterReconnect: boolean): CompileRecord[] => {
      const announce: CompileRecord[] = [];
      const dirty = get().isDirty();
      for (const c of Array.isArray(st.compiles) ? st.compiles : []) {
        if (knownCompileIds.has(c.id)) continue;
        const agentActive = c.requestedBy === 'agent' && (c.state === 'queued' || c.state === 'running');
        if (!agentActive || dirty || afterReconnect) knownCompileIds.add(c.id);
        if (agentActive && dirty) announce.push(c);
      }
      return announce;
    };

    const onWsMessage = (msg: WsMessage) => {
      switch (msg.type) {
        case 'state': {
          const first = get().server === null;
          const afterReconnect = reconnectState;
          reconnectState = false;
          set((s) => ({
            server: msg.state,
            ...(Array.isArray(msg.state.assets) ? { assets: assetRecord(msg.state.assets, s.assets) } : {}),
          }));
          if (first) noteFirstState(msg.state);
          else for (const record of noteLaterState(msg.state, afterReconnect)) emitUiEvent('agentCompileRequested', { record, resync: true });
          break;
        }
        case 'files':
          fileQueue = fileQueue.then(() => handleFileChanges(msg.changes));
          break;
        case 'atto':
          attoSeq++;
          set({ atto: { files: msg.files, left: msg.left } });
          break;
        case 'saved':
          void get().refreshHistory();
          break;
        case 'notification': {
          const n = msg.notification;
          deps.notify(n.message, n.level, { id: n.id, source: n.source, ...(n.title ? { title: n.title } : {}) });
          break;
        }
        case 'compile': {
          const rec = msg.compile;
          const unseen = !knownCompileIds.has(rec.id);
          knownCompileIds.add(rec.id);
          mergeCompile(rec);
          // *(agent compiles)* a compile the agent just requested (spec §7.6) — never one the artist requested
          if (unseen && rec.requestedBy === 'agent' && rec.state === 'queued') emitUiEvent('agentCompileRequested', { record: rec, resync: false });
          break;
        }
      }
    };

    const mergeCompile = (rec: CompileRecord) =>
      set((s) => {
        if (!s.server) return s;
        const idx = s.server.compiles.findIndex((c) => c.id === rec.id);
        const compiles = idx === -1 ? [rec, ...s.server.compiles] : s.server.compiles.map((c, i) => (i === idx ? rec : c));
        return { server: { ...s.server, compiles } };
      });

    /**
     * The answer to `POST /api/compile` is the record as it was created. The live stream (WebSocket) is
     * another connection and can be faster: when it already showed this compile, its record is at least as
     * new — keep it. (Merging the answer took a running compile back to "Queued…" while the agent worked.)
     */
    const addRequestedCompile = (rec: CompileRecord) => {
      knownCompileIds.add(rec.id);
      set((s) => {
        if (!s.server || s.server.compiles.some((c) => c.id === rec.id)) return s;
        return { server: { ...s.server, compiles: [rec, ...s.server.compiles] } };
      });
    };

    const connect = () => {
      if (ws) return;
      const onReconnect = () => {
        reconnectState = true; // the new socket's first message is its `state` (spec §7.6 "after a resync")
        void resync();
      };
      try {
        ws = deps.connectWs({ onReconnect, sessionCheck: sessionEndedByClose });
      } catch (e) {
        // No WebSocket (very old browser / blocked): the UI works, just without live updates.
        console.warn('halugraph: live updates unavailable', e);
        ws = null;
      }
      if (!ws) return;
      wsUnsubs = [ws.onMessage(onWsMessage), ws.onStatus((connected) => set({ wsConnected: connected }))];
      set({ wsConnected: ws.connected });
      // *(M7)* signed out / access removed / workspace stopped (a 401 anywhere, a close code on any socket):
      // the reconnect loop stops for good — SessionDialog says why
      const mine = ws;
      offSessionEnd = onSessionEnded(() => {
        if (ws === mine) mine.close();
      });
    };

    const load = async () => {
      set({ loadError: null });
      let all: AllResponse;
      try {
        const res: unknown = await api.getAll();
        if (!isAllResponse(res)) throw new Error(say('unexpected response from /api/all (is this a halugraph server of the same version?)'));
        all = res;
      } catch (e) {
        set({ ready: false, loadError: errorMessage(e) });
        initPromise = null;
        return;
      }
      const { graphs, nodeTypes } = docsFromAll(all);
      renames.graph.clear();
      renames.node.clear();
      set({
        graphs,
        nodeTypes,
        hlg: all.hlg,
        hlgBase: all.hlg,
        hlgDirty: false,
        hlgConflict: false,
        pendingDeletes: { graphs: [], nodes: [] },
        deletedDocs: { graphs: {}, nodes: {} },
        ready: true,
        ...(Array.isArray(all.assets) ? { assets: assetRecord(all.assets, get().assets) } : {}),
      });
      // Connect before the slower extras so file changes right after loading are not missed.
      connect();
      void loadAtto();
      const [, state] = await Promise.allSettled([get().refreshHistory(), api.getState()]);
      // The WebSocket sends a fresher `state` on connect; only fill in when it has not arrived yet.
      if (state.status === 'fulfilled' && state.value && !get().server) {
        const st = state.value;
        set((s) => ({ server: st, ...(Array.isArray(st.assets) && s.assets === null ? { assets: assetRecord(st.assets, null) } : {}) }));
        noteFirstState(st);
      }
    };

    /** After `from` became `to` here. */
    const noteRename = (kind: DocKind, from: string, to: string, onDisk: boolean) => {
      const known = renames[kind];
      for (const [file, name] of known) if (name === from) known.set(file, to);
      if (onDisk && !known.has(from)) known.set(from, to);
      if (known.get(to) === to) known.delete(to);
    };

    // ---- the store ---------------------------------------------------------

    return {
      ready: false,
      loadError: null,
      wsConnected: false,
      server: null,
      hlg: null,
      hlgDirty: false,
      hlgBase: null,
      hlgConflict: false,
      graphs: {},
      nodeTypes: {},
      pendingDeletes: { graphs: [], nodes: [] },
      deletedDocs: { graphs: {}, nodes: {} },
      selection: EMPTY_SELECTION,
      activeGraph: null,
      validation: [],
      history: [],
      saving: false,
      assets: null,
      atto: null,

      init() {
        if (!initPromise) {
          initPromise = load().catch((e: unknown) => {
            // Unexpected failure while applying the response: report it and allow a retry.
            set({ ready: false, loadError: errorMessage(e) });
            initPromise = null;
          });
        }
        return initPromise;
      },

      dispose() {
        for (const u of wsUnsubs) u();
        wsUnsubs = [];
        offSessionEnd?.();
        offSessionEnd = null;
        ws?.close();
        ws = null;
        if (validationTimer) clearTimeout(validationTimer);
        validationTimer = null;
        for (const t of unlinkChecks.values()) clearTimeout(t);
        unlinkChecks.clear();
      },

      updateGraph(name, fn, opts) {
        const g = get().graphs[name];
        if (!g) return;
        applyGraphEdit(name, fn(g.doc), opts);
      },

      mergeGraphEdit(name, base, next) {
        const g = get().graphs[name];
        const merged = g ? mergeInProject(name, base, next, g.doc, () => contextOf(get())) : null;
        if (!merged) return false;
        applyGraphEdit(name, merged);
        return true;
      },

      undo(name) {
        const g = get().graphs[name];
        if (!g) return;
        // A linked multi-graph step (updateGraphs) is undone in every graph it touched.
        const linked = linkedSteps.get(g.doc);
        if (linked && linked.members.some((m) => m.name === name)) {
          const all = linked.members.every((m) => {
            const mg = get().graphs[m.name];
            return mg !== undefined && mg.doc === m.after && mg.past[mg.past.length - 1] === m.before;
          });
          if (all) {
            for (const m of linked.members) undoOne(m.name);
            return;
          }
        }
        undoOne(name);
      },

      redo(name) {
        const g = get().graphs[name];
        if (!g) return;
        const linked = g.future.length ? linkedSteps.get(g.future[0]) : undefined;
        if (linked && linked.members.some((m) => m.name === name)) {
          const all = linked.members.every((m) => {
            const mg = get().graphs[m.name];
            return mg !== undefined && mg.doc === m.before && mg.future[0] === m.after;
          });
          if (all) {
            for (const m of linked.members) redoOne(m.name);
            return;
          }
        }
        redoOne(name);
      },

      updateGraphs(edits, opts = {}) {
        const names = Object.keys(edits).filter((n) => Object.hasOwn(edits, n) && get().graphs[n] !== undefined);
        if (names.length === 0) return false;
        let group: LinkedStep | undefined;
        if (opts.amend) {
          const found = linkedSteps.get(get().graphs[names[0]].doc);
          if (found && found.members.every((m) => get().graphs[m.name]?.doc === m.after)) group = found;
        }
        const changed: { name: string; before: GraphDoc; after: GraphDoc }[] = [];
        for (const name of names) {
          const before = get().graphs[name].doc;
          const member = group?.members.find((m) => m.name === name);
          applyGraphEdit(name, edits[name](before), member ? { history: false } : {});
          const after = get().graphs[name].doc;
          if (after !== before) changed.push({ name, before, after });
        }
        if (changed.length === 0) return false;
        if (group) {
          for (const c of changed) {
            const member = group.members.find((m) => m.name === c.name);
            if (member) {
              linkedSteps.delete(member.after);
              member.after = c.after;
            } else group.members.push(c);
          }
        } else group = { members: changed };
        for (const m of group.members) linkedSteps.set(m.after, group);
        return true;
      },


      createGraph(name, doc) {
        if (!safeNewName(name) || get().graphs[name] || caseClash(name, get().graphs, get().pendingDeletes.graphs)) return false;
        const wasPending = get().pendingDeletes.graphs.includes(name);
        const state = takingName('graph', name, newGraphState(name, doc ?? emptyGraph(), false));
        set((s) => ({ graphs: { ...s.graphs, [name]: state } }));
        if (wasPending) setPending('graph', get().pendingDeletes.graphs.filter((n) => n !== name));
        return true;
      },

      deleteGraph(name) {
        removeDoc('graph', name, true);
      },

      renameGraph(from, to) {
        const s = get();
        const g = s.graphs[from];
        if (!g || from === to || !safeNewName(to) || s.graphs[to]) return false;
        // case-only renames too: the save writes `to`, then deletes `from` — the same file there
        if (from.toLowerCase() === to.toLowerCase() || caseClash(to, s.graphs, s.pendingDeletes.graphs, from)) return false;
        // Compute every reference rewrite before touching state so a failure leaves the store unchanged.
        const rewrites = Object.entries(s.graphs).map(([name, cur]) => [name === from ? to : name, renameGraphReferences(cur.doc, from, to)] as const);
        // YAML diagnostics describe the old file (deleted on save), so they go with it.
        const moved = takingName('graph', to, g);
        set((st) => {
          const graphs = { ...withoutKey(st.graphs, from), [to]: moved };
          const pendingGraphs = st.pendingDeletes.graphs.filter((n) => n !== to);
          if (g.onDisk && !pendingGraphs.includes(from)) pendingGraphs.push(from);
          return {
            graphs,
            pendingDeletes: { ...st.pendingDeletes, graphs: pendingGraphs },
            ...(g.onDisk ? { deletedDocs: withDeleted(st, 'graph', from, asDeleted(g)) } : {}),
            activeGraph: st.activeGraph === from ? to : st.activeGraph,
            selection: st.selection.graph === from ? { ...st.selection, graph: to } : st.selection,
          };
        });
        noteRename('graph', from, to, g.onDisk);
        for (const [name, next] of rewrites) applyGraphEdit(name, next);
        for (const link of extractLinks.values()) if (link.child === from) link.child = to;
        for (const step of new Set(linkedSteps.values())) for (const m of step.members) if (m.name === from) m.name = to;
        if (get().hlg?.main === from) get().setHlg({ main: to });
        emitUiEvent('docRenamed', { kind: 'graph', from, to });
        return true;
      },

      updateNodeType(name, fn) {
        const d = get().nodeTypes[name];
        if (!d) return;
        const next = fn(d.doc);
        if (next === d.doc) return;
        patchNodeType(name, { doc: next, dirty: isDocDirty(next, d.base, d.onDisk, d.rewrite) });
      },

      createNodeType(name, def) {
        if (!safeNewName(name) || get().nodeTypes[name] || caseClash(name, get().nodeTypes, get().pendingDeletes.nodes)) return false;
        const wasPending = get().pendingDeletes.nodes.includes(name);
        const state = takingName('node', name, newDocState(name, def ?? emptyNodeType(), false));
        set((s) => ({ nodeTypes: { ...s.nodeTypes, [name]: state } }));
        if (wasPending) setPending('node', get().pendingDeletes.nodes.filter((n) => n !== name));
        return true;
      },

      deleteNodeType(name) {
        removeDoc('node', name, true);
      },

      renameNodeType(from, to) {
        const s = get();
        const d = s.nodeTypes[from];
        if (!d || from === to || !safeNewName(to) || s.nodeTypes[to]) return false;
        if (from.toLowerCase() === to.toLowerCase() || caseClash(to, s.nodeTypes, s.pendingDeletes.nodes, from)) return false;
        const rewrites = Object.entries(s.graphs).map(([name, g]) => [name, renameTypeReferences(g.doc, from, to)] as const);
        const moved = takingName('node', to, d);
        set((st) => {
          const pendingNodes = st.pendingDeletes.nodes.filter((n) => n !== to);
          if (d.onDisk && !pendingNodes.includes(from)) pendingNodes.push(from);
          return {
            nodeTypes: {
              ...withoutKey(st.nodeTypes, from),
              [to]: moved,
            },
            pendingDeletes: { ...st.pendingDeletes, nodes: pendingNodes },
            ...(d.onDisk ? { deletedDocs: withDeleted(st, 'node', from, asDeleted(d)) } : {}),
          };
        });
        noteRename('node', from, to, d.onDisk);
        for (const [name, next] of rewrites) applyGraphEdit(name, next);
        emitUiEvent('docRenamed', { kind: 'node', from, to });
        return true;
      },

      setHlg(patch) {
        const cur = get().hlg;
        if (!cur) return;
        const hlg = { ...cur, ...patch };
        const hlgDirty = !deepEqual(hlg, get().hlgBase);
        set({ hlg, hlgDirty, ...(hlgDirty ? {} : { hlgConflict: false }) });
      },

      extractGraph(parent, next, child, childDoc) {
        const p = get().graphs[parent];
        if (!p || parent === child || get().graphs[child] || !safeNewName(child)) return false;
        if (!get().createGraph(child, childDoc)) return false;
        const before = get().graphs[parent].doc;
        applyGraphEdit(parent, next);
        const after = get().graphs[parent].doc;
        if (after !== before) extractLinks.set(after, { child, stash: null });
        return true;
      },

      markForRewrite(kind, name) {
        if (!collection(kind)[name]) return;
        patchDoc(kind, name, { rewrite: true, dirty: true });
      },

      onBeforeSave(flush) {
        flushers.add(flush);
        return () => {
          flushers.delete(flush);
        };
      },

      flushPendingEdits() {
        for (const f of [...flushers]) {
          try {
            f();
          } catch (e) {
            console.error('halugraph: a beforeSave flusher failed', e);
          }
        }
      },

      isDirty() {
        const s = get();
        return (
          s.hlgDirty ||
          s.pendingDeletes.graphs.length > 0 ||
          s.pendingDeletes.nodes.length > 0 ||
          Object.values(s.graphs).some((g) => g.dirty) ||
          Object.values(s.nodeTypes).some((n) => n.dirty)
        );
      },

      save(message) {
        get().flushPendingEdits();
        const run = async (): Promise<SaveResponse> => {
          let res: SaveResponse;
          set({ saving: true });
          try {
            for (let refused = 0; ; ) {
              const sent = buildSave(message);
              inFlight = sent.keys;
              try {
                res = await api.save(sent.req);
              } catch (e) {
                const stale = staleFiles(e);
                if (!stale || refused > STALE_RETRIES) throw e;
                refused++;
                await takeStale(stale, refused > STALE_RETRIES);
                continue; // (what became a conflict throws there)
              }
              saveCount++;
              applySaved(sent);
              break;
            }
          } finally {
            inFlight = new Set();
            set({ saving: false });
            const held = [...heldChanges.values()];
            heldChanges.clear();
            if (held.length) fileQueue = fileQueue.then(() => handleFileChanges(held));
          }
          emitUiEvent('saved', { commit: res.commit, message: res.message });
          await get().refreshHistory();
          return res;
        };
        const p = saveChain.then(run, run);
        saveChain = p.catch(() => undefined);
        return p;
      },

      async compile(graph) {
        get().flushPendingEdits();
        if (get().isDirty()) await get().save();
        const res = await api.compile(graph ? { graph } : {});
        addRequestedCompile(res.compile);
        emitUiEvent('compileRequested', { id: res.compile.id, graph: res.compile.graph });
        return res.compile;
      },

      async cancelCompile(id) {
        await api.cancelCompile(id);
      },

      async cancelTask(id) {
        return (await api.cancelTask(id)).cancelled;
      },

      async sendAgentMessage(text, context, origin, keep, view) {
        await api.agentMessage({ text, ...(context ? { context } : {}), ...(origin ? { origin } : {}), ...(keep === false ? { keep } : {}), ...(view ? { view } : {}) });
      },

      async answerDialog(id, action, text, keep) {
        await api.answerDialog(id, { action, ...(text === undefined ? {} : { text }), ...(keep === false ? { keep } : {}) });
        set((s) => (s.server ? { server: { ...s.server, dialogs: s.server.dialogs.filter((d) => d.id !== id) } } : s));
      },

      async dismissDiagnostic(id) {
        await api.dismissDiagnostic(id);
        set((s) => (s.server ? { server: { ...s.server, diagnostics: s.server.diagnostics.filter((d) => d.id !== id) } } : s));
      },

      async clearAgentDiagnostics() {
        await api.clearDiagnostics();
        set((s) => (s.server ? { server: { ...s.server, diagnostics: s.server.diagnostics.filter((d) => d.source !== 'agent') } } : s));
      },

      async reloadFromDisk(kind, name) {
        const disk = await fetchDisk(kind, name);
        if (!disk) {
          removeDoc(kind, name, false);
          return;
        }
        const cur = collection(kind)[name];
        if (!cur) {
          applyDiskVersion(kind, name, disk);
          return;
        }
        takeDiskVersion(name, disk);
      },

      async resolveConflict(kind, name, choice) {
        const cur = collection(kind)[name];
        if (!cur) return;
        if (choice === 'keep') {
          patchDoc(kind, name, { conflict: false });
          return;
        }
        if (!cur.onDisk) {
          removeDoc(kind, name, false);
          return;
        }
        await get().reloadFromDisk(kind, name);
      },

      async resolveDeleteConflict(kind, name, choice) {
        if (!pendingList(kind).includes(name)) return;
        if (choice === 'delete') {
          const known = deletedDoc(kind, name);
          if (known) set((s) => ({ deletedDocs: withDeleted(s, kind, name, { ...known, conflict: false }) }));
          return;
        }
        const disk = await fetchDisk(kind, name);
        if (!pendingList(kind).includes(name)) return;
        setPending(kind, pendingList(kind).filter((n) => n !== name));
        applyDiskVersion(kind, name, disk);
      },

      resolveHlgConflict(choice) {
        const { hlgBase } = get();
        if (!get().hlgConflict || !hlgBase) return;
        set(choice === 'reload' ? { hlg: hlgBase, hlgDirty: false, hlgConflict: false } : { hlgConflict: false });
      },

      overwrite(shown) {
        const now = conflictsOf(get());
        for (const c of shown) {
          if (!now.some((n) => deepEqual(n, c))) continue; // settled, or changed again since: another question
          if (c.kind === 'hlg') get().resolveHlgConflict('keep');
          else if (c.deletedHere) void get().resolveDeleteConflict(c.kind, c.name, 'delete');
          else patchDoc(c.kind, c.name, { conflict: false });
        }
      },

      remindConflicts(hasBanner = () => false) {
        for (const c of conflictsOf(get())) {
          if (hasBanner(c)) continue;
          if (c.kind === 'hlg') hlgConflictToast(true);
          else if (c.deletedHere) deleteConflictToast(c.kind, c.name, true);
          else conflictToast(c.kind, c.name, !collection(c.kind)[c.name].onDisk, true);
        }
      },

      async refreshHistory() {
        const seq = ++historySeq;
        try {
          const res = await api.history(HISTORY_LIMIT);
          // Overlapping refreshes (save + WS `saved`): only the newest request may write.
          if (seq === historySeq) set({ history: res?.commits ?? [] });
        } catch {
          // history is best-effort (e.g. git hiccup); keep the previous list
        }
      },

      setSelection(sel) {
        set((s) => ({ selection: { ...s.selection, ...sel } }));
      },

      setActiveGraph(name) {
        set({ activeGraph: name });
      },

      noteAssets(infos) {
        if (infos.length === 0) return;
        set((s) => {
          const merged = { ...(s.assets ?? {}) };
          for (const a of infos) if (isAssetInfo(a)) merged[a.file] = a;
          const next = assetRecord(Object.values(merged), s.assets);
          return next === s.assets ? s : { assets: next };
        });
      },

      beginAssetGesture() {
        const known: ReadonlySet<string> = new Set(Object.keys(get().assets ?? {}));
        assetGestures.add(known);
        let ended = false;
        return () => {
          if (ended) return;
          ended = true;
          assetGestures.delete(known);
          scheduleValidation();
        };
      },

      isPendingAsset(file) {
        return isPendingAsset(file);
      },

      forgetAssets(files) {
        set((s) => {
          if (!s.assets || !files.some((f) => Object.hasOwn(s.assets!, f))) return s;
          const gone = new Set(files);
          return { assets: assetRecord(Object.values(s.assets).filter((a) => !gone.has(a.file)), null) };
        });
      },
    };
  });

  // ---- validation (debounced) -----------------------------------------------
  const runValidation = () => {
    validationTimer = null;
    const s = store.getState();
    const ctx = contextOf(s);
    let computed: Diagnostic[];
    try {
      computed = deps.validate(ctx);
      // a file a running upload-then-attach gesture brought in is not attached YET: pending, not unused
      if (assetGestures.size > 0) computed = computed.filter((d) => !(d.code === 'unused-asset' && d.file && isPendingAsset(d.file)));
      // a file the SAVED version of an edited graph still uses is not unused yet: its graph file on disk
      // references it (Clean up and the server keep it, Undo brings the reference back). It is reported
      // once that graph is saved without it. Matched like Clean up (unusedAssets: Unicode form, case).
      const saved = Object.fromEntries(Object.entries(s.graphs).flatMap(([n, g]) => (g.onDisk && g.dirty ? [[n, g.base] as const] : [])));
      if (s.assets && Object.keys(saved).length > 0 && computed.some((d) => d.code === 'unused-asset')) {
        const unusedOnDisk = new Set(unusedAssets(saved, s.assets));
        computed = computed.filter((d) => !(d.code === 'unused-asset' && d.file && !unusedOnDisk.has(d.file)));
      }
    } catch (e) {
      if (!validatorWarned) console.warn('halugraph: validation failed', e);
      validatorWarned = true;
      return;
    }
    const seen = new Set<string>();
    const out: Diagnostic[] = [];
    const docDiagnostics = [...Object.values(s.graphs), ...Object.values(s.nodeTypes)].flatMap((d) => d.diagnostics);
    for (const d of [...docDiagnostics, ...computed]) {
      if (seen.has(d.id)) continue;
      seen.add(d.id);
      out.push(d);
    }
    store.setState({ validation: out });
  };

  function scheduleValidation() {
    if (validationTimer) clearTimeout(validationTimer);
    validationTimer = setTimeout(runValidation, deps.validationDelay);
  }

  // a settled conflict takes its question off the screen: its Reload would drop later edits
  store.subscribe((s) => {
    if (askedIn.size === 0) return;
    const open = new Set(conflictsOf(s).map((c) => docKey(c.kind === 'hlg' ? 'project' : c.kind, c.name)));
    for (const [key, id] of [...askedIn]) {
      if (open.has(key)) continue;
      askedIn.delete(key);
      deps.dismiss(id);
    }
  });

  store.subscribe((s, prev) => {
    if (s.graphs === prev.graphs && s.nodeTypes === prev.nodeTypes && s.hlg?.main === prev.hlg?.main && s.assets === prev.assets) return;
    scheduleValidation();
  });

  return store;
}

/** The application store. */
export const useStore: AppStore = createAppStore();
