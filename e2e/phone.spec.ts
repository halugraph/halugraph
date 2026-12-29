/**
 * *(mobile first, spec §7.1)* The editor's phone form on a touch screen of 390×844, and held sideways: one screen at a time under
 * a top and above a bottom bar. No page of it scrolls or zooms, targets are 44 px (`scripts/phone-audit.mjs`), notifications and
 * questions cover nothing, Back goes one up, and nobody is stuck in it. The graph's own gestures: graph-touch.spec.ts.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { phoneAudit } from '../scripts/phone-audit.mjs';
import { Finger } from './finger';
import { expect, test, type HlgProject } from './fixtures';

const PHONE = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true } as const;
const SLOW = { timeout: 45_000 };
const GRAPH = `description: by thumb
nodes:
  - id: knob
    type: ui/slider
    action: A slider for the pitch
    position: { x: 0, y: 0 }
    inputs: []
    outputs:
      - name: element
        connection: "app.content"
  - id: app
    type: output
    action: A dark page
    position: { x: 330, y: 0 }
    inputs:
      - name: content
        connection: "knob.element"
    outputs: []
`;

async function open(page: Page, hlg: HlgProject): Promise<void> {
  await hlg.api.put('/api/graph?name=main', { text: GRAPH });
  await page.goto(hlg.url);
  await expect(page.getByTestId('phone-bar')).toBeVisible();
}
const nav = (page: Page) => page.getByRole('navigation', { name: 'Screens' });
const screen = (page: Page, id: 'chat' | 'graph' | 'preview' | 'more') => nav(page).locator(`[data-screen="${id}"]`);
const message = (page: Page) => page.getByRole('textbox', { name: 'Message to the agent' });
const heading = (page: Page, name: string) => page.getByTestId('phone-bar').getByRole('heading', { name, exact: true });
const canvas = (page: Page) => page.locator('[data-tour="graph:main"] [data-testid="graph-canvas"]');
const scale = (page: Page) => page.evaluate(() => window.visualViewport!.scale);
const audited = (page: Page, what: string) => expect.poll(() => page.evaluate(phoneAudit), { message: what }).toEqual([]);
/** Neither the page nor anything hidden behind it scrolls. */
async function still(page: Page, what: string): Promise<void> {
  const size = await page.evaluate(() => {
    const el = document.scrollingElement!;
    return { below: el.scrollHeight - innerHeight, beside: el.scrollWidth - innerWidth, y: scrollY };
  });
  expect(size.below, what).toBeLessThanOrEqual(0);
  expect(size.beside, what).toBeLessThanOrEqual(0);
  expect(size.y, what).toBe(0);
}
const middle = async (at: Locator) => {
  const b = (await at.boundingBox())!;
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
};
/** Back as a thumb presses it: after the screen that the last tap opened has its history entry. */
async function back(page: Page): Promise<void> {
  await expect.poll(() => page.evaluate(() => (history.state as { hlgDepth?: number } | null)?.hlgDepth ?? 0)).toBeGreaterThan(0);
  await page.goBack();
}
async function build(hlg: HlgProject, html = '<!doctype html><title>app</title><h1>START</h1>'): Promise<void> {
  const { compile } = await hlg.api.post('/api/compile', {});
  const ev = await hlg.client(['wait', '--timeout', '10']);
  expect((await hlg.client(['compile', 'start', compile.id])).code).toBe(0);
  const dir = join(hlg.root, ev.json.paths.build);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'index.html'), html);
  expect((await hlg.client(['compile', 'done', compile.id, '--summary', 'built'])).code).toBe(0);
}

/**
 * Headless Chromium has no on-screen keyboard: what it does to the visible part of the page is done here, laid over the page as on
 * iOS. The returned function sets the visible height, null for all of it.
 */
