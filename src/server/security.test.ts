import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { testSocketPath } from './testSocket';
import { BODY_LIMIT_BYTES, checkRequest, checkUpgrade, isAllowedHost, isAllowedOrigin, isAssetUpload, isLoopbackHost, isTcpRequest, isUnixSocketRequest, isUserRequest, jsonBody, securityGuard, uploadContentTypeProblem, type SecurityOptions } from './security';

function opts(extra: Partial<SecurityOptions> = {}): SecurityOptions {
  return { host: '127.0.0.1', port: () => 4747, ...extra };
}

function makeApp(o: SecurityOptions) {
  const app = express();
  app.use(securityGuard(o));
  app.use(jsonBody());
  app.all('/echo', (req, res) => {
    res.json({ body: req.body ?? null });
  });
  // stands in for the asset upload route: reports what reached it (the raw body stays unread by jsonBody)
  app.put('/api/assets', async (req, res) => {
    const parts: Buffer[] = [];
    for await (const c of req) parts.push(c as Buffer);
    res.json({ parsed: req.body !== undefined, bytes: Buffer.concat(parts).length });
  });
  app.use((err: { status?: number; type?: string; message: string }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(err.status ?? 500).json({ error: err.message, type: err.type });
  });
  return app;
}

describe('isAllowedHost', () => {
  const o = opts();
  it.each([
    ['localhost', true],
    ['localhost:4747', true],
    ['LOCALHOST:4747', true],
    ['127.0.0.1:4747', true],
    ['127.0.0.1:9999', true], // hostname decides (DNS rebinding uses names); proxies may change the port
    ['[::1]:4747', true],
    ['[::1]', true],
    ['evil.example:4747', false],
    ['127.0.0.1.evil.example', false],
    ['localhost.evil.example:4747', false],
    ['', false],
    [undefined, false],
    ['192.168.1.20:4747', false],
  ])('%s → %s', (host, expected) => {
    expect(isAllowedHost(host as string | undefined, o)).toBe(expected);
  });

  it('accepts the configured host', () => {
    expect(isAllowedHost('my-box.local:4747', opts({ host: 'my-box.local' }))).toBe(true);
    expect(isAllowedHost('MY-BOX.local', opts({ host: 'my-box.local' }))).toBe(true);
    expect(isAllowedHost('[fe80::1]:4747', opts({ host: 'fe80::1' }))).toBe(true);
  });

  it('accepts IP literals (never names) when bound to all interfaces', () => {
    const wildcard = opts({ host: '0.0.0.0' });
    expect(isAllowedHost('192.168.1.20:4747', wildcard)).toBe(true);
    expect(isAllowedHost('[fe80::1]:4747', wildcard)).toBe(true);
    expect(isAllowedHost('evil.example:4747', wildcard)).toBe(false);
  });
});

describe('isAllowedOrigin', () => {
  it('accepts the server origins on the server port', () => {
    const o = opts();
    for (const origin of ['http://127.0.0.1:4747', 'http://localhost:4747', 'http://[::1]:4747', 'http://LOCALHOST:4747']) {
      expect(isAllowedOrigin(origin, 'irrelevant', o), origin).toBe(true);
    }
  });

  it('rejects other ports, schemes, hosts and opaque origins', () => {
    const o = opts();
    for (const origin of ['http://127.0.0.1:3000', 'http://localhost', 'https://evil.example', 'http://evil.example:4747', 'null', 'file://', 'garbage', '']) {
      expect(isAllowedOrigin(origin, '127.0.0.1:4747', o), origin).toBe(false);
    }
  });

  it('accepts a same-origin request through a proxy (Origin matches the Host header)', () => {
    expect(isAllowedOrigin('http://localhost:5173', 'localhost:5173', opts())).toBe(true);
    expect(isAllowedOrigin('http://localhost:5173', 'localhost:4747', opts())).toBe(false);
    expect(isAllowedOrigin('http://evil.example:5173', 'evil.example:5173', opts())).toBe(false); // host not allowed
  });

  it('refuses the preview origin (same host, the preview port): a generated app cannot call the API', () => {
    // previews are served by a second listener (e.g. :4748); a page there calling the API (:4747) sends
    // Origin http://127.0.0.1:4748 with Host 127.0.0.1:4747
    for (const origin of ['http://127.0.0.1:4748', 'http://localhost:4748', 'http://[::1]:4748']) {
      expect(isAllowedOrigin(origin, '127.0.0.1:4747', opts()), origin).toBe(false);
      expect(isAllowedOrigin(origin, 'localhost:4747', opts()), origin).toBe(false);
    }
  });

  it('accepts explicitly allowed origins', () => {
    expect(isAllowedOrigin('http://localhost:5173', '127.0.0.1:4747', opts({ allowOrigins: ['http://localhost:5173/'] }))).toBe(true);
  });

  it('accepts the configured host and any port before the port is known', () => {
    expect(isAllowedOrigin('http://my-box.local:4747', 'x', opts({ host: 'my-box.local' }))).toBe(true);
    expect(isAllowedOrigin('http://localhost:1234', 'x', opts({ port: () => null }))).toBe(true);
    expect(isAllowedOrigin('http://evil.example:1234', 'x', opts({ port: () => null }))).toBe(false);
  });
});

