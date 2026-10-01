/**
 * The integrated terminal (spec §11) against a REAL server PTY: open with Ctrl+`, run commands, resize,
 * reload (reattach with the replay, no garbage typed), exit → Restart, close with confirmation, the
 * terminal keys (Ctrl+`, Ctrl+Shift+`, F5 / Ctrl+S go to the shell), the unavailable state.
 *
 * Runs on Linux (the user's $SHELL) and on real Windows (Git Bash when installed, else PowerShell — the
 * commands below are written for a bash; the PowerShell fallback is covered by the unit tests).
 */
import type { Page } from '@playwright/test';
import type { TerminalInfo } from '../src/shared/types';
import { expect, startProject, test } from './fixtures';

/** Real PTYs are slower on Windows (ConPTY: 15–30 ms per key, seconds for a shell start). */
const SLOW = { timeout: 30_000 };

async function ready(page: Page, url: string) {
  await page.goto(url);
  await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true);
}

async function sessions(page: Page): Promise<TerminalInfo[]> {
  return page.evaluate(() => window.__halugraph!.store.getState().server?.terminals ?? []);
}

/** The terminal tab's rendered text (xterm's DOM renderer). */
function screenOf(page: Page, id: string) {
  return page.locator(`[data-terminal-id="${id}"] .xterm-rows`);
}

/** The id of the only (or newest) session, once the server lists it. */
async function newestId(page: Page, count = 1): Promise<string> {
  await expect.poll(async () => (await sessions(page)).length, SLOW).toBe(count);
  const list = await sessions(page);
  return list[list.length - 1].id;
}

/** Type a command line and wait until `marker` shows up in the output. */
async function run(page: Page, id: string, command: string, marker: string | RegExp) {
  await page.keyboard.type(command);
  await page.keyboard.press('Enter');
  await expect(screenOf(page, id)).toContainText(marker, SLOW);
}

/** Open a terminal with Ctrl+` and wait for the shell to be ready (a command round trip). */
async function openTerminal(page: Page): Promise<string> {
  await page.locator('[data-tour="welcome"]').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press('Control+Backquote');
  const id = await newestId(page);
  await expect(page.locator(`[data-terminal-id="${id}"] textarea`)).toBeFocused(SLOW);
  await run(page, id, 'echo ready-$((40+2))', 'ready-42');
  return id;
}

test('Ctrl+` opens a terminal in the project folder and runs commands', async ({ page, hlg }) => {
  await ready(page, hlg.url);
  const id = await openTerminal(page);
  // the bottom dock, next to Problems, titled by the shell
  const tab = page.locator('.dv-tab').filter({ has: page.locator('.hlg-terminal-tab') });
  await expect(tab).toHaveCount(1);
  await run(page, id, 'echo "unicode ✨ $HALUGRAPH_URL"', `unicode ✨ ${hlg.url.replace(/\/$/, '')}`);
  await run(page, id, 'echo "dir=[$(basename "$PWD")]"', 'dir=[e2e project ✨]');
  await expect(page.getByTestId('terminal-state')).toHaveText('Running');
});

test('resize follows the dock: the shell sees the new size', async ({ page, hlg }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await ready(page, hlg.url);
  const id = await openTerminal(page);
  const size = async () => page.evaluate((sid) => window.__halugraph!.store.getState().server?.terminals?.find((t) => t.id === sid), id);
  await expect.poll(async () => (await size())?.cols ?? 0, SLOW).toBeGreaterThan(40);
  const before = (await size())!;
  await run(page, id, 'stty size', `${before.rows} ${before.cols}`);
  await page.setViewportSize({ width: 1600, height: 900 });
  await expect.poll(async () => (await size())!.cols, SLOW).toBeGreaterThan(before.cols);
  const after = (await size())!;
  await page.keyboard.press('Control+l');
  await run(page, id, 'stty size', `${after.rows} ${after.cols}`);
});

test('a reload reattaches: the output is replayed and no query answers reach the shell', async ({ page, hlg }) => {
  await ready(page, hlg.url);
  const id = await openTerminal(page);
  // A program asks the terminal for the cursor position (CPR) and device attributes (DA) and reads the
  // answers. The replay after a reload contains these queries again: xterm answers them, and those
  // answers must be dropped — else the shell gets "^[[1;1R^[[?1;2c" typed on its prompt.
  await run(page, id, `printf 'before-\\033[6n\\033[c'; read -rs -d c _a; echo "reload-$((6*7))"`, 'reload-42');
  // (while a terminal has the keyboard, leaving the page asks first — Ctrl+W protection)
  await page.locator('[data-tour="welcome"]').click({ position: { x: 5, y: 5 } });
  await page.reload();
  await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true);
  await expect(screenOf(page, id)).toContainText('reload-42', SLOW);
  await expect(page.locator('.hlg-terminal-tab')).toHaveCount(1);
  await page.locator(`[data-terminal-id="${id}"]`).click();
  await run(page, id, 'echo after-$((1+1))', 'after-2');
  const text = await screenOf(page, id).innerText();
  expect(text).not.toMatch(/\d+;\d+R|1;2c|command not found|syntax error/);
});

