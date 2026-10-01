import { createHash } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import net from 'node:net';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import { makeRng } from '../../shared/testHelpers';
import { forwardRequestHeaders } from './policy';
import { acceptKey, clientFrame, closePayload, FrameRelay, Liveness, proxyWebSocket, type ProxiedSocket, type ProxyWebSocketOptions, type WsLimits } from './ws';

async function listen(server: http.Server | net.Server): Promise<number> {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return (server.address() as AddressInfo).port;
}

interface Up {
  http: http.Server;
  wss: WebSocketServer;
  port: number;
  sockets: WebSocket[];
  received: Buffer[];
  pings: Buffer[];
  pongs: Buffer[];
  closes: number[];
  headers: http.IncomingHttpHeaders[];
}

async function startUpstream(o: { handleProtocols?: (p: Set<string>) => string | false; refuse?: number } = {}): Promise<Up> {
  const up: Up = { http: http.createServer(), wss: null as unknown as WebSocketServer, port: 0, sockets: [], received: [], pings: [], pongs: [], closes: [], headers: [] };
  up.wss = new WebSocketServer({ noServer: true, perMessageDeflate: true, maxPayload: 200 * 1024 * 1024, handleProtocols: o.handleProtocols });
  up.http.on('upgrade', (req, socket, head) => {
    up.headers.push(req.headers);
    if (o.refuse) {
      socket.end(`HTTP/1.1 ${o.refuse} Nope\r\nContent-Type: text/html\r\nSet-Cookie: a=b\r\nContent-Length: 0\r\n\r\n`);
      return;
    }
    up.wss.handleUpgrade(req, socket, head, (ws) => {
      up.sockets.push(ws);
      ws.on('message', (data: RawData, isBinary) => {
        const b = Buffer.isBuffer(data) ? data : Buffer.concat(data as Buffer[]);
        up.received.push(b);
        ws.send(b, { binary: isBinary });
      });
      ws.on('ping', (d) => up.pings.push(d));
      ws.on('pong', (d) => up.pongs.push(d));
      ws.on('close', (code) => up.closes.push(code));
    });
  });
  up.port = await listen(up.http);
  return up;
}

interface Front {
  url: string;
  server: http.Server;
  handles: ProxiedSocket[];
  clientData: number;
  ended: number;
}

async function startFront(port: number, extra: Partial<ProxyWebSocketOptions> & { limits?: Partial<WsLimits> } = {}): Promise<Front> {
  const f: Front = { url: '', server: http.createServer(), handles: [], clientData: 0, ended: 0 };
  f.server.on('upgrade', (req, socket, head) => {
    void proxyWebSocket({
      req,
      socket,
      head,
      host: '127.0.0.1',
      port,
      path: `/p/s${req.url}`,
      headers: { ...forwardRequestHeaders(req.headers, { upgrade: true }), host: 'halugraph.com', 'x-halugraph-workspace-key': 'K' },
      onClientData: () => f.clientData++,
      onOpen: (h) => f.handles.push(h),
      onEnd: () => f.ended++,
      ...extra,
    });
  });
  const p = await listen(f.server);
  f.url = `ws://127.0.0.1:${p}`;
  return f;
}

function open(url: string, protocols?: string[]): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, protocols, { maxPayload: 200 * 1024 * 1024 });
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
    ws.once('unexpected-response', (_req, res) => reject(Object.assign(new Error(`status ${res.statusCode}`), { status: res.statusCode, headers: res.headers })));
  });
}

function closed(ws: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve) => ws.once('close', (code, reason) => resolve({ code, reason: reason.toString() })));
}

async function stop(server: http.Server | net.Server): Promise<void> {
  (server as http.Server).closeAllConnections?.();
  await new Promise((r) => server.close(r));
}

