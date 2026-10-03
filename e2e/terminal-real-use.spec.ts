/**
 * The integrated terminal in real use (spec §11), against a REAL server PTY — what an artist (or the agent
 * running in the tab) actually does with it, beyond terminal.spec.ts's basics:
 *
 *  - fast typing and a 2 MiB paste (split into ≤ 1 MiB frames: the server drops a bigger frame);
 *  - full-screen programs (vim, less) and mouse reporting;
 *  - a resize storm from dragging the dock splitter (debounced; the shell still gets every key);
 *  - a reload during heavy output (the replay is clean, the shell gets no garbage);
 *  - two browser tabs on one session; Ctrl+C / Ctrl+D / Ctrl+Z reach the shell (no app undo);
 *  - copy of a selection, screen-reader mode;
 *  - a server restart while the page stays open: the page's token is stale — Restart still works;
 *  - no leaks after opening and closing 50 terminals (sockets, observers, listeners, heap).
 *
 * Runs on Linux (the user's $SHELL) and real Windows (Git Bash). Programs that Git Bash does not ship
 * (htop) are not used; vim and less come with Git for Windows. On Linux the vim test runs `vim`, else `vi` when it
 * is Vim (Ubuntu's vim-tiny ships only `vi`), as the session's shell finds them; with neither it is skipped, saying so.
 */
import type { Page, WebSocket as PwWebSocket } from '@playwright/test';
import type { TerminalInfo } from '../src/shared/types';
import { RESIZE_DEBOUNCE_MS } from '../src/ui/terminal/connection';
import { expect, test } from './fixtures';

const SLOW = { timeout: 30_000 };
const WIN = process.platform === 'win32';

async function ready(page: Page, url: string) {
  await page.goto(url);
  await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true);
}

async function sessions(page: Page): Promise<TerminalInfo[]> {
  return page.evaluate(() => window.__halugraph!.store.getState().server?.terminals ?? []);
}

function screenOf(page: Page, id: string) {
  return page.locator(`[data-terminal-id="${id}"] .xterm-rows`);
}

/** The visible rows of the terminal, one string per row (xterm's DOM renderer). */
async function rowsOf(page: Page, id: string): Promise<string[]> {
  return page.locator(`[data-terminal-id="${id}"] .xterm-rows > div`).allInnerTexts();
}

async function newestId(page: Page, count = 1): Promise<string> {
  await expect.poll(async () => (await sessions(page)).length, SLOW).toBe(count);
  const list = await sessions(page);
  return list[list.length - 1].id;
}

async function run(page: Page, id: string, command: string, marker: string | RegExp) {
  await page.keyboard.type(command);
  await page.keyboard.press('Enter');
  await expect(screenOf(page, id)).toContainText(marker, SLOW);
}

async function openTerminal(page: Page): Promise<string> {
  await page.locator('[data-tour="welcome"]').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press('Control+Backquote');
  const id = await newestId(page);
  await expect(page.locator(`[data-terminal-id="${id}"] textarea`)).toBeFocused(SLOW);
  await run(page, id, 'echo ready-$((40+2))', 'ready-42');
  return id;
}

/**
 * Wait until the shell shows its prompt again after `marker` (the last row ends with `$`). Windows: a
 * Ctrl+C / Ctrl+Z is delivered asynchronously there and the console flushes the input queue when it
 * arrives — keys typed before the new prompt can be lost (a user types after the prompt, too).
 */
async function promptAfter(page: Page, id: string, marker: string) {
  await expect
    .poll(async () => {
      const text = (await rowsOf(page, id)).join('\n');
      const at = text.lastIndexOf(marker);
      return at < 0 ? '' : text.slice(at + marker.length).replace(/\s+$/, '');
    }, SLOW)
    .toMatch(/\$$/);
}

/** Paste `text` into the focused terminal the way the browser does (a `paste` event with clipboard data). */
async function paste(page: Page, id: string, text: string) {
  await page.locator(`[data-terminal-id="${id}"] textarea`).evaluate((el, t) => {
    const data = new DataTransfer();
    data.setData('text/plain', t);
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  }, text);
}

