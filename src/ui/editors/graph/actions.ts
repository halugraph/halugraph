/**
 * Graph editor actions: every edit the canvas, its menus, the toolbar and the "Graph" commands make,
 * expressed with the pure ops of src/shared and applied through the store (`updateGraph`), one undo
 * step per user action. They read the current store state when called, so they are safe to call
 * from event handlers and after awaited dialogs.
 */
import type { StoreApi } from 'zustand/vanilla';
import { addCustomPort, promotePortToType, promoteProblem } from '../../state/customPorts';
import { fitProblem, typeDefIn } from '../../state/mapRules';
import { newNameProblem } from '../../state/newName';
import {
  COMMENT_TYPE,
  GRAPH_INPUT_TYPE,
  GRAPH_OUTPUT_TYPE,
  OUTPUT_TYPE,
  SUBGRAPH_TYPE,
  addNode,
  callFits,
  canConnect,
  connect,
  copyNodes,
  createNode,
  disconnectPort,
  extractSubgraph,
  graphInterface,
  isMapNode,
  isValidEntityName,
  isValidNodeId,
  moveConnections,
  moveNodes,
  pasteNodes,
  reconnectEdge,
  removeEdges,
  removeNodes,
  removePort,
  renameNode,
  renamePort,
  syncSubgraphPorts,
  updateNode,
  type ClipboardData,
  type Edge,
  type GraphDoc,
  type GraphNode,
  type NewPortWire,
  type Position,
  type PortRef,
  type Side,
} from '../../../shared';
import { messageAgentInDialog } from '../../commands/builtin';
import { useStore } from '../../state/store';
import { notify, showDialog } from '../../state/ui';
import { workbench } from '../../state/workbench';
import { noteEntered } from './graphPath';
import { offsetTo } from './clipboard';
import { edgesOf, nodeIndex, type Size } from './convert';
import type { EditorUiState } from './editorContext';
import { tidyLayout } from './layout';

/** Offset of a paste / duplicate that does not go to the pointer. */
export const PASTE_OFFSET = 40;

const EMPTY: readonly string[] = [];

/** The graph's doc in the store (undefined when it does not exist). */
export function docOf(graph: string): GraphDoc | undefined {
  return useStore.getState().graphs[graph]?.doc;
}

/** Selected node / edge ids of `graph` (empty when the selection belongs to another graph). */
export function selectionOf(graph: string): { nodes: readonly string[]; edges: readonly string[] } {
  const sel = useStore.getState().selection;
  return sel.graph === graph ? { nodes: sel.nodes, edges: sel.edges } : { nodes: EMPTY, edges: EMPTY };
}

