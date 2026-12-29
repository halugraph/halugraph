/**
 * Node type editor, end to end: open a type (quick open / File → New node type / workbench), edit the
 * form and the YAML tab, save → the YAML file on disk and a git commit; usages reveal nodes.
 */
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { parseNodeTypeYaml } from '../src/shared/yaml';
import { expect, test, type HlgProject } from './fixtures';

/** The debug handle the UI installs (spec §7.1) — just what these tests use. */
interface HlgWindow {
  __halugraph: {
    store: {
      getState(): {
        ready: boolean;
        selection: { graph: string | null; nodes: string[] };
        graphs: Record<string, { doc: { nodes: Array<{ type: string }> } }>;
      };
    };
    workbench: { openNodeType(name: string): void };
  };
}

const openNodeType = (page: Page, name: string) => page.evaluate((n) => (window as unknown as HlgWindow).__halugraph.workbench.openNodeType(n), name);

async function openApp(page: Page, hlg: HlgProject) {
  await page.goto(hlg.url);
  await expect(page.locator('[data-tour="menubar"]')).toBeVisible();
  await page.waitForFunction(() => (window as unknown as Partial<HlgWindow>).__halugraph?.store.getState().ready === true);
}

async function readNodeType(hlg: HlgProject, name: string) {
  const text = await readFile(join(hlg.root, 'nodes', `${name}.yaml`), 'utf8');
  return { text, def: parseNodeTypeYaml(text, name).value };
}

test('quick open a node type, edit the form, save → YAML on disk and a git commit', async ({ page, hlg }) => {
  await openApp(page, hlg);
  await page.keyboard.press('Control+p');
  await page.keyboard.type('audio/dac');
  await page.keyboard.press('Enter');

  const editor = page.locator('[data-tour="node:audio/dac"]');
  await expect(editor).toBeVisible();
  await expect(editor.getByRole('heading', { level: 1 })).toHaveText('audio/dac');
  await expect(editor.getByTestId('node-preview')).toContainText('volume');

  await editor.getByLabel('Description', { exact: true }).fill('Speakers — now in stereo ✨');
  await editor.getByRole('button', { name: 'Orange (Graphics) #ff7043' }).click();
  await editor.locator('[data-field="function"] .cm-content').click();
  await page.keyboard.press('Control+a');
  await page.keyboard.type('Plays everything wired into it, loudly.');
  await editor.getByRole('button', { name: 'Add output' }).click();
  await editor.getByLabel('Output 1 name').fill('meter');
  await editor.getByLabel('Output 1 description').fill('Current level 0..1');
  await expect(editor.getByText('Unsaved', { exact: true })).toBeVisible();

  await page.keyboard.press('Control+s');
  await expect(page.getByText(/Saved — commit [0-9a-f]{7}/)).toBeVisible();
  await expect(editor.getByText('Unsaved', { exact: true })).toBeHidden();

  const { def } = await readNodeType(hlg, 'audio/dac');
  expect(def.description).toBe('Speakers — now in stereo ✨');
  expect(def.color).toBe('#ff7043');
  expect(def.function.trim()).toBe('Plays everything wired into it, loudly.');
  expect(def.outputs).toEqual([{ name: 'meter', description: 'Current level 0..1' }]);
  expect(def.inputs?.map((p) => p.name)).toEqual(['left', 'right', 'volume']);
  const history = (await hlg.api.get('/api/history')) as { commits: Array<{ message: string }> };
  expect(history.commits[0].message).toContain('nodes audio/dac');
});