describe('securityGuard + jsonBody over TCP', () => {
  let server: http.Server;
  let port = 0;
  beforeAll(async () => {
    const o: SecurityOptions = { host: '127.0.0.1', port: () => port };
    server = http.createServer(makeApp(o));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as { port: number }).port;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it('accepts plain GETs', async () => {
    const res = await request(server).get('/echo');
    expect(res.status).toBe(200);
  });

  it('accepts JSON mutations, including DELETE with an empty body', async () => {
    const res = await request(server).post('/echo').set('content-type', 'application/json').send({ a: 'ü ✨' });
    expect(res.status).toBe(200);
    expect(res.body.body).toEqual({ a: 'ü ✨' });
    const del = await request(server).delete('/echo').set('content-type', 'application/json');
    expect(del.status).toBe(200);
    const charset = await request(server).put('/echo').set('content-type', 'Application/JSON; charset=utf-8').send('{"x":1}');
    expect(charset.status).toBe(200);
  });

  it.each(['post', 'put', 'delete', 'patch'] as const)('%s without a JSON content type → 415 with a hint', async (method) => {
    const res = await request(server)[method]('/echo').set('content-type', 'text/plain').send('{}');
    expect(res.status).toBe(415);
    expect(res.body.error).toMatch(/application\/json/);
    expect(res.body.hint).toBeTruthy();
    const none = await request(server)[method]('/echo');
    expect(none.status).toBe(415);
  });

  it('form posts (the classic CSRF vector) are refused', async () => {
    const res = await request(server).post('/echo').type('form').send({ a: 1 });
    expect(res.status).toBe(415);
  });

  it('foreign Origin → 403, no CORS headers ever', async () => {
    const res = await request(server).post('/echo').set('origin', 'https://evil.example').set('content-type', 'application/json').send({});
    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/origin/i);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
    const get = await request(server).get('/echo').set('origin', 'http://127.0.0.1:1');
    expect(get.status).toBe(403);
  });

  it('own Origin → ok', async () => {
    const res = await request(server).post('/echo').set('origin', `http://127.0.0.1:${port}`).set('content-type', 'application/json').send({});
    expect(res.status).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('foreign Host (DNS rebinding) → 403', async () => {
    const res = await request(server).get('/echo').set('host', `evil.example:${port}`);
    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/host/i);
  });

  // A page of another origin (the preview origin is "same-site": same host, other port) can still make
  // no-cors GETs — <img>, <script>, fetch(…, {mode: 'no-cors'}) — without an Origin header. Browsers
  // label them with Fetch Metadata; such requests never come from the halugraph UI itself.
  it.each([
    ['same-site', 'no-cors', 'empty'], // fetch(api, { mode: 'no-cors' }) from the preview origin
    ['same-site', 'no-cors', 'image'], // <img src="http://127.0.0.1:4747/api/state">
    ['same-site', 'no-cors', 'script'],
    ['cross-site', 'no-cors', 'image'], // any web page
    ['cross-site', 'cors', 'empty'], // a CORS request whose Origin was stripped
    ['same-site', 'same-origin', 'empty'], // nonsense combination: fail closed
  ])('a cross-origin subresource request without Origin (site %s, mode %s, dest %s) → 403', async (site, mode, dest) => {
    const res = await request(server).get('/echo').set('sec-fetch-site', site).set('sec-fetch-mode', mode).set('sec-fetch-dest', dest);
    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/another origin|cross-origin/i);
    expect(res.body.hint).toBeTruthy();
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  it.each([
    [{}], // curl, the python client, supertest: no Fetch Metadata at all
    [{ 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' }], // the UI's own fetch
    [{ 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'image' }], // the UI's own <img>
    [{ 'sec-fetch-site': 'none', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' }], // typed into the address bar
    [{ 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' }], // "Open halugraph" link on the preview index
    [{ 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' }], // a link from anywhere
    [{ 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'iframe' }], // framed: the framing page cannot read it
    [{ 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'nested-navigate', 'sec-fetch-dest': 'iframe' }], // older Chromium spelling
  ])('allowed: %j', async (headers) => {
    const res = await request(server).get('/echo').set(headers);
    expect(res.status).toBe(200);
  });

  it('a CORS request from an explicitly allowed origin (same-site / cross-site, Origin present) is still fine', async () => {
    const o: SecurityOptions = { host: '127.0.0.1', port: () => 1, allowOrigins: ['http://localhost:5173'] };
    const res = await request(makeApp(o))
      .get('/echo')
      .set('origin', 'http://localhost:5173')
      .set('sec-fetch-site', 'cross-site')
      .set('sec-fetch-mode', 'cors');
    expect(res.status).toBe(200);
  });

  it('every response says Cross-Origin-Resource-Policy: same-origin (no-cors reads from other origins are blocked)', async () => {
    expect((await request(server).get('/echo')).headers['cross-origin-resource-policy']).toBe('same-origin');
    expect((await request(server).get('/echo').set('host', 'evil.example')).headers['cross-origin-resource-policy']).toBe('same-origin');
    expect((await request(server).post('/echo').set('content-type', 'text/plain').send('x')).headers['cross-origin-resource-policy']).toBe('same-origin');
  });

  it('bodies over 10 MB → 413', async () => {
    const big = JSON.stringify({ text: 'x'.repeat(BODY_LIMIT_BYTES + 10) });
    const res = await request(server).post('/echo').set('content-type', 'application/json').send(big);
    expect(res.status).toBe(413);
  });

  it('a body just under the limit is accepted', async () => {
    const text = 'x'.repeat(BODY_LIMIT_BYTES - 100);
    const res = await request(server).post('/echo').set('content-type', 'application/json').send(JSON.stringify({ text }));
    expect(res.status).toBe(200);
    expect(res.body.body.text.length).toBe(text.length);
  });

  it('malformed JSON → 400 (entity.parse.failed)', async () => {
    const res = await request(server).post('/echo').set('content-type', 'application/json').send('{bad');
    expect(res.status).toBe(400);
    expect(res.body.type).toBe('entity.parse.failed');
  });
});

describe('over the agent socket (unix socket; Windows: named pipe)', () => {
  it('skips the Host check but still enforces content type and Origin', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hlg-sec-'));
    const sock = testSocketPath(dir, 's.sock');
    const server = http.createServer(makeApp(opts()));
    await new Promise<void>((r) => server.listen(sock, r));
    const call = (method: string, headers: Record<string, string>) =>
      new Promise<number>((resolve, reject) => {
        const req = http.request({ socketPath: sock, path: '/echo', method, headers }, (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode!));
        });
        req.on('error', reject);
        req.end();
      });
    try {
      expect(await call('GET', { host: 'evil.example' })).toBe(200);
      expect(await call('POST', { host: 'localhost', 'content-type': 'application/json', 'content-length': '0' })).toBe(200);
      expect(await call('POST', { host: 'localhost', 'content-type': 'text/plain', 'content-length': '0' })).toBe(415);
      expect(await call('GET', { host: 'localhost', origin: 'https://evil.example' })).toBe(403);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('isUnixSocketRequest tells the transports apart — also once the connection is gone (fail closed)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hlg-sec-'));
    const sock = testSocketPath(dir, 's.sock');
    const seen: { live: boolean; destroyed: boolean }[] = [];
    const handler = (req: http.IncomingMessage, res: http.ServerResponse) => {
      const live = isUnixSocketRequest(req);
      req.socket.destroy(); // e.g. the client aborted: localPort / remoteAddress are gone now
      setImmediate(() => seen.push({ live, destroyed: isUnixSocketRequest(req) }));
      res.end();
    };
    const tcp = http.createServer(handler);
    const unix = http.createServer(handler);
    await new Promise<void>((r) => tcp.listen(0, '127.0.0.1', r));
    await new Promise<void>((r) => unix.listen(sock, r));
    expect(unix.address()).toBe(sock); // a path on both platforms (the Windows pipe name included)
    const hit = (o: http.RequestOptions) =>
      new Promise<void>((resolve) => {
        const req = http.request(o, () => resolve());
        req.on('error', () => resolve());
        req.end();
      });
    try {
      await hit({ host: '127.0.0.1', port: (tcp.address() as { port: number }).port, path: '/' });
      await new Promise((r) => setTimeout(r, 20));
      expect(seen.shift()).toEqual({ live: false, destroyed: false });
      await hit({ socketPath: sock, path: '/' });
      await new Promise((r) => setTimeout(r, 20));
      expect(seen.shift()).toEqual({ live: true, destroyed: true });
    } finally {
      await Promise.all([tcp, unix].map((s) => new Promise<void>((r) => s.close(() => r()))));
      fs.rmSync(dir, { recursive: true, force: true });
    }
    // anything that is not provably a unix socket gets the Host check
    expect(isUnixSocketRequest({ socket: {} } as never)).toBe(false);
    expect(isUnixSocketRequest({ socket: { localPort: 4747 } } as never)).toBe(false);
  });
});

describe('checkRequest (plain requests, e.g. the preview listener)', () => {
  const o = opts({ port: () => 4748 });
  const req = (headers: Record<string, string>) => ({ headers, socket: {} }) as unknown as http.IncomingMessage;
  it('same rules as the API: Host by name, Origin by origin', () => {
    expect(checkRequest(req({ host: '127.0.0.1:4748' }), o)).toBeNull();
    expect(checkRequest(req({ host: '127.0.0.1:4748', origin: 'http://127.0.0.1:4748' }), o)).toBeNull();
    expect(checkRequest(req({ host: 'evil.example:4748' }), o)?.status).toBe(403);
    expect(checkRequest(req({ host: '127.0.0.1:4748', origin: 'http://evil.example' }), o)?.status).toBe(403);
    expect(checkRequest(req({ host: '127.0.0.1:4748', origin: 'http://127.0.0.1:4747' }), o)?.status).toBe(403);
  });
});

describe('checkUpgrade (WebSocket)', () => {
  const o = opts();
  const req = (headers: Record<string, string>) => ({ headers, socket: { localPort: 4747 } }) as never;

  it('allows same-origin browsers and origin-less clients', () => {
    expect(checkUpgrade(req({ host: '127.0.0.1:4747', origin: 'http://127.0.0.1:4747' }), o)).toBeNull();
    expect(checkUpgrade(req({ host: 'localhost:4747' }), o)).toBeNull();
  });

  it('refuses foreign origins and hosts', () => {
    expect(checkUpgrade(req({ host: '127.0.0.1:4747', origin: 'https://evil.example' }), o)?.status).toBe(403);
    expect(checkUpgrade(req({ host: 'evil.example:4747' }), o)?.status).toBe(403);
  });
});


describe('the attachment upload exception (PUT /api/assets, spec §12)', () => {
  it('isAssetUpload matches PUT /api/assets the way the router does', () => {
    for (const p of ['/api/assets', '/api/assets/', '/API/Assets', '/api/assets//']) expect(isAssetUpload({ method: 'PUT', path: p }), p).toBe(true);
    expect(isAssetUpload({ method: 'PUT', url: '/api/assets?name=x.png' })).toBe(true);
    for (const [m, p] of [['POST', '/api/assets'], ['PUT', '/api/assets/x'], ['PUT', '/api/assetsx'], ['PUT', '/api/graph'], ['PUT', '/assets'], ['DELETE', '/api/assets']])
      expect(isAssetUpload({ method: m, path: p }), `${m} ${p}`).toBe(false);
  });

  it('uploadContentTypeProblem refuses CORS-safelisted, missing and malformed types only', () => {
    for (const ok of ['application/octet-stream', 'image/png', 'audio/webm;codecs=opus', 'application/json', 'text/csv; charset=utf-8', 'model/gltf-binary', 'Image/SVG+XML']) expect(uploadContentTypeProblem(ok), ok).toBeNull();
    for (const bad of [undefined, '', ' ', 'text/plain', 'TEXT/PLAIN; charset=utf-8', 'multipart/form-data; boundary=x', 'application/x-www-form-urlencoded', 'garbage', '*/*', 'image/*', 'a/b/c'])
      expect(uploadContentTypeProblem(bad), String(bad)).not.toBeNull();
  });

  describe('over TCP', () => {
    let server: http.Server;
    let port = 0;
    beforeAll(async () => {
      server = http.createServer(makeApp({ host: '127.0.0.1', port: () => port }));
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      port = (server.address() as { port: number }).port;
    });
    afterAll(() => new Promise<void>((r) => server.close(() => r())));

    it('raw bytes pass the guard and are NOT parsed as JSON (even as application/json, even > 10 MB)', async () => {
      const oct = await request(server).put('/api/assets?name=x').set('content-type', 'application/octet-stream').send(Buffer.alloc(100, 1));
      expect(oct.body).toEqual({ parsed: false, bytes: 100 });
      const json = await request(server).put('/api/assets?name=x').set('content-type', 'application/json').send(' '.repeat(BODY_LIMIT_BYTES + 10)); // a string is sent verbatim
      expect(json.status).toBe(200);
      expect(json.body).toEqual({ parsed: false, bytes: BODY_LIMIT_BYTES + 10 });
    });

    it('safelisted / missing types → 415 with an upload hint', async () => {
      for (const type of ['text/plain', 'multipart/form-data; boundary=x', 'application/x-www-form-urlencoded']) {
        const res = await request(server).put('/api/assets').set('content-type', type).send('x');
        expect(res.status, type).toBe(415);
        expect(res.body.hint, type).toMatch(/application\/octet-stream/);
      }
      expect((await request(server).put('/api/assets')).status).toBe(415);
    });

    it('the Origin check still applies to uploads', async () => {
      const res = await request(server).put('/api/assets').set('origin', 'https://evil.example').set('content-type', 'application/octet-stream').send('x');
      expect(res.status).toBe(403);
    });

    it('other routes are unaffected: raw bytes → 415', async () => {
      expect((await request(server).put('/echo').set('content-type', 'application/octet-stream').send('x')).status).toBe(415);
      expect((await request(server).post('/api/assets').set('content-type', 'application/octet-stream').send('x')).status).toBe(415);
    });
  });
});

describe('(M5) isTcpRequest — terminal routes only over TCP (fail closed)', () => {
  it('true for TCP (also once the connection is gone), false for the unix socket / named pipe and unknown sockets', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hlg-sec-tcp-'));
    const sock = testSocketPath(dir, 't.sock');
    const seen: { live: boolean; destroyed: boolean }[] = [];
    const handler = (req: http.IncomingMessage, res: http.ServerResponse) => {
      const live = isTcpRequest(req);
      req.socket.destroy();
      setImmediate(() => seen.push({ live, destroyed: isTcpRequest(req) }));
      res.end();
    };
    const tcp = http.createServer(handler);
    const unix = http.createServer(handler);
    await new Promise<void>((r) => tcp.listen(0, '127.0.0.1', r));
    await new Promise<void>((r) => unix.listen(sock, r));
    const hit = (o: http.RequestOptions) =>
      new Promise<void>((resolve) => {
        const req = http.request(o, () => resolve());
        req.on('error', () => resolve());
        req.end();
      });
    try {
      await hit({ host: '127.0.0.1', port: (tcp.address() as { port: number }).port, path: '/' });
      await new Promise((r) => setTimeout(r, 20));
      expect(seen.shift()).toEqual({ live: true, destroyed: true });
      await hit({ socketPath: sock, path: '/' });
      await new Promise((r) => setTimeout(r, 20));
      expect(seen.shift()).toEqual({ live: false, destroyed: false });
    } finally {
      await Promise.all([tcp, unix].map((s) => new Promise<void>((r) => s.close(() => r()))));
      fs.rmSync(dir, { recursive: true, force: true });
    }
    expect(isTcpRequest({ socket: {} } as never)).toBe(false);
    expect(isTcpRequest({ socket: undefined } as never)).toBe(false);
    expect(isTcpRequest({ socket: { server: null } } as never)).toBe(false);
    expect(isTcpRequest({ socket: { server: { address: () => null } } } as never)).toBe(false);
    expect(isTcpRequest({ socket: { server: { address: () => '\\\\.\\pipe\\x' } } } as never)).toBe(false);
    expect(isTcpRequest({ socket: { server: { address: () => ({ port: 1, address: '127.0.0.1' }) } } } as never)).toBe(true);
  });
});

describe('isUserRequest — over TCP and without the agent client\'s header', () => {
  it('false on the unix socket / named pipe, for the agent client over TCP (Windows) and for unknown sockets', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hlg-sec-user-'));
    const sock = testSocketPath(dir, 'u.sock');
    const handler = (req: http.IncomingMessage, res: http.ServerResponse) => res.end(String(isUserRequest(req)));
    const tcp = http.createServer(handler);
    const unix = http.createServer(handler);
    await new Promise<void>((r) => tcp.listen(0, '127.0.0.1', r));
    await new Promise<void>((r) => unix.listen(sock, r));
    const ask = (o: http.RequestOptions, headers: http.OutgoingHttpHeaders = {}) =>
      new Promise<string>((resolve, reject) => {
        const req = http.request({ ...o, path: '/', headers, agent: false }, (res) => {
          let body = '';
          res.setEncoding('utf8').on('data', (c: string) => (body += c)).on('end', () => resolve(body));
        });
        req.on('error', reject);
        req.end();
      });
    try {
      const overTcp = { host: '127.0.0.1', port: (tcp.address() as { port: number }).port };
      expect(await ask(overTcp)).toBe('true');
      expect(await ask(overTcp, { 'x-halugraph-client': 'something else' })).toBe('true');
      expect(await ask(overTcp, { 'X-Halugraph-Client': 'agent' })).toBe('false');
      expect(await ask({ socketPath: sock })).toBe('false');
      expect(await ask({ socketPath: sock }, { 'x-halugraph-client': 'agent' })).toBe('false');
    } finally {
      await Promise.all([tcp, unix].map((s) => new Promise<void>((r) => s.close(() => r()))));
      fs.rmSync(dir, { recursive: true, force: true });
    }
    expect(isUserRequest({ socket: {}, headers: {} } as never)).toBe(false);
  });
});

describe('(M5) isLoopbackHost — terminals on by default only for a loopback --host', () => {
  it.each(['127.0.0.1', '127.0.0.2', '127.255.255.254', 'localhost', 'LocalHost', 'app.localhost', '::1', '[::1]', '0:0:0:0:0:0:0:1', '0000:0000:0000:0000:0000:0000:0000:0001', '::ffff:127.0.0.1', ' 127.0.0.1 '])('%j is loopback', (h) => {
    expect(isLoopbackHost(h)).toBe(true);
  });
  it.each(['0.0.0.0', '::', '[::]', '', '192.168.0.10', '10.0.0.1', '128.0.0.1', '::2', '::ffff:10.0.0.1', 'my-box.local', 'localhost.evil.com', '127.0.0.1.nip.io', 'example.com'])('%j is not', (h) => {
    expect(isLoopbackHost(h)).toBe(false);
  });
});