async function fakeKeyboard(page: Page): Promise<(height: number | null) => Promise<void>> {
  await page.addInitScript(() => {
    let height: number | null = null;
    const real = Object.getOwnPropertyDescriptor(VisualViewport.prototype, 'height')!.get!;
    Object.defineProperty(VisualViewport.prototype, 'height', { configurable: true, get(this: VisualViewport) { return height ?? (real.call(this) as number); } });
    Object.assign(window, { __keyboard: (h: number | null) => { height = h; window.visualViewport!.dispatchEvent(new Event('resize')); } });
  });
  return (h) => page.evaluate((x) => (window as unknown as { __keyboard(h: number | null): void }).__keyboard(x), h);
}
/** All of it is above the keyboard. */
const above = (at: Locator, height: number, what: string) =>
  expect
    .poll(async () => {
      const b = await at.boundingBox();
      return b !== null && b.y >= -0.5 && b.y + b.height <= height + 0.5 ? 'above' : JSON.stringify(b);
    }, { message: what })
    .toBe('above');

for (const [name, viewport] of [['upright', PHONE.viewport], ['a small one', { width: 360, height: 640 }], ['sideways', { width: 844, height: 390 }]] as const) {
  test.describe(name, () => {
    test.use({ ...PHONE, viewport });

    test('every screen fits: the page never scrolls, targets are 44 px', async ({ page, hlg }) => {
      await open(page, hlg);
      await audited(page, 'chat');
      await still(page, 'chat');
      await screen(page, 'graph').tap();
      await expect(canvas(page)).toBeVisible();
      await still(page, 'graph');
      await screen(page, 'preview').tap();
      await audited(page, 'preview');
      await still(page, 'preview');
      await screen(page, 'more').tap();
      const more = page.getByTestId('more-panel');
      await audited(page, 'more');
      await still(page, 'more');
      expect(await more.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true); // it scrolls itself
      await more.getByRole('switch', { name: 'Allow zoom' }).scrollIntoViewIfNeeded();
      await audited(page, 'settings');
      for (const panel of ['Explorer', 'Problems', 'History', 'Welcome']) {
        await screen(page, 'more').tap();
        await page.getByTestId('more-panel').getByRole('button', { name: panel, exact: true }).tap();
        await expect(heading(page, panel)).toBeVisible();
        await audited(page, panel);
        await still(page, panel);
      }
      await page.evaluate(() => void window.__halugraph!.runCommand('file.saveWithMessage'));
      await expect(page.getByRole('dialog', { name: 'Save with message' })).toBeVisible();
      await audited(page, 'a dialog');
      await still(page, 'a dialog');
    });
  });
}

