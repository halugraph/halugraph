#!/usr/bin/env node
/**
 * Generates `scripts/desktopIconData.mjs` (spec §14.9 step 3, installers): the desktop app icons, made from the
 * halugraph mark — the data-URI favicon of `src/ui/index.html`, the same mark as the public host's icons (§13.14 Icons,
 * `scripts/site-icons.mjs`; not `Logo.tsx`'s variant):
 *   - `halugraph.svg`: the mark as it is (Linux: `hicolor/scalable/apps/halugraph.svg`);
 *   - `halugraph.ico`: 16, 20, 24, 32, 40, 48, 64 and 256 px, each a 32-bit PNG entry, transparent (Windows: the
 *     shortcuts, `DisplayIcon`, `halugraph.exe`'s icon, the installer's);
 *   - `halugraph.icns`: 16 … 1024 px PNG chunks (`icp4 icp5 ic11 ic12 ic07 ic08 ic13 ic09 ic14 ic10`), the mark on a
 *     rounded `#1f1f1f` square on Apple's 1024 grid (the square 824 px at 100, corner radius 185; the mark's 24-unit
 *     box 640 px at 192) — macOS: `halugraph.app/Contents/Resources/halugraph.icns`;
 *   - `halugraph-48.png`, `halugraph-128.png`, `halugraph-256.png`: transparent (Linux: `hicolor/<n>x<n>/apps/`).
 *
 *   node scripts/desktop-icons.mjs [--out <file>]     regenerate the module (Playwright's Chromium; run it when the mark changes)
 *   node scripts/desktop-icons.mjs --files <dir>      write the six icon files from the committed module (no browser)
 *
 * Each size is rendered on its own (an SVG image with that pixel size drawn 1:1 into a canvas, so Chromium rasterises
 * the vector at the final size); `getImageData` gives the pixels, written as plain PNGs (`encodePng` of
 * site-icons.mjs) — no image library. The module holds the SVG text and the bytes as base64 (LF, a trailing newline):
 * the repository gains no binary file and the build no browser step; `scripts/package.mjs` decodes it
 * (`desktopIconFiles`). `scripts/desktop-icons.test.ts` ties the module to the mark.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DATA_MODULE = join(REPO, 'scripts', 'desktopIconData.mjs');
const USAGE = 'usage: node scripts/desktop-icons.mjs [--out <file>]   (default scripts/desktopIconData.mjs)\n       node scripts/desktop-icons.mjs --files <dir>   (write the icon files from the module)';

/** The Windows icon's sizes (spec §14.3 Layout). */
export const ICO_SIZES = [16, 20, 24, 32, 40, 48, 64, 256];
/** The macOS icon's chunks (type, pixel size), in the file's order. */
export const ICNS_ENTRIES = [
  { type: 'icp4', size: 16 },
  { type: 'icp5', size: 32 },
  { type: 'ic11', size: 32 },
  { type: 'ic12', size: 64 },
  { type: 'ic07', size: 128 },
  { type: 'ic08', size: 256 },
  { type: 'ic13', size: 256 },
  { type: 'ic09', size: 512 },
  { type: 'ic14', size: 512 },
  { type: 'ic10', size: 1024 },
];
/** The Linux hicolor PNGs (spec §14.4). */
export const LINUX_PNG_SIZES = [48, 128, 256];
/** The macOS icon's square. */
export const MAC_BACKGROUND = '#1f1f1f';
/** Apple's icon grid at 1024: the square's inset and corner radius, and where the mark's 24-unit box goes. */
export const MAC_GEOMETRY = { square: 1024, inset: 100, radius: 185, markInset: 192, markSize: 640 };

/** The file names in a payload's `desktop/` (packaging/README.md) → what they are. */
export const DESKTOP_ICON_FILES = {
  'halugraph.svg': 'the mark (Linux: hicolor/scalable/apps/halugraph.svg)',
  'halugraph.ico': 'Windows: 16, 20, 24, 32, 40, 48, 64 and 256 px',
  'halugraph.icns': 'macOS: 16 … 1024 px on a rounded #1f1f1f square',
  'halugraph-48.png': 'Linux: hicolor/48x48/apps/halugraph.png',
  'halugraph-128.png': 'Linux: hicolor/128x128/apps/halugraph.png',
  'halugraph-256.png': 'Linux: hicolor/256x256/apps/halugraph.png',
};

/**
 * An ICO of PNG entries (Windows Vista and later read PNG entries at every size): ICONDIR 0 / 1 / n, then one
 * 16-byte entry per image (width and height, 256 written 0; no palette; 1 plane; 32 bpp; its length and offset),
 * then the PNGs in order.
 */
