/**
 * Password sign-in, the demo setup without GitHub (spec §13.3 "Password sign-in", §13.8 password mode, §13.11): a real
 * gateway with the `process` backend and `auth: password` (e2e/cloud.ts `startCloud({ auth: 'password' })`) — no fake
 * GitHub at all; the ACL is a password file (alice / `alice-demo`, admin; bob / `bob-demo`).
 *
 *  - the landing page says "Sign in" (never GitHub) → the dashboard's sign-in screen `/_/signin` → a wrong password and
 *    an unknown login get the same answer, "Wrong login or password" (401 `cloud-password-wrong`, no session cookie;
 *    the password field cleared) → the right one opens the dashboard with an HttpOnly Lax session cookie; signed in,
 *    the landing page stays and its Sign in (and `/_/signin`) open the account without the form; a new password in the
 *    file counts at the next sign-in, without a restart;
 *  - the dashboard has no GitHub: "New project" works, "New project from GitHub", "Connect a repository" and
 *    "Push target…" are not there, `?target=<slug>` opens no picker; the GitHub routes answer 409 `not-available`;
 *  - Push runs in the workspace with the user's own git (`HostedInfo.push` = `workspace`, the gateway passes
 *    `/api/git/*` through): no remote → Push asks for one (and says how to set up a git sign-in in a terminal) → a bare
 *    repository on this machine → the push lands (the project's HEAD on the remote's main) → again: up to date;
 *  - *(spec §13.13)* Publish works the same without GitHub: the project page publishes a build to alice's own host
 *    (`cloud.siteOrigin('alice')`), and the sign-in screen names the only address that asks for the password.
 */
import { test as base, expect, type Page, type Response } from '@playwright/test';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { BROWSER_ARGS } from '../project';
import { CLOUD_BROWSER_ARGS, cloudFixtures, demoPassword, type CloudFixtures } from '../cloud';
import { recordTexts } from '../transient';

const test = base.extend<CloudFixtures>(cloudFixtures);
test.use({ launchOptions: { args: [...BROWSER_ARGS, ...CLOUD_BROWSER_ARGS] } });
test.skip(process.platform === 'win32', 'cloud mode is Linux-only (spec §13); cloudPlatformProblem is tested on every OS');
test.use({ cloudOptions: { auth: 'password' } });

/** Workspaces and project servers start from the sources. */
const SLOW = { timeout: 60_000 };
/** Password users have ids from their own range (spec §13.3: 2^50 + n). */
const PASSWORD_ID_BASE = 2 ** 50;

/** The answer to the sign-in screen's `POST /_/auth/password`. */
function passwordAnswer(page: Page): Promise<Response> {
  return page.waitForResponse((r) => new URL(r.url()).pathname === '/_/auth/password' && r.request().method() === 'POST');
}

const sessionCookie = async (page: Page, origin: string) => (await page.context().cookies(origin)).find((c) => c.name === 'hlg_session');

