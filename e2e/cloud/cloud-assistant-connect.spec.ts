/**
 * *(assistants, spec §13.19)* The pages of a user's own assistant in a real browser, `auth: password`: from the assistant's first request
 * through the sign-in and **Connect** to a tool call, and to **Disconnect**, after which the next call is refused.
 *
 *  - the whole way at 390×844 (touch) and 1440×900, dark and light, in the same tab;
 *  - in a window the assistant opened: it hears from that window afterwards, so nothing on the way cut the two apart
 *    (`Cross-Origin-Opener-Policy`), and `form-action` did not stop the way back;
 *  - the other states: refuse, password again, a wrong one, a request that ended, "Not you?", never framed, ending a session.
 *
 * Pictures of every state go to the test's output folder. The assistant's site is played by the test (`context.route`): claude.ai is
 * never contacted, and its name leads nowhere in this browser.
 */
import { createHash, randomBytes } from 'node:crypto';
import { test as base, expect, type BrowserContext, type Page, type TestInfo } from '@playwright/test';
import { phoneAudit } from '../../scripts/phone-audit.mjs';
import { CLOUD_BROWSER_ARGS, cloudFixtures, type Cloud, type CloudFixtures } from '../cloud';
import { BROWSER_ARGS } from '../project';

const test = base.extend<CloudFixtures<BrowserContext>>(cloudFixtures);
const NOWHERE = '--host-resolver-rules=MAP claude.ai ~NOTFOUND, MAP *.claude.ai ~NOTFOUND';
test.use({
  launchOptions: { args: [...BROWSER_ARGS, ...CLOUD_BROWSER_ARGS, NOWHERE] },
  cloudOptions: { auth: 'password', movableClock: true, config: { assistants: { clients: ['claude', 'chatgpt'], extra: [] } } },
});
test.skip(process.platform === 'win32', 'cloud mode is Linux-only (spec §13); cloudPlatformProblem is tested on every OS');

const RETURN = 'https://claude.ai/api/mcp/auth_callback';
const PHONE = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true };
const DESKTOP = { viewport: { width: 1440, height: 900 } };

/** Claude's servers and its web page, as far as this needs them. */
async function assistant(cloud: Cloud, context: BrowserContext) {
  const verifier = randomBytes(32).toString('base64url');
  const state = randomBytes(8).toString('hex');
  const resource = `${cloud.origin}/_/mcp`;
  const query = new URLSearchParams({ response_type: 'code', client_id: 'claude', redirect_uri: RETURN, code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', resource, scope: 'projects:read projects:work', state });
  const authorize = `${cloud.origin}/_/oauth/authorize?${query}`;
  const returned: URL[] = [];
  await context.route('https://claude.ai/**', (route) => {
    const url = new URL(route.request().url());
    const html = (body: string) => route.fulfill({ contentType: 'text/html', body: `<!doctype html><title>Claude (played by the test)</title>${body}` });
    if (url.pathname === '/api/mcp/auth_callback') {
      returned.push(url);
      return html('<p>Back at the assistant</p><script>if (window.opener) { window.opener.postMessage("done", "https://claude.ai"); window.close(); }</script>');
    }
    if (url.pathname === '/connectors') return html(`<button onclick="window.w = window.open(${JSON.stringify(authorize).replaceAll('"', '&quot;')}, 'sign-in', 'width=600,height=800')">Connect</button><p id="s">waiting</p><script>addEventListener('message', (e) => { if (e.source === window.w) document.getElementById('s').textContent = e.data; })</script>`);
    return html('');
  });
  const form = (fields: Record<string, string>) => cloud.request({ method: 'POST', path: '/_/oauth/token', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields).toString() });
  return {
    authorize,
    returned,
    state,
    async token(): Promise<{ access_token: string; scope: string }> {
      const r = await form({ grant_type: 'authorization_code', code: returned.at(-1)!.searchParams.get('code')!, code_verifier: verifier, client_id: 'claude', redirect_uri: RETURN, resource });
      expect(r.status, r.text).toBe(200);
      return r.json();
    },
    call: (token: string, name = 'ws_projects') =>
      cloud.request({
        method: 'POST',
        path: '/_/mcp',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-11-25' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: {} } }),
      }),
  };
}

/** Pictures, the CSP's complaints, and what a thumb needs. */
function watch(page: Page, info: TestInfo, name: string, phone: boolean) {
  const violations: string[] = [];
  page.on('console', (m) => void (/Content Security Policy|Cross-Origin-Opener/i.test(m.text()) && violations.push(m.text())));
  return {
    violations,
    async shot(what: string, fullPage = true) {
      if (phone) await expect.poll(() => page.evaluate(phoneAudit), { message: what }).toEqual([]);
      else expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), what).toBeLessThanOrEqual(0);
      await page.screenshot({ path: info.outputPath(`${what}-${name}.png`), fullPage, animations: 'disabled' });
    },
  };
}
const connect = (page: Page) => page.getByRole('button', { name: 'Connect', exact: true });
const settings = async (page: Page, phone: boolean) => {
  if (phone) await page.getByRole('navigation', { name: 'Screens' }).getByRole('button', { name: /^Settings/ }).tap();
};

