import { createHash } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import net from 'node:net';
import { sendError } from './respond';
import { forwardRequestHeaders, proxiedResponse } from './policy';
import { bodyLimitProblem, proxyHttp, UpstreamPool, type ProxyLimits, type ProxyOutcome } from './proxy';

const PUBLIC = 'https://halugraph.com';

interface Upstream {
  server: http.Server;
  port: number;
  seen: { url: string; headers: http.IncomingHttpHeaders }[];
  closed: string[];
  open: number;
  maxOpen: number;
}

async function listen(server: http.Server | net.Server): Promise<number> {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return (server.address() as AddressInfo).port;
}

/** A hostile workspace. */
async function startUpstream(): Promise<Upstream> {
  const u: Upstream = { server: null as unknown as http.Server, port: 0, seen: [], closed: [], open: 0, maxOpen: 0 };
  u.server = http.createServer((req, res) => {
    u.seen.push({ url: req.url!, headers: req.headers });
    u.open++;
    u.maxOpen = Math.max(u.maxOpen, u.open);
    res.on('close', () => {
      u.open--;
      if (!res.writableFinished) u.closed.push(req.url!);
    });
    const json = (status: number, body: unknown, extra: Record<string, string | string[]> = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...extra });
      res.end(JSON.stringify(body));
    };
    switch (req.url!.split('?')[0]) {
      case '/p/s/api/json':
        return json(200, { ok: true, q: req.url });
      case '/p/s/api/cookie':
        return json(200, { ok: 1 }, { 'set-cookie': ['__Host-halugraph=evil; Path=/'], location: 'https://evil.example/', 'access-control-allow-origin': '*', 'clear-site-data': '"*"' });
      case '/p/s/api/redirect':
        res.writeHead(302, { location: 'https://evil.example/' });
        return res.end();
      case '/p/s/api/html':
        res.writeHead(200, { 'content-type': 'text/html' });
        return res.end('<script>alert(1)</script>');
      case '/p/s/api/assets/x.js':
        res.writeHead(200, { 'content-type': 'text/javascript', 'content-security-policy': 'default-src *' });
        return res.end('alert(1)');
      case '/p/s/api/huge-header':
        res.writeHead(200, { 'content-type': 'application/json', 'x-big': 'a'.repeat(20_000) });
        return res.end('{}');
      case '/p/s/api/mid-header':
        res.writeHead(200, { 'content-type': 'application/json', 'x-mid': 'm'.repeat(8_000) });
        return res.end('{}');
      case '/p/s/api/slow':
        return; // never answers
      case '/p/s/api/stream': {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.write('[');
        let i = 0;
        const t = setInterval(() => {
          res.write(i++ === 0 ? '1' : ',1');
          if (i === 5) {
            clearInterval(t);
            res.end(']');
          }
        }, 20);
        res.on('close', () => clearInterval(t));
        return;
      }
      case '/p/s/api/upload': {
        const h = createHash('sha256');
        let n = 0;
        req.on('data', (c: Buffer) => {
          n += c.length;
          h.update(c);
        });
        req.on('end', () => json(200, { bytes: n, sha: h.digest('hex') }));
        return;
      }
      case '/p/s/api/echo-headers':
        return json(200, req.headers);
      default:
        return json(404, { error: 'nope' });
    }
  });
  u.port = await listen(u.server);
  return u;
}

interface Front {
  url: string;
  server: http.Server;
  pool: UpstreamPool;
  outcomes: ProxyOutcome[];
}

async function startFront(upstreamPort: number, limits: Partial<ProxyLimits> = {}, poolOpts: { maxSockets?: number } = {}): Promise<Front> {
  const pool = new UpstreamPool(poolOpts);
  const outcomes: ProxyOutcome[] = [];
  const server = http.createServer((req, res) => {
    const kind = req.url!.startsWith('/api/assets/') ? 'asset' : 'api';
    void proxyHttp({
      req,
      res,
      host: '127.0.0.1',
      port: upstreamPort,
      path: `/p/s${req.url}`,
      headers: { ...forwardRequestHeaders(req.headers, { upgrade: false }), host: 'halugraph.com', 'x-halugraph-workspace-key': 'K' },
      agent: pool.agentFor(1),
      limits,
      judge: (up) => proxiedResponse({ status: up.statusCode!, headers: up.headers, kind, method: req.method!, publicUrl: PUBLIC }),
      fail: (status, error) => sendError(res, status, error),
    }).then((o) => outcomes.push(o));
  });
  const port = await listen(server);
  return { url: `http://127.0.0.1:${port}`, server, pool, outcomes };
}

