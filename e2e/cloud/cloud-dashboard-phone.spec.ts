/**
 * The dashboard on a phone (spec §13.6 "Phone layout", §13.11 "e2e"): a real gateway with the `process` backend and a touch
 * screen of 360×740 and 844×390 (held sideways).
 *
 *  - Every screen, the project menu and the New project dialog pass `scripts/phone-audit.mjs`: nothing wider than the screen,
 *    targets of 44 px, text fields of 16 px.
 *  - **New project** makes a project with taps only; Back closes the menu, the dialog and a screen, and never leaves the page;
 *    a tap beside the name in its row opens the project.
 *  - **Phone layout**: Never gives the desktop's page on the phone and Always the phone's page on a desktop, both over a
 *    reload, and each can be taken back there.
 */
import { test as base, expect, type BrowserContext, type Page } from '@playwright/test';
import { BROWSER_ARGS } from '../project';
import { CLOUD_BROWSER_ARGS, cloudFixtures, type CloudFixtures } from '../cloud';
import { phoneAudit } from '../../scripts/phone-audit.mjs';

const test = base.extend<CloudFixtures<BrowserContext>>(cloudFixtures);
test.use({ launchOptions: { args: [...BROWSER_ARGS, ...CLOUD_BROWSER_ARGS] } });
test.skip(process.platform === 'win32', 'cloud mode is Linux-only (spec §13); cloudPlatformProblem is tested on every OS');

const nav = (page: Page) => page.getByRole('navigation', { name: 'Screens' });
const tab = (page: Page, name: string) => nav(page).getByRole('button', { name: new RegExp(`^${name}`) });
/** Polled: a sheet or a dialog slides in first. */
const audited = (page: Page, what: string) => expect.poll(() => page.evaluate(phoneAudit), { message: what }).toEqual([]);
/** Back as a thumb presses it: after the layer that the last tap opened has its history entry. */
async function back(page: Page) {
  await expect.poll(() => page.evaluate(() => (history.state as { hlgDepth?: number } | null)?.hlgDepth ?? 0)).toBeGreaterThan(0);
  await page.goBack();
}

for (const [name, viewport] of [['upright', { width: 360, height: 740 }], ['sideways', { width: 844, height: 390 }]] as const) {
  test.describe(name, () => {
    test.use({ viewport, hasTouch: true, isMobile: true });

    test('screens, a new project with taps, Back, and one tap to open', async ({ page, cloud }) => {
      test.setTimeout(240_000);
      await cloud.signIn(page, 'alice', { returnPath: '/alice/' });
      await expect(page.getByText(/No projects yet/)).toBeVisible();
      for (const screen of ['Workspace', 'Settings', 'Projects']) {
        await tab(page, screen).tap();
        await expect(tab(page, screen)).toHaveAttribute('aria-current', /.+/);
        await audited(page, screen);
      }

      await page.getByRole('button', { name: 'New project', exact: true }).tap();
      const dialog = page.getByRole('dialog', { name: 'New project' });
      await expect(dialog).toBeVisible();
      await audited(page, 'New project');
      await back(page);
      await expect(dialog).toBeHidden();
      await expect(page).toHaveURL(`${cloud.origin}/alice/`);
      await page.getByRole('button', { name: 'New project', exact: true }).tap();
      await dialog.getByRole('textbox', { name: 'Project name' }).fill('thumbs');
      await dialog.getByRole('button', { name: 'Create' }).tap();
      const row = page.getByTestId('project-row').and(page.locator('[data-slug="thumbs"]'));
      await expect(row).toBeVisible({ timeout: 120_000 });
      await expect(dialog).toBeHidden();

      await row.getByRole('button', { name: 'More actions for thumbs' }).tap();
      await expect(page.getByRole('menuitem', { name: 'Rename…' })).toBeVisible();
      await audited(page, 'the project menu');
      await back(page);
      await expect(page.getByRole('menuitem')).toHaveCount(0);

      await tab(page, 'Settings').tap();
      await back(page);
      await expect(tab(page, 'Projects')).toHaveAttribute('aria-current', /.+/);
      await expect(page).toHaveURL(`${cloud.origin}/alice/`);

      const box = (await row.boundingBox())!;
      await row.tap({ position: { x: box.width * 0.7, y: box.height - 8 } });
      await page.waitForURL(`${cloud.origin}/alice/thumbs/`, { timeout: 120_000 });
    });

    test('Phone layout: Never is the desktop page, kept over a reload, and can be taken back', async ({ page, cloud }) => {
      await cloud.signIn(page, 'alice', { returnPath: '/alice/' });
      await tab(page, 'Settings').tap();
      await page.getByRole('radio', { name: 'Never' }).check();
      await expect(nav(page)).toHaveCount(0);
      await page.reload();
      await expect(page.getByRole('radio', { name: 'Never' })).toBeChecked();
      await expect(nav(page)).toHaveCount(0);
      await page.getByRole('radio', { name: 'Automatic' }).check();
      await expect(nav(page)).toBeVisible();
    });
  });
}

test.describe('a desktop', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('Phone layout: Always is the phone page, kept over a reload, and can be taken back', async ({ page, cloud }) => {
    await cloud.signIn(page, 'alice', { returnPath: '/alice/' });
    await expect(page.getByRole('radio', { name: 'Automatic' })).toBeChecked();
    await expect(nav(page)).toHaveCount(0);
    await page.getByRole('radio', { name: 'Always' }).check();
    await expect(nav(page)).toBeVisible();
    await page.reload();
    await tab(page, 'Settings').click();
    await page.getByRole('radio', { name: 'Automatic' }).check();
    await expect(nav(page)).toHaveCount(0);
  });
});
