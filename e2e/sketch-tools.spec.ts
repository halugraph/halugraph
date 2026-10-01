/**
 * The sketch pad's tools with real input (spec §12 "Sketch…"), beyond the happy path of sketch.spec.ts:
 *
 * - every tool by its key; one undo step per gesture (pen, marker, line, arrow, rect, ellipse, text,
 *   eraser whole / rub out, move, delete, recolour); select / move / delete; double-click to edit text;
 * - the attached PNG checked by an INDEPENDENT decoder (own chunk walker, `node:zlib` CRC + inflate,
 *   scanline unfiltering): every CRC valid, the iTXt chunk right before IEND, the pixels show the strokes;
 *   reopening gives back identical strokes;
 * - a stylus with pressure (CDP pen events) and palm rejection (touch after a pen);
 * - files from elsewhere: a compressed iTXt chunk (another tool re-saved it), unreadable sketch data and
 *   a sketch that lost its chunk all open;
 * - 2000 strokes: drawing, undo and erasing stay responsive;
 * - a phone-sized window: the pad fits, Close stays reachable.
 */
import { crc32, deflateSync, inflateSync } from 'node:zlib';
import type { Locator, Page } from '@playwright/test';
import { makeRng } from '../src/shared/testHelpers';
import { expect, test } from './fixtures';

const SKETCH_KEYWORD = 'halugraph-sketch';

const board = (attachments = '') => `description: Sketch board
nodes:
  - id: player
    type: ui/button
    label: Player
    action: The play button of the mixer
    position: { x: 80, y: 120 }
    inputs: []
    outputs: []
${attachments}`;

async function openApp(page: Page, url: string) {
  await page.goto(url);
  await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true);
  await page.evaluate(() => {
    const hlg = window.__halugraph!;
    hlg.workbench.openGraph('board');
    hlg.store.getState().setSelection({ graph: 'board', nodes: ['player'], edges: [] });
  });
}

const inspector = (page: Page) => page.locator('[data-tour="inspector"]');
const paper = (page: Page) => page.getByTestId('sketch-canvas');
const strokes = (page: Page) => paper(page).getAttribute('data-strokes').then(Number);

async function openNewPad(page: Page): Promise<Locator> {
  await inspector(page).getByRole('button', { name: 'Sketch…' }).click();
  const dialog = page.getByRole('dialog', { name: 'New sketch' });
  await expect(dialog).toBeVisible();
  return dialog;
}

async function openEditPad(page: Page, name: string): Promise<Locator> {
  const row = inspector(page).locator(`[data-testid="attachment-row"][data-name="${name}"]`);
  await row.getByRole('button', { name: `More actions for ${name}` }).click();
  await page.getByRole('menuitem', { name: 'Edit sketch' }).click();
  const dialog = page.getByRole('dialog', { name: 'Edit sketch' });
  await expect(dialog).toBeVisible();
  return dialog;
}

/** Paper (px) → page coordinates, from the paper's current on-screen box. */
async function toScreen(page: Page, paperSize: { width: number; height: number }) {
  const box = (await paper(page).boundingBox())!;
  return ([x, y]: [number, number]) => [box.x + (x / paperSize.width) * box.width, box.y + (y / paperSize.height) * box.height] as const;
}

const LANDSCAPE = { width: 1280, height: 800 };

/** Drag through paper points (px on the 1280×800 paper) with the real mouse. */
async function drag(page: Page, pts: [number, number][], opts: { mods?: string[]; steps?: number } = {}) {
  const at = await toScreen(page, LANDSCAPE);
  await page.mouse.move(...at(pts[0]));
  for (const m of opts.mods ?? []) await page.keyboard.down(m);
  await page.mouse.down();
  for (const p of pts.slice(1)) await page.mouse.move(...at(p), { steps: opts.steps ?? 8 });
  await page.mouse.up();
  for (const m of opts.mods ?? []) await page.keyboard.up(m);
}

/** One gesture = one undo step: Ctrl+Z restores `before`, Ctrl+Shift+Z brings back `after`. */
async function expectOneStep(page: Page, before: number, after: number) {
  await expect.poll(() => strokes(page)).toBe(after);
  await page.keyboard.press('Control+z');
  await expect.poll(() => strokes(page)).toBe(before);
  await page.keyboard.press('Control+Shift+z');
  await expect.poll(() => strokes(page)).toBe(after);
}

