/**
 * The WebSocket proxy from the browser to a workspace (spec §13.6), hand-rolled on node:http / node:net. The gateway
 * pipes frames and never re-frames them: each direction is parsed only far enough to know where a frame starts and
 * ends, so it can
 *   - refuse a frame over 64 MiB (close 1009 on both sides; the frame's header is never forwarded),
 *   - insert its own pings at a frame boundary (every 30 s on each side; Cloudflare cuts idle sockets at ~100 s) and
 *     swallow the pongs that answer them; a side that answers none of two pings (and sends nothing else) is gone
 *     (`Liveness`): both sockets close, so a dead browser does not hold a workspace socket (the workspace gets 1001)
 *     and a dead workspace does not hold a browser's (1011, or 4503 when the workspace is stopping),
 *   - close with its own codes: 4401 signed out, 4403 access removed, 4503 workspace stopping (`WS_CLOSE_*`); the
 *     range 4000–4999 belongs to the gateway, so a workspace's close frame with such a code reaches the browser as
 *     1011 (a workspace cannot make the UI believe it was signed out),
 *   - see client-to-server data frames (user activity on a terminal, spec §13.4).
 * No extension is negotiated (Sec-WebSocket-Extensions is never forwarded and a 101 that names one is refused), so a
 * frame with RSV bits is a protocol error. Payloads of data frames are forwarded as they arrive, with backpressure;
 * only control frames (≤ 125 bytes) are held whole.
 *
 * The upstream's 101 is checked: Sec-WebSocket-Accept must match the browser's key, a subprotocol must be one the
 * browser offered. A refusal (4xx) keeps its status with the gateway's own JSON body, except 401 (signed out is the
 * gateway's answer); anything else → 502.
 */
import { createHash, randomBytes } from 'node:crypto';
import http, { type IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';
import type { Duplex } from 'node:stream';

export const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
/** A frame over this many payload bytes closes the socket with 1009 (spec §13.6). */
export const MAX_FRAME_BYTES = 64 * 1024 * 1024;
/** The payload of the gateway's own pings (their pongs are swallowed). */
const PING_ID = Buffer.from('hlg-gateway');

export interface WsLimits {
  connectTimeoutMs: number;
  /** Until the workspace's 101. */
  handshakeTimeoutMs: number;
  maxFrameBytes: number;
  /** The gateway's pings on each side; a side silent for two of them after a ping is closed. */
  pingIntervalMs: number;
  /** How often `recheck` runs (the session, spec §13.3). */
  recheckIntervalMs: number;
  /** After a close frame, how long the other side has to answer before both sockets are destroyed. */
  closeGraceMs: number;
  maxResponseHeaderBytes: number;
}

export const DEFAULT_WS_LIMITS: WsLimits = {
  connectTimeoutMs: 5_000,
  handshakeTimeoutMs: 60_000,
  maxFrameBytes: MAX_FRAME_BYTES,
  pingIntervalMs: 30_000,
  recheckIntervalMs: 60_000,
  closeGraceMs: 5_000,
  maxResponseHeaderBytes: 16 * 1024,
};

export function acceptKey(key: string): string {
  return createHash('sha1').update(key + WS_GUID).digest('base64');
}

/** An unmasked frame (server → browser). Control payloads only (≤ 125 bytes). */
export function serverFrame(opcode: number, payload: Buffer): Buffer {
  if (payload.length > 125) throw new Error('control payload too large');
  return Buffer.concat([Buffer.from([0x80 | opcode, payload.length]), payload]);
}

/** A masked frame (gateway as the client → workspace). Control payloads only. */
export function clientFrame(opcode: number, payload: Buffer): Buffer {
  if (payload.length > 125) throw new Error('control payload too large');
  const mask = randomBytes(4);
  const masked = Buffer.alloc(payload.length);
  for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i & 3];
  return Buffer.concat([Buffer.from([0x80 | opcode, 0x80 | payload.length]), mask, masked]);
}

export function closePayload(code: number, reason: string): Buffer {
  let r = Buffer.from(reason, 'utf8');
  if (r.length > 123) r = r.subarray(0, 123);
  const b = Buffer.alloc(2 + r.length);
  b.writeUInt16BE(code, 0);
  r.copy(b, 2);
  return b;
}

