/**
 * Clickable project paths in terminal output (spec §11): a path that names a graph file
 * (`graphs/<name>.yml|.yaml`) or a node type file (`nodes/<name>.yaml|.yml`) of THIS project opens it.
 * The path may be relative to the project root (`graphs/x.yml`, `./nodes/ui/button.yaml`) or absolute
 * under the project root, with `/` or `\` separators, and may carry a `:line:col` suffix. Paths into
 * other folders (a compile snapshot's `input/graphs/…`) and names the project does not have are not
 * links. URLs are handled by xterm's web-links addon.
 */

export type ProjectLinkKind = 'graph' | 'node';

export interface ProjectLink {
  kind: ProjectLinkKind;
  /** Graph / node type name (`/`-separated). */
  name: string;
  /** String offsets in the line: [start, end). */
  start: number;
  end: number;
  /** The matched text. */
  text: string;
}

export interface ProjectLinkContext {
  graphs: ReadonlySet<string>;
  nodeTypes: ReadonlySet<string>;
  /** The project root on the server's disk (absolute paths under it are links too). */
  root?: string | null;
}

// A path-ish token: no whitespace, quotes or brackets. Name segments: letters, marks, digits, _ - .
const TOKEN = /[^\s'"`()<>[\]{}|,;]+/gu;
const PROJECT_FILE = /^(graphs|nodes)[\\/]((?:[\p{L}\p{M}\p{N}_.-]+[\\/])*[\p{L}\p{M}\p{N}_.-]+)\.(ya?ml)$/u;

const norm = (p: string) => p.replace(/\\/g, '/');

/** Strip a trailing `:line[:col]` and sentence punctuation from a token. */
function trimSuffix(token: string): string {
  let t = token.replace(/(?::\d+){1,2}:?$/, '');
  t = t.replace(/[.:!?]+$/, '');
  return t;
}

/** `rel` when `path` is the project root + a separator + rel (either separator; case-insensitive on Windows-like roots). */
function relativeToRoot(path: string, root: string | null | undefined): string | null {
  const p = norm(path);
  if (p.startsWith('./')) return p.slice(2);
  if (!/^(\/|[A-Za-z]:\/|~\/)/.test(p)) return p; // relative: taken as relative to the project root
  if (!root) return null;
  const r = norm(root).replace(/\/+$/, '');
  const windowsLike = /^[A-Za-z]:\//.test(r);
  const head = p.slice(0, r.length + 1);
  const same = windowsLike ? head.toLowerCase() === `${r}/`.toLowerCase() : head === `${r}/`;
  return same ? p.slice(r.length + 1) : null;
}

/** Every project link in one line of terminal text, left to right. */
export function findProjectLinks(line: string, ctx: ProjectLinkContext): ProjectLink[] {
  const out: ProjectLink[] = [];
  for (const m of line.matchAll(TOKEN)) {
    const raw = m[0];
    const start = m.index ?? 0;
    const path = trimSuffix(raw);
    const rel = relativeToRoot(path, ctx.root);
    if (rel === null) continue;
    const f = PROJECT_FILE.exec(rel);
    if (!f) continue;
    const kind: ProjectLinkKind = f[1] === 'graphs' ? 'graph' : 'node';
    const name = norm(f[2]);
    if (!(kind === 'graph' ? ctx.graphs : ctx.nodeTypes).has(name)) continue;
    out.push({ kind, name, start, end: start + path.length, text: path });
  }
  return out;
}

/** One buffer cell: its characters ('' for the second half of a wide character) and width. */
export interface CellLike {
  chars: string;
  width: number;
}

/**
 * Map string offsets of a line (as `translateToString` builds it) to 1-based cell columns: wide
 * characters (CJK, emoji) take two cells but one or two UTF-16 units. Returns `columnOf(offset)`.
 */
export function columnMapper(cells: readonly CellLike[]): (offset: number) => number {
  const starts: number[] = []; // string offset → 0-based column (one cell = one column)
  cells.forEach((cell, col) => {
    if (cell.width === 0) return; // the second half of a wide character
    const chars = cell.chars === '' ? ' ' : cell.chars;
    for (let i = 0; i < chars.length; i++) starts.push(col);
  });
  return (offset: number) => {
    if (offset < starts.length) return starts[Math.max(0, offset)] + 1;
    return (starts.length ? starts[starts.length - 1] : -1) + 2 + (offset - starts.length);
  };
}
