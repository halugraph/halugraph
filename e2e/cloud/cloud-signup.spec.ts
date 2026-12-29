/**
 * Sign-up with a CD-Key (spec §13.3 "Sign-up with a CD-Key") in a real browser: a gateway with `auth: password` and `signup:`
 * (e2e/cloud.ts), its keys made in the store as `halugraph-cloud cdkeys create` does.
 *
 *  - on a phone (390×844) and a laptop (1280×800), dark and light: the landing page's "Sign up" → the page → a pasted key and
 *    the keyboard only → the new account's dashboard; nothing is wider than the screen, every target is at least 44 px
 *    high, the page meets its own CSP; pictures of the three pages go to the test's output folder;
 *  - a typing mistake costs no request; a used key links the sign-in, which works for the new account and keeps the return;
 *  - closed: the page says so, nothing links it; without `signup:` it is a 404.
 */
import { test as base, expect, type Page } from '@playwright/test';
import { BROWSER_ARGS } from '../project';
import { CLOUD_BROWSER_ARGS, cloudFixtures, type CloudFixtures } from '../cloud';
import { seedKeys } from '../../src/cloud/auth/testSignup';
import { formatCdKey } from '../../src/shared/cdKey';
import type { SignupConfig } from '../../src/cloud/contracts';

const test = base.extend<CloudFixtures>(cloudFixtures);
test.use({ launchOptions: { args: [...BROWSER_ARGS, ...CLOUD_BROWSER_ARGS] } });
test.skip(process.platform === 'win32', 'cloud mode is Linux-only (spec §13); cloudPlatformProblem is tested on every OS');

/** `signup:` with its defaults (`signupConfig()` of src/cloud/config.ts, whose imports Playwright's loader does not take). */
const SIGNUP: SignupConfig = { open: true, limits: { quotaGb: 5 }, reservedLogins: [] };
const PASSWORD = 'a long password ✨';
const keyBox = (page: Page) => page.getByLabel('CD-Key', { exact: true });
const loginBox = (page: Page) => page.getByLabel('Login name', { exact: true });
const passwordBox = (page: Page) => page.getByLabel('Password', { exact: true });
const create = (page: Page) => page.getByRole('button', { name: 'Create account', exact: true });

/** The page's requests to the sign-up route. */
function signUps(page: Page): string[] {
  const seen: string[] = [];
  page.on('request', (r) => void (new URL(r.url()).pathname === '/_/auth/signup' && seen.push(r.method())));
  return seen;
}

/** Nothing sticks out to the right, and the links, inputs and buttons `names` are tall enough for a thumb. */
async function fits(page: Page, targets: ReturnType<Page['locator']>[]) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  for (const t of targets) expect((await t.boundingBox())!.height, String(t)).toBeGreaterThanOrEqual(43.5);
}

