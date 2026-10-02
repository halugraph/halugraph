#!/usr/bin/env node
/**
 * Generates `src/cloud/gateway/siteIconData.ts` (spec §13.14 Icons): the halugraph mark — the data-URI favicon of
 * `src/ui/index.html`, which `src/dashboard/index.html` and the dashboard's `Logo` repeat — as the public host's
 *   - `/favicon.svg`: the mark's SVG text, as it is;
 *   - `/favicon.ico`: one 48 × 48 32-bit PNG image (2 px per unit, transparent), wrapped in an ICO;
 *   - `/apple-touch-icon.png` (and `-precomposed`): 180 × 180 RGB on `#1f1f1f` (iOS blackens transparency), the mark
 *     at 6 px per unit, centred (its 24-unit viewBox → 144 px, 18 px from each edge).
 *
 *   node scripts/site-icons.mjs [--out <file>]
 *
 * The mark is rendered once with the repository's Playwright Chromium into a canvas at each size (an SVG image with
 * that pixel size, drawn 1:1, so Chromium rasterises the vector at the final size); `getImageData` gives the pixels,
 * which are written as plain PNGs here (filter 0 on every row, deflate) — no image library. The module holds the SVG
 * text and the bytes as base64 (LF, a trailing newline): the repository gains no binary file and the build no step;
 * the gateway only decodes the base64 at start (src/cloud/gateway/publicFiles.ts). Run this again whenever the mark
 * changes: `src/cloud/gateway/siteIcon.test.ts` compares the module with both index.html files and samples each
 * node's colour in the PNGs.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { chromium } from '@playwright/test';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const USAGE = 'usage: node scripts/site-icons.mjs [--out <file>]   (default src/cloud/gateway/siteIconData.ts)';
export const TOUCH_SIZE = 180;
export const TOUCH_BACKGROUND = '#1f1f1f';
export const ICO_SIZE = 48;

/** The mark: the decoded data URI of src/ui/index.html's `<link rel="icon">`. */
export function markSvg(indexHtml) {
  const m = /<link\b[^>]*\brel="icon"[^>]*\bhref="data:image\/svg\+xml,([^"]*)"/.exec(indexHtml);
  if (!m) throw new Error('src/ui/index.html has no data-URI SVG icon');
  return decodeURIComponent(m[1]);
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'latin1');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

/** A plain PNG of `rgba` (width × height × 4 bytes): RGBA (channels 4) or RGB (channels 3, alpha dropped). */
export function encodePng(width, height, rgba, channels) {
  const stride = width * channels;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (stride + 1);
    raw[row] = 0; // filter: none
    for (let x = 0; x < width; x++) for (let c = 0; c < channels; c++) raw[row + 1 + x * channels + c] = rgba[(y * width + x) * 4 + c];
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = channels === 4 ? 6 : 2; // RGBA / RGB
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

/** An ICO holding one PNG image (ICONDIR 0 / 1 / 1, one entry: size, 1 plane, 32 bpp, the PNG at offset 22). */
export function wrapIco(png, size) {
  const head = Buffer.alloc(22);
  head.writeUInt16LE(0, 0);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(1, 4);
  head[6] = size;
  head[7] = size;
  head[8] = 0; // no palette
  head[9] = 0;
  head.writeUInt16LE(1, 10);
  head.writeUInt16LE(32, 12);
  head.writeUInt32LE(png.length, 14);
  head.writeUInt32LE(22, 18);
  return Buffer.concat([head, png]);
}

/** The mark at `px` CSS pixels as an SVG image source (its own size, so it is drawn 1:1). */
function sized(svg, px) {
  return svg.replace(/^<svg\b/, `<svg width='${px}' height='${px}'`);
}

async function render(svg) {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    return await page.evaluate(
      async ({ ico, touch, icoSize, touchSize, background }) => {
        const draw = async (src, size, offset, bg) => {
          const img = new Image();
          img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(src)}`;
          await img.decode();
          const canvas = document.createElement('canvas');
          canvas.width = size;
          canvas.height = size;
          const ctx = canvas.getContext('2d', { colorSpace: 'srgb' });
          if (bg) {
            ctx.fillStyle = bg;
            ctx.fillRect(0, 0, size, size);
          }
          ctx.drawImage(img, offset, offset);
          return Array.from(ctx.getImageData(0, 0, size, size).data);
        };
        return { ico: await draw(ico, icoSize, 0, null), touch: await draw(touch, touchSize, (touchSize - 144) / 2, background) };
      },
      { ico: sized(svg, ICO_SIZE), touch: sized(svg, 144), icoSize: ICO_SIZE, touchSize: TOUCH_SIZE, background: TOUCH_BACKGROUND },
    );
  } finally {
    await browser.close();
  }
}

function moduleText(svg, ico, touch) {
  return `// generated by scripts/site-icons.mjs — do not edit (spec §13.14 Icons; run it again when the mark changes)
/**
 * The halugraph mark for the public host's icons, as data: the SVG text (the data-URI favicon of src/ui/index.html)
 * and the PNG / ICO bytes in base64 (src/cloud/gateway/publicFiles.ts decodes them once at start).
 * src/cloud/gateway/siteIcon.test.ts ties them to the mark.
 */

/** \`/favicon.svg\`: the mark, transparent. */
export const SITE_ICON_SVG = ${JSON.stringify(svg)};

/** \`/favicon.ico\`: one ${ICO_SIZE} × ${ICO_SIZE} 32-bit PNG image, transparent (${ico.length} bytes). */
export const FAVICON_ICO_BASE64 = '${ico.toString('base64')}';

/** \`/apple-touch-icon.png\`, \`/apple-touch-icon-precomposed.png\`: ${TOUCH_SIZE} × ${TOUCH_SIZE} RGB on ${TOUCH_BACKGROUND} (${touch.length} bytes). */
export const APPLE_TOUCH_ICON_PNG_BASE64 = '${touch.toString('base64')}';
`;
}

async function main(argv) {
  let out = join(REPO, 'src', 'cloud', 'gateway', 'siteIconData.ts');
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out' && argv[i + 1]) out = resolve(argv[++i]);
    else if (argv[i] === '--help' || argv[i] === '-h') {
      console.log(USAGE);
      return 0;
    } else {
      console.error(`site-icons: unknown argument ${argv[i]}\n${USAGE}`);
      return 2;
    }
  }
  const svg = markSvg(readFileSync(join(REPO, 'src', 'ui', 'index.html'), 'utf8'));
  const px = await render(svg);
  const ico = wrapIco(encodePng(ICO_SIZE, ICO_SIZE, px.ico, 4), ICO_SIZE);
  const touch = encodePng(TOUCH_SIZE, TOUCH_SIZE, px.touch, 3);
  writeFileSync(out, moduleText(svg, ico, touch));
  console.log(`site-icons: wrote ${out} (favicon.ico ${ico.length} bytes, apple-touch-icon.png ${touch.length} bytes)`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.error(`site-icons: ${e?.stack ?? e}`);
      process.exit(1);
    },
  );
}
