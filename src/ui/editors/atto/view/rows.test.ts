/** Rows of the keyboard and the screen reader, the state of what is open, the keys, the details, and the text beside it. */
import { randomProgram } from '../../../../shared/atto/testPrograms';
import { makeRng } from '../../../../shared/testHelpers';
import { PROGRAM_KEYS } from '../../../help/shortcuts';
import { NAMES_DARK, NAMES_LIGHT } from './colors';
import { tell, wayTo } from './tell';
import { ATTO_BINDINGS, attoActionFor } from './keys';
import { pathId } from './model';
import { closePath, openPath, partsInOrder, rowIdOf, rowsOf, togglePath, toggled } from './rows';
import { PROGRAMS, fileOf, modelOf, openedAtRandom } from './testViews';
import { pathAt, rangeOf, textMarks } from './textMarks';

it('rows form a tree: levels, positions and parents fit, whatever is open', () => {
  for (let seed = 1; seed <= 60; seed++) {
    const r = makeRng(seed);
    const file = fileOf(randomProgram(r));
    const rows = rowsOf(modelOf(file, openedAtRandom(file, r)));
    const kids = new Map<number, number[]>();
    rows.forEach((row, i) => {
      expect(row.up).toBeLessThan(i);
      expect(row.level).toBe(row.up < 0 ? 1 : rows[row.up].level + 1);
      kids.set(row.up, [...(kids.get(row.up) ?? []), i]);
      expect(row.label).not.toMatch(/undefined|\bnull\b/);
    });
    for (const all of kids.values()) all.forEach((i, n) => expect([rows[i].pos, rows[i].size], `seed ${seed} ${rows[i].label}`).toEqual([n + 1, all.length]));
  }
});

it('a row is read as text, type and marks', () => {
  const file = fileOf(PROGRAMS.errors);
  const main = file.shape.functions.find((f) => f.name === 'main')!;
  const rows = rowsOf(modelOf(file, { open: [{ path: [main.key], by: 'click' }] })).map((r) => r.label);
  expect(rows).toContain('line 14, let b = n * f, what it gives is not known, error: int * float: two types, and nothing converts silently');
  expect(rows.some((r) => r.startsWith('function tune, takes x, any fraction, gives the same type as x, used in 1 place'))).toBe(true);
});

it('opening: a click pins what zooming opened, zooming never unpins, closing keeps what is further in', () => {
  const zoomed = openPath([], ['f'], 'zoom');
  expect(zoomed).toEqual([{ path: ['f'], by: 'zoom' }]);
  const pinned = openPath(zoomed, ['f']);
  expect(pinned).toEqual([{ path: ['f'], by: 'click' }]);
  expect(openPath(pinned, ['f'], 'zoom')).toBe(pinned);
  const both = openPath(pinned, ['f', 'c']);
  expect(closePath(both, ['f'])).toEqual([{ path: ['f', 'c'], by: 'click' }]);
  expect(togglePath(togglePath(both, ['f']), ['f'])).toHaveLength(2);
  expect(toggled([['a']], ['a'])).toEqual([]);
  const same = [['a']];
  expect(toggled(same, ['a'], true)).toBe(same);
});

it('a selected part stands in the row of its line, and in what is around it once that is closed', () => {
  const file = fileOf(PROGRAMS.tour);
  const fn = file.shape.functions.find((f) => f.name === 'average')!;
  const line = fn.body[0];
  const open = modelOf(file, { open: [{ path: [fn.key], by: 'click' }] });
  const ids = new Set(rowsOf(open).map((r) => r.id));
  const part = line.parts[0];
  expect(rowIdOf(open, [fn.key, part.key], (id) => ids.has(id))).toBe(pathId([fn.key, line.key]));
  const closed = modelOf(file);
  const cards = new Set(rowsOf(closed).map((r) => r.id));
  expect(rowIdOf(closed, [fn.key, part.key], (id) => cards.has(id))).toBe(fn.key);
  expect(rowIdOf(closed, ['gone'], (id) => cards.has(id))).toBeNull();
});