/** Every text (control) and binary frame the page sends on a terminal socket. */
function recordFrames(page: Page) {
  const sent: { text: string[]; binaryBytes: number[] } = { text: [], binaryBytes: [] };
  const closed: string[] = [];
  page.on('websocket', (ws: PwWebSocket) => {
    if (!ws.url().includes('/ws/terminal/')) return;
    ws.on('framesent', (f) => {
      if (typeof f.payload === 'string') sent.text.push(f.payload);
      else sent.binaryBytes.push(f.payload.length);
    });
    ws.on('close', () => closed.push(ws.url()));
  });
  return { sent, closed, resizes: () => sent.text.filter((t) => t.includes('"resize"')).map((t) => JSON.parse(t) as { cols: number; rows: number }) };
}

/** One size change of a terminal as the page handled it: its frame's start and the time after the terminal's refit. */
interface Refit {
  frame: number;
  after: number;
}
type RefitWindow = Window & { __hlgRefits: Refit[] };

/**
 * Record when terminal `id` handles a size change, in the page's own clock. TerminalView refits in the
 * animation frame after its ResizeObserver fires and calls the connection's `resize` there, which restarts
 * the debounce timer. This observer is created later on the same element, so its frame callback runs right
 * after the terminal's refit in the same frame: `frame` ≤ the refit's `resize` call ≤ `after`.
 */
async function recordRefits(page: Page, id: string) {
  await page.evaluate((sid) => {
    const host = document.querySelector(`[data-terminal-id="${sid}"]`)!;
    const w = window as unknown as RefitWindow;
    w.__hlgRefits = [];
    let pending = false;
    let first = true;
    new ResizeObserver(() => {
      if (first) return void (first = false); // the observer's initial notification: no size change
      if (pending) return;
      pending = true;
      requestAnimationFrame((frame) => {
        pending = false;
        w.__hlgRefits.push({ frame, after: performance.now() });
      });
    }).observe(host);
  }, id);
}

/**
 * How many resize messages a `debounceMs` debounce may send for these refits: one per pause in which the
 * timer could have fired before the next refit restarted it (the next refit's `resize` call — at most its
 * `after` — came ≥ debounceMs after this one's — at least its `frame`), plus the last refit's message.
 */
function debouncedSendsAllowed(refits: Refit[], debounceMs: number): number {
  let pauses = 0;
  for (let i = 0; i + 1 < refits.length; i++) if (refits[i + 1].after - refits[i].frame >= debounceMs) pauses++;
  return pauses + 1;
}

test('fast typing: every character arrives in order', async ({ page, hlg }) => {
  await ready(page, hlg.url);
  const id = await openTerminal(page);
  // letters, digits, punctuation the shell would expand (quoted by read -r), unicode
  const line = Array.from({ length: 40 }, (_, i) => `w${i}-äöü✨{}[]$~`).join(' ');
  await run(page, id, `IFS= read -r l; printf 'len=%d\\n' "\${#l}"`, '');
  const started = Date.now();
  await page.keyboard.type(line); // no delay between keys
  await page.keyboard.press('Enter');
  await expect(screenOf(page, id)).toContainText(`len=${[...line].length}`, SLOW);
  test.info().annotations.push({ type: 'typing', description: `${[...line].length} characters in ${Date.now() - started} ms` });
  const sum = `${Array.from(new TextEncoder().encode(line)).reduce((a, b) => (a * 31 + b) % 1000003, 7)}`;
  await run(page, id, `h=7; for b in $(printf '%s' "$l" | od -An -v -tu1); do h=$(( (h*31+b) % 1000003 )); done; echo "sum=$h"`, `sum=${sum}`);
});

