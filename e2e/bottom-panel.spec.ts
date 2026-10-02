/**
 * The bottom panel (spec §7.1) in the real app with a REAL terminal: a fresh layout gives it room for 15–18
 * terminal rows at 1280×800 and 1600×1000; View → Auto-collapse bottom panel is off by default; turned on, a
 * click in the graph collapses the bottom group to its tab strip, a tab click / Ctrl+` / Ctrl+Shift+M / Tab to
 * its tabs expand it to the height it had (Tab on out of it collapses it again), typing in the terminal keeps it
 * open, the terminal keeps its size (the shell sees no in-between size) and still renders; the setting survives
 * a reload (it starts collapsed); a native drag (a Library entry onto the canvas) never collapses it midway. The
 * pin at the far right of its tab strip (Visual Studio: pinned = it stays open) toggles the same setting — the View
 * menu's check mark follows — leaves the keyboard in the terminal, and pins a collapsed strip open again.
 *
 * Runs on Linux (the user's $SHELL) and on real Windows (Git Bash) — the commands are written for a bash.
 */
import type { Locator, Page } from '@playwright/test';
import type { TerminalInfo } from '../src/shared/types';
import { expect, test } from './fixtures';

/** Real PTYs are slower on Windows (ConPTY). */
const SLOW = { timeout: 30_000 };

async function ready(page: Page, url: string) {
  await page.goto(url);
  await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true);
}

async function sessions(page: Page): Promise<TerminalInfo[]> {
  return page.evaluate(() => window.__halugraph!.store.getState().server?.terminals ?? []);
}

const screenOf = (page: Page, id: string) => page.locator(`[data-terminal-id="${id}"] .xterm-rows`);
const workbench = (page: Page) => page.getByTestId('workbench');

/** Type a command line and wait for `marker` in the output. */
async function run(page: Page, id: string, command: string, marker: string) {
  await page.keyboard.type(command);
  await page.keyboard.press('Enter');
  await expect(screenOf(page, id)).toContainText(marker, SLOW);
}

/** Ctrl+` from the Welcome page: a terminal with the keyboard, its shell ready (a command round trip). */
async function openTerminal(page: Page): Promise<string> {
  await page.locator('[data-tour="welcome"]').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press('Control+Backquote');
  await expect.poll(async () => (await sessions(page)).length, SLOW).toBe(1);
  const id = (await sessions(page))[0].id;
  await expect(page.locator(`[data-terminal-id="${id}"] textarea`)).toBeFocused(SLOW);
  await run(page, id, 'echo ready-$((40+2))', 'ready-42');
  return id;
}

/** The size the server's PTY has (what the shell sees). */
async function ptySize(page: Page, id: string): Promise<{ cols: number; rows: number }> {
  const t = (await sessions(page)).find((s) => s.id === id);
  return { cols: t?.cols ?? 0, rows: t?.rows ?? 0 };
}

/** How far the bottom group's tab strip is from the bottom of the workbench: its height. */
async function bottomHeight(page: Page, tab: Locator): Promise<number> {
  const wb = (await workbench(page).boundingBox())!;
  const t = (await tab.boundingBox())!;
  return Math.round(wb.y + wb.height - t.y);
}

for (const [width, height] of [
  [1280, 800],
  [1600, 1000],
] as const) {
  test(`a fresh layout at ${width}×${height} gives the terminal 15–18 rows`, async ({ page, hlg }) => {
    await page.setViewportSize({ width, height });
    await ready(page, hlg.url);
    const id = await openTerminal(page);
    // 220 px (9 rows) before; ~35 % of the workbench now, clamped to 320–420 px
    await expect.poll(async () => (await ptySize(page, id)).rows, SLOW).toBeGreaterThanOrEqual(15);
    const { rows, cols } = await ptySize(page, id);
    expect(rows).toBeLessThanOrEqual(18);
    await page.keyboard.press('Control+l');
    await run(page, id, 'stty size', `${rows} ${cols}`);
  });
}

