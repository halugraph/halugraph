/**
 * A new project's built app in the preview (spec §8 Installable apps): the real starter, built, is installable by
 * Chromium's own verdict, and its page does not zoom on a phone while scrolling, an app's own pinch and the zoom of a
 * desktop keep working. halugraph.com's hosts: `cloud/cloud-installable.spec.ts`. Safari cannot be driven here: its
 * gesture events are covered by `templates/runtime-dom.test.ts` only. A double tap is not tested: Chromium never zooms a
 * phone-width page by one, so a test could not fail.
 */
import { devices, type Page } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, test, type HlgProject } from './fixtures';
import { buildStarter, installVerdict, withInstallBrowser, type BuiltApp } from './installableApp';
import { BROWSER_ARGS } from './project';

test.setTimeout(120_000);

/** Puts `files` into the project as the build of a finished compile → its preview address. */
async function served(hlg: HlgProject, files: BuiltApp): Promise<string> {
  const { compile } = await hlg.api.post('/api/compile', {});
  const event = await hlg.client(['wait', '--timeout', '10']);
  expect((await hlg.client(['compile', 'start', compile.id])).code).toBe(0);
  const build = join(hlg.root, event.json.paths.build);
  for (const [file, body] of Object.entries(files)) {
    mkdirSync(dirname(join(build, file)), { recursive: true });
    writeFileSync(join(build, file), body);
  }
  const done = await hlg.client(['compile', 'done', compile.id, '--summary', 'the starter']);
  expect(done.code, done.stderr).toBe(0);
  return `${hlg.previewBaseUrl}${compile.id}/`;
}

const ready = (page: Page) => expect(page.getByRole('button', { name: 'Click me' })).toBeVisible();
const scale = (page: Page) => page.evaluate(() => Math.round(window.visualViewport!.scale * 100) / 100);

type Finger = { x: number; y: number; id: number };
/** Touch input of the browser (not DOM events): the fingers at 0 … 1 of a movement, 13 steps, a frame each. */
async function touch(page: Page, fingers: (t: number) => Finger[]): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  const frame = () => page.evaluate(() => new Promise((r) => requestAnimationFrame(r)));
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: fingers(0) });
  for (let i = 1; i <= 13; i++) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: fingers(i / 13) });
    await frame();
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await frame();
  await frame();
  await cdp.detach();
}
const pinch = (page: Page, x: number, y: number) =>
  touch(page, (t) => [{ x: x - 20 - 130 * t, y, id: 0 }, { x: x + 20 + 130 * t, y, id: 1 }]);

test('the starter as a preview: no manifest errors, installable, every icon loads; also with icon.svg alone', async ({ hlg }) => {
  const url = await served(hlg, buildStarter());
  // where Playwright is missing, the manifest lists icon.svg alone
  const plain = await served(hlg, buildStarter({ icons: false }));
  // "not installable" in the App node: no manifest — and the proof that this browser does judge
  const off = await served(hlg, buildStarter({ icons: false, edit: (read) => ({ 'index.html': read('index.html').replace(/ *<link rel="manifest".*\n/, '') }) }));
  await withInstallBrowser(BROWSER_ARGS, async (page) => {
    await page.goto(url);
    await ready(page);
    const v = await installVerdict(page);
    expect(v).toMatchObject({ url: `${url}manifest.webmanifest`, errors: [], installability: [], appId: url });
    const icons = v.manifest!.icons as Array<{ src: string; sizes: string }>;
    expect(icons.map((i) => i.sizes)).toEqual(['192x192', '512x512', '512x512']);
    for (const icon of icons) {
      const width = await page.evaluate(async (src) => (await createImageBitmap(await (await fetch(src)).blob())).width, icon.src);
      expect(`${width}x${width}`).toBe(icon.sizes);
    }
    await page.goto(plain);
    await ready(page);
    expect(await installVerdict(page)).toMatchObject({ errors: [], installability: [], manifest: { icons: [{ src: 'icon.svg' }] } });
    await page.goto(off);
    await ready(page);
    expect((await installVerdict(page)).installability).toEqual(['no-manifest']);
  });
});

