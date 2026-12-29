/**
 * The UI store (zustand) — contract in docs/spec.md §7.2.
 *
 * Holds the in-memory project (graphs, node types, .hlg) with per-doc dirty tracking against the
 * last known disk version (`base`), per-graph undo/redo with coalescing, pending deletes, the live
 * ServerState pushed over the WebSocket, validation of the in-memory docs and git history.
 *
 * `createAppStore(deps)` builds an isolated store (tests); `useStore` is the app's instance.
 */
import { create, type StoreApi, type UseBoundStore } from 'zustand';
import type { AgentMessageRequest, AllResponse, SaveRequest, SaveResponse, WsMessage } from '../../shared/api';
import {
  emptyGraph,
  emptyNodeType,
  isValidEntityName,
  nonPortableNameProblem,
  renameGraphReferences,
  renameTypeReferences,
  unusedAssets,
  validateProject,
} from '../../shared';
import type {
  AssetInfo,
  CommitInfo,
  CompileRecord,
  Diagnostic,
  FileChange,
  GraphDoc,
  MessageOrigin,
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
import { isAllResponse } from './guards';
import { recordEdit, redoStep, undoStep, type EditOptions } from './history';
import { notify as defaultNotify, type NotifyOptions } from './ui';

// ---------------------------------------------------------------------------
// Types (spec §7.2)
// ---------------------------------------------------------------------------

export interface DocState<T> {
  name: string;
  doc: T;
  /** Last known disk version (what `dirty` compares against). */
  base: T;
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

/** A document as read from disk, discriminated by kind. */
type DiskDoc =
  | { kind: 'graph'; doc: GraphDoc; diagnostics: Diagnostic[]; file?: string }
  | { kind: 'node'; doc: NodeTypeDef; diagnostics: Diagnostic[]; file?: string };

export interface Store {
  ready: boolean;
  loadError: string | null;
  wsConnected: boolean;
  server: ServerState | null;
  hlg: HlgFile | null;
  hlgDirty: boolean;
  /** .hlg as last loaded/saved (what hlgDirty compares against). */
  hlgBase: HlgFile | null;
  graphs: Record<string, GraphState>;
  nodeTypes: Record<string, DocState<NodeTypeDef>>;
  pendingDeletes: { graphs: string[]; nodes: string[] };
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
  save(message?: string): Promise<SaveResponse>;
  compile(graph?: string): Promise<CompileRecord>;
  cancelCompile(id: string): Promise<void>;
  /** *(background tasks, spec §6.6)* Cancel a task without a compile; false: it had already ended. */
  cancelTask(id: string): Promise<boolean>;
  /**
   * Queue a message for the agent. *(agent compiles)* `origin`: `problems` / `review` for a text halugraph generated
   * (Problems › Ask agent to fix, the Inspector's review); none for a text the artist typed (spec §7.2).
   */
  sendAgentMessage(text: string, context?: AgentMessageRequest['context'], origin?: MessageOrigin, keep?: false): Promise<void>;
  /** `keep: false` *(tracked prompts, spec §6.7)*, here and for a message: leave it out of the stored conversation. */
  answerDialog(id: string, action: string, text?: string, keep?: false): Promise<void>;
  dismissDiagnostic(id: string): Promise<void>;
  clearAgentDiagnostics(): Promise<void>;
  reloadFromDisk(kind: DocKind, name: string): Promise<void>;
  /** Resolve a disk conflict: 'reload' takes the disk version, 'keep' keeps the local edits. */
  resolveConflict(kind: DocKind, name: string, choice: 'reload' | 'keep'): Promise<void>;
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

function docsFromAll(all: AllResponse) {
  const graphs: Record<string, GraphState> = {};
  for (const [name, g] of Object.entries(all.graphs)) {
    graphs[name] = newGraphState(name, g.graph, true, { diagnostics: g.diagnostics ?? [], file: g.file });
  }
  const nodeTypes: Record<string, DocState<NodeTypeDef>> = {};
  for (const [name, n] of Object.entries(all.nodes)) {
    nodeTypes[name] = newDocState(name, n.nodeType, true, { diagnostics: n.diagnostics ?? [], file: n.file });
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
    validate: validateProject,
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
  /** The next `state` message is the first of a reconnected socket (a resync). */
  let reconnectState = false;

  const store = create<Store>()((set, get) => {
    // ---- internal helpers (closures over set/get) --------------------------

    const collection = (kind: DocKind) => (kind === 'graph' ? get().graphs : get().nodeTypes);
    const pendingList = (kind: DocKind) => (kind === 'graph' ? get().pendingDeletes.graphs : get().pendingDeletes.nodes);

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
        const restored = link.stash;
        set((s) => ({
          graphs: { ...s.graphs, [restored.name]: restored },
          pendingDeletes: { ...s.pendingDeletes, graphs: s.pendingDeletes.graphs.filter((n) => n !== restored.name) },
        }));
      }
      if (link) link.stash = null;
      patchGraph(name, { ...step.state, doc: step.doc, dirty: isDocDirty(step.doc, g.base, g.onDisk, g.rewrite) });
    };

    const conflictToast = (kind: DocKind, name: string, deleted: boolean) => {
      // Toast buttons are fire-and-forget: report failures (e.g. server unreachable) as a toast.
      const resolve = (choice: 'reload' | 'keep') => () => {
        get()
          .resolveConflict(kind, name, choice)
          .catch((e: unknown) => deps.notify(`Could not reload ${kindLabel(kind).toLowerCase()} "${name}": ${errorMessage(e)}`, 'error', { title: 'Reload failed' }));
      };
      deps.notify(
        `${kindLabel(kind)} "${name}" ${deleted ? 'was deleted' : 'changed'} on disk while you have unsaved edits.`,
        'warning',
        {
          title: 'External change',
          actions: [
            { label: deleted ? 'Discard mine' : 'Reload', run: resolve('reload') },
            { label: 'Keep mine', run: resolve('keep') },
          ],
        },
      );
    };

    /** Replace doc + base with the disk version (graphs keep an undo step back to the old doc). */
    const takeDiskVersion = (name: string, disk: DiskDoc) => {
      const meta = { dirty: false, rewrite: false, conflict: false, onDisk: true, diagnostics: disk.diagnostics, ...(disk.file !== undefined ? { file: disk.file } : {}) };
      if (disk.kind === 'graph') {
        applyGraphEdit(name, disk.doc);
        patchGraph(name, { base: disk.doc, ...meta });
      } else {
        patchNodeType(name, { doc: disk.doc, base: disk.doc, ...meta });
      }
    };

    /**
     * Reconcile one doc with its disk version (null = gone on disk). Clean docs follow the disk,
     * dirty docs get `conflict` (unless the disk already equals the local version).
     */
    const applyDiskVersion = (kind: DocKind, name: string, disk: DiskDoc | null) => {
      const pending = pendingList(kind);
      if (pending.includes(name)) {
        // The user deleted it locally; the save will delete it on disk. Forget it once it is gone.
        if (!disk) setPending(kind, pending.filter((n) => n !== name));
        return;
      }
      const cur = collection(kind)[name];
      if (!cur) {
        if (!disk) return;
        const extra = { diagnostics: disk.diagnostics, file: disk.file };
        if (disk.kind === 'graph') set((s) => ({ graphs: { ...s.graphs, [name]: newGraphState(name, disk.doc, true, extra) } }));
        else set((s) => ({ nodeTypes: { ...s.nodeTypes, [name]: newDocState(name, disk.doc, true, extra) } }));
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
      const fileInfo = disk.file !== undefined ? { file: disk.file } : {};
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
      if (cur.onDisk && deepEqual(cur.base, disk.doc)) return; // disk unchanged relative to what we know
      patchDoc(kind, name, { base: disk.doc, onDisk: true, dirty: true, conflict: true, diagnostics: disk.diagnostics, ...fileInfo });
      conflictToast(kind, name, false);
    };

    const fetchDisk = async (kind: DocKind, name: string): Promise<DiskDoc | null> => {
      try {
        if (kind === 'graph') {
          const r = await api.getGraph(name);
          return { kind, doc: r.graph, diagnostics: r.diagnostics ?? [], file: r.file };
        }
        const r = await api.getNode(name);
        return { kind, doc: r.nodeType, diagnostics: r.diagnostics ?? [], file: r.file };
      } catch (e) {
        if (e instanceof ApiRequestError && e.status === 404) return null;
        throw e;
      }
    };

    const reloadHlg = async () => {
      const project = await api.getProject();
      if (get().hlgDirty) {
        if (!deepEqual(project.hlg, get().hlgBase)) {
          set({ hlgBase: project.hlg, hlgDirty: !deepEqual(get().hlg, project.hlg) });
          deps.notify('The project file (.hlg) changed on disk while you have unsaved project settings. Saving will overwrite it.', 'warning', {
            title: 'External change',
          });
        }
        return;
      }
      set({ hlg: project.hlg, hlgBase: project.hlg, hlgDirty: false });
    };

    /** Pending checks of clean docs deleted on disk (UNLINK_GRACE_MS), by kind + name. */
    const unlinkChecks = new Map<string, ReturnType<typeof setTimeout>>();
    const docKey = (kind: DocKind, name: string) => `${kind}\u0000${name}`;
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
          applyDiskVersion(kind, name, await fetchDisk(kind, name));
        } catch (e) {
          console.warn(`halugraph: could not reload ${kindLabel(kind).toLowerCase()} "${name}"`, e);
        }
      });
    };

    const handleFileChanges = async (changes: FileChange[]) => {
      // Last event per doc wins.
      const latest = new Map<string, FileChange>();
      for (const c of changes) latest.set(`${c.kind}\u0000${c.name}`, c);
      for (const c of latest.values()) {
        try {
          if (c.kind === 'project') {
            await reloadHlg();
            continue;
          }
          if (c.kind !== 'graph' && c.kind !== 'node') continue; // unknown kind from a newer server
          const kind: DocKind = c.kind;
          cancelUnlinkCheck(kind, c.name); // a newer event of the doc decides
          if (pendingList(kind).includes(c.name) && c.event !== 'unlink') continue;
          const cur = collection(kind)[c.name];
          if (c.event === 'unlink' && cur && !cur.dirty && !pendingList(kind).includes(c.name)) {
            // clean: wait a moment — deleted and written again is a change (UNLINK_GRACE_MS)
            const key = docKey(kind, c.name);
            unlinkChecks.set(
              key,
              setTimeout(() => {
                unlinkChecks.delete(key);
                recheckDisk(kind, c.name);
              }, deps.unlinkGraceMs ?? UNLINK_GRACE_MS),
            );
            continue;
          }
          const disk = c.event === 'unlink' ? null : await fetchDisk(kind, c.name);
          applyDiskVersion(kind, c.name, disk);
        } catch (e) {
          console.warn(`halugraph: could not reload ${c.kind} "${c.name}"`, e);
        }
      }
    };

    /** After a WebSocket reconnect: reconcile everything with /api/all (we may have missed file events). */
    const resync = async () => {
      let all: AllResponse;
      try {
        const res: unknown = await api.getAll();
        if (!isAllResponse(res)) throw new Error('unexpected /api/all response');
        all = res;
      } catch (e) {
        console.warn('halugraph: resync failed', e);
        return;
      }
      for (const [name, g] of Object.entries(all.graphs)) {
        applyDiskVersion('graph', name, { kind: 'graph', doc: g.graph, diagnostics: g.diagnostics ?? [], file: g.file });
      }
      for (const [name, n] of Object.entries(all.nodes)) {
        applyDiskVersion('node', name, { kind: 'node', doc: n.nodeType, diagnostics: n.diagnostics ?? [], file: n.file });
      }
      for (const [name, g] of Object.entries(get().graphs)) if (g.onDisk && !all.graphs[name]) applyDiskVersion('graph', name, null);
      for (const [name, n] of Object.entries(get().nodeTypes)) if (n.onDisk && !all.nodes[name]) applyDiskVersion('node', name, null);
      if (!get().hlgDirty) set({ hlg: all.hlg, hlgBase: all.hlg });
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
        if (!isAllResponse(res)) throw new Error('unexpected response from /api/all (is this a halugraph server of the same version?)');
        all = res;
      } catch (e) {
        set({ ready: false, loadError: errorMessage(e) });
        initPromise = null;
        return;
      }
      const { graphs, nodeTypes } = docsFromAll(all);
      set({
        graphs,
        nodeTypes,
        hlg: all.hlg,
        hlgBase: all.hlg,
        hlgDirty: false,
        pendingDeletes: { graphs: [], nodes: [] },
        ready: true,
        ...(Array.isArray(all.assets) ? { assets: assetRecord(all.assets, get().assets) } : {}),
      });
      // Connect before the slower extras so file changes right after loading are not missed.
      connect();
      const [, state] = await Promise.allSettled([get().refreshHistory(), api.getState()]);
      // The WebSocket sends a fresher `state` on connect; only fill in when it has not arrived yet.
      if (state.status === 'fulfilled' && state.value && !get().server) {
        const st = state.value;
        set((s) => ({ server: st, ...(Array.isArray(st.assets) && s.assets === null ? { assets: assetRecord(st.assets, null) } : {}) }));
        noteFirstState(st);
      }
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
      graphs: {},
      nodeTypes: {},
      pendingDeletes: { graphs: [], nodes: [] },
      selection: EMPTY_SELECTION,
      activeGraph: null,
      validation: [],
      history: [],
      saving: false,
      assets: null,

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
        set((s) => ({ graphs: { ...s.graphs, [name]: newGraphState(name, doc ?? emptyGraph(), false) } }));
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
        const moved: GraphState = { ...g, name: to, onDisk: false, dirty: true, conflict: false, file: undefined, diagnostics: [] };
        set((st) => {
          const graphs = { ...withoutKey(st.graphs, from), [to]: moved };
          const pendingGraphs = st.pendingDeletes.graphs.filter((n) => n !== to);
          if (g.onDisk && !pendingGraphs.includes(from)) pendingGraphs.push(from);
          return {
            graphs,
            pendingDeletes: { ...st.pendingDeletes, graphs: pendingGraphs },
            activeGraph: st.activeGraph === from ? to : st.activeGraph,
            selection: st.selection.graph === from ? { ...st.selection, graph: to } : st.selection,
          };
        });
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
        set((s) => ({ nodeTypes: { ...s.nodeTypes, [name]: newDocState(name, def ?? emptyNodeType(), false) } }));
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
        set((st) => {
          const pendingNodes = st.pendingDeletes.nodes.filter((n) => n !== to);
          if (d.onDisk && !pendingNodes.includes(from)) pendingNodes.push(from);
          return {
            nodeTypes: {
              ...withoutKey(st.nodeTypes, from),
              [to]: { ...d, name: to, onDisk: false, dirty: true, conflict: false, file: undefined, diagnostics: [] },
            },
            pendingDeletes: { ...st.pendingDeletes, nodes: pendingNodes },
          };
        });
        for (const [name, next] of rewrites) applyGraphEdit(name, next);
        emitUiEvent('docRenamed', { kind: 'node', from, to });
        return true;
      },

      setHlg(patch) {
        const cur = get().hlg;
        if (!cur) return;
        const hlg = { ...cur, ...patch };
        set({ hlg, hlgDirty: !deepEqual(hlg, get().hlgBase) });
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
          const s = get();
          const graphs: Record<string, GraphDoc> = {};
          const nodes: Record<string, NodeTypeDef> = {};
          for (const [name, g] of Object.entries(s.graphs)) if (g.dirty) graphs[name] = g.doc;
          for (const [name, n] of Object.entries(s.nodeTypes)) if (n.dirty) nodes[name] = n.doc;
          const deletedGraphs = [...s.pendingDeletes.graphs];
          const deletedNodes = [...s.pendingDeletes.nodes];
          const hlg = s.hlgDirty && s.hlg ? s.hlg : null;
          const req: SaveRequest = {};
          if (message && message.trim()) req.message = message.trim();
          if (Object.keys(graphs).length) req.graphs = graphs;
          if (Object.keys(nodes).length) req.nodes = nodes;
          if (deletedGraphs.length || deletedNodes.length) {
            req.deleted = {};
            if (deletedGraphs.length) req.deleted.graphs = deletedGraphs;
            if (deletedNodes.length) req.deleted.nodes = deletedNodes;
          }
          if (hlg) req.hlg = hlg;

          set({ saving: true });
          let res: SaveResponse;
          try {
            res = await api.save(req);
          } finally {
            set({ saving: false });
          }

          set((st) => {
            const nextGraphs = { ...st.graphs };
            for (const [name, sent] of Object.entries(graphs)) {
              const g = nextGraphs[name];
              if (!g) continue;
              nextGraphs[name] = { ...g, base: sent, onDisk: true, conflict: false, diagnostics: [], rewrite: false, dirty: isDocDirty(g.doc, sent, true) };
            }
            const nextNodes = { ...st.nodeTypes };
            for (const [name, sent] of Object.entries(nodes)) {
              const n = nextNodes[name];
              if (!n) continue;
              nextNodes[name] = { ...n, base: sent, onDisk: true, conflict: false, diagnostics: [], rewrite: false, dirty: isDocDirty(n.doc, sent, true) };
            }
            const patch: Partial<Store> = {
              graphs: nextGraphs,
              nodeTypes: nextNodes,
              pendingDeletes: {
                graphs: st.pendingDeletes.graphs.filter((n) => !deletedGraphs.includes(n)),
                nodes: st.pendingDeletes.nodes.filter((n) => !deletedNodes.includes(n)),
              },
            };
            if (hlg) {
              patch.hlgBase = hlg;
              patch.hlgDirty = !deepEqual(st.hlg, hlg);
            }
            return patch;
          });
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

      async sendAgentMessage(text, context, origin, keep) {
        await api.agentMessage({ text, ...(context ? { context } : {}), ...(origin ? { origin } : {}), ...(keep === false ? { keep } : {}) });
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
    const ctx: ProjectContext = {
      graphs: Object.fromEntries(Object.entries(s.graphs).map(([n, g]) => [n, g.doc])),
      nodeTypes: Object.fromEntries(Object.entries(s.nodeTypes).map(([n, d]) => [n, d.doc])),
      ...(s.hlg ? { main: s.hlg.main } : {}),
      ...(s.assets ? { assets: s.assets } : {}),
    };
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

  store.subscribe((s, prev) => {
    if (s.graphs === prev.graphs && s.nodeTypes === prev.nodeTypes && s.hlg?.main === prev.hlg?.main && s.assets === prev.assets) return;
    scheduleValidation();
  });

  return store;
}

/** The application store. */
export const useStore: AppStore = createAppStore();
