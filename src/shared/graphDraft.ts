/**
 * Internal machinery for the immutable graph operations: link resolution against a node list and a
 * copy-on-write working copy (`Draft`) that returns the ORIGINAL graph object when an op changed nothing.
 */
import { formatLink, parseLink, resolvePortIndex } from './links';
import type { GraphDoc, GraphNode, Port, PortRef, Side } from './types';
import { deepEqual } from './util';

/** A port address without side (the side is implied by context). */
export interface Endpoint {
  node: string;
  index: number;
}

/** Both sides, inputs first. */
export const SIDES: readonly Side[] = ['input', 'output'];

export function opposite(side: Side): Side {
  return side === 'input' ? 'output' : 'input';
}

/** Element-wise equality of two string lists. */
export function sameStrings(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((s, i) => s === b[i]);
}

export function portsOf(node: GraphNode, side: Side): Port[] {
  return side === 'input' ? node.inputs : node.outputs;
}

export function isPortIndex(ports: Port[], index: number): boolean {
  return Number.isInteger(index) && index >= 0 && index < ports.length;
}

export function sameEndpoint(a: Endpoint | null, b: Endpoint): boolean {
  return a !== null && a.node === b.node && a.index === b.index;
}

/** Map id → index of its FIRST node (links always resolve to the first node with an id). */
export function indexNodes(nodes: readonly GraphNode[]): Map<string, number> {
  const byId = new Map<string, number>();
  nodes.forEach((n, i) => {
    if (!byId.has(n.id)) byId.set(n.id, i);
  });
  return byId;
}

/** Replace the node-id part of a link, keeping the port part verbatim. Returns null for malformed links. */
export function relinkNode(link: string, newNode: string): string | null {
  const parsed = parseLink(link);
  if (!parsed) return null;
  const text = link.trim();
  return `${newNode}${text.slice(text.indexOf('.'))}`;
}

function clonePorts(ports: Port[]): Port[] {
  return ports.map((p) => ({ ...p, connection: [...p.connection] }));
}

/**
 * Copy-on-write working copy of a graph. Read with `get`, write through `edit` (clones the node and its
 * port/connection arrays once). `finish()` returns the original graph when the result is deep-equal to it
 * and otherwise a new GraphDoc that shares every untouched node.
 */
export class Draft {
  nodes: GraphNode[];
  private byId: Map<string, number>;
  private readonly origin = new Map<GraphNode, GraphNode>();

  constructor(readonly base: GraphDoc) {
    this.nodes = [...base.nodes];
    this.byId = indexNodes(this.nodes);
  }

  has(id: string): boolean {
    return this.byId.has(id);
  }

  indexOf(id: string): number {
    return this.byId.get(id) ?? -1;
  }

  get(id: string): GraphNode | undefined {
    const i = this.byId.get(id);
    return i === undefined ? undefined : this.nodes[i];
  }

  /** Writable node (first node with that id). */
  edit(id: string): GraphNode | undefined {
    const i = this.byId.get(id);
    return i === undefined ? undefined : this.editAt(i);
  }

  editAt(i: number): GraphNode {
    const node = this.nodes[i];
    if (this.origin.has(node)) return node;
    const copy: GraphNode = { ...node, inputs: clonePorts(node.inputs), outputs: clonePorts(node.outputs) };
    this.origin.set(copy, node);
    this.nodes[i] = copy;
    return copy;
  }

  /** Replace a node wholesale (e.g. after a field merge). Its ports are copied, so later edits stay local. */
  replaceAt(i: number, node: GraphNode): void {
    const original = this.origin.get(this.nodes[i]) ?? this.nodes[i];
    const copy: GraphNode = { ...node, inputs: clonePorts(node.inputs), outputs: clonePorts(node.outputs) };
    this.origin.delete(this.nodes[i]);
    this.origin.set(copy, original);
    this.nodes[i] = copy;
    this.byId = indexNodes(this.nodes);
  }

  append(node: GraphNode): void {
    this.nodes.push(node);
    if (!this.byId.has(node.id)) this.byId.set(node.id, this.nodes.length - 1);
  }

  removeWhere(pred: (n: GraphNode) => boolean): void {
    this.nodes = this.nodes.filter((n) => !pred(n));
    this.byId = indexNodes(this.nodes);
  }

