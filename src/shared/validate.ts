/**
 * Validation → Diagnostic[] (source "validator"). Diagnostic ids are deterministic:
 * `validator:<code>:<graph|nodeType>:<node>:<side><index>` (missing parts empty) so the UI can diff lists.
 * When several diagnostics share an id (e.g. two dangling links on one port) the later ones get `:2`, `:3` ….
 *
 * Graph checks (code → severity):
 *  - duplicate-node-id (error), invalid-node-id (error), missing-type (error: node has empty type)
 *  - unknown-type (error: nodes/<type> not found; special types are always known if present in nodeTypes OR in SPECIAL_TYPES)
 *  - malformed-link (error), dangling-link (error: node or port not found),
 *    wrong-direction (error: an input links to an input, or output to output)
 *  - asymmetric-link (warning: link present on one side only)
 *  - duplicate-port-name (error: two ports on the same side share a non-empty name)
 *  - subgraph-missing-graph (error), subgraph-unknown-graph (error), subgraph-recursion (error: cycle through subgraphs),
 *    subgraph-port-mismatch (warning: node ports differ from the target graph's interface)
 *  - graph-port-unnamed (warning: graph-input/graph-output without a usable port name),
 *    graph-port-duplicate (error: two graph-inputs (or outputs) with the same name)
 *  - freeform-empty (warning: freeform node without function)
 *  - empty-action (info: non-special, non-comment node with empty action)
 *  - no-output (warning: the MAIN graph has no `output` node), multiple-outputs (warning: >1 output node in one graph)
 *  - output-in-subgraph (warning: an `output` node inside a graph that is used as a subgraph)
 *  - unconnected-output-node (warning: output node with no incoming wires)
 *  - invalid-name (error: the graph name itself is not a valid entity name)
 *  - *(maps, spec §3.2)* map-mix (error: a node in a map that is not an idea, a subgraph, a comment, a graph input or a
 *    graph output — reported instead of unknown-type —; a call from a map to a graph that is not one, or the other way
 *    round; a map as the main graph),
 *    map-link-missing (info: a `became` entry names a graph or node that does not exist),
 *    map-invalid-field (warning: a `status` or `became` in a map that cannot be read; the file keeps it).
 *    In a map `idea` is always known. In any other graph it is an ordinary type name, with or without nodes/idea.yaml
 *  - attachments (M3, spec §12), located with `node`, `attachment` (the attachment's name), `file` (its file) and the
 *    id suffix `attachment<index>`; names and files are JSON-quoted in messages (hand-editable text):
 *    invalid-attachment-path (error: `file` is not a content-addressed path directly in assets/ — see isAssetPath;
 *      security relevant: such a file is never opened, and the resolver leaves the attachment out),
 *    duplicate-attachment-name (error: two attachments of a node share a name — by nameKey: trimmed, NFC, ignoring
 *      case, like the runtime's ctx.attachment; on each repeat),
 *    missing-attachment (error: ctx.assets is given and does not contain the file),
 *    attachment-role-mismatch (warning: an EMBED on a comment / graph-input / graph-output / subgraph node or an idea of a map, which is never
 *      compiled into the app; or an embed whose MIME type — the attachment's, else the asset's — the node type's
 *      non-empty `attachments.accepts` does not match. References never warn; neither do embeds on node types without
 *      an accepts list, on freeform or unknown types, or with an unknown MIME type — none, application/octet-stream,
 *      or not type/subtype)
 * Node type checks: node-type-no-function (warning), node-type-duplicate-port (error), invalid-name (error).
 * Project checks: missing-main (error: `.hlg` main graph does not exist; id `validator:missing-main:<main>::`),
 *  unused-asset (info: a file in ctx.assets that no graph references; only when ctx.assets is given;
 *  `file` set, id `validator:unused-asset:<file>::`).
 */
