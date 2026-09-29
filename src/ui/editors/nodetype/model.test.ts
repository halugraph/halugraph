import type { GraphDoc, NodeTypeDef, PortSpec } from '../../../shared/types';
import { makeGraph, makeNode, makeNodeType } from '../../test/fixtures';
import {
  COLOR_PALETTE,
  CORE_FIELDS,
  addPortSpec,
  applyYamlText,
  cssColorToHex,
  effectiveCategory,
  isSpecialType,
  knownCategories,
  movePortSpec,
  nodeTypeUsages,
  normalizeColorInput,
  readableTextOn,
  removePortSpec,
  setOptionalField,
  suggestPortName,
  tint,
  updatePortSpec,
  validatePortName,
} from './model';

const graphsOf = (rec: Record<string, GraphDoc>) => Object.fromEntries(Object.entries(rec).map(([k, doc]) => [k, { doc }]));
const typesOf = (rec: Record<string, NodeTypeDef>) => Object.fromEntries(Object.entries(rec).map(([k, doc]) => [k, { doc }]));

describe('nodeTypeUsages', () => {
  it('lists graphs (sorted) and node ids (in graph order) that use a type', () => {
    const graphs = graphsOf({
      synth: makeGraph([makeNode('osc2', 'audio/oscillator'), makeNode('dac', 'audio/dac'), makeNode('osc1', 'audio/oscillator', { label: 'Bass' })]),
      'a/voice': makeGraph([makeNode('o', 'audio/oscillator')]),
      main: makeGraph([makeNode('app', 'output')]),
    });
    expect(nodeTypeUsages(graphs, 'audio/oscillator')).toEqual([
      { graph: 'a/voice', nodes: [{ id: 'o' }] },
      { graph: 'synth', nodes: [{ id: 'osc2' }, { id: 'osc1', label: 'Bass' }] },
    ]);
  });

  it('returns [] when unused and matches the type exactly (case-sensitive, no prefix match)', () => {
    const graphs = graphsOf({ g: makeGraph([makeNode('a', 'ui/Slider'), makeNode('b', 'ui/slider2')]) });
    expect(nodeTypeUsages(graphs, 'ui/slider')).toEqual([]);
    expect(nodeTypeUsages({}, 'ui/slider')).toEqual([]);
  });

  it('handles unicode ids and names with spaces-free slashes', () => {
    const graphs = graphsOf({ 'ü/größe': makeGraph([makeNode('_x', 'my/type')]) });
    expect(nodeTypeUsages(graphs, 'my/type')).toEqual([{ graph: 'ü/größe', nodes: [{ id: '_x' }] }]);
  });
});

describe('categories', () => {
  it('effectiveCategory uses the explicit category or the folder default', () => {
    expect(effectiveCategory('audio/dac', makeNodeType({ category: 'Sound' }))).toBe('Sound');
    expect(effectiveCategory('audio/dac', makeNodeType())).toBe('Audio');
    expect(effectiveCategory('ui/x', makeNodeType({ category: '   ' }))).toBe('UI');
    expect(effectiveCategory('output', makeNodeType())).toBe('Core');
  });

  it('knownCategories is unique and sorted case-insensitively', () => {
    const types = typesOf({
      'audio/dac': makeNodeType({ category: 'Audio' }),
      'audio/osc': makeNodeType(),
      'ui/b': makeNodeType({ category: 'UI' }),
      'x/y': makeNodeType({ category: 'effects' }),
      output: makeNodeType(),
    });
    expect(knownCategories(types)).toEqual(['Audio', 'Core', 'effects', 'UI']);
    expect(knownCategories({})).toEqual([]);
  });
});

