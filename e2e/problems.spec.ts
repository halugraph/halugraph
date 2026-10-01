/**
 * Problems panel (spec §7.5) against the real server: problems the agent reports with the python client
 * show up grouped under their graph, clicking one navigates to the node, agent entries can be dismissed,
 * and "Ask agent to fix" reaches the waiting agent as a message event.
 */
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures';

async function showPanel(page: Page, id: string) {
  await page.evaluate((panel) => (window as unknown as { __halugraph: { workbench: { showPanel(id: string): void } } }).__halugraph.workbench.showPanel(panel), id);
}

test('an agent error appears in Problems; clicking it reveals the node', async ({ page, hlg }) => {
  await page.goto(hlg.url);
  await showPanel(page, 'problems');
  const problems = page.locator('[data-tour="problems"]');
  await expect(problems).toBeVisible();

  const res = await hlg.client(['error', 'The app needs a title ✨', '--graph', 'main', '--node', 'app', '--code', 'no-title']);
  expect(res.code, res.stderr).toBe(0);

  const row = problems.getByRole('treeitem').filter({ hasText: 'The app needs a title ✨' });
  await expect(row).toBeVisible();
  await expect(row).toContainText('agent');
  await expect(problems.getByTestId('problem-group-graph:main')).toContainText('graphs/main.yml');

  await row.click();
  await expect(page.locator('[data-tour="graph:main"]')).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __halugraph: { store: { getState(): { selection: { graph: string | null; nodes: string[] } } } } }).__halugraph.store.getState().selection))
    .toMatchObject({ graph: 'main', nodes: ['app'] });
});

test('unknown ports show their name; agent problems can be dismissed and cleared', async ({ page, hlg }) => {
  await page.goto(hlg.url);
  await showPanel(page, 'problems');
  const problems = page.locator('[data-tour="problems"]');
  expect((await hlg.client(['error', 'No such port', '--graph', 'main', '--node', 'app', '--port', 'sparkle', '--side', 'input'])).code).toBe(0);
  expect((await hlg.client(['error', 'Second agent problem', '--graph', 'main', '--severity', 'warning'])).code).toBe(0);

  const unknownPort = problems.getByRole('treeitem').filter({ hasText: 'No such port' });
  await expect(unknownPort).toContainText('app › in sparkle');

  await unknownPort.hover();
  await unknownPort.getByRole('button', { name: 'Dismiss problem' }).click();
  await expect(unknownPort).toHaveCount(0);
  await expect.poll(async () => (await hlg.api.get('/api/diagnostics')).diagnostics.length).toBe(1);

  await problems.getByRole('button', { name: 'Clear agent problems' }).click();
  await expect(problems.getByRole('treeitem').filter({ hasText: 'Second agent problem' })).toHaveCount(0);
  await expect.poll(async () => (await hlg.api.get('/api/diagnostics')).diagnostics.length).toBe(0);
});

test('"Ask agent to fix" sends the visible problems to the waiting agent', async ({ page, hlg }) => {
  await page.goto(hlg.url);
  await showPanel(page, 'problems');
  const problems = page.locator('[data-tour="problems"]');
  expect((await hlg.client(['error', 'Colors clash on the app', '--graph', 'main', '--node', 'app'])).code).toBe(0);
  await expect(problems.getByRole('treeitem').filter({ hasText: 'Colors clash on the app' })).toBeVisible();

  const waiting = hlg.client(['wait', '--timeout', '20'], { timeoutMs: 40_000 });
  await problems.getByRole('button', { name: 'Ask agent to fix' }).click();
  const got = await waiting;
  expect(got.code, got.stderr).toBe(0);
  expect(got.json).toMatchObject({ type: 'message' });
  expect(got.json.text).toContain('Colors clash on the app');
  expect(got.json.text).toContain('graph `main` › node `app`');
});

