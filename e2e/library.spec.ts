/**
 * Library panel (spec §7.5) in the real app: search, add with double-click / Enter (into the open
 * graph), the Recent section, and dragging a node type (dataTransfer `application/x-halugraph-node-type`)
 * onto the graph canvas.
 */
import type { Page } from '@playwright/test';
import { expect, test, type HlgProject } from './fixtures';

async function openApp(page: Page, hlg: HlgProject) {
  await page.goto(hlg.url);
  await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true);
}

async function openGraphAndLibrary(page: Page, graph = 'main') {
  await page.evaluate((g) => window.__halugraph!.workbench.openGraph(g), graph);
  await expect(page.locator(`[data-tour="graph:${graph}"]`)).toBeVisible();
  await page.evaluate(() => window.__halugraph!.workbench.showPanel('library'));
  await expect(page.locator('[data-tour="library"]')).toBeVisible();
}

const library = (page: Page) => page.locator('[data-tour="library"]');
const searchBox = (page: Page) => library(page).getByRole('combobox', { name: 'Search node types' });
const nodeTypesIn = (page: Page, graph: string) =>
  page.evaluate((g) => window.__halugraph!.store.getState().graphs[g]?.doc.nodes.map((n) => n.type) ?? [], graph);

test('search + double-click adds a node to the open graph', async ({ page, hlg }) => {
  await openApp(page, hlg);
  await openGraphAndLibrary(page);
  await searchBox(page).fill('slider');
  const entry = library(page).locator('[data-type="ui/slider"]');
  await expect(entry).toBeVisible();
  await expect(library(page).getByText(/\d+ results?/)).toBeVisible();
  await entry.dblclick();
  await expect.poll(() => nodeTypesIn(page, 'main')).toContain('ui/slider');
  // the new node is selected
  await expect
    .poll(() => page.evaluate(() => window.__halugraph!.store.getState().selection))
    .toMatchObject({ graph: 'main', nodes: [expect.stringMatching(/^slider\d+$/)] });
});

test('Enter adds the best match; the type shows up under Recent', async ({ page, hlg }) => {
  await openApp(page, hlg);
  await openGraphAndLibrary(page);
  await searchBox(page).fill('button');
  await searchBox(page).press('Enter');
  await expect.poll(() => nodeTypesIn(page, 'main')).toContain('ui/button');
  await searchBox(page).press('Escape');
  await expect(searchBox(page)).toHaveValue('');
  await expect(library(page).getByRole('treeitem', { name: /^Recent, 1 node type$/ })).toBeVisible();
  await expect(library(page).locator('[data-item="e:recent:ui/button"]')).toBeVisible();
});

test('adding without an open graph opens the main graph first', async ({ page, hlg }) => {
  await openApp(page, hlg);
  await page.evaluate(() => window.__halugraph!.workbench.showPanel('library'));
  await searchBox(page).fill('knob');
  await library(page).locator('[data-type="ui/knob"]').dblclick();
  await expect(page.locator('[data-tour="graph:main"]')).toBeVisible();
  await expect.poll(() => nodeTypesIn(page, 'main')).toContain('ui/knob');
});

test('dragging an entry carries the node type (dataTransfer)', async ({ page, hlg }) => {
  await openApp(page, hlg);
  await page.evaluate(() => window.__halugraph!.workbench.showPanel('library'));
  await expect(library(page).locator('[data-type="audio/oscillator"]')).toBeVisible();
  const data = await page.evaluate(() => {
    const el = document.querySelector('[data-tour="library"] [data-type="audio/oscillator"]');
    if (!el) throw new Error('no entry');
    const dt = new DataTransfer();
    el.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
    el.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dt }));
    return { type: dt.getData('application/x-halugraph-node-type'), text: dt.getData('text/plain') };
  });
  expect(data).toEqual({ type: 'audio/oscillator', text: 'audio/oscillator' });
});

test('drag from the library onto the canvas creates the node', async ({ page, hlg }) => {
  await openApp(page, hlg);
  await openGraphAndLibrary(page);
  const before = (await nodeTypesIn(page, 'main')).length;
  const canvas = page.locator('[data-tour="graph:main"]');
  const box = await canvas.boundingBox();
  if (!box) throw new Error('no canvas');
  await library(page)
    .locator('[data-type="ui/label"]')
    .dragTo(canvas, { targetPosition: { x: Math.round(box.width * 0.7), y: Math.round(box.height * 0.75) } });
  await expect.poll(() => nodeTypesIn(page, 'main')).toHaveLength(before + 1);
  expect(await nodeTypesIn(page, 'main')).toContain('ui/label');
});

/**
 * Is the tree's active item really visible — inside the scroller and not under a sticky header?
 * (elementFromPoint at the item's center must hit the item itself.)
 */
