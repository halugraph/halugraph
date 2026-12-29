import { BOTTOM_HEIGHT, DISCUSS_WIDTH, ZONE_SIZES, defaultBottomHeight, defaultDiscussWidth } from './placement';

describe('defaultDiscussWidth (the conversation column of a fresh or reset layout)', () => {
  it('is ~25 % of the workbench, clamped to a readable px range', () => {
    expect(defaultDiscussWidth(1280)).toBe(320);
    expect(defaultDiscussWidth(1600)).toBe(400);
    expect(defaultDiscussWidth(1000)).toBe(DISCUSS_WIDTH.min);
    expect(defaultDiscussWidth(3840)).toBe(DISCUSS_WIDTH.max);
  });

  it('leaves the graph more room than the conversation from 1280 px on', () => {
    for (let w = 1280; w <= 3840; w += 40) expect(w - defaultDiscussWidth(w) - ZONE_SIZES.right).toBeGreaterThan(defaultDiscussWidth(w));
  });

  it('falls back for an unknown size (not laid out yet: 0, NaN, negative, Infinity)', () => {
    for (const w of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) expect(defaultDiscussWidth(w)).toBe(DISCUSS_WIDTH.fallback);
  });
});

describe('defaultBottomHeight (the bottom group of a fresh or reset layout)', () => {
  it('gives the terminal about 15–18 rows at 1280×800 and 1600×1000 (workbench 740 / 940 px)', () => {
    // a terminal tab spends ~55 px on the tab strip and its status strip; a row is ~17.3 px (13 px × 1.15)
    expect(defaultBottomHeight(740)).toBe(320);
    expect(defaultBottomHeight(940)).toBe(329);
    for (const h of [740, 940]) {
      const rows = Math.floor((defaultBottomHeight(h) - 55) / 17.3); // measured: 15 and 16
      expect(rows).toBeGreaterThanOrEqual(15);
      expect(rows).toBeLessThanOrEqual(18);
    }
  });

  it('is ~35 % of the workbench, clamped to a px range', () => {
    expect(defaultBottomHeight(1000)).toBe(350);
    expect(defaultBottomHeight(1200)).toBe(BOTTOM_HEIGHT.max);
    expect(defaultBottomHeight(4000)).toBe(BOTTOM_HEIGHT.max);
    expect(defaultBottomHeight(760)).toBe(BOTTOM_HEIGHT.min);
  });

  it('never takes more than 45 % of a small workbench, nor less than a dockview group can be', () => {
    expect(defaultBottomHeight(600)).toBe(270);
    expect(defaultBottomHeight(300)).toBe(135);
    expect(defaultBottomHeight(200)).toBe(100);
    expect(defaultBottomHeight(50)).toBe(100);
  });

  it('falls back for an unknown size (not laid out yet: 0, NaN, negative, Infinity)', () => {
    for (const h of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) expect(defaultBottomHeight(h)).toBe(BOTTOM_HEIGHT.fallback);
  });

  it('grows monotonically with the workbench and is a whole number of pixels', () => {
    let prev = 0;
    for (let h = 1; h <= 3000; h += 7) {
      const v = defaultBottomHeight(h);
      expect(Number.isInteger(v)).toBe(true);
      expect(v).toBeGreaterThanOrEqual(prev);
      prev = v;
    }
  });

  it('was 220 px before; the new default is taller wherever the old one fit', () => {
    for (const h of [500, 600, 740, 940, 1200]) expect(defaultBottomHeight(h)).toBeGreaterThan(220);
  });
});
