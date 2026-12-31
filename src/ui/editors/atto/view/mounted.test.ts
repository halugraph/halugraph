/** Never more boxes in the page than allowed, at any zoom, and the selected thing is among them. */
import { ATTO_LIMITS } from '../../../../shared/atto/contract';
import { cpuMs, makeRng } from '../../../../shared/testHelpers';
import { layoutModel, type Layout } from './layout';
import { mountedItems, touches, type Area } from './mounted';
import { fileOf, modelOf } from './testViews';

const LIMIT = ATTO_LIMITS.mounted;
function program(functions: number): string {
  const out = ['atto core 1', 'unit big'];
  for (let f = 0; f < functions; f++) out.push('', `fn f${f}(a, b)`, '  var s = a', '  for i in 0 .. b', '    if s < a', '      s += a', '    s += b', `  return ${f ? `f${f - 1}(s, b)` : 's'}`);
  return `${out.join('\n')}\n`;
}
const at = (l: Layout, x: number, y: number, zoom: number, w = 1000, h = 800): Area => ({ x: (l.width - w / zoom) * x, y: (l.height - h / zoom) * y, w: (1.7 * w) / zoom, h: (1.7 * h) / zoom });

let big: { closed: Layout; open: Layout };
beforeAll(() => {
  const file = fileOf(program(1000));
  const options = { narrow: null, errorText: () => '' };
  big = {
    closed: layoutModel(modelOf(file), options),
    open: layoutModel(modelOf(file, { open: file.shape.functions.slice(0, 350).map((f) => ({ path: [f.key], by: 'click' })) }), options),
  };
}, 60_000);

it.each(['closed', 'open'] as const)('1,000 functions, %s: at every zoom and place at most 150', (kind) => {
  const l = big[kind];
  const r = makeRng(3);
  let most = 0;
  for (const zoom of [0.02, 0.1, 0.15, 0.2, 0.3, 0.45, 0.6, 0.8, 1, 1.5, 2.5])
    for (let i = 0; i < 12; i++) {
      const area = at(l, r.next(), r.next(), zoom);
      const selected = r.chance(0.5) ? r.pick(l.items).id : null;
      const m = mountedItems(l, area, selected);
      most = Math.max(most, m.items.length + m.groups.length);
      expect(m.items.length + m.groups.length).toBeLessThanOrEqual(LIMIT);
      const near = l.items.filter((k) => touches(k, area));
      if (near.length <= LIMIT) expect(m.items).toHaveLength(near.length);
      // what is in the window stands in it: itself, in a folded frame, or in a block of functions
      const here = new Set(m.items.map((k) => k.id));
      for (const k of near) {
        let up: string | null = k.id;
        while (up !== null && !here.has(up)) up = l.byId.get(up)?.parent ?? null;
        if (up !== null) continue;
        expect(m.groups.some((g) => k.y >= g.y - 0.01 && k.y + k.h <= g.y + g.h + 0.01)).toBe(true);
      }
    }
  expect(most).toBeGreaterThan(20);
});

it('the selected thing and its way fold last', () => {
  const l = big.open;
  const line = l.items.find((i) => i.kind === 'text' && i.depth > 2)!;
  const m = mountedItems(l, { x: 0, y: 0, w: l.width, h: 20_000 }, line.id);
  expect(m.items.length).toBeLessThanOrEqual(LIMIT);
  expect(m.items.some((i) => i.id === line.id)).toBe(true);
  expect(m.folds.size).toBeGreaterThan(0);
});

it('a step of the window is far below a frame', () => {
  const l = big.open;
  let y = 0;
  const { ms } = cpuMs(() => mountedItems(l, at(l, 0, (y = (y + 0.03) % 1), 0.45), null), { runs: 20 });
  console.info(`pan step over ${l.items.length} boxes: ${ms.toFixed(2)} ms`);
  expect(ms).toBeLessThan(8);
});