it('each key of the table is known, and typing says that this is read only', () => {
  const press = (key: string, more: Partial<KeyboardEventInit> = {}) => attoActionFor(new KeyboardEvent('keydown', { key, ...more }));
  expect(press('ArrowDown')).toEqual({ kind: 'move', by: 1 });
  expect(press('ArrowDown', { ctrlKey: true })).toEqual({ kind: 'tab' });
  expect(press('e')).toEqual({ kind: 'error', by: 1 });
  expect(press('E', { shiftKey: true })).toEqual({ kind: 'error', by: -1 });
  expect(press(' ')).toEqual({ kind: 'tree' });
  expect(press('x')).toEqual({ kind: 'readOnly' });
  expect(press('Delete')).toEqual({ kind: 'readOnly' });
  expect(press('s', { ctrlKey: true })).toBeNull();
  expect(new Set(ATTO_BINDINGS.flatMap((b) => b.keys)).size).toBe(ATTO_BINDINGS.flatMap((b) => b.keys).length);
});

it('the shortcuts dialog lists the keys of the drawing', () => {
  const listed = PROGRAM_KEYS.flatMap((k) => k.keys.flatMap((x) => (x === 'Alt+Arrows' ? ['Alt+Left', 'Alt+Right', 'Alt+Up', 'Alt+Down'] : [x])));
  expect(listed.sort()).toEqual(ATTO_BINDINGS.filter((b) => b.action.kind !== 'readOnly').flatMap((b) => b.keys).sort());
});

it('the details of an error lead to every line that brought a type', () => {
  const file = fileOf(PROGRAMS.errors);
  const main = file.shape.functions.find((f) => f.name === 'main')!;
  const model = modelOf(file, { open: [{ path: [main.key], by: 'click' }] });
  const line = main.body.find((l) => l.text === 'let b = n * f')!;
  const told = tell(model, rowsOf(model), [main.key, line.key])!;
  expect(told.errors[0].causes.map((c) => c.text)).toEqual(['line 11: let int n = 4', 'line 12: let float f = 1.5']);
  for (const e of file.report!.errors) expect(wayTo(model, e.node, e.line)).not.toBeNull();
  expect(tell(model, rowsOf(model), null)).toBeNull();
});

it('the text: marks lie in their lines and never on each other, and a caret finds the thing whose range it stands in', () => {
  for (const text of [...Object.values(PROGRAMS), ...Array.from({ length: 30 }, (_, i) => randomProgram(makeRng(i + 1)))]) {
    const file = fileOf(text);
    const ix = modelOf(file).index;
    const lines = text.split('\n');
    const used = new Set<string>();
    for (const m of textMarks(ix, lines)) {
      expect(m.from >= 1 && m.to > m.from && m.to <= lines[m.line - 1].length + 1).toBe(true);
      if (m.cls === 'name' && m.makes === undefined) continue;
      for (let c = m.from; c < m.to; c++) {
        expect(used.has(`${m.line}:${c}`), `${lines[m.line - 1]} at ${c}`).toBe(false);
        used.add(`${m.line}:${c}`);
      }
    }
    for (const f of file.shape.functions)
      for (const l of f.body) {
        const range = rangeOf(ix, l.key, lines)!;
        expect(range.line).toBe(l.line);
        const found = pathAt(ix, l.line, range.from, lines)!;
        expect(found[0]).toBe(f.key);
        expect(ix.byKey.get(found[1])?.line).toBe(l);
      }
  }
});

it('the parts of a tree in order start with the whole', () => {
  const file = fileOf(PROGRAMS.blocks);
  const soft = file.shape.functions.find((f) => f.name === 'soft')!;
  const last = soft.body.at(-1)!;
  const row = rowsOf(modelOf(file, { open: [{ path: [soft.key], by: 'click' }], trees: [[soft.key, last.key]] })).find((r) => r.id === pathId([soft.key, last.key]))!.row!;
  expect(partsInOrder(row.tree).map((p) => p.word)).toEqual(['+', 'k', '/', 'over', '+', '1', 'over']);
});

it('every colour of a name is read easily on its node, and as a chip', () => {
  const channels = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  const light = (rgb: number[]) => {
    const [r, g, b] = rgb.map((v) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrast = (a: number[], b: number[]) => {
    const [x, y] = [light(a), light(b)].sort((p, q) => q - p);
    return (x + 0.05) / (y + 0.05);
  };
  for (const [names, ground, share] of [[NAMES_DARK, '#2b2b2b', 0.15], [NAMES_LIGHT, '#ffffff', 0.09]] as const) for (const c of names) {
    const chip = channels(c).map((v, i) => v * share + channels(ground)[i] * (1 - share));
    expect(contrast(channels(c), channels(ground)), c).toBeGreaterThan(4.5);
    expect(contrast(channels(c), chip), `${c} as a chip`).toBeGreaterThan(4.5);
  }
});
