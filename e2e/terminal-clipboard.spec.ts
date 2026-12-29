/**
 * The terminal and the system clipboard (spec §11) against a REAL server PTY, with the real mouse and keys:
 *
 *  - a selection made with the mouse (a drag, a double-click) is copied with Ctrl+Shift+C and with the
 *    right-click menu's Copy; Ctrl+Shift+V pastes — with the clipboard permissions granted and without them
 *    (a user's browser: the page may write the clipboard on a key press; the result is read back the way a
 *    user would, Ctrl+V into a field of the page); without the async Clipboard API (plain http:// from another
 *    machine) Ctrl+Shift+C copies the legacy way and the terminal keeps the keyboard;
 *  - a program that uses the mouse (Claude Code's full-screen mode, OpenCode, vim with `mouse=a`) gets the
 *    drag and copies its own selection with OSC 52 — that copy reaches the clipboard, but only while its
 *    terminal has the keyboard focus, and never from the output replayed after a reload;
 *  - in such a program Shift+drag selects in the terminal itself, and that selection survives moving the
 *    mouse (any-event mouse reports used to clear it) until Ctrl+Shift+C copies it — the program never gets ^C;
 *  - a Windows server (Windows Terminal's keys): Ctrl+C with a selection copies, without one it is ^C;
 *    Ctrl+V pastes. On Linux the page is told the server is Windows (only the key mapping depends on it).
 *
 * The mouse program is a small Node script written into the test's world (`MOUSE_TUI`): the alternate
 * screen, any-event mouse tracking with SGR reports, copy-on-select through OSC 52 — what Claude Code's
 * full-screen renderer does (2.1.288 / 2.1.294, which chose it by itself on the owner's machine: the "Ctrl+Shift+C doesn't
 * copy" report) — and it reports a ^C it receives. Positions come from xterm's cell grid (`textBox`).
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import type { TerminalInfo } from '../src/shared/types';
import { expect, test } from './fixtures';

const SLOW = { timeout: 30_000 };
const WIN = process.platform === 'win32';
/** Why the mouse-program tests run on Linux / macOS servers only (the client code under test is the same). */
const CONPTY = 'on Windows the program\'s output goes through ConPTY, which re-renders it: which mouse modes and OSC sequences reach xterm depends on the Windows build (not measured)';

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

function inputOf(page: Page, id: string) {
  return page.locator(`[data-terminal-id="${id}"] textarea`);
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
  await expect(inputOf(page, id)).toBeFocused(SLOW);
  await run(page, id, 'echo ready-$((40+2))', 'ready-42');
  return id;
}

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
  /** The width of one character (one cell: the needles are ASCII). */
  cell: number;
}

/**
 * Where `needle` (ASCII: one cell per character) is on the terminal's screen, in xterm's own cell grid —
 * the grid its selection and its mouse reports use. The drawn glyphs can drift from that grid (WebKit's
 * text measures put a needle's end a cell off), so only the column comes from the text: the grid is the
 * screen element (exactly `cols` cells wide) and the row's box.
 */
async function textBox(page: Page, id: string, needle: string): Promise<Box> {
  let found: Box | null = null;
  await expect
    .poll(async () => {
      found = await page.evaluate(
        ({ sid, text }) => {
          const screen = document.querySelector(`[data-terminal-id="${sid}"] .xterm-screen`)?.getBoundingClientRect();
          if (!screen) return null;
          // a row may be split into several spans (styles): search the row's joined text (one character per cell)
          for (const row of document.querySelectorAll(`[data-terminal-id="${sid}"] .xterm-rows > div`)) {
            const line = row.textContent ?? '';
            const at = line.indexOf(text);
            if (at < 0) continue;
            // the drawn width of the line approximates a cell; the screen is a whole number of cells
            const range = document.createRange();
            range.selectNodeContents(row);
            const approx = range.getBoundingClientRect().width / Math.max(1, line.length);
            const cell = screen.width / Math.round(screen.width / approx);
            const r = row.getBoundingClientRect();
            return { x: screen.x + at * cell, y: r.y, width: text.length * cell, height: r.height, cell };
          }
          return null;
        },
        { sid: id, text: needle },
      );
      return found !== null;
    }, SLOW)
    .toBe(true);
  return found!;
}

/**
 * Drag the real mouse across `box`, from its first character to its last (Shift held: `shift`). A quarter
 * cell inside each end: xterm's selection rounds to the nearest cell border, a program's mouse report names
 * the cell under the pointer — both then take exactly the box's characters.
 */