test.describe('a phone', () => {
  test.use(PHONE);

  test('the page does not zoom and cannot be pulled, the graph zooms; Allow zoom gives it back', async ({ page, hlg }) => {
    await open(page, hlg);
    const finger = await Finger.of(page);
    await finger.pinch({ x: 195, y: 300 }, 80, 260);
    expect(await scale(page)).toBe(1);
    await page.touchscreen.tap(195, 300);
    await page.touchscreen.tap(195, 300);
    expect(await scale(page)).toBe(1);
    await finger.drag({ x: 195, y: 500 }, { x: 0, y: -300 });
    await still(page, 'pulled up');

    await screen(page, 'graph').tap();
    const node = canvas(page).locator('.react-flow__node[data-id="knob"]');
    await expect(canvas(page)).not.toHaveAttribute('data-framing');
    const width = async () => (await node.boundingBox())!.width;
    const before = await width();
    const b = (await canvas(page).boundingBox())!;
    await finger.pinch({ x: b.x + b.width / 2, y: b.y + 80 }, 80, 200);
    expect(await width()).toBeGreaterThan(before * 1.3);
    expect(await scale(page)).toBe(1);

    await screen(page, 'more').tap();
    const more = page.getByTestId('more-panel');
    await finger.drag({ x: 195, y: 600 }, { x: 0, y: -300 });
    expect(await more.evaluate((el) => el.scrollTop)).toBeGreaterThan(100);
    await more.getByRole('switch', { name: 'Allow zoom' }).tap();
    await screen(page, 'chat').tap();
    await finger.pinch({ x: 195, y: 300 }, 80, 260);
    expect(await scale(page)).toBeGreaterThan(1);
  });

  test('Back goes one up and leaves nothing behind', async ({ page, hlg }) => {
    await open(page, hlg);
    await screen(page, 'more').tap();
    await page.getByTestId('more-panel').getByRole('button', { name: 'Explorer', exact: true }).tap();
    await expect(heading(page, 'Explorer')).toBeVisible();
    await back(page);
    await expect(heading(page, 'More')).toBeVisible();
    await back(page);
    await expect(message(page)).toBeVisible();

    await screen(page, 'graph').tap();
    await canvas(page).locator('.react-flow__node[data-id="knob"] .hlg-node__header').tap();
    await page.getByTestId('touch-bar').getByRole('button', { name: 'Edit' }).tap();
    const sheet = page.getByRole('dialog', { name: 'Inspector' });
    await expect(sheet).toBeVisible();
    await back(page);
    await expect(sheet).toHaveCount(0);
    await expect(canvas(page)).toBeVisible();
    await back(page);
    await expect(message(page)).toBeVisible();
    await expect(page).toHaveURL(hlg.url.endsWith('/') ? hlg.url : `${hlg.url}/`);
  });

  test('a notification and a question cover neither the graph nor the message box', async ({ page, hlg }) => {
    await open(page, hlg);
    await screen(page, 'graph').tap();
    await expect(canvas(page).locator('.react-flow__minimap')).toHaveCount(0);
    await page.evaluate(() => void window.__halugraph!.notify('The app is in the Preview.', 'success', { title: 'Compiled' }));
    const line = page.getByLabel('Notifications', { exact: true });
    await expect(line).toContainText('Compiled');
    const [toast, graph] = [(await line.boundingBox())!, (await canvas(page).boundingBox())!];
    expect(toast.y + toast.height).toBeLessThanOrEqual(graph.y + 0.5);
    await line.getByRole('button', { name: 'Dismiss notification' }).tap();
    await expect(line).toHaveCount(0);

    const asked = hlg.client(['ask', 'How fast should it start?', '--choice', '60', '--choice', '120']);
    await expect(line).toContainText('How fast should it start?');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(canvas(page)).toBeVisible();
    await line.getByRole('button', { name: 'Answer' }).tap();
    const card = page.getByRole('group', { name: 'How fast should it start?' });
    await expect(card).toBeInViewport({ ratio: 1 });
    await expect(message(page)).toBeInViewport({ ratio: 1 });
    await audited(page, 'a question');
    await card.getByRole('button', { name: '120' }).tap();
    expect((await asked).json.action).toBe('120');
  });

  test('the keyboard: the message box stays above it, the bars make room', async ({ page, hlg }) => {
    const visible = await fakeKeyboard(page);
    await open(page, hlg);
    await message(page).tap();
    await visible(460);
    await expect(nav(page)).toBeHidden();
    await message(page).fill('a synth\nwith a slider\nand an echo');
    const box = (await message(page).boundingBox())!;
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual(460);
    await still(page, 'typing');
    expect(await message(page).evaluate((el) => parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThanOrEqual(16);
    await page.getByRole('button', { name: /^Send/ }).tap();
    await expect(page.getByTestId('timeline-user')).toContainText('with a slider');
    await visible(null);
    await expect(nav(page)).toBeVisible();
  });

  test('turned while typing: the bars stay away, and a long message leaves Send in sight', async ({ page, hlg }) => {
    const visible = await fakeKeyboard(page);
    await open(page, hlg);
    await message(page).tap();
    await visible(460);
    await message(page).fill(Array.from({ length: 9 }, (_, i) => `line ${i + 1}`).join('\n'));
    await visible(170);
    await page.setViewportSize({ width: 844, height: 390 });
    await expect(nav(page)).toBeHidden();
    const send = page.getByRole('button', { name: /^Send/ });
    for (const height of [200, 170, 140]) {
      await visible(height);
      await above(send, height, `Send with ${height} px`);
      await above(message(page), height, `the message with ${height} px`);
    }
    // the rest scrolls, and the end, where the caret is, stays in sight
    const scrolls = () => message(page).evaluate((el) => [el.scrollHeight > el.clientHeight, el.scrollHeight - el.clientHeight - el.scrollTop < 2]);
    await expect.poll(scrolls).toEqual([true, true]);
    await visible(460);
    await page.setViewportSize(PHONE.viewport);
    await expect(nav(page)).toBeHidden();
    await visible(null);
    await expect(nav(page)).toBeVisible();
  });

  test('a field in the Inspector sheet and the end of the command list stay above the keyboard', async ({ page, hlg }) => {
    const visible = await fakeKeyboard(page);
    await open(page, hlg);
    await screen(page, 'graph').tap();
    await canvas(page).locator('.react-flow__node[data-id="knob"] .hlg-node__header').tap();
    await page.getByTestId('touch-bar').getByRole('button', { name: 'Edit' }).tap();
    const sheet = page.getByRole('dialog', { name: 'Inspector' });
    const question = sheet.getByRole('textbox', { name: 'Question for the agent' });
    await question.scrollIntoViewIfNeeded();
    await question.tap();
    await expect(question).toBeFocused();
    await visible(420);
    await above(question, 420, 'the question');
    await visible(null);
    await sheet.getByRole('button', { name: 'Done' }).tap();
    await expect(sheet).toHaveCount(0);

    for (const [size, height] of [[PHONE.viewport, 404], [{ width: 844, height: 390 }, 170]] as const) {
      await page.setViewportSize(size);
      await page.evaluate(() => window.__halugraph!.ui.getState().openOverlay('palette'));
      const palette = page.getByRole('dialog').filter({ has: page.getByRole('combobox', { name: 'Command palette' }) });
      await expect(palette.getByRole('combobox')).toBeFocused();
      await visible(height);
      const last = palette.getByRole('option').last();
      await last.scrollIntoViewIfNeeded();
      await above(last, height, `the last command with ${height} px`);
      await visible(null);
      await page.keyboard.press('Escape');
      await expect(palette).toHaveCount(0);
    }
  });

  test('leaving the Preview does not move the app back, and Back still leads where it should', async ({ page, hlg }) => {
    await build(hlg, '<!doctype html><title>app</title><a href="#one">one</a> <a href="#two">two</a>');
    await page.goto('about:blank');
    await open(page, hlg);
    await screen(page, 'preview').tap();
    const app = page.frameLocator('iframe[title="App preview"]');
    await app.getByRole('link', { name: 'one' }).tap();
    await app.getByRole('link', { name: 'two' }).tap();
    const place = () => app.locator('html').evaluate(() => location.hash);
    await expect.poll(place).toBe('#two');
    await screen(page, 'chat').tap();
    await expect(message(page)).toBeVisible();
    await page.waitForTimeout(300); // the history follows a moment later
    expect(await place()).toBe('#two');
    await screen(page, 'more').tap();
    await expect(heading(page, 'More')).toBeVisible();
    await screen(page, 'preview').tap();
    expect(await place()).toBe('#two');
    // what the app did comes first, then the screens
    await screen(page, 'chat').tap();
    await screen(page, 'graph').tap();
    await expect(canvas(page)).toBeVisible();
    await page.waitForTimeout(300);
    for (let i = 0; i < 3 && !(await message(page).isVisible()); i++) {
      await page.evaluate(() => history.back());
      await page.waitForTimeout(300);
    }
    await expect(message(page)).toBeVisible();
  });

  test('Phone layout: Never gives the desktop editor, kept over a reload, and it leads back', async ({ page, hlg }) => {
    await open(page, hlg);
    await screen(page, 'more').tap();
    await page.getByRole('radio', { name: 'Never' }).tap();
    await expect(page.locator('[data-tour="menubar"]')).toBeVisible();
    await expect(nav(page)).toHaveCount(0);
    await page.reload();
    await expect(page.locator('[data-tour="menubar"]')).toBeVisible();
    await page.getByTestId('phone-layout-button').tap();
    await page.getByRole('dialog', { name: 'Phone layout' }).getByRole('radio', { name: 'Automatic' }).tap();
    await expect(page.getByTestId('phone-bar')).toBeVisible();
  });
});

test.describe('a first visit to a project that has a graph', () => {
  test.use({ ...PHONE, tutorialInvitation: true });

  test('the invitation is in the chat and covers nothing on the other screens', async ({ page, hlg }) => {
    await open(page, hlg);
    const invitation = page.getByTestId('tutorial-invitation');
    await expect(invitation).toBeInViewport({ ratio: 1 });
    await expect(message(page)).toBeInViewport({ ratio: 1 });
    await audited(page, 'the invitation');
    for (const size of [PHONE.viewport, { width: 844, height: 390 }]) {
      await page.setViewportSize(size);
      for (const panel of ['Explorer', 'Library', 'Problems', 'Compiles', 'History', 'Welcome', 'Terminal']) {
        await page.evaluate(() => window.__halugraph!.workbench.openGraph('main')); // the Library is a sheet over it
        await screen(page, 'more').tap();
        await expect(invitation).toBeHidden();
        await page.getByTestId('more-panel').getByRole('button', { name: panel, exact: true }).tap(); // fails when something lies over it
        if (panel === 'Library') {
          const sheet = page.getByRole('dialog', { name: 'Library' });
          await sheet.getByRole('button', { name: 'Done' }).tap();
          await expect(sheet).toHaveCount(0);
        } else await expect(page.getByTestId('more-panel')).toBeHidden();
      }
    }
    await screen(page, 'chat').tap();
    await invitation.getByRole('button', { name: 'Not now' }).tap();
    await expect(invitation).toHaveCount(0);
  });
});

test.describe('a new project on a phone', () => {
  test.use({ ...PHONE, startView: null, tutorialInvitation: true });

  test('the chat alone; the graph and the Preview come with what they show; the guide leads through the screens', async ({ page, hlg }) => {
    test.setTimeout(120_000);
    await page.goto(hlg.url);
    await expect(message(page)).toBeInViewport({ ratio: 1 });
    await expect(nav(page)).toHaveCount(0);
    const card = page.getByTestId('guide-card');
    await expect(card).toHaveAttribute('data-step', 'chat-say');
    await audited(page, 'first visit');
    await hlg.api.put('/api/graph?name=main', { text: GRAPH });
    await expect(screen(page, 'graph')).toBeVisible(SLOW);
    await build(hlg);
    await expect(screen(page, 'preview')).toBeVisible(SLOW);
    await expect(message(page)).toBeVisible(); // no build takes the screen
    await page.evaluate(() => void window.__halugraph!.runCommand('help.tutorial'));
    await expect(card).toHaveAttribute('data-step', 'chat-result');
    const seen: [string, string][] = [
      ['chat-graph', 'graph'],
      ['chat-nodes', 'graph'],
      ['chat-compile', 'graph'],
      ['chat-preview', 'preview'],
      ['chat-panels', 'more'],
    ];
    await card.getByRole('button', { name: 'Show me how it works' }).tap();
    for (const [step, on] of seen) {
      await expect(card).toHaveAttribute('data-step', step);
      await expect(screen(page, on as 'graph')).toHaveAttribute('aria-current', 'page');
      await expect(card).toHaveCount(1);
      await expect(card.getByRole('button', { name: step === 'chat-panels' ? 'Done' : 'Next' })).toBeInViewport({ ratio: 1 });
      await still(page, step);
      if (step !== 'chat-panels') await card.getByRole('button', { name: 'Next' }).tap();
    }
    await card.getByRole('button', { name: 'Done' }).tap();
    await expect(card).toHaveCount(0);
    await expect(nav(page).getByRole('button')).toHaveCount(4);
    await screen(page, 'preview').tap();
    await expect(page.frameLocator('iframe[title="App preview"]').locator('h1')).toHaveText('START');
  });
});

test.describe('a desktop', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('nothing of it by itself, and the browser may zoom; View → Phone layout: Always and back', async ({ page, hlg }) => {
    await page.goto(hlg.url);
    const menubar = page.locator('[data-tour="menubar"]');
    await expect(menubar).toBeVisible();
    await expect(page.locator('html[data-phone]')).toHaveCount(0);
    await expect(page.getByTestId('phone-layout-button')).toHaveCount(0);
    expect(await page.locator('meta[name="viewport"]').getAttribute('content')).toBe('width=device-width, initial-scale=1.0');
    expect(await page.evaluate(() => document.documentElement.style.touchAction)).toBe('');
    await menubar.getByRole('button', { name: 'View' }).click();
    await page.getByRole('menuitem', { name: 'Phone layout…' }).click();
    await page.getByRole('dialog', { name: 'Phone layout' }).getByRole('radio', { name: 'Always' }).click();
    await expect(page.getByTestId('phone-bar')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await screen(page, 'more').click();
    await page.getByRole('radio', { name: 'Automatic' }).click();
    await expect(menubar).toBeVisible();
    expect(await page.locator('meta[name="viewport"]').getAttribute('content')).toBe('width=device-width, initial-scale=1.0');
  });
});

test.describe('a narrow window on a computer', () => {
  test.use({ viewport: { width: 700, height: 900 } });

  test('a shorter window has no keyboard; a wider one goes on where somebody types', async ({ page, hlg }) => {
    await open(page, hlg);
    await message(page).click();
    await page.keyboard.type('a synth');
    await page.setViewportSize({ width: 700, height: 600 });
    await page.waitForTimeout(100);
    await expect(nav(page)).toBeVisible();
    await page.setViewportSize({ width: 1200, height: 800 });
    await expect(page.locator('[data-tour="menubar"]')).toBeVisible();
    await expect(message(page)).toBeFocused();
    await page.keyboard.type(' with an echo');
    await expect(message(page)).toHaveValue('a synth with an echo');
  });
});

test('one finger on a node of the graph moves nothing else of the page', async ({ browser, hlg }) => {
  const context = await browser.newContext({ ...PHONE });
  const page = await context.newPage();
  await open(page, hlg);
  await page.evaluate(() => window.__halugraph!.workbench.openGraph('main'));
  await expect(canvas(page)).not.toHaveAttribute('data-framing');
  const finger = await Finger.of(page);
  await finger.drag(await middle(canvas(page)), { x: 0, y: -200 });
  await still(page, 'the graph was moved');
  await context.close();
});

test.describe('a very narrow window with the desktop editor', () => {
  test.use({ viewport: { width: 430, height: 900 }, phoneLayout: 'never', startView: 'full' });

  test('the toolbar of a graph has no lines between its buttons left', async ({ page, hlg }) => {
    await hlg.api.put('/api/graph?name=main', { text: GRAPH });
    await page.goto(hlg.url);
    await page.waitForFunction(() => window.__halugraph?.store.getState().ready);
    await page.evaluate(() => window.__halugraph!.workbench.openGraph('main'));
    const toolbar = page.getByRole('toolbar', { name: 'Graph main' });
    await expect(toolbar).toBeVisible();
    expect(await toolbar.evaluate((el) => el.clientWidth)).toBeLessThan(440);
    await expect(toolbar.locator('.MuiDivider-root').filter({ visible: true })).toHaveCount(0);
  });
});
