/**
 * Pure, immutable graph operations. Every function returns a NEW GraphDoc (structural sharing is fine)
 * and never mutates its input. Invalid requests (unknown node, bad index, wrong sides) return the
 * input graph unchanged (same reference) — callers can compare references to detect no-ops.
 * Requests that turn out to change nothing (e.g. connecting an existing wire) also return the input.
 *
 * Connection invariant maintained by every mutating op: links are symmetric — if output (A, i) lists a
 * link to input (B, j), then input (B, j) lists the link back to (A, i). Links use the peer port's name,
 * or `#index` when the peer port is unnamed (or its name would be ambiguous, see formatLink).
 * Order of links in a list is preserved; new links are appended; re-targeted links keep their position
 * (so fan-in order, e.g. into `output.content`, survives rewiring).
 *
 * No op adds a dangling link. Dangling links (hand-edited files) are kept, except that a link naming a node
 * or port that comes into existence (addNode, renameNode, addPort, renamePort, syncSubgraphPorts, pasteNodes)
 * becomes a real wire: it is respelled canonically and gets its back-link. Every result is canonical:
 * `normalizeGraph(result) === result` whenever the input was.
 */
import { Draft, SIDES, isPortIndex, opposite, portsOf, relinkNode, sameEndpoint, sameStrings, type Endpoint } from './graphDraft';
import { getEdges } from './graphQuery';
import { parseLink } from './links';
import { isMapNode, renameGraphInMapLinks } from './maps';
import { isValidNodeId, lastSegment, suggestNodeId } from './names';
import {
  COMMENT_TYPE,
  FREEFORM_TYPE,
  GRAPH_INPUT_TYPE,
  GRAPH_OUTPUT_TYPE,
  SUBGRAPH_TYPE,
  type Edge,
  type GraphDoc,
  type GraphInterface,
  type GraphNode,
  type NodeTypeDef,
  type Port,
  type PortRef,
  type PortSpec,
  type Position,
  type Side,
} from './types';

export { canConnect, edgeId, findNode, getEdges, graphInterface, nodeInterface } from './graphQuery';
export { copyNodes, isClipboardData, pasteNodes, type ClipboardData } from './graphClipboard';
export { extractSubgraph } from './graphExtract';

export interface NewNodeOptions {
  id?: string;
  position?: Position;
  /** Ids already used in the target graph (used when `id` is omitted). */
  existingIds?: Iterable<string>;
  action?: string;
  /** For subgraph nodes: target graph + its interface (ports are created from it). */
  graph?: string;
  graphInterface?: GraphInterface;
}

function portsFrom(specs: PortSpec[] | undefined): Port[] {
  return (specs ?? []).map((s) => ({ name: s.name, connection: [] }));
}

function isFinitePosition(p: Position | undefined): p is Position {
  return !!p && Number.isFinite(p.x) && Number.isFinite(p.y);
}

/**
 * Create a node instance of `type`. Ports are seeded from `def.inputs` / `def.outputs` (names only,
 * empty connections). Special types: `graph-input` → no inputs, one output "in" (unless def says otherwise);
 * `graph-output` → one input "out", no outputs; `subgraph` → ports from options.graphInterface (else none);
 * `freeform` → function/approach/deliverables/preconditions set to "" ; `comment` → no ports.
 * The suggested id of a subgraph node derives from its target graph ("synth/voice" → "voice1").
 * A non-finite `position` is ignored.
 */
export function createNode(type: string, def: NodeTypeDef | undefined, options: NewNodeOptions = {}): GraphNode {
  const idBase = type === SUBGRAPH_TYPE && options.graph ? lastSegment(options.graph) : type;
  const node: GraphNode = {
    id: options.id ?? suggestNodeId(idBase, options.existingIds ?? []),
    type,
    action: options.action ?? '',
    inputs: portsFrom(def?.inputs),
    outputs: portsFrom(def?.outputs),
  };
  switch (type) {
    case GRAPH_INPUT_TYPE:
      node.inputs = [];
      if (node.outputs.length === 0) node.outputs = [{ name: 'in', connection: [] }];
      break;
    case GRAPH_OUTPUT_TYPE:
      node.outputs = [];
      if (node.inputs.length === 0) node.inputs = [{ name: 'out', connection: [] }];
      break;
    case SUBGRAPH_TYPE:
      node.inputs = portsFrom(options.graphInterface?.inputs);
      node.outputs = portsFrom(options.graphInterface?.outputs);
      break;
    case FREEFORM_TYPE:
      node.function = '';
      node.approach = '';
      node.deliverables = '';
      node.preconditions = '';
      break;
    case COMMENT_TYPE:
      node.inputs = [];
      node.outputs = [];
      break;
  }
  if (options.graph !== undefined) node.graph = options.graph;
  if (isFinitePosition(options.position)) node.position = { x: options.position.x, y: options.position.y };
  return node;
}

