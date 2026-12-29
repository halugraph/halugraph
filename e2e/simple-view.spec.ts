/**
 * *(chat first, spec §7.1)* The simple view: the conversation and the parts shown beside it, and the way between it and
 * the full editor. Real sizes, focus, a running app and a running terminal, which jsdom cannot show.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { expect, test, type HlgProject } from './fixtures';

const VIEW_KEY = 'halugraph.view.v1';
const APP = '<!doctype html><title>app</title><h1>START</h1><script>window.loadedAt = Math.random()</script>';

test.use({ startView: null, phoneLayout: 'never' }); // narrow windows here are the simple view's own; the phone form: phone.spec.ts

/** The project opens in the simple view, as if it had been chosen before. */
const startSimple = (page: Page, hlg: HlgProject, shown: string[] = []) =>
  page.addInitScript(
    ({ key, root, parts }) => {
      if (window.top === window && localStorage.getItem(key) === null) localStorage.setItem(key, JSON.stringify({ v: 1, projects: { [root]: { view: 'simple', shown: parts, at: 1 } } }));
    },
    { key: VIEW_KEY, root: hlg.root, parts: shown },
  );

/** One compile by the python client that writes `html` as the build. */
async function build(hlg: HlgProject, html = APP): Promise<void> {
  const { compile } = await hlg.api.post('/api/compile', {});
  const ev = await hlg.client(['wait', '--timeout', '10']);
  expect((await hlg.client(['compile', 'start', compile.id])).code).toBe(0);
  const dir = join(hlg.root, ev.json.paths.build);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'index.html'), html);
  expect((await hlg.client(['compile', 'done', compile.id, '--summary', 'built'])).code).toBe(0);
}

const box = async (page: Page, panel: string) => (await page.locator(`.hlg-panel[data-panel="${panel}"]`).boundingBox())!;
const app = (page: Page) => page.frameLocator('iframe[title="App preview"]').locator('h1');
const appId = (page: Page) => page.frames().at(-1)!.evaluate(() => (window as unknown as { loadedAt: number }).loadedAt);
const noSideScroll = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

test('the first build appears beside the conversation while the user types; the graph joins without restarting the app', async ({ page, hlg }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await startSimple(page, hlg);
  await page.goto(hlg.url);
  await expect(page.getByTestId('simple-bar')).toContainText(hlg.name);
  await expect(page.locator('[data-tour="menubar"], [data-tour="statusbar"]')).toHaveCount(0);
  const input = page.locator('[data-tour="agent"] textarea').first();
  await input.click();
  await input.pressSequentially('make it ');
  await build(hlg);
  await expect(app(page)).toHaveText('START');
  await expect(input).toBeFocused();
  await page.keyboard.type('blue');
  await expect(input).toHaveValue('make it blue');
  expect((await box(page, 'agent')).width).toBeCloseTo(461, -1);

  const loaded = await appId(page);
  await page.getByTestId('part-graph').click();
  await expect(page.locator('[data-tour="graph:main"]')).toBeVisible();
  await expect(page.locator('[data-tour="inspector"]')).toBeVisible();
  expect(await appId(page)).toBe(loaded);
  const [chat, graph, inspector, preview] = [await box(page, 'agent'), await box(page, 'graph:main'), await box(page, 'inspector'), await box(page, 'preview')];
  expect(chat.x).toBeLessThan(graph.x);
  expect(graph.x).toBeLessThan(inspector.x);
  expect(inspector.y).toBeLessThan(preview.y);
  expect(graph.width).toBeGreaterThan(550);
  await page.getByTestId('part-graph').click();
  await expect(page.locator('[data-tour="graph:main"]')).toHaveCount(0);
  expect(await appId(page)).toBe(loaded);
  await expect(input).toHaveValue('make it blue');
});

