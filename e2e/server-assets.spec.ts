/**
 * Security and serving of node attachments (spec §12 "Server & API", §5.3) in a real browser:
 *
 *  - the UI origin uploads raw bytes with `PUT /api/assets` (the one non-JSON mutation) and reads them back
 *    as images / audio (Range requests: seeking works);
 *  - a page on the preview origin, and a page of a foreign site, cannot upload: the server refuses the
 *    CORS preflight (403) and never answers with CORS, and no-cors tricks are refused by Origin / Fetch
 *    Metadata — nothing lands in `assets/`;
 *  - a CORS-safelisted content type (text/plain) is refused with 415 even from the UI origin;
 *  - an SVG / HTML attachment carrying a script is served with `Content-Security-Policy: sandbox`: framed
 *    by the UI, or opened directly, its script never runs on the UI origin (as an <img> it still shows).
 */
import http from 'node:http';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { CDPSession, Page } from '@playwright/test';
import { expect, test, type HlgProject } from './fixtures';

function assetFiles(hlg: HlgProject): string[] {
  try {
    return readdirSync(join(hlg.root, 'assets')).filter((f) => /^[0-9a-f]{16}-/.test(f));
  } catch {
    return [];
  }
}

/** Status lines the SERVER sent (Chromium drops CORS-blocked responses before Playwright sees them). */
async function watchStatuses(page: Page, marker: string): Promise<{ cdp: CDPSession; answered: () => string[] }> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Network.enable');
  const sent = new Map<string, string>();
  const statuses = new Map<string, number>();
  cdp.on('Network.requestWillBeSent', (e) => {
    if (e.request.url.includes(marker)) sent.set(e.requestId, `${e.request.method} ${new URL(e.request.url).pathname}`);
  });
  cdp.on('Network.responseReceivedExtraInfo', (e) => statuses.set(e.requestId, e.statusCode));
  return { cdp, answered: () => [...sent].filter(([id]) => statuses.has(id)).map(([id, what]) => `${what} ${statuses.get(id)}`).sort() };
}

/** A 16-bit mono PCM WAV of `seconds` of silence. */
function wav(seconds: number, rate = 8000): Buffer {
  const data = Math.round(seconds * rate) * 2;
  const b = Buffer.alloc(44 + data);
  b.write('RIFF', 0, 'latin1');
  b.writeUInt32LE(36 + data, 4);
  b.write('WAVEfmt ', 8, 'latin1');
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24);
  b.writeUInt32LE(rate * 2, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write('data', 36, 'latin1');
  b.writeUInt32LE(data, 40);
  return b;
}

