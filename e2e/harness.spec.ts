/**
 * The `hlg` fixture's browser wiring (fixtures.ts): pages start with the first-visit tutorial invitation
 * dismissed on the UI origin only, a stored tour survives reloads, and `tutorialInvitation: true` gives a
 * first-time visitor's context. The pure init script is unit-tested in src/server/e2e-project.test.ts.
 * And the browser plays media into a fake sound output, never through the machine's sound server.
 */
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TUTORIAL_STORAGE_KEY, expect, test } from './fixtures';

const invitation = (page: import('@playwright/test').Page) => page.getByRole('region', { name: 'New to halugraph?' });

test('by default no tutorial invitation shows, and the key is set on the UI origin only', async ({ page, hlg }) => {
  await page.goto(hlg.url);
  await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true);
  await expect(page.locator('[data-tour="statusbar"]')).toBeVisible();
  await expect(invitation(page)).toHaveCount(0);
  expect(await page.evaluate((k) => localStorage.getItem(k), TUTORIAL_STORAGE_KEY)).toBe('dismissed');

  // the preview origin's storage belongs to the builds: the fixture leaves it alone
  const preview = await page.context().newPage();
  await preview.goto(hlg.previewBaseUrl);
  expect(await preview.evaluate((k) => localStorage.getItem(k), TUTORIAL_STORAGE_KEY)).toBeNull();
});

test('stored tutorial progress is never overwritten by the init script on reload', async ({ page, hlg }) => {
  await page.goto(hlg.url);
  await page.evaluate((k) => localStorage.setItem(k, 'done'), TUTORIAL_STORAGE_KEY);
  await page.reload();
  await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true);
  expect(await page.evaluate((k) => localStorage.getItem(k), TUTORIAL_STORAGE_KEY)).toBe('done');
  // a second page of the same context runs the init script too, before the app reads the key
  const again = await page.context().newPage();
  await again.goto(hlg.url);
  await again.waitForFunction(() => window.__halugraph?.store.getState().ready === true);
  expect(await again.evaluate((k) => localStorage.getItem(k), TUTORIAL_STORAGE_KEY)).toBe('done');
});

test.describe('with tutorialInvitation: true', () => {
  test.use({ tutorialInvitation: true });

  test('a fresh context sees the first-visit invitation', async ({ page, hlg }) => {
    await page.goto(hlg.url);
    await expect(invitation(page)).toBeVisible();
    expect(await page.evaluate((k) => localStorage.getItem(k), TUTORIAL_STORAGE_KEY)).toBeNull();
  });
});

/** A 16-bit mono WAV of `seconds` of a quiet tone, as a data: URL. */
function toneWav(seconds: number): string {
  const rate = 8000;
  const n = rate * seconds;
  const b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0);
  b.writeUInt32LE(36 + n * 2, 4);
  b.write('WAVEfmt ', 8);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24);
  b.writeUInt32LE(rate * 2, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write('data', 36);
  b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin(i / 10) * 2000), 44 + i * 2);
  return `data:audio/wav;base64,${b.toString('base64')}`;
}

test('media plays at once even when the machine\'s sound server hangs (fake sound output: BROWSER_ARGS)', async ({ playwright, browserName, launchOptions }) => {
  test.skip(process.platform !== 'linux', 'a sound server Chromium connects to (PulseAudio, PULSE_SERVER) exists on Linux only; the flag itself is pinned for every platform by src/server/e2e-project.test.ts');
  // A sound server that accepts and never answers (WSLg's PulseAudio under load behaved like it): with
  // the real output, `playing` waits for Chromium's connect timeout (5 s), and an audio test fails.
  const sock = join(tmpdir(), `hlg-snd-${process.pid}-${test.info().workerIndex}.sock`);
  const held: Socket[] = [];
  let connections = 0;
  const server = createServer((c) => {
    connections++;
    held.push(c);
  });
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(sock, resolve));
  const browser = await playwright[browserName].launch({ ...launchOptions, env: { ...process.env, PULSE_SERVER: `unix:${sock}` } });
  try {
    const page = await browser.newPage();
    const startedAfterMs = await page.evaluate(async (src: string) => {
      const a = new Audio(src);
      const start = performance.now();
      const playing = new Promise<number>((resolve) => a.addEventListener('playing', () => resolve(performance.now() - start)));
      await a.play();
      return playing;
    }, toneWav(3));
    expect(startedAfterMs).toBeLessThan(2000); // with the real output: ≥ 5000
    expect(connections).toBe(0);
  } finally {
    await browser.close();
    held.forEach((c) => c.destroy());
    await new Promise((resolve) => server.close(resolve));
  }
});
