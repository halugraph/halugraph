/**
 * History panel (spec §7.5) in the real app: the git log with the initial commit, a new row after
 * every Save (HEAD marker, short sha that copies the full id), and Refresh for commits made outside.
 */
import { execFileSync } from 'node:child_process';
import type { Page } from '@playwright/test';
import { expect, test, type HlgProject } from './fixtures';

async function openHistory(page: Page, hlg: HlgProject) {
  await page.goto(hlg.url);
  await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true);
  await page.evaluate(() => window.__halugraph!.workbench.showPanel('history'));
  const panel = page.locator('[data-tour="history"]');
  await expect(panel).toBeVisible();
  return panel;
}

test('shows the initial commit, then the commit of a save (HEAD, copyable sha)', async ({ page, hlg, context }) => {
  const panel = await openHistory(page, hlg);
  const rows = panel.getByRole('listitem');
  await expect(rows.first()).toContainText('halugraph: initialize project');
  await expect(panel.getByText('Today')).toBeVisible();

  // An edit (setup), saved from the UI (under test).
  await page.evaluate(() => window.__halugraph!.store.getState().createGraph('sketch'));
  await page.locator('[data-tour="save-button"]').click();

  await expect(rows.first()).toContainText('Save: graphs sketch');
  await expect(rows).toHaveCount(2);
  const { commits } = await hlg.api.get('/api/history');
  await expect(rows.first()).toContainText(commits[0].short);
  await expect(rows.first()).toContainText('HEAD');
  await expect(rows.nth(1)).not.toContainText('HEAD');
  await expect(rows.first()).toContainText('just now');

  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await panel.getByRole('button', { name: `Copy commit id ${commits[0].short}` }).click();
  await expect(page.getByText(`Copied commit ${commits[0].short}`)).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(commits[0].sha);
});

test('saves from elsewhere appear live; Refresh picks up commits made in a terminal', async ({ page, hlg }) => {
  const panel = await openHistory(page, hlg);
  const rows = panel.getByRole('listitem');
  await expect(rows).toHaveCount(1);

  // A save through the API (e.g. another tab) is broadcast → the panel updates by itself.
  await hlg.api.post('/api/save', { graphs: { 'from-api': { description: 'x', nodes: [] } }, message: 'Saved from another tab' });
  await expect(rows.first()).toContainText('Saved from another tab');

  // A commit made with git directly is not broadcast: Refresh shows it.
  execFileSync('git', ['-c', 'user.name=Terminal Tester', '-c', 'user.email=tester@example.com', 'commit', '--allow-empty', '-m', 'Manual commit\n\nWith a body.'], {
    cwd: hlg.root,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await panel.getByRole('button', { name: 'Refresh history' }).click();
  await expect(rows.first()).toContainText('Manual commit');
  await expect(rows.first()).toContainText('Terminal Tester');
  await expect(rows).toHaveCount(3);
});
