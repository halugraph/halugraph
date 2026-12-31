/**
 * The shape of an atto program (docs/spec.md §15.3): its functions, lines as a tree, expressions with their places in the text, and
 * wires. It comes from the text alone, so the page can draw before any type is known. `keys.ts` fills in the keys.
 *
 * The lines, texts, trees and wires are the ones of the core's own `report`; `shape.test.ts` holds the two equal. What is here and
 * not there: the heads of an `if` one by one, last lines, ids that a person wrote, and where a part ends in the file.
 */
import { exprText, typeText } from './core/print';
import { showExact } from './core/number';
import { resolve } from './core/names';
import { compareNodes } from './core/solve';
import { parse, parts as inside, walkBody, type Expr, type Fn, type Param, type Stmt } from './core/syntax';
import { ATTO_LIMITS, type AttoBlock, type AttoFunction, type AttoLine, type AttoName, type AttoPart, type AttoShape, type AttoWire } from './contract';

/** The text of a line or head, with the expressions in it and where each stands. */
interface Text {
  text: string;
  roots: Expr[];
  spans: Map<Expr, [number, number]>;
}

function read(...pieces: (string | Expr)[]): Text {
  const out: Text = { text: '', roots: [], spans: new Map() };
  for (const p of pieces) {
    if (typeof p !== 'string') out.roots.push(p);
    out.text += typeof p === 'string' ? p : exprText(p, (e, from, to) => out.spans.set(e, [from, to]), out.text.length);
  }
  return out;
}

function textOf(s: Stmt): Text {
  switch (s.k) {
    case 'let':
    case 'var':
      return read(`${s.k} ${s.type ? `${typeText(s.type)} ` : ''}${s.name} = `, s.e);
    case 'set':
      return read(`${s.name} ${s.op} `, s.e);
    case 'do':
    case 'while':
      return read(`${s.k} `, s.e);
    case 'return':
      return s.e ? read('return ', s.e) : read('return');
    case 'for':
      return read(`for ${s.name} in `, s.a, ' .. ', s.b);
    case 'if':
      return read('if ', s.arms[0].e);
    case 'note':
      return read(s.text ? `note ${s.text}` : 'note');
    case 'bad':
      return read(s.text);
    default:
      return read(s.k);
  }
}

/** Reads a program. It never throws for a text, however odd. All keys are empty. */
export function shapeOf(text: string, limit: number = ATTO_LIMITS.parts): AttoShape {
  const unit = parse(text);
  // Another first line is another language, or another version of it.
  if (!unit.name || !/^atto core 1\n/.test(text)) return { unit: '', functions: [], wires: [], cut: 0 };
  resolve(unit);
  const reader = new Shaper(text, limit);
  const functions = unit.fns.map((f) => reader.fn(f));
  return { unit: unit.name, functions, wires: reader.wires, cut: reader.cut };
}

class Shaper {
  private readonly file: string[];
  private readonly limit: number;
  private count = 0;
  private known = new Set<string>();
  cut = 0;
  wires: AttoWire[] = [];

  constructor(text: string, limit: number) {
    this.file = text.split('\n');
    this.limit = limit;
  }

  fn(f: Fn): AttoFunction {
    this.known = new Set();
    const body = this.block(f.body);
    const out: AttoFunction = {
      id: f.id,
      key: '',
      name: f.name,
      text: this.file[f.line - 1].trimEnd(),
      ...(f.tag ? { tag: f.tag } : {}),
      line: f.line,
      column: f.column,
      endLine: lastLine(body, f.line),
      params: f.params.map((p) => this.param(p)),
      types: f.types,
      ...(f.result ? { written: typeText(f.result) } : {}),
      body,
      ...(f.broken ? { broken: true as const } : {}),
    };
    this.wire(f);
    return out;
  }

  private param(p: Param): AttoName {
    this.known.add(p.id);
    return { id: p.id, key: '', name: p.name, line: p.line, column: p.column, ...(p.type ? { written: typeText(p.type) } : {}) };
  }

  private block(body: Stmt[]): AttoLine[] {
    return body.map((s) => this.line(s));
  }

  private line(s: Stmt): AttoLine {
    this.known.add(s.id);
    const t = textOf(s);
    const out: AttoLine = { id: s.id, key: '', kind: s.k, line: s.line, column: s.column, text: t.text, ...(s.tag ? { tag: s.tag } : {}), endLine: s.line, parts: [] };
    if ('name' in s && s.name) out.name = s.name;
    if ((s.k === 'let' || s.k === 'var') && s.type) out.written = typeText(s.type);
    const blocks = this.blocks(s, t);
    if (!blocks) return { ...out, parts: this.parts(t, s.line, s.column) };
    return { ...out, endLine: blocks[blocks.length - 1].endLine, blocks, ...edges(s) };
  }

