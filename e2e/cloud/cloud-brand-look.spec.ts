/**
 * A brand's name and look in the sign-in page, the dashboard, the admin page and the editor (spec §13.18), on a laptop and on a phone,
 * dark and light: from the first frame (before any script or style of the page has loaded), without anything the CSP refuses, and with
 * halugraph's name only where a page names its version. The gateway wears the sample pack.
 */
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test as base, expect, type BrowserContext, type Page } from '@playwright/test';
import { packCopy } from '../../src/cloud/testing/samplePack';
import { BROWSER_ARGS } from '../project';
import { CLOUD_BROWSER_ARGS, cloudFixtures, recordCspViolations, type CloudFixtures } from '../cloud';

const SAMPLE = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'cloud', 'testing', 'samplePack');
const SLOW = { timeout: 45_000 };
/** From samplePack/brand.yaml. */
const LOOK = {
  dark: { editor: 'rgb(16, 20, 24)', accent: 'rgb(95, 181, 138)', onAccent: 'rgb(8, 19, 13)', page: 'rgb(12, 15, 19)', link: 'rgb(124, 201, 162)' },
  light: { editor: 'rgb(255, 255, 255)', accent: 'rgb(31, 107, 71)', onAccent: 'rgb(255, 255, 255)', page: 'rgb(246, 248, 249)', link: 'rgb(31, 107, 71)' },
};

const test = base.extend<CloudFixtures<BrowserContext>>(cloudFixtures);
test.use({ launchOptions: { args: [...BROWSER_ARGS, ...CLOUD_BROWSER_ARGS] }, cloudOptions: { auth: 'password', config: { brandDir: SAMPLE } } });
test.skip(process.platform === 'win32', 'cloud mode is Linux-only (spec §13); cloudPlatformProblem is tested on every OS');

const background = (page: Page) => page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor);
/** What a visitor can read, without the line about the version. */
const said = (page: Page) => page.evaluate(() => [document.title, document.body.innerText, ...[...document.querySelectorAll('[aria-label],[title]')].flatMap((e) => [e.getAttribute('aria-label') ?? '', e.getAttribute('title') ?? ''])].join('\n').replace(/Runs on halugraph \S+/g, ''));