/** Write a plain HTTP answer on a socket whose upgrade is refused, and close it. */
export function rejectUpgrade(socket: Duplex, status: number, body: unknown, headers: Record<string, string> = {}): void {
  if (socket.destroyed) return;
  const text = JSON.stringify(body);
  const reason = http.STATUS_CODES[status] ?? 'Error';
  const extra = Object.entries(headers)
    .map(([k, v]) => `${k}: ${v}\r\n`)
    .join('');
  socket.end(
    `HTTP/1.1 ${status} ${reason}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(text)}\r\n` +
      `Cache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n${extra}\r\n${text}`,
  );
  setTimeout(() => socket.destroy(), 1000).unref();
}

interface ControlFrame {
  opcode: number;
  /** Unmasked payload. */
  payload: Buffer;
  /** The frame as received (header + payload, still masked when it was). */
  raw: Buffer;
}

interface RelayOptions {
  /** Frames from this side must be masked (browser → gateway) or must not be (workspace → gateway). */
  masked: boolean;
  maxFrameBytes: number;
  dest: Duplex;
  onDataFrame(opcode: number): void;
  /** Return true to forward the control frame. */
  onControl(f: ControlFrame): boolean;
  onViolation(code: number, reason: string): void;
}

/** One direction: parses frame boundaries and forwards bytes (see the module header). */
export class FrameRelay {
  private hdr: Buffer = Buffer.alloc(0);
  private state: 'header' | 'payload' | 'control' = 'header';
  private remaining = 0;
  private ctrl: { opcode: number; len: number; mask: Buffer | null; header: Buffer; chunks: Buffer[]; got: number } | null = null;
  private pending: { frame: Buffer; onSent?: () => void }[] = [];
  stopped = false;

  constructor(private readonly o: RelayOptions) {}

  /** The destination is between two frames (an injected frame would not split one). */
  atBoundary(): boolean {
    return this.state !== 'payload';
  }

  /** Send a frame of the gateway's own at the next boundary; `onSent` once it was handed to the destination. */
  inject(frame: Buffer, onSent?: () => void): void {
    if (this.o.dest.destroyed) return;
    if (this.atBoundary()) {
      this.o.dest.write(frame);
      onSent?.();
    } else this.pending.push({ frame, onSent });
  }

  /** A frame of the gateway's own waits for the end of the frame in flight. */
  hasPending(): boolean {
    return this.pending.length > 0;
  }

  private flushPending(): void {
    const list = this.pending;
    this.pending = [];
    for (const p of list) {
      this.o.dest.write(p.frame);
      p.onSent?.();
    }
  }

  private headerLength(): number {
    if (this.hdr.length < 2) return 2;
    const len7 = this.hdr[1] & 0x7f;
    return 2 + (len7 === 126 ? 2 : len7 === 127 ? 8 : 0) + (this.hdr[1] & 0x80 ? 4 : 0);
  }

  private violation(code: number, reason: string): void {
    this.stopped = true;
    this.o.onViolation(code, reason);
  }

  push(chunk: Buffer): void {
    let off = 0;
    while (off < chunk.length && !this.stopped) {
      if (this.state === 'header') {
        let need = this.headerLength();
        while (this.hdr.length < need && off < chunk.length) {
          const take = Math.min(need - this.hdr.length, chunk.length - off);
          this.hdr = Buffer.concat([this.hdr, chunk.subarray(off, off + take)]);
          off += take;
          need = this.headerLength();
        }
        if (this.hdr.length < need) return;
        this.onHeader();
      } else if (this.state === 'payload') {
        const n = Math.min(this.remaining, chunk.length - off);
        this.o.dest.write(chunk.subarray(off, off + n));
        this.remaining -= n;
        off += n;
        if (this.remaining === 0) {
          this.state = 'header';
          this.flushPending();
        }
      } else {
        const c = this.ctrl!;
        const n = Math.min(c.len - c.got, chunk.length - off);
        c.chunks.push(chunk.subarray(off, off + n));
        c.got += n;
        off += n;
        if (c.got === c.len) this.finishControl();
      }
    }
  }