async function close(server: http.Server | net.Server): Promise<void> {
  (server as http.Server).closeAllConnections?.();
  await new Promise((r) => server.close(r));
}

describe.skipIf(process.platform === 'win32')('proxyHttp — cloud mode is Linux-only (spec §13)', () => {
  let up: Upstream;
  let front: Front;
  beforeEach(async () => {
    up = await startUpstream();
    front = await startFront(up.port, { answerTimeoutMs: 400, headersTimeoutMs: 400 });
  });
  afterEach(async () => {
    front.pool.close();
    await close(front.server);
    await close(up.server);
  });

  it('forwards a JSON answer with the query, the workspace key, the public Host and only allowlisted headers', async () => {
    const r = await fetch(`${front.url}/api/json?a=1&b=%20`, { headers: { cookie: 'x=y', authorization: 'Bearer z', 'x-halugraph-terminal-token': 'tok' } });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true, q: '/p/s/api/json?a=1&b=%20' });
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(r.headers.get('x-content-type-options')).toBe('nosniff');
    const seen = up.seen[0].headers;
    expect(seen.host).toBe('halugraph.com');
    expect(seen['x-halugraph-workspace-key']).toBe('K');
    expect(seen['x-halugraph-terminal-token']).toBe('tok');
    expect(seen.cookie).toBeUndefined();
    expect(seen.authorization).toBeUndefined();
  });

  it('drops Set-Cookie, Location, Clear-Site-Data and CORS headers of a hostile answer', async () => {
    const r = await fetch(`${front.url}/api/cookie`);
    expect(r.status).toBe(200);
    expect(r.headers.get('set-cookie')).toBeNull();
    expect(r.headers.get('location')).toBeNull();
    expect(r.headers.get('clear-site-data')).toBeNull();
    expect(r.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('a redirect → 502; a non-JSON API answer → 502', async () => {
    const red = await fetch(`${front.url}/api/redirect`, { redirect: 'manual' });
    expect(red.status).toBe(502);
    expect(red.headers.get('location')).toBeNull();
    expect(await red.json()).toEqual({ error: 'the workspace sent an invalid answer' });
    const html = await fetch(`${front.url}/api/html`);
    expect(html.status).toBe(502);
    expect(await html.text()).not.toContain('<script>');
  });

  it('an asset with a scripting type becomes application/octet-stream with the sandbox CSP', async () => {
    const r = await fetch(`${front.url}/api/assets/x.js`);
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toBe('application/octet-stream');
    expect(r.headers.get('content-security-policy')).toBe("sandbox; default-src 'none'; frame-ancestors 'self'");
  });

  it('response headers over 16 KiB → 502', async () => {
    const r = await fetch(`${front.url}/api/huge-header`);
    expect(r.status).toBe(502);
  });

  it('the response header limit is the configured one (8 KB of headers: fine by default, 502 under a 4 KiB limit)', async () => {
    expect((await fetch(`${front.url}/api/mid-header`)).status).toBe(200);
    const f2 = await startFront(up.port, { maxResponseHeaderBytes: 4096 });
    try {
      expect((await fetch(`${f2.url}/api/mid-header`)).status).toBe(502);
    } finally {
      f2.pool.close();
      await close(f2.server);
    }
  });

  it('no answer after the body arrived → 504 JSON, and the upstream request is aborted', async () => {
    const r = await fetch(`${front.url}/api/slow`);
    expect(r.status).toBe(504);
    expect(await r.json()).toEqual({ error: 'your workspace did not answer in time' });
    await expect.poll(() => up.closed).toContain('/p/s/api/slow');
  });

  it('headers that start but never complete → 502', async () => {
    const raw = net.createServer((s) => {
      s.once('data', () => s.write('HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n'));
      s.on('error', () => {});
    });
    const port = await listen(raw);
    const f2 = await startFront(port, { headersTimeoutMs: 200, answerTimeoutMs: 5_000 });
    try {
      const r = await fetch(`${f2.url}/api/x`);
      expect(r.status).toBe(502);
      expect(await r.json()).toEqual({ error: 'your workspace sent an incomplete answer' });
    } finally {
      f2.pool.close();
      await close(f2.server);
      await close(raw);
    }
  });

  it('a workspace that does not accept connections → 502', async () => {
    const dead = net.createServer();
    const port = await listen(dead);
    await close(dead);
    const f2 = await startFront(port);
    try {
      const r = await fetch(`${f2.url}/api/json`);
      expect(r.status).toBe(502);
      expect(await r.json()).toEqual({ error: 'could not reach your workspace' });
    } finally {
      f2.pool.close();
      await close(f2.server);
    }
  });

  it('streams the answer as it comes', async () => {
    const r = await fetch(`${front.url}/api/stream`);
    expect(await r.text()).toBe('[1,1,1,1,1]');
  });

  it('streams an upload byte-exact', async () => {
    const body = Buffer.alloc(3 * 1024 * 1024 + 7);
    for (let i = 0; i < body.length; i++) body[i] = (i * 31 + 7) & 0xff;
    const r = await fetch(`${front.url}/api/upload`, { method: 'POST', body, headers: { 'content-type': 'application/octet-stream' } });
    expect(await r.json()).toEqual({ bytes: body.length, sha: createHash('sha256').update(body).digest('hex') });
  });

  it('a client that goes away aborts the upstream request', async () => {
    const req = http.request(`${front.url}/api/slow`);
    req.on('error', () => {});
    req.end();
    await expect.poll(() => up.seen.some((s) => s.url === '/p/s/api/slow')).toBe(true);
    req.destroy();
    await expect.poll(() => up.closed).toContain('/p/s/api/slow');
    await expect.poll(() => front.outcomes).toContain('client-gone');
  });

  it('an upload aborted halfway aborts the upstream request', async () => {
    const req = http.request(`${front.url}/api/upload`, { method: 'POST', headers: { 'content-length': String(10 * 1024 * 1024), 'content-type': 'application/octet-stream' } });
    req.on('error', () => {});
    req.write(Buffer.alloc(256 * 1024));
    await expect.poll(() => up.seen.some((s) => s.url === '/p/s/api/upload')).toBe(true);
    req.destroy();
    await expect.poll(() => up.closed).toContain('/p/s/api/upload');
  });

  it('keeps at most maxSockets upstream connections per user (the rest wait)', async () => {
    const f2 = await startFront(up.port, { answerTimeoutMs: 300 }, { maxSockets: 2 });
    try {
      const all = await Promise.all([1, 2, 3, 4].map(() => fetch(`${f2.url}/api/slow`).then((r) => r.status)));
      expect(all.every((s) => s === 504)).toBe(true);
      expect(up.maxOpen).toBeLessThanOrEqual(2);
      expect(f2.pool.socketCount(1)).toBeLessThanOrEqual(2);
    } finally {
      f2.pool.close();
      await close(f2.server);
    }
  });
});

describe('bodyLimitProblem (spec §13.6: checked on Content-Length before any byte is forwarded)', () => {
  const MB = 1024 * 1024;
  it.each([
    [{}, null],
    [{ 'content-length': '0' }, null],
    [{ 'content-length': String(50 * MB) }, null],
    [{ 'content-length': String(50 * MB + 1) }, 413],
    [{ 'content-length': '-1' }, 411],
    [{ 'content-length': '1e3' }, 411],
    [{ 'content-length': '99999999999999999999' }, 411],
    [{ 'transfer-encoding': 'chunked' }, 411],
  ])('%j → %s', (headers, status) => {
    const p = bodyLimitProblem({ headers: headers as http.IncomingHttpHeaders, method: 'PUT' }, 50 * MB);
    expect(p?.status ?? null).toBe(status);
  });
});
