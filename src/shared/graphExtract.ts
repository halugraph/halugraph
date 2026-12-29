/**
 * "Extract to subgraph" (re-exported from graph.ts).
 */
import { Draft, SIDES, portsOf, sameEndpoint, type Endpoint } from './graphDraft';
import { getEdges } from './graphQuery';
import { formatLink, parseLink } from './links';
import { IDEA_INPUT, IDEA_OUTPUT, MAP_KIND, isMap } from './maps';
import { isValidEntityName, lastSegment, suggestNodeId, uniqueName } from './names';
import { GRAPH_INPUT_TYPE, GRAPH_OUTPUT_TYPE, OUTPUT_TYPE, SUBGRAPH_TYPE, type GraphDoc, type GraphNode, type Port, type Side } from './types';

/** Graph-level nodes stay in the parent: moving them would change the parent's interface / app. */
const STAYS_IN_PARENT: readonly string[] = [GRAPH_INPUT_TYPE, GRAPH_OUTPUT_TYPE, OUTPUT_TYPE];

/** Horizontal distance of the generated graph-input / graph-output nodes from the selection. */
const IO_MARGIN = 250;
const IO_SPACING = 100;

/** Wires crossing the selection boundary, grouped by the port on the "one" side of the fan. */
interface Boundary {
  /** Port whose wires are grouped: the outside source (incoming) or the inside source (outgoing). */
  source: Endpoint;
  /** The other ends: inside inputs (incoming) or outside inputs (outgoing). */
  targets: Endpoint[];
  name: string;
}

function group(edges: { source: Endpoint; target: Endpoint }[]): { source: Endpoint; targets: Endpoint[] }[] {
  const groups: { source: Endpoint; targets: Endpoint[] }[] = [];
  for (const e of edges) {
    const g = groups.find((x) => sameEndpoint(x.source, e.source));
    if (g) g.targets.push(e.target);
    else groups.push({ source: e.source, targets: [e.target] });
  }
  return groups;
}

function portName(d: Draft, e: Endpoint, side: Side, fallback: string): string {
  const name = d.port(e, side)?.name ?? '';
  return name.trim() !== '' ? name : fallback;
}

function name(boundaries: { source: Endpoint; targets: Endpoint[] }[], naming: (b: { source: Endpoint; targets: Endpoint[] }) => string, reserved: string[]): Boundary[] {
  const used = [...reserved];
  return boundaries.map((b) => {
    const n = uniqueName(naming(b), used);
    used.push(n);
    return { ...b, name: n };
  });
}

function ioNode(id: string, type: string, portName: string, position: { x: number; y: number }): GraphNode {
  const port: Port[] = [{ name: portName, connection: [] }];
  return type === GRAPH_INPUT_TYPE
    ? { id, type, action: '', position, inputs: [], outputs: port }
    : { id, type, action: '', position, inputs: port, outputs: [] };
}

/**
 * Extract the selected nodes into a new graph. Wires crossing the selection boundary become
 * graph-input / graph-output nodes in the child (named after the inner port, de-duplicated) and a
 * `subgraph` node (graph = childName, positioned at the selection centroid) replaces the selection in
 * the parent, wired to the original outside peers.
 *
 * Incoming wires are grouped per OUTSIDE source port (one graph-input fans out inside); outgoing wires per
 * INSIDE source port (one graph-output fans out outside). Link positions are kept on both sides: outside
 * peers point at the subgraph node, inner ports at the graph-input / graph-output node, in the slot the
 * original link had (fan-in order, e.g. into `ui/layout` children or `output.content`, is preserved). Graph-level nodes (`graph-input`, `graph-output`, `output`) are never
 * moved: they stay in the parent and their wires become boundary wires. No-op (parent === graph, empty
 * child, subgraphNodeId "") when no movable selected node exists or `childName` is not a valid graph name.
 *
 * *(maps)* Out of a map comes a map. Its own ports `from` and `to` stay free, and the boundary ports are named after the
 * idea outside (incoming) or inside (outgoing), because every port of an idea is called `from` or `to`.
 */
