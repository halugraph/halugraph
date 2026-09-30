/**
 * Naming rules for graphs, node types, node ids and files.
 * Graph / node-type names are slash-separated paths relative to graphs/ or nodes/ without extension.
 */

/** Allowed chars per path segment of a graph / node type name: /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/ (no "..", no empty segments, no leading/trailing "/", no extension required). */
export const NAME_SEGMENT_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
/** Node instance ids: /^[A-Za-z_][A-Za-z0-9_-]*$/ (no dots — dots separate node and port in links). */
export const NODE_ID_RE = /^[A-Za-z_][A-Za-z0-9_-]*$/;

export const GRAPH_EXTENSIONS = ['.yml', '.yaml'] as const; // new graphs are written as .yml
export const NODE_EXTENSIONS = ['.yaml', '.yml'] as const; // new node types are written as .yaml

/**
 * Reserved: matches the regexes, but assigning it as a key of a plain object (`graphs[name] = …`) sets the
 * prototype instead of adding an entry, so such a graph / node would silently vanish from records.
 */
const RESERVED_NAME = '__proto__';

/**
 * True when `name` is a valid graph / node type name (see NAME_SEGMENT_RE). Segments "." and ".." are
 * invalid, and so is ".." anywhere inside the name (keeps names unambiguous and traversal-proof).
 * A "__proto__" segment is reserved.
 */
export function isValidEntityName(name: string): boolean {
  if (typeof name !== 'string' || name === '' || name.includes('..')) return false;
  return name.split('/').every((segment) => segment !== RESERVED_NAME && NAME_SEGMENT_RE.test(segment));
}

/** True when `id` is a valid node id (NODE_ID_RE; "__proto__" is reserved). */
export function isValidNodeId(id: string): boolean {
  return typeof id === 'string' && id !== RESERVED_NAME && NODE_ID_RE.test(id);
}

/**
 * Sanitize arbitrary text into a node id base: every character outside [A-Za-z0-9_-] becomes "_"
 * (one "_" per code point), and a leading digit or dash gets an "n" prefix. Empty input → "node".
 */
export function sanitizeNodeIdBase(text: string): string {
  const cleaned = Array.from(text, (ch) => (/^[A-Za-z0-9_-]$/.test(ch) ? ch : '_')).join('');
  if (cleaned === '') return 'node';
  return /^[0-9-]/.test(cleaned) ? `n${cleaned}` : cleaned;
}

/**
 * Suggest a fresh node id for a new instance of `type`: last path segment of the type,
 * sanitized to NODE_ID_RE (invalid chars → "_", leading digit → prefixed "n"), followed by the
 * smallest positive integer that makes it unique among `existingIds`.
 * e.g. ("ui/slider", ["slider1"]) → "slider2"; ("graph-input", []) → "graph-input1".
 */
export function suggestNodeId(type: string, existingIds: Iterable<string>): string {
  const base = sanitizeNodeIdBase(lastSegment(typeof type === 'string' ? type : ''));
  const taken = new Set(existingIds);
  for (let n = 1; ; n++) {
    const candidate = `${base}${n}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/** Make `base` unique among `existing` by appending 2, 3, … (returns base itself if free). */
export function uniqueName(base: string, existing: Iterable<string>): string {
  const taken = new Set(existing);
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) {
    const candidate = `${base}${n}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/**
 * Entity name from a path relative to graphs/ or nodes/: strips .yml/.yaml and normalizes "\\" to "/".
 * A leading "./" is dropped. Returns null for other extensions and for an empty name.
 */
export function entityNameFromRelPath(relPath: string): string | null {
  let path = relPath.replace(/\\/g, '/');
  while (path.startsWith('./')) path = path.slice(2);
  const ext = GRAPH_EXTENSIONS.find((e) => path.endsWith(e));
  if (!ext) return null;
  const name = path.slice(0, -ext.length);
  if (name === '' || name.endsWith('/')) return null;
  return name;
}

/** Display title of a type / graph name: last segment ("audio/dac" → "dac"). Trailing slashes are ignored. */
export function lastSegment(name: string): string {
  const segments = name.split('/').filter((s) => s !== '');
  return segments.length ? segments[segments.length - 1] : '';
}

/**
 * Default palette category for a node type name: first folder segment title-cased ("audio/dac" → "Audio",
 * "ui/slider" → "UI"), "Core" for root-level types. Two-letter segments are upper-cased. Otherwise words
 * separated by "-" or "_" are capitalized individually and joined with a space ("my-stuff/x" → "My Stuff").
 */
export function defaultCategory(typeName: string): string {
  const slash = typeName.indexOf('/');
  const folder = slash > 0 ? typeName.slice(0, slash) : '';
  const words = folder.split(/[-_]+/).filter((w) => w !== '');
  if (words.length === 0) return 'Core';
  if (folder.length === 2) return folder.toUpperCase();
  return words.map((w) => w[0].toUpperCase() + w.slice(1)).join(' ');
}

/** Windows device names: a file or folder named like this (with any extension) cannot be used there. */
export const WINDOWS_RESERVED_NAMES: readonly string[] = ['con', 'prn', 'aux', 'nul', ...[0, 1, 2, 3, 4, 5, 6, 7, 8, 9].flatMap((i) => [`com${i}`, `lpt${i}`])];

/**
 * Why a graph / node type name (already valid by names.ts) cannot be stored on Windows, or null: a
 * segment that is a reserved device name — alone or before an extension (`con`, `Aux.v2`, `synth/nul`) —
 * or that ends in a dot (a folder `a.` is `a` there). vibegraph refuses such names when they are
 * created, on every platform, so a project stays portable (like names differing only in case).
 */
export function nonPortableNameProblem(name: string): string | null {
  for (const seg of name.split('/')) {
    const stem = seg.split('.')[0].toLowerCase();
    if (WINDOWS_RESERVED_NAMES.includes(stem)) return `"${seg}" is a reserved device name on Windows`;
    if (seg.endsWith('.')) return `"${seg}" ends with a dot, which Windows drops`;
  }
  return null;
}
