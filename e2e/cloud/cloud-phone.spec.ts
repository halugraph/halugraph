/**
 * A phone at the hosted halugraph, from signing in to a project and back (spec §7.1, §13.6): sign-up, sign-in, the dashboard and the
 * editor on a touch screen of 390×844 against a real gateway with the `process` backend. No page of it scrolls or zooms, one tap
 * opens a project and one tap leads back, and **Phone layout** and **Allow zoom** are the same choice in both. And the whole way once
 * with a thumb: sign in, a new project, the first message, the first start of an agent with its sign-in, questions in the terminal
 * and in the chat, a change taken back, a build, the Preview, and back to the dashboard. The agent is the fake `claude`.
 */
import { test as base, expect, type BrowserContext, type Page } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BROWSER_ARGS, runClient } from '../project';
import { CLOUD_BROWSER_ARGS, cloudFixtures, recordCspViolations, type CloudFixtures } from '../cloud';
import { Finger } from '../finger';
import { phoneAudit } from '../../scripts/phone-audit.mjs';

const test = base.extend<CloudFixtures<BrowserContext>>(cloudFixtures);
test.use({ launchOptions: { args: [...BROWSER_ARGS, ...CLOUD_BROWSER_ARGS] }, viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
test.skip(process.platform === 'win32', 'cloud mode is Linux-only (spec §13); cloudPlatformProblem is tested on every OS');

const SLOW = { timeout: 45_000 };
const nav = (page: Page) => page.getByRole('navigation', { name: 'Screens' });
const audited = (page: Page, what: string) => expect.poll(() => page.evaluate(phoneAudit), { message: what }).toEqual([]);
/** The page has nothing to scroll, two fingers do not zoom it and one cannot pull it. */
async function still(page: Page, what: string): Promise<void> {
  const below = () => page.evaluate(() => document.scrollingElement!.scrollHeight - innerHeight);
  expect(await below(), what).toBeLessThanOrEqual(0);
  const finger = await Finger.of(page);
  await finger.pinch({ x: 195, y: 400 }, 80, 260);
  expect(await page.evaluate(() => window.visualViewport!.scale), what).toBe(1);
  await finger.drag({ x: 195, y: 600 }, { x: 0, y: -300 });
  expect(await page.evaluate(() => scrollY), what).toBe(0);
}

test.describe('without an account yet', () => {
  test.use({ cloudOptions: { auth: 'password', config: { signup: { open: true, limits: { quotaGb: 5 }, reservedLogins: [] } } } });
  for (const [path, name] of [['signin', 'Sign in to halugraph'], ['signup', 'Create your halugraph account']] as const) {
    test(`${path}: it fits, does not scroll and does not zoom`, async ({ page, cloud }) => {
      await page.goto(`${cloud.origin}/_/${path}`);
      await expect(page.getByRole('heading', { name })).toBeVisible();
      await audited(page, path);
      await still(page, path);
    });
  }
});

test('dashboard → project → dashboard, a tap each; the settings are one', async ({ page, context, cloud }) => {
  test.setTimeout(240_000);
  const violations = await recordCspViolations(context);
  const alice = await cloud.api('alice');
  await alice.createProject('thumbs');
  await alice.openProject('thumbs');
  await cloud.signIn(page, 'alice', { returnPath: '/alice/' });
  const row = page.getByTestId('project-row').and(page.locator('[data-slug="thumbs"]'));
  await expect(row).toBeVisible();
  await still(page, 'dashboard');

  const open = async () => {
    const box = (await row.boundingBox())!;
    await row.tap({ position: { x: box.width * 0.7, y: box.height - 8 } });
    await page.waitForURL(`${cloud.origin}/alice/thumbs/`, SLOW);
    await expect(page.getByTestId('phone-bar')).toBeVisible(SLOW);
  };
  await open();
  const visited = await page.evaluate(() => history.length);
  await audited(page, 'the chat');
  await still(page, 'the chat');
  await expect(page.getByRole('textbox', { name: 'Message to the agent' })).toBeInViewport({ ratio: 1 });
  await page.getByTestId('phone-dashboard').tap();
  await expect(row).toBeVisible(SLOW);
  await expect(page).toHaveURL(`${cloud.origin}/alice/`);
  // the arrow leads up: there is no second dashboard after the project, so Back does not open the project again
  expect(await page.evaluate(() => history.length)).toBe(visited);
  await expect.poll(() => page.evaluate(() => (window as unknown as { navigation: { canGoForward: boolean } }).navigation.canGoForward)).toBe(true);

  await nav(page).getByRole('button', { name: /^Settings/ }).tap();
  await page.getByRole('switch', { name: 'Allow zoom' }).tap();
  await page.getByRole('radio', { name: 'Never' }).tap();
  await expect(nav(page)).toHaveCount(0);
  // the setting stays in sight, and from the top of the page a button leads to it
  const never = page.getByRole('radio', { name: 'Never' });
  await page.waitForTimeout(600);
  await expect(never).toBeInViewport();
  await expect(never).toBeFocused();
  await page.evaluate(() => scrollTo(0, 0));
  await expect(never).not.toBeInViewport();
  await page.getByTestId('phone-layout-button').tap();
  await expect(never).toBeInViewport();
  await page.goto(`${cloud.origin}/alice/thumbs/`);
  await page.getByTestId('phone-layout-button').tap(SLOW); // the desktop's bars, and the way back
  const dialog = page.getByRole('dialog', { name: 'Phone layout' });
  await expect(dialog.getByRole('switch', { name: 'Allow zoom' })).toBeChecked();
  await dialog.getByRole('radio', { name: 'Automatic' }).tap();
  await expect(page.getByTestId('phone-bar')).toBeVisible();
  await page.goto(`${cloud.origin}/alice/`);
  await expect(nav(page)).toBeVisible();
  expect(violations).toEqual([]);
});

test('a slow connection: the page says that the project opens and leads back', async ({ page, cloud }) => {
  test.setTimeout(240_000);
  const alice = await cloud.api('alice');
  await alice.createProject('slow');
  await alice.openProject('slow');
  await cloud.signIn(page, 'alice', { returnPath: '/alice/' });
  let load = () => {};
  const held = new Promise<void>((resolve) => (load = resolve));
  await page.route('**/_/ui/**/*.js', async (route) => (await held, route.continue()));
  await page.goto(`${cloud.origin}/alice/slow/`, { waitUntil: 'commit' });
  const boot = page.getByTestId('boot');
  await expect(boot).toContainText('Opening the project');
  await expect.poll(() => boot.evaluate((el) => getComputedStyle(el).opacity)).toBe('1');
  await audited(page, 'the loading page');
  const [answer] = await Promise.all([page.waitForResponse((r) => /\/_\/ui\/.*\/index-.*\.js$/.test(r.url())), load()]);
  expect(await answer.headerValue('content-encoding')).toBe('gzip');
  await expect(page.getByTestId('phone-bar')).toBeVisible(SLOW);
  await expect(boot).toHaveCount(0);

  await page.route('**/_/ui/**/*.js', () => {});
  await page.reload({ waitUntil: 'commit' });
  await boot.getByRole('link', { name: 'Dashboard' }).tap();
  await expect(page.getByTestId('project-row').first()).toBeVisible(SLOW);
  await expect(page).toHaveURL(`${cloud.origin}/alice/`);
});

test.describe('a first visit', () => {
  test.use({ startView: null, tutorialInvitation: true });

  test('the whole way with a thumb: from signing in to a running app and back', async ({ page, context, cloud }) => {
    test.setTimeout(300_000);
    const violations = await recordCspViolations(context);
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: cloud.origin });
    await context.route('https://sign-in.invalid/**', (r) => r.fulfill({ contentType: 'text/html', body: '<h1>Signed in</h1>' }));
    const shot = (name: string) => page.screenshot({ path: test.info().outputPath(`${name}.png`) });
    const finger = await Finger.of(page);

    await cloud.signIn(page, 'alice', { returnPath: '/alice/' });
    await page.getByRole('button', { name: 'New project', exact: true }).tap();
    const create = page.getByRole('dialog', { name: 'New project' });
    await create.getByRole('textbox', { name: 'Project name' }).fill('metronome');
    await create.getByRole('button', { name: 'Create' }).tap();
    const row = page.getByTestId('project-row').and(page.locator('[data-slug="metronome"]'));
    await expect(row).toBeVisible(SLOW);
    await expect(create).toBeHidden();
    await row.tap();
    await page.waitForURL(`${cloud.origin}/alice/metronome/`, SLOW);
    const message = page.getByRole('textbox', { name: 'Message to the agent' });
    await expect(message).toBeInViewport({ ratio: 1, ...SLOW });
    await expect(nav(page)).toHaveCount(0); // a new project: the chat alone

    // the first message waits for an agent
    await message.tap();
    await message.fill('A metronome with a big start button');
    await page.getByRole('button', { name: /^Send/ }).tap();
    await expect(page.getByTestId('timeline-user')).toContainText('A metronome');
    const root = cloud.projectDir(1001, 'metronome');
    mkdirSync(join(root, 'agents', 'tmp'), { recursive: true });
    writeFileSync(join(root, 'agents', 'tmp', 'fake-first-start'), '');
    const claude = page.getByRole('radio', { name: /^Claude Code/ });
    const choose = page.getByRole('button', { name: 'Choose one' });
    await expect(claude.or(choose).first()).toBeVisible(SLOW);
    if (!(await claude.isVisible())) await choose.tap();
    await expect(claude).toHaveAttribute('data-status', 'ready', SLOW);
    await claude.tap();
    await shot('1-start');
    await page.getByRole('button', { name: 'Start Claude Code' }).tap();

    // its first start, in the terminal
    const terminal = page.locator('[data-terminal-id]');
    const key = (name: string) => page.getByRole('toolbar', { name: 'Terminal keys' }).getByRole('button', { name, exact: true });
    await expect(terminal).toContainText('Select login method', SLOW);
    await audited(page, 'the terminal');
    await shot('2-login');
    await key('Enter').tap();
    await expect(terminal).toContainText('Paste the code here');
    const link = (await terminal.getByText('client_id').last().boundingBox())!;
    const [signIn] = await Promise.all([context.waitForEvent('page'), page.touchscreen.tap(link.x + link.width / 2, link.y + link.height / 2)]);
    await signIn.waitForLoadState();
    expect(signIn.url()).toContain('&state=state-5678');
    await signIn.close();
    await page.evaluate(() => navigator.clipboard.writeText('FAKE-1234#state-5678'));
    await key('Paste').tap();
    await expect(terminal).toContainText('FAKE-1234');
    await shot('3-code');
    await key('Enter').tap();
    await expect(terminal).toContainText('Do you trust the files');
    await still(page, 'the terminal'); // its swipe up is a key; the first answer stays
    const screenBox = (await terminal.boundingBox())!;
    await finger.drag({ x: screenBox.x + 150, y: screenBox.y + 200 }, { x: 0, y: 30 });
    await expect(terminal.locator('.xterm-rows > div').filter({ hasText: '❯' }).last()).toContainText('Yes, I trust');
    await key('Enter').tap();

    // connected: the chat again, and the message has arrived
    await expect(message).toBeInViewport({ ratio: 1, ...SLOW });
    await expect(page.getByTestId('timeline-notification').filter({ hasText: 'fake claude got: A metronome' })).toBeVisible(SLOW);
    await shot('4-connected');

    const client = async (args: string[], stdin?: string) => {
      const res = await runClient(root, args, { stdin, timeoutMs: 60_000 });
      expect(res.code, res.stderr).toBe(0);
      return res.json;
    };
    const asked = client(['ask', 'How fast should it start?', '--choice', '60', '--choice', '120']);
    const question = page.getByRole('group', { name: 'How fast should it start?' });
    await expect(question).toBeInViewport({ ratio: 1, ...SLOW });
    await shot('5-question');
    await question.getByRole('button', { name: '120' }).tap();
    expect((await asked).action).toBe('120');

    const edit = (summary: string, id: string) => client(['edit', '--file', '-'], JSON.stringify({ summary, ops: [{ op: 'add_node', graph: 'main', node: { id, type: 'ui/button', action: id } }] }));
    await edit('Added a beat', 'beat');
    const card = (name: string) => page.getByRole('group', { name, exact: true });
    await expect(card('Added a beat')).toContainText('Not saved yet', SLOW);
    await expect(nav(page).getByRole('button', { name: /^Graph/ })).toBeVisible();
    await audited(page, 'a change card');
    await shot('6-change');
    await card('Added a beat').getByRole('button', { name: 'Undo', exact: true }).tap();
    await expect(card('Added a beat')).toContainText('Undone');
    await edit('Added a pulse', 'pulse');
    await expect(card('Added a pulse')).toContainText('Not saved yet', SLOW);

    // a build
    await page.getByTestId('phone-bar').getByRole('button', { name: 'Compile' }).tap();
    const compiles = async () => page.evaluate(() => window.__halugraph!.store.getState().server!.compiles);
    await expect.poll(async () => (await compiles()).length, SLOW).toBe(1);
    const { id } = (await compiles())[0];
    await client(['compile', 'start', id]);
    await shot('7-building');
    const build = join(root, 'agents', 'compiles', 'build', id);
    mkdirSync(build, { recursive: true });
    writeFileSync(join(build, 'index.html'), '<!doctype html><meta name="viewport" content="width=device-width"><title>app</title><h1>START</h1>');
    await client(['compile', 'done', id, '--summary', 'built']);
    await expect(message).toBeVisible(); // no build takes the screen
    await page.getByRole('button', { name: 'Open the app' }).last().tap();
    await expect(page.frameLocator('iframe[title="App preview"]').locator('h1')).toHaveText('START', SLOW);
    await audited(page, 'the Preview');
    await shot('8-preview');

    await nav(page).getByRole('button', { name: /^Chat/ }).tap();
    await still(page, 'the chat');
    await page.getByTestId('phone-dashboard').tap();
    await expect(row).toBeVisible(SLOW);
    await expect(page).toHaveURL(`${cloud.origin}/alice/`);
    await shot('9-dashboard');
    expect(violations).toEqual([]);
  });
});
