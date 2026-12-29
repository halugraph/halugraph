/**
 * `mergeGraph(base, mine, theirs)`: the three-way merge of a graph with unsaved edits and a new version of its file
 * (spec §7.2 "Merging"). It returns the merged graph, or null when only a person can decide.
 *
 * - One side unchanged → the other side, exactly. Otherwise the result is normalized (`normalizeGraph`).
 * - Nodes go by id, their fields one by one, ports by name; what one side changed is taken. `position` and `size`
 *   never clash: `mine` wins.
 * - The wires (and unresolvable links) of a port are a set: what either side added is in, what either side removed is
 *   out. The order of nodes, ports and wires comes from the side that changed it.
 * - null: both sides changed the same field, or the same order, differently; one side deleted a node or port the other
 *   changed or wired; both added a node or port of one name with different content; node ids are not unique; a node
 *   whose unnamed or same-named ports cannot be told apart had its port list changed; or the result has an error
 *   (`errorsOf`) that neither side has.
 *
 * Whether a FILE had YAML errors is not visible here: callers do not merge then. Pure; the inputs are not mutated.
 */
import { normalizeGraph } from './graph';
import { parseLink, resolvePortIndex, formatLink } from './links';
import type { GraphDoc, GraphNode, Port, Side } from './types';
import { compareStrings, deepEqual } from './util';

const SIDES: readonly Side[] = ['input', 'output'];
const NOT_A_FIELD = new Set(['id', 'inputs', 'outputs']);
const PREFERS_MINE = new Set(['position', 'size']);

/** Thrown inside, returned as null. */
class Clash extends Error {}

type Fields = Record<string, unknown>;

/** One link of a port: a wire to a port (by node id and port key), or the text of a link that does not resolve. */
interface Link {
  key: string;
  peer?: { node: string; port: string };
  text: string;
}
interface PortView {
  port: Port;
  links: Map<string, Link>;
}
interface NodeView {
  node: GraphNode;
  ports: Record<Side, Map<string, PortView>>;
}
type GraphView = Map<string, NodeView>;

function portsOf(node: GraphNode, side: Side): Port[] {
  return side === 'input' ? node.inputs : node.outputs;
}

/** A key per port: its name and how many ports before it have the same one. */
function portKeys(ports: readonly Port[]): string[] {
  const seen = new Map<string, number>();
  return ports.map((p) => {
    const n = seen.get(p.name) ?? 0;
    seen.set(p.name, n + 1);
    return `${n}:${p.name}`;
  });
}

function view(graph: GraphDoc): GraphView {
  const byId = new Map<string, GraphNode>();
  for (const node of graph.nodes) {
    if (byId.has(node.id)) throw new Clash();
    byId.set(node.id, node);
  }
  const keys = new Map(graph.nodes.map((n) => [n.id, { input: portKeys(n.inputs), output: portKeys(n.outputs) }] as const));
  const linkOf = (text: string, side: Side): Link => {
    const parsed = parseLink(text);
    const node = parsed && byId.get(parsed.node);
    if (parsed && node) {
      const peerSide: Side = side === 'input' ? 'output' : 'input';
      const index = resolvePortIndex(portsOf(node, peerSide), parsed.port);
      if (index >= 0) {
        const port = keys.get(node.id)![peerSide][index];
        return { key: `wire ${node.id} ${port}`, peer: { node: node.id, port }, text };
      }
    }
    return { key: `text ${text}`, text };
  };
  const out: GraphView = new Map();
  for (const node of graph.nodes) {
    const side = (s: Side) =>
      new Map(
        portsOf(node, s).map((port, i): [string, PortView] => {
          const links = port.connection.map((text) => linkOf(text, s));
          return [keys.get(node.id)![s][i], { port, links: new Map(links.map((l) => [l.key, l])) }];
        }),
      );
    out.set(node.id, { node, ports: { input: side('input'), output: side('output') } });
  }
  return out;
}

function mergeValue(key: string, base: unknown, mine: unknown, theirs: unknown): unknown {
  if (deepEqual(mine, theirs) || deepEqual(base, theirs)) return mine;
  if (deepEqual(base, mine)) return theirs;
  if (PREFERS_MINE.has(key)) return mine;
  throw new Clash();
}