test('exit shows the code; Restart opens a fresh shell in its place', async ({ page, hlg }) => {
  await ready(page, hlg.url);
  const id = await openTerminal(page);
  await page.keyboard.type('exit 3');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('terminal-state')).toHaveText('Exited with code 3', SLOW);
  await page.getByRole('button', { name: 'Restart' }).click();
  await expect.poll(async () => (await sessions(page)).map((s) => s.id), SLOW).not.toContain(id);
  const next = await newestId(page);
  expect(next).not.toBe(id);
  await expect(page.locator(`[data-terminal-id="${next}"] textarea`)).toBeFocused(SLOW);
  await run(page, next, 'echo restarted-$((2*3))', 'restarted-6');
});

test('closing a running terminal asks first; Close ends the session', async ({ page, hlg }) => {
  await ready(page, hlg.url);
  const id = await openTerminal(page);
  await page.getByTestId('terminal-status').getByRole('button', { name: 'Close' }).click();
  const dialog = page.getByRole('dialog', { name: 'Close terminal?' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.locator('.hlg-terminal-tab')).toHaveCount(1);
  await page.getByTestId('terminal-status').getByRole('button', { name: 'Close' }).click();
  await page.getByRole('dialog', { name: 'Close terminal?' }).getByRole('button', { name: 'Close terminal' }).click();
  await expect(page.locator('.hlg-terminal-tab')).toHaveCount(0);
  await expect.poll(async () => (await sessions(page)).map((s) => s.id), SLOW).not.toContain(id);
});

test('Ctrl+` leaves and re-enters the terminal; Ctrl+Shift+` opens another one', async ({ page, hlg }) => {
  await ready(page, hlg.url);
  const first = await openTerminal(page);
  const input = (id: string) => page.locator(`[data-terminal-id="${id}"] textarea`);
  await page.keyboard.press('Control+Backquote'); // back to the editor
  await expect(input(first)).not.toBeFocused();
  await page.keyboard.press('Control+Backquote'); // and into the terminal again
  await expect(input(first)).toBeFocused();
  await page.keyboard.press('Control+Shift+Backquote');
  const second = await newestId(page, 2);
  await expect(input(second)).toBeFocused(SLOW);
  await run(page, second, 'echo second-$((3*3))', 'second-9');
  expect((await sessions(page)).length).toBe(2);
});

test('inside the terminal F5 / Ctrl+S / Ctrl+P go to the shell: no compile, no save, no reload', async ({ page, hlg }) => {
  await ready(page, hlg.url);
  const id = await openTerminal(page);
  await page.evaluate(() => ((window as unknown as { __marker: number }).__marker = 42));
  // The shell's own `read` shows what it receives (%q quoting). It is a builtin, so it reads as soon as
  // "go-read" shows — no program start to wait for (Git Bash under ConPTY starts programs slowly).
  await run(page, id, `echo go-$((5+5)); IFS= read -r l; printf 'got:%q\\n' "$l"`, 'go-10');
  await page.keyboard.press('F5');
  await page.keyboard.press('Control+s'); // the tty's XOFF (never Save)…
  await page.keyboard.press('Control+q'); // …and XON
  await page.keyboard.press('Control+p');
  await page.keyboard.press('Enter');
  await expect(screenOf(page, id)).toContainText("got:$'\\E[15~\\020'", SLOW);
  expect(await page.evaluate(() => (window as unknown as { __marker?: number }).__marker)).toBe(42);
  expect(await page.evaluate(() => window.__halugraph!.store.getState().server?.compiles.length)).toBe(0);
  await expect(page.getByText(/^Saved/)).toHaveCount(0);
  await expect(page.getByRole('dialog')).toHaveCount(0); // no quick open
});

test('Find (Ctrl+Shift+F) highlights matches in the output', async ({ page, hlg }) => {
  await ready(page, hlg.url);
  const id = await openTerminal(page);
  await run(page, id, 'echo needle-$((1)); echo needle-$((2))', 'needle-2');
  await page.keyboard.press('Control+Shift+F');
  const box = page.getByRole('textbox', { name: 'Find in terminal' });
  await expect(box).toBeFocused();
  await box.fill('needle-');
  await expect(page.getByRole('search').getByText(/of [2-9]/)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(box).toBeHidden();
  await expect(page.locator(`[data-terminal-id="${id}"] textarea`)).toBeFocused();
});

test('terminals turned off (--no-terminal): the panel says why and shows the manual instructions', async ({ page }) => {
  const hlg = await startProject({ uiDir: process.env.HALUGRAPH_E2E_UI_DIR!, extraArgs: ['--no-terminal'] });
  try {
    await ready(page, hlg.url);
    await page.keyboard.press('Control+Backquote');
    const panel = page.locator('[data-tour="terminal"]');
    await expect(panel).toBeVisible();
    await expect(panel.getByTestId('terminal-unavailable-reason')).not.toBeEmpty();
    await expect(panel.getByTestId('agent-connect-card')).toBeVisible();
  } finally {
    await hlg.dispose();
  }
});

test('looks right in dark and light: themed from the app, ANSI colours readable, live theme switch', async ({ page, hlg }, testInfo) => {
  await page.setViewportSize({ width: 1400, height: 860 });
  await ready(page, hlg.url);
  const id = await openTerminal(page);
  await run(page, id, `printf '\\033[31mred \\033[32mgreen \\033[33myellow \\033[34mblue \\033[35mmagenta \\033[36mcyan \\033[1;33mbold-yellow\\033[0m %s\\n' "done-$((6*7))"`, 'done-42');
  await run(page, id, `printf 'see %s and %s\\n' graphs/main.yml https://example.com/docs`, 'see graphs/main.yml and https://example.com/docs');
  const background = () =>
    page.evaluate((sid) => {
      const host = document.querySelector(`[data-terminal-id="${sid}"]`)!;
      return getComputedStyle(host.closest('[data-tour^="terminal:"]')!).backgroundColor;
    }, id);
  const dark = await background();
  await page.screenshot({ path: testInfo.outputPath('terminal-dark.png') });
  await page.evaluate(() => window.__halugraph!.runCommand('view.toggleTheme'));
  await expect.poll(background).not.toBe(dark);
  await page.locator(`[data-terminal-id="${id}"]`).click();
  await page.screenshot({ path: testInfo.outputPath('terminal-light.png') });
  // the terminal was not re-created by the switch: its output is still there
  await expect(screenOf(page, id)).toContainText('done-42');
});

/** Click the middle of `needle` as rendered in the terminal's rows (xterm's DOM renderer). */
async function clickText(page: Page, id: string, needle: string) {
  const box = await page.evaluate(
    ({ sid, text }) => {
      // A row may be split into several spans (styles, glyph widths): search the row's joined text.
      for (const row of document.querySelectorAll(`[data-terminal-id="${sid}"] .xterm-rows > div`)) {
        const nodes: Text[] = [];
        const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
        for (let n = walker.nextNode(); n; n = walker.nextNode()) nodes.push(n as Text);
        const joined = nodes.map((n) => n.data).join('');
        const at = joined.indexOf(text);
        if (at < 0) continue;
        const locate = (offset: number): [Text, number] => {
          let rest = offset;
          for (const n of nodes) {
            if (rest <= n.data.length) return [n, rest];
            rest -= n.data.length;
          }
          const last = nodes[nodes.length - 1];
          return [last, last.data.length];
        };
        const range = document.createRange();
        range.setStart(...locate(at));
        range.setEnd(...locate(at + text.length));
        const r = range.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      }
      return null;
    },
    { sid: id, text: needle },
  );
  if (!box) throw new Error(`"${needle}" is not on the terminal screen`);
  // xterm looks for links on hover (asynchronously) and shows a pointer cursor once it found one
  const pointer = page.locator(`[data-terminal-id="${id}"] .xterm-cursor-pointer`);
  await expect(async () => {
    await page.mouse.move(box.x, box.y - 60); // another row: xterm asks the link providers again on the way back
    await page.mouse.move(box.x, box.y);
    await expect(pointer).toHaveCount(1, { timeout: 1000 });
  }).toPass(SLOW);
  await page.mouse.click(box.x, box.y);
}

test('links: a project path opens its graph, a URL opens a new browser tab', async ({ page, hlg, context }) => {
  await context.route('https://example.com/**', (route) => route.fulfill({ body: 'example', contentType: 'text/plain' }));
  await ready(page, hlg.url);
  const id = await openTerminal(page);
  await run(page, id, `clear; printf 'open %s now\\n' graphs/main.yml`, 'open graphs/main.yml now');
  await clickText(page, id, 'graphs/main.yml');
  await expect(page.locator('[data-tour="graph:main"]')).toBeVisible();
  await page.locator(`[data-terminal-id="${id}"]`).click();
  await run(page, id, `clear; printf 'docs at %s ok\\n' https://example.com/docs/x`, 'docs at https://example.com/docs/x ok');
  const popup = context.waitForEvent('page');
  await clickText(page, id, 'https://example.com/docs/x');
  expect((await popup).url()).toBe('https://example.com/docs/x');
});

test('Ctrl+W protection: leaving the page while a terminal has the keyboard asks first', async ({ page, hlg }) => {
  await ready(page, hlg.url);
  await openTerminal(page);
  const dialog = page.waitForEvent('dialog');
  await page.close({ runBeforeUnload: true });
  const d = await dialog;
  expect(d.type()).toBe('beforeunload');
  await d.dismiss(); // stay
  expect(page.isClosed()).toBe(false);
  await expect(page.getByTestId('terminal-state')).toHaveText('Running');
});
