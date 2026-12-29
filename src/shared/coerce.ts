/**
 * Coercion of untrusted JSON-like data — HTTP request bodies, clipboard payloads, objects built by hand —
 * into the model types, following the normalization rules of the YAML readers (yaml.ts):
 *  - text fields: strings as-is; numbers, booleans and bigints stringified; null / missing / lists /
 *    mappings → "" for required fields, omitted for optional ones;
 *  - ports: a list (anything else → []); an entry is a mapping, a bare scalar (its name) or null (an
 *    unnamed port); other entries are dropped;
 *  - `connection`: a string or a list → string[] (trimmed, empties dropped, de-duplicated, order kept);
 *  - `position` / `size`: finite numbers or numeric strings, else the field is omitted;
 *  - `extra`: kept when it is a mapping, minus keys of known fields; values are copied as JSON-like data
 *    (functions / symbols → null, bigints → numbers, cycles and nesting deeper than MAX_EXTRA_DEPTH → null).
 *  - `attachments` (node, spec §12): a list (anything else, or an empty result → omitted); an item is a
 *    mapping with a non-empty `file` or a bare string (the file); `file` trimmed, `name` one trimmed line; a
 *    missing name is derived from the file (unique on the node, against every explicit name); an unknown / missing role → `reference`; other items dropped.
 *  - `attachments` (node type hint): a mapping; `accepts` a string (comma-separated) or a list of strings;
 *    an unknown role is omitted.
 *  - *(maps)* `kind` is `map` or omitted. `status` and `became` are read in a map only (coerceGraphNode's `inMap`), also
 *    from `extra`, where a client that does not know maps keeps them; what cannot be read stays in `extra`.
 * The rules match the YAML reader (attachmentRules.ts is shared by both).
 * Other unknown properties are ignored (they may be UI state that must not reach the files).
 *
 * Never throws for JSON-like input. The result is fresh data; for an already well-formed value it
 * deep-equals the input. The serializers in yaml.ts coerce first, so they never throw either.
 */
import { parseRole, settleReadNames, splitAccepts } from './attachmentRules';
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
import { MAP_KIND, isIdeaStatus, isMap, readBecame, settleMapKind, settleMapNode } from './maps';
import type { Attachment, AttachmentHint, GraphDoc, GraphNode, NodeTypeDef, Port, PortSpec, HlgFile } from './types';
import { defineKey } from './util';

/** Deepest nesting kept inside `extra` values (deeper values become null; keeps writers off the stack limit). */
export const MAX_EXTRA_DEPTH = 100;

type Rec = Record<string, unknown>;

