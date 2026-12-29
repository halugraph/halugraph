/**
 * Explorer panel (spec §7.5) in the real app: create / rename / delete / move graphs and node types
 * with the mouse and the keyboard, set the main graph — then Save writes the files and commits.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { expect, test, type HlgProject } from './fixtures';

async function openApp(page: Page, hlg: HlgProject) {
  await page.goto(hlg.url);
  await page.getByRole('tab', { name: 'Explorer', exact: true }).click(); // beside the Preview (spec §7.1)
  await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true);
  await expect(page.locator('[data-tour="explorer"]').getByRole('tree', { name: 'Graphs' })).toBeVisible();
}

const explorer = (page: Page) => page.locator('[data-tour="explorer"]');
const section = (page: Page, kind: 'graph' | 'node') => explorer(page).locator(`[data-section="${kind}"]`);
const tree = (page: Page, kind: 'graph' | 'node') => explorer(page).getByRole('tree', { name: kind === 'graph' ? 'Graphs' : 'Node types' });
const row = (t: Locator, path: string, kind: 'leaf' | 'folder' = 'leaf') => t.locator(`[data-path="${path}"][data-kind="${kind}"]`);

const graphNames = (page: Page) => page.evaluate(() => Object.keys(window.__halugraph!.store.getState().graphs).sort());
const nodeTypeNames = (page: Page) => page.evaluate(() => Object.keys(window.__halugraph!.store.getState().nodeTypes).sort());

async function save(page: Page) {
  await page.locator('[data-tour="save-button"]').click();
  await page.waitForFunction(() => !window.__halugraph!.store.getState().isDirty());
}

test('create, rename and delete graphs and node types, then save → files on disk + a commit', async ({ page, hlg }) => {
  await openApp(page, hlg);
  const graphs = tree(page, 'graph');

  // New app graph (inline name field, typed path creates the folder)
  await section(page, 'graph').getByRole('button', { name: 'New app graph', exact: true }).click();
  const create = explorer(page).getByRole('textbox', { name: 'New app graph name' });
  await expect(create).toBeFocused();
  await create.fill('studio/my-app');
  await create.press('Enter');
  await expect(row(graphs, 'studio/my-app')).toBeVisible();
  await expect(page.locator('[data-tour="graph:studio/my-app"]')).toBeVisible();
  expect(await graphNames(page)).toContain('studio/my-app');

  // Rename with F2
  await row(graphs, 'studio/my-app').click();
  await page.keyboard.press('F2');
  const rename = explorer(page).getByRole('textbox', { name: 'Rename graph studio/my-app' });
  await expect(rename).toHaveValue('my-app');
  await rename.fill('bad name');
  await expect(explorer(page).getByRole('alert')).toContainText('try “bad-name”');
  // a name Windows cannot store is refused on every platform (spec §10), saying why
  await rename.fill('aux');
  await expect(explorer(page).getByRole('alert')).toContainText('“aux” is a reserved device name on Windows — pick another name');
  await rename.press('Enter');
  expect(await graphNames(page)).not.toContain('studio/aux');
  await rename.fill('jam');
  await rename.press('Enter');
  await expect(row(graphs, 'studio/jam')).toBeVisible();
  await expect(page.locator('[data-tour="graph:studio/jam"]')).toBeVisible();

  // New node type
  await section(page, 'node').getByRole('button', { name: 'New node type' }).click();
  const nodeName = explorer(page).getByRole('textbox', { name: 'New node type name' });
  await nodeName.fill('fx/glow');
  await nodeName.press('Enter');
  await expect(row(tree(page, 'node'), 'fx/glow')).toBeVisible();
  expect(await nodeTypeNames(page)).toContain('fx/glow');

  // Delete a graph from the context menu (confirmed)
  await row(graphs, 'examples', 'folder').click();
  await row(graphs, 'examples/hello-button').click({ button: 'right' });
  await page.getByRole('menuitem', { name: /^Delete…/ }).click();
  const confirm = page.getByRole('dialog');
  await expect(confirm).toContainText('examples/hello-button');
  await confirm.getByRole('button', { name: 'Delete' }).click();
  await expect(row(graphs, 'examples/hello-button')).toHaveCount(0);

  await save(page);
  expect(existsSync(join(hlg.root, 'graphs', 'studio', 'jam.yml'))).toBe(true);
  expect(readFileSync(join(hlg.root, 'graphs', 'studio', 'jam.yml'), 'utf8')).toContain('type: output');
  expect(existsSync(join(hlg.root, 'graphs', 'studio', 'my-app.yml'))).toBe(false);
  expect(existsSync(join(hlg.root, 'graphs', 'examples', 'hello-button.yml'))).toBe(false);
  const glow = readFileSync(join(hlg.root, 'nodes', 'fx', 'glow.yaml'), 'utf8');
  expect(glow).toMatch(/function: \|/);
  const history = await hlg.api.get('/api/history');
  expect(history.commits[0].message).toMatch(/^Save: /);
  expect(history.commits[0].message).toContain('studio/jam');
});

test('node types: rename with F2 (graphs follow) and delete, then save → files on disk + a commit', async ({ page, hlg }) => {
  await openApp(page, hlg);
  const nodes = tree(page, 'node');
  await row(nodes, 'math', 'folder').click();
  await row(nodes, 'math/math').click();
  await page.keyboard.press('F2');
  const rename = explorer(page).getByRole('textbox', { name: 'Rename node type math/math' });
  await expect(rename).toHaveValue('math');
  await rename.fill('arith');
  await rename.press('Enter');
  await expect(row(nodes, 'math/arith')).toBeVisible();
  await expect(row(nodes, 'math/math')).toHaveCount(0);

  await row(nodes, 'text', 'folder').click();
  await row(nodes, 'text/speech').click({ button: 'right' });
  await page.getByRole('menuitem', { name: /^Delete…/ }).click();
  await expect(page.getByRole('dialog')).toContainText('text/speech');
  await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click();
  await expect(row(nodes, 'text/speech')).toHaveCount(0);

  await save(page);
  expect(existsSync(join(hlg.root, 'nodes', 'math', 'arith.yaml'))).toBe(true);
  expect(existsSync(join(hlg.root, 'nodes', 'math', 'math.yaml'))).toBe(false);
  expect(existsSync(join(hlg.root, 'nodes', 'text', 'speech.yaml'))).toBe(false);
  const synth = readFileSync(join(hlg.root, 'graphs', 'examples', 'synth.yml'), 'utf8');
  expect(synth).toContain('type: math/arith');
  expect(synth).not.toContain('type: math/math');
  const history = await hlg.api.get('/api/history');
  expect(history.commits[0].message).toContain('math/arith');
});

test('delete → Undo → delete again → Save still removes the file', async ({ page, hlg }) => {
  await openApp(page, hlg);
  const graphs = tree(page, 'graph');
  await row(graphs, 'examples', 'folder').click();
  const remove = async () => {
    await row(graphs, 'examples/shader-art').click();
    await page.keyboard.press('Delete');
    await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click();
    await expect(row(graphs, 'examples/shader-art')).toHaveCount(0);
  };
  await remove();
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(row(graphs, 'examples/shader-art')).toBeVisible();
  // restored as it was: not an unsaved new graph
  await expect(row(graphs, 'examples/shader-art')).not.toHaveAttribute('data-dirty');
  expect(await page.evaluate(() => window.__halugraph!.store.getState().isDirty())).toBe(false);
  await remove();
  await save(page);
  expect(existsSync(join(hlg.root, 'graphs', 'examples', 'shader-art.yml'))).toBe(false);
});

test('keyboard: arrows, Right/Left, Enter opens, Delete asks', async ({ page, hlg }) => {
  await openApp(page, hlg);
  const graphs = tree(page, 'graph');
  await graphs.focus();
  await expect(graphs).toHaveAttribute('aria-activedescendant', /.+/);
  await page.keyboard.press('Home');
  await page.keyboard.press('ArrowRight'); // expand "examples"
  await expect(row(graphs, 'examples', 'folder')).toHaveAttribute('aria-expanded', 'true');
  await page.keyboard.press('End');
  await expect(row(graphs, 'main')).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Enter');
  await expect(page.locator('[data-tour="graph:main"]')).toBeVisible();

  await graphs.focus();
  await page.keyboard.press('ArrowUp');
  const selected = graphs.locator('[aria-selected="true"]');
  const path = await selected.getAttribute('data-path');
  expect(path).toBeTruthy();
  await page.keyboard.press('Delete');
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
  expect(await graphNames(page)).toContain(path);
});

test('drag a graph onto a folder moves it; Set as main graph; saved to disk', async ({ page, hlg }) => {
  await openApp(page, hlg);
  const graphs = tree(page, 'graph');
  await row(graphs, 'examples', 'folder').click();
  await row(graphs, 'examples/synth').dragTo(row(graphs, 'examples/lib', 'folder'));
  await expect(row(graphs, 'examples/lib/synth')).toBeVisible();
  expect(await graphNames(page)).not.toContain('examples/synth');

  await row(graphs, 'examples/lib/synth').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Set as main graph' }).click();
  await expect(row(graphs, 'examples/lib/synth').getByTestId('main-star')).toBeVisible();
  await expect(row(graphs, 'main').getByTestId('main-star')).toHaveCount(0);

  await save(page);
  expect(existsSync(join(hlg.root, 'graphs', 'examples', 'lib', 'synth.yml'))).toBe(true);
  expect(existsSync(join(hlg.root, 'graphs', 'examples', 'synth.yml'))).toBe(false);
  expect(readFileSync(join(hlg.root, '.hlg'), 'utf8')).toMatch(/main: examples\/lib\/synth/);
});

test('new folder, duplicate and reveal usages', async ({ page, hlg }) => {
  await openApp(page, hlg);
  const graphs = tree(page, 'graph');
  await section(page, 'graph').getByRole('button', { name: 'New folder' }).click();
  const folder = explorer(page).getByRole('textbox', { name: 'New folder name' });
  await folder.fill('sketches');
  await folder.press('Enter');
  await expect(row(graphs, 'sketches/untitled')).toBeVisible();

  await row(graphs, 'main').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Duplicate' }).click();
  await expect(row(graphs, 'main-copy')).toBeVisible();

  const nodes = tree(page, 'node');
  await row(nodes, 'output').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Reveal usages' }).click();
  const usages = page.getByRole('menu', { name: 'Usages of output' });
  await expect(usages).toBeVisible();
  await expect(usages.getByRole('menuitem', { name: 'main 1 node' })).toBeVisible();
  await expect(usages.getByRole('menuitem', { name: 'main-copy 1 node' })).toBeVisible();
  await usages.getByRole('menuitem', { name: 'main 1 node' }).click();
  await expect(page.locator('[data-tour="graph:main"]')).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.__halugraph!.store.getState().selection.nodes)).toEqual(['app']);
});

test('drag a node type or a graph from the Explorer onto the canvas', async ({ page, hlg }) => {
  await openApp(page, hlg);
  await page.evaluate(() => window.__halugraph!.workbench.openGraph('main'));
  const canvas = page.locator('[data-tour="graph:main"]');
  await expect(canvas).toBeVisible();
  const box = await canvas.boundingBox();
  if (!box) throw new Error('no canvas');
  const nodesIn = () => page.evaluate(() => window.__halugraph!.store.getState().graphs.main.doc.nodes.map((n) => ({ type: n.type, graph: n.graph ?? null })));

  const nodeTypes = tree(page, 'node');
  await row(nodeTypes, 'ui', 'folder').click();
  await row(nodeTypes, 'ui/toggle').dragTo(canvas, { targetPosition: { x: Math.round(box.width * 0.6), y: Math.round(box.height * 0.8) } });
  await expect.poll(async () => (await nodesIn()).map((n) => n.type)).toContain('ui/toggle');

  const graphs = tree(page, 'graph');
  await row(graphs, 'examples', 'folder').click();
  await row(graphs, 'examples/synth').dragTo(canvas, { targetPosition: { x: Math.round(box.width * 0.3), y: Math.round(box.height * 0.8) } });
  await expect.poll(async () => (await nodesIn()).filter((n) => n.type === 'subgraph').map((n) => n.graph)).toContain('examples/synth');
});

/**
 * Is the tree's active row really visible — inside the scroller and not under a sticky section header?
 * (elementFromPoint at the row's center must hit the row itself.)
 */
