/**
 * *(featured, spec §13.16 The Featured page)* The page in Chromium, without a gateway: `e2e/featuredDemo.ts` serves
 * `featuredPage()` for fixture views under its real headers (the CSP with the script's hash, `frame-src`, Trusted
 * Types) on `http://hlgpub.localhost:<port>/`, and demo works on `http://<login>.hlgpub.localhost:<port>/<slug>/`.
 * Every case records CSP violations (`recordCspViolations`) and fails on any but the one case 10 expects.
 * Runs on every OS (no gateway, no cloud mode).
 *
 *   1. layout by bounding boxes at 1600, 900 and 390 px; the first screen; 16:9 cards
 *   2. scrolling past a hero that swallows wheel and touch
 *   3. the frames' `allow`: no `autoplay` for the auto-started hero
 *   4. the skip link; Tab from a running frame into its strip
 *   5. a work that focuses itself does not keep focus
 *   6. one live work; ■ Stop; the hero again
 *   7. "Starting…" while the frame's load is held; a click shows it at once
 *   8. ⛶: element fullscreen on the frame; the full window when there is none (the same frame), ✕
 *   9. ⓘ: the popover, Esc, Enter, a click into a frame
 *  10. a work that moves its own frame elsewhere is blocked by `frame-src` (exactly one violation)
 *  11. a picture answered 404 → the text card at once; asked once more 5 s later, the text card stays
 *  12. text cards never overflow, and the page never scrolls sideways, at 280, 390, 900, 1100, 1600 px
 *  13. no other CSP violation anywhere (every case)
 *  14. ⓘ with a mouse: a quick click is a click (the pending 400 ms hover open is cancelled); closing it by a click
 *      elsewhere returns focus to ⓘ without scrolling the page
 *  15. a picture refused for a moment (429) → the text card, and the poster back when it is asked again 5 s later
 *
 * Cases 11, 14 and 15 run the page on Playwright's fake clock (`clock: true`): the page's timers fire when the test
 * says, whatever the machine's load.
 */
import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { CLOUD_BROWSER_ARGS, recordCspViolations, type CspViolation } from './cloud';
import { demoWorks, fixturePictureHash, startFeaturedDemo, type DemoQuery, type FeaturedDemo } from './featuredDemo';
import { BROWSER_ARGS } from './project';

test.use({ launchOptions: { args: [...BROWSER_ARGS, ...CLOUD_BROWSER_ARGS] } });

let demo: FeaturedDemo;
test.beforeAll(async () => {
  demo = await startFeaturedDemo();
});
test.afterAll(async () => {
  await demo?.close();
});

interface Opened {
  context: BrowserContext;
  page: Page;
  violations: CspViolation[];
}

const opened: Opened[] = [];
/** Where a fake clock starts (any fixed time). */
const CLOCK_START = Date.UTC(2026, 9, 9, 12);
test.afterEach(async () => {
  for (const o of opened.splice(0)) await o.context.close();
});

/** A fresh context on the demo's page for `q`; `violations` collects every CSP violation of the page and its frames. */
async function open(browser: Browser, q: DemoQuery, o: { width?: number; height?: number; reducedMotion?: 'reduce'; hasTouch?: boolean; init?: () => void; clock?: boolean } = {}): Promise<Opened> {
  const context = await browser.newContext({ viewport: { width: o.width ?? 1600, height: o.height ?? 1000 }, reducedMotion: o.reducedMotion ?? 'no-preference', hasTouch: o.hasTouch ?? false });
  const violations = await recordCspViolations(context);
  if (o.init) await context.addInitScript(o.init);
  // the page's timers on a fake clock, paused from the start (`page.clock.runFor` moves it); requestAnimationFrame too, so
  // such a case never uses `press`
  if (o.clock) {
    await context.clock.install({ time: CLOCK_START });
    await context.clock.pauseAt(CLOCK_START + 1000);
  }
  const page = await context.newPage();
  await page.goto(demo.url(q));
  const r = { context, page, violations };
  opened.push(r);
  return r;
}

