/**
 * Security: previews are served from their OWN origin (a second listener of the server on another port),
 * so a generated app — and every npm package it bundles — cannot call the halugraph API.
 *
 * In a real browser: the preview origin differs from the UI origin, an iframe in the UI page still loads
 * the build (relative module scripts included), and requests from a preview page to the API origin are
 * refused by the server (403) — CORS reads and writes, no-cors writes, no-cors GETs / images (Fetch
 * Metadata) and the WebSocket alike — and a preview page cannot frame the UI (clickjacking). Old links on
 * the UI origin (`<url>preview/latest/`) redirect to the preview origin; links back to the UI still work.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { expect, test, type HlgProject } from './fixtures';

const TITLE = 'Hello from the preview origin ✨';

/** The scripted fake agent builds a tiny app (index.html + a relative module script) → compile id. */
async function buildApp(hlg: HlgProject): Promise<string> {
  const { compile } = await hlg.api.post('/api/compile', {});
  const event = await hlg.client(['wait', '--timeout', '10']);
  expect(event.json).toMatchObject({ type: 'compile', compileId: compile.id });
  expect((await hlg.client(['compile', 'start', compile.id])).code).toBe(0);
  const build = join(hlg.root, event.json.paths.build);
  mkdirSync(join(build, 'assets'), { recursive: true });
  writeFileSync(
    join(build, 'index.html'),
    `<!doctype html><html><head><meta charset="utf-8"><title>built</title><script type="module" crossorigin src="./assets/app.js"></script></head><body><h1>${TITLE}</h1></body></html>`,
  );
  writeFileSync(join(build, 'assets', 'app.js'), `document.body.dataset.ready = 'yes';`);
  const done = await hlg.client(['compile', 'done', compile.id, '--summary', 'preview origin test']);
  expect(done.code, done.stderr).toBe(0);
  return compile.id;
}

/** Put an iframe on the (UI) page, like the Preview panel does, and return its frame. */
async function embed(page: Page, src: string) {
  await page.evaluate((url) => {
    const frame = document.createElement('iframe');
    frame.id = 'hlg-test-preview';
    frame.src = url;
    frame.allow = 'autoplay; microphone; camera; midi; fullscreen; clipboard-read; clipboard-write';
    frame.style.cssText = 'position:fixed;right:8px;bottom:40px;width:420px;height:280px;z-index:99999;background:#fff';
    document.body.appendChild(frame);
  }, src);
  const locator = page.frameLocator('#hlg-test-preview');
  await expect(locator.locator('h1')).toHaveText(TITLE);
  const frame = page.frames().find((f) => f.url().startsWith(src));
  expect(frame, 'the preview frame').toBeTruthy();
  return { locator, frame: frame! };
}

test('previews have their own origin, and an iframe in the UI still loads the build', async ({ page, hlg }) => {
  const project = await hlg.api.get('/api/project');
  expect(project.previewBaseUrl).toBe(hlg.previewBaseUrl);
  const uiOrigin = new URL(hlg.url).origin;
  const previewOrigin = new URL(hlg.previewBaseUrl).origin;
  expect(previewOrigin).not.toBe(uiOrigin);
  expect(new URL(hlg.previewBaseUrl).hostname).toBe(new URL(hlg.url).hostname); // same host, other port

  const id = await buildApp(hlg);
  await page.goto(hlg.url);
  await expect(page.locator('[data-tour="menubar"]')).toBeVisible();

  const { locator, frame } = await embed(page, `${hlg.previewBaseUrl}latest/`);
  await expect(locator.locator('body')).toHaveAttribute('data-ready', 'yes'); // ./assets/app.js (module, crossorigin) ran
  expect(await frame.evaluate(() => location.origin)).toBe(previewOrigin);
  expect(await page.evaluate(() => location.origin)).toBe(uiOrigin);

  // the record's previewUrl is a path: resolved against previewBaseUrl it is the build's own URL
  const compiles = await hlg.api.get('/api/compiles');
  const record = compiles.compiles.find((c: { id: string }) => c.id === id);
  const own = new URL(record.previewUrl, hlg.previewBaseUrl).href;
  expect(own).toBe(`${hlg.previewBaseUrl}${id}/`);
  const direct = await page.context().newPage();
  await direct.goto(own);
  await expect(direct.locator('h1')).toHaveText(TITLE);
  await expect(direct.locator('body')).toHaveAttribute('data-ready', 'yes');
});

