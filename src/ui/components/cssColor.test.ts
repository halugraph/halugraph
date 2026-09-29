import { describe, expect, it } from 'vitest';
import { getContrastRatio, getLuminance } from '@mui/material/styles';
import { makeRng } from '../../shared/testHelpers';
import { CSS_NAMED_COLORS, hashedHueColor, isCssColorName, resolveCssColor } from './cssColor';

describe('CSS_NAMED_COLORS', () => {
  it('has all 148 CSS Color 4 keywords, as lower-case #rrggbb', () => {
    expect(CSS_NAMED_COLORS.size).toBe(148);
    for (const [name, hex] of CSS_NAMED_COLORS) {
      expect(name).toBe(name.toLowerCase());
      expect(hex).toMatch(/^#[0-9a-f]{6}$/);
    }
    expect(CSS_NAMED_COLORS.get('tomato')).toBe('#ff6347');
    expect(CSS_NAMED_COLORS.get('rebeccapurple')).toBe('#663399');
    expect(CSS_NAMED_COLORS.get('grey')).toBe(CSS_NAMED_COLORS.get('gray'));
  });
});

describe('isCssColorName', () => {
  it.each([
    ['tomato', true],
    ['Tomato', true],
    ['  TOMATO ', true],
    ['rebeccapurple', true],
    ['tomatoes', false],
    ['', false],
    ['constructor', false],
    ['__proto__', false],
    ['toString', false],
    ['transparent', false], // not a usable node color
    ['currentcolor', false],
  ])('%j → %j', (name, ok) => expect(isCssColorName(name)).toBe(ok));
});

describe('resolveCssColor', () => {
  it('turns keywords into hex (case-insensitive, trimmed)', () => {
    expect(resolveCssColor('tomato')).toBe('#ff6347');
    expect(resolveCssColor(' DarkSlateGray ')).toBe('#2f4f4f');
  });
  it('returns other colors trimmed and unchanged', () => {
    expect(resolveCssColor(' #ABC ')).toBe('#ABC');
    expect(resolveCssColor('rgb(1, 2, 3)')).toBe('rgb(1, 2, 3)');
    expect(resolveCssColor('nonsense')).toBe('nonsense');
    expect(resolveCssColor('constructor')).toBe('constructor');
  });
  it('makes keywords analyzable by MUI (luminance / contrast)', () => {
    expect(() => getLuminance(resolveCssColor('tomato'))).not.toThrow();
    expect(getLuminance(resolveCssColor('white'))).toBe(1);
  });
});

describe('hashedHueColor', () => {
  it('is stable and case/space-insensitive', () => {
    expect(hashedHueColor('My Stuff')).toBe(hashedHueColor('my stuff'));
    expect(hashedHueColor(' my stuff ')).toBe(hashedHueColor('my stuff'));
    expect(hashedHueColor('Sensors')).toBe(hashedHueColor('Sensors'));
  });
  it('is a #rrggbb color', () => {
    for (const n of ['a', 'Z', 'ünïcödé', '日本語', 'x'.repeat(500)]) expect(hashedHueColor(n)).toMatch(/^#[0-9a-f]{6}$/);
  });
  it('tells different names apart (seeded random names rarely collide)', () => {
    const seed = 20260929;
    const rng = makeRng(seed);
    const names = new Set<string>();
    while (names.size < 60) names.add(Array.from({ length: 3 + Math.floor(rng.next() * 8) }, () => String.fromCharCode(97 + Math.floor(rng.next() * 26))).join(''));
    const colors = new Set([...names].map(hashedHueColor));
    expect(colors.size, `seed ${seed}`).toBeGreaterThanOrEqual(45);
  });
  it('is a mid-tone that works with both light and dark header text (like the palette colors)', () => {
    const seed = 7;
    const rng = makeRng(seed);
    for (let i = 0; i < 200; i++) {
      const name = `cat-${Math.floor(rng.next() * 1e9)}`;
      const c = hashedHueColor(name);
      const best = Math.max(getContrastRatio(c, '#ffffff'), getContrastRatio(c, '#1f1f1f'));
      expect(best, `${name} → ${c} (seed ${seed})`).toBeGreaterThanOrEqual(3);
    }
  });
});
