/**
 * Custom per-instance ports (spec §7.3 "Custom ports") as store actions, shared by the canvas `+` handle,
 * the canvas port menu and the Inspector's ports editor:
 *
 * - `addCustomPort` — a click on `+` (a free `in1` / `out1` … name) or a drop on it (generated name and
 *   description, wired) as ONE undo step. On a subgraph node the port is mirrored by a new graph-input /
 *   graph-output node in the target graph, in the same (multi-document) undo step (`store.updateGraphs`).
 * - `editCustomPort` — name + description (mirrored too); `amend` folds it into the step that added the port.
 * - `cancelNewPort` — Esc on a port that was just added.
 * - `promotePortToType` — "Add to node type defaults" (nodes/<type>.yaml via `store.updateNodeType`).
 */
import {
  GRAPH_INPUT_TYPE,
  GRAPH_OUTPUT_TYPE,
  SUBGRAPH_TYPE,
  acceptsCustomPorts,
  addDescribedPort,
  addWiredPort,
  createNode,
  customPortFlags,
  editPort,
  generatedPortSpec,
  graphInterface,
  isBuiltInType,
  removePort,
  suggestPortName,
  type DeclaredPorts,
  type GraphDoc,
  type GraphInterface,
  type GraphNode,
  type NewPortSpec,
  type NewPortWire,
  type PortRef,
  type Side,
} from '../../shared';
import { typeDefIn } from './mapRules';
import { useStore, type Store } from './store';

function nodeIn(doc: GraphDoc | undefined, id: string): GraphNode | undefined {
  return doc?.nodes.find((n) => n.id === id);
}

function portsOf(node: GraphNode, side: Side) {
  return side === 'input' ? node.inputs : node.outputs;
}

const interfaces = new WeakMap<GraphDoc, GraphInterface>();

/** graphInterface, memoized per doc object (render selectors call this on every store change). */
function interfaceOf(doc: GraphDoc): GraphInterface {
  let iface = interfaces.get(doc);
  if (!iface) interfaces.set(doc, (iface = graphInterface(doc)));
  return iface;
}

/** The ports `node`'s type declares in the current store (a subgraph node: its target's interface). `doc`: the graph it is in. */
export function declaredOf(s: Pick<Store, 'graphs' | 'nodeTypes'>, node: GraphNode, doc: GraphDoc | undefined): DeclaredPorts | undefined {
  // same rule as the shared declaredPorts, without building a ProjectContext on every store change
  if (node.type === SUBGRAPH_TYPE && node.graph && Object.hasOwn(s.graphs, node.graph)) return interfaceOf(s.graphs[node.graph].doc);
  return typeDefIn(s, doc, node.type);
}

/**
 * Which ports of a node are custom, as a stable string for selectors: `<inputs>|<outputs>` with one
 * `1` (custom) / `0` (defined) per port; '' when the node does not exist.
 */
export function customFlagsKey(s: Pick<Store, 'graphs' | 'nodeTypes'>, graph: string, nodeId: string): string {
  const doc = Object.hasOwn(s.graphs, graph) ? s.graphs[graph].doc : undefined;
  const node = doc ? indexOf(doc).get(nodeId) : undefined;
  if (!node) return '';
  const declared = declaredOf(s, node, doc);
  // every node's selector runs on every store change (each drag frame): O(1) per node while neither
  // the node nor what its type declares changed
  const memo = flagKeys.get(node);
  if (memo && memo.declared === declared) return memo.key;
  const bits = (side: Side) => customPortFlags(node, side, declared).map((c) => (c ? '1' : '0')).join('');
  const key = `${bits('input')}|${bits('output')}`;
  flagKeys.set(node, { declared, key });
  return key;
}

const docIndexes = new WeakMap<GraphDoc, Map<string, GraphNode>>();
const flagKeys = new WeakMap<GraphNode, { declared: DeclaredPorts | undefined; key: string }>();

/** First node per id, memoized per doc object. */
function indexOf(doc: GraphDoc): Map<string, GraphNode> {
  let index = docIndexes.get(doc);
  if (!index) {
    index = new Map();
    for (const n of doc.nodes) if (!index.has(n.id)) index.set(n.id, n);
    docIndexes.set(doc, index);
  }
  return index;
}

/**
 * The target graph that mirrors `nodeId`'s ports (a subgraph node calling another existing graph), or
 * null (not a subgraph node, no / missing target, or the graph itself).
 */
export function mirrorOf(graph: string, nodeId: string): string | null {
  const s = useStore.getState();
  const node = nodeIn(s.graphs[graph]?.doc, nodeId);
  if (!node || node.type !== SUBGRAPH_TYPE) return null;
  const target = node.graph?.trim();
  return target && target !== graph && Object.hasOwn(s.graphs, target) ? target : null;
}

