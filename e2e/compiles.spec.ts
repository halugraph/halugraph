/**
 * Compiles panel (spec §7.5): a scripted fake agent builds a compile → the panel shows it succeeded, its
 * Preview action shows the build in the Preview panel; Cancel (after confirming) reaches the agent as a
 * `cancel` event; Delete compile (after confirming) removes an old compile's folders.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { expect, test, type HlgProject } from './fixtures';

async function showPanel(page: Page, id: string) {
  await page.evaluate((panel) => (window as unknown as { __halugraph: { workbench: { showPanel(id: string): void } } }).__halugraph.workbench.showPanel(panel), id);
}

/** Queue a compile from the API side and let the fake agent pick it up; returns the compile event. */
async function requestAndPickUp(hlg: HlgProject) {
  const { compile } = await hlg.api.post('/api/compile', {});
  const got = await hlg.client(['wait', '--timeout', '10']);
  expect(got.code, got.stderr).toBe(0);
  expect(got.json).toMatchObject({ type: 'compile', compileId: compile.id });
  return got.json as { compileId: string; paths: { build: string } };
}

test('a compile the agent finishes shows as succeeded and previews from the panel', async ({ page, hlg }) => {
  await page.goto(hlg.url);
  await showPanel(page, 'compiles');
  const panel = page.locator('[data-tour="compiles"]');
  await expect(panel.getByTestId('compiles-empty')).toBeVisible();

  const ev = await requestAndPickUp(hlg);
  const id = ev.compileId;
  const row = panel.getByTestId(`compile-row-${id}`);
  await expect(row).toContainText('Queued');

  expect((await hlg.client(['compile', 'start', id])).code).toBe(0);
  expect((await hlg.client(['compile', 'progress', id, 'Writing node modules ✨', '--progress', '0.4'])).code).toBe(0);
  await expect(row).toContainText('Running');
  await expect(row).toContainText('Writing node modules ✨');
  await expect(row).toContainText('40%');

  const build = join(hlg.root, ev.paths.build);
  mkdirSync(build, { recursive: true });
  writeFileSync(join(build, 'index.html'), '<!doctype html><title>built</title><h1>Hello from compiles ✨</h1>');
  const done = await hlg.client(['compile', 'done', id, '--summary', 'the compiles test app']);
  expect(done.code, done.stderr).toBe(0);

  await expect(row).toContainText('Succeeded');
  await expect(row).toContainText('the compiles test app');

  await row.getByRole('button', { name: `Preview build ${id}` }).click();
  const preview = page.locator('[data-tour="preview"]');
  await expect(preview).toBeVisible();
  await expect(preview.getByRole('combobox', { name: 'Build' })).toContainText(id);
  const project = await hlg.api.get('/api/project');
  const expected = new URL(`/preview/${id}/`, project.previewBaseUrl).href;
  await expect(preview.getByRole('textbox', { name: 'Preview URL' })).toHaveValue(expected);
  await expect(page.frameLocator('[data-tour="preview"] iframe[title="App preview"]').locator('h1')).toHaveText('Hello from compiles ✨');
  await expect(row).toHaveAttribute('data-previewing', 'true');

  // "open in a new tab" goes to the build on the preview origin
  await showPanel(page, 'compiles');
  const popup = page.context().waitForEvent('page');
  await row.getByRole('button', { name: `Open build ${id} in a new tab` }).click();
  const tab = await popup;
  await expect(tab.locator('h1')).toHaveText('Hello from compiles ✨');
  expect(tab.url()).toBe(expected);
});

test('the newest build is marked as the one the Preview shows while it follows "latest"', async ({ page, hlg }) => {
  await page.goto(hlg.url);
  await showPanel(page, 'compiles');
  const panel = page.locator('[data-tour="compiles"]');
  const ids: string[] = [];
  for (const title of ['one', 'two']) {
    const ev = await requestAndPickUp(hlg);
    const build = join(hlg.root, ev.paths.build);
    mkdirSync(build, { recursive: true });
    writeFileSync(join(build, 'index.html'), `<!doctype html><h1>${title}</h1>`);
    expect((await hlg.client(['compile', 'done', ev.compileId])).code).toBe(0);
    ids.push(ev.compileId);
  }
  await expect(panel.getByTestId(`compile-row-${ids[1]}`)).toHaveAttribute('data-previewing', 'true');
  await expect(panel.getByTestId(`compile-row-${ids[0]}`)).toHaveAttribute('data-previewing', 'false');
});

