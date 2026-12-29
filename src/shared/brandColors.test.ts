import { describe, expect, it } from 'vitest';
import { BRAND_COLORS, completeColors, contrastProblems, contrastRatio, DERIVED, mixColors, REQUIRED_COLORS, type BrandColor } from './brandColors';

const DARK = { page: '#0c0f13', editor: '#101418', sidebar: '#151a1f', widget: '#1b2127', text: '#e6eaee', textMuted: '#98a2ac', accent: '#5fb58a', onAccent: '#08130d', border: '#2a323a' };
const LIGHT = { page: '#f6f8f9', editor: '#ffffff', sidebar: '#f1f4f6', widget: '#ffffff', text: '#1c2329', textMuted: '#55616c', accent: '#1f6b47', onAccent: '#ffffff', border: '#d5dce2' };

describe('contrast and mixing', () => {
  it('contrastRatio is WCAG 2: 21 for black on white, 1 for the same colour, the same both ways', () => {
    expect(contrastRatio('#000000', '#ffffff')).toBeCloseTo(21, 5);
    expect(contrastRatio('#123456', '#123456')).toBe(1);
    expect(contrastRatio('#767676', '#ffffff')).toBeCloseTo(4.54, 2);
    expect(contrastRatio('#ffffff', '#767676')).toBe(contrastRatio('#767676', '#ffffff'));
  });

  it('mixColors goes from the first to the second', () => {
    expect(mixColors('#000000', '#ffffff', 0)).toBe('#000000');
    expect(mixColors('#000000', '#ffffff', 1)).toBe('#ffffff');
    expect(mixColors('#001000', '#ff1000', 0.5)).toBe('#801000');
  });
});

describe('completeColors: every colour a pack leaves out comes from one it gives', () => {
  it('each derived key names a source that stands before it (a new key without one would leave a hole)', () => {
    const known = new Set<string>(REQUIRED_COLORS);
    for (const [key, d] of Object.entries(DERIVED)) {
      expect(known.has(d.from), `${key} from ${d.from}`).toBe(true);
      expect(known.has(key), key).toBe(false);
      known.add(key);
    }
    expect([...known]).toEqual([...BRAND_COLORS]);
  });

  it.each([['dark', DARK], ['light', LIGHT]] as const)('the required colours alone give a full, readable %s mode', (_name, given) => {
    const { colors, derived } = completeColors(given);
    expect(Object.keys(colors).sort()).toEqual([...BRAND_COLORS].sort());
    for (const key of BRAND_COLORS) expect(colors[key], key).toMatch(/^#[0-9a-f]{6}$/);
    expect(derived).toEqual(Object.keys(DERIVED));
    expect(contrastProblems(colors).filter((p) => !p.note)).toEqual([]);
  });

  it('a colour the pack gives is never changed, and what follows from it follows', () => {
    const { colors, derived } = completeColors({ ...DARK, statusBar: '#ff0000', widgetBorder: '#00ff00' });
    expect(colors.statusBar).toBe('#ff0000');
    expect(colors.nodeBorder).toBe('#00ff00');
    expect(derived).not.toContain('statusBar');
  });
});

describe('contrastProblems', () => {
  const full = completeColors(DARK).colors;
  it.each<[BrandColor, BrandColor | 'white text']>([
    ['text', 'editor'],
    ['link', 'page'],
    ['onAccent', 'accent'],
    ['btnfg', 'btn'],
    ['statusBarBusy', 'white text'],
  ])('names %s on %s when it is too faint', (color, on) => {
    const faint = { ...full, [color]: on === 'white text' ? '#eeeeee' : full[on] };
    expect(contrastProblems(faint)).toContainEqual(expect.objectContaining({ color, on, min: 4.5 }));
  });

  it('an input border below 3:1 is only a note', () => {
    expect(contrastProblems({ ...full, inputBorder: full.editor })).toContainEqual({ color: 'inputBorder', on: 'editor', ratio: 1, min: 3, note: true });
  });

  it('a ratio just below the limit is never shown as the limit', () => {
    for (const p of contrastProblems({ ...full, text: '#7b7b7b' })) expect(p.ratio).toBeLessThan(p.min);
  });
});
