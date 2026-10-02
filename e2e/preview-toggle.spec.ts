/**
 * Preview on / off (spec §7.5, M7 addendum) with a real build: turning the Preview off removes its frame from
 * the DOM and the app's frame from the page (nothing of the app runs there any more); a build that succeeds
 * while off loads nothing; the choice survives a page reload (no frame is ever attached after it); turning on
 * loads the app again (the newest build) and the keyboard focus lands on the toggle; Run → Turn preview off / on
 * turns it off; Compiles → Preview on a build turns it on. In a short panel (1280×800, the default layout) a
 * running compile's banner stays in view under the placeholder, clear of its buttons.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { expect, test, type HlgProject } from './fixtures';

/** The toggle's name never changes; `aria-pressed` says whether the Preview is on. */
const TOGGLE = 'Run the app in the Preview';

/** Request a compile and let the fake agent start it. Returns its id and build folder. */
async function startCompile(hlg: HlgProject): Promise<{ id: string; build: string }> {
  const { compile } = await hlg.api.post('/api/compile', {});
  const ev = await hlg.client(['wait', '--timeout', '10']);
  expect(ev.json).toMatchObject({ type: 'compile', compileId: compile.id });
  expect((await hlg.client(['compile', 'start', compile.id])).code).toBe(0);
  return { id: compile.id, build: join(hlg.root, ev.json.paths.build) };
}

/** Run one full fake compile that writes `html` as the build. Returns the compile id. */
async function fakeCompile(hlg: HlgProject, html: string): Promise<string> {
  const { id, build } = await startCompile(hlg);
  mkdirSync(build, { recursive: true });
  writeFileSync(join(build, 'index.html'), html);
  const done = await hlg.client(['compile', 'done', id, '--summary', 'preview toggle test']);
  expect(done.code, done.stderr).toBe(0);
  return id;
}

const appFrame = (page: Page) => page.frameLocator('[data-tour="preview"] iframe[title="App preview"]');

/** The page's frames that show a build (the preview origin): the app running in the Preview. */
function appFrames(page: Page, hlg: HlgProject) {
  const origin = new URL(hlg.previewBaseUrl).origin;
  return page.frames().filter((f) => f !== page.mainFrame() && f.url().startsWith(origin));
}

async function showPanel(page: Page, id: string) {
  await page.evaluate((panel) => (window as unknown as { __halugraph: { workbench: { showPanel(id: string): void } } }).__halugraph.workbench.showPanel(panel), id);
}