export function wrapIcoEntries(entries) {
  const head = Buffer.alloc(6 + 16 * entries.length);
  head.writeUInt16LE(0, 0);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(entries.length, 4);
  let at = head.length;
  entries.forEach(({ size, png }, i) => {
    if (!Number.isInteger(size) || size < 1 || size > 256) throw new Error(`an ICO entry is 1 to 256 px (${size})`);
    const e = 6 + 16 * i;
    head[e] = size % 256;
    head[e + 1] = size % 256;
    head[e + 2] = 0;
    head[e + 3] = 0;
    head.writeUInt16LE(1, e + 4);
    head.writeUInt16LE(32, e + 6);
    head.writeUInt32LE(png.length, e + 8);
    head.writeUInt32LE(at, e + 12);
    at += png.length;
  });
  return Buffer.concat([head, ...entries.map((e) => e.png)]);
}

/** An ICNS: `icns` + the file length (big-endian), then each chunk: its four-letter type, its length (with the 8-byte header), the PNG. */
export function buildIcns(entries) {
  const chunks = entries.map(({ type, png }) => {
    if (!/^[\x20-\x7e]{4}$/.test(type)) throw new Error(`an ICNS chunk type is four ASCII letters (${type})`);
    const head = Buffer.alloc(8);
    head.write(type, 0, 'latin1');
    head.writeUInt32BE(8 + png.length, 4);
    return Buffer.concat([head, png]);
  });
  const head = Buffer.alloc(8);
  head.write('icns', 0, 'latin1');
  head.writeUInt32BE(8 + chunks.reduce((n, c) => n + c.length, 0), 4);
  return Buffer.concat([head, ...chunks]);
}

/** The inside of an `<svg …>…</svg>` (its children). */
function svgBody(svg) {
  const m = /^<svg\b[^>]*>([\s\S]*)<\/svg>\s*$/.exec(svg.trim());
  if (!m) throw new Error('the mark is not one <svg> element');
  return m[1];
}

/** The macOS icon as SVG (1024 grid): the rounded `#1f1f1f` square, the mark's 24-unit box inside it. */
export function macosSvg(mark) {
  const g = MAC_GEOMETRY;
  const side = g.square - 2 * g.inset;
  return (
    `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 ${g.square} ${g.square}'>` +
    `<rect x='${g.inset}' y='${g.inset}' width='${side}' height='${side}' rx='${g.radius}' fill='${MAC_BACKGROUND}'/>` +
    `<svg x='${g.markInset}' y='${g.markInset}' width='${g.markSize}' height='${g.markSize}' viewBox='0 0 24 24'>${svgBody(mark)}</svg>` +
    `</svg>`
  );
}

/** An SVG source with its own pixel size (drawn 1:1). */
function sized(svg, px) {
  return svg.replace(/^<svg\b/, `<svg width='${px}' height='${px}'`);
}

