/**
 * *(terminal button, spec §7.1, §11.1 Hide)* The terminal shown and hidden by a button, with a real shell: the simple view's top bar, the
 * tab strip of the full editor, the phone form's top bar. The same session comes back with its text, nothing asks or ends, the
 * keyboard goes where the user can go on, and at 390, 768 and 1440 px nothing overlaps, dark and light.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { phoneAudit } from '../scripts/phone-audit.mjs';
import { expect, test, type HlgProject } from './fixtures';

const SLOW = { timeout: 45_000 };
const host = (page: Page) => page.locator('[data-terminal-id]');
const hide = (page: Page) => page.getByRole('button', { name: 'Hide terminal' });
const message = (page: Page) => page.getByRole('textbox', { name: 'Message to the agent' });
const command = (page: Page, id: string) => page.evaluate((c) => void window.__halugraph!.runCommand(c), id);
const typing = (page: Page) => page.evaluate(() => document.activeElement?.closest('[data-terminal-id]') != null);
const sessions = async (hlg: HlgProject) => ((await hlg.api.get('/api/state')).terminals as { id: string; running: boolean }[]).map((t) => [t.id, t.running]);

/** A shell that printed `text-42`, with the keyboard in it. */
async function shell(page: Page, text: string): Promise<void> {
  await command(page, 'terminal.new');
  await expect(host(page).filter({ visible: true })).toBeVisible(SLOW);
  // by touch the on-screen keyboard waits for a tap
  if (await page.evaluate(() => document.documentElement.hasAttribute('data-phone'))) {
    await expect(page.getByTestId('terminal-state')).toHaveText('Running', SLOW);
    await host(page).tap();
  }
  await expect.poll(() => typing(page), SLOW).toBe(true);
  await page.keyboard.type(`echo ${text}-$((40+2))\n`);
  await expect(host(page).filter({ visible: true })).toContainText(`${text}-42`, SLOW);
}

/** One compile, so that Preview has its button. */
async function build(hlg: HlgProject): Promise<void> {
  const { compile } = await hlg.api.post('/api/compile', {});
  const ev = await hlg.client(['wait', '--timeout', '10']);
  expect((await hlg.client(['compile', 'start', compile.id])).code).toBe(0);
  const dir = join(hlg.root, ev.json.paths.build);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'index.html'), '<!doctype html><title>app</title><h1>START</h1>');
  expect((await hlg.client(['compile', 'done', compile.id, '--summary', 'built'])).code).toBe(0);
}

async function open(page: Page, hlg: HlgProject): Promise<void> {
  await page.goto(hlg.url);
  await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true);
}

/** Every visible button of `bar` is inside the window and none lies over another. */
async function tidy(page: Page, bar: Locator, what: string): Promise<void> {
  const width = page.viewportSize()!.width;
  // the tabs that do not fit are under the list of tabs: only what is in sight counts
  const boxes = (await Promise.all((await bar.locator('button:not(.hlg-tab-close)').filter({ visible: true }).all()).map((b) => b.boundingBox()))).map((b) => b!).sort((a, b) => a.x - b.x);
  expect(boxes.length, what).toBeGreaterThan(0);
  boxes.forEach((b, i) => {
    expect(b.x + b.width, what).toBeLessThanOrEqual(width);
    if (i > 0) expect(b.x, what).toBeGreaterThanOrEqual(boxes[i - 1].x + boxes[i - 1].width - 0.5);
  });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), what).toBe(true);
}

async function pictures(page: Page, name: string): Promise<void> {
  for (const mode of ['dark', 'light'] as const) {
    await page.evaluate((m) => window.__halugraph!.ui.setState({ themeMode: m }), mode);
    await page.waitForTimeout(250);
    await page.screenshot({ path: test.info().outputPath(`${name}-${mode}.png`) });
  }
}

test.describe('simple view', () => {
  test.use({ startView: null, phoneLayout: 'never' });

  test('Terminal shows and hides the same running session; the keyboard stays usable', async ({ page, hlg }) => {
    await open(page, hlg);
    const button = page.getByTestId('part-terminal');
    await expect(page.getByTestId('simple-bar')).toBeVisible();
    await expect(button).toHaveCount(0);
    await shell(page, 'one');
    await expect(button).toHaveAttribute('aria-pressed', 'true');
    const before = await sessions(hlg);
    await button.click();
    await expect(host(page)).toHaveCount(0);
    await expect(button).toHaveAttribute('aria-pressed', 'false');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await message(page).click();
    await page.keyboard.type('half a ');
    await button.focus();
    await page.keyboard.press('Enter');
    await expect(host(page)).toContainText('one-42');
    await expect(button).toBeFocused();
    await expect(message(page)).toHaveValue('half a ');
    expect(await sessions(hlg)).toEqual(before);

    // its own button, while somebody types in the terminal
    await host(page).click();
    await expect.poll(() => typing(page)).toBe(true);
    await hide(page).click();
    await expect(host(page)).toHaveCount(0);
    await expect(message(page)).toBeFocused();
    await button.hover();
    await expect(page.getByRole('tooltip')).toHaveText('Show the terminal');
    // after a reload it is one click away
    await page.reload();
    await expect(button).toHaveAttribute('aria-pressed', 'false', SLOW);
    await button.click();
    await expect(host(page)).toContainText('one-42', SLOW);
    expect(await sessions(hlg)).toEqual(before);
  });

  for (const width of [390, 640, 768, 1440]) {
    test(`at ${width} px the bar has room for all its buttons`, async ({ page, hlg }) => {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      await open(page, hlg);
      await build(hlg);
      await shell(page, 'one');
      await expect(page.getByTestId('part-preview')).toBeVisible();
      await page.getByTestId('part-graph').click();
      // the longest words the bar can have
      const { compile } = await hlg.api.post('/api/compile', {});
      await hlg.client(['wait', '--timeout', '10']);
      expect((await hlg.client(['compile', 'start', compile.id])).code).toBe(0);
      const bar = page.getByTestId('simple-bar');
      await expect(bar).toContainText('Compiling…');
      await expect(bar.locator('[data-tour="save-button"]')).toBeVisible();
      await expect(page.locator('[data-tour="graph:main"]')).toBeVisible();
      await expect(host(page)).toBeVisible();
      await expect(hide(page)).toBeInViewport({ ratio: 1 });
      await tidy(page, bar, 'the bar');
      await tidy(page, page.locator('.dv-tabs-and-actions-container').filter({ has: hide(page) }), 'the strip');
      await pictures(page, `simple-${width}`);
      // with a graph beside it, the keyboard stays on the button both ways
      const button = page.getByTestId('part-terminal');
      for (const count of [0, 1, 0]) {
        await button.press('Enter');
        await expect(host(page)).toHaveCount(count);
        await page.waitForTimeout(100); // an editor would take it on the next frame
        await expect(button).toBeFocused();
      }
      await pictures(page, `simple-${width}-hidden`);
    });
  }
});

