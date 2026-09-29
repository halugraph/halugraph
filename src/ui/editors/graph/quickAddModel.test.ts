import type { NodeTypeDef } from '../../../shared';
import { buildQuickAddItems, filterQuickAdd, fitsWire, quickAddCategories } from './quickAddModel';

function def(patch: Partial<NodeTypeDef> = {}): { doc: NodeTypeDef } {
  return { doc: { function: '', approach: '', deliverables: '', preconditions: '', ...patch } };
}

const types = {
  'ui/slider': def({ description: 'A horizontal slider', category: 'UI', color: '#42a5f5', icon: 'tune', inputs: [{ name: 'min' }], outputs: [{ name: 'value' }] }),
  'ui/button': def({ description: 'A clickable button', category: 'UI', inputs: [{ name: 'label' }], outputs: [{ name: 'clicked' }] }),
  'audio/oscillator': def({ description: 'Sine/square/saw oscillator', category: 'Audio', inputs: [{ name: 'frequency' }], outputs: [{ name: 'signal' }] }),
  'audio/dac': def({ description: 'Speakers', category: 'Audio', inputs: [{ name: 'left' }] }),
  'input/mouse': def({ function: 'Tracks the mouse pointer.\nMore text.', outputs: [{ name: 'x' }] }),
  output: def({ description: 'The app', category: 'Core', color: '#f9a825', inputs: [{ name: 'content' }] }),
  comment: def({ description: 'A note', category: 'Core' }),
};

describe('buildQuickAddItems', () => {
  it('lists every type plus missing special types, sorted by category then name', () => {
    const items = buildQuickAddItems(types);
    const names = items.map((i) => i.type);
    for (const t of ['freeform', 'graph-input', 'graph-output', 'subgraph', 'comment', 'output']) expect(names).toContain(t);
    expect(names.indexOf('audio/dac')).toBeLessThan(names.indexOf('audio/oscillator'));
    const cats = items.map((i) => i.category);
    expect([...cats]).toEqual([...cats].sort());
  });

  it('fills description, category, color, icon and port counts', () => {
    const items = buildQuickAddItems(types);
    const slider = items.find((i) => i.type === 'ui/slider')!;
    expect(slider).toMatchObject({ description: 'A horizontal slider', category: 'UI', color: '#42a5f5', icon: 'tune', inputs: 1, outputs: 1 });
    const mouse = items.find((i) => i.type === 'input/mouse')!;
    expect(mouse.category).toBe('Input'); // from the folder
    expect(mouse.description).toBe('Tracks the mouse pointer.'); // first line of the function
    const sub = items.find((i) => i.type === 'subgraph')!;
    expect(sub.def).toBeUndefined();
    expect(sub.category).toBe('Core');
    expect(sub.description).toMatch(/another graph/);
    const gin = items.find((i) => i.type === 'graph-input')!;
    expect(gin).toMatchObject({ inputs: 0, outputs: 1 });
    const gout = items.find((i) => i.type === 'graph-output')!;
    expect(gout).toMatchObject({ inputs: 1, outputs: 0 });
    expect(items.find((i) => i.type === 'comment')).toMatchObject({ inputs: 0, outputs: 0 });
  });

  it('works with no node types at all', () => {
    expect(buildQuickAddItems({}).map((i) => i.type).sort()).toEqual(['comment', 'freeform', 'graph-input', 'graph-output', 'output', 'subgraph']);
  });

  it('truncates very long first lines', () => {
    const items = buildQuickAddItems({ 'x/long': def({ function: 'y'.repeat(300) }) });
    expect(items.find((i) => i.type === 'x/long')!.description.length).toBeLessThanOrEqual(120);
  });
});

describe('quickAddCategories', () => {
  it('lists categories in item order without duplicates', () => {
    expect(quickAddCategories(buildQuickAddItems(types))).toEqual(['Audio', 'Core', 'Input', 'UI']);
  });
});

describe('filterQuickAdd', () => {
  const items = buildQuickAddItems(types);

  it('keeps the order for an empty query', () => {
    expect(filterQuickAdd(items, '').map((r) => r.item.type)).toEqual(items.map((i) => i.type));
    expect(filterQuickAdd(items, '   ').map((r) => r.item.type)).toEqual(items.map((i) => i.type));
  });

  it('ranks name matches first, with highlight indices', () => {
    const r = filterQuickAdd(items, 'osc');
    expect(r[0].item.type).toBe('audio/oscillator');
    expect(r[0].indices.length).toBe(3);
    expect(filterQuickAdd(items, 'sli')[0].item.type).toBe('ui/slider');
  });

  it('matches categories and description words', () => {
    const byCat = filterQuickAdd(items, 'audio').map((r) => r.item.type);
    expect(byCat).toEqual(expect.arrayContaining(['audio/oscillator', 'audio/dac']));
    const byDesc = filterQuickAdd(items, 'speakers').map((r) => r.item.type);
    expect(byDesc).toEqual(['audio/dac']);
    const words = filterQuickAdd(items, 'clickable button').map((r) => r.item.type);
    expect(words).toContain('ui/button');
    expect(filterQuickAdd(items, 'zzzzqqq')).toEqual([]);
  });

  it('is case-insensitive and unicode-safe', () => {
    expect(filterQuickAdd(items, 'OSC')[0].item.type).toBe('audio/oscillator');
    expect(() => filterQuickAdd(items, 'İ✨')).not.toThrow();
  });

  it('restricts to a category', () => {
    const r = filterQuickAdd(items, '', { category: 'UI' });
    expect(r.map((x) => x.item.type)).toEqual(['ui/button', 'ui/slider']);
    expect(filterQuickAdd(items, 'osc', { category: 'UI' })).toEqual([]);
  });

  it('only offers types that can take a dangling wire', () => {
    const fromOutput = filterQuickAdd(items, '', { wireSide: 'output' }).map((r) => r.item.type);
    expect(fromOutput).toContain('audio/dac');
    expect(fromOutput).toContain('output');
    expect(fromOutput).toContain('subgraph');
    expect(fromOutput).not.toContain('input/mouse');
    expect(fromOutput).not.toContain('comment');
    const fromInput = filterQuickAdd(items, '', { wireSide: 'input' }).map((r) => r.item.type);
    expect(fromInput).toContain('input/mouse');
    expect(fromInput).toContain('graph-input');
    expect(fromInput).not.toContain('audio/dac');
    expect(fromInput).not.toContain('graph-output');
  });
});

describe('fitsWire', () => {
  it('needs a port on the opposite side', () => {
    const items = buildQuickAddItems(types);
    const dac = items.find((i) => i.type === 'audio/dac')!;
    expect(fitsWire(dac, 'output')).toBe(true);
    expect(fitsWire(dac, 'input')).toBe(false);
  });
});