// ---- an independent PNG decoder (no code shared with src/ui/attachments/sketch/png.ts) ------------

interface Decoded {
  types: string[];
  width: number;
  height: number;
  text: Map<string, string>;
  pixel: (x: number, y: number) => [number, number, number, number];
}

function decodePng(buf: Buffer): Decoded {
  expect([...buf.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
  const types: string[] = [];
  const idat: Buffer[] = [];
  const text = new Map<string, string>();
  let ihdr: Buffer | null = null;
  let pos = 8;
  for (;;) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('latin1', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    const stored = buf.readUInt32BE(pos + 8 + len);
    expect(crc32(buf.subarray(pos + 4, pos + 8 + len)) >>> 0, `CRC of ${type} at byte ${pos}`).toBe(stored);
    types.push(type);
    if (type === 'IHDR') ihdr = data;
    if (type === 'IDAT') idat.push(data);
    if (type === 'iTXt') {
      const k = data.indexOf(0);
      const keyword = data.toString('latin1', 0, k);
      expect(data[k + 1], 'iTXt compression flag').toBe(0);
      const lang = data.indexOf(0, k + 3);
      const translated = data.indexOf(0, lang + 1);
      text.set(keyword, data.toString('utf8', translated + 1));
    }
    pos += 12 + len;
    if (type === 'IEND') break;
  }
  expect(pos, 'nothing after IEND').toBe(buf.length);
  expect(ihdr).not.toBeNull();
  const width = ihdr!.readUInt32BE(0);
  const height = ihdr!.readUInt32BE(4);
  const [depth, colorType, , , interlace] = [ihdr![8], ihdr![9], ihdr![10], ihdr![11], ihdr![12]];
  expect(depth).toBe(8);
  expect(interlace).toBe(0);
  expect([2, 6]).toContain(colorType);
  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const raw = inflateSync(Buffer.concat(idat));
  expect(raw.length).toBe(height * (stride + 1));
  const px = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? px[y * stride + i - bpp] : 0;
      const b = y > 0 ? px[(y - 1) * stride + i] : 0;
      const c = i >= bpp && y > 0 ? px[(y - 1) * stride + i - bpp] : 0;
      let v = line[i];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      } else expect(filter, 'filter type').toBe(0);
      px[y * stride + i] = v & 0xff;
    }
  }
  const pixel = (x: number, y: number): [number, number, number, number] => {
    const o = Math.round(y) * stride + Math.round(x) * bpp;
    return [px[o], px[o + 1], px[o + 2], bpp === 4 ? px[o + 3] : 255];
  };
  return { types, width, height, text, pixel };
}

const hex = (c: string) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16));
const near = (px: number[], rgb: number[], tol = 24) => rgb.every((v, i) => Math.abs(px[i] - v) <= tol);
/** Some pixel within `r` of (x, y) has this colour (anti-aliasing and smoothing move edges a little). */
function colourNear(d: Decoded, x: number, y: number, rgb: number[], r = 4): boolean {
  for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) if (near(d.pixel(x + dx, y + dy), rgb)) return true;
  return false;
}

type SketchJson = { format: string; version: number; width: number; height: number; paper: string; strokes: { id: string; kind: string; color: string; text?: string; from?: number[]; to?: number[]; points?: number[][] }[] };

async function attachmentsOf(page: Page) {
  return page.evaluate(() => window.__halugraph!.store.getState().graphs.board.doc.nodes.find((n) => n.id === 'player')?.attachments ?? []);
}

async function fetchAsset(page: Page, url: string, file: string): Promise<Buffer> {
  const res = await page.request.get(`${url}api/assets/${encodeURIComponent(file.replace(/^assets\//, ''))}`);
  expect(res.ok()).toBe(true);
  return res.body();
}

