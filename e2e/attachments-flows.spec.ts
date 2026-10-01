/**
 * Attachment flows beyond the happy path (spec §12), against a real server with the real mouse and
 * keyboard: the upload limit (the error names the limit and how to raise it; nothing is attached),
 * cancelling a slow upload, "Clean up unused attachments…" keeping what an unsaved graph uses, the
 * Problems panel's Open / Clean up actions for attachment problems (→ the viewer, which can replace a
 * missing file), keyboard reordering (focus stays on the row, Ctrl+Z undoes it), the PDF viewer's
 * "Open in new tab", and one sound at a time between the Inspector and the viewer.
 */
import type { Locator, Page } from '@playwright/test';
import { expect, startProject, test } from './fixtures';

const BOARD = `description: Flows board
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
    position: { x: 400, y: 120 }
    inputs: []
    outputs: []
`;

/** A valid 2×2 PNG. */
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP4z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==', 'base64');

/** A valid WAV (8 kHz mono 16-bit) of `samples` samples. */
function wav(samples = 8000): Buffer {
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

/** A minimal one-page PDF. */
const PDF = Buffer.from(
  '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n' +
    '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 200]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n',
);

async function openApp(page: Page, url: string) {
  await page.goto(url);
  await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true);
}

async function select(page: Page, graph: string, nodes: string[]) {
  await page.evaluate(
    ({ graph, nodes }) => {
      const hlg = window.__halugraph!;
      hlg.workbench.openGraph(graph);
      hlg.store.getState().setSelection({ graph, nodes, edges: [] });
    },
    { graph, nodes },
  );
}

const section = (page: Page): Locator => page.locator('[data-tour="inspector"]').getByTestId('attachments-section');
const row = (page: Page, name: string): Locator => section(page).locator(`[data-testid="attachment-row"][data-name="${name}"]`);
const attachmentsOf = (page: Page, node: string) =>
  page.evaluate((node) => window.__halugraph!.store.getState().graphs.board.doc.nodes.find((n) => n.id === node)?.attachments ?? [], node);

test('a file over the upload limit is refused with the limit and a hint; nothing is attached', async ({ page }) => {
  const hlg = await startProject({ uiDir: process.env.HALUGRAPH_E2E_UI_DIR!, extraArgs: ['--max-attachment-mb', '1'] });
  try {
    await hlg.api.put('/api/graph?name=board', { text: BOARD });
    const puts: string[] = [];
    page.on('request', (r) => {
      if (r.method() === 'PUT' && new URL(r.url()).pathname === '/api/assets') puts.push(r.url());
    });
    await openApp(page, hlg.url);
    await select(page, 'board', ['btn']);
    await section(page).getByTestId('attachment-input').setInputFiles([{ name: 'huge.bin', mimeType: 'application/octet-stream', buffer: Buffer.alloc(2 * 1024 * 1024, 7) }]);
    const toast = page.getByRole('alert').filter({ hasText: 'huge.bin' });
    await expect(toast).toContainText(/limit of 1(\.0)? MB/);
    await expect(toast).toContainText('--max-attachment-mb');
    expect(await attachmentsOf(page, 'btn')).toEqual([]);
    // when the server tells the UI its limit, the file is refused before a single byte is sent
    const known = await page.evaluate(() => window.__halugraph!.store.getState().server?.project.maxAttachmentBytes);
    if (known !== undefined) expect(puts).toEqual([]);
  } finally {
    await hlg.dispose();
  }
});

