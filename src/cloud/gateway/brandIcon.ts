/**
 * *(brands, spec §13.18)* The icon of a brand without one of its own: the first letter of its name in its accent colour, as an
 * SVG, a 48 × 48 .ico and a 180 × 180 PNG. The letter is drawn from a 5 × 7 dot font, so no font and no image library is needed.
 */
import { deflateSync } from 'node:zlib';
import type { BrandIcons } from '../brandPack';
import { crc32 } from '../zip/crc32';

/** A letter or digit → its five columns, the lowest bit on top (the usual 5 × 7 dot font). */
const GLYPHS: Readonly<Record<string, string>> = {
  '0': '3e5149453e', '1': '00427f4000', '2': '4261514946', '3': '2141454b31', '4': '1814127f10', '5': '2745454539', '6': '3c4a494930', '7': '0171090503', '8': '3649494936', '9': '064949291e',
  A: '7e1111117e', B: '7f49494936', C: '3e41414122', D: '7f4141221c', E: '7f49494941', F: '7f09090901', G: '3e4149497a', H: '7f0808087f', I: '00417f4100', J: '2040413f01', K: '7f08142241', L: '7f40404040', M: '7f020c027f',
  N: '7f0408107f', O: '3e4141413e', P: '7f09090906', Q: '3e4151215e', R: '7f09192946', S: '4649494931', T: '01017f0101', U: '3f4040403f', V: '1f2040201f', W: '3f4038403f', X: '6314081463', Y: '0708700807', Z: '6151494543',
};

/** The dots of `letter` on a field of 24 × 24 units, each 2 × 2; none for a character without a glyph. */
function dots(letter: string): { x: number; y: number }[] {
  const hex = GLYPHS[letter.toUpperCase()] ?? '';
  const out: { x: number; y: number }[] = [];
  for (let col = 0; col < hex.length / 2; col++) {
    const bits = parseInt(hex.slice(col * 2, col * 2 + 2), 16);
    for (let row = 0; row < 7; row++) if (bits & (1 << row)) out.push({ x: 7 + col * 2, y: 5 + row * 2 });
  }
  return out;
}

const rgb = (hex: string) => Buffer.from(hex.slice(1), 'hex');

/** An 8-bit RGB PNG of `size` × `size` (a multiple of 12, so each dot is whole pixels). */
function png(letter: string, size: number, bg: string, fg: string): Buffer {
  const unit = size / 24;
  const stride = size * 3 + 1;
  const raw = Buffer.alloc(stride * size);
  const paint = (x0: number, y0: number, w: number, color: Buffer) => {
    for (let y = y0; y < y0 + w; y++) for (let x = x0; x < x0 + w; x++) color.copy(raw, y * stride + 1 + x * 3);
  };
  paint(0, 0, size, rgb(bg));
  for (const d of dots(letter)) paint(Math.round(d.x * unit), Math.round(d.y * unit), 2 * unit, rgb(fg));
  const chunk = (type: string, data: Buffer) => {
    const b = Buffer.concat([Buffer.alloc(4), Buffer.from(type, 'latin1'), data, Buffer.alloc(4)]);
    b.writeUInt32BE(data.length, 0);
    b.writeUInt32BE(crc32(b.subarray(4, 8 + data.length)), 8 + data.length);
    return b;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(size, 0);
  head.writeUInt32BE(size, 4);
  head[8] = 8;
  head[9] = 2;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', head), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

/** The three icon files for a brand called `name`. */
export function letterIcons(name: string, o: { accent: string; onAccent: string }): BrandIcons {
  const letter = name.slice(0, 1);
  const rects = dots(letter).map((d) => `<rect x='${d.x}' y='${d.y}' width='2' height='2'/>`).join('');
  const svg = `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' shape-rendering='crispEdges'><rect width='24' height='24' fill='${o.accent}'/><g fill='${o.onAccent}'>${rects}</g></svg>`;
  const image = png(letter, 48, o.accent, o.onAccent);
  const dir = Buffer.alloc(22);
  dir.writeUInt16LE(1, 2); // an icon
  dir.writeUInt16LE(1, 4); // with one image
  dir[6] = 48;
  dir[7] = 48;
  dir.writeUInt16LE(1, 10);
  dir.writeUInt16LE(24, 12);
  dir.writeUInt32LE(image.length, 14);
  dir.writeUInt32LE(22, 18);
  return { svg: Buffer.from(svg, 'utf8'), ico: Buffer.concat([dir, image]), touch: png(letter, 180, o.accent, o.onAccent) };
}
