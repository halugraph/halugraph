/** What is drawn: every name that is read finds what made it, every call what it leads to, every error its place. */
import { randomProgram } from '../../../../shared/atto/testPrograms';
import { makeRng } from '../../../../shared/testHelpers';
import { NAME_COLORS } from './programIndex';
import { MAX_READERS, buildModel, pathId, type Block, type Inside, type Model, type Row } from './model';
import { rowsOf } from './rows';
import { EMPTY, PROGRAMS, fileOf, modelOf, openedAtRandom } from './testViews';

const insides = (model: Model): Inside[] => {
  const out: Inside[] = [];
  const visit = (i: Inside | undefined) => {
    if (!i) return;
    out.push(i);
    rowsIn(i.block).forEach((r) => r.opened.forEach((c) => visit(c.inside)));
  };
  model.fns.forEach((f) => visit(f.inside));
  return out;
};
const rowsIn = (b: Block): Row[] => b.rows.flatMap((r) => [r, ...(r.kind === 'frame' ? rowsIn(r.body) : [])]);
const allOpen = (text: string) => {
  const file = fileOf(text);
  return { file, model: modelOf(file, { open: file.shape.functions.map((f) => ({ path: [f.key], by: 'click' as const })) }) };
};

const programs: [string, string][] = [...Object.entries(PROGRAMS), ...Array.from({ length: 40 }, (_, i): [string, string] => [`random ${i + 1}`, randomProgram(makeRng(i + 1))])];

it.each(programs)('%s: links lead from a box to a word or port that is there', (_, text) => {
  const file = fileOf(text);
  const model = modelOf(file, openedAtRandom(file, makeRng(7)));
  const check = (b: Block, outer: Set<string>) => {
    const makers = new Set([...outer, ...b.rows.flatMap((r) => [r.id, ...(r.kind === 'frame' ? r.outs.map((p) => p.id) : [])])]);
    const words = new Set(b.rows.flatMap((r) => r.words.flatMap((w) => w.id ?? [])));
    const targets = new Set([...b.rows.flatMap((r) => [r.id, ...(r.kind === 'frame' ? r.ports.map((p) => p.id) : [])])]);
    for (const l of b.links) {
      expect(makers.has(l.from) || l.fromKind === 'head').toBe(true);
      if (l.toKind === 'word') expect(l.word !== undefined && words.has(l.word)).toBe(true);
      else if (l.toKind === 'port') expect(targets.has(l.to)).toBe(true);
    }
    for (const r of b.rows) if (r.kind === 'frame') check(r.body, new Set(r.ports.map((p) => p.id)));
  };
  for (const i of insides(model)) check(i.block, new Set(i.params.map((p) => p.id)));
});

it.each(programs)('%s: each line once, each error at its place, in the order of the file', (_, text) => {
  const { file, model } = allOpen(text);
  const rows = rowsOf(model);
  expect(new Set(rows.map((r) => r.id)).size).toBe(rows.length);
  const lines = rows.filter((r) => r.row && !r.call).map((r) => r.row!.fileLine);
  expect(lines).toEqual([...lines].sort((a, b) => a - b));
  const marked = new Set(insides(model).flatMap((i) => [...rowsIn(i.block).flatMap((r) => r.marks), ...i.params.flatMap((p) => p.marks)]).filter((m) => !m.via).map((m) => m.error));
  const cards = new Set(model.fns.flatMap((f) => f.errors));
  expect(model.index.errors.length).toBe(file.report?.errors.length);
  for (const e of model.index.errors) expect(marked.has(e) || cards.has(e) || model.index.loose.includes(e), `line ${e.line}: ${e.text}`).toBe(true);
});

const open = (name: string, ...fns: string[]) => {
  const file = fileOf(PROGRAMS[name]);
  const key = (n: string) => file.shape.functions.find((f) => f.name === n)!.key;
  return { file, key, model: modelOf(file, { open: fns.map((f) => ({ path: [key(f)], by: 'click' as const })) }) };
};