test('auto-collapse: off by default; on, a click in the graph collapses the bottom panel and a tab click, Ctrl+` or Ctrl+Shift+M expand it — and it is remembered', async ({ page, hlg }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await ready(page, hlg.url);
  const id = await openTerminal(page);
  await expect.poll(async () => (await ptySize(page, id)).rows, SLOW).toBeGreaterThan(0);
  const size = await ptySize(page, id);
  const terminalTab = page.getByRole('tab').filter({ has: page.locator('.hlg-terminal-tab') });
  const problemsTab = page.getByRole('tab', { name: 'Problems' });
  const expanded = await bottomHeight(page, terminalTab);
  expect(expanded).toBeGreaterThan(300);

  // a graph to click in
  await page.evaluate(() => window.__halugraph!.workbench.openGraph('main'));
  const canvas = page.locator('[data-tour="graph:main"] [data-testid="graph-canvas"]');
  await expect(canvas).toBeVisible();
  const box = (await canvas.boundingBox())!;
  const clickCanvas = () => page.mouse.click(box.x + box.width - 40, box.y + 40);

  // off by default: nothing collapses
  await page.getByRole('button', { name: 'View', exact: true }).click();
  const item = page.getByRole('menuitemcheckbox', { name: /Auto-collapse bottom panel/ });
  await expect(item).toHaveAttribute('aria-checked', 'false');
  await page.keyboard.press('Escape');
  await clickCanvas();
  await expect(workbench(page)).toHaveAttribute('data-bottom-panel', 'expanded');
  await expect(problemsTab).not.toHaveAttribute('aria-expanded');

  // turn it on from the View menu
  await page.getByRole('button', { name: 'View', exact: true }).click();
  await item.click();
  await page.getByRole('button', { name: 'View', exact: true }).click();
  await expect(item).toHaveAttribute('aria-checked', 'true');
  await page.keyboard.press('Escape');
  await expect(problemsTab).toHaveAttribute('aria-expanded', 'true');

  // a click in the graph collapses it to its tab strip; the tabs stay on screen
  await clickCanvas();
  await expect(workbench(page)).toHaveAttribute('data-bottom-panel', 'collapsed');
  await expect(problemsTab).toHaveAttribute('aria-expanded', 'false');
  await expect(terminalTab).toBeVisible();
  await expect.poll(() => bottomHeight(page, terminalTab)).toBeLessThan(40);

  // a click on the terminal's tab: back to the height it had, the shell at the size it had, still drawing
  await terminalTab.click();
  await expect(workbench(page)).toHaveAttribute('data-bottom-panel', 'expanded');
  await expect.poll(() => bottomHeight(page, terminalTab)).toBe(expanded);
  await page.locator(`[data-terminal-id="${id}"]`).click();
  await page.keyboard.press('Control+l');
  await run(page, id, 'stty size', `${size.rows} ${size.cols}`);
  expect(await ptySize(page, id)).toEqual(size);

  // Ctrl+` in the graph expands it and gives the terminal the keyboard; typing there keeps it open
  await clickCanvas();
  await expect(workbench(page)).toHaveAttribute('data-bottom-panel', 'collapsed');
  await page.keyboard.press('Control+Backquote');
  await expect(workbench(page)).toHaveAttribute('data-bottom-panel', 'expanded');
  await expect(page.locator(`[data-terminal-id="${id}"] textarea`)).toBeFocused(SLOW);
  await run(page, id, 'echo again-$((1+1))', 'again-2');
  await expect(workbench(page)).toHaveAttribute('data-bottom-panel', 'expanded');

  // Ctrl+Shift+M (show Problems) from the graph expands it too
  await clickCanvas();
  await expect(workbench(page)).toHaveAttribute('data-bottom-panel', 'collapsed');
  await page.keyboard.press('Control+Shift+M');
  await expect(workbench(page)).toHaveAttribute('data-bottom-panel', 'expanded');
  await expect(page.locator('[data-tour="problems"]')).toBeVisible();

  // remembered: after a reload it is on and starts collapsed; a tab click gives the old height back
  await clickCanvas();
  await expect(workbench(page)).toHaveAttribute('data-bottom-panel', 'collapsed');
  await page.reload();
  await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true);
  await expect(workbench(page)).toHaveAttribute('data-bottom-panel', 'collapsed');
  await page.getByRole('button', { name: 'View', exact: true }).click();
  await expect(item).toHaveAttribute('aria-checked', 'true');
  await page.keyboard.press('Escape');
  await terminalTab.click();
  // (dockview may restore a saved size a pixel off)
  await expect.poll(async () => Math.abs((await bottomHeight(page, terminalTab)) - expanded)).toBeLessThanOrEqual(2);
  await expect(screenOf(page, id)).toContainText('again-2', SLOW);
  await page.locator(`[data-terminal-id="${id}"]`).click();
  await page.keyboard.press('Control+l');
  const after = await ptySize(page, id);
  expect(Math.abs(after.rows - size.rows)).toBeLessThanOrEqual(1);
  await run(page, id, 'stty size', `${after.rows} ${after.cols}`);
});