import { nameKey, oneLine } from './attachmentRules';
import { acceptsMime, isAssetPath, unusedAssets } from './attachments';
import { parseLink, resolvePortIndex, type PortSelector } from './links';
import { isValidEntityName, isValidNodeId } from './names';
import { graphInterface, nodeInterface } from './graphQuery';
import { IDEA_DEF, IDEA_TYPE, MAP_NODE_KEYS, callFits, extraEntry, isBuiltInType, isMap, isMapNode, nodeTypeIn, parseMapLink, typeFits } from './maps';
import { CallGraph } from './subgraphs';
import {
  COMMENT_TYPE,
  FREEFORM_TYPE,
  GRAPH_INPUT_TYPE,
  GRAPH_OUTPUT_TYPE,
  OUTPUT_TYPE,
  SUBGRAPH_TYPE,
  type Diagnostic,
  type GraphDoc,
  type GraphInterface,
  type GraphNode,
  type NodeTypeDef,
  type Port,
  type PortSpec,
  type ProjectContext,
  type Severity,
  type Side,
} from './types';
import { compareStrings, getOwn } from './util';

interface Location {
  graph?: string;
  nodeType?: string;
  node?: string;
  port?: { side: Side; index: number; name?: string };
  /** Index of the node's attachment (id suffix `attachment<index>`). */
  attachment?: number;
  /** The attachment's name (Diagnostic.attachment). */
  attachmentName?: string;
  file?: string;
}

/** Builds validator diagnostics with deterministic ids (collisions get `:2`, `:3`, …). */
class Collector {
  readonly list: Diagnostic[] = [];

  add(code: string, severity: Severity, message: string, loc: Location): void {
    const where = loc.graph ?? loc.nodeType ?? '';
    const port = loc.port ? `${loc.port.side}${loc.port.index}` : loc.attachment !== undefined ? `attachment${loc.attachment}` : '';
    const d: Diagnostic = { id: `validator:${code}:${where}:${loc.node ?? ''}:${port}`, severity, code, message, source: 'validator' };
    if (loc.graph !== undefined) d.graph = loc.graph;
    if (loc.nodeType !== undefined) d.nodeType = loc.nodeType;
    if (loc.node !== undefined) d.node = loc.node;
    if (loc.port) d.port = loc.port;
    if (loc.attachmentName !== undefined) d.attachment = loc.attachmentName;
    if (loc.file !== undefined) d.file = loc.file;
    this.list.push(d);
  }
}

/** Give repeated ids a `:2`, `:3` … suffix (in list order). */
function uniquifyIds(list: Diagnostic[]): Diagnostic[] {
  const seen = new Set<string>();
  return list.map((d) => {
    if (!seen.has(d.id)) {
      seen.add(d.id);
      return d;
    }
    let n = 2;
    while (seen.has(`${d.id}:${n}`)) n++;
    const id = `${d.id}:${n}`;
    seen.add(id);
    return { ...d, id };
  });
}

const SEVERITY_RANK: Record<Severity, number> = { error: 0, warning: 1, info: 2 };

function sortDiagnostics(list: Diagnostic[]): Diagnostic[] {
  return [...list].sort(
    (a, b) =>
      SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
      compareStrings(a.graph ?? a.nodeType ?? '', b.graph ?? b.nodeType ?? '') ||
      compareStrings(a.node ?? '', b.node ?? ''),
  );
}

function portLoc(side: Side, index: number, port: { name: string } | undefined): Location['port'] {
  return port && port.name !== '' ? { side, index, name: port.name } : { side, index };
}

function sideWord(side: Side): string {
  return side === 'input' ? 'input' : 'output';
}

function portLabel(side: Side, index: number, port: Port): string {
  return port.name !== '' ? `${sideWord(side)} "${port.name}"` : `${sideWord(side)} #${index}`;
}

type Resolution =
  | { kind: 'ok'; node: string; index: number }
  | { kind: 'malformed' }
  | { kind: 'no-node'; node: string }
  | { kind: 'no-port'; node: string }
  | { kind: 'wrong-direction'; node: string };

/** Fast link resolution for one graph (per-node name → index maps, first node per id). */
class LinkIndex {
  private readonly byId = new Map<string, GraphNode>();
  private readonly nameMaps = new Map<Port[], Map<string, number>>();
  private readonly resolved = new Map<Port, Set<string>>();

  constructor(graph: GraphDoc) {
    for (const n of graph.nodes) if (!this.byId.has(n.id)) this.byId.set(n.id, n);
  }

  private index(ports: Port[], selector: PortSelector): number {
    if (selector.kind === 'name') {
      let names = this.nameMaps.get(ports);
      if (!names) {
        names = new Map();
        ports.forEach((p, i) => {
          if (p.name !== '' && !names!.has(p.name)) names!.set(p.name, i);
        });
        this.nameMaps.set(ports, names);
      }
      const hit = names.get(selector.name);
      if (hit !== undefined) return hit;
    }
    return resolvePortIndex(ports, selector);
  }

