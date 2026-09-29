/**
 * Full-text search over the documentation (and the generated node reference): pages are split into
 * sections at headings, a section matches when it contains every query term (case-insensitive,
 * literal), ranked by where the terms occur (title > heading > body).
 */
import { extractHeadings, plainText, type DocPage } from './pages';

export interface SearchSection {
  heading: string;
  /** Anchor id of the heading (null for text before the first heading). */
  anchor: string | null;
  /** Plain text of the section body. */
  text: string;
}

export interface SearchDoc {
  page: string;
  title: string;
  sections: SearchSection[];
}

export interface SearchHit {
  page: string;
  title: string;
  heading: string;
  anchor: string | null;
  /** A short excerpt around the first match. */
  snippet: string;
  /** [start, end) ranges of matched terms inside `snippet`. */
  matches: Array<[number, number]>;
  score: number;
}

/** Markdown block → plain text on one line (headings, lists, quotes, tables, emphasis removed). */
export function markdownToText(md: string): string {
  const lines = md.split(/\r?\n/).map((line) => {
    if (/^\s*(`{3,}|~{3,})/.test(line)) return '';
    if (/^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(line)) return '';
    const l = line
      .replace(/^\s{0,3}#{1,6}\s+/, '')
      .replace(/^\s*>\s?/, '')
      .replace(/^\s*([-*+]|\d+[.)])\s+/, '')
      .replace(/\|/g, ' ');
    return plainText(l);
  });
  return lines.join(' ').replace(/\s+/g, ' ').trim();
}

/** Split a page into searchable sections. */
export function indexPage(page: Pick<DocPage, 'id' | 'title' | 'markdown'>): SearchDoc {
  const lines = page.markdown.split(/\r?\n/);
  const headings = extractHeadings(page.markdown);
  const sections: SearchSection[] = [];
  const firstLine = headings.length ? headings[0].line : lines.length + 1;
  const intro = markdownToText(lines.slice(0, firstLine - 1).join('\n'));
  if (intro) sections.push({ heading: page.title, anchor: null, text: intro });
  headings.forEach((h, i) => {
    const end = i + 1 < headings.length ? headings[i + 1].line - 1 : lines.length;
    sections.push({ heading: h.text, anchor: h.id, text: markdownToText(lines.slice(h.line, end).join('\n')) });
  });
  return { page: page.id, title: page.title, sections };
}

/**
 * A crude English stem so "rewire" finds "rewiring", "wires" finds "wire" and "compile" finds
 * "compiling": drops one common suffix while at least four letters remain.
 */
export function stem(term: string): string {
  if (!/^\p{L}+$/u.test(term)) return term; // "ctrl+s", "f5", "#7e57c2" stay exact
  for (const suffix of ['ing', 'ed', 'es', 'e', 's']) {
    if (term.length - suffix.length >= 4 && term.endsWith(suffix)) {
      const base = term.slice(0, -suffix.length);
      // "dragging" → "dragg" → "drag"
      return (suffix === 'ing' || suffix === 'ed') && /([^aeiou])\1$/.test(base) ? base.slice(0, -1) : base;
    }
  }
  return term;
}

function terms(query: string): string[] {
  return [...new Set(query.toLowerCase().split(/\s+/).filter((t) => t.length > 0).map(stem))];
}

function countOf(haystack: string, needle: string): number {
  let n = 0;
  for (let i = haystack.indexOf(needle); i !== -1; i = haystack.indexOf(needle, i + needle.length)) n++;
  return n;
}

const SNIPPET_BEFORE = 40;
const SNIPPET_LENGTH = 160;

function snippetFor(text: string, lower: string, ts: string[]): { snippet: string; matches: Array<[number, number]> } {
  let first = -1;
  for (const t of ts) {
    const i = lower.indexOf(t);
    if (i !== -1 && (first === -1 || i < first)) first = i;
  }
  let start = Math.max(0, first - SNIPPET_BEFORE);
  if (start > 0) {
    const space = text.lastIndexOf(' ', start);
    if (space !== -1 && start - space < 15) start = space + 1;
  }
  const end = Math.min(text.length, start + SNIPPET_LENGTH);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < text.length ? '…' : '';
  const body = text.slice(start, end);
  const lowerBody = lower.slice(start, end);
  const matches: Array<[number, number]> = [];
  for (const t of ts) {
    for (let i = lowerBody.indexOf(t); i !== -1; i = lowerBody.indexOf(t, i + t.length)) {
      matches.push([prefix.length + i, prefix.length + i + t.length]);
    }
  }
  matches.sort((a, b) => a[0] - b[0]);
  return { snippet: prefix + body + suffix, matches };
}

/** Search the index; hits are sorted by score (then document order). */
export function searchDocs(index: readonly SearchDoc[], query: string, limit = 50): SearchHit[] {
  const ts = terms(query);
  if (ts.length === 0) return [];
  const hits: Array<SearchHit & { order: number }> = [];
  let order = 0;
  for (const doc of index) {
    const title = doc.title.toLowerCase();
    for (const s of doc.sections) {
      order++;
      const heading = s.heading.toLowerCase();
      const body = s.text.toLowerCase();
      if (!ts.every((t) => heading.includes(t) || body.includes(t) || title.includes(t))) continue;
      if (!ts.some((t) => heading.includes(t) || body.includes(t))) continue;
      let score = 0;
      for (const t of ts) {
        if (title.includes(t)) score += s.anchor === null || s.heading === doc.title ? 12 : 3;
        if (heading.includes(t)) score += heading === t ? 20 : 10;
        score += Math.min(countOf(body, t), 5);
      }
      const src = body.length ? s.text : s.heading;
      const { snippet, matches } = snippetFor(src, src.toLowerCase(), ts);
      hits.push({ page: doc.page, title: doc.title, heading: s.heading, anchor: s.anchor, snippet, matches, score, order });
    }
  }
  hits.sort((a, b) => b.score - a.score || a.order - b.order);
  return hits.slice(0, limit).map(({ order: _o, ...h }) => h);
}