async function dragAcross(page: Page, box: Box, opts: { shift?: boolean } = {}) {
  const y = box.y + box.height / 2;
  await page.mouse.move(box.x + box.cell / 4, y);
  if (opts.shift) await page.keyboard.down('Shift');
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2, y, { steps: 4 });
  await page.mouse.move(box.x + box.width - box.cell / 4, y, { steps: 4 });
  await page.mouse.up();
  if (opts.shift) await page.keyboard.up('Shift');
}

/** Put `text` on the system clipboard the way a user does: select it in a field of the page, Ctrl+C. */
async function setClipboard(page: Page, text: string) {
  await page.evaluate((t) => {
    const input = document.createElement('input');
    input.id = 'clipboard-probe';
    input.value = t;
    input.style.cssText = 'position:fixed;top:0;left:0;z-index:99999';
    document.body.appendChild(input);
  }, text);
  const input = page.locator('#clipboard-probe');
  await input.focus();
  await input.selectText();
  await page.keyboard.press('Control+C');
  await input.evaluate((el) => el.remove());
}

/**
 * The system clipboard's text. `granted`: the async Clipboard API (the context has clipboard-read);
 * else as a user reads it: Ctrl+V into a field of the page (a real paste needs no permission).
 */
async function clipboardText(page: Page, granted: boolean): Promise<string> {
  if (granted) return page.evaluate(() => navigator.clipboard.readText());
  await page.evaluate(() => {
    const input = document.createElement('input');
    input.id = 'paste-probe';
    input.style.cssText = 'position:fixed;top:0;left:0;z-index:99999';
    document.body.appendChild(input);
  });
  const input = page.locator('#paste-probe');
  await input.focus();
  await page.keyboard.press('Control+V');
  const value = await input.inputValue();
  await input.evaluate((el) => el.remove());
  return value;
}

/** Poll the clipboard until it holds `expected` (a copy through the async API settles a moment later). */
async function expectClipboard(page: Page, granted: boolean, id: string, expected: string) {
  await expect.poll(() => clipboardText(page, granted), SLOW).toBe(expected);
  await inputOf(page, id).focus(); // reading moved the focus into the probe field
}

/**
 * A program that uses the mouse like Claude Code's full-screen mode or OpenCode: the alternate screen,
 * any-event mouse tracking (1000 + 1002 + 1003) with SGR reports (1006), its own selection — a drag on row
 * 3 selects the characters under it — and copy-on-select through OSC 52. It shows what it copied, and
 * counts the mouse moves (key m) and a ^C it receives; q quits.
 */
const MOUSE_TUI = String.raw`
const line = process.argv[2];
const out = (s) => process.stdout.write(s);
let start = null;
let motions = 0;
let interrupts = 0;
let buf = '';
process.stdin.setRawMode(true);
out('\x1b[?1049h\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1006h\x1b[2J\x1b[H');
out('mouse-tui ready\r\n\r\n' + line + '\r\n');
const quit = () => {
  out('\x1b[?1006l\x1b[?1003l\x1b[?1002l\x1b[?1000l\x1b[?1049l');
  process.exit(0);
};
process.stdin.on('data', (d) => {
  buf += d.toString('latin1');
  for (let m = /\x1b\[<(\d+);(\d+);(\d+)([Mm])/.exec(buf); m; m = /\x1b\[<(\d+);(\d+);(\d+)([Mm])/.exec(buf)) {
    buf = buf.slice(0, m.index) + buf.slice(m.index + m[0].length);
    const b = Number(m[1]);
    const x = Number(m[2]);
    const y = Number(m[3]);
    if (b & 32) {
      motions += 1;
      continue;
    }
    if (m[4] === 'M' && (b & 3) === 0) start = { x, y };
    else if (m[4] === 'm' && start) {
      const from = Math.min(start.x, x);
      const to = Math.max(start.x, x);
      const text = start.y === 3 && y === 3 && to > from ? line.slice(from - 1, to) : '';
      start = null;
      if (text) out('\x1b]52;c;' + Buffer.from(text).toString('base64') + '\x07' + '\x1b[5;1H\x1b[2Ktui-copied:[' + text + ']');
    }
  }
  const pendingEsc = /\x1b(\[<?[\d;]*)?$/.exec(buf);
  const keys = pendingEsc ? buf.slice(0, pendingEsc.index) : buf;
  buf = pendingEsc ? pendingEsc[0] : '';
  for (const k of keys) {
    if (k === '\x03') out('\x1b[6;1H\x1b[2Ktui-got-ctrl-c:' + ++interrupts);
    else if (k === 'm') out('\x1b[7;1H\x1b[2Ktui-motions:' + (motions > 0 ? 'some' : 'none') + '-' + motions);
    else if (k === 'q') quit();
  }
});
`;