for (const device of ['laptop', 'phone'] as const)
  for (const theme of ['dark', 'light'] as const)
    test.describe(`${device}, ${theme}`, () => {
      test.use(device === 'phone' ? { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, colorScheme: theme } : { viewport: { width: 1440, height: 900 }, colorScheme: theme });

      test('every page wears the brand from the first frame', async ({ page, context, cloud }, info) => {
        test.setTimeout(180_000);
        const violations = await recordCspViolations(context);
        const look = LOOK[theme];
        const alice = await cloud.api('alice');
        await alice.createProject('tones');
        await alice.openProject('tones');
        await context.addInitScript((t) => localStorage.setItem('halugraph.theme', t), theme);

        /** The page while none of its files has arrived. */
        const firstFrame = async (path: string) => {
          const bare = await context.newPage();
          await bare.route(/\/_\/(ui|dash)\//, (r) => r.abort());
          await bare.goto(`${cloud.origin}${path}`);
          expect(await background(bare), `${path}, first frame`).toBe(look.editor);
          expect(await bare.title()).toMatch(/Sample Studio/);
          await expect(bare.locator('link[rel="icon"]')).toHaveCount(2);
          await expect(bare.locator('link[rel="icon"][href^="data:"]')).toHaveCount(0);
          if (await bare.getByTestId('boot').count()) {
            await expect(bare.locator('.boot > svg')).toBeHidden();
            expect(await bare.evaluate(() => getComputedStyle(document.querySelector('.boot-bar')!, '::before').backgroundColor)).toBe(look.accent);
            await expect(bare.getByTestId('boot')).toHaveCSS('opacity', '1');
            await bare.screenshot({ path: info.outputPath('boot.png') });
          }
          await bare.close();
        };
        const branded = async (what: string) => {
          expect(await background(page), what).toBe(look.editor);
          expect(await said(page), what).not.toMatch(/halugraph(?!\.localhost)/i);
          await page.screenshot({ path: info.outputPath(`${what}.png`) });
        };

        await firstFrame('/_/signin');
        await page.goto(`${cloud.origin}/_/signin`);
        await expect(page.getByRole('heading', { name: 'Sign in to Sample Studio' })).toBeVisible();
        await expect(page).toHaveTitle('Sign in | Sample Studio');
        await expect(page.getByRole('img', { name: 'Sample Studio' })).toBeVisible();
        await page.getByLabel('Login').fill('alice');
        await page.getByLabel('Password').fill('x');
        await expect(page.getByRole('button', { name: 'Sign in' })).toHaveCSS('background-color', look.accent);
        await expect(page.getByRole('button', { name: 'Sign in' })).toHaveCSS('color', look.onAccent);
        await branded('sign-in');

        await cloud.signIn(page, 'alice', { returnPath: '/alice/' });
        await expect(page.getByTestId('project-row')).toBeVisible(SLOW);
        await expect(page).toHaveTitle('alice — Sample Studio');
        await branded('dashboard');
        await firstFrame('/alice/');
        await page.goto(`${cloud.origin}/_/admin/`);
        await expect(page).toHaveTitle('Admin — Sample Studio');
        await expect(page.getByRole('heading').first()).toBeVisible();

        await firstFrame('/alice/tones/');
        await page.goto(`${cloud.origin}/alice/tones/`);
        await expect(page.getByLabel('Message')).toBeVisible(SLOW);
        await expect(page).toHaveTitle(/ — Sample Studio$/);
        await branded('editor');

        // a page the project server draws itself, on the previews' own address
        const { previewBaseUrl } = (await alice.me()).projects.find((p: { slug: string }) => p.slug === 'tones');
        await page.goto(`${previewBaseUrl}latest/`);
        await expect(page.getByRole('heading', { name: 'Nothing built yet' })).toBeVisible(SLOW);
        await expect(page.getByRole('link', { name: 'Sample Studio' })).toHaveCSS('color', look.link);
        await expect(page.locator('body')).toHaveCSS('background-color', look.page);
        await page.screenshot({ path: info.outputPath('nothing-built.png') });
        expect(violations).toEqual([]);
      });
    });

const LONG = 'Northern Lights Creative Workshop Garden'; // 40 characters, the most there may be
for (const name of ['Sample Studio', LONG])
  test.describe(`the bars with the name "${name}"`, () => {
    test.use({
      cloudOptions: async ({}, use) => {
        const pack = await packCopy((yaml) => yaml.replace(/^name: .*$/m, `name: ${name}`).replace(/^wordmark:\n(?: +- .*\n)+/m, ''), { 'logo.svg': null });
        await use({ auth: 'password', config: { brandDir: pack.dir, signup: { open: true, limits: { quotaGb: 5 }, reservedLogins: [] } } as never });
        await pack.close();
      },
    });

    test('nothing is pushed out of the window, at any width', async ({ page, cloud }, info) => {
      test.setTimeout(180_000);
      const alice = await cloud.api('alice');
      await alice.createProject('tones');
      await alice.openProject('tones');
      /** Everything one can press in the bar stands in the window; the brand is there, as its icon at least. */
      const fits = async (bar: string, what: string) => {
        await expect(page.locator(bar)).toBeVisible(SLOW);
        const found = await page.evaluate((sel) => {
          const box = (e: Element) => e.getBoundingClientRect();
          const el = document.querySelector(sel)!;
          const outside = [...el.querySelectorAll('button, a, [role="button"]')].filter((e) => box(e).width > 0 && (box(e).right > innerWidth + 0.5 || box(e).left < 0)).map((e) => `${e.getAttribute('aria-label') ?? e.textContent} ends at ${box(e).right}`);
          const lockup = el.querySelector('[data-testid="lockup"]');
          return { outside, side: document.documentElement.scrollWidth - innerWidth, mark: lockup === null ? null : box(lockup).width >= 18 && lockup.getAttribute('title') };
        }, bar);
        expect(found, what).toEqual({ outside: [], side: 0, mark: name });
      };
      for (const path of ['/_/signin', '/_/signup'])
        for (const width of [360, 390, 700]) {
          await page.setViewportSize({ width, height: 800 });
          await page.goto(`${cloud.origin}${path}`);
          await fits('header', `${path} at ${width} px`);
        }
      await cloud.signIn(page, 'alice', { returnPath: '/alice/' });
      for (const width of [360, 390, 700, 1000]) {
        await page.setViewportSize({ width, height: 800 });
        await expect(page.getByTestId('project-row')).toBeVisible(SLOW);
        await fits('header', `the dashboard at ${width} px`);
        const login = page.getByTestId('account-login');
        await expect(login).toHaveText('alice');
        expect(await login.evaluate((e) => e.scrollWidth <= e.clientWidth), `the login at ${width} px`).toBe(true);
        await page.screenshot({ path: info.outputPath(`dashboard-${width}.png`) });
      }
      await page.evaluate(() => localStorage.setItem('halugraph.phone.v1', 'never'));
      await page.setViewportSize({ width: 1440, height: 800 });
      await page.goto(`${cloud.origin}/alice/tones/`);
      await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true, null, SLOW);
      for (const [view, bar, widths] of [['full', '[data-tour="menubar"]', [1440, 1100, 1000, 900, 780]], ['simple', '[data-testid="simple-bar"]', [1024, 768, 720, 700, 640, 500, 390]]] as const) {
        await page.evaluate((v) => void window.__halugraph!.runCommand(`view.${v}`), view);
        if (view === 'simple') {
          await page.getByTestId('view-full').waitFor();
          // everything the bar can hold: both parts, Save, Compile and the phone layout's button
          await page.evaluate(() => {
            const { workbench, store } = window.__halugraph!;
            store.setState((s) => ({ server: { ...s.server!, compiles: [{ id: '20260101T000000', state: 'succeeded', graph: 'main', requestedAt: '2026-01-01T00:00:00Z' }] as never } }));
            workbench.showPanel('preview');
            store.getState().updateGraph('main', (g) => ({ ...g, nodes: [...g.nodes, { id: 'more', type: 'ui/button', action: 'A big button', position: { x: 400, y: 300 }, inputs: [], outputs: [] }] }) as typeof g);
          });
          for (const part of ['part-graph', 'part-preview']) await expect(page.getByTestId(part)).toBeVisible();
          await expect(page.locator('[data-tour="compile-button"]')).toBeVisible();
        }
        for (const width of widths) {
          await page.setViewportSize({ width, height: 800 });
          await page.waitForTimeout(150);
          await page.screenshot({ path: info.outputPath(`${view}-${width}.png`) });
          await fits(bar, `the ${view} editor at ${width} px`);
        }
      }
    });
  });
