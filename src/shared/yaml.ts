/**
 * YAML (de)serialization of project files. Parsers NEVER throw: malformed input yields a best-effort
 * document plus diagnostics (source "yaml", with line/column when known).
 *
 * Normalization rules (graphs):
 *  - `connection` may be missing, "" , a string, or a list of strings → always string[] (trimmed, empties dropped, de-duplicated, order kept).
 *  - `inputs` / `outputs` may be missing → []. A port given as a bare string "freq" means {name:"freq", connection:[]}.
 *  - `name` may be missing/null → "". Non-string scalars are stringified (using their exact source text, so `0x10` stays "0x10").
 *  - `action` missing/null → "". Multi-line strings preserved exactly.
 *  - Unknown keys are preserved in `extra` (graph / node / port level) and re-emitted after the known keys.
 *  - Node keys are matched case-insensitively for the known fields (e.g. "Action", "Inputs"); when two spellings
 *    exist the exact lower-case one wins and the other is kept in `extra` (warning "yaml-duplicate-key").
 *  - `position` / `size` given as null / ~ / empty / "" are simply absent (no diagnostic).
 *  - `attachments` (M3, spec §12): missing / null / "" / [] → omitted. Each item is a mapping
 *    `{file, name, role, mime, description, ...extra}` or a bare string (the file). `file` is trimmed, `name`
 *    is read as one trimmed line; a missing / empty name is derived from the file (its name without the
 *    content-address prefix, made unique on the node — against every explicit name — with " 2", " 3" …); a missing role is `reference`, the role is case-insensitive,
 *    an unknown role → `reference` (warning). An item without a file (or null / a list) is dropped (error).
 *  - *(maps)* `kind: map` makes the graph a map; any other `kind` is an unknown key. Only in a map, `status` (`idea`,
 *    `question`, `decision`) and `became` (a link or a list of links, always written as a list) of a node are fields; a
 *    value that cannot be read stays in `extra`, and the validator reports it. Elsewhere both are unknown keys.
 * Node type files: `function|approach|deliverables|preconditions` matched case-insensitively
 *  (e.g. "Function:"), missing → "". `inputs` / `outputs` given as null / ~ / empty are omitted
 *  (no default ports); "" means an empty list. `attachments` (the hint) is a mapping `{accepts, role, hint}`;
 *  `accepts` may be one string (comma-separated patterns) or a list; null / missing → omitted.
 *
 * Diagnostic codes (source "yaml"): yaml-syntax (error, from the YAML parser), yaml-warning, yaml-not-a-mapping,
 * yaml-invalid-nodes, yaml-invalid-node, yaml-invalid-ports, yaml-invalid-port, yaml-invalid-connection,
 * yaml-invalid-field (errors; the offending value is dropped), yaml-invalid-position (warning),
 * yaml-duplicate-key (warning), yaml-merge-key (warning: `<<: *anchor` is a plain key in YAML 1.2, kept in extra),
 * yaml-unresolved-alias, yaml-cyclic-alias, yaml-too-complex (errors),
 * yaml-invalid-attachments (error: a node's `attachments` is not a list; ignored), yaml-invalid-attachment (error: an
 * item is not a file string or a mapping with a `file`; dropped), yaml-invalid-attachment-role (warning: `role` is not
 * reference / embed; read as reference, or omitted in a hint), yaml-invalid-attachment-hint (error: a node type's
 * `attachments` is not a mapping, or `accepts` / one of its items has the wrong shape; that part is ignored).
 * Ids: `yaml:<code>:<graph|nodeType|file>:<line>:<column>` (+ `:<n>` on collision).
 *
 * Serialization is deterministic (stable key order) and round-trips: parse(serialize(x)) deep-equals x.
 * Serializers first coerce their argument (coerce.ts), so mistyped JSON (a request body, a clipboard payload)
 * is written the way the reader would normalize it, and they never throw.
 * An omitted optional field whose case-variant is kept in `extra` (e.g. `Label` next to a removed `label`)
 * is written as an explicit `label: null`, so the variant is not promoted to the field on the next read.
 * Graph key order: kind (only when set), description, nodes; node key order: id, type, label, graph, action, function, approach,
 * deliverables, preconditions, position, size, status, became, inputs, outputs, attachments, ...extra. Ports: name, connection,
 * description, ...extra. Attachments: file, name, role, mime, description, ...extra (file, name and role always
 * written; the list is omitted when empty).
 * `name` and `connection` are ALWAYS written for every port (connection: "" when empty, a plain string
 * when exactly one link, a list when several). Optional node fields are omitted when undefined.
 * Multi-line strings are written as block scalars (|). Positions and sizes are rounded to integers.
 * Strings a YAML 1.1 reader could misread ("yes", "on", "0x10", timestamps …) are double-quoted.
 * Node type key order: description, category, color, icon, function, approach, deliverables, preconditions, inputs, outputs,
 * attachments (accepts, role, hint, ...extra), ...extra
 * (the four core fields are always written, even when empty).
 */