/** Case 13: nothing but the expected violations (`allow` picks them). */
function expectNoViolations(o: Opened, allow: (v: CspViolation) => boolean = () => false): void {
  expect(o.violations.filter((v) => !allow(v))).toEqual([]);
}

const item = (page: Page, place: number) => page.locator(`article.item[data-place="${place}"]`);
/**
 * Click a control of a card below the fold: scroll it into view and let a frame paint first. Clicking right after
 * Playwright's own scroll can be hit-tested against the old scroll position and land in the running hero's frame.
 */
async function press(page: Page, place: number, sel: string): Promise<void> {
  const target = item(page, place).locator(sel);
  await target.scrollIntoViewIfNeeded();
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  await target.click();
}
const frameOf = (page: Page, place: number) => item(page, place).locator('iframe');
const live = async (page: Page, place: number) => expect(item(page, place)).toHaveClass(/\blive\b/);

test('1. layout: rows 1 / 2 / 2 / 3 / 3 / 1 at 1600, two per row at 900, one at 390; 16:9 cards; the first screen holds the bar, the hero and its strip', async ({ browser }) => {
  const rows = async (page: Page) => {
    const boxes = await page.locator('article.item .media').evaluateAll((els) => els.map((e) => e.getBoundingClientRect()).map((r) => ({ top: Math.round(r.top + window.scrollY), w: r.width, h: r.height })));
    const byTop = new Map<number, number>();
    for (const b of boxes) byTop.set(b.top, (byTop.get(b.top) ?? 0) + 1);
    return { counts: [...byTop.entries()].sort((a, b) => a[0] - b[0]).map((e) => e[1]), boxes };
  };
  for (const [width, height, want] of [
    [1600, 1000, [1, 2, 2, 3, 3, 1]],
    [900, 1200, [1, 2, 2, 2, 2, 2, 1]],
    [390, 844, [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1]],
  ] as const) {
    const o = await open(browser, { n: 12, cards: 'pictures' }, { width, height, reducedMotion: 'reduce' });
    const { counts, boxes } = await rows(o.page);
    expect(counts, `${width}`).toEqual(want);
    for (const b of boxes.slice(1)) expect(Math.abs((b.w * 9) / 16 - b.h), `${width}: 16:9`).toBeLessThanOrEqual(1);
    // a short last row is centred
    const last = boxes[boxes.length - 1];
    if (want[want.length - 1] === 1 && width > 390) expect(Math.abs(last.w / 2 + (await o.page.locator('article.item').last().evaluate((e) => e.getBoundingClientRect().left)) - width / 2)).toBeLessThan(12);
    if (width !== 900) {
      const strip = await item(o.page, 1).locator('.strip').boundingBox();
      expect(strip!.y + strip!.height, `${width}: the hero's strip on the first screen`).toBeLessThanOrEqual(height + 0.5);
      const bar = await o.page.locator('header.bar').boundingBox();
      expect([bar!.y, bar!.height]).toEqual([0, 48]);
      expect(strip!.y + strip!.height, 'the first screen is filled').toBeGreaterThan(height - 2);
    }
    // never a horizontal scroll
    expect(await o.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    expectNoViolations(o);
    await o.context.close();
    opened.splice(0);
  }
});

test('2. scrolling past a hero that swallows wheel and touch: the strip scrolls the page, More works reaches place 2', async ({ browser }) => {
  const o = await open(browser, { n: 6, hero: 'swallow' }, { width: 1600, height: 1000 });
  const { page } = o;
  await live(page, 1);
  // the work cancels wheel events over itself (the premise)
  const media = (await item(page, 1).locator('.media').boundingBox())!;
  await page.mouse.move(media.x + media.width / 2, media.y + media.height / 2);
  await page.mouse.wheel(0, 400);
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
  // over the strip the page scrolls
  const strip = (await item(page, 1).locator('.strip .words').boundingBox())!;
  await page.mouse.move(strip.x + 20, strip.y + strip.height / 2);
  await page.mouse.wheel(0, 400);
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(100);
  await page.evaluate(() => window.scrollTo(0, 0));
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
  await item(page, 1).locator('a.more').click();
  await expect.poll(async () => (await item(page, 2).boundingBox())!.y).toBeLessThan(200);
  expectNoViolations(o);

  // touch: a drag on the strip scrolls the page
  const t = await open(browser, { n: 6, hero: 'swallow' }, { width: 390, height: 844, hasTouch: true });
  await live(t.page, 1);
  const cdp = await t.context.newCDPSession(t.page);
  /** A finger dragged 300 px up from (x, y). */
  const drag = async (x: number, y: number) => {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    for (let k = 1; k <= 10; k++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y - k * 30 }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  };
  // over the work nothing moves (it cancels touches)
  const m = (await item(t.page, 1).locator('.media').boundingBox())!;
  await drag(Math.round(m.x + m.width / 2), Math.round(m.y + m.height * 0.8));
  await t.page.waitForTimeout(300);
  expect(await t.page.evaluate(() => window.scrollY)).toBe(0);
  const s = (await item(t.page, 1).locator('.strip .words').boundingBox())!;
  await drag(Math.round(s.x + 20), Math.round(s.y + s.height / 2));
  await expect.poll(() => t.page.evaluate(() => window.scrollY)).toBeGreaterThan(100);
  expectNoViolations(t);
});

test('3. sound: the auto-started hero\'s frame has no autoplay delegation; a clicked card\'s has it', async ({ browser }) => {
  const o = await open(browser, { n: 3 });
  await expect(frameOf(o.page, 1)).toHaveAttribute('allow', 'fullscreen; gamepad');
  await press(o.page, 2, 'a.start');
  await expect(frameOf(o.page, 2)).toHaveAttribute('allow', 'autoplay; fullscreen; gamepad');
  await expect(o.page.locator('iframe')).toHaveCount(1);
  expectNoViolations(o);
});

test('4. keyboard: the first Tab reaches the skip link, which moves focus to #works; Tab from a running frame lands in its strip', async ({ browser }) => {
  const o = await open(browser, { n: 4 }, { reducedMotion: 'reduce' });
  const { page } = o;
  await page.keyboard.press('Tab');
  await expect(page.locator('a.skip')).toBeFocused();
  await expect(page.locator('a.skip')).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(page.locator('#works')).toBeFocused();
  await press(page, 2, 'a.start');
  await live(page, 2);
  await page.frameLocator('article.item[data-place="2"] iframe').locator('button').focus();
  await page.keyboard.press('Tab');
  await expect.poll(() => page.evaluate(() => document.activeElement?.closest('.strip')?.parentElement?.getAttribute('data-place') ?? null)).toBe('2');
  expectNoViolations(o);
});

test('5. a work that focuses itself when the hero starts does not keep focus', async ({ browser }) => {
  const o = await open(browser, { n: 2, hero: 'focus' });
  const { page } = o;
  await live(page, 1);
  await page.waitForTimeout(800);
  expect(await page.evaluate(() => document.activeElement?.tagName)).not.toBe('IFRAME');
  expectNoViolations(o);
});

test('6. one live work: starting a card unloads the hero; ■ Stop; the hero starts again', async ({ browser }) => {
  const o = await open(browser, { n: 4 });
  const { page } = o;
  await live(page, 1);
  await press(page, 2, 'a.start');
  await expect(page.locator('iframe')).toHaveCount(1);
  await expect(frameOf(page, 2)).toHaveCount(1);
  await expect(item(page, 1).locator('a.start')).toBeVisible();
  await press(page, 3, 'a.start');
  await expect(page.locator('iframe')).toHaveCount(1);
  await expect(frameOf(page, 3)).toHaveCount(1);
  await live(page, 3);
  await press(page, 3, 'button.stop');
  await expect(page.locator('iframe')).toHaveCount(0);
  await expect(item(page, 3).locator('a.start')).toBeFocused();
  await press(page, 1, 'a.start');
  await expect(frameOf(page, 1)).toHaveCount(1);
  await expect(page.locator('iframe')).toHaveCount(1);
  expectNoViolations(o);
});

test('7. "Starting…" while the frame\'s load is held; release → the poster goes; a click shows it at once', async ({ browser }) => {
  const hold = `h${Date.now().toString(36)}${Math.floor(performance.now())}`;
  const o = await open(browser, { n: 3, hero: 'hold', kinds: { 2: 'hold' }, hold });
  const { page } = o;
  const hero = item(page, 1);
  await expect(hero).toHaveClass(/\bstarting\b/);
  await expect(hero.locator('.pill')).toHaveText('Starting…');
  await expect(hero.locator('.media')).toHaveAttribute('aria-busy', 'true');
  await expect(page.locator('#status')).toHaveText('Starting…');
  await expect(hero.locator('img.poster')).toBeVisible();
  await page.waitForTimeout(500);
  await expect(hero).toHaveClass(/\bstarting\b/);
  demo.release(hold);
  await live(page, 1);
  await expect(hero.locator('img.poster')).toBeHidden();
  // a held card: a second click shows it at once
  const hold2 = `${hold}x`;
  const p = await open(browser, { n: 3, kinds: { 2: 'hold' }, hold: hold2 }, { reducedMotion: 'reduce' });
  await press(p.page, 2, 'a.start');
  await expect(item(p.page, 2)).toHaveClass(/\bstarting\b/);
  await press(p.page, 2, 'a.start');
  await live(p.page, 2);
  demo.release(hold2);
  expectNoViolations(o);
  expectNoViolations(p);
});

test('8. ⛶: the frame goes fullscreen (Esc returns, still running); without element fullscreen, the full window with the same frame and ✕', async ({ browser }) => {
  const o = await open(browser, { n: 3 }, { reducedMotion: 'reduce' });
  const { page } = o;
  const w = demoWorks({ n: 3 })[1];
  await press(page, 2, 'a.full');
  await expect.poll(() => page.evaluate(() => document.fullscreenElement?.tagName ?? null)).toBe('IFRAME');
  expect(await page.evaluate(() => document.fullscreenElement?.closest('article')?.getAttribute('data-place'))).toBe('2');
  // the browser's Esc (headless Chromium has no browser UI to take it): leaving fullscreen keeps the work running
  await page.evaluate(() => document.exitFullscreen());
  await expect.poll(() => page.evaluate(() => document.fullscreenElement)).toBeNull();
  await expect(frameOf(page, 2)).toHaveCount(1);
  await live(page, 2);
  expectNoViolations(o);

  const f = await open(browser, { n: 3 }, {
    reducedMotion: 'reduce',
    width: 390,
    height: 844,
    init: () => {
      Object.defineProperty(Document.prototype, 'fullscreenEnabled', { get: () => false, configurable: true });
      Object.defineProperty(Document.prototype, 'webkitFullscreenEnabled', { get: () => false, configurable: true });
    },
  });
  await press(f.page, 2, 'a.start');
  await live(f.page, 2);
  const runs = demo.runs(w.login, w.slug);
  await press(f.page, 2, 'a.full');
  await expect(item(f.page, 2)).toHaveClass(/\bfw\b/);
  const box = (await frameOf(f.page, 2).boundingBox())!;
  expect([box.x, box.y, box.width]).toEqual([0, 48, 390]);
  expect(box.height).toBeGreaterThan(844 - 48 - 2);
  await expect(item(f.page, 2).locator('button.exit')).toBeVisible();
  await expect(item(f.page, 2).locator('.strip')).toBeInViewport();
  expect(demo.runs(w.login, w.slug)).toBe(runs);
  await item(f.page, 2).locator('button.exit').click();
  await expect(item(f.page, 2)).not.toHaveClass(/\bfw\b/);
  await expect(item(f.page, 2).locator('a.full')).toBeFocused();
  await expect(frameOf(f.page, 2)).toHaveCount(1);
  expect(demo.runs(w.login, w.slug)).toBe(runs);
  expectNoViolations(f);
});

test('9. ⓘ: a click opens the popover with the homepage link; Esc closes it and focus returns; Enter opens it; a click into a frame closes it', async ({ browser }) => {
  const o = await open(browser, { n: 3 }, { reducedMotion: 'reduce' });
  const { page } = o;
  const about = item(page, 1).locator('button.about');
  const panel = page.locator('#i-1');
  await about.click();
  await expect(panel).toBeVisible();
  expect(await panel.evaluate((p) => p.matches(':popover-open'))).toBe(true);
  const home = panel.locator('.who a').first();
  await expect(home).toHaveAttribute('href', demoWorks({ n: 1 })[0].homepage!);
  await expect(home).toHaveAttribute('rel', 'noopener nofollow ugc');
  // as rendered (innerText keeps the spaces a layout would swallow)
  expect(await panel.locator('.who').evaluate((e) => (e as HTMLElement).innerText)).toMatch(/^by Bob Rivera \(bob\) · bob-rivera\.example\.net\/works$/);
  expect(await item(page, 1).locator('.strip .by').evaluate((e) => [...e.children].map((c) => [c.textContent, getComputedStyle(c).whiteSpace]))).toEqual([
    ['by ', 'pre'],
    ['Bob Rivera', 'nowrap'],
    [' (bob)', 'pre'],
    [` · bob.${'hlgpub.localhost'}`, 'pre'],
  ]);
  // above ⓘ, right-aligned, inside the viewport
  const pb = (await panel.boundingBox())!;
  const ab = (await about.boundingBox())!;
  expect(pb.y + pb.height).toBeLessThanOrEqual(ab.y + 0.5);
  expect(pb.x).toBeGreaterThanOrEqual(0);
  expect(pb.x + pb.width).toBeLessThanOrEqual(1600);
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
  await expect(about).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(panel).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
  // a running work: a click into its frame closes the panel. The frame takes focus when it shows (a click started it):
  // wait until the window has lost it, so that this blur cannot close the panel opened next
  await page.evaluate(() => {
    const w = window as unknown as { blurs: number };
    w.blurs = 0;
    window.addEventListener('blur', () => w.blurs++);
  });
  await press(page, 2, 'a.start');
  await live(page, 2);
  await expect.poll(() => page.evaluate(() => (window as unknown as { blurs: number }).blurs)).toBeGreaterThan(0);
  await about.click();
  await expect(panel).toBeVisible();
  await page.frameLocator('article.item[data-place="2"] iframe').locator('button').click();
  await expect(panel).toBeHidden();
  expectNoViolations(o);
});

test('10. a work that moves its own frame elsewhere is blocked by frame-src: exactly one violation, the page stays', async ({ browser }) => {
  const o = await open(browser, { n: 2, hero: 'navigate' });
  const { page } = o;
  await expect.poll(() => o.violations.filter((v) => v.directive === 'frame-src').length, { timeout: 15_000 }).toBe(1);
  await page.waitForTimeout(500);
  const frameSrc = o.violations.filter((v) => v.directive === 'frame-src');
  expect(frameSrc).toHaveLength(1);
  expect(frameSrc[0].blocked).toContain('elsewhere.hlgpub.localhost');
  expect(page.url()).toBe(demo.url({ n: 2, hero: 'navigate' }));
  await expect(page.locator('h1')).toHaveText('Featured works');
  // nothing else: the console's line for the same violation is allowed
  expectNoViolations(o, (v) => v.directive === 'frame-src' || (v.console !== undefined && /frame-src|Refused to frame/.test(v.console)));
});

test('11. a picture answered 404 swaps its item to the text card at once; asked once more 5 s later, still 404: the text card stays', async ({ browser }) => {
  const o = await open(browser, { n: 4, cards: 'pictures', broken: [2] }, { reducedMotion: 'reduce', clock: true });
  const { page } = o;
  const poster = item(page, 2).locator('img.poster');
  await expect(item(page, 2).locator('.text')).toBeVisible();
  await expect(poster).toBeHidden();
  await expect(item(page, 2).locator('.text .tc')).not.toBeEmpty();
  await expect(item(page, 3).locator('img.poster')).toBeVisible();
  const src = `${demo.apex}/_/featured/${fixturePictureHash(demoWorks({ n: 4 })[1])}.png`;
  const again = page.waitForRequest((r) => r.url() === src, { timeout: 10_000 });
  await page.clock.runFor(4900);
  await expect(poster).toHaveCount(1);
  await page.clock.runFor(100);
  await again;
  await expect(poster).toHaveCount(0);
  await expect(item(page, 2).locator('.text')).toBeVisible();
  // the browser's own line for the 404 is not a CSP violation
  expectNoViolations(o);
});

test('12. text cards never overflow, and the page never scrolls sideways, at 280, 390, 900, 1100 and 1600 px', async ({ browser }) => {
  for (const width of [280, 390, 900, 1100, 1600]) {
    const o = await open(browser, { n: 14, cards: 'text' }, { width, height: 900, reducedMotion: 'reduce' });
    const over = await o.page.evaluate(() => {
      const bad: string[] = [];
      // boxes never scroll sideways (a clamped description or an ellipsis inside them is by design)
      for (const el of document.querySelectorAll<HTMLElement>('.by, .strip, .media, .words, .text, article.item')) {
        if (el.scrollWidth > el.clientWidth + 1) bad.push(`${el.className} w ${el.scrollWidth}>${el.clientWidth}`);
      }
      for (const el of document.querySelectorAll<HTMLElement>('.text, .media')) if (el.scrollHeight > el.clientHeight + 1) bad.push(`${el.className} h ${el.scrollHeight}>${el.clientHeight}`);
      // one-line texts stay inside their strip
      for (const el of document.querySelectorAll<HTMLElement>('.line, .by .nm, .by .tail')) {
        const r = el.getBoundingClientRect();
        const s = el.closest('.strip')!.getBoundingClientRect();
        if (r.left < s.left - 0.5 || r.right > s.right + 0.5 || r.top < s.top - 0.5 || r.bottom > s.bottom + 0.5) bad.push(`${el.className} outside its strip`);
      }
      // the clamped text stays inside its card's box, and no line of it crosses its own box (Chrome measures the
      // clamp's ellipsis 1–2 px into scrollWidth: the lines are what shows)
      for (const tc of document.querySelectorAll<HTMLElement>('.tc')) {
        const r = tc.getBoundingClientRect();
        const m = tc.closest('.media')!.getBoundingClientRect();
        if (r.top < m.top - 0.5 || r.bottom > m.bottom + 0.5 || r.left < m.left - 0.5 || r.right > m.right + 0.5) bad.push(`tc outside its card at ${Math.round(r.top)}`);
        const range = document.createRange();
        range.selectNodeContents(tc);
        for (const q of range.getClientRects()) if (q.bottom <= r.bottom + 0.5 && (q.left < r.left - 0.5 || q.right > r.right + 0.5)) bad.push(`a line of tc crosses its box: ${Math.round(q.left - r.left)}..${Math.round(q.right - r.left)} of ${Math.round(r.width)}`);
      }
      if (document.documentElement.scrollWidth > window.innerWidth) bad.push('the page scrolls sideways');
      return bad;
    });
    expect(over, `${width}`).toEqual([]);
    expectNoViolations(o);
  }
});

test('14. ⓘ with a mouse: a quick click is a click, never turned into a hover panel or reopened by the pending 400 ms; a click elsewhere closes it and focus returns to ⓘ without scrolling', async ({ browser }) => {
  const o = await open(browser, { n: 12 }, { reducedMotion: 'reduce', clock: true });
  const { page } = o;
  const about = item(page, 1).locator('button.about');
  const panel = page.locator('#i-1');
  const isOpen = () => panel.evaluate((p) => p.matches(':popover-open'));
  const b = (await about.boundingBox())!;
  /** The pointer from the bar onto ⓘ (pointerenter: the 400 ms start), then a click there. */
  const clickInfo = async () => {
    await page.mouse.move(10, 10);
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
    await page.mouse.down();
    await page.mouse.up();
  };
  // resting opens it, leaving closes it (the hover panel works on this clock)
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
  await page.clock.runFor(399);
  expect(await isOpen()).toBe(false);
  await page.clock.runFor(1);
  expect(await isOpen()).toBe(true);
  await page.mouse.move(200, 500);
  await page.clock.runFor(300);
  expect(await isOpen()).toBe(false);
  // a quick click opens it; after the 400 ms and the pointer gone, it is still open
  await clickInfo();
  expect(await isOpen()).toBe(true);
  await page.clock.runFor(700);
  await page.mouse.move(200, 500);
  await page.clock.runFor(1000);
  expect(await isOpen()).toBe(true);
  await page.keyboard.press('Escape');
  await page.clock.runFor(10);
  expect(await isOpen()).toBe(false);
  // closed by Esc within the 400 ms: it stays closed
  await clickInfo();
  expect(await isOpen()).toBe(true);
  await page.keyboard.press('Escape');
  await page.clock.runFor(1000);
  expect(await isOpen()).toBe(false);
  // closed by a second click within the 400 ms: it stays closed
  await clickInfo();
  await page.clock.runFor(100);
  await page.mouse.down();
  await page.mouse.up();
  await page.clock.runFor(1000);
  expect(await isOpen()).toBe(false);
  // open it, scroll to the end (it stays in the viewport), click the footer's text: closed, focus on ⓘ, no scroll
  await clickInfo();
  await page.clock.runFor(10);
  expect(await isOpen()).toBe(true);
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(1000);
  const before = await page.evaluate(() => window.scrollY);
  const foot = (await page.locator('footer.foot p').boundingBox())!;
  // the panel's toggle event is a task of its own: the script's focus timer exists once it has run
  await panel.evaluate((p) => p.addEventListener('toggle', (e) => p.setAttribute('data-toggled', (e as Event & { newState: string }).newState)));
  await page.mouse.click(foot.x + 5, foot.y + foot.height / 2);
  await expect(panel).toHaveAttribute('data-toggled', 'closed');
  await page.clock.runFor(10);
  expect(await isOpen()).toBe(false);
  await expect(about).toBeFocused();
  expect(await page.evaluate(() => window.scrollY)).toBe(before);
  expectNoViolations(o);
});

test('15. a picture refused for a moment (429) shows the text card, and its poster comes back when it is asked again 5 s later', async ({ browser }) => {
  const o = await open(browser, { n: 4, cards: 'pictures', refused: [2] }, { reducedMotion: 'reduce', clock: true });
  const { page } = o;
  const poster = item(page, 2).locator('img.poster');
  await expect(item(page, 2).locator('.text')).toBeVisible();
  await expect(poster).toBeHidden();
  await page.clock.runFor(5000);
  await expect(poster).toBeVisible();
  await expect(item(page, 2).locator('.text')).toBeHidden();
  expect(await poster.evaluate((i) => (i as HTMLImageElement).naturalWidth)).toBe(1200);
  await expect(item(page, 3).locator('img.poster')).toBeVisible();
  expectNoViolations(o);
});
