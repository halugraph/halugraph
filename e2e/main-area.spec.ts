/**
 * The main area (spec §7.1) never collapses, like VS Code's editor area: closing its last tab — or dragging the
 * last tab elsewhere — keeps the area where it was, at its size, and shows the placeholder (the faint mark and
 * commands with their keys from the command registry; `main-area-placeholder`) without a tab strip: it fills the
 * whole area, and a tab arriving brings the strip back with its content exactly where it was. The side columns and
 * the bottom panel stay put. The placeholder's commands are buttons (mouse and keyboard); opening a graph or the
 * Welcome page fills the same area again, so does a graph dragged from the Explorer onto it, a tab dragged back onto
 * it lands there, a click in it makes it where the next editor opens, and a reload with no tabs restores it.
 * Shift+press (dockview's gesture to float a whole group) never floats the area away.
 */
import type { Locator, Page } from '@playwright/test';
import { expect, test } from './fixtures';

/**
 * Every page error and console error of the test's pages: each main-area test fails on any (a dockview call that throws
 * inside a wrapper would otherwise go unseen — the page just does nothing).
 */
const pageErrors: string[] = [];
test.beforeEach(({ context }) => {
  pageErrors.length = 0;
  const watch = (p: Page) => {
    p.on('pageerror', (e) => pageErrors.push(`pageerror: ${e.message}`));
    p.on('console', (m) => {
      if (m.type() === 'error') pageErrors.push(`console: ${m.text()}`);
    });
  };
  context.pages().forEach(watch);
  context.on('page', watch);
});
test.afterEach(() => {
  expect(pageErrors, pageErrors.join('\n')).toEqual([]);
});

async function ready(page: Page, url: string) {
  await page.goto(url);
  await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true);
}

type Box = { x: number; y: number; width: number; height: number };

async function boxOf(l: Locator): Promise<Box> {
  const b = await l.boundingBox();
  if (!b) throw new Error('no bounding box');
  return { x: Math.round(b.x), y: Math.round(b.y), width: Math.round(b.width), height: Math.round(b.height) };
}

/** Two boxes the same within a pixel (rounding of fractional splitter positions). */
function expectSameBox(actual: Box, expected: Box) {
  for (const k of ['x', 'y', 'width', 'height'] as const) expect(Math.abs(actual[k] - expected[k]), `${k}: ${actual[k]} vs ${expected[k]}`).toBeLessThanOrEqual(1);
}

const panel = (page: Page, id: string) => page.locator(`[data-panel="${id}"]`);
const placeholder = (page: Page) => page.getByTestId('main-area-placeholder');

/** The group (tab strip + content) whose tabs include `tab`. */
const groupWith = (page: Page, tab: string) => page.locator('.dv-groupview').filter({ has: page.getByRole('tab', { name: tab, exact: true }) });
/** The empty main area's group (it holds the placeholder). */
const emptyGroup = (page: Page) => page.locator('.dv-groupview').filter({ has: placeholder(page) });
/** dockview's floating groups. */
const floating = (page: Page) => page.locator('.dv-resize-container');

/** The empty main area: the placeholder fills its whole group — no tab strip (VS Code) — and the group is `group`. */
async function expectEmptyArea(page: Page, group: Box) {
  await expect(placeholder(page)).toBeVisible();
  await expect(emptyGroup(page).locator('.dv-tabs-and-actions-container')).toBeHidden();
  expectSameBox(await boxOf(emptyGroup(page)), group);
  expectSameBox(await boxOf(placeholder(page)), group);
}

/** The side columns and the bottom panel (their groups, whichever tab shows): they must not move when the main area empties. */
async function sideBoxes(page: Page): Promise<Box[]> {
  return Promise.all(['Agent', 'Inspector', 'Problems'].map((tab) => boxOf(groupWith(page, tab))));
}