test('Cancel in the Compiles panel asks first and reaches the agent as a cancel event', async ({ page, hlg }) => {
  await page.goto(hlg.url);
  await showPanel(page, 'compiles');
  const panel = page.locator('[data-tour="compiles"]');
  const ev = await requestAndPickUp(hlg);
  expect((await hlg.client(['compile', 'start', ev.compileId])).code).toBe(0);
  const row = panel.getByTestId(`compile-row-${ev.compileId}`);
  await expect(row).toContainText('Running');

  await row.getByRole('button', { name: `Cancel compile ${ev.compileId}` }).click();
  const confirm = page.getByRole('dialog');
  await expect(confirm).toContainText(`Cancel compile ${ev.compileId}?`);
  await confirm.getByRole('button', { name: 'Cancel compile' }).click();

  const cancel = await hlg.client(['wait', '--timeout', '10']);
  expect(cancel.json).toMatchObject({ type: 'cancel', compileId: ev.compileId });
  await expect(row).toContainText('Cancelled');
  await expect(row.getByRole('button', { name: `Cancel compile ${ev.compileId}` })).toHaveCount(0);
});

test('a problem\'s compile chip opens Compiles at that compile, even when a filter hid it', async ({ page, hlg }) => {
  await page.goto(hlg.url);
  await showPanel(page, 'compiles');
  const panel = page.locator('[data-tour="compiles"]');
  const ev = await requestAndPickUp(hlg);
  expect((await hlg.client(['error', 'The oscillator module did not typecheck', '--graph', 'main', '--compile', ev.compileId])).code).toBe(0);
  expect((await hlg.client(['compile', 'done', ev.compileId, '--failed', '--summary', 'type errors'])).code).toBe(0);
  const row = panel.getByTestId(`compile-row-${ev.compileId}`);
  await expect(row).toContainText('Failed');
  await panel.getByRole('group', { name: 'Filter compiles by state' }).getByRole('button', { name: /Succeeded/ }).click();
  await expect(row).toHaveCount(0);

  await showPanel(page, 'problems');
  const problem = page.locator('[data-tour="problems"]').getByRole('treeitem').filter({ hasText: 'The oscillator module did not typecheck' });
  await problem.getByRole('button', { name: `Show compile ${ev.compileId}` }).click();
  await expect(row).toBeVisible();
  await expect(row).toHaveAttribute('data-focused', 'true');
  await expect(row).toHaveAttribute('data-focused', 'false'); // the highlight fades after a moment
});

test('filters and the folder path', async ({ page, hlg, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto(hlg.url);
  await showPanel(page, 'compiles');
  const panel = page.locator('[data-tour="compiles"]');
  const ev = await requestAndPickUp(hlg);
  expect((await hlg.client(['compile', 'done', ev.compileId, '--failed', '--summary', 'tsc exploded'])).code).toBe(0);
  const row = panel.getByTestId(`compile-row-${ev.compileId}`);
  await expect(row).toContainText('Failed');
  await expect(row).toContainText('tsc exploded');

  const filters = panel.getByRole('group', { name: 'Filter compiles by state' });
  await filters.getByRole('button', { name: /Succeeded/ }).click();
  await expect(panel.getByText('No succeeded compiles')).toBeVisible();
  await filters.getByRole('button', { name: /Failed/ }).click();
  await expect(row).toBeVisible();

  await row.getByRole('button', { name: `Copy folder path of ${ev.compileId}` }).click();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  // the server's own separator (the server runs on this machine): backslashes on Windows, / elsewhere
  expect(copied).toBe(join(hlg.root, 'agents', 'compiles', ev.compileId));
});

/** True when a click at the centre of `button` would really land on it (nothing floats over it). */
async function reachable(page: Page, name: string): Promise<boolean> {
  return page.getByRole('button', { name, exact: true }).evaluate((el) => {
    const r = el.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return !!hit && (el === hit || el.contains(hit));
  });
}

for (const viewport of [
  { width: 1600, height: 1000 },
  { width: 1280, height: 760 },
]) {
  test(`success toasts never cover the row actions (${viewport.width}×${viewport.height})`, async ({ page, hlg }) => {
    await page.setViewportSize(viewport);
    await page.goto(hlg.url);
    await showPanel(page, 'compiles');
    const panel = page.locator('[data-tour="compiles"]');
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) {
      const ev = await requestAndPickUp(hlg);
      const build = join(hlg.root, ev.paths.build);
      mkdirSync(build, { recursive: true });
      writeFileSync(join(build, 'index.html'), `<!doctype html><h1>build ${i}</h1>`);
      expect((await hlg.client(['compile', 'done', ev.compileId, '--summary', `build ${i}`])).code).toBe(0);
      ids.push(ev.compileId);
      await expect(panel.getByTestId(`compile-row-${ev.compileId}`)).toContainText('Succeeded');
    }
    const stack = page.getByLabel('Notifications');
    await expect(stack.getByRole('status').first()).toBeVisible();
    for (const id of ids) {
      for (const name of [`Preview build ${id}`, `Open build ${id} in a new tab`, `Copy folder path of ${id}`]) {
        await expect.poll(() => reachable(page, name), { message: `${name} is covered by a toast`, timeout: 2000 }).toBe(true);
      }
    }
    // the toasts are still up (the actions were not freed by the toasts auto-hiding)
    await expect(stack.getByRole('status').first()).toBeVisible();
  });
}

