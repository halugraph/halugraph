/**
 * Cloud sign-in in the browser (spec §13.2, §13.3, §13.11 "cloud-login"): the landing page, GitHub's consent page
 * (the fake GitHub), the session cookie, signed in the landing page stays and its Sign in opens the dashboard without
 * GitHub, a GitHub account that is not invited, an ACL edit that takes effect without a restart, a cancelled sign-in,
 * and the return path (a deep link survives the sign-in; a path to another site never does). A real gateway with the
 * `process` backend (e2e/cloud.ts).
 */
import { test as base, expect, type Page, type Response } from '@playwright/test';
import { BROWSER_ARGS } from '../project';
import { CLOUD_BROWSER_ARGS, cloudFixtures, type CloudFixtures } from '../cloud';

const test = base.extend<CloudFixtures>(cloudFixtures);
test.use({ launchOptions: { args: [...BROWSER_ARGS, ...CLOUD_BROWSER_ARGS] } });
test.skip(process.platform === 'win32', 'cloud mode is Linux-only (spec §13); cloudPlatformProblem is tested on every OS');

/** The answer to the gateway's `/_/auth/callback` (the last hop of a sign-in). */
function callbackAnswer(page: Page): Promise<Response> {
  return page.waitForResponse((r) => new URL(r.url()).pathname === '/_/auth/callback');
}