/** Upload bytes from the page (same origin, like the app) → the `assets/…` file. */
async function uploadAsset(page: Page, name: string, bytes: Uint8Array): Promise<string> {
  return page.evaluate(
    async ({ name, data }) => {
      const r = await fetch(`api/assets?name=${encodeURIComponent(name)}`, { method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: new Uint8Array(data) });
      if (!r.ok) throw new Error(`upload ${r.status}`);
      return ((await r.json()) as { file: string }).file;
    },
    { name, data: [...bytes] },
  );
}

/** A 64×40 opaque PNG drawn by the browser (blue with a white bar). */
async function browserPng(page: Page): Promise<Buffer> {
  const data = await page.evaluate(async () => {
    const c = document.createElement('canvas');
    c.width = 64;
    c.height = 40;
    const ctx = c.getContext('2d')!;
    ctx.fillStyle = '#2d6cdf';
    ctx.fillRect(0, 0, 64, 40);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(8, 8, 20, 10);
    const blob = await new Promise<Blob>((r) => c.toBlob((b) => r(b!), 'image/png'));
    return [...new Uint8Array(await blob.arrayBuffer())];
  });
  return Buffer.from(data);
}

/** Chunk-level PNG surgery for fixtures (again independent of png.ts). */
function withChunkBeforeIend(png: Buffer, type: string, data: Buffer): Buffer {
  const iend = png.length - 12;
  expect(png.toString('latin1', iend + 4, iend + 8)).toBe('IEND');
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])) >>> 0, 0);
  return Buffer.concat([png.subarray(0, iend), head, data, crc, png.subarray(iend)]);
}

function iTxt(text: string, compressed: boolean): Buffer {
  const body = compressed ? deflateSync(Buffer.from(text, 'utf8')) : Buffer.from(text, 'utf8');
  return Buffer.concat([Buffer.from(SKETCH_KEYWORD, 'latin1'), Buffer.from([0, compressed ? 1 : 0, 0, 0, 0]), body]);
}

// ------------------------------------------------------------------------------------------------

