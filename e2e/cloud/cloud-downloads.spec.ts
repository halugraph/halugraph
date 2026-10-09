/**
 * *(installers)* The desktop downloads on the cloud's public pages (spec §13.14 Downloads, The landing page, The sign-in
 * page; §14.10 "Linux, e2e"): a real gateway (e2e/cloud.ts) serving a `dist/downloads/` folder made by
 * `src/cloud/gateway/downloadsTestKit.ts`, signed with a **test key** that reaches the gateway as
 * `HALUGRAPH_UPDATE_KEYS` (it runs from the sources with `insecure_dev`; never the release key).
 *
 *  - both sign-in kinds: the landing page shows **Run it on your computer** (Windows, macOS with its preview tag,
 *    Linux), then "or", then the page's one sign-in link; **Download for Windows** saves exactly the bytes the manifest
 *    names; **All downloads and checksums** opens `/_/download`, which lists every file with its SHA-256;
 *  - password mode: the landing page keeps the downloads, while `/_/signin` shows only the sign-in (no downloads card,
 *    no "or"; the Login field focused) — and signing in works; the dashboard's Workspace card then links **Run
 *    halugraph on your computer** to `/_/download`.
 *
 * The GitHub sign-in itself stays `cloud-login.spec.ts`'s (unchanged).
 */
import { test as base, expect, type Locator, type Page } from '@playwright/test';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BROWSER_ARGS } from '../project';
import { CLOUD_BROWSER_ARGS, cloudFixtures, type CloudFixtures, type StartCloudOptions } from '../cloud';
import { removeTreeSync } from '../../src/server/testSpawn';
import { REALISTIC_PACKAGE_SIZES, writeTestDownloads, type TestDownloads } from '../../src/cloud/gateway/downloadsTestKit';

type Fixtures = CloudFixtures & { downloads: TestDownloads; auth: 'github' | 'password' };

const test = base.extend<Fixtures>({
  ...cloudFixtures,
  auth: ['github', { option: true }],
  // the test's own signed set, in its own temp folder (removed after the test)
  downloads: async ({}, use) => {
    const dir = mkdtempSync(join(tmpdir(), 'hlg-e2e-downloads-'));
    try {
      await use(await writeTestDownloads(join(dir, 'downloads'), { sizes: REALISTIC_PACKAGE_SIZES }));
    } finally {
      removeTreeSync(dir);
    }
  },
  cloudOptions: async ({ downloads, auth }, use) => {
    await use({ auth, downloadsDir: downloads.dir, downloadKeys: downloads.key.key.publicKey } satisfies StartCloudOptions);
  },
});
test.use({ launchOptions: { args: [...BROWSER_ARGS, ...CLOUD_BROWSER_ARGS] } });
test.skip(process.platform === 'win32', 'cloud mode is Linux-only (spec §13); cloudPlatformProblem is tested on every OS');

const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');

