/**
 * Attachments on the graph canvas (spec §12 Canvas), against the real server (upload route, content-
 * addressed assets/, sniffed MIME types) and the real UI:
 * - an image dropped on a node → paperclip badge + thumbnail served from /api/assets, one undo step;
 * - an audio file dropped on empty canvas → a media/audio node holding it as an embed;
 * - a screenshot pasted with a real Ctrl+V and nothing selected → a comment sticky showing it;
 * - pasted with one node selected → attached to that node;
 * - inline audio play / pause (one at a time);
 * - the "Show attachment thumbnails" toggle persists across reloads.
 *
 * Playwright cannot start an OS drag, so drops are synthetic DragEvents carrying a DataTransfer with
 * real File objects (built in the page); everything else uses the real mouse and keyboard.
 */
import type { Locator, Page } from '@playwright/test';
import { expect, test, type HlgProject } from './fixtures';

const GRAPH = `description: attachments e2e
nodes:
  - id: knob
    type: ui/slider
    action: A big knob
    position: { x: 60, y: 60 }
    inputs:
      - name: min
        connection: ""
      - name: max
        connection: ""
      - name: value
        connection: ""
    outputs:
      - name: value
        connection: ""
      - name: element
        connection: ""
  - id: app
    type: output
    action: The app
    position: { x: 420, y: 60 }
    inputs:
      - name: content
        connection: ""
      - name: title
        connection: ""
      - name: style
        connection: ""
    outputs: []
`;

type Doc = { nodes: { id: string; type: string; attachments?: { file: string; name: string; role: string; mime?: string }[] }[] };

async function openGraph(page: Page, hlg: HlgProject, name = 'att'): Promise<Locator> {
  await hlg.api.put(`/api/graph?name=${encodeURIComponent(name)}`, { text: GRAPH });
  await page.goto(hlg.url);
  await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true);
  await page.evaluate((n) => window.__halugraph!.workbench.openGraph(n), name);
  const canvas = page.locator(`[data-tour="graph:${name}"] [data-testid="graph-canvas"]`);
  await expect(canvas.locator('.react-flow__node[data-id="knob"]')).toBeVisible();
  await page.waitForTimeout(150);
  return canvas;
}

function docOf(page: Page, name = 'att'): Promise<Doc> {
  return page.evaluate((n) => window.__halugraph!.store.getState().graphs[n]!.doc as unknown as Doc, name);
}

/**
 * Drop files on the element at a screen point (dragenter → dragover → drop, as a browser sends them).
 * `kind`: a PNG drawn in the page, or a short WAV.
 */
async function dropFiles(page: Page, at: { x: number; y: number }, files: { kind: 'png' | 'wav'; name: string }[]): Promise<void> {
  await page.evaluate(
    async ({ at, files }) => {
      const png = async () => {
        const c = document.createElement('canvas');
        c.width = 240;
        c.height = 160;
        const g = c.getContext('2d')!;
        g.fillStyle = '#fff';
        g.fillRect(0, 0, 240, 160);
        g.strokeStyle = '#e53935';
        g.lineWidth = 6;
        g.beginPath();
        g.arc(80, 80, 40, 0, Math.PI * 2);
        g.stroke();
        return new Promise<Blob>((r) => c.toBlob((b) => r(b!), 'image/png'));
      };
      const wav = () => {
        const rate = 8000;
        const n = rate / 2;
        const b = new DataView(new ArrayBuffer(44 + n));
        const w = (o: number, s: string) => [...s].forEach((ch, i) => b.setUint8(o + i, ch.charCodeAt(0)));
        w(0, 'RIFF');
        b.setUint32(4, 36 + n, true);
        w(8, 'WAVEfmt ');
        b.setUint32(16, 16, true);
        b.setUint16(20, 1, true);
        b.setUint16(22, 1, true);
        b.setUint32(24, rate, true);
        b.setUint32(28, rate, true);
        b.setUint16(32, 1, true);
        b.setUint16(34, 8, true);
        w(36, 'data');
        b.setUint32(40, n, true);
        for (let i = 0; i < n; i++) b.setUint8(44 + i, 128 + Math.round(50 * Math.sin((i / rate) * 2 * Math.PI * 440)));
        return new Blob([b.buffer], { type: 'audio/wav' });
      };
      const dt = new DataTransfer();
      for (const f of files) dt.items.add(new File([f.kind === 'png' ? await png() : wav()], f.name, { type: f.kind === 'png' ? 'image/png' : 'audio/wav' }));
      const el = document.elementFromPoint(at.x, at.y)!;
      for (const type of ['dragenter', 'dragover', 'drop']) {
        el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, composed: true, dataTransfer: dt, clientX: at.x, clientY: at.y }));
      }
    },
    { at, files },
  );
}