/** Render each `{key, svg, size}` with Playwright's Chromium → key → RGBA pixels. */
async function render(jobs) {
  const { chromium } = await import('@playwright/test');
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    return await page.evaluate(async (list) => {
      const out = {};
      for (const { key, src, size } of list) {
        const img = new Image();
        img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(src)}`;
        await img.decode();
        const canvas = document.createElement('canvas');
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext('2d', { colorSpace: 'srgb' });
        ctx.drawImage(img, 0, 0);
        out[key] = Array.from(ctx.getImageData(0, 0, size, size).data);
      }
      return out;
    }, jobs.map((j) => ({ key: j.key, src: sized(j.svg, j.size), size: j.size })));
  } finally {
    await browser.close();
  }
}

/** Every icon, from the mark: `{svg, ico, icns, png: {48, 128, 256}}` (Buffers). */
export async function makeIcons(mark) {
  // site-icons.mjs loads Playwright when imported: only the generator needs it
  const { encodePng } = await import('./site-icons.mjs');
  const mac = macosSvg(mark);
  const plainSizes = [...new Set([...ICO_SIZES, ...LINUX_PNG_SIZES])];
  const macSizes = [...new Set(ICNS_ENTRIES.map((e) => e.size))];
  const px = await render([...plainSizes.map((size) => ({ key: `mark-${size}`, svg: mark, size })), ...macSizes.map((size) => ({ key: `mac-${size}`, svg: mac, size }))]);
  const png = (key, size) => encodePng(size, size, px[key], 4);
  return {
    svg: mark,
    ico: wrapIcoEntries(ICO_SIZES.map((size) => ({ size, png: png(`mark-${size}`, size) }))),
    icns: buildIcns(ICNS_ENTRIES.map(({ type, size }) => ({ type, png: png(`mac-${size}`, size) }))),
    png: Object.fromEntries(LINUX_PNG_SIZES.map((size) => [size, png(`mark-${size}`, size)])),
  };
}

function moduleText(icons) {
  const pngs = LINUX_PNG_SIZES.map((n) => `  ${n}: '${icons.png[n].toString('base64')}',`).join('\n');
  return `// generated by scripts/desktop-icons.mjs — do not edit (spec §14.9 step 3; run it again when the mark changes)
/**
 * The desktop app icons as data (installers): the mark's SVG text and the ICO / ICNS / PNG bytes in base64.
 * scripts/package.mjs writes them into the payloads' desktop/ folders (desktopIconFiles in desktop-icons.mjs);
 * scripts/desktop-icons.test.ts ties them to the mark.
 */

/** \`halugraph.svg\`: the mark, transparent. */
export const DESKTOP_ICON_SVG = ${JSON.stringify(icons.svg)};

/** \`halugraph.ico\`: ${ICO_SIZES.join(', ')} px, 32-bit PNG entries, transparent (${icons.ico.length} bytes). */
export const DESKTOP_ICON_ICO_BASE64 = '${icons.ico.toString('base64')}';

/** \`halugraph.icns\`: ${ICNS_ENTRIES.map((e) => e.type).join(' ')} — the mark on a rounded ${MAC_BACKGROUND} square (${icons.icns.length} bytes). */
export const DESKTOP_ICON_ICNS_BASE64 = '${icons.icns.toString('base64')}';

/** \`halugraph-<n>.png\`: ${LINUX_PNG_SIZES.join(', ')} px, transparent. */
export const DESKTOP_ICON_PNG_BASE64 = {
${pngs}
};
`;
}

/** The generated module's exports. */
export async function loadDesktopIconData() {
  return import(pathToFileURL(DATA_MODULE).href);
}

/** `name → bytes` of the six icon files (`DESKTOP_ICON_FILES`' names), decoded from `data`, the generated module's exports. */
export function desktopIconFiles(data) {
  return {
    'halugraph.svg': Buffer.from(data.DESKTOP_ICON_SVG, 'utf8'),
    'halugraph.ico': Buffer.from(data.DESKTOP_ICON_ICO_BASE64, 'base64'),
    'halugraph.icns': Buffer.from(data.DESKTOP_ICON_ICNS_BASE64, 'base64'),
    ...Object.fromEntries(LINUX_PNG_SIZES.map((n) => [`halugraph-${n}.png`, Buffer.from(data.DESKTOP_ICON_PNG_BASE64[n], 'base64')])),
  };
}

/** Write the six icon files into `dir` (created when missing) from the generated module (or `data`); returns their paths. */
export async function writeDesktopIconFiles(dir, data) {
  const files = desktopIconFiles(data ?? (await loadDesktopIconData()));
  await mkdir(dir, { recursive: true });
  const written = [];
  for (const [name, bytes] of Object.entries(files)) {
    const file = join(dir, name);
    await writeFile(file, bytes);
    written.push(file);
  }
  return written;
}

async function main(argv) {
  let out = DATA_MODULE;
  let files = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out' && argv[i + 1]) out = resolve(argv[++i]);
    else if (argv[i] === '--files' && argv[i + 1]) files = resolve(argv[++i]);
    else if (argv[i] === '--help' || argv[i] === '-h') {
      console.log(USAGE);
      return 0;
    } else {
      console.error(`desktop-icons: unknown argument ${argv[i]}\n${USAGE}`);
      return 2;
    }
  }
  if (files) {
    const written = await writeDesktopIconFiles(files);
    console.log(`desktop-icons: wrote ${written.length} files into ${files}`);
    return 0;
  }
  const { markSvg } = await import('./site-icons.mjs');
  const mark = markSvg(readFileSync(join(REPO, 'src', 'ui', 'index.html'), 'utf8'));
  const icons = await makeIcons(mark);
  writeFileSync(out, moduleText(icons));
  const pngBytes = LINUX_PNG_SIZES.reduce((n, s) => n + icons.png[s].length, 0);
  console.log(`desktop-icons: wrote ${out} (ico ${icons.ico.length} bytes, icns ${icons.icns.length} bytes, PNGs ${pngBytes} bytes)`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.error(`desktop-icons: ${e?.stack ?? e}`);
      process.exit(1);
    },
  );
}