/** Replace the selection with nodes / edges of `graph`. */
export function select(graph: string, nodes: readonly string[], edges: readonly string[] = []): void {
  const cur = useStore.getState().selection;
  if (cur.graph === graph && sameList(cur.nodes, nodes) && sameList(cur.edges, edges)) return;
  useStore.getState().setSelection({ graph, nodes: [...nodes], edges: [...edges] });
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/** Selected ids that still exist in the doc. */
function liveSelection(graph: string): { doc: GraphDoc; nodes: string[]; edges: string[] } | null {
  const doc = docOf(graph);
  if (!doc) return null;
  const sel = selectionOf(graph);
  const idx = nodeIndex(doc);
  const edgeIds = new Set(edgesOf(doc).map((e) => e.id));
  return { doc, nodes: sel.nodes.filter((id) => idx.has(id)), edges: sel.edges.filter((id) => edgeIds.has(id)) };
}

// ---------------------------------------------------------------------------
// Creating nodes
// ---------------------------------------------------------------------------

export interface AddNodeOptions {
  position?: Position;
  /** For `subgraph` nodes: the called graph (ports mirror its interface). */
  subgraph?: string;
  /** Wire the new node to this port (first compatible port of the new node). */
  wire?: PortRef | null;
  /** Select the new node (default true). */
  select?: boolean;
}

/**
 * Connect `nodeId`'s first compatible port to `wire`: an output wire goes to the first input that can
 * take it, an input wire comes from the first output. Returns the doc unchanged when none fits.
 */
export function autoWire(doc: GraphDoc, nodeId: string, wire: PortRef): GraphDoc {
  const node = nodeIndex(doc).get(nodeId);
  if (!node) return doc;
  if (wire.side === 'output') {
    const from = { node: wire.node, index: wire.index };
    for (let i = 0; i < node.inputs.length; i++) if (canConnect(doc, from, { node: nodeId, index: i })) return connect(doc, from, { node: nodeId, index: i });
  } else {
    const to = { node: wire.node, index: wire.index };
    for (let i = 0; i < node.outputs.length; i++) if (canConnect(doc, { node: nodeId, index: i }, to)) return connect(doc, { node: nodeId, index: i }, to);
  }
  return doc;
}

/** Build (but do not add) a node of `type` for `graph`, with a fresh id. */
export function buildNode(graph: string, type: string, opts: AddNodeOptions = {}): GraphNode | null {
  const s = useStore.getState();
  const doc = s.graphs[graph]?.doc;
  if (!doc) return null;
  const def = typeDefIn(s, doc, type);
  const target = type === SUBGRAPH_TYPE ? opts.subgraph : undefined;
  const iface = target !== undefined && s.graphs[target] ? graphInterface(s.graphs[target].doc) : undefined;
  return createNode(type, def, {
    existingIds: doc.nodes.map((n) => n.id),
    ...(opts.position ? { position: { x: Math.round(opts.position.x), y: Math.round(opts.position.y) } } : {}),
    ...(target !== undefined ? { graph: target } : {}),
    ...(iface ? { graphInterface: iface } : {}),
  });
}

/**
 * Add a node of `type` to `graph` (one undo step, auto-wired when asked). Returns its id or null. *(maps)* What does not
 * belong in the graph (an app node in a map, a map in any other graph) is refused with a notice.
 */
export function addNodeOfType(graph: string, type: string, opts: AddNodeOptions = {}): string | null {
  const problem = fitProblem(graph, type, opts.subgraph);
  if (problem) {
    notify(problem, 'warning', { title: 'Not added' });
    return null;
  }
  const node = buildNode(graph, type, opts);
  if (!node) return null;
  let added = false;
  useStore.getState().updateGraph(graph, (g) => {
    const next = addNode(g, node);
    added = next !== g;
    return opts.wire ? autoWire(next, node.id, opts.wire) : next;
  });
  if (!added) return null;
  if (opts.select !== false) select(graph, [node.id]);
  return node.id;
}

/** Wire a dangling wire to an existing node's first compatible port. True when a wire was added. */
export function wireToNode(graph: string, wire: PortRef, nodeId: string): boolean {
  const doc = docOf(graph);
  if (!doc || nodeId === wire.node) return false;
  const next = autoWire(doc, nodeId, wire);
  if (next === doc) return false;
  useStore.getState().updateGraph(graph, () => next);
  return true;
}

/**
 * A wire dropped on a node's body: wire the node's first free compatible port. Null when wired — and
 * also when dropped on the wire's OWN node (a drag that went nowhere: no notice); otherwise the notice
 * to show ("No free input on osc for this wire.").
 */
export function dropWireOnNode(graph: string, wire: PortRef, nodeId: string): string | null {
  if (nodeId === wire.node || !docOf(graph)) return null;
  if (wireToNode(graph, wire, nodeId)) return null;
  return `No free ${wire.side === 'output' ? 'input' : 'output'} on ${nodeId} for this wire.`;
}

// ---------------------------------------------------------------------------
// Selection-based edits
// ---------------------------------------------------------------------------

/** Delete the selected nodes and wires (one undo step). */
export function deleteSelection(graph: string): boolean {
  const live = liveSelection(graph);
  if (!live || (live.nodes.length === 0 && live.edges.length === 0)) return false;
  useStore.getState().updateGraph(graph, (g) => removeNodes(removeEdges(g, live.edges), live.nodes));
  select(graph, []);
  return true;
}

/** Clipboard data of the selected nodes (null when nothing is selected). */
export function copySelection(graph: string): ClipboardData | null {
  const live = liveSelection(graph);
  if (!live || live.nodes.length === 0) return null;
  return copyNodes(live.doc, live.nodes);
}

/**
 * Paste clipboard nodes: at `at` (the clipboard's top-left goes there) or, without a point, offset
 * by `offset` from where they were copied. Selects the pasted nodes; returns their ids.
 */
export function pasteInto(graph: string, data: ClipboardData, at: Position | null, offset: Position = { x: PASTE_OFFSET, y: PASTE_OFFSET }): string[] {
  const doc = docOf(graph);
  if (!doc) return [];
  const delta = at ? offsetTo(data, at) : offset;
  const { graph: next, ids } = pasteNodes(doc, data, delta);
  if (ids.length === 0) return [];
  useStore.getState().updateGraph(graph, () => next);
  select(graph, ids);
  return ids;
}

/** Duplicate the selection next to itself (internal wires kept). */
export function duplicateSelection(graph: string): string[] {
  const data = copySelection(graph);
  return data ? pasteInto(graph, data, null) : [];
}

/** Select every node and wire of the graph. */
export function selectAll(graph: string): void {
  const doc = docOf(graph);
  if (!doc) return;
  select(
    graph,
    [...nodeIndex(doc).keys()],
    edgesOf(doc).map((e) => e.id),
  );
}

/** Move the selected nodes by (dx, dy); repeated nudges within 500 ms are one undo step. */
export function nudgeSelection(graph: string, dx: number, dy: number): boolean {
  const live = liveSelection(graph);
  if (!live || live.nodes.length === 0) return false;
  const idx = nodeIndex(live.doc);
  const positions: Record<string, Position> = {};
  for (const id of live.nodes) {
    const p = idx.get(id)?.position ?? { x: 0, y: 0 };
    positions[id] = { x: p.x + dx, y: p.y + dy };
  }
  useStore.getState().updateGraph(graph, (g) => moveNodes(g, positions), { coalesce: `nudge:${[...live.nodes].sort().join(',')}` });
  return true;
}

/**
 * One pointer gesture (a drag, a resize): its first frame that changes the doc records the undo step,
 * later frames amend it — however long the pointer rests in between (a time-based coalesce window
 * would split a drag that pauses).
 */
export interface EditGesture {
  recorded: boolean;
}

/** A new gesture (one per drag / resize). */
export function newGesture(): EditGesture {
  return { recorded: false };
}

/** Apply one frame of a gesture (or, without one, a single undo step). */
function gestureEdit(graph: string, fn: (g: GraphDoc) => GraphDoc, gesture: EditGesture | undefined): void {
  const before = docOf(graph);
  useStore.getState().updateGraph(graph, fn, gesture?.recorded ? { history: false } : undefined);
  if (gesture && !gesture.recorded && docOf(graph) !== before) gesture.recorded = true;
}

/** Set node positions: a frame of a drag `gesture` (one undo step per drag) or a layout. */
export function applyPositions(graph: string, positions: Record<string, Position>, gesture?: EditGesture): void {
  if (Object.keys(positions).length === 0) return;
  gestureEdit(graph, (g) => moveNodes(g, positions), gesture);
}

/** Tidy up the selection (≥ 2 nodes) or the whole graph, one undo step. */
export function tidyGraph(graph: string, sizes: ReadonlyMap<string, Size>): boolean {
  const doc = docOf(graph);
  if (!doc) return false;
  const sel = selectionOf(graph).nodes;
  const positions = tidyLayout(doc, sizes, sel.length >= 2 ? sel : undefined);
  const before = JSON.stringify(doc.nodes.map((n) => n.position));
  useStore.getState().updateGraph(graph, (g) => moveNodes(g, positions));
  return JSON.stringify(docOf(graph)?.nodes.map((n) => n.position)) !== before;
}

// ---------------------------------------------------------------------------
// Wires
// ---------------------------------------------------------------------------

/** The edge with this id, if it exists. */
export function findEdge(graph: string, edgeId: string): Edge | undefined {
  const doc = docOf(graph);
  return doc ? edgesOf(doc).find((e) => e.id === edgeId) : undefined;
}

/** New wire output (from) → input (to), validated with canConnect. */
export function connectPorts(graph: string, from: { node: string; index: number }, to: { node: string; index: number }): boolean {
  const doc = docOf(graph);
  if (!doc || !canConnect(doc, from, to)) return false;
  useStore.getState().updateGraph(graph, (g) => connect(g, from, to));
  return true;
}

/** Move one end of a wire. */
export function reconnectWire(graph: string, edge: Edge, newEnd: PortRef): boolean {
  const doc = docOf(graph);
  if (!doc) return false;
  const next = reconnectEdge(doc, edge, newEnd);
  if (next === doc) return false;
  useStore.getState().updateGraph(graph, () => next);
  return true;
}

/** Delete wires by id. */
export function deleteEdges(graph: string, ids: readonly string[]): boolean {
  const doc = docOf(graph);
  if (!doc || ids.length === 0) return false;
  const next = removeEdges(doc, [...ids]);
  if (next === doc) return false;
  useStore.getState().updateGraph(graph, () => next);
  const sel = selectionOf(graph);
  if (sel.edges.some((e) => ids.includes(e))) select(graph, sel.nodes, sel.edges.filter((e) => !ids.includes(e)));
  return true;
}

/** Bulk rewire: move all wires of `from` to `to` (same side). */
export function bulkMoveWires(graph: string, from: PortRef, to: PortRef): boolean {
  const doc = docOf(graph);
  if (!doc) return false;
  const next = moveConnections(doc, from, to);
  if (next === doc) return false;
  useStore.getState().updateGraph(graph, () => next);
  return true;
}

/** Peer ports wired to `port` (for ghost wires), in edge order. */
export function peersOf(doc: GraphDoc, port: PortRef): PortRef[] {
  const out: PortRef[] = [];
  for (const e of edgesOf(doc)) {
    if (port.side === 'input' && e.target.node === port.node && e.target.index === port.index) out.push({ node: e.source.node, side: 'output', index: e.source.index });
    if (port.side === 'output' && e.source.node === port.node && e.source.index === port.index) out.push({ node: e.target.node, side: 'input', index: e.target.index });
  }
  return out;
}

/** Remove every wire of a port. */
export function disconnectPortWires(graph: string, port: PortRef): boolean {
  const doc = docOf(graph);
  if (!doc) return false;
  const next = disconnectPort(doc, port);
  if (next === doc) return false;
  useStore.getState().updateGraph(graph, () => next);
  return true;
}

/** Remove every wire of a node (all its ports), one undo step. */
export function disconnectNode(graph: string, nodeId: string): boolean {
  const doc = docOf(graph);
  const node = doc ? nodeIndex(doc).get(nodeId) : undefined;
  if (!doc || !node) return false;
  let next = doc;
  node.inputs.forEach((_, i) => (next = disconnectPort(next, { node: nodeId, side: 'input', index: i })));
  node.outputs.forEach((_, i) => (next = disconnectPort(next, { node: nodeId, side: 'output', index: i })));
  if (next === doc) return false;
  useStore.getState().updateGraph(graph, () => next);
  return true;
}

/** Remove a port (and its wires). */
export function removePortOf(graph: string, port: PortRef): boolean {
  const doc = docOf(graph);
  if (!doc) return false;
  const next = removePort(doc, port.node, port.side, port.index);
  if (next === doc) return false;
  useStore.getState().updateGraph(graph, () => next);
  return true;
}

/** Rename a port (peers' links follow). */
export function renamePortOf(graph: string, port: PortRef, name: string): boolean {
  const doc = docOf(graph);
  if (!doc) return false;
  const next = renamePort(doc, port.node, port.side, port.index, name);
  if (next === doc) return false;
  useStore.getState().updateGraph(graph, () => next);
  return true;
}

// ---------------------------------------------------------------------------
// Node fields
// ---------------------------------------------------------------------------

/**
 * Set a node's action. Pass `history: false` for the keystrokes after the first of one editing
 * session so the whole session is ONE undo step.
 */
export function setNodeAction(graph: string, nodeId: string, action: string, opts: { history?: boolean } = {}): void {
  useStore.getState().updateGraph(graph, (g) => updateNode(g, nodeId, { action }), {
    coalesce: `action:${nodeId}`,
    ...(opts.history === false ? { history: false } : {}),
  });
}

/** Set a comment's size (a frame of a resize `gesture`: one undo step per resize). */
export function setNodeSize(graph: string, nodeId: string, size: Size, position?: Position, gesture?: EditGesture): void {
  const rounded = { width: Math.round(size.width), height: Math.round(size.height) };
  gestureEdit(
    graph,
    (g) => {
      const sized = updateNode(g, nodeId, { size: rounded });
      return position ? moveNodes(sized, { [nodeId]: { x: Math.round(position.x), y: Math.round(position.y) } }) : sized;
    },
    gesture,
  );
}

/** Rename a node id (validated). Returns an error message or null on success. */
export function renameNodeId(graph: string, from: string, to: string): string | null {
  const doc = docOf(graph);
  if (!doc) return 'The graph does not exist any more.';
  const id = to.trim();
  if (id === from) return null;
  if (!isValidNodeId(id)) return `"${id}" is not a valid node id: start with a letter or _, then letters, digits, _ or -.`;
  if (nodeIndex(doc).has(id)) return `A node with id "${id}" already exists.`;
  const next = renameNode(doc, from, id);
  if (next === doc) return `Could not rename "${from}".`;
  useStore.getState().updateGraph(graph, () => next);
  const sel = selectionOf(graph);
  if (sel.nodes.includes(from)) select(graph, sel.nodes.map((n) => (n === from ? id : n)), []);
  return null;
}

/** Subgraph ports vs the target graph's interface; `kind` *(maps)*: one of the two is a map and the other is not. */
export type SubgraphStatus = 'ok' | 'none' | 'missing' | 'self' | 'kind' | 'mismatch';

/** Status of a subgraph node's target (for the node's warning strip). */
export function subgraphStatus(graphs: Record<string, { doc: GraphDoc }>, graph: string, node: GraphNode): SubgraphStatus {
  const target = node.graph?.trim();
  if (!target) return 'none';
  if (target === graph) return 'self';
  const t = graphs[target];
  if (!t) return 'missing';
  if (graphs[graph] && !callFits(graphs[graph].doc, t.doc)) return 'kind';
  const iface = interfaceOf(t.doc);
  const names = (ports: { name: string }[]) => ports.map((p) => p.name).join('\u0000');
  return names(iface.inputs) === names(node.inputs) && names(iface.outputs) === names(node.outputs) ? 'ok' : 'mismatch';
}

const interfaceCache = new WeakMap<GraphDoc, ReturnType<typeof graphInterface>>();

function interfaceOf(doc: GraphDoc): ReturnType<typeof graphInterface> {
  let iface = interfaceCache.get(doc);
  if (!iface) interfaceCache.set(doc, (iface = graphInterface(doc)));
  return iface;
}

/** Make a subgraph node's ports match its target graph's interface. */
export function syncSubgraph(graph: string, nodeId: string): boolean {
  const s = useStore.getState();
  const doc = s.graphs[graph]?.doc;
  const node = doc ? nodeIndex(doc).get(nodeId) : undefined;
  const target = node?.graph ? s.graphs[node.graph]?.doc : undefined;
  if (!doc || !node || !target) return false;
  const next = syncSubgraphPorts(doc, nodeId, graphInterface(target));
  if (next === doc) return false;
  s.updateGraph(graph, () => next);
  return true;
}

/** The selected node when it is the only one and a subgraph node. */
export function selectedSubgraph(graph: string): string | null {
  const { nodes } = selectionOf(graph);
  const doc = docOf(graph);
  const node = nodes.length === 1 && doc ? nodeIndex(doc).get(nodes[0]) : undefined;
  return node?.type === SUBGRAPH_TYPE ? node.id : null;
}

export function openSelectedSubgraph(graph: string): void {
  const node = selectedSubgraph(graph);
  if (node !== null) openNodeTarget(graph, node);
}

/** Open what a node refers to: the called graph of a subgraph node, else its type definition. */
export function openNodeTarget(graph: string, nodeId: string): void {
  const doc = docOf(graph);
  const node = doc ? nodeIndex(doc).get(nodeId) : undefined;
  if (!node) return;
  if (node.type === SUBGRAPH_TYPE) {
    if (node.graph && useStore.getState().graphs[node.graph]) {
      noteEntered(node.graph, { graph, node: nodeId });
      workbench.openGraph(node.graph);
    } else notify(node.graph ? `Graph "${node.graph}" does not exist.` : 'This subgraph node has no target graph yet — pick one in the Inspector.', 'warning');
    return;
  }
  if (isMapNode(doc, node)) return; // (halugraph's own type: there is no definition to open)
  if (useStore.getState().nodeTypes[node.type]) workbench.openNodeType(node.type);
  else notify(`Node type "${node.type}" does not exist.`, 'warning');
}

// ---------------------------------------------------------------------------
// Dialog-driven actions
// ---------------------------------------------------------------------------

const NAME_HELP = 'Letters, digits, `_`, `-` and `.`; use `/` for folders (e.g. `synth/voice`).';

/** Trim, `\` → `/`, drop a YAML extension and outer slashes. */
export function normalizeGraphName(text: string): string {
  return text
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .replace(/\.(ya?ml)$/i, '')
    .replace(/^\/+|\/+$/g, '');
}

/** `base`, `base2`, … — the first name not taken. */
export function uniqueGraphName(base: string, taken: Iterable<string>): string {
  // case-insensitive: `Main` next to `main` is the same file on macOS / Windows
  const set = new Set([...taken].map((t) => t.toLowerCase()));
  if (!set.has(base.toLowerCase())) return base;
  for (let i = 2; ; i++) if (!set.has(`${base}${i}`.toLowerCase())) return `${base}${i}`;
}

/** Why a new graph name is not acceptable (null when it is). */
export function graphNameProblem(name: string, current: string): string | null {
  if (name === '') return 'Please enter a name.';
  if (name === current) return 'That is this graph — pick a new name.';
  if (!isValidEntityName(name)) return `"${name}" is not a valid graph name. ${NAME_HELP}`;
  // the server refuses names (and folders) that differ only in letter case: they collide on macOS / Windows
  return newNameProblem('graph', name);
}

/** Node types that never move into an extracted subgraph. */
const STAYS: readonly string[] = [GRAPH_INPUT_TYPE, GRAPH_OUTPUT_TYPE, OUTPUT_TYPE];

/**
 * Ctrl+G: ask for a new graph name, move the selection into it (store.extractGraph: the new child
 * graph + the parent edit as ONE undo step of the parent — Ctrl+Z also removes the child), select the
 * new subgraph node and open the child.
 * Resolves with the new graph's name, or null when cancelled / impossible.
 */
export async function extractSelectionToSubgraph(graph: string): Promise<string | null> {
  const first = liveSelection(graph);
  if (!first) return null;
  const idx = nodeIndex(first.doc);
  const movable = first.nodes.filter((id) => !STAYS.includes(idx.get(id)!.type));
  if (movable.length === 0) {
    notify(
      first.nodes.length ? 'App, graph-input and graph-output nodes stay in their graph — select other nodes to extract.' : 'Select the nodes to extract first.',
      'info',
      { title: 'Extract to subgraph' },
    );
    return null;
  }
  const dir = graph.includes('/') ? `${graph.slice(0, graph.lastIndexOf('/'))}/` : '';
  let suggestion = uniqueGraphName(`${dir}${graph.slice(dir.length)}-part`, Object.keys(useStore.getState().graphs));
  let problem: string | null = null;
  for (;;) {
    const count = movable.length === 1 ? '1 node' : `${movable.length} nodes`;
    const res = await showDialog({
      title: 'Extract to subgraph',
      markdown:
        `Move ${count} into a new graph and replace ${movable.length === 1 ? 'it' : 'them'} with one \`subgraph\` node. ` +
        `Wires that cross the selection become graph inputs / outputs.\n\n${NAME_HELP}` +
        (problem ? `\n\n**${problem}**` : ''),
      actions: ['Cancel', 'Extract'],
      input: { placeholder: suggestion, default: suggestion },
    });
    if (res.action !== 'Extract') return null;
    const name = normalizeGraphName(res.text ?? '');
    problem = graphNameProblem(name, graph);
    if (!problem) {
      suggestion = name;
      break;
    }
    suggestion = name || suggestion;
  }
  const doc = docOf(graph);
  if (!doc) return null;
  const ids = movable.filter((id) => nodeIndex(doc).has(id));
  const { parent, child, subgraphNodeId } = extractSubgraph(doc, ids, suggestion);
  if (!subgraphNodeId) {
    notify('Nothing to extract — the selected nodes are gone.', 'warning', { title: 'Extract to subgraph' });
    return null;
  }
  // One undo step of `graph` that also covers creating the child (undo removes it, redo restores it).
  if (!useStore.getState().extractGraph(graph, parent, suggestion, child)) {
    notify(`Could not create graph "${suggestion}".`, 'error', { title: 'Extract to subgraph' });
    return null;
  }
  select(graph, [subgraphNodeId]);
  workbench.openGraph(suggestion);
  return suggestion;
}

/** Context menu "Rename…": ask for a new node id (validated, re-asks on errors). */
export async function promptRenameNode(graph: string, nodeId: string): Promise<boolean> {
  let value = nodeId;
  let problem: string | null = null;
  for (;;) {
    const res = await showDialog({
      title: `Rename node ${nodeId}`,
      markdown: `New id for \`${nodeId}\` — wires follow automatically.${problem ? `\n\n**${problem}**` : ''}`,
      actions: ['Cancel', 'Rename'],
      input: { default: value, placeholder: nodeId },
    });
    if (res.action !== 'Rename') return false;
    value = (res.text ?? '').trim();
    problem = renameNodeId(graph, nodeId, value);
    if (!problem) return value !== nodeId;
  }
}

/** Context menu "Rename port…". */
export async function promptRenamePort(graph: string, port: PortRef): Promise<boolean> {
  const doc = docOf(graph);
  const node = doc ? nodeIndex(doc).get(port.node) : undefined;
  const current = (port.side === 'input' ? node?.inputs : node?.outputs)?.[port.index];
  if (!current) return false;
  const res = await showDialog({
    title: `Rename ${port.side} port`,
    markdown: `New name for port ${current.name ? `\`${current.name}\`` : `#${port.index}`} of \`${port.node}\` (empty = unnamed). Wires follow.`,
    actions: ['Cancel', 'Rename'],
    input: { default: current.name, placeholder: 'port name' },
  });
  if (res.action !== 'Rename') return false;
  return renamePortOf(graph, port, res.text ?? '');
}