test('Delete compile removes an old compile (its row and folders); the latest build cannot be deleted', async ({ page, hlg }) => {
  await page.goto(hlg.url);
  await showPanel(page, 'compiles');
  const panel = page.locator('[data-tour="compiles"]');
  const ids: string[] = [];
  for (const title of ['old', 'new']) {
    const ev = await requestAndPickUp(hlg);
    mkdirSync(join(hlg.root, ev.paths.build), { recursive: true });
    writeFileSync(join(hlg.root, ev.paths.build, 'index.html'), `<!doctype html><h1>${title}</h1>`);
    expect((await hlg.client(['compile', 'done', ev.compileId])).code).toBe(0);
    ids.push(ev.compileId);
  }
  const [oldId, newId] = ids;
  const oldRow = panel.getByTestId(`compile-row-${oldId}`);
  const newRow = panel.getByTestId(`compile-row-${newId}`);
  await expect(newRow).toContainText('Succeeded');
  await expect(newRow.getByRole('button', { name: `Delete compile ${newId}` })).toBeDisabled();

  await oldRow.getByRole('button', { name: `Delete compile ${oldId}` }).click();
  const confirm = page.getByRole('dialog');
  await expect(confirm).toContainText(`Delete compile ${oldId}?`);
  await confirm.getByRole('button', { name: 'Delete compile' }).click();
  await expect(oldRow).toHaveCount(0);
  await expect(newRow).toBeVisible();
  expect(existsSync(join(hlg.root, 'agents/compiles', oldId))).toBe(false);
  expect(existsSync(join(hlg.root, 'agents/compiles/build', oldId))).toBe(false);
  expect((await hlg.api.get('/api/compiles')).compiles.map((c: { id: string }) => c.id)).toEqual([newId]);
  // a reload shows the same (the server forgot it, not just the page)
  await page.reload();
  await showPanel(page, 'compiles');
  await expect(panel.getByTestId(`compile-row-${newId}`)).toBeVisible();
  await expect(panel.getByTestId(`compile-row-${oldId}`)).toHaveCount(0);
});

test('Delete old compiles… lists what goes and deletes exactly that', async ({ page, hlg }) => {
  await page.goto(hlg.url);
  await showPanel(page, 'compiles');
  const panel = page.locator('[data-tour="compiles"]');
  const failed = await requestAndPickUp(hlg);
  expect((await hlg.client(['compile', 'done', failed.compileId, '--failed', '--summary', 'broke'])).code).toBe(0);
  const ok = await requestAndPickUp(hlg);
  mkdirSync(join(hlg.root, ok.paths.build), { recursive: true });
  writeFileSync(join(hlg.root, ok.paths.build, 'index.html'), '<!doctype html><h1>ok</h1>');
  expect((await hlg.client(['compile', 'done', ok.compileId])).code).toBe(0);
  await expect(panel.getByTestId(`compile-row-${ok.compileId}`)).toContainText('Succeeded');

  // the rendered label reads as words (a flex item used to swallow the space: "Delete oldcompiles…")
  expect(await panel.getByRole('button', { name: 'Delete old compiles…' }).evaluate((el) => (el as HTMLElement).innerText.trim())).toBe('Delete old compiles…');
  await panel.getByRole('button', { name: 'Delete old compiles…' }).click();
  const confirm = page.getByRole('dialog');
  await expect(confirm).toContainText('Delete old compiles?');
  await expect(confirm).toContainText(failed.compileId);
  await expect(confirm).not.toContainText(ok.compileId);
  await confirm.getByRole('button', { name: 'Delete 1 compile' }).click();
  await expect(panel.getByTestId(`compile-row-${failed.compileId}`)).toHaveCount(0);
  await expect(panel.getByTestId(`compile-row-${ok.compileId}`)).toBeVisible();
  expect(existsSync(join(hlg.root, 'agents/compiles', failed.compileId))).toBe(false);
  await expect(panel.getByRole('button', { name: 'Delete old compiles…' })).toBeDisabled();
});