test('a slow upload shows progress and can be cancelled: nothing attached, no error', async ({ page, hlg }) => {
  await hlg.api.put('/api/graph?name=board', { text: BOARD });
  await openApp(page, hlg.url);
  await select(page, 'board', ['btn']);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 20, downloadThroughput: -1, uploadThroughput: 64 * 1024 });
  await section(page).getByTestId('attachment-input').setInputFiles([{ name: 'take.wav', mimeType: 'audio/wav', buffer: wav(400_000) }]);
  const uploading = section(page).getByTestId('attachment-uploading');
  await expect(uploading).toContainText('take.wav');
  await expect(page.getByTestId('upload-progress')).toContainText('Uploading “take.wav”');
  await uploading.getByRole('button', { name: 'Cancel uploading take.wav' }).click();
  await expect(uploading).toHaveCount(0);
  await expect(page.getByTestId('upload-progress')).toHaveCount(0);
  await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  expect(await attachmentsOf(page, 'btn')).toEqual([]);
  expect(await page.evaluate(() => window.__halugraph!.ui.getState().notifications.filter((n) => n.level === 'error').map((n) => n.message))).toEqual([]);
});

test('Clean up unused attachments… never deletes a file that only an unsaved graph uses', async ({ page, hlg }) => {
  await hlg.api.put('/api/graph?name=board', { text: BOARD });
  await openApp(page, hlg.url);
  await select(page, 'board', ['btn']);
  await section(page).getByTestId('attachment-input').setInputFiles([{ name: 'fresh.png', mimeType: 'image/png', buffer: PNG }]);
  await expect(row(page, 'fresh.png')).toBeVisible();
  const [att] = await attachmentsOf(page, 'btn');
  // not saved: on disk no graph references it
  await page.locator('[data-tour="menubar"]').getByRole('button', { name: 'File' }).click();
  await page.getByRole('menuitem', { name: /Clean up unused attachments/ }).click();
  await expect(page.getByText(/No unused attachments\. 1 file is only used by unsaved changes/)).toBeVisible();
  const listing = (await hlg.api.get('/api/assets')) as { assets: { file: string }[] };
  expect(listing.assets.map((a) => a.file)).toContain(att.file);
});

test('Problems: a missing attachment opens in the viewer, which replaces the file', async ({ page, hlg }) => {
  await hlg.api.put('/api/graph?name=board', {
    text: BOARD.replace(
      '    action: A big play button\n',
      '    action: A big play button\n    attachments:\n      - file: assets/0123456789abcdef-gone.png\n        name: layout\n        mime: image/png\n        description: Two knobs\n',
    ),
  });
  await openApp(page, hlg.url);
  const problems = page.locator('[data-tour="problems"]');
  const missing = problems.locator('[role="treeitem"]').filter({ hasText: /Attachment "layout" of node "btn"/ });
  await missing.hover();
  await missing.getByRole('button', { name: 'Open attachment layout' }).click();
  const viewer = page.getByTestId('attachment-viewer');
  await expect(viewer).toHaveAttribute('data-name', 'layout');
  await expect(viewer).toContainText('is missing from the project');
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), viewer.getByRole('button', { name: 'Replace file…' }).click()]);
  await chooser.setFiles([{ name: 'layout.png', mimeType: 'image/png', buffer: PNG }]);
  await expect.poll(async () => viewer.getByTestId('image-stage').locator('img').evaluate((el: HTMLImageElement) => el.naturalWidth).catch(() => 0)).toBe(2);
  expect((await attachmentsOf(page, 'btn'))[0]).toMatchObject({ name: 'layout', description: 'Two knobs', file: expect.stringMatching(/^assets\/[0-9a-f]{16}-layout\.png$/) });
  await page.keyboard.press('Escape');
  await expect(missing).toHaveCount(0);
});

test('Problems: unused-asset → Clean up… opens the cleanup dialog', async ({ page, hlg }) => {
  await hlg.api.put('/api/graph?name=board', { text: BOARD });
  await openApp(page, hlg.url);
  await page.evaluate(async (b64) => {
    const body = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const r = await fetch('/api/assets?name=orphan.png', { method: 'PUT', headers: { 'Content-Type': 'image/png' }, body });
    if (!r.ok) throw new Error(`upload failed: ${r.status}`);
  }, PNG.toString('base64'));
  const unused = page.locator('[data-tour="problems"] [role="treeitem"]').filter({ hasText: /orphan\.png is not attached to any node/ });
  await unused.hover();
  await unused.getByRole('button', { name: 'Clean up unused attachments…' }).click();
  const dialog = page.getByRole('dialog', { name: 'Clean up unused attachments' });
  await expect(dialog).toContainText('orphan.png');
  await dialog.getByRole('button', { name: 'Remove 1 file' }).click();
  await expect(page.getByText(/^Removed 1 unused file/)).toBeVisible();
  await expect(unused).toHaveCount(0);
});

