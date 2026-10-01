/**
 * Ending sessions while a project is open (spec §13.3, §13.6 item 3, §13.11 "cloud-session"): an admin ends a user's
 * sessions → the open project page says "You were signed out" (WebSocket close 4401), its actions that need the
 * workspace are off, Sign in again brings the page back; "Sign out everywhere" does the same in another browser;
 * removing the user from the ACL → "Your access was removed" (4403) within 15 s and their workspace stops; Sign out
 * clears the browser's storage (drafts, layout: `Clear-Site-Data`). A real gateway with the `process` backend
 * (e2e/cloud.ts).
 */
import { test as base, expect, type BrowserContext, type Page } from '@playwright/test';
import { BROWSER_ARGS } from '../project';
import { CLOUD_BROWSER_ARGS, cloudFixtures, recordWebSocketCloses, type CloudFixtures, type WebSocketClose } from '../cloud';

const test = base.extend<CloudFixtures<BrowserContext>>(cloudFixtures);
test.use({ launchOptions: { args: [...BROWSER_ARGS, ...CLOUD_BROWSER_ARGS] } });
test.skip(process.platform === 'win32', 'cloud mode is Linux-only (spec §13); cloudPlatformProblem is tested on every OS');

const MENUBAR = '[data-tour="menubar"]';

async function showAgentPanel(page: Page) {
  await page.evaluate(() => window.__halugraph!.workbench.showPanel('agent'));
}

/** The close codes of the page's UI socket(s) (`/<login>/<slug>/ws`) so far (`recordWebSocketCloses`). */
async function uiSocketCloses(page: Page): Promise<number[]> {
  const closes = await page.evaluate(() => (window as unknown as { __hlgWsCloses?: WebSocketClose[] }).__hlgWsCloses ?? []);
  return closes.filter((c) => new URL(c.url).pathname.endsWith('/ws')).map((c) => c.code);
}

/** bob's project open in `page` (created through the API: setup, not under test), its socket closes recorded. */
async function openBobsProject(page: Page, cloud: CloudFixtures['cloud']): Promise<void> {
  const bob = await cloud.api('bob');
  await bob.createProject('bobs-app', { name: 'Bob’s app' });
  await page.context().addInitScript(recordWebSocketCloses);
  await cloud.signIn(page, 'bob', { returnPath: '/bob/bobs-app/' });
  await expect(page.locator(MENUBAR)).toContainText('Bob’s app', { timeout: 120_000 });
  // the UI's live socket is up (the session end arrives on it)
  await expect.poll(() => page.evaluate(() => window.__halugraph!.store.getState().wsConnected), { timeout: 30_000 }).toBe(true);
}

