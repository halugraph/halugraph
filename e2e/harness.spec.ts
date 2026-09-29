/**
 * The `vg` fixture's browser wiring (fixtures.ts): pages start with the first-visit tutorial invitation
 * dismissed on the UI origin only, a stored tour survives reloads, and `tutorialInvitation: true` gives a
 * first-time visitor's context. The pure init script is unit-tested in src/server/e2e-project.test.ts.
 */
import { TUTORIAL_STORAGE_KEY, expect, test } from './fixtures';

const invitation = (page: import('@playwright/test').Page) => page.getByRole('region', { name: 'New to vibegraph?' });

test('by default no tutorial invitation shows, and the key is set on the UI origin only', async ({ page, vg }) => {
  await page.goto(vg.url);
  await page.waitForFunction(() => window.__vibegraph?.store.getState().ready === true);
  await expect(page.locator('[data-tour="statusbar"]')).toBeVisible();
  await expect(invitation(page)).toHaveCount(0);
  expect(await page.evaluate((k) => localStorage.getItem(k), TUTORIAL_STORAGE_KEY)).toBe('dismissed');

  // the preview origin's storage belongs to the builds: the fixture leaves it alone
  const preview = await page.context().newPage();
  await preview.goto(vg.previewBaseUrl);
  expect(await preview.evaluate((k) => localStorage.getItem(k), TUTORIAL_STORAGE_KEY)).toBeNull();
});

test('stored tutorial progress is never overwritten by the init script on reload', async ({ page, vg }) => {
  await page.goto(vg.url);
  await page.evaluate((k) => localStorage.setItem(k, 'done'), TUTORIAL_STORAGE_KEY);
  await page.reload();
  await page.waitForFunction(() => window.__vibegraph?.store.getState().ready === true);
  expect(await page.evaluate((k) => localStorage.getItem(k), TUTORIAL_STORAGE_KEY)).toBe('done');
  // a second page of the same context runs the init script too, before the app reads the key
  const again = await page.context().newPage();
  await again.goto(vg.url);
  await again.waitForFunction(() => window.__vibegraph?.store.getState().ready === true);
  expect(await again.evaluate((k) => localStorage.getItem(k), TUTORIAL_STORAGE_KEY)).toBe('done');
});

test.describe('with tutorialInvitation: true', () => {
  test.use({ tutorialInvitation: true });

  test('a fresh context sees the first-visit invitation', async ({ page, vg }) => {
    await page.goto(vg.url);
    await expect(invitation(page)).toBeVisible();
    expect(await page.evaluate((k) => localStorage.getItem(k), TUTORIAL_STORAGE_KEY)).toBeNull();
  });
});