/**
 * Context menu "Ask agent about this node…" (the text is kept when it could not be sent:
 * messageAgentInDialog).
 */
export function askAgentAboutNode(graph: string, nodeId: string): Promise<boolean> {
  return messageAgentInDialog(
    {
      title: `Ask the agent about ${nodeId}`,
      markdown: `The agent gets graph \`${graph}\` and node \`${nodeId}\` as context.`,
      placeholder: 'e.g. What should this node do with the slider value?',
    },
    () => ({ graph, nodes: [nodeId] }),
  );
}

/** Types that are not wired (comments): used by menus to hide wire actions. */
export function hasPorts(node: GraphNode | undefined): boolean {
  return !!node && node.type !== COMMENT_TYPE && node.inputs.length + node.outputs.length > 0;
}

// ---------------------------------------------------------------------------
// Custom ports (spec §7.3): the `+` handle
// ---------------------------------------------------------------------------

/**
 * A click on `+` (or the menus' "Add input" / "Add output"): add a port with a free name as ONE undo step,
 * select its node, and open the inline name + description editor on it (Esc removes it again).
 */
export function addPortInteractive(graph: string, ui: StoreApi<EditorUiState>, nodeId: string, side: Side): PortRef | null {
  const ref = addCustomPort(graph, nodeId, side);
  if (!ref) return null;
  select(graph, [nodeId]);
  ui.setState({ portEditor: { ...ref, fresh: true, addedDoc: docOf(graph) }, freshPort: ref, editing: null });
  return ref;
}

