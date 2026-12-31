/** Between the drawing and the text beside it (docs/spec.md §15.5): where a thing stands in the file, and what stands at a caret. Pure. */
import type { AttoLine, AttoPart } from '../../../../shared/atto/contract';
import { nameAt, tokenClass, type WordClass } from './model';
import { eachLine, eachPart, type Place, type ProgramIndex } from './programIndex';

/** Lines and columns count from 1; `to` is the column after the end. */
export interface TextRange {
  line: number;
  from: number;
  to: number;
  toLine?: number;
}
export interface TextMark extends TextRange {
  cls: WordClass;
  color?: number;
  makes?: boolean;
}

const nameAfter = (text: string, name: string, column: number): number => {
  const found = nameAt(text, name, column - 1);
  return found < 0 ? column : found + 1;
};

/** Colours for the text: names as in the drawing, the rest by their looks. */
export function textMarks(ix: ProgramIndex, lines: readonly string[]): TextMark[] {
  const out: TextMark[] = [];
  const named = new Set<string>();
  const add = (line: number, from: number, length: number, mark: Omit<TextMark, keyof TextRange>) => {
    if (!lines[line - 1] || from + length - 1 > lines[line - 1].length) return;
    named.add(`${line}:${from}`);
    out.push({ line, from, to: from + length, ...mark });
  };
  const parts = (all: readonly AttoPart[]) =>
    eachPart(all, (p) => {
      if (p.kind === 'name' && p.word) add(p.line, p.column, p.word.length, p.ref !== undefined && !ix.functions.has(p.ref) ? { cls: 'name', color: ix.colors.get(p.ref) } : { cls: 'function' });
      for (const v of p.params ?? []) add(v.line, nameAfter(lines[v.line - 1] ?? '', v.name, v.column), v.name.length, { cls: 'name', color: ix.colors.get(v.id), makes: true });
    });
  for (const fn of ix.shape.functions) {
    const head = lines[fn.line - 1] ?? '';
    add(fn.line, nameAfter(head, fn.name, fn.column + 2), fn.name.length, { cls: 'function', makes: true });
    for (const p of fn.params) add(p.line, nameAfter(lines[p.line - 1] ?? '', p.name, p.column), p.name.length, { cls: 'name', color: ix.colors.get(p.id), makes: true });
    eachLine(fn.body, (l) => {
      if (l.name !== undefined) {
        const at = nameAfter(lines[l.line - 1] ?? '', l.name, l.column + (l.kind === 'set' ? 0 : 3));
        add(l.line, at, l.name.length, { cls: 'name', color: ix.colors.get(ix.sets.get(l.id) ?? l.id), makes: true });
      }
      parts(l.parts);
      for (const b of l.blocks ?? []) parts(b.parts);
    });
  }
  lines.forEach((text, i) => {
    const note = /^\s*note(?:@\w+)?(?=\s|$)/.exec(text);
    if (note) {
      out.push({ line: i + 1, from: text.length - text.trimStart().length + 1, to: text.length + 1, cls: 'note' });
      return;
    }
    for (const m of text.matchAll(/\$\d+|[A-Za-z_]\w*|\d[\w.]*/g)) {
      const from = m.index + 1;
      if (named.has(`${i + 1}:${from}`)) continue;
      const cls = m[0].startsWith('$') ? 'name' : tokenClass(m[0]);
      if (cls !== 'plain') out.push({ line: i + 1, from, to: from + m[0].length, cls, color: m[0].startsWith('$') ? Number(m[0].slice(1)) % 8 : undefined });
    }
  });
  return out.sort((a, b) => a.line - b.line || a.from - b.from || a.to - b.to);
}

/** Where a selected thing stands. A part whose end is not known, because the file is written another way, is its whole line. */
export function rangeOf(ix: ProgramIndex, key: string, lines: readonly string[]): TextRange | null {
  const place: Place | undefined = ix.byKey.get(key) ?? ix.byKey.get(key.replace(/\$\d+$/, ''));
  if (!place) return null;
  const whole = (line: number, toLine?: number): TextRange => {
    const text = lines[line - 1] ?? '';
    return { line, from: text.length - text.trimStart().length + 1, to: text.length + 1, toLine };
  };
  const { part, param, block, line, fn } = place;
  if (part) return part.endColumn === undefined ? whole(part.line) : { line: part.line, from: part.column, to: part.endColumn };
  if (param) {
    const from = nameAfter(lines[param.line - 1] ?? '', param.name, param.column);
    return { line: param.line, from, to: from + param.name.length };
  }
  return whole(block?.line ?? line?.line ?? fn.line);
}

/** The path of the smallest thing at a caret, at its function's own place. */
export function pathAt(ix: ProgramIndex, line: number, column: number, lines: readonly string[]): string[] | null {
  const fn = ix.shape.functions.find((f) => f.line <= line && line <= f.endLine);
  if (!fn) return null;
  if (line === fn.line) {
    const hit = fn.params.find((p) => {
      const r = rangeOf(ix, p.key, lines);
      return r && column >= r.from && column <= r.to;
    });
    return hit ? [fn.key, hit.key] : [fn.key];
  }
  let key: string | null = null;
  let size = Infinity;
  const parts = (all: readonly AttoPart[]) =>
    eachPart(all, (p) => {
      if (p.line !== line || p.endColumn === undefined || column < p.column || column > p.endColumn || p.endColumn - p.column >= size) return;
      size = p.endColumn - p.column;
      key = p.key;
    });
  let own: AttoLine | null = null;
  eachLine(fn.body, (l) => {
    if (l.line === line) {
      own = l;
      key ??= l.key;
      if (!l.blocks) parts(l.parts);
    }
    for (const [i, b] of (l.blocks ?? []).entries()) {
      if (b.line !== line) continue;
      if (i > 0) key ??= b.key;
      parts(b.parts);
    }
  });
  if (own === null && key === null) return [fn.key];
  return key === null ? [fn.key] : [fn.key, key];
}