  private onHeader(): void {
    const h = this.hdr;
    this.hdr = Buffer.alloc(0);
    const fin = (h[0] & 0x80) !== 0;
    const rsv = h[0] & 0x70;
    const opcode = h[0] & 0x0f;
    const masked = (h[1] & 0x80) !== 0;
    const len7 = h[1] & 0x7f;
    let len: number;
    if (len7 === 126) len = h.readUInt16BE(2);
    else if (len7 === 127) {
      const big = h.readBigUInt64BE(2);
      len = big > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(big);
    } else len = len7;
    if (rsv !== 0) return this.violation(1002, 'reserved bits set');
    if (masked !== this.o.masked) return this.violation(1002, masked ? 'masked frame from the server' : 'unmasked frame from the client');
    if (![0, 1, 2, 8, 9, 10].includes(opcode)) return this.violation(1002, 'unknown opcode');
    if (len > this.o.maxFrameBytes) return this.violation(1009, 'frame too large');
    if (opcode >= 8) {
      if (!fin || len > 125) return this.violation(1002, 'invalid control frame');
      this.ctrl = { opcode, len, mask: masked ? h.subarray(h.length - 4) : null, header: h, chunks: [], got: 0 };
      this.state = 'control';
      if (len === 0) this.finishControl();
      return;
    }
    this.o.onDataFrame(opcode);
    this.o.dest.write(h);
    this.remaining = len;
    if (len > 0) this.state = 'payload';
    else this.flushPending();
  }

  private finishControl(): void {
    const c = this.ctrl!;
    this.ctrl = null;
    this.state = 'header';
    const rawPayload = Buffer.concat(c.chunks);
    const payload = Buffer.from(rawPayload);
    if (c.mask) for (let i = 0; i < payload.length; i++) payload[i] ^= c.mask[i & 3];
    const raw = Buffer.concat([c.header, rawPayload]);
    if (this.o.onControl({ opcode: c.opcode, payload, raw }) && !this.o.dest.destroyed) this.o.dest.write(raw);
    this.flushPending();
  }
}

/** A proxied WebSocket, as the gateway's registry sees it. */
export interface ProxiedSocket {
  /** Close both sides: the browser gets `code` / `reason`, the workspace 1001. */
  close(code: number, reason: string): void;
  readonly closed: boolean;
}

export interface ProxyWebSocketOptions {
  /** The browser's upgrade request and socket (`head`: bytes after its headers). */
  req: IncomingMessage;
  socket: Duplex;
  head: Buffer;
  host: string;
  port: number;
  /** Upstream path + query. */
  path: string;
  /** Upstream request headers (allowlisted for an upgrade, with the workspace key and Host). */
  headers: Record<string, string>;
  limits?: Partial<WsLimits>;
  /** A client-to-server data frame (user activity). */
  onClientData?(): void;
  /** Run every `recheckIntervalMs`: a close code (4401, 4403) ends the socket, null keeps it. */
  recheck?(): Promise<number | null>;
  /** The workspace closed or dropped the socket: a close code to give the browser instead (4503), or null. */
  upstreamClosed?(): number | null;
  /** The socket is open (101 sent to the browser). */
  onOpen?(s: ProxiedSocket): void;
  /** The socket is gone (called once, also after a refused handshake). */
  onEnd?(): void;
  log?: (line: string) => void;
}

const CLOSE_REASONS: Record<number, string> = {
  1001: 'going away',
  1002: 'protocol error',
  1009: 'frame too large',
  1011: 'the workspace closed the connection',
  4401: 'signed out',
  4403: 'access removed',
  4503: 'workspace stopping',
};