for (const [size, options] of [['phone', PHONE], ['desktop', DESKTOP]] as const) {
  for (const colorScheme of ['dark', 'light'] as const) {
    test(`${size}, ${colorScheme}: sign in, Connect, a tool call, Disconnect`, async ({ cloud, newContext }, info) => {
      test.setTimeout(180_000);
      const phone = size === 'phone';
      const context = await newContext({ ...options, colorScheme, permissions: ['clipboard-read', 'clipboard-write'] });
      const page = await context.newPage();
      const { shot, violations } = watch(page, info, `${size}-${colorScheme}`, phone);
      const claude = await assistant(cloud, context);

      await page.goto('https://claude.ai/');
      await page.goto(claude.authorize);
      await expect(page.getByRole('heading', { name: 'Sign in to halugraph' })).toBeVisible();
      await shot('1-sign-in');
      await cloud.completeSignIn(page, 'bob');
      await expect(page.getByRole('heading', { name: 'Connect Claude to halugraph?' })).toBeVisible();
      expect(new URL(page.url()).pathname).toBe('/_/connect');
      await expect(page.getByTestId('connect-login')).toHaveText('bob');
      await expect(page.getByTestId('connect-host')).toHaveText('claude.ai');
      await expect(connect(page)).toBeEnabled();
      await shot('2-connect');
      await connect(page).click();
      await page.waitForURL(`${RETURN}?**`);
      expect(claude.returned).toHaveLength(1);
      expect(claude.returned[0].searchParams.get('state')).toBe(claude.state);
      expect(claude.returned[0].searchParams.get('iss')).toBe(cloud.origin);

      const { access_token: token, scope } = await claude.token();
      expect(scope).toBe('projects:read projects:work');
      expect((await claude.call(token)).json().result.isError ?? false).toBe(false);

      // the way back leads to no second Connect
      await page.goBack();
      if (new URL(page.url()).pathname === '/_/connect') {
        await page.reload();
        await expect(page.getByRole('heading', { name: 'This request has ended' })).toBeVisible();
        await shot('3-ended');
      }

      await page.goto(`${cloud.origin}/bob/`);
      const notice = page.getByTestId('assistant-notice');
      await expect(notice).toContainText('Claude was connected to your account on');
      await shot('4-notice');
      await settings(page, phone);
      const card = page.getByTestId('assistants');
      await expect(card.getByTestId('assistant-row')).toContainText('Sees your projects and sends work to your agents');
      await expect(card.getByTestId('assistant-row')).toContainText(/last used/);
      await card.getByRole('button', { name: 'Add it to Claude' }).click();
      await expect(card.getByRole('link', { name: 'claude.ai/customize/connectors' })).toBeVisible();
      await card.getByRole('button', { name: 'Add it to ChatGPT' }).click();
      await expect(card.getByRole('link', { name: 'chatgpt.com/plugins' })).toBeVisible();
      await card.scrollIntoViewIfNeeded();
      await shot('5-account');
      await card.getByRole('button', { name: 'Copy address' }).click();
      await expect(page.getByText('The address is copied')).toBeVisible();
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(`${cloud.origin}/_/mcp`);

      await card.getByRole('button', { name: 'Disconnect Claude' }).click();
      const question = page.getByRole('dialog', { name: 'Disconnect Claude?' });
      await expect(question).toBeVisible();
      await shot('6-disconnect', false);
      await question.getByRole('button', { name: 'Disconnect' }).click();
      await expect(card.getByText('No assistant is connected.')).toBeVisible();
      await expect(notice).toHaveCount(0);
      expect((await claude.call(token)).status).toBe(401);
      await shot('7-none');
      expect(violations).toEqual([]);
    });
  }
}

