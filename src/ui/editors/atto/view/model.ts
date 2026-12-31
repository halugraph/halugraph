/**
 * What is drawn (docs/spec.md §15.5): the functions of a program with everything that is open in them, as a tree of rows. Pure; no
 * sizes and no places, those are layout.ts.
 *
 *   FnBox        a function in the outline, closed, or open with an Inside
 *   Inside       a function or a lambda with the types of one use, or with everything open: its parameters and a Block
 *   Block        rows from top to bottom, and the links between them
 *   LineRow      a line; what is opened at its calls stands below it
 *   HeadRow      `elif` and `else` between the rows of their frame
 *   FrameRow     an `if`, `while` or `for`, with what goes in and out
 *
 * A Link joins the box that makes a value to the word that reads it, always inside one Block: what comes from further out goes
 * through a port of the frame. layout.ts draws it as a wire where there is room, and else the word is a chip.
 */
import type { AttoBlock, AttoError, AttoFunction, AttoLine, AttoName, AttoNeed, AttoPart, AttoTypeChange, AttoUse } from '../../../../shared/atto/contract';
import type { AttoUseChoice, AttoViewState } from '../../../../shared/atto/viewContract';
import { eachPart, isOpen, useById, type ProgramIndex } from './programIndex';
import { NO_NAMES, beadWord, currentWord, formerWord, givesWord, isOpenType, needOrder, needSentence, typeWord, type TypeNames, type Written } from './words';

export const pathId = (path: readonly string[]): string => path.join('\u0001');
/** A name that more places in one block read is a chip and no wire. */
export const MAX_READERS = 4;
/** Parts of an expression drawn as a tree. */
export const TREE_PARTS = 200;

export type WordClass = 'plain' | 'keyword' | 'type' | 'number' | 'sign' | 'name' | 'function' | 'note';

export interface Word {
  from: number;
  to: number;
  cls: WordClass;
  /** Path id of the part or name; absent for signs and keywords. */
  id?: string;
  key?: string;
  /** Id of the declaration or function it stands for. */
  ref?: string;
  color?: number;
  /** Here the name is declared or set, not read. */
  makes?: boolean;
  /** The word `to` of a conversion, and what can get lost. */
  converts?: { loses?: boolean; help: string };
}

export interface Mark {
  error: AttoError;
  from: number;
  to: number;
  /** The error is further in, behind this call. */
  via: boolean;
}

export interface Opener {
  /** Key of the call or lambda. */
  key: string;
  path: string[];
  /** Where its word starts in the text. */
  at: number;
  /** `average`, or `function` for a lambda. */
  name: string;
  open: boolean;
  /** `with int, u64, gives float`; '' if nothing is known, or two types meet there: the error says it. */
  said: string;
}

export interface TextRow {
  id: string;
  path: string[];
  key: string;
  node: string;
  text: string;
  words: Word[];
  marks: Mark[];
  /** The type beside it, as a word, and as the checker wrote it. */
  type?: string;
  rawType?: string;
  change?: AttoTypeChange;
  /** What stands beside it: the type, or both types if it is another one now. */
  tag?: string;
  /** The words whose type is another one now, if it is not the line's own. */
  changed?: [number, number];
  openers: Opener[];
  /** Where each part stands in the text, by key. */
  spans: Map<string, [number, number]>;
  tree?: TreePart;
  fileLine: number;
}

export interface TreePart {
  key: string;
  id: string;
  word: string;
  cls: WordClass;
  color?: number;
  type?: string;
  of: TreePart[];
  wrong: boolean;
}

export interface LineRow extends TextRow {
  kind: 'line';
  line: AttoLine;
  opened: CallBox[];
}
export interface HeadRow extends TextRow {
  kind: 'head';
  block: AttoBlock;
  opened: CallBox[];
}
export interface FrameRow extends TextRow {
  kind: 'frame';
  line: AttoLine;
  folded: boolean;
  /** Lines in it. */
  size: number;
  ports: Port[];
  outs: Port[];
  body: Block;
  opened: CallBox[];
  /** An error inside a folded frame. */
  wrongInside: number;
}
export type Row = LineRow | HeadRow | FrameRow;

export interface Port {
  id: string;
  name: string;
  /** Id of the declaration. */
  ref: string;
  color: number;
  type?: string;
  /** Changes in each round of the loop. */
  round: boolean;
  /** Path of the inside it belongs to. */
  scope: string[];
}

export interface ParamBox extends Port {
  key: string;
  path: string[];
  node: string;
  needs: { need: AttoNeed; text: string }[];
  change?: AttoTypeChange;
  marks: Mark[];
}

export interface Bead {
  id: string;
  key: string;
  text: string;
  help: string;
  loses?: boolean;
}
export interface Link {
  id: string;
  ref: string;
  color: number;
  /** Box that makes the value: a row, port or parameter. */
  from: string;
  fromKind: 'param' | 'port' | 'line' | 'head' | 'out';
  to: string;
  /** Path id of the reading word; absent at a port. */
  word?: string;
  toKind: 'word' | 'port' | 'out';
  bead?: Bead;
  wrong: boolean;
}
export interface Block {
  rows: Row[];
  links: Link[];
}