/** Start the mouse program in terminal `id`, showing `line` on its row 3. */
async function startMouseTui(page: Page, id: string, hlgRoot: string, line: string) {
  const script = join(hlgRoot, '..', 'mouse-tui.cjs');
  writeFileSync(script, MOUSE_TUI);
  const node = process.execPath.replace(/\\/g, '/');
  await page.keyboard.type(`clear; "${node}" "${script.replace(/\\/g, '/')}" '${line}'`);
  await page.keyboard.press('Enter');
  await expect(screenOf(page, id)).toContainText('mouse-tui ready', SLOW);
  await expect(screenOf(page, id)).toContainText(line);
}

/**
 * Tell the page the server runs on Windows (its project info, over HTTP and the WebSocket): the terminal
 * then uses Windows Terminal's keys. Only the key mapping depends on it; the shell stays the real one.
 */
async function presentAsWindowsServer(page: Page) {
  const patch = (text: string) => {
    try {
      const msg = JSON.parse(text) as { type?: string; state?: { project?: { platform?: string } } };
      if (msg.type !== 'state' || !msg.state?.project) return text;
      msg.state.project.platform = 'win32';
      return JSON.stringify(msg);
    } catch {
      return text;
    }
  };
  await page.routeWebSocket(/\/ws$/, (ws) => {
    const server = ws.connectToServer();
    server.onMessage((m) => ws.send(typeof m === 'string' ? patch(m) : m));
    ws.onMessage((m) => server.send(m));
  });
  await page.route(/\/api\/state$/, async (route) => {
    const response = await route.fetch();
    const state = (await response.json()) as { project?: { platform?: string } };
    if (state.project) state.project.platform = 'win32';
    await route.fulfill({ response, json: state });
  });
}

/**
 * Hold what the server sends on the terminal sockets the page opens from now on (the replay after a
 * reload) until `release()`: the test can put the keyboard into the terminal before the replay is parsed.
 */
async function holdTerminalOutput(page: Page): Promise<{ release(): void }> {
  let holding = true;
  const held: Array<() => void> = [];
  await page.routeWebSocket(/\/ws\/terminal\//, (ws) => {
    const server = ws.connectToServer();
    server.onMessage((m) => (holding ? held.push(() => ws.send(m)) : ws.send(m)));
    ws.onMessage((m) => server.send(m));
  });
  return {
    release() {
      holding = false;
      for (const send of held.splice(0)) send();
    },
  };
}

/** Wait until the shell shows its prompt again after `marker` (the last row ends with `$`). */
async function promptAfter(page: Page, id: string, marker: string) {
  await expect
    .poll(async () => {
      const text = (await page.locator(`[data-terminal-id="${id}"] .xterm-rows > div`).allInnerTexts()).join('\n');
      const at = text.lastIndexOf(marker);
      return at < 0 ? '' : text.slice(at + marker.length).replace(/\s+$/, '');
    }, SLOW)
    .toMatch(/\$$/);
}