async function centerOf(l: Locator): Promise<{ x: number; y: number }> {
  const b = (await l.boundingBox())!;
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
}

/** A point over the empty pane, right of / below the seeded nodes. */
async function emptySpot(canvas: Locator): Promise<{ x: number; y: number }> {
  const b = (await canvas.boundingBox())!;
  return { x: b.x + b.width * 0.35, y: b.y + b.height * 0.72 };
}

test('an image dropped on a node attaches it: badge, thumbnail from /api/assets, one undo step', async ({ page, hlg }) => {
  const canvas = await openGraph(page, hlg);
  const knob = canvas.locator('.react-flow__node[data-id="knob"]');
  await dropFiles(page, await centerOf(knob.locator('.hlg-node__title')), [{ kind: 'png', name: 'layout sketch.png' }]);

  await expect(knob.getByTestId('node-attachments')).toHaveText('1');
  await expect(knob.getByTestId('node-attachments')).toHaveAccessibleName('1 attachment: layout sketch.png (reference)');
  const img = knob.getByTestId('node-thumbnail').locator('img');
  await expect(img).toBeVisible();
  await expect.poll(() => img.evaluate((i: HTMLImageElement) => i.complete && i.naturalWidth)).toBe(240);
  const att = (await docOf(page)).nodes.find((n) => n.id === 'knob')!.attachments!;
  expect(att).toHaveLength(1);
  expect(att[0]).toMatchObject({ name: 'layout sketch.png', role: 'reference', mime: 'image/png' });
  expect(att[0].file).toMatch(/^assets\/[0-9a-f]{16}-layout-sketch\.png$/);
  expect(await page.evaluate(() => window.__halugraph!.store.getState().selection.nodes)).toEqual(['knob']);

  // hover → the larger preview
  await img.hover();
  await expect(page.getByTestId('thumbnail-preview')).toBeVisible();

  // one gesture = one undo step
  await page.mouse.move(5, 5);
  await canvas.focus();
  await page.keyboard.press('Control+z');
  await expect(knob.getByTestId('node-attachments')).toHaveCount(0);
  await expect(knob.getByTestId('node-thumbnail')).toHaveCount(0);
});

test('an audio file dropped on empty canvas becomes a media/audio node holding it as an embed', async ({ page, hlg }) => {
  const canvas = await openGraph(page, hlg);
  await dropFiles(page, await emptySpot(canvas), [{ kind: 'wav', name: 'kick.wav' }]);

  await expect.poll(async () => (await docOf(page)).nodes.filter((n) => n.type === 'media/audio').length).toBe(1);
  const node = (await docOf(page)).nodes.find((n) => n.type === 'media/audio')!;
  expect(node.attachments).toEqual([expect.objectContaining({ name: 'kick.wav', role: 'embed', mime: expect.stringMatching(/^audio\/(wav|x-wav|wave)$/) })]);
  expect(await page.evaluate(() => window.__halugraph!.store.getState().selection.nodes)).toEqual([node.id]);
  const el = canvas.locator(`.react-flow__node[data-id="${node.id}"]`);
  await expect(el.getByTestId('node-audio')).toHaveAccessibleName('Play kick.wav');
});

test('several files dropped on the canvas: one node each, all selected, one undo step', async ({ page, hlg }) => {
  const canvas = await openGraph(page, hlg);
  await dropFiles(page, await emptySpot(canvas), [
    { kind: 'png', name: 'a.png' },
    { kind: 'wav', name: 'b.wav' },
  ]);
  await expect.poll(async () => (await docOf(page)).nodes.length).toBe(4);
  const types = (await docOf(page)).nodes.slice(2).map((n) => n.type);
  expect(types.sort()).toEqual(['media/audio', 'media/image']);
  expect(await page.evaluate(() => window.__halugraph!.store.getState().selection.nodes.length)).toBe(2);
  await canvas.focus();
  await page.keyboard.press('Control+z');
  await expect.poll(async () => (await docOf(page)).nodes.length).toBe(2);
});

