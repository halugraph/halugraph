/**
 * The broker's control socket (spec §13.1, §13.17 The broker): one request per connection, a line ≤ 4 MiB, the
 * socket 0660 in a 0750 folder (also under the unit's UMask=0077), a stale socket replaced, a live one refused,
 * `stopping()` refuses busy, `close()` removes the socket. A stub broker answers (the real one is broker.ts's
 * `AiBroker.control`).
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { encodeControlAnswer } from './protocol';
import { startControlServer, type ControlServer } from './control';

const MIB = 1024 * 1024;
const linuxOnly = process.platform === 'win32';

/** Send `data` on a new connection; resolve everything the server sent until it closed (and whether it ended cleanly). */
function exchange(p: string, data: string | Buffer, o: { end?: boolean } = {}): Promise<{ text: string; ended: boolean }> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ path: p, allowHalfOpen: true });
    const chunks: Buffer[] = [];
    let ended = false;
    sock.on('connect', () => {
      sock.write(data);
      if (o.end) sock.end();
    });
    sock.on('data', (c: Buffer) => chunks.push(c));
    sock.on('end', () => {
      ended = true;
      sock.end();
    });
    sock.on('close', () => resolve({ text: Buffer.concat(chunks).toString('utf8'), ended }));
    sock.on('error', (e) => {
      if ((e as NodeJS.ErrnoException).code === 'EPIPE' || (e as NodeJS.ErrnoException).code === 'ECONNRESET') return;
      reject(e);
    });
  });
}

function stubBroker() {
  const b = {
    lines: [] as string[],
    fail: null as Error | null,
    async control(line: string): Promise<string> {
      b.lines.push(line);
      if (b.fail) throw b.fail;
      return encodeControlAnswer({ protocol: 1, version: '0.7.0', state: { on: true }, model: 'gemini-3.8-flash', day: '2026-10-11' });
    },
  };
  return b;
}

