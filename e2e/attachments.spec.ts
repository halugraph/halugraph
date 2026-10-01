/**
 * Node attachments in the Inspector (spec §12 UI) against a real server: attach a file with the picker
 * (→ thumbnail served by the server, YAML + the committed asset after Save), paste a screenshot into the
 * Inspector, the role toggle and description (→ YAML), the viewer (open, next, Esc), and "Clean up unused
 * attachments…" from the File menu (→ file deleted, one commit).
 *
 * Nodes are selected through the debug handle so these tests do not depend on the graph canvas.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { parseGraphYaml } from '../src/shared';
import { expect, test } from './fixtures';

const BOARD = `description: Attachments board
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

/** A valid 2×2 PNG (red / green / blue / white). */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP4z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==',
  'base64',
);

/** A tiny valid WAV (8 kHz mono 16-bit, 800 samples of a square wave). */
function wav(): Buffer {
  const samples = 800;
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

const git = (root: string, args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });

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

/** Save (the button) and wait for the new commit (an earlier "Saved" toast may still be up). */
async function save(page: Page, root: string) {
  const before = git(root, ['rev-parse', 'HEAD']).trim();
  await page.locator('[data-tour="save-button"]').click();
  await expect.poll(() => git(root, ['rev-parse', 'HEAD']).trim()).not.toBe(before);
  await expect(page.getByText(/^Saved — commit [0-9a-f]{7}$/).first()).toBeVisible();
}

const graphOnDisk = (root: string, name: string) => {
  const parsed = parseGraphYaml(readFileSync(join(root, 'graphs', `${name}.yml`), 'utf8'));
  expect(parsed.diagnostics).toEqual([]);
  return parsed.value;
};


function section(page: Page): Locator {
  return page.locator('[data-tour="inspector"]').getByTestId('attachments-section');
}
function row(page: Page, name: string): Locator {
  return section(page).locator(`[data-testid="attachment-row"][data-name="${name}"]`);
}

/** The row's thumbnail image loaded from the server (not a broken image). */
async function expectThumbLoaded(r: Locator) {
  const img = r.getByTestId('attachment-thumb').locator('img');
  await expect(img).toHaveAttribute('src', /^\/api\/assets\/[0-9a-f]{16}-/);
  await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth)).toBe(2);
}

test('attach a file with the picker → thumbnail; save → YAML + the asset is committed', async ({ page, hlg }) => {
  await hlg.api.put('/api/graph?name=board', { text: BOARD });
  await openApp(page, hlg.url);
  await select(page, 'board', ['btn']);
  await expect(section(page).getByTestId('attachments-hint')).toHaveText(/show the agent what you mean/);

  await section(page).getByTestId('attachment-input').setInputFiles({ name: 'layout sketch.png', mimeType: 'image/png', buffer: PNG });
  const r = row(page, 'layout sketch.png');
  await expect(r).toBeVisible();
  await expectThumbLoaded(r);
  await expect(r.getByTestId('attachment-meta')).toHaveText(/^PNG · 2×2 · \d+ B$/);
  await expect(r).toHaveAttribute('data-role', 'reference');
  // an image cannot be embedded by a ui/button: the toggle explains why
  await expect(r.getByRole('button', { name: 'layout sketch.png: embed in the app' })).toBeDisabled();

  await save(page, hlg.root);
  const btn = graphOnDisk(hlg.root, 'board').nodes.find((n) => n.id === 'btn')!;
  expect(btn.attachments).toEqual([{ file: expect.stringMatching(/^assets\/[0-9a-f]{16}-layout-sketch\.png$/), name: 'layout sketch.png', role: 'reference', mime: 'image/png' }]);
  const file = btn.attachments![0].file;
  expect(readFileSync(join(hlg.root, file))).toEqual(PNG);
  expect(git(hlg.root, ['ls-files', 'assets']).trim().split('\n')).toContain(file);
  expect(git(hlg.root, ['status', '--porcelain', '--', 'assets', 'graphs']).trim()).toBe('');
});

test('paste a screenshot (Ctrl+V) into the Inspector → attached as screenshot.png', async ({ page, hlg }) => {
  await hlg.api.put('/api/graph?name=board', { text: BOARD });
  await openApp(page, hlg.url);
  await select(page, 'board', ['btn']);
  const label = page.locator('[data-tour="inspector"]').getByLabel('Label', { exact: true });
  await label.focus();
  await label.evaluate((el, b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const dt = new DataTransfer();
    dt.items.add(new File([bytes], 'image.png', { type: 'image/png' }));
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }, PNG.toString('base64'));
  const r = row(page, 'screenshot.png');
  await expect(r).toBeVisible();
  await expectThumbLoaded(r);
  // the text field got nothing
  await expect(label).toHaveValue('');
  // one undo step removes it again
  await page.keyboard.press('Control+z');
  await expect(r).toHaveCount(0);
});