  /** Resolve a link held by a port on `side`. */
  resolve(link: string, side: Side): Resolution {
    const parsed = parseLink(link);
    if (!parsed) return { kind: 'malformed' };
    const peer = this.byId.get(parsed.node);
    if (!peer) return { kind: 'no-node', node: parsed.node };
    const [wanted, other] = side === 'input' ? [peer.outputs, peer.inputs] : [peer.inputs, peer.outputs];
    const index = this.index(wanted, parsed.port);
    if (index >= 0) return { kind: 'ok', node: parsed.node, index };
    return this.index(other, parsed.port) >= 0 ? { kind: 'wrong-direction', node: parsed.node } : { kind: 'no-port', node: parsed.node };
  }

  /** Keys `node\0index` of every resolvable link of a port. */
  private peers(port: Port, side: Side): Set<string> {
    let set = this.resolved.get(port);
    if (!set) {
      set = new Set();
      for (const l of port.connection) {
        const r = this.resolve(l, side);
        if (r.kind === 'ok') set.add(`${r.node}\u0000${r.index}`);
      }
      this.resolved.set(port, set);
    }
    return set;
  }

  /** True when peer port (node, index on `peerSide`) links back to (holder, holderIndex). */
  linksBack(peerNode: string, peerSide: Side, peerIndex: number, holder: string, holderIndex: number): boolean {
    const n = this.byId.get(peerNode)!;
    const port = (peerSide === 'input' ? n.inputs : n.outputs)[peerIndex];
    return this.peers(port, peerSide).has(`${holder}\u0000${holderIndex}`);
  }

  /** True when any wire (from either side) ends at input `index` of `node`. */
  hasIncoming(graph: GraphDoc, node: GraphNode): boolean {
    if (node.inputs.some((p) => this.peers(p, 'input').size > 0)) return true;
    for (const other of graph.nodes) {
      for (const p of other.outputs) {
        for (const key of this.peers(p, 'output')) if (key.startsWith(`${node.id}\u0000`)) return true;
      }
    }
    return false;
  }
}

/** Shared, lazily computed project facts for one validation run. */
class Analysis {
  readonly calls: CallGraph;
  private readonly interfaces = new Map<string, GraphInterface>();
  private used?: Set<string>;

  /** `override` is an unsaved in-memory version of one graph that replaces the ctx copy. */
  constructor(
    readonly ctx: ProjectContext,
    private readonly override?: { name: string; graph: GraphDoc },
  ) {
    this.calls = new CallGraph(ctx, override);
  }

  graph(name: string): GraphDoc | undefined {
    return this.override && this.override.name === name ? this.override.graph : getOwn(this.ctx.graphs, name);
  }

  iface(name: string): GraphInterface | undefined {
    if (!this.interfaces.has(name)) {
      const g = this.graph(name);
      if (!g) return undefined;
      this.interfaces.set(name, graphInterface(g));
    }
    return this.interfaces.get(name);
  }

  isUsedAsSubgraph(name: string): boolean {
    this.used ??= this.calls.usedAsSubgraph();
    return this.used.has(name);
  }
}

function checkLinks(c: Collector, graph: GraphDoc, name: string, links: LinkIndex): void {
  for (const node of graph.nodes) {
    for (const side of ['input', 'output'] as Side[]) {
      const ports = side === 'input' ? node.inputs : node.outputs;
      ports.forEach((port, index) => {
        const loc: Location = { graph: name, node: node.id, port: portLoc(side, index, port) };
        const where = `${portLabel(side, index, port)} of "${node.id}"`;
        for (const link of port.connection) {
          const r = links.resolve(link, side);
          if (r.kind === 'malformed') {
            c.add('malformed-link', 'error', `Malformed link "${link}" on ${where} — expected "node.port" or "node.#index"`, loc);
          } else if (r.kind === 'no-node') {
            c.add('dangling-link', 'error', `Link "${link}" on ${where} points to a missing node "${r.node}"`, loc);
          } else if (r.kind === 'no-port') {
            c.add('dangling-link', 'error', `Link "${link}" on ${where}: node "${r.node}" has no such ${side === 'input' ? 'output' : 'input'}`, loc);
          } else if (r.kind === 'wrong-direction') {
            c.add('wrong-direction', 'error', `Link "${link}" on ${where} connects two ${side}s — wires go from an output to an input`, loc);
          } else if (!links.linksBack(r.node, side === 'input' ? 'output' : 'input', r.index, node.id, index)) {
            c.add('asymmetric-link', 'warning', `Link "${link}" on ${where} is listed on one side only (the other end does not link back)`, loc);
          }
        }
      });
    }
  }
}