export interface Inside {
  path: string[];
  /** Id of the function or lambda. */
  node: string;
  fn: AttoFunction;
  lambda?: AttoPart;
  use: AttoUse | null;
  names: TypeNames;
  /** Type of a place, as the checker wrote it. */
  typeOf(node: string): string | undefined;
  params: ParamBox[];
  /** Needs that no parameter stands for. */
  needs: { need: AttoNeed; text: string }[];
  block: Block;
}

export interface Choice {
  /** Function or lambda key. */
  key: string;
  current: AttoUseChoice;
  uses: { key: string; text: string; from: number }[];
}

export interface CallBox {
  kind: 'call';
  id: string;
  path: string[];
  key: string;
  /** `average`, or '' for a lambda. */
  title: string;
  note: string;
  /** `float, u64`; '' if it is not decided. */
  types: string;
  /** `gives float`. */
  gives: string;
  /** It leads back to this open box around it. */
  same?: string[];
  inside?: Inside;
  choice?: Choice;
  target: { fn?: string; use: AttoUseChoice };
}

export interface FnBox {
  kind: 'fn';
  id: string;
  path: string[];
  fn: AttoFunction;
  open: boolean;
  params: { name: string; type?: string; color: number; written?: string }[];
  result?: string;
  used: number;
  /** The program begins with it. */
  starts: boolean;
  need?: string;
  moreNeeds: number;
  errors: AttoError[];
  changes: number;
  choice?: Choice;
  inside?: Inside;
}

export interface Model {
  fns: FnBox[];
  /** Boxes in it, against ATTO_LIMITS.boxes. */
  boxes: number;
  index: ProgramIndex;
}

type View = Pick<AttoViewState, 'open' | 'folded' | 'trees' | 'uses'>;

// ---- words ------------------------------------------------------------------------------------------------------------------

