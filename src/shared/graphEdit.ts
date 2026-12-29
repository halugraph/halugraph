/**
 * The agent's graph edits (spec §3.5 "Graph edits"): a batch of small operations on the graphs of a project, applied in
 * order, all or nothing. `POST /api/graphs/edit`, the client's `edit` and the MCP tool `edit_graphs` all end here.
 *
 * `applyGraphEdit` is pure: it takes the project as it is and returns what the graphs become, or throws a
 * {@link GraphEditError} that names the operation and lists what exists. Around the operations it
 * - keeps both ends of every wire (each graph an operation names is normalized first);
 * - keeps `subgraph` nodes in step: when an operation changes the ports of a graph, every caller follows, a renamed port
 *   with its wires, and the links of maps follow renames. A port that comes back later in the batch gets the wires it had;
 *   those of one that stays away are told (`wires-removed`);
 * - places nodes without a position (`placeNodes`) and moves no other, except for `tidy`;
 * - refuses a batch after which the project has more errors of any code than before.
 *
 * The operations come from an agent, so nothing about their shape is taken for granted. Keys are looked up as own
 * properties only.
 */
import { addDescribedPort, editPort } from './customPorts';
import { Draft, SIDES, opposite, portsOf, relinkNode, sameEndpoint, type Endpoint } from './graphDraft';
import { addNode, connect, createNode, disconnect, normalizeGraph, removeNodes, removePort, renameGraphReferences, renameNode, renamePort, syncSubgraphPorts, updateNode, moveNodes } from './graph';
import { extractSubgraph } from './graphExtract';
import { modelSizes, placeNodes, tidyLayout } from './graphLayout';
import { findNode, graphInterface, nodeInterface } from './graphQuery';
import { formatLink, parseLink, resolvePortIndex } from './links';
import { IDEA_STATUSES, IDEA_TYPE, MAP_KIND, MAP_TYPES, isBuiltInType, isIdeaStatus, isMap, isMapNode, moveNodesInMapLinks, nodeTypeIn, parseMapLink, renameNodeInMapLinks, typeFits } from './maps';
import { isValidEntityName, isValidNodeId, nonPortableNameProblem } from './names';
import {
  COMMENT_TYPE,
  FREEFORM_TYPE,
  GRAPH_INPUT_TYPE,
  GRAPH_OUTPUT_TYPE,
  OUTPUT_TYPE,
  SUBGRAPH_TYPE,
  type Diagnostic,
  type GraphDoc,
  type GraphEditChange,
  type GraphEditOp,
  type GraphNode,
  type NewNode,
  type NodePatch,
  type Port,
  type PortSpec,
  type ProjectContext,
  type Side,
} from './types';
import { compareStrings, deepEqual, defineKey, getOwn } from './util';
import { validateProject } from './validate';

/** Operations in one batch. */
export const MAX_GRAPH_EDIT_OPS = 200;
/** Names listed in a hint before "…". */
const HINT_NAMES = 80;
/** New errors listed when a batch would break the project. */
const HINT_ERRORS = 5;

/** Why a batch was refused: nothing of it was applied. */
export class GraphEditError extends Error {
  readonly hint?: string;

  constructor(message: string, hint?: string) {
    super(message);
    this.name = 'GraphEditError';
    this.hint = hint;
  }
}

export interface GraphEditResult {
  /** The project's graphs after the batch; graphs it did not change are the same objects. */
  graphs: Record<string, GraphDoc>;
  /** The main graph after the batch (a renamed one keeps its role). */
  main?: string;
  /** What differs, changed graphs first, then new ones, then deleted ones. */
  changes: GraphEditChange[];
  /**
   * The problems of graphs that were not there before: also in a graph that calls a changed one, or a map that links to it.
   * And `wires-removed`: the wires a caller lost with a port of the graph it calls.
   */
  diagnostics: Diagnostic[];
  /** The errors the project had before, by {@link errorKeys}. */
  formerErrors: string[];
}

// ---------------------------------------------------------------------------
// Reading the operations
// ---------------------------------------------------------------------------

type Raw = Record<string, unknown>;
type FieldKind = 'text' | 'name' | 'ref' | 'side' | 'kind' | 'node' | 'patch' | 'refs' | 'position' | 'ports' | 'status' | 'links';
type Fields = Readonly<Record<string, FieldKind>>;

interface OpShape {
  required: Fields;
  optional?: Fields;
}

/** The fields of each operation besides `op` and `graph`. */
const OPS: Readonly<Record<GraphEditOp['op'], OpShape>> = {
  create_graph: { required: {}, optional: { description: 'text', kind: 'kind' } },
  set_graph: { required: { description: 'text' } },
  rename_graph: { required: { to: 'name' } },
  delete_graph: { required: {} },
  add_node: { required: { node: 'node' } },
  set_node: { required: { id: 'name', set: 'patch' } },
  set_type: { required: { id: 'name', type: 'name' } },
  rename_node: { required: { id: 'name', to: 'name' } },
  remove_node: { required: { id: 'name' } },
  set_port: { required: { id: 'name', side: 'side', port: 'ref' }, optional: { name: 'ref', description: 'text' } },
  remove_port: { required: { id: 'name', side: 'side', port: 'ref' } },
  connect: { required: { from: 'ref', to: 'ref' } },
  disconnect: { required: { from: 'ref', to: 'ref' } },
  order: { required: { to: 'ref', from: 'refs' } },
  extract: { required: { nodes: 'refs', to: 'name' } },
  tidy: { required: {} },
};

/** The names of the operations, in the order they are documented. */
export const GRAPH_EDIT_OPS = Object.keys(OPS) as readonly GraphEditOp['op'][];