test('closing every main-area tab keeps the area in place with the placeholder; it opens things there again and survives a reload', async ({ page, hlg }) => {
  await ready(page, hlg.url);
  await panel(page, 'welcome').getByRole('button', { name: /^Open main graph/ }).click();
  await expect(page.locator('[data-tour="graph:main"]')).toBeVisible();
  const group = await boxOf(groupWith(page, 'main'));
  const area = await boxOf(panel(page, 'graph:main')); // the content, below the tab strip
  const sides = await sideBoxes(page);

  // close every tab of the main area with the mouse
  await page.getByRole('button', { name: 'Close main', exact: true }).click();
  await page.getByRole('button', { name: 'Close Welcome', exact: true }).click();
  await expect(panel(page, 'welcome')).toHaveCount(0);

  await expectEmptyArea(page, group);
  const after = await sideBoxes(page);
  for (let i = 0; i < sides.length; i++) expectSameBox(after[i], sides[i]);

  // the commands with their real key bindings (command registry)
  const actions = placeholder(page).getByRole('button');
  await expect(placeholder(page).getByRole('button', { name: /^Show all commands/ })).toContainText('Ctrl+Shift+P');
  await expect(placeholder(page).getByRole('button', { name: /^Go to graph or node type/ })).toContainText('Ctrl+P');
  await expect(placeholder(page).getByRole('button', { name: /^New graph/ })).toContainText('Ctrl+N');
  await expect(placeholder(page).getByRole('button', { name: /^Compile/ })).toContainText('F5');
  await expect(placeholder(page).getByRole('button', { name: /^Toggle terminal/ })).toContainText('Ctrl+`');
  expect(await actions.count()).toBeGreaterThanOrEqual(5);

  // keyboard: Tab reaches the commands, Enter runs one (quick open), Escape closes it again
  await placeholder(page).click({ position: { x: 5, y: 5 } });
  await page.keyboard.press('Tab');
  await expect(actions.first()).toBeFocused();
  const go = placeholder(page).getByRole('button', { name: /^Go to graph or node type/ });
  await go.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByPlaceholder('Go to graph or node type… (type > for commands)')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByPlaceholder('Go to graph or node type… (type > for commands)')).toHaveCount(0);

  // Open main graph: it fills the same area — the tab strip back, the content exactly where it was
  await placeholder(page).getByRole('button', { name: /^Open main graph/ }).click();
  await expect(page.locator('[data-tour="graph:main"]')).toBeVisible();
  await expect(placeholder(page)).toHaveCount(0);
  expectSameBox(await boxOf(groupWith(page, 'main')), group);
  expectSameBox(await boxOf(panel(page, 'graph:main')), area);

  // closed again, then a reload with no tabs: the area is still there
  await page.getByRole('button', { name: 'Close main', exact: true }).click();
  await expect(placeholder(page)).toBeVisible();
  await page.reload();
  await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true);
  await expectEmptyArea(page, group);
  const reloaded = await sideBoxes(page);
  for (let i = 0; i < sides.length; i++) expectSameBox(reloaded[i], sides[i]);

  // a graph dragged from the Explorer onto it opens there
  await page.getByRole('tab', { name: 'Explorer', exact: true }).click();
  const graphs = page.locator('[data-tour="explorer"] [data-section="graph"]');
  await graphs.locator('[data-path="main"][data-kind="leaf"]').dragTo(placeholder(page));
  await expect(page.locator('[data-tour="graph:main"]')).toBeVisible();
  expectSameBox(await boxOf(panel(page, 'graph:main')), area);
  await page.getByRole('button', { name: 'Close main', exact: true }).click();

  // the Welcome page (View) also opens in it
  await placeholder(page).getByRole('button', { name: /^Welcome page/ }).click();
  await expect(panel(page, 'welcome')).toBeVisible();
  expectSameBox(await boxOf(panel(page, 'welcome')), area);
});

test('dragging the last tab out keeps the area with the placeholder; a tab dragged back lands in it', async ({ page, hlg }) => {
  await ready(page, hlg.url);
  const group = await boxOf(groupWith(page, 'Welcome'));
  const area = await boxOf(panel(page, 'welcome'));
  const sides = await sideBoxes(page);

  // into the bottom group (dropped on its Problems tab)
  await page.getByRole('tab', { name: 'Welcome' }).dragTo(page.getByRole('tab', { name: 'Problems' }));
  await expectEmptyArea(page, group);
  const welcome = await boxOf(panel(page, 'welcome'));
  expect(welcome.y).toBeGreaterThan(area.y + area.height - 2);
  const after = await sideBoxes(page);
  for (let i = 0; i < sides.length; i++) expectSameBox(after[i], sides[i]);

  // back onto the placeholder: it fills the area again
  await page.getByRole('tab', { name: 'Welcome' }).dragTo(placeholder(page));
  await expect(placeholder(page)).toHaveCount(0);
  expectSameBox(await boxOf(panel(page, 'welcome')), area);
  const back = await sideBoxes(page);
  for (let i = 0; i < sides.length; i++) expectSameBox(back[i], sides[i]);

  // onto the right edge of the conversation (a new group beside it): the area stays where it was
  const agent = await boxOf(panel(page, 'agent'));
  await page.getByRole('tab', { name: 'Welcome' }).dragTo(panel(page, 'agent'), { targetPosition: { x: agent.width - 8, y: Math.round(agent.height / 2) } });
  // the new group takes half of the conversation's column (dockview's split of the drop target), nothing of the main area
  await expectEmptyArea(page, group);
  const beside = await boxOf(panel(page, 'welcome'));
  expect(beside.x + beside.width).toBeLessThanOrEqual(area.x + 1);

  const quickOpenMain = async () => {
    await page.keyboard.press('Control+p');
    await page.keyboard.type('main');
    await page.keyboard.press('Enter');
    await expect(page.locator('[data-tour="graph:main"]')).toBeVisible();
  };
  // the Welcome page beside it focused: Quick Open opens next to it (the last focused editor) …
  await page.getByRole('tab', { name: 'Agent', exact: true }).click();
  await panel(page, 'welcome').click({ position: { x: 5, y: 5 } });
  await quickOpenMain();
  await expect(groupWith(page, 'main').getByRole('tab', { name: 'Welcome', exact: true })).toBeVisible();
  await expectEmptyArea(page, group);
  await page.getByRole('button', { name: 'Close main', exact: true }).click();
  // … but after a click in the empty area (not on a command) it opens there
  await placeholder(page).click({ position: { x: 5, y: 5 } });
  await quickOpenMain();
  expectSameBox(await boxOf(panel(page, 'graph:main')), area);
  await expect(panel(page, 'welcome')).toBeVisible(); // still beside the conversation
});