/** Index of the graph-input (graph-output) node in `child` whose port is named `name` (first one). */
function mirrorNodeIndex(child: GraphDoc, side: Side, name: string): number {
  const type = side === 'input' ? GRAPH_INPUT_TYPE : GRAPH_OUTPUT_TYPE;
  return child.nodes.findIndex((n) => n.type === type && (side === 'input' ? n.outputs : n.inputs)[0]?.name === name);
}

/** Where a new graph-input (left of everything, below the other inputs) / graph-output (right) goes. */
function mirrorPosition(child: GraphDoc, side: Side): { x: number; y: number } {
  const placed = child.nodes.filter((n) => n.position);
  const xs = placed.map((n) => n.position!.x);
  const ys = placed.map((n) => n.position!.y);
  const type = side === 'input' ? GRAPH_INPUT_TYPE : GRAPH_OUTPUT_TYPE;
  const sameKind = placed.filter((n) => n.type === type).map((n) => n.position!.y);
  const x = xs.length === 0 ? 0 : side === 'input' ? Math.min(...xs) - (sameKind.length ? 0 : 240) : Math.max(...xs) + (sameKind.length ? 0 : 300);
  const alignX = sameKind.length ? placed.find((n) => n.type === type)!.position!.x : x;
  const y = sameKind.length ? Math.max(...sameKind) + 64 : ys.length ? Math.min(...ys) : 0;
  return { x: Math.round(alignX), y: Math.round(y) };
}

/** Add a graph-input (side input) / graph-output node carrying `spec` to a child graph. */
function addMirrorNode(child: GraphDoc, side: Side, spec: NewPortSpec): GraphDoc {
  const type = side === 'input' ? GRAPH_INPUT_TYPE : GRAPH_OUTPUT_TYPE;
  const node = createNode(type, undefined, { existingIds: child.nodes.map((n) => n.id), position: mirrorPosition(child, side) });
  const port = { name: spec.name, connection: [] as string[], ...(spec.description?.trim() ? { description: spec.description.trim() } : {}) };
  const withPort: GraphNode = side === 'input' ? { ...node, outputs: [port] } : { ...node, inputs: [port] };
  return { ...child, nodes: [...child.nodes, withPort] };
}

/**
 * Add a custom port to `side` of `nodeId` — as ONE undo step — and return it (null when nothing was
 * added). Without `wire` (a click on `+`): the first free `in1` / `out1` … name. With `wire` (a drop on
 * `+`): a generated name + description (`generatedPortSpec`) and the wire. A subgraph node's target graph
 * gets a matching graph-input / graph-output node in the same undo step.
 */
export function addCustomPort(graph: string, nodeId: string, side: Side, wire?: NewPortWire): PortRef | null {
  const s = useStore.getState();
  const doc = s.graphs[graph]?.doc;
  const node = nodeIn(doc, nodeId);
  if (!doc || !node || !acceptsCustomPorts(node.type, doc)) return null;
  const child = mirrorOf(graph, nodeId);
  // names must be free on the node AND in the child's interface (they differ when out of sync)
  const iface = child ? interfaceOf(s.graphs[child].doc) : null;
  const taken: GraphNode = iface ? { ...node, [side === 'input' ? 'inputs' : 'outputs']: [...portsOf(node, side), ...(side === 'input' ? iface.inputs : iface.outputs).map((p) => ({ name: p.name, connection: [] }))] } : node;
  let spec: NewPortSpec | null;
  if (wire) {
    // generate against the node with the child's interface names added, so the suffix counts both (value_3)
    const specDoc = taken === node ? doc : { ...doc, nodes: doc.nodes.map((n) => (n === node ? taken : n)) };
    spec = generatedPortSpec(specDoc, nodeId, side, wire, (n) => declaredOf(s, n, doc));
  } else spec = { name: suggestPortName(taken, side) };
  if (!spec) return null;
  const finalSpec = spec;
  const index = portsOf(node, side).length;
  const edits: Record<string, (g: GraphDoc) => GraphDoc> = {
    [graph]: (g) => (wire ? addWiredPort(g, nodeId, side, finalSpec, wire) : addDescribedPort(g, nodeId, side, finalSpec)),
  };
  if (child) edits[child] = (g) => addMirrorNode(g, side, finalSpec);
  const before = doc;
  s.updateGraphs(edits);
  return useStore.getState().graphs[graph]?.doc !== before ? { node: nodeId, side, index } : null;
}

