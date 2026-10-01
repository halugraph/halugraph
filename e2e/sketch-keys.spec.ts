/**
 * The sketch pad is a modal key scope (spec §12 "Sketch…", `MODAL_KEYSCOPE_PROPS`): while it is open the
 * project's global keys (Ctrl+S save, F5 / Ctrl+Enter compile) never run behind the artist's back —
 * wherever the focus is: the paper, the dialog margin after a stray click, the Background menu, the
 * paper-size list or the "Keep this sketch?" prompt. The pad's own keys (tool letters, Ctrl+Z) keep
 * working after a click beside the paper. Real keyboard and mouse throughout.
 */
import { execFileSync } from 'node:child_process';
import type { Locator, Page } from '@playwright/test';
import { expect, test } from './fixtures';

const BOARD = `description: Sketch board
nodes:
  - id: player
    type: ui/button
    label: Player
    action: The play button of the mixer
    position: { x: 80, y: 120 }
    inputs: []
    outputs: []
`;

const git = (root: string, args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();

/** Open the app with an UNSAVED edit on the board, the node selected, and the pad open. */
async function openPadOverUnsavedGraph(page: Page, url: string): Promise<Locator> {
  await page.goto(url);
  await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true);
  await page.evaluate(() => {
    const hlg = window.__halugraph!;
    hlg.workbench.openGraph('board');
    hlg.store.getState().setSelection({ graph: 'board', nodes: ['player'], edges: [] });
    hlg.store.getState().updateGraph('board', (g) => ({ ...g, nodes: g.nodes.map((n) => (n.id === 'player' ? { ...n, label: 'Unsaved label' } : n)) }));
  });
  await page.locator('[data-tour="inspector"]').getByRole('button', { name: 'Sketch…' }).click();
  const dialog = page.getByRole('dialog', { name: 'New sketch' });
  await expect(dialog).toBeVisible();
  return dialog;
}

const paper = (page: Page) => page.getByTestId('sketch-canvas');
const strokes = (page: Page) => paper(page).getAttribute('data-strokes').then(Number);
const boardDirty = (page: Page) => page.evaluate(() => window.__halugraph!.store.getState().graphs.board.dirty);

async function drawLine(page: Page) {
  const box = (await paper(page).boundingBox())!;
  await page.mouse.move(box.x + box.width * 0.2, box.y + box.height * 0.3);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.4, { steps: 6 });
  await page.mouse.up();
}

/** The project's global keys (Save, Compile, Quick open). Inside the pad, Ctrl+S / Ctrl+Enter save the SKETCH. */
const ALL = ['F5', 'Control+p', 'Control+s', 'Control+Enter'];
/** In a menu, Enter (with or without Ctrl) activates the focused item — that is the menu's key. */
const IN_MENU = ['F5', 'Control+p', 'Control+s'];
/** Once there is a drawing, Ctrl+S / Ctrl+Enter would save it. */
const NO_SAVE = ['F5', 'Control+p'];

/** Press keys; none may save or compile the project, open Quick open, or reach the browser. */
async function pressGlobalKeys(page: Page, root: string, head: string, keys: string[]) {
  for (const key of keys) await page.keyboard.press(key);
  // Saving would be quick; give it the time it would take, then check nothing happened.
  await page.waitForTimeout(400);
  expect(await boardDirty(page)).toBe(true);
  expect(git(root, ['rev-parse', 'HEAD'])).toBe(head);
  await expect(page.getByText(/is queued, but no agent is connected/)).toHaveCount(0);
  await expect(page.getByPlaceholder(/Go to graph or node type/i)).toHaveCount(0);
}

test.beforeEach(async ({ hlg }) => {
  await hlg.api.put('/api/graph?name=board', { text: BOARD });
});

test('global keys never save, compile or open anything behind the pad (paper, menus, prompt); Ctrl+Z undoes a stroke; Ctrl+S attaches the sketch', async ({ page, hlg }) => {
  const dialog = await openPadOverUnsavedGraph(page, hlg.url);
  const head = git(hlg.root, ['rev-parse', 'HEAD']);

  // focus on the paper, nothing drawn yet: Ctrl+S has nothing to save and must not save the project
  await pressGlobalKeys(page, hlg.root, head, ALL);

  // the Background menu (a popup outside the pad's element)
  await dialog.getByRole('button', { name: 'Background' }).click();
  await expect(page.getByRole('menu')).toBeVisible();
  await pressGlobalKeys(page, hlg.root, head, IN_MENU);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);

  // the paper-size list
  await dialog.getByRole('combobox', { name: 'Paper size' }).click();
  await expect(page.getByRole('listbox')).toBeVisible();
  await pressGlobalKeys(page, hlg.root, head, IN_MENU);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('listbox')).toHaveCount(0);

  await drawLine(page);
  await drawLine(page);
  await expect.poll(() => strokes(page)).toBe(2);
  await pressGlobalKeys(page, hlg.root, head, NO_SAVE);
  await page.keyboard.press('Control+z');
  await expect.poll(() => strokes(page)).toBe(1);
  // the graph's own undo did not run behind the pad
  expect(await page.evaluate(() => window.__halugraph!.store.getState().graphs.board.doc.nodes[0].label)).toBe('Unsaved label');

  // the unsaved-changes prompt
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  const ask = page.getByRole('dialog', { name: 'Keep this sketch?' });
  await expect(ask).toBeVisible();
  await pressGlobalKeys(page, hlg.root, head, NO_SAVE);
  await ask.getByRole('button', { name: 'Keep drawing' }).click();
  await expect(ask).toHaveCount(0);
  await expect(dialog).toBeVisible();
  expect(await strokes(page)).toBe(1);

  // Ctrl+S inside the pad saves the sketch — attached to the node — and not the project
  await page.keyboard.press('Control+s');
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText('Attached the sketch “sketch” on Unsaved label.')).toBeVisible();
  expect(await page.evaluate(() => window.__halugraph!.store.getState().graphs.board.doc.nodes[0].attachments?.map((a) => a.name))).toEqual(['sketch']);
  expect(await boardDirty(page)).toBe(true);
  expect(git(hlg.root, ['rev-parse', 'HEAD'])).toBe(head);
});

test('a stray click beside the pad keeps its keys: tool letters and Ctrl+Z work, global keys stay off', async ({ page, hlg }) => {
  const dialog = await openPadOverUnsavedGraph(page, hlg.url);
  const head = git(hlg.root, ['rev-parse', 'HEAD']);

  await page.mouse.click(4, 4); // the dimmed backdrop: never closes the pad
  await expect(dialog).toBeVisible();
  await pressGlobalKeys(page, hlg.root, head, ALL);
  await page.keyboard.press('r');
  await expect(paper(page)).toHaveAttribute('data-tool', 'rect');
  await drawLine(page);
  await expect.poll(() => strokes(page)).toBe(1);
  await page.mouse.click(4, 4);
  await page.keyboard.press('Control+z');
  await expect.poll(() => strokes(page)).toBe(0);
  await page.keyboard.press('Control+Shift+z');
  await expect.poll(() => strokes(page)).toBe(1);
  await pressGlobalKeys(page, hlg.root, head, NO_SAVE);
});