describe.skipIf(process.platform === 'win32')('proxyWebSocket — cloud mode is Linux-only (spec §13)', () => {
  let up: Up;
  let front: Front;
  const clients: WebSocket[] = [];
  beforeEach(async () => {
    up = await startUpstream();
    front = await startFront(up.port);
  });
  afterEach(async () => {
    for (const c of clients.splice(0)) c.terminate();
    for (const s of up.sockets) s.terminate();
    up.wss.close();
    await stop(front.server);
    await stop(up.http);
  });

  it('a 2 MiB terminal paste arrives byte-exact, and comes back byte-exact', async () => {
    const ws = await open(`${front.url}/ws/terminal/abc?token=t`);
    clients.push(ws);
    const rng = makeRng(20261001); // seed 20261001
    const alphabet = 'abcdefghijklmnopqrstuvwxyz ü€😀\r\n\t{}[]';
    const chars = Array.from(alphabet);
    const parts: string[] = [];
    let bytes = 0;
    while (bytes < 2 * 1024 * 1024) {
      const c = rng.pick(chars);
      parts.push(c);
      bytes += Buffer.byteLength(c);
    }
    const text = parts.join('');
    const echoed = new Promise<Buffer>((resolve) => ws.once('message', (d) => resolve(d as Buffer)));
    ws.send(text);
    const back = await echoed;
    const want = createHash('sha256').update(text, 'utf8').digest('hex');
    expect(createHash('sha256').update(up.received[0]).digest('hex')).toBe(want);
    expect(createHash('sha256').update(back).digest('hex')).toBe(want);
    expect(front.clientData).toBeGreaterThan(0);
    expect(up.headers[0]['x-halugraph-workspace-key']).toBe('K');
    expect(up.headers[0].host).toBe('halugraph.com');
    expect(up.headers[0]['sec-websocket-extensions']).toBeUndefined();
    expect(up.headers[0].cookie).toBeUndefined();
  });

  it('many small binary frames in both directions, in order', async () => {
    const ws = await open(`${front.url}/ws`);
    clients.push(ws);
    const got: Buffer[] = [];
    const done = new Promise<void>((resolve) =>
      ws.on('message', (d) => {
        got.push(d as Buffer);
        if (got.length === 300) resolve();
      }),
    );
    for (let i = 0; i < 300; i++) ws.send(Buffer.from([i & 0xff, (i >> 8) & 0xff, 1, 2, 3]));
    await done;
    expect(got.map((b) => b[0] | (b[1] << 8))).toEqual(Array.from({ length: 300 }, (_, i) => i));
  });

  it('passes the subprotocol the workspace chose from those the browser offered', async () => {
    const up2 = await startUpstream({ handleProtocols: (p) => (p.has('b') ? 'b' : false) });
    const f2 = await startFront(up2.port);
    try {
      const ws = await open(`${f2.url}/ws`, ['a', 'b']);
      expect(ws.protocol).toBe('b');
      ws.terminate();
    } finally {
      for (const s of up2.sockets) s.terminate();
      up2.wss.close();
      await stop(f2.server);
      await stop(up2.http);
    }
  });

  it('pings both sides and swallows the pongs to its own pings', async () => {
    const up2 = await startUpstream();
    const f2 = await startFront(up2.port, { limits: { pingIntervalMs: 40 } });
    try {
      const ws = await open(`${f2.url}/ws`);
      const pings: Buffer[] = [];
      const pongs: Buffer[] = [];
      ws.on('ping', (d) => pings.push(d));
      ws.on('pong', (d) => pongs.push(d));
      await expect.poll(() => pings.length >= 2 && up2.pings.length >= 2).toBe(true);
      expect(pings[0].toString()).toBe('hlg-gateway');
      expect(up2.pings[0].toString()).toBe('hlg-gateway');
      // the browser's own ping still reaches the workspace, whose pong comes back
      ws.ping(Buffer.from('mine'));
      await expect.poll(() => pongs.map(String)).toContain('mine');
      expect(pongs.map(String)).not.toContain('hlg-gateway');
      expect(up2.pongs.map(String)).not.toContain('hlg-gateway');
      ws.terminate();
    } finally {
      for (const s of up2.sockets) s.terminate();
      up2.wss.close();
      await stop(f2.server);
      await stop(up2.http);
    }
  });

  describe('dead peers (two missed pongs, spec §13.6)', () => {
    /** A browser on a raw socket: the handshake, then whatever `act` does; it never answers a ping. */
    async function rawBrowser(port: number, act: (s: net.Socket) => void = () => {}) {
      const s = net.connect(port, '127.0.0.1');
      s.on('error', () => {});
      const key = Buffer.alloc(16, 2).toString('base64');
      s.write(`GET /ws HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
      let buf = Buffer.alloc(0);
      s.on('data', (d) => (buf = Buffer.concat([buf, d])));
      await expect.poll(() => buf.toString('latin1')).toContain('\r\n\r\n');
      expect(buf.toString('latin1')).toMatch(/^HTTP\/1\.1 101/);
      act(s);
      const pings = () => {
        let n = 0;
        for (let i = buf.indexOf('\r\n\r\n') + 4; i >= 0 && i < buf.length; i = buf.indexOf(0x89, i + 1)) if (buf[i] === 0x89) n++;
        return n;
      };
      return { s, pings, closed: new Promise<void>((r) => s.once('close', () => r())) };
    }

    it('a browser that answers no ping is cut after two missed pongs, and the workspace socket with it', async () => {
      const up2 = await startUpstream();
      const f2 = await startFront(up2.port, { limits: { pingIntervalMs: 40 } });
      try {
        const b = await rawBrowser(Number(new URL(f2.url).port));
        await b.closed;
        // it got at least two pings before it was given up
        expect(b.pings()).toBeGreaterThanOrEqual(2);
        await expect.poll(() => up2.closes).toEqual([1001]);
        await expect.poll(() => f2.ended).toBe(1);
      } finally {
        for (const s of up2.sockets) s.terminate();
        up2.wss.close();
        await stop(f2.server);
        await stop(up2.http);
      }
    });

    it('a workspace that answers no ping is cut after two missed pongs; the browser hears why', async () => {
      // a "workspace" that completes the handshake and then never answers anything
      const sockets: net.Socket[] = [];
      const raw = net.createServer((s) => {
        sockets.push(s);
        s.on('error', () => {});
        s.once('data', (d) => {
          const key = /sec-websocket-key: (\S+)/i.exec(d.toString())![1];
          s.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptKey(key)}\r\n\r\n`);
        });
      });
      const port = await listen(raw);
      const f2 = await startFront(port, { limits: { pingIntervalMs: 40 }, upstreamClosed: () => 4503 });
      try {
        const ws = await open(`${f2.url}/ws`);
        const c = closed(ws);
        const upstreamGone = new Promise<void>((r) => sockets[0].once('close', () => r()));
        expect((await c).code).toBe(4503);
        await upstreamGone;
        await expect.poll(() => f2.ended).toBe(1);
      } finally {
        for (const s of sockets) s.destroy();
        await stop(f2.server);
        await stop(raw);
      }
    });

    it('a peer that answers its pings — or keeps sending — stays open', async () => {
      const up2 = await startUpstream();
      const f2 = await startFront(up2.port, { limits: { pingIntervalMs: 40 } });
      try {
        const ws = await open(`${f2.url}/ws`); // the ws client answers pings itself
        let talking = true;
        const b = await rawBrowser(Number(new URL(f2.url).port), (s) => {
          // a masked text frame "hi" every 15 ms, never a pong
          const tick = () => {
            if (!talking || s.destroyed) return;
            s.write(Buffer.from([0x81, 0x82, 1, 2, 3, 4, 0x68 ^ 1, 0x69 ^ 2]));
            setTimeout(tick, 15);
          };
          tick();
        });
        await expect.poll(() => b.pings() >= 4 && up2.pings.length >= 8, { timeout: 5000 }).toBe(true);
        expect(ws.readyState).toBe(WebSocket.OPEN);
        expect(b.s.destroyed).toBe(false);
        expect(f2.ended).toBe(0);
        talking = false;
        ws.terminate();
        b.s.destroy();
      } finally {
        for (const s of up2.sockets) s.terminate();
        up2.wss.close();
        await stop(f2.server);
        await stop(up2.http);
      }
    });
  });

  it('a frame over the limit closes both sides with 1009', async () => {
    const up2 = await startUpstream();
    const f2 = await startFront(up2.port, { limits: { maxFrameBytes: 1024 } });
    try {
      const ws = await open(`${f2.url}/ws`);
      const c = closed(ws);
      ws.send(Buffer.alloc(1025));
      expect((await c).code).toBe(1009);
      await expect.poll(() => up2.closes).toContain(1009);
      expect(up2.received).toHaveLength(0);
    } finally {
      for (const s of up2.sockets) s.terminate();
      up2.wss.close();
      await stop(f2.server);
      await stop(up2.http);
    }
  });

  it('a frame over the limit from the workspace closes the browser with 1009', async () => {
    const up2 = await startUpstream();
    const f2 = await startFront(up2.port, { limits: { maxFrameBytes: 1024 } });
    try {
      const ws = await open(`${f2.url}/ws`);
      const c = closed(ws);
      up2.sockets[0].send(Buffer.alloc(5000));
      expect((await c).code).toBe(1009);
    } finally {
      for (const s of up2.sockets) s.terminate();
      up2.wss.close();
      await stop(f2.server);
      await stop(up2.http);
    }
  });

  it('the gateway closes with 4401 (browser) and 1001 (workspace)', async () => {
    const ws = await open(`${front.url}/ws`);
    const c = closed(ws);
    front.handles[0].close(4401, 'signed out');
    expect(await c).toEqual({ code: 4401, reason: 'signed out' });
    await expect.poll(() => up.closes).toContain(1001);
    await expect.poll(() => front.ended).toBe(1);
  });

  it('the session re-check closes with its code (4403)', async () => {
    const up2 = await startUpstream();
    let verdict: number | null = null;
    const f2 = await startFront(up2.port, { limits: { recheckIntervalMs: 30 }, recheck: async () => verdict });
    try {
      const ws = await open(`${f2.url}/ws`);
      const c = closed(ws);
      await new Promise((r) => setTimeout(r, 80));
      expect(ws.readyState).toBe(WebSocket.OPEN);
      verdict = 4403;
      expect((await c).code).toBe(4403);
    } finally {
      for (const s of up2.sockets) s.terminate();
      up2.wss.close();
      await stop(f2.server);
      await stop(up2.http);
    }
  });

  it('a workspace that stops: its close becomes 4503 for the browser; a dropped socket too', async () => {
    const up2 = await startUpstream();
    const f2 = await startFront(up2.port, { upstreamClosed: () => 4503 });
    try {
      const ws = await open(`${f2.url}/ws`);
      const c = closed(ws);
      up2.sockets[0].close(1001, 'bye');
      expect((await c).code).toBe(4503);
      const ws2 = await open(`${f2.url}/ws`);
      const c2 = closed(ws2);
      up2.sockets[1].terminate();
      expect((await c2).code).toBe(4503);
    } finally {
      for (const s of up2.sockets) s.terminate();
      up2.wss.close();
      await stop(f2.server);
      await stop(up2.http);
    }
  });

  it('a normal close from the workspace is relayed; a dropped socket is 1011', async () => {
    const ws = await open(`${front.url}/ws`);
    const c = closed(ws);
    up.sockets[0].close(1000, 'done');
    expect(await c).toEqual({ code: 1000, reason: 'done' });
    const ws2 = await open(`${front.url}/ws`);
    const c2 = closed(ws2);
    up.sockets[1].terminate();
    expect((await c2).code).toBe(1011);
  });

  it.each([4000, 4401, 4403, 4503, 4999])('a close code %s from the workspace becomes 1011: 4xxx codes are the gateway’s (spec §13.6)', async (code) => {
    const ws = await open(`${front.url}/ws`);
    const c = closed(ws);
    up.sockets[0].close(code, 'you were signed out');
    expect(await c).toEqual({ code: 1011, reason: 'the workspace closed the connection' });
    await expect.poll(() => front.ended).toBe(1);
  });

  it('the workspace answering the browser’s close with a 4xxx code: the browser gets 1011', async () => {
    const raw = net.createServer((s) => {
      s.on('error', () => {});
      let shook = false;
      s.on('data', (d) => {
        if (!shook) {
          shook = true;
          const key = /sec-websocket-key: (\S+)/i.exec(d.toString())![1];
          s.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptKey(key)}\r\n\r\n`);
          return;
        }
        // any frame from the gateway (the browser's close): answer with a close frame of code 4401
        if ((d[0] & 0x0f) === 8) s.end(Buffer.concat([Buffer.from([0x88, 0x02]), Buffer.from([4401 >> 8, 4401 & 0xff])]));
      });
    });
    const port = await listen(raw);
    const f2 = await startFront(port);
    try {
      const ws = await open(`${f2.url}/ws`);
      const c = closed(ws);
      ws.close(1000, 'tab closed');
      expect((await c).code).toBe(1011);
    } finally {
      await stop(f2.server);
      await stop(raw);
    }
  });

  it('the browser going away closes the workspace side', async () => {
    const ws = await open(`${front.url}/ws`);
    ws.close(1000, 'tab closed');
    await expect.poll(() => up.closes).toContain(1000);
    const ws2 = await open(`${front.url}/ws`);
    await expect.poll(() => up.sockets.length).toBe(2);
    ws2.terminate();
    await expect.poll(() => up.closes.length).toBe(2);
  });

  it('a refusal by the workspace keeps its 4xx status with the gateway\'s own body; other answers → 502', async () => {
    const up2 = await startUpstream({ refuse: 403 });
    const f2 = await startFront(up2.port);
    try {
      const err = (await open(`${f2.url}/ws/terminal/x`).catch((e: unknown) => e)) as { status: number; headers: http.IncomingHttpHeaders };
      expect(err.status).toBe(403);
      expect(err.headers['set-cookie']).toBeUndefined();
    } finally {
      up2.wss.close();
      await stop(f2.server);
      await stop(up2.http);
    }
  });

  it('a 401 refusal by the workspace → 502 (signed out is the gateway’s answer)', async () => {
    const up2 = await startUpstream({ refuse: 401 });
    const f2 = await startFront(up2.port);
    try {
      const err = (await open(`${f2.url}/ws/terminal/x`).catch((e: unknown) => e)) as { status: number };
      expect(err.status).toBe(502);
    } finally {
      up2.wss.close();
      await stop(f2.server);
      await stop(up2.http);
    }
  });

  it.each([
    ['a wrong Sec-WebSocket-Accept', (key: string) => `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptKey(key + 'x')}\r\n\r\n`],
    ['an extension', (key: string) => `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptKey(key)}\r\nSec-WebSocket-Extensions: permessage-deflate\r\n\r\n`],
    ['a protocol nobody offered', (key: string) => `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptKey(key)}\r\nSec-WebSocket-Protocol: evil\r\n\r\n`],
    ['a redirect', () => 'HTTP/1.1 302 Found\r\nLocation: https://evil.example/\r\nContent-Length: 0\r\n\r\n'],
  ])('a 101 with %s → 502', async (_name, answer) => {
    const raw = net.createServer((s) => {
      s.on('error', () => {});
      s.once('data', (d) => {
        const key = /sec-websocket-key: (\S+)/i.exec(d.toString())![1];
        s.write(answer(key));
      });
    });
    const port = await listen(raw);
    const f2 = await startFront(port);
    try {
      const err = (await open(`${f2.url}/ws`).catch((e: unknown) => e)) as { status: number; headers: http.IncomingHttpHeaders };
      expect(err.status).toBe(502);
      expect(err.headers.location).toBeUndefined();
    } finally {
      await stop(f2.server);
      await stop(raw);
    }
  });

  it('a workspace that does not answer the handshake → 504; one that cannot be reached → 502', async () => {
    const silent = net.createServer((s) => s.on('error', () => {}).resume());
    const port = await listen(silent);
    const f2 = await startFront(port, { limits: { handshakeTimeoutMs: 100 } });
    const dead = net.createServer();
    const deadPort = await listen(dead);
    await stop(dead);
    const f3 = await startFront(deadPort);
    try {
      expect(((await open(`${f2.url}/ws`).catch((e: unknown) => e)) as { status: number }).status).toBe(504);
      expect(((await open(`${f3.url}/ws`).catch((e: unknown) => e)) as { status: number }).status).toBe(502);
    } finally {
      await stop(f2.server);
      await stop(f3.server);
      await stop(silent);
    }
  });

  it('an unmasked frame from the browser is a protocol error (1002)', async () => {
    const port = Number(new URL(front.url).port);
    const s = net.connect(port, '127.0.0.1');
    const key = Buffer.alloc(16, 1).toString('base64');
    s.write(`GET /ws HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
    let buf = Buffer.alloc(0);
    s.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
    });
    await expect.poll(() => buf.toString('latin1')).toContain('\r\n\r\n');
    expect(buf.toString('latin1')).toMatch(/^HTTP\/1\.1 101/);
    s.write(Buffer.from([0x81, 0x02, 0x68, 0x69])); // "hi", not masked
    await expect.poll(() => buf.includes(Buffer.from([0x88]))).toBe(true);
    const idx = buf.indexOf(Buffer.from([0x88]), buf.indexOf('\r\n\r\n') + 4);
    expect(buf.readUInt16BE(idx + 2)).toBe(1002);
    s.destroy();
  });
});