/**
 * Append a node. No-op if the id already exists or is invalid. Links the node carries (and dangling
 * links elsewhere that already name its id) are completed and respelled canonically, so the graph stays
 * symmetric and normalized.
 */
export function addNode(graph: GraphDoc, node: GraphNode): GraphDoc {
  if (!isValidNodeId(node.id) || graph.nodes.some((n) => n.id === node.id)) return graph;
  const d = new Draft(graph);
  d.append(node);
  d.settleLinks(new Set([node.id]));
  return d.finish();
}

/** Remove nodes and every link pointing at them from their peers (dangling links naming them included). */
export function removeNodes(graph: GraphDoc, ids: string[]): GraphDoc {
  const gone = new Set(ids);
  if (!graph.nodes.some((n) => gone.has(n.id))) return graph;
  const d = new Draft(graph);
  d.removeWhere((n) => gone.has(n.id));
  d.nodes.forEach((node, ni) => {
    for (const side of SIDES) {
      portsOf(node, side).forEach((port, pi) => {
        const keep = port.connection.filter((l) => !gone.has(parseLink(l)?.node ?? ''));
        if (keep.length !== port.connection.length) portsOf(d.editAt(ni), side)[pi].connection = keep;
      });
    }
  });
  return d.finish();
}

/**
 * Shallow-merge fields into a node (not id/inputs/outputs — use the dedicated ops for those).
 * A field patched with `undefined` is removed.
 */
export function updateNode(
  graph: GraphDoc,
  id: string,
  patch: Partial<Omit<GraphNode, 'id' | 'inputs' | 'outputs'>>,
): GraphDoc {
  const d = new Draft(graph);
  const i = d.indexOf(id);
  if (i < 0) return graph;
  const next: Record<string, unknown> = { ...d.nodes[i] };
  for (const [key, value] of Object.entries(patch)) {
    if (key === 'id' || key === 'inputs' || key === 'outputs') continue;
    if (value === undefined) delete next[key];
    else next[key] = value;
  }
  d.replaceAt(i, next as unknown as GraphNode);
  return d.finish();
}

/** Set positions of many nodes at once (unknown ids and non-finite positions are ignored). */
export function moveNodes(graph: GraphDoc, positions: Record<string, Position>): GraphDoc {
  const d = new Draft(graph);
  for (const [id, p] of Object.entries(positions)) {
    const i = d.indexOf(id);
    if (i >= 0 && isFinitePosition(p)) d.replaceAt(i, { ...d.nodes[i], position: { x: p.x, y: p.y } });
  }
  return d.finish();
}

/**
 * Rename a node id and rewrite every peer link (dangling ones naming it included). Links elsewhere that
 * already named `newId` (dangling until now) become real wires when they resolve. No-op if newId is
 * invalid or taken.
 */
export function renameNode(graph: GraphDoc, oldId: string, newId: string): GraphDoc {
  if (oldId === newId || !isValidNodeId(newId) || graph.nodes.some((n) => n.id === newId)) return graph;
  const d = new Draft(graph);
  const i = d.indexOf(oldId);
  if (i < 0) return graph;
  d.replaceAt(i, { ...d.editAt(i), id: newId });
  d.nodes.forEach((node, ni) => {
    for (const side of SIDES) {
      portsOf(node, side).forEach((port, pi) => {
        if (!port.connection.some((l) => parseLink(l)?.node === oldId)) return;
        const renamed = port.connection.map((l) => (parseLink(l)?.node === oldId ? (relinkNode(l, newId) ?? l) : l));
        portsOf(d.editAt(ni), side)[pi].connection = [...new Set(renamed)];
      });
    }
  });
  d.settleLinks(new Set([newId]));
  return d.finish();
}

function validWire(d: Draft, from: Endpoint, to: Endpoint): boolean {
  return d.port(from, 'output') !== undefined && d.port(to, 'input') !== undefined;
}

/** Wire output (from) → input (to). Idempotent; also completes a wire present on one side only. */
export function connect(graph: GraphDoc, from: { node: string; index: number }, to: { node: string; index: number }): GraphDoc {
  const d = new Draft(graph);
  if (!validWire(d, from, to)) return graph;
  d.ensureLink({ node: from.node, side: 'output', index: from.index }, to);
  d.ensureLink({ node: to.node, side: 'input', index: to.index }, from);
  return d.finish();
}

function unwire(d: Draft, from: Endpoint, to: Endpoint): void {
  d.unlink({ node: from.node, side: 'output', index: from.index }, to);
  d.unlink({ node: to.node, side: 'input', index: to.index }, from);
}

