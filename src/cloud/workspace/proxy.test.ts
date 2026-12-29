/**
 * proxyHttp / proxyUpgrade in isolation (the supervisor tests cover them behind the key check). Linux / macOS
 * only for symmetry with the rest of cloud mode (spec §13); the code itself is plain node:http.
 */
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { VIA_HEADER } from '../../shared/assistants';
import { forwardHeaders, proxyHttp, proxyUpgrade } from './proxy';

const POSIX = process.platform !== 'win32';
const servers: http.Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    s.close();
  }
});

async function listen(handler: http.RequestListener, upgrade?: (req: http.IncomingMessage, socket: net.Socket, head: Buffer) => void): Promise<number> {
  const s = http.createServer(handler);
  if (upgrade) s.on('upgrade', upgrade);
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  return (s.address() as AddressInfo).port;
}

describe('forwardHeaders', () => {
  it("(assistants, spec §13.19) passes the gateway's own mark on", () => {
    expect(forwardHeaders({ [VIA_HEADER]: 'Claude', 'x-halugraph-workspace-key': 'k' }, 1)).toEqual({ [VIA_HEADER]: 'Claude', host: '127.0.0.1:1' });
  });
  it('drops the key, hop-by-hop headers and those named in Connection; sets Host', () => {
    const out = forwardHeaders({ host: 'evil', 'x-halugraph-workspace-key': 'k', connection: 'keep-alive, x-secret', 'x-secret': 's', 'keep-alive': '5', te: 'trailers', 'transfer-encoding': 'chunked', upgrade: 'h2c', origin: 'https://o', cookie: 'c=1' }, 4321);
    expect(out).toEqual({ origin: 'https://o', cookie: 'c=1', host: '127.0.0.1:4321' });
  });
  it('keeps Connection / Upgrade for an upgrade', () => {
    expect(forwardHeaders({ connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-key': 'abc' }, 1, true)).toEqual({ 'sec-websocket-key': 'abc', host: '127.0.0.1:1', connection: 'Upgrade', upgrade: 'websocket' });
  });
});

describe.skipIf(!POSIX)('proxyHttp / proxyUpgrade (cloud mode is Linux-only, spec §13)', () => {
  it('passes status, headers and a streamed body; an unreachable upstream is 502 JSON', async () => {
    const up = await listen((req, res) => {
      let n = 0;
      req.on('data', (d: Buffer) => (n += d.length));
      req.on('end', () => {
        res.writeHead(201, { 'content-type': 'text/plain', 'x-up': 'yes' });
        res.end(`${req.method} ${req.url} ${req.headers.host} ${n}`);
      });
    });
    const front = await listen((req, res) => proxyHttp(req, res, Number(req.headers['x-target']), req.url!));
    const ask = (target: number, body?: string): Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }> =>
      new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: front, method: body ? 'POST' : 'GET', path: '/a/b?c=1', headers: { 'x-target': String(target) } }, (res) => {
          let text = '';
          res.on('data', (d: Buffer) => (text += d));
          res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, text }));
        });
        req.on('error', reject);
        req.end(body);
      });
    const ok = await ask(up, 'x'.repeat(100_000));
    expect(ok.status).toBe(201);
    expect(ok.headers['x-up']).toBe('yes');
    expect(ok.text).toBe(`POST /a/b?c=1 127.0.0.1:${up} 100000`);
    const closed = net.createServer();
    await new Promise<void>((r) => closed.listen(0, '127.0.0.1', r));
    const dead = (closed.address() as AddressInfo).port;
    closed.close();
    const bad = await ask(dead);
    expect(bad.status).toBe(502);
    expect(JSON.parse(bad.text)).toEqual({ error: 'the project server cannot be reached' });
  });

  it('an upstream that refuses the upgrade has its answer passed on; an unreachable one is 502', async () => {
    const up = await listen(
      () => undefined,
      (_req, socket) => socket.end('HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\nContent-Length: 13\r\n\r\n{"error":"x"}'),
    );
    const front = http.createServer();
    servers.push(front);
    front.on('upgrade', (req, socket, head) => proxyUpgrade(req, socket, head, Number(req.headers['x-target']), req.url!));
    await new Promise<void>((r) => front.listen(0, '127.0.0.1', r));
    const port = (front.address() as AddressInfo).port;
    const raw = (target: number): Promise<string> =>
      new Promise((resolve) => {
        const s = net.connect(port, '127.0.0.1');
        let data = '';
        s.on('data', (d) => (data += d));
        s.on('close', () => resolve(data));
        s.on('error', () => resolve(data));
        s.write(`GET /ws HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nx-target: ${target}\r\n\r\n`);
      });
    const refused = await raw(up);
    expect(refused).toMatch(/^HTTP\/1\.1 403 Forbidden/);
    expect(refused).toContain('{"error":"x"}');
    const unreachable = await raw(1);
    expect(unreachable).toMatch(/^HTTP\/1\.1 502/);
  });
});
