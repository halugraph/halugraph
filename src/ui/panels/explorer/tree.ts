/**
 * Pure helpers for the Explorer trees: folders derived from slash names, the visible (flattened) rows,
 * keyboard navigation, type-ahead, name normalization / validation and move / folder-rename plans.
 *
 * Folders are virtual: they exist because some name contains a `/`. A graph `synth` and a folder
 * `synth/` (from `synth/voice`) can coexist, so row ids carry the row kind.
 */
import { caseCollision, collisionMessage } from '../../state/names';
import { isValidEntityName, lastSegment } from '../../../shared/names';

export interface FolderNode {
  kind: 'folder';
  /** Folder path, e.g. "examples/lib". */
  path: string;
  /** Last segment. */
  name: string;
  children: TreeNode[];
  /** Number of leaves anywhere below. */
  leafCount: number;
}

export interface LeafNode {
  kind: 'leaf';
  /** The entity name, e.g. "examples/lib/voice". */
  path: string;
  name: string;
}

export type TreeNode = FolderNode | LeafNode;

/** One visible row of a flattened tree. */
export interface Row {
  id: string;
  kind: 'folder' | 'leaf';
  path: string;
  name: string;
  depth: number;
  /** Path of the containing folder ('' = root). */
  parentPath: string;
  /** Folders: expanded? (always false for leaves). */
  expanded: boolean;
  /** Folders: leaves below (0 for leaves). */
  leafCount: number;
}

export type EntityWhat = 'graph' | 'node type' | 'folder';

/** Stable row id: `d:<path>` for folders, `f:<path>` for leaves. */
export function rowId(kind: 'folder' | 'leaf', path: string): string {
  return `${kind === 'folder' ? 'd' : 'f'}:${path}`;
}

/** "a/b/c" → "a/b"; "a" → "". */
export function parentPath(path: string): string {
  const i = path.lastIndexOf('/');
  return i === -1 ? '' : path.slice(0, i);
}

/** Join a folder path ('' = root) and a name. */
export function joinPath(folder: string, name: string): string {
  return folder ? `${folder}/${name}` : name;
}

/** Folder paths containing `path`, outermost first ("a/b/c" → ["a", "a/b"]). */
export function ancestorsOf(path: string): string[] {
  const parts = path.split('/');
  const out: string[] = [];
  for (let i = 1; i < parts.length; i++) out.push(parts.slice(0, i).join('/'));
  return out;
}

/** Case-insensitive natural order, with a deterministic tie-break for case variants. */
export function compareNames(a: string, b: string): number {
  const c = a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
  if (c !== 0) return c;
  return a < b ? -1 : a > b ? 1 : 0;
}

function sortNodes(nodes: TreeNode[]): TreeNode[] {
  return nodes.sort((x, y) => (x.kind !== y.kind ? (x.kind === 'folder' ? -1 : 1) : compareNames(x.name, y.name)));
}

/** Build the folder tree for a list of names (folders first, then leaves; each sorted by compareNames). */
export function buildTree(names: readonly string[]): TreeNode[] {
  const root: FolderNode = { kind: 'folder', path: '', name: '', children: [], leafCount: 0 };
  const folders = new Map<string, FolderNode>([['', root]]);
  const folderFor = (path: string): FolderNode => {
    const existing = folders.get(path);
    if (existing) return existing;
    const parent = folderFor(parentPath(path));
    const f: FolderNode = { kind: 'folder', path, name: lastSegment(path), children: [], leafCount: 0 };
    parent.children.push(f);
    folders.set(path, f);
    return f;
  };
  for (const name of new Set(names)) {
    if (!name) continue;
    folderFor(parentPath(name)).children.push({ kind: 'leaf', path: name, name: lastSegment(name) });
    for (const a of ['', ...ancestorsOf(name)]) folderFor(a).leafCount++;
  }
  for (const f of folders.values()) sortNodes(f.children);
  return root.children;
}

