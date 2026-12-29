/**
 * What is under a finger on a terminal (spec §11.1 *By touch*): a web address or a word. Pure: a row is its text with one
 * character per column.
 *
 * On a phone a sign-in address goes over many rows, and a program that draws its own screen breaks it itself, so for the terminal
 * each piece is a line of its own. Such pieces are put together here: each fills the width up to the same column, and the
 * next row holds nothing but the rest.
 */

export interface ScreenRow {
  readonly text: string;
  /** The terminal's own wrapping: the row goes on from the one above. */
  readonly wrapped: boolean;
}

const PART = /[\w\-.~:/?#[\]@!$&'()*+,;=%]+/y;
/** The rows an address may go over. */
const MAX_ROWS = 40;
/** A program's own width is at most this much less than the terminal's. */
const MARGIN = 8;

/** The end of the address characters from `from` on. */
function partEnd(text: string, from: number): number {
  PART.lastIndex = from;
  return PART.test(text) ? PART.lastIndex : from;
}

const tidy = (url: string): string => {
  const cut = url.replace(/[.,;:!?'\])]+$/, '');
  // a closing bracket that has its opening one belongs to it
  return url[cut.length] === ')' && cut.includes('(') ? `${cut})` : cut;
};

/** The web address over `row` and `col`, whole. */
export function webLinkAt(rows: readonly ScreenRow[], row: number, col: number, cols: number): string | null {
  for (let first = row; first >= Math.max(0, row - MAX_ROWS); first--) {
    for (const m of (rows[first]?.text ?? '').matchAll(/https?:\/\//g)) {
      const pieces = [{ at: first, from: m.index, to: partEnd(rows[first].text, m.index) }];
      const edge = pieces[0].to;
      while (pieces.length < MAX_ROWS) {
        const { at, to } = pieces[pieces.length - 1];
        const next = rows[at + 1];
        if (!next) break;
        let from = 0;
        if (next.wrapped) {
          if (to < cols) break;
        } else {
          if (to !== edge || edge < cols - MARGIN) break;
          const rest = /^([\s│┃|]*)([^\s│┃|]+)[\s│┃|]*$/.exec(next.text);
          if (!rest || /^https?:/.test(rest[2])) break;
          from = rest[1].length;
          const end = from + rest[2].length;
          if (from > m.index || end > edge || partEnd(next.text, from) !== end) break;
        }
        const end = partEnd(next.text, from);
        if (end === from) break;
        pieces.push({ at: at + 1, from, to: end });
      }
      const all = pieces.map((p) => rows[p.at].text.slice(p.from, p.to)).join('');
      const url = tidy(all);
      pieces[pieces.length - 1].to -= all.length - url.length;
      if (pieces.some((p) => p.at === row && col >= p.from && col < p.to)) return url;
    }
  }
  return null;
}

export function wordAt(text: string, col: number): { start: number; length: number } | null {
  for (const m of text.matchAll(/\S+/g)) if (col >= m.index && col < m.index + m[0].length) return { start: m.index, length: m[0].length };
  return null;
}