test.describe('on a phone', () => {
  const { defaultBrowserType: _, ...phone } = devices['Pixel 7'];
  test.use(phone);

  /** A tall page, so there is something to scroll, and an element with a pinch of its own. */
  const tall = (page: Page) =>
    page.evaluate(() => {
      const map = Object.assign(document.createElement('div'), { id: 'map' });
      map.style.cssText = 'height:300px;touch-action:none';
      const w = window as unknown as { fingers: number };
      w.fingers = 0;
      const down = new Set<number>();
      map.addEventListener('pointerdown', (e) => {
        down.add(e.pointerId);
        w.fingers = Math.max(w.fingers, down.size);
      });
      for (const t of ['pointerup', 'pointercancel'] as const) map.addEventListener(t, (e) => down.delete(e.pointerId));
      const space = document.createElement('div');
      space.style.height = '3000px';
      document.body.append(map, space);
      map.scrollIntoView();
    });

  test('the page does not zoom by a pinch, with the viewport tag and on touch-action alone (Safari ignores the tag); it scrolls, and an app’s own pinch gets both fingers', async ({ page, hlg }) => {
    await page.goto(await served(hlg, buildStarter({ icons: false })));
    await ready(page);
    await tall(page);
    const { width, height } = page.viewportSize()!;
    await pinch(page, width / 2, height * 0.8);
    expect(await scale(page)).toBe(1);
    // the tag's part taken away after the start: what is left is what an iPhone gets
    await page.locator('meta[name=viewport]').evaluate((m: HTMLMetaElement) => (m.content = 'width=device-width, initial-scale=1'));
    await pinch(page, width / 2, height * 0.8);
    expect(await scale(page)).toBe(1);
    // the app's own pinch
    await pinch(page, width / 2, 150);
    expect(await page.evaluate(() => (window as unknown as { fingers: number }).fingers)).toBe(2);
    expect(await scale(page)).toBe(1);
    // scrolling
    const before = await page.evaluate(() => scrollY);
    await touch(page, (t) => [{ x: width / 2, y: height * 0.8 - 300 * t, id: 0 }]);
    expect(await page.evaluate(() => scrollY)).toBeGreaterThan(before + 100);
  });

  test('zoom allowed (the App node’s one switch): the same pinch zooms', async ({ page, hlg }) => {
    const files = buildStarter({ icons: false, edit: (read) => ({ 'index.html': read('index.html').replace(/content="([^"]*), maximum-scale=1, user-scalable=no/, 'content="$1') }) });
    await page.goto(await served(hlg, files));
    await ready(page);
    expect(await page.locator('meta[name=viewport]').getAttribute('content')).toBe('width=device-width, initial-scale=1, viewport-fit=cover');
    await tall(page);
    const { width, height } = page.viewportSize()!;
    await pinch(page, width / 2, height * 0.8);
    expect(await scale(page)).toBeGreaterThan(1.3);
  });

  test('a text field has 16 px, so iOS does not zoom into it', async ({ page, hlg }) => {
    await page.goto(await served(hlg, buildStarter({ icons: false })));
    await ready(page);
    const size = await page.evaluate(() => {
      const small = Object.assign(document.createElement('div'), { innerHTML: '<input class="hlg-input"><textarea></textarea>' });
      small.style.fontSize = '11px';
      document.body.append(small);
      return [...small.children].map((el) => getComputedStyle(el).fontSize);
    });
    expect(size).toEqual(['16px', '16px']);
  });

  test('a larger size the app gives its text fields stays, also with a plain element selector', async ({ page, hlg }) => {
    await page.goto(await served(hlg, buildStarter({ icons: false, edit: (read) => ({ 'src/style.css': `${read('src/style.css')}\ninput { font-size: 2rem; }\n` }) })));
    await ready(page);
    const size = await page.evaluate(() => {
      const field = document.createElement('input');
      document.body.append(field);
      return getComputedStyle(field).fontSize;
    });
    expect(size).toBe('32px');
  });
});

test('on a desktop nothing is locked: no touch-action on the page, Safari’s trackpad gestures are left alone', async ({ page, hlg }) => {
  await page.goto(await served(hlg, buildStarter({ icons: false })));
  await ready(page);
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).touchAction)).toBe('auto');
  expect(await page.evaluate(() => document.body.dispatchEvent(new Event('gesturestart', { bubbles: true, cancelable: true })))).toBe(true);
});