test('keyboard reorder keeps the focus on the moved attachment; Ctrl+Z undoes it', async ({ page, hlg }) => {
  await hlg.api.put('/api/graph?name=board', { text: BOARD });
  await openApp(page, hlg.url);
  await select(page, 'board', ['btn']);
  await section(page).getByTestId('attachment-input').setInputFiles([
    { name: 'a.png', mimeType: 'image/png', buffer: PNG },
    { name: 'b.csv', mimeType: 'text/csv', buffer: Buffer.from('x,y\n1,2\n') },
  ]);
  const thumbB = row(page, 'b.csv').getByRole('button', { name: 'Open b.csv' });
  await thumbB.focus();
  await page.keyboard.press('Alt+ArrowUp');
  await expect.poll(async () => (await attachmentsOf(page, 'btn')).map((a) => a.name)).toEqual(['b.csv', 'a.png']);
  await expect(thumbB).toBeFocused();
  await page.keyboard.press('Control+z');
  await expect.poll(async () => (await attachmentsOf(page, 'btn')).map((a) => a.name)).toEqual(['a.png', 'b.csv']);
});

test('PDF viewer: “Open in new tab” and “Download” are right above the frame', async ({ page, hlg }) => {
  await hlg.api.put('/api/graph?name=board', { text: BOARD });
  await openApp(page, hlg.url);
  await select(page, 'board', ['btn']);
  await section(page).getByTestId('attachment-input').setInputFiles([{ name: 'spec.pdf', mimeType: 'application/pdf', buffer: PDF }]);
  await row(page, 'spec.pdf').getByRole('button', { name: 'Open spec.pdf' }).click();
  const bar = page.getByTestId('viewer-pdf-actions');
  await expect(bar).toBeVisible();
  // (headless Chromium has no PDF viewer — a new tab would download it — so check where the link goes)
  const openTab = bar.getByRole('link', { name: /Open in new tab/ });
  await expect(openTab).toHaveAttribute('target', '_blank');
  const href = (await openTab.getAttribute('href'))!;
  expect(href).toMatch(/^\/api\/assets\/[0-9a-f]{16}-spec\.pdf$/);
  const res = await page.request.get(new URL(href, hlg.url).toString());
  expect(res.headers()['content-type']).toMatch(/^application\/pdf/);
  await expect(bar.getByRole('link', { name: /Download/ })).toHaveAttribute('download', 'spec.pdf');
});

test('one sound at a time: the viewer player stops the Inspector’s inline audio', async ({ page, hlg }) => {
  await hlg.api.put('/api/graph?name=board', { text: BOARD });
  await openApp(page, hlg.url);
  await select(page, 'board', ['snd']);
  await section(page).getByTestId('attachment-input').setInputFiles([{ name: 'loop.wav', mimeType: 'audio/wav', buffer: wav(80_000) }]);
  const r = row(page, 'loop.wav');
  await r.getByRole('button', { name: 'Play loop.wav' }).click();
  await expect(r.getByRole('button', { name: 'Pause loop.wav' })).toBeVisible();
  await r.getByRole('button', { name: 'View loop.wav' }).click();
  const player = page.getByTestId('viewer-audio');
  await player.evaluate((el: HTMLAudioElement) => el.play());
  // (the Inspector is aria-hidden behind the viewer: match the label attribute, not the role)
  await expect(r.locator('[aria-label="Play loop.wav"]')).toBeAttached();
  expect(await page.evaluate(() => document.querySelector<HTMLAudioElement>('[data-testid="viewer-audio"]')!.paused)).toBe(false);
});
