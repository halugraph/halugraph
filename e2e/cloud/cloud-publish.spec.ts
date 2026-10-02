/**
 * Published sites in the browser (spec §13.13, §13.11 "e2e"): a real gateway with the `process` backend and the
 * harness's publish domain — alice's sites on `http://alice.hlgpub.localhost:<port>` (`cloud.siteOrigin`), a site of
 * its own, apart from `hlg.localhost` and the previews.
 *
 *  - From the project page: a compile by the fake MCP agent → **Publish** → the dialog (the address, the build it
 *    shows, **Make this my default site**) → the site opens in a new tab on alice's host with no console error; the
 *    status bar says Published; a site page cannot read the halugraph API with the visitor's cookies and keeps no
 *    cookie; the default answers at `/`; **Unpublish…** (confirmed) → the address answers 404 at once.
 *  - From the dashboard: the project row links the site; **Published site…** → Copy link, the default switch (the host's
 *    `/` follows), **Unpublish…** → 404.
 *  - From the admin page: **Unpublish** with a reason takes another user's site down (quarantined), **Block
 *    publishing** takes all of them offline and refuses publishing, **Unblock** brings them back.
 *
 * Every page runs under the gateway's real CSP and fails the test on a violation (`preview-steps.ts`'s `csp` fixture).
 */
import { expect, type BrowserContext, type Page } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BROWSER_ARGS } from '../project';
import { CLOUD_BROWSER_ARGS, type Cloud, type CloudApiSession } from '../cloud';
import { HEADING, SLOW, compile, connectAgent, openUi, project, test, userIdOf } from './preview-steps';

test.use({ launchOptions: { args: [...BROWSER_ARGS, ...CLOUD_BROWSER_ARGS] } });
test.skip(process.platform === 'win32', 'cloud mode is Linux-only (spec §13); cloudPlatformProblem is tested on every OS');

const NOT_FOUND = 'Not found — there is nothing at this address.';

/** A succeeded compile `id` of `slug` written into the user's home (setup, not under test: no agent needed). */
async function seedBuild(cloud: Cloud, s: CloudApiSession, slug: string, id: string, html: string): Promise<void> {
  const dir = cloud.projectDir(await userIdOf(s), slug);
  mkdirSync(join(dir, 'agents', 'compiles', id), { recursive: true });
  writeFileSync(join(dir, 'agents', 'compiles', id, 'compile.json'), JSON.stringify({ id, graph: 'main', requestedAt: '2026-10-02T10:00:00.000Z', state: 'succeeded', finishedAt: '2026-10-02T10:00:01.000Z' }));
  mkdirSync(join(dir, 'agents', 'compiles', 'build', id), { recursive: true });
  writeFileSync(join(dir, 'agents', 'compiles', 'build', id, 'index.html'), html);
}

/** Publish through the API (setup) and wait for it → the site's URL. */
async function publishVia(s: CloudApiSession, slug: string, compile = 'latest'): Promise<string> {
  const r = await s.post(`/_/api/projects/${slug}/publish`, { compile });
  expect(r.status, r.text).toBe(202);
  const op = await s.finished(`/_/api/operations/${r.json().operation.id}`);
  expect(op.state, JSON.stringify(op.error)).toBe('done');
  return op.site.url as string;
}

/** What a site host answers `path` (node-side, no cookie). */
const siteStatus = async (cloud: Cloud, login: string, path: string) => (await cloud.request({ host: cloud.siteHost(login), path })).status;

/** Console errors and uncaught exceptions of every page `context` opens from now on, by page URL. */
function recordPageErrors(context: BrowserContext): () => string[] {
  const errors: string[] = [];
  const watch = (p: Page) => {
    p.on('console', (m) => {
      if (m.type() === 'error') errors.push(`${p.url()}: ${m.text()}`);
    });
    p.on('pageerror', (e) => errors.push(`${p.url()}: ${e.message}`));
  };
  context.on('page', watch);
  return () => errors;
}

