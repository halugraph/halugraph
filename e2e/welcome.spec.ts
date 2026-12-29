/**
 * Welcome page (spec §7.5): project name/description editing (saved into .hlg), quick actions and the
 * examples gallery open the right things.
 */
import { expect, test } from './fixtures';

test('quick actions open the main graph, docs and the shortcuts overlay', async ({ page, hlg }) => {
  await page.goto(hlg.url);
  const welcome = page.locator('[data-tour="welcome"]');
  await expect(welcome.getByRole('heading', { level: 1 })).toHaveText(hlg.name);

  await welcome.getByRole('button', { name: /^Open main graph/ }).click();
  await expect(page.locator('[data-tour="graph:main"]')).toBeVisible();

  await page.evaluate(() => (window as unknown as { __halugraph: { workbench: { showPanel(id: string): void } } }).__halugraph.workbench.showPanel('welcome'));
  await welcome.getByRole('button', { name: /^Documentation/ }).click();
  await expect(page.locator('[data-tour="docs:index"]')).toBeVisible();

  await page.evaluate(() => (window as unknown as { __halugraph: { workbench: { showPanel(id: string): void } } }).__halugraph.workbench.showPanel('welcome'));
  await welcome.getByRole('button', { name: /^Keyboard shortcuts/ }).click();
  await expect(page.getByRole('dialog')).toContainText(/shortcuts/i);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);

  await welcome.getByRole('button', { name: /^Start tutorial/ }).click();
  await expect(page.getByTestId('guide-card')).toHaveAttribute('data-step', 'chat-say');
  await expect(page.getByTestId('simple-bar')).toBeVisible();
  await expect(page.getByTestId('guide-card')).toBeFocused();
});

test('keyboard: renaming inline gives the focus back to the edit button', async ({ page, hlg }) => {
  await page.goto(hlg.url);
  const welcome = page.locator('[data-tour="welcome"]');
  const edit = welcome.getByRole('button', { name: 'Edit project name' });
  await edit.focus();
  await page.keyboard.press('Enter');
  await expect(welcome.getByRole('textbox', { name: 'Project name' })).toBeFocused();
  await page.keyboard.press('End');
  await page.keyboard.type(' 2');
  await page.keyboard.press('Enter');
  await expect(welcome.getByRole('heading', { level: 1 })).toHaveText(`${hlg.name} 2`);
  await expect(edit).toBeFocused();
});

test('an example card opens its graph', async ({ page, hlg }) => {
  await page.goto(hlg.url);
  const gallery = page.locator('[data-tour="welcome"]').getByRole('region', { name: 'Examples' });
  const card = gallery.locator('[data-graph="examples/hello-button"]');
  await expect(card).toBeVisible();
  await expect(card).toContainText('Hello button');
  await card.click();
  await expect(page.locator('[data-tour="graph:examples/hello-button"]')).toBeVisible();
});

test('New app graph creates a graph with an App node and opens it', async ({ page, hlg }) => {
  await page.goto(hlg.url);
  await page.locator('[data-tour="welcome"]').getByRole('button', { name: /^New app graph/ }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('textbox').fill('apps/visuals');
  await dialog.getByRole('button', { name: 'Create' }).click();
  await expect(page.locator('[data-tour="graph:apps/visuals"]')).toBeVisible();
  const types = await page.evaluate(
    () => (window as unknown as { __halugraph: { store: { getState(): { graphs: Record<string, { doc: { nodes: { type: string }[] } }> } } } }).__halugraph.store.getState().graphs['apps/visuals'].doc.nodes.map((n) => n.type),
  );
  expect(types).toEqual(['output']);
});

test('renaming the project inline is saved into .hlg', async ({ page, hlg }) => {
  await page.goto(hlg.url);
  const welcome = page.locator('[data-tour="welcome"]');
  await welcome.getByRole('button', { name: 'Edit project name' }).click();
  const name = welcome.getByRole('textbox', { name: 'Project name' });
  await name.fill('Renamed Synth 🎹');
  await name.press('Enter');
  await expect(welcome.getByRole('heading', { level: 1 })).toHaveText('Renamed Synth 🎹');
  await expect(welcome.getByTestId('welcome-unsaved')).toBeVisible();

  await welcome.getByRole('button', { name: 'Edit project description' }).click();
  const desc = welcome.getByRole('textbox', { name: 'Project description' });
  await desc.fill('A synth for the moon');
  await desc.press('Enter');

  await page.locator('[data-tour="save-button"]').click();
  await expect(welcome.getByTestId('welcome-unsaved')).toHaveCount(0);
  await expect.poll(async () => (await hlg.api.get('/api/project')).hlg).toMatchObject({ name: 'Renamed Synth 🎹', description: 'A synth for the moon' });
});

test('recent compiles on the welcome page', async ({ page, hlg }) => {
  await page.goto(hlg.url);
  const recent = page.locator('[data-tour="welcome"]').getByRole('region', { name: 'Recent compiles' });
  await expect(recent).toContainText('No compiles yet');
  const { compile } = await hlg.api.post('/api/compile', {});
  await expect(recent.locator(`[data-compile="${compile.id}"]`)).toContainText('Queued');
  await recent.locator(`[data-compile="${compile.id}"]`).click();
  await expect(page.locator('[data-tour="compiles"]')).toBeVisible();
});
