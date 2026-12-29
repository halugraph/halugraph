/**
 * *(installers)* The start page (spec §14.6) in a real browser: the desktop start's fallback when no native folder
 * picker can run. The fake `BROWSER` (a script that records each URL it is given) gets the one-time token URL; the
 * page lands on the clean `/start/` URL; New folder → the project opens; a non-empty folder → the question → it
 * opens; the home folder and Documents are refused; a project already running → its URL (exit 3). The token is
 * spent after one use and the cookie is HttpOnly / SameSite=Strict. Screenshots in dark and light at 1280 and 375 px
 * (attached; also `start-page-<scheme>-<width>.png` in the test's output folder).
 *
 * Two ways in, the same flows:
 *  - `halugraph --desktop` (the real CLI, `HALUGRAPH_DIALOGS=none`: no native picker; `runDesktop` → `startStartPage`)
 *    — skipped, with the reason, only on a checkout whose CLI does not name `--desktop`;
 *  - a harness script (written into the test's world) that calls `startStartPage` with the real `startServer` and
 *    the real browser opener, as the desktop flow does — so the page, the routes and the cookie are checked now.
 *
 * Every world: temp `HOME` (the start page's home folder), `HALUGRAPH_HOME`, `HALUGRAPH_NO_UPDATE=1`, deterministic
 * git, the OpenCode guards (`worldEnv`). Processes go through `launchServer` (the leftover guard; parent-watch).
 * POSIX only: on Windows `halugraph.exe` always has its own picker, so the start page practically never runs there
 * (§14.6); its Windows coverage is the vitest suite `src/server/desktop/startPage*.test.ts` (pure path rules).
 */
import { spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expect, test, type Page, type TestInfo } from '@playwright/test';
import { DESKTOP_TEXT, fillText } from '../src/shared/desktop';
import { removeTreeSync } from '../src/server/testSpawn';
import { launchServer, requestStop, waitForExit, worldEnv } from './project';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = join(REPO, 'src', 'server', 'cli.ts');

test.skip(process.platform === 'win32', 'the start page is the POSIX fallback (spec §14.6: halugraph.exe always has its own picker); Windows: src/server/desktop/startPage*.test.ts');

/** Whether this checkout's CLI knows `--desktop` (its usage names it). */
function cliKnowsDesktop(): boolean {
  const r = spawnSync(process.execPath, ['--import', 'tsx', CLI, '--help'], { cwd: REPO, encoding: 'utf8', timeout: 60_000, env: { ...process.env, HALUGRAPH_NO_UPDATE: '1' } });
  return /--desktop\b/.test(`${r.stdout}${r.stderr}`);
}
const CLI_HAS_DESKTOP = process.platform !== 'win32' && cliKnowsDesktop();

/** The harness: `startStartPage` with the real server and opener, exit codes as the CLI's (§14.5 step 5, §14.6). */
const HARNESS = `
const repo = process.env.HLG_E2E_REPO;
const imp = (rel) => import(new URL(rel, repo).href);
const { startStartPage } = await imp('src/server/desktop/startPage.ts');
const { startServer, AlreadyRunningError } = await imp('src/server/server.ts');
const { openBrowser } = await imp('src/server/open.ts');
const page = await startStartPage({
  home: process.env.HOME,
  halugraphHome: process.env.HALUGRAPH_HOME || '',
  open: (url) => void openBrowser(url),
  startProject: async (folder) => {
    try {
      const s = await startServer({ root: folder, port: 0, uiDir: process.env.HLG_E2E_UI_DIR, open: false });
      process.stdout.write('halugraph: listening on ' + s.url + '\\n');
      void s.closed.then(() => process.exit(0));
      return { url: s.url };
    } catch (err) {
      if (err instanceof AlreadyRunningError) return { url: err.url, alreadyRunning: true };
      throw err;
    }
  },
});
const end = await page.done;
if (end === 'running') process.exit(3);
if (end === 'expired') process.exit(1);
`;

type Way = 'cli' | 'harness';

interface Desktop {
  /** The world and the start page's home folder (`HOME`). */
  home: string;
  child: ChildProcess;
  /** The token URL the fake browser was given. */
  tokenUrl: string;
  /** Every URL the fake browser was given so far. */
  browserUrls(): string[];
  env: NodeJS.ProcessEnv;
  label: string;
  dispose(): Promise<void>;
}