test('a 2 MiB paste arrives complete, in frames of at most 1 MiB, without dropping the connection', async ({ page, hlg }) => {
  // Windows: Git Bash under ConPTY takes pasted input at ~7 KB/s (measured: 256 KiB in 35 s, whatever the
  // frame size or pacing) — 2 MiB would take ~5 minutes. There the paste is 300 KiB: still several frames,
  // complete and in order through ConPTY; the > 1 MiB frame limit itself is covered on Linux.
  test.setTimeout(WIN ? 180_000 : 90_000);
  const frames = recordFrames(page);
  await ready(page, hlg.url);
  const id = await openTerminal(page);
  // 21 000 lines of 100 bytes (multi-byte characters included) = 2.1 MB > 2 MiB
  const lines: string[] = [];
  for (let i = 0; i < (WIN ? 3_100 : 21_000); i++) lines.push(`${String(i).padStart(6, '0')} ✨ ${'x'.repeat(88)}`);
  const text = lines.join('\n') + '\n';
  const bytes = new TextEncoder().encode(text).length;
  expect(bytes).toBeGreaterThan(WIN ? 300 * 1024 : 2 * 1024 * 1024);
  // no echo, no line discipline limits: count the bytes, stop at the end marker line
  await run(page, id, `stty -echo; n=$(head -n ${lines.length} | wc -c); stty echo; echo "got=$n"`, '');
  await paste(page, id, text);
  // xterm turns \n into \r, the tty's ICRNL turns it back
  await expect(screenOf(page, id)).toContainText(`got=${bytes}`, { timeout: WIN ? 150_000 : 60_000 });
  expect(frames.sent.binaryBytes.filter((n) => n > 1024).length, 'split into several frames').toBeGreaterThanOrEqual(2);
  const big = frames.sent.binaryBytes.filter((n) => n > 1024 * 1024);
  expect(big, 'no frame above 1 MiB').toEqual([]);
  expect(frames.closed, 'the socket stayed open').toEqual([]);
  await expect(page.getByTestId('terminal-state')).toHaveText('Running');
});

/** The Vim the session's shell finds: `vim`, else `vi` when it is Vim (Ubuntu's vim-tiny), else null. */
async function vimOf(page: Page, id: string): Promise<'vim' | 'vi' | null> {
  const said = /^editor-42=(vim|vi|none)$/;
  await run(page, id, `if command -v vim >/dev/null; then e=vim; elif vi --version 2>/dev/null | head -n 1 | grep -q '^VIM'; then e=vi; else e=none; fi; echo "editor-$((40+2))=$e"`, /editor-42=/);
  const found = (await rowsOf(page, id)).map((r) => said.exec(r.trim())?.[1]).find(Boolean);
  expect(found, 'the shell said which Vim it finds').toBeDefined();
  return found === 'none' ? null : (found as 'vim' | 'vi');
}

test('full-screen programs: vim edits a file, the screen comes back afterwards (vim, or a vi that is Vim; skipped, saying so, where the shell finds neither)', async ({ page, hlg }) => {
  await ready(page, hlg.url);
  const id = await openTerminal(page);
  const vim = await vimOf(page, id);
  test.skip(vim === null, 'no Vim on this machine: the shell finds neither `vim` nor a `vi` that is Vim (install vim or vim-tiny)');
  test.info().annotations.push({ type: 'vim', description: `ran as \`${vim}\`` });
  await run(page, id, 'echo before-vim-$((3*3))', 'before-vim-9');
  await page.keyboard.type(`${vim} -u NONE -N vim-test.txt`);
  await page.keyboard.press('Enter');
  await expect(screenOf(page, id)).toContainText('~', SLOW); // vim's empty-line markers (alternate screen)
  await expect(screenOf(page, id)).not.toContainText('before-vim-9');
  await page.keyboard.type('ihello from vim ✨');
  await page.keyboard.press('Escape');
  await page.keyboard.type(':wq');
  await page.keyboard.press('Enter');
  await expect(screenOf(page, id)).toContainText('before-vim-9', SLOW); // the normal screen is back
  await run(page, id, 'cat vim-test.txt', 'hello from vim ✨');
});