/** A tiny page of a FOREIGN site (another host name → cross-site to the halugraph origin). */
async function foreignSite(): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((_req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end('<!doctype html><title>foreign</title><h1>another site</h1>');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://localhost:${port}/`,
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}

test('the UI origin uploads raw bytes and reads them back: <img> shows, <audio> knows its duration and seeks (Range)', async ({ page, hlg }) => {
  await page.goto(hlg.url);
  await expect(page.locator('[data-tour="menubar"]')).toBeVisible();
  const before = assetFiles(hlg);
  const sound = [...wav(2)];
  const result = await page.evaluate(async (bytes) => {
    // a 3×2 PNG drawn on a canvas
    const canvas = document.createElement('canvas');
    canvas.width = 3;
    canvas.height = 2;
    canvas.getContext('2d')!.fillRect(0, 0, 3, 2);
    const png = await new Promise<Blob>((r) => canvas.toBlob((b) => r(b!), 'image/png'));
    const put = async (name: string, body: Blob) => {
      const r = await fetch(`api/assets?name=${encodeURIComponent(name)}`, { method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body });
      return { status: r.status, json: await r.json() };
    };
    const image = await put('drawn ✨.png', png);
    const audio = await put('silence.wav', new Blob([new Uint8Array(bytes)], { type: 'audio/wav' }));
    const img = new Image();
    img.src = `api/${image.json.file.split('/').map(encodeURIComponent).join('/')}`;
    await img.decode();
    const el = document.createElement('audio');
    el.preload = 'metadata';
    el.src = `api/${audio.json.file}`;
    await new Promise((r, j) => {
      el.onloadedmetadata = r;
      el.onerror = () => j(new Error('audio error'));
    });
    el.currentTime = 1.5;
    await new Promise((r) => (el.onseeked = r));
    return { image, audio, size: [img.naturalWidth, img.naturalHeight], duration: el.duration, seekedTo: el.currentTime };
  }, sound);
  expect(result.image.status).toBe(200);
  expect(result.image.json).toMatchObject({ mime: 'image/png', width: 3, height: 2, existed: false });
  expect(result.image.json.file).toMatch(/^assets\/[0-9a-f]{16}-drawn\.png$/);
  expect(result.audio.json).toMatchObject({ mime: 'audio/wav', duration: 2 });
  expect(result.size).toEqual([3, 2]);
  expect(result.duration).toBeCloseTo(2, 1);
  expect(result.seekedTo).toBeCloseTo(1.5, 1);
  expect(assetFiles(hlg).length).toBe(before.length + 2);
});

test('a CORS-safelisted content type is refused (415) even from the UI origin', async ({ page, hlg }) => {
  await page.goto(hlg.url);
  await expect(page.locator('[data-tour="menubar"]')).toBeVisible();
  const before = assetFiles(hlg);
  const statuses = await page.evaluate(async () => {
    const out: Record<string, number> = {};
    for (const type of ['text/plain', 'application/x-www-form-urlencoded']) {
      const r = await fetch('api/assets?name=x.txt', { method: 'PUT', headers: { 'content-type': type }, body: 'hello' });
      out[type] = r.status;
    }
    const form = new FormData();
    form.append('file', new Blob(['hello']), 'x.txt');
    out.multipart = (await fetch('api/assets?name=x.txt', { method: 'PUT', body: form })).status;
    return out;
  });
  expect(statuses).toEqual({ 'text/plain': 415, 'application/x-www-form-urlencoded': 415, multipart: 415 });
  expect(assetFiles(hlg)).toEqual(before);
});

test('a page on the preview origin cannot upload, list or read attachments', async ({ page, hlg }) => {
  const before = assetFiles(hlg);
  const up = await hlg.api.get('/api/assets');
  const known = up.assets[0]?.file as string | undefined;
  const previewOrigin = new URL(hlg.previewBaseUrl).origin;
  await page.goto(`${previewOrigin}/`); // the preview origin's build index: a page of that origin
  const { answered } = await watchStatuses(page, 'from=preview');
  const results = await page.evaluate(
    async ({ api, file }) => {
      const out: Record<string, string> = {};
      const q = 'from=preview';
      try {
        const r = await fetch(`${api}api/assets?name=evil.svg&${q}`, { method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: '<svg/>' });
        out.cors = `sent ${r.status}`;
      } catch {
        out.cors = 'blocked';
      }
      try {
        // no-cors cannot PUT; a no-cors POST with a safelisted type is the closest a page can get
        const r = await fetch(`${api}api/assets?name=evil.svg&${q}`, { method: 'POST', mode: 'no-cors', headers: { 'content-type': 'text/plain' }, body: '<svg/>' });
        out.noCors = r.type;
      } catch {
        out.noCors = 'blocked';
      }
      try {
        const r = await fetch(`${api}api/assets?${q}`);
        out.list = `read ${r.status}`;
      } catch {
        out.list = 'blocked';
      }
      if (file) {
        out.img = await new Promise<string>((resolve) => {
          const img = new Image();
          img.onload = () => resolve('loaded');
          img.onerror = () => resolve('error');
          img.src = `${api}api/${file}?${q}`;
        });
      }
      return out;
    },
    { api: hlg.url, file: known },
  );
  expect(results.cors).toBe('blocked');
  expect(results.noCors).toBe('blocked');
  expect(results.list).toBe('blocked');
  if (known) expect(results.img).toBe('error');
  const expected = ['GET /api/assets 403', 'OPTIONS /api/assets 403', 'POST /api/assets 403'];
  if (known) expected.push(`GET /api/${known} 403`);
  await expect.poll(answered).toEqual(expected.sort());
  expect(assetFiles(hlg)).toEqual(before);
});

test('a page of a foreign site cannot upload (preflight refused, no CORS headers)', async ({ page, hlg }) => {
  const site = await foreignSite();
  try {
    const before = assetFiles(hlg);
    await page.goto(site.url);
    await expect(page.locator('h1')).toHaveText('another site');
    const { answered } = await watchStatuses(page, 'from=foreign');
    const out = await page.evaluate(async (api) => {
      try {
        const r = await fetch(`${api}api/assets?name=x.png&from=foreign`, { method: 'PUT', headers: { 'content-type': 'image/png' }, body: new Uint8Array([137, 80, 78, 71]) });
        return `sent ${r.status}`;
      } catch {
        return 'blocked';
      }
    }, hlg.url);
    expect(out).toBe('blocked');
    await expect.poll(answered).toEqual(['OPTIONS /api/assets 403']);
    expect(assetFiles(hlg)).toEqual(before);
    // and the server itself answers such a request without any CORS header
    const replay = await fetch(`${hlg.url}api/assets?name=x.png`, { method: 'PUT', headers: { origin: new URL(site.url).origin, 'content-type': 'image/png' }, body: new Uint8Array([1]) });
    expect(replay.status).toBe(403);
    expect(replay.headers.get('access-control-allow-origin')).toBeNull();
  } finally {
    await site.close();
  }
});

test('an SVG or HTML attachment with a script is sandboxed: framed by the UI or opened directly, the script never runs', async ({ page, hlg }) => {
  await page.goto(hlg.url);
  await expect(page.locator('[data-tour="menubar"]')).toBeVisible();
  // the script would mark the UI window, change its title, call the API and raise a dialog
  const payload = `
    try { window.top.__pwned = (window.top.__pwned || 0) + 1; } catch (e) {}
    try { window.top.document.title = 'pwned'; } catch (e) {}
    try { fetch('/api/agent/notify', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: 'pwned by an attachment' }) }); } catch (e) {}
    try { document.title = 'ran'; } catch (e) {}
    try { alert('pwned'); } catch (e) {}`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="30"><rect width="40" height="30" fill="red"/><script>${payload}</script></svg>`;
  const html = `<!doctype html><title>attachment</title><h1>html attachment</h1><script>${payload}</script>`;
  let dialogs = 0;
  page.on('dialog', (d) => {
    dialogs++;
    void d.dismiss();
  });
  const uploaded = await page.evaluate(
    async ({ svg, html }) => {
      const put = async (name: string, body: string, type: string) => (await (await fetch(`api/assets?name=${name}`, { method: 'PUT', headers: { 'content-type': type }, body })).json()).file as string;
      return { svg: await put('evil.svg', svg, 'image/svg+xml'), html: await put('evil.html', html, 'application/octet-stream') };
    },
    { svg, html },
  );
  for (const file of [uploaded.svg, uploaded.html]) {
    const res = await page.request.get(`${hlg.url}api/${file}`);
    expect(res.headers()['content-security-policy'], file).toBe("sandbox; frame-ancestors 'self'");
    expect(res.headers()['x-content-type-options'], file).toBe('nosniff');
  }
  // framed by the UI page (same origin — the sandbox makes it an opaque origin without scripts)
  await page.evaluate((files) => {
    for (const [i, f] of files.entries()) {
      const frame = document.createElement('iframe');
      frame.id = `att-${i}`;
      frame.src = `api/${f}`;
      document.body.appendChild(frame);
    }
  }, [uploaded.svg, uploaded.html]);
  await expect(page.frameLocator('#att-1').locator('h1')).toHaveText('html attachment');
  await expect.poll(() => page.frames().length).toBeGreaterThanOrEqual(3);
  // as an image, the SVG still renders (scripts never run in <img>)
  const size = await page.evaluate(async (f) => {
    const img = new Image();
    img.src = `api/${f}`;
    await img.decode();
    return [img.naturalWidth, img.naturalHeight];
  }, uploaded.svg);
  expect(size).toEqual([40, 30]);
  // opened directly in a tab
  const direct = await page.context().newPage();
  let directDialogs = 0;
  direct.on('dialog', (d) => {
    directDialogs++;
    void d.dismiss();
  });
  for (const f of [uploaded.svg, uploaded.html]) {
    await direct.goto(`${hlg.url}api/${f}`);
    expect(await direct.title(), f).not.toBe('ran');
  }
  await direct.close();
  // give any script a chance to have run, then check nothing happened anywhere
  await page.waitForLoadState('networkidle');
  expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBeUndefined();
  expect(await page.title()).not.toBe('pwned');
  expect(dialogs + directDialogs).toBe(0);
  const state = await hlg.api.get('/api/state');
  expect(state.notifications.map((n: { message: string }) => n.message)).not.toContain('pwned by an attachment');
});

test('XHTML / XML, a declared text/html type and a PNG-headed HTML polyglot never run script (framed or opened directly)', async ({ page, hlg }) => {
  // review M3: the sandbox rule must hold for every type a browser could execute, not just .svg / .html
  await page.goto(hlg.url);
  await expect(page.locator('[data-tour="menubar"]')).toBeVisible();
  const payload = `try { window.top.__pwned = (window.top.__pwned || 0) + 1; } catch (e) {} try { document.title = 'ran'; } catch (e) {} try { fetch('/api/agent/notify', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"message":"pwned by an attachment"}' }); } catch (e) {}`;
  const xhtml = `<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>x</title></head><body><p>xhtml</p><script>${payload}</script></body></html>`;
  const xml = `<?xml version="1.0"?><root><x:script xmlns:x="http://www.w3.org/1999/xhtml">${payload}</x:script></root>`;
  const junkHtml = `\u0001\u0002 not quite binary <script>${payload}</script>`;
  const polyglot = `\u0089PNG\r\n\u001a\n<html><script>${payload}</script></html>`;
  let dialogs = 0;
  page.on('dialog', (d) => {
    dialogs++;
    void d.dismiss();
  });
  const files = await page.evaluate(
    async (items) => {
      const out: { file: string; mime: string }[] = [];
      for (const [name, body, type] of items) {
        const r = await fetch(`api/assets?name=${encodeURIComponent(name)}`, { method: 'PUT', headers: { 'content-type': type }, body });
        out.push(await r.json());
      }
      return out;
    },
    [
      ['page.xhtml', xhtml, 'application/xhtml+xml'],
      ['data.xml', xml, 'application/xml'],
      ['declared.bin', junkHtml, 'text/html'],
      ['poly.png', polyglot, 'image/png'],
    ] as [string, string, string][],
  );
  for (const f of files) {
    const res = await page.request.get(`${hlg.url}api/${f.file}`);
    const type = res.headers()['content-type'];
    expect(res.headers()['x-content-type-options'], f.file).toBe('nosniff');
    // anything a browser could run as a document is sandboxed
    if (!/^(image\/(png|jpeg|gif|webp)|audio\/|video\/)/.test(type)) expect(res.headers()['content-security-policy'], `${f.file} (${type})`).toBe("sandbox; frame-ancestors 'self'");
  }
  await page.evaluate((list) => {
    for (const [i, f] of list.entries()) {
      const frame = document.createElement('iframe');
      frame.id = `att-x-${i}`;
      frame.src = `api/${f.file}`;
      document.body.appendChild(frame);
    }
  }, files);
  await expect.poll(() => page.frames().length).toBeGreaterThanOrEqual(files.length + 1);
  const direct = await page.context().newPage();
  direct.on('dialog', (d) => {
    dialogs++;
    void d.dismiss();
  });
  for (const f of files) {
    await direct.goto(`${hlg.url}api/${f.file}`);
    expect(await direct.evaluate(() => document.title), f.file).not.toBe('ran');
  }
  await direct.close();
  await page.waitForLoadState('networkidle');
  expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBeUndefined();
  expect(dialogs).toBe(0);
  const state = await hlg.api.get('/api/state');
  expect(state.notifications.map((n: { message: string }) => n.message)).not.toContain('pwned by an attachment');
});

test("the browser's own recordings are sniffed right: MediaRecorder WebM/Opus → audio/webm, canvas video → video/webm, canvas stills", async ({ page, hlg }) => {
  await page.goto(hlg.url);
  await expect(page.locator('[data-tour="menubar"]')).toBeVisible();
  const results = await page.evaluate(async () => {
    const record = async (stream: MediaStream, mimeType: string, ms: number) => {
      const r = new MediaRecorder(stream, { mimeType });
      const parts: Blob[] = [];
      r.ondataavailable = (e) => parts.push(e.data);
      r.start();
      await new Promise((x) => setTimeout(x, ms));
      await new Promise((x) => {
        r.onstop = x;
        r.stop();
      });
      return new Blob(parts, { type: mimeType });
    };
    const put = async (name: string, blob: Blob) => (await fetch(`api/assets?name=${name}`, { method: 'PUT', headers: { 'content-type': blob.type.split(';')[0] || 'application/octet-stream' }, body: blob })).json();
    const ctx = new AudioContext();
    const osc = ctx.createOscillator();
    const dest = ctx.createMediaStreamDestination();
    osc.connect(dest);
    osc.start();
    const audio = await record(dest.stream, 'audio/webm;codecs=opus', 800);
    const canvas = document.createElement('canvas');
    canvas.width = 64;
    canvas.height = 48;
    const g = canvas.getContext('2d')!;
    let hue = 0;
    const timer = setInterval(() => {
      g.fillStyle = `hsl(${(hue += 20)},60%,50%)`;
      g.fillRect(0, 0, 64, 48);
    }, 30);
    const video = await record(canvas.captureStream(30), 'video/webm;codecs=vp8', 800);
    clearInterval(timer);
    const still = (type: string) => new Promise<Blob>((r) => canvas.toBlob((b) => r(b!), type));
    return {
      audio: await put('recording.webm', audio),
      video: await put('clip.webm', video),
      png: await put('still.png', await still('image/png')),
      jpeg: await put('still.jpg', await still('image/jpeg')),
      webp: await put('still.webp', await still('image/webp')),
    };
  });
  expect(results.audio.mime).toBe('audio/webm');
  expect(results.video).toMatchObject({ mime: 'video/webm', width: 64, height: 48 });
  for (const [k, mime] of [['png', 'image/png'], ['jpeg', 'image/jpeg'], ['webp', 'image/webp']] as const) expect(results[k], k).toMatchObject({ mime, width: 64, height: 48 });
});
