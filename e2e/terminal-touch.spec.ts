/**
 * *(mobile first, spec §11.1 "By touch")* The terminal by touch at 390×844: the first start of each agent with nothing but a
 * thumb and the clipboard, against the fake CLIs, which play the menus, the sign-in link and the code of the real ones.
 * Real touch input through CDP; what a swipe means in detail is `src/ui/terminal/gesture.test.ts`.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrowserContext, Locator, Page } from '@playwright/test';
import { phoneAudit } from '../scripts/phone-audit.mjs';
import { Finger } from './finger';
import { expect, test, type HlgProject } from './fixtures';

const PHONE = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true } as const;
const SLOW = { timeout: 45_000 };
const CODE = 'FAKE-1234#state-5678';

test.use({ ...PHONE, fakeAgents: {} });

const terminal = (page: Page) => page.locator('[data-terminal-id]');
const keys = (page: Page) => page.getByRole('toolbar', { name: 'Terminal keys' });
const key = (page: Page, name: string) => keys(page).getByRole('button', { name, exact: true });
const chosen = (page: Page) => terminal(page).locator('.xterm-rows > div').filter({ hasText: '❯' });
const audited = (page: Page, what: string) => expect.poll(() => page.evaluate(phoneAudit), { message: what }).toEqual([]);
const middle = async (at: Locator) => {
  const b = (await at.boundingBox())!;
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
};
const keyboardOpen = (page: Page) => page.evaluate(() => document.activeElement?.classList.contains('xterm-helper-textarea') === true);

async function startAgent(page: Page, hlg: HlgProject, name: string): Promise<void> {
  mkdirSync(join(hlg.root, 'agents', 'tmp'), { recursive: true });
  writeFileSync(join(hlg.root, 'agents', 'tmp', 'fake-first-start'), '');
  await page.goto(hlg.url);
  await expect(page.getByTestId('phone-bar')).toBeVisible();
  const choose = page.getByRole('button', { name: 'Choose one' });
  const radio = page.getByRole('radio', { name: new RegExp(`^${name}`) });
  await expect(choose.or(radio).first()).toBeVisible(SLOW);
  if (await choose.isVisible()) await choose.tap();
  await expect(radio).toHaveAttribute('data-status', 'ready', SLOW);
  await radio.tap();
  await page.getByRole('button', { name: `Start ${name}` }).tap();
}

/** Login menu, link, code and trust question, with a thumb. */
async function firstStart(page: Page, context: BrowserContext): Promise<void> {
  const finger = await Finger.of(page);
  await expect(chosen(page)).toContainText('Account with a subscription', SLOW);
  expect(await keyboardOpen(page)).toBe(false); // it would cover the menu
  const at = await middle(terminal(page));
  await finger.drag(at, { x: 0, y: 30 });
  await expect(chosen(page)).toContainText('API key'); // one swipe, one entry
  await finger.drag(at, { x: 90, y: 6 });
  await finger.drag(at, { x: 0, y: -30 });
  await expect(chosen(page)).toContainText('Account with a subscription');
  await key(page, 'Enter').tap();

  await expect(terminal(page)).toContainText('Paste the code here');
  await context.route('https://sign-in.invalid/**', (r) => r.fulfill({ contentType: 'text/html', body: '<h1>Signed in</h1>' }));
  const link = await middle(terminal(page).getByText('client_id').last());
  const [opened] = await Promise.all([context.waitForEvent('page'), page.touchscreen.tap(link.x, link.y)]);
  await opened.waitForLoadState();
  expect(opened.url()).toMatch(/^https:\/\/sign-in\.invalid\/oauth\/authorize\?.*&state=state-5678$/); // all of it, over several rows
  await opened.close();
  expect(await keyboardOpen(page)).toBe(false);

  await page.evaluate((code) => navigator.clipboard.writeText(code), CODE);
  await key(page, 'Paste').tap();
  await expect(terminal(page)).not.toContainText('Invalid code');
  await key(page, 'Enter').tap();
  await expect(terminal(page)).toContainText('Signed in with a subscription.');
  await expect(chosen(page).last()).toContainText('No, exit');
  await finger.drag(at, { x: 0, y: 30 });
  await expect(chosen(page).last()).toContainText('Yes, I trust this folder');
}

for (const name of ['Claude Code', 'Codex', 'OpenCode']) {
  test(`${name}: the first start and sign-in with a thumb`, async ({ page, context, hlg }) => {
    test.setTimeout(120_000);
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await startAgent(page, hlg, name);
    await firstStart(page, context);
    await audited(page, 'the terminal');
    await key(page, 'Enter').tap();
    if (name === 'OpenCode') {
      // no model is set up in the test world, so its first prompt is typed: a tap brings the keyboard
      await expect(terminal(page)).toContainText('no first prompt', SLOW);
      await page.touchscreen.tap(200, 560); // no link is there
      await expect.poll(() => keyboardOpen(page)).toBe(true);
      await page.keyboard.type('Read AGENTS.md and strictly follow it.');
      await key(page, 'Enter').tap();
      expect(await keyboardOpen(page)).toBe(true); // the keys leave it as it is
      await expect(terminal(page)).toContainText('connected to', SLOW);
    } else {
      // connected: the terminal goes by itself
      await expect(page.getByRole('textbox', { name: 'Message to the agent' })).toBeVisible(SLOW);
      await expect(page.getByTestId('agent-line')).toHaveAttribute('data-state', 'waiting', SLOW);
    }
    expect((await hlg.api.get('/api/state')).agent.connected).toBe(true);
  });
}

