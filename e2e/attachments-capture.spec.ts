/**
 * Capturing attachments in the browser (spec §12): "Record audio" (MediaRecorder → WebM/Opus, live level
 * meter) and "Take photo" (webcam → JPEG), with Chromium's fake media devices (a beep and a test
 * pattern) — the attachment lands on the node, plays inline / shows in the viewer, and is saved.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { parseGraphYaml } from '../src/shared';
import { expect, test } from './fixtures';
import { BROWSER_ARGS } from './project';

test.use({
  launchOptions: { args: [...BROWSER_ARGS, '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'] },
  permissions: ['microphone', 'camera'],
});

const BOARD = `description: Capture board
nodes:
  - id: snd
    type: media/audio
    action: Plays my voice memo
    position: { x: 80, y: 120 }
    inputs: []
    outputs: []
  - id: look
    type: ui/button
    action: Looks like the poster
    position: { x: 400, y: 120 }
    inputs: []
    outputs: []
`;

async function openApp(page: Page, url: string) {
  await page.goto(url);
  await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true);
}

async function select(page: Page, graph: string, node: string) {
  await page.evaluate(
    ({ graph, node }) => {
      const hlg = window.__halugraph!;
      hlg.workbench.openGraph(graph);
      hlg.store.getState().setSelection({ graph, nodes: [node], edges: [] });
    },
    { graph, node },
  );
}

function section(page: Page): Locator {
  return page.locator('[data-tour="inspector"]').getByTestId('attachments-section');
}

const nodeOnDisk = (root: string, graph: string, id: string) => parseGraphYaml(readFileSync(join(root, 'graphs', `${graph}.yml`), 'utf8')).value.nodes.find((n) => n.id === id)!;

test('Record audio: meter, stop, review, attach → an embedded WebM on media/audio that plays inline', async ({ page, hlg }) => {
  await hlg.api.put('/api/graph?name=board', { text: BOARD });
  await openApp(page, hlg.url);
  await select(page, 'board', 'snd');
  await section(page).getByRole('button', { name: 'Record audio…' }).click();
  const dialog = page.getByTestId('audio-recorder');
  await expect(dialog).toHaveAttribute('data-phase', 'recording');
  // the fake microphone beeps: the meter moves; the clock runs
  await expect.poll(async () => Number(await dialog.getByRole('meter', { name: 'Input level' }).getAttribute('aria-valuenow')), { timeout: 10_000 }).toBeGreaterThan(0);
  await expect(dialog.getByTestId('recording-time')).toHaveText(/^0:0[1-9] \/ 5:00$/, { timeout: 10_000 });
  await dialog.getByRole('button', { name: 'Stop' }).click();
  await expect(dialog).toHaveAttribute('data-phase', 'review');
  await expect.poll(() => dialog.getByTestId('take-preview').evaluate((el: HTMLAudioElement) => el.readyState)).toBeGreaterThan(0);
  await dialog.getByRole('textbox', { name: 'Name' }).fill('voice memo');
  await dialog.getByRole('textbox', { name: /What is it/ }).fill('Me humming the melody');
  await dialog.getByRole('button', { name: 'Attach' }).click();
  await expect(dialog).toHaveCount(0);

  const row = section(page).locator('[data-testid="attachment-row"][data-name="voice memo.webm"]');
  await expect(row).toHaveAttribute('data-kind', 'audio');
  await expect(row).toHaveAttribute('data-role', 'embed');
  await expect(row.getByLabel('Description of voice memo.webm')).toHaveValue('Me humming the melody');
  await row.getByRole('button', { name: 'Play voice memo.webm' }).click();
  await expect(row.getByRole('button', { name: 'Pause voice memo.webm' })).toBeVisible();
  await row.getByRole('button', { name: 'Pause voice memo.webm' }).click();

  await page.locator('[data-tour="save-button"]').click();
  await expect(page.getByText(/^Saved — commit [0-9a-f]{7}$/).first()).toBeVisible();
  await expect.poll(() => nodeOnDisk(hlg.root, 'board', 'snd').attachments?.length ?? 0).toBe(1);
  const att = nodeOnDisk(hlg.root, 'board', 'snd').attachments![0];
  expect(att).toMatchObject({ name: 'voice memo.webm', role: 'embed', mime: expect.stringMatching(/^(audio|video)\/webm/), description: 'Me humming the melody' });
  expect(att.file).toMatch(/^assets\/[0-9a-f]{16}-voice-memo\.webm$/);
  // a WebM (EBML) file
  expect(readFileSync(join(hlg.root, att.file)).subarray(0, 4)).toEqual(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
});

test('Take photo: live preview, shutter, review, attach → a JPEG reference shown in the viewer', async ({ page, hlg }) => {
  await hlg.api.put('/api/graph?name=board', { text: BOARD });
  await openApp(page, hlg.url);
  await select(page, 'board', 'look');
  await section(page).getByRole('button', { name: 'Take photo…' }).click();
  const dialog = page.getByTestId('photo-capture');
  await expect(dialog).toHaveAttribute('data-phase', 'live');
  await expect.poll(() => dialog.getByTestId('camera-preview').evaluate((el: HTMLVideoElement) => el.videoWidth)).toBeGreaterThan(0);
  await dialog.getByRole('button', { name: 'Take photo' }).click();
  await expect(dialog).toHaveAttribute('data-phase', 'review');
  await expect(dialog.getByTestId('photo-preview')).toBeVisible();
  // Retake → live again, then keep the second one
  await dialog.getByRole('button', { name: 'Retake' }).click();
  await expect(dialog).toHaveAttribute('data-phase', 'live');
  await expect.poll(() => dialog.getByTestId('camera-preview').evaluate((el: HTMLVideoElement) => el.videoWidth)).toBeGreaterThan(0);
  await dialog.getByRole('button', { name: 'Take photo' }).click();
  await dialog.getByRole('button', { name: 'Attach' }).click();
  await expect(dialog).toHaveCount(0);

  const row = section(page).locator('[data-testid="attachment-row"][data-name="photo.jpg"]');
  await expect(row).toHaveAttribute('data-kind', 'image');
  await expect(row).toHaveAttribute('data-role', 'reference');
  await expect(row.getByTestId('attachment-meta')).toHaveText(/^JPEG · \d+×\d+ · /);
  await row.getByRole('button', { name: 'Open photo.jpg' }).click();
  const viewer = page.getByTestId('attachment-viewer');
  await expect(viewer).toHaveAttribute('data-kind', 'image');
  await expect.poll(() => viewer.getByTestId('image-stage').locator('img').evaluate((el: HTMLImageElement) => el.naturalWidth)).toBeGreaterThan(0);
  await page.keyboard.press('Escape');
  await expect(viewer).toHaveCount(0);
});