import { Scalar, parseDocument, visit, type Node as YNode, type YAMLMap } from 'yaml';
import { parseRole, settleReadNames, splitAccepts } from './attachmentRules';
import { coerceGraphDoc, coerceNodeTypeDef, coerceHlgFile } from './coerce';
import {
  ATTACHMENT_HINT_KEYS,
  ATTACHMENT_KEYS,
  CORE_FIELDS,
  GRAPH_KEYS,
  NODE_KEYS,
  NODE_TYPE_HINTS,
  NODE_TYPE_KEYS,
  OPTIONAL_NODE_TEXT,
  PORT_KEYS,
  PORT_SPEC_KEYS,
  HLG_KEYS,
} from './fields';
import { isMap as isMapGraph, settleMapKind, settleMapNode } from './maps';
import type { Attachment, AttachmentHint, AttachmentRole, Diagnostic, GraphDoc, GraphNode, NodeTypeDef, Port, PortSpec, HlgFile } from './types';
import { defineKey } from './util';
import { YamlReader, isEmptyScalar, isMap, isNullScalar, isScalar, isSeq, type Fields, type ReadTarget } from './yamlRead';
import { extraEntries, int, map, render, seq, str } from './yamlWrite';

export interface ParseResult<T> {
  value: T;
  diagnostics: Diagnostic[];
}

/** Marker comment written at the top of `.hlg`. */
export const HLG_COMMENT = 'halugraph project marker';

function asText(text: unknown): string {
  return typeof text === 'string' ? text : '';
}

/** A plain (unquoted) `<<` key: a YAML 1.1 merge key, which YAML 1.2 (and this reader) treat as an ordinary key. */
function isMergeKey(key: YNode | null): boolean {
  return key !== null && isScalar(key) && key.value === '<<' && key.type === Scalar.PLAIN;
}

/** Unknown entries → `extra` (undefined when none). Also reports shadowed duplicate keys and merge keys. */
function collectExtra(r: YamlReader, fields: Fields, nodeId?: string): Record<string, unknown> | undefined {
  r.reportShadowed(fields, nodeId);
  if (fields.rest.length === 0) return undefined;
  const extra: Record<string, unknown> = {};
  for (const e of fields.rest) {
    if (isMergeKey(e.keyNode)) {
      r.report('yaml-merge-key', 'warning', 'Merge keys ("<<: *anchor") are not supported; write the fields out. The entry is kept as an unknown key "<<"', e.keyNode, nodeId);
    }
    defineKey(extra, e.key, r.plain(e.value, nodeId));
  }
  return extra;
}

// ---------------------------------------------------------------------------
// reading
// ---------------------------------------------------------------------------

