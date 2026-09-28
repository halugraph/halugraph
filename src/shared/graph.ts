/**
 * Pure, immutable graph operations. Every function returns a NEW GraphDoc (structural sharing is fine)
 * and never mutates its input. Invalid requests (unknown node, bad index, wrong sides) return the
 * input graph unchanged (same reference) — callers can compare references to detect no-ops.
 *
 * Connection invariant maintained by every mutating op: links are symmetric — if output (A, i) lists a
 * link to input (B, j), then input (B, j) lists the link back to (A, i). Links use the peer port's name,
 * or `#index` when the peer port is unnamed. Order of links in a list is preserved; new links are appended.
 */
import type { Edge, GraphDoc, GraphInterface, GraphNode, NodeTypeDef, PortRef, Position, Side } from './types';
import { notImplemented } from './notImplemented';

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

/**
 * Create a node instance of `type`. Ports are seeded from `def.inputs` / `def.outputs` (names only,
 * empty connections). Special types: `graph-input` → no inputs, one output "in" (unless def says otherwise);
 * `graph-output` → one input "out", no outputs; `subgraph` → ports from options.graphInterface (else none);
 * `freeform` → function/approach/deliverables/preconditions set to "" ; `comment` → no ports.
 */
export function createNode(type: string, def: NodeTypeDef | undefined, options?: NewNodeOptions): GraphNode {
  return notImplemented('createNode', type, def, options);
}

export function findNode(graph: GraphDoc, id: string): GraphNode | undefined {
  return notImplemented('findNode', graph, id);
}

/** Append a node. No-op if the id already exists or is invalid. */
export function addNode(graph: GraphDoc, node: GraphNode): GraphDoc {
  return notImplemented('addNode', graph, node);
}

/** Remove nodes and every link pointing at them from their peers. */
export function removeNodes(graph: GraphDoc, ids: string[]): GraphDoc {
  return notImplemented('removeNodes', graph, ids);
}

/** Shallow-merge fields into a node (not id/inputs/outputs — use the dedicated ops for those). */
export function updateNode(
  graph: GraphDoc,
  id: string,
  patch: Partial<Omit<GraphNode, 'id' | 'inputs' | 'outputs'>>,
): GraphDoc {
  return notImplemented('updateNode', graph, id, patch);
}

/** Set positions of many nodes at once. */
export function moveNodes(graph: GraphDoc, positions: Record<string, Position>): GraphDoc {
  return notImplemented('moveNodes', graph, positions);
}

/** Rename a node id and rewrite every peer link. No-op if newId is invalid or taken. */
export function renameNode(graph: GraphDoc, oldId: string, newId: string): GraphDoc {
  return notImplemented('renameNode', graph, oldId, newId);
}

/** All edges (output → input), derived from BOTH sides' connection lists (union, de-duplicated). Dangling links are skipped. */
export function getEdges(graph: GraphDoc): Edge[] {
  return notImplemented('getEdges', graph);
}

export function edgeId(sourceNode: string, sourceIndex: number, targetNode: string, targetIndex: number): string {
  return `${sourceNode}.${sourceIndex}->${targetNode}.${targetIndex}`;
}

/** True when an output port of `from.node` can be wired to an input port of `to.node` (both exist, not already connected, not the same port). Self-loops on the same node ARE allowed (feedback). */
export function canConnect(graph: GraphDoc, from: { node: string; index: number }, to: { node: string; index: number }): boolean {
  return notImplemented('canConnect', graph, from, to);
}

/** Wire output (from) → input (to). Idempotent. */
export function connect(graph: GraphDoc, from: { node: string; index: number }, to: { node: string; index: number }): GraphDoc {
  return notImplemented('connect', graph, from, to);
}

/** Remove the wire output (from) → input (to) from both sides. */
export function disconnect(graph: GraphDoc, from: { node: string; index: number }, to: { node: string; index: number }): GraphDoc {
  return notImplemented('disconnect', graph, from, to);
}

/** Remove one edge by Edge id. */
export function removeEdges(graph: GraphDoc, edgeIds: string[]): GraphDoc {
  return notImplemented('removeEdges', graph, edgeIds);
}

/** Remove every wire attached to a port. */
export function disconnectPort(graph: GraphDoc, port: PortRef): GraphDoc {
  return notImplemented('disconnectPort', graph, port);
}

/**
 * Bulk rewire: move ALL wires of port `from` to port `to` (same side required, may be on another node).
 * Wires that would duplicate an existing wire of `to` are merged. No-op if sides differ or from == to.
 */