test('full-screen programs: less pages, the shell comes back afterwards', async ({ page, hlg }) => {
  await ready(page, hlg.url);
  const id = await openTerminal(page);
  await page.keyboard.type('seq 1 5000 | less');
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await rowsOf(page, id))[0], SLOW).toBe('1');
  await page.keyboard.press('Shift+G'); // the end
  await expect.poll(async () => (await rowsOf(page, id)).some((r) => r.trim() === '5000'), SLOW).toBe(true);
  await page.keyboard.press('q');
  await run(page, id, 'echo after-less-$((2+2))', 'after-less-4');
});

test('mouse reporting: a program that asks for mouse events gets the click', async ({ page, hlg }) => {
  await ready(page, hlg.url);
  const id = await openTerminal(page);
  // X10 mouse reporting on; read the 6-byte report (ESC [ M b x y), print it quoted, mouse off
  await run(page, id, `printf 'click-me\\033[?1000h\\n'; IFS= read -rsn6 m; printf '\\033[?1000l'; printf 'mouse:%q\\n' "$m"`, 'click-me');
  const host = page.locator(`[data-terminal-id="${id}"] .xterm-screen`);
  const box = (await host.boundingBox())!;
  await page.mouse.click(box.x + 40, box.y + 40);
  await expect(screenOf(page, id)).toContainText(/mouse:\$'\\E\[M/, SLOW);
});

test('dragging the dock splitter: resizes are debounced, the shell ends with the final size and loses no key', async ({ page, hlg }) => {
  const frames = recordFrames(page);
  await page.setViewportSize({ width: 1400, height: 900 });
  await ready(page, hlg.url);
  const id = await openTerminal(page);
  const before = frames.resizes().length;
  // the sash between the editor area and the bottom dock (dockview): the lowest horizontal sash above the tab
  const host = page.locator(`[data-terminal-id="${id}"]`);
  const hostBox = (await host.boundingBox())!;
  const sashY = await page.evaluate((top) => {
    const ys = [...document.querySelectorAll('.dv-sash')]
      .map((el) => el.getBoundingClientRect())
      .filter((r) => r.width > r.height && r.bottom <= top && r.width > 200)
      .map((r) => r.top + r.height / 2);
    return Math.max(...ys);
  }, hostBox.y);
  expect(sashY).toBeGreaterThan(100);
  await recordRefits(page, id);
  const x = hostBox.x + hostBox.width / 2;
  await page.mouse.move(x, sashY);
  await page.mouse.down();
  for (let i = 0; i < 40; i++) await page.mouse.move(x, sashY + (i % 2 === 0 ? -120 : 60) + i, { steps: 2 });
  await page.mouse.move(x, sashY - 150, { steps: 3 });
  await page.mouse.up();
  const server = async () => (await sessions(page)).find((s) => s.id === id)!;
  const shown = () => page.evaluate((sid) => document.querySelectorAll(`[data-terminal-id="${sid}"] .xterm-rows > div`).length, id);
  // both read on every poll: the page's last refit may still be on its way when the drag ends
  await expect.poll(async () => (await server()).rows === (await shown()), SLOW).toBe(true);
  const storm = frames.resizes().length - before;
  const refits = await page.evaluate(() => (window as unknown as RefitWindow).__hlgRefits);
  const allowed = debouncedSendsAllowed(refits, RESIZE_DEBOUNCE_MS);
  test.info().annotations.push({ type: 'resize', description: `${storm} resize messages for ${refits.length} size changes of a 40-step drag (the debounce allows ${allowed})` });
  expect(refits.length, 'the drag resized the terminal again and again').toBeGreaterThanOrEqual(10);
  expect(storm).toBeGreaterThan(0);
  // debounced: at most one message per pause of ≥ RESIZE_DEBOUNCE_MS between the page's size changes,
  // plus the last one — counted from the page's own timeline, so a loaded machine (frames far apart: each
  // pause may send) cannot fail it, and a missing debounce (a message per size change) always does
  expect(storm).toBeLessThanOrEqual(allowed);
  // the first key after the storm arrives. Windows: Git Bash under ConPTY sometimes loses the first key
  // typed after a resize (a known ConPTY / MSYS2 issue — measured: lost when typed 1 s after the resize, not
  // at 0 / 0.3 / 3 s); the client only makes it rarer (debounce, no equal sizes). There a sacrificial
  // Ctrl+L goes first; Linux checks the very first key.
  await host.click();
  if (WIN) await page.keyboard.press('Control+l');
  const s = await server();
  await run(page, id, 'stty size', `${s.rows} ${s.cols}`);
});

test('a reload during heavy output: the replay is clean and the shell gets no garbage', async ({ page, hlg }) => {
  await ready(page, hlg.url);
  const id = await openTerminal(page);
  // queries in the output (answered now, and again — dropped — in the replay), then ~700 KB of coloured
  // output (below the 1 MiB replay buffer: the replay still holds the queries) with the reload in the middle
  await run(page, id, `printf 'q-\\033[6n\\033[c'; read -rs -d c _a; echo "queried-$((3*3))"`, 'queried-9');
  await page.keyboard.type(`for i in $(seq 1 15000); do printf '\\033[32mrow-%05d\\033[0m \\033[1m✨\\033[0m zzzzzzzz\\n' "$i"; done; echo "done-$((7*6))"`);
  await page.keyboard.press('Enter');
  await expect(screenOf(page, id)).toContainText(/row-0[1-9]\d{3}/, SLOW);
  await page.locator('[data-tour="welcome"]').click({ position: { x: 5, y: 5 } }).catch(() => undefined);
  await page.reload();
  await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true);
  await expect(screenOf(page, id)).toContainText('done-42', { timeout: 120_000 });
  // every output row on screen is a whole row: no escape sequence cut in half, no answers echoed
  const rows = (await rowsOf(page, id)).map((r) => r.replace(/\s+$/, '')).filter(Boolean);
  for (const r of rows.filter((x) => /row-/.test(x))) expect(r).toMatch(/^row-\d{5} ✨ z{8}$/);
  for (const r of rows) expect(r).not.toMatch(/\[\d*m|\d+;\d+R|\?1;2c/);
  await page.locator(`[data-terminal-id="${id}"]`).click();
  await run(page, id, 'echo after-$((1+1))', 'after-2');
  const text = await screenOf(page, id).innerText();
  expect(text).not.toMatch(/\d+;\d+R|\?1;2c|command not found|syntax error/);
});

test('two browser tabs share a session: both see the output, input from either, no resize ping-pong', async ({ page, hlg, context }) => {
  await ready(page, hlg.url);
  const id = await openTerminal(page);
  await run(page, id, 'echo first-tab-$((1+1))', 'first-tab-2');
  const other = await context.newPage();
  const frames = recordFrames(other);
  await other.setViewportSize({ width: 1100, height: 700 });
  await ready(other, hlg.url);
  await expect(screenOf(other, id)).toContainText('first-tab-2', SLOW);
  await other.locator(`[data-terminal-id="${id}"]`).click();
  // the second tab has another size: it resizes the session (the last size wins). Windows: Git Bash under
  // ConPTY may lose the first key after a resize (see the splitter test) — a sacrificial Ctrl+L first.
  if (WIN) await other.keyboard.press('Control+l');
  await run(other, id, 'echo second-tab-$((2+2))', 'second-tab-4');
  await expect(screenOf(page, id)).toContainText('second-tab-4', SLOW);
  // idle: nobody keeps resizing
  const settled = frames.resizes().length;
  await page.waitForTimeout(1500);
  expect(frames.resizes().length).toBe(settled);
  await other.close();
});

test('Ctrl+C, Ctrl+D and Ctrl+Z go to the shell (and never undo in the editor)', async ({ page, hlg }) => {
  await ready(page, hlg.url);
  // something to undo in the editor: the main graph with its nodes deleted
  await page.evaluate(() => window.__halugraph!.workbench.openGraph('main'));
  const nodes = () => page.evaluate(() => window.__halugraph!.store.getState().graphs.main?.doc.nodes.length ?? -1);
  await expect.poll(nodes).toBeGreaterThan(0);
  await page.locator('[data-tour="graph:main"] .react-flow__pane').click({ position: { x: 20, y: 20 } });
  await page.keyboard.press('Control+a');
  await page.keyboard.press('Delete');
  await expect.poll(nodes).toBe(0);
  await page.keyboard.press('Control+Backquote');
  const id = await newestId(page);
  await expect(page.locator(`[data-terminal-id="${id}"] textarea`)).toBeFocused(SLOW);
  await run(page, id, 'echo ready-$((40+2))', 'ready-42');
  // markers are computed ($((…))) so that the echoed command line never matches them, and printed by the
  // program the key is for, which then runs without reading the terminal (a busy loop, for the few ms until
  // the key): once the marker shows, that program runs with its signal handling in place. Windows, measured
  // with node-pty: Git Bash (MSYS) loses a Ctrl+C now and then while an MSYS program WAITS ON CONSOLE INPUT
  // (`read`: 2 of 8, even 1 s later; the first version of this test, `echo …; sleep 100`, lost it in about
  // 1 of 5 runs) — a running one (0 of 8) and a native program (ping, 0 of 8) never.
  await run(page, id, `bash -c 'echo sleep-$((1+1)); while :; do :; done'`, 'sleep-2');
  await page.keyboard.press('Control+c');
  await promptAfter(page, id, 'sleep-2');
  await run(page, id, 'echo "status-$?-$((0))"', 'status-130-0');
  // Ctrl+D ends a nested shell's input (readline sees it whenever it arrives — no race with a program start)
  await run(page, id, `PS1='\\#-inner> ' bash --norc --noprofile -i; echo "nested-ended-$?-$((1))"`, /\d-inner> /);
  await page.keyboard.press('Control+d');
  await expect(screenOf(page, id)).toContainText('nested-ended-0-1', SLOW);
  await run(page, id, `bash -c 'echo z-$((2+3)); while :; do :; done'`, 'z-5'); // (the same: the marker comes from the program)
  await page.keyboard.press('Control+z');
  await expect(screenOf(page, id)).toContainText(/Stopped/, SLOW);
  await promptAfter(page, id, 'Stopped');
  await run(page, id, 'kill %1; echo "killed-$((5*5))"', 'killed-25');
  expect(await nodes(), 'Ctrl+Z in the terminal never undid the delete in the editor').toBe(0);
});

test('copy: a selection is copied with Ctrl+Shift+C; the menu pastes it back', async ({ page, hlg, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(hlg.url).origin });
  await ready(page, hlg.url);
  const id = await openTerminal(page);
  await run(page, id, 'clear; echo copy-me-$((4*4))', 'copy-me-16');
  // double-click selects the word under the pointer
  const row = page.locator(`[data-terminal-id="${id}"] .xterm-rows > div`).filter({ hasText: /^copy-me-16/ }).first();
  const box = (await row.boundingBox())!;
  await page.mouse.dblclick(box.x + 12, box.y + box.height / 2);
  await page.keyboard.press('Control+Shift+C');
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText()), SLOW).toMatch(/copy/);
  await page.evaluate(() => navigator.clipboard.writeText('echo pasted-$((8*8))'));
  await page.locator(`[data-terminal-id="${id}"]`).click({ button: 'right' });
  await page.getByRole('menuitem', { name: /^Paste/ }).click();
  // the menu reads the clipboard asynchronously: Enter goes once the pasted line shows, as a user waits for
  // it (under load an Enter pressed at once reached the shell first — an empty line, the paste after it)
  await expect(screenOf(page, id)).toContainText('echo pasted-$((8*8))', SLOW);
  await page.keyboard.press('Enter');
  await expect(screenOf(page, id)).toContainText('pasted-64', SLOW);
});

