import { createHash } from 'node:crypto';
import http from 'node:http';
import { Readable } from 'node:stream';
import { makeRng } from '../../shared/testHelpers';
import type { HttpError } from './respond';
import { closedWith, openWs, request, startKit, type Kit } from './serverTestKit';
import { retainedArrayBuffers, waitForStall } from '../testing/harness';
import { usageGate } from './usage';
import { PREVIEW_ROBOTS_TXT, robotsVerdict } from './site';

const GIB = 1024 ** 3;
const MB = 1024 * 1024;

describe.skipIf(process.platform === 'win32')('gateway proxy — cloud mode is Linux-only (spec §13)', () => {
  let k: Kit;
  beforeAll(async () => {
    k = await startKit({ limits: { proxy: { answerTimeoutMs: 400 }, maxWebSocketsPerSession: 3 } });
  });
  afterAll(async () => {
    await k.close();
  });
  beforeEach(() => {
    k.ws.calls.length = 0;
    k.ws.activity.length = 0;
    k.sup.seen.length = 0;
    k.sup.closed.length = 0;
    k.sup.handlers.clear();
    k.ws.usageOf.clear();
    k.ws.lowDisk = false;
    k.ws.statusOf = 'running';
    k.rateRefuse.clear();
  });

  const json = () => ({ origin: k.origin, 'content-type': 'application/json' });

  describe('HTTP', () => {
    it('forwards to /p/<slug>/… with the key, the public Host, the query and only allowlisted headers', async () => {
      const r = await request(k, { path: '/skmp/synth/api/state?x=1&y=%C3%BC', cookie: 'skmp-cookie', headers: { 'x-halugraph-terminal-token': 'tt', 'x-forwarded-for': '1.2.3.4', 'cf-connecting-ip': '1.2.3.4', authorization: 'Basic x' } });
      expect(r.status).toBe(200);
      expect(r.json()).toEqual({ ok: true, url: '/p/synth/api/state?x=1&y=%C3%BC', method: 'GET' });
      const h = k.sup.seen[0].headers;
      expect(h['x-halugraph-workspace-key']).toBe(k.ws.target!.key);
      expect(h.host).toBe('halugraph.test');
      expect(h['x-halugraph-terminal-token']).toBe('tt');
      for (const dropped of ['cookie', 'authorization', 'x-forwarded-for', 'cf-connecting-ip', 'x-halugraph-client-ip']) expect(h[dropped], dropped).toBeUndefined();
      expect(r.headers['x-content-type-options']).toBe('nosniff');
      expect(r.headers['cross-origin-resource-policy']).toBe('same-origin');
      expect(k.ws.activity).toEqual([]); // a GET is not activity
    });
    it('a mutating request is user activity (spec §13.4)', async () => {
      const r = await request(k, { method: 'POST', path: '/skmp/synth/api/save', cookie: 'skmp-cookie', headers: json(), body: '{"message":"m"}' });
      expect(r.status).toBe(200);
      expect(k.ws.activity).toEqual([1]);
    });
    it('a hostile answer is contained: Set-Cookie and Location dropped, 3xx → 502, non-JSON → 502, script asset → octet-stream', async () => {
      k.sup.handlers.set('/p/synth/api/cookie', (_q, res) => {
        res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': '__Host-halugraph=evil; Path=/', location: 'https://evil.example/', refresh: '0;url=https://evil.example' });
        res.end('{}');
      });
      k.sup.handlers.set('/p/synth/api/redirect', (_q, res) => {
        res.writeHead(307, { location: 'https://evil.example/' });
        res.end();
      });
      k.sup.handlers.set('/p/synth/api/html', (_q, res) => {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<script>alert(1)</script>');
      });
      k.sup.handlers.set('/p/synth/api/assets/abc-x.js', (_q, res) => {
        res.writeHead(200, { 'content-type': 'application/javascript' });
        res.end('alert(1)');
      });
      k.sup.handlers.set('/p/synth/api/assets/abc-x.svg', (_q, res) => {
        res.writeHead(200, { 'content-type': 'image/svg+xml' });
        res.end('<svg/>');
      });
      k.sup.handlers.set('/p/synth/api/huge', (_q, res) => {
        res.writeHead(200, { 'content-type': 'application/json', 'x-filler': 'f'.repeat(20_000) });
        res.end('{}');
      });
      const c = await request(k, { path: '/skmp/synth/api/cookie', cookie: 'skmp-cookie' });
      expect(c.status).toBe(200);
      expect(c.headers['set-cookie']).toBeUndefined();
      expect(c.headers.location).toBeUndefined();
      expect(c.headers.refresh).toBeUndefined();
      const red = await request(k, { path: '/skmp/synth/api/redirect', cookie: 'skmp-cookie' });
      expect(red.status).toBe(502);
      expect(red.headers.location).toBeUndefined();
      expect((await request(k, { path: '/skmp/synth/api/html', cookie: 'skmp-cookie' })).status).toBe(502);
      const js = await request(k, { path: '/skmp/synth/api/assets/abc-x.js', cookie: 'skmp-cookie' });
      expect(js.headers['content-type']).toBe('application/octet-stream');
      expect(js.headers['content-security-policy']).toBe("sandbox; default-src 'none'; frame-ancestors 'self'");
      const svg = await request(k, { path: '/skmp/synth/api/assets/abc-x.svg', cookie: 'skmp-cookie' });
      expect(svg.headers['content-security-policy']).toBe("sandbox; default-src 'none'; frame-ancestors 'self'");
      expect((await request(k, { path: '/skmp/synth/api/huge', cookie: 'skmp-cookie' })).status).toBe(502);
    });
    it('a workspace cannot fake "signed out": its 401 → 502, its WebSocket close 4401 / 4403 → 1011; it cannot make an answer shared-cacheable', async () => {
      k.sup.handlers.set('/p/synth/api/state', (_q, res) => {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end('{"error":"signed out","hint":"Sign in again: /skmp/synth/api/assets/x-signin.html"}');
      });
      k.sup.handlers.set('/p/synth/api/assets/abc-x.png', (_q, res) => {
        res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'public, max-age=31536000, s-maxage=31536000' });
        res.end('png');
      });
      try {
        const r = await request(k, { path: '/skmp/synth/api/state', cookie: 'skmp-cookie' });
        expect(r.status).toBe(502);
        expect(r.json()).toEqual({ error: 'the workspace sent an invalid answer' });
        const png = await request(k, { path: '/skmp/synth/api/assets/abc-x.png', cookie: 'skmp-cookie' });
        expect(png.headers['cache-control']).toBe('private, max-age=31536000');
        for (const code of [4401, 4403]) {
          const ws = await openWs(k, { path: '/skmp/synth/ws', cookie: 'skmp-cookie' });
          const c = closedWith(ws);
          await expect.poll(() => k.sup.wsSockets.filter((s) => s.readyState === 1).length).toBeGreaterThan(0);
          for (const s of k.sup.wsSockets) if (s.readyState === 1) s.close(code, 'signed out');
          expect(await c).toBe(1011);
        }
      } finally {
        k.sup.handlers.delete('/p/synth/api/state');
        k.sup.handlers.delete('/p/synth/api/assets/abc-x.png');
      }
    });
    it('a slow answer → 504 JSON, and the upstream request is aborted', async () => {
      k.sup.handlers.set('/p/synth/api/slow', () => {});
      const r = await request(k, { path: '/skmp/synth/api/slow', cookie: 'skmp-cookie' });
      expect(r.status).toBe(504);
      expect(r.json()).toEqual({ error: 'your workspace did not answer in time' });
      await expect.poll(() => k.sup.closed).toContain('/p/synth/api/slow');
    });
    it('a browser that goes away aborts the upstream request', async () => {
      k.sup.handlers.set('/p/synth/api/wait', () => {});
      const req = http.request({ host: '127.0.0.1', port: k.gw.port, path: '/skmp/synth/api/wait', headers: { host: k.host, cookie: '__Host-halugraph=skmp-cookie' } });
      req.on('error', () => {});
      req.end();
      await expect.poll(() => k.sup.seen.some((s) => s.url === '/p/synth/api/wait')).toBe(true);
      req.destroy();
      await expect.poll(() => k.sup.closed).toContain('/p/synth/api/wait');
    });
    it('Sec-Fetch-Dest script / style / worker to a proxied path → 403', async () => {
      for (const dest of ['script', 'style', 'worker', 'serviceworker']) {
        const r = await request(k, { path: '/skmp/synth/api/assets/abc-x.js', cookie: 'skmp-cookie', headers: { 'sec-fetch-dest': dest, 'sec-fetch-site': 'same-origin' } });
        expect(r.status, dest).toBe(403);
      }
      expect(k.sup.seen).toEqual([]);
    });
  });

  describe('the 507 gate and upload limits (spec §13.5, §13.6)', () => {
    const full = { usedBytes: 49.5 * GIB, quotaBytes: 50 * GIB, ratio: 0.99, level: 'full' as const, measuredAt: '2026-10-01T00:00:00.000Z' };
    it('a full volume: uploads and compiles → 507 with the hint; saves still pass', async () => {
      k.ws.usageOf.set(1, full);
      const up = await request(k, { method: 'PUT', path: '/skmp/synth/api/assets?name=a.png', cookie: 'skmp-cookie', headers: { origin: k.origin, 'content-type': 'image/png' }, body: Buffer.alloc(10) });
      expect(up.status).toBe(507);
      expect(up.json()).toEqual({ error: 'your workspace is full (49.5 of 50 GB)', hint: 'Delete old compiles (Compiles panel) or projects (dashboard), or empty the trash.', code: 'full' });
      expect((await request(k, { method: 'POST', path: '/skmp/synth/api/Compile', cookie: 'skmp-cookie', headers: json(), body: '{}' })).status).toBe(507);
      expect((await request(k, { method: 'POST', path: '/skmp/synth/api/save', cookie: 'skmp-cookie', headers: json(), body: '{}' })).status).toBe(200);
      expect(k.sup.seen.map((s) => s.url)).toEqual(['/p/synth/api/save']);
      expect(k.ws.calls).toEqual(['ensure 1 synth']);
    });
    it('the host low on disk → 507 for everyone', async () => {
      k.ws.lowDisk = true;
      const r = await request(k, { method: 'POST', path: '/skmp/synth/api/compile', cookie: 'skmp-cookie', headers: json(), body: '{}' });
      expect(r.status).toBe(507);
    });
    it('answers with the same 507 wording as the services (usage.ts usageGate): full volume, host low on disk, both', async () => {
      const bodyOf = (e: HttpError) => ({ error: e.message, hint: e.hint, code: e.code });
      k.ws.usageOf.set(1, full);
      const compile = () => request(k, { method: 'POST', path: '/skmp/synth/api/compile', cookie: 'skmp-cookie', headers: json(), body: '{}' });
      expect((await compile()).json()).toEqual(bodyOf(usageGate(full, false)!));
      k.ws.lowDisk = true;
      expect((await compile()).json()).toEqual(bodyOf(usageGate(full, true)!));
      k.ws.usageOf.clear();
      const up = await request(k, { method: 'PUT', path: '/skmp/synth/api/assets?name=a.png', cookie: 'skmp-cookie', headers: { origin: k.origin, 'content-type': 'image/png' }, body: Buffer.alloc(10) });
      expect(up.status).toBe(507);
      expect(up.json()).toEqual(bodyOf(usageGate(null, true)!));
      expect(k.sup.seen).toEqual([]);
    });
    it('an upload over max_attachment_mb → 413 on its Content-Length before a byte is forwarded; other bodies ≤ 10 MB', async () => {
      const big = await rawPut(k, '/skmp/synth/api/assets?name=a.bin', 50 * MB + 1, 'application/octet-stream');
      expect(big).toBe(413);
      const huge = await rawPut(k, '/skmp/synth/api/save', 10 * MB + 1, 'application/json', 'POST');
      expect(huge).toBe(413);
      expect(k.sup.seen).toEqual([]);
    });
    it('a body without Content-Length (chunked) → 411', async () => {
      const status = await new Promise<number>((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: k.gw.port, method: 'POST', path: '/skmp/synth/api/save', headers: { host: k.host, cookie: '__Host-halugraph=skmp-cookie', origin: k.origin, 'content-type': 'application/json', 'transfer-encoding': 'chunked' } }, (res) => {
          res.resume();
          resolve(res.statusCode!);
        });
        req.on('error', reject);
        req.write('{');
        req.end('}');
      });
      expect(status).toBe(411);
    });
    it('the raw upload keeps its own media type, and passes byte-exact', async () => {
      const body = Buffer.alloc(3 * MB + 5);
      const rng = makeRng(42); // seed 42
      for (let i = 0; i < body.length; i += 4096) body[i] = rng.int(256);
      const r = await request(k, { method: 'PUT', path: '/skmp/synth/api/assets?name=a.wav', cookie: 'skmp-cookie', headers: { origin: k.origin, 'content-type': 'audio/wav' }, body });
      expect(r.status).toBe(200);
      expect(r.json()).toEqual({ bytes: body.length, sha: createHash('sha256').update(body).digest('hex') });
      expect(k.sup.seen[0].headers['content-type']).toBe('audio/wav');
    });
  });

  describe('WebSockets', () => {
    it('a 2 MiB terminal paste arrives byte-exact; terminal input is activity; sockets are counted', async () => {
      const ws = await openWs(k, { path: '/skmp/synth/ws/terminal/t1?token=abc', cookie: 'skmp-cookie' });
      const rng = makeRng(7); // seed 7
      const chars = Array.from('abc xyz ü€😀\r\n');
      const parts: string[] = [];
      let bytes = 0;
      while (bytes < 2 * MB) {
        const c = rng.pick(chars);
        parts.push(c);
        bytes += Buffer.byteLength(c);
      }
      const paste = parts.join('');
      const back = new Promise<Buffer>((resolve) => ws.once('message', (d) => resolve(d as Buffer)));
      ws.send(paste);
      const echoed = await back;
      const want = createHash('sha256').update(paste).digest('hex');
      expect(createHash('sha256').update(k.sup.wsReceived.at(-1)!).digest('hex')).toBe(want);
      expect(createHash('sha256').update(echoed).digest('hex')).toBe(want);
      const up = k.sup.seen.find((s) => s.method === 'UPGRADE')!;
      expect(up.url).toBe('/p/synth/ws/terminal/t1?token=abc');
      expect(up.headers['x-halugraph-workspace-key']).toBe(k.ws.target!.key);
      expect(up.headers.cookie).toBeUndefined();
      expect(k.ws.activity).toContain(1);
      expect(k.ws.sockets).toContainEqual([1, 1]);
      expect(k.gw.webSocketCount(1)).toBe(1);
      const c = closedWith(ws);
      ws.close();
      await c;
      await expect.poll(() => k.gw.webSocketCount(1)).toBe(0);
      expect(k.ws.sockets).toContainEqual([1, -1]);
    });
    it('data on the UI socket (/ws) is not activity', async () => {
      const ws = await openWs(k, { path: '/skmp/synth/ws', cookie: 'skmp-cookie' });
      const back = new Promise((resolve) => ws.once('message', resolve));
      ws.send('hello');
      await back;
      expect(k.ws.activity).toEqual([]);
      ws.terminate();
    });
    it('logout → 4401; revocation → 4403; the workspace stopping → 4503', async () => {
      k.sessions.add('tmp-cookie', 1);
      const a = await openWs(k, { path: '/skmp/synth/ws', cookie: 'tmp-cookie' });
      const ca = closedWith(a);
      await k.sessions.end('pub-tmp-cookie', 'logout');
      expect(await ca).toBe(4401);

      k.sessions.add('tmp-cookie', 1);
      const b = await openWs(k, { path: '/skmp/synth/ws', cookie: 'tmp-cookie' });
      const cb = closedWith(b);
      await k.sessions.end('pub-tmp-cookie', 'revoked');
      expect(await cb).toBe(4403);

      const c = await openWs(k, { path: '/skmp/synth/ws/terminal/t2', cookie: 'skmp-cookie' });
      const cc = closedWith(c);
      k.ws.emitStatus(1, 'stopping');
      expect(await cc).toBe(4503);
      await expect.poll(() => k.sup.wsCloses.length).toBeGreaterThanOrEqual(3);
    });
    it.each([
      ['logout', 401],
      ['revoked', 403],
    ] as const)('a session ended (%s) while its upgrade waits for the workspace is refused (%s): it never opens, nothing reaches the workspace', async (reason, status) => {
      k.sessions.add('slow-cookie', 1);
      let release!: () => void;
      k.ws.gate = new Promise<void>((r) => (release = r));
      const before = k.sup.seen.filter((s) => s.method === 'UPGRADE').length;
      const calls = k.ws.calls.length;
      try {
        const opening = openWs(k, { path: '/skmp/synth/ws', cookie: 'slow-cookie' }).then(
          (ws) => {
            ws.terminate();
            return 'opened';
          },
          (e: { status?: number }) => e.status,
        );
        await expect.poll(() => k.ws.calls.slice(calls).some((c) => c === 'ensure 1 synth')).toBe(true);
        await k.sessions.end('pub-slow-cookie', reason);
        release();
        expect(await opening).toBe(status);
        expect(k.sup.seen.filter((s) => s.method === 'UPGRADE').length).toBe(before);
        expect(k.gw.webSocketCount(1)).toBe(0);
      } finally {
        k.ws.gate = null;
        release();
      }
    });
    it('the workspace closing a socket while it stops → 4503 for the browser', async () => {
      const ws = await openWs(k, { path: '/skmp/synth/ws', cookie: 'skmp-cookie' });
      const c = closedWith(ws);
      await expect.poll(() => k.sup.wsSockets.filter((s) => s.readyState === 1).length).toBeGreaterThan(0);
      k.ws.statusOf = 'stopping';
      for (const s of k.sup.wsSockets) if (s.readyState === 1) s.close(1001);
      expect(await c).toBe(4503);
    });
    it('at most N open sockets per session (429 beyond), freed when one closes', async () => {
      const open = [];
      for (let i = 0; i < 3; i++) open.push(await openWs(k, { path: '/skmp/synth/ws', cookie: 'skmp-cookie' }));
      await expect(openWs(k, { path: '/skmp/synth/ws', cookie: 'skmp-cookie' })).rejects.toMatchObject({ status: 429 });
      const c = closedWith(open[0]);
      open[0].close();
      await c;
      await expect.poll(async () => {
        const w = await openWs(k, { path: '/skmp/synth/ws', cookie: 'skmp-cookie' }).catch(() => null);
        if (w) open.push(w);
        return w !== null;
      }).toBe(true);
      for (const w of open) w.terminate();
      expect(k.rateCalls).toContainEqual(['ws', 'pub-skmp-cookie']);
    });
  });

  describe('previews (spec §13.7)', () => {
    const host = 'abcdefghijklmnop.preview.test';
    const DOC = { 'sec-fetch-site': 'none', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' };
    /** skmp's preview access cookie for synth, through the hand-off (spec §13.7 Preview access). */
    const accessCookie = async (): Promise<string> => {
      const start = await request(k, { path: '/preview/abc/', host, headers: DOC });
      const state = String(start.headers['set-cookie']).split(';')[0];
      const handoff = new URL(String(start.headers.location));
      const h = await request(k, { path: handoff.pathname + handoff.search, cookie: 'skmp-cookie', headers: DOC });
      const cb = new URL(String(h.headers.location));
      const c = await request(k, { path: cb.pathname + cb.search, host, headers: { ...DOC, cookie: state } });
      const set = c.headers['set-cookie'] as string[];
      return set.find((x) => x.startsWith('__Host-halugraph-preview='))!.split(';')[0];
    };
    it('GET with the owner\'s preview cookie is proxied to /pv/<slug>/… with the preview headers; Set-Cookie and Service-Worker-Allowed dropped', async () => {
      const cookie = await accessCookie();
      k.sup.seen.length = 0;
      k.ws.calls.length = 0;
      const r = await request(k, { path: '/preview/abc/index.html?x=1', host, headers: { ...DOC, cookie: `__Host-halugraph=skmp-cookie; ${cookie}` } });
      expect(r.status).toBe(200);
      expect(r.text).toBe('<p>preview /pv/synth/preview/abc/index.html?x=1</p>');
      expect(r.headers['set-cookie']).toBeUndefined();
      expect(r.headers['service-worker-allowed']).toBeUndefined();
      expect(r.headers['x-build']).toBe('b1');
      expect(r.headers['referrer-policy']).toBe('no-referrer');
      expect(r.headers['x-robots-tag']).toBe('noindex, nofollow');
      expect(r.headers['content-security-policy']).toBe('frame-ancestors https://halugraph.test');
      expect(r.headers['cache-control']).toBe('private, no-store');
      expect(r.headers['cross-origin-resource-policy']).toBe('same-origin');
      expect(r.headers['strict-transport-security']).toBe('max-age=31536000; includeSubDomains');
      expect(k.sup.seen[0].headers.cookie).toBeUndefined();
      expect(k.sup.seen[0].headers['x-halugraph-workspace-key']).toBe(k.ws.target!.key);
      expect(k.ws.calls).toEqual(['peek 1 synth']);
      expect(k.ws.activity).toEqual([]);
      expect(k.rateCalls).toContainEqual(['preview', 'unknown']);
    });
    it('only GET and HEAD; without the cookie a navigation → 302 to the hand-off and the rest → 401, known or unknown id; asleep → 503 and nothing is started', async () => {
      const cookie = await accessCookie();
      k.sup.seen.length = 0;
      expect((await request(k, { method: 'POST', path: '/preview/abc/', host, headers: { 'content-type': 'application/json', origin: `https://${host}`, cookie }, body: '{}' })).status).toBe(405);
      expect((await request(k, { method: 'HEAD', path: '/preview/abc/', host, headers: { cookie } })).status).toBe(200);
      expect((await request(k, { method: 'HEAD', path: '/preview/abc/', host })).status).toBe(401);
      for (const h of [host, 'zzzzzzzzzzzzzzzz.preview.test']) {
        expect((await request(k, { path: '/', host: h, headers: DOC })).status, h).toBe(302);
        expect((await request(k, { path: '/', host: h })).status, h).toBe(401);
      }
      const keep = k.ws.peek;
      k.ws.peek = null;
      try {
        const r = await request(k, { path: '/preview/abc/', host, headers: { ...DOC, cookie } });
        expect(r.status).toBe(503);
        expect(r.headers['retry-after']).toBe('60');
        expect(r.text).toContain('asleep');
        // an unauthenticated request never learns that the project sleeps
        expect((await request(k, { path: '/preview/abc/', host })).status).toBe(401);
      } finally {
        k.ws.peek = keep;
      }
      expect(k.ws.calls.filter((c) => c.startsWith('ensure'))).toEqual([]);
      expect(k.sup.seen.map((x) => x.method)).toEqual(['HEAD']);
    });
    it('no way from a preview host to the API or the control endpoints (with the cookie too)', async () => {
      const cookie = await accessCookie();
      k.sup.seen.length = 0;
      for (const p of ['/../p/synth/api/state', '/%2e%2e/%2e%2e/control/projects', '/a%2f..%2fcontrol', '/_/api/me', '/%5F/x']) {
        const r = await request(k, { path: p, host, headers: { cookie } });
        expect(r.status, p).toBe(404);
      }
      expect(k.sup.seen).toEqual([]);
    });
    it('the preview rate limit → 429', async () => {
      k.rateRefuse.add('preview');
      expect((await request(k, { path: '/preview/abc/', host })).status).toBe(429);
      // robots.txt too: the rate limit comes first
      expect((await request(k, { path: '/robots.txt', host })).status).toBe(429);
    });
    it('/robots.txt on every preview host (spec §13.14 Preview hosts): the gateway\'s Disallow: /, public, for any id, before any cookie or lookup — never the build\'s', async () => {
      const cookie = await accessCookie();
      k.sup.seen.length = 0;
      k.ws.calls.length = 0;
      const before = { ...k.users.calls, get: k.sessions.calls.get, peek: k.sessions.calls.peek };
      const check = (r: Awaited<ReturnType<typeof request>>, what: string, head = false) => {
        expect([what, r.status, r.text]).toEqual([what, 200, head ? '' : PREVIEW_ROBOTS_TXT]);
        expect(r.headers['content-type'], what).toBe('text/plain; charset=utf-8');
        expect(r.headers['content-length'], what).toBe(String(PREVIEW_ROBOTS_TXT.length));
        expect(r.headers['cache-control'], what).toBe('public, max-age=86400');
        expect(r.headers['x-robots-tag'], what).toBe('noindex, nofollow');
        expect(r.headers['x-content-type-options'], what).toBe('nosniff');
        expect(r.headers['set-cookie'], what).toBeUndefined();
        // what it means, also with Cloudflare's managed robots.txt in front (its `User-agent: *` / `Allow: /`)
        if (!head) for (const prefix of ['', 'User-agent: *\nContent-Signal: search=yes,ai-train=no\nAllow: /\n\n']) expect(robotsVerdict(prefix + r.text, '*', '/'), `${what} ${JSON.stringify(prefix)}`).toBe('disallow');
      };
      const keep = k.ws.peek;
      try {
        for (const asleep of [false, true]) {
          k.ws.peek = asleep ? null : keep;
          for (const h of [host, 'zzzzzzzzzzzzzzzz.preview.test']) {
            check(await request(k, { path: '/robots.txt', host: h }), `${h} asleep=${asleep}`);
            check(await request(k, { path: '/robots.txt?x=1', host: h, headers: DOC }), `${h} navigation`);
            check(await request(k, { method: 'HEAD', path: '/robots.txt', host: h }), `${h} HEAD`, true);
            check(await request(k, { path: '/robots.txt', host: h, headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'empty' } }), `${h} cross-site`);
          }
          // the owner's cookie changes nothing: the build's own robots.txt is never served
          check(await request(k, { path: '/robots.txt', host, headers: { ...DOC, cookie } }), `with the cookie asleep=${asleep}`);
        }
      } finally {
        k.ws.peek = keep;
      }
      expect({ ...k.users.calls, get: k.sessions.calls.get, peek: k.sessions.calls.peek }).toEqual(before);
      expect(k.sup.seen).toEqual([]);
      expect(k.ws.calls).toEqual([]);
      // the exact path only: anything else is the usual preview answer
      for (const p of ['/robots.txt/', '/ROBOTS.TXT', '/%72obots.txt', '/a/robots.txt']) {
        const r = await request(k, { path: p, host });
        expect([p, r.status]).toEqual([p, 401]);
      }
      // the method check and a service worker's update come first (a worker registered anywhere is retired)
      expect((await request(k, { method: 'POST', path: '/robots.txt', host, headers: { 'content-type': 'application/json', origin: `https://${host}` }, body: '{}' })).status).toBe(405);
      const sw = await request(k, { path: '/robots.txt', host, headers: { 'service-worker': 'script', 'sec-fetch-dest': 'serviceworker' } });
      expect([sw.status, sw.headers['content-type']]).toEqual([200, 'text/javascript; charset=utf-8']);
      // the asleep page still carries the noindex
      k.ws.peek = null;
      try {
        const asleep = await request(k, { path: '/preview/abc/', host, headers: { ...DOC, cookie } });
        expect([asleep.status, asleep.headers['x-robots-tag']]).toEqual([503, 'noindex, nofollow']);
      } finally {
        k.ws.peek = keep;
      }
    });
  });
});