test.describe('open', () => {
  test.use({ cloudOptions: { auth: 'password', config: { signup: SIGNUP } } });

  for (const [size, viewport] of [['phone', { width: 390, height: 844 }], ['laptop', { width: 1280, height: 800 }]] as const) {
    for (const colorScheme of ['dark', 'light'] as const) {
      test(`${size}, ${colorScheme}: from the landing page to the new account with a pasted key and the keyboard only`, async ({ browser, cloud }, info) => {
        const [key] = (await seedKeys(cloud.dataDir, 1)).map(formatCdKey);
        const context = await browser.newContext({ viewport, colorScheme, permissions: ['clipboard-read', 'clipboard-write'] });
        try {
          const page = await context.newPage();
          const violations: string[] = [];
          page.on('console', (m) => void (/Content Security Policy/i.test(m.text()) && violations.push(m.text())));
          const shot = (name: string) => page.screenshot({ path: info.outputPath(`${name}-${size}-${colorScheme}.png`), fullPage: true });

          await page.goto(cloud.url);
          const signUp = page.getByRole('link', { name: 'Sign up', exact: true });
          await expect(page.locator('.cta')).toContainText('Have a CD-Key? Sign up');
          await fits(page, [signUp]);
          await shot('landing');
          await page.goto(`${cloud.origin}/_/signin`);
          await expect(page.getByText('Use your login and password.')).toBeVisible();
          await fits(page, [signUp]);
          await shot('signin');
          await signUp.focus();
          await page.keyboard.press('Enter');

          await page.waitForURL(`${cloud.origin}/_/signup`);
          await expect(page).toHaveTitle('Sign up — halugraph');
          await expect(page.getByRole('heading', { name: 'Create your halugraph account' })).toBeVisible();
          await expect(page.getByText('You get 5 GB of space.')).toBeVisible();
          await expect(keyBox(page)).toBeFocused();
          await fits(page, [keyBox(page).locator('..'), loginBox(page).locator('..'), passwordBox(page).locator('..'), create(page), page.getByRole('button', { name: 'Show password' }), page.getByRole('link', { name: 'Sign in' })]);
          await shot('signup');

          // the key as a chat may hand it over; every dash in its place, and the whole key in sight
          await page.evaluate((k) => navigator.clipboard.writeText(k), ` ${key.toLowerCase().replaceAll('-', ' ')}\n`);
          await page.keyboard.press('ControlOrMeta+v');
          await expect(keyBox(page)).toHaveValue(key);
          expect(await keyBox(page).evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
          expect(await keyBox(page).evaluate((el) => getComputedStyle(el).fontSize)).toBe('16px');
          await page.keyboard.press('Tab');
          await page.keyboard.type('Carol');
          await expect(loginBox(page)).toHaveValue('carol');
          await page.keyboard.press('Tab');
          await page.keyboard.type(PASSWORD);
          await shot('signup-filled');
          await page.keyboard.press('Enter');

          await page.waitForURL(`${cloud.origin}/carol/`);
          await expect(page.getByTestId('account-login')).toHaveText('carol');
          await expect(page.getByRole('region', { name: 'Projects' })).toBeVisible();
          // signed in: no second sign-up
          await page.goto(`${cloud.origin}/_/signup`);
          expect(new URL(page.url()).pathname).toBe('/carol/');
          expect(violations).toEqual([]);
        } finally {
          await context.close();
        }
      });
    }
  }

  test('typing the key; mistakes are said under their field, without a request; a taken login keeps the key; a used key leads to the sign-in', async ({ page, cloud }, info) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const [key, second] = (await seedKeys(cloud.dataDir, 2)).map(formatCdKey);
    const requests = signUps(page);
    await page.goto(`${cloud.origin}/_/signup?return=%2Fdora%2F%3Fx%3D1`);
    await create(page).click();
    await expect(keyBox(page)).toBeFocused();
    await expect(keyBox(page)).toHaveAttribute('aria-invalid', 'true');
    // typed without dashes, in lower case, with a character missing in the middle
    const bare = key.replaceAll('-', '').toLowerCase();
    await keyBox(page).pressSequentially(bare.slice(0, 7) + bare.slice(8));
    await loginBox(page).fill('admin');
    await passwordBox(page).fill('short');
    await create(page).click();
    await expect(keyBox(page)).toBeFocused();
    await expect(page.getByText('That login name is not available. Try another one.')).toBeVisible();
    await expect(page.getByText('Use at least 10 characters, and not your login name or CD-Key.')).toBeVisible();
    await page.screenshot({ path: info.outputPath('signup-mistakes-phone.png'), fullPage: true });
    expect(requests).toEqual([]);

    // the missing character typed where it belongs: the caret stays there
    await keyBox(page).evaluate((el: HTMLInputElement) => el.setSelectionRange(8, 8));
    await page.keyboard.type(bare[7]);
    await expect(keyBox(page)).toHaveValue(key);
    // Backspace right after a dash steps over it, the next one deletes; typed again
    await keyBox(page).evaluate((el: HTMLInputElement) => el.setSelectionRange(12, 12));
    await page.keyboard.press('Backspace');
    await expect(keyBox(page)).toHaveValue(key);
    expect(await keyBox(page).evaluate((el: HTMLInputElement) => el.selectionStart)).toBe(11);
    await page.keyboard.press('Backspace');
    await page.keyboard.type(key[10]);
    await expect(keyBox(page)).toHaveValue(key);

    // a login somebody has: the key is not used up
    await loginBox(page).fill('alice');
    await passwordBox(page).fill(PASSWORD);
    await create(page).click();
    await expect(loginBox(page)).toBeFocused();
    await expect(page.getByText('That login name is not available. Try another one.')).toBeVisible();
    await expect(keyBox(page)).toHaveValue(key);
    await expect(passwordBox(page)).toHaveValue(PASSWORD);
    await loginBox(page).fill('dora');
    await create(page).click();
    await page.waitForURL(`${cloud.origin}/dora/?x=1`);
    expect(requests).toHaveLength(2);

    // another browser with the same key
    await page.goto('about:blank'); // (the dashboard, still polling, would go to the sign-in by itself)
    await page.context().clearCookies();
    await page.goto(`${cloud.origin}/_/signup?return=%2Fdora%2F`);
    await keyBox(page).fill(key);
    await loginBox(page).fill('erin');
    await passwordBox(page).fill(PASSWORD);
    await create(page).click();
    const said = page.getByText('This CD-Key has already been used. If it was you, sign in.');
    await expect(said).toBeVisible();
    await page.screenshot({ path: info.outputPath('signup-used-phone.png'), fullPage: true });
    await said.getByRole('link', { name: 'Sign in' }).click();
    await page.waitForURL(`${cloud.origin}/_/signin?return=%2Fdora%2F`);
    await page.getByLabel('Login', { exact: true }).fill('dora');
    await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.waitForURL(`${cloud.origin}/dora/`);

    // the second key still works for erin
    await page.goto('about:blank'); // (the dashboard, still polling, would go to the sign-in by itself)
    await page.context().clearCookies();
    await page.goto(`${cloud.origin}/_/signup`);
    await keyBox(page).fill(second);
    await loginBox(page).fill('erin');
    await passwordBox(page).fill(PASSWORD);
    await create(page).click();
    await page.waitForURL(`${cloud.origin}/erin/`);
  });
});

