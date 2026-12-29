/**
 * The M3 finish (spec §12) against a real server with the real mouse and keyboard:
 * - a file dropped outside every drop target never makes the browser open it (the app stays; a hint);
 * - one duration text everywhere ("0.5 s" on the canvas chip, the Inspector and the viewer);
 * - an audio attachment whose file is missing has no play button on the canvas — a "missing" row that
 *   opens the viewer (Replace file…), like the Inspector;
 * - "Draw over it…" (Inspector row menu and canvas node menu): the sketch pad opens with the picture as
 *   the background; attaching makes a NEW *.sketch.png and keeps the picture;
 * - a freshly uploaded file never flashes as unused-asset in the Problems panel before its attach lands;
 * - "Clean up unused attachments…" skips a file the server refuses with 409 "may still be used" (a graph
 *   file with YAML errors mentions it), removes the rest and says why;
 * - opening the graph that is already open (Explorer Enter, quick open) keeps the keyboard on its canvas.
 *
 * Drops are synthetic DragEvents with real File objects (Playwright cannot start an OS drag); the
 * debug handle only sets things up and reads results.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { expect, test } from './fixtures';

const BOARD = `description: Finish board
nodes:
  - id: btn
    type: ui/button
    action: A big play button
    position: { x: 80, y: 120 }
    inputs: []
    outputs: []
  - id: snd
    type: media/audio
    action: Plays the loop
    position: { x: 420, y: 120 }
    inputs: []
    outputs: []
`;

/** A valid 2×2 PNG. */
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP4z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==', 'base64');

/** A valid WAV (8 kHz mono 16-bit) of `samples` samples (8000 = 1 s). */
function wav(samples: number): Buffer {
  const data = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) data.writeInt16LE(i % 40 < 20 ? 8000 : -8000, i * 2);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + data.length, 4);
  h.write('WAVE', 8);
  h.write('fmt ', 12);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(8000, 24);
  h.writeUInt32LE(16000, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

async function openBoard(page: Page, url: string, opts: { select?: string } = {}): Promise<Locator> {
  await page.goto(url);
  await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true);
  await page.evaluate((sel) => {
    const hlg = window.__halugraph!;
    hlg.workbench.openGraph('board');
    if (sel) hlg.store.getState().setSelection({ graph: 'board', nodes: [sel], edges: [] });
  }, opts.select ?? null);
  const canvas = page.locator('[data-tour="graph:board"] [data-testid="graph-canvas"]');
  await expect(canvas.locator('.react-flow__node[data-id="btn"]')).toBeVisible();
  return canvas;
}

const section = (page: Page): Locator => page.locator('[data-tour="inspector"]').getByTestId('attachments-section');
const row = (page: Page, name: string): Locator => section(page).locator(`[data-testid="attachment-row"][data-name="${name}"]`);
const attachmentsOf = (page: Page, node: string) =>
  page.evaluate((node) => window.__halugraph!.store.getState().graphs.board.doc.nodes.find((n) => n.id === node)?.attachments ?? [], node);

async function centerOf(l: Locator): Promise<{ x: number; y: number }> {
  const b = (await l.boundingBox())!;
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
}

/** dragenter → dragover → drop of one real PNG File at a screen point; whether each event was cancelled. */
function dropPngAt(page: Page, at: { x: number; y: number }, name = 'dropped.png'): Promise<boolean[]> {
  return page.evaluate(
    async ({ at, b64, name }) => {
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const dt = new DataTransfer();
      dt.items.add(new File([bytes], name, { type: 'image/png' }));
      const el = document.elementFromPoint(at.x, at.y)!;
      return ['dragenter', 'dragover', 'drop'].map((type) => !el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, composed: true, dataTransfer: dt, clientX: at.x, clientY: at.y })));
    },
    { at, b64: PNG.toString('base64'), name },
  );
}

