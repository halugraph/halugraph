/**
 * Preview panel (spec §7.5): the empty state before anything is built, the latest build in the iframe
 * once a compile succeeds, automatic reload when the next build succeeds, the testing URL derived from
 * ProjectInfo.previewBaseUrl, and device presets.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type HlgProject } from './fixtures';

/** Run one full fake compile that writes `html` as the build. Returns the compile id. */
async function fakeCompile(hlg: HlgProject, html: string): Promise<string> {
  const { compile } = await hlg.api.post('/api/compile', {});
  const ev = await hlg.client(['wait', '--timeout', '10']);
  expect(ev.json).toMatchObject({ type: 'compile', compileId: compile.id });
  expect((await hlg.client(['compile', 'start', compile.id])).code).toBe(0);
  const build = join(hlg.root, ev.json.paths.build);
  mkdirSync(build, { recursive: true });
  writeFileSync(join(build, 'index.html'), html);
  const done = await hlg.client(['compile', 'done', compile.id, '--summary', 'preview test']);
  expect(done.code, done.stderr).toBe(0);
  return compile.id;
}

const frame = (page: import('@playwright/test').Page) => page.frameLocator('[data-tour="preview"] iframe[title="App preview"]');

test('empty state → first build appears → next build reloads automatically', async ({ page, hlg }) => {
  await page.goto(hlg.url);
  const preview = page.locator('[data-tour="preview"]');
  await expect(preview.getByText('Nothing to preview yet')).toBeVisible();
  // *(M5)* no agent: the agent launcher (start Claude Code / Codex / OpenCode here; Manual = the connect card)
  await expect(preview.getByTestId('agent-launcher')).toBeVisible();

  await fakeCompile(hlg, '<!doctype html><title>one</title><h1>Build one ✨</h1>');
  await expect(frame(page).locator('h1')).toHaveText('Build one ✨');

  const project = await hlg.api.get('/api/project');
  const latest = `${project.previewBaseUrl.replace(/\/*$/, '/')}latest/`;
  await expect(preview.getByRole('textbox', { name: 'Preview URL' })).toHaveValue(latest);
  await expect(preview.locator('iframe[title="App preview"]')).toHaveAttribute('allow', 'autoplay; microphone; camera; midi; fullscreen; clipboard-read; clipboard-write');
  expect(await preview.locator('iframe[title="App preview"]').getAttribute('sandbox')).toBeNull();

  const second = await fakeCompile(hlg, '<!doctype html><title>two</title><h1>Build two 🎛</h1>');
  await expect(frame(page).locator('h1')).toHaveText('Build two 🎛');
  await expect(preview.getByTestId('preview-updated')).toContainText(second);
});

test('build selector pins an older build; reload and device presets', async ({ page, hlg }) => {
  await page.goto(hlg.url);
  const preview = page.locator('[data-tour="preview"]');
  const first = await fakeCompile(hlg, '<!doctype html><h1>First</h1>');
  await fakeCompile(hlg, '<!doctype html><h1>Second</h1>');
  await expect(frame(page).locator('h1')).toHaveText('Second');

  await preview.getByRole('combobox', { name: 'Build' }).click();
  await page.locator(`[role="option"][data-value="${first}"]`).click(); // ids may share a prefix (X, X-2)
  await expect(frame(page).locator('h1')).toHaveText('First');
  await expect(preview.getByTestId('preview-older-build')).toContainText(first);

  await preview.getByRole('button', { name: 'Reload' }).click();
  await expect(frame(page).locator('h1')).toHaveText('First');

  await preview.getByRole('button', { name: /Device:/ }).click();
  await page.getByRole('menuitemradio', { name: /Phone/ }).click();
  await expect(preview.getByTestId('preview-device-label')).toContainText('390 × 844');
  const size = await preview.locator('iframe[title="App preview"]').evaluate((el) => ({ w: (el as HTMLIFrameElement).style.width, h: (el as HTMLIFrameElement).style.height }));
  expect(size).toEqual({ w: '390px', h: '844px' });
  await expect(frame(page).locator('h1')).toHaveText('First');

  await preview.getByTestId('preview-older-build').getByRole('button', { name: 'Show latest' }).click();
  await expect(frame(page).locator('h1')).toHaveText('Second');
});

test('switching device presets keeps the running app (no reload)', async ({ page, hlg }) => {
  await page.goto(hlg.url);
  const preview = page.locator('[data-tour="preview"]');
  await fakeCompile(hlg, '<!doctype html><h1 id="h">fresh</h1><button onclick="document.getElementById(\'h\').textContent=\'played with\'">poke</button>');
  await frame(page).getByRole('button', { name: 'poke' }).click();
  await expect(frame(page).locator('#h')).toHaveText('played with');
  for (const device of ['Phone', 'Desktop', 'Responsive']) {
    await preview.getByRole('button', { name: /Device:/ }).click();
    await page.getByRole('menuitemradio', { name: new RegExp(device) }).click();
    await expect(preview.getByRole('button', { name: `Device: ${device}` })).toBeVisible();
    await expect(frame(page).locator('#h')).toHaveText('played with'); // state kept: the frame was not reloaded
  }
});

test('the testing URL can be copied and opened in a new tab', async ({ page, hlg, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto(hlg.url);
  const preview = page.locator('[data-tour="preview"]');
  await fakeCompile(hlg, '<!doctype html><h1>Tab me</h1>');
  const latest = `${hlg.previewBaseUrl.replace(/\/*$/, '/')}latest/`;
  await expect(preview.getByRole('textbox', { name: 'Preview URL' })).toHaveValue(latest);

  await preview.getByRole('button', { name: 'Copy preview URL' }).click();
  await expect(preview.getByRole('button', { name: 'Copied preview URL' })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(latest);

  const popup = page.context().waitForEvent('page');
  await preview.getByRole('button', { name: 'Open in a new tab' }).click();
  const tab = await popup;
  await expect(tab.locator('h1')).toHaveText('Tab me');
  expect(tab.url()).toBe(latest);
});