test('Shift+press never floats the main area away: its tabs float without it; an empty one stays, also after a reload', async ({ page, hlg }) => {
  await ready(page, hlg.url);
  const group = await boxOf(groupWith(page, 'Welcome'));
  const sides = await sideBoxes(page);

  // with a tab: Shift+press on the empty part of its tab strip (dockview's gesture to float a whole group)
  const strip = await boxOf(groupWith(page, 'Welcome').locator('.dv-void-container'));
  await page.keyboard.down('Shift');
  await page.mouse.move(strip.x + strip.width / 2, strip.y + strip.height / 2);
  await page.mouse.down();
  await page.mouse.move(strip.x + strip.width / 2 + 120, strip.y + strip.height / 2 + 160, { steps: 8 });
  await page.mouse.up();
  await page.keyboard.up('Shift');
  await expect(floating(page)).toHaveCount(1);
  await expect(floating(page).getByRole('tab', { name: 'Welcome', exact: true })).toBeVisible();
  await expectEmptyArea(page, group);
  const after = await sideBoxes(page);
  for (let i = 0; i < sides.length; i++) expectSameBox(after[i], sides[i]);
  await page.getByRole('button', { name: 'Close Welcome', exact: true }).click();
  await expect(floating(page)).toHaveCount(0);

  // empty: Shift+press and Shift+drag where its strip was, and dockview's gesture itself on its (hidden) strip
  for (const drag of [0, 160]) {
    await page.keyboard.down('Shift');
    await page.mouse.move(group.x + group.width / 2, group.y + 10);
    await page.mouse.down();
    await page.mouse.move(group.x + group.width / 2 + drag, group.y + 10 + drag, { steps: 8 });
    await page.mouse.up();
    await page.keyboard.up('Shift');
  }
  await emptyGroup(page).locator('.dv-void-container').dispatchEvent('pointerdown', { shiftKey: true, button: 0, isPrimary: true });
  await page.mouse.up();
  await expect(floating(page)).toHaveCount(0);
  await expectEmptyArea(page, group);
  await expect(placeholder(page)).toHaveCount(1);

  await page.reload();
  await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true);
  await expectEmptyArea(page, group);
  await expect(placeholder(page)).toHaveCount(1);
  await expect(floating(page)).toHaveCount(0);
  // a graph opened lands in it, not in a new column
  await placeholder(page).getByRole('button', { name: /^Open main graph/ }).click();
  await expect(page.locator('[data-tour="graph:main"]')).toBeVisible();
  expectSameBox(await boxOf(groupWith(page, 'main')), group);
});

test('the placeholder follows the theme and stays usable in a small window', async ({ page, hlg }) => {
  await page.setViewportSize({ width: 900, height: 560 });
  await ready(page, hlg.url);
  await page.getByRole('button', { name: 'Close Welcome', exact: true }).click();
  const ph = placeholder(page);
  await expect(ph).toBeVisible();
  // every command it shows fits inside it (no overflow out of the area)
  const outer = await boxOf(ph);
  const buttons = ph.getByRole('button');
  for (let i = 0; i < (await buttons.count()); i++) {
    const b = await buttons.nth(i).boundingBox();
    if (!b) continue; // hidden at this size
    expect(b.x).toBeGreaterThanOrEqual(outer.x - 1);
    expect(b.y).toBeGreaterThanOrEqual(outer.y - 1);
    expect(b.x + b.width).toBeLessThanOrEqual(outer.x + outer.width + 1);
    expect(b.y + b.height).toBeLessThanOrEqual(outer.y + outer.height + 1);
  }
  const dark = await ph.evaluate((el) => getComputedStyle(el).backgroundColor);
  await page.evaluate(() => window.__halugraph!.runCommand('view.toggleTheme'));
  await expect.poll(() => ph.evaluate((el) => getComputedStyle(el).backgroundColor)).not.toBe(dark);
});