/** Remove the wire output (from) → input (to) from both sides (every spelling of it). */
export function disconnect(graph: GraphDoc, from: { node: string; index: number }, to: { node: string; index: number }): GraphDoc {
  const d = new Draft(graph);
  if (!validWire(d, from, to)) return graph;
  unwire(d, from, to);
  return d.finish();
}

/** Remove edges by Edge id (unknown ids are ignored). */
export function removeEdges(graph: GraphDoc, edgeIds: string[]): GraphDoc {
  const wanted = new Set(edgeIds);
  const edges = getEdges(graph).filter((e) => wanted.has(e.id));
  if (edges.length === 0) return graph;
  const d = new Draft(graph);
  for (const e of edges) unwire(d, e.source, e.target);
  return d.finish();
}

/** Remove every wire attached to a port (its own list is cleared, dangling links included). */
export function disconnectPort(graph: GraphDoc, port: PortRef): GraphDoc {
  const d = new Draft(graph);
  const own = d.port(port, port.side);
  if (!own) return graph;
  for (const holder of d.linksTo(port, port.side)) d.unlink(holder, port);
  if (own.connection.length) portsOf(d.edit(port.node)!, port.side)[port.index].connection = [];
  return d.finish();
}

/** Peers (on the opposite side) wired to `port`, from either side's lists, in order, unique. */
function peersOf(d: Draft, port: PortRef): Endpoint[] {
  const peers: Endpoint[] = [];
  const add = (e: Endpoint | null) => {
    if (e && !peers.some((p) => sameEndpoint(p, e))) peers.push(e);
  };
  for (const l of d.port(port, port.side)!.connection) add(d.resolve(l, port.side));
  for (const h of d.linksTo(port, port.side)) add(h);
  return peers;
}

/**
 * Bulk rewire: move ALL wires of port `from` to port `to` (same side required, may be on another node).
 * Wires that would duplicate an existing wire of `to` are merged. No-op if sides differ or from == to.
 * Peers keep the position of the moved link in their lists; dangling links stay on `from`.
 */
export function moveConnections(graph: GraphDoc, from: PortRef, to: PortRef): GraphDoc {
  if (from.side !== to.side || (from.node === to.node && from.index === to.index)) return graph;
  const d = new Draft(graph);
  if (!d.port(from, from.side) || !d.port(to, to.side)) return graph;
  const peers = peersOf(d, from);
  if (peers.length === 0) return graph;
  const peerSide = opposite(from.side);
  for (const peer of peers) d.retarget({ node: peer.node, side: peerSide, index: peer.index }, from, to);
  for (const peer of peers) {
    d.unlink(from, peer);
    d.ensureLink(to, peer);
  }
  return d.finish();
}

/**
 * Move one end of one wire. `edge` is an existing Edge; `newEnd` is the port that should replace the end
 * on the same side (side "output" replaces the source, "input" replaces the target). The stationary end
 * keeps the link's position in its list; moving onto an existing wire merges the two.
 */
export function reconnectEdge(graph: GraphDoc, edge: Edge, newEnd: PortRef): GraphDoc {
  const exists = getEdges(graph).some((e) => sameEndpoint(e.source, edge.source) && sameEndpoint(e.target, edge.target));
  if (!exists) return graph;
  const d = new Draft(graph);
  if (!d.port(newEnd, newEnd.side)) return graph;
  const moving = newEnd.side === 'output' ? edge.source : edge.target;
  const fixed = newEnd.side === 'output' ? edge.target : edge.source;
  if (sameEndpoint(moving, newEnd)) return graph;
  const fixedSide = opposite(newEnd.side);
  d.retarget({ ...fixed, side: fixedSide }, moving, newEnd);
  d.ensureLink({ ...fixed, side: fixedSide }, newEnd);
  d.unlink({ ...moving, side: newEnd.side }, fixed);
  d.ensureLink(newEnd, fixed);
  return d.finish();
}

function currentPorts(d: Draft, nodeId: string, side: Side): Port[] | undefined {
  const node = d.get(nodeId);
  return node ? portsOf(node, side) : undefined;
}

function keepAll(ports: Port[]): { port: Port; from: number | null }[] {
  return ports.map((port, i) => ({ port, from: i }));
}

/** Add a port (default at the end). Existing `#index` links to later unnamed ports on that side are re-indexed. The name is trimmed. */
export function addPort(graph: GraphDoc, nodeId: string, side: Side, name: string, atIndex?: number): GraphDoc {
  const d = new Draft(graph);
  const ports = currentPorts(d, nodeId, side);
  if (!ports) return graph;
  const at = atIndex ?? ports.length;
  if (!Number.isInteger(at) || at < 0 || at > ports.length) return graph;
  const next = keepAll(ports);
  next.splice(at, 0, { port: { name: name.trim(), connection: [] }, from: null });
  d.restructurePorts(nodeId, side, next);
  return d.finish();
}