const TOKEN = /(\bto<|[A-Za-z_]\w*|\$\{|\$\d+|\d[\w.]*|\.\.|->|[^\sA-Za-z_0-9$]+)/g;
const KEYWORDS = new Set(['let', 'var', 'do', 'return', 'break', 'continue', 'if', 'elif', 'else', 'while', 'for', 'in', 'fn', 'some', 'none', 'true', 'false', 'div', 'to', 'unit', 'atto', 'core', 'note']);
const TYPES = /^(?:int|float|bool|void|option|[su](?:8|16|32|64)|f(?:32|64)|[A-Z]\w*)$/;

export function tokenClass(token: string): WordClass {
  if (KEYWORDS.has(token)) return 'keyword';
  if (TYPES.test(token)) return 'type';
  if (/^\d/.test(token)) return 'number';
  return /^[A-Za-z_]/.test(token) ? 'plain' : 'sign';
}

/** Key of a declaration. Its id is a number that an edit above it changes, so nothing on screen is named by it. */
const keyOf = (ix: ProgramIndex, ref: string): string => {
  const place = ix.at.get(ref);
  return place?.param?.key ?? place?.part?.key ?? place?.line?.key ?? ref;
};

interface TextOf {
  text: string;
  parts: readonly AttoPart[];
  line: AttoLine;
  /** Of a head: no declared name unless it is a `for`. */
  block?: AttoBlock;
}

/**
 * What only the program decides, kept as long as its index: opening something builds the whole model again, and most of it is this.
 * By the object it was made from.
 */
const words = new WeakMap<ProgramIndex, WeakMap<AttoLine | AttoBlock, Word[]>>();
const byNode = new WeakMap<readonly { node: string }[], Map<string, unknown>>();
function mapOf<T extends { node: string }>(all: readonly T[] | undefined): Map<string, T> | null {
  if (!all) return null;
  let map = byNode.get(all) as Map<string, T> | undefined; // the values are the elements of `all`
  if (!map) byNode.set(all, (map = new Map(all.map((x) => [x.node, x]))));
  return map;
}

/** The words of a text in one open box: those of the program, with their path in the drawing. */
function wordsOf(ix: ProgramIndex, ctx: readonly string[], of: TextOf): Word[] {
  const all = words.get(ix) ?? words.set(ix, new WeakMap()).get(ix)!;
  const from = of.block ?? of.line;
  let found = all.get(from);
  if (!found) all.set(from, (found = splitWords(ix, of)));
  const before = `${pathId(ctx)}\u0001`;
  return found.map((w) => (w.key === undefined ? w : { ...w, id: before + w.key }));
}

/** Where a name stands as a word of its own, from `from` on; -1: nowhere. No pattern: a name can be longer than one may be. */
export function nameAt(text: string, name: string, from = 0): number {
  for (let at = text.indexOf(name, from); at >= 0; at = text.indexOf(name, at + 1)) if (!/[\w$]/.test(text[at - 1] ?? '') && !/\w/.test(text[at + name.length] ?? '')) return at;
  return -1;
}

/** Splits a text in words, in order and without a gap between coloured ones; blanks are left out. */
function splitWords(ix: ProgramIndex, of: TextOf): Word[] {
  const { text, parts, line } = of;
  if (line.kind === 'note') return text ? [{ from: 0, to: text.length, cls: 'note' }] : [];
  const own: Word[] = [];
  const add = (from: number, name: string, extra: Partial<Word>) => own.push({ from, to: from + name.length, cls: 'name', ...extra });
  const head = of.block ? of.block.head : line.kind;
  if (line.name !== undefined && (head === 'let' || head === 'var' || head === 'set' || head === 'for')) {
    const from = head === 'set' ? 0 : head === 'for' ? 4 : text.indexOf(' = ') - line.name.length;
    const ref = head === 'set' ? (ix.sets.get(line.id) ?? line.id) : line.id;
    add(from, line.name, { key: line.key, ref, color: ix.colors.get(ref), makes: true });
  }
  eachPart(parts, (p) => {
    if (p.kind === 'name') {
      const fn = p.ref !== undefined && ix.functions.has(p.ref);
      own.push({ from: p.from, to: p.to, cls: fn ? 'function' : p.ref === undefined ? 'plain' : 'name', key: p.key, ref: p.ref, color: p.ref === undefined ? undefined : ix.colors.get(p.ref) });
    } else if (p.kind === 'pin') own.push({ from: p.from, to: p.to, cls: 'name', key: p.key, ref: p.ref });
    else if (p.kind === 'number') own.push({ from: p.from, to: p.to, cls: 'number', key: p.key });
    for (const v of p.params ?? []) {
      const found = nameAt(text, v.name, p.from);
      if (found >= 0) add(found, v.name, { key: v.key, ref: v.id, color: ix.colors.get(v.id), makes: true });
    }
  });
  own.sort((a, b) => a.from - b.from || a.to - b.to);
  const out: Word[] = [];
  let next = 0;
  for (const m of text.matchAll(TOKEN)) {
    const from = m.index;
    while (next < own.length && own[next].to <= from) next++;
    if (own[next] && own[next].from < from + m[0].length && own[next].to > from) continue;
    if (m[0] === 'to<') out.push({ from, to: from + 2, cls: 'keyword' }, { from: from + 2, to: from + 3, cls: 'sign' });
    else out.push({ from, to: from + m[0].length, cls: tokenClass(m[0]) });
  }
  return [...out, ...own].sort((a, b) => a.from - b.from);
}

/** All calls and written functions of a text that can be opened, from left to right. Not those inside a written function. */
const openables = new WeakMap<readonly AttoPart[], AttoPart[]>();
function openable(parts: readonly AttoPart[]): AttoPart[] {
  const known = openables.get(parts);
  if (known) return known;
  const out: AttoPart[] = [];
  openables.set(parts, out);
  const visit = (all: readonly AttoPart[]) => {
    for (const p of all) {
      if (p.kind === 'lambda') {
        out.push(p);
        continue;
      }
      if (p.kind === 'call') out.push(p);
      visit(p.of);
    }
  };
  visit(parts);
  return out;
}

// ---- links ------------------------------------------------------------------------------------------------------------------

/** One place of a value while the rows of a block are read in order. */
interface Source {
  box: string;
  kind: Link['fromKind'];
  ref: string;
  block: Block;
  reads: { to: string; word?: string; toKind: Link['toKind']; bead?: Bead; wrong: boolean; port?: { frame: FrameRow; port: Port; source: Source } }[];
}

/** Names that hold in a block, and how to find what comes from further out. */
class Names {
  own = new Map<string, Source>();
  constructor(readonly find: (ref: string) => Source | null) {}
  get(ref: string): Source | null {
    return this.own.get(ref) ?? this.find(ref);
  }
}

// ---- the build --------------------------------------------------------------------------------------------------------------

export function buildModel(ix: ProgramIndex, view: View, only: string | null = null): Model {
  let boxes = 0;
  const openPaths = new Set(view.open.map((o) => pathId(o.path)));
  const folded = new Set(view.folded.map(pathId));
  const trees = new Set(view.trees.map(pathId));

  const marksOf = (parts: readonly AttoPart[], own: string | undefined, length: number, lineSpan: [number, number]): Mark[] => {
    const out: Mark[] = [];
    if (ix.errorsAt.size === 0 && ix.errorsVia.size === 0) return out;
    if (own !== undefined) for (const error of ix.errorsAt.get(own) ?? []) out.push({ error, from: lineSpan[0], to: lineSpan[1], via: false });
    eachPart(parts, (p) => {
      for (const error of ix.errorsAt.get(p.id) ?? []) out.push({ error, from: p.from, to: p.to, via: false });
      for (const error of ix.errorsVia.get(p.id) ?? []) out.push({ error, from: p.from, to: p.to, via: true });
    });
    return out.map((m) => ({ ...m, to: Math.min(Math.max(m.to, m.from + 1), Math.max(1, length)) }));
  };

  const useOf = (key: string, node: string): AttoUseChoice => {
    const all = (ix.fnReports.get(node) ?? ix.lambdaReports.get(node))?.instances ?? [];
    const wanted = view.uses[key];
    if (wanted?.kind === 'use' && all.some((u) => u.key === wanted.use)) return wanted;
    // nothing to choose: the one use has the same types, and says where its calls lead
    return wanted === undefined && all.length === 1 && !isOpen(ix, node) ? { kind: 'use', use: all[0].key } : { kind: 'any' };
  };
  const choiceOf = (key: string, node: string): Choice | undefined => {
    const all = (ix.fnReports.get(node) ?? ix.lambdaReports.get(node))?.instances ?? [];
    if (!isOpen(ix, node) || all.length === 0) return undefined;
    const names = ix.names.get(node) ?? NO_NAMES;
    return { key, current: useOf(key, node), uses: all.map((u) => ({ key: u.key, text: u.args.map((a) => typeWord(a, names)).join(', ') || typeWord(u.result, names), from: u.from })) };
  };

  /** The inside of a function or a lambda. `around`: the open boxes it stands in, for a call that leads back. */
  const inside = (node: string, path: string[], use: AttoUse | null, around: Around[]): Inside | undefined => {
    const place = ix.at.get(node);
    const report = ix.fnReports.get(node) ?? ix.lambdaReports.get(node);
    if (!place) return undefined;
    const fn = place.fn;
    const lambda = place.part;
    const names = ix.names.get(node) ?? ix.names.get(fn.id) ?? NO_NAMES;
    const open = mapOf(report?.places);
    const real = mapOf(use?.places);
    const typeOf = (id: string) => real?.get(id)?.type ?? open?.get(id)?.type;
    const list: AttoName[] = lambda ? (lambda.params ?? []) : fn.params;
    const needs = needOrder(use ? [] : (report?.needs ?? [])).map((need) => {
      const part = need.trail.length === 0 ? ix.at.get(need.node) : undefined;
      return { need, text: needSentence(need.text, names, part?.part ? writtenWith(ix, part.part, node, names, part.block?.text ?? part.line!.text) : undefined).text };
    });
    const params: ParamBox[] = [];
    const told = new Set<unknown>();
    const typeOfParam = (id: string, i: number) => (use ? use.args[i] : report?.params?.[i]?.type) ?? typeOf(id);
    const raws = lambda && !lambda.params ? (use?.args ?? report?.params?.map((p) => p.type) ?? []) : list.map((p, i) => typeOfParam(p.id, i));
    const param = (name: string, id: string, key: string, i: number, node: string, color: number): ParamBox => {
      const raw = typeOfParam(id, i);
      const mine = needs.filter((n) => !told.has(n) && speaksOf(n.need, id, raw, raws));
      mine.forEach((n) => told.add(n));
      boxes++;
      return {
        id: pathId([...path, key]), path: [...path, key], key, node, name, ref: id, color, round: false, scope: path,
        type: raw === undefined ? undefined : typeWord(raw, names, name), needs: mine, change: ix.changes.get(key),
        marks: (ix.errorsAt.get(id) ?? []).map((error) => ({ error, from: 0, to: name.length, via: false })),
      };
    };
    if (lambda && !lambda.params) {
      const pins = Math.max(report?.params?.length ?? 0, use?.args.length ?? 0, ...pinsOf(lambda));
      for (let i = 0; i < pins; i++) params.push(param(`$${i}`, `${lambda.id}$${i}`, `${lambda.key}$${i}`, i, lambda.id, i));
    } else list.forEach((p, i) => params.push(param(p.name, p.id, p.key, i, p.id, ix.colors.get(p.id) ?? 0)));

    const block: Block = { rows: [], links: [] };
    const self: Inside = { path, node, fn, lambda, use, names, typeOf, params, needs: needs.filter((n) => !told.has(n)), block };
    const sources: Source[] = [];
    const top = new Names(() => null);
    for (const p of params) {
      const s: Source = { box: p.id, kind: 'param', ref: p.ref, block, reads: [] };
      sources.push(s);
      top.own.set(p.ref, s);
    }
    const next = [...around, { node, use: use?.id, path }];
    if (lambda) {
      // what a written function gives is its one row
      const text = place.block?.text ?? place.line!.text;
      const body = lambda.of[0];
      if (body) {
        const line: AttoLine = { ...place.line!, kind: 'return', key: body.key, id: body.id, name: undefined, blocks: undefined, text: text.slice(body.from, body.to), parts: lambda.of.map((p) => shift(p, body.from)) };
        lineRow(self, next, block, top, line, sources);
      }
    } else lines(self, next, block, top, fn.body, sources);
    finish(block, sources);
    return self;
  };

  const textRow = (scope: Inside, around: Around[], of: TextOf, key: string, node: string): TextRow & { opened: CallBox[] } => {
    boxes++;
    const path = [...scope.path, key];
    const id = pathId(path);
    const words = wordsOf(ix, scope.path, of);
    if (scope.lambda) for (const w of words) if (w.cls === 'name' && w.ref === scope.lambda.id && /^\$\d/.test(of.text.slice(w.from, w.to))) {
      const n = of.text.slice(w.from, w.to);
      w.ref = `${scope.lambda.id}${n}`;
      w.color = Number(n.slice(1)) % 8;
    }
    for (const w of words) if (w.cls === 'name' && w.color === undefined && w.ref !== undefined) w.color = Number(/\d+$/.exec(of.text.slice(w.from, w.to))?.[0] ?? 0) % 8;
    const openers: Opener[] = [];
    const opened: CallBox[] = [];
    const conversions = mapOf(scope.use?.conversions ?? (ix.fnReports.get(scope.node) ?? ix.lambdaReports.get(scope.node))?.conversions);
    if (conversions?.size) eachPart(of.parts, (p) => {
      const c = p.kind === 'to' ? conversions.get(p.id) : undefined;
      const w = c && words.find((x) => x.from === p.from && x.cls === 'keyword');
      if (c && w) Object.assign(w, { key: p.key, id: pathId([...scope.path, p.key]), converts: { loses: c.loses, help: beadWord(c.to, c.loses, scope.names).help } });
    });
    for (const p of openable(of.parts)) {
      const target = targetOf(scope, p);
      if (!target) continue;
      const at = [...scope.path, p.key];
      const open = openPaths.has(pathId(at));
      openers.push({ key: p.key, path: at, at: p.from, name: target.name, open, said: callWords(scope, p, target).said });
      if (open) opened.push(callBox(scope, at, p, target, around));
    }
    const first = of.parts[0];
    const makes = of.line.kind === 'let' || of.line.kind === 'var' || of.line.kind === 'set' || (of.block ?? of.line.blocks?.[0])?.head === 'for';
    const raw = !scope.lambda && makes ? scope.typeOf(ix.sets.get(of.line.id) ?? of.line.id) ?? (first && scope.typeOf(first.id)) : of.line.kind === 'return' && first ? scope.typeOf(first.id) : undefined;
    const named = words.find((w) => w.makes);
    const span: [number, number] = named ? [named.from, named.to] : first ? [first.from, first.to] : [0, of.text.length];
    const mine = of.block && of.block !== of.line.blocks?.[0] ? undefined : node;
    const wrong = new Set<string>();
    const spans = new Map<string, [number, number]>([[key, [0, of.text.length]]]);
    eachPart(of.parts, (p) => {
      spans.set(p.key, [p.from, p.to]);
      if (ix.errorsAt.has(p.id)) wrong.add(p.id);
    });
    const found = ix.changes.get(of.line.key);
    const span0 = found?.part === undefined ? undefined : spans.get(found.part);
    const change = found?.part !== undefined && !span0 ? undefined : found;
    const type = raw === undefined ? undefined : typeWord(raw, scope.names);
    const own = change && (change.part === undefined || type === undefined || change.part === first?.key);
    return {
      id, path, key, node, text: of.text, words, openers, opened, spans, fileLine: of.block?.line ?? of.line.line,
      marks: marksOf(of.parts, mine, of.text.length, span),
      rawType: raw, type, change, changed: span0, tag: own ? short(`${type ?? currentWord(change, scope.names)} was ${formerWord(change)}`) : type && short(type),
      tree: trees.has(id) && first ? treeOf(ix, scope, of, wrong) : undefined,
    };
  };

  /** Everything a text reads becomes a reader of what made it. */
  const read = (scope: Inside, names: Names, of: TextOf, row: TextRow, to = row.id) => {
    const conversions = mapOf(scope.use?.conversions ?? (ix.fnReports.get(scope.node) ?? ix.lambdaReports.get(scope.node))?.conversions);
    const parent = new Map<string, AttoPart>();
    const spans: [number, number][] = [];
    eachPart(of.parts, (p) => {
      for (const c of p.of) parent.set(c.key, p);
      if (p.kind === 'lambda') spans.push([p.from, p.to]);
    });
    if (of.line.kind === 'set' && !of.block && !/^\S+ = /.test(of.text)) {
      const w = row.words.find((x) => x.makes);
      const s = w?.ref === undefined ? null : names.get(w.ref);
      if (s && w) s.reads.push({ to, word: w.id, toKind: 'word', wrong: false });
    }
    for (const w of row.words) {
      if (w.cls !== 'name' || w.makes || w.ref === undefined || w.key === undefined) continue;
      const s = names.get(w.ref);
      if (!s) continue;
      const around = parent.get(w.key);
      const c = around?.kind === 'to' ? conversions?.get(around.id) : undefined;
      const inLambda = spans.some(([a, b]) => a <= w.from && w.to <= b);
      const said = around?.kind === 'to' && !inLambda ? beadWord(c?.to ?? around.word ?? '', c?.loses, scope.names) : undefined;
      s.reads.push({
        to, word: w.id, toKind: 'word', wrong: row.marks.some((m) => !m.via && m.from <= w.from && w.to <= m.to),
        bead: said && around ? { id: pathId([...scope.path, around.key]), key: around.key, loses: c?.loses, ...said } : undefined,
      });
    }
  };

  const lineRow = (scope: Inside, around: Around[], block: Block, names: Names, line: AttoLine, sources: Source[]) => {
    // a sticky needs no word that says so
    const of: TextOf = { text: line.kind === 'note' ? line.text.slice(5) : line.text, parts: line.parts, line };
    const row: LineRow = { kind: 'line', line, ...textRow(scope, around, of, line.key, line.id) };
    block.rows.push(row);
    read(scope, names, of, row);
    if (line.name === undefined) return;
    const ref = line.kind === 'set' ? ix.sets.get(line.id) : line.id;
    if (ref === undefined) return;
    const s: Source = { box: row.id, kind: 'line', ref, block, reads: [] };
    sources.push(s);
    names.own.set(ref, s);
  };

  const lines = (scope: Inside, around: Around[], block: Block, names: Names, all: readonly AttoLine[], sources: Source[]) => {
    for (const line of all) {
      if (line.blocks?.length) frame(scope, around, block, names, line, sources);
      else lineRow(scope, around, block, names, line, sources);
    }
  };

  const frame = (scope: Inside, around: Around[], block: Block, names: Names, line: AttoLine, sources: Source[]) => {
    const arms = line.blocks!;
    const head: TextOf = { text: arms[0].text, parts: arms[0].parts, line, block: arms[0] };
    const base = textRow(scope, around, head, line.key, line.id);
    const isFolded = folded.has(base.id);
    const body: Block = { rows: [], links: [] };
    const row: FrameRow = { kind: 'frame', line, ...base, folded: isFolded, size: count(line), ports: [], outs: [], body, wrongInside: 0 };
    block.rows.push(row);
    read(scope, names, head, row);
    row.wrongInside = countErrors(ix, line) - row.marks.length;
    const loop = line.kind === 'for' || line.kind === 'while';
    const changed = new Set(line.changes ?? []);
    const ports = new Map<string, Source | null>();
    const mine: Source[] = [];
    const port = (ref: string): Source | null => {
      if (ports.has(ref)) return ports.get(ref)!;
      const outer = names.get(ref);
      if (!outer) return null;
      const raw = scope.typeOf(ref);
      const p: Port = { id: `${row.id}\u0002${keyOf(ix, ref)}`, name: nameOf(ix, ref), ref, color: ix.colors.get(ref) ?? 0, type: raw === undefined ? undefined : typeWord(raw, scope.names), round: loop && changed.has(ref), scope: scope.path };
      const s: Source = { box: p.id, kind: 'port', ref, block: body, reads: [] };
      row.ports.push(p);
      mine.push(s);
      ports.set(ref, s);
      outer.reads.push({ to: p.id, toKind: 'port', wrong: false, port: { frame: row, port: p, source: s } });
      return s;
    };
    const ends: Names[] = [];
    if (!isFolded) {
      arms.forEach((arm, i) => {
        const inner = new Names(port);
        if (i > 0) {
          const of: TextOf = { text: arm.text, parts: arm.parts, line, block: arm };
          const h: HeadRow = { kind: 'head', block: arm, ...textRow(scope, around, of, arm.key, line.id) };
          body.rows.push(h);
          read(scope, inner, of, h);
        } else if (line.kind === 'for') {
          const s: Source = { box: row.id, kind: 'head', ref: line.id, block: body, reads: [] };
          mine.push(s);
          inner.own.set(line.id, s);
        }
        lines(scope, around, body, inner, arm.body, mine);
        ends.push(inner);
      });
      boxes += row.ports.length;
    }
    // what a frame changes comes out of it, if somebody reads it later
    for (const ref of changed) {
      if (!names.get(ref)) continue;
      const out: Port = { id: `${row.id}\u0003${keyOf(ix, ref)}`, name: nameOf(ix, ref), ref, color: ix.colors.get(ref) ?? 0, round: false, scope: scope.path };
      const s: Source = { box: out.id, kind: 'out', ref, block, reads: [] };
      sources.push(s);
      names.own.set(ref, s);
      outs.set(s, { row, port: out, ends });
    }
    pending.set(row, mine);
  };

  const outs = new Map<Source, { row: FrameRow; port: Port; ends: Names[] }>();
  const pending = new Map<FrameRow, Source[]>();

  /** Wire or chip, from the outside in: a port is there only if a wire comes to it, or if it changes in each round. */
  const finish = (block: Block, sources: Source[]) => {
    for (const s of sources) {
      const out = outs.get(s);
      outs.delete(s);
      if (!out || s.reads.length === 0) continue;
      out.row.outs.push(out.port);
      boxes++;
      for (const e of out.ends) {
        const last = e.own.get(s.ref);
        if (last) last.reads.push({ to: out.port.id, toKind: 'out', wrong: false });
      }
    }
    for (const s of sources) {
      const wire = s.box !== '' && s.reads.length > 0 && s.reads.length <= MAX_READERS;
      for (const r of s.reads) {
        if (wire) s.block.links.push({ id: `${s.box}>${r.word ?? r.to}`, ref: s.ref, color: colorOf(s.ref), from: s.box, fromKind: s.kind, to: r.to, word: r.word, toKind: r.toKind, bead: r.bead, wrong: r.wrong });
        else if (r.port && !r.port.port.round) {
          // no wire comes to it, so what is further in is a chip too
          r.port.frame.ports = r.port.frame.ports.filter((p) => p !== r.port!.port);
          r.port.source.box = '';
        }
      }
    }
    for (const row of block.rows) {
      const inner = row.kind === 'frame' ? pending.get(row) : undefined;
      if (row.kind !== 'frame' || !inner) continue;
      pending.delete(row);
      finish(row.body, inner);
    }
  };
  const colorOf = (ref: string) => ix.colors.get(ref) ?? Number(/\$(\d+)$/.exec(ref)?.[1] ?? 0) % 8;

  /** Where a call or a written function leads, in the types of this inside. Null: it cannot be told, or it is `print`. */
  const targetOf = (scope: Inside, p: AttoPart): Target | null => {
    if (p.kind === 'lambda') {
      const r = ix.lambdaReports.get(p.id);
      return { node: p.id, use: r ? chosenUse(p.key, p.id) : null, name: 'function', written: true };
    }
    const callee = p.of[0];
    const known = scope.use?.calls?.find((c) => c.node === p.id);
    if (known) {
      if (known.to === 'print') return null;
      const to = ix.at.get(known.to.node);
      return to ? { node: known.to.node, use: useById(ix, known.to.node, known.to.id), name: to.part ? 'function' : to.fn.name, written: false } : null;
    }
    const ref = callee?.kind === 'name' ? callee.ref : undefined;
    if (ref === undefined || !ix.functions.has(ref)) return null;
    // with everything open: its use is known if every use of this function leads to the same one
    const all = new Set(((ix.fnReports.get(scope.node) ?? ix.lambdaReports.get(scope.node))?.instances ?? []).map((u) => {
      const c = u.calls?.find((x) => x.node === p.id)?.to;
      return c && c !== 'print' ? c.id : undefined;
    }));
    const [one] = all;
    return { node: ref, use: all.size === 1 ? useById(ix, ref, one) : null, name: ix.functions.get(ref)!.name, written: false };
  };
  const chosenUse = (key: string, node: string): AttoUse | null => {
    const choice = useOf(key, node);
    const all = (ix.fnReports.get(node) ?? ix.lambdaReports.get(node))?.instances ?? [];
    return choice.kind === 'use' ? (all.find((u) => u.key === choice.use) ?? null) : null;
  };

  /**
   * With which types a call is made and what it gives. If its use is not finished, because of an error or because everything is open
   * here, the types of the values that stand at the call say it: those of the function speak of its own names.
   */
  const callWords = (scope: Inside, p: AttoPart, t: Target): { types: string; gives: string; said: string } => {
    const report = ix.fnReports.get(t.node) ?? ix.lambdaReports.get(t.node);
    const names = ix.names.get(t.node) ?? NO_NAMES;
    const atCall = !t.use && !t.written;
    const raws = atCall ? p.of.slice(1).map((a) => scope.typeOf(a.id)) : (t.use?.args ?? report?.params?.map((x) => x.type) ?? []);
    const of = atCall ? scope.names : names;
    const types = raws.some((r) => r === undefined) ? '' : raws.map((a) => typeWord(a!, of)).join(', ');
    const result = atCall ? scope.typeOf(p.id) : (t.use?.result ?? report?.result);
    const gives = result === undefined ? '' : givesWord(typeWord(result, of));
    return { types, gives, said: / or .*\?/.test(types) ? '' : [types && `with ${types}`, gives].filter(Boolean).join(', ') };
  };

  const callBox = (scope: Inside, path: string[], p: AttoPart, t: Target, around: Around[]): CallBox => {
    boxes++;
    const fn = ix.functions.get(t.node);
    const { types, gives } = callWords(scope, p, t);
    const back = t.written ? undefined : around.find((a) => a.node === t.node && a.use === t.use?.id);
    const place = ix.at.get(t.node);
    const failed = !t.written && !t.use && (scope.use !== null || ix.errorsVia.has(p.id));
    return {
      kind: 'call', id: pathId(path), path, key: p.key, title: fn?.name ?? '',
      note: [fn ? noteOf(fn, ix) : lambdaNote(place?.part?.line ?? place?.line?.line), failed ? 'this use has an error, so inside stand the types that any use has' : ''].filter(Boolean).join('; '),
      types, gives,
      same: back?.path,
      inside: back ? undefined : inside(t.node, path, t.use, around),
      choice: t.written ? choiceOf(p.key, t.node) : undefined,
      target: { fn: fn?.key, use: t.use ? { kind: 'use', use: t.use.key } : { kind: 'any' } },
    };
  };

  const fns: FnBox[] = [];
  for (const fn of ix.shape.functions) {
    if (only !== null && fn.key !== only) continue;
    boxes++;
    const path = [fn.key];
    const report = ix.fnReports.get(fn.id);
    const names = ix.names.get(fn.id) ?? NO_NAMES;
    const open = only !== null || openPaths.has(fn.key);
    const choice = choiceOf(fn.key, fn.id);
    const current = useOf(fn.key, fn.id);
    const use = current.kind === 'use' ? (report?.instances.find((u) => u.key === current.use) ?? null) : null;
    const needs = needOrder(report?.needs ?? []);
    const first = needs[0];
    let changes = ix.changes.has(fn.key) ? 1 : 0;
    if (ix.changes.size > 0) for (const c of ix.changes.values()) if (c.fn === fn.key && c.key !== fn.key) changes++;
    fns.push({
      kind: 'fn', id: fn.key, path, fn, open,
      params: fn.params.map((p, i) => ({ name: p.name, type: tag((use ? use.args[i] : report?.params[i]?.type) ?? p.written, names, p.name), color: ix.colors.get(p.id) ?? 0, written: p.written })),
      result: tag((use ? use.result : report?.result) ?? fn.written, names),
      used: ix.used.get(fn.id) ?? 0, starts: fn.name === 'main' && fn.params.length === 0,
      need: first && sentenceOf(ix, first, fn, names), moreNeeds: Math.max(0, needs.length - 1) + (report?.moreNeeds ?? 0),
      errors: ix.errorsIn.get(fn.id) ?? [], changes, choice,
      inside: open ? inside(fn.id, path, use, []) : undefined,
    });
  }
  return { fns, boxes, index: ix };
}

interface Around {
  node: string;
  use: string | undefined;
  path: string[];
}
interface Target {
  node: string;
  use: AttoUse | null;
  name: string;
  written: boolean;
}

const short = (text: string) => (text.length > 60 ? `${text.slice(0, 59)}…` : text);
const tag = (raw: string | undefined, names: TypeNames, self?: string) => (raw === undefined ? undefined : typeWord(raw, names, self));
const noteOf = (fn: AttoFunction, ix: ProgramIndex) => {
  const n = ix.used.get(fn.id) ?? 0;
  return n > 1 ? `the one function “${fn.name}”, used in ${n} places${ix.shape.cut > 0 ? ' or more' : ''}` : '';
};
const lambdaNote = (line: number | undefined) => (line === undefined ? 'a function written inside a line' : `the function written in line ${line}`);
const nameOf = (ix: ProgramIndex, ref: string) => {
  const p = ix.at.get(ref);
  return p?.param?.name ?? p?.line?.name ?? '';
};
const count = (line: AttoLine): number => (line.blocks ?? []).reduce((n, b) => n + b.body.reduce((m, l) => m + 1 + count(l), 0), 0);
const pinsOf = (lambda: AttoPart): number[] => {
  const out = [0];
  eachPart(lambda.of, (p) => {
    if (p.kind === 'pin' && p.ref === lambda.id) out.push(Number((p.word ?? '$0').replace('$', '')) + 1);
  });
  return out;
};
const shift = (p: AttoPart, by: number): AttoPart => ({ ...p, from: p.from - by, to: p.to - by, of: p.of.map((c) => shift(c, by)) });

function countErrors(ix: ProgramIndex, line: AttoLine): number {
  let n = ix.errorsAt.get(line.id)?.length ?? 0;
  const parts = (all: readonly AttoPart[]) => eachPart(all, (p) => {
    n += (ix.errorsAt.get(p.id)?.length ?? 0) + (ix.errorsVia.get(p.id)?.length ?? 0);
  });
  parts(line.parts);
  for (const b of line.blocks ?? []) {
    parts(b.parts);
    for (const l of b.body) n += countErrors(ix, l);
  }
  return n;
}

/** A need belongs to the parameter it speaks of first: the called one, the converted one. */
function speaksOf(need: AttoNeed, id: string, raw: string | undefined, raws: readonly (string | undefined)[]): boolean {
  const first = /^to<[\w<>]+>\((\w+)\)$/.exec(need.text)?.[1] ?? /^print\((\w+)/.exec(need.text)?.[1] ?? need.text.match(/\b[A-Z]\w*\b/)?.[0];
  if (first !== undefined && isOpenType(first)) {
    const has = (t: string | undefined) => t !== undefined && nameAt(t, first) >= 0;
    if (raws.some(has)) return has(raw);
  }
  return need.ports?.[0] === id;
}

/** The words of the file for a need, if only names and numbers stand there. `node`: the function or lambda that has the need. */
function writtenWith(ix: ProgramIndex, part: AttoPart, node: string, names: TypeNames, text: string): Written | undefined {
  let ok = part.kind === 'binary' || part.kind === 'neg';
  const types = new Map<string, string>();
  const report = ix.fnReports.get(node) ?? ix.lambdaReports.get(node);
  const params = new Set(report?.params?.map((p) => p.node));
  eachPart([part], (p) => {
    if (p.kind === 'call' || p.kind === 'lambda' || p.kind === 'pin') ok = false;
    if (p.kind !== 'name') return;
    if (p.ref === undefined || ix.functions.has(p.ref)) ok = false;
    else if (!params.has(p.ref)) {
      const type = mapOf(report?.places)?.get(p.id)?.type;
      const owner = type === undefined ? undefined : names.owner.get(type);
      if (owner !== undefined && !/ /.test(owner)) types.set(p.word ?? '', owner);
    }
  });
  return ok && part.to - part.from <= 40 ? { text: text.slice(part.from, part.to), types: [...types] } : undefined;
}

export function sentenceOf(ix: ProgramIndex, need: AttoNeed, fn: AttoFunction, names: TypeNames): string {
  const place = need.trail.length === 0 ? ix.at.get(need.node) : undefined;
  return needSentence(need.text, names, place?.part ? writtenWith(ix, place.part, fn.id, names, place.block?.text ?? place.line!.text) : undefined).text;
}

const SIGN: Partial<Record<AttoPart['kind'], string>> = { paren: '( )', neg: '-', not: '!', some: 'some', none: 'none', choice: '? :', lambda: 'function' };

function treeOf(ix: ProgramIndex, scope: Inside, of: TextOf, wrong: Set<string>): TreePart {
  let left = TREE_PARTS;
  const visit = (p: AttoPart): TreePart => {
    left--;
    // brackets say nothing that the tree does not
    if (p.kind === 'paren' && p.of[0]) return visit(p.of[0]);
    const text = of.text.slice(p.from, p.to);
    const fn = p.kind === 'call' && p.of[0]?.kind === 'name';
    const word = p.kind === 'name' || p.kind === 'pin' || p.kind === 'number' || p.kind === 'bool' ? text : p.kind === 'binary' ? (p.word ?? '') : p.kind === 'to' ? `to ${p.word}` : fn ? `${p.of[0].word}( )` : p.kind === 'call' ? 'call' : (SIGN[p.kind] ?? p.kind);
    const raw = scope.typeOf(p.id);
    const kids = p.kind === 'lambda' ? [] : fn ? p.of.slice(1) : p.of;
    return {
      key: p.key, id: pathId([...scope.path, p.key]), word, type: raw === undefined ? undefined : typeWord(raw, scope.names),
      cls: p.kind === 'name' ? 'name' : p.kind === 'pin' ? 'name' : p.kind === 'number' ? 'number' : fn ? 'function' : p.kind === 'to' ? 'type' : 'sign',
      color: p.ref === undefined ? undefined : p.kind === 'pin' ? Number(word.slice(1)) % 8 : ix.colors.get(p.ref),
      of: left > 0 ? kids.map(visit) : [], wrong: wrong.has(p.id),
    };
  };
  return visit(of.parts.length === 1 ? of.parts[0] : { ...of.parts[0], kind: 'binary', word: '..', of: [...of.parts], key: `${of.parts[0].key}..` });
}