test('no leaks: 50 terminals opened and closed leave no sockets, observers, listeners or xterm instances', async ({ page, hlg }) => {
  test.setTimeout(WIN ? 400_000 : 240_000);
  await page.addInitScript(() => {
    const w = window as unknown as { __leak: { sockets: number; observers: number; listeners: Record<string, number> } };
    w.__leak = { sockets: 0, observers: 0, listeners: {} };
    const NativeWS = window.WebSocket;
    window.WebSocket = class extends NativeWS {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        if (String(url).includes('/ws/terminal/')) {
          w.__leak.sockets++;
          this.addEventListener('close', () => w.__leak.sockets--);
        }
      }
    } as typeof WebSocket;
    const NativeRO = window.ResizeObserver;
    window.ResizeObserver = class extends NativeRO {
      private live = false;
      observe(target: Element, opts?: ResizeObserverOptions) {
        if (!this.live) w.__leak.observers++;
        this.live = true;
        super.observe(target, opts);
      }
      disconnect() {
        if (this.live) w.__leak.observers--;
        this.live = false;
        super.disconnect();
      }
    } as typeof ResizeObserver;
    for (const target of [window, document]) {
      const add = target.addEventListener.bind(target);
      const remove = target.removeEventListener.bind(target);
      const seen = new WeakMap<object, Set<string>>();
      target.addEventListener = ((type: string, fn: EventListenerOrEventListenerObject | null, o?: boolean | AddEventListenerOptions) => {
        if (fn) {
          const s = seen.get(fn) ?? new Set();
          const key = `${type}:${typeof o === 'object' ? !!o.capture : !!o}`;
          if (!s.has(key)) w.__leak.listeners[type] = (w.__leak.listeners[type] ?? 0) + 1;
          s.add(key);
          seen.set(fn, s);
        }
        add(type, fn as EventListenerOrEventListenerObject, o);
      }) as typeof target.addEventListener;
      target.removeEventListener = ((type: string, fn: EventListenerOrEventListenerObject | null, o?: boolean | EventListenerOptions) => {
        const s = fn ? seen.get(fn) : undefined;
        const key = `${type}:${typeof o === 'object' ? !!o.capture : !!o}`;
        if (s?.has(key)) {
          s.delete(key);
          w.__leak.listeners[type]--;
        }
        remove(type, fn as EventListenerOrEventListenerObject, o);
      }) as typeof target.removeEventListener;
    }
  });
  await ready(page, hlg.url);
  const cdp = await page.context().newCDPSession(page);
  const snapshot = async () => {
    await cdp.send('HeapProfiler.collectGarbage');
    const heap = (await cdp.send('Runtime.getHeapUsage')) as { usedSize: number };
    const leak = await page.evaluate(() => {
      const w = window as unknown as { __leak: { sockets: number; observers: number; listeners: Record<string, number> } };
      return { ...w.__leak, listeners: { ...w.__leak.listeners }, xterms: document.querySelectorAll('.xterm').length };
    });
    return { heap: heap.usedSize, ...leak };
  };
  const cycle = async () => {
    await page.locator('[data-tour="welcome"]').click({ position: { x: 5, y: 5 } }).catch(() => undefined);
    await page.keyboard.press('Control+Shift+Backquote');
    const id = await newestId(page);
    await expect(screenOf(page, id)).toContainText(/\S/, SLOW); // the prompt: xterm rendered, socket open
    await page.getByTestId('terminal-status').getByRole('button', { name: 'Close' }).click();
    await page.getByRole('dialog', { name: 'Close terminal?' }).getByRole('button', { name: 'Close terminal' }).click();
    await expect.poll(async () => (await sessions(page)).length, SLOW).toBe(0);
  };
  const base = await snapshot();
  for (let i = 0; i < 10; i++) await cycle();
  const after10 = await snapshot();
  for (let i = 0; i < 40; i++) await cycle();
  await expect.poll(async () => (await snapshot()).sockets, SLOW).toBe(0);
  const after50 = await snapshot();
  test.info().annotations.push({ type: 'leaks', description: JSON.stringify({ base, after10, after50 }) });
  expect(after50.sockets).toBe(0);
  expect(after50.xterms).toBe(0);
  expect(after50.observers).toBe(after10.observers);
  expect(after50.listeners).toEqual(after10.listeners);
  // 40 more terminals: xterm keeps ~10 000 lines of scrollback each — a leak shows as megabytes
  expect(after50.heap - after10.heap).toBeLessThan(8 * 1024 * 1024);
});

