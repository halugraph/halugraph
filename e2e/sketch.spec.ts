/**
 * The built-in sketch pad (spec §12 "Sketch…") against a real server, with the real mouse and keyboard:
 * open it from the Inspector, draw (pen, rectangle, text), undo / redo, attach → the node has a
 * `*.sketch.png` whose bytes are a PNG with the `halugraph-sketch` iTXt chunk; Save commits it; "Edit
 * sketch" reopens the strokes and saving replaces the file. Plus: a pasted screenshot as the background
 * to trace over, and closing with unsaved changes.
 *
 * The node is selected through the debug handle (not under test here); everything in the pad is real input.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { parseGraphYaml } from '../src/shared';
import { SKETCH_KEYWORD, isPng, readITxt, readPngChunks } from '../src/ui/attachments/sketch/png';
import { expect, test } from './fixtures';

const BOARD = `description: Sketch board
nodes:
  - id: player
    type: ui/button
    label: Player
    action: The play button of the mixer
    position: { x: 80, y: 120 }
    inputs: []
    outputs: []
`;

/** A 64×40 opaque PNG (a "screenshot"): generated once in the page with a canvas. */
const SCREENSHOT_SIZE = { width: 64, height: 40 };

const git = (root: string, args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });

async function openApp(page: Page, url: string) {
  await page.goto(url);
  await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true);
}

async function selectPlayer(page: Page) {
  await page.evaluate(() => {
    const hlg = window.__halugraph!;
    hlg.workbench.openGraph('board');
    hlg.store.getState().setSelection({ graph: 'board', nodes: ['player'], edges: [] });
  });
}

const inspector = (page: Page) => page.locator('[data-tour="inspector"]');
const pad = (page: Page, name: 'New sketch' | 'Edit sketch') => page.getByRole('dialog', { name });
const paper = (page: Page) => page.getByTestId('sketch-canvas');

/** Drag on the paper through fractions of its size (0…1), with intermediate mouse moves. */
async function draw(page: Page, points: [number, number][]) {
  const box = (await paper(page).boundingBox())!;
  const at = ([fx, fy]: [number, number]) => [box.x + box.width * fx, box.y + box.height * fy] as const;
  await page.mouse.move(...at(points[0]));
  await page.mouse.down();
  for (const p of points.slice(1)) await page.mouse.move(...at(p), { steps: 8 });
  await page.mouse.up();
}

async function clickPaper(page: Page, fx: number, fy: number) {
  const box = (await paper(page).boundingBox())!;
  await page.mouse.click(box.x + box.width * fx, box.y + box.height * fy);
}

const strokes = (page: Page) => paper(page).getAttribute('data-strokes').then(Number);