for (const granted of [true, false]) {
  const how = granted ? 'clipboard permissions granted' : 'no clipboard permissions';
  test.describe(`(${how})`, () => {
    test.beforeEach(async ({ context, hlg, browserName }) => {
      // Playwright grants clipboard permissions in Chromium only; the other browsers read by pasting
      if (granted && browserName === 'chromium') await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(hlg.url).origin });
    });
    const grantedRead = (browserName: string) => granted && browserName === 'chromium';

    test('a drag selection is copied with Ctrl+Shift+C; a double-clicked word too; Ctrl+Shift+V pastes', async ({ page, hlg, browserName }) => {
      await ready(page, hlg.url);
      const id = await openTerminal(page);
      await run(page, id, 'clear; echo alpha-beta-$((6*7)) gamma-$((7*7))', 'alpha-beta-42 gamma-49');
      await setClipboard(page, 'sentinel-1');
      await inputOf(page, id).focus();
      await dragAcross(page, await textBox(page, id, 'alpha-beta-42 gamma'));
      await page.keyboard.press('Control+Shift+C');
      await expectClipboard(page, grantedRead(browserName), id, 'alpha-beta-42 gamma');
      // a double-click selects the word under the pointer
      const word = await textBox(page, id, 'gamma-49');
      await page.mouse.dblclick(word.x + word.width / 2, word.y + word.height / 2);
      await page.keyboard.press('Control+Shift+C');
      await expectClipboard(page, grantedRead(browserName), id, 'gamma-49');
      // and back into the shell
      await setClipboard(page, 'echo pasted-$((8*8))');
      await inputOf(page, id).focus();
      await page.keyboard.press('Control+Shift+V');
      await expect(screenOf(page, id)).toContainText('echo pasted-$((8*8))', SLOW);
      await page.keyboard.press('Enter');
      await expect(screenOf(page, id)).toContainText('pasted-64', SLOW);
    });

    test("the right-click menu's Copy copies the selection", async ({ page, hlg, browserName }) => {
      await ready(page, hlg.url);
      const id = await openTerminal(page);
      await run(page, id, 'clear; echo menu-copy-$((5*5))', 'menu-copy-25');
      await setClipboard(page, 'sentinel-2');
      await inputOf(page, id).focus();
      const box = await textBox(page, id, 'menu-copy-25');
      await dragAcross(page, box);
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2, { button: 'right' });
      await page.getByRole('menuitem', { name: /^Copy/ }).click();
      await expectClipboard(page, grantedRead(browserName), id, 'menu-copy-25');
    });

    test('a program that uses the mouse copies its own selection (OSC 52): it reaches the clipboard', async ({ page, hlg, browserName }) => {
      test.skip(WIN, CONPTY + ' — counterpart: the OSC 52 unit tests of TerminalView');
      await ready(page, hlg.url);
      const id = await openTerminal(page);
      await setClipboard(page, 'sentinel-3');
      await inputOf(page, id).focus();
      await startMouseTui(page, id, hlg.root, 'pick-me-please alpha-beta-42 omega');
      // a plain drag goes to the program: it selects and copies through OSC 52 (Claude Code: copy on select)
      await dragAcross(page, await textBox(page, id, 'alpha-beta-42'));
      await expect(screenOf(page, id)).toContainText('tui-copied:[alpha-beta-42]', SLOW);
      await expectClipboard(page, grantedRead(browserName), id, 'alpha-beta-42');
      await page.keyboard.press('q');
      await expect(screenOf(page, id)).not.toContainText('mouse-tui ready', SLOW);
    });

    test('in a program that uses the mouse, Shift+drag selects in the terminal: the selection survives mouse moves, Ctrl+Shift+C copies it, no ^C', async ({ page, hlg, browserName }) => {
      test.skip(WIN, CONPTY + ' — counterpart: the kept-selection unit tests of TerminalView');
      await ready(page, hlg.url);
      const id = await openTerminal(page);
      await setClipboard(page, 'sentinel-4');
      await inputOf(page, id).focus();
      await startMouseTui(page, id, hlg.root, 'pick-me-please alpha-beta-42 omega');
      // the program gets the mouse moves while nothing is selected
      const box = await textBox(page, id, 'pick-me-please');
      await page.mouse.move(box.x + 3, box.y + box.height / 2);
      await page.mouse.move(box.x + 40, box.y + box.height / 2, { steps: 3 });
      await page.keyboard.press('m');
      await expect(screenOf(page, id)).toContainText(/tui-motions:some-\d+/, SLOW);
      // Shift+drag selects in xterm; the hand moves on (any-event mouse reports), then Ctrl+Shift+C
      await dragAcross(page, box, { shift: true });
      await page.mouse.move(box.x + box.width + 30, box.y + 40, { steps: 5 });
      await page.mouse.move(box.x + 10, box.y + 80, { steps: 5 });
      await page.keyboard.press('Control+Shift+C');
      await expectClipboard(page, grantedRead(browserName), id, 'pick-me-please');
      // the program never got ^C (m is handled after every key before it)
      await page.keyboard.press('m');
      await expect(screenOf(page, id)).toContainText(/tui-motions:some-\d+/, SLOW);
      await expect(screenOf(page, id)).not.toContainText('tui-got-ctrl-c');
      await page.keyboard.press('q');
      await expect(screenOf(page, id)).not.toContainText('mouse-tui ready', SLOW);
    });
  });
}

test('without the async Clipboard API (a plain http:// address from another machine), Ctrl+Shift+C copies the legacy way and the terminal keeps the keyboard', async ({ page, hlg }) => {
  // an insecure context has no navigator.clipboard: copyText falls back to document.execCommand('copy')
  await page.addInitScript(() => Object.defineProperty(Navigator.prototype, 'clipboard', { configurable: true, get: () => undefined }));
  await ready(page, hlg.url);
  expect(await page.evaluate(() => typeof navigator.clipboard)).toBe('undefined');
  const id = await openTerminal(page);
  await run(page, id, 'clear; echo legacy-copy-$((4*4))', 'legacy-copy-16');
  await setClipboard(page, 'sentinel-8');
  await inputOf(page, id).focus();
  await dragAcross(page, await textBox(page, id, 'legacy-copy-16'));
  await page.keyboard.press('Control+Shift+C');
  await expect(inputOf(page, id)).toBeFocused();
  await run(page, id, 'echo still-typing-$((5+5))', 'still-typing-10');
  expect(await clipboardText(page, false)).toBe('legacy-copy-16');
});

