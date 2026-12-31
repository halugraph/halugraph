/** Lookups over one shape and its report (docs/spec.md §15.5). Built once for each version; everything else reads it. */
import type { AttoBlock, AttoError, AttoFunction, AttoFunctionReport, AttoLambdaReport, AttoLine, AttoName, AttoPart, AttoReport, AttoShape, AttoTypeChange, AttoUse } from '../../../../shared/atto/contract';
import { hasOpenType, typeNames, type TypeNames } from './words';

/** Where an id or a key stands. */
export interface Place {
  fn: AttoFunction;
  line?: AttoLine;
  /** The block at whose head it stands. */
  block?: AttoBlock;
  part?: AttoPart;
  param?: AttoName;
  /** The lambdas around it, the outermost first, as parts. */
  lambdas: AttoPart[];
}

export interface ProgramIndex {
  shape: AttoShape;
  report: AttoReport | null;
  /** By id. */
  at: Map<string, Place>;
  /** By key, also blocks. */
  byKey: Map<string, Place>;
  functions: Map<string, AttoFunction>;
  fnReports: Map<string, AttoFunctionReport>;
  lambdaReports: Map<string, AttoLambdaReport>;
  names: Map<string, TypeNames>;
  /** How many places in the text name a function, by its id. */
  used: Map<string, number>;
  /** Ids of functions that a function names, and that name it. */
  calls: Map<string, Set<string>>;
  callers: Map<string, Set<string>>;
  /** All errors. One of two types that meet stands where they meet. */
  errors: AttoError[];
  /** Errors by the id they stand at, and by the id of each call that leads to them. */
  errorsAt: Map<string, AttoError[]>;
  errorsVia: Map<string, AttoError[]>;
  /** Errors that touch a function, by its id. */
  errorsIn: Map<string, AttoError[]>;
  /** Errors without a place in the shape. */
  loose: AttoError[];
  /** Of a line that sets a `var`: the id of the `var`. */
  sets: Map<string, string>;
  changes: Map<string, AttoTypeChange>;
  /** Colour number of each declaration, by id. */
  colors: Map<string, number>;
}

export const NAME_COLORS = 8;

const push = <K, V>(map: Map<K, V[]>, key: K, value: V) => {
  const all = map.get(key);
  if (!all) map.set(key, [value]);
  else if (!all.includes(value)) all.push(value);
};

/** The parts of a line from the outside in; lambdas are walked too. */
export function eachPart(parts: readonly AttoPart[], visit: (part: AttoPart, lambdas: AttoPart[]) => void, lambdas: AttoPart[] = []): void {
  for (const p of parts) {
    visit(p, lambdas);
    if (p.of.length) eachPart(p.of, visit, p.kind === 'lambda' ? [...lambdas, p] : lambdas);
  }
}

export function eachLine(lines: readonly AttoLine[], visit: (line: AttoLine) => void): void {
  for (const l of lines) {
    visit(l);
    for (const b of l.blocks ?? []) eachLine(b.body, visit);
  }
}

/** The function an id belongs to: `total#4` stands in `total`. */
const ownerOf = (id: string): string => `${id.slice(0, id.lastIndexOf('#'))}#0`;

function hash(name: string): number {
  let h = 7;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  return ((h ^ (h >>> 7)) >>> 0) % NAME_COLORS;
}