function isRecord(v: unknown): v is Rec {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Own property (never the prototype chain). */
function own(r: Rec, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(r, key) ? r[key] : undefined;
}

/** Text of a scalar (strings as-is, numbers / booleans / bigints stringified), else undefined. */
function text(v: unknown): string | undefined {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') return String(v);
  return undefined;
}

/** A finite number from a number or a numeric string, else undefined. */
function num(v: unknown): number | undefined {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : Number.NaN;
  return Number.isFinite(n) ? n : undefined;
}

function pair(v: unknown, a: string, b: string): [number, number] | undefined {
  if (!isRecord(v)) return undefined;
  const x = num(own(v, a));
  const y = num(own(v, b));
  return x === undefined || y === undefined ? undefined : [x, y];
}

function connection(v: unknown): string[] {
  const links = new Set<string>();
  for (const item of Array.isArray(v) ? v : [v]) {
    const link = text(item)?.trim();
    if (link) links.add(link);
  }
  return [...links];
}

/** JSON-like copy of an `extra` value (see the module comment). */
function plainData(v: unknown, depth: number, stack: Set<object>): unknown {
  if (v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return v;
  if (typeof v === 'bigint') return Number(v);
  if (typeof v !== 'object' || depth > MAX_EXTRA_DEPTH || stack.has(v)) return null;
  stack.add(v);
  try {
    if (Array.isArray(v)) return v.map((item) => plainData(item, depth + 1, stack));
    const out: Rec = {};
    for (const key of Object.keys(v)) {
      const item = (v as Rec)[key];
      if (item !== undefined) defineKey(out, key, plainData(item, depth + 1, stack));
    }
    return out;
  } finally {
    stack.delete(v);
  }
}

/** The mapping-valued `extra` of `r` without known keys and undefined values; undefined when empty. */
function extraOf(r: Rec, known: readonly string[]): Rec | undefined {
  const raw = own(r, 'extra');
  if (!isRecord(raw)) return undefined;
  const out: Rec = {};
  for (const key of Object.keys(raw)) {
    const value = raw[key];
    if (!known.includes(key) && value !== undefined) defineKey(out, key, plainData(value, 1, new Set()));
  }
  return Object.keys(out).length ? out : undefined;
}

function portList<T>(v: unknown, fromRecord: (r: Rec) => T, fromName: (name: string) => T): T[] {
  if (!Array.isArray(v)) return [];
  const ports: T[] = [];
  for (const item of v) {
    if (item === null || item === undefined) ports.push(fromName(''));
    else if (isRecord(item)) ports.push(fromRecord(item));
    else {
      const name = text(item);
      if (name !== undefined) ports.push(fromName(name));
    }
  }
  return ports;
}

function portSpec(r: Rec): PortSpec {
  const spec: PortSpec = { name: text(own(r, 'name')) ?? '' };
  const description = text(own(r, 'description'));
  if (description !== undefined) spec.description = description;
  const extra = extraOf(r, PORT_SPEC_KEYS);
  if (extra) spec.extra = extra;
  return spec;
}

function port(r: Rec): Port {
  const p: Port = { name: text(own(r, 'name')) ?? '', connection: connection(own(r, 'connection')) };
  const description = text(own(r, 'description'));
  if (description !== undefined) p.description = description;
  const extra = extraOf(r, PORT_KEYS);
  if (extra) p.extra = extra;
  return p;
}

const unnamedPort = (name: string): Port => ({ name, connection: [] });

/** A node's attachments (see the module comment); undefined when none survive. */
function attachments(v: unknown): Attachment[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: Attachment[] = [];
  for (const item of v) {
    let a: Attachment | undefined;
    if (isRecord(item)) {
      const file = text(own(item, 'file'))?.trim() ?? '';
      if (file === '') continue;
      a = { file, name: text(own(item, 'name')) ?? '', role: parseRole(own(item, 'role')) ?? 'reference' };
      const mime = text(own(item, 'mime'));
      if (mime !== undefined) a.mime = mime;
      const description = text(own(item, 'description'));
      if (description !== undefined) a.description = description;
      const extra = extraOf(item, ATTACHMENT_KEYS);
      if (extra) a.extra = extra;
    } else {
      const file = text(item)?.trim() ?? '';
      if (file !== '') a = { file, name: '', role: 'reference' };
    }
    if (a) out.push(a);
  }
  settleReadNames(out);
  return out.length ? out : undefined;
}

/** A node type's attachment hint; undefined when `v` is not a mapping. */
function attachmentHint(v: unknown): AttachmentHint | undefined {
  if (!isRecord(v)) return undefined;
  const hint: AttachmentHint = {};
  const accepts = own(v, 'accepts');
  if (Array.isArray(accepts)) {
    hint.accepts = [];
    for (const item of accepts) {
      const pattern = text(item)?.trim();
      if (pattern) hint.accepts.push(pattern);
    }
  } else if (text(accepts) !== undefined) {
    hint.accepts = splitAccepts(text(accepts)!);
  }
  const role = parseRole(own(v, 'role'));
  if (role) hint.role = role;
  const h = text(own(v, 'hint'));
  if (h !== undefined) hint.hint = h;
  const extra = extraOf(v, ATTACHMENT_HINT_KEYS);
  if (extra) hint.extra = extra;
  return hint;
}

/** Coerce one graph node; null when `value` is not a mapping. `inMap`: it belongs to a map, so `status` and `became` are fields. */
export function coerceGraphNode(value: unknown, inMap = false): GraphNode | null {
  if (!isRecord(value)) return null;
  const node: GraphNode = {
    id: text(own(value, 'id')) ?? '',
    type: text(own(value, 'type')) ?? '',
    action: text(own(value, 'action')) ?? '',
    inputs: portList(own(value, 'inputs'), port, unnamedPort),
    outputs: portList(own(value, 'outputs'), port, unnamedPort),
  };
  for (const key of OPTIONAL_NODE_TEXT) {
    const t = text(own(value, key));
    if (t !== undefined) node[key] = t;
  }
  const position = pair(own(value, 'position'), 'x', 'y');
  if (position) node.position = { x: position[0], y: position[1] };
  const size = pair(own(value, 'size'), 'width', 'height');
  if (size) node.size = { width: size[0], height: size[1] };
  const list = attachments(own(value, 'attachments'));
  if (list) node.attachments = list;
  const extra = extraOf(value, NODE_KEYS);
  if (extra) node.extra = extra;
  if (inMap) {
    const status = own(value, 'status');
    if (isIdeaStatus(status)) node.status = status;
    const became = readBecame(own(value, 'became'));
    if (became?.length) node.became = became;
    settleMapNode(node);
  }
  return node;
}

/** Coerce a graph document; anything that is not a mapping becomes an empty graph. Non-mapping nodes are dropped. */
export function coerceGraphDoc(value: unknown): GraphDoc {
  const r = isRecord(value) ? value : {};
  const nodes: GraphNode[] = [];
  const graph: GraphDoc = { description: text(own(r, 'description')) ?? '', nodes };
  if (own(r, 'kind') === MAP_KIND) graph.kind = MAP_KIND;
  const extra = extraOf(r, GRAPH_KEYS);
  if (extra) graph.extra = extra;
  settleMapKind(graph);
  const rawNodes = own(r, 'nodes');
  if (Array.isArray(rawNodes)) {
    for (const item of rawNodes) {
      const node = coerceGraphNode(item, isMap(graph));
      if (node) nodes.push(node);
    }
  }
  return graph;
}

/** Coerce a node type definition (the four core fields default to ""; null / missing port lists are omitted). */
export function coerceNodeTypeDef(value: unknown): NodeTypeDef {
  const r = isRecord(value) ? value : {};
  const def: NodeTypeDef = { function: '', approach: '', deliverables: '', preconditions: '' };
  for (const key of CORE_FIELDS) def[key] = text(own(r, key)) ?? '';
  for (const key of NODE_TYPE_HINTS) {
    const t = text(own(r, key));
    if (t !== undefined) def[key] = t;
  }
  for (const key of ['inputs', 'outputs'] as const) {
    const v = own(r, key);
    if (v !== undefined && v !== null) def[key] = portList(v, portSpec, (name) => ({ name }));
  }
  const hint = attachmentHint(own(r, 'attachments'));
  if (hint) def.attachments = hint;
  const extra = extraOf(r, NODE_TYPE_KEYS);
  if (extra) def.extra = extra;
  return def;
}

/** Coerce `.hlg` contents with the parseHlgYaml defaults (halugraph "0.0.0", name "", description "", main "main"). */
export function coerceHlgFile(value: unknown): HlgFile {
  const r = isRecord(value) ? value : {};
  const hlg: HlgFile = {
    halugraph: text(own(r, 'halugraph')) ?? '0.0.0',
    name: text(own(r, 'name')) ?? '',
    description: text(own(r, 'description')) ?? '',
    main: text(own(r, 'main')) ?? 'main',
  };
  const created = text(own(r, 'created'));
  if (created !== undefined) hlg.created = created;
  const extra = extraOf(r, HLG_KEYS);
  if (extra) hlg.extra = extra;
  return hlg;
}