function checkDuplicatePorts(c: Collector, ports: { name: string }[], side: Side, loc: Location, code: string, owner: string): void {
  const seen = new Set<string>();
  ports.forEach((p, index) => {
    if (p.name === '') return;
    if (seen.has(p.name)) {
      c.add(code, 'error', `${owner} has two ${side}s named "${p.name}"`, { ...loc, port: { side, index, name: p.name } });
    }
    seen.add(p.name);
  });
}

function sameNames(ports: Port[], specs: PortSpec[]): boolean {
  return ports.length === specs.length && ports.every((p, i) => p.name === specs[i].name);
}

function checkSubgraphNode(c: Collector, node: GraphNode, graph: GraphDoc, name: string, a: Analysis): void {
  const loc: Location = { graph: name, node: node.id };
  const target = typeof node.graph === 'string' ? node.graph.trim() : '';
  if (target === '') {
    c.add('subgraph-missing-graph', 'error', `Subgraph node "${node.id}" does not say which graph it calls`, loc);
    return;
  }
  const iface = a.iface(target);
  if (!iface) {
    c.add('subgraph-unknown-graph', 'error', `Subgraph node "${node.id}" calls unknown graph "${target}"`, loc);
    return;
  }
  if (target === name || a.calls.reachable(target).has(name)) {
    const how = target === name ? 'calls its own graph' : `calls "${target}", which calls "${name}" again`;
    c.add('subgraph-recursion', 'error', `Subgraph node "${node.id}" ${how} — recursive subgraphs are not allowed`, loc);
  }
  if (!callFits(graph, a.graph(target))) {
    const [here, there] = isMap(graph) ? ['a map', 'is not a map'] : ['not a map', 'is a map'];
    c.add('map-mix', 'error', `Subgraph node "${node.id}" calls "${target}", which ${there}, but "${name}" is ${here} — maps call maps only`, loc);
    return;
  }
  if (!sameNames(node.inputs, iface.inputs) || !sameNames(node.outputs, iface.outputs)) {
    const list = (xs: { name: string }[]) => xs.map((x) => x.name || '·').join(', ') || '—';
    c.add(
      'subgraph-port-mismatch',
      'warning',
      `Ports of subgraph node "${node.id}" (in: ${list(node.inputs)}; out: ${list(node.outputs)}) differ from graph "${target}" (in: ${list(iface.inputs)}; out: ${list(iface.outputs)})`,
      loc,
    );
  }
}

function checkInterfaceNodes(c: Collector, graph: GraphDoc, name: string): void {
  const fixed = (ports: PortSpec[] | undefined) => new Set(isMap(graph) ? ports!.map((p) => p.name) : []);
  const reserved: Record<string, Set<string>> = { [GRAPH_INPUT_TYPE]: fixed(IDEA_DEF.inputs), [GRAPH_OUTPUT_TYPE]: fixed(IDEA_DEF.outputs) };
  const seen: Record<string, Set<string>> = { [GRAPH_INPUT_TYPE]: new Set(), [GRAPH_OUTPUT_TYPE]: new Set() };
  const iface = nodeInterface(graph);
  let inputIndex = 0;
  let outputIndex = 0;
  for (const node of graph.nodes) {
    if (node.type !== GRAPH_INPUT_TYPE && node.type !== GRAPH_OUTPUT_TYPE) continue;
    const isInput = node.type === GRAPH_INPUT_TYPE;
    const port = isInput ? node.outputs[0] : node.inputs[0];
    const ifaceName = isInput ? iface.inputs[inputIndex++].name : iface.outputs[outputIndex++].name;
    const loc: Location = { graph: name, node: node.id };
    if (!port || port.name.trim() === '') {
      c.add('graph-port-unnamed', 'warning', `${node.type} "${node.id}" has no port name; the graph ${isInput ? 'input' : 'output'} is called "${ifaceName}"`, loc);
    }
    if (reserved[node.type].has(ifaceName)) {
      c.add('graph-port-duplicate', 'error', `Every map has the ${isInput ? 'input' : 'output'} "${ifaceName}" already — give ${node.type} "${node.id}" another port name`, loc);
    } else if (seen[node.type].has(ifaceName)) {
      c.add('graph-port-duplicate', 'error', `Two graph ${isInput ? 'inputs' : 'outputs'} are named "${ifaceName}"`, loc);
    }
    seen[node.type].add(ifaceName);
  }
}