test('publish from the project page: the dialog, the site on alice’s own host, the default at /, unpublish → 404', async ({ page, context, cloud }) => {
  test.setTimeout(300_000);
  const alice = await cloud.api('alice');
  await project(alice, 'synth');
  const dir = cloud.projectDir(await userIdOf(alice), 'synth');
  const origin = cloud.siteOrigin('alice');
  expect(origin).toBe(`http://alice.hlgpub.localhost:${cloud.port}`);
  await cloud.signIn(page, 'alice');
  await openUi(page, cloud, 'synth');
  const agent = await connectAgent(page, cloud, dir);
  let id: string;
  try {
    id = await compile(page, agent);
  } finally {
    await agent.stop();
  }

  // the toolbar's Publish → the dialog: the address, the build it shows (the one just made), the default switch
  const button = page.getByTestId('publish-button');
  await expect(button).toBeEnabled(SLOW);
  await button.click();
  const dialog = page.getByTestId('publish-dialog');
  await expect(dialog).toHaveAttribute('data-state', 'not-published');
  await expect(dialog.getByTestId('publish-address')).toHaveValue(`${origin}/synth/`);
  await expect(dialog.getByTestId('publish-build')).toHaveValue(id);
  await expect(dialog).toContainText(`All your published projects share ${origin}`);
  await dialog.getByTestId('publish-default').check();
  const sent = page.waitForRequest((r) => r.method() === 'POST' && new URL(r.url()).pathname === '/_/api/projects/synth/publish');
  await dialog.getByTestId('publish-submit').click();
  expect((await sent).postDataJSON()).toEqual({ compile: id, makeDefault: true }); // the id it showed, never "latest"
  await expect(dialog).toHaveAttribute('data-state', 'published', SLOW);
  await expect(dialog.getByTestId('publish-facts')).toContainText(`Build ${id}`);
  const status = page.getByTestId('status-site');
  await expect(status).toBeVisible();
  await expect(status).toHaveAttribute('href', `${origin}/synth/`);

  // Open: a new tab on alice's host shows the build, with no console error
  const errors = recordPageErrors(context);
  const [tab] = await Promise.all([context.waitForEvent('page'), dialog.getByTestId('publish-open').click()]);
  await expect(tab.locator('h1')).toHaveText(HEADING, SLOW);
  expect(tab.url()).toBe(`${origin}/synth/`);
  expect(errors()).toEqual([]);
  // a published page is another site: it cannot read the halugraph API with the visitor's session, and keeps no cookie
  const api = await tab.evaluate(async (u) => {
    try {
      const r = await fetch(u, { credentials: 'include' });
      return `read ${r.status}: ${(await r.text()).slice(0, 80)}`;
    } catch (e) {
      return `refused: ${(e as Error).name}`;
    }
  }, `${cloud.origin}/_/api/me`);
  expect(api).toBe('refused: TypeError');
  expect(await tab.evaluate(() => document.cookie)).toBe('');
  errors().splice(0); // (the refused fetch's own CORS messages)
  // the default: the same build at the host's /
  await tab.goto(`${origin}/`);
  await expect(tab.locator('h1')).toHaveText(HEADING);
  expect(errors()).toEqual([]);

  // Unpublish… (confirmed) → gone at once
  await dialog.getByTestId('publish-unpublish').click();
  const confirm = page.getByRole('dialog', { name: 'Unpublish synth?' });
  await expect(confirm).toContainText(`${origin}/synth/`);
  await confirm.getByRole('button', { name: 'Unpublish', exact: true }).click();
  await expect(dialog).toHaveAttribute('data-state', 'not-published', SLOW);
  await expect(status).toHaveCount(0);
  await tab.goto(`${origin}/synth/`);
  await expect(tab.locator('body')).toContainText(NOT_FOUND);
  expect(await siteStatus(cloud, 'alice', '/synth/')).toBe(404);
  expect(await siteStatus(cloud, 'alice', '/')).toBe(404);
});

