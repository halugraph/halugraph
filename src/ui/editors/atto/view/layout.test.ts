/** Where things stand: nothing on top of another, no wire behind a box, and an edit moves only what is below it. */
import { randomProgram } from '../../../../shared/atto/testPrograms';
import { cpuMs, makeRng } from '../../../../shared/testHelpers';
import { layoutModel, shownParams, wrap, type Layout, type Placed } from './layout';
import { buildModel } from './model';
import { rowsOf } from './rows';
import { EMPTY, PROGRAMS, fileOf, layoutOf, modelOf, openedAtRandom } from './testViews';

const over = (a: Placed, b: Placed) => a.x < b.x + b.w - 0.01 && b.x < a.x + a.w - 0.01 && a.y < b.y + b.h - 0.01 && b.y < a.y + a.h - 0.01;
const name = (i: Placed) => `${i.kind} ${i.kind === 'text' ? i.row.text : i.id} at ${i.x},${i.y} ${i.w}x${i.h}`;

/** What is wrong with a layout, in words. */
function faults(l: Layout, wires = true): string[] {
  const out: string[] = [];
  const kids = new Map<string | null, Placed[]>();
  for (const i of l.items) {
    if (![i.x, i.y, i.w, i.h].every(Number.isFinite) || i.w <= 0 || i.h <= 0) out.push(`no size: ${name(i)}`);
    kids.set(i.parent, [...(kids.get(i.parent) ?? []), i]);
    const p = i.parent === null ? null : l.byId.get(i.parent);
    if (p && (i.x < p.x - 0.01 || i.y < p.y - 0.01 || i.x + i.w > p.x + p.w + 0.01 || i.y + i.h > p.y + p.h + 0.01)) out.push(`outside: ${name(i)} of ${name(p)}`);
    if (i.x + i.w > l.width + 0.01 || i.y + i.h > l.height + 0.01) out.push(`outside the drawing: ${name(i)}`);
  }
  for (const all of kids.values()) for (let i = 0; i < all.length; i++) for (let j = i + 1; j < all.length; j++) if (over(all[i], all[j])) out.push(`${name(all[i])} on ${name(all[j])}`);
  if (!wires) return out;
  const around = (id: string | null, of: string | null): boolean => id !== null && (id === of || (of !== null && around(id, l.byId.get(of)?.parent ?? null)));
  for (const w of l.wires) {
    for (let k = 1; k < w.points.length; k++) {
      const [[ax, ay], [bx, by]] = [w.points[k - 1], w.points[k]];
      if (ax !== bx && ay !== by) out.push(`a slanted wire ${w.id}`);
      for (const i of l.items) {
        if (around(i.id, w.parent)) continue;
        // a port above the lines of a frame: its own wire runs inside that frame, over the head's gap. What else is in there still counts
        if (i.kind === 'frame' && w.id.includes(`>${i.row.id}\u0002`)) continue;
        // into a port through the edge of its frame
        const inset = i.kind === 'frame' ? 11 : 1;
        if (Math.max(ax, bx) > i.x + inset && Math.min(ax, bx) < i.x + i.w - 1 && Math.max(ay, by) > i.y + 1 && Math.min(ay, by) < i.y + i.h - 1) out.push(`a wire behind ${name(i)}: ${ax},${ay} to ${bx},${by}`);
      }
    }
  }
  return out;
}

it.each(Object.keys(PROGRAMS))('%s, wide and narrow', (p) => {
  const file = fileOf(PROGRAMS[p]);
  for (let seed = 1; seed <= 3; seed++) {
    const model = modelOf(file, openedAtRandom(file, makeRng(seed), 10));
    expect(faults(layoutOf(model))).toEqual([]);
    const narrow = layoutOf(model, 374);
    expect(faults(narrow)).toEqual([]);
    // what is open far in may be a little wider than the window, so that its text has room
    expect(374 / narrow.width).toBeGreaterThan(0.75);
    expect(narrow.wires).toEqual([]);
  }
});

it('random programs', () => {
  for (let seed = 1; seed <= 150; seed++) {
    const r = makeRng(seed);
    const file = fileOf(randomProgram(r));
    const model = modelOf(file, openedAtRandom(file, r));
    expect(faults(layoutOf(model)), `seed ${seed}`).toEqual([]);
    expect(faults(layoutOf(model, 374)), `seed ${seed}, narrow`).toEqual([]);
  }
});

/** Blocks inside each other, each with a name of its own that the innermost line reads. */
const nested = (levels: number) => {
  const out = ['atto core 1', 'unit deep', '', 'fn main()', '  var a = 1', '  var b = 2'];
  for (let i = 0; i < levels; i++) out.push(`${'  '.repeat(i + 1)}while a < ${i} && b < a`);
  out.push(`${'  '.repeat(levels + 1)}a = a + b`);
  return `${out.join('\n')}\n`;
};

it('deep blocks keep room for their text on a phone, and march to the right slowly on a desktop', () => {
  const file = fileOf(nested(9));
  const model = modelOf(file, { open: [{ path: [file.shape.functions[0].key], by: 'click' }] });
  const phone = layoutOf(model, 374);
  expect(faults(phone)).toEqual([]);
  const texts = phone.items.filter((i) => i.kind === 'text');
  expect(Math.min(...texts.map((i) => i.w))).toBeGreaterThanOrEqual(180);
  // fits in the window with letters that can still be read
  expect(374 / phone.width).toBeGreaterThan(0.75);
  const wide = layoutOf(model);
  expect(faults(wide)).toEqual([]);
  const xs = wide.items.filter((i) => i.kind === 'text' && i.row.kind === 'frame').map((i) => i.x);
  expect((xs[8] - xs[2]) / 6).toBeLessThan(85);
});