test('a file dropped outside every drop target is kept from the browser, with a hint; drops on nodes still attach', async ({ page, hlg }) => {
  await hlg.api.put('/api/graph?name=board', { text: BOARD });
  const canvas = await openBoard(page, hlg.url);
  const url = page.url();
  const hintCount = () => page.evaluate(() => window.__halugraph!.ui.getState().notifications.filter((t) => t.message === 'Drop files on a node or on the canvas').length);
  // a dock panel (dockview cancels the drag for its own overlays, without taking the files) and the status bar
  let n = 0;
  for (const where of [page.locator('[data-tour="agent"]'), page.locator('[data-tour="problems"]'), page.locator('[data-tour="statusbar"]')]) {
    expect(await dropPngAt(page, await centerOf(where))).toEqual([true, true, true]);
    await expect.poll(hintCount).toBe(++n);
  }
  await expect(page.getByText('Drop files on a node or on the canvas').first()).toBeVisible();
  expect(page.url()).toBe(url);
  expect(await attachmentsOf(page, 'btn')).toEqual([]);

  // a real target is untouched by the guard: the node takes the file, no hint for it
  const before = await page.evaluate(() => window.__halugraph!.ui.getState().notifications.length);
  await dropPngAt(page, await centerOf(canvas.locator('.react-flow__node[data-id="btn"] .hlg-node__title')), 'look.png');
  await expect.poll(async () => (await attachmentsOf(page, 'btn')).map((a) => a.name)).toEqual(['look.png']);
  const hints = await page.evaluate((n) => window.__halugraph!.ui.getState().notifications.slice(n).filter((t) => t.message.startsWith('Drop files on')).length, before);
  expect(hints).toBe(0);
});

test('one duration text: a half-second sound reads "0.5 s" on the canvas chip, in the Inspector and in the viewer', async ({ page, hlg }) => {
  await hlg.api.put('/api/graph?name=board', { text: BOARD });
  const canvas = await openBoard(page, hlg.url, { select: 'snd' });
  await section(page).getByTestId('attachment-input').setInputFiles([{ name: 'hit.wav', mimeType: 'audio/wav', buffer: wav(4000) }]);
  await expect(row(page, 'hit.wav')).toBeVisible();
  const chip = canvas.locator('.react-flow__node[data-id="snd"]').getByTestId('node-audio');
  await expect(chip.locator('.hlg-audio__time')).toHaveText('0.5 s');
  await expect(row(page, 'hit.wav').getByTestId('attachment-meta')).toContainText('0.5 s');
  await canvas.locator('.react-flow__node[data-id="snd"]').getByTestId('node-attachments').click();
  await expect(page.getByTestId('attachment-viewer')).toContainText('0.5 s');
});

test('a missing audio file: no play button on the canvas, a "missing" row that opens the viewer to replace it', async ({ page, hlg }) => {
  await hlg.api.put('/api/graph?name=board', {
    text: BOARD.replace('    action: Plays the loop\n', '    action: Plays the loop\n    attachments:\n      - file: assets/0123456789abcdef-gone.wav\n        name: loop\n        role: embed\n        mime: audio/wav\n'),
  });
  const canvas = await openBoard(page, hlg.url);
  const chip = canvas.locator('.react-flow__node[data-id="snd"]').getByTestId('node-audio');
  await expect(chip).toHaveAttribute('data-missing', 'true');
  await expect(chip).toHaveAccessibleName('loop is missing — open it to replace the file');
  await expect(chip).toContainText('missing');
  await chip.click();
  const viewer = page.getByTestId('attachment-viewer');
  await expect(viewer).toHaveAttribute('data-name', 'loop');
  await expect(viewer.getByRole('button', { name: 'Replace file…' })).toBeVisible();
  expect(await page.evaluate(() => window.__halugraph!.store.getState().assets)).not.toHaveProperty('assets/0123456789abcdef-gone.wav');
});