/** Why `name` cannot be used for port `ref` (another port on that side has it), or null. */
export function portNameProblem(graph: string, ref: PortRef, name: string): string | null {
  const node = nodeIn(useStore.getState().graphs[graph]?.doc, ref.node);
  const trimmed = name.trim();
  if (!node || trimmed === '') return null;
  const clash = portsOf(node, ref.side).some((p, i) => i !== ref.index && p.name === trimmed);
  if (clash) return `Another ${ref.side} of ${ref.node} is already called “${trimmed}”.`;
  // a subgraph node's port is mirrored in the called graph: no second graph-input / -output of that name
  const child = mirrorOf(graph, ref.node);
  const own = portsOf(node, ref.side)[ref.index]?.name;
  if (child && trimmed !== own) {
    const kind = ref.side === 'input' ? GRAPH_INPUT_TYPE : GRAPH_OUTPUT_TYPE;
    const taken = useStore.getState().graphs[child].doc.nodes.some((n) => n.type === kind && (ref.side === 'input' ? n.outputs : n.inputs)[0]?.name === trimmed);
    if (taken) return `${child} already has an ${ref.side} “${trimmed}”.`;
  }
  return null;
}

/**
 * Set the name and / or description of port `ref` (a subgraph node's mirror in its target graph follows).
 * `amend: true` folds the edit into the undo step that added the port (the `+` gesture stays ONE step).
 * False when nothing changed or the name is taken on that side.
 */
export function editCustomPort(graph: string, ref: PortRef, patch: { name?: string; description?: string }, opts: { amend?: boolean } = {}): boolean {
  const s = useStore.getState();
  const node = nodeIn(s.graphs[graph]?.doc, ref.node);
  const port = node ? portsOf(node, ref.side)[ref.index] : undefined;
  if (!node || !port) return false;
  if (patch.name !== undefined && portNameProblem(graph, ref, patch.name)) return false;
  const edits: Record<string, (g: GraphDoc) => GraphDoc> = { [graph]: (g) => editPort(g, ref.node, ref.side, ref.index, patch) };
  const child = mirrorOf(graph, ref.node);
  if (child) {
    const at = mirrorNodeIndex(s.graphs[child].doc, ref.side, port.name);
    if (at >= 0) {
      const io = s.graphs[child].doc.nodes[at];
      edits[child] = (g) => editPort(g, io.id, ref.side === 'input' ? 'output' : 'input', 0, patch);
    }
  }
  return s.updateGraphs(edits, opts.amend ? { amend: true } : {});
}

/**
 * Esc on a port that was just added: undo its step while that is still the latest edit of the graph
 * (the mirror in a subgraph's target goes too), else remove the port.
 */
export function cancelNewPort(graph: string, ref: PortRef, addedDoc?: GraphDoc): void {
  const s = useStore.getState();
  const g = s.graphs[graph];
  const node = nodeIn(g?.doc, ref.node);
  if (!g || !node || !portsOf(node, ref.side)[ref.index]) return;
  let latest: boolean;
  if (addedDoc !== undefined) latest = addedDoc === g.doc;
  else {
    // no doc to compare with: the latest step must be the one that appended exactly this port
    const prev = nodeIn(g.past[g.past.length - 1], ref.node);
    latest = prev !== undefined && portsOf(prev, ref.side).length === ref.index && portsOf(node, ref.side).length === ref.index + 1;
  }
  if (latest && g.past.length > 0) s.undo(graph);
  else s.updateGraph(graph, (d) => removePort(d, ref.node, ref.side, ref.index));
}

/** Why port `ref` cannot become a default of its node type, or null when it can. */
export function promoteProblem(graph: string, ref: PortRef): string | null {
  const s = useStore.getState();
  const node = nodeIn(s.graphs[graph]?.doc, ref.node);
  const port = node ? portsOf(node, ref.side)[ref.index] : undefined;
  if (!node || !port) return 'The port does not exist any more.';
  if (isBuiltInType(s.graphs[graph].doc, node.type)) return `“${node.type}” is a built-in node type — its ports are not defaults you can change.`;
  if (!Object.hasOwn(s.nodeTypes, node.type)) return `Node type “${node.type}” is unknown — create it first.`;
  if (port.name.trim() === '') return 'Give the port a name first.';
  const specs = (ref.side === 'input' ? s.nodeTypes[node.type].doc.inputs : s.nodeTypes[node.type].doc.outputs) ?? [];
  if (specs.some((p) => p.name === port.name)) return `${node.type} already has a default ${ref.side} “${port.name}”.`;
  return null;
}

/**
 * "Add to node type defaults": append the port (name + description) to its node type's default ports —
 * nodes/<type>.yaml is written on the next Save. New instances get the port; this one's port becomes a
 * defined port. False (nothing changed) when `promoteProblem` says why not.
 */
export function promotePortToType(graph: string, ref: PortRef): boolean {
  if (promoteProblem(graph, ref) !== null) return false;
  const s = useStore.getState();
  const node = nodeIn(s.graphs[graph]?.doc, ref.node)!;
  const port = portsOf(node, ref.side)[ref.index];
  const spec = { name: port.name, ...(port.description?.trim() ? { description: port.description.trim() } : {}) };
  s.updateNodeType(node.type, (d) => (ref.side === 'input' ? { ...d, inputs: [...(d.inputs ?? []), spec] } : { ...d, outputs: [...(d.outputs ?? []), spec] }));
  return true;
}