test('role toggle and description → YAML; an audio file embeds on media/audio by default', async ({ page, hlg }) => {
  await hlg.api.put('/api/graph?name=board', { text: BOARD });
  await openApp(page, hlg.url);
  await select(page, 'board', ['snd']);
  await expect(section(page).getByTestId('attachments-hint')).toHaveText(/^The sound to play\. Embeds audio\//); // the accepted list is the node type's (templates)
  await section(page).getByTestId('attachment-input').setInputFiles([
    { name: 'loop.wav', mimeType: 'audio/wav', buffer: wav() },
    { name: 'mood.png', mimeType: 'image/png', buffer: PNG },
  ]);
  const loop = row(page, 'loop.wav');
  await expect(loop).toHaveAttribute('data-role', 'embed');
  await expect(loop).toHaveAttribute('data-kind', 'audio');
  await expect(row(page, 'mood.png')).toHaveAttribute('data-role', 'reference');

  await loop.getByRole('button', { name: 'loop.wav: reference for the agent' }).click();
  await expect(loop).toHaveAttribute('data-role', 'reference');
  await loop.getByRole('button', { name: 'loop.wav: embed in the app' }).click();
  await expect(loop).toHaveAttribute('data-role', 'embed');
  await loop.getByLabel('Description of loop.wav').fill('A warm, slow pad loop — this is the mood ✨');
  const name = loop.getByLabel('Attachment name loop.wav');
  await name.fill('pad');
  await name.press('Enter');
  await expect(row(page, 'pad')).toBeVisible();

  await save(page, hlg.root);
  const snd = graphOnDisk(hlg.root, 'board').nodes.find((n) => n.id === 'snd')!;
  expect(snd.attachments!.map((a) => [a.name, a.role, a.mime, a.description])).toEqual([
    ['pad', 'embed', expect.stringMatching(/^audio\/(wav|x-wav|wave)$/), 'A warm, slow pad loop — this is the mood ✨'],
    ['mood.png', 'reference', 'image/png', undefined],
  ]);
});

test('the viewer: open from the thumbnail, next with →, Esc closes and gives focus back', async ({ page, hlg }) => {
  await hlg.api.put('/api/graph?name=board', { text: BOARD });
  await openApp(page, hlg.url);
  await select(page, 'board', ['btn']);
  await section(page).getByTestId('attachment-input').setInputFiles([
    { name: 'a.png', mimeType: 'image/png', buffer: PNG },
    { name: 'notes.csv', mimeType: 'text/csv', buffer: Buffer.from('name,bpm\nkick,120\nsnare,90\n') },
  ]);
  const thumb = row(page, 'a.png').getByRole('button', { name: 'Open a.png' });
  await thumb.click();
  const viewer = page.getByTestId('attachment-viewer');
  await expect(viewer).toHaveAttribute('data-name', 'a.png');
  await expect.poll(() => viewer.getByTestId('image-stage').locator('img').evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(2);
  await page.keyboard.press('ArrowRight');
  await expect(viewer).toHaveAttribute('data-name', 'notes.csv');
  await expect(viewer.getByTestId('csv-table').getByRole('row')).toHaveCount(3);
  await expect(viewer.getByText('snare')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(viewer).toHaveCount(0);
  await expect(thumb).toBeFocused();
});

test('Clean up unused attachments… (File menu) removes files no node uses, in one commit', async ({ page, hlg }) => {
  await hlg.api.put('/api/graph?name=board', { text: BOARD });
  await openApp(page, hlg.url);
  await select(page, 'board', ['btn']);
  await section(page).getByTestId('attachment-input').setInputFiles([
    { name: 'keep.png', mimeType: 'image/png', buffer: PNG },
    { name: 'old.wav', mimeType: 'audio/wav', buffer: wav() },
  ]);
  await expect(row(page, 'old.wav')).toBeVisible();
  await save(page, hlg.root);
  const files = graphOnDisk(hlg.root, 'board').nodes.find((n) => n.id === 'btn')!.attachments!.map((a) => a.file);
  const oldFile = files[1];
  // remove the attachment (a reference: no confirmation), save → the file is unused now
  await row(page, 'old.wav').getByRole('button', { name: 'More actions for old.wav' }).click();
  await page.getByRole('menuitem', { name: 'Remove' }).click();
  await expect(row(page, 'old.wav')).toHaveCount(0);
  await save(page, hlg.root);
  const commits = Number(git(hlg.root, ['rev-list', '--count', 'HEAD']).trim());

  await page.locator('[data-tour="menubar"]').getByRole('button', { name: 'File' }).click();
  await page.getByRole('menuitem', { name: /Clean up unused attachments/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Clean up unused attachments' });
  await expect(dialog).toContainText(oldFile.replace(/^assets\//, ''));
  await expect(dialog).not.toContainText('keep.png');
  await dialog.getByRole('button', { name: 'Remove 1 file' }).click();
  await expect(page.getByText(/^Removed 1 unused file .* — commit [0-9a-f]{7}$/)).toBeVisible();
  expect(existsSync(join(hlg.root, oldFile))).toBe(false);
  expect(existsSync(join(hlg.root, files[0]))).toBe(true);
  expect(Number(git(hlg.root, ['rev-list', '--count', 'HEAD']).trim())).toBe(commits + 1);
  const tracked = git(hlg.root, ['ls-files', 'assets']).trim().split('\n');
  expect(tracked).toContain(files[0]);
  expect(tracked).not.toContain(oldFile);
});