const PATCH_FIELDS: Fields = {
  action: 'text',
  label: 'text',
  graph: 'name',
  position: 'position',
  function: 'text',
  approach: 'text',
  deliverables: 'text',
  preconditions: 'text',
  status: 'status',
  became: 'links',
};
const NODE_SHAPE: OpShape = { required: { type: 'name' }, optional: { id: 'name', ...PATCH_FIELDS, inputs: 'ports', outputs: 'ports' } };
const PORT_SHAPE: OpShape = { required: { name: 'ref' }, optional: { description: 'text' } };
const FREEFORM_FIELDS = ['function', 'approach', 'deliverables', 'preconditions'] as const;

function isObject(value: unknown): value is Raw {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function quote(value: unknown): string {
  const text = JSON.stringify(value) ?? String(value);
  return text.length > 80 ? `${text.slice(0, 79)}…` : text;
}

function listed(names: Iterable<string>, none: string): string {
  const all = [...names];
  if (all.length === 0) return none;
  return `${all.slice(0, HINT_NAMES).join(', ')}${all.length > HINT_NAMES ? ', …' : ''}`;
}

/** `value` as field `field` of kind `kind`, or an error that says what belongs there. */
function readField(kind: FieldKind, value: unknown, field: string): unknown {
  const wrong = (what: string) => new GraphEditError(`"${field}" must be ${what} (got ${quote(value)})`);
  switch (kind) {
    case 'text':
      if (typeof value !== 'string') throw wrong('a text');
      return value;
    case 'name':
    case 'ref':
      if (typeof value !== 'string' || value.trim() === '') throw wrong('a text that is not empty');
      return value.trim();
    case 'side':
      if (value !== 'input' && value !== 'output') throw wrong('"input" or "output"');
      return value;
    case 'kind':
      if (value !== MAP_KIND) throw wrong(`"${MAP_KIND}", or left out`);
      return value;
    case 'status':
      if (!isIdeaStatus(value)) throw wrong(IDEA_STATUSES.map((s) => `"${s}"`).join(', '));
      return value;
    case 'position':
      if (!isObject(value) || !Number.isFinite(value.x) || !Number.isFinite(value.y)) throw wrong('{"x": number, "y": number}');
      return { x: value.x, y: value.y };
    case 'refs':
      if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) throw wrong('a list of texts');
      return value.map((v: string) => v.trim());
    case 'links': {
      if (!Array.isArray(value) || value.some((v) => typeof v !== 'string' || !parseMapLink(v.trim()))) throw wrong('a list like ["main#echo", "echo"] (a node, or a graph)');
      return [...new Set(value.map((v: string) => v.trim()))];
    }
    case 'node':
      return readShape(NODE_SHAPE, value, field);
    case 'ports':
      if (!Array.isArray(value)) throw wrong('a list like [{"name": "signal"}]');
      return value.map((v, i) => {
        if (isObject(v) && Object.hasOwn(v, 'connection')) throw new GraphEditError(`"${field}[${i}]" has a "connection"`, 'Wires are operations of their own: connect.');
        const port = readShape(PORT_SHAPE, v, `${field}[${i}]`);
        return { ...port, name: readPortName(port.name as string) };
      });
    case 'patch': {
      const patch: Raw = {};
      if (!isObject(value)) throw wrong('an object with the fields to change');
      for (const [key, v] of Object.entries(value)) {
        const inner = getOwn(PATCH_FIELDS, key);
        if (!inner) throw unknownField(`${field}.${key}`, Object.keys(PATCH_FIELDS), key === 'inputs' || key === 'outputs' ? 'Ports are changed with set_port and remove_port.' : key === 'type' ? 'The type is changed with set_type.' : key === 'id' ? 'The id is changed with rename_node.' : undefined);
        patch[key] = v === null ? null : readField(inner, v, `${field}.${key}`);
      }
      return patch;
    }
  }
}

function unknownField(field: string, known: readonly string[], hint?: string): GraphEditError {
  return new GraphEditError(`unknown field "${field}"`, hint ?? `Its fields: ${known.join(', ') || 'none'}.`);
}

/** The fields of `value` by `shape`. null counts as left out. `field`: the name of `value` itself, '' for an operation. */
function readShape(shape: OpShape, value: unknown, field: string): Raw {
  if (!isObject(value)) throw new GraphEditError(`${field ? `"${field}"` : 'an operation'} must be an object (got ${quote(value)})`);
  const at = (key: string) => (field ? `${field}.${key}` : key);
  const known = [...Object.keys(shape.required), ...Object.keys(shape.optional ?? {})];
  const out: Raw = {};
  for (const [key, v] of Object.entries(value)) {
    if (!field && (key === 'op' || key === 'graph')) continue;
    const kind = getOwn(shape.required, key) ?? getOwn(shape.optional, key);
    if (!kind) throw unknownField(at(key), known);
    if (v !== null && v !== undefined) out[key] = readField(kind, v, at(key));
  }
  for (const key of Object.keys(shape.required)) if (out[key] === undefined) throw new GraphEditError(`"${at(key)}" is missing`, `Its fields: ${known.join(', ')}.`);
  return out;
}

/** The checked operation; graph names are trimmed. */
function readOp(raw: unknown): GraphEditOp {
  if (!isObject(raw)) throw new GraphEditError(`an operation must be an object (got ${quote(raw)})`, 'For example {"op": "add_node", "graph": "main", "node": {"type": "ui/slider"}}.');
  const op = Object.hasOwn(raw, 'op') ? raw.op : undefined;
  const shape = typeof op === 'string' ? getOwn(OPS as Record<string, OpShape>, op) : undefined;
  if (!shape) throw new GraphEditError(op === undefined ? '"op" is missing' : `unknown operation ${quote(op)}`, `The operations: ${GRAPH_EDIT_OPS.join(', ')}.`);
  const fields = readShape(shape, raw, '');
  const graph = Object.hasOwn(raw, 'graph') ? raw.graph : undefined;
  if (graph === undefined || graph === null) throw new GraphEditError('"graph" is missing', 'Every operation names its graph, e.g. "main".');
  return { op, graph: readField('name', graph, 'graph'), ...fields } as GraphEditOp;
}

