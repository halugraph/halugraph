/**
 * Read-only graph queries (re-exported from graph.ts).
 */
import { Draft, isPortIndex, sameEndpoint } from './graphDraft';
import { IDEA_DEF, isMap } from './maps';
import { GRAPH_INPUT_TYPE, GRAPH_OUTPUT_TYPE, OUTPUT_TYPE } from './types';
import type { Edge, GraphDoc, GraphInterface, GraphNode, Port, PortSpec } from './types';

export function findNode(graph: GraphDoc, id: string): GraphNode | undefined {
  return graph.nodes.find((n) => n.id === id);
}

export function edgeId(sourceNode: string, sourceIndex: number, targetNode: string, targetIndex: number): string {
  return `${sourceNode}.${sourceIndex}->${targetNode}.${targetIndex}`;
}

/**
 * All edges (output → input), derived from BOTH sides' connection lists (union, de-duplicated). Dangling links are skipped.
 * Order: output-side links in node/port/link order, then wires only listed on the input side.
 * Nodes that repeat an earlier node's id are ignored (their links would be ambiguous).
 */
export function getEdges(graph: GraphDoc): Edge[] {
  const d = new Draft(graph);
  const edges: Edge[] = [];
  const seen = new Set<string>();
  const add = (s: string, si: number, t: string, ti: number) => {
    const id = edgeId(s, si, t, ti);
    if (seen.has(id)) return;
    seen.add(id);
    edges.push({ id, source: { node: s, index: si }, target: { node: t, index: ti } });
  };
  const firsts = graph.nodes.filter((n, i) => d.indexOf(n.id) === i);
  for (const node of firsts) {
    node.outputs.forEach((port, i) => {
      for (const l of port.connection) {
        const peer = d.resolve(l, 'output');
        if (peer) add(node.id, i, peer.node, peer.index);
      }
    });
  }
  for (const node of firsts) {
    node.inputs.forEach((port, i) => {
      for (const l of port.connection) {
        const peer = d.resolve(l, 'input');
        if (peer) add(peer.node, peer.index, node.id, i);
      }
    });
  }
  return edges;
}

/**
 * True when the graph has an App node (type `output`, exactly): it can be compiled as an app. *(agent compiles)* The
 * server refuses an agent's compile request of a graph without one (spec §5.6); the UI enables "Compile this graph"
 * only with one. A subgraph's `graph-output` is not an App node.
 */
export function hasAppNode(graph: GraphDoc): boolean {
  return graph.nodes.some((n) => n.type === OUTPUT_TYPE);
}

/** True when an output port of `from.node` can be wired to an input port of `to.node` (both exist, not already connected, not the same port). Self-loops on the same node ARE allowed (feedback). */
export function canConnect(graph: GraphDoc, from: { node: string; index: number }, to: { node: string; index: number }): boolean {
  const d = new Draft(graph);
  const src = d.get(from.node);
  const dst = d.get(to.node);
  if (!src || !dst || !isPortIndex(src.outputs, from.index) || !isPortIndex(dst.inputs, to.index)) return false;
  const linked =
    src.outputs[from.index].connection.some((l) => sameEndpoint(d.resolve(l, 'output'), to)) ||
    dst.inputs[to.index].connection.some((l) => sameEndpoint(d.resolve(l, 'input'), from));
  return !linked;
}

function interfacePort(node: GraphNode, port: Port | undefined): PortSpec {
  const name = port && port.name.trim() !== '' ? port.name : node.label && node.label.trim() !== '' ? node.label : node.id;
  const spec: PortSpec = { name };
  const description = port?.description?.trim() ? port.description : node.action?.trim() ? node.action : undefined;
  if (description !== undefined) spec.description = description;
  return spec;
}

/**
 * Interface of a graph: inputs from `graph-input` nodes (name = the node's first output port name, or its
 * label, or its id when that is empty), outputs from `graph-output` nodes (name = first input port name …).
 * In node order. Each entry's description is the port's description, else the node's action (omitted when empty).
 * *(maps)* A map has the ports of an idea first, `from` and `to`; a graph input or output of that name adds nothing.
 */
export function graphInterface(graph: GraphDoc): GraphInterface {
  const own = nodeInterface(graph);
  if (!isMap(graph)) return own;
  const withFixed = (fixed: PortSpec[], ports: PortSpec[]) => [
    ...fixed.map((p) => ({ ...p })),
    ...ports.filter((p) => !fixed.some((f) => f.name === p.name)),
  ];
  return { inputs: withFixed(IDEA_DEF.inputs!, own.inputs), outputs: withFixed(IDEA_DEF.outputs!, own.outputs) };
}

/** The ports that come from graph-input / graph-output nodes: one entry per such node, in node order. */
export function nodeInterface(graph: GraphDoc): GraphInterface {
  const iface: GraphInterface = { inputs: [], outputs: [] };
  for (const node of graph.nodes) {
    if (node.type === GRAPH_INPUT_TYPE) iface.inputs.push(interfacePort(node, node.outputs[0]));
    else if (node.type === GRAPH_OUTPUT_TYPE) iface.outputs.push(interfacePort(node, node.inputs[0]));
  }
  return iface;
}
