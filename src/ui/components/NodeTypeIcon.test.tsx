import { render } from '@testing-library/react';
import { ThemeProvider, decomposeColor, getContrastRatio, hexToRgb } from '@mui/material/styles';
import { parseNodeTypeYaml } from '../../shared';
import { entityNameFromRelPath } from '../../shared/names';
import type { NodeTypeDef } from '../../shared/types';
import { makeNodeType } from '../test/fixtures';
import { createAppTheme, hlgTokens } from '../theme';
import { hashedHueColor } from './cssColor';
import {
  CATEGORY_COLORS,
  NEUTRAL_TYPE_COLOR,
  NODE_ICONS,
  categoryColor,
  NodeTypeIcon,
  iconKey,
  nodeTypeCategory,
  nodeTypeColor,
  nodeTypeIcon,
  readableTint,
  safeCssColor,
} from './NodeTypeIcon';

const templateFiles = import.meta.glob('../../../templates/project/nodes/**/*.yaml', { query: '?raw', import: 'default', eager: true }) as Record<
  string,
  string
>;
const templates: Array<[string, NodeTypeDef]> = Object.entries(templateFiles).map(([path, text]) => {
  const rel = path.split('/templates/project/nodes/')[1];
  return [entityNameFromRelPath(rel) ?? rel, parseNodeTypeYaml(text).value];
});