test('an admin ends a user’s sessions: the open project says “You were signed out” and signing in again brings it back', async ({ newContext, page, cloud }) => {
  test.setTimeout(240_000);
  const bobContext = await newContext();
  try {
    const bobPage = await bobContext.newPage();
    await openBobsProject(bobPage, cloud);
    const oldCookie = (await bobContext.cookies(cloud.origin)).find((c) => c.name === 'hlg_session')!.value;
    await expect(bobPage.getByTestId('push-button')).toBeEnabled();

    // alice, an admin, ends every session of bob on the admin page
    await cloud.signIn(page, 'alice', { returnPath: '/_/admin/' });
    const row = page.getByTestId('admin-user').and(page.locator('[data-login="bob"]'));
    await row.getByRole('button', { name: 'End sessions of bob' }).click();
    const confirm = page.getByRole('dialog', { name: 'End every session of bob?' });
    await confirm.getByRole('button', { name: 'End sessions' }).click();
    await expect(page.getByText('Ended the sessions of bob')).toBeVisible();

    // bob's page: the live socket closed with 4401 → the dialog, at once
    const dialog = bobPage.getByTestId('session-dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveAttribute('data-ended', 'signed-out');
    await expect(bobPage.getByRole('dialog', { name: 'You were signed out' })).toBeVisible();
    await expect.poll(() => uiSocketCloses(bobPage)).toEqual([4401]);
    const signInAgain = dialog.getByRole('link', { name: 'Sign in again' });
    const href = new URL((await signInAgain.getAttribute('href'))!, cloud.url);
    expect(href.origin).toBe(cloud.origin);
    expect(href.pathname).toBe('/_/auth/login');
    expect(href.searchParams.get('return')).toBe('/bob/bobs-app/');
    // the old cookie is signed out for every request
    const me = await cloud.request({ path: '/_/api/me', cookie: `hlg_session=${oldCookie}`, headers: { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' } });
    expect(me.status).toBe(401);

    // Close hides it; the status bar keeps saying why, and shows it again; Push is off meanwhile
    await dialog.getByRole('button', { name: 'Close' }).click();
    await expect(dialog).toBeHidden();
    const item = bobPage.getByTestId('status-session');
    await expect(item).toHaveAttribute('data-ended', 'signed-out');
    await expect(item).toContainText('Signed out');
    await expect(bobPage.getByTestId('push-button')).toBeDisabled();
    await showAgentPanel(bobPage);
    await expect(bobPage.locator('[data-tour="agent"]').getByTestId('launcher-session-ended')).toHaveText('You were signed out');
    // its reconnect loop stopped: still the one close, no new socket
    expect(await bobPage.evaluate(() => window.__halugraph!.store.getState().wsConnected)).toBe(false);
    await item.click();
    await expect(dialog).toBeVisible();

    // Sign in again → GitHub → back on the project, working
    await signInAgain.click();
    await bobPage.getByRole('button', { name: 'Authorize as bob', exact: true }).click();
    await bobPage.waitForURL(`${cloud.origin}/bob/bobs-app/`);
    await expect(bobPage.locator(MENUBAR)).toContainText('Bob’s app', { timeout: 120_000 });
    await expect(bobPage.getByTestId('session-dialog')).toHaveCount(0);
    await expect(bobPage.getByTestId('status-session')).toHaveCount(0);
    await expect(bobPage.getByTestId('push-button')).toBeEnabled();
  } finally {
    await bobContext.close();
  }
});

test('“Sign out everywhere” in one browser signs the open project out in another', async ({ newContext, page, cloud }) => {
  test.setTimeout(240_000);
  await openBobsProject(page, cloud);
  const other = await newContext();
  try {
    const dash = await other.newPage();
    await cloud.signIn(dash, 'bob');
    const sessions = dash.getByRole('region', { name: 'Sessions' });
    await expect(sessions.getByRole('button', { name: 'Sign out everywhere' })).toBeVisible();
    await sessions.getByRole('button', { name: 'Sign out everywhere' }).click();
    await dash.getByRole('dialog', { name: 'Sign out everywhere?' }).getByRole('button', { name: 'Sign out everywhere' }).click();
    await expect(page.getByTestId('session-dialog')).toHaveAttribute('data-ended', 'signed-out');
    await expect(page.getByRole('dialog', { name: 'You were signed out' })).toBeVisible();
    await expect.poll(() => uiSocketCloses(page)).toEqual([4401]);
    // the dashboard that asked for it is signed out too
    await dash.waitForURL((u) => !u.pathname.startsWith('/bob/'));
  } finally {
    await other.close();
  }
});

test('removing a user from the ACL: “Your access was removed” within 15 s, and their workspace stops', async ({ page, cloud }) => {
  test.setTimeout(240_000);
  await openBobsProject(page, cloud);
  const alice = await cloud.api('alice');
  const bobRow = async () => ((await alice.get('/_/api/admin/overview')).json().users as { login: string; inAcl: boolean; workspace: { status: string; reason?: string } }[]).find((u) => u.login === 'bob')!;
  expect((await bobRow()).workspace.status).toBe('running');

  cloud.writeAcl(cloud.aclYaml(cloud.users.filter((u) => u.login !== 'bob')));
  const dialog = page.getByTestId('session-dialog');
  // the ACL is checked every 10 s and revocations are applied within 5 s of that
  await expect(dialog).toHaveAttribute('data-ended', 'access-removed', { timeout: 30_000 });
  await expect(page.getByRole('dialog', { name: 'Your access was removed' })).toBeVisible();
  await expect.poll(() => uiSocketCloses(page)).toEqual([4403]);
  await expect(dialog.getByRole('link', { name: 'Sign in again' })).toHaveCount(0);
  await expect(page.getByTestId('push-button')).toBeDisabled();

  // no background process outlives the revocation: the workspace is stopped (reason acl), the data stays
  await expect.poll(async () => bobRow(), { timeout: 30_000 }).toMatchObject({ inAcl: false, workspace: { status: 'stopped', reason: 'acl' } });

  // the session is over: a reload goes to the sign-in, which refuses bob now
  await page.reload();
  await page.getByRole('button', { name: 'Authorize as bob', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Not invited yet' })).toBeVisible();
});

test('Sign out clears the browser’s storage: the next person sees no draft or layout', async ({ page, cloud }) => {
  test.setTimeout(240_000);
  await openBobsProject(page, cloud);
  await showAgentPanel(page);
  const box = page.locator('[data-tour="agent"]').getByRole('textbox', { name: 'Message to the agent' });
  await box.fill('A half-finished thought about the drums…');
  // the draft and the layout are kept in this origin's storage, scoped to bob and this project
  await expect.poll(() => page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('halugraph.agent.draft@'))), { timeout: 10_000 }).toHaveLength(1);
  expect(await page.evaluate(() => localStorage.length)).toBeGreaterThan(1);

  await page.goto(`${cloud.origin}/bob/`);
  const logout = page.waitForResponse((r) => new URL(r.url()).pathname === '/_/api/logout');
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  const answer = await logout;
  expect(answer.status()).toBeLessThan(300);
  expect(await answer.headerValue('clear-site-data')).toBe('"cache", "storage"');
  await page.waitForURL(cloud.url);
  await expect(page.getByRole('link', { name: 'Sign in with GitHub' })).toBeVisible();
  expect(await page.evaluate(() => Object.keys(localStorage))).toEqual([]);

  // the next person at this browser signs in as bob again: no draft
  await page.getByRole('link', { name: 'Sign in with GitHub' }).click();
  await page.getByRole('button', { name: 'Authorize as bob', exact: true }).click();
  await page.waitForURL(`${cloud.origin}/bob/`);
  await page.goto(`${cloud.origin}/bob/bobs-app/`);
  await expect(page.locator(MENUBAR)).toContainText('Bob’s app', { timeout: 120_000 });
  await showAgentPanel(page);
  await expect(page.locator('[data-tour="agent"]').getByRole('textbox', { name: 'Message to the agent' })).toHaveValue('');
});