test('the dashboard: the project row links the site; Published site… copies the link, sets the default, unpublishes', async ({ page, context, cloud }) => {
  test.setTimeout(240_000);
  const alice = await cloud.api('alice');
  await alice.createProject('synth');
  await seedBuild(cloud, alice, 'synth', '20261002-100000', '<!doctype html><meta charset="utf-8"><title>synth</title><h1>Published synth ✨</h1>\n');
  const url = await publishVia(alice, 'synth');
  const origin = cloud.siteOrigin('alice');
  expect(url).toBe(`${origin}/synth/`);
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: cloud.origin });

  await cloud.signIn(page, 'alice');
  const projects = page.getByRole('region', { name: 'Projects' });
  const row = projects.locator('[data-testid="project-row"][data-slug="synth"]');
  await expect(row.getByTestId('project-site-link')).toHaveAttribute('href', url, SLOW);
  await expect(row.getByTestId('project-site-link')).toHaveAttribute('rel', 'noopener noreferrer');

  await row.getByRole('button', { name: 'More actions for synth' }).click();
  await page.getByRole('menu', { name: 'Actions for synth' }).getByRole('menuitem', { name: 'Published site…' }).click();
  const dialog = page.getByTestId('site-dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('textbox', { name: 'Address' })).toHaveValue(url);
  await dialog.getByRole('button', { name: 'Copy link' }).click();
  await expect(page.getByText('Link copied')).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(url);

  // the default switch: applied at once — the host's / serves the project
  expect(await siteStatus(cloud, 'alice', '/')).toBe(200); // (no default: the index of alice's sites)
  const sw = dialog.getByTestId('site-default').getByRole('switch');
  await sw.click(); // (applied through the API first, then checked)
  await expect(sw).toBeChecked(SLOW);
  await expect.poll(async () => (await cloud.request({ host: cloud.siteHost('alice'), path: '/' })).text).toContain('Published synth ✨');
  expect((await alice.me()).publish.defaultProjectId).toBe((await alice.me()).projects.find((p: { slug: string }) => p.slug === 'synth').id);

  // Unpublish… → confirmed → 404 at once; the row no longer links it
  await dialog.getByTestId('site-unpublish').click();
  await page.getByRole('dialog', { name: 'Unpublish synth?' }).getByRole('button', { name: 'Unpublish', exact: true }).click();
  await expect.poll(() => siteStatus(cloud, 'alice', '/synth/')).toBe(404);
  expect(await siteStatus(cloud, 'alice', '/')).toBe(404);
  await page.keyboard.press('Escape');
  await expect(row.getByTestId('project-site-link')).toHaveCount(0);
});

test('the admin page: Unpublish with a reason takes another user’s site down; Block publishing takes them all offline and refuses publishing; Unblock brings them back', async ({ page, cloud }) => {
  test.setTimeout(240_000);
  const bob = await cloud.api('bob');
  await bob.createProject('drums');
  await bob.createProject('bass');
  await seedBuild(cloud, bob, 'drums', '20261002-100000', '<!doctype html><meta charset="utf-8"><h1>drums</h1>\n');
  await seedBuild(cloud, bob, 'bass', '20261002-100000', '<!doctype html><meta charset="utf-8"><h1>bass</h1>\n');
  await publishVia(bob, 'drums');
  await publishVia(bob, 'bass');
  expect(await siteStatus(cloud, 'bob', '/drums/')).toBe(200);

  await cloud.signIn(page, 'alice', { returnPath: '/_/admin/' });
  await page.waitForURL(`${cloud.origin}/_/admin/`);
  const card = page.getByTestId('admin-sites');
  const drums = card.locator('[data-testid="admin-site"][data-login="bob"][data-slug="drums"]');
  await expect(drums).toBeVisible(SLOW);
  await expect(drums.getByRole('link')).toHaveAttribute('rel', 'noopener noreferrer');

  // Unpublish, with a reason → quarantined; the owner's site is gone at once
  await drums.getByTestId('admin-site-unpublish').click();
  const confirm = page.getByRole('dialog', { name: /^Unpublish .*drums/ });
  await confirm.getByRole('textbox', { name: /^Reason/ }).fill('a phishing page');
  await confirm.getByRole('button', { name: 'Unpublish', exact: true }).click();
  await expect.poll(() => siteStatus(cloud, 'bob', '/drums/')).toBe(404);
  await expect(card.locator('[data-testid="admin-site"][data-login="bob"][data-slug="drums"]')).toContainText(/taken down until/, SLOW);

  // Block publishing → bass offline, publishing refused; Unblock → back
  const bass = card.locator('[data-testid="admin-site"][data-login="bob"][data-slug="bass"]');
  await bass.getByTestId('admin-site-block').click();
  const block = page.getByRole('dialog', { name: 'Block bob?' });
  await block.getByRole('textbox', { name: /^Reason/ }).fill('abuse report');
  await block.getByRole('button', { name: 'Block publishing', exact: true }).click();
  await expect.poll(() => siteStatus(cloud, 'bob', '/bass/')).toBe(404);
  const refused = await bob.post('/_/api/projects/bass/publish', { compile: 'latest' });
  expect(refused.status).toBe(403);
  expect(refused.json().code).toBe('publish-blocked');
  // (Unblock lifts a takedown's block: no confirmation, refused only when its audit line cannot be written)
  await card.getByTestId('admin-site-blocks').getByTestId('admin-site-block').click();
  await expect.poll(() => siteStatus(cloud, 'bob', '/bass/')).toBe(200);
});
