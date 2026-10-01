/**
 * Idle workspaces (spec §13.4 "Idle" / "Lifecycle", §13.11 "cloud-idle"): with a short idle setting the gateway's
 * idle loop (here every second: `idleIntervalMs`; production every 60 s) stops a workspace whose open page is silent; the page says "Your workspace stopped — reload
 * to start it" (WebSocket close 4503), its reconnect loops stop, and Reload shows "Starting your workspace…" (200,
 * `no-store`, refreshing itself) and then the project again, with its files. An open but silent page is not activity.
 * A real gateway with the `process` backend (e2e/cloud.ts).
 */
import { test as base, expect, type Response } from '@playwright/test';
import { BROWSER_ARGS } from '../project';
import { CLOUD_BROWSER_ARGS, cloudFixtures, recordWebSocketCloses, type CloudFixtures, type WebSocketClose } from '../cloud';

const test = base.extend<CloudFixtures>(cloudFixtures);
test.use({ launchOptions: { args: [...BROWSER_ARGS, ...CLOUD_BROWSER_ARGS] } });
test.skip(process.platform === 'win32', 'cloud mode is Linux-only (spec §13); cloudPlatformProblem is tested on every OS');

const MENUBAR = '[data-tour="menubar"]';

// 15 s without activity (room for the set-up's own pauses on a loaded machine: each request is activity), checked by
// the idle loop every second (production: every 60 s)
const IDLE_MIN = 0.25;
test.use({ cloudOptions: { config: { idle: { stopAfterMin: IDLE_MIN, unattendedMaxH: 8 } }, idleIntervalMs: 1000 } });

test('a silent page’s workspace stops when idle; Reload shows “Starting…” and brings the project back', async ({ page, cloud }) => {
  // the stop comes ~15 s after the last activity, the restart a few seconds more
  test.setTimeout(180_000);
  const bob = await cloud.api('bob');
  await bob.createProject('quiet-drums', { name: 'Quiet drums' });
  await page.context().addInitScript(recordWebSocketCloses);
  await cloud.signIn(page, 'bob', { returnPath: '/bob/quiet-drums/' });
  // the project page's load is user activity (so are mutating calls and terminal input — not GETs, not an open socket)
  const openedAt = performance.now();
  await expect(page.locator(MENUBAR)).toContainText('Quiet drums', { timeout: 120_000 });
  await expect.poll(() => page.evaluate(() => window.__halugraph!.store.getState().wsConnected)).toBe(true);
  // something saved, to find again after the restart
  const saved = await page.evaluate(async () => {
    const r = await fetch('api/graph?name=main');
    return ((await r.json()) as { text?: string }).text ?? '';
  });
  expect(saved).toContain('nodes');

  // nothing happens on the page: the idle loop stops the workspace, the open page hears 4503 — never before the idle
  // time has passed since the page loaded, and soon after it (the loop runs every second: a loop that still ran at the
  // production minute would stop it ~a minute after the gateway started)
  const dialog = page.getByTestId('session-dialog');
  await expect(dialog).toHaveAttribute('data-ended', 'workspace-stopped', { timeout: 60_000 });
  const stoppedAfter = performance.now() - openedAt;
  expect(stoppedAfter, 'the stop came after the idle time').toBeGreaterThan(IDLE_MIN * 60_000 - 2_000);
  expect(stoppedAfter, 'the stop came soon after the idle time (the idle loop runs every second)').toBeLessThan(IDLE_MIN * 60_000 + 20_000);
  await expect(page.getByRole('dialog', { name: 'Your workspace stopped — reload to start it' })).toBeVisible();
  const uiSocketCloses = async () =>
    (await page.evaluate(() => (window as unknown as { __hlgWsCloses?: WebSocketClose[] }).__hlgWsCloses ?? [])).filter((c) => new URL(c.url).pathname === '/bob/quiet-drums/ws').map((c) => c.code);
  await expect.poll(uiSocketCloses).toEqual([4503]);
  // the page hears 4503 as the stop begins ("stopping"); it ends with the supervisor and its project servers
  await expect.poll(async () => (await bob.me()).workspace, { timeout: 60_000 }).toMatchObject({ status: 'stopped', reason: 'idle' });
  expect((await bob.me()).projects.find((p: { slug: string }) => p.slug === 'quiet-drums')).toMatchObject({ running: false });
  // the status bar keeps saying so; the page's loops stopped, so the workspace stays stopped until the user reloads
  await expect(page.getByTestId('status-session')).toHaveAttribute('data-ended', 'workspace-stopped');
  expect(await page.evaluate(() => window.__halugraph!.store.getState().wsConnected)).toBe(false);
  expect((await bob.me()).workspace.status).toBe('stopped');

  // Reload → "Starting your workspace…" (it refreshes itself every 2 s) → the project
  const documents: Response[] = [];
  page.on('response', (r) => {
    if (r.request().isNavigationRequest() && r.request().frame() === page.mainFrame()) documents.push(r);
  });
  const firstAnswer = page.waitForResponse((r) => r.request().isNavigationRequest() && new URL(r.url()).pathname === '/bob/quiet-drums/');
  await dialog.getByRole('button', { name: 'Reload' }).click();
  const starting = await firstAnswer;
  expect(starting.status()).toBe(200);
  expect(await starting.headerValue('cache-control')).toBe('no-store');
  const startingHtml = await starting.text();
  expect(startingHtml).toContain('<title>Starting your workspace…</title>');
  expect(startingHtml).toContain('<meta http-equiv="refresh" content="2">');

  await expect(page.locator(MENUBAR)).toContainText('Quiet drums', { timeout: 120_000 });
  await expect(page).toHaveURL(`${cloud.origin}/bob/quiet-drums/`);
  await expect(page.getByTestId('session-dialog')).toHaveCount(0);
  expect(documents.length).toBeGreaterThanOrEqual(2); // the starting page, then the UI
  expect((await bob.me()).workspace.status).toBe('running');
  const again = await page.evaluate(async () => {
    const r = await fetch('api/graph?name=main');
    return ((await r.json()) as { text?: string }).text ?? '';
  });
  expect(again).toBe(saved);
});