export function indexProgram(shape: AttoShape, report: AttoReport | null, changes: readonly AttoTypeChange[] = []): ProgramIndex {
  const at = new Map<string, Place>();
  const byKey = new Map<string, Place>();
  const colors = new Map<string, number>();
  const functions = new Map<string, AttoFunction>();
  const byLine = new Map<number, string>();
  const calls = new Map<string, Set<string>>();
  const callers = new Map<string, Set<string>>();
  const used = new Map<string, number>();

  for (const fn of shape.functions) {
    functions.set(fn.id, fn);
    const taken = new Set<number>();
    // by the name, so that a colour stays through edits; the next free one if two names of a function meet
    const color = (id: string, name: string) => {
      let c = hash(name);
      if (taken.size < NAME_COLORS) while (taken.has(c)) c = (c + 1) % NAME_COLORS;
      taken.add(c);
      colors.set(id, c);
    };
    const put = (id: string, key: string, place: Place) => {
      if (id) at.set(id, place);
      byKey.set(key, place);
    };
    put(fn.id, fn.key, { fn, lambdas: [] });
    byLine.set(fn.line, fn.id);
    for (const param of fn.params) {
      put(param.id, param.key, { fn, param, lambdas: [] });
      color(param.id, param.name);
    }
    const parts = (line: AttoLine, block: AttoBlock | undefined, all: readonly AttoPart[]) =>
      eachPart(all, (part, lambdas) => {
        put(part.id, part.key, { fn, line, block, part, lambdas });
        for (const param of part.params ?? []) {
          put(param.id, param.key, { fn, line, block, param, lambdas: [...lambdas, part] });
          color(param.id, param.name);
        }
      });
    eachLine(fn.body, (line) => {
      put(line.id, line.key, { fn, line, lambdas: [] });
      if (!byLine.has(line.line)) byLine.set(line.line, line.id);
      if (line.name !== undefined && line.kind !== 'set') color(line.id, line.name);
      parts(line, undefined, line.parts);
      for (const block of line.blocks ?? []) {
        byKey.set(block.key, { fn, line, block, lambdas: [] });
        parts(line, block, block.parts);
      }
    });
  }

  const sets = new Map<string, string>();
  for (const w of shape.wires) {
    const from = at.get(w.from);
    const to = at.get(w.to);
    if (from?.line?.kind === 'set' && w.from === from.line.id && w.kind !== 'value') sets.set(w.from, w.to);
    if (functions.has(w.from) && to) {
      used.set(w.from, (used.get(w.from) ?? 0) + 1);
      const add = (map: Map<string, Set<string>>, a: string, b: string) => (map.get(a) ?? map.set(a, new Set()).get(a)!).add(b);
      add(calls, to.fn.id, w.from);
      add(callers, w.from, to.fn.id);
    }
  }

  const lineOf = (node: string) => at.get(node)?.part?.line ?? at.get(node)?.line?.line;
  const fnReports = new Map((report?.functions ?? []).map((f) => [f.node, f]));
  const lambdaReports = new Map((report?.lambdas ?? []).map((l) => [l.node, l]));
  const names = new Map<string, TypeNames>();
  for (const id of functions.keys()) names.set(id, typeNames(fnReports.get(id), lineOf));
  for (const [id, l] of lambdaReports) names.set(id, typeNames(l, lineOf, names.get(ownerOf(id))));

  /** In the seen order. Two types that came together are told at the line that brings them together, for that is the one to change. */
  const errors = (report?.errors ?? []).map((e): AttoError => {
    const place = e.meets && at.get(e.meets.node);
    if (!e.meets || !place || place.fn.id !== at.get(e.node)?.fn.id) return e;
    const callee = place.part?.kind === 'call' ? place.part.of[0]?.ref : undefined;
    return { ...e, ...e.meets, meets: undefined, text: meetText(e.text, callee === undefined ? undefined : fnReports.get(callee)) };
  });
  const errorsAt = new Map<string, AttoError[]>();
  const errorsVia = new Map<string, AttoError[]>();
  const errorsIn = new Map<string, AttoError[]>();
  const loose: AttoError[] = [];
  for (const e of errors) {
    // a line that cannot be read is named by its place in the file, not by an id
    const id = at.has(e.node) && !(e.code === 'syntax' && functions.has(e.node)) ? e.node : byLine.get(e.line);
    if (id === undefined) {
      loose.push(e);
      continue;
    }
    push(errorsAt, id, e);
    push(errorsIn, at.get(id)!.fn.id, e);
    for (const t of e.trail) {
      if (!at.has(t.node)) continue;
      push(errorsVia, t.node, e);
      push(errorsIn, at.get(t.node)!.fn.id, e);
    }
  }
  return {
    shape, report, at, byKey, functions, fnReports, lambdaReports, names, used, calls, callers, errors, errorsAt, errorsVia, errorsIn, loose, sets, colors,
    changes: new Map(changes.map((c) => [c.key, c])),
  };
}

/** `area wants one type for w and h, and here are two: float and int`. */
function meetText(text: string, callee: AttoFunctionReport | undefined): string {
  const types = / for one value$/.test(text) ? text.replace(/ for one value$/, '') : null;
  if (types === null) return text;
  const same = new Map<string, string[]>();
  for (const p of callee?.params ?? []) if (hasOpenType(p.type)) push(same, p.type, p.name);
  const groups = [...same.values()].filter((names) => names.length > 1);
  if (!callee || groups.length !== 1) return `two types meet here: ${types}`;
  const names = groups[0].slice(0, 4);
  return `${callee.name} wants one type for ${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}, and here are two: ${types}`;
}

/** A use of a function or a lambda, by the id that calls name it with. */
export function useById(ix: ProgramIndex, node: string, id: string | undefined): AttoUse | null {
  if (id === undefined) return null;
  const all = ix.fnReports.get(node)?.instances ?? ix.lambdaReports.get(node)?.instances;
  return all?.find((u) => u.id === id) ?? null;
}

/** True: its types depend on the use, so there is something to choose. */
export function isOpen(ix: ProgramIndex, node: string): boolean {
  const r = ix.fnReports.get(node) ?? ix.lambdaReports.get(node);
  if (!r) return false;
  return (r.open?.length ?? 0) > 0 || (r.params ?? []).some((p) => hasOpenType(p.type)) || hasOpenType(r.result ?? '');
}