test('every tool by its key, one undo step per gesture; the attached PNG decodes independently; reopening gives the same strokes', async ({ page, hlg }) => {
  test.slow();
  await hlg.api.put('/api/graph?name=board', { text: board() });
  await openApp(page, hlg.url);
  const dialog = await openNewPad(page);

  // tool keys (and the key in the tooltip)
  for (const [key, tool] of [['v', 'select'], ['m', 'marker'], ['e', 'eraser'], ['l', 'line'], ['a', 'arrow'], ['r', 'rect'], ['o', 'ellipse'], ['t', 'text'], ['p', 'pen']] as const) {
    await page.keyboard.press(key);
    await expect(paper(page)).toHaveAttribute('data-tool', tool);
  }
  await dialog.getByRole('button', { name: 'Rectangle' }).hover();
  await expect(page.getByRole('tooltip')).toContainText('R');

  // pen (Ink), marker (Sunflower), line with Shift (15°), arrow, rect with fill (Sky), ellipse with Alt (Leaf)
  await drag(page, [[100, 100], [200, 140], [300, 100], [400, 140]]);
  await expectOneStep(page, 0, 1);
  await page.keyboard.press('m');
  await page.keyboard.press('4');
  await drag(page, [[100, 250], [450, 250]]);
  await expectOneStep(page, 1, 2);
  await page.keyboard.press('l');
  await page.keyboard.press('2'); // Tomato
  await page.keyboard.press(']');
  await page.keyboard.press(']'); // Heavy (16 px)
  await drag(page, [[100, 400], [700, 403]], { mods: ['Shift'] }); // snaps to a horizontal line
  await expectOneStep(page, 2, 3);
  await page.keyboard.press('[');
  await page.keyboard.press('[');
  await page.keyboard.press('a');
  await drag(page, [[100, 520], [400, 480]]);
  await expectOneStep(page, 3, 4);
  await page.keyboard.press('r');
  await page.keyboard.press('6');
  await dialog.getByRole('button', { name: 'Soft fill' }).click();
  await drag(page, [[800, 100], [1100, 300]]);
  await expectOneStep(page, 4, 5);
  await page.keyboard.press('o');
  await page.keyboard.press('5');
  await drag(page, [[1000, 600], [1100, 680]], { mods: ['Alt'] }); // from the centre
  await expectOneStep(page, 5, 6);

  // text: click, type (unicode), Shift+Enter for a second line, Enter finishes — one step
  await page.keyboard.press('t');
  await page.keyboard.press('7');
  const at = await toScreen(page, LANDSCAPE);
  await page.mouse.click(...at([600, 650]));
  await expect(dialog.getByTestId('sketch-text')).toBeFocused();
  await page.keyboard.type('Play ▶ ünïcødé');
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.type('line two');
  await page.keyboard.press('Enter');
  await expectOneStep(page, 6, 7);

  // eraser, whole strokes: rubbing over the pen line removes it (one step)
  await page.keyboard.press('e');
  await drag(page, [[200, 60], [200, 180]]);
  await expectOneStep(page, 7, 6);
  await page.keyboard.press('Control+z'); // pen line back
  await expect.poll(() => strokes(page)).toBe(7);
  // rub out: cutting the marker in the middle splits it in two (one step)
  await dialog.getByRole('button', { name: 'Rub out' }).click();
  await drag(page, [[275, 200], [275, 300]]);
  await expectOneStep(page, 7, 8);
  await page.keyboard.press('Control+z');
  await expect.poll(() => strokes(page)).toBe(7);

  // select: click the rect's edge, drag it by (100, 200) in several moves = one step; recolour; delete
  await page.keyboard.press('v');
  await page.mouse.click(...at([800, 200]));
  await expect(dialog.getByText('1 selected')).toBeVisible();
  await drag(page, [[800, 200], [850, 300], [900, 400]], { steps: 12 });
  await page.keyboard.press('8'); // Chalk: recolours the selection (one step)
  await page.keyboard.press('Control+z');
  await page.keyboard.press('Delete');
  await expectOneStep(page, 7, 6);
  await page.keyboard.press('Control+z'); // the rect is back (moved)
  await expect.poll(() => strokes(page)).toBe(7);
  await page.keyboard.press('Control+z'); // undo the move: it jumps back in ONE step
  await page.keyboard.press('Control+Shift+z');

  // double-click a text with Select → edit it
  await page.mouse.dblclick(...at([640, 670]));
  const box = dialog.getByTestId('sketch-text');
  await expect(box).toBeFocused();
  await expect(box).toHaveValue('Play ▶ ünïcødé\nline two');
  await page.keyboard.type('!'); // the caret starts at the end
  await page.keyboard.press('Enter');
  await expect.poll(() => strokes(page)).toBe(7);

  await dialog.getByRole('button', { name: 'Attach sketch' }).click();
  await expect(dialog).toHaveCount(0);
  const [att] = await attachmentsOf(page);
  const bytes = await fetchAsset(page, hlg.url, att.file);
  const d = decodePng(bytes);
  expect(d.types.slice(-2)).toEqual(['iTXt', 'IEND']);
  expect(d.types[0]).toBe('IHDR');
  expect({ width: d.width, height: d.height }).toEqual(LANDSCAPE);
  const json = JSON.parse(d.text.get(SKETCH_KEYWORD)!) as SketchJson;
  expect(json).toMatchObject({ format: 'halugraph-sketch', version: 1, width: 1280, height: 800, paper: 'white' });
  expect(json.strokes.map((s) => s.kind)).toEqual(['pen', 'marker', 'line', 'arrow', 'rect', 'ellipse', 'text']);
  const [pen, , line, , rect, ellipse, text] = json.strokes;
  expect(text.text).toBe('Play ▶ ünïcødé\nline two!');
  expect(line.to![1]).toBeCloseTo(line.from![1], 0); // Shift snapped it level
  expect(rect).toMatchObject({ color: '#0090ff', from: [900, 300], to: [1200, 500] }); // moved by (100, 200)
  expect(ellipse.from![0] + ellipse.to![0]).toBeCloseTo(2000, 0); // centred on the press point (Alt)
  expect(new Set(json.strokes.map((s) => s.id)).size).toBe(7);

  // the pixels ARE the drawing (what the agent sees)
  expect(near(d.pixel(640, 20), [255, 255, 255], 2)).toBe(true); // paper
  expect(colourNear(d, 400, line.from![1], hex('#e5484d'))).toBe(true); // the heavy tomato line
  expect(colourNear(d, 900, 400, hex('#0090ff'))).toBe(true); // the rect's left edge
  const inside = d.pixel(1050, 400); // soft fill: a light sky tint, not white, not full sky
  expect(near(inside, [255, 255, 255], 8)).toBe(false);
  expect(near(inside, hex('#0090ff'), 60)).toBe(false);
  expect(colourNear(d, pen.points![0][0], pen.points![0][1], hex('#1d1d1f'), 3)).toBe(true);
  expect(colourNear(d, 620, 660, hex('#8e4ec6'), 30)).toBe(true); // violet text

  // reopen: identical strokes, nothing to save until something changes
  const edit = await openEditPad(page, 'sketch');
  await expect.poll(() => strokes(page)).toBe(7);
  await expect(edit.getByRole('button', { name: 'Save changes' })).toBeDisabled();
  await page.keyboard.press('p');
  await drag(page, [[100, 750], [300, 760]]);
  await edit.getByRole('button', { name: 'Save changes' }).click();
  await expect(edit).toHaveCount(0);
  const [edited] = await attachmentsOf(page);
  const again = JSON.parse(decodePng(await fetchAsset(page, hlg.url, edited.file)).text.get(SKETCH_KEYWORD)!) as SketchJson;
  expect(again.strokes.slice(0, 7)).toEqual(json.strokes);
  expect(again.strokes).toHaveLength(8);
});