function readConnection(r: YamlReader, node: YNode | null, nodeId: string): string[] {
  const raw: string[] = [];
  if (node === null) return raw;
  if (isScalar(node)) {
    const t = r.text(node, 'connection', nodeId);
    if (t !== undefined) raw.push(t);
  } else if (isSeq(node)) {
    for (const item of node.items) {
      const v = r.deref(item as YNode | null);
      if (v === null) continue;
      if (isScalar(v)) {
        const t = r.text(v, 'connection', nodeId);
        if (t !== undefined) raw.push(t);
      } else {
        r.report('yaml-invalid-connection', 'error', 'A connection list item must be a link string like "node.port"', v, nodeId);
      }
    }
  } else {
    r.report('yaml-invalid-connection', 'error', '"connection" must be a link string or a list of link strings', node, nodeId);
  }
  const out: string[] = [];
  for (const link of raw) {
    const t = link.trim();
    if (t !== '' && !out.includes(t)) out.push(t);
  }
  return out;
}

/** Read a list of ports (graph ports when `withConnection`, node type PortSpecs otherwise). */
function readPortList<T extends PortSpec>(
  r: YamlReader,
  node: YNode | null,
  field: string,
  nodeId: string | undefined,
  readMap: (m: YAMLMap) => T,
  fromName: (name: string) => T,
): T[] {
  if (node === null || isEmptyScalar(node)) return [];
  if (!isSeq(node)) {
    r.report('yaml-invalid-ports', 'error', `"${field}" must be a list of ports`, node, nodeId);
    return [];
  }
  const ports: T[] = [];
  for (const item of node.items) {
    const v = r.deref(item as YNode | null);
    if (v === null) ports.push(fromName(''));
    else if (isScalar(v)) ports.push(fromName(r.text(v, 'name', nodeId) ?? ''));
    else if (isMap(v)) ports.push(readMap(v));
    else r.report('yaml-invalid-port', 'error', `A port in "${field}" must be a name or a mapping with "name"`, v, nodeId);
  }
  return ports;
}

function readPorts(r: YamlReader, node: YNode | null, field: string, nodeId: string): Port[] {
  return readPortList<Port>(
    r,
    node,
    field,
    nodeId,
    (m) => {
      const f = r.fields(m, PORT_KEYS);
      const port: Port = {
        name: r.text(f.get('name'), 'name', nodeId) ?? '',
        connection: readConnection(r, f.get('connection'), nodeId),
      };
      const description = r.text(f.get('description'), 'description', nodeId);
      if (description !== undefined) port.description = description;
      const extra = collectExtra(r, f, nodeId);
      if (extra) port.extra = extra;
      return port;
    },
    (name) => ({ name, connection: [] }),
  );
}

function readPortSpecs(r: YamlReader, node: YNode | null, field: string): PortSpec[] {
  return readPortList<PortSpec>(
    r,
    node,
    field,
    undefined,
    (m) => {
      const f = r.fields(m, PORT_SPEC_KEYS);
      const spec: PortSpec = { name: r.text(f.get('name'), 'name') ?? '' };
      const description = r.text(f.get('description'), 'description');
      if (description !== undefined) spec.description = description;
      const extra = collectExtra(r, f);
      if (extra) spec.extra = extra;
      return spec;
    },
    (name) => ({ name }),
  );
}

/** Read `{a, b}` numeric pair (keys case-insensitive); null / "" mean absent; reports and returns undefined when invalid. */
function readPair(r: YamlReader, node: YNode | null, keys: [string, string], field: string, nodeId: string): number[] | undefined {
  if (node === null || isEmptyScalar(node)) return undefined;
  if (isMap(node)) {
    const f = r.fields(node, keys);
    const a = r.number(f.get(keys[0]));
    const b = r.number(f.get(keys[1]));
    if (a !== undefined && b !== undefined) return [a, b];
  }
  r.report('yaml-invalid-position', 'warning', `"${field}" must look like { ${keys[0]}: <number>, ${keys[1]}: <number> }; ignored`, node, nodeId);
  return undefined;
}