test('the server restarts while the page stays open: the tab ends, Restart works with the new token', async ({ page, hlg }) => {
  test.setTimeout(120_000);
  await ready(page, hlg.url);
  const id = await openTerminal(page);
  const pidBefore = await page.evaluate(() => window.__halugraph!.store.getState().server!.project.pid);
  await page.locator('[data-tour="welcome"]').click({ position: { x: 5, y: 5 } });
  // a new server on the same project, world and port (the open page must find it again: samePort); the
  // fixture stops it and removes the world
  await hlg.restart({ samePort: true });
  await expect.poll(() => page.evaluate(() => window.__halugraph!.store.getState().server?.project.pid), { timeout: 30_000 }).not.toBe(pidBefore);
  await expect(page.getByTestId('terminal-state')).toHaveText(/Ended/, SLOW);
  await page.getByRole('button', { name: 'Restart' }).click();
  const next = await newestId(page);
  expect(next).not.toBe(id);
  await expect(page.locator(`[data-terminal-id="${next}"] textarea`)).toBeFocused(SLOW);
  await run(page, next, 'echo fresh-token-$((9*9))', 'fresh-token-81');
  await expect(page.getByText(/terminal token/)).toHaveCount(0);
});

test('a11y: screen reader mode exposes the output as text; Ctrl+` leaves the terminal to a focusable element', async ({ page, hlg }) => {
  await ready(page, hlg.url);
  const id = await openTerminal(page);
  const tree = page.locator(`[data-terminal-id="${id}"] .xterm-accessibility-tree`);
  await expect(tree).toHaveCount(0); // off by default: the rows are aria-hidden
  await page.locator(`[data-terminal-id="${id}"]`).click({ button: 'right' });
  const item = page.getByRole('menuitemcheckbox', { name: 'Screen reader mode' });
  await expect(item).toHaveAttribute('aria-checked', 'false');
  await item.click();
  await expect(tree).toHaveCount(1);
  await expect(tree).toContainText('ready-42');
  await page.locator(`[data-terminal-id="${id}"]`).click();
  await run(page, id, 'echo spoken-$((5*5))', 'spoken-25');
  await expect(tree).toContainText('spoken-25');
  // the input keeps an accessible name
  await expect(page.locator(`[data-terminal-id="${id}"] textarea`)).toHaveAttribute('aria-label', /.+/);
  // remembered after a reload
  await page.locator('[data-tour="welcome"]').click({ position: { x: 5, y: 5 } });
  await page.reload();
  await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true);
  await expect(tree).toContainText('spoken-25', SLOW);
  // Tab goes to the shell (completion) — Ctrl+` is the way out; the keyboard lands on a real control
  await page.locator(`[data-terminal-id="${id}"]`).click();
  await page.keyboard.press('Control+Backquote');
  await expect(page.locator(`[data-terminal-id="${id}"] textarea`)).not.toBeFocused();
  const active = await page.evaluate(() => {
    const el = document.activeElement;
    return { body: el === document.body, panel: el?.closest('.hlg-panel')?.getAttribute('data-panel') ?? null };
  });
  expect(active.body).toBe(false);
  expect(active.panel).toBe('welcome');
});