test('collapsed, the terminal keeps its size: the shell never sees the strip (collapsing, staying collapsed, a page that starts collapsed)', async ({ page, hlg }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  // every size the page asks the server for, recorded in the page (a 1-row size would only stand a moment)
  await page.addInitScript(() => {
    const w = window as unknown as { __rows: number[] };
    w.__rows = [];
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function (this: WebSocket, data: Parameters<WebSocket['send']>[0]) {
      if (this.url.includes('/ws/terminal/') && typeof data === 'string' && data.includes('"resize"')) w.__rows.push((JSON.parse(data) as { rows: number }).rows);
      return send.call(this, data);
    };
  });
  const asked = () => page.evaluate(() => (window as unknown as { __rows: number[] }).__rows);
  await ready(page, hlg.url);
  const id = await openTerminal(page);
  await expect.poll(async () => (await ptySize(page, id)).rows, SLOW).toBeGreaterThanOrEqual(15);
  const size = await ptySize(page, id);
  const terminalTab = page.getByRole('tab').filter({ has: page.locator('.hlg-terminal-tab') });
  await page.evaluate(() => window.__halugraph!.workbench.openGraph('main'));
  const canvas = page.locator('[data-tour="graph:main"] [data-testid="graph-canvas"]');
  await expect(canvas).toBeVisible();
  const box = (await canvas.boundingBox())!;
  await page.getByRole('button', { name: 'View', exact: true }).click();
  await page.getByRole('menuitemcheckbox', { name: /Auto-collapse bottom panel/ }).click();
  await page.evaluate(() => ((window as unknown as { __rows: number[] }).__rows = []));

  await page.mouse.click(box.x + box.width - 40, box.y + 40);
  await expect(workbench(page)).toHaveAttribute('data-bottom-panel', 'collapsed');
  await expect.poll(() => bottomHeight(page, terminalTab)).toBeLessThan(40);
  await page.waitForTimeout(500); // longer than the socket's resize debounce (RESIZE_DEBOUNCE_MS)
  expect(await ptySize(page, id)).toEqual(size);
  await terminalTab.click();
  await expect(workbench(page)).toHaveAttribute('data-bottom-panel', 'expanded');
  await expect.poll(() => bottomHeight(page, terminalTab)).toBeGreaterThan(300);
  await page.waitForTimeout(500);
  expect(await asked()).toEqual([]);
  expect(await ptySize(page, id)).toEqual(size);

  // a page that starts collapsed (the setting is on): the restored terminal is fitted at its saved size
  await page.mouse.click(box.x + box.width - 40, box.y + 40);
  await expect(workbench(page)).toHaveAttribute('data-bottom-panel', 'collapsed');
  await page.reload();
  await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true);
  await expect(workbench(page)).toHaveAttribute('data-bottom-panel', 'collapsed');
  await expect(page.locator(`[data-terminal-id="${id}"] .xterm-rows`)).toBeAttached(SLOW);
  await page.waitForTimeout(500);
  expect((await asked()).filter((rows) => Math.abs(rows - size.rows) > 1)).toEqual([]);
  expect(Math.abs((await ptySize(page, id)).rows - size.rows)).toBeLessThanOrEqual(1);
});