it('a call opens with the types of its own use, and a call back to itself is the same as above', () => {
  const { file, key, model } = open('tour', 'main');
  const calls = rowsOf(model).flatMap((r) => r.row?.openers ?? []).filter((o) => o.name === 'average');
  expect(calls).toHaveLength(2);
  const both = modelOf(file, { open: [{ path: [key('main')], by: 'click' }, ...calls.map((c) => ({ path: c.path, by: 'click' as const }))] });
  expect(rowsOf(both).flatMap((r) => r.call ?? []).map((c) => c.types)).toEqual(['float, u64', 'float, u64']);

  const fact = open('tour', 'fact');
  const again = rowsOf(fact.model).flatMap((r) => r.row?.openers ?? [])[0];
  const inner = modelOf(fact.file, { open: [{ path: [fact.key('fact')], by: 'click' }, { path: again.path, by: 'click' }] });
  expect(rowsOf(inner).find((r) => r.call)?.call?.same).toEqual([fact.key('fact')]);
});

it('the chosen use gives all types of the function', () => {
  const { file, key, model } = open('tour', 'total');
  const uses = model.fns.find((f) => f.fn.name === 'total')!.choice!.uses;
  expect(uses.map((u) => u.text)).toEqual(['int', 'u8']);
  const typed = modelOf(file, { open: [{ path: [key('total')], by: 'click' }], uses: { [key('total')]: { kind: 'use', use: uses[1].key } } });
  const inside = typed.fns.find((f) => f.fn.name === 'total')!.inside!;
  expect(inside.params[0].type).toBe('u8');
  expect(rowsIn(inside.block).map((r) => r.type)).toEqual(['u8', 'u8', 'u8', 'u8']);
});

it('a use that is gone shows any type, and what is not in the shape opens nothing', () => {
  const { file, key } = open('tour');
  const model = modelOf(file, { open: [{ path: [key('total')], by: 'click' }, { path: ['gone'], by: 'click' }, { path: [key('total'), 'gone'], by: 'click' }], uses: { [key('total')]: { kind: 'use', use: 'gone' } }, trees: [['gone']], folded: [['x', 'y']] });
  expect(model.fns.filter((f) => f.open)).toHaveLength(1);
  expect(model.fns.find((f) => f.open)!.inside!.params[0].type).toBe('any whole number');
});

it('a name that many places read is no wire', () => {
  const lines = Array.from({ length: MAX_READERS + 1 }, () => '  do print(a)');
  const count = (n: number) => insides(allOpen(`atto core 1\nunit u\n\nfn main()\n  let a = 1\n${lines.slice(0, n).join('\n')}\n`).model)[0].block.links.length;
  expect(count(MAX_READERS)).toBe(MAX_READERS);
  expect(count(MAX_READERS + 1)).toBe(0);
});

it('one function alone, and a program without types', () => {
  const file = fileOf(PROGRAMS.tour);
  const fact = file.shape.functions.find((f) => f.name === 'fact')!;
  const alone = modelOf(file, {}, fact.key);
  expect(alone.fns.map((f) => [f.fn.name, f.open])).toEqual([['fact', true]]);
  const bare = modelOf({ ...file, report: null }, { open: [{ path: [fact.key], by: 'click' }] });
  expect(rowsOf(bare).length).toBeGreaterThan(file.shape.functions.length);
  expect(bare.fns.every((f) => f.result === undefined)).toBe(true);
});

it('changed types stand at their lines', () => {
  const before = fileOf(PROGRAMS['change-before']);
  const after = fileOf(PROGRAMS['change-after'], before, before);
  expect(after.changes.length).toBeGreaterThan(0);
  const model = buildModel(modelOf(after).index, { ...EMPTY, open: after.shape.functions.map((f) => ({ path: [f.key], by: 'click' })) }, null);
  const mix = model.fns.find((f) => f.fn.name === 'mix')!;
  expect(mix.changes).toBe(after.changes.length);
  expect(rowsIn(mix.inside!.block).filter((r) => r.change).map((r) => r.text)).toEqual(['var sum = 0']);
  expect(pathId(mix.path)).toBe(mix.id);
});

it('every name has one of the colours, and names of one function differ while there are enough', () => {
  const params = Array.from({ length: 300 }, (_, i) => `level${i}`);
  for (const text of [...programs.map((p) => p[1]), `atto core 1\nunit u\n\nfn f(${params.join(', ')})\n  return 1\n`]) {
    const { index } = modelOf(fileOf(text));
    for (const c of index.colors.values()) expect(c >= 0 && c < NAME_COLORS && Number.isInteger(c)).toBe(true);
    for (const f of index.shape.functions) if (f.params.length <= NAME_COLORS) expect(new Set(f.params.map((p) => index.colors.get(p.id))).size).toBe(f.params.length);
  }
});