/** Remove a port and its wires; peers' `#index` links to later unnamed ports are re-indexed. */
export function removePort(graph: GraphDoc, nodeId: string, side: Side, index: number): GraphDoc {
  const d = new Draft(graph);
  const ports = currentPorts(d, nodeId, side);
  if (!ports || !isPortIndex(ports, index)) return graph;
  const next = keepAll(ports);
  next.splice(index, 1);
  d.restructurePorts(nodeId, side, next);
  return d.finish();
}

/** Rename a port (trimmed); peers' links are rewritten (to the new name, or `#index` when the new name is ""). */
export function renamePort(graph: GraphDoc, nodeId: string, side: Side, index: number, newName: string): GraphDoc {
  const d = new Draft(graph);
  const ports = currentPorts(d, nodeId, side);
  if (!ports || !isPortIndex(ports, index)) return graph;
  const next = keepAll(ports);
  next[index] = { port: { ...ports[index], name: newName.trim() }, from: index };
  d.restructurePorts(nodeId, side, next);
  return d.finish();
}

/** Reorder a port within its side; wires follow the port. */
export function movePort(graph: GraphDoc, nodeId: string, side: Side, fromIndex: number, toIndex: number): GraphDoc {
  const d = new Draft(graph);
  const ports = currentPorts(d, nodeId, side);
  if (!ports || !isPortIndex(ports, fromIndex) || !isPortIndex(ports, toIndex) || fromIndex === toIndex) return graph;
  const next = keepAll(ports);
  const [moved] = next.splice(fromIndex, 1);
  next.splice(toIndex, 0, moved);
  d.restructurePorts(nodeId, side, next);
  return d.finish();
}

/**
 * Canonicalize: make every resolvable link symmetric (add the missing back-link), rewrite links to use the
 * peer's current name (or #index), drop exact duplicates. Unresolvable (dangling) links are KEPT so the
 * validator can report them.
 */
export function normalizeGraph(graph: GraphDoc): GraphDoc {
  const d = new Draft(graph);
  d.nodes.forEach((node, ni) => {
    for (const side of SIDES) {
      portsOf(node, side).forEach((port, pi) => {
        const seen = new Set<string>();
        const out: string[] = [];
        for (const link of port.connection) {
          const peer = d.resolve(link, side);
          const text = peer ? d.format(peer.node, opposite(side), peer.index) : link;
          const key = peer ? `\u0000${peer.node}\u0000${peer.index}` : link;
          if (seen.has(key)) continue;
          seen.add(key);
          out.push(text);
        }
        if (!sameStrings(out, port.connection)) portsOf(d.editAt(ni), side)[pi].connection = out;
      });
    }
  });
  d.symmetrize(new Set(d.nodes.map((n) => n.id)));
  return d.finish();
}

/**
 * Make a subgraph node's ports match `iface` (by name). Existing wires on ports whose names survive are
 * kept (even if their index changes); wires on vanished ports are removed. Ports keep their descriptions.
 */
export function syncSubgraphPorts(graph: GraphDoc, nodeId: string, iface: GraphInterface): GraphDoc {
  const d = new Draft(graph);
  if (!d.has(nodeId)) return graph;
  for (const side of SIDES) {
    const ports = currentPorts(d, nodeId, side)!;
    const used = new Set<number>();
    const specs = side === 'input' ? iface.inputs : iface.outputs;
    const next = specs.map((spec) => {
      const from = ports.findIndex((p, i) => !used.has(i) && p.name === spec.name);
      if (from < 0) return { port: { name: spec.name, connection: [] } as Port, from: null };
      used.add(from);
      return { port: ports[from], from };
    });
    d.restructurePorts(nodeId, side, next);
  }
  return d.finish();
}

/** Replace `type` references (for node-type renames): every node with type `from` gets type `to`, but not the ideas of a map (built in). */
export function renameTypeReferences(graph: GraphDoc, from: string, to: string): GraphDoc {
  if (from === to || isMapNode(graph, { type: from }) || !graph.nodes.some((n) => n.type === from)) return graph;
  return { ...graph, nodes: graph.nodes.map((n) => (n.type === from ? { ...n, type: to } : n)) };
}

/** Replace graph references (for graph renames): every subgraph node with graph `from` gets `to`, and a map's `became` links follow. */
export function renameGraphReferences(graph: GraphDoc, from: string, to: string): GraphDoc {
  return renameGraphInMapLinks(renameCalls(graph, from, to), from, to);
}

function renameCalls(graph: GraphDoc, from: string, to: string): GraphDoc {
  const hit = (n: GraphNode) => n.type === SUBGRAPH_TYPE && n.graph === from;
  if (from === to || !graph.nodes.some(hit)) return graph;
  return { ...graph, nodes: graph.nodes.map((n) => (hit(n) ? { ...n, graph: to } : n)) };
}