test('a stroke can start beside the paper; dragging there never selects the pad\'s text', async ({ page, hlg }) => {
  await hlg.api.put('/api/graph?name=board', { text: board() });
  await openApp(page, hlg.url);
  await openNewPad(page);
  const stage = (await page.getByTestId('sketch-stage').boundingBox())!;
  const b = (await paper(page).boundingBox())!;
  await page.mouse.move(stage.x + 6, stage.y + 6); // the grey margin, outside the paper
  await page.mouse.down();
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2 + 30, { steps: 8 });
  await page.mouse.up();
  await expect.poll(() => strokes(page)).toBe(1);
  expect(await page.evaluate(() => window.getSelection()?.toString() ?? '')).toBe('');
  // a click in the margin with the Text tool places no (invisible) text box
  await page.keyboard.press('t');
  await page.mouse.click(stage.x + 6, stage.y + 6);
  await expect(page.getByTestId('sketch-text')).toHaveCount(0);
});

test('a stylus draws with pressure; touch is ignored after the pen (palm rejection)', async ({ page, hlg }) => {
  await hlg.api.put('/api/graph?name=board', { text: board() });
  await openApp(page, hlg.url);
  const dialog = await openNewPad(page);
  const at = await toScreen(page, LANDSCAPE);
  const cdp = await page.context().newCDPSession(page);

  // before any pen: a finger draws
  const touch = async (pts: [number, number][]) => {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: at(pts[0])[0], y: at(pts[0])[1] }] });
    for (const p of pts.slice(1)) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: at(p)[0], y: at(p)[1] }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  };
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await touch([[100, 700], [200, 720], [300, 700]]);
  await expect.poll(() => strokes(page)).toBe(1);

  // the pen presses harder along the stroke
  const pen = async (type: 'mousePressed' | 'mouseMoved' | 'mouseReleased', p: [number, number], force: number) =>
    cdp.send('Input.dispatchMouseEvent', { type, x: at(p)[0], y: at(p)[1], button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, pointerType: 'pen', force });
  await pen('mousePressed', [100, 200], 0.1);
  for (let i = 1; i <= 30; i++) await pen('mouseMoved', [100 + i * 20, 200 + Math.sin(i / 3) * 30], 0.1 + (0.85 * i) / 30);
  await pen('mouseReleased', [700, 200], 0.95);
  await expect.poll(() => strokes(page)).toBe(2);

  // now a resting palm draws nothing
  await touch([[300, 400], [500, 450], [700, 400]]);
  await page.waitForTimeout(200);
  expect(await strokes(page)).toBe(2);

  await dialog.getByRole('button', { name: 'Attach sketch' }).click();
  await expect(dialog).toHaveCount(0);
  const [att] = await attachmentsOf(page);
  const json = JSON.parse(decodePng(await fetchAsset(page, hlg.url, att.file)).text.get(SKETCH_KEYWORD)!) as SketchJson;
  const pressures = json.strokes[1].points!.map((p) => p[2]);
  expect(Math.min(...pressures)).toBeLessThan(0.35);
  expect(Math.max(...pressures)).toBeGreaterThan(0.65);
  expect(new Set(json.strokes[0].points!.map((p) => p[2]))).toEqual(new Set([0.5])); // touch = constant
});