/** Field by field; `extra` (unknown keys) key by key. Fields whose value is undefined are absent. */
function mergeFields(base: object, mine: object, theirs: object, skip: ReadonlySet<string>): Fields {
  const [b, m, t] = [base, mine, theirs] as [Fields, Fields, Fields];
  const own = (o: Fields, k: string) => (Object.hasOwn(o, k) ? o[k] : undefined);
  const out: [string, unknown][] = [];
  for (const key of new Set([...Object.keys(m), ...Object.keys(t)])) {
    if (skip.has(key)) continue;
    const [bv, mv, tv] = [own(b, key), own(m, key), own(t, key)];
    let value: unknown;
    if (key === 'extra' && !deepEqual(mv, tv)) {
      const extra = mergeFields((bv ?? {}) as object, (mv ?? {}) as object, (tv ?? {}) as object, new Set());
      value = Object.keys(extra).length ? extra : undefined;
    } else value = mergeValue(key, bv, mv, tv);
    if (value !== undefined) out.push([key, value]);
  }
  return Object.fromEntries(out);
}

/**
 * The order of `keep`: the keys of base in the order of the side that moved them, each added key behind the key it
 * follows on its side. Two additions at one place are ordered by name, so the result does not depend on the sides.
 */
function mergeOrder(base: Iterable<string>, mine: Iterable<string>, theirs: Iterable<string>, keep: ReadonlySet<string>): string[] {
  const [b, m, t] = [base, mine, theirs].map((list) => [...list].filter((k) => keep.has(k)));
  const inBase = new Set(b);
  const shared = (list: string[]) => list.filter((k) => inBase.has(k));
  const core = mergeValue('', b, shared(m), shared(t)) as string[];
  const added = (list: string[]) => {
    const groups = new Map<string | null, string[]>();
    let after: string | null = null;
    for (const k of list) {
      if (inBase.has(k)) after = k;
      else groups.set(after, [...(groups.get(after) ?? []), k]);
    }
    return groups;
  };
  const sides = [added(m), added(t)];
  const out = new Set<string>();
  const place = (after: string | null) => {
    const groups = sides.map((s) => s.get(after) ?? []).filter((g) => g.length > 0);
    groups.sort((x, y) => compareStrings(x[0], y[0]));
    for (const k of groups.flat()) out.add(k);
  };
  place(null);
  for (const k of core) {
    out.add(k);
    place(k);
  }
  return [...out];
}

/** The keys that stay of a set: what both have of base, and what either side added. */
function mergeSet(base: ReadonlyMap<string, unknown>, mine: ReadonlyMap<string, unknown>, theirs: ReadonlyMap<string, unknown>): Set<string> {
  const out = new Set<string>();
  for (const k of [...mine.keys(), ...theirs.keys()]) if (base.has(k) ? mine.has(k) && theirs.has(k) : true) out.add(k);
  return out;
}

const WITHOUT_LINKS: ReadonlySet<string> = new Set(['connection']);
const NO_LINKS: ReadonlyMap<string, Link> = new Map();

function samePort(a: Port, b: Port): boolean {
  return deepEqual({ ...a, connection: [] }, { ...b, connection: [] });
}

/** `now` has more than fewer links compared with `base`: another value, or a new link. */
function portTouched(base: PortView, now: PortView): boolean {
  return !samePort(base.port, now.port) || [...now.links.keys()].some((k) => !base.links.has(k));
}

function nodeTouched(base: NodeView, now: NodeView): boolean {
  if (!deepEqual({ ...base.node, inputs: [], outputs: [] }, { ...now.node, inputs: [], outputs: [] })) return true;
  return SIDES.some((side) => {
    const [b, n] = [base.ports[side], now.ports[side]];
    return !deepEqual([...b.keys()], [...n.keys()]) || [...b].some(([k, p]) => portTouched(p, n.get(k)!));
  });
}

/** Unnamed and same-named ports are told apart only by their place: fine while no version changed the list. */
function assertPortsKnown(views: readonly NodeView[], side: Side): void {
  const lists = views.map((v) => portsOf(v.node, side).map((p) => p.name));
  const unclear = lists.some((names) => names.includes('') || new Set(names).size !== names.length);
  if (unclear && lists.some((names) => !deepEqual(names, lists[0]))) throw new Clash();
}

interface MergedPort {
  port: Port;
  links: Link[];
}

