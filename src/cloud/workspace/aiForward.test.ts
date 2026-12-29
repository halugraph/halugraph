/**
 * The supervisor's halugraph AI forwarder (spec §13.17 The forwarder): `127.0.0.1:<port>` → the workspace's own broker
 * socket, a byte pipe that never reads or changes a byte, and a complete 503 when the socket cannot be reached. The
 * pipe tests use unix sockets: Linux / macOS only (cloud mode is Linux-only, spec §13); `isLoopbackHost` is a pure
 * rule tested on every OS.
 */
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { aiErrorBody } from '../../shared/halugraphAi';
import { makeRng } from '../../shared/testHelpers';
import { removeTree } from '../../server/testSpawn';
import { isLoopbackHost, startAiForwarder, type AiForwarder } from './aiForward';
import type { SiteNames } from '../../shared/siteNames';

const POSIX = process.platform !== 'win32';

describe('isLoopbackHost (every OS: a pure rule)', () => {
  it('accepts 127.0.0.0/8 and ::1 only — never a name, the any address, another address or a mapped one', () => {
    for (const h of ['127.0.0.1', '127.0.0.0', '127.1.2.3', '127.255.255.255', '::1']) expect(isLoopbackHost(h), h).toBe(true);
    for (const h of ['0.0.0.0', '::', '10.0.0.1', '128.0.0.1', '126.0.0.1', '127.0.0.256', '127.0.0', '127.0.0.1.1', '127.00.0.1', ' 127.0.0.1', 'localhost', '[::1]', '::ffff:127.0.0.1', '0:0:0:0:0:0:0:1', '', '127.0.0.1\n']) {
      expect(isLoopbackHost(h), JSON.stringify(h)).toBe(false);
    }
  });
});

