/**
 * Custom (per-instance) ports (spec §7.3 "Custom ports"). A port is **defined** when the node type declares
 * a default port with the same name on the same side; every other port is **custom**. This is derived,
 * never stored: custom ports are ordinary `{ name, connection, description }` entries (§3.2).
 *
 * Also here: names for new ports (`suggestPortName`), generated descriptions (`describeGeneratedPort`),
 * and the pure ops behind the canvas `+` handle — add a described port, or add one AND wire it (a new
 * wire, a re-assigned wire end, or a bulk rewire) as ONE op. Every op keeps the §3.5 invariants
 * (symmetric canonical links) and returns the same reference when nothing changed.
 */
import { Draft, isPortIndex, portsOf, sameEndpoint, type Endpoint } from './graphDraft';
import { connect, graphInterface, moveConnections, reconnectEdge } from './graph';
import { getEdges } from './graphQuery';
import { isMapNode, nodeTypeIn } from './maps';
import {
  COMMENT_TYPE,
  GRAPH_INPUT_TYPE,
  GRAPH_OUTPUT_TYPE,
  SUBGRAPH_TYPE,
  type Edge,
  type GraphDoc,
  type GraphNode,
  type NodeTypeDef,
  type Port,
  type PortRef,
  type PortSpec,
  type ProjectContext,
  type Side,
} from './types';
import { getOwn } from './util';

/** The default ports a node's type declares (a NodeTypeDef, or a subgraph target's interface). */
export type DeclaredPorts = Pick<NodeTypeDef, 'inputs' | 'outputs'>;

/** Node types without a `+` handle; their ports are never custom. */
export const CUSTOM_PORT_FREE_TYPES: readonly string[] = [COMMENT_TYPE, GRAPH_INPUT_TYPE, GRAPH_OUTPUT_TYPE];

/**
 * True when instances of `type` can get custom ports (every type except comment / graph-input / graph-output, and
 * *(maps)* the ideas of the map `graph`).
 */
export function acceptsCustomPorts(type: string, graph?: Pick<GraphDoc, 'kind'>): boolean {
  return !CUSTOM_PORT_FREE_TYPES.includes(type) && !isMapNode(graph, { type });
}

function specsOf(def: DeclaredPorts | null | undefined, side: Side): PortSpec[] {
  const specs = side === 'input' ? def?.inputs : def?.outputs;
  return Array.isArray(specs) ? specs : [];
}

/**
 * For each port on `side` of `node`: true when it is custom. The k-th port with a name is defined when
 * the type declares that name at least k times on that side. Without a definition every port is custom;
 * ports of comment / graph-input / graph-output nodes never are.
 */
export function customPortFlags(node: GraphNode, side: Side, def: DeclaredPorts | null | undefined): boolean[] {
  const ports = portsOf(node, side);
  if (!acceptsCustomPorts(node.type)) return ports.map(() => false);
  const budget = new Map<string, number>();
  for (const s of specsOf(def, side)) if (typeof s?.name === 'string') budget.set(s.name, (budget.get(s.name) ?? 0) + 1);
  return ports.map((p) => {
    const left = budget.get(p.name) ?? 0;
    if (left <= 0) return true;
    budget.set(p.name, left - 1);
    return false;
  });
}

/** True when port `index` on `side` of `node` is custom (see customPortFlags); false for a bad index. */
export function isCustomPort(node: GraphNode, side: Side, index: number, def: DeclaredPorts | null | undefined): boolean {
  if (!isPortIndex(portsOf(node, side), index)) return false;
  return customPortFlags(node, side, def)[index];
}

/**
 * The ports `node`'s type declares in this project: a subgraph node declares its target graph's
 * interface (so mirrored ports are defined); other nodes their node type's defaults. Undefined for an
 * unknown type. `graph`: the graph the node is in (an idea's ports are declared in a map only).
 */