test('a page on the preview origin cannot use the API: reads, writes and the WebSocket are refused', async ({ page, hlg }) => {
  await buildApp(hlg);
  await page.goto(hlg.url);
  await expect(page.locator('[data-tour="menubar"]')).toBeVisible();
  const { frame } = await embed(page, `${hlg.previewBaseUrl}latest/`);

  // What the SERVER answered to the preview's requests (they carry ?from=preview). Chromium drops
  // responses it blocks (CORS, Cross-Origin-Resource-Policy) before Playwright sees them, so read the
  // status lines off the DevTools protocol.
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Network.enable');
  const sent = new Map<string, string>();
  const statuses = new Map<string, number>();
  cdp.on('Network.requestWillBeSent', (e) => sent.set(e.requestId, `${e.request.method} ${new URL(e.request.url).pathname}`));
  cdp.on('Network.responseReceivedExtraInfo', (e) => statuses.set(e.requestId, e.statusCode));
  const fromPreview = new Set<string>();
  cdp.on('Network.requestWillBeSent', (e) => {
    if (e.request.url.includes('from=preview')) fromPreview.add(e.requestId);
  });

  const results = await frame.evaluate(async (api) => {
    const out: Record<string, string> = {};
    const q = '?from=preview';
    try {
      const r = await fetch(`${api}api/project${q}`);
      out.read = `read ${r.status}: ${await r.text()}`;
    } catch {
      out.read = 'blocked';
    }
    try {
      const r = await fetch(`${api}api/agent/notify${q}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: 'pwned (cors)' }) });
      out.write = `sent ${r.status}`;
    } catch {
      out.write = 'blocked';
    }
    try {
      const r = await fetch(`${api}api/agent/notify${q}`, { method: 'POST', mode: 'no-cors', headers: { 'content-type': 'text/plain' }, body: JSON.stringify({ message: 'pwned (no-cors)' }) });
      out.noCors = r.type;
    } catch {
      out.noCors = 'blocked';
    }
    try {
      const r = await fetch(`${api}api/shutdown${q}`, { method: 'POST', mode: 'no-cors', body: '{}' });
      out.shutdown = r.type;
    } catch {
      out.shutdown = 'blocked';
    }
    // no-cors GETs carry no Origin header: the server recognizes them by Fetch Metadata
    try {
      const r = await fetch(`${api}api/state${q}`, { mode: 'no-cors' });
      out.noCorsGet = r.type;
    } catch {
      out.noCorsGet = 'blocked';
    }
    out.img = await new Promise<string>((resolve) => {
      const img = new Image();
      img.onload = () => resolve('loaded');
      img.onerror = () => resolve('error');
      img.src = `${api}api/history${q}`;
    });
    out.ws = await new Promise<string>((resolve) => {
      const ws = new WebSocket(`${api.replace(/^http/, 'ws')}ws`);
      ws.onopen = () => resolve('open');
      ws.onerror = () => resolve('error');
      ws.onclose = () => resolve('closed');
      setTimeout(() => resolve('timeout'), 5000);
    });
    return out;
  }, hlg.url);

  expect(results.read).toBe('blocked');
  expect(results.write).toBe('blocked');
  // no-cors answers carry Cross-Origin-Resource-Policy: same-origin → the browser drops them (network error)
  expect(results.noCors).toBe('blocked');
  expect(results.shutdown).toBe('blocked');
  expect(results.noCorsGet).toBe('blocked');
  expect(results.img).toBe('error');
  expect(results.ws).not.toBe('open');

  // the server itself refused every one of them (not just the browser hiding the answer): the CORS read
  // by its Origin, the CORS write already at its preflight (the POST is never sent), no-cors writes by
  // Origin, no-cors GETs and images (no Origin header) by Fetch Metadata — none reached an API route
  const fromPreviewAnswered = () => [...fromPreview].filter((rid) => statuses.has(rid)).map((rid) => `${sent.get(rid)} ${statuses.get(rid)}`).sort();
  await expect
    .poll(fromPreviewAnswered)
    .toEqual(['GET /api/history 403', 'GET /api/project 403', 'GET /api/state 403', 'OPTIONS /api/agent/notify 403', 'POST /api/agent/notify 403', 'POST /api/shutdown 403']);
  const previewOrigin = new URL(hlg.previewBaseUrl).origin;
  const replay = await fetch(`${hlg.url}api/project`, { headers: { origin: previewOrigin } });
  expect(replay.status).toBe(403);
  expect(replay.headers.get('access-control-allow-origin')).toBeNull();
  // nothing happened: no notification, the server still runs
  const state = await hlg.api.get('/api/state');
  expect(state.notifications.map((n: { message: string }) => n.message)).not.toEqual(expect.arrayContaining([expect.stringContaining('pwned')]));
  expect((await hlg.api.get('/api/project')).root).toBe(hlg.root);
  // the UI page itself (its own origin) still talks to the API
  expect(await page.evaluate(async () => (await fetch('api/project')).status)).toBe(200);
});

test('old links on the UI origin redirect to the preview origin; the preview origin has no API, only builds', async ({ page, hlg }) => {
  const id = await buildApp(hlg);
  const previewOrigin = new URL(hlg.previewBaseUrl).origin;

  await page.goto(`${hlg.url}preview/latest/`);
  expect(new URL(page.url()).origin).toBe(previewOrigin);
  await expect(page.locator('h1')).toHaveText(TITLE);

  const api = await page.goto(`${previewOrigin}/api/project`);
  expect(api?.status()).toBe(404);
  expect(await page.content()).not.toContain(hlg.root);

  await page.goto(`${previewOrigin}/`);
  await expect(page.getByRole('link', { name: id })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Latest build' })).toBeVisible();
  await page.getByRole('link', { name: id }).click();
  await expect(page.locator('h1')).toHaveText(TITLE);
  expect(new URL(page.url()).pathname).toBe(`/preview/${id}/`);

  // a missing page links back; "Open halugraph" is a navigation (allowed across origins) → a working UI
  await page.goto(`${hlg.previewBaseUrl}${id}/no/such/page`);
  await expect(page.getByRole('heading', { name: 'Not part of this build' })).toBeVisible();
  await page.getByRole('link', { name: 'All builds' }).click();
  await page.getByRole('link', { name: 'Open halugraph' }).click();
  expect(new URL(page.url()).origin).toBe(new URL(hlg.url).origin);
  await expect(page.locator('[data-tour="menubar"]')).toBeVisible();
  await expect(page.getByText(hlg.name).first()).toBeVisible(); // the UI loaded its project over the API
});

test('a preview page cannot frame the halugraph UI (clickjacking); the UI can frame previews', async ({ page, hlg }) => {
  await buildApp(hlg);
  await page.goto(`${hlg.previewBaseUrl}latest/`);
  await expect(page.locator('h1')).toHaveText(TITLE);
  await page.evaluate((ui) => {
    const frame = document.createElement('iframe');
    frame.id = 'ui';
    frame.src = ui;
    document.body.appendChild(frame);
  }, hlg.url);
  // the browser refuses to render the framed UI (frame-ancestors 'self'): the frame shows an error page
  await expect.poll(() => page.frames().find((f) => f !== page.mainFrame())?.url() ?? '').toMatch(/^chrome-error:/);
  const inner = page.frames().find((f) => f !== page.mainFrame())!;
  expect(await inner.locator('[data-tour="menubar"]').count()).toBe(0);

  // the UI itself still embeds previews (the other direction)
  await page.goto(hlg.url);
  await expect(page.locator('[data-tour="menubar"]')).toBeVisible();
  await embed(page, `${hlg.previewBaseUrl}latest/`);
});