test('the landing page signs in with a password: a wrong password and an unknown login read the same "Wrong login or password", the right one opens the dashboard', async ({ page, cloud }) => {
  expect(cloud.githubUrl).toBe(''); // no fake GitHub at all
  const landing = await page.goto(cloud.url);
  expect(landing?.status()).toBe(200);
  await expect(page.getByRole('heading', { name: 'halugraph' })).toBeVisible();
  await expect(page.locator('body')).not.toContainText('GitHub');
  await page.getByRole('link', { name: 'Sign in', exact: true }).click();

  // the dashboard's sign-in screen, under its own path, with the return path of the link
  await page.waitForURL((u) => u.origin === cloud.origin && u.pathname === '/_/signin' && (u.searchParams.get('return') ?? '/') === '/'); // ("/" may go unsaid)
  await expect(page.getByRole('heading', { name: 'Sign in to halugraph' })).toBeVisible();
  const login = page.getByLabel('Login', { exact: true });
  const password = page.getByLabel('Password', { exact: true });
  const signIn = page.getByRole('button', { name: 'Sign in', exact: true });
  await expect(signIn).toBeDisabled();
  await expect(password).toHaveAttribute('type', 'password');

  // a wrong password
  await login.fill('alice');
  await password.fill('not-her-password');
  let answer = passwordAnswer(page);
  await signIn.click();
  const wrong = await answer;
  expect(wrong.status()).toBe(401);
  const wrongBody = await wrong.json();
  expect(wrongBody).toMatchObject({ code: 'cloud-password-wrong' });
  await expect(page.getByRole('alert')).toContainText('Wrong login or password');
  await expect(password).toHaveValue(''); // cleared for the next try; the login stays
  await expect(login).toHaveValue('alice');
  await expect(password).toBeFocused();
  expect(new URL(page.url()).pathname).toBe('/_/signin');
  expect(await sessionCookie(page, cloud.origin)).toBeUndefined();

  // an unknown login: the same answer, word for word (logins cannot be probed)
  await login.fill('mallory');
  await password.fill(demoPassword('alice'));
  answer = passwordAnswer(page);
  await signIn.click();
  const unknown = await answer;
  expect(unknown.status()).toBe(401);
  expect(await unknown.json()).toEqual(wrongBody);
  await expect(page.getByRole('alert')).toContainText('Wrong login or password');
  expect(await sessionCookie(page, cloud.origin)).toBeUndefined();

  // the right password: the dashboard (the return path "/" leads there)
  await login.fill('alice');
  await password.fill(demoPassword('alice'));
  answer = passwordAnswer(page);
  await signIn.click();
  expect((await answer).status()).toBe(200);
  await page.waitForURL(`${cloud.origin}/alice/`);
  await expect(page.getByTestId('account-login')).toHaveText('alice');
  await expect(page.getByRole('region', { name: 'Projects' })).toBeVisible();
  const session = await sessionCookie(page, cloud.origin);
  expect(session).toMatchObject({ httpOnly: true, sameSite: 'Lax', secure: false, path: '/' });
  expect(session!.value).toMatch(/^[A-Za-z0-9_-]{43}$/);

  // signed in, the landing page stays the landing page (spec §13.14) — and its Sign in opens the dashboard without the
  // form, as does the sign-in page itself (spec §13.3 Already signed in); the session stays the same
  const again = await page.goto(cloud.url);
  expect(again?.status()).toBe(200);
  expect(page.url()).toBe(cloud.url);
  await expect(page.getByRole('heading', { name: 'halugraph' })).toBeVisible();
  await page.getByRole('link', { name: 'Sign in', exact: true }).click();
  await page.waitForURL(`${cloud.origin}/alice/`);
  await expect(page.getByTestId('account-login')).toHaveText('alice');
  const direct = await page.goto(`${cloud.origin}/_/signin?return=%2F_%2Fadmin%2F`);
  expect(new URL(direct!.url()).pathname).toBe('/_/admin/');
  expect(direct?.request().redirectedFrom()?.url()).toBe(`${cloud.origin}/_/signin?return=%2F_%2Fadmin%2F`);
  expect((await sessionCookie(page, cloud.origin))?.value).toBe(session!.value);
  // the e2e helper says so at once at a browser that is already signed in (no form to wait for)
  await expect(cloud.signIn(page, 'alice', { timeoutMs: 5_000 })).rejects.toThrow(/already signed in .*sign out first/);
  const me = await (await cloud.api('alice')).me();
  expect(me.auth).toBe('password');
  expect(me.user).toMatchObject({ login: 'alice', role: 'admin' });
  expect(me.user.id).toBeGreaterThan(PASSWORD_ID_BASE);
});

test('a deep link survives the sign-in; a new password in the file counts at the next sign-in, without a restart', async ({ page, cloud }) => {
  // signed out, a page of the user's goes to the sign-in screen with the path to come back to
  const res = await page.goto(`${cloud.origin}/bob/`);
  expect(new URL(res!.url()).pathname).toBe('/_/signin');
  expect(new URL(res!.url()).searchParams.get('return')).toBe('/bob/');
  await cloud.signIn(page, 'bob', { returnPath: '/bob/' });
  await expect(page.getByTestId('account-login')).toHaveText('bob');

  // the operator sets a new password (acl passwd rewrites the file): the old one stops working at once
  cloud.writeAcl(cloud.aclYaml(cloud.users.map((u) => (u.login === 'bob' ? { ...u, password: 'a brand new pass ✨' } : u))));
  const old = await cloud.passwordSignIn('bob', demoPassword('bob'));
  expect(old.status).toBe(401);
  expect(old.json()).toMatchObject({ code: 'cloud-password-wrong' });
  expect(old.headers['set-cookie'] ?? []).toEqual([]);
  const fresh = await cloud.passwordSignIn('bob', 'a brand new pass ✨', { return: '/bob/' });
  expect(fresh.status).toBe(200);
  expect(fresh.json()).toEqual({ redirect: '/bob/' });
  expect((fresh.headers['set-cookie'] ?? []).some((c) => /^hlg_session=[A-Za-z0-9_-]{43};.*HttpOnly/i.test(c))).toBe(true);
});