export function declaredPorts(node: GraphNode, ctx: Pick<ProjectContext, 'graphs' | 'nodeTypes'>, graph?: Pick<GraphDoc, 'kind'>): DeclaredPorts | undefined {
  if (node.type === SUBGRAPH_TYPE && node.graph) {
    const target = getOwn(ctx.graphs, node.graph);
    if (target) return graphInterface(target);
  }
  return nodeTypeIn(graph, node.type, ctx.nodeTypes);
}

const INDEX_LIKE = /^#(\d+)$/;

/** Trimmed, single-line, never `#<digits>` (which a link would read as an index). */
function cleanName(text: string | undefined): string {
  const flat = (text ?? '').replace(/[\r\n\t\f\v]+/g, ' ').replace(/ {2,}/g, ' ').trim();
  const m = INDEX_LIKE.exec(flat);
  return m ? m[1] : flat;
}

/**
 * A free name for a new port on `side` of `node`: without a base the first free `in1`, `in2` … (`out1` …
 * for outputs); with one, the base (trimmed, one line) made unique on that side with `_2`, `_3` …. The
 * result is never empty, never `__proto__`, and a link naming it resolves back to it (canonical, §3.2).
 */
export function suggestPortName(node: GraphNode, side: Side, base?: string): string {
  const taken = new Set(portsOf(node, side).map((p) => p.name));
  taken.add('__proto__');
  const clean = cleanName(base);
  if (clean === '') {
    const prefix = side === 'input' ? 'in' : 'out';
    for (let i = 1; ; i++) if (!taken.has(`${prefix}${i}`)) return `${prefix}${i}`;
  }
  if (!taken.has(clean)) return clean;
  for (let i = 2; ; i++) if (!taken.has(`${clean}_${i}`)) return `${clean}_${i}`;
}

/** A port on the far end of a wire: its node, its index (on the side opposite the new port) and the node's declared ports. */
export interface PortPeer {
  node: GraphNode;
  index: number;
  def?: DeclaredPorts | null;
}

function typeLabel(node: GraphNode): string {
  return node.type === SUBGRAPH_TYPE && node.graph ? `subgraph ${node.graph}` : node.type;
}

function peerPortLabel(peer: PortPeer, side: Side): string {
  const port = portsOf(peer.node, side === 'input' ? 'output' : 'input')[peer.index];
  const name = port?.name.trim() ? port.name : `#${peer.index}`;
  return `\`${name}\``;
}

function joinAll(parts: string[]): string {
  return parts.length <= 1 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}

/** The instance description of a port, else its node type's description of that port name (trimmed; '' when none). */
function describedBy(node: GraphNode, side: Side, index: number, def: DeclaredPorts | null | undefined): string {
  const port = portsOf(node, side)[index];
  if (!port) return '';
  if (port.description?.trim()) return port.description.trim();
  const spec = specsOf(def, side).find((s) => s.name === port.name);
  return spec?.description?.trim() ?? '';
}

/**
 * Description for a generated port on `side` wired to `peers` (ports on the opposite side). With one
 * peer: the peer port's own description, else its node type's description of that port, else a sentence
 * such as "Receives `value` from slider1 (ui/slider)." / "Sends to `frequency` of osc1 (audio/oscillator).".
 * Several peers (a bulk rewire) are listed in one sentence; none → ''.
 */
export function describeGeneratedPort(side: Side, peers: PortPeer | readonly PortPeer[]): string {
  const list: readonly PortPeer[] = Array.isArray(peers) ? peers : [peers as PortPeer];
  if (list.length === 0) return '';
  if (list.length === 1) {
    const own = describedBy(list[0].node, side === 'input' ? 'output' : 'input', list[0].index, list[0].def);
    if (own) return own;
  }
  const parts = list.map((p) => `${peerPortLabel(p, side)} ${side === 'input' ? 'from' : 'of'} ${p.node.id} (${typeLabel(p.node)})`);
  return side === 'input' ? `Receives ${joinAll(parts)}.` : `Sends to ${joinAll(parts)}.`;
}

/** Name and description of a new port. */
export interface NewPortSpec {
  name: string;
  description?: string;
}