test('files from elsewhere open: a compressed chunk, unreadable sketch data, a sketch that lost its chunk', async ({ page, hlg }) => {
  await hlg.api.put('/api/graph?name=board', { text: board() });
  await openApp(page, hlg.url);
  const picture = await browserPng(page);
  const sketch = { format: 'halugraph-sketch', version: 1, width: 640, height: 400, paper: 'white', strokes: [{ id: 's1', kind: 'line', color: '#e5484d', width: 4, from: [10, 10], to: [300, 200] }] };
  const files = {
    compressed: await uploadAsset(page, 'compressed.sketch.png', withChunkBeforeIend(picture, 'iTXt', iTxt(JSON.stringify(sketch), true))),
    garbled: await uploadAsset(page, 'garbled.sketch.png', withChunkBeforeIend(picture, 'iTXt', iTxt('{"format":"halugraph-sketch","width":"x"', false))),
    plain: await uploadAsset(page, 'plain.sketch.png', picture),
  };
  const yaml = `    attachments:\n${Object.entries(files)
    .map(([name, file]) => `      - { file: ${file}, name: ${name}, role: reference, mime: image/png }\n`)
    .join('')}`;
  await hlg.api.put('/api/graph?name=board', { text: board(yaml) });
  await openApp(page, hlg.url);

  let dialog = await openEditPad(page, 'compressed');
  await expect.poll(() => strokes(page)).toBe(1);
  await expect(paper(page)).toHaveAttribute('aria-label', /640 × 400/);
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toHaveCount(0);

  for (const [name, note] of [['garbled', /editable strokes could not be read/], ['plain', /no editable strokes any more/]] as const) {
    dialog = await openEditPad(page, name);
    await expect(dialog.getByText(note)).toBeVisible();
    await expect(paper(page)).toHaveAttribute('aria-label', /64 × 40, 0 strokes/); // the picture is the paper
    await expect(dialog.getByRole('slider', { name: 'Background opacity' })).toHaveValue('100');
    await dialog.getByRole('button', { name: 'Close the sketch pad' }).click();
    await expect(dialog).toHaveCount(0);
  }
});

