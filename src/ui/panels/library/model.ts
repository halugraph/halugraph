/**
 * The Library's data model (pure): palette entries from the loaded node types, category grouping
 * and search ranking.
 *
 * Search = a fuzzy match of the whole query against the full type name (commands/fuzzy.ts — title
 * matches win: exact > prefix > substring > scattered), OR every word of the query found in the name,
 * category, summary or function text (word starts count more; one-letter words only in the name and
 * category). The better of the two scores wins.
 */
import { fuzzyMatch } from '../../commands/fuzzy';
import { lastSegment } from '../../../shared/names';
import type { NodeTypeDef } from '../../../shared/types';
import type { DocState } from '../../state/store';
import { categoryColor as sharedCategoryColor, nodeTypeCategory } from '../../components/NodeTypeIcon';
import { compareNames, parentPath } from '../explorer/tree';

export interface LibraryEntry {
  /** Full type name, e.g. "audio/oscillator". */
  name: string;
  /** Last segment ("oscillator"). */
  title: string;
  /** Folder ("audio"; '' at the root). */
  folder: string;
  category: string;
  /** One line for the palette (description, else the first sentence of `function`). */
  summary: string;
  def: NodeTypeDef;
}

/** Categories of the seeded library, in palette order. Others follow alphabetically. */
export const CATEGORY_ORDER = ['Core', 'UI', 'Audio', 'Media', 'Graphics', 'Data', 'Math', 'Logic', 'Time', 'Text', 'MIDI', 'Input'];
const ORDER_INDEX = new Map(CATEGORY_ORDER.map((c, i) => [c.toLowerCase(), i]));
const MAX_SUMMARY = 140;

/** Palette order of categories (case-insensitive). */
export function compareCategories(a: string, b: string): number {
  const ia = ORDER_INDEX.get(a.toLowerCase()) ?? Infinity;
  const ib = ORDER_INDEX.get(b.toLowerCase()) ?? Infinity;
  if (ia !== ib) return ia < ib ? -1 : 1;
  return a.localeCompare(b, undefined, { sensitivity: 'base' });
}

function firstLine(text: string): string {
  return (
    text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l !== '') ?? ''
  );
}

function clip(text: string): string {
  return text.length > MAX_SUMMARY ? `${text.slice(0, MAX_SUMMARY - 1)}…` : text;
}

/** One-line summary of a node type. */
export function entrySummary(def: NodeTypeDef): string {
  const desc = firstLine(def.description ?? '');
  if (desc) return clip(desc);
  const fn = firstLine(def.function ?? '');
  const sentence = /^(.+?[.!?])(\s|$)/.exec(fn);
  return clip(sentence ? sentence[1] : fn);
}

/**
 * Entries per definition object (and name): an unchanged doc keeps its entry object, so the memoized
 * rows of the other 70+ types do not re-render while one type is being edited.
 */
const entryCache = new WeakMap<NodeTypeDef, Map<string, LibraryEntry>>();

function entryFor(name: string, def: NodeTypeDef): LibraryEntry {
  let byName = entryCache.get(def);
  if (!byName) entryCache.set(def, (byName = new Map()));
  let e = byName.get(name);
  if (!e) {
    e = { name, title: lastSegment(name), folder: parentPath(name), category: nodeTypeCategory(name, def), summary: entrySummary(def), def };
    byName.set(name, e);
  }
  return e;
}

/** Palette entries for the live node types, in palette order. */
export function libraryEntries(nodeTypes: Record<string, DocState<NodeTypeDef>>, pendingDeletes: readonly string[]): LibraryEntry[] {
  const pending = new Set(pendingDeletes);
  const out: LibraryEntry[] = [];
  for (const [name, st] of Object.entries(nodeTypes)) {
    if (pending.has(name)) continue;
    out.push(entryFor(name, st.doc));
  }
  return out.sort((a, b) => compareCategories(a.category, b.category) || compareNames(a.title, b.title) || compareNames(a.name, b.name));
}

/**
 * Color of a category section: the shared category color (components/NodeTypeIcon `categoryColor` —
 * the palette color, else a stable hue hashed from the name), the same color the canvas, Inspector and
 * Explorer use for types of that category. `_entries` is kept for callers; it does not change the color.
 */
export function categoryColor(category: string, _entries?: readonly LibraryEntry[]): string {
  return sharedCategoryColor(category);
}

export interface CategoryGroup {
  category: string;
  entries: LibraryEntry[];
}

