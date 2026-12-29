/**
 * A new project's built app on halugraph.com's hosts (spec §8 Installable apps, §13.7, §13.13): the real starter, built, is
 * installable by Chromium's own verdict from its published address, two published apps are two installations, and the
 * private preview serves its manifest to its owner (the link's `use-credentials`). No service worker on either host.
 */
import { expect } from '@playwright/test';
import { CLOUD_BROWSER_ARGS } from '../cloud';
import { buildStarter, installVerdict, withInstallBrowser } from '../installableApp';
import { BROWSER_ARGS } from '../project';
import { SLOW, project, publishVia, seedBuild, test } from './preview-steps';

test.use({ launchOptions: { args: [...BROWSER_ARGS, ...CLOUD_BROWSER_ARGS] } });
test.skip(process.platform === 'win32', 'cloud mode is Linux-only (spec §13); cloudPlatformProblem is tested on every OS');

test('the starter, published and as the owner’s preview: no manifest errors, installable, one installation per project, no worker', async ({ cloud }) => {
  test.setTimeout(300_000);
  const { 'index.html': html, ...files } = buildStarter();
  const alice = await cloud.api('alice');
  const synth = await project(alice, 'synth');
  await alice.createProject('drums');
  for (const slug of ['synth', 'drums']) await seedBuild(cloud, alice, slug, '20261002-100000', html.toString('utf8'), files);
  const site = cloud.siteOrigin('alice');
  const urls = [await publishVia(alice, 'synth'), await publishVia(alice, 'drums')];
  expect(urls).toEqual([`${site}/synth/`, `${site}/drums/`]);

  await withInstallBrowser([...BROWSER_ARGS, ...CLOUD_BROWSER_ARGS], async (page) => {
    const verdict = async (url: string) => {
      await page.goto(url);
      await expect(page.getByRole('button', { name: 'Click me' })).toBeVisible(SLOW);
      expect(await page.evaluate(() => navigator.serviceWorker.getRegistrations().then((r) => r.length))).toBe(0);
      return installVerdict(page);
    };
    // published: anyone, without a session; each project is an app of its own
    for (const url of urls) expect(await verdict(url)).toMatchObject({ url: `${url}manifest.webmanifest`, errors: [], installability: [], appId: url });
    // the owner's preview: the manifest and its icons need the access cookie
    const preview = `${synth.previewBaseUrl}20261002-100000/`;
    await cloud.signIn(page, 'alice');
    expect(await verdict(preview)).toMatchObject({ url: `${preview}manifest.webmanifest`, errors: [], installability: [], appId: preview });
  });

  // still: a site host refuses a service worker's script
  const worker = await cloud.request({ host: cloud.siteHost('alice'), path: '/synth/manifest.webmanifest', headers: { 'service-worker': 'script' } });
  expect(worker.status).toBe(403);
});