test.describe('closed', () => {
  test.use({ cloudOptions: { auth: 'password', config: { signup: { ...SIGNUP, open: false } } } });

  test('the page says so and leads to the sign-in; nothing links it', async ({ page, cloud }) => {
    await page.goto(cloud.url);
    await expect(page.locator('body')).toContainText('For invited users only.');
    await expect(page.locator('body')).not.toContainText('CD-Key');
    await page.goto(`${cloud.origin}/_/signup`);
    await expect(page.getByText('Sign-up is closed right now.')).toBeVisible();
    await expect(page.getByRole('textbox')).toHaveCount(0);
    await page.getByRole('link', { name: 'Sign in' }).click();
    await page.waitForURL(`${cloud.origin}/_/signin`);
    await expect(page.getByRole('heading', { name: 'Sign in to halugraph' })).toBeVisible();
    await expect(page.locator('body')).not.toContainText('CD-Key');
  });
});

test.describe('no signup: in cloud.yaml', () => {
  test.use({ cloudOptions: { auth: 'password' } });

  test('no page and no route', async ({ page, cloud }) => {
    expect((await page.goto(`${cloud.origin}/_/signup`))?.status()).toBe(404);
    const post = await cloud.request({ method: 'POST', path: '/_/auth/signup', headers: { origin: cloud.origin, 'content-type': 'application/json' }, body: '{}' });
    expect(post.status).toBe(404);
  });
});