test('"Draw over it…" opens the pad on the picture; attaching adds a NEW sketch and keeps the picture (Inspector and node menu)', async ({ page, hlg }) => {
  await hlg.api.put('/api/graph?name=board', { text: BOARD });
  const canvas = await openBoard(page, hlg.url, { select: 'btn' });
  await section(page).getByTestId('attachment-input').setInputFiles([{ name: 'shot.png', mimeType: 'image/png', buffer: PNG }]);
  await expect(row(page, 'shot.png')).toBeVisible();
  const [picture] = await attachmentsOf(page, 'btn');

  await row(page, 'shot.png').getByRole('button', { name: 'More actions for shot.png' }).click();
  await page.getByRole('menuitem', { name: 'Draw over it…' }).click();
  const pad = page.getByRole('dialog', { name: 'Draw over picture' });
  await expect(pad).toBeVisible();
  await expect(pad).toContainText('You are drawing over “shot.png”');
  await expect(pad.getByRole('textbox', { name: 'Name' })).toHaveValue('shot sketch');
  const paper = page.getByTestId('sketch-canvas');
  const box = (await paper.boundingBox())!;
  await page.mouse.move(box.x + box.width * 0.2, box.y + box.height * 0.3);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.8, box.y + box.height * 0.7, { steps: 10 });
  await page.mouse.up();
  await pad.getByRole('button', { name: 'Attach sketch' }).click();
  await expect(pad).toHaveCount(0);
  await expect.poll(async () => (await attachmentsOf(page, 'btn')).map((a) => a.name)).toEqual(['shot.png', 'shot sketch']);
  const [kept, sketch] = await attachmentsOf(page, 'btn');
  expect(kept).toEqual(picture);
  expect(sketch).toMatchObject({ role: 'reference', mime: 'image/png', file: expect.stringMatching(/^assets\/[0-9a-f]{16}-shot-sketch\.sketch\.png$/) });

  // the canvas node menu offers it too (for the picture only, not for the sketch)
  const title = await centerOf(canvas.locator('.react-flow__node[data-id="btn"] .hlg-node__title'));
  await page.mouse.click(title.x, title.y, { button: 'right' });
  const menu = page.getByRole('menu', { name: 'Node btn' });
  await menu.getByRole('menuitem', { name: 'Draw over “shot.png”…' }).click();
  const again = page.getByRole('dialog', { name: 'Draw over picture' });
  await expect(again.getByRole('textbox', { name: 'Name' })).toHaveValue('shot sketch 2');
  await page.keyboard.press('Escape');
  await expect(again).toHaveCount(0);
});

test('a fresh upload never flashes as unused-asset in Problems before its attach lands (slow multi-file upload)', async ({ page, hlg }) => {
  await hlg.api.put('/api/graph?name=board', { text: BOARD });
  await openBoard(page, hlg.url, { select: 'snd' });
  // record every unused-asset the validation ever reports from now on
  await page.evaluate(() => {
    const seen: string[] = [];
    (window as unknown as { __unused: string[] }).__unused = seen;
    window.__halugraph!.store.subscribe((s) => {
      for (const d of s.validation) if (d.code === 'unused-asset' && !seen.includes(String(d.file))) seen.push(String(d.file));
    });
  });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 20, downloadThroughput: -1, uploadThroughput: 96 * 1024 });
  // the small picture is stored long before the big sound; they are attached together (one undo step)
  await section(page).getByTestId('attachment-input').setInputFiles([
    { name: 'cover.png', mimeType: 'image/png', buffer: PNG },
    { name: 'long.wav', mimeType: 'audio/wav', buffer: wav(90_000) },
  ]);
  await expect.poll(() => page.evaluate(() => Object.keys(window.__halugraph!.store.getState().assets ?? {}).some((f) => f.endsWith('-cover.png'))), { timeout: 15_000 }).toBe(true);
  await expect.poll(async () => (await attachmentsOf(page, 'snd')).map((a) => a.name), { timeout: 30_000 }).toEqual(['cover.png', 'long.wav']);
  await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  await page.waitForTimeout(300); // a (wrong) late validation would land in here
  expect(await page.evaluate(() => (window as unknown as { __unused: string[] }).__unused)).toEqual([]);
  await expect(page.locator('[data-tour="problems"] [role="treeitem"]').filter({ hasText: /is not attached to any node/ })).toHaveCount(0);
});