it('a name of any length stays in its box, and a closed function names only as many parameters as fit', () => {
  const long = 'a'.repeat(200);
  const file = fileOf(`atto core 1\nunit u\n\nfn ${long}(b${long}, c)\n  return b${long}\n\nfn main()\n  var d${long} = 1\n  while d${long} < 3\n    d${long} = ${long}(d${long}, 1)\n`);
  const main = file.shape.functions[1];
  const call = main.body[1].blocks![0].body[0].parts[0];
  const l = layoutOf(modelOf(file, { open: [{ path: [main.key], by: 'click' }, { path: [main.key, call.key], by: 'click' }] }));
  expect(faults(l)).toEqual([]);
  for (const i of l.items) if (i.kind === 'param' || i.kind === 'port') expect(i.w).toBeLessThanOrEqual(360);
  expect(l.width).toBeLessThan(1800);
  expect(shownParams(Array.from({ length: 20_000 }, () => 8), 560)).toBeLessThan(12);
  expect(shownParams([500, 8], 560)).toBe(1);
});

it('the same input gives the same places, and every word that is wired has its wire', () => {
  const file = fileOf(PROGRAMS.synth);
  const model = modelOf(file, openedAtRandom(file, makeRng(3)));
  const [a, b] = [layoutOf(model), layoutOf(model)];
  expect(a.items.map(name)).toEqual(b.items.map(name));
  expect(a.wires.map((w) => w.points)).toEqual(b.wires.map((w) => w.points));
  expect(a.wired.size).toBeGreaterThan(5);
});

it('an inserted line moves what is below it, by one height, and nothing above', () => {
  for (let seed = 1; seed <= 40; seed++) {
    const r = makeRng(seed);
    const text = randomProgram(r, 3, 6);
    const lines = text.split('\n');
    const at = lines.findIndex((l) => l === 'fn main()') + 1;
    const before = fileOf(text);
    const after = fileOf([...lines.slice(0, at), '  note new', ...lines.slice(at)].join('\n'), before);
    const open = before.shape.functions.map((f) => ({ path: [f.key], by: 'click' as const }));
    const [a, b] = [layoutOf(modelOf(before, { open })), layoutOf(modelOf(after, { open }))];
    const main = before.shape.functions.at(-1)!.key;
    const moved = new Set<number>();
    for (const i of a.items) {
      const j = b.byId.get(i.id);
      expect(j, name(i)).toBeDefined();
      if (i.id === main || i.kind === 'param') continue;
      const inMain = i.id.startsWith(main);
      if (!inMain) expect([j!.x, j!.y], `seed ${seed}: ${name(i)}`).toEqual([i.x, i.y]);
      else {
        expect(j!.x, `seed ${seed}: ${name(i)}`).toBe(i.x);
        moved.add(j!.y - i.y);
      }
    }
    expect(moved.size, `seed ${seed}`).toBe(1);
    expect([...moved][0]).toBeGreaterThan(0);
  }
});

it('an edit within a step of the width moves nothing', () => {
  const text = 'atto core 1\nunit u\n\nfn main()\n  let a = 1\n  let b = a + 2\n  do print(b)\n';
  const before = fileOf(text);
  const after = fileOf(text.replace('a + 2', 'a + 3'), before);
  const open = [{ path: [before.shape.functions[0].key], by: 'click' as const }];
  const place = (l: Layout) => l.items.map((i) => [i.id, i.x, i.y, i.w, i.h]);
  expect(place(layoutOf(modelOf(after, { open })))).toEqual(place(layoutOf(modelOf(before, { open }))));
});

it('breaks a text at blanks, and a long word anywhere, and loses nothing', () => {
  expect(wrap('one two three', 8)).toEqual([[0, 7], [8, 13]]);
  const r = makeRng(5);
  for (let i = 0; i < 200; i++) {
    const text = Array.from({ length: r.int(12) }, () => 'x'.repeat(1 + r.int(20))).join(' ');
    const cut = wrap(text, 4 + r.int(20));
    expect(cut.map(([a, b]) => text.slice(a, b)).join('').replace(/ /g, '')).toBe(text.replace(/ /g, ''));
  }
});

it('5,000 boxes: model and layout stay near their budget', () => {
  const r = makeRng(11);
  const out = ['atto core 1', 'unit big'];
  for (let f = 0; f < 190; f++) {
    out.push('', `fn f${f}(a, b)`, '  var s = a');
    for (let i = 0; i < 12; i++) out.push(r.chance(0.2) ? `  if a < b\n    s += a * ${i}` : `  let v${i} = s + b * ${i}`);
    out.push('  return s');
  }
  const file = fileOf(`${out.join('\n')}\n`);
  const index = modelOf(file).index;
  const view = { ...EMPTY, open: file.shape.functions.map((f) => ({ path: [f.key], by: 'click' as const })) };
  const { ms, result } = cpuMs(() => {
    const model = buildModel(index, view, null);
    return { model, layout: layoutModel(model, { narrow: null, errorText: () => '' }) };
  });
  console.info(`${result.layout.items.length} boxes, ${result.layout.wires.length} wires, ${rowsOf(result.model).length} rows: ${ms.toFixed(1)} ms`);
  expect(result.layout.items.length).toBeGreaterThan(4900);
  // the budget is 50 ms (spec 15.5): 24 ms measured alone, 28 to 34 in vitest, up to 62 beside other test runs.
  // The limit is for what grows with the square of the lines, which takes seconds
  expect(ms).toBeLessThan(150);
});