/** An attachment `role` (reference / embed, any case); anything else is reported and reads as undefined. */
function readRole(r: YamlReader, node: YNode | null, nodeId?: string): AttachmentRole | undefined {
  if (node === null || isNullScalar(node)) return undefined;
  const role = isScalar(node) ? parseRole(r.text(node, 'role', nodeId)) : undefined;
  if (!role) r.report('yaml-invalid-attachment-role', 'warning', 'An attachment "role" must be "reference" or "embed"; read as "reference"', node, nodeId);
  return role;
}

/** A node's `attachments` list (spec §12); undefined when absent or empty. */
function readAttachments(r: YamlReader, node: YNode | null, nodeId: string): Attachment[] | undefined {
  if (node === null || isEmptyScalar(node)) return undefined;
  if (!isSeq(node)) {
    r.report('yaml-invalid-attachments', 'error', '"attachments" must be a list of files like "assets/<hash>-<name>" or mappings with "file"', node, nodeId);
    return undefined;
  }
  const out: Attachment[] = [];
  const missingFile = (at: YNode | null) =>
    r.report('yaml-invalid-attachment', 'error', 'An attachment must be a file path or a mapping with "file"; dropped', at ?? node, nodeId);
  const spans: [Attachment, number, number][] = []; // the reader diagnostics raised while reading each kept item
  for (const item of node.items) {
    const from = r.diagnostics.length;
    const v = r.deref(item as YNode | null);
    let a: Attachment | undefined;
    if (v !== null && isScalar(v)) {
      const file = r.text(v, 'file', nodeId)?.trim() ?? '';
      if (file !== '') a = { file, name: '', role: 'reference' };
      else missingFile(v);
    } else if (v !== null && isMap(v)) {
      const f = r.fields(v, ATTACHMENT_KEYS);
      const fileNode = f.get('file');
      const file = r.text(fileNode, 'file', nodeId)?.trim() ?? '';
      if (file === '') {
        if (fileNode === null || isScalar(fileNode)) missingFile(v); // a list / mapping was already reported as yaml-invalid-field
        r.reportShadowed(f, nodeId);
        continue;
      }
      const name = r.text(f.get('name'), 'name', nodeId) ?? '';
      a = { file, name, role: readRole(r, f.get('role'), nodeId) ?? 'reference' };
      const mime = r.text(f.get('mime'), 'mime', nodeId);
      if (mime !== undefined) a.mime = mime;
      const description = r.text(f.get('description'), 'description', nodeId);
      if (description !== undefined) a.description = description;
      const extra = collectExtra(r, f, nodeId);
      if (extra) a.extra = extra;
    } else {
      missingFile(v ?? (item as YNode | null));
    }
    if (a) {
      out.push(a);
      spans.push([a, from, r.diagnostics.length]);
    }
  }
  settleReadNames(out);
  // name the attachment on its diagnostics (after settling: a derived name is final only now)
  for (const [a, from, to] of spans) for (const d of r.diagnostics.slice(from, to)) d.attachment = a.name;
  return out.length ? out : undefined;
}

/** A node type's attachment hint (spec §12); undefined when absent or not a mapping. */
function readAttachmentHint(r: YamlReader, node: YNode | null): AttachmentHint | undefined {
  if (node === null || isNullScalar(node)) return undefined;
  if (!isMap(node)) {
    r.report('yaml-invalid-attachment-hint', 'error', '"attachments" must be a mapping like { accepts: ["audio/*"], role: embed, hint: "…" }', node);
    return undefined;
  }
  const f = r.fields(node, ATTACHMENT_HINT_KEYS);
  const hint: AttachmentHint = {};
  const accepts = f.get('accepts');
  if (accepts !== null && !isNullScalar(accepts)) {
    if (isScalar(accepts)) hint.accepts = splitAccepts(r.text(accepts, 'accepts') ?? '');
    else if (isSeq(accepts)) {
      hint.accepts = [];
      for (const item of accepts.items) {
        const v = r.deref(item as YNode | null);
        if (v === null) continue;
        if (!isScalar(v)) {
          r.report('yaml-invalid-attachment-hint', 'error', 'An "accepts" item must be a MIME pattern like "audio/*"; ignored', v);
          continue;
        }
        const pattern = r.text(v, 'accepts')?.trim() ?? '';
        if (pattern !== '') hint.accepts.push(pattern);
      }
    } else {
      r.report('yaml-invalid-attachment-hint', 'error', '"accepts" must be a MIME pattern or a list of them (e.g. ["audio/*"]); ignored', accepts);
    }
  }
  const role = readRole(r, f.get('role'));
  if (role) hint.role = role;
  const text = r.text(f.get('hint'), 'hint');
  if (text !== undefined) hint.hint = text;
  const extra = collectExtra(r, f);
  if (extra) hint.extra = extra;
  return hint;
}