/** Node types that are not compiled into modules of the app: an embed on them is never shipped. */
const NOT_COMPILED: readonly string[] = [COMMENT_TYPE, GRAPH_INPUT_TYPE, GRAPH_OUTPUT_TYPE, SUBGRAPH_TYPE];

/** A MIME type the mismatch check can judge: `type/subtype` (parameters dropped, lower case), not the generic octet-stream; else "". */
function knownMime(mime: unknown): string {
  if (typeof mime !== 'string') return '';
  const m = mime.split(';')[0].trim().toLowerCase();
  return /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+*-]+$/.test(m) && m !== 'application/octet-stream' ? m : '';
}

/** *(maps)* The fields of a node in a map: what could not be read, and links that lead nowhere. */
function checkMapNode(c: Collector, node: GraphNode, name: string, a: Analysis): void {
  const loc: Location = { graph: name, node: node.id };
  for (const key of MAP_NODE_KEYS) {
    if (node[key] !== undefined) continue;
    const value = extraEntry(node.extra, key)?.value ?? '';
    if (value === '' || (Array.isArray(value) && value.length === 0)) continue;
    const wanted = key === 'status' ? '"idea", "question" or "decision"' : 'a list of links like "main#echo" or "echo"';
    c.add('map-invalid-field', 'warning', `"${key}" of node "${node.id}" must be ${wanted} — it is ignored`, loc);
  }
  for (const link of node.became ?? []) {
    const target = parseMapLink(link);
    const graph = target ? a.graph(target.graph) : undefined;
    let problem: string | null = null;
    if (!target) problem = 'which is not a link like "main#echo" or "echo"';
    else if (!graph) problem = `but there is no graph "${target.graph}"`;
    else if (target.node !== undefined && !graph.nodes.some((n) => n.id === target.node)) problem = `but graph "${target.graph}" has no node "${target.node}"`;
    if (problem) c.add('map-link-missing', 'info', `Node "${node.id}" became ${JSON.stringify(link)}, ${problem}`, loc);
  }
}

function checkAttachments(c: Collector, node: GraphNode, graph: GraphDoc, name: string, ctx: ProjectContext): void {
  const list = node.attachments;
  if (!Array.isArray(list) || list.length === 0) return;
  const seen = new Set<string>();
  const hint = node.type === FREEFORM_TYPE ? undefined : nodeTypeIn(graph, node.type, ctx.nodeTypes)?.attachments;
  const accepts = Array.isArray(hint?.accepts) ? hint.accepts.filter((p): p is string => typeof p === 'string') : [];
  list.forEach((att, index) => {
    if (!att || typeof att !== 'object') return;
    const attName = typeof att.name === 'string' ? att.name : '';
    const file = typeof att.file === 'string' ? att.file : '';
    // names and files come from hand-editable YAML: quoted (JSON) so a line break cannot forge message lines
    const label = `Attachment ${JSON.stringify(attName)} of node "${node.id}"`;
    const loc: Location = { graph: name, node: node.id, attachment: index, attachmentName: attName, file };
    const key = nameKey(attName);
    if (seen.has(key)) {
      c.add('duplicate-attachment-name', 'error', `Node "${node.id}" has two attachments named ${JSON.stringify(attName)} (names are compared ignoring case) — ctx.attachment(name) must be unambiguous`, loc);
    }
    seen.add(key);
    const valid = isAssetPath(file);
    const info = valid && ctx.assets ? getOwn(ctx.assets, file) : undefined;
    if (!valid) {
      c.add('invalid-attachment-path', 'error', `${label} points to ${JSON.stringify(file)}, which is not a file in assets/ — it is ignored (never opened); attach the file again through halugraph`, loc);
    } else if (ctx.assets && !info) {
      c.add('missing-attachment', 'error', `${label}: the file ${file} is missing from assets/`, loc);
    }
    if (att.role !== 'embed') return;
    if (NOT_COMPILED.includes(node.type) || isMapNode(graph, node)) {
      c.add(
        'attachment-role-mismatch',
        'warning',
        `Attachment ${JSON.stringify(attName)} is embedded in node "${node.id}", but ${node.type} nodes are not compiled into the app, so it would never be shipped — make it a reference`,
        loc,
      );
      return;
    }
    const mime = knownMime(att.mime) || knownMime(info?.mime);
    if (accepts.length && mime && !acceptsMime(hint, mime)) {
      c.add(
        'attachment-role-mismatch',
        'warning',
        `Attachment ${JSON.stringify(attName)} (${mime}) is embedded in node "${node.id}", but ${node.type} takes ${accepts.map(oneLine).join(', ')} — make it a reference, or use a node type that accepts it`,
        loc,
      );
    }
  });
}