/** PUT / POST with a declared Content-Length and no body sent (the gateway must answer without reading it). */
function rawPut(k: Kit, path: string, length: number, type: string, method = 'PUT'): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: k.gw.port, method, path, headers: { host: k.host, cookie: '__Host-halugraph=skmp-cookie', origin: k.origin, 'content-type': type, 'content-length': String(length) } }, (res) => {
      res.resume();
      resolve(res.statusCode!);
      req.destroy();
    });
    req.on('error', reject);
    req.flushHeaders();
  });
}

describe.skipIf(process.platform === 'win32')('streaming a 50 MB upload with bounded memory — cloud mode is Linux-only (spec §13)', () => {
  // Load-robust (AGENTS.md): no time window decides. The browser must be held back by backpressure (its stream waits
  // for 'drain' and no byte moves over several turns of the event loop) long before the end while the workspace does
  // not read, and what the process *retains* (Buffers after a full GC, not the garbage a busy stream leaves for the
  // next GC) stays small then and afterwards.
  it('the gateway never buffers the body: with a stalled workspace the browser stalls too, then all of it arrives', async () => {
    // a unix-socket listener, as in production: the browser → gateway leg buffers little in the kernel
    const k = await startKit({ unix: true });
    try {
      const SIZE = 50 * MB;
      let release!: () => void;
      const released = new Promise<void>((r) => (release = r));
      let reached = false;
      let received = 0;
      const hash = createHash('sha256');
      k.sup.handlers.set('/p/synth/api/assets', (req, res) => {
        req.pause();
        reached = true;
        void released.then(() => {
          req.on('data', (c: Buffer) => {
            received += c.length;
            hash.update(c);
          });
          req.on('end', () => {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ bytes: received }));
          });
          req.resume();
        });
      });
      const chunk = Buffer.alloc(64 * 1024);
      for (let i = 0; i < chunk.length; i++) chunk[i] = (i * 7) & 0xff;
      const want = createHash('sha256');
      let sent = 0;
      const body = new Readable({
        read() {
          if (sent >= SIZE) return this.push(null);
          sent += chunk.length;
          want.update(chunk);
          this.push(chunk);
        },
      });
      const base = await retainedArrayBuffers();
      let req!: http.ClientRequest;
      const answer = new Promise<{ status: number; text: string }>((resolve, reject) => {
        req = http.request(
          { socketPath: (k.config.listen as { path: string }).path, method: 'PUT', path: '/skmp/synth/api/assets?name=big.bin', headers: { host: k.host, cookie: '__Host-halugraph=skmp-cookie', origin: k.origin, 'content-type': 'application/octet-stream', 'content-length': String(SIZE) } },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode!, text: Buffer.concat(chunks).toString() }));
          },
        );
        req.on('error', reject);
        body.pipe(req);
      });
      // the browser side is held back by backpressure while the workspace does not read
      const stall = await waitForStall({ progress: () => sent, blocked: () => reached && req.writableNeedDrain, limit: SIZE, timeoutMs: 60_000 });
      expect(stall, `the browser could send ${stall.progress} of ${SIZE} bytes without the workspace reading`).toMatchObject({ stalled: true });
      expect(stall.progress).toBeLessThan(SIZE - 8 * MB);
      expect(received).toBe(0);
      // a gateway that buffered would hold what it took in; this one holds next to nothing
      expect((await retainedArrayBuffers()) - base).toBeLessThan(8 * MB);
      release();
      const r = await answer;
      expect(r.status).toBe(200);
      expect(JSON.parse(r.text)).toEqual({ bytes: SIZE });
      expect(hash.digest('hex')).toBe(want.digest('hex'));
      expect((await retainedArrayBuffers()) - base).toBeLessThan(8 * MB);
    } finally {
      await k.close();
    }
  }, 120_000);
});
