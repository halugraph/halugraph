/**
 * Small fuzzy matcher (subsequence with bonuses) used by the command palette, quick open and —
 * reusable — the node library / quick-add search.
 */

export interface FuzzyMatch {
  /** Higher is better. 0 for the empty query. */
  score: number;
  /** Indices (into the text, by UTF-16 code unit) of matched characters, for highlighting. */
  indices: number[];
}

const BOUNDARY = /[\s/\-_.:>]/;

function isWordStart(text: string, i: number): boolean {
  if (i === 0) return true;
  const prev = text[i - 1];
  if (BOUNDARY.test(prev)) return true;
  // camelCase boundary
  const c = text[i];
  return prev === prev.toLowerCase() && c !== c.toLowerCase();
}

function isSubsequence(q: string, qi: number, t: string, ti: number): boolean {
  for (; qi < q.length; qi++) {
    ti = t.indexOf(q[qi], ti);
    if (ti === -1) return false;
    ti += 1;
  }
  return true;
}

/**
 * Lower-case per UTF-16 unit, keeping the length: a character whose lower case is longer ("İ" →
 * "i̇") maps to its first unit ("i"), so match indices always point into the original text.
 */
function lowerSameLength(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) out += text[i].toLowerCase()[0] ?? text[i];
  return out;
}

/**
 * Match `query` against `text` as a case-insensitive subsequence (query whitespace is ignored).
 * Returns null when it does not match. Greedy with a preference for word starts.
 */
export function fuzzyMatch(query: string, text: string): FuzzyMatch | null {
  const q = lowerSameLength(query.replace(/\s+/g, ''));
  if (q === '') return { score: 0, indices: [] };
  const t = lowerSameLength(text);
  const indices: number[] = [];
  let score = 0;
  let ti = 0;
  let prevMatch = -2;
  for (let qi = 0; qi < q.length; qi++) {
    const ch = q[qi];
    // Prefer the next word-start occurrence if it comes before we run out of text; else the first.
    let found = -1;
    let firstAny = -1;
    for (let j = ti; j < t.length; j++) {
      if (t[j] !== ch) continue;
      if (firstAny === -1) firstAny = j;
      if (j === prevMatch + 1) {
        found = j; // contiguous always wins
        break;
      }
      // Jump ahead to a word start only if the rest of the query still fits after it.
      if (isWordStart(text, j) && isSubsequence(q, qi + 1, t, j + 1)) {
        found = j;
        break;
      }
    }
    if (found === -1) found = firstAny;
    if (found === -1) return null;
    let s = 1;
    if (found === prevMatch + 1) s += 6;
    if (isWordStart(text, found)) s += 4;
    if (found === 0) s += 3;
    score += s;
    indices.push(found);
    prevMatch = found;
    ti = found + 1;
  }
  // Shorter texts and earlier first matches rank higher.
  score -= Math.min(10, (t.length - q.length) * 0.05);
  score -= Math.min(5, indices[0] * 0.1);
  return { score, indices };
}

export interface FuzzyResult<T> extends FuzzyMatch {
  item: T;
}

/** Filter + sort items by fuzzy score (stable for ties). Empty query keeps the original order. */
export function fuzzyFilter<T>(items: readonly T[], query: string, getText: (item: T) => string, limit = Infinity): FuzzyResult<T>[] {
  const out: Array<FuzzyResult<T> & { order: number }> = [];
  items.forEach((item, order) => {
    const m = fuzzyMatch(query, getText(item));
    if (m) out.push({ item, order, ...m });
  });
  if (query.trim() !== '') out.sort((a, b) => b.score - a.score || a.order - b.order);
  return out.slice(0, limit).map(({ order: _order, ...r }) => r);
}