/** How a new port gets wired: a new wire from / to `peer`, a re-assigned wire end, or a bulk rewire of `from`'s wires. */
export type NewPortWire = { kind: 'connect'; peer: Endpoint } | { kind: 'reconnect'; edge: Edge } | { kind: 'move'; from: PortRef };

function withSpec(port: Port, spec: { name?: string; description?: string }): Port {
  const next: Port = { ...port };
  if (spec.name !== undefined) next.name = spec.name.trim();
  if (spec.description !== undefined) {
    const d = spec.description.trim();
    if (d) next.description = d;
    else delete next.description;
  }
  return next;
}

/**
 * Append a port with a (trimmed) name and an optional (trimmed; blank = none) description. Dangling links
 * naming the new port become real wires. Unknown node → the input graph.
 */
export function addDescribedPort(graph: GraphDoc, nodeId: string, side: Side, spec: NewPortSpec): GraphDoc {
  const d = new Draft(graph);
  const node = d.get(nodeId);
  if (!node) return graph;
  const ports = portsOf(node, side);
  const next = ports.map((port, i) => ({ port, from: i as number | null }));
  next.push({ port: withSpec({ name: '', connection: [] }, spec), from: null });
  d.restructurePorts(nodeId, side, next);
  return d.finish();
}

/**
 * Edit a port's name and / or description in one op (peers' links follow a rename; an empty description
 * removes the field). Same reference when nothing changes or the port does not exist.
 */
export function editPort(graph: GraphDoc, nodeId: string, side: Side, index: number, patch: { name?: string; description?: string }): GraphDoc {
  const d = new Draft(graph);
  const node = d.get(nodeId);
  const ports = node ? portsOf(node, side) : undefined;
  if (!ports || !isPortIndex(ports, index)) return graph;
  const next = ports.map((port, i) => ({ port: i === index ? withSpec(port, patch) : port, from: i as number | null }));
  d.restructurePorts(nodeId, side, next);
  return d.finish();
}

/**
 * Set a port's description exactly as typed (a live text field: trailing spaces survive while typing);
 * a blank text removes the field. Same reference when nothing changes or the port does not exist.
 */
export function setPortDescription(graph: GraphDoc, nodeId: string, side: Side, index: number, text: string): GraphDoc {
  const d = new Draft(graph);
  const node = d.get(nodeId);
  if (!node || !isPortIndex(portsOf(node, side), index)) return graph;
  const port = portsOf(d.edit(nodeId)!, side)[index];
  if (text.trim() === '') delete port.description;
  else port.description = text;
  return d.finish();
}

/** The Edge of `graph` with the same endpoints as `edge`, if it exists. */
function liveEdge(graph: GraphDoc, edge: Edge): Edge | undefined {
  return getEdges(graph).find((e) => sameEndpoint(e.source, edge.source) && sameEndpoint(e.target, edge.target));
}

/** Peers (opposite side) of `port`, in edge order, unique. */
function wiredPeers(graph: GraphDoc, port: PortRef): Endpoint[] {
  const out: Endpoint[] = [];
  for (const e of getEdges(graph)) {
    const mine = port.side === 'input' ? e.target : e.source;
    const other = port.side === 'input' ? e.source : e.target;
    if (sameEndpoint(mine, port) && !out.some((p) => sameEndpoint(p, other))) out.push(other);
  }
  return out;
}

/** True when `wire` can be applied to a new port on `side` of `nodeId` in `graph`. */
function wireApplies(graph: GraphDoc, nodeId: string, side: Side, wire: NewPortWire): boolean {
  const d = new Draft(graph);
  if (!d.has(nodeId)) return false;
  switch (wire.kind) {
    case 'connect':
      return d.port(wire.peer, side === 'input' ? 'output' : 'input') !== undefined;
    case 'reconnect':
      return liveEdge(graph, wire.edge) !== undefined;
    case 'move':
      return wire.from.side === side && d.port(wire.from, wire.from.side) !== undefined && wiredPeers(graph, wire.from).length > 0;
  }
}