/** [hue 0–360, saturation, lightness] of a CSS color MUI can parse. */
function hslOf(color: string): [number, number, number] {
  const { values } = decomposeColor(color.startsWith('#') ? hexToRgb(color) : color);
  const [r, g, b] = values.slice(0, 3).map((v) => v / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (d === 0) return [0, 0, l];
  const s = d / (1 - Math.abs(2 * l - 1));
  const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [(h * 60 + 360) % 360, s, l];
}

const renderIcon = (ui: React.ReactElement, mode: 'dark' | 'light' = 'dark') => render(<ThemeProvider theme={createAppTheme(mode)}>{ui}</ThemeProvider>);
const svg = (c: HTMLElement) => c.querySelector('svg') as SVGSVGElement;

describe('NODE_ICONS (curated map)', () => {
  it('found the seeded node library', () => {
    expect(templates.length).toBeGreaterThanOrEqual(70);
  });

  it('covers every icon name used by the seeded node types', () => {
    const missing = templates.filter(([, def]) => def.icon && !NODE_ICONS.has(iconKey(def.icon))).map(([name, def]) => `${name}: ${def.icon}`);
    expect(missing).toEqual([]);
  });

  it('resolves every seeded node type to its own icon (never the fallback)', () => {
    for (const [name, def] of templates) {
      expect(nodeTypeIcon(name, def), name).toBe(NODE_ICONS.get(iconKey(def.icon ?? '')));
    }
  });

  it('gives every seeded category a color and the seeded colors are valid CSS', () => {
    for (const [name, def] of templates) {
      expect(CATEGORY_COLORS[nodeTypeCategory(name, def).toLowerCase()], name).toBeTruthy();
      if (def.color) expect(safeCssColor(def.color), name).toBe(def.color);
    }
  });
});

describe('NODE_ICONS extras for user-made types', () => {
  // The names the canvas's former icon map had on top of the seeded ones (artists and agents use them).
  const EXTRAS = [
    'alarm', 'album', 'bar_chart', 'bluetooth', 'calendar_today', 'cloud', 'color_lens', 'crop_free', 'event', 'explore',
    'format_quote', 'gamepad', 'headphones', 'http', 'insights', 'language', 'lens', 'link', 'location_on', 'notes',
    'opacity', 'pause', 'pie_chart', 'play_arrow', 'queue_music', 'search', 'send', 'settings', 'stop', 'sync',
    'translate', 'usb', 'volume_off', 'wifi',
  ];
  it.each(EXTRAS)('has %s (resolved from the def, not the category fallback)', (name) => {
    expect(NODE_ICONS.has(name)).toBe(true);
    expect(nodeTypeIcon('weird/x', makeNodeType({ icon: name }))).toBe(NODE_ICONS.get(name));
    expect(nodeTypeIcon('weird/x', makeNodeType({ icon: name }))).not.toBe(nodeTypeIcon('weird/x', makeNodeType()));
  });
  it('maps every name to a distinct component', () => {
    const comps = [...NODE_ICONS.values()];
    expect(new Set(comps).size).toBe(comps.length);
  });
});

describe('iconKey', () => {
  it.each([
    ['graphic_eq', 'graphic_eq'],
    [' Graphic_Eq ', 'graphic_eq'],
    ['graphic-eq', 'graphic_eq'],
    ['graphic eq', 'graphic_eq'],
    ['GraphicEq', 'graphic_eq'],
    ['graphicEq', 'graphic_eq'],
    ['ThreeDRotation', 'three_d_rotation'],
    ['3d_rotation', '3d_rotation'],
    ['', ''],
  ])('%j → %j', (input, out) => expect(iconKey(input)).toBe(out));
});

describe('nodeTypeIcon', () => {
  const ICON = (name: string) => NODE_ICONS.get(name);

  it('uses the def icon', () => {
    expect(nodeTypeIcon('audio/oscillator', makeNodeType({ icon: 'waves' }))).toBe(ICON('waves'));
  });

  it('accepts other spellings of the icon name', () => {
    expect(nodeTypeIcon('x', makeNodeType({ icon: 'GraphicEq' }))).toBe(ICON('graphic_eq'));
    expect(nodeTypeIcon('x', makeNodeType({ icon: 'graphic-eq' }))).toBe(ICON('graphic_eq'));
  });

  it('falls back to the category icon for unknown icon names', () => {
    const audio = nodeTypeIcon('x/y', makeNodeType({ category: 'Audio' }));
    expect(nodeTypeIcon('x/y', makeNodeType({ category: 'Audio', icon: 'no_such_icon' }))).toBe(audio);
    expect(audio).not.toBe(nodeTypeIcon('x/y', makeNodeType({ category: 'Math' })));
  });

  it('derives the category from the folder when the def has none (or no def at all)', () => {
    expect(nodeTypeIcon('audio/thing', makeNodeType())).toBe(nodeTypeIcon('x', makeNodeType({ category: 'audio' })));
    expect(nodeTypeIcon('audio/thing', undefined)).toBe(nodeTypeIcon('x', makeNodeType({ category: 'Audio' })));
    expect(nodeTypeIcon('midi/thing', null)).toBe(nodeTypeIcon('x', makeNodeType({ category: 'MIDI' })));
  });

  it('knows the special types without a definition', () => {
    expect(nodeTypeIcon('output', undefined)).toBe(ICON('web'));
    expect(nodeTypeIcon('comment', undefined)).toBe(ICON('sticky_note_2'));
    expect(nodeTypeIcon('freeform', undefined)).toBe(ICON('edit_note'));
    expect(nodeTypeIcon('graph-input', undefined)).toBe(ICON('login'));
    expect(nodeTypeIcon('graph-output', undefined)).toBe(ICON('logout'));
    expect(nodeTypeIcon('subgraph', undefined)).toBe(ICON('account_tree'));
  });

  it('has a generic fallback for unknown categories', () => {
    const generic = nodeTypeIcon('weird-stuff/x', undefined);
    expect(generic).toBeTruthy();
    expect(nodeTypeIcon('other/y', makeNodeType({ icon: 'nope' }))).toBe(generic);
  });

  it('is not fooled by prototype keys', () => {
    expect(() => nodeTypeIcon('x', makeNodeType({ icon: '__proto__' }))).not.toThrow();
    expect(() => nodeTypeIcon('x', makeNodeType({ icon: 'constructor', category: 'toString' }))).not.toThrow();
    expect(typeof nodeTypeIcon('x', makeNodeType({ icon: 'constructor', category: 'constructor' }))).not.toBe('undefined');
    expect(nodeTypeColor('x', makeNodeType({ category: 'constructor' }))).toMatch(/^#/);
  });
});

describe('colors', () => {
  it.each([
    ['#7e57c2', '#7e57c2'],
    ['#ABC', '#ABC'],
    ['#11223344', '#11223344'],
    ['rgb(1, 2, 3)', 'rgb(1, 2, 3)'],
    ['rgba(1,2,3,0.5)', 'rgba(1,2,3,0.5)'],
    ['hsl(120 50% 50%)', 'hsl(120 50% 50%)'],
    ['tomato', 'tomato'],
    ['  #7e57c2  ', '#7e57c2'],
    ['#12', null],
    ['red; background: url(x)', null],
    ['url(javascript:alert(1))', null],
    ['expression(alert(1))', null],
    ['', null],
    ['var(--x)', null],
  ])('safeCssColor(%j) → %j', (input, out) => expect(safeCssColor(input)).toBe(out));

  it('nodeTypeColor prefers the def color, then the category color, then a neutral grey', () => {
    expect(nodeTypeColor('a/b', makeNodeType({ color: '#123456' }))).toBe('#123456');
    expect(nodeTypeColor('audio/b', makeNodeType({ color: 'bad;color' }))).toBe(CATEGORY_COLORS.audio);
    expect(nodeTypeColor('ui/b', undefined)).toBe(CATEGORY_COLORS.ui);
    expect(nodeTypeColor('mystery/b', undefined)).toMatch(/^#[0-9a-f]{6}$/i);
  });

  it('categoryColor: palette colors for the standard categories (any case), a stable hashed hue for the rest', () => {
    expect(categoryColor('Audio')).toBe(CATEGORY_COLORS.audio);
    expect(categoryColor('MIDI')).toBe(CATEGORY_COLORS.midi);
    expect(categoryColor('  ui ')).toBe(CATEGORY_COLORS.ui);
    expect(categoryColor('My stuff')).toBe(hashedHueColor('my stuff'));
    expect(categoryColor('My Stuff')).toBe(categoryColor('my stuff'));
    expect(categoryColor('Sensors')).not.toBe(categoryColor('Robots'));
    expect(categoryColor('Sensors')).not.toBe(NEUTRAL_TYPE_COLOR);
    expect(categoryColor('')).toBe(NEUTRAL_TYPE_COLOR);
    expect(categoryColor('   ')).toBe(NEUTRAL_TYPE_COLOR);
    for (const k of ['constructor', 'toString', '__proto__']) expect(categoryColor(k), k).toMatch(/^#[0-9a-f]{6}$/);
  });

  it('nodeTypeColor gives custom categories their hashed hue (same for every type in it, def or folder)', () => {
    const c = nodeTypeColor('mine/a', makeNodeType({ category: 'My stuff' }));
    expect(c).toBe(hashedHueColor('my stuff'));
    expect(nodeTypeColor('other/b', makeNodeType({ category: 'my STUFF' }))).toBe(c);
    expect(nodeTypeColor('sensors/b', undefined)).toBe(categoryColor('Sensors'));
  });

  it('safeCssColor accepts only real color keywords', () => {
    expect(safeCssColor('Tomato')).toBe('Tomato');
    expect(safeCssColor('nonsense')).toBeNull();
    expect(safeCssColor('constructor')).toBeNull();
    expect(nodeTypeColor('audio/x', makeNodeType({ color: 'nonsense' }))).toBe(CATEGORY_COLORS.audio);
  });

  it('nodeTypeCategory trims the def category and falls back to the folder', () => {
    expect(nodeTypeCategory('audio/x', makeNodeType({ category: '  Sound  ' }))).toBe('Sound');
    expect(nodeTypeCategory('audio/x', makeNodeType({ category: '   ' }))).toBe('Audio');
    expect(nodeTypeCategory('x', undefined)).toBe('Core');
  });

  it('readableTint darkens light colors on the light theme and lightens dark ones on the dark theme', () => {
    expect(readableTint('#fff176', 'dark')).toBe('#fff176');
    expect(readableTint('#fff176', 'light')).not.toBe('#fff176');
    expect(readableTint('#101010', 'light')).toBe('#101010');
    expect(readableTint('#101010', 'dark')).not.toBe('#101010');
    expect(readableTint('#42a5f5', 'dark')).toBe('#42a5f5');
    expect(readableTint('#7e57c2', 'light')).toBe('#7e57c2');
  });

  // WCAG 1.4.11: graphical objects need 3:1 against the surfaces they sit on (rows: sidebar, hover, editor).
  it.each(['dark', 'light'] as const)('readableTint gives every seeded / category color 3:1 contrast on the %s theme', (mode) => {
    const colors = new Set([...Object.values(CATEGORY_COLORS), ...templates.flatMap(([, def]) => (def.color ? [def.color] : [])), '#ffffff', '#000000', '#808080']);
    const t = hlgTokens[mode];
    const low: string[] = [];
    for (const c of colors) {
      const tint = readableTint(c, mode);
      for (const bg of [t.sidebar, t.hover, t.editor]) {
        const ratio = getContrastRatio(tint, bg);
        if (ratio < 3) low.push(`${c} → ${tint} on ${bg}: ${ratio.toFixed(2)}`);
      }
    }
    expect(low).toEqual([]);
  });

  it('readableTint keeps the hue (darker / lighter, not grey)', () => {
    const [h1] = hslOf(readableTint('#c0ca33', 'light'));
    const [h0] = hslOf('#c0ca33');
    expect(Math.abs(h1 - h0)).toBeLessThan(6);
  });

  it('readableTint analyzes color keywords too (tomato is too light for the light theme as is)', () => {
    const t = readableTint('tomato', 'light');
    expect(t).not.toBe('tomato');
    expect(getContrastRatio(t, hlgTokens.light.hover)).toBeGreaterThanOrEqual(3);
    expect(readableTint('tomato', 'dark')).toBe('tomato'); // already readable: unchanged, as written
    expect(readableTint('nonsense', 'light')).toBe('nonsense');
  });

  it.each(['dark', 'light'] as const)('readableTint gives hashed category hues 3:1 contrast on the %s theme', (mode) => {
    const t = hlgTokens[mode];
    for (const cat of ['My stuff', 'Sensors', 'Robots', 'Shaders', 'Network', 'Games', 'Z', 'Ünïcödé']) {
      const tint = readableTint(categoryColor(cat), mode);
      for (const bg of [t.sidebar, t.hover, t.editor]) expect(getContrastRatio(tint, bg), `${cat} on ${bg}`).toBeGreaterThanOrEqual(3);
    }
  });
});

describe('<NodeTypeIcon>', () => {
  it('renders the type icon tinted with the type color', () => {
    // #7e57c2 already has 3:1 on the light theme, so it is used unchanged there.
    const { container } = renderIcon(<NodeTypeIcon type="audio/oscillator" def={makeNodeType({ icon: 'waves', color: '#7e57c2' })} />, 'light');
    const el = svg(container);
    expect(el).toHaveAttribute('data-testid', 'WavesIcon');
    expect(el).toHaveStyle({ color: '#7e57c2' });
    expect(el).toHaveAttribute('aria-hidden', 'true');
  });

  it('uses the size prop as the font size', () => {
    const { container } = renderIcon(<NodeTypeIcon type="ui/button" size={22} />);
    expect(svg(container)).toHaveStyle({ fontSize: '22px' });
  });

  it('is labelled when a title is given', () => {
    const { getByRole } = renderIcon(<NodeTypeIcon type="ui/button" def={makeNodeType({ icon: 'smart_button' })} title="Button" />);
    expect(getByRole('img', { name: 'Button' })).toBeInTheDocument();
  });

  it('adapts light colors to the light theme', () => {
    const def = makeNodeType({ icon: 'sticky_note_2', color: '#fff176' });
    const dark = renderIcon(<NodeTypeIcon type="comment" def={def} />, 'dark');
    expect(svg(dark.container)).toHaveStyle({ color: '#fff176' });
    dark.unmount();
    const light = renderIcon(<NodeTypeIcon type="comment" def={def} />, 'light');
    const computed = getComputedStyle(svg(light.container)).color;
    expect(computed).not.toBe('');
    expect(computed).not.toBe('rgb(255, 241, 118)');
  });

  it('accepts an explicit color override', () => {
    const { container } = renderIcon(<NodeTypeIcon type="ui/button" color="#ff0000" />);
    expect(svg(container)).toHaveStyle({ color: '#ff0000' });
  });

  it('renders the fallback for an unknown type without a definition', () => {
    const { container } = renderIcon(<NodeTypeIcon type="nope/nothing" />);
    expect(svg(container)).toBeInTheDocument();
  });
});
