import { makeRng, cpuMs } from '../testHelpers';
import { check } from './core/check';
import { report, type Row, type Tree } from './core/report';
import { parse } from './core/syntax';
import type { AttoLine, AttoPart } from './contract';
import { eachPart, partsOf, shapeOf } from './shape';
import { damage, randomProgram } from './testPrograms';

const program = (body: string) => `atto core 1\nunit t/x\n\n${body}`;

/** The rows of the core's report, made from a shape. */
function rows(body: AttoLine[], parent?: string, arm?: number): unknown[] {
  return body.flatMap((l) => {
    const heads = l.blocks ?? [];
    const row = {
      node: l.id, line: l.line, column: l.column, kind: l.kind, name: l.name, tag: l.tag, parent, arm,
      text: l.kind === 'if' ? heads.filter((b) => b.head !== 'else').map((b) => b.text).join('; ') : l.text,
      values: partsOf(l).map(tree), reads: l.reads, changes: l.changes, arms: l.kind === 'if' ? heads.length : undefined,
    };
    return [row, ...heads.flatMap((b, i) => rows(b.body, l.id, l.kind === 'if' ? i : undefined))];
  });
}
const tree = (p: AttoPart): unknown => ({ node: p.id, kind: p.kind, ref: p.ref, exact: p.exact, of: p.of.map(tree) });
const coreTree = (t: Tree): unknown => ({ node: t.node, kind: t.kind, ref: t.ref, exact: t.exact, of: t.of.map(coreTree) });
const coreRow = (r: Row): unknown => ({ ...r, values: r.values.map(coreTree) });
const clean = (x: unknown) => JSON.parse(JSON.stringify(x)) as unknown;

function same(text: string): void {
  const shape = shapeOf(text);
  const core = report(check(parse(text), { milliseconds: 0 }));
  if (!core.unit || !text.startsWith('atto core 1\n')) return expect(shape.functions).toEqual([]);
  expect(shape.functions.map((f) => [f.id, f.name, f.line, f.column, f.tag])).toEqual(core.functions.map((f) => [f.node, f.name, f.line, f.column, f.tag]));
  expect(clean(shape.functions.map((f) => rows(f.body)))).toEqual(clean(core.functions.map((f) => f.lines.map(coreRow))));
  expect(shape.wires.map(({ from, to, kind }) => ({ from, to, kind }))).toEqual(core.functions.flatMap((f) => f.wires));
}

/** Every place of a part is right: in the text of its line, and in the file where it has an end. */
function places(text: string): void {
  const file = text.split('\n');
  const visit = (body: AttoLine[], last: number) => {
    for (const l of body) {
      expect(l.line).toBeGreaterThan(last);
      const heads = l.blocks ?? [{ ...l, body: [] as AttoLine[] }];
      for (const b of heads) {
        if (b.text) expect(file[b.line - 1].slice(b.column - 1)).toMatch(new RegExp(`^${b.text.split(/[^a-z]/)[0]}`));
        eachPart(b.parts, (p) => {
          expect(p.from).toBeLessThan(p.to);
          expect(b.text.length).toBeGreaterThanOrEqual(p.to);
          if (p.endColumn !== undefined) expect(file[b.line - 1].slice(p.column - 1, p.endColumn - 1)).toBe(b.text.slice(p.from, p.to));
        });
        visit(b.body, b.line);
        last = b.endLine;
      }
      expect(l.endLine).toBe(last);
    }
  };
  for (const f of shapeOf(text).functions) visit(f.body, f.line);
}

describe('shapeOf (spec §15.3)', () => {
  it('has the heads of an if one by one, with their lines, ids and ends', () => {
    const s = shapeOf(program('fn@abcd f(n)\n  if@w1x2 n == 1\n    return 1\n\n  elif n == 2\n    return 2\n  else\n    if n == 3\n      return 3\n    else\n      note x\n  return 4\n'));
    const [first] = s.functions[0].body;
    expect(s.functions[0]).toMatchObject({ tag: 'abcd', text: 'fn@abcd f(n)', line: 4, endLine: 15 });
    expect(first).toMatchObject({ kind: 'if', tag: 'w1x2', text: 'if n == 1', line: 5, endLine: 14, parts: [], reads: ['f#1'], changes: [] });
    expect(first.blocks!.map((b) => [b.head, b.text, b.line, b.endLine])).toEqual([['if', 'if n == 1', 5, 6], ['elif', 'elif n == 2', 8, 9], ['else', 'else', 10, 14]]);
    expect(first.blocks![2].body[0].blocks![1]).toMatchObject({ head: 'else', line: 13, column: 5, endLine: 14 });
    expect(first.blocks![0].parts[0]).toMatchObject({ column: 11, from: 3, to: 9, endColumn: 17 });
  });

  it('keeps a line that cannot be read, with the lines below it', () => {
    const s = shapeOf(program('fn f(n)\n  while n <\n    do print(n)\n  let y = *\n  return y\n'));
    expect(s.functions[0].broken).toBe(true);
    expect(s.functions[0].body.map((l) => [l.kind, l.text, l.blocks?.map((b) => [b.head, b.body.length]), l.name])).toEqual([
      ['bad', 'while n <', [['bad', 1]], undefined],
      ['bad', 'let y = *', undefined, 'y'],
      ['return', 'return y', undefined, undefined],
    ]);
  });

  it('gives no end for a part where the file is not written as the printer writes', () => {
    const parts = (line: string) => shapeOf(program(`fn f(n)\n  ${line}\n`)).functions[0].body[0].parts;
    expect(parts('return n+1')[0].endColumn).toBeUndefined();
    expect(parts('return@abcd n + 1')[0]).toMatchObject({ column: 15, endColumn: 20 });
  });

  it('is empty for a text that does not start as an atto file, and never throws', () => {
    for (const text of ['', '\n', 'x', 'atto core 1', 'atto core 1\n', 'atto core 2\nunit a\n', 'atto core 1\nunit \n', '\u0000'.repeat(100), 'atto core 1\r\nunit a\r\n']) {
      expect(shapeOf(text)).toEqual({ unit: '', functions: [], wires: [], cut: 0 });
    }
    expect(shapeOf('atto core 1\nunit a')).toEqual({ unit: 'a', functions: [], wires: [], cut: 0 });
  });

  it('cuts the parts of lines above the limit, says how many lines, and leaves no wire without an end', () => {
    const s = shapeOf(program(`fn f(n)\n${'  do print(n + 1)\n'.repeat(10)}`), 12);
    expect(s.functions[0].body.map((l) => l.parts.length)).toEqual([1, 1, 0, 0, 0, 0, 0, 0, 0, 0]);
    expect(s.cut).toBe(8);
    expect(s.wires).toHaveLength(2);
  });

  it('has the same lines, trees and wires as the report of the core: 1000 random programs, and 2000 damaged ones', () => {
    for (let seed = 1; seed <= 1000; seed++) {
      const r = makeRng(seed);
      const text = randomProgram(r);
      try {
        same(text);
        places(text);
        for (let i = 0; i < 2; i++) {
          const bad = damage(r, text);
          same(bad);
          shapeOf(bad);
        }
      } catch (e) {
        throw new Error(`seed ${seed}\n${text}`, { cause: e });
      }
    }
  }, 120_000);

  it('reads a file of the largest size in good time', () => {
    const text = program(`fn f(n)\n${'  do print(n * 2 + 1)\n'.repeat(12_000)}`);
    expect(text.length).toBeGreaterThan(250_000);
    expect(cpuMs(() => shapeOf(text), { runs: 3 }).ms).toBeLessThan(1500);
  });
});