test.describe('from the full editor', () => {
  test.use({ startView: 'full' });

  test('the full editor comes back as it was left, and the view is remembered over a reload', async ({ page, hlg }) => {
    await page.goto(hlg.url);
    await page.getByRole('tab', { name: 'History' }).click();
    await page.getByRole('button', { name: 'View', exact: true }).click();
    await page.getByRole('menuitemcheckbox', { name: 'Simple view' }).click();
    await expect(page.getByTestId('simple-bar')).toBeVisible();
    const saved = await page.evaluate(() => localStorage.getItem('halugraph.layout.v1'));
    await page.reload();
    await expect(page.getByTestId('simple-bar')).toBeVisible();
    expect(await page.evaluate(() => localStorage.getItem('halugraph.layout.v1'))).toBe(saved);
    await page.getByTestId('view-full').click();
    await expect(page.locator('[data-tour="menubar"]')).toBeVisible();
    await expect(page.getByRole('tab', { name: 'History' })).toHaveAttribute('aria-selected', 'true');
  });

  test.describe('terminals', () => {
    test('a terminal keeps running without its tab and is back in the full editor', async ({ page, hlg }) => {
      await page.goto(hlg.url);
      await expect(page.locator('[data-tour="welcome"]')).toBeVisible();
      await page.keyboard.press('Control+Shift+`');
      const host = page.locator('[data-terminal-id]');
      await expect(host).toBeVisible();
      await expect.poll(async () => (await hlg.api.get('/api/state')).terminals.length).toBe(1);
      const id = (await hlg.api.get('/api/state')).terminals[0].id;
      await page.getByRole('button', { name: 'View', exact: true }).click();
      await page.getByRole('menuitemcheckbox', { name: 'Simple view' }).click();
      await expect(page.getByTestId('simple-bar')).toBeVisible();
      await expect(host).toHaveCount(0);
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await page.keyboard.press('Control+`');
      await expect(host).toBeVisible();
      const chat = await box(page, 'agent');
      const terminal = (await host.boundingBox())!;
      expect(terminal.y).toBeGreaterThan(chat.y + chat.height - 1);
      await page.getByTestId('view-full').click();
      await expect(host).toHaveAttribute('data-terminal-id', id);
      expect((await hlg.api.get('/api/state')).terminals).toHaveLength(1);
      await expect(page.getByRole('dialog')).toHaveCount(0);
    });
  });

  test('switching the view by keyboard: the way back has the focus, both ways', async ({ page, hlg }) => {
    await page.goto(hlg.url);
    await page.getByRole('button', { name: 'View', exact: true }).focus();
    await page.keyboard.press('Enter');
    await page.keyboard.type('Simple');
    const item = page.getByRole('menuitemcheckbox', { name: 'Simple view' });
    await item.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('view-full')).toBeFocused();
    await expect(page.getByTestId('view-announcer')).toHaveText('Simple view');
    await page.keyboard.press('Enter');
    await expect(page.getByRole('button', { name: 'View', exact: true })).toBeFocused();
    await expect(page.getByTestId('view-announcer')).toHaveText('Full editor');
  });
});

for (const width of [1024, 390]) {
  test(`at ${width} px one part at a time, and nothing scrolls sideways`, async ({ page, hlg }) => {
    await page.setViewportSize({ width, height: 844 });
    await startSimple(page, hlg);
    await page.goto(hlg.url);
    await build(hlg);
    await expect(app(page)).toHaveText('START');
    for (const part of ['graph', 'preview'] as const) {
      await page.getByTestId(`part-${part}`).click();
      if ((await page.getByTestId(`part-${part}`).getAttribute('aria-pressed')) === 'false') await page.getByTestId(`part-${part}`).click();
      const shown = await box(page, part === 'graph' ? 'graph:main' : 'preview');
      expect(shown.width).toBeGreaterThan(320);
      expect(shown.height).toBeGreaterThan(200);
      expect((await box(page, 'agent')).width).toBeGreaterThan(310);
      await expect(page.getByTestId(part === 'graph' ? 'part-preview' : 'part-graph')).toHaveAttribute('aria-pressed', 'false');
      expect(await noSideScroll(page)).toBe(true);
      const full = (await page.getByTestId('view-full').boundingBox())!;
      expect(full.x + full.width).toBeLessThanOrEqual(width);
    }
  });
}

test('at 1024 px a first build does not take the Inspector away while the user types in it', async ({ page, hlg }) => {
  await page.setViewportSize({ width: 1024, height: 844 });
  await startSimple(page, hlg);
  await page.goto(hlg.url);
  await expect(page.getByTestId('simple-bar')).toBeVisible();
  await page.evaluate(() => {
    const { workbench, store } = window.__halugraph!;
    workbench.openGraph('main');
    const { id } = store.getState().graphs.main.doc.nodes[0];
    store.getState().setSelection({ graph: 'main', nodes: [id], edges: [] });
  });
  const field = page.locator('[data-tour="inspector"]').getByRole('textbox', { name: 'Label' });
  await field.fill('hello ');
  await build(hlg);
  const button = page.getByRole('button', { name: 'Preview, new build' });
  await expect(button).toBeVisible();
  await page.keyboard.type('world');
  await expect(field).toHaveValue('hello world');
  await button.click();
  await expect(app(page)).toHaveText('START');
  await expect(page.getByRole('button', { name: 'Preview', exact: true })).toHaveAttribute('aria-pressed', 'true');
});