describe.skipIf(!POSIX)('startAiForwarder (cloud mode is Linux-only, spec §13)', () => {
  let dir: string;
  let sockPath: string;
  let fwd: AiForwarder | null = null;
  const servers: net.Server[] = [];
  const logs: string[] = [];

  beforeEach(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-fwd-'));
    sockPath = path.join(dir, 'gemini.sock');
    logs.length = 0;
  });
  afterEach(async () => {
    await fwd?.close();
    fwd = null;
    for (const s of servers.splice(0)) {
      const closed = new Promise<void>((r) => s.close(() => r()));
      for (const c of brokerSockets.get(s) ?? []) c.destroy();
      await closed;
    }
    await removeTree(dir);
  });

  const brokerSockets = new Map<net.Server, Set<net.Socket>>();
  /** A unix socket server standing in for the broker's listener (`halfOpen`: it may answer after the client's end). */
  async function broker(onConn: (s: net.Socket) => void, at = sockPath, o: { halfOpen?: boolean } = {}): Promise<net.Server> {
    const conns = new Set<net.Socket>();
    const s = net.createServer({ allowHalfOpen: o.halfOpen === true }, (c) => {
      conns.add(c);
      c.once('close', () => conns.delete(c));
      c.on('error', () => undefined);
      onConn(c);
    });
    brokerSockets.set(s, conns);
    await new Promise<void>((resolve, reject) => {
      s.once('error', reject);
      s.listen(at, () => resolve());
    });
    servers.push(s);
    return s;
  }
  async function forwarder(o: { maxConnections?: number; timeoutMs?: number; socketPath?: string } = {}): Promise<AiForwarder> {
    fwd = await startAiForwarder({ host: '127.0.0.1', port: 0, socketPath: o.socketPath ?? sockPath, log: (l) => logs.push(l), ...(o.maxConnections !== undefined ? { maxConnections: o.maxConnections } : {}), ...(o.timeoutMs !== undefined ? { timeoutMs: o.timeoutMs } : {}) });
    return fwd;
  }
  /** A client (`halfOpen`: it stays writable after the other side's end, as the half-close test needs). */
  const connect = (port: number, o: { halfOpen?: boolean } = {}): Promise<net.Socket> =>
    new Promise((resolve, reject) => {
      const c = net.connect({ host: '127.0.0.1', port, allowHalfOpen: o.halfOpen === true }, () => resolve(c));
      c.once('error', reject);
    });
  const readAll = (s: net.Socket): Promise<Buffer> =>
    new Promise((resolve) => {
      const chunks: Buffer[] = [];
      s.on('data', (d: Buffer) => chunks.push(d));
      s.once('end', () => resolve(Buffer.concat(chunks)));
      s.once('close', () => resolve(Buffer.concat(chunks)));
    });
  /** A POST like OpenCode's through the forwarder; the answer read by Node's own HTTP client. */
  const post = (port: number): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> =>
    new Promise((resolve, reject) => {
      const data = Buffer.from(JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }));
      const req = http.request(
        { host: '127.0.0.1', port, method: 'POST', path: '/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse', headers: { 'content-type': 'application/json', 'x-goog-api-key': 'k'.repeat(43), 'content-length': String(data.length) }, agent: false },
        (res) => {
          const c: Buffer[] = [];
          res.on('data', (d: Buffer) => c.push(d));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(c).toString('utf8') }));
          res.on('error', reject);
        },
      );
      req.on('error', reject);
      req.end(data);
    });
  /** The pipes and listeners of this process (what `close()` must give back). */
  const handles = (): number => process.getActiveResourcesInfo().filter((n) => /^(TCPSocketWrap|TCPServerWrap|PipeWrap|PipeServerWrap)$/.test(n)).length;
  async function settle(check: () => boolean, ms = 3000): Promise<boolean> {
    for (let t = 0; t < ms; t += 20) {
      if (check()) return true;
      await new Promise((r) => setTimeout(r, 20));
    }
    return check();
  }

  it('passes 5 MiB of seeded random bytes each way unchanged, and honours a half-close in both directions (seed 8)', async () => {
    const rng = makeRng(8);
    const up = Buffer.alloc(5 * 1024 * 1024);
    const down = Buffer.alloc(5 * 1024 * 1024);
    for (let i = 0; i < up.length; i++) {
      up[i] = rng.int(256);
      down[i] = rng.int(256);
    }
    let received: Promise<Buffer> | null = null;
    await broker(
      (s) => {
        // the broker answers only once the client has finished sending (its half-close came through)
        received = readAll(s).then((b) => {
          s.end(down);
          return b;
        });
      },
      sockPath,
      { halfOpen: true },
    );
    const f = await forwarder();
    const c = await connect(f.port, { halfOpen: true });
    const back = readAll(c);
    c.end(up);
    const got = await back;
    expect(received).not.toBeNull();
    const sent = await received!;
    expect(sent.length, 'seed 8').toBe(up.length);
    expect(sent.equals(up), 'seed 8: the bytes upstream').toBe(true);
    expect(got.length, 'seed 8').toBe(down.length);
    expect(got.equals(down), 'seed 8: the bytes downstream').toBe(true);
  });

  it('(brands, spec §13.18) its own refusal names the site’s AI as it is called now', async () => {
    let names: SiteNames | null = null;
    const f = await startAiForwarder({ host: '127.0.0.1', port: 0, socketPath: path.join(path.dirname(sockPath), 'none.sock'), names: () => names });
    try {
      expect((await post(f.port)).body).toBe(aiErrorBody('unreachable'));
      names = { name: 'Sample Studio', site: 'studio.example.org', aiName: 'Sample AI', ownAi: false };
      const { message } = JSON.parse((await post(f.port)).body).error;
      expect(message).toMatch(/^Sample AI cannot be reached right now/);
      expect(message).not.toMatch(/halugraph|your own AI/);
    } finally {
      await f.close();
    }
  });

  it('never adds, removes or changes a byte of a request or of an answer (no header injected, no key)', async () => {
    const request = Buffer.from(
      'POST /v1beta/models/gemini-3.8-flash:generateContent HTTP/1.1\r\nHost: 127.0.0.1:7078\r\nContent-Type: application/json\r\nx-goog-api-key: ' + 'A'.repeat(43) + '\r\nContent-Length: 2\r\n\r\n{}',
    );
    const answer = Buffer.from('HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 2\r\n\r\n{}');
    let seen: Promise<Buffer> | null = null;
    await broker((s) => {
      seen = new Promise((resolve) => {
        const chunks: Buffer[] = [];
        s.on('data', (d: Buffer) => {
          chunks.push(d);
          const all = Buffer.concat(chunks);
          if (all.length >= request.length) {
            s.end(answer);
            resolve(all);
          }
        });
      });
    });
    const f = await forwarder();
    const c = await connect(f.port);
    const back = readAll(c);
    c.write(request);
    const got = await back;
    expect((await seen!).equals(request)).toBe(true);
    expect(got.equals(answer)).toBe(true);
  });

  it('a socket that cannot be reached (none, nobody listening, not a socket, no permission) → a complete HTTP/1.1 503 unreachable with connection: close, read by http.request without an error', async () => {
    const f = await forwarder();
    const expectUnreachable = async (why: string) => {
      const r = await post(f.port);
      expect(r.status, why).toBe(503);
      expect(r.headers['content-type'], why).toBe('application/json');
      expect(r.headers.connection, why).toBe('close');
      expect(Number(r.headers['content-length']), why).toBe(Buffer.byteLength(r.body));
      expect(r.body, why).toBe(aiErrorBody('unreachable'));
      expect(JSON.parse(r.body).error).toMatchObject({ code: 503, status: 'UNAVAILABLE', details: [{ reason: 'cloud-ai-unreachable', domain: 'halugraph' }] });
    };
    await expectUnreachable('ENOENT');
    // a socket file nobody listens on (a broker that died without removing it)
    const stale = net.createServer();
    await new Promise<void>((r) => stale.listen(sockPath, () => r()));
    (stale as unknown as { _handle: { close(): void } | null })._handle?.close();
    await expectUnreachable('ECONNREFUSED');
    await fsp.rm(sockPath, { force: true });
    // a regular file where the socket should be
    await fsp.writeFile(sockPath, 'not a socket');
    await expectUnreachable('not a socket');
    await fsp.rm(sockPath, { force: true });
    // a folder the supervisor may not enter (as root the mode is no barrier: skipped then)
    if (process.getuid?.() !== 0) {
      const locked = path.join(dir, 'locked');
      await fsp.mkdir(locked);
      await broker(() => undefined, path.join(locked, 'gemini.sock'));
      await fsp.chmod(locked, 0o000);
      try {
        const g = await startAiForwarder({ host: '127.0.0.1', port: 0, socketPath: path.join(locked, 'gemini.sock'), log: () => undefined });
        try {
          const r = await post(g.port);
          expect(r.status, 'EACCES').toBe(503);
          expect(r.body).toBe(aiErrorBody('unreachable'));
        } finally {
          await g.close();
        }
      } finally {
        await fsp.chmod(locked, 0o700);
      }
    }
    // said once per kind of failure, not once per connection
    for (let i = 0; i < 5; i++) await expectUnreachable('again');
    expect(logs.filter((l) => /ENOENT/.test(l)).length).toBeLessThanOrEqual(2);
  });

  it('a broker that comes up later is reached by the next connection', async () => {
    const f = await forwarder();
    expect((await post(f.port)).status).toBe(503);
    await broker((s) => {
      s.on('data', () => undefined);
      s.end('HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{}');
    });
    const r = await post(f.port);
    expect(r.status).toBe(200);
    expect(r.body).toBe('{}');
  });

  it('each kind of failure is logged once until a connection gets through; after one did, the same failure is logged again', async () => {
    const f = await forwarder();
    const unreachable = () => logs.filter((l) => /cannot be reached \(ENOENT\)/.test(l)).length;
    expect((await post(f.port)).status).toBe(503);
    expect((await post(f.port)).status).toBe(503);
    expect(unreachable()).toBe(1);
    const up = await broker((s) => {
      s.on('data', () => undefined);
      s.end('HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{}');
    });
    expect((await post(f.port)).status).toBe(200);
    // the broker goes away again (its socket file with it)
    for (const c of brokerSockets.get(up) ?? []) c.destroy();
    await new Promise<void>((r) => up.close(() => r()));
    servers.splice(servers.indexOf(up), 1);
    expect((await post(f.port)).status).toBe(503);
    expect(unreachable()).toBe(2);
  });

  it('over maxConnections → a complete 503 busy (the others keep their pipes)', async () => {
    const held: net.Socket[] = [];
    await broker((s) => {
      held.push(s);
      s.on('data', () => undefined);
    });
    const f = await forwarder({ maxConnections: 2 });
    const a = await connect(f.port);
    const b = await connect(f.port);
    expect(await settle(() => held.length === 2)).toBe(true);
    const r = await post(f.port);
    expect(r.status).toBe(503);
    expect(r.headers.connection).toBe('close');
    expect(r.body).toBe(aiErrorBody('busy'));
    // one of the two ends: room again
    a.destroy();
    expect(await settle(() => held.filter((s) => !s.destroyed && !s.readableEnded).length === 1)).toBe(true);
    held.length = 0;
    const c = await connect(f.port);
    expect(await settle(() => held.length === 1)).toBe(true);
    b.destroy();
    c.destroy();
  });

  it('listens only on loopback: 0.0.0.0, ::, 10.0.0.1 or a name throw before anything listens', async () => {
    const before = handles();
    for (const host of ['0.0.0.0', '::', '10.0.0.1', 'localhost', '']) {
      await expect(startAiForwarder({ host, port: 0, socketPath: sockPath, log: () => undefined }), host).rejects.toThrow(/loopback/);
    }
    expect(handles()).toBe(before);
    const f = await forwarder();
    expect(f.port).toBeGreaterThan(0);
    // where it really listens: the loopback address it was given, never the any address
    expect(f.host).toBe('127.0.0.1');
  });

  it('a client that goes away aborts the broker side (the broker settles it); the broker going away cuts the client', async () => {
    const closed: string[] = [];
    let brokerSide: net.Socket | null = null;
    await broker((s) => {
      brokerSide = s;
      s.on('data', () => undefined);
      s.once('close', () => closed.push('broker side'));
    });
    const f = await forwarder();
    const c = await connect(f.port);
    c.write('POST / HTTP/1.1\r\n');
    expect(await settle(() => brokerSide !== null)).toBe(true);
    c.destroy();
    expect(await settle(() => closed.includes('broker side'))).toBe(true);
    // the other way round
    brokerSide = null;
    const d = await connect(f.port);
    const ended = new Promise<void>((r) => d.once('close', () => r()));
    d.on('error', () => undefined);
    d.write('POST / HTTP/1.1\r\n');
    expect(await settle(() => brokerSide !== null)).toBe(true);
    (brokerSide as unknown as net.Socket).destroy();
    await ended;
  });

  it('an idle pipe is cut after the socket timeout (20 minutes; shortened here)', async () => {
    let brokerSide: net.Socket | null = null;
    await broker((s) => {
      brokerSide = s;
      s.on('data', () => undefined);
    });
    const f = await forwarder({ timeoutMs: 200 });
    const c = await connect(f.port);
    c.on('error', () => undefined);
    const ended = new Promise<void>((r) => c.once('close', () => r()));
    c.write('x');
    expect(await settle(() => brokerSide !== null)).toBe(true);
    await ended;
    expect(await settle(() => (brokerSide as unknown as net.Socket).destroyed)).toBe(true);
  });

  it('close() ends every open pipe and its listener: the handles are back to where they were', async () => {
    const brokerSides: net.Socket[] = [];
    await broker((s) => {
      brokerSides.push(s);
      s.on('data', () => undefined);
    });
    const before = handles();
    const f = await forwarder();
    const clients = await Promise.all([connect(f.port), connect(f.port), connect(f.port)]);
    for (const c of clients) {
      c.on('error', () => undefined);
      c.write(crypto.randomBytes(1000));
    }
    expect(await settle(() => brokerSides.length === 3)).toBe(true);
    expect(handles()).toBeGreaterThan(before);
    await f.close();
    fwd = null;
    for (const c of clients) c.destroy();
    expect(await settle(() => brokerSides.every((s) => s.destroyed) && handles() === before), `${handles()} handles, ${before} before`).toBe(true);
    // closed means closed: nobody is accepted any more
    await expect(connect(f.port)).rejects.toThrow(/ECONNREFUSED/);
    // and a second close is harmless
    await f.close();
  });
});