test('never collapses in the middle of a native drag (Chromium cancels the press at dragstart); collapses after the drop', async ({ page, hlg }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.addInitScript(() => localStorage.setItem('halugraph.bottomPanel.autoCollapse.v1', '1'));
  await ready(page, hlg.url);
  await page.evaluate(() => window.__halugraph!.workbench.openGraph('main'));
  const canvas = page.locator('[data-tour="graph:main"] [data-testid="graph-canvas"]');
  await expect(canvas).toBeVisible();
  await page.getByRole('tab', { name: 'Library' }).click();
  await page.getByRole('tab', { name: 'Problems' }).click();
  await expect(workbench(page)).toHaveAttribute('data-bottom-panel', 'expanded');
  // the states seen while the drag runs, recorded in the page (never polled)
  await page.evaluate(() => {
    const w = window as unknown as { __seen: string[] };
    w.__seen = [];
    document.addEventListener('dragover', () => w.__seen.push(document.querySelector('[data-testid="workbench"]')!.getAttribute('data-bottom-panel')!));
  });
  const entry = (await page.locator('[data-item^="e:"]').first().boundingBox())!;
  const target = (await canvas.boundingBox())!;
  await page.mouse.move(entry.x + 20, entry.y + entry.height / 2);
  await page.mouse.down();
  for (let i = 1; i <= 8; i++) await page.mouse.move(entry.x + 20 + i * 40, entry.y + entry.height / 2 + i * 5);
  await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 4 });
  const seen = await page.evaluate(() => (window as unknown as { __seen: string[] }).__seen);
  expect(seen.length).toBeGreaterThan(0);
  expect(new Set(seen)).toEqual(new Set(['expanded']));
  await page.mouse.up();
  await expect(workbench(page)).toHaveAttribute('data-bottom-panel', 'collapsed');
});

test('keyboard users reach the collapsed panel: its tabs stay in the tab order, and Tab into it expands it', async ({ page, hlg }) => {
  await page.addInitScript(() => localStorage.setItem('halugraph.bottomPanel.autoCollapse.v1', '1'));
  await ready(page, hlg.url);
  await expect(workbench(page)).toHaveAttribute('data-bottom-panel', 'collapsed');
  const problemsTab = page.getByRole('tab', { name: 'Problems' });
  await expect(problemsTab).toHaveAttribute('aria-expanded', 'false');
  await expect(problemsTab).toBeVisible();
  await expect(problemsTab).toHaveAttribute('tabindex', '0');
  // start at the Inspector's tab (right after the bottom group in the page) and go back with the keyboard
  await page.getByRole('tab', { name: 'Inspector' }).focus();
  await page.keyboard.press('Shift+Tab');
  await expect(workbench(page)).toHaveAttribute('data-bottom-panel', 'expanded');
  await expect(problemsTab).toHaveAttribute('aria-expanded', 'true');
  await expect(page.locator('[data-tour="problems"]')).toBeVisible();
  // and out again with the keyboard: Tab on to the Inspector's tab (a side bar) collapses it
  await page.keyboard.press('Tab');
  await expect(page.getByRole('tab', { name: 'Inspector' })).toBeFocused();
  await expect(workbench(page)).toHaveAttribute('data-bottom-panel', 'collapsed');
  await expect(problemsTab).toHaveAttribute('aria-expanded', 'false');
});

