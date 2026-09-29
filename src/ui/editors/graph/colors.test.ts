import { CATEGORY_COLORS, categoryColor, nodeTypeColor as sharedNodeTypeColor } from '../../components/NodeTypeIcon';
import { typeDef } from './test-utils';
import { UNKNOWN_TYPE_COLOR, nodeTypeColor, readableTextColor, withAlpha } from './colors';

describe('nodeTypeColor', () => {
  it('prefers the definition color (any safe CSS color, as in the Library)', () => {
    expect(nodeTypeColor('audio/osc', typeDef({ color: '#123456' }))).toBe('#123456');
    expect(nodeTypeColor('audio/osc', typeDef({ color: ' tomato ' }))).toBe('tomato');
    expect(nodeTypeColor('audio/osc', typeDef({ color: 'hsl(10, 50%, 50%)' }))).toBe('hsl(10, 50%, 50%)');
  });
  it('rejects colors that could smuggle CSS', () => {
    expect(nodeTypeColor('audio/osc', typeDef({ color: 'url(x)' }))).toBe(CATEGORY_COLORS.audio);
    expect(nodeTypeColor('audio/osc', typeDef({ color: 'red;background:blue' }))).toBe(CATEGORY_COLORS.audio);
  });
  it('falls back to the definition category, then the folder category (custom ones get their hashed hue)', () => {
    expect(nodeTypeColor('x/y', typeDef({ color: 'not a color', category: 'Audio' }))).toBe(CATEGORY_COLORS.audio);
    expect(nodeTypeColor('audio/thing', typeDef())).toBe(CATEGORY_COLORS.audio);
    expect(nodeTypeColor('ui/thing', undefined, true)).toBe(CATEGORY_COLORS.ui);
    expect(nodeTypeColor('mine/thing', typeDef({ category: 'My stuff' }))).toBe(categoryColor('My stuff'));
    expect(nodeTypeColor('mine/thing', typeDef({ category: 'My stuff' }))).not.toBe(nodeTypeColor('mine/thing', typeDef({ category: 'Robots' })));
  });
  it('is the shared color whenever the type has a definition', () => {
    for (const [type, def] of [
      ['ui/slider', typeDef({ color: '#42a5f5', category: 'UI' })],
      ['math/add', typeDef()],
      ['output', typeDef({ color: '#f9a825' })],
      ['weird', typeDef({ category: '  ' })],
    ] as const) expect(nodeTypeColor(type, def)).toBe(sharedNodeTypeColor(type, def));
  });
  it('uses the special colors for special types without a definition', () => {
    expect(nodeTypeColor('output', undefined)).toBe('#f9a825');
    expect(nodeTypeColor('comment', undefined)).toBe('#fff176');
    expect(nodeTypeColor('subgraph', undefined, true)).toBe('#5c6bc0');
  });
  it('greys out unknown types (also names like __proto__)', () => {
    expect(nodeTypeColor('nope/nothing', undefined)).toBe(UNKNOWN_TYPE_COLOR);
    expect(nodeTypeColor('__proto__', undefined)).toBe(UNKNOWN_TYPE_COLOR);
    expect(nodeTypeColor('constructor', undefined)).toBe(UNKNOWN_TYPE_COLOR);
  });
});

describe('readableTextColor', () => {
  it('picks dark text on light colors and light text on dark colors', () => {
    expect(readableTextColor('#fff176')).toBe('#1f1f1f');
    expect(readableTextColor('#ffffff')).toBe('#1f1f1f');
    expect(readableTextColor('#000000')).toBe('#ffffff');
    expect(readableTextColor('#7e57c2')).toBe('#ffffff');
    expect(readableTextColor('#fff')).toBe('#1f1f1f');
  });
  it('reads rgb() / hsl() colors too', () => {
    expect(readableTextColor('rgb(255, 241, 118)')).toBe('#1f1f1f');
    expect(readableTextColor('hsl(0, 0%, 95%)')).toBe('#1f1f1f');
    expect(readableTextColor('hsl(260, 50%, 30%)')).toBe('#ffffff');
  });
  it('reads color keywords like their hex value (named definition colors get the right text color)', () => {
    expect(readableTextColor('yellow')).toBe('#1f1f1f');
    expect(readableTextColor(' Yellow ')).toBe('#1f1f1f');
    expect(readableTextColor('white')).toBe('#1f1f1f');
    expect(readableTextColor('lightyellow')).toBe('#1f1f1f');
    expect(readableTextColor('navy')).toBe('#ffffff');
    for (const [name, hex] of [['tomato', '#ff6347'], ['gold', '#ffd700'], ['khaki', '#f0e68c'], ['teal', '#008080']]) {
      expect(readableTextColor(name), name).toBe(readableTextColor(hex));
    }
  });
  it('defaults to light text for colors it cannot parse', () => {
    expect(readableTextColor('nonsense')).toBe('#ffffff');
    expect(readableTextColor('')).toBe('#ffffff');
    expect(readableTextColor('#12')).toBe('#ffffff');
  });
});

describe('withAlpha', () => {
  it('mixes with transparent', () => {
    expect(withAlpha('#ff0000', 0.5)).toBe('color-mix(in srgb, #ff0000 50%, transparent)');
    expect(withAlpha('hsl(1, 2%, 3%)', 0.123)).toBe('color-mix(in srgb, hsl(1, 2%, 3%) 12.3%, transparent)');
  });
  it('clamps the opacity', () => {
    expect(withAlpha('#000', 2)).toContain(' 100%');
    expect(withAlpha('#000', -1)).toContain(' 0%');
  });
});