function activeRowVisible(page: Page, treeName: string) {
  return page.evaluate((name) => {
    const tree = document.querySelector(`[data-tour="explorer"] [role="tree"][aria-label="${name}"]`);
    const id = tree?.getAttribute('aria-activedescendant');
    const el = id ? document.getElementById(id) : null;
    if (!el) return 'no active row';
    const scroller = document.querySelector('[data-tour="explorer"]');
    if (!scroller) return 'no scroller';
    const r = el.getBoundingClientRect();
    const s = scroller.getBoundingClientRect();
    if (r.top < s.top - 0.5 || r.bottom > s.bottom + 0.5) return `${el.getAttribute('data-path')} is scrolled out of view`;
    const hit = document.elementFromPoint(r.left + Math.min(60, r.width / 2), r.top + r.height / 2);
    return hit && el.contains(hit) ? 'visible' : `${el.getAttribute('data-path')} is covered by ${hit?.closest('[data-section-header]') ? 'the section header' : hit?.tagName}`;
  }, treeName);
}

test('keyboard navigation keeps the active row visible below the sticky section header', async ({ page, hlg }) => {
  await page.setViewportSize({ width: 1280, height: 640 });
  await openApp(page, hlg);
  const nodes = tree(page, 'node');
  for (const f of ['audio', 'data', 'graphics', 'ui']) await row(nodes, f, 'folder').click();
  await nodes.focus();
  await page.keyboard.press('End');
  await expect.poll(() => activeRowVisible(page, 'Node types')).toBe('visible');
  for (let i = 0; i < 45; i++) {
    const before = await nodes.getAttribute('aria-activedescendant');
    await page.keyboard.press('ArrowUp');
    await expect(nodes).not.toHaveAttribute('aria-activedescendant', before ?? '');
    await expect.poll(() => activeRowVisible(page, 'Node types'), { message: `step ${i}` }).toBe('visible');
  }
});

test('folders and sections remember whether they are open (after a reload)', async ({ page, hlg }) => {
  await openApp(page, hlg);
  const graphs = tree(page, 'graph');
  await row(graphs, 'examples', 'folder').click();
  await expect(row(graphs, 'examples', 'folder')).toHaveAttribute('aria-expanded', 'true');
  const nodesHeader = section(page, 'node').getByRole('button', { name: /^Node types/ });
  await nodesHeader.click();
  await expect(nodesHeader).toHaveAttribute('aria-expanded', 'false');
  await expect(tree(page, 'node')).toHaveCount(0);

  await page.reload();
  await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true);
  await expect(row(tree(page, 'graph'), 'examples', 'folder')).toHaveAttribute('aria-expanded', 'true');
  await expect(row(tree(page, 'graph'), 'examples/synth')).toBeVisible();
  await expect(section(page, 'node').getByRole('button', { name: /^Node types/ })).toHaveAttribute('aria-expanded', 'false');

  // Collapse all folders
  await section(page, 'graph').getByRole('button', { name: 'Collapse all folders' }).click();
  await expect(row(tree(page, 'graph'), 'examples', 'folder')).toHaveAttribute('aria-expanded', 'false');
});