test('the dashboard has no GitHub: New project works; no import, no push target, no picker; the GitHub routes answer 409', async ({ page, cloud }) => {
  test.setTimeout(240_000);
  await cloud.signIn(page, 'bob');
  const projects = page.getByRole('region', { name: 'Projects' });
  await expect(projects.getByText('No projects yet')).toBeVisible();
  await expect(page.getByRole('button', { name: 'New project from GitHub' })).toHaveCount(0);

  await projects.getByRole('button', { name: 'New project', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'New project' });
  await dialog.getByRole('textbox', { name: 'Project name' }).fill('demo-synth');
  await dialog.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  const row = projects.locator('[data-testid="project-row"][data-slug="demo-synth"]');
  await expect(row).toBeVisible({ timeout: 180_000 });
  await expect(row.getByRole('link', { name: 'Open demo-synth' })).toBeVisible();
  await expect(row.getByText('Connect a repository')).toHaveCount(0);
  await row.getByRole('button', { name: 'More actions for demo-synth' }).click();
  const actions = page.getByRole('menu', { name: 'Actions for demo-synth' });
  await expect(actions.getByRole('menuitem', { name: 'Rename…' })).toBeVisible();
  await expect(actions.getByRole('menuitem', { name: 'Push target…' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(projects.getByRole('button', { name: 'New project from GitHub' })).toHaveCount(0);

  const bob = await cloud.api('bob');
  const me = await bob.me();
  expect(me.auth).toBe('password');
  expect(existsSync(join(cloud.projectDir(me.user.id, 'demo-synth'), '.hlg'))).toBe(true);
  expect(me.projects.find((p: { slug: string }) => p.slug === 'demo-synth').target).toBeUndefined();

  // the target picker's deep link opens nothing
  await page.goto(`${cloud.origin}/bob/?target=demo-synth`);
  await expect(row).toBeVisible();
  await expect(page.getByText('Install the halugraph app on it')).toHaveCount(0);
  await expect(page.getByRole('dialog')).toHaveCount(0);

  // GitHub is not connected on this server: its routes refuse, nothing is created
  for (const r of [
    await bob.get('/_/api/github/repos'),
    await bob.put('/_/api/projects/demo-synth/target', { installationId: 11, repoId: 5001 }),
    await bob.post('/_/api/projects', { slug: 'imported', fromRepoId: 5001 }),
  ]) {
    expect(r.status, r.text).toBe(409);
    expect(r.json()).toMatchObject({ code: 'not-available' });
    expect(r.text).toContain('GitHub is not connected on this server');
  }
  expect((await bob.me()).projects.map((p: { slug: string }) => p.slug)).toEqual(['demo-synth']);
});

test('Push runs in the workspace: no remote → Push asks for one → a bare repository on this machine → the push lands; again: up to date', async ({ page, cloud }) => {
  test.setTimeout(300_000);
  const alice = await cloud.api('alice');
  const me = await alice.me();
  await alice.createProject('synth');
  await alice.openProject('synth');
  const dir = cloud.projectDir(me.user.id, 'synth');
  // a bare repository elsewhere on the machine (a space and unicode in its path): the workspace's own git reaches it
  const bare = join(cloud.world, 'remotes ✨', 'demo synth.git');
  mkdirSync(dirname(bare), { recursive: true });
  cloud.git(dirname(bare), ['init', '--bare', '-q', bare]);

  // the project server says where Push runs; the gateway passes /api/git/* through to it (no GitHub target)
  const info = await alice.get('/alice/synth/api/project');
  expect(info.status).toBe(200);
  expect(info.json().hosted).toMatchObject({ push: 'workspace' });
  const before = await alice.get('/alice/synth/api/git/remote');
  expect(before.status, before.text).toBe(200);
  expect(before.json().github).toBeUndefined();
  expect(before.json().remote ?? null).toBeNull();

  await cloud.signIn(page, 'alice', { returnPath: '/alice/synth/' });
  await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true, null, SLOW);
  const toasts = await recordTexts(page, '[aria-label="Notifications"][data-corner] > *');
  const push = page.getByTestId('push-button');
  await expect(push).toBeEnabled(SLOW);

  // no remote: Push asks where to push, and says how to set up a git sign-in in the workspace
  await push.click();
  const ask = page.getByRole('dialog', { name: 'Where should Push send this project?' });
  await expect(ask).toBeVisible();
  await expect(ask).toContainText('Push runs in your workspace with your own git sign-in.');
  await expect(ask).toContainText('git config --global credential.helper store');
  await ask.getByRole('textbox').fill(bare);
  await ask.getByRole('button', { name: 'Add and push' }).click();
  await expect.poll(async () => (await toasts()).some((t) => t.includes('Pushed the new branch main to origin.')), SLOW).toBe(true);
  const head = cloud.git(dir, ['rev-parse', 'HEAD']);
  expect(cloud.git(bare, ['rev-parse', 'refs/heads/main'])).toBe(head);
  expect(cloud.git(dir, ['remote', 'get-url', 'origin'])).toBe(bare);
  // the dashboard never opened (no target picker in a new tab) and the page stayed on the project
  expect(page.context().pages()).toHaveLength(1);
  await expect(page).toHaveURL(`${cloud.origin}/alice/synth/`);

  // nothing new: up to date, nothing sent
  await push.click();
  await expect.poll(async () => (await toasts()).some((t) => t.includes('Already up to date: origin/main has your saved commits.')), SLOW).toBe(true);
  expect(cloud.git(bare, ['rev-parse', 'refs/heads/main'])).toBe(head);
  const after = await alice.get('/alice/synth/api/git/remote');
  expect(after.json()).toMatchObject({ remote: 'origin', url: bare, upstream: 'origin/main', ahead: 0 });
  expect(after.json().github).toBeUndefined();
});

test('Publish without GitHub: the project page publishes a build to alice’s own host; the sign-in screen names the only address that asks for the password', async ({ page, cloud }) => {
  test.setTimeout(240_000);
  const alice = await cloud.api('alice');
  const me = await alice.me();
  expect(me.publish).toMatchObject({ domain: 'hlgpub.localhost', siteUrl: `${cloud.siteOrigin('alice')}/` });
  await alice.createProject('synth');
  // a succeeded build (setup, not under test), there before the project server starts and lists its compiles
  const id = '20261002-100000';
  const dir = cloud.projectDir(me.user.id, 'synth');
  mkdirSync(join(dir, 'agents', 'compiles', id), { recursive: true });
  writeFileSync(join(dir, 'agents', 'compiles', id, 'compile.json'), JSON.stringify({ id, graph: 'main', requestedAt: '2026-10-02T10:00:00.000Z', state: 'succeeded', finishedAt: '2026-10-02T10:00:01.000Z' }));
  mkdirSync(join(dir, 'agents', 'compiles', 'build', id), { recursive: true });
  writeFileSync(join(dir, 'agents', 'compiles', 'build', id, 'index.html'), '<!doctype html><meta charset="utf-8"><h1>Published in password mode ✨</h1>\n');
  await alice.openProject('synth');

  await page.goto(`${cloud.origin}/_/signin`);
  await expect(page.getByText(`halugraph asks for your password only on ${cloud.host}.`)).toBeVisible();
  await cloud.signIn(page, 'alice', { returnPath: '/alice/synth/' });
  await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true, null, SLOW);
  const button = page.getByTestId('publish-button');
  await expect(button).toBeEnabled(SLOW);
  await button.click();
  const dialog = page.getByTestId('publish-dialog');
  await expect(dialog.getByTestId('publish-build')).toHaveValue(id);
  await dialog.getByTestId('publish-submit').click();
  await expect(dialog).toHaveAttribute('data-state', 'published', SLOW);
  const site = await cloud.request({ host: cloud.siteHost('alice'), path: '/synth/' });
  expect(site.status).toBe(200);
  expect(site.text).toContain('Published in password mode ✨');
  expect(site.headers['set-cookie']).toBeUndefined();
});