function readNode(r: YamlReader, m: YAMLMap): GraphNode {
  const f = r.fields(m, NODE_KEYS);
  const id = r.text(f.get('id'), 'id') ?? '';
  const node: GraphNode = {
    id,
    type: r.text(f.get('type'), 'type', id) ?? '',
    action: r.text(f.get('action'), 'action', id) ?? '',
    inputs: readPorts(r, f.get('inputs'), 'inputs', id),
    outputs: readPorts(r, f.get('outputs'), 'outputs', id),
  };
  for (const key of OPTIONAL_NODE_TEXT) {
    const v = r.text(f.get(key), key, id);
    if (v !== undefined) node[key] = v;
  }
  const pos = readPair(r, f.get('position'), ['x', 'y'], 'position', id);
  if (pos) node.position = { x: pos[0], y: pos[1] };
  const size = readPair(r, f.get('size'), ['width', 'height'], 'size', id);
  if (size) node.size = { width: size[0], height: size[1] };
  const attachments = readAttachments(r, f.get('attachments'), id);
  if (attachments) node.attachments = attachments;
  const extra = collectExtra(r, f, id);
  if (extra) node.extra = extra;
  return node;
}

/** Parse a graph file. `name` (graph name) and `file` (project-relative path) are used for diagnostics. */
export function parseGraphYaml(text: string, name?: string, file?: string): ParseResult<GraphDoc> {
  const r = new YamlReader(asText(text), { graph: name, file });
  const graph = emptyGraph();
  const root = r.rootMap();
  if (root) {
    const f = r.fields(root, GRAPH_KEYS);
    graph.description = r.text(f.get('description'), 'description') ?? '';
    const nodes = f.get('nodes');
    if (nodes !== null && !isEmptyScalar(nodes)) {
      if (!isSeq(nodes)) {
        r.report('yaml-invalid-nodes', 'error', '"nodes" must be a list of nodes', f.node('nodes'));
      } else {
        for (const item of nodes.items) {
          const v = r.deref(item as YNode | null);
          if (v !== null && isMap(v)) graph.nodes.push(readNode(r, v));
          else r.report('yaml-invalid-node', 'error', 'Each entry of "nodes" must be a mapping with id, type, action …', v ?? (item as YNode | null) ?? nodes);
        }
      }
    }
    const extra = collectExtra(r, f);
    if (extra) graph.extra = extra;
    settleMapKind(graph);
    if (isMapGraph(graph)) graph.nodes.forEach(settleMapNode);
  }
  return { value: graph, diagnostics: r.diagnostics };
}