test('in a window the assistant opened: signed out or in, it hears from that window afterwards', async ({ cloud, newContext }) => {
  const context = await newContext(DESKTOP);
  const claude = await assistant(cloud, context);
  for (const signedOut of [true, false]) {
    const opener = await context.newPage();
    await opener.goto('https://claude.ai/connectors');
    const [popup] = await Promise.all([context.waitForEvent('page'), opener.getByRole('button', { name: 'Connect' }).click()]);
    if (signedOut) await cloud.completeSignIn(popup, 'bob');
    await popup.waitForURL(`${cloud.origin}/_/connect?**`);
    const closed = popup.waitForEvent('close');
    await connect(popup).click();
    await closed;
    await expect(opener.locator('#s')).toHaveText('done');
    await opener.close();
  }
  expect(claude.returned.map((u) => u.searchParams.has('code'))).toEqual([true, true]);
});

for (const [size, options] of [['phone', PHONE], ['desktop', DESKTOP]] as const) {
  test(`${size}: an older sign-in, refuse, an ended request, "Not you?", five connected`, async ({ cloud, newContext }, info) => {
    test.setTimeout(180_000);
    const phone = size === 'phone';
    const context = await newContext({ ...options, colorScheme: phone ? 'light' : 'dark' });
    const page = await context.newPage();
    const { shot, violations } = watch(page, info, size, phone);
    const claude = await assistant(cloud, context);
    await cloud.signIn(page, 'bob');

    // an older sign-in: the password, a wrong one first
    cloud.advance(11 * 60_000);
    await page.goto(claude.authorize);
    const password = page.getByLabel('Current password');
    await expect(password).toBeVisible();
    await shot('password');
    await password.fill('not it');
    await connect(page).click();
    await expect(page.getByText('That is not your current password')).toBeVisible();
    await expect(password).toBeFocused();
    await shot('password-wrong');
    await password.fill('bob-demo');
    // looking only
    await page.getByRole('checkbox', { name: /send work to your agents/ }).uncheck();
    await connect(page).click();
    await page.waitForURL(`${RETURN}?**`);
    const { access_token: token, scope } = await claude.token();
    expect(scope).toBe('projects:read');
    expect((await claude.call(token, 'ws_open')).status).toBe(403);
    expect((await claude.call(token)).status).toBe(200);

    // refuse
    await page.goto(claude.authorize);
    await page.getByRole('button', { name: 'Cancel' }).click();
    await page.waitForURL(`${RETURN}?**`);
    expect(claude.returned.at(-1)!.searchParams.get('error')).toBe('access_denied');

    // over while the page stands open, and somebody else's
    await page.goto(claude.authorize);
    await expect(password).toBeVisible();
    cloud.advance(11 * 60_000);
    await password.fill('bob-demo');
    await connect(page).click();
    await expect(page.getByRole('heading', { name: 'This request has ended' })).toBeVisible();
    await shot('ended');
    await page.getByRole('link', { name: 'Open your account' }).click();
    await page.waitForURL(`${cloud.origin}/bob/`);
    const other = await newContext(options);
    const stranger = await other.newPage();
    await page.goto(claude.authorize);
    await cloud.signIn(stranger, 'alice');
    await stranger.goto(page.url());
    await expect(stranger.getByRole('heading', { name: 'This request has ended' })).toBeVisible();

    // the session approved Claude: ending it from another browser names it
    const elsewhere = await newContext(options);
    const second = await elsewhere.newPage();
    const pictures = watch(second, info, size, phone);
    await cloud.signIn(second, 'bob');
    await settings(second, phone);
    await second.getByTestId('sessions').getByRole('button', { name: /^End session on/ }).click();
    const ending = second.getByRole('dialog', { name: 'End this session?' });
    await expect(ending).toContainText('This also disconnects Claude');
    await pictures.shot('end-session', false);
    await ending.getByRole('button', { name: 'End', exact: true }).click();
    await expect(second.getByTestId('assistants').getByText('No assistant is connected.')).toBeVisible();
    expect((await claude.call(token)).status).toBe(401);
    // what ended the session ended every request of the account, too: signing in again brings none back
    await password.fill('bob-demo');
    await connect(page).click();
    await cloud.completeSignIn(page, 'bob');
    await expect(page.getByRole('heading', { name: 'This request has ended' })).toBeVisible();
    // signed out in another tab meanwhile: Connect leads through the sign-in back to the same request
    await page.goto(claude.authorize);
    const again = page.url();
    const tab = await context.newPage();
    await tab.goto(`${cloud.origin}/bob/`);
    await settings(tab, phone);
    await tab.getByRole('button', { name: 'Sign out', exact: true }).click();
    await tab.waitForURL(`${cloud.origin}/`);
    await tab.close();
    await connect(page).click();
    await cloud.completeSignIn(page, 'bob');
    await expect(page.getByRole('heading', { name: 'Connect Claude to halugraph?' })).toBeVisible();
    expect(page.url()).toBe(again);

    // not me
    await page.getByRole('button', { name: 'Not you?' }).click();
    await expect(page.getByRole('heading', { name: 'You are signed out' })).toBeVisible();
    await shot('not-you');
    await page.getByRole('button', { name: 'Back to claude.ai' }).click();
    await page.waitForURL(`${RETURN}?**`);
    expect(claude.returned.at(-1)!.searchParams.get('error')).toBe('access_denied');
    await page.goto(`${cloud.origin}/bob/`);
    await expect(page.getByRole('heading', { name: 'Sign in to halugraph' })).toBeVisible();

    // five are enough
    await cloud.completeSignIn(page, 'bob');
    for (let i = 0; i < 5; i++) {
      await page.goto(claude.authorize);
      await connect(page).click();
      await page.waitForURL(`${RETURN}?**`);
      await claude.token();
    }
    await page.goto(claude.authorize);
    await expect(page.getByText(/No more assistants can be connected/)).toBeVisible();
    await shot('full');

    // one notice for them all, and it leads to the list
    await page.goto(`${cloud.origin}/bob/`);
    const notice = page.getByTestId('assistant-notice');
    await expect(notice).toHaveCount(1);
    await expect(notice).toContainText('5 assistants were connected to your account in the last 7 days: Claude.');
    await shot('five-notice');
    await notice.getByRole('button', { name: 'Show them' }).click();
    await expect(page.getByTestId('assistants')).toBeFocused();
    await expect(page.getByRole('heading', { name: 'Connected assistants' })).toBeInViewport();
    await expect(page.getByTestId('assistant-row').first()).toBeInViewport();
    await shot('five-list', false);
    expect(violations).toEqual([]);
  });
}