export function moveConnections(graph: GraphDoc, from: PortRef, to: PortRef): GraphDoc {
  return notImplemented('moveConnections', graph, from, to);
}

/**
 * Move one end of one wire. `edge` is an existing Edge; `newEnd` is the port that should replace the end
 * on the same side (side "output" replaces the source, "input" replaces the target).
 */
export function reconnectEdge(graph: GraphDoc, edge: Edge, newEnd: PortRef): GraphDoc {
  return notImplemented('reconnectEdge', graph, edge, newEnd);
}

/** Add a port (default at the end). Existing `#index` links to later unnamed ports on that side are re-indexed. */
export function addPort(graph: GraphDoc, nodeId: string, side: Side, name: string, atIndex?: number): GraphDoc {
  return notImplemented('addPort', graph, nodeId, side, name, atIndex);
}

/** Remove a port and its wires; peers' `#index` links to later unnamed ports are re-indexed. */
export function removePort(graph: GraphDoc, nodeId: string, side: Side, index: number): GraphDoc {
  return notImplemented('removePort', graph, nodeId, side, index);
}

/** Rename a port; peers' links are rewritten (to the new name, or `#index` when the new name is ""). */
export function renamePort(graph: GraphDoc, nodeId: string, side: Side, index: number, newName: string): GraphDoc {
  return notImplemented('renamePort', graph, nodeId, side, index, newName);
}

/** Reorder a port within its side; wires follow the port. */
export function movePort(graph: GraphDoc, nodeId: string, side: Side, fromIndex: number, toIndex: number): GraphDoc {
  return notImplemented('movePort', graph, nodeId, side, fromIndex, toIndex);
}

/**
 * Canonicalize: make every resolvable link symmetric (add the missing back-link), rewrite links to use the
 * peer's current name (or #index), drop exact duplicates. Unresolvable (dangling) links are KEPT so the
 * validator can report them.
 */
export function normalizeGraph(graph: GraphDoc): GraphDoc {
  return notImplemented('normalizeGraph', graph);
}

/**
 * Interface of a graph: inputs from `graph-input` nodes (name = the node's first output port name, or its
 * label, or its id when that is empty), outputs from `graph-output` nodes (name = first input port name …).
 * In node order.
 */
export function graphInterface(graph: GraphDoc): GraphInterface {
  return notImplemented('graphInterface', graph);
}

/**
 * Make a subgraph node's ports match `iface` (by name). Existing wires on ports whose names survive are
 * kept (even if their index changes); wires on vanished ports are removed.
 */
export function syncSubgraphPorts(graph: GraphDoc, nodeId: string, iface: GraphInterface): GraphDoc {
  return notImplemented('syncSubgraphPorts', graph, nodeId, iface);
}

/** Serializable clipboard payload for copy/paste. */
export interface ClipboardData {
  vibegraphClipboard: 1;
  nodes: GraphNode[];
}

/** Copy nodes; links to nodes outside the selection are dropped from the copies. */
export function copyNodes(graph: GraphDoc, ids: string[]): ClipboardData {
  return notImplemented('copyNodes', graph, ids);
}

/**
 * Paste: nodes get fresh unique ids (via suggestNodeId-style numbering of their original id's base),
 * internal links are rewritten to the new ids, positions offset by `offset`. Returns the new graph and new ids.
 */
export function pasteNodes(
  graph: GraphDoc,
  clip: ClipboardData,
  offset: Position,
): { graph: GraphDoc; ids: string[] } {
  return notImplemented('pasteNodes', graph, clip, offset);
}

/**
 * Extract the selected nodes into a new graph. Wires crossing the selection boundary become
 * graph-input / graph-output nodes in the child (named after the inner port, de-duplicated) and a
 * `subgraph` node (graph = childName, positioned at the selection centroid) replaces the selection in
 * the parent, wired to the original outside peers.
 */
export function extractSubgraph(
  graph: GraphDoc,
  ids: string[],
  childName: string,
): { parent: GraphDoc; child: GraphDoc; subgraphNodeId: string } {
  return notImplemented('extractSubgraph', graph, ids, childName);
}

/** Replace `type` references (for node-type renames): every node with type `from` gets type `to`. */
export function renameTypeReferences(graph: GraphDoc, from: string, to: string): GraphDoc {
  return notImplemented('renameTypeReferences', graph, from, to);
}

/** Replace subgraph references (for graph renames): every subgraph node with graph `from` gets `to`. */
export function renameGraphReferences(graph: GraphDoc, from: string, to: string): GraphDoc {
  return notImplemented('renameGraphReferences', graph, from, to);
}