test('a lost connection is said in full at every width', async ({ page, hlg }) => {
  await startSimple(page, hlg, ['preview']);
  await page.goto(hlg.url);
  await build(hlg);
  await expect(app(page)).toHaveText('START');
  await page.evaluate(() => window.__halugraph!.store.setState({ wsConnected: false }));
  const note = page.getByText('Reconnecting…');
  for (const width of [1440, 1024, 1000, 768, 640, 500, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(note).toBeVisible();
    // no part of it is cut off by a box around it
    await expect(note, `${width} px`).toBeInViewport({ ratio: 1 });
    expect(await noSideScroll(page)).toBe(true);
    const full = (await page.getByTestId('view-full').boundingBox())!;
    expect(full.x + full.width).toBeLessThanOrEqual(width);
  }
});

test('a window that gets narrower keeps the terminal in use', async ({ page, hlg }) => {
  await page.setViewportSize({ width: 700, height: 844 });
  await startSimple(page, hlg, ['preview']);
  await page.goto(hlg.url);
  await build(hlg);
  await expect(app(page)).toHaveText('START');
  await page.keyboard.press('Control+Shift+`');
  const host = page.locator('[data-terminal-id]');
  await expect(host).toBeVisible();
  await expect.poll(() => page.evaluate(() => document.activeElement?.closest('[data-terminal-id]') !== null)).toBe(true);
  await page.keyboard.type('echo one-');
  await expect(host).toContainText('echo one-');
  for (const width of [600, 700]) {
    await host.evaluate((el) => el.setAttribute('data-before', ''));
    await page.setViewportSize({ width, height: 844 });
    await expect(page.locator('[data-terminal-id][data-before]')).toHaveCount(0); // the dock was built again
    await expect(host).toBeVisible();
    await expect(host).toContainText('echo one-');
    await expect.poll(() => page.evaluate(() => document.activeElement?.closest('[data-terminal-id]') != null)).toBe(true);
  }
  await page.keyboard.type('two');
  await expect(host).toContainText('echo one-two');
});

test('text of the Source view that is not YAML yet is still there after its graph was off the screen', async ({ page, hlg }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await startSimple(page, hlg);
  await page.goto(hlg.url);
  await build(hlg);
  await expect(app(page)).toHaveText('START');
  await page.getByTestId('part-preview').click();
  await page.getByTestId('part-graph').click();
  await page.getByTestId('part-preview').click(); // the newest part is the one that stays
  await expect(app(page)).toHaveText('START');
  await page.locator('[data-tour="graph:main"]').getByRole('button', { name: /source/i }).click();
  const source = page.getByTestId('graph-source').locator('.cm-content');
  await source.click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type('\nbad: *yaml');
  await page.setViewportSize({ width: 1090, height: 900 });
  await expect(page.locator('[data-tour="graph:main"]')).toHaveCount(0);
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(source).toContainText('bad: *yaml');
  await expect(page.getByRole('alert', { name: 'YAML problems' })).toBeVisible();
});

test('a conflict without the graph on screen: after Cancel the notification stays, and Reload takes the other version', async ({ page, hlg }) => {
  await startSimple(page, hlg);
  await page.goto(hlg.url);
  await expect(page.getByTestId('simple-bar')).toBeVisible();
  await page.evaluate(() => window.__halugraph!.store.getState().updateGraph('main', (g) => ({ ...g, description: 'mine' })));
  const main = join(hlg.root, 'graphs/main.yml');
  writeFileSync(main, readFileSync(main, 'utf8').replace(/^description:.*$/m, 'description: theirs'));
  await expect.poll(() => page.evaluate(() => window.__halugraph!.store.getState().graphs.main.conflict)).toBe(true);
  await page.keyboard.press('Control+s');
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
  await page.waitForTimeout(6500); // longer than an ordinary notification stays
  await page.getByRole('button', { name: 'Reload', exact: true }).click();
  await expect.poll(() => page.evaluate(() => window.__halugraph!.store.getState().graphs.main.doc.description)).toBe('theirs');
  await expect(page.getByText('External change')).toHaveCount(0);
});