test('a request that is slow to load: a click where Connect appears agrees to nothing', async ({ cloud, newContext }) => {
  const context = await newContext(DESKTOP);
  const page = await context.newPage();
  const claude = await assistant(cloud, context);
  await cloud.signIn(page, 'bob');
  await page.route('**/_/api/assistants/requests/*', async (route) => {
    const response = await route.fetch();
    await new Promise((r) => setTimeout(r, 900));
    await route.fulfill({ response });
  });
  // in the page, at the first paint: the click of somebody who pressed there already
  await page.addInitScript(() => {
    const seen = new MutationObserver(() => {
      const b = [...document.querySelectorAll('button')].find((x) => x.textContent === 'Connect');
      if (!b) return;
      seen.disconnect();
      (window as unknown as { early: string | null }).early = b.getAttribute('aria-disabled');
      b.click();
    });
    seen.observe(document, { childList: true, subtree: true });
  });
  await page.goto(claude.authorize);
  await expect(connect(page)).toBeEnabled();
  expect(await page.evaluate(() => (window as unknown as { early: string | null }).early)).toBe('true');
  expect(claude.returned).toHaveLength(0);
  await connect(page).click();
  await page.waitForURL(`${RETURN}?**`);
  expect(claude.returned).toHaveLength(1);
});

test('nobody may frame the page: another site cannot, and this one cannot either', async ({ cloud, newContext }) => {
  const context = await newContext(DESKTOP);
  const page = await context.newPage();
  const claude = await assistant(cloud, context);
  await cloud.signIn(page, 'bob');
  await page.goto(claude.authorize);
  await expect(connect(page)).toBeVisible();
  const url = page.url();
  // two bare pages, one on another site and one on this site's own origin; a third frame, of a page that may be framed, is the control
  const other = `http://elsewhere.localhost:${cloud.port}`;
  await context.route(/\/bare$/, (r) => r.fulfill({ contentType: 'text/html', body: '<!doctype html><title>bare</title>' }));
  for (const from of [other, cloud.origin]) {
    await page.goto(`${from}/bare`);
    for (const src of [url, `${from}/bare`]) {
      await page.evaluate((to) => {
        const f = document.createElement('iframe');
        f.src = to;
        document.body.append(f);
      }, src);
    }
    await expect.poll(() => page.frames().slice(1).map((f) => f.url()), { message: from }).toEqual(['chrome-error://chromewebdata/', `${from}/bare`]);
  }
});