test('off removes the app frame and survives a reload; on loads the newest build; Compiles → Preview turns it on', async ({ page, hlg }) => {
  await page.goto(hlg.url);
  const preview = page.locator('[data-tour="preview"]');
  const first = await fakeCompile(hlg, '<!doctype html><title>one</title><h1>Running app ✨</h1>');
  await expect(appFrame(page).locator('h1')).toHaveText('Running app ✨');
  expect(appFrames(page, hlg)).toHaveLength(1);

  // off: the iframe leaves the DOM, and the app's frame leaves the page
  const toggle = preview.getByRole('button', { name: TOGGLE, exact: true });
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await toggle.click();
  const off = preview.getByTestId('preview-off');
  await expect(off).toBeVisible();
  await expect(off).toContainText('Preview is off');
  await expect(off).toContainText(first);
  await expect(preview.locator('iframe')).toHaveCount(0);
  await expect.poll(() => appFrames(page, hlg).length).toBe(0);
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await expect(preview.getByRole('button', { name: 'Reload' })).toBeDisabled();

  // a build that succeeds while off loads nothing (and shows no "Updated" badge)
  const attached: string[] = [];
  page.on('frameattached', (f) => attached.push(f.url() || '(about:blank)'));
  const second = await fakeCompile(hlg, '<!doctype html><title>two</title><h1>Second build 🎛</h1>');
  await expect(off).toContainText(second);
  await expect(preview.getByTestId('preview-updated')).toHaveCount(0);
  expect(appFrames(page, hlg)).toHaveLength(0);
  expect(attached).toEqual([]);

  // the choice survives a page reload: the panel comes back off, and no frame is ever attached
  await page.reload();
  await expect(off).toBeVisible();
  await expect(toggle).toBeEnabled();
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await expect(preview.locator('iframe')).toHaveCount(0);
  expect(appFrames(page, hlg)).toHaveLength(0);
  expect(attached).toEqual([]);

  // on (the placeholder's button, from the keyboard): the app runs again — the newest build, which came in while
  // off — and the focus moves to the toolbar toggle (the focused button left the page with the placeholder)
  await off.getByRole('button', { name: 'Turn on' }).focus();
  await page.keyboard.press('Enter');
  await expect(appFrame(page).locator('h1')).toHaveText('Second build 🎛');
  expect(appFrames(page, hlg)).toHaveLength(1);
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await expect(toggle).toBeFocused();
  await expect(off).toHaveCount(0);

  // Run → Turn preview off / on: off again
  await page.locator('[data-tour="menubar"]').getByRole('button', { name: 'Run' }).click();
  await page.getByRole('menuitem', { name: /Turn preview off \/ on/ }).click();
  await expect(off).toBeVisible();
  await expect.poll(() => appFrames(page, hlg).length).toBe(0);

  // Compiles → Preview on a build: an explicit "show me this build" turns the Preview on
  await showPanel(page, 'compiles');
  await page.locator('[data-tour="compiles"]').getByTestId(`compile-row-${first}`).getByRole('button', { name: `Preview build ${first}` }).click();
  await expect(appFrame(page).locator('h1')).toHaveText('Running app ✨');
  await expect(off).toHaveCount(0);
  await expect(preview.getByTestId('preview-older-build')).toContainText(first);
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  expect(appFrames(page, hlg)).toHaveLength(1);

  // …and that is remembered too
  await page.reload();
  await expect(appFrame(page).locator('h1')).toHaveText('Second build 🎛'); // on is remembered, a pinned build is not
  await expect(off).toHaveCount(0);
});

test('a short panel (1280×800): while off, a running compile stays in view under the placeholder, clear of Turn on', async ({ page, hlg }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(hlg.url);
  const preview = page.locator('[data-tour="preview"]');
  await fakeCompile(hlg, '<!doctype html><title>one</title><h1>Running app ✨</h1>');
  await expect(appFrame(page).locator('h1')).toHaveText('Running app ✨');
  await preview.getByRole('button', { name: TOGGLE, exact: true }).click();
  const off = preview.getByTestId('preview-off');
  await expect(off).toBeVisible();

  const { id } = await startCompile(hlg);
  expect((await hlg.client(['compile', 'progress', id, 'Generating node modules (3/7)', '--progress', '0.42'])).code).toBe(0);
  const banner = preview.getByTestId('preview-building');
  await expect(banner).toContainText('Generating node modules (3/7)');
  await expect(banner).toBeVisible();
  // geometry, not just "visible": the banner ends inside the panel, and the placeholder's buttons end above it
  const box = async (l: Locator) => {
    const b = await l.boundingBox();
    expect(b).not.toBeNull();
    return b!;
  };
  const panel = await box(preview);
  const bannerBox = await box(banner);
  const turnOn = await box(off.getByRole('button', { name: 'Turn on' }));
  expect(panel.height).toBeLessThan(420); // really a short panel (the default layout at 1280×800)
  expect(bannerBox.y + bannerBox.height).toBeLessThanOrEqual(panel.y + panel.height + 0.5);
  expect(turnOn.y).toBeGreaterThanOrEqual(panel.y);
  expect(turnOn.y + turnOn.height).toBeLessThanOrEqual(bannerBox.y + 0.5);
  // the app does not run meanwhile
  expect(appFrames(page, hlg)).toHaveLength(0);
});