test.describe('in a shell', () => {
  async function shell(page: Page, hlg: HlgProject): Promise<Finger> {
    await page.goto(hlg.url);
    await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true);
    await page.evaluate(() => void window.__halugraph!.runCommand('terminal.new'));
    await expect(page.getByTestId('terminal-state')).toHaveText('Running', SLOW);
    await terminal(page).tap();
    return Finger.of(page);
  }
  const run = async (page: Page, command: string, marker: string) => {
    await page.keyboard.type(command);
    await key(page, 'Enter').tap();
    await expect(terminal(page)).toContainText(marker, SLOW);
  };

  test('two fingers and the Scroll switch show older output and send nothing; Ctrl holds for one key', async ({ page, hlg }) => {
    test.skip(process.platform === 'win32', 'od and seq');
    const finger = await shell(page, hlg);
    await run(page, 'for i in $(seq 200); do echo "line-$i."; done; cat -v', 'line-200.');
    const at = await middle(terminal(page));
    const rows = terminal(page).locator('.xterm-rows');
    // down with two fingers: what is older
    await finger.dragTwo(at, { x: 0, y: 150 });
    await expect(rows).not.toContainText('line-200.');
    await expect(rows).not.toContainText('^[');
    await key(page, 'Swipe scrolls').tap();
    await expect(key(page, 'Swipe scrolls')).toHaveAttribute('aria-pressed', 'true');
    await finger.drag(at, { x: 0, y: -260 });
    await expect(rows).toContainText('line-200.');
    // typing ends it, and a swipe is a key again (`cat -v` shows it)
    await page.keyboard.type('x');
    await expect(key(page, 'Swipe scrolls')).toHaveAttribute('aria-pressed', 'false');
    await finger.drag(at, { x: 0, y: -30 });
    await expect(rows).toContainText('x^[[A');
    await key(page, 'Left').tap();
    await expect(rows).toContainText('x^[[A^[[D');
    // Ctrl, then a letter of the keyboard: cat ends
    await key(page, 'Ctrl').tap();
    await page.keyboard.type('c');
    await expect(key(page, 'Ctrl')).toHaveAttribute('aria-pressed', 'false');
    await run(page, 'echo "back-$((6*7))"', 'back-42');
    expect(await page.evaluate(() => [scrollY, window.visualViewport!.scale])).toEqual([0, 1]);
  });

  test('a hold marks the word and offers Copy; without the clipboard Paste is a text field', async ({ page, context, hlg }) => {
    await context.grantPermissions(['clipboard-write']);
    const finger = await shell(page, hlg);
    await run(page, 'clear; echo "word-$((40+2)) https://example.com/a?b=$((1+1))"', 'b=2');
    const row = terminal(page).locator('.xterm-rows > div').filter({ hasText: 'word-42' }).first();
    const b = (await row.boundingBox())!;
    await finger.hold({ x: b.x + 20, y: b.y + b.height / 2 });
    const menu = page.getByRole('menu', { name: 'Terminal' });
    await expect(menu.getByRole('menuitem', { name: 'Copy', exact: true })).toBeEnabled();
    await expect(menu.getByRole('menuitem', { name: 'Copy link' })).toHaveCount(0);
    await audited(page, 'the menu');
    const sizes = await menu.getByRole('menuitem').evaluateAll((items) => items.map((i) => getComputedStyle(i.querySelector('.MuiListItemText-primary') ?? i).fontSize));
    expect(new Set(sizes).size, sizes.join()).toBe(1);
    await menu.getByRole('menuitem', { name: 'Copy', exact: true }).tap();
    await expect(page.locator('.MuiMenu-root')).toHaveCount(0); // faded out
    await finger.hold({ x: b.x + 100, y: b.y + b.height / 2 });
    await expect(menu.getByRole('menuitem', { name: 'Open link' })).toBeVisible();
    await menu.getByRole('menuitem', { name: 'Copy link' }).tap();
    await expect(page.locator('.MuiMenu-root')).toHaveCount(0); // faded out

    await page.evaluate(() => {
      navigator.clipboard.readText = () => Promise.reject(new DOMException('', 'NotAllowedError'));
    });
    await key(page, 'Paste').tap();
    const dialog = page.getByRole('dialog', { name: 'Paste into the terminal' });
    await audited(page, 'the paste dialog');
    await dialog.getByRole('textbox', { name: 'Text to paste' }).fill('echo "pasted-$((3*3))"');
    await dialog.getByRole('button', { name: 'Paste' }).tap();
    await key(page, 'Enter').tap();
    await expect(terminal(page)).toContainText('pasted-9', SLOW);
  });
});

test.describe('with a mouse', () => {
  test.use({ viewport: { width: 1440, height: 900 }, hasTouch: false, isMobile: false });
  test('there is no key row and the terminal has the keyboard', async ({ page, hlg }) => {
    await page.goto(hlg.url);
    await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true);
    await page.evaluate(() => void window.__halugraph!.runCommand('terminal.new'));
    await expect(terminal(page).locator('textarea')).toBeFocused(SLOW);
    await expect(keys(page)).toHaveCount(0);
    expect((await page.getByTestId('terminal-status').boundingBox())!.height).toBe(26);
  });
});

test.describe('on a tablet', () => {
  test.use({ viewport: { width: 1024, height: 768 } });
  test('the key row is there in the full layout, and the find box fits a narrow tab', async ({ page, hlg }) => {
    await page.goto(hlg.url);
    await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true);
    await page.evaluate(() => void window.__halugraph!.runCommand('terminal.new'));
    await expect(keys(page)).toBeVisible(SLOW);
    await page.getByRole('button', { name: 'Find in terminal' }).tap();
    const box = (await page.getByRole('search', { name: 'Find in terminal' }).boundingBox())!;
    const host = (await terminal(page).boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(host.x);
    expect(box.x + box.width).toBeLessThanOrEqual(host.x + host.width);
  });
});