  port(ref: { node: string; index: number }, side: Side): Port | undefined {
    const node = this.get(ref.node);
    if (!node) return undefined;
    const ports = portsOf(node, side);
    return isPortIndex(ports, ref.index) ? ports[ref.index] : undefined;
  }

  /** Resolve a link held by a port on `side` to the peer port (which is on the opposite side). */
  resolve(link: string, side: Side): Endpoint | null {
    const parsed = parseLink(link);
    if (!parsed) return null;
    const node = this.get(parsed.node);
    if (!node) return null;
    const index = resolvePortIndex(portsOf(node, opposite(side)), parsed.port);
    return index < 0 ? null : { node: parsed.node, index };
  }

  /** Link text pointing at port `index` on `side` of node `node`. */
  format(node: string, side: Side, index: number): string {
    const n = this.get(node);
    return formatLink(node, n ? portsOf(n, side) : [], index);
  }

  /** True when the port `holder` has a link resolving to `peer`. */
  hasLink(holder: PortRef, peer: Endpoint): boolean {
    const port = this.port(holder, holder.side);
    return !!port && port.connection.some((l) => sameEndpoint(this.resolve(l, holder.side), peer));
  }

  /** Append a link holder → peer unless an equivalent one exists. */
  ensureLink(holder: PortRef, peer: Endpoint): void {
    if (!this.port(holder, holder.side) || this.hasLink(holder, peer)) return;
    const node = this.edit(holder.node)!;
    portsOf(node, holder.side)[holder.index].connection.push(this.format(peer.node, opposite(holder.side), peer.index));
  }

  /** Remove every link of `holder` that resolves to `peer`. */
  unlink(holder: PortRef, peer: Endpoint): void {
    if (!this.hasLink(holder, peer)) return;
    const port = portsOf(this.edit(holder.node)!, holder.side)[holder.index];
    port.connection = port.connection.filter((l) => !sameEndpoint(this.resolve(l, holder.side), peer));
  }

  /**
   * In `holder`'s list, point the (first) link to `oldPeer` at `newPeer` in place; drop further links to
   * `oldPeer`, and drop it entirely when `newPeer` is already linked.
   */
  retarget(holder: PortRef, oldPeer: Endpoint, newPeer: Endpoint): void {
    if (!this.hasLink(holder, oldPeer)) return;
    const merge = this.hasLink(holder, newPeer);
    const newText = this.format(newPeer.node, opposite(holder.side), newPeer.index);
    const port = portsOf(this.edit(holder.node)!, holder.side)[holder.index];
    const out: string[] = [];
    let replaced = merge;
    for (const l of port.connection) {
      if (!sameEndpoint(this.resolve(l, holder.side), oldPeer)) out.push(l);
      else if (!replaced) {
        out.push(newText);
        replaced = true;
      }
    }
    port.connection = out;
  }

  /** Every (holder port, peer) pair whose link resolves to `target` (a port on side `targetSide`). */
  linksTo(target: Endpoint, targetSide: Side): PortRef[] {
    const side = opposite(targetSide);
    const holders: PortRef[] = [];
    this.nodes.forEach((node, i) => {
      if (this.byId.get(node.id) !== i) return; // ignore shadowed duplicate ids
      portsOf(node, side).forEach((port, index) => {
        if (port.connection.some((l) => sameEndpoint(this.resolve(l, side), target))) holders.push({ node: node.id, side, index });
      });
    });
    return holders;
  }