test('keyboard: arrows + Enter navigate from the Problems tree', async ({ page, hlg }) => {
  await page.goto(hlg.url);
  await showPanel(page, 'problems');
  const problems = page.locator('[data-tour="problems"]');
  expect((await hlg.client(['error', 'Keyboard problem', '--graph', 'main', '--node', 'app'])).code).toBe(0);
  const tree = problems.getByRole('tree', { name: 'Problems' });
  await expect(tree).toBeVisible();
  await problems.getByRole('textbox', { name: 'Filter problems' }).fill('Keyboard');
  await tree.focus(); // the first row (the group) becomes active
  await page.keyboard.press('ArrowDown'); // the problem
  await page.keyboard.press('Enter');
  await expect(page.locator('[data-tour="graph:main"]')).toBeVisible();
});

/** The text of the tree row the keyboard is on (aria-activedescendant). */
async function activeRowText(page: Page): Promise<string | null> {
  return page.evaluate(() => {
    const tree = document.querySelector('[data-tour="problems"] [role="tree"]');
    const id = tree?.getAttribute('aria-activedescendant');
    return id ? (document.getElementById(id)?.textContent ?? null) : null;
  });
}

test('keyboard: Tab into the tree, Delete dismisses and the next problem becomes active', async ({ page, hlg }) => {
  await page.goto(hlg.url);
  await showPanel(page, 'problems');
  const problems = page.locator('[data-tour="problems"]');
  for (const n of ['one', 'two', 'three']) expect((await hlg.client(['error', `Agent problem ${n}`, '--graph', 'main', '--node', 'app'])).code).toBe(0);
  await expect(problems.getByRole('treeitem').filter({ hasText: 'Agent problem three' })).toBeVisible();

  await problems.getByRole('button', { name: 'Collapse all' }).focus();
  await page.keyboard.press('Tab');
  const tree = problems.getByRole('tree', { name: 'Problems' });
  await expect(tree).toBeFocused();
  await expect.poll(() => activeRowText(page)).toContain('graphs/main.yml'); // the group: you see where you are

  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await expect.poll(() => activeRowText(page)).toContain('Agent problem two');
  await page.keyboard.press('Delete');
  await expect(problems.getByRole('treeitem').filter({ hasText: 'Agent problem two' })).toHaveCount(0);
  await expect.poll(() => activeRowText(page)).toContain('Agent problem three');
  await expect(tree).toBeFocused();
  await expect.poll(async () => (await hlg.api.get('/api/diagnostics')).diagnostics.map((d: { message: string }) => d.message).sort()).toEqual(['Agent problem one', 'Agent problem three']);
});

test('severity toggles and the source filter narrow the list; "Clear filters" brings everything back', async ({ page, hlg }) => {
  await page.goto(hlg.url);
  await showPanel(page, 'problems');
  const problems = page.locator('[data-tour="problems"]');
  expect((await hlg.client(['error', 'An agent warning', '--graph', 'main', '--severity', 'warning'])).code).toBe(0);
  expect((await hlg.client(['error', 'An agent info', '--graph', 'main', '--severity', 'info'])).code).toBe(0);
  const warning = problems.getByRole('treeitem').filter({ hasText: 'An agent warning' });
  const info = problems.getByRole('treeitem').filter({ hasText: 'An agent info' });
  await expect(warning).toBeVisible();
  await expect(info).toBeVisible();

  await problems.getByRole('button', { name: /^Infos \(/ }).click();
  await expect(info).toHaveCount(0);
  await expect(warning).toBeVisible();

  await problems.getByRole('button', { name: /Sources/ }).click();
  await page.getByRole('menuitemcheckbox', { name: /agent/ }).click();
  await page.keyboard.press('Escape');
  await expect(warning).toHaveCount(0);

  await problems.getByRole('textbox', { name: 'Filter problems' }).fill('nothing matches this');
  await problems.getByRole('button', { name: 'Clear filters' }).click();
  await expect(warning).toBeVisible();
  await expect(info).toBeVisible();
});