/** Put a PNG screenshot on the system clipboard (real clipboard, real Ctrl+V afterwards). */
async function copyScreenshot(page: Page): Promise<void> {
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(page.url()).origin });
  await page.evaluate(async () => {
    const c = document.createElement('canvas');
    c.width = 320;
    c.height = 200;
    const g = c.getContext('2d')!;
    g.fillStyle = '#302b63';
    g.fillRect(0, 0, 320, 200);
    g.fillStyle = '#ff79c6';
    g.fillRect(20, 20, 120, 80);
    const blob = await new Promise<Blob>((r) => c.toBlob((b) => r(b!), 'image/png'));
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
  });
}

test('Ctrl+V of a screenshot with nothing selected makes a comment sticky showing it', async ({ page, hlg }) => {
  const canvas = await openGraph(page, hlg);
  await copyScreenshot(page);
  const spot = await emptySpot(canvas);
  await page.mouse.click(spot.x, spot.y); // focus the canvas, clear the selection
  await page.keyboard.press('Escape');
  await page.keyboard.press('Control+v');

  await expect.poll(async () => (await docOf(page)).nodes.filter((n) => n.type === 'comment').length).toBe(1);
  const note = (await docOf(page)).nodes.find((n) => n.type === 'comment')!;
  // named like the Inspector names a pasted screenshot (Chrome calls it "image.png")
  expect(note.attachments).toEqual([expect.objectContaining({ name: 'screenshot.png', role: 'reference', mime: 'image/png' })]);
  const img = canvas.locator(`.react-flow__node[data-id="${note.id}"]`).getByTestId('sticky-image').locator('img');
  await expect(img).toBeVisible();
  await expect.poll(() => img.evaluate((i: HTMLImageElement) => i.complete && i.naturalWidth)).toBe(320);
});

test('Ctrl+V of a screenshot with one node selected attaches it to that node', async ({ page, hlg }) => {
  const canvas = await openGraph(page, hlg);
  await copyScreenshot(page);
  await canvas.locator('.react-flow__node[data-id="app"] .hlg-node__title').click();
  await page.keyboard.press('Control+v');
  const app = canvas.locator('.react-flow__node[data-id="app"]');
  await expect(app.getByTestId('node-attachments')).toHaveText('1');
  await expect(app.getByTestId('node-thumbnail').locator('img')).toBeVisible();
  expect((await docOf(page)).nodes.length).toBe(2); // no new node
  expect((await docOf(page)).nodes.find((n) => n.id === 'app')!.attachments).toEqual([expect.objectContaining({ name: 'screenshot.png' })]);
});

test('Ctrl+V of a screenshot with several nodes selected: a hint, and nodes copied earlier are NOT pasted', async ({ page, hlg }) => {
  const canvas = await openGraph(page, hlg);
  await canvas.locator('.react-flow__node[data-id="knob"] .hlg-node__title').click();
  await page.keyboard.press('Control+c'); // nodes on the clipboard (and in the in-memory one) …
  await copyScreenshot(page); // … then a screenshot replaces them
  await page.keyboard.press('Control+a');
  await page.keyboard.press('Control+v');
  await expect(page.getByText(/Select one node to attach the pasted file/)).toBeVisible();
  expect((await docOf(page)).nodes.map((n) => n.id).sort()).toEqual(['app', 'knob']);
});

test('inline audio: play and pause with the mouse; starting another one stops the first', async ({ page, hlg }) => {
  const canvas = await openGraph(page, hlg);
  await dropFiles(page, await centerOf(canvas.locator('.react-flow__node[data-id="knob"] .hlg-node__title')), [
    { kind: 'wav', name: 'one.wav' },
    { kind: 'wav', name: 'two.wav' },
  ]);
  const rows = canvas.locator('.react-flow__node[data-id="knob"]').getByTestId('node-audio');
  await expect(rows).toHaveCount(2);
  await rows.nth(0).click();
  await expect(rows.nth(0)).toHaveAttribute('aria-pressed', 'true');
  await expect(rows.nth(0)).toHaveAccessibleName('Pause one.wav');
  await rows.nth(1).click();
  await expect(rows.nth(0)).toHaveAttribute('aria-pressed', 'false');
  await expect(rows.nth(1)).toHaveAttribute('aria-pressed', 'true');
  await rows.nth(1).click();
  await expect(rows.nth(1)).toHaveAttribute('aria-pressed', 'false');
  // no "could not be played" toast
  await expect(page.getByText(/could not be played/)).toHaveCount(0);

  // the keyboard: Enter / Space on a focused row press it (not "edit action" / quick add)
  await rows.nth(0).focus();
  await page.keyboard.press('Enter');
  await expect(rows.nth(0)).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press(' ');
  await expect(rows.nth(0)).toHaveAttribute('aria-pressed', 'false');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(rows.nth(0)).toBeFocused();
});