describe('setOptionalField', () => {
  const base: NodeTypeDef = makeNodeType({ description: 'd', category: 'C', color: '#ffffff', icon: 'speaker' });

  it('sets a value and returns a new object', () => {
    const next = setOptionalField(base, 'description', 'new');
    expect(next).not.toBe(base);
    expect(next.description).toBe('new');
    expect(base.description).toBe('d');
  });

  it('removes the key when the value is empty or whitespace', () => {
    for (const key of ['description', 'category', 'color', 'icon'] as const) {
      const next = setOptionalField(base, key, '  ');
      expect(Object.prototype.hasOwnProperty.call(next, key)).toBe(false);
    }
  });

  it('returns the same object when nothing changes', () => {
    expect(setOptionalField(base, 'category', 'C')).toBe(base);
    const noDesc = makeNodeType();
    expect(setOptionalField(noDesc, 'description', '')).toBe(noDesc);
  });

  it('keeps the exact text of descriptions (no trimming of inner/trailing text)', () => {
    expect(setOptionalField(base, 'description', 'Hello  world ').description).toBe('Hello  world ');
  });
});

describe('port specs', () => {
  const list: PortSpec[] = [{ name: 'a' }, { name: 'b', description: 'B' }, { name: 'c', extra: { default: 1 } }];

  it('suggestPortName picks the first free name', () => {
    expect(suggestPortName([], 'in')).toBe('in');
    expect(suggestPortName([{ name: 'in' }], 'in')).toBe('in2');
    expect(suggestPortName([{ name: 'in' }, { name: 'in2' }], 'in')).toBe('in3');
  });

  it('addPortSpec appends (to undefined lists too)', () => {
    expect(addPortSpec(undefined, 'x')).toEqual([{ name: 'x' }]);
    expect(addPortSpec(list, 'd')).toEqual([...list, { name: 'd' }]);
  });

  it('removePortSpec removes by index; out of range is a no-op', () => {
    expect(removePortSpec(list, 1)).toEqual([{ name: 'a' }, { name: 'c', extra: { default: 1 } }]);
    expect(removePortSpec(list, 5)).toBe(list);
    expect(removePortSpec(list, -1)).toBe(list);
  });

  it('movePortSpec reorders; invalid moves are no-ops', () => {
    expect(movePortSpec(list, 0, 2).map((p) => p.name)).toEqual(['b', 'c', 'a']);
    expect(movePortSpec(list, 2, 0).map((p) => p.name)).toEqual(['c', 'a', 'b']);
    expect(movePortSpec(list, 1, 1)).toBe(list);
    expect(movePortSpec(list, 0, 3)).toBe(list);
    expect(movePortSpec(list, -1, 0)).toBe(list);
  });

  it('updatePortSpec patches name / description and keeps extra', () => {
    const next = updatePortSpec(list, 2, { name: 'cc' });
    expect(next[2]).toEqual({ name: 'cc', extra: { default: 1 } });
    const withDesc = updatePortSpec(list, 0, { description: 'first' });
    expect(withDesc[0]).toEqual({ name: 'a', description: 'first' });
    const cleared = updatePortSpec(list, 1, { description: '' });
    expect(cleared[1]).toEqual({ name: 'b' });
    expect(updatePortSpec(list, 9, { name: 'z' })).toBe(list);
    expect(updatePortSpec(list, 0, { name: 'a' })).toBe(list);
  });

  it('validatePortName reports duplicates and dots', () => {
    expect(validatePortName([{ name: 'a' }, { name: 'a' }], 1)).toMatch(/already/i);
    expect(validatePortName([{ name: 'a' }, { name: 'b' }], 1)).toBeNull();
    expect(validatePortName([{ name: '' }, { name: '' }], 1)).toBeNull();
    expect(validatePortName([{ name: 'x y' }], 0)).toBeNull();
    expect(validatePortName([{ name: '#3' }], 0)).toMatch(/#/);
  });
});

describe('colors', () => {
  it('normalizes hex input', () => {
    expect(normalizeColorInput('#ABC')).toEqual({ ok: true, value: '#aabbcc' });
    expect(normalizeColorInput('7e57c2')).toEqual({ ok: true, value: '#7e57c2' });
    expect(normalizeColorInput('  #7E57C2 ')).toEqual({ ok: true, value: '#7e57c2' });
    expect(normalizeColorInput('#7e57c280')).toEqual({ ok: true, value: '#7e57c280' });
    expect(normalizeColorInput('')).toEqual({ ok: true, value: '' });
  });

  it('accepts css color functions and names as typed, rejects garbage', () => {
    expect(normalizeColorInput('rgb(1, 2, 3)')).toEqual({ ok: true, value: 'rgb(1, 2, 3)' });
    expect(normalizeColorInput('hsl(200 50% 50%)')).toEqual({ ok: true, value: 'hsl(200 50% 50%)' });
    expect(normalizeColorInput('tomato')).toEqual({ ok: true, value: 'tomato' });
    expect(normalizeColorInput('#12')).toMatchObject({ ok: false });
    expect(normalizeColorInput('#ggg')).toMatchObject({ ok: false });
    expect(normalizeColorInput('not a color!')).toMatchObject({ ok: false });
  });

  it('only accepts colors the canvas and the Library can show (no oklch(), var(), url() …)', () => {
    // components/NodeTypeIcon.safeCssColor ignores these, so the node would silently keep its category color.
    for (const bad of ['oklch(0.7 0.1 200)', 'lab(50% 40 59)', 'color(display-p3 1 0 0)', 'var(--x)', 'rgb(var(--x))', 'url(x)', 'calc(1)']) {
      expect(normalizeColorInput(bad), bad).toMatchObject({ ok: false });
    }
  });

  it('knows the color keywords itself and asks the browser about color functions when it can tell (CSS.supports)', () => {
    const supports = vi.fn((_p: string, v: string) => v !== 'rgb(1 2 3 4 5)');
    vi.stubGlobal('CSS', { supports });
    try {
      expect(normalizeColorInput('tomato')).toEqual({ ok: true, value: 'tomato' });
      expect(normalizeColorInput('banana')).toMatchObject({ ok: false }); // not a keyword: rejected without asking
      expect(supports).not.toHaveBeenCalledWith('color', 'banana');
      expect(normalizeColorInput('rgb(1 2 3 4 5)')).toMatchObject({ ok: false });
      expect(supports).toHaveBeenCalledWith('color', 'rgb(1 2 3 4 5)');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('resolves color keywords from a static table (also without a canvas, e.g. jsdom)', () => {
    expect(cssColorToHex('lemonchiffon')).toBe('#fffacd');
    expect(cssColorToHex(' Navy ')).toBe('#000080');
    expect(readableTextOn('lemonchiffon')).toBe('#000000');
    expect(readableTextOn('navy')).toBe('#ffffff');
    expect(cssColorToHex('nosuchcolor')).toBeNull();
  });

  it('resolves rgb()/hsl() through the browser canvas for contrast (white when it cannot tell)', () => {
    expect(cssColorToHex('#ABC')).toBe('#aabbcc');
    expect(cssColorToHex('rgb(255, 250, 205)')).toBeNull(); // jsdom: no canvas → unknown
    expect(readableTextOn('rgb(255, 250, 205)')).toBe('#ffffff');
    // A browser: canvas 2D normalizes any color to #rrggbb (and keeps the old value for invalid ones).
    const named: Record<string, string> = { 'rgb(255, 250, 205)': '#fffacd', 'rgb(0, 0, 128)': '#000080' };
    const ctx = {
      value: '#000000',
      get fillStyle() {
        return this.value;
      },
      set fillStyle(v: string) {
        if (v.startsWith('#')) this.value = v;
        else if (named[v]) this.value = named[v];
      },
    };
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Chrome/140');
    // Only the 2D context's fillStyle is used.
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as unknown as CanvasRenderingContext2D);
    expect(cssColorToHex('rgb(255, 250, 205)')).toBe('#fffacd');
    expect(readableTextOn('rgb(255, 250, 205)')).toBe('#000000');
    expect(readableTextOn('rgb(0, 0, 128)')).toBe('#ffffff');
    expect(cssColorToHex('rgb(1 2 3 4 5)')).toBeNull();
  });

  it('tint never throws: rgba() for hex colors, color-mix() for names and functions', () => {
    expect(tint('#ff0000', 0.5)).toBe('rgba(255, 0, 0, 0.5)');
    expect(tint('#F00', 0.5)).toBe('rgba(255, 0, 0, 0.5)');
    expect(tint('tomato', 0.16)).toBe('color-mix(in srgb, tomato 16%, transparent)');
    expect(tint('rebeccapurple', 0)).toBe('color-mix(in srgb, rebeccapurple 0%, transparent)');
    // MUI's alpha() misreads the space syntax (and throws on names) — never use it for these.
    expect(tint('hsl(200 50% 50%)', 0.3)).toBe('color-mix(in srgb, hsl(200 50% 50%) 30%, transparent)');
    expect(tint('rgb(0, 0, 255)', 0.25)).toBe('color-mix(in srgb, rgb(0, 0, 255) 25%, transparent)');
  });

  it('readableTextOn picks dark text on light colors and light text on dark ones', () => {
    expect(readableTextOn('#ffffff')).toBe('#000000');
    expect(readableTextOn('#fff176')).toBe('#000000');
    expect(readableTextOn('#000000')).toBe('#ffffff');
    expect(readableTextOn('#5c6bc0')).toBe('#ffffff');
    expect(readableTextOn('tomato')).toBe(readableTextOn('#ff6347'));
  });

  it('the palette has unique valid hex colors, including the library colors', () => {
    const values = COLOR_PALETTE.map((c) => c.value);
    expect(new Set(values).size).toBe(values.length);
    for (const v of values) expect(v).toMatch(/^#[0-9a-f]{6}$/);
    for (const lib of ['#7e57c2', '#42a5f5', '#ff7043', '#26a69a', '#f9a825']) expect(values).toContain(lib);
  });
});

describe('applyYamlText', () => {
  it('parses valid YAML into a definition', () => {
    const res = applyYamlText('description: Hi\nfunction: |\n  Does it\n', 'my/type');
    expect(res.ok).toBe(true);
    expect(res.value.description).toBe('Hi');
    expect(res.value.function).toBe('Does it\n');
    expect(res.diagnostics).toEqual([]);
  });

  it('reports syntax errors with line numbers and is not ok', () => {
    const res = applyYamlText('description: [unclosed\n', 'my/type');
    expect(res.ok).toBe(false);
    expect(res.diagnostics.some((d) => d.severity === 'error' && typeof d.line === 'number')).toBe(true);
  });

  it('is ok with warnings only', () => {
    const res = applyYamlText('function: a\nFunction: b\n', 'my/type');
    expect(res.ok).toBe(true);
    expect(res.diagnostics.some((d) => d.severity === 'warning')).toBe(true);
  });

  it('rejects a non-mapping document', () => {
    expect(applyYamlText('- a\n- b\n', 't').ok).toBe(false);
  });
});

describe('misc', () => {
  it('CORE_FIELDS lists the four core fields in order with hints', () => {
    expect(CORE_FIELDS.map((f) => f.key)).toEqual(['function', 'approach', 'deliverables', 'preconditions']);
    for (const f of CORE_FIELDS) expect(f.hint.length).toBeGreaterThan(10);
  });

  it('isSpecialType knows the six special types', () => {
    for (const t of ['output', 'freeform', 'graph-input', 'graph-output', 'subgraph', 'comment']) expect(isSpecialType(t)).toBe(true);
    expect(isSpecialType('ui/button')).toBe(false);
  });
});