test.describe('full editor', () => {
  test.use({ phoneLayout: 'never' });

  test('Hide on the tab strip: the other tabs stay, the canvas gets the keyboard, Ctrl+` brings them back', async ({ page, hlg }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await open(page, hlg);
    await command(page, 'file.openMain');
    await expect(page.locator('[data-tour="graph:main"]')).toBeVisible();
    await expect(hide(page)).toHaveCount(0);
    await shell(page, 'one');
    await shell(page, 'two');
    const before = await sessions(hlg);
    await pictures(page, 'full-1440');
    await tidy(page, page.locator('.dv-tabs-and-actions-container').filter({ has: hide(page) }), 'the strip');
    await hide(page).hover();
    await expect(page.getByRole('tooltip')).toContainText('Hide the terminal. What runs in it goes on');
    await hide(page).click();
    await expect(host(page)).toHaveCount(0);
    await expect(hide(page)).toHaveCount(0);
    await expect(page.getByRole('tab', { name: 'Problems' })).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(await page.evaluate(() => document.activeElement?.closest('[data-panel]')?.getAttribute('data-panel'))).toBe('graph:main');
    await page.keyboard.press('Control+`');
    await expect(host(page)).toHaveCount(2);
    await expect(host(page).filter({ visible: true })).toContainText('two-42');
    await expect.poll(() => typing(page)).toBe(true);
    expect(await sessions(hlg)).toEqual(before);
  });

  test('a press on Hide while the user writes elsewhere leaves the keyboard there; a folded panel has no Hide', async ({ page, hlg }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await open(page, hlg);
    await shell(page, 'one');
    await message(page).click();
    await page.keyboard.type('half a ');
    await hide(page).click();
    await expect(host(page)).toHaveCount(0);
    await page.keyboard.type('word');
    await expect(message(page)).toHaveValue('half a word');
    await command(page, 'view.terminal');
    await expect(hide(page)).toBeVisible();
    await command(page, 'view.autoCollapseBottom');
    await message(page).click();
    await expect(page.getByTestId('workbench')).toHaveAttribute('data-bottom-panel', 'collapsed');
    await expect(hide(page)).toHaveCount(0);
  });

  test('at 768 px and with many tabs it is still whole', async ({ page, hlg }) => {
    await page.setViewportSize({ width: 768, height: 900 });
    await open(page, hlg);
    for (const name of ['one', 'two', 'three']) await shell(page, name);
    await expect(hide(page)).toBeInViewport({ ratio: 1 });
    await tidy(page, page.locator('.dv-tabs-and-actions-container').filter({ has: hide(page) }), 'the strip');
    await pictures(page, 'full-768');
  });
});

for (const [name, viewport] of [['phone', { width: 390, height: 844 }], ['phone-sideways', { width: 844, height: 390 }]] as const) {
  test.describe(name, () => {
    test.use({ viewport, hasTouch: true, isMobile: true });

    test('Hide in the top bar leads to the chat; More has the same session', async ({ page, hlg }) => {
      await open(page, hlg);
      await shell(page, 'one');
      const before = await sessions(hlg);
      const bar = page.getByTestId('phone-bar');
      await expect(bar.getByRole('button', { name: 'Hide terminal' })).toBeInViewport({ ratio: 1 });
      await tidy(page, bar, 'the bar');
      await expect.poll(() => page.evaluate(phoneAudit)).toEqual([]);
      await pictures(page, name);
      await hide(page).tap();
      await expect(message(page)).toBeVisible();
      await expect(host(page)).toHaveCount(0);
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await page.getByRole('navigation', { name: 'Screens' }).getByRole('button', { name: 'More' }).tap();
      await page.getByTestId('more-panel').getByRole('button', { name: 'Terminal', exact: true }).tap();
      await expect(host(page)).toContainText('one-42');
      expect(await sessions(hlg)).toEqual(before);
    });
  });
}