/** Parse a node type file; `name` is the type name (e.g. "audio/dac"). */
export function parseNodeTypeYaml(text: string, name?: string, file?: string): ParseResult<NodeTypeDef> {
  const r = new YamlReader(asText(text), { nodeType: name, file });
  const def = emptyNodeType();
  const root = r.rootMap();
  if (root) {
    const f = r.fields(root, NODE_TYPE_KEYS);
    for (const key of NODE_TYPE_HINTS) {
      const v = r.text(f.get(key), key);
      if (v !== undefined) def[key] = v;
    }
    for (const key of CORE_FIELDS) def[key] = r.text(f.get(key), key) ?? '';
    for (const key of ['inputs', 'outputs'] as const) {
      const node = f.get(key); // null / ~ / empty → no default ports (omitted); "" → []
      if (node !== null && !isNullScalar(node)) def[key] = readPortSpecs(r, node, key);
    }
    const hint = readAttachmentHint(r, f.get('attachments'));
    if (hint) def.attachments = hint;
    const extra = collectExtra(r, f);
    if (extra) def.extra = extra;
  }
  return { value: def, diagnostics: r.diagnostics };
}

/** Parse `.hlg`. Missing fields get defaults (halugraph: "0.0.0", name: "", description: "", main: "main"). */
export function parseHlgYaml(text: string): ParseResult<HlgFile> {
  const target: ReadTarget = { file: '.hlg' };
  const r = new YamlReader(asText(text), target);
  const hlg: HlgFile = { halugraph: '0.0.0', name: '', description: '', main: 'main' };
  const root = r.rootMap();
  if (root) {
    const f = r.fields(root, HLG_KEYS);
    hlg.halugraph = r.text(f.get('halugraph'), 'halugraph') ?? hlg.halugraph;
    hlg.name = r.text(f.get('name'), 'name') ?? '';
    hlg.description = r.text(f.get('description'), 'description') ?? '';
    hlg.main = r.text(f.get('main'), 'main') ?? 'main';
    const created = r.text(f.get('created'), 'created');
    if (created !== undefined) hlg.created = created;
    const extra = collectExtra(r, f);
    if (extra) hlg.extra = extra;
  }
  return { value: hlg, diagnostics: r.diagnostics };
}

// ---------------------------------------------------------------------------
// writing
// ---------------------------------------------------------------------------

function optionalText(value: string | undefined): YNode | undefined {
  return typeof value === 'string' ? str(value) : undefined;
}

/**
 * Entries of a mapping to write. An omitted optional field whose case-variant is kept in `extra`
 * (e.g. `Label` after `label` was removed) is written as an explicit `null`, so the reader does not
 * promote the variant to the field on the next load.
 */
function entries(known: [string, YNode | undefined][], extra: Record<string, unknown> | undefined, knownKeys: readonly string[]): [string | Scalar, YNode | undefined][] {
  const variants = new Set(Object.keys(extra ?? {}).map((k) => k.toLowerCase()));
  return [...known.map(([k, v]): [string, YNode | undefined] => [k, v === undefined && variants.has(k) ? new Scalar(null) : v]), ...extraEntries(extra, knownKeys)];
}

function connectionNode(links: string[]): YNode {
  if (links.length === 0) return str('');
  if (links.length === 1) return str(links[0]);
  return seq(links.map(str));
}

function pairNode(a: number, b: number, keys: [string, string]): YNode {
  return map(
    [
      [keys[0], int(a)],
      [keys[1], int(b)],
    ],
    true,
  );
}

function portNode(p: Port): YNode {
  return map(entries([['name', str(p.name)], ['connection', connectionNode(p.connection)], ['description', optionalText(p.description)]], p.extra, PORT_KEYS));
}

function portSpecNode(p: PortSpec): YNode {
  return map(entries([['name', str(p.name)], ['description', optionalText(p.description)]], p.extra, PORT_SPEC_KEYS));
}

function attachmentNode(a: Attachment): YNode {
  return map(
    entries(
      [
        ['file', str(a.file)],
        ['name', str(a.name)],
        ['role', str(a.role)],
        ['mime', optionalText(a.mime)],
        ['description', optionalText(a.description)],
      ],
      a.extra,
      ATTACHMENT_KEYS,
    ),
  );
}

function attachmentHintNode(h: AttachmentHint): YNode {
  return map(entries([['accepts', h.accepts && seq(h.accepts.map(str))], ['role', optionalText(h.role)], ['hint', optionalText(h.hint)]], h.extra, ATTACHMENT_HINT_KEYS));
}