test('OSC 52 from a terminal without the keyboard focus, or replayed after a reload, never touches the clipboard', async ({ page, hlg, browserName }) => {
  test.skip(WIN, CONPTY + ' — counterpart: the focus and replay unit tests of TerminalView');
  const granted = browserName === 'chromium';
  if (granted) await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(hlg.url).origin });
  await ready(page, hlg.url);
  const id = await openTerminal(page);
  // a program copies once the file "go" exists — by then the keyboard is in the editor
  await run(page, id, `clear; rm -f go; (while [ ! -e go ]; do sleep 0.05; done; printf '\\033]52;c;%s\\a' "$(printf 'from-%s' background | base64)"; echo "bg-done-$((1+1))") & echo "bg-started-$((2+3))"`, 'bg-started-5');
  await setClipboard(page, 'sentinel-5');
  await page.locator('[data-tour="welcome"]').click({ position: { x: 5, y: 5 } });
  await expect(inputOf(page, id)).not.toBeFocused();
  writeFileSync(join(hlg.root, 'go'), '');
  await expect(screenOf(page, id)).toContainText('bg-done-2', SLOW);
  expect(await clipboardText(page, granted)).toBe('sentinel-5');

  // a copy made with the keyboard in the terminal works…
  await inputOf(page, id).focus();
  await startMouseTui(page, id, hlg.root, 'replay-me-twice now');
  await dragAcross(page, await textBox(page, id, 'replay-me-twice'));
  await expect(screenOf(page, id)).toContainText('tui-copied:[replay-me-twice]', SLOW);
  await expectClipboard(page, granted, id, 'replay-me-twice');
  // …the same OSC 52 in the output replayed after a reload does not copy again, with the keyboard in the terminal
  await setClipboard(page, 'sentinel-6');
  await page.locator('[data-tour="welcome"]').click({ position: { x: 5, y: 5 } }); // (no "leave the page?" question)
  const replay = await holdTerminalOutput(page);
  await page.reload();
  await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true);
  await inputOf(page, id).focus();
  await expect(inputOf(page, id)).toBeFocused();
  replay.release();
  await expect(screenOf(page, id)).toContainText('tui-copied:[replay-me-twice]', SLOW);
  await page.keyboard.press('m'); // a round trip through the program: the replay is long parsed
  await expect(screenOf(page, id)).toContainText(/tui-motions:/, SLOW);
  expect(await clipboardText(page, granted)).toBe('sentinel-6');
  await inputOf(page, id).focus();
  await page.keyboard.press('q');
  await expect(screenOf(page, id)).not.toContainText('mouse-tui ready', SLOW);
});

test('a Windows server: Ctrl+C with a selection copies (no ^C), without one it interrupts; Ctrl+V pastes', async ({ page, hlg, browserName }) => {
  const granted = browserName === 'chromium';
  if (granted) await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(hlg.url).origin });
  if (!WIN) await presentAsWindowsServer(page);
  await ready(page, hlg.url);
  await expect.poll(() => page.evaluate(() => window.__halugraph!.store.getState().server?.project.platform)).toBe('win32'); // it arrives after `ready`
  const id = await openTerminal(page);
  await setClipboard(page, 'sentinel-7');
  await inputOf(page, id).focus();
  // a busy program: a ^C ends it
  await run(page, id, `clear; bash -c 'echo busy-$((3*3)); while :; do :; done'`, 'busy-9');
  await dragAcross(page, await textBox(page, id, 'busy-9'));
  await page.keyboard.press('Control+C');
  await expectClipboard(page, granted, id, 'busy-9');
  await expect(screenOf(page, id)).not.toContainText('^C');
  // the copy cleared the selection: now Ctrl+C is ^C
  await page.keyboard.press('Control+C');
  await promptAfter(page, id, 'busy-9');
  await run(page, id, 'echo "status-$?-$((0))"', 'status-130-0');
  await setClipboard(page, 'echo pasted-$((9*9))');
  await inputOf(page, id).focus();
  await page.keyboard.press('Control+V');
  await expect(screenOf(page, id)).toContainText('echo pasted-$((9*9))', SLOW);
  await page.keyboard.press('Enter');
  await expect(screenOf(page, id)).toContainText('pasted-81', SLOW);
});