/** Group (already ordered) entries by category, merging case variants. */
export function groupByCategory(entries: readonly LibraryEntry[]): CategoryGroup[] {
  const groups = new Map<string, CategoryGroup>();
  for (const e of entries) {
    const key = e.category.toLowerCase();
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { category: e.category, entries: [] }));
    g.entries.push(e);
  }
  return [...groups.values()].sort((a, b) => compareCategories(a.category, b.category));
}

export interface SearchHit {
  entry: LibraryEntry;
  score: number;
  /** Matched character indices in `entry.name`. */
  nameIndices: number[];
  /** Matched [start, end) ranges in `entry.summary`. */
  summaryRanges: Array<[number, number]>;
}

/** Lower-case keeping the length (see commands/fuzzy.ts), so match offsets index the original text. */
function lower(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) out += text[i].toLowerCase()[0] ?? text[i];
  return out;
}

const WORD_BOUNDARY = /[\s/\-_.:,;()'"“”]/;
/** Shortest query word that is looked up in descriptions / function text. */
const MIN_TEXT_WORD = 2;

/** All occurrences of `needle` in `hay` (lower-cased); `wordStart` when one begins a word. */
function findAll(hay: string, needle: string): { ranges: Array<[number, number]>; wordStart: boolean } {
  const ranges: Array<[number, number]> = [];
  let wordStart = false;
  if (!needle) return { ranges, wordStart };
  for (let i = hay.indexOf(needle); i !== -1; i = hay.indexOf(needle, i + needle.length)) {
    ranges.push([i, i + needle.length]);
    if (i === 0 || WORD_BOUNDARY.test(hay[i - 1])) wordStart = true;
  }
  return { ranges, wordStart };
}

function scoreEntry(e: LibraryEntry, query: string): SearchHit | null {
  const q = lower(query.trim());
  const name = lower(e.name);
  const title = lower(e.title);
  const summary = lower(e.summary);
  const summaryRanges: Array<[number, number]> = [];

  // A: the whole query, fuzzy, against the full name.
  let a: { score: number; indices: number[] } | null = null;
  const m = fuzzyMatch(query, e.name);
  if (m) {
    const compact = q.replace(/\s+/g, '');
    const bonus = title === compact || name === compact ? 300 : title.startsWith(compact) ? 200 : name.includes(compact) ? 100 : 0;
    a = { score: m.score * 3 + bonus, indices: m.indices };
  }

  // B: every word somewhere (name, category, summary, function).
  let b: { score: number; indices: number[] } | null = { score: 0, indices: [] };
  const category = lower(e.category);
  const fn = lower(e.def.function ?? '');
  for (const word of q.split(/\s+/).filter((w) => w !== '')) {
    // A single letter is found in almost every description: it only counts in names and categories.
    const inText = word.length >= MIN_TEXT_WORD;
    const inName = findAll(name, word);
    const inSummary = inText ? findAll(summary, word) : { ranges: [], wordStart: false };
    summaryRanges.push(...inSummary.ranges);
    let best = 0;
    if (inName.ranges.length) {
      best = Math.max(best, inName.wordStart ? 120 : 100);
      if (b) for (const [s, end] of inName.ranges) for (let i = s; i < end; i++) b.indices.push(i);
    }
    if (category.startsWith(word)) best = Math.max(best, 60);
    else if (category.includes(word)) best = Math.max(best, 40);
    if (inSummary.ranges.length) best = Math.max(best, inSummary.wordStart ? 70 : 35);
    const inFn = inText ? findAll(fn, word) : { ranges: [], wordStart: false };
    if (inFn.ranges.length) best = Math.max(best, inFn.wordStart ? 40 : 15);
    if (best === 0) {
      b = null;
      break;
    }
    if (b) b.score += best;
  }

  const winner = a && (!b || a.score >= b.score) ? a : b;
  if (!winner) return null;
  const indices = [...new Set(winner.indices)].sort((x, y) => x - y);
  summaryRanges.sort((x, y) => x[0] - y[0]);
  return { entry: e, score: winner.score, nameIndices: indices, summaryRanges };
}

/** Ranked search (best first, library order for ties). Empty query → []. */
export function searchLibrary(entries: readonly LibraryEntry[], query: string): SearchHit[] {
  if (query.trim() === '') return [];
  const hits: Array<SearchHit & { order: number }> = [];
  entries.forEach((e, order) => {
    const hit = scoreEntry(e, query);
    if (hit) hits.push({ ...hit, order });
  });
  hits.sort((x, y) => y.score - x.score || x.order - y.order);
  return hits.map(({ order: _order, ...h }) => h);
}