describe('FrameRelay (frame boundaries)', () => {
  function collect() {
    const out: Buffer[] = [];
    const dest = { destroyed: false, write: (b: Buffer) => (out.push(Buffer.from(b)), true) } as unknown as import('node:stream').Duplex;
    return { out, dest };
  }
  it('forwards bytes split at random positions unchanged and injects only between frames (seed 7)', () => {
    const rng = makeRng(7);
    const frames: Buffer[] = [];
    for (let i = 0; i < 20; i++) {
      const len = rng.pick([0, 5, 125, 126, 300, 70000]);
      const payload = Buffer.alloc(len, i);
      const mask = Buffer.from([1, 2, 3, 4]);
      const masked = Buffer.from(payload.map((b, j) => b ^ mask[j & 3]));
      const lenBytes = len < 126 ? Buffer.from([0x80 | len]) : len < 65536 ? Buffer.from([0x80 | 126, len >> 8, len & 0xff]) : Buffer.concat([Buffer.from([0x80 | 127]), Buffer.from([0, 0, 0, 0, 0, (len >> 16) & 0xff, (len >> 8) & 0xff, len & 0xff])]);
      frames.push(Buffer.concat([Buffer.from([0x82]), lenBytes, mask, masked]));
    }
    const all = Buffer.concat(frames);
    const { out, dest } = collect();
    let dataFrames = 0;
    const r = new FrameRelay({ masked: true, maxFrameBytes: 1 << 20, dest, onDataFrame: () => dataFrames++, onControl: () => true, onViolation: (c) => { throw new Error(`violation ${c}`); } });
    let off = 0;
    while (off < all.length) {
      const n = 1 + rng.int(4000);
      r.push(all.subarray(off, off + n));
      off += n;
      if (rng.chance(0.3)) r.inject(Buffer.from('INJ'));
    }
    const joined = Buffer.concat(out);
    // remove the injected markers: what is left is exactly the input
    const parts: Buffer[] = [];
    let p = 0;
    let injected = 0;
    for (;;) {
      const i = joined.indexOf('INJ', p);
      if (i < 0) break;
      parts.push(joined.subarray(p, i));
      p = i + 3;
      injected++;
    }
    parts.push(joined.subarray(p));
    expect(Buffer.concat(parts).equals(all)).toBe(true);
    expect(dataFrames).toBe(20);
    expect(injected).toBeGreaterThan(0);
    // every injection sits on a frame boundary of the input
    const boundaries = new Set<number>([0]);
    let acc = 0;
    for (const f of frames) boundaries.add((acc += f.length));
    let consumed = 0;
    for (const part of parts.slice(0, -1)) {
      consumed += part.length;
      expect(boundaries.has(consumed)).toBe(true);
    }
  });
  it.each([
    ['reserved bits', Buffer.from([0xc2, 0x80, 0, 0, 0, 0]), 1002],
    ['an unknown opcode', Buffer.from([0x83, 0x80, 0, 0, 0, 0]), 1002],
    ['a fragmented control frame', Buffer.from([0x09, 0x80, 0, 0, 0, 0]), 1002],
    ['a long control frame', Buffer.concat([Buffer.from([0x89, 0x80 | 126, 0, 200]), Buffer.alloc(4)]), 1002],
    ['an unmasked frame from the browser', Buffer.from([0x82, 0x00]), 1002],
    ['a 2^63 length', Buffer.from([0x82, 0x80 | 127, 0x7f, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0, 0, 0, 0]), 1009],
  ])('%s → %i, nothing forwarded', (_n, bytes, code) => {
    const { out, dest } = collect();
    let got = 0;
    const r = new FrameRelay({ masked: true, maxFrameBytes: 1 << 20, dest, onDataFrame: () => {}, onControl: () => true, onViolation: (c) => (got = c) });
    r.push(bytes);
    expect(got).toBe(code);
    expect(out).toHaveLength(0);
  });
  it('control frames reach onControl unmasked; a close payload is readable', () => {
    const { out, dest } = collect();
    const seen: number[] = [];
    const r = new FrameRelay({ masked: true, maxFrameBytes: 1 << 20, dest, onDataFrame: () => {}, onControl: (f) => (seen.push(f.payload.readUInt16BE(0)), false), onViolation: () => {} });
    r.push(clientFrame(8, closePayload(4000, 'x')));
    expect(seen).toEqual([4000]);
    expect(out).toHaveLength(0);
  });
});