/** `status` and `became`, only when set: in a graph that is not a map both are unknown keys and written with `extra`. */
function ideaEntries(n: GraphNode): [string, YNode][] {
  const out: [string, YNode][] = [];
  if (n.status !== undefined) out.push(['status', str(n.status)]);
  if (n.became !== undefined) out.push(['became', seq(n.became.map(str))]);
  return out;
}

function graphNodeNode(n: GraphNode): YNode {
  return map(
    entries(
      [
        ['id', str(n.id)],
        ['type', str(n.type)],
        ['label', optionalText(n.label)],
        ['graph', optionalText(n.graph)],
        ['action', str(n.action)],
        ...CORE_FIELDS.map((k): [string, YNode | undefined] => [k, optionalText(n[k])]),
        ['position', n.position && pairNode(n.position.x, n.position.y, ['x', 'y'])],
        ['size', n.size && pairNode(n.size.width, n.size.height, ['width', 'height'])],
        ...ideaEntries(n),
        ['inputs', seq(n.inputs.map(portNode))],
        ['outputs', seq(n.outputs.map(portNode))],
        ['attachments', n.attachments?.length ? seq(n.attachments.map(attachmentNode)) : undefined],
      ],
      n.extra,
      NODE_KEYS,
    ),
  );
}

/** Serialize a graph (untrusted / mistyped input is coerced first, see coerce.ts; never throws). */
export function serializeGraphYaml(graph: GraphDoc): string {
  const g = coerceGraphDoc(graph);
  const kind: [string, YNode][] = g.kind === undefined ? [] : [['kind', str(g.kind)]];
  return render(map(entries([...kind, ['description', str(g.description)], ['nodes', seq(g.nodes.map(graphNodeNode))]], g.extra, GRAPH_KEYS)));
}

/** Serialize a node type (coerced first like serializeGraphYaml; the four core fields are always written). */
export function serializeNodeTypeYaml(def: NodeTypeDef): string {
  const d = coerceNodeTypeDef(def);
  return render(
    map(
      entries(
        [
          ...NODE_TYPE_HINTS.map((k): [string, YNode | undefined] => [k, optionalText(d[k])]),
          ...CORE_FIELDS.map((k): [string, YNode] => [k, str(d[k])]),
          ['inputs', d.inputs && seq(d.inputs.map(portSpecNode))],
          ['outputs', d.outputs && seq(d.outputs.map(portSpecNode))],
          ['attachments', d.attachments && attachmentHintNode(d.attachments)],
        ],
        d.extra,
        NODE_TYPE_KEYS,
      ),
    ),
  );
}

/** Serialize `.hlg` with a leading comment line "# halugraph project marker" (coerced first; never throws). */
export function serializeHlgYaml(hlg: HlgFile): string {
  const v = coerceHlgFile(hlg);
  return render(
    map(
      entries(
        [
          ['halugraph', str(v.halugraph)],
          ['name', str(v.name)],
          ['description', str(v.description)],
          ['main', str(v.main)],
          ['created', optionalText(v.created)],
        ],
        v.extra,
        HLG_KEYS,
      ),
    ),
    HLG_COMMENT,
  );
}

/** Convenience: an empty graph. */
export function emptyGraph(description = ''): GraphDoc {
  return { description, nodes: [] };
}

/** Convenience: an empty node type. */
export function emptyNodeType(): NodeTypeDef {
  return { function: '', approach: '', deliverables: '', preconditions: '' };
}

/** Does the text have YAML comments? They are not in what a file is read into, so writing it again drops them. */
export function hasYamlComments(text: string): boolean {
  const doc = parseDocument(text);
  let found = Boolean(doc.commentBefore || doc.comment);
  visit(doc, {
    Node(_key, node) {
      if (!node.commentBefore && !node.comment) return undefined;
      found = true;
      return visit.BREAK;
    },
  });
  return found;
}