  private blocks(s: Stmt, t: Text): AttoBlock[] | null {
    const one = (head: AttoBlock['head'], text: Text, line: number, tag: string | undefined, body: Stmt[]): AttoBlock => {
      const parts = this.parts(text, line, s.column);
      const lines = this.block(body);
      return { key: '', head, text: text.text, ...(tag ? { tag } : {}), line, column: s.column, endLine: lastLine(lines, line), parts, body: lines };
    };
    if (s.k === 'while' || s.k === 'for') return [one(s.k, t, s.line, undefined, s.body)];
    if (s.k === 'bad') return s.body.length ? [one('bad', t, s.line, undefined, s.body)] : null;
    if (s.k !== 'if') return null;
    const out: AttoBlock[] = [];
    s.arms.forEach((a, i) => out.push(one(i ? 'elif' : 'if', i ? read('elif ', a.e) : t, i ? a.e.line : s.line, i ? a.tag : undefined, a.body)));
    if (s.other) out.push(one('else', read('else'), this.elseLine(out[out.length - 1].endLine + 1, s.column), s.other.tag, s.other.body));
    return out;
  }

  /** The tree has no place for an `else`: it is the next one at the depth of its `if`. */
  private elseLine(from: number, column: number): number {
    const head = `${' '.repeat(column - 1)}else`;
    for (let n = from; n <= this.file.length; n++) if (this.file[n - 1].startsWith(head) && !/\w/.test(this.file[n - 1][head.length] ?? '')) return n;
    return from;
  }

  private parts(t: Text, line: number, column: number): AttoPart[] {
    const count = (e: Expr): number => inside(e).reduce((n, x) => n + count(x), 1);
    const n = t.roots.reduce((sum, e) => sum + count(e), 0);
    if (this.count + n > this.limit) {
      this.cut++;
      return [];
    }
    this.count += n;
    // In the file an id can stand behind the first word. Everything else has to be as the printer writes it, or no end is known.
    const raw = this.file[line - 1].slice(column - 1).trimEnd();
    const id = /^[a-z]+(@[0-9a-z]+)/.exec(raw)?.[1] ?? '';
    const exact = raw.replace(id, '') === t.text;
    const part = (e: Expr, pins: string): AttoPart => {
      this.known.add(e.id);
      const [from, to] = t.spans.get(e)!;
      const out: AttoPart = { id: e.id, key: '', kind: e.k, line: e.line, column: e.column, from, to, of: [] };
      if (exact) out.endColumn = column + id.length + to;
      if (e.k === 'name') out.word = e.name;
      if (e.k === 'to') out.word = typeText(e.type);
      if (e.k === 'binary') out.word = e.op;
      if (e.k === 'lambda' && e.params) out.params = e.params.map((p) => this.param(p));
      const ref = e.k === 'pin' ? pins : e.k === 'name' ? (e.local?.key ?? (e.fn && e.fn !== 'print' ? `${e.fn}#0` : '')) : '';
      if (ref) out.ref = ref;
      if (e.exact) out.exact = showExact(e.exact);
      out.of = inside(e).map((x) => part(x, e.k === 'lambda' ? e.id : pins));
      return out;
    };
    return t.roots.map((e) => part(e, ''));
  }

  /** In the order of the core's report. A wire to a line without parts is left out. */
  private wire(f: Fn): void {
    const add = (from: string, to: string, name: string, kind: AttoWire['kind']) => {
      if (this.known.has(kind === 'function' ? to : from) && this.known.has(to)) this.wires.push({ from, to, name, kind });
    };
    walkBody(
      f.body,
      (s) => {
        if (s.k !== 'set' || !s.local) return;
        if (s.op !== '=') add(s.local.key, s.id, s.name, 'update');
        add(s.id, s.local.key, s.name, 'assign');
      },
      (e) => {
        if (e.k !== 'name') return;
        if (e.local) add(e.local.key, e.id, e.name, 'value');
        if (e.fn && e.fn !== 'print') add(`${e.fn}#0`, e.id, e.name, 'function');
      },
    );
  }
}

const lastLine = (body: AttoLine[], line: number): number => body.reduce((n, l) => Math.max(n, l.endLine), line);

/** What a frame reads from outside, and which `var`s outside it sets. */
function edges(s: Stmt): { reads?: string[]; changes?: string[] } {
  if (s.k !== 'if' && s.k !== 'while' && s.k !== 'for') return {};
  const own = new Set<string>();
  const reads = new Set<string>();
  const changes = new Set<string>();
  walkBody(
    [s],
    (x) => {
      if ('local' in x && x.local && x.k !== 'set') own.add(x.local.key);
      if (x.k !== 'set' || !x.local) return;
      changes.add(x.local.key);
      if (x.op !== '=') reads.add(x.local.key);
    },
    (e) => {
      if (e.k === 'lambda') e.params?.forEach((p) => own.add(p.id));
      if (e.k === 'name' && e.local) reads.add(e.local.key);
    },
  );
  const outside = (all: Set<string>) => [...all].filter((k) => !own.has(k)).sort(compareNodes);
  return { reads: outside(reads), changes: outside(changes) };
}

/** Calls `line` for every line below `body`, in the order of the text. */
export function eachLine(body: readonly AttoLine[], line: (l: AttoLine) => void): void {
  for (const l of body) {
    line(l);
    l.blocks?.forEach((b) => eachLine(b.body, line));
  }
}

/** Calls `part` for a part and everything in it, the outer ones first. */
export function eachPart(parts: readonly AttoPart[], part: (p: AttoPart) => void): void {
  for (const p of parts) {
    part(p);
    eachPart(p.of, part);
  }
}

/** The parts of a line, also those in the heads of its blocks, but not the lines in the blocks. */
export function partsOf(l: AttoLine): AttoPart[] {
  return l.blocks ? l.blocks.flatMap((b) => b.parts) : l.parts;
}