describe('Liveness (two missed pongs, spec §13.6)', () => {
  it('a side whose pings go unanswered is gone at the second tick after the first ping went out', () => {
    const l = new Liveness();
    expect(l.tick(0, false)).toBe(false); // the first interval: no ping was out yet (an idle browser is not dead)
    l.pingSent();
    expect(l.tick(0, false)).toBe(false); // one missed pong
    l.pingSent();
    expect(l.tick(0, false)).toBe(true); // two
  });
  it('anything heard from the side (a pong, data) starts the count again', () => {
    const l = new Liveness();
    for (let i = 0; i < 10; i++) {
      l.pingSent();
      if (i % 2 === 0) l.heard();
      expect(l.tick(i, false)).toBe(false);
    }
    l.pingSent();
    l.heard();
    expect(l.tick(0, false)).toBe(false);
    l.pingSent();
    expect(l.tick(0, false)).toBe(false);
    l.pingSent();
    expect(l.tick(0, false)).toBe(true);
  });
  it('a ping stuck behind a frame that no longer moves counts as missed; one behind a moving frame does not', () => {
    const stuck = new Liveness();
    expect(stuck.tick(100, true)).toBe(false);
    expect(stuck.tick(100, true)).toBe(false);
    expect(stuck.tick(100, true)).toBe(true);
    const moving = new Liveness();
    for (let i = 0; i < 10; i++) expect(moving.tick(100 + i * 1000, true)).toBe(false);
    // an unknown byte count never counts as stuck
    const unknown = new Liveness();
    for (let i = 0; i < 5; i++) expect(unknown.tick(null, true)).toBe(false);
  });
});