test('Clean up unused attachments… skips a file a broken graph file may still use (409) and removes the rest', async ({ page, hlg }) => {
  await hlg.api.put('/api/graph?name=board', { text: BOARD });
  await page.goto(hlg.url);
  await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true);
  const upload = (name: string, bytes: Buffer) =>
    page.evaluate(
      async ({ name, b64 }) => {
        const body = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
        const r = await fetch(`/api/assets?name=${encodeURIComponent(name)}`, { method: 'PUT', headers: { 'Content-Type': 'image/png' }, body });
        if (!r.ok) throw new Error(`upload failed: ${r.status}`);
        return ((await r.json()) as { file: string }).file;
      },
      { name, b64: bytes.toString('base64') },
    );
  const orphan = await upload('orphan.png', PNG);
  const maybe = await upload('maybe.png', Buffer.concat([PNG, Buffer.from([0])]));
  // a graph file with errors that mentions `maybe` (the server cannot tell whether it uses it)
  writeFileSync(join(hlg.root, 'graphs', 'broken.yml'), `description: the old cover was ${maybe}\nnodes: 5\n`);

  await page.locator('[data-tour="menubar"]').getByRole('button', { name: 'File' }).click();
  await page.getByRole('menuitem', { name: /Clean up unused attachments/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Clean up unused attachments' });
  await expect(dialog).toContainText('orphan.png');
  await expect(dialog).toContainText('maybe.png');
  await dialog.getByRole('button', { name: 'Remove 2 files' }).click();
  const toast = page.getByRole('status').or(page.getByRole('alert')).filter({ hasText: 'Kept 1 file that may still be used' });
  await expect(toast).toContainText('Removed 1 unused file');
  await expect(toast).toContainText('maybe.png');
  await expect(toast).toContainText('broken.yml');
  const listing = (await hlg.api.get('/api/assets')) as { assets: { file: string }[] };
  const left = listing.assets.map((a) => a.file);
  expect(left).toContain(maybe);
  expect(left).not.toContain(orphan);
});

test('opening the graph that is already open (Explorer Enter, quick open) keeps the keyboard on its canvas: Ctrl+Z works at once', async ({ page, hlg }) => {
  await hlg.api.put('/api/graph?name=board', { text: BOARD });
  await page.goto(hlg.url);
  await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true);
  await page.getByRole('tab', { name: 'Explorer', exact: true }).click();
  const tree = page.locator('[data-tour="explorer"]').getByRole('tree', { name: 'Graphs' });
  const boardRow = tree.locator('[data-path="board"][data-kind="leaf"]');
  await boardRow.click();
  await page.keyboard.press('Enter');
  const canvas = page.locator('[data-tour="graph:board"] [data-testid="graph-canvas"]');
  await expect(canvas).toBeFocused();
  // an edit to undo (setup), then back to the Explorer and Enter on the same, already active graph
  await page.evaluate(() => window.__halugraph!.store.getState().updateGraph('board', (g) => ({ ...g, description: 'changed' })));
  await boardRow.click();
  await expect(canvas).not.toBeFocused();
  await page.keyboard.press('Enter');
  await expect(canvas).toBeFocused();
  await page.keyboard.press('Control+z');
  await expect.poll(() => page.evaluate(() => window.__halugraph!.store.getState().graphs.board.doc.description)).toBe('Finish board');

  // quick open (Ctrl+P) on the graph that is already active: dockview re-renders its tab, focus fell to <body>
  await page.keyboard.press('Control+Shift+z');
  await expect.poll(() => page.evaluate(() => window.__halugraph!.store.getState().graphs.board.doc.description)).toBe('changed');
  await page.keyboard.press('Control+p');
  await page.keyboard.type('board');
  await page.keyboard.press('Enter');
  await expect(canvas).toBeFocused();
  await page.waitForTimeout(100); // the tab re-render happens after the picker closed
  await expect(canvas).toBeFocused();
  await page.keyboard.press('Control+z');
  await expect.poll(() => page.evaluate(() => window.__halugraph!.store.getState().graphs.board.doc.description)).toBe('Finish board');
});
