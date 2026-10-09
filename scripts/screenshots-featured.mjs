#!/usr/bin/env node
/**
 * *(featured, spec §13.16)* Visual QA of the Featured page on the publish domain's apex: screenshots in dark and
 * light from `e2e/featuredDemo.ts` (the real `featuredPage()` under its real headers, demo works in the frames), no
 * gateway.
 *
 *   node scripts/screenshots-featured.mjs <outDir> [--theme dark|light|both] [--size 1600x1000,900x1200,390x844]
 *                                                 [--only <regex>]
 *
 * Output: `<outDir>/<theme>-<W>x<H>/<nn>-<scene>.png` (`-full` for a whole page) and `<outDir>/index.md`. The scenes:
 * `featured-1`, `featured-5`, `featured-12` (the first screen and the whole page), `featured-text-cards` (every work a
 * text card, at 390 / 900 / 1100 / 1600 px wide whatever `--size` says), `featured-info-open` (ⓘ of place 2),
 * `featured-running-card` (place 2 started), `featured-loading` (the hero's load held: "Starting…"),
 * `featured-fill-window` (⛶ without element fullscreen: the full window), `featured-reduced-motion` (the hero's
 * poster and start control), `featured-404-in-frame` (a work taken down after the page loaded: the user host's 404
 * page in its frame).
 *
 * Every scene gets a fresh browser context. A CSP violation, a console error (but the 404 the last scene asks for) or
 * a page error fails the run (exit 1). Opens http://hlgpub.localhost:<port>/ (Chromium resolves *.localhost to
 * loopback). Requirements: `npx playwright install chromium`. Never contacts any other host.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { register } from 'tsx/esm/api';
import { chromium } from '@playwright/test';

register();
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { startFeaturedDemo } = await import(join(REPO, 'e2e', 'featuredDemo.ts'));

const USAGE = `usage: node scripts/screenshots-featured.mjs <outDir> [--theme dark|light|both] [--size 1600x1000,900x1200,390x844]
                                              [--only <regex>]`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fail(msg) {
  console.error(`screenshots-featured: ${msg}\n${USAGE}`);
  process.exit(1);
}

function parseArgs(argv) {
  const o = { outDir: null, themes: ['dark', 'light'], sizes: ['1600x1000', '900x1200', '390x844'], only: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => {
      if (i + 1 >= argv.length) fail(`${a} needs a value`);
      return argv[++i];
    };
    if (a === '--help' || a === '-h') {
      console.log(USAGE);
      process.exit(0);
    } else if (a === '--theme') {
      const t = val();
      if (!['dark', 'light', 'both'].includes(t)) fail(`--theme must be dark, light or both (got ${t})`);
      o.themes = t === 'both' ? ['dark', 'light'] : [t];
    } else if (a === '--size') {
      o.sizes = val().split(',');
      for (const s of o.sizes) if (!/^\d{3,5}x\d{3,5}$/.test(s)) fail(`--size wants WxH[,WxH…] (got ${s})`);
    } else if (a === '--only') o.only = new RegExp(val(), 'i');
    else if (a.startsWith('-')) fail(`unknown option ${a}`);
    else if (o.outDir === null) o.outDir = resolve(a);
    else fail(`one output folder only (got ${a})`);
  }
  if (!o.outDir) fail('no output folder');
  return o;
}

const item = (page, place) => page.locator(`article.item[data-place="${place}"]`);
const live = (page, place) => item(page, place).locator('iframe').waitFor().then(() => page.waitForFunction((p) => document.querySelector(`article.item[data-place="${p}"]`)?.classList.contains('live'), place));
/** Scroll a card's control into view, let a frame paint, then click (see e2e/featured-page.spec.ts `press`). */
async function press(page, place, sel) {
  const t = item(page, place).locator(sel);
  await t.scrollIntoViewIfNeeded();
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  await t.click();
}
/** Scroll through the page so its lazy posters load (a whole-page picture never scrolls), then back to the top. */
async function loadAll(page) {
  const height = await page.evaluate(() => document.documentElement.scrollHeight);
  const step = await page.evaluate(() => window.innerHeight);
  for (let y = 0; y < height; y += step) {
    await page.evaluate((top) => window.scrollTo(0, top), y);
    await sleep(60);
  }
  await page.waitForFunction(() => [...document.images].every((i) => i.complete), null, { timeout: 15_000 });
  // `complete` is not "painted": a lazy poster decodes asynchronously, and a whole-page picture taken before that shows
  // its card without it
  await page.evaluate(() => Promise.all([...document.images].map((i) => i.decode().catch(() => undefined))));
  await page.evaluate(() => window.scrollTo(0, 0));
}
const noFullscreen = () => {
  Object.defineProperty(Document.prototype, 'fullscreenEnabled', { get: () => false, configurable: true });
  Object.defineProperty(Document.prototype, 'webkitFullscreenEnabled', { get: () => false, configurable: true });
};