test('the YAML tab applies valid edits, refuses broken YAML, and saves', async ({ page, hlg }) => {
  await openApp(page, hlg);
  await openNodeType(page, 'math/math');
  const editor = page.locator('[data-tour="node:math/math"]');
  await expect(editor).toBeVisible();
  await editor.getByRole('tab', { name: 'YAML' }).click();
  const yaml = editor.locator('.cm-content');
  await yaml.click();
  await page.keyboard.press('Control+a');
  await page.keyboard.insertText('description: [broken\n');
  await expect(editor.getByTestId('yaml-status')).toContainText('error');
  await expect(editor.getByRole('list', { name: 'YAML problems' })).toContainText('line');

  await page.keyboard.press('Control+a');
  await page.keyboard.insertText('description: Adds things up\ncategory: Math\nfunction: |\n  Sums a and b.\ninputs:\n  - name: a\n  - name: b\noutputs:\n  - name: sum\n');
  await expect(editor.getByTestId('yaml-status')).toContainText('Applied');

  await editor.getByRole('tab', { name: /Definition/ }).click();
  await expect(editor.getByLabel('Description', { exact: true })).toHaveValue('Adds things up');
  await expect(editor.getByLabel('Output 1 name')).toHaveValue('sum');

  await page.keyboard.press('Control+s');
  await expect(page.getByText(/Saved — commit/)).toBeVisible();
  const { def } = await readNodeType(hlg, 'math/math');
  expect(def).toMatchObject({ description: 'Adds things up', category: 'Math', function: 'Sums a and b.\n', inputs: [{ name: 'a' }, { name: 'b' }], outputs: [{ name: 'sum' }] });
  expect(def.approach).toBe('');
});

test('File → New node type creates a type that is written on save', async ({ page, hlg }) => {
  await openApp(page, hlg);
  await page.getByRole('navigation', { name: 'Main menu' }).getByRole('button', { name: 'File' }).click();
  await page.getByRole('menuitem', { name: /New node type/ }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await dialog.getByRole('textbox').fill('fx/wobble');
  await dialog.getByRole('button', { name: 'Create' }).click();

  const editor = page.locator('[data-tour="node:fx/wobble"]');
  await expect(editor).toBeVisible();
  await expect(editor.getByText('New — not saved yet')).toBeVisible();
  await expect(editor.getByRole('list', { name: 'Problems' })).toContainText('has no function');
  await editor.locator('[data-field="function"] .cm-content').click();
  await page.keyboard.type('Makes everything wobble.');
  await expect(editor.getByRole('list', { name: 'Problems' })).toBeHidden();
  await editor.getByRole('button', { name: 'Add input' }).click();
  await editor.getByLabel('Input 1 name').fill('signal');

  await page.keyboard.press('Control+s');
  await expect(page.getByText(/Saved — commit/)).toBeVisible();
  const { def } = await readNodeType(hlg, 'fx/wobble');
  expect(def.function).toBe('Makes everything wobble.');
  expect(def.inputs).toEqual([{ name: 'signal' }]);
});

test('usages reveal nodes in their graph, and "Add to" puts a node into a graph', async ({ page, hlg }) => {
  await openApp(page, hlg);
  await openNodeType(page, 'ui/button');
  const editor = page.locator('[data-tour="node:ui/button"]');
  await expect(editor).toBeVisible();
  const usages = editor.getByRole('list', { name: 'Usages' });
  await expect(usages).toContainText('examples/hello-button');
  await usages.getByRole('button', { name: 'Reveal node button1 in examples/hello-button' }).click();
  await expect(page.locator('[data-tour="graph:examples/hello-button"]')).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => (window as unknown as HlgWindow).__halugraph.store.getState().selection))
    .toMatchObject({ graph: 'examples/hello-button', nodes: ['button1'] });

  // Back to the type: add one to the graph we just looked at.
  await openNodeType(page, 'ui/button');
  await editor.getByRole('button', { name: 'Add to graph examples/hello-button' }).click();
  await expect(page.locator('[data-tour="graph:examples/hello-button"]')).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(() => (window as unknown as HlgWindow).__halugraph.store.getState().graphs['examples/hello-button'].doc.nodes.filter((n) => n.type === 'ui/button').length),
    )
    .toBe(2);
});