function validateGraphWith(graph: GraphDoc, name: string, a: Analysis): Diagnostic[] {
  const c = new Collector();
  const types = a.ctx.nodeTypes;
  if (!isValidEntityName(name)) {
    c.add('invalid-name', 'error', `"${name}" is not a valid graph name (letters, digits, _ . - and / between folders)`, { graph: name });
  }
  const ids = new Set<string>();
  const outputs: GraphNode[] = [];
  for (const node of graph.nodes) {
    const loc: Location = { graph: name, node: node.id };
    if (ids.has(node.id)) c.add('duplicate-node-id', 'error', `Node id "${node.id}" is used more than once`, loc);
    ids.add(node.id);
    if (!isValidNodeId(node.id)) {
      c.add('invalid-node-id', 'error', `Node id "${node.id}" is invalid — use letters, digits, "_" or "-", starting with a letter or "_"`, loc);
    }
    const type = typeof node.type === 'string' ? node.type.trim() : '';
    if (type === '') c.add('missing-type', 'error', `Node "${node.id}" has no type`, loc);
    else if (!typeFits(graph, node.type)) {
      c.add('map-mix', 'error', `Node "${node.id}" is a "${node.type}" node, but "${name}" is a map — a map holds ideas and is never compiled; put the node into another graph`, loc);
    } else if (!getOwn(types, node.type) && !isBuiltInType(graph, node.type)) {
      const hint = node.type === IDEA_TYPE ? ' — ideas belong in a map, a graph with "kind: map"' : '';
      c.add('unknown-type', 'error', `Node "${node.id}" has unknown type "${node.type}" (no nodes/${node.type}.yaml)${hint}`, loc);
    }
    checkDuplicatePorts(c, node.inputs, 'input', loc, 'duplicate-port-name', `Node "${node.id}"`);
    checkDuplicatePorts(c, node.outputs, 'output', loc, 'duplicate-port-name', `Node "${node.id}"`);
    if (node.type === SUBGRAPH_TYPE) checkSubgraphNode(c, node, graph, name, a);
    if (node.type === FREEFORM_TYPE && !(node.function ?? '').trim()) {
      c.add('freeform-empty', 'warning', `Freeform node "${node.id}" has no function — describe what it is for`, loc);
    }
    if (isMapNode(graph, node)) {
      if (!(node.action ?? '').trim()) c.add('empty-action', 'info', `Idea "${node.id}" is empty — write the thought into its action`, loc);
    } else if (!isBuiltInType(graph, node.type) && !(node.action ?? '').trim()) {
      c.add('empty-action', 'info', `Node "${node.id}" has no action — describe what it should do`, loc);
    }
    if (isMap(graph)) checkMapNode(c, node, name, a);
    if (node.type === OUTPUT_TYPE) outputs.push(node);
    checkAttachments(c, node, graph, name, a.ctx);
  }
  const links = new LinkIndex(graph);
  checkLinks(c, graph, name, links);
  checkInterfaceNodes(c, graph, name);

  if (isMap(graph) && a.ctx.main === name) {
    c.add('map-mix', 'error', `The main graph "${name}" is a map, and maps are never compiled — choose another main graph`, { graph: name });
  } else if (outputs.length === 0 && a.ctx.main !== undefined && name === a.ctx.main) {
    c.add('no-output', 'warning', `The main graph "${name}" has no output node, so there is no app to compile`, { graph: name });
  }
  outputs.slice(1).forEach((n) => {
    c.add('multiple-outputs', 'warning', `Graph "${name}" has more than one output node ("${n.id}" is extra)`, { graph: name, node: n.id });
  });
  const usedAsSubgraph = outputs.length > 0 && a.isUsedAsSubgraph(name);
  for (const n of outputs) {
    if (usedAsSubgraph) {
      c.add('output-in-subgraph', 'warning', `Output node "${n.id}" is inside "${name}", which is used as a subgraph`, { graph: name, node: n.id });
    }
    if (!links.hasIncoming(graph, n)) {
      c.add('unconnected-output-node', 'warning', `Output node "${n.id}" has no incoming wires — connect UI elements to its "content"`, { graph: name, node: n.id });
    }
  }
  return uniquifyIds(c.list);
}