test('background to trace: choose a file, or one of the node\'s pictures; opacity drag = one undo step; fit the paper; remove', async ({ page, hlg }) => {
  await hlg.api.put('/api/graph?name=board', { text: board() });
  await openApp(page, hlg.url);
  const picture = await browserPng(page); // 64 × 40
  const shot = await uploadAsset(page, 'shot.png', picture);
  await hlg.api.put('/api/graph?name=board', { text: board(`    attachments:\n      - { file: ${shot}, name: shot, role: reference, mime: image/png }\n`) });
  await openApp(page, hlg.url);
  const dialog = await openNewPad(page);

  // a file from disk: a fresh sketch takes the picture's shape
  await dialog.getByRole('button', { name: 'Background' }).click();
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('menuitem', { name: 'Choose a picture…' }).click();
  await (await chooser).setFiles({ name: 'mock.png', mimeType: 'image/png', buffer: picture });
  const opacity = dialog.getByRole('slider', { name: 'Background opacity' });
  await expect(opacity).toHaveValue('50');
  await expect(paper(page)).toHaveAttribute('aria-label', /64 × 40/);
  await expect(page.getByRole('menu')).toHaveCount(0); // its closing animation would take the first press

  // a drag of the slider through several values is ONE undo step
  const track = (await opacity.locator('xpath=../..').boundingBox())!; // input → thumb → slider
  await page.mouse.move(track.x + track.width * 0.5, track.y + track.height / 2);
  await page.mouse.down();
  for (const f of [0.6, 0.7, 0.8, 0.9]) await page.mouse.move(track.x + track.width * f, track.y + track.height / 2, { steps: 3 });
  await page.mouse.up();
  const dragged = Number(await opacity.inputValue());
  expect(dragged).toBeGreaterThan(80);
  await paper(page).click({ position: { x: 2, y: 2 } }); // focus back on the paper (draws a dot)
  await page.keyboard.press('Control+z'); // the dot
  await page.keyboard.press('Control+z'); // the whole slider drag
  await expect(opacity).toHaveValue('50');
  await page.keyboard.press('Control+Shift+z');
  await expect(opacity).toHaveValue(String(dragged));

  // the paper to Landscape, then "Fit the paper to the picture" brings its shape back
  await dialog.getByRole('combobox', { name: 'Paper size' }).click();
  await page.getByRole('option', { name: /Landscape/ }).click();
  await expect(paper(page)).toHaveAttribute('aria-label', /1280 × 800/);
  await dialog.getByRole('button', { name: 'Background' }).click();
  await page.getByRole('menuitem', { name: 'Fit the paper to the picture' }).click();
  await expect(paper(page)).toHaveAttribute('aria-label', /64 × 40/);

  // one of the node's own pictures; then remove it
  await dialog.getByRole('button', { name: 'Background' }).click();
  await page.getByRole('menuitem', { name: 'shot', exact: true }).click();
  await expect(opacity).toBeVisible();
  await dialog.getByRole('button', { name: 'Background' }).click();
  await page.getByRole('menuitem', { name: 'Remove the background' }).click();
  await expect(opacity).toHaveCount(0);
});