function mergePorts(side: Side, base: NodeView | undefined, mine: NodeView, theirs: NodeView): Map<string, MergedPort> {
  assertPortsKnown(base ? [base, mine, theirs] : [mine, theirs], side);
  const [b, m, t] = [base?.ports[side] ?? new Map<string, PortView>(), mine.ports[side], theirs.ports[side]];
  for (const [k, port] of b) {
    const left = m.get(k) ?? t.get(k);
    if (left && !(m.has(k) && t.has(k)) && portTouched(port, left)) throw new Clash();
  }
  const out = new Map<string, MergedPort>();
  for (const k of mergeOrder(b.keys(), m.keys(), t.keys(), mergeSet(b, m, t))) {
    const [bp, mp, tp] = [b.get(k), m.get(k), t.get(k)];
    if (mp && tp) {
      if (!bp && !samePort(mp.port, tp.port)) throw new Clash();
      const fields = mergeFields(bp?.port ?? mp.port, mp.port, tp.port, WITHOUT_LINKS);
      const was = bp?.links ?? NO_LINKS;
      const order = mergeOrder(was.keys(), mp.links.keys(), tp.links.keys(), mergeSet(was, mp.links, tp.links));
      out.set(k, { port: { ...(fields as unknown as Port), connection: [] }, links: order.map((l) => (mp.links.get(l) ?? tp.links.get(l))!) });
    } else {
      const only = (mp ?? tp)!;
      out.set(k, { port: { ...only.port, connection: [] }, links: [...only.links.values()] });
    }
  }
  return out;
}

interface MergedNode {
  fields: Fields;
  ports: Record<Side, Map<string, MergedPort>>;
}

function mergeNode(base: NodeView | undefined, mine: NodeView, theirs: NodeView): MergedNode {
  if (!base) {
    const content = (n: GraphNode) => ({ ...n, inputs: [], outputs: [], position: undefined, size: undefined });
    if (!deepEqual(content(mine.node), content(theirs.node))) throw new Clash();
  }
  return {
    fields: mergeFields(base?.node ?? {}, mine.node, theirs.node, NOT_A_FIELD),
    ports: { input: mergePorts('input', base, mine, theirs), output: mergePorts('output', base, mine, theirs) },
  };
}

/** The link's text in the merged graph. A wire to a node or port that is gone: one side deleted what the other wired. */
function linkText(link: Link, side: Side, nodes: ReadonlyMap<string, MergedNode>): string {
  if (!link.peer) return link.text;
  const ports = nodes.get(link.peer.node)?.ports[side === 'input' ? 'output' : 'input'];
  const keys = ports ? [...ports.keys()] : [];
  const index = keys.indexOf(link.peer.port);
  if (index < 0) throw new Clash();
  return formatLink(link.peer.node, [...ports!.values()].map((p) => p.port), index);
}

function merge(base: GraphDoc, mine: GraphDoc, theirs: GraphDoc): GraphDoc {
  const [b, m, t] = [base, mine, theirs].map((g) => view(normalizeGraph(g)));
  for (const [id, node] of b) {
    const left = m.get(id) ?? t.get(id);
    if (left && !(m.has(id) && t.has(id)) && nodeTouched(node, left)) throw new Clash();
  }
  const nodes = new Map<string, MergedNode>();
  for (const id of mergeOrder(b.keys(), m.keys(), t.keys(), mergeSet(b, m, t))) {
    const [mn, tn] = [m.get(id), t.get(id)];
    const only = (mn ?? tn)!;
    nodes.set(id, mergeNode(mn && tn ? b.get(id) : only, mn ?? only, tn ?? only));
  }
  const portList = (merged: MergedNode, side: Side) =>
    [...merged.ports[side].values()].map(({ port, links }) => ({ ...port, connection: links.map((l) => linkText(l, side, nodes)) }));
  return normalizeGraph({
    ...(mergeFields(base, mine, theirs, new Set(['nodes'])) as unknown as GraphDoc),
    nodes: [...nodes].map(([id, n]) => ({ ...n.fields, id, inputs: portList(n, 'input'), outputs: portList(n, 'output') }) as GraphNode),
  });
}

/** Which graph `errorsOf` is asked about: each may belong to another state of the project. */
export type MergeVersion = 'mine' | 'theirs' | 'merged';

/**
 * Merge `theirs` (the file now) into `mine` (the unsaved edits); `base` is the version both started from. null: they
 * cannot be merged. `errorsOf` names the validator errors of a version of the graph within its project, equal errors
 * alike.
 */
export function mergeGraph(
  base: GraphDoc,
  mine: GraphDoc,
  theirs: GraphDoc,
  errorsOf?: (graph: GraphDoc, version: MergeVersion) => readonly string[],
): GraphDoc | null {
  if (deepEqual(base, mine)) return theirs;
  if (deepEqual(base, theirs) || deepEqual(mine, theirs)) return mine;
  let merged: GraphDoc;
  try {
    merged = merge(base, mine, theirs);
  } catch (e) {
    if (e instanceof Clash) return null;
    throw e;
  }
  if (errorsOf) {
    const known = new Set([...errorsOf(mine, 'mine'), ...errorsOf(theirs, 'theirs')]);
    if (errorsOf(merged, 'merged').some((e) => !known.has(e))) return null;
  }
  return merged;
}