/** Validate one graph (possibly an unsaved in-memory version of `ctx.graphs[name]`). Sorted like validateProject. */
export function validateGraph(graph: GraphDoc, name: string, ctx: ProjectContext): Diagnostic[] {
  return sortDiagnostics(validateGraphWith(graph, name, new Analysis(ctx, { name, graph })));
}

export function validateNodeType(def: NodeTypeDef, name: string): Diagnostic[] {
  const c = new Collector();
  const loc: Location = { nodeType: name };
  if (!isValidEntityName(name)) {
    c.add('invalid-name', 'error', `"${name}" is not a valid node type name (letters, digits, _ . - and / between folders)`, loc);
  }
  if (!(def.function ?? '').trim()) {
    c.add('node-type-no-function', 'warning', `Node type "${name}" has no function — say what role it plays`, loc);
  }
  checkDuplicatePorts(c, def.inputs ?? [], 'input', loc, 'node-type-duplicate-port', `Node type "${name}"`);
  checkDuplicatePorts(c, def.outputs ?? [], 'output', loc, 'node-type-duplicate-port', `Node type "${name}"`);
  return sortDiagnostics(uniquifyIds(c.list));
}

/**
 * All graphs + all node types + project-level checks (main graph exists: code "missing-main", error; files in
 * ctx.assets nobody references: "unused-asset", info). Sorted: errors first, then by graph/nodeType, node.
 */
export function validateProject(ctx: ProjectContext): Diagnostic[] {
  const a = new Analysis(ctx);
  const all: Diagnostic[] = [];
  if (ctx.main !== undefined && !getOwn(ctx.graphs, ctx.main)) {
    const c = new Collector();
    c.add('missing-main', 'error', `The main graph "${ctx.main}" (set in .hlg) does not exist`, { file: '.hlg' });
    c.list[0].id = `validator:missing-main:${ctx.main}::`;
    all.push(...c.list);
  }
  for (const name of Object.keys(ctx.graphs).sort(compareStrings)) all.push(...validateGraphWith(ctx.graphs[name], name, a));
  for (const name of Object.keys(ctx.nodeTypes).sort(compareStrings)) all.push(...validateNodeType(ctx.nodeTypes[name], name));
  if (ctx.assets) {
    for (const file of unusedAssets(ctx.graphs, ctx.assets)) {
      all.push({
        id: `validator:unused-asset:${file}::`,
        severity: 'info',
        code: 'unused-asset',
        message: `${file} is not attached to any node — "Clean up unused attachments" removes it`,
        source: 'validator',
        file,
      });
    }
  }
  return sortDiagnostics(uniquifyIds(all));
}

/** Graph names that (transitively) call `name` as a subgraph, sorted. Includes `name` itself only when it is recursive. */
export function graphUsers(ctx: ProjectContext, name: string): string[] {
  return new CallGraph(ctx).users(name);
}

/** Every subgraph cycle in the project, each as a list of graph names (first repeated at the end). */
export function findSubgraphCycles(ctx: ProjectContext): string[][] {
  return new CallGraph(ctx).cycles();
}

/** Node types referenced by a graph (direct only), sorted unique. Empty types are skipped. */
export function typesUsedBy(graph: GraphDoc): string[] {
  return [...new Set(graph.nodes.map((n) => n.type).filter((t) => typeof t === 'string' && t !== ''))].sort(compareStrings);
}
