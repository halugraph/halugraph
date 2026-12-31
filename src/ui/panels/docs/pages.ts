/**
 * The user documentation pages (docs/user/*.md, bundled at build time) and the pure helpers the
 * Docs panel needs: page order and titles, heading anchors (GitHub-compatible slugs, so links work
 * both here and on GitHub), and link routing (`page.md#anchor`, `docs:page`, `node:<type>`,
 * `graph:<name>`, `atto:<program>`, external URLs).
 */

/** Id of the generated "Node reference" page (built from the project's node types, not a file). */
export const NODE_REFERENCE_PAGE = 'node-reference';

/** Page order: index first, then the guide in reading order. Pages not listed follow alphabetically. */
export const PAGE_ORDER: readonly string[] = [
  'index',
  'getting-started',
  'concepts',
  'editor',
  'attachments',
  'keyboard-and-mouse',
  'agent',
  'terminal-and-agents',
  'compiling-and-preview',
  'node-library',
  'subgraphs',
  'programs',
  'file-formats',
  'git-and-history',
  'cloud',
  'troubleshooting',
  'faq',
];

export interface DocHeading {
  depth: number;
  /** Plain text (inline markdown removed). */
  text: string;
  /** Anchor id, unique within the page. */
  id: string;
  /** 1-based source line. */
  line: number;
}

export interface DocPage {
  id: string;
  title: string;
  markdown: string;
  headings: DocHeading[];
}

/** "…/docs/user/getting-started.md" → "getting-started". */
export function pageIdFromPath(path: string): string {
  const file = path.split(/[\\/]/).pop() ?? path;
  return file.replace(/\.md$/i, '');
}

/** GitHub-style anchor: lower case, punctuation removed (letters, digits, `_`, `-` kept), spaces → `-`. */
export function slugify(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, '')
    .replace(/ /g, '-');
}

/** Inline markdown → plain text (code spans, emphasis, links, images, strikethrough, escapes). */
export function plainText(md: string): string {
  return md
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/(`+)(.+?)\1/g, (_m, _f, code: string) => code.trim())
    .replace(/(\*\*|__)(?=\S)(.+?)(?<=\S)\1/g, '$2')
    .replace(/(^|[^\w*])\*(?=\S)(.+?)(?<=\S)\*(?!\w)/g, '$1$2')
    .replace(/(^|[^\w])_(?=\S)(.+?)(?<=\S)_(?!\w)/g, '$1$2')
    .replace(/~~(.+?)~~/g, '$1')
    .replace(/\\([\\`*_{}[\]()#+\-.!|~<>])/g, '$1')
    .trim();
}

/** Headings of a markdown document (ATX `#` headings outside code fences) with unique anchor ids. */
export function extractHeadings(markdown: string): DocHeading[] {
  const out: DocHeading[] = [];
  const seen = new Map<string, number>();
  let fence: string | null = null;
  const lines = markdown.split(/\r?\n/);
  lines.forEach((raw, i) => {
    const fenceMatch = /^\s{0,3}(`{3,}|~{3,})/.exec(raw);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (fence === null) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length) fence = null;
      return;
    }
    if (fence !== null) return;
    const m = /^\s{0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/.exec(raw);
    if (!m) return;
    const text = plainText(m[2]);
    const base = slugify(text);
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    out.push({ depth: m[1].length, text, id: n === 0 ? base : `${base}-${n}`, line: i + 1 });
  });
  return out;
}

/** "getting-started" → "Getting started". */
function humanize(id: string): string {
  const s = id.replace(/[-_]+/g, ' ').trim();
  return s ? s[0].toUpperCase() + s.slice(1) : id;
}

/** Title of a page: its first level-1 heading, else the humanized id. */
export function titleOf(markdown: string, fallbackId: string): string {
  const h1 = extractHeadings(markdown).find((h) => h.depth === 1);
  return h1?.text || humanize(fallbackId);
}

/** Build ordered pages from `{ path: markdown }` (the import.meta.glob result). */
export function buildPages(raw: Record<string, string>): DocPage[] {
  const pages = Object.entries(raw).map(([path, markdown]) => {
    const id = pageIdFromPath(path);
    return { id, title: titleOf(markdown, id), markdown, headings: extractHeadings(markdown) };
  });
  const rank = (id: string) => {
    const i = PAGE_ORDER.indexOf(id);
    return i === -1 ? PAGE_ORDER.length : i;
  };
  return pages.sort((a, b) => rank(a.id) - rank(b.id) || a.id.localeCompare(b.id));
}

export type DocLink =
  | { kind: 'page'; page: string; anchor?: string }
  | { kind: 'node'; name: string }
  | { kind: 'graph'; name: string }
  /** *(atto view)* An atto program: `atto:example:tour`. */
  | { kind: 'atto'; name: string }
  | { kind: 'external'; href: string }
  | { kind: 'unknown'; href: string };

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function pageTarget(id: string, anchor: string | undefined, pages: ReadonlySet<string>, href: string): DocLink {
  if (!id || !(pages.has(id) || id === NODE_REFERENCE_PAGE)) return { kind: 'unknown', href };
  return anchor ? { kind: 'page', page: id, anchor } : { kind: 'page', page: id };
}

/**
 * Where a link in a docs page points. `current` is the page it appears on (for `#anchor` links);
 * `pages` are the known page ids (the generated node reference is always known).
 */
export function resolveDocLink(href: string, current: string, pages: ReadonlySet<string>): DocLink {
  const h = href.trim();
  if (h === '') return { kind: 'unknown', href };
  if (h.startsWith('#')) return { kind: 'page', page: current, anchor: safeDecode(h.slice(1)) };
  const scheme = /^([a-z][a-z0-9+.-]*):(.*)$/i.exec(h);
  if (scheme) {
    const [, s, rest] = scheme;
    switch (s.toLowerCase()) {
      case 'http':
      case 'https':
      case 'mailto':
        return { kind: 'external', href: h };
      case 'docs': {
        const [id, anchor] = rest.split('#', 2);
        return pageTarget(safeDecode(id), anchor ? safeDecode(anchor) : undefined, pages, href);
      }
      case 'node':
        return rest ? { kind: 'node', name: safeDecode(rest) } : { kind: 'unknown', href };
      case 'graph':
        return rest ? { kind: 'graph', name: safeDecode(rest) } : { kind: 'unknown', href };
      case 'atto':
        return rest ? { kind: 'atto', name: safeDecode(rest) } : { kind: 'unknown', href };
      default:
        return { kind: 'unknown', href };
    }
  }
  const [pathPart, anchor] = h.split('#', 2);
  const path = safeDecode(pathPart).replace(/^\.\//, '');
  if (path.includes('/') || path.includes('\\') || !/\.md$/i.test(path)) return { kind: 'unknown', href };
  return pageTarget(path.replace(/\.md$/i, ''), anchor ? safeDecode(anchor) : undefined, pages, href);
}