/**
 * A wire (new, re-assigned end, or bulk rewire) dropped on `+`: a port with a generated name + description,
 * wired, as ONE undo step; its node is selected and the port pulses (F2 edits it).
 */
export function dropOnPlus(graph: string, ui: StoreApi<EditorUiState>, nodeId: string, side: Side, wire: NewPortWire): PortRef | null {
  const ref = addCustomPort(graph, nodeId, side, wire);
  if (!ref) return null;
  select(graph, [nodeId]);
  ui.setState({ freshPort: ref });
  return ref;
}

/** Port menu "Edit name & description…" / F2 on a new port / double-click on a custom port's label. */
export function editPortInline(ui: StoreApi<EditorUiState>, port: PortRef): void {
  ui.setState({ portEditor: { ...port, fresh: false }, editing: null });
}

/** Port menu "Add to node type defaults": promote the port, or say why not. */
export function promotePort(graph: string, port: PortRef): boolean {
  const problem = promoteProblem(graph, port);
  if (problem) {
    notify(problem, 'warning', { title: 'Add to node type defaults' });
    return false;
  }
  const node = docOf(graph)?.nodes.find((n) => n.id === port.node);
  const name = (port.side === 'input' ? node?.inputs : node?.outputs)?.[port.index]?.name ?? '';
  if (!node || !promotePortToType(graph, port)) return false;
  notify(`New ${node.type} nodes get the ${port.side} “${name}”. Save (Ctrl+S) writes it to the node type file.`, 'success', {
    title: 'Added to node type defaults',
    actions: [{ label: 'Open node type', run: () => workbench.openNodeType(node.type) }],
  });
  return true;
}
