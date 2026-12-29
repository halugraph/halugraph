/** What the Connect sheet lists (spec §7.3 *By touch*): the ports a wire from one port can go to. Pure. */
import { acceptsCustomPorts, type GraphDoc, type GraphNode, type PortRef, type Side } from '../../../shared';
import { edgesOf, nodeIndex } from './convert';

export interface TargetPort {
  index: number;
  name: string;
  /** The id of the wire between the two ports; null: not wired. */
  wire: string | null;
}

export interface ConnectTarget {
  node: string;
  title: string;
  type: string;
  /** The node the wire starts at (a feedback wire). */
  self: boolean;
  ports: TargetPort[];
  /** Offer a new port, as a drop on `+` makes one. */
  canAdd: boolean;
}

export const oppositeSide = (side: Side): Side => (side === 'input' ? 'output' : 'input');

const portsOf = (node: GraphNode, side: Side) => (side === 'input' ? node.inputs : node.outputs);

/** A port's name for a list; an unnamed one by its place. */
export function portName(name: string, side: Side, index: number): string {
  return name.trim() || `${side} ${index + 1}`;
}

/** The port a wire of this node most likely starts at. */
export function firstPort(node: GraphNode): PortRef | null {
  const side: Side = node.outputs.length ? 'output' : 'input';
  return portsOf(node, side).length ? { node: node.id, side, index: 0 } : null;
}

export function wireCount(doc: GraphDoc, port: PortRef): number {
  return edgesOf(doc).filter((e) => {
    const end = port.side === 'input' ? e.target : e.source;
    return end.node === port.node && end.index === port.index;
  }).length;
}

/** The nodes in the order of the graph, the wire's own node last. A query that names a node keeps all of its ports. */
export function connectTargets(doc: GraphDoc, from: PortRef, query: string): ConnectTarget[] {
  const side = oppositeSide(from.side);
  const wires = new Map<string, string>();
  for (const e of edgesOf(doc)) {
    const [near, far] = from.side === 'output' ? [e.source, e.target] : [e.target, e.source];
    if (near.node === from.node && near.index === from.index) wires.set(JSON.stringify([far.node, far.index]), e.id);
  }
  const words = query.trim().toLowerCase();
  const matches = (text: string) => text.toLowerCase().includes(words);
  const out: ConnectTarget[] = [];
  for (const node of nodeIndex(doc).values()) {
    const title = node.label?.trim() || node.id;
    const all = portsOf(node, side).map((p, index) => ({ index, name: portName(p.name, side, index), wire: wires.get(JSON.stringify([node.id, index])) ?? null }));
    const named = words === '' || [title, node.id, node.type].some(matches);
    const ports = named ? all : all.filter((p) => matches(p.name));
    const canAdd = named && acceptsCustomPorts(node.type, doc);
    if (ports.length || canAdd) out.push({ node: node.id, title, type: node.type, self: node.id === from.node, ports, canAdd });
  }
  return [...out.filter((t) => !t.self), ...out.filter((t) => t.self)];
}
