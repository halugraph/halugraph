import { inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { SNIFF_HEAD_BYTES, sniffAsset } from '../../server/assetSniff';
import { svgProblem } from '../brandPack';
import { letterIcons } from './brandIcon';

const C = { accent: '#5fb58a', onAccent: '#08130d' };
/** The pixel at x, y of one of our PNGs (one IDAT, no filter). */
function pixel(png: Buffer, x: number, y: number): string {
  const size = png.readUInt32BE(16);
  const at = png.indexOf('IDAT');
  const raw = inflateSync(png.subarray(at + 4, at + 4 + png.readUInt32BE(at - 4)));
  const i = y * (size * 3 + 1) + 1 + x * 3;
  return `#${raw.subarray(i, i + 3).toString('hex')}`;
}

describe('letterIcons: the icon of a brand without one', () => {
  it('is a PNG of 180 × 180, an .ico with one of 48 × 48, and an SVG a pack could hold', () => {
    const i = letterIcons('Sample', C);
    const s = sniffAsset({ head: i.touch.subarray(0, SNIFF_HEAD_BYTES), size: i.touch.length, name: 'x.png' });
    expect(s).toMatchObject({ mime: 'image/png', width: 180, height: 180 });
    expect(i.ico.readUInt32LE(0)).toBe(0x00010000);
    expect(i.ico.readUInt32LE(14)).toBe(i.ico.length - 22);
    expect(i.ico.subarray(22, 26).toString('hex')).toBe('89504e47');
    expect(svgProblem(i.svg.toString())).toBeNull();
  });

  it("draws the first letter upright in the brand's colours", () => {
    // L: the left column is full, the foot goes right, the rest is empty
    const { touch } = letterIcons('lima', C);
    const u = 180 / 24;
    expect(pixel(touch, 0, 0)).toBe(C.accent);
    expect(pixel(touch, 8 * u, 6 * u)).toBe(C.onAccent);
    expect(pixel(touch, 16 * u, 18 * u)).toBe(C.onAccent);
    expect(pixel(touch, 16 * u, 6 * u)).toBe(C.accent);
  });

  it('every letter and digit a name may start with has its own picture', () => {
    const all = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'].map((c) => letterIcons(c, C).svg.toString());
    expect(new Set(all).size).toBe(36);
    expect(all.every((s) => s.includes("width='2'"))).toBe(true);
  });
});
