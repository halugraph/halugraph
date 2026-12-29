/**
 * Smoke test: real server + real UI build + the real python agent client.
 */
import { expect, test } from './fixtures';

test('the UI loads and shows the project name, the menu bar and the status bar', async ({ page, hlg }) => {
  await page.goto(hlg.url);
  const menubar = page.locator('[data-tour="menubar"]');
  await expect(menubar).toBeVisible();
  await expect(menubar).toContainText(hlg.name);
  await expect(page.locator('[data-tour="statusbar"]')).toBeVisible();
  await expect(page).toHaveTitle(/halugraph/i);
});

test('the python client can notify and the toast appears', async ({ page, hlg }) => {
  await page.goto(hlg.url);
  await expect(page.locator('[data-tour="menubar"]')).toBeVisible();
  const res = await hlg.client(['notify', 'Hello from the agent ✨', '--level', 'success', '--title', 'Agent']);
  expect(res.code, res.stderr).toBe(0);
  expect(res.json.notification.message).toBe('Hello from the agent ✨');
  await expect(page.getByLabel('Notifications', { exact: true }).getByText('Hello from the agent ✨')).toBeVisible();
  // and in the conversation, which is always on screen (spec §7.1)
  await expect(page.getByTestId('timeline-notification').getByText('Hello from the agent ✨')).toBeVisible();
});

test('the server answers the fixture helpers (API + preview placeholder)', async ({ hlg, request }) => {
  const project = await hlg.api.get('/api/project');
  expect(project.root).toBe(hlg.root);
  const preview = await request.get(`${hlg.url}preview/latest/`);
  expect(preview.status()).toBe(404);
  expect(await preview.text()).toContain('Compile');
});