test('2000 strokes: drawing, undo and erasing stay responsive', async ({ page, hlg }) => {
  test.slow();
  await hlg.api.put('/api/graph?name=board', { text: board() });
  await openApp(page, hlg.url);
  const { next: rng } = makeRng(20260930);
  const strokesJson = Array.from({ length: 2000 }, (_, i) => {
    let x = rng() * 1200 + 40;
    let y = rng() * 720 + 40;
    const points = Array.from({ length: 16 }, () => {
      x += (rng() - 0.5) * 30;
      y += (rng() - 0.5) * 30;
      return [Math.round(x * 100) / 100, Math.round(y * 100) / 100, Math.round((0.3 + rng() * 0.5) * 1000) / 1000];
    });
    return { id: `s${i + 1}`, kind: 'pen', color: '#1d1d1f', width: 4, points };
  });
  const json = JSON.stringify({ format: 'halugraph-sketch', version: 1, width: 1280, height: 800, paper: 'white', strokes: strokesJson });
  const file = await uploadAsset(page, 'busy.sketch.png', withChunkBeforeIend(await browserPng(page), 'iTXt', iTxt(json, false)));
  await hlg.api.put('/api/graph?name=board', { text: board(`    attachments:\n      - { file: ${file}, name: busy, role: reference, mime: image/png }\n`) });
  await openApp(page, hlg.url);
  const dialog = await openEditPad(page, 'busy');
  await expect.poll(() => strokes(page)).toBe(2000);
  await page.waitForTimeout(300); // the first full paint is not what we measure

  // What is measured is the pad's own work: the CPU time of the page's main thread per input event
  // (Chromium's ThreadTime over CDP). Frame intervals are not: they are set by the compositor, the
  // CDP round trip of every synthetic event and the machine's load (idle 2-3 frames of 16.7 ms here,
  // one frame more on a busy machine: an 83 ms p90 failed a 70 ms budget once, with the pad at ~5 ms of
  // CPU per event). CPU time does not grow when other processes take the cores.
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable', { timeDomain: 'threadTicks' });
  const mainThreadMs = async () => {
    const { metrics } = await cdp.send('Performance.getMetrics');
    return 1000 * metrics.find((m) => m.name === 'ThreadTime')!.value;
  };
  await page.evaluate(() => {
    const w = window as unknown as { __frames: number; __long: number[]; __stop: boolean };
    w.__frames = 0;
    w.__long = [];
    w.__stop = false;
    const tick = () => {
      w.__frames++;
      if (!w.__stop) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    new PerformanceObserver((l) => l.getEntries().forEach((e) => w.__long.push(e.duration))).observe({ type: 'longtask' });
  });
  // the main-thread CPU of each step (the gesture and its commit)
  const cpu: Record<string, number> = {};
  const step = async (name: string, run: () => Promise<void>) => {
    const before = await mainThreadMs();
    await run();
    cpu[name] = Math.round((await mainThreadMs()) - before);
  };
  const steps = 15;
  const pen: [number, number][] = [[100, 100], [400, 300], [700, 100], [1000, 300]];
  const eraser: [number, number][] = [[300, 300], [500, 400]];
  const events = (pts: [number, number][]) => 3 + (pts.length - 1) * steps; // move to the start, down, up + the moves
  await step('draw', async () => {
    await drag(page, pen, { steps });
    await expect.poll(() => strokes(page)).toBe(2001);
  });
  await step('undo', async () => {
    await page.keyboard.press('Control+z');
    await expect.poll(() => strokes(page)).toBe(2000);
  });
  await page.keyboard.press('e');
  await step('erase', () => drag(page, eraser, { steps }));
  const stats = await page.evaluate(() => {
    const w = window as unknown as { __frames: number; __long: number[]; __stop: boolean };
    w.__stop = true;
    return { frames: w.__frames, longestTask: Math.max(0, ...w.__long) };
  });
  const perEvent = { draw: cpu.draw / events(pen), erase: cpu.erase / events(eraser) };
  console.log('2000 strokes:', JSON.stringify({ cpuMs: cpu, perEvent, ...stats }));
  expect(stats.frames).toBeGreaterThan(20); // the pad kept painting
  // drawing and erasing: idle ~5-8 ms per pointer event, up to ~20 ms with every core busy (CPU time
  // inflates under contention too); the regression this guards — a whole-paper repaint per move — costs
  // ~70 ms per event, so 35 ms keeps a 2x margin on both sides
  expect(perEvent.draw, 'draw: main-thread CPU per pointer event').toBeLessThan(35);
  expect(perEvent.erase, 'erase: main-thread CPU per pointer event').toBeLessThan(35);
  // one undo repaints the damaged region: idle ~60 ms for this long stroke across the paper, ~100 ms
  // with every core busy; no frozen pad (the old check, a long task under 250 ms, measured wall time —
  // now logged, not asserted)
  expect(cpu.undo, 'undo: main-thread CPU').toBeLessThan(250);
  await expect(dialog).toBeVisible();
});

test.describe('a phone-sized window', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test('the pad fits: no sideways scrolling, Close and the tools reachable, a finger draws', async ({ page, hlg }) => {
    await hlg.api.put('/api/graph?name=board', { text: board() });
    await openApp(page, hlg.url);
    await page.evaluate(() => window.__halugraph!.workbench.showPanel('inspector'));
    const dialog = await openNewPad(page);
    const overflow = await dialog.evaluate((el) => ({ scroll: el.scrollWidth, client: el.clientWidth, title: el.querySelector('.MuiDialogTitle-root')!.scrollWidth - el.querySelector('.MuiDialogTitle-root')!.clientWidth }));
    expect(overflow.scroll).toBeLessThanOrEqual(overflow.client);
    expect(overflow.title).toBeLessThanOrEqual(0);
    for (const name of ['Close the sketch pad', 'Pen', 'Text', 'Attach sketch']) {
      const box = (await dialog.getByRole('button', { name }).boundingBox())!;
      expect(box.x, name).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width, name).toBeLessThanOrEqual(390);
    }
    await expect(dialog.getByRole('textbox', { name: 'Name' })).toBeVisible();
    const b = (await paper(page).boundingBox())!;
    await page.touchscreen.tap(b.x + b.width / 2, b.y + b.height / 2); // a tap = a dot
    await expect.poll(() => strokes(page)).toBe(1);
    await dialog.getByRole('button', { name: 'Close the sketch pad' }).tap();
    await page.getByRole('dialog', { name: 'Keep this sketch?' }).getByRole('button', { name: 'Discard' }).tap();
    await expect(dialog).toHaveCount(0);
  });
});