export function extractSubgraph(
  graph: GraphDoc,
  ids: string[],
  childName: string,
): { parent: GraphDoc; child: GraphDoc; subgraphNodeId: string } {
  const noop = { parent: graph, child: { description: '', nodes: [] }, subgraphNodeId: '' };
  const d = new Draft(graph);
  const selected = new Set(ids.filter((id) => d.has(id) && !STAYS_IN_PARENT.includes(d.get(id)!.type)));
  if (selected.size === 0 || !isValidEntityName(childName)) return noop;

  const map = isMap(graph);
  /** Ports the subgraph node has besides the boundary's: they come first (graphInterface). */
  const fixed = map ? { inputs: [IDEA_INPUT], outputs: [IDEA_OUTPUT] } : { inputs: [], outputs: [] };

  const edges = getEdges(graph);
  const incoming = name(
    group(edges.filter((e) => !selected.has(e.source.node) && selected.has(e.target.node))),
    (b) => (map ? b.source.node : portName(d, b.targets[0], 'input', 'in')),
    fixed.inputs,
  );
  const outgoing = name(
    group(edges.filter((e) => selected.has(e.source.node) && !selected.has(e.target.node))),
    (b) => (map ? b.source.node : portName(d, b.source, 'output', 'out')),
    fixed.outputs,
  );

  // ---- child graph -------------------------------------------------------
  const inner = graph.nodes.filter((n, i) => selected.has(n.id) && d.indexOf(n.id) === i);
  const positions = inner.map((n) => n.position).filter((p): p is { x: number; y: number } => !!p);
  const xs = positions.map((p) => p.x);
  const ys = positions.map((p) => p.y);
  const minX = xs.length ? Math.min(...xs) : 0;
  const maxX = xs.length ? Math.max(...xs) : 0;
  const minY = ys.length ? Math.min(...ys) : 0;
  const centroid = positions.length
    ? { x: Math.round(xs.reduce((a, b) => a + b, 0) / xs.length), y: Math.round(ys.reduce((a, b) => a + b, 0) / ys.length) }
    : { x: 0, y: 0 };

  const childIds = new Set(inner.map((n) => n.id));
  const newChildId = (type: string) => {
    const id = suggestNodeId(type, childIds);
    childIds.add(id);
    return id;
  };
  const inputIds = incoming.map(() => newChildId(GRAPH_INPUT_TYPE));
  const outputIds = outgoing.map(() => newChildId(GRAPH_OUTPUT_TYPE));
  const ioLink = (id: string, b: Boundary) => formatLink(id, [{ name: b.name, connection: [] }], 0);

  /**
   * Inner link → its text in the child: internal links are kept, boundary links are replaced IN PLACE by
   * the link to their graph-input / graph-output node (so fan-in order survives), anything else is dropped.
   */
  const childLink = (holder: Endpoint, side: Side, link: string): string | null => {
    if (selected.has(parseLink(link)?.node ?? '')) return link;
    const peer = d.resolve(link, side);
    if (!peer) return null;
    if (side === 'input') {
      const k = incoming.findIndex((b) => sameEndpoint(b.source, peer));
      return k < 0 ? null : ioLink(inputIds[k], incoming[k]);
    }
    const k = outgoing.findIndex((b) => sameEndpoint(b.source, holder));
    return k < 0 ? null : ioLink(outputIds[k], outgoing[k]);
  };
  const childPorts = (n: GraphNode, side: Side) =>
    portsOf(n, side).map((p, index) => {
      const texts = p.connection.map((l) => childLink({ node: n.id, index }, side, l)).filter((l): l is string => l !== null);
      return { ...p, connection: [...new Set(texts)] };
    });

  const child = new Draft({ ...(map ? { kind: MAP_KIND } : {}), description: '', nodes: [] });
  for (const n of inner) child.append({ ...n, inputs: childPorts(n, 'input'), outputs: childPorts(n, 'output') });
  // ensureLink below completes the other ends (and wires that were listed on one side only)
  incoming.forEach((b, k) => {
    const id = inputIds[k];
    child.append(ioNode(id, GRAPH_INPUT_TYPE, b.name, { x: minX - IO_MARGIN, y: minY + k * IO_SPACING }));
    for (const t of b.targets) {
      child.ensureLink({ ...t, side: 'input' }, { node: id, index: 0 });
      child.ensureLink({ node: id, side: 'output', index: 0 }, t);
    }
  });
  outgoing.forEach((b, k) => {
    const id = outputIds[k];
    child.append(ioNode(id, GRAPH_OUTPUT_TYPE, b.name, { x: maxX + IO_MARGIN, y: minY + k * IO_SPACING }));
    child.ensureLink({ ...b.source, side: 'output' }, { node: id, index: 0 });
    child.ensureLink({ node: id, side: 'input', index: 0 }, b.source);
  });

  // ---- parent graph ------------------------------------------------------
  const subId = suggestNodeId(lastSegment(childName), graph.nodes.map((n) => n.id));
  d.append({
    id: subId,
    type: SUBGRAPH_TYPE,
    action: '',
    graph: childName,
    position: centroid,
    inputs: [...fixed.inputs, ...incoming.map((b) => b.name)].map((n) => ({ name: n, connection: [] })),
    outputs: [...fixed.outputs, ...outgoing.map((b) => b.name)].map((n) => ({ name: n, connection: [] })),
  });
  incoming.forEach((b, k) => {
    const subPort = { node: subId, index: fixed.inputs.length + k };
    for (const t of b.targets) d.retarget({ ...b.source, side: 'output' }, t, subPort);
    d.ensureLink({ ...b.source, side: 'output' }, subPort);
    d.ensureLink({ ...subPort, side: 'input' }, b.source);
  });
  outgoing.forEach((b, k) => {
    const subPort = { node: subId, index: fixed.outputs.length + k };
    for (const t of b.targets) {
      d.retarget({ ...t, side: 'input' }, b.source, subPort);
      d.ensureLink({ ...t, side: 'input' }, subPort);
      d.ensureLink({ ...subPort, side: 'output' }, t);
    }
  });
  d.removeWhere((n) => selected.has(n.id));
  d.nodes.forEach((node, ni) => {
    for (const side of SIDES) {
      portsOf(node, side).forEach((port, pi) => {
        const keep = port.connection.filter((l) => !selected.has(parseLink(l)?.node ?? ''));
        if (keep.length !== port.connection.length) portsOf(d.editAt(ni), side)[pi].connection = keep;
      });
    }
  });

  return { parent: d.finish(), child: child.finish(), subgraphNodeId: subId };
}