function uiDir(): string {
  const dir = process.env.HALUGRAPH_E2E_UI_DIR;
  if (!dir) throw new Error('HALUGRAPH_E2E_UI_DIR is not set — run through playwright.config.ts (global-setup.ts)');
  return dir;
}

function labelOf(testInfo: TestInfo): string {
  return `${testInfo.file.split(/[\\/]/).pop()}:${testInfo.line} › ${testInfo.title}`;
}

/** A world with a fake browser, and `halugraph --desktop` (or the harness) started in it. */
async function startDesktop(way: Way, testInfo: TestInfo, prepare?: (home: string) => void): Promise<Desktop> {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'hlg-e2e-start-')));
  writeFileSync(join(home, 'gitconfig'), '');
  const log = join(home, 'browser.log');
  const fake = join(home, 'fake-browser.sh');
  writeFileSync(fake, `#!/bin/sh\nprintf '%s\\n' "$1" >> '${log}'\n`, { mode: 0o755 });
  prepare?.(home);
  const env: NodeJS.ProcessEnv = { ...worldEnv(home), HALUGRAPH_NO_UPDATE: '1', HALUGRAPH_DIALOGS: 'none', BROWSER: fake, HLG_E2E_REPO: pathToFileURL(`${REPO}/`).href, HLG_E2E_UI_DIR: uiDir() };
  let args: string[];
  if (way === 'cli') {
    args = ['--import', 'tsx', CLI, '--desktop', '--port', '0', '--ui-dir', uiDir()];
  } else {
    const script = join(home, 'start-page-harness.mjs');
    writeFileSync(script, HARNESS);
    args = ['--import', 'tsx', script];
  }
  const label = labelOf(testInfo);
  let child: ChildProcess | undefined;
  // resolves at "listening on" (the project's server), rejects when the process ends first: both are fine here
  launchServer({ args, env, removeOnOrphan: home, label, startTimeoutMs: 600_000, onSpawn: (c) => (child = c) }).catch(() => undefined);
  const browserUrls = () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : []);
  const desktop: Desktop = {
    home,
    child: child!,
    tokenUrl: '',
    browserUrls,
    env,
    label,
    async dispose() {
      requestStop(child!, 'http://127.0.0.1/');
      await waitForExit(child!, 5000);
      removeTreeSync(home);
    },
  };
  try {
    await expect.poll(() => browserUrls().length, { timeout: 30_000, message: 'the fake browser never got the start page' }).toBeGreaterThan(0);
  } catch (err) {
    await desktop.dispose();
    throw err;
  }
  desktop.tokenUrl = browserUrls()[0];
  return desktop;
}

/** Open the token URL; the page lands on the clean /start/ URL showing the home folder. */
async function enterStartPage(page: Page, d: Desktop): Promise<void> {
  await page.goto(d.tokenUrl);
  await expect(page).toHaveURL(new URL('/start/', d.tokenUrl).href);
  await expect(page.getByRole('heading', { name: DESKTOP_TEXT.pickerTitle })).toBeVisible();
  await expect(page.getByLabel('Folder', { exact: true })).toHaveValue(d.home);
}

/** The project's editor at `url` (the menu bar shows), and its root. */
async function expectProject(page: Page, root: string): Promise<void> {
  await expect(page).toHaveURL(/^http:\/\/127\.0\.0\.1:\d+\/$/);
  await expect(page.getByTestId('simple-bar')).toBeVisible({ timeout: 30_000 }); // nothing in it yet: the chat (spec §7.1)
  const info = await page.evaluate(() => fetch('/api/project').then((r) => r.json()));
  expect(info.root).toBe(root);
  expect(existsSync(join(root, '.hlg'))).toBe(true);
}