/** [name, query, act(page, shot, demo), options]. */
const SCENES = [
  ['featured-1', { n: 1 }, async (page, shot) => {
    await live(page, 1);
    await shot();
  }],
  ['featured-5', { n: 5 }, async (page, shot) => {
    await live(page, 1);
    await shot();
    await loadAll(page);
    await shot({ fullPage: true, suffix: 'full' });
  }],
  ['featured-12', { n: 12 }, async (page, shot) => {
    await live(page, 1);
    await shot();
    await loadAll(page);
    await shot({ fullPage: true, suffix: 'full' });
  }],
  ['featured-text-cards', { n: 14, cards: 'text' }, async (page, shot) => {
    await shot({ fullPage: true, suffix: 'full' });
  }, { reducedMotion: 'reduce', widths: [390, 900, 1100, 1600] }],
  ['featured-info-open', { n: 5 }, async (page, shot) => {
    // the hero's: an artist with a homepage, a description
    await press(page, 1, 'button.about');
    await page.locator('#i-1').waitFor();
    await shot();
  }, { reducedMotion: 'reduce' }],
  ['featured-running-card', { n: 5 }, async (page, shot) => {
    await live(page, 1);
    await press(page, 2, 'a.start');
    await live(page, 2);
    await item(page, 2).evaluate((e) => e.scrollIntoView({ block: 'center' }));
    await loadAll(page).then(() => item(page, 2).evaluate((e) => e.scrollIntoView({ block: 'center' })));
    await shot();
  }],
  ['featured-loading', { n: 3, hero: 'hold' }, async (page, shot) => {
    await page.waitForFunction(() => document.querySelector('article.hero')?.classList.contains('starting'));
    await shot();
  }, { hold: true }],
  ['featured-fill-window', { n: 5 }, async (page, shot) => {
    await press(page, 2, 'a.full');
    await page.waitForFunction(() => document.querySelector('article.item[data-place="2"]')?.classList.contains('fw'));
    await live(page, 2);
    await shot();
  }, { reducedMotion: 'reduce', init: noFullscreen }],
  ['featured-reduced-motion', { n: 5 }, async (page, shot) => {
    await sleep(2000); // longer than the hero's 1.5 s: it must not start
    await shot();
  }, { reducedMotion: 'reduce' }],
  ['featured-404-in-frame', { n: 5, kinds: { 2: 'gone' } }, async (page, shot) => {
    await press(page, 2, 'a.start');
    await live(page, 2);
    await item(page, 2).evaluate((e) => e.scrollIntoView({ block: 'center' }));
    await shot();
  }, { reducedMotion: 'reduce', statuses: [404] }],
];

async function main() {
  const o = parseArgs(process.argv.slice(2));
  const demo = await startFeaturedDemo();
  const browser = await chromium.launch({ args: ['--disable-audio-output', '--host-resolver-rules=MAP *.localhost 127.0.0.1'] });
  const problems = [];
  const files = [];
  let failed = 0;
  let holds = 0;
  try {
    for (const theme of o.themes) {
      for (const size of o.sizes) {
        let n = 0;
        for (const [name, query, act, opts = {}] of SCENES) {
          n++;
          if (o.only && !o.only.test(name)) continue;
          const [w0, height] = size.split('x').map(Number);
          // the text cards are taken at their own widths, once per theme (with the first size's height)
          if (opts.widths && size !== o.sizes[0]) continue;
          for (const width of opts.widths ?? [w0]) {
            const dir = join(o.outDir, `${theme}-${width}x${height}`);
            mkdirSync(dir, { recursive: true });
            const context = await browser.newContext({ viewport: { width, height }, colorScheme: theme, reducedMotion: opts.reducedMotion ?? 'no-preference', deviceScaleFactor: 1 });
            await context.addInitScript(() => document.addEventListener('securitypolicyviolation', (e) => console.error(`CSP violation: ${e.violatedDirective} ${e.blockedURI}`), true));
            if (opts.init) await context.addInitScript(opts.init);
            const page = await context.newPage();
            const expected = new RegExp(`^Failed to load resource: the server responded with a status of (${(opts.statuses ?? []).join('|') || 'none'}) `);
            page.on('console', (m) => {
              if (m.type() === 'error' && !expected.test(m.text())) problems.push(`${theme}-${width}x${height} ${name}: console: ${m.text()}`);
            });
            page.on('pageerror', (e) => problems.push(`${theme}-${width}x${height} ${name}: page error: ${e.message}`));
            const q = opts.hold ? { ...query, hold: `shot${holds++}` } : query;
            const shot = async (s = {}) => {
              await sleep(300); // fades and frames settle
              const file = join(dir, `${String(n).padStart(2, '0')}-${name}${s.suffix ? `-${s.suffix}` : ''}.png`);
              await page.screenshot({ path: file, fullPage: s.fullPage ?? false });
              files.push(file);
            };
            try {
              await page.goto(demo.url(q), { waitUntil: 'load' });
              await act(page, shot, demo);
              console.log(`screenshots-featured: ${theme}-${width}x${height} ${name} ✓`);
            } catch (e) {
              failed++;
              console.error(`screenshots-featured: ${theme}-${width}x${height} ${name} failed: ${String(e?.message ?? e).split('\n')[0]}`);
            } finally {
              if (q.hold) demo.release(q.hold);
              await context.close();
            }
          }
        }
      }
    }
  } finally {
    await browser.close();
    await demo.close();
  }
  writeFileSync(join(o.outDir, 'index.md'), `# halugraph Featured page screenshots\n\n${files.map((f) => `- ${relative(o.outDir, f)}`).join('\n')}\n`);
  for (const p of problems) console.error(`screenshots-featured: ${p}`);
  console.log(`screenshots-featured: ${files.length} pictures in ${o.outDir}${failed ? `, ${failed} scene(s) failed` : ''}${problems.length ? `, ${problems.length} problem(s)` : ''}`);
  process.exit(failed || problems.length ? 1 : 0);
}

main().catch((e) => {
  console.error(`screenshots-featured: ${e?.stack ?? e}`);
  process.exit(1);
});