function activeItemVisible(page: Page, treeSelector: string) {
  return page.evaluate((sel) => {
    const tree = document.querySelector(sel);
    const id = tree?.getAttribute('aria-activedescendant');
    const el = id ? document.getElementById(id) : null;
    if (!el) return 'no active item';
    let scroller: HTMLElement | null = el.parentElement;
    while (scroller && !(scroller.scrollHeight > scroller.clientHeight && getComputedStyle(scroller).overflowY !== 'visible')) scroller = scroller.parentElement;
    if (!scroller) return 'no scroller';
    const r = el.getBoundingClientRect();
    const s = scroller.getBoundingClientRect();
    if (r.top < s.top - 0.5 || r.bottom > s.bottom + 0.5) return `${id} is scrolled out of view`;
    const hit = document.elementFromPoint(r.left + Math.min(40, r.width / 2), r.top + r.height / 2);
    return hit && el.contains(hit) ? 'visible' : `${el.getAttribute('data-item')} is covered by ${hit?.closest('[data-item]')?.getAttribute('data-item') ?? hit?.tagName}`;
  }, treeSelector);
}

test('keyboard navigation keeps the active entry visible below the sticky category headers', async ({ page, hlg }) => {
  await page.setViewportSize({ width: 1280, height: 640 });
  await openApp(page, hlg);
  await page.evaluate(() => window.__halugraph!.workbench.showPanel('library'));
  const list = library(page).getByRole('tree', { name: 'Node library' });
  await list.focus();
  await page.keyboard.press('End');
  const sel = '[data-tour="library"] [role="tree"]';
  await expect.poll(() => activeItemVisible(page, sel)).toBe('visible');
  // Walk up through a few categories: every step must show the entry, never hide it under a header.
  for (let i = 0; i < 40; i++) {
    const before = await list.getAttribute('aria-activedescendant');
    await page.keyboard.press('ArrowUp');
    await expect(list).not.toHaveAttribute('aria-activedescendant', before ?? '');
    await expect.poll(() => activeItemVisible(page, sel), { message: `step ${i}` }).toBe('visible');
  }
});

test('keyboard: arrows from the search box, Left/Right collapse a category (remembered), typing in the list searches', async ({ page, hlg }) => {
  await openApp(page, hlg);
  await openGraphAndLibrary(page);
  const list = library(page).getByRole('tree', { name: 'Node library' });
  // From the search box: ↓ moves into the list, Enter adds the entry (the search box keeps focus).
  await searchBox(page).focus();
  await page.keyboard.press('ArrowDown'); // header "Core"
  await page.keyboard.press('ArrowDown'); // first Core entry
  const first = await library(page).locator('[data-item^="e:cat:core:"]').first().getAttribute('data-type');
  await expect(library(page).locator(`[data-item="e:cat:core:${first}"]`)).toHaveAttribute('aria-selected', 'true');
  await expect(searchBox(page)).toBeFocused();

  // In the list: Home → Core header, ← collapses it, → expands it again, ← collapses (kept after reload).
  await list.focus();
  await page.keyboard.press('Home');
  const core = library(page).locator('[data-item="h:cat:core"]');
  await expect(core).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('ArrowLeft');
  await expect(core).toHaveAttribute('aria-expanded', 'false');
  await page.keyboard.press('ArrowRight');
  await expect(core).toHaveAttribute('aria-expanded', 'true');
  await page.keyboard.press('ArrowLeft');
  await expect(library(page).locator('[data-item^="e:cat:core:"]')).toHaveCount(0);

  // Typing in the list jumps into the search box; Enter adds the best hit.
  await page.keyboard.type('gain');
  await expect(searchBox(page)).toBeFocused();
  await expect(searchBox(page)).toHaveValue('gain');
  await page.keyboard.press('Enter');
  await expect.poll(() => nodeTypesIn(page, 'main')).toContain('audio/gain');

  await page.reload();
  await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true);
  await page.evaluate(() => window.__halugraph!.workbench.showPanel('library'));
  await expect(library(page).locator('[data-item="h:cat:core"]')).toHaveAttribute('aria-expanded', 'false');
  await expect(library(page).locator('[data-item="e:recent:audio/gain"]')).toBeVisible();
});

test('right-click an entry: Open definition opens the node type editor, Add adds it', async ({ page, hlg }) => {
  await openApp(page, hlg);
  await openGraphAndLibrary(page);
  await searchBox(page).fill('toggle');
  const entry = library(page).locator('[data-type="ui/toggle"]');
  await entry.click({ button: 'right' });
  const menu = page.getByRole('menu', { name: 'Actions for ui/toggle' });
  await expect(menu.getByRole('menuitem')).toHaveText(['Add to “main”Enter', 'Open definition', 'Copy name']);
  await menu.getByRole('menuitem', { name: 'Open definition' }).click();
  await expect(page.locator('[data-tour="node:ui/toggle"]')).toBeVisible();

  // Keyboard: Shift+F10 in the search box opens the menu of the selected hit.
  await searchBox(page).focus();
  await page.keyboard.press('Shift+F10');
  await page.getByRole('menu', { name: 'Actions for ui/toggle' }).getByRole('menuitem', { name: /^Add to “main”/ }).click();
  await expect.poll(() => nodeTypesIn(page, 'main')).toContain('ui/toggle');
});