test('the pin at the far right of the bottom strip toggles auto-collapse (the View check mark follows), keeps the keyboard in the terminal, and pins a collapsed strip open again', async ({ page, hlg }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await ready(page, hlg.url);
  const pin = page.getByRole('button', { name: 'Keep the bottom panel open' });
  const viewItem = page.getByRole('menuitemcheckbox', { name: /Auto-collapse bottom panel/ });
  /** How far the pin's icon is turned (degrees; a production build has no icon test ids). */
  const pinAngle = () =>
    pin.locator('svg').evaluate((svg) => {
      const m = new DOMMatrix(getComputedStyle(svg).transform === 'none' ? undefined : getComputedStyle(svg).transform);
      return Math.round((Math.atan2(m.b, m.a) * 180) / Math.PI);
    });
  const viewChecked = async () => {
    await page.getByRole('button', { name: 'View', exact: true }).click();
    const checked = await viewItem.getAttribute('aria-checked');
    await page.keyboard.press('Escape');
    await expect(viewItem).toBeHidden();
    return checked;
  };

  // one pin, at the far right of the bottom group's tab strip, after its tabs; pinned (= auto-collapse off)
  await expect(pin).toHaveCount(1);
  await expect(pin).toHaveAttribute('aria-pressed', 'true');
  const geo = await page.evaluate(() => {
    const p = document.querySelector('[data-testid="bottom-panel-pin"]')!;
    const strip = p.closest('.dv-tabs-and-actions-container')!;
    const tabs = [...strip.querySelectorAll('[role="tab"]')];
    const r = p.getBoundingClientRect();
    const s = strip.getBoundingClientRect();
    return {
      names: tabs.map((t) => t.textContent ?? ''),
      tabsRight: Math.max(...tabs.map((t) => t.getBoundingClientRect().right)),
      pin: { left: r.left, right: r.right, top: r.top, bottom: r.bottom },
      strip: { right: s.right, top: s.top, bottom: s.bottom },
    };
  });
  expect(geo.names.join(' ')).toMatch(/Problems/i);
  expect(geo.strip.right - geo.pin.right).toBeGreaterThanOrEqual(0);
  expect(geo.strip.right - geo.pin.right).toBeLessThan(12);
  expect(geo.pin.left).toBeGreaterThanOrEqual(geo.tabsRight);
  expect(geo.pin.top).toBeGreaterThanOrEqual(geo.strip.top);
  expect(geo.pin.bottom).toBeLessThanOrEqual(geo.strip.bottom);
  await pin.hover();
  await expect(page.getByRole('tooltip', { name: 'Pinned: the panel stays open — click to auto-hide it' })).toBeVisible();

  // a terminal with the keyboard: a click on the pin turns auto-collapse on, and only that — the panel stays open
  // and the terminal keeps the keyboard
  const id = await openTerminal(page);
  const terminalTab = page.getByRole('tab').filter({ has: page.locator('.hlg-terminal-tab') });
  const expanded = await bottomHeight(page, terminalTab);
  await pin.click();
  await expect(pin).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator(`[data-terminal-id="${id}"] textarea`)).toBeFocused();
  await run(page, id, 'echo pinned-$((5+5))', 'pinned-10');
  await expect(workbench(page)).toHaveAttribute('data-bottom-panel', 'expanded');
  expect(await bottomHeight(page, terminalTab)).toBe(expanded);
  expect(await viewChecked()).toBe('true');

  // unpinned: a click in the graph collapses it; the collapsed strip still shows the pin, on its side
  await page.evaluate(() => window.__halugraph!.workbench.openGraph('main'));
  const canvas = page.locator('[data-tour="graph:main"] [data-testid="graph-canvas"]');
  await expect(canvas).toBeVisible();
  const box = (await canvas.boundingBox())!;
  const clickCanvas = () => page.mouse.click(box.x + box.width - 40, box.y + 40);
  await clickCanvas();
  await expect(workbench(page)).toHaveAttribute('data-bottom-panel', 'collapsed');
  await expect.poll(() => bottomHeight(page, terminalTab)).toBeLessThan(40);
  await expect(pin).toBeVisible();
  await expect(pin).toHaveAttribute('aria-pressed', 'false');
  expect(await pinAngle()).toBe(90); // on its side

  // the pin in the collapsed strip pins it open again: expanded to its height, auto-collapse off, View unchecked
  await pin.click();
  await expect(workbench(page)).toHaveAttribute('data-bottom-panel', 'expanded');
  await expect(pin).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => bottomHeight(page, terminalTab)).toBe(expanded);
  expect(await viewChecked()).toBe('false');
  expect(await pinAngle()).toBe(0); // upright
  await clickCanvas();
  await page.waitForTimeout(300); // longer than a collapse (140 ms): nothing happens
  await expect(workbench(page)).toHaveAttribute('data-bottom-panel', 'expanded');

  // the View menu item moves the pin too
  await page.getByRole('button', { name: 'View', exact: true }).click();
  await viewItem.click();
  await expect(pin).toHaveAttribute('aria-pressed', 'false');
  await expect(workbench(page)).toHaveAttribute('data-bottom-panel', 'expanded'); // turning it on waits for work elsewhere
});