test('the editor has the keyboard: Ctrl+Z right after quick open and after switching tabs', async ({ page, hlg }) => {
  await openApp(page, hlg);
  await page.keyboard.press('Control+p');
  await page.keyboard.type('audio/dac');
  await page.keyboard.press('Enter');
  const editor = page.locator('[data-tour="node:audio/dac"]');
  await expect(editor).toBeVisible();
  const color = editor.getByLabel('Color', { exact: true });
  await expect(color).toHaveValue('#7e57c2');

  await editor.getByRole('button', { name: 'Orange (Graphics) #ff7043' }).click();
  await expect(color).toHaveValue('#ff7043');
  // Away to another tab and back by clicking the tab: the editor takes the focus again.
  await page.getByRole('tab', { name: /Welcome/ }).click();
  await expect(editor).toBeHidden();
  await page.getByRole('tab', { name: /dac/ }).click();
  await expect(editor).toBeVisible();
  // it moves the focus on the next frame (useFocusOnActivate): a key pressed before that still goes to the tab
  await expect.poll(() => editor.evaluate((el) => el.contains(document.activeElement))).toBe(true);
  await page.keyboard.press('Control+z');
  await expect(color).toHaveValue('#7e57c2');
  await page.keyboard.press('Control+Shift+z');
  await expect(color).toHaveValue('#ff7043');
});

test('a node type file with broken YAML is fixed in the YAML tab and saved', async ({ page, hlg }) => {
  await openApp(page, hlg);
  const broken = 'description: Adds things up\nfunction: |\n  Sums a and b.\ninputs: [a, b\noutputs:\n  - name: sum\n';
  await writeFile(join(hlg.root, 'nodes', 'math', 'math.yaml'), broken);
  await openNodeType(page, 'math/math');
  const editor = page.locator('[data-tour="node:math/math"]');
  // The watcher reloads the file: the form says it is broken and points to the YAML tab.
  await editor.getByRole('button', { name: 'Fix it in the YAML tab' }).click();
  await expect(editor.getByText(/this is the file as it is on disk/i)).toBeVisible();
  await expect(editor.locator('.cm-content')).toContainText('inputs: [a, b');
  await expect(editor.getByTestId('yaml-status')).toContainText('error');

  // Fix the missing bracket where it is.
  await editor.locator('.cm-content').getByText('inputs: [a, b').click();
  await page.keyboard.press('End');
  await page.keyboard.type(']');
  await expect(editor.getByTestId('yaml-status')).toContainText('Applied');
  // The reader had recovered everything, so the form has nothing new: the type is marked for rewrite
  // (unsaved), and Save writes the repaired file like any other change — no direct file write.
  await expect(editor.getByText(/Save \(Ctrl\+S\) writes the repaired file/)).toBeVisible();
  await page.keyboard.press('Control+s');
  await expect(page.getByText(/Saved — commit/)).toBeVisible();
  await expect(editor.getByText(/writes the repaired file/)).toBeHidden();
  // The file is clean now: no more problems from it.
  await expect(editor.getByRole('tab', { name: /Definition/ })).toHaveText('Definition');
  await editor.getByRole('tab', { name: /Definition/ }).click();
  await expect(editor.getByRole('button', { name: 'Fix it in the YAML tab' })).toBeHidden();
  // Committed: git has nothing left to commit for the file.
  expect(execFileSync('git', ['status', '--porcelain', '--', 'nodes/math/math.yaml'], { cwd: hlg.root, encoding: 'utf8' })).toBe('');
  const { text, def } = await readNodeType(hlg, 'math/math');
  expect(parseNodeTypeYaml(text, 'math/math').diagnostics).toEqual([]);
  expect(def).toMatchObject({ description: 'Adds things up', function: 'Sums a and b.\n', inputs: [{ name: 'a' }, { name: 'b' }], outputs: [{ name: 'sum' }] });
});