/** A layout an older version saved after its last editor closed — no main area (1600×1000: the dock 1600×940). */
function layoutWithoutMainArea(middle: unknown, floatingGroups: unknown[] = []) {
  const leaf = (id: string, views: string[], size: number) => ({ type: 'leaf', data: { views, ...(views[0] ? { activeView: views[0] } : {}), id }, size });
  const panel = (id: string, title: string, extra: Record<string, unknown> = {}) => [id, { id, contentComponent: id, tabComponent: 'panel', title, ...extra }];
  return {
    grid: {
      root: {
        type: 'branch',
        data: [
          leaf('1', ['explorer', 'library'], 260),
          middle,
          { type: 'branch', data: [leaf('3', ['inspector'], 470), leaf('4', ['preview'], 470)], size: 330 },
        ],
        size: 940,
      },
      width: 1600,
      height: 940,
      orientation: 'HORIZONTAL',
    },
    panels: Object.fromEntries([
      panel('explorer', 'Explorer'),
      panel('library', 'Library'),
      panel('problems', 'Problems'),
      panel('agent', 'Agent'),
      panel('compiles', 'Compiles'),
      panel('history', 'History'),
      panel('inspector', 'Inspector'),
      panel('preview', 'Preview', { renderer: 'always' }),
    ]),
    activeGroup: '1',
    ...(floatingGroups.length > 0 ? { floatingGroups } : {}),
  };
}

test('a saved layout without a main area gets one above the bottom group, which keeps its default height (older versions; the main area floated by an earlier build)', async ({ page, hlg }) => {
  // the default layout's heights, for comparison
  await ready(page, hlg.url);
  const defaults = { main: (await boxOf(groupWith(page, 'Welcome'))).height, bottom: (await boxOf(groupWith(page, 'Problems'))).height };
  expect(defaults.main).toBeGreaterThan(defaults.bottom);
  await page.close();

  const bottomLeaf = { type: 'leaf', data: { views: ['problems', 'agent', 'compiles', 'history'], activeView: 'problems', id: '2' }, size: 1010 };
  const floatingEmpty = { data: { views: [], id: '9' }, position: { top: 40, left: 300, width: 420, height: 300 } };
  const cases = [
    { name: 'older version', layout: layoutWithoutMainArea(bottomLeaf) },
    { name: 'the main area floated (Shift+press on its empty strip)', layout: layoutWithoutMainArea(bottomLeaf, [floatingEmpty]) },
  ];
  for (const { name, layout } of cases) {
    const p = await page.context().newPage();
    await p.addInitScript((saved) => localStorage.setItem('halugraph.layout.v1', saved), JSON.stringify(layout));
    await ready(p, hlg.url);
    await expect(placeholder(p), name).toHaveCount(1);
    await expect(floating(p), name).toHaveCount(0);
    const main = await boxOf(emptyGroup(p));
    const bottom = await boxOf(groupWith(p, 'Problems'));
    expect(Math.abs(bottom.height - defaults.bottom), `${name}: bottom ${bottom.height} vs ${defaults.bottom}`).toBeLessThanOrEqual(2);
    expect(Math.abs(main.height - defaults.main), `${name}: main ${main.height} vs ${defaults.main}`).toBeLessThanOrEqual(2);
    expect(bottom.y, name).toBeGreaterThanOrEqual(main.y + main.height - 1);
    await p.close();
  }

  // the earlier build's repair had already added an empty main area to the grid next to the floating one: the floating
  // one goes, the grid one keeps its saved height
  const middle = {
    type: 'branch',
    data: [
      { type: 'leaf', data: { views: [], id: '5' }, size: 540 },
      { ...bottomLeaf, size: 400 },
    ],
    size: 1010,
  };
  const p = await page.context().newPage();
  await p.addInitScript((saved) => localStorage.setItem('halugraph.layout.v1', saved), JSON.stringify(layoutWithoutMainArea(middle, [floatingEmpty])));
  await ready(p, hlg.url);
  await expect(placeholder(p)).toHaveCount(1);
  await expect(floating(p)).toHaveCount(0);
  const bottom = await boxOf(groupWith(p, 'Problems'));
  expect(Math.abs(bottom.height - 400), `bottom ${bottom.height}`).toBeLessThanOrEqual(2);
  await p.close();
});
