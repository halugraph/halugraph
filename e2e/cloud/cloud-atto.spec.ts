/**
 * *(atto view, spec §15.1, §15.3)* An atto program in the cloud: the check worker runs under the gateway's real policy, a file written in the
 * workspace reaches the page through the gateway's socket, and another user gets nothing.
 */
import { test as base, expect } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CLOUD_BROWSER_ARGS, cloudFixtures, recordCspViolations, type CloudFixtures } from '../cloud';
import { BROWSER_ARGS } from '../project';

const test = base.extend<CloudFixtures>(cloudFixtures);
test.use({ launchOptions: { args: [...BROWSER_ARGS, ...CLOUD_BROWSER_ARGS] } });
test.skip(process.platform === 'win32', 'cloud mode is Linux-only (spec §13); e2e/atto.spec.ts covers the view on every OS');

const SLOW = { timeout: 60_000 };
const PROGRAM = 'atto core 1\nunit env\n\nfn half(x)\n  return x / 2\n\nfn main()\n  do print(half(3.0))\n';

test('a program is checked and drawn in a hosted project, and is nobody else’s', async ({ page, context, cloud }) => {
  test.setTimeout(240_000);
  const violations = await recordCspViolations(context);
  await cloud.signIn(page, 'alice');
  const alice = await cloud.api('alice');
  await alice.createProject('synth');
  await alice.openProject('synth');
  await page.goto(`${cloud.origin}/alice/synth/`);
  await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true, null, SLOW);

  const dir = join(cloud.projectDir(1001, 'synth'), 'atto');
  mkdirSync(dir);
  writeFileSync(join(dir, 'env.atto'), PROGRAM);
  await expect.poll(() => page.evaluate(() => window.__halugraph!.store.getState().atto?.files.map((f) => f.name)), SLOW).toEqual(['env']);
  await page.evaluate(() => window.__halugraph!.workbench.openAtto('env'));
  const tab = page.locator('[data-tour="atto:env"]');
  await expect(tab.getByTestId('atto-view')).toBeVisible(SLOW);
  await expect(tab).not.toContainText('Finding the types');
  await expect(tab).not.toContainText('The checker broke down');
  // types are there: the worker's code came from the gateway and ran
  await expect(tab).toContainText('any fraction');
  expect(violations).toEqual([]);

  const bob = await cloud.api('bob');
  expect((await bob.get('/alice/synth/api/atto')).status).toBe(404);
});