for (const way of ['harness', 'cli'] as const) {
  test.describe(way === 'cli' ? 'halugraph --desktop → the start page' : 'the start page (startStartPage harness)', () => {
    test.skip(way === 'cli' && !CLI_HAS_DESKTOP, 'halugraph --desktop is not wired yet (WP2 / INT: cli.ts → runDesktop → startStartPage); the harness runs these flows meanwhile');

    let d: Desktop | null = null;
    test.afterEach(async () => {
      await d?.dispose();
      d = null;
    });

    test('the one-time URL becomes a cookie: the token works once, the cookie is HttpOnly and SameSite=Strict', async ({ page, browser }, testInfo) => {
      d = await startDesktop(way, testInfo);
      expect(d.tokenUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/start\/[A-Za-z0-9_-]{43}\/$/);
      await enterStartPage(page, d);
      const port = new URL(d.tokenUrl).port;
      const cookies = await page.context().cookies();
      expect(cookies).toHaveLength(1);
      expect(cookies[0]).toMatchObject({ name: `hlg_start_${port}`, path: '/start/', httpOnly: true, sameSite: 'Strict', secure: false, domain: '127.0.0.1' });
      expect(await page.evaluate(() => document.cookie)).toBe('');
      // another browser profile (or another local user who read the URL) gets nothing
      const other = await browser.newContext();
      try {
        const p2 = await other.newPage();
        expect((await p2.goto(d.tokenUrl))!.status()).toBe(404);
        expect((await p2.goto(new URL('/start/', d.tokenUrl).href))!.status()).toBe(404);
        expect((await p2.goto(new URL('/start/api/folders', d.tokenUrl).href))!.status()).toBe(404);
      } finally {
        await other.close();
      }
      // a reload keeps working with the cookie
      await page.reload();
      await expect(page.getByLabel('Folder', { exact: true })).toHaveValue(d.home);
    });

    test('New folder “my synth ✨” → the project opens there; the browser was opened only for the start page', async ({ page }, testInfo) => {
      d = await startDesktop(way, testInfo, (home) => mkdirSync(join(home, 'existing')));
      await enterStartPage(page, d);
      await expect(page.getByRole('button', { name: 'existing', exact: true })).toBeVisible();
      await page.getByRole('button', { name: 'New folder…' }).click();
      await page.getByLabel('Name of the new folder').fill('my synth ✨');
      await page.getByRole('button', { name: 'Create and open' }).click();
      await expectProject(page, join(d.home, 'my synth ✨'));
      expect(d.browserUrls()).toEqual([d.tokenUrl]);
      // the start page's listener is gone
      await expect.poll(() => fetch(d!.tokenUrl).then(() => 'answered', () => 'closed')).toBe('closed');
    });

    test('a non-empty folder → the question → Make it a project → it opens, its files kept', async ({ page }, testInfo) => {
      d = await startDesktop(way, testInfo, (home) => {
        mkdirSync(join(home, 'notes ✨'));
        writeFileSync(join(home, 'notes ✨', 'todo.txt'), 'buy strings\n');
      });
      await enterStartPage(page, d);
      await page.getByRole('button', { name: 'notes ✨', exact: true }).click();
      await expect(page.getByLabel('Folder', { exact: true })).toHaveValue(join(d.home, 'notes ✨'));
      await page.getByRole('button', { name: 'Open', exact: true }).click();
      const ask = page.getByRole('alertdialog', { name: DESKTOP_TEXT.confirmTitle });
      await expect(ask).toBeVisible();
      await expect(ask).toContainText(fillText(DESKTOP_TEXT.confirmText, { name: 'notes ✨', items: '1 item' }));
      expect(existsSync(join(d.home, 'notes ✨', '.hlg'))).toBe(false);
      await page.getByRole('button', { name: DESKTOP_TEXT.confirmNo }).click();
      await expect(ask).toBeHidden();
      await page.getByRole('button', { name: 'Open', exact: true }).click();
      await page.getByRole('button', { name: DESKTOP_TEXT.confirmYes }).click();
      await expectProject(page, join(d.home, 'notes ✨'));
      expect(readFileSync(join(d.home, 'notes ✨', 'todo.txt'), 'utf8')).toBe('buy strings\n');
    });

    test('the home folder and Documents are refused; nothing is created; another folder still opens', async ({ page }, testInfo) => {
      d = await startDesktop(way, testInfo, (home) => mkdirSync(join(home, 'Documents')));
      await enterStartPage(page, d);
      await page.getByRole('button', { name: 'Open', exact: true }).click();
      await expect(page.getByRole('alert')).toHaveText(DESKTOP_TEXT.refusedHome);
      await page.getByRole('button', { name: 'Documents', exact: true }).click();
      await expect(page.getByLabel('Folder', { exact: true })).toHaveValue(join(d.home, 'Documents'));
      await page.getByRole('button', { name: 'Open', exact: true }).click();
      await expect(page.getByRole('alert')).toHaveText(fillText(DESKTOP_TEXT.refusedUserFolder, { path: join(d.home, 'Documents') }));
      expect(existsSync(join(d.home, '.hlg'))).toBe(false);
      expect(existsSync(join(d.home, 'Documents', '.hlg'))).toBe(false);
      // a name Windows cannot store
      await page.getByRole('button', { name: 'Up', exact: true }).click();
      await expect(page.getByLabel('Folder', { exact: true })).toHaveValue(d.home);
      await page.getByRole('button', { name: 'New folder…' }).click();
      await page.getByLabel('Name of the new folder').fill('con');
      await page.getByLabel('Name of the new folder').press('Enter');
      await expect(page.getByRole('alert')).toContainText('“con” is a reserved device name on Windows');
      expect(existsSync(join(d.home, 'con'))).toBe(false);
      await page.getByLabel('Name of the new folder').fill('synth');
      await page.getByRole('button', { name: 'Create and open' }).click();
      await expectProject(page, join(d.home, 'synth'));
    });

    test('a project already running → the page goes to its URL and the start ends with exit code 3', async ({ page }, testInfo) => {
      d = await startDesktop(way, testInfo);
      const root = join(d.home, 'running ✨');
      const running = await launchServer({
        args: ['--import', 'tsx', CLI, root, '--port', '0', '--no-open', '--ui-dir', uiDir()],
        env: d.env,
        removeOnOrphan: d.home,
        label: d.label,
      });
      try {
        await enterStartPage(page, d);
        await page.getByLabel('Folder', { exact: true }).fill(root);
        await page.getByLabel('Folder', { exact: true }).press('Enter');
        await expect(page.getByRole('button', { name: 'graphs', exact: true })).toBeVisible();
        await page.getByRole('button', { name: 'Open', exact: true }).click();
        await page.waitForURL(running.url);
        await expect(page.locator('[data-tour="menubar"]')).toBeVisible({ timeout: 30_000 });
        await expect.poll(() => d!.child.exitCode, { timeout: 30_000 }).toBe(3);
      } finally {
        requestStop(running.child, running.url);
        await waitForExit(running.child, 5000);
      }
    });

    test('the page in dark and light, at 1280 and 375 px: no sideways scroll on a phone', async ({ page }, testInfo) => {
      d = await startDesktop(way, testInfo, (home) => {
        for (const name of ['Music', 'my synth ✨', 'Projects', '.config', 'a folder with a rather long name to see how it wraps']) mkdirSync(join(home, name));
        mkdirSync(join(home, 'home', 'desktop'), { recursive: true });
        mkdirSync(join(home, 'Projects', 'drum machine'));
        writeFileSync(join(home, 'home', 'desktop', 'recent.json'), JSON.stringify({ folders: [join(home, 'Projects', 'drum machine')] }));
      });
      await enterStartPage(page, d);
      await expect(page.getByRole('button', { name: join(d.home, 'Projects', 'drum machine') })).toBeVisible();
      for (const scheme of ['dark', 'light'] as const) {
        for (const width of [1280, 375]) {
          await page.emulateMedia({ colorScheme: scheme });
          await page.setViewportSize({ width, height: width === 375 ? 760 : 800 });
          expect(await page.evaluate(() => document.documentElement.scrollWidth), `${scheme} ${width}`).toBeLessThanOrEqual(width);
          const bg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
          expect(bg, scheme).toBe(scheme === 'dark' ? 'rgb(24, 24, 24)' : 'rgb(248, 248, 248)');
          const file = testInfo.outputPath(`start-page-${scheme}-${width}.png`);
          await page.screenshot({ path: file, fullPage: true });
          await testInfo.attach(`start page ${scheme} ${width}`, { path: file, contentType: 'image/png' });
        }
      }
      // the question, in both schemes
      mkdirSync(join(d.home, 'Music', 'old'));
      await page.getByRole('button', { name: 'Music', exact: true }).click();
      await page.getByRole('button', { name: 'Open', exact: true }).click();
      await expect(page.getByRole('alertdialog')).toBeVisible();
      for (const scheme of ['dark', 'light'] as const) {
        await page.emulateMedia({ colorScheme: scheme });
        const file = testInfo.outputPath(`start-page-question-${scheme}-375.png`);
        await page.screenshot({ path: file, fullPage: true });
        await testInfo.attach(`the question ${scheme}`, { path: file, contentType: 'image/png' });
      }
    });
  });
}