/** `a` comes before `b` in the document. */
async function expectBefore(a: Locator, b: Locator): Promise<void> {
  const handle = await b.elementHandle();
  expect(await a.evaluate((x, y) => (x.compareDocumentPosition(y as Node) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0, handle)).toBe(true);
}

/** The landing page: h1, the downloads, "or", the one sign-in link — and the Windows link saves the manifest's bytes. */
async function landingPageDownloads(page: Page, url: string, d: TestDownloads, signIn: string): Promise<void> {
  const landing = await page.goto(url);
  expect(landing?.status()).toBe(200);
  const h1 = page.getByRole('heading', { name: 'halugraph' });
  await expect(h1).toBeVisible();
  const heading = page.getByRole('heading', { name: 'Run it on your computer' });
  const windows = page.getByRole('link', { name: 'Download for Windows' });
  const or = page.locator('p.or');
  const signInLink = page.getByRole('link', { name: signIn, exact: true });
  await expect(heading).toBeVisible();
  await expect(or).toHaveText('or');
  await expect(signInLink).toHaveCount(1);
  await expectBefore(h1, heading);
  await expectBefore(heading, windows);
  await expectBefore(windows, or);
  await expectBefore(or, signInLink);
  // the three platforms in the fixed order; macOS a preview; the one-liner names this site's install.sh
  await expect(page.locator('ul.platforms > li')).toHaveCount(3);
  expect(await page.locator('ul.platforms > li').evaluateAll((lis) => lis.map((li) => li.className))).toEqual(['windows', 'macos', 'linux']);
  await expect(page.locator('li.macos .tag')).toHaveText('preview — not yet tested on a Mac');
  await expect(page.locator('li.linux code.cmd')).toHaveText(`curl -fsSL ${url.replace(/\/+$/, '')}/install.sh | sh`);
  // nothing but the sign-in link is named "Sign in"
  expect(await page.getByRole('link', { name: /sign in/i }).count()).toBe(1);

  // Download for Windows: the bytes the manifest names
  const setup = d.files.find((f) => f.kind === 'windows-setup')!;
  const manifest = JSON.parse(d.manifestBytes.toString('utf8')) as { files: { kind: string; name: string; size: number; sha256: string }[] };
  const named = manifest.files.find((f) => f.kind === 'windows-setup')!;
  const [download] = await Promise.all([page.waitForEvent('download'), windows.click()]);
  expect(download.suggestedFilename()).toBe(setup.name);
  const saved = readFileSync((await download.path())!);
  expect([saved.length, sha256(saved)]).toEqual([named.size, named.sha256]);

  // All downloads and checksums → /_/download: every file with all 64 hex digits of its SHA-256
  await page.getByRole('link', { name: 'All downloads and checksums' }).click();
  await page.waitForURL((u) => u.pathname === '/_/download');
  await expect(page.getByRole('heading', { level: 1, name: 'Download halugraph' })).toBeVisible();
  await expect(page.getByRole('heading', { name: `Files of ${d.release}` })).toBeVisible();
  for (const f of d.files) await expect(page.locator('table.files')).toContainText(f.sha256);
  await expect(page.getByRole('link', { name: 'view the script' })).toHaveAttribute('href', '/install.sh');
}

test.describe('GitHub sign-in', () => {
  test.use({ auth: 'github' });

  test('the landing page: the downloads first, "or", the one sign-in link; Download for Windows saves the manifest\'s bytes; /_/download lists every checksum', async ({ page, cloud, downloads }) => {
    await landingPageDownloads(page, cloud.url, downloads, 'Sign in with GitHub');
  });

  test('down to 360 px nothing scrolls sideways: the landing page and /_/download stack their platforms and tables', async ({ page, cloud }) => {
    await page.setViewportSize({ width: 360, height: 780 });
    for (const path of ['', '_/download']) {
      expect((await page.goto(`${cloud.url}${path}`))?.status()).toBe(200);
      const [scroll, client] = await page.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.clientWidth]);
      expect(scroll, path || '/').toBeLessThanOrEqual(client);
      // one column: the platforms are stacked
      const xs = await page.locator('ul.platforms > li').evaluateAll((lis) => lis.map((li) => Math.round(li.getBoundingClientRect().left)));
      expect(new Set(xs).size, path || '/').toBe(1);
    }
  });
});

test.describe('password sign-in', () => {
  test.use({ auth: 'password' });

  test('the landing page in the same order, saying "Sign in" and never GitHub', async ({ page, cloud, downloads }) => {
    await landingPageDownloads(page, cloud.url, downloads, 'Sign in');
    await page.goto(cloud.url);
    await expect(page.locator('body')).not.toContainText('GitHub');
  });

  test('/_/signin shows only the sign-in — no downloads, no "or", Login focused — while the landing page keeps them; signing in works; the Workspace card links /_/download', async ({ page, cloud }) => {
    await page.goto(cloud.url);
    await expect(page.getByRole('heading', { name: 'Run it on your computer' })).toBeVisible();
    await page.getByRole('link', { name: 'Sign in', exact: true }).click();
    await page.waitForURL((u) => u.pathname === '/_/signin');
    const title = page.getByRole('heading', { name: 'Sign in to halugraph' });
    await expect(title).toBeVisible();
    await expect(page.getByLabel('Login', { exact: true })).toBeFocused();
    // nothing of the downloads: no card, no heading, no link, no one-liner, no divider — and no data block in the page
    await expect(page.getByTestId('downloads')).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Run it on your computer' })).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Download for Windows' })).toHaveCount(0);
    await expect(page.getByText(`curl -fsSL ${cloud.origin}/install.sh | sh`)).toHaveCount(0);
    await expect(page.getByRole('separator')).toHaveCount(0);
    expect(await page.locator('#hlg-downloads').count()).toBe(0);
    // exactly one thing named "Sign in": the button
    await expect(page.getByRole('button', { name: /sign in/i })).toHaveCount(1);
    await expect(page.getByRole('link', { name: /sign in/i })).toHaveCount(0);

    // signing in works
    await page.getByLabel('Login', { exact: true }).fill('alice');
    await page.getByLabel('Password', { exact: true }).fill('alice-demo');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.waitForURL((u) => u.pathname === '/alice/');
    const workspace = page.getByTestId('workspace');
    await expect(workspace).toBeVisible({ timeout: 30_000 });
    const link = workspace.getByRole('link', { name: 'Run halugraph on your computer' });
    await expect(link).toHaveAttribute('href', '/_/download');
    await link.click();
    await page.waitForURL((u) => u.pathname === '/_/download');
    await expect(page.getByRole('heading', { level: 1, name: 'Download halugraph' })).toBeVisible();
  });
});