/** Visible rows: children of expanded folders only. */
export function flattenTree(nodes: readonly TreeNode[], expanded: ReadonlySet<string>, depth = 0, parent = ''): Row[] {
  const out: Row[] = [];
  for (const n of nodes) {
    const isOpen = n.kind === 'folder' && expanded.has(n.path);
    out.push({
      id: rowId(n.kind, n.path),
      kind: n.kind,
      path: n.path,
      name: n.name,
      depth,
      parentPath: parent,
      expanded: isOpen,
      leafCount: n.kind === 'folder' ? n.leafCount : 0,
    });
    if (n.kind === 'folder' && isOpen) out.push(...flattenTree(n.children, expanded, depth + 1, n.path));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Names
// ---------------------------------------------------------------------------

/** Clean up typed input: trim (also around "/"), "\" → "/", no leading/trailing/double slashes, no .yml/.yaml. */
export function normalizeNameInput(text: string): string {
  return text
    .replace(/\\/g, '/')
    .split('/')
    .map((s) => s.trim())
    .filter((s) => s !== '')
    .join('/')
    .replace(/\.ya?ml$/i, '');
}

const WINDOWS_RESERVED = new Set(['con', 'prn', 'aux', 'nul', ...Array.from({ length: 9 }, (_, i) => `com${i + 1}`), ...Array.from({ length: 9 }, (_, i) => `lpt${i + 1}`)]);
const MAX_SEGMENT = 100;
const ALLOWED_CHAR = /^[A-Za-z0-9_.-]$/;

/** Turn arbitrary text into a plausible valid name ("my synth" → "my-synth"); may return ''. */
export function suggestValidName(text: string): string {
  return normalizeNameInput(text)
    .split('/')
    .map((seg) =>
      seg
        .replace(/\s+/g, '-')
        .replace(/[^A-Za-z0-9_.-]/g, '')
        .replace(/-{2,}/g, '-')
        .replace(/\.{2,}/g, '.')
        .replace(/^[.-]+|[.-]+$/g, ''),
    )
    .filter((s) => s !== '')
    .join('/');
}

function formatProblem(name: string): string | null {
  if (name === '') return 'Enter a name.';
  if (name.includes('..')) return 'Names can’t contain “..”.';
  for (const seg of name.split('/')) {
    if (seg.length > MAX_SEGMENT) return `That name is too long (at most ${MAX_SEGMENT} characters per part).`;
    if (seg === '__proto__') return '“__proto__” is reserved — pick another name.';
    if (WINDOWS_RESERVED.has(seg.split('.')[0].toLowerCase())) return `“${seg}” is a reserved file name on Windows — pick another name.`;
    if (/\s/.test(seg)) {
      const fix = suggestValidName(name);
      return `Names can’t contain spaces${fix ? ` — try “${fix}”` : ''}.`;
    }
    const bad = Array.from(seg).find((ch) => !ALLOWED_CHAR.test(ch));
    if (bad !== undefined) return `Names can’t contain “${bad}” — use letters, digits, “-”, “_” and “.” (and “/” for folders).`;
    if (/^[.-]/.test(seg)) return 'Each part of a name must start with a letter, a digit or “_”.';
    if (seg.endsWith('.')) return 'A name can’t end with “.”.';
  }
  return isValidEntityName(name) ? null : 'That is not a valid name.';
}

/**
 * Validate a (normalized) name for a new or renamed entity. Returns an artist-friendly error or null.
 * Collisions are case-insensitive (files must survive case-insensitive file systems); names listed in
 * `ignore` (the entity being renamed) only match exactly, so a case-only rename is refused too.
 */
export function checkName(
  name: string,
  taken: readonly string[],
  what: EntityWhat,
  opts: { ignore?: readonly string[]; pending?: readonly string[] } = {},
): string | null {
  const problem = formatProblem(name);
  if (problem) return problem;
  const lower = name.toLowerCase();
  const ignore = opts.ignore ?? [];
  for (const t of taken) {
    if (t.toLowerCase() !== lower) continue;
    if (ignore.includes(t)) {
      if (t === name) continue;
      return `Only the letter case differs from “${t}” — that can’t be saved reliably on every system. Pick a different name.`;
    }
    return `A ${what} named “${t}” already exists${t !== name ? ' (names are not case-sensitive)' : ''}.`;
  }
  // Folders whose spelling differs only in case (`synth/pad` next to `Synth/voice`), and case variants
  // of pending deletes (the same save would delete them) — state/names.ts, like the server.
  const clash = caseCollision(name, [...taken, ...(opts.pending ?? [])], { ignore });
  return clash ? collisionMessage(clash, name, what) : null;
}

/** `folder/base`, or `folder/base2`, `folder/base3`… — the first that is free (case-insensitively). */
export function uniqueChildName(folder: string, base: string, taken: readonly string[]): string {
  const lower = new Set(taken.map((t) => t.toLowerCase()));
  const first = joinPath(folder, base);
  if (!lower.has(first.toLowerCase())) return first;
  for (let i = 2; ; i++) {
    const candidate = joinPath(folder, `${base}${i}`);
    if (!lower.has(candidate.toLowerCase())) return candidate;
  }
}

export type Plan = { pairs: Array<[string, string]> } | { error: string };

/** Rename folder `from` → `to`: every name under it moves along. Validates format and collisions. */
export function planFolderRename(all: readonly string[], from: string, to: string, what: EntityWhat): Plan {
  if (to === from) return { pairs: [] };
  const problem = formatProblem(to);
  if (problem) return { error: problem };
  if (to.startsWith(`${from}/`)) return { error: 'Can’t move a folder into itself.' };
  if (to.toLowerCase() === from.toLowerCase()) {
    return { error: `Only the letter case differs from “${from}” — that can’t be saved reliably on every system. Pick a different name.` };
  }
  const prefix = `${from}/`;
  const pairs: Array<[string, string]> = all.filter((n) => n.startsWith(prefix)).map((n) => [n, `${to}/${n.slice(prefix.length)}`]);
  const moving = new Set(pairs.map(([s]) => s));
  const staying = all.filter((n) => !moving.has(n));
  const others = new Map(staying.map((n) => [n.toLowerCase(), n]));
  for (const [, target] of pairs) {
    const clash = others.get(target.toLowerCase());
    if (clash !== undefined) return { error: `A ${what} named “${clash}” already exists.` };
    const folderClash = caseCollision(target, staying);
    if (folderClash) return { error: collisionMessage(folderClash, target, what) };
  }
  return { pairs };
}

/** Move a leaf or a folder into `targetFolder` ('' = root). No pairs = nothing to do. */
export function planMove(all: readonly string[], source: { kind: 'folder' | 'leaf'; path: string }, targetFolder: string, what: EntityWhat): Plan {
  if (source.kind === 'leaf') {
    const to = joinPath(targetFolder, lastSegment(source.path));
    if (to === source.path) return { pairs: [] };
    const err = checkName(to, all, what, { ignore: [source.path] });
    return err ? { error: err } : { pairs: [[source.path, to]] };
  }
  if (targetFolder === source.path || targetFolder === parentPath(source.path)) return { pairs: [] };
  if (targetFolder.startsWith(`${source.path}/`)) return { error: 'Can’t move a folder into itself.' };
  return planFolderRename(all, source.path, joinPath(targetFolder, lastSegment(source.path)), what);
}

// ---------------------------------------------------------------------------
// Keyboard
// ---------------------------------------------------------------------------

export interface NavResult {
  active?: number;
  expand?: string;
  collapse?: string;
}

const PAGE = 10;

/**
 * Tree keyboard navigation (WAI-ARIA tree pattern). Returns what to do for `key` at row `active`
 * (-1 = none), `{}` for a handled key with nothing to do, or null when the key is not a nav key.
 */
export function treeNav(rows: readonly Row[], active: number, key: string): NavResult | null {
  const n = rows.length;
  const last = n - 1;
  const cur = active < 0 ? -1 : Math.min(active, last);
  switch (key) {
    case 'ArrowDown':
      return n ? { active: cur < 0 ? 0 : Math.min(cur + 1, last) } : {};
    case 'ArrowUp':
      return n ? { active: cur < 0 ? 0 : Math.max(cur - 1, 0) } : {};
    case 'Home':
      return n ? { active: 0 } : {};
    case 'End':
      return n ? { active: last } : {};
    case 'PageDown':
      return n ? { active: Math.min(Math.max(cur, 0) + PAGE, last) } : {};
    case 'PageUp':
      return n ? { active: Math.max(Math.max(cur, 0) - PAGE, 0) } : {};
    case 'ArrowRight': {
      const row = rows[cur];
      if (!row || row.kind !== 'folder') return {};
      if (!row.expanded) return { expand: row.path };
      const next = rows[cur + 1];
      return next && next.depth > row.depth ? { active: cur + 1 } : {};
    }
    case 'ArrowLeft': {
      const row = rows[cur];
      if (!row) return {};
      if (row.kind === 'folder' && row.expanded) return { collapse: row.path };
      if (!row.parentPath) return {};
      for (let i = cur - 1; i >= 0; i--) if (rows[i].kind === 'folder' && rows[i].path === row.parentPath) return { active: i };
      return {};
    }
    default:
      return null;
  }
}

/**
 * Type-ahead: index of the row whose name starts with `prefix` (case-insensitive), searching from
 * the row after `active` for a single character and from `active` itself for a longer prefix.
 * Wraps around; -1 when nothing matches.
 */
export function typeAhead(rows: readonly Row[], active: number, prefix: string): number {
  const n = rows.length;
  if (!n || !prefix) return -1;
  const p = prefix.toLowerCase();
  const start = Math.max(active, 0) + (prefix.length === 1 ? 1 : 0);
  for (let k = 0; k < n; k++) {
    const i = (start + k) % n;
    if (rows[i].name.toLowerCase().startsWith(p)) return i;
  }
  return -1;
}