/** Proxy one WebSocket (see the module header). Resolves 'open' or 'refused' once the handshake is decided. */
export function proxyWebSocket(o: ProxyWebSocketOptions): Promise<'open' | 'refused'> {
  const limits = { ...DEFAULT_WS_LIMITS, ...o.limits };
  const client = o.socket;
  let ended = false;
  const end = () => {
    if (ended) return;
    ended = true;
    o.onEnd?.();
  };
  return new Promise((resolve) => {
    const key = o.req.headers['sec-websocket-key'];
    const offered = String(o.req.headers['sec-websocket-protocol'] ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    let decided = false;
    const refuse = (status: number, error: string) => {
      if (decided) return;
      decided = true;
      clearTimeout(connectTimer);
      clearTimeout(handshakeTimer);
      up.destroy();
      rejectUpgrade(client, status, { error });
      end();
      resolve('refused');
    };
    if (typeof key !== 'string' || !/^[A-Za-z0-9+/]{22}==$/.test(key)) {
      rejectUpgrade(client, 400, { error: 'invalid WebSocket handshake' });
      end();
      resolve('refused');
      return;
    }
    const up = http.request({
      host: o.host,
      port: o.port,
      method: 'GET',
      path: o.path,
      headers: o.headers,
      agent: false,
      setHost: false,
      maxHeaderSize: limits.maxResponseHeaderBytes,
    });
    const connectTimer = setTimeout(() => refuse(502, 'could not reach your workspace in time'), limits.connectTimeoutMs);
    const handshakeTimer = setTimeout(() => refuse(504, 'your workspace did not answer in time'), limits.handshakeTimeoutMs);
    up.on('socket', (s: Socket) => {
      if (s.connecting) s.once('connect', () => clearTimeout(connectTimer));
      else clearTimeout(connectTimer);
    });
    up.on('error', () => refuse(502, 'could not reach your workspace'));
    client.on('error', () => {});
    client.once('close', () => {
      if (!decided) {
        decided = true;
        clearTimeout(connectTimer);
        clearTimeout(handshakeTimer);
        up.destroy();
        end();
        resolve('refused');
      }
    });
    up.on('response', (res) => {
      res.resume();
      const s = res.statusCode ?? 502;
      // a 401 is the gateway's own answer (signed out): a workspace never says it (spec §13.6)
      const kept = s >= 400 && s < 500 && s !== 401;
      refuse(kept ? s : 502, kept ? 'the workspace refused the connection' : 'the workspace sent an invalid answer');
    });
    up.on('upgrade', (res: IncomingMessage, upSocket: Socket, upHead: Buffer) => {
      if (decided) {
        upSocket.destroy();
        return;
      }
      const proto = res.headers['sec-websocket-protocol'];
      const ok =
        res.statusCode === 101 &&
        String(res.headers.upgrade ?? '').toLowerCase() === 'websocket' &&
        res.headers['sec-websocket-accept'] === acceptKey(key) &&
        res.headers['sec-websocket-extensions'] === undefined &&
        (proto === undefined || offered.includes(proto));
      if (!ok) {
        upSocket.destroy();
        refuse(502, 'the workspace sent an invalid answer');
        return;
      }
      decided = true;
      clearTimeout(connectTimer);
      clearTimeout(handshakeTimer);
      if (client.destroyed) {
        upSocket.destroy();
        end();
        resolve('refused');
        return;
      }
      client.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptKey(key)}\r\n` +
          (proto !== undefined ? `Sec-WebSocket-Protocol: ${proto}\r\n` : '') +
          '\r\n',
      );
      const handle = relay(o, limits, client, upSocket, end);
      resolve('open');
      o.onOpen?.(handle);
      if (o.head.length > 0) handle.fromClient(o.head);
      if (upHead.length > 0) handle.fromUpstream(upHead);
    });
    up.end();
  });
}

/**
 * Whether one side of a proxied socket still answers (spec §13.6: two missed pongs, 60 s). Anything that side sends
 * counts as an answer (a pong, data — a peer in the middle of a long frame cannot pong). Checked at each ping tick:
 * a side misses a tick when a ping of the gateway went out to it and nothing came back since, or when the ping waits
 * behind a frame that no longer moves (the peer stopped reading); two missed ticks in a row → gone.
 */
export class Liveness {
  private heardSince = false;
  private pingOut = false;
  private missed = 0;
  private lastDispatched: number | null = null;

  /** Bytes arrived from this side. */
  heard(): void {
    this.heardSince = true;
    this.pingOut = false;
  }

  /** A ping of the gateway was handed to this side's socket. */
  pingSent(): void {
    this.pingOut = true;
  }

  /** One ping interval passed → true when the side is gone. `dispatched`: bytes the socket handed on so far. */
  tick(dispatched: number | null, pingWaiting: boolean): boolean {
    const moved = dispatched === null || this.lastDispatched === null || dispatched !== this.lastDispatched;
    this.lastDispatched = dispatched;
    if (this.heardSince) this.missed = 0;
    else if (this.pingOut || (pingWaiting && !moved)) this.missed++;
    this.heardSince = false;
    return this.missed >= 2;
  }
}

/** Bytes a socket handed to the kernel so far (`bytesWritten` counts queued ones too); null when unknown. */
function dispatched(s: Duplex): number | null {
  const sock = s as Partial<Socket>;
  return typeof sock.bytesWritten === 'number' && typeof sock.writableLength === 'number' ? sock.bytesWritten - sock.writableLength : null;
}

function relay(o: ProxyWebSocketOptions, limits: WsLimits, client: Duplex, upstream: Socket, end: () => void): ProxiedSocket & { fromClient(b: Buffer): void; fromUpstream(b: Buffer): void } {
  let closed = false;
  let clientCloseSeen = false;
  let upstreamCloseSeen = false;
  const timers: NodeJS.Timeout[] = [];
  let graceTimer: NodeJS.Timeout | null = null;
  upstream.setNoDelay(true);
  (client as Socket).setNoDelay?.(true);
  (client as Socket).setTimeout?.(0);

  const cleanup = () => {
    if (closed) return;
    closed = true;
    for (const t of timers) clearInterval(t);
    if (graceTimer) clearTimeout(graceTimer);
    end();
  };
  const destroyBoth = () => {
    client.destroy();
    upstream.destroy();
    cleanup();
  };
  const startGrace = () => {
    if (graceTimer) return;
    graceTimer = setTimeout(destroyBoth, limits.closeGraceMs);
    graceTimer.unref();
  };
  const reason = (code: number) => CLOSE_REASONS[code] ?? '';
  /** The workspace's close frame as the browser gets it: codes 4000–4999 are the gateway's own (4401, 4403, 4503) → 1011. */
  const closeForBrowser = (f: ControlFrame): Buffer => {
    const code = f.payload.length >= 2 ? f.payload.readUInt16BE(0) : null;
    return code !== null && code >= 4000 && code <= 4999 ? serverFrame(8, closePayload(1011, reason(1011))) : f.raw;
  };

  /** Gateway-initiated close of both sides. */
  const closeBoth = (clientCode: number, upstreamCode = 1001) => {
    if (closed || (c2u.stopped && u2c.stopped && graceTimer)) return;
    c2u.stopped = true;
    u2c.stopped = true;
    if (u2c.atBoundary() && !client.destroyed) {
      client.write(serverFrame(8, closePayload(clientCode, reason(clientCode))));
      client.end();
    } else client.destroy();
    if (c2u.atBoundary() && !upstream.destroyed) {
      upstream.write(clientFrame(8, closePayload(upstreamCode, reason(upstreamCode))));
      upstream.end();
    } else upstream.destroy();
    startGrace();
  };

  const c2u: FrameRelay = new FrameRelay({
    masked: true,
    maxFrameBytes: limits.maxFrameBytes,
    dest: upstream,
    onDataFrame: () => o.onClientData?.(),
    onControl: (f) => {
      if (f.opcode === 10 && f.payload.equals(PING_ID)) return false;
      if (f.opcode === 8) {
        clientCloseSeen = true;
        if (upstreamCloseSeen) {
          upstream.write(f.raw);
          upstream.end();
          client.end();
          startGrace();
          return false;
        }
        startGrace();
      }
      return true;
    },
    onViolation: (code) => closeBoth(code, code),
  });
  const u2c: FrameRelay = new FrameRelay({
    masked: false,
    maxFrameBytes: limits.maxFrameBytes,
    dest: client,
    onDataFrame: () => {},
    onControl: (f) => {
      if (f.opcode === 10 && f.payload.equals(PING_ID)) return false;
      if (f.opcode === 8) {
        upstreamCloseSeen = true;
        const replacement = o.upstreamClosed?.() ?? null;
        if (replacement !== null && !clientCloseSeen) {
          // the browser hears why (4503); its answering close goes on to the workspace (c2u above)
          client.write(serverFrame(8, closePayload(replacement, reason(replacement))));
          startGrace();
          return false;
        }
        if (clientCloseSeen) {
          client.write(closeForBrowser(f));
          client.end();
          upstream.end();
          startGrace();
          return false;
        }
        startGrace();
        const relayed = closeForBrowser(f);
        if (relayed !== f.raw) {
          client.write(relayed);
          return false;
        }
      }
      return true;
    },
    onViolation: (code) => closeBoth(code === 1009 ? 1009 : 1011, code),
  });

  const clientLive = new Liveness();
  const upstreamLive = new Liveness();
  const pump = (src: Duplex, dest: Duplex, r: FrameRelay, live: Liveness) => (chunk: Buffer) => {
    live.heard();
    r.push(chunk);
    if ((dest as Socket).writableNeedDrain && !src.isPaused()) {
      src.pause();
      dest.once('drain', () => src.resume());
    }
  };
  const fromClient = pump(client, upstream, c2u, clientLive);
  const fromUpstream = pump(upstream, client, u2c, upstreamLive);
  client.on('data', fromClient);
  upstream.on('data', fromUpstream);
  client.resume();
  upstream.resume();
  upstream.on('error', () => {});
  client.on('error', () => {});

  // The browser or the workspace went away ('end' too: the HTTP server's sockets allow half-open connections, so a
  // browser's FIN alone never fires 'close').
  let clientGone = false;
  let upstreamGone = false;
  const onClientGone = () => {
    if (clientGone) return;
    clientGone = true;
    if (!client.destroyed) client.end();
    if (!upstream.destroyed) {
      if (!clientCloseSeen && !c2u.stopped && c2u.atBoundary()) {
        upstream.write(clientFrame(8, closePayload(1001, reason(1001))));
        upstream.end();
      } else if (!c2u.atBoundary()) upstream.destroy();
      else upstream.end();
    }
    startGrace();
  };
  const onUpstreamGone = () => {
    if (upstreamGone) return;
    upstreamGone = true;
    if (!upstream.destroyed) upstream.end();
    if (!client.destroyed) {
      if (!upstreamCloseSeen && !u2c.stopped && u2c.atBoundary()) {
        const code = o.upstreamClosed?.() ?? 1011;
        client.write(serverFrame(8, closePayload(code, reason(code))));
        client.end();
      } else if (!u2c.atBoundary()) client.destroy();
      else client.end();
    }
    startGrace();
  };
  const onBothClosed = () => {
    if (client.destroyed && upstream.destroyed) cleanup();
  };
  client.on('end', onClientGone);
  client.on('close', () => {
    onClientGone();
    onBothClosed();
  });
  upstream.on('end', onUpstreamGone);
  upstream.on('close', () => {
    onUpstreamGone();
    onBothClosed();
  });

  if (limits.pingIntervalMs > 0) {
    const t = setInterval(() => {
      if (closed || c2u.stopped) return;
      // a peer that answered none of two pings (and sent nothing else) is gone: cut it, so a dead browser does not hold
      // a workspace socket (and a dead workspace a browser's) until TCP gives up
      if (clientLive.tick(dispatched(client), u2c.hasPending())) {
        o.log?.('gateway: a browser stopped answering WebSocket pings; closed');
        closeBoth(1001, 1001);
        client.destroy();
        return;
      }
      if (upstreamLive.tick(dispatched(upstream), c2u.hasPending())) {
        o.log?.('gateway: a workspace stopped answering WebSocket pings; closed');
        closeBoth(o.upstreamClosed?.() ?? 1011, 1001);
        upstream.destroy();
        return;
      }
      if (!u2c.hasPending()) u2c.inject(serverFrame(9, PING_ID), () => clientLive.pingSent());
      if (!c2u.hasPending()) c2u.inject(clientFrame(9, PING_ID), () => upstreamLive.pingSent());
    }, limits.pingIntervalMs);
    t.unref();
    timers.push(t);
  }
  if (o.recheck && limits.recheckIntervalMs > 0) {
    let checking = false;
    const t = setInterval(() => {
      if (closed || checking) return;
      checking = true;
      o.recheck!()
        .then((code) => {
          if (code !== null) closeBoth(code);
        })
        .catch(() => {})
        .finally(() => {
          checking = false;
        });
    }, limits.recheckIntervalMs);
    t.unref();
    timers.push(t);
  }

  return {
    get closed() {
      return closed || c2u.stopped;
    },
    close: (code: number) => closeBoth(code),
    fromClient,
    fromUpstream,
  };
}