describe.skipIf(linuxOnly)('the control socket (spec §13.1) — cloud mode is Linux-only (spec §13)', () => {
  let dir: string;
  let sockPath: string;
  let server: ControlServer | null = null;
  const logs: string[] = [];

  beforeEach(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg ai control ü-'));
    sockPath = path.join(dir, 'run', 'halugraph-ai', 'control.sock');
    logs.length = 0;
  });
  afterEach(async () => {
    await server?.close();
    server = null;
    await fsp.rm(dir, { recursive: true, force: true });
  });

  it('one request per connection: the first line is answered, the rest ignored, then the broker closes', async () => {
    const broker = stubBroker();
    server = await startControlServer({ path: sockPath, broker, log: (l) => logs.push(l) });
    const r = await exchange(sockPath, '{"verb":"hello"}\n{"verb":"overview"}\n');
    expect(broker.lines).toEqual(['{"verb":"hello"}']);
    expect(r.ended).toBe(true);
    expect(r.text.endsWith('\n')).toBe(true);
    expect(r.text.trimEnd().split('\n')).toHaveLength(1);
    expect(JSON.parse(r.text)).toMatchObject({ ok: true, protocol: 1 });
  });

  it('the line may arrive in pieces', async () => {
    const broker = stubBroker();
    server = await startControlServer({ path: sockPath, broker });
    const answer = await new Promise<string>((resolve, reject) => {
      const sock = net.createConnection(sockPath);
      const chunks: Buffer[] = [];
      sock.on('connect', () => {
        sock.write('{"verb":');
        setTimeout(() => sock.write('"hello"}\n'), 30);
      });
      sock.on('data', (c: Buffer) => chunks.push(c));
      sock.on('close', () => resolve(Buffer.concat(chunks).toString('utf8')));
      sock.on('error', reject);
    });
    expect(JSON.parse(answer)).toMatchObject({ ok: true });
    expect(broker.lines).toEqual(['{"verb":"hello"}']);
  });

  it('a line over 4 MiB → refused (request) and closed; the broker never sees it', async () => {
    const broker = stubBroker();
    server = await startControlServer({ path: sockPath, broker });
    const big = JSON.stringify({ verb: 'sync', workspaces: [], pad: 'x'.repeat(4 * MIB) }) + '\n';
    const r = await exchange(sockPath, big);
    expect(JSON.parse(r.text)).toEqual({ ok: false, code: 'request', error: expect.stringMatching(/4 MiB/) });
    expect(broker.lines).toEqual([]);
  });

  it('exactly 4 MiB of line is still read (then checked like any line)', async () => {
    const broker = stubBroker();
    server = await startControlServer({ path: sockPath, broker });
    const base = '{"verb":"hello","pad":""}';
    const line = base.replace('""', JSON.stringify('x'.repeat(4 * MIB - base.length)));
    expect(Buffer.byteLength(line)).toBe(4 * MIB);
    const r = await exchange(sockPath, line + '\n');
    // read whole: refused for its unknown field by the protocol check, not for its size
    expect(JSON.parse(r.text)).toEqual({ ok: false, code: 'request', error: expect.stringMatching(/unknown field/) });
  });

  it.each([
    ['not JSON', 'hello'],
    ['an unknown verb', '{"verb":"attach"}'],
    ['a field too many', '{"verb":"hello","x":1}'],
    ['a workspace key instead of an AI key', JSON.stringify({ verb: 'sync', workspaces: [{ userId: 1, login: 'a', seq: 1, aiKey: 'k'.repeat(40), budgetMicroUsd: 0 }] })],
  ])('%s → {ok: false, code: request}; the broker is not asked', async (_what, line) => {
    const broker = stubBroker();
    server = await startControlServer({ path: sockPath, broker });
    const r = await exchange(sockPath, line + '\n');
    expect(JSON.parse(r.text)).toMatchObject({ ok: false, code: 'request' });
    expect(broker.lines).toEqual([]);
  });

  it('a broker that throws → {ok: false, code: failed}, logged; the next connection is served', async () => {
    const broker = stubBroker();
    broker.fail = new Error('boom');
    server = await startControlServer({ path: sockPath, broker, log: (l) => logs.push(l) });
    expect(JSON.parse((await exchange(sockPath, '{"verb":"hello"}\n')).text)).toMatchObject({ ok: false, code: 'failed' });
    expect(logs.join('\n')).toMatch(/boom/);
    broker.fail = null;
    expect(JSON.parse((await exchange(sockPath, '{"verb":"hello"}\n')).text)).toMatchObject({ ok: true });
  });

  it('a connection that sends nothing is closed after the line timeout; one that closes early is dropped', async () => {
    const broker = stubBroker();
    server = await startControlServer({ path: sockPath, broker, lineTimeoutMs: 100 });
    const silent = await exchange(sockPath, '');
    expect(silent.text).toBe('');
    const early = await exchange(sockPath, '{"verb":"hel', { end: true });
    expect(early.text).toBe('');
    expect(broker.lines).toEqual([]);
  });

  it('stopping() refuses every request busy (the broker drains)', async () => {
    const broker = stubBroker();
    server = await startControlServer({ path: sockPath, broker });
    server.stopping();
    expect(JSON.parse((await exchange(sockPath, '{"verb":"hello"}\n')).text)).toEqual({ ok: false, code: 'busy', error: expect.stringMatching(/stopping/) });
    expect(broker.lines).toEqual([]);
  });

  it('the socket is 0660 and its folder 0750, also under UMask=0077', async () => {
    const old = process.umask(0o077);
    try {
      server = await startControlServer({ path: sockPath, broker: stubBroker() });
    } finally {
      process.umask(old);
    }
    expect(fs.lstatSync(sockPath).isSocket()).toBe(true);
    expect(fs.lstatSync(sockPath).mode & 0o777).toBe(0o660);
    expect(fs.lstatSync(path.dirname(sockPath)).mode & 0o777).toBe(0o750);
  });

  it('a stale socket that answers nobody is replaced', async () => {
    await fsp.mkdir(path.dirname(sockPath), { recursive: true });
    // a socket file left by a killed broker: bound under another name, hard-linked to the path, then closed (libuv
    // unlinks only the name it bound) — a socket file nothing listens on
    const copy = path.join(dir, 'bound.sock');
    const dead = net.createServer();
    await new Promise<void>((r) => dead.listen(copy, () => r()));
    await fsp.link(copy, sockPath);
    await new Promise<void>((r) => dead.close(() => r()));
    expect(fs.lstatSync(sockPath).isSocket()).toBe(true);
    const broker = stubBroker();
    server = await startControlServer({ path: sockPath, broker });
    expect(JSON.parse((await exchange(sockPath, '{"verb":"hello"}\n')).text)).toMatchObject({ ok: true });
  });

  it('a socket that answers → "another broker is running"; a regular file is never removed', async () => {
    const first = await startControlServer({ path: sockPath, broker: stubBroker() });
    try {
      await expect(startControlServer({ path: sockPath, broker: stubBroker() })).rejects.toThrow(/another halugraph AI broker is running/);
      // the first one still serves
      expect(JSON.parse((await exchange(sockPath, '{"verb":"hello"}\n')).text)).toMatchObject({ ok: true });
    } finally {
      await first.close();
    }
    await fsp.writeFile(sockPath, 'not a socket');
    await expect(startControlServer({ path: sockPath, broker: stubBroker() })).rejects.toThrow(/not a socket/);
    expect(await fsp.readFile(sockPath, 'utf8')).toBe('not a socket');
  });

  it('past maxConnections (64) the next connection is refused busy before its line reaches the broker; the open ones are kept', async () => {
    const broker = stubBroker();
    server = await startControlServer({ path: sockPath, broker, maxConnections: 2, lineTimeoutMs: 60_000 });
    const idle: net.Socket[] = [];
    try {
      for (let i = 0; i < 2; i++) {
        const sock = net.createConnection(sockPath);
        sock.on('error', () => undefined);
        await new Promise<void>((r) => sock.once('connect', () => r()));
        idle.push(sock);
      }
      // until the server counted both (a connection it had not counted yet is served like any)
      let busy: Record<string, unknown> | null = null;
      for (let i = 0; i < 200 && !busy; i++) {
        const before = broker.lines.length;
        const a = JSON.parse((await exchange(sockPath, '{"verb":"hello"}\n')).text) as Record<string, unknown>;
        if (a.ok === false) {
          busy = a;
          expect(broker.lines.length).toBe(before);
        }
      }
      expect(busy).toMatchObject({ ok: false, code: 'busy', error: 'the halugraph AI service has too many connections' });
      // the open ones still hold their place: a line on one of them is answered
      const answer = new Promise<string>((resolve) => {
        const parts: Buffer[] = [];
        idle[0].on('data', (c: Buffer) => parts.push(c));
        idle[0].on('close', () => resolve(Buffer.concat(parts).toString('utf8')));
      });
      idle[0].write('{"verb":"hello"}\n');
      expect(JSON.parse(await answer)).toMatchObject({ ok: true });
    } finally {
      for (const sock of idle) sock.destroy();
    }
  });

  it('close() removes the socket and cuts open connections', async () => {
    const broker = stubBroker();
    server = await startControlServer({ path: sockPath, broker, lineTimeoutMs: 60_000 });
    const open = net.createConnection(sockPath);
    await new Promise<void>((r) => open.on('connect', () => r()));
    const closed = new Promise<void>((r) => open.on('close', () => r()));
    open.on('error', () => {});
    await server.close();
    server = null;
    await closed;
    expect(fs.existsSync(sockPath)).toBe(false);
  });
});