test.describe('signing in', () => {
  test.use({
    cloudOptions: {
      users: [
        { id: 1001, login: 'alice', name: 'Alice', admin: true },
        { id: 1002, login: 'bob', name: 'Bob' },
        { id: 1003, login: 'mallory', name: 'Mallory', invited: false },
      ],
    },
  });

  test('the landing page signs in through GitHub and opens the dashboard; the session is an HttpOnly Lax cookie', async ({ page, cloud }) => {
    const landing = await page.goto(cloud.url);
    expect(landing?.status()).toBe(200);
    await expect(page.getByRole('heading', { name: 'halugraph' })).toBeVisible();
    await expect(page.getByText('For invited users only.')).toBeVisible();

    await page.getByRole('link', { name: 'Sign in with GitHub' }).click();
    // GitHub's authorize page (the fake GitHub): PKCE S256, the constant redirect URI, no sign-up
    await page.waitForURL((u) => u.href.startsWith(`${cloud.githubUrl}/login/oauth/authorize`));
    const authorize = new URL(page.url());
    expect(authorize.searchParams.get('redirect_uri')).toBe(`${cloud.origin}/_/auth/callback`);
    expect(authorize.searchParams.get('code_challenge_method')).toBe('S256');
    expect(authorize.searchParams.get('allow_signup')).toBe('false');
    expect(authorize.searchParams.get('state')).toMatch(/^[A-Za-z0-9_-]{20,}$/);
    // the login record's cookie, for the callback (http: the development name)
    const loginCookie = (await page.context().cookies(cloud.origin)).find((c) => c.name === 'hlg_login');
    expect(loginCookie).toMatchObject({ httpOnly: true, sameSite: 'Lax', secure: false, path: '/' });
    await expect(page.getByRole('button', { name: 'Authorize as bob', exact: true })).toBeVisible();

    const answer = callbackAnswer(page);
    await page.getByRole('button', { name: 'Authorize as alice', exact: true }).click();
    expect((await answer).status()).toBe(302);
    await page.waitForURL(`${cloud.origin}/alice/`);
    await expect(page.getByTestId('account-login')).toHaveText('alice');
    await expect(page.getByRole('region', { name: 'Projects' })).toBeVisible();

    const cookies = await page.context().cookies(cloud.origin);
    const session = cookies.find((c) => c.name === 'hlg_session');
    expect(session).toMatchObject({ httpOnly: true, sameSite: 'Lax', secure: false, path: '/' });
    expect(session!.value).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(cookies.find((c) => c.name === 'hlg_login')).toBeUndefined(); // single use: cleared at the callback

    // signed in, the landing page stays the landing page (spec §13.14: the same page for everyone, never a redirect) …
    const again = await page.goto(cloud.url);
    expect(again?.status()).toBe(200);
    expect(page.url()).toBe(cloud.url);
    await expect(page.getByRole('heading', { name: 'halugraph' })).toBeVisible();
    // … and its Sign in opens the dashboard at once (spec §13.3 Already signed in): no GitHub, the same session
    const toGithub: string[] = [];
    const onRequest = (r: { url(): string }) => {
      if (r.url().startsWith(cloud.githubUrl)) toGithub.push(r.url());
    };
    page.on('request', onRequest);
    await page.getByRole('link', { name: 'Sign in with GitHub' }).click();
    await page.waitForURL(`${cloud.origin}/alice/`);
    await expect(page.getByTestId('account-login')).toHaveText('alice');
    page.off('request', onRequest);
    expect(toGithub).toEqual([]);
    expect((await page.context().cookies(cloud.origin)).find((c) => c.name === 'hlg_session')?.value).toBe(session!.value);
    // the e2e helper says so at once for the landing page's return (no consent page to wait for)
    await expect(cloud.signIn(page, 'alice', { returnPath: '/', timeoutMs: 5_000 })).rejects.toThrow(/already signed in .*sign out first/);
    // another user's pages are a 404 for alice, like any path that does not exist
    const bobs = await page.goto(`${cloud.origin}/bob/`);
    expect(bobs?.status()).toBe(404);
    await expect(page.getByRole('heading', { name: 'Not found' })).toBeVisible();
  });

  test('a second account signing in at the same browser ends the first one’s session', async ({ page, cloud }) => {
    await cloud.signIn(page, 'alice');
    const aliceCookie = (await page.context().cookies(cloud.origin)).find((c) => c.name === 'hlg_session')!.value;
    await cloud.signIn(page, 'bob');
    await expect(page.getByTestId('account-login')).toHaveText('bob');
    const bobCookie = (await page.context().cookies(cloud.origin)).find((c) => c.name === 'hlg_session')!.value;
    expect(bobCookie).not.toBe(aliceCookie);
    // alice's session ended: her old cookie is signed out (API 401), not merely replaced in this browser
    const me = await cloud.request({ path: '/_/api/me', cookie: `hlg_session=${aliceCookie}`, headers: { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' } });
    expect(me.status).toBe(401);
    expect(me.json()).toMatchObject({ error: 'signed out' });
    expect((await page.goto(`${cloud.origin}/alice/`))?.status()).toBe(404);
  });

  test('a GitHub account that is not invited is refused; adding it to the ACL lets it in without a restart', async ({ page, cloud }) => {
    await page.goto(cloud.url);
    await page.getByRole('link', { name: 'Sign in with GitHub' }).click();
    const refused = callbackAnswer(page);
    await page.getByRole('button', { name: 'Authorize as mallory', exact: true }).click();
    expect((await refused).status()).toBe(403);
    await expect(page.getByRole('heading', { name: 'Not invited yet' })).toBeVisible();
    await expect(page.getByText('mallory is not on the invitation list of this halugraph')).toBeVisible();
    const cookies = await page.context().cookies(cloud.origin);
    expect(cookies.map((c) => c.name)).not.toContain('hlg_session');
    expect(cookies.map((c) => c.name)).not.toContain('hlg_login');

    // still signed out: their own page sends them to the sign-in, which goes to GitHub again
    await page.goto(`${cloud.origin}/mallory/`);
    await page.waitForURL((u) => u.href.startsWith(`${cloud.githubUrl}/login/oauth/authorize`));

    // the administrator invites mallory: the next sign-in re-reads the ACL
    cloud.writeAcl(cloud.aclYaml(cloud.users.map((u) => ({ ...u, invited: true }))));
    await page.getByRole('button', { name: 'Authorize as mallory', exact: true }).click();
    await page.waitForURL(`${cloud.origin}/mallory/`);
    await expect(page.getByTestId('account-login')).toHaveText('mallory');
  });

  test('cancelling on GitHub signs nobody in; the sign-in link works once', async ({ page, cloud }) => {
    await page.goto(`${cloud.origin}/_/auth/login?return=%2F`);
    const cancelled = callbackAnswer(page);
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    expect((await cancelled).status()).toBe(403);
    await expect(page.getByRole('heading', { name: 'Sign-in cancelled' })).toBeVisible();
    expect((await page.context().cookies(cloud.origin)).map((c) => c.name)).not.toContain('hlg_session');

    // a callback URL used twice (the record is single use) is refused
    await page.goto(`${cloud.origin}/_/auth/login?return=%2F`);
    const first = callbackAnswer(page);
    await page.getByRole('button', { name: 'Authorize as alice', exact: true }).click();
    const callbackUrl = (await first).url();
    await page.waitForURL(`${cloud.origin}/alice/`);
    const again = await page.goto(callbackUrl);
    expect(again?.status()).toBe(400);
    await expect(page.getByRole('heading', { name: 'This sign-in link expired' })).toBeVisible();
  });
});

test('hosts and names: www. and an upper-case login lead to the canonical URL, any other host is refused', async ({ page, cloud }) => {
  await cloud.signIn(page, 'alice');
  // www.<public host> → 301 to the public host (same path)
  const www = await page.goto(`http://www.${cloud.host}/alice/`);
  expect(www?.url()).toBe(`${cloud.origin}/alice/`);
  expect(www?.request().redirectedFrom()?.url()).toBe(`http://www.${cloud.host}/alice/`);
  // /<Login>/ → 301 to lower case
  const upper = await page.goto(`${cloud.origin}/Alice/`);
  expect(upper?.url()).toBe(`${cloud.origin}/alice/`);
  await expect(page.getByTestId('account-login')).toHaveText('alice');
  // a name that is neither the public host nor a preview host: 421 Misdirected Request, connection closed
  const other = await page.goto(`http://elsewhere.localhost:${cloud.port}/alice/`);
  expect(other?.status()).toBe(421);
  expect(await other?.headerValue('connection')).toBe('close');
});

test.describe('the return path', () => {
  test('a deep link to a project survives the sign-in and opens the project', async ({ page, cloud }) => {
    test.setTimeout(240_000);
    const alice = await cloud.api('alice');
    await alice.createProject('first-synth', { name: 'First synth' });

    // a fresh browser, signed out: the project's link → GitHub → back to the project
    const res = await page.goto(`${cloud.origin}/alice/first-synth/`);
    expect(res?.url()).toMatch(new RegExp(`^${cloud.githubUrl}/login/oauth/authorize`));
    const login = res!.request().redirectedFrom();
    expect(login && new URL(login.url()).pathname).toBe('/_/auth/login');
    expect(new URL(login!.url()).searchParams.get('return')).toBe('/alice/first-synth/');
    await page.getByRole('button', { name: 'Authorize as alice', exact: true }).click();
    await page.waitForURL(`${cloud.origin}/alice/first-synth/`);
    // "Starting your workspace…" refreshes itself until the project UI is there
    await expect(page.locator('[data-tour="menubar"]')).toBeVisible({ timeout: 180_000 });
    await expect(page).toHaveURL(`${cloud.origin}/alice/first-synth/`);
  });

  test('a return path to another site is never followed', async ({ page, cloud }) => {
    for (const unsafe of ['//evil.example/', '/\\evil.example/', 'https://evil.example/', '/\r\nset-cookie:x=1']) {
      // leave the dashboard first: signed out, its next API call would send the page to the sign-in by itself
      await page.goto('about:blank');
      await page.context().clearCookies();
      await page.goto(`${cloud.origin}/_/auth/login?return=${encodeURIComponent(unsafe)}`);
      await page.getByRole('button', { name: 'Authorize as alice', exact: true }).click();
      await page.waitForURL((u) => u.origin === cloud.origin && !u.pathname.startsWith('/_/auth/'));
      expect(page.url(), unsafe).toBe(`${cloud.origin}/alice/`);
    }
  });

  test('signed out: pages go to the sign-in, the API answers 401 and WebSockets are refused', async ({ cloud }) => {
    const alice = await cloud.api('alice');
    await alice.createProject('quiet-one');
    const nav = { 'sec-fetch-site': 'none', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' };
    for (const p of ['/alice/', '/alice/quiet-one/', '/alice/quiet-one/graph/main']) {
      const r = await cloud.request({ path: p, headers: nav });
      expect(r.status, p).toBe(302);
      expect(r.headers.location, p).toBe(`/_/auth/login?return=${encodeURIComponent(p)}`);
    }
    const api = await cloud.request({ path: '/alice/quiet-one/api/project', headers: { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' } });
    expect(api.status).toBe(401);
    expect(api.json()).toMatchObject({ error: 'signed out' });
    const me = await cloud.request({ path: '/_/api/me', headers: { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' } });
    expect(me.status).toBe(401);
    const upgrade = await cloud.request({
      path: '/alice/quiet-one/ws',
      headers: { origin: cloud.origin, connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' },
    });
    expect(upgrade.status).toBe(401);
  });
});