/**
 * Add a port described by `spec` to `side` of `nodeId` AND wire it, as ONE op:
 * - `connect`: a new wire between the new port and `peer` (on the opposite side; a self-loop is fine);
 * - `reconnect`: the end of `edge` on `side` moves onto the new port (the fixed end keeps its link position);
 * - `move`: every wire of `from` (same side) moves onto the new port (bulk rewire).
 * Invalid requests (unknown node / peer, a missing edge, a port without wires to move, sides that do not
 * match) return the input graph unchanged — no port is added. A dangling link naming the new port revives
 * on the add (§3.2); when it already is the requested wire, the port is added all the same. The name is used
 * as given (trimmed): use
 * `generatedPortSpec` / `suggestPortName` for a unique one.
 */
export function addWiredPort(graph: GraphDoc, nodeId: string, side: Side, spec: NewPortSpec, wire: NewPortWire): GraphDoc {
  if (!wireApplies(graph, nodeId, side, wire)) return graph;
  const withPort = addDescribedPort(graph, nodeId, side, spec);
  const node = withPort.nodes.find((n) => n.id === nodeId)!;
  const index = portsOf(node, side).length - 1;
  const port: PortRef = { node: nodeId, side, index };
  let next: GraphDoc;
  switch (wire.kind) {
    case 'connect':
      next = side === 'input' ? connect(withPort, wire.peer, { node: nodeId, index }) : connect(withPort, { node: nodeId, index }, wire.peer);
      break;
    case 'reconnect':
      next = reconnectEdge(withPort, liveEdge(withPort, wire.edge)!, port);
      break;
    case 'move':
      next = moveConnections(withPort, wire.from, port);
      break;
  }
  // `next === withPort` is fine: the new port revived a dangling link that already wires it to the peer
  return next;
}

/**
 * Generated name + description for a port created by dropping `wire` on the `+` of `side` of `nodeId`:
 * - name: the peer port's name (`move`: the picked-up port's name); when that is empty the peer (picked-up)
 *   node's id; made unique on that side (`suggestPortName`);
 * - description: `describeGeneratedPort` of the peer (`move`: the picked-up port's own / type description,
 *   else a sentence over the ports it is wired to).
 * `declaredOf(node)` gives a node's declared ports (for type descriptions). Null when the wire cannot be applied.
 */
export function generatedPortSpec(
  graph: GraphDoc,
  nodeId: string,
  side: Side,
  wire: NewPortWire,
  declaredOf: (node: GraphNode) => DeclaredPorts | null | undefined,
): NewPortSpec | null {
  if (!wireApplies(graph, nodeId, side, wire)) return null;
  const d = new Draft(graph);
  const target = d.get(nodeId)!;
  const peerSide: Side = side === 'input' ? 'output' : 'input';
  const make = (base: string, description: string): NewPortSpec => {
    const spec: NewPortSpec = { name: suggestPortName(target, side, base) };
    if (description) spec.description = description;
    return spec;
  };
  const peerAt = (e: Endpoint): PortPeer => {
    const node = d.get(e.node)!;
    return { node, index: e.index, def: declaredOf(node) };
  };
  const nameOf = (p: PortPeer, s: Side) => {
    const name = portsOf(p.node, s)[p.index]?.name ?? '';
    return name.trim() ? name : p.node.id;
  };
  switch (wire.kind) {
    case 'connect': {
      const peer = peerAt(wire.peer);
      return make(nameOf(peer, peerSide), describeGeneratedPort(side, peer));
    }
    case 'reconnect': {
      const e = liveEdge(graph, wire.edge)!;
      const peer = peerAt(side === 'input' ? e.source : e.target);
      return make(nameOf(peer, peerSide), describeGeneratedPort(side, peer));
    }
    case 'move': {
      const picked = peerAt(wire.from);
      const own = describedBy(picked.node, side, picked.index, picked.def);
      const peers = wiredPeers(graph, wire.from).map(peerAt);
      return make(nameOf(picked, side), own || describeGeneratedPort(side, peers));
    }
  }
}