  /**
   * Replace the ports of node `id` on `side` by `next` (each: the new Port and the old index it came from,
   * or null for a fresh port). Peer links to surviving ports are rewritten to the port's new link text
   * (name or #index); peer links to removed ports are deleted. Dangling peer links that resolve against the
   * new ports (e.g. `b.later` once port "later" exists) are respelled canonically and get their back-link;
   * the remaining dangling links are left alone.
   */
  restructurePorts(id: string, side: Side, next: { port: Port; from: number | null }[]): void {
    const nodeIndex = this.indexOf(id);
    if (nodeIndex < 0) return;
    const oldPorts = portsOf(this.nodes[nodeIndex], side);
    const newPorts = next.map((e) => ({ ...e.port, connection: [...e.port.connection] }));
    const oldToNew = new Map<number, number>();
    next.forEach((e, i) => {
      if (e.from !== null) oldToNew.set(e.from, i);
    });
    const peerSide = opposite(side);
    /** Peer links naming `id` that change: newIndex -1 = the port was removed; revived = was dangling. */
    const rewrites: { node: number; port: number; link: number; newIndex: number; revived: boolean }[] = [];
    this.nodes.forEach((node, ni) => {
      portsOf(node, peerSide).forEach((port, pi) => {
        port.connection.forEach((l, li) => {
          const parsed = parseLink(l);
          if (!parsed || parsed.node !== id) return;
          const oldIndex = resolvePortIndex(oldPorts, parsed.port);
          if (oldIndex >= 0) {
            rewrites.push({ node: ni, port: pi, link: li, newIndex: oldToNew.get(oldIndex) ?? -1, revived: false });
            return;
          }
          const newIndex = resolvePortIndex(newPorts, parsed.port);
          if (newIndex >= 0) rewrites.push({ node: ni, port: pi, link: li, newIndex, revived: true });
        });
      });
    });
    const node = this.editAt(nodeIndex);
    if (side === 'input') node.inputs = newPorts;
    else node.outputs = newPorts;

    const REMOVED = '\u0000removed';
    const touched = new Set<Port>();
    const backLinks: { index: number; peer: Endpoint }[] = [];
    for (const r of rewrites) {
      const holder = this.editAt(r.node);
      const port = portsOf(holder, peerSide)[r.port];
      port.connection[r.link] = r.newIndex < 0 ? REMOVED : formatLink(id, newPorts, r.newIndex);
      touched.add(port);
      // a shadowed duplicate-id holder cannot be linked back to (links resolve to the first node with an id)
      if (r.revived && this.indexOf(holder.id) === r.node) backLinks.push({ index: r.newIndex, peer: { node: holder.id, index: r.port } });
    }
    for (const port of touched) port.connection = [...new Set(port.connection.filter((l) => l !== REMOVED))];
    for (const b of backLinks) this.ensureLink({ node: id, side, index: b.index }, b.peer);
  }

  /**
   * Settle the links around the nodes `ids` after they appeared or were renamed: every resolvable link held
   * by one of them or naming one of them is respelled canonically (de-duplicated per port) and gets its
   * missing back-link. Links that were dangling and now resolve thereby become real wires; links that
   * still dangle are left alone. One pass over the graph, whatever the number of ids.
   */
  settleLinks(ids: ReadonlySet<string>): void {
    const backLinks: { holder: PortRef; peer: Endpoint }[] = [];
    this.nodes.forEach((node, ni) => {
      if (this.indexOf(node.id) !== ni) return; // shadowed duplicate id
      const holderSettles = ids.has(node.id);
      for (const side of SIDES) {
        portsOf(node, side).forEach((port, pi) => {
          const concerns = (l: string) => holderSettles || ids.has(parseLink(l)?.node ?? '');
          if (!port.connection.some(concerns)) return;
          const out: string[] = [];
          for (const l of port.connection) {
            const peer = concerns(l) ? this.resolve(l, side) : null;
            const text = peer ? this.format(peer.node, opposite(side), peer.index) : l;
            if (!out.includes(text)) out.push(text);
            if (peer) backLinks.push({ holder: { node: peer.node, side: opposite(side), index: peer.index }, peer: { node: node.id, index: pi } });
          }
          if (!sameStrings(out, port.connection)) portsOf(this.editAt(ni), side)[pi].connection = out;
        });
      }
    });
    for (const b of backLinks) this.ensureLink(b.holder, b.peer);
  }

  /**
   * Add missing back-links for every resolvable link that touches one of `ids` (as holder or as peer).
   * Nodes shadowed by an earlier node with the same id are skipped.
   */
  symmetrize(ids: ReadonlySet<string>): void {
    this.nodes.forEach((node, ni) => {
      if (this.indexOf(node.id) !== ni) return;
      for (const side of SIDES) {
        portsOf(node, side).forEach((port, index) => {
          for (const link of port.connection) {
            const peer = this.resolve(link, side);
            if (!peer || (!ids.has(node.id) && !ids.has(peer.node))) continue;
            this.ensureLink({ node: peer.node, side: opposite(side), index: peer.index }, { node: node.id, index });
          }
        });
      }
    });
  }

  finish(): GraphDoc {
    const nodes = this.nodes.map((n) => {
      const original = this.origin.get(n);
      return original && deepEqual(n, original) ? original : n;
    });
    const same = nodes.length === this.base.nodes.length && nodes.every((n, i) => n === this.base.nodes[i]);
    return same ? this.base : { ...this.base, nodes };
  }
}