/** How many pixels of the served PNG are not paper-white — what the agent's image viewer will see. */
function inkedPixels(page: Page, file: string) {
  return page.evaluate(async (name) => {
    const img = new Image();
    img.src = `/api/assets/${encodeURIComponent(name)}`;
    await img.decode();
    const c = document.createElement('canvas');
    c.width = img.naturalWidth;
    c.height = img.naturalHeight;
    const ctx = c.getContext('2d')!;
    ctx.drawImage(img, 0, 0);
    const data = ctx.getImageData(0, 0, c.width, c.height).data;
    let inked = 0;
    for (let i = 0; i < data.length; i += 4) if (data[i] < 200 || data[i + 1] < 200 || data[i + 2] < 200) inked++;
    return inked;
  }, file.replace(/^assets\//, ''));
}

/** The node's attachments in the in-memory graph. */
function attachmentsOf(page: Page) {
  return page.evaluate(() => window.__halugraph!.store.getState().graphs.board.doc.nodes.find((n) => n.id === 'player')?.attachments ?? []);
}

/** GET the asset from the server and decode the sketch JSON in its iTXt chunk. */
async function fetchSketch(page: Page, url: string, file: string) {
  const res = await page.request.get(`${url}api/assets/${encodeURIComponent(file.replace(/^assets\//, ''))}`);
  expect(res.ok()).toBe(true);
  expect(res.headers()['content-type']).toMatch(/^image\/png/);
  const bytes = new Uint8Array(await res.body());
  expect(isPng(bytes)).toBe(true);
  expect(readPngChunks(bytes).map((c) => c.type).slice(-2)).toEqual(['iTXt', 'IEND']);
  const ihdr = new DataView(readPngChunks(bytes)[0].data.buffer, readPngChunks(bytes)[0].data.byteOffset);
  const size = { width: ihdr.getUint32(0), height: ihdr.getUint32(4) };
  const text = readITxt(bytes, SKETCH_KEYWORD);
  expect(text).not.toBeNull();
  return { bytes, size, json: JSON.parse(text!) as { format: string; version: number; width: number; height: number; strokes: { kind: string; text?: string }[] } };
}

async function save(page: Page, root: string) {
  const before = git(root, ['rev-parse', 'HEAD']).trim();
  await page.locator('[data-tour="save-button"]').click();
  await expect.poll(() => git(root, ['rev-parse', 'HEAD']).trim()).not.toBe(before);
}

function attachmentRow(page: Page, name: string): Locator {
  return inspector(page).locator(`[data-testid="attachment-row"][data-name="${name}"]`);
}

test('draw a sketch (pen, rectangle, text, undo / redo) → attached PNG with strokes; Save commits; Edit sketch replaces it', async ({ page, hlg }) => {
  await hlg.api.put('/api/graph?name=board', { text: BOARD });
  await openApp(page, hlg.url);
  await selectPlayer(page);

  await inspector(page).getByRole('button', { name: 'Sketch…' }).click();
  const dialog = pad(page, 'New sketch');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('textbox', { name: 'Name' })).toHaveValue('sketch');
  await expect(dialog.getByText('Draw anything')).toBeVisible();

  // pen (the default tool): a wavy line
  await draw(page, [[0.1, 0.2], [0.2, 0.25], [0.3, 0.15], [0.4, 0.25]]);
  await expect.poll(() => strokes(page)).toBe(1);
  await expect(dialog.getByText('Draw anything')).toHaveCount(0);

  // rectangle (R), with a soft fill
  await page.keyboard.press('r');
  await expect(dialog.getByRole('button', { name: 'Rectangle' })).toHaveAttribute('aria-pressed', 'true');
  await dialog.getByRole('button', { name: 'Soft fill' }).click();
  await draw(page, [[0.5, 0.4], [0.8, 0.7]]);
  await expect.poll(() => strokes(page)).toBe(2);

  // text (T): click, type, Enter
  await page.keyboard.press('t');
  await clickPaper(page, 0.15, 0.6);
  const box = dialog.getByTestId('sketch-text');
  await expect(box).toBeFocused();
  await page.keyboard.type('Big play button ▶');
  await page.keyboard.press('Enter');
  await expect(box).toHaveCount(0);
  await expect.poll(() => strokes(page)).toBe(3);

  // undo / redo inside the pad (not the graph's undo)
  await page.keyboard.press('Control+z');
  await page.keyboard.press('Control+z');
  await expect.poll(() => strokes(page)).toBe(1);
  await page.keyboard.press('Control+Shift+z');
  await page.keyboard.press('Control+y');
  await expect.poll(() => strokes(page)).toBe(3);
  await expect(dialog.getByRole('button', { name: 'Redo' })).toBeDisabled();

  await dialog.getByRole('button', { name: 'Attach sketch' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText('Attached the sketch “sketch” on Player.')).toBeVisible();

  const [att] = await attachmentsOf(page);
  expect(att).toMatchObject({ name: 'sketch', role: 'reference', mime: 'image/png', file: expect.stringMatching(/^assets\/[0-9a-f]{16}-sketch\.sketch\.png$/) });
  const first = await fetchSketch(page, hlg.url, att.file);
  expect(first.json).toMatchObject({ format: 'halugraph-sketch', version: 1, width: 1280, height: 800 });
  expect(first.json.strokes.map((s) => s.kind)).toEqual(['pen', 'rect', 'text']);
  expect(first.json.strokes[2].text).toBe('Big play button ▶');
  // the pixels are the drawing itself (white paper, the paper size), so the agent sees it as a picture
  expect(first.size).toEqual({ width: 1280, height: 800 });
  expect(await inkedPixels(page, att.file)).toBeGreaterThan(2000);

  // one graph undo step: Ctrl+Z on the canvas would remove it (not tested here), the YAML after Save has it
  await save(page, hlg.root);
  const onDisk = parseGraphYaml(readFileSync(join(hlg.root, 'graphs', 'board.yml'), 'utf8')).value.nodes.find((n) => n.id === 'player')!;
  expect(onDisk.attachments).toEqual([{ file: att.file, name: 'sketch', role: 'reference', mime: 'image/png' }]);
  expect(readFileSync(join(hlg.root, att.file))).toEqual(Buffer.from(first.bytes));
  expect(git(hlg.root, ['ls-files', 'assets']).split('\n')).toContain(att.file);

  // reopen from the Inspector: "Edit sketch" brings the strokes back
  const row = attachmentRow(page, 'sketch');
  await row.getByRole('button', { name: 'More actions for sketch' }).click();
  await page.getByRole('menuitem', { name: 'Edit sketch' }).click();
  const edit = pad(page, 'Edit sketch');
  await expect(edit).toBeVisible();
  await expect.poll(() => strokes(page)).toBe(3);
  await expect(edit.getByRole('button', { name: 'Save changes' })).toBeDisabled();

  // edit: an arrow (A) in another colour (6 = Sky), then save → the file is replaced, the name kept
  await page.keyboard.press('a');
  await page.keyboard.press('6');
  await draw(page, [[0.45, 0.2], [0.7, 0.3]]);
  await expect.poll(() => strokes(page)).toBe(4);
  await edit.getByRole('button', { name: 'Save changes' }).click();
  await expect(edit).toHaveCount(0);

  const [edited] = await attachmentsOf(page);
  expect(edited).toMatchObject({ name: 'sketch', role: 'reference' });
  expect(edited.file).not.toBe(att.file);
  expect(edited.file).toMatch(/^assets\/[0-9a-f]{16}-sketch\.sketch\.png$/);
  const second = await fetchSketch(page, hlg.url, edited.file);
  expect(second.json.strokes.map((s) => s.kind)).toEqual(['pen', 'rect', 'text', 'arrow']);
  expect(second.json.strokes[3]).toMatchObject({ color: '#0090ff' });

  await save(page, hlg.root);
  expect(git(hlg.root, ['ls-files', 'assets']).split('\n')).toContain(edited.file);
});

test.describe('background and closing', () => {
  test.use({ permissions: ['clipboard-read', 'clipboard-write'] });

  test('Ctrl+V a screenshot → background to trace over (paper takes its shape), opacity; closing asks first', async ({ page, hlg }) => {
    await hlg.api.put('/api/graph?name=board', { text: BOARD });
    await openApp(page, hlg.url);
    await selectPlayer(page);
    await inspector(page).getByRole('button', { name: 'Sketch…' }).click();
    const dialog = pad(page, 'New sketch');
    await expect(dialog).toBeVisible();

    // a real clipboard image, pasted with the keyboard
    await page.evaluate(async ({ width, height }) => {
      const c = document.createElement('canvas');
      c.width = width;
      c.height = height;
      const ctx = c.getContext('2d')!;
      ctx.fillStyle = '#2d6cdf';
      ctx.fillRect(0, 0, width, height);
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(8, 8, 20, 10);
      const blob = await new Promise<Blob>((r) => c.toBlob((b) => r(b!), 'image/png'));
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
    }, SCREENSHOT_SIZE);
    await paper(page).click({ position: { x: 5, y: 5 } }); // focus inside the pad (draws a dot)
    await page.keyboard.press('Control+z');
    await page.keyboard.press('Control+v');
    const opacity = dialog.getByRole('slider', { name: 'Background opacity' });
    await expect(opacity).toHaveValue('50');
    // a fresh sketch takes the screenshot's shape (64×40 → paper 64×40)
    await expect(paper(page)).toHaveAttribute('aria-label', /Sketch paper, 64 × 40/);
    await opacity.focus();
    await page.keyboard.press('ArrowRight');
    await expect(opacity).toHaveValue('51');

    // closing with changes asks; "Keep drawing" keeps the pad, "Discard" closes without attaching
    await page.keyboard.press('Escape');
    const ask = page.getByRole('dialog', { name: 'Keep this sketch?' });
    await expect(ask).toBeVisible();
    await ask.getByRole('button', { name: 'Keep drawing' }).click();
    await expect(ask).toHaveCount(0);
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await page.getByRole('dialog', { name: 'Keep this sketch?' }).getByRole('button', { name: 'Discard' }).click();
    await expect(dialog).toHaveCount(0);
    expect(await attachmentsOf(page)).toEqual([]);
  });
});