/** A port name that a link can carry. */
function readPortName(name: string): string {
  if (/[\r\n]/.test(name) || /^#\d+$/.test(name) || name === '__proto__') throw new GraphEditError(`${quote(name)} cannot be the name of a port`, 'A port name is one line, and not "#" with a number: that means the port at that place.');
  return name;
}

// ---------------------------------------------------------------------------
// Applying them
// ---------------------------------------------------------------------------

/** The name `node` gives a port of its graph, for a graph input or output. */
function portOfGraph(node: GraphNode): { side: Side; name: string } | null {
  const { inputs, outputs } = nodeInterface({ description: '', nodes: [node] });
  if (inputs.length) return { side: 'input', name: inputs[0].name };
  return outputs.length ? { side: 'output', name: outputs[0].name } : null;
}

/** Has `b` the same inputs and outputs by name and order as `a`? */
export function samePortNames(a: GraphDoc, b: GraphDoc): boolean {
  const names = (g: GraphDoc) => {
    const { inputs, outputs } = graphInterface(g);
    return [inputs.map((p) => p.name), outputs.map((p) => p.name)];
  };
  return deepEqual(names(a), names(b));
}

/** A port of a `subgraph` node that went with the port of the graph it calls. `port.connection`: the wires it had. */
export interface LostPort {
  node: string;
  side: Side;
  port: Port;
}

/** Whether `node` calls `graph`. */
export const callsGraph = (node: GraphNode, graph: string): boolean => node.type === SUBGRAPH_TYPE && node.graph?.trim() === graph;

/**
 * `doc` after `called`, a graph it calls, turned from `before` into `now`: its `subgraph` nodes have the ports of `now`. A
 * port that only got another name (the same node of `called`; `renamed`: one that has another id now) keeps its wires.
 */
export function followPorts(doc: GraphDoc, called: string, before: GraphDoc, now: GraphDoc, renamed?: { id: string; to: string }): { doc: GraphDoc; lost: LostPort[] } {
  const newNames = before.nodes.flatMap((node) => {
    const was = portOfGraph(node);
    const after = was && findNode(now, node.id === renamed?.id ? renamed.to : node.id);
    const is = after ? portOfGraph(after) : null;
    return was && is && was.side === is.side && was.name !== is.name ? [{ side: was.side, from: was.name, to: is.name }] : [];
  });
  const iface = graphInterface(now);
  const lost: LostPort[] = [];
  let next = doc;
  for (const caller of doc.nodes) {
    if (!callsGraph(caller, called)) continue;
    const { id } = caller;
    for (const { side, from, to } of newNames) {
      const ports = portsOf(findNode(next, id)!, side);
      const index = ports.findIndex((p) => p.name === from);
      if (index >= 0 && !ports.some((p) => p.name === to)) next = renamePort(next, id, side, index, to);
    }
    const synced = syncSubgraphPorts(next, id, iface);
    const d = new Draft(next);
    for (const side of SIDES) {
      const stays = new Set(portsOf(findNode(synced, id)!, side).map((p) => p.name));
      for (const port of portsOf(d.get(id)!, side)) {
        if (stays.has(port.name)) continue;
        const connection = port.connection.flatMap((link) => {
          const peer = d.resolve(link, side);
          return peer ? [d.format(peer.node, opposite(side), peer.index)] : [];
        });
        lost.push({ node: id, side, port: { ...port, connection } });
      }
    }
    next = synced;
  }
  return { doc: next, lost };
}

/** `doc` with what a port that is there again had. `former`: the graph as the batch found it, for the order of the wires. */
function restorePort(doc: GraphDoc, { node, side, port }: LostPort, former: GraphDoc | undefined): GraphDoc {
  const d = new Draft(doc);
  const index = portsOf(d.get(node)!, side).findIndex((p) => p.name === port.name);
  const own = portsOf(d.edit(node)!, side)[index];
  portsOf(d.edit(node)!, side)[index] = { ...port, connection: own.connection };
  for (const link of port.connection) {
    const peer = d.resolve(link, side);
    if (!peer) continue;
    const back = { ...peer, side: opposite(side) };
    d.ensureLink({ node, side, index }, peer);
    d.ensureLink(back, { node, index });
    const was = former && findNode(former, peer.node);
    const order = (was && portsOf(was, back.side)[peer.index]?.connection) ?? [];
    const list = d.port(peer, back.side)!.connection;
    const text = d.format(node, side, index);
    const before = order.includes(text) ? list.findIndex((l) => order.indexOf(l) > order.indexOf(text)) : -1;
    if (before >= 0) list.splice(before, 0, ...list.splice(list.indexOf(text), 1));
  }
  return d.finish();
}

/** The project while the operations run. */
class Edit {
  readonly graphs = new Map<string, GraphDoc>();
  main: string | undefined;
  /** Now → before, for graphs that were renamed. */
  readonly formerNames = new Map<string, string>();
  /** Nodes that wait for a position, by graph. */
  private readonly waiting = new Map<string, Set<string>>();
  /** What callers lost with the ports of the graphs they call, by calling graph. */
  private readonly lost = new Map<string, LostPort[]>();

  constructor(
    private readonly ctx: ProjectContext,
    private readonly unreadable: Readonly<Record<string, string>>,
  ) {
    for (const [name, doc] of Object.entries(ctx.graphs)) this.graphs.set(name, doc);
    this.main = ctx.main;
  }

  context(): ProjectContext {
    const graphs: Record<string, GraphDoc> = {};
    for (const [name, doc] of this.graphs) defineKey(graphs, name, doc);
    return { ...this.ctx, graphs, ...(this.main !== undefined ? { main: this.main } : {}) };
  }

  /** A rewrite of a file that could not be read would drop what is in it. */
  private assertReadable(name: string): void {
    const file = getOwn(this.unreadable as Record<string, string>, name);
    if (file !== undefined) throw new GraphEditError(`fix ${file} first: it cannot be read without errors, and an edit would lose what is in it`, 'See its problems with validate.');
  }

  graph(name: string): GraphDoc {
    this.assertReadable(name);
    const doc = this.graphs.get(name);
    if (!doc) throw new GraphEditError(`there is no graph "${name}"`, `The graphs: ${listed([...this.graphs.keys()].sort(compareStrings), 'none')}. A new one starts with create_graph.`);
    return doc;
  }

  private set(name: string, doc: GraphDoc): void {
    if (this.graphs.get(name) === doc) return;
    this.assertReadable(name);
    this.graphs.set(name, doc);
  }

  private freeName(name: string): void {
    this.assertReadable(name);
    if (!isValidEntityName(name)) throw new GraphEditError(`"${name}" cannot be the name of a graph`, 'Letters, digits, "_", "." and "-", with "/" between folders: "echo", "echo/filter".');
    const problem = nonPortableNameProblem(name);
    if (problem) throw new GraphEditError(`"${name}" cannot be the name of a graph: ${problem}`, 'Choose a different name, e.g. add a word.');
    if (this.graphs.has(name)) throw new GraphEditError(`there is already a graph "${name}"`, 'Read it (graph / get_graph) and use it, or take another name.');
  }

  private node(graph: string, id: string): GraphNode {
    const doc = this.graph(graph);
    const node = findNode(doc, id);
    if (!node) throw new GraphEditError(`"${graph}" has no node "${id}"`, `Its nodes: ${listed(doc.nodes.map((n) => n.id), 'none')}.`);
    return node;
  }

  private portIndex(node: GraphNode, side: Side, port: string): number {
    const at = parseLink(`${node.id}.${port}`);
    return at ? resolvePortIndex(portsOf(node, side), at.port) : -1;
  }

  private noPort(graph: string, node: GraphNode, side: Side, port: string): GraphEditError {
    const names = portsOf(node, side).map((p, i) => (p.name !== '' ? p.name : `#${i}`));
    const other: Side = side === 'input' ? 'output' : 'input';
    const turned = this.portIndex(node, other, port) >= 0 ? ` "${port}" is an ${other}: wires go from an output to an input.` : '';
    return new GraphEditError(`node "${node.id}" in "${graph}" has no ${side} "${port}"`, `Its ${side}s: ${listed(names, 'none')}.${turned}`);
  }

  /** The port that `text` ("node.port") names. */
  private endpoint(graph: string, text: string, side: Side): Endpoint {
    const link = parseLink(text);
    if (!link) throw new GraphEditError(`${quote(text)} is not "node.port"`, `For example "${side === 'output' ? 'osc1.signal' : 'dac1.left'}".`);
    const node = this.node(graph, link.node);
    const index = resolvePortIndex(portsOf(node, side), link.port);
    if (index < 0) throw this.noPort(graph, node, side, text.slice(text.indexOf('.') + 1));
    return { node: node.id, index };
  }

  private wait(graph: string, id: string): void {
    this.waiting.set(graph, (this.waiting.get(graph) ?? new Set()).add(id));
  }

  private stopWaiting(graph: string, id: string): boolean {
    return this.waiting.get(graph)?.delete(id) ?? false;
  }

  /** Give the nodes of `graph` that wait for one a position. */
  private place(graph: string): void {
    const ids = this.waiting.get(graph);
    const doc = this.graphs.get(graph);
    this.waiting.delete(graph);
    if (ids?.size && doc) this.set(graph, moveNodes(doc, placeNodes(doc, ids)));
  }

  placeAll(): void {
    for (const graph of [...this.waiting.keys()]) this.place(graph);
  }

  /** The links of every map, after nodes or graphs got other names. */
  private rewriteMaps(rewrite: (map: GraphDoc) => GraphDoc): void {
    for (const [name, doc] of [...this.graphs]) this.set(name, rewrite(doc));
  }

  /** After an operation on `graph`: when its ports are not what they were, every node that calls it follows (`followPorts`). */
  private syncCallers(graph: string, before: GraphDoc, renamed?: { id: string; to: string }): void {
    const now = this.graphs.get(graph);
    if (!now || now === before || samePortNames(before, now)) return;
    for (const [name, doc] of [...this.graphs]) {
      const { doc: followed, lost } = followPorts(doc, graph, before, now, renamed);
      const away: LostPort[] = [];
      let next = followed;
      for (const port of this.lost.get(name) ?? []) {
        const node = findNode(next, port.node);
        const back = node && callsGraph(node, graph) && portsOf(node, port.side).some((p) => p.name === port.port.name);
        if (back) next = restorePort(next, port, getOwn(this.ctx.graphs, this.formerNames.get(name) ?? name));
        else away.push(port);
      }
      this.set(name, next);
      this.lost.set(name, [...away, ...lost]);
    }
  }

  /** After a node of `graph` got another id, or went (`to` null): what is remembered of lost wires follows. */
  private renameInLost(graph: string, id: string, to: string | null): void {
    const ports = this.lost.get(graph);
    if (!ports) return;
    const link = (text: string) => (parseLink(text)?.node === id ? (to === null ? [] : [relinkNode(text, to)!]) : [text]);
    const kept = ports.filter((p) => p.node !== id || to !== null);
    this.lost.set(graph, kept.map((p) => ({ ...p, node: p.node === id ? to! : p.node, port: { ...p.port, connection: p.port.connection.flatMap(link) } })));
  }

  /** The wires the batch took from callers without naming them, as problems. */
  lostWires(): Diagnostic[] {
    return [...this.lost].flatMap(([graph, ports]) =>
      ports.flatMap(({ node, side, port }): Diagnostic[] => {
        if (port.connection.length === 0 || !this.graphs.has(graph)) return [];
        const end = formatLink(node, [port], 0);
        const wires = port.connection.map((link) => (side === 'input' ? `${link} → ${end}` : `${end} → ${link}`));
        const called = findNode(this.graphs.get(graph)!, node)?.graph ?? node;
        const gone = `${wires.length === 1 ? 'the wire' : 'the wires'} ${wires.join(', ')} in "${graph}" ${wires.length === 1 ? 'is' : 'are'} gone`;
        return [{ id: `edit:wires-removed:${graph}:${node}:${side}:${port.name}`, severity: 'warning', code: 'wires-removed', source: 'server', graph, node, port: { side, index: -1, name: port.name }, message: `"${called}" has no ${side} "${port.name}" any more: ${gone}` }];
      }),
    );
  }

  apply(op: GraphEditOp): void {
    if (op.op === 'create_graph') {
      this.freeName(op.graph);
      this.graphs.set(op.graph, { ...(op.kind ? { kind: op.kind } : {}), description: op.description ?? '', nodes: [] });
      this.formerNames.delete(op.graph);
      return;
    }
    const before = this.graph(op.graph);
    if (op.op === 'rename_graph') return this.renameGraph(op.graph, op.to);
    if (op.op === 'delete_graph') {
      if (op.graph === this.main) throw new GraphEditError(`"${op.graph}" is the main graph and cannot be deleted`, 'It is what the app is compiled from. Change its nodes, or rename it.');
      this.graphs.delete(op.graph);
      this.waiting.delete(op.graph);
      this.lost.delete(op.graph);
      this.formerNames.delete(op.graph);
      return;
    }
    this.set(op.graph, normalizeGraph(before));
    this.applyInGraph(op);
    this.syncCallers(op.graph, before, op.op === 'rename_node' ? op : undefined);
  }

  private renameGraph(from: string, to: string): void {
    if (from === to) return;
    this.freeName(to);
    const waiting = this.waiting.get(from);
    this.waiting.delete(from);
    if (waiting) this.waiting.set(to, waiting);
    this.formerNames.set(to, this.formerNames.get(from) ?? from);
    this.formerNames.delete(from);
    this.graphs.set(to, this.graphs.get(from)!);
    this.graphs.delete(from);
    const lost = this.lost.get(from);
    this.lost.delete(from);
    if (lost) this.lost.set(to, lost);
    this.rewriteMaps((doc) => renameGraphReferences(doc, from, to));
    if (this.main === from) this.main = to;
  }

  private applyInGraph(op: Exclude<GraphEditOp, { op: 'create_graph' | 'rename_graph' | 'delete_graph' }>): void {
    const name = op.graph;
    const doc = this.graph(name);
    switch (op.op) {
      case 'set_graph':
        return this.set(name, { ...doc, description: op.description });
      case 'add_node':
        return this.addNode(name, op.node);
      case 'set_node':
        return this.setNode(name, op.id, op.set);
      case 'set_type':
        return this.setType(name, op.id, op.type);
      case 'rename_node': {
        const node = this.node(name, op.id);
        if (op.to === node.id) return;
        this.assertFreeId(name, op.to);
        this.set(name, renameNode(doc, node.id, op.to));
        if (this.stopWaiting(name, node.id)) this.wait(name, op.to);
        this.renameInLost(name, node.id, op.to);
        return this.rewriteMaps((g) => renameNodeInMapLinks(g, name, node.id, op.to));
      }
      case 'remove_node':
        this.node(name, op.id);
        this.stopWaiting(name, op.id);
        this.renameInLost(name, op.id, null);
        return this.set(name, removeNodes(doc, [op.id]));
      case 'set_port':
        return this.setPort(name, op);
      case 'remove_port': {
        const node = this.node(name, op.id);
        const index = this.portIndex(node, op.side, op.port);
        if (index < 0) throw this.noPort(name, node, op.side, op.port);
        this.assertOwnPorts(name, node, op.side);
        return this.set(name, removePort(doc, node.id, op.side, index));
      }
      case 'connect':
        return this.set(name, connect(doc, this.endpoint(name, op.from, 'output'), this.endpoint(name, op.to, 'input')));
      case 'disconnect': {
        const from = this.endpoint(name, op.from, 'output');
        const to = this.endpoint(name, op.to, 'input');
        const wires = this.wiresInto(doc, to);
        if (!wires.some((w) => sameEndpoint(w, from))) throw new GraphEditError(`"${op.from}" is not wired to "${op.to}" in "${name}"`, this.wiresHint(doc, op.to, wires));
        return this.set(name, disconnect(doc, from, to));
      }
      case 'order':
        return this.order(name, op.to, op.from);
      case 'extract':
        return this.extract(name, op.nodes, op.to);
      case 'tidy': {
        this.place(name);
        const placed = this.graph(name);
        return this.set(name, moveNodes(placed, tidyLayout(placed, modelSizes(placed))));
      }
    }
  }

  private assertFreeId(graph: string, id: string): void {
    if (!isValidNodeId(id)) throw new GraphEditError(`"${id}" cannot be the id of a node`, 'Letters, digits, "_" and "-", starting with a letter or "_".');
    if (findNode(this.graph(graph), id)) throw new GraphEditError(`"${graph}" already has a node "${id}"`, 'Change that node with set_node, or take another id.');
  }

  private assertType(graph: string, type: string): void {
    const doc = this.graph(graph);
    if (!typeFits(doc, type)) throw new GraphEditError(`"${graph}" is a map and cannot hold a "${type}" node`, `A map holds ${MAP_TYPES.join(', ')}. What the app is made of goes into another graph.`);
    if (isBuiltInType(doc, type) || getOwn(this.ctx.nodeTypes, type)) return;
    const hint = type === IDEA_TYPE ? 'Ideas belong in a map: create_graph with "kind": "map".' : `The types: ${listed(Object.keys(this.ctx.nodeTypes).sort(compareStrings), 'none')}. For anything else use "freeform" with its "function".`;
    throw new GraphEditError(`there is no node type "${type}"`, hint);
  }

  /** Whether the fields of `patch` belong on a node of `type` in `graph`. */
  private assertFields(graph: string, type: string, patch: NodePatch): void {
    const doc = this.graph(graph);
    const given = (key: keyof NodePatch) => patch[key] !== undefined && patch[key] !== null;
    if (given('graph') && type !== SUBGRAPH_TYPE) throw new GraphEditError(`"graph" is for a node of type "subgraph", not "${type}"`);
    if (type !== FREEFORM_TYPE) {
      const field = FREEFORM_FIELDS.find(given);
      if (field) throw new GraphEditError(`"${field}" is for a node of type "freeform", not "${type}"`, 'What this node should do goes into its "action".');
    }
    if (!isMapNode(doc, { type })) {
      const field = (['status', 'became'] as const).find(given);
      if (field) throw new GraphEditError(`"${field}" is for an "idea" in a map`, `"${graph}" ${isMap(doc) ? `is a map, but this is a "${type}" node` : 'is not a map'}.`);
    }
  }

  /** The graph a subgraph node of `graph` calls. */
  private called(name: string): GraphDoc {
    const target = this.graphs.get(name);
    if (!target) throw new GraphEditError(`there is no graph "${name}" to call`, `The graphs: ${listed([...this.graphs.keys()].sort(compareStrings), 'none')}. Create it first, in an operation before this one.`);
    return target;
  }

  private addNode(graph: string, spec: NewNode): void {
    const { id, type, position, inputs = [], outputs = [], ...patch } = spec;
    this.assertType(graph, type);
    this.assertFields(graph, type, patch);
    if (id !== undefined) this.assertFreeId(graph, id);
    const doc = this.graph(graph);
    if (type === SUBGRAPH_TYPE && patch.graph === undefined) throw new GraphEditError('"node.graph" is missing: a subgraph node calls a graph', `The graphs: ${listed([...this.graphs.keys()].sort(compareStrings), 'none')}.`);
    let node = createNode(type, nodeTypeIn(doc, type, this.ctx.nodeTypes), {
      id,
      existingIds: doc.nodes.map((n) => n.id),
      ...(patch.graph !== undefined ? { graph: patch.graph, graphInterface: graphInterface(this.called(patch.graph)) } : {}),
    });
    for (const [side, ports] of [['input', inputs], ['output', outputs]] as const) for (const port of ports) node = this.withPort(graph, node, side, port, ports.length);
    this.set(graph, updateNode(addNode(doc, node), node.id, fieldsOf(patch)));
    if (position) this.set(graph, moveNodes(this.graph(graph), { [node.id]: position }));
    else this.wait(graph, node.id);
  }

  /** `node`, not yet in a graph, with a port its creator listed: another one, or a description for one it has. */
  private withPort(graph: string, node: GraphNode, side: Side, spec: PortSpec, count: number): GraphNode {
    const alone: GraphDoc = { description: '', nodes: [node] };
    if (node.type === GRAPH_INPUT_TYPE || node.type === GRAPH_OUTPUT_TYPE) {
      const own: Side = node.type === GRAPH_INPUT_TYPE ? 'output' : 'input';
      if (side !== own || count !== 1) throw new GraphEditError(`a "${node.type}" node has exactly one port, an ${own}`, `Name it with "${own}s": [{"name": "signal"}].`);
      return editPort(alone, node.id, side, 0, spec).nodes[0];
    }
    const index = portsOf(node, side).findIndex((p) => p.name === spec.name);
    if (index >= 0) return editPort(alone, node.id, side, index, { description: spec.description }).nodes[0];
    this.assertOwnPorts(graph, node, side);
    return addDescribedPort(alone, node.id, side, spec).nodes[0];
  }

  /** Whether ports can be added to and removed from `node` itself. */
  private assertOwnPorts(graph: string, node: GraphNode, side: Side): void {
    if (node.type === SUBGRAPH_TYPE) {
      const io = side === 'input' ? GRAPH_INPUT_TYPE : GRAPH_OUTPUT_TYPE;
      throw new GraphEditError(`the ${side}s of "${node.id}" are those of the graph it calls`, `Add or remove a "${io}" node in "${node.graph ?? ''}": every node that calls it follows.`);
    }
    if (node.type === GRAPH_INPUT_TYPE || node.type === GRAPH_OUTPUT_TYPE) throw new GraphEditError(`a "${node.type}" node has exactly one port`, 'Rename it with set_port, or add another such node.');
    if (node.type === COMMENT_TYPE) throw new GraphEditError('a comment has no ports');
    if (isMapNode(this.graph(graph), node)) throw new GraphEditError('an idea has the input "from" and the output "to", and no others');
  }

  private setNode(graph: string, id: string, set: NodePatch): void {
    const node = this.node(graph, id);
    this.assertFields(graph, node.type, set);
    if (node.type === SUBGRAPH_TYPE && set.graph === null) throw new GraphEditError(`"set.graph" cannot be removed: "${id}" is a subgraph node`, 'Remove the node with remove_node, or let it call another graph.');
    const { position, ...patch } = set;
    let next = updateNode(this.graph(graph), id, fieldsOf(patch));
    if (typeof patch.graph === 'string' && patch.graph !== node.graph) next = syncSubgraphPorts(next, id, graphInterface(this.called(patch.graph)));
    if (position) {
      next = moveNodes(next, { [id]: position });
      this.stopWaiting(graph, id);
    }
    this.set(graph, next);
    if (position === null) this.wait(graph, id);
  }

  private setType(graph: string, id: string, type: string): void {
    const node = this.node(graph, id);
    if (node.type === type) return;
    this.assertType(graph, type);
    const doc = this.graph(graph);
    for (const t of [node.type, type]) {
      if (t !== FREEFORM_TYPE && isBuiltInType(doc, t)) throw new GraphEditError(`"${id}" is a "${node.type}" node and cannot become a "${type}" node`, 'Add a new node and remove this one.');
    }
    const made = createNode(type, nodeTypeIn(doc, type, this.ctx.nodeTypes), { id });
    const d = new Draft(doc);
    for (const side of ['input', 'output'] as const) {
      const ports = portsOf(node, side);
      const used = new Set<number>();
      const next: { port: Port; from: number | null }[] = portsOf(made, side).map((port) => {
        const from = ports.findIndex((p, i) => !used.has(i) && p.name === port.name);
        if (from < 0) return { port, from: null };
        used.add(from);
        return { port: ports[from], from };
      });
      ports.forEach((port, i) => {
        if (!used.has(i) && port.connection.length > 0) next.push({ port, from: i });
      });
      d.restructurePorts(id, side, next);
    }
    const patch: Partial<GraphNode> = { type };
    for (const field of FREEFORM_FIELDS) {
      if (type === FREEFORM_TYPE) patch[field] = node[field] ?? '';
      else if (!node[field]?.trim()) patch[field] = undefined;
    }
    this.set(graph, updateNode(d.finish(), id, patch));
  }

  private setPort(graph: string, op: Extract<GraphEditOp, { op: 'set_port' }>): void {
    const node = this.node(graph, op.id);
    const index = this.portIndex(node, op.side, op.port);
    const name = op.name === undefined ? undefined : readPortName(op.name);
    const doc = this.graph(graph);
    if (index < 0) {
      // a new name for a port that is not there is a mistake, not a new port
      if (node.type === GRAPH_INPUT_TYPE || node.type === GRAPH_OUTPUT_TYPE || (name !== undefined && name !== op.port)) throw this.noPort(graph, node, op.side, op.port);
      this.assertOwnPorts(graph, node, op.side);
      return this.set(graph, addDescribedPort(doc, node.id, op.side, { name: readPortName(op.port), description: op.description }));
    }
    if (name !== undefined && name !== portsOf(node, op.side)[index].name) {
      if (node.type === SUBGRAPH_TYPE || isMapNode(doc, node)) this.assertOwnPorts(graph, node, op.side);
      if (portsOf(node, op.side).some((p) => p.name === name)) throw new GraphEditError(`node "${node.id}" already has an ${op.side} "${name}"`);
    }
    this.set(graph, editPort(doc, node.id, op.side, index, { name, description: op.description }));
  }

  /** The outputs wired to input `to`, in the order of its list. */
  private wiresInto(doc: GraphDoc, to: Endpoint): Endpoint[] {
    const d = new Draft(doc);
    return d.port(to, 'input')!.connection.flatMap((link) => d.resolve(link, 'input') ?? []);
  }

  private wiresHint(doc: GraphDoc, to: string, wires: readonly Endpoint[]): string {
    const names = wires.map((w) => formatLink(w.node, findNode(doc, w.node)!.outputs, w.index));
    return `Wired to "${to}": ${listed(names, 'nothing')}.`;
  }

  private order(graph: string, to: string, from: readonly string[]): void {
    const doc = this.graph(graph);
    const input = this.endpoint(graph, to, 'input');
    const wires = this.wiresInto(doc, input);
    const wanted = from.map((text) => this.endpoint(graph, text, 'output'));
    const each = wires.length === wanted.length && wires.every((w) => wanted.some((e) => sameEndpoint(w, e)));
    if (!each) throw new GraphEditError(`"from" must list every wire of "${to}" once`, this.wiresHint(doc, to, wires));
    const d = new Draft(doc);
    const port = portsOf(d.edit(input.node)!, 'input')[input.index];
    const dangling = port.connection.filter((link) => d.resolve(link, 'input') === null);
    port.connection = [...wanted.map((e) => d.format(e.node, 'output', e.index)), ...dangling];
    this.set(graph, d.finish());
  }

  private extract(graph: string, ids: readonly string[], to: string): void {
    if (ids.length === 0) throw new GraphEditError('"nodes" is empty', 'List the ids of the nodes that move into the new graph.');
    const nodes = [...new Set(ids)].map((id) => this.node(graph, id));
    const stays = nodes.find((n) => [GRAPH_INPUT_TYPE, GRAPH_OUTPUT_TYPE, OUTPUT_TYPE].includes(n.type));
    if (stays) throw new GraphEditError(`"${stays.id}" is a "${stays.type}" node and stays in "${graph}"`, 'Leave it out: its wires go through the new subgraph.');
    this.freeName(to);
    const moved = nodes.map((n) => n.id);
    const homeless = moved.filter((id) => this.stopWaiting(graph, id));
    const { parent, child, subgraphNodeId } = extractSubgraph(this.graph(graph), moved, to);
    this.set(graph, parent);
    this.graphs.set(to, child);
    this.formerNames.delete(to);
    if (homeless.length === moved.length) {
      this.wait(graph, subgraphNodeId);
      for (const n of child.nodes) this.wait(to, n.id);
    } else for (const id of homeless) this.wait(to, id);
    this.rewriteMaps((g) => moveNodesInMapLinks(g, graph, moved, to));
  }
}

/** The fields as the graph ops take them: null removes one, and an empty list of links is none. */
function fieldsOf(patch: Omit<NodePatch, 'position'>): Partial<GraphNode> {
  const out: Raw = {};
  for (const [key, value] of Object.entries(patch)) {
    const none = value === null || (key === 'became' && (value as string[]).length === 0) || (key === 'label' && value === '');
    out[key] = none ? (key === 'action' ? '' : undefined) : value;
  }
  return out as Partial<GraphNode>;
}

// ---------------------------------------------------------------------------
// The result
// ---------------------------------------------------------------------------

/** What differs between two versions of a graph (undefined: there is none), or null. */
export function graphChangeOf(graph: string, before: GraphDoc | undefined, after: GraphDoc | undefined): GraphEditChange | null {
  if (before && after && deepEqual(before, after)) return null;
  const ids = (doc: GraphDoc | undefined) => [...new Set((doc?.nodes ?? []).map((n) => n.id))];
  const was = new Set(ids(before));
  const is = new Set(ids(after));
  return {
    graph,
    event: !before ? 'add' : !after ? 'unlink' : 'change',
    added: [...is].filter((id) => !was.has(id)),
    changed: [...is].filter((id) => was.has(id) && !deepEqual(findNode(before!, id), findNode(after!, id))),
    removed: [...was].filter((id) => !is.has(id)),
  };
}

const EVENT_ORDER = ['change', 'add', 'unlink'];

/** Where a problem is and what it is, under the graph names of before. */
function problemKey(d: Diagnostic, former: ReadonlyMap<string, string>): string {
  const graph = d.graph === undefined ? undefined : (former.get(d.graph) ?? d.graph);
  return JSON.stringify([d.code, graph, d.nodeType, d.node, d.port?.side, d.port?.index, d.attachment, d.graph === undefined ? d.file : undefined]);
}

/** The errors among `diagnostics`, each as what it is and where: equal errors alike, whatever their text. */
export function errorKeys(diagnostics: readonly Diagnostic[]): string[] {
  return diagnostics.filter((d) => d.severity === 'error').map((d) => problemKey(d, new Map()));
}

function assertNotBroken(before: readonly Diagnostic[], after: readonly Diagnostic[], isNew: (d: Diagnostic) => boolean): void {
  const count = (list: readonly Diagnostic[]) => {
    const counts = new Map<string, number>();
    for (const d of list) if (d.severity === 'error') counts.set(d.code, (counts.get(d.code) ?? 0) + 1);
    return counts;
  };
  const was = count(before);
  const more = [...count(after)].filter(([code, n]) => n > (was.get(code) ?? 0)).map(([code]) => code);
  if (more.length === 0) return;
  const risen = after.filter((d) => d.severity === 'error' && more.includes(d.code));
  const fresh = risen.filter(isNew);
  const shown = (fresh.length ? fresh : risen).map((d) => `${d.graph !== undefined ? `${d.graph}: ` : ''}${d.message}`);
  const rest = shown.length > HINT_ERRORS ? ` (+${shown.length - HINT_ERRORS} more)` : '';
  throw new GraphEditError('the edit would break the project', `${shown.slice(0, HINT_ERRORS).join('; ')}${rest}`);
}

/**
 * Apply `ops` to the project. `unreadable`: graphs whose file cannot be read without errors, with that file; an edit that
 * would rewrite one is refused.
 */
export function applyGraphEdit(ctx: ProjectContext, ops: unknown, unreadable: Readonly<Record<string, string>> = {}): GraphEditResult {
  if (!Array.isArray(ops)) throw new GraphEditError('"ops" must be a list of operations', 'For example {"ops": [{"op": "add_node", "graph": "main", "node": {"type": "ui/slider"}}]}.');
  if (ops.length === 0) throw new GraphEditError('"ops" is empty', `The operations: ${GRAPH_EDIT_OPS.join(', ')}.`);
  if (ops.length > MAX_GRAPH_EDIT_OPS) throw new GraphEditError(`${ops.length} operations are too many for one batch (at most ${MAX_GRAPH_EDIT_OPS})`, 'Send a batch per part.');
  const edit = new Edit(ctx, unreadable);
  ops.forEach((raw: unknown, i) => {
    try {
      edit.apply(readOp(raw));
    } catch (err) {
      if (!(err instanceof GraphEditError)) throw err;
      const op = isObject(raw) && typeof raw.op === 'string' && getOwn(OPS as Record<string, OpShape>, raw.op) ? ` (${raw.op})` : '';
      throw new GraphEditError(`op ${i + 1}${op}: ${err.message}`, err.hint);
    }
  });
  edit.placeAll();

  const after = edit.context();
  const changes: GraphEditChange[] = [];
  const graphs: Record<string, GraphDoc> = {};
  for (const [name, doc] of Object.entries(after.graphs)) {
    const was = getOwn(ctx.graphs, name);
    const change = graphChangeOf(name, was, doc);
    if (change) changes.push(change);
    defineKey(graphs, name, change ? doc : was!);
  }
  for (const [name, doc] of Object.entries(ctx.graphs)) if (!Object.hasOwn(graphs, name)) changes.push(graphChangeOf(name, doc, undefined)!);
  changes.sort((a, b) => EVENT_ORDER.indexOf(a.event) - EVENT_ORDER.indexOf(b.event) || compareStrings(a.graph, b.graph));

  const was = validateProject(ctx);
  const now = validateProject({ ...after, graphs });
  const known = new Set(was.map((d) => problemKey(d, new Map())));
  const isNew = (d: Diagnostic) => !known.has(problemKey(d, edit.formerNames));
  assertNotBroken(was, now, isNew);
  return {
    graphs,
    ...(after.main !== undefined ? { main: after.main } : {}),
    changes,
    diagnostics: [...now.filter((d) => d.graph !== undefined && isNew(d)), ...edit.lostWires()],
    formerErrors: errorKeys(was),
  };
}