test('"Show attachment thumbnails" hides them and is remembered across reloads', async ({ page, hlg }) => {
  const canvas = await openGraph(page, hlg);
  const knob = canvas.locator('.react-flow__node[data-id="knob"]');
  await dropFiles(page, await centerOf(knob.locator('.hlg-node__title')), [{ kind: 'png', name: 'p.png' }]);
  await expect(knob.getByTestId('node-thumbnail')).toBeVisible();
  // save, so the attachment survives the reload
  await page.keyboard.press('Control+s');
  await expect(page.getByTestId('graph-dirty')).toHaveAttribute('data-dirty', 'false');

  const toggle = page.getByRole('toolbar', { name: 'Graph att' }).getByRole('button', { name: 'Show attachment thumbnails' });
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await expect(knob.getByTestId('node-thumbnail')).toHaveCount(0);
  await expect(knob.getByTestId('node-attachments')).toHaveText('1'); // the badge stays

  await page.reload();
  await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true);
  await page.evaluate(() => window.__halugraph!.workbench.openGraph('att'));
  const knob2 = page.locator('[data-tour="graph:att"] .react-flow__node[data-id="knob"]');
  await expect(knob2.getByTestId('node-attachments')).toHaveText('1');
  await expect(knob2.getByTestId('node-thumbnail')).toHaveCount(0);
  const toggle2 = page.getByRole('toolbar', { name: 'Graph att' }).getByRole('button', { name: 'Show attachment thumbnails' });
  await toggle2.click();
  await expect(knob2.getByTestId('node-thumbnail').locator('img')).toBeVisible();
});

test('the node menu opens an attachment in the viewer and offers the capture commands', async ({ page, hlg }) => {
  const canvas = await openGraph(page, hlg);
  const knob = canvas.locator('.react-flow__node[data-id="knob"]');
  await dropFiles(page, await centerOf(knob.locator('.hlg-node__title')), [{ kind: 'png', name: 'look.png' }]);
  await expect(knob.getByTestId('node-attachments')).toHaveText('1');
  const title = await centerOf(knob.locator('.hlg-node__title'));
  await page.mouse.click(title.x, title.y, { button: 'right' });
  const menu = page.getByRole('menu', { name: 'Node knob' });
  await expect(menu.getByRole('menuitem', { name: 'Attach file…' })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'Sketch…' })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'Record audio…' })).toBeVisible();
  await menu.getByRole('menuitem', { name: 'Open “look.png”' }).click();
  // the attachment viewer (lightbox) shows the image
  await expect(page.getByRole('dialog').locator('img').first()).toBeVisible();
});

test('node menu capture items act on THAT node, even when another one was selected', async ({ page, hlg }) => {
  const canvas = await openGraph(page, hlg);
  await canvas.locator('.react-flow__node[data-id="knob"] .hlg-node__title').click();
  const title = await centerOf(canvas.locator('.react-flow__node[data-id="app"] .hlg-node__title'));
  await page.mouse.click(title.x, title.y, { button: 'right' });
  await page.getByRole('menu', { name: 'Node app' }).getByRole('menuitem', { name: 'Record audio…' }).click();
  const rec = page.getByRole('dialog', { name: /Record audio/ });
  await expect(rec).toBeVisible();
  await expect(rec).toContainText('for app');
  await page.keyboard.press('Escape');
  await expect(rec).toHaveCount(0);

  await page.mouse.click(title.x, title.y, { button: 'right' });
  await page.getByRole('menu', { name: 'Node app' }).getByRole('menuitem', { name: 'Sketch…' }).click();
  await expect(page.locator('[data-keyscope="modal"] [role="dialog"]')).toBeVisible();
  expect(await page.evaluate(() => window.__halugraph!.store.getState().selection.nodes)).toEqual(['app']);
});
