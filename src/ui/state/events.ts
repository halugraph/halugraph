/**
 * Tiny typed event bus for cross-cutting UI signals that are not state:
 * - `revealNode`: the graph editor should center + highlight a node (workbench.revealNode).
 * - `docRenamed` / `docRemoved`: open editor tabs follow renames / close for removed docs — except a doc
 *   whose file was deleted outside halugraph (`external`): its tab stays and shows the doc again if the
 *   file comes back.
 * - `saved` / `compileRequested`: hooks for the tutorial and other observers.
 * - `addNode`: ask the graph editor of `graph` to create a node of `type` (Library double-click / Enter,
 *   Inspector, tutorial). `position` is in flow coordinates; omitted = center of the visible viewport.
 *   The editor selects the new node. If the graph has no open editor, it is opened first by the emitter
 *   (workbench.openGraph) and the editor consumes the request on mount via `takePendingAddNode(graph)`.
 * - `focusInspector`: move keyboard focus to a field of the Inspector (canvas Enter → action, F2 → id).
 * - `openDocs`: workbench.openDocs(page) found the docs tab `panelId` already open — that tab should
 *   show `page` again (the user may have browsed elsewhere inside it; its id keeps the first page).
 * - *(agent compiles)* `agentCompileRequested`: the store learned of a compile the agent requested (spec §7.2, §7.6)
 *   — from a `compile` message that brought a queued record new to this tab (`resync: false`), or from a later
 *   `state` that brought one this tab had not seen, queued or running, while it has unsaved edits (`resync: true`).
 *   Emitted once per compile, after the record is in `server.compiles`; `commands/agentCompiles.ts` shows the toasts.
 * - *(graphs by default)* `graphReloaded`: a graph changed on disk and is shown as it is there now (`added`, `changed`: node
 *   ids; one event per graph, after all graphs that changed together are in the store). `showNodes`: workbench.revealNodes /
 *   followGraph opened `graph`; its editor takes the nodes with `takePendingNodes`.
 */
import type { Position } from '../../shared';
import type { AgentCli, CompileRecord } from '../../shared/types';

export interface UiEvents {
  revealNode: { graph: string; nodeId: string };
  docRenamed: { kind: 'graph' | 'node'; from: string; to: string };
  docRemoved: { kind: 'graph' | 'node'; name: string; external?: boolean };
  saved: { commit: string | null; message: string };
  compileRequested: { id: string; graph: string };
  addNode: { graph: string; type: string; position?: Position };
  focusInspector: { field: 'action' | 'id' | 'label' };
  openDocs: { panelId: string; page: string; anchor?: string };
  /** *(M3)* Open the attachment viewer (lightbox / player / preview) for one attachment of a node. */
  openAttachment: { graph: string; nodeId: string; name: string };
  /** *(M3)* Open the sketch pad: a new sketch for the node, or `name` to edit an existing sketch attachment. */
  openSketch: { graph: string; nodeId: string; name?: string };
  /** *(M5)* Show a terminal tab: an existing session by id, or a new one (optionally launching an agent CLI — *(OpenCode)* any `AgentCli`). */
  openTerminal: { id?: string; agent?: AgentCli };
  /** *(agent compiles)* A compile the agent requested, new to this tab (see the module header). */
  agentCompileRequested: { record: CompileRecord; resync: boolean };
  graphReloaded: { graph: string; added: string[]; changed: string[] };
  showNodes: { graph: string };
  /** *(atto view, spec §15.1)* A shown program got another name on disk: its tabs, by their former and new names (`attoNames.ts`). */
  attoRenamed: { tabs: [string, string][] };
}

type Handler<K extends keyof UiEvents> = (payload: UiEvents[K]) => void;

const handlers: { [K in keyof UiEvents]?: Set<Handler<K>> } = {};

/** Subscribe; returns an unsubscribe function. */
export function onUiEvent<K extends keyof UiEvents>(type: K, handler: Handler<K>): () => void {
  let set = handlers[type] as Set<Handler<K>> | undefined;
  if (!set) {
    set = new Set();
    // Mapped-type index writes need a widened view; the key/handler types match by construction.
    (handlers as Record<string, unknown>)[type] = set;
  }
  set.add(handler);
  return () => {
    set.delete(handler);
  };
}

/** Emit synchronously; a throwing handler is logged and does not stop the others. */
export function emitUiEvent<K extends keyof UiEvents>(type: K, payload: UiEvents[K]): void {
  const set = handlers[type] as Set<Handler<K>> | undefined;
  if (!set) return;
  for (const h of [...set]) {
    try {
      h(payload);
    } catch (e) {
      console.error(`halugraph: ${type} handler failed`, e);
    }
  }
}

const pendingAddNodes = new Map<string, UiEvents['addNode'][]>();

/**
 * Request a new node in `graph`: emitted immediately for a mounted editor, and also remembered so an
 * editor that mounts later (e.g. just opened by the emitter) can pick it up with takePendingAddNode.
 * Editors that handle the live event must call takePendingAddNode(graph) to consume it.
 */
export function requestAddNode(req: UiEvents['addNode']): void {
  const list = pendingAddNodes.get(req.graph) ?? [];
  list.push(req);
  pendingAddNodes.set(req.graph, list);
  emitUiEvent('addNode', req);
}

/** Consume (and return) pending add-node requests for `graph`, oldest first. */
export function takePendingAddNode(graph: string): UiEvents['addNode'][] {
  const list = pendingAddNodes.get(graph) ?? [];
  pendingAddNodes.delete(graph);
  return list;
}

const addFallbacks = new Set<ReturnType<typeof setTimeout>>();

/**
 * Run `fn` after `ms` — the safety net of an add request no editor took (panels/library/addNode.ts).
 * Kept here, next to the pending requests, so resetting those also cancels their fallbacks.
 */
export function scheduleAddFallback(fn: () => void, ms: number): void {
  const t = setTimeout(() => {
    addFallbacks.delete(t);
    fn();
  }, ms);
  addFallbacks.add(t);
}

/** Test helper: forget pending requests and cancel their fallbacks (a stale one would take the next test's request). */
export function __resetPendingAddNodesForTests(): void {
  pendingAddNodes.clear();
  for (const t of addFallbacks) clearTimeout(t);
  addFallbacks.clear();
}
