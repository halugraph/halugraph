/**
 * Smoke test: real server + real UI build + the real python agent client.
 */
import { expect, test } from './fixtures';

test('the UI loads and shows the project name, the menu bar and the status bar', async ({ page, vg }) => {
  await page.goto(vg.url);
  const menubar = page.locator('[data-tour="menubar"]');
  await expect(menubar).toBeVisible();
  await expect(menubar).toContainText(vg.name);
  await expect(page.locator('[data-tour="statusbar"]')).toBeVisible();
  await expect(page).toHaveTitle(/vibegraph/i);
});

test('the python client can notify and the toast appears', async ({ page, vg }) => {
  await page.goto(vg.url);
  await expect(page.locator('[data-tour="menubar"]')).toBeVisible();
  const res = await vg.client(['notify', 'Hello from the agent ✨', '--level', 'success', '--title', 'Agent']);
  expect(res.code, res.stderr).toBe(0);
  expect(res.json.notification.message).toBe('Hello from the agent ✨');
  await expect(page.getByText('Hello from the agent ✨')).toBeVisible();
});

test('the server answers the fixture helpers (API + preview placeholder)', async ({ vg, request }) => {
  const project = await vg.api.get('/api/project');
  expect(project.root).toBe(vg.root);
  const preview = await request.get(`${vg.url}preview/latest/`);
  expect(preview.status()).toBe(404);
  expect(await preview.text()).toContain('Compile');
});
