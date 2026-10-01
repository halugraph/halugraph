import http from 'node:http';
import WebSocket from 'ws';
import type { WsMessage } from '../shared/api';
import type { ServerState } from '../shared/types';
import { attachWebSocket, type WsHub, type WsHubOptions } from './ws';

interface Harness {
  server: http.Server;
  port: number;
  hub: WsHub;
  builds: () => number;
  /** When the hub built each state (once per broadcast, on the server side). */
  stateTimes: number[];
  close(): Promise<void>;
}

const harnesses: Harness[] = [];
afterEach(async () => {
  await Promise.all(harnesses.splice(0).map((h) => h.close()));
});

async function setup(extra: Partial<WsHubOptions> = {}): Promise<Harness> {
  const server = http.createServer((_req, res) => res.end('plain http'));
  let port = 0;
  let builds = 0;
  const stateTimes: number[] = [];
  const hub = attachWebSocket(server, {
    getState: () => {
      builds++;
      stateTimes.push(Date.now());
      return { pendingEvents: builds } as ServerState;
    },
    security: { host: '127.0.0.1', port: () => port },
    ...extra,
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as { port: number }).port;
  const h: Harness = {
    server,
    port,
    hub,
    builds: () => builds,
    stateTimes,
    async close() {
      await hub.close();
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
  harnesses.push(h);
  return h;
}

interface Client {
  ws: WebSocket;
  messages: (WsMessage & { at: number })[];
  opened: Promise<void>;
  closed: Promise<void>;
}

function connect(h: Harness, opts: { path?: string; headers?: Record<string, string>; autoPong?: boolean } = {}): Client {
  const ws = new WebSocket(`ws://127.0.0.1:${h.port}${opts.path ?? '/ws'}`, { headers: opts.headers, autoPong: opts.autoPong ?? true });
  const messages: (WsMessage & { at: number })[] = [];
  ws.on('message', (data) => messages.push({ ...(JSON.parse(String(data)) as WsMessage), at: Date.now() }));
  ws.on('error', () => undefined);
  const opened = new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
    ws.once('error', reject);
  });
  const closed = new Promise<void>((resolve) => ws.once('close', () => resolve()));
  return { ws, messages, opened, closed };
}

async function waitFor(pred: () => boolean, ms = 5000): Promise<void> {
  const until = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > until) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('attachWebSocket', () => {
  it('sends the state immediately on connect', async () => {
    const h = await setup();
    const c = connect(h);
    await c.opened;
    await waitFor(() => c.messages.length === 1);
    expect(c.messages[0].type).toBe('state');
    expect(h.hub.clientCount).toBe(1);
  });

  it('coalesces a burst of state changes into one broadcast', async () => {
    const h = await setup();
    const c = connect(h);
    await c.opened;
    await waitFor(() => c.messages.length === 1);
    for (let i = 0; i < 20; i++) h.hub.scheduleState();
    await waitFor(() => c.messages.length === 2);
    await sleep(120);
    expect(c.messages).toHaveLength(2);
    expect(c.messages[1].type).toBe('state');
  });

  it('broadcasts at most one state per 50 ms and always ends with the latest state', async () => {
    const h = await setup();
    const c = connect(h);
    await c.opened;
    await waitFor(() => c.messages.length === 1);
    const until = Date.now() + 300;
    while (Date.now() < until) {
      h.hub.scheduleState();
      await sleep(5);
    }
    await sleep(100);
    const states = c.messages.slice(1).filter((m) => m.type === 'state');
    // throttled, not starved: several broadcasts during the 300 ms burst, never more than one per 50 ms
    expect(states.length).toBeGreaterThanOrEqual(2);
    expect(states.length).toBeLessThanOrEqual(8);
    // gaps measured where the throttle works (when the server built each state): receive times bunch up
    // on a loaded machine, send times cannot get closer than the throttle (late timers only widen them)
    const sent = h.stateTimes.slice(1);
    expect(sent).toHaveLength(states.length);
    for (let i = 1; i < sent.length; i++) expect(sent[i] - sent[i - 1], `gap ${i}`).toBeGreaterThanOrEqual(45);
    const last = states[states.length - 1] as { state: ServerState };
    expect(last.state.pendingEvents).toBe(h.builds());
  });

  it('relays files / notification / saved / compile messages to every client', async () => {
    const h = await setup();
    const a = connect(h);
    const b = connect(h);
    await Promise.all([a.opened, b.opened]);
    await waitFor(() => a.messages.length === 1 && b.messages.length === 1);
    const sent: WsMessage[] = [
      { type: 'files', changes: [{ kind: 'graph', name: 'main', event: 'change' }] },
      { type: 'notification', notification: { id: 'n', level: 'info', message: 'hi ✨', source: 'agent', createdAt: 'x' } },
      { type: 'saved', commit: 'abc', message: 'Save: graphs main' },
      { type: 'compile', compile: { id: '20260101-000000', graph: 'main', state: 'queued', requestedAt: 'x' } },
    ];
    for (const m of sent) h.hub.broadcast(m);
    await waitFor(() => a.messages.length === 5 && b.messages.length === 5);
    expect(a.messages.slice(1).map(({ at: _at, ...m }) => m)).toEqual(sent);
    expect(b.messages.slice(1).map((m) => m.type)).toEqual(['files', 'notification', 'saved', 'compile']);
  });

  it('broadcast with no clients is a no-op', async () => {
    const h = await setup();
    h.hub.broadcast({ type: 'saved', commit: null, message: 'x' });
    h.hub.scheduleState();
    await sleep(80);
    expect(h.builds()).toBe(0); // no state is built for nobody
  });

  it('rejects other paths (404), foreign origins and hosts (403)', async () => {
    const h = await setup();
    await expect(connect(h, { path: '/other' }).opened).rejects.toThrow('404');
    await expect(connect(h, { headers: { origin: 'https://evil.example' } }).opened).rejects.toThrow('403');
    await expect(connect(h, { headers: { host: `evil.example:${h.port}` } }).opened).rejects.toThrow('403');
    const ok = connect(h, { headers: { origin: `http://localhost:${h.port}` } });
    await ok.opened;
  });

  it('(M6) leaves /mcp upgrades to the MCP endpoint (never answers them itself)', async () => {
    const h = await setup();
    let mcp = 0;
    // stands in for mcp/endpoint.ts: whoever answers /mcp, it is not the hub
    h.server.on('upgrade', (req, socket) => {
      if ((req.url ?? '').split('?')[0] !== '/mcp') return;
      mcp++;
      socket.end('HTTP/1.1 418 Teapot\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    });
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: h.port, path: '/mcp', headers: { connection: 'Upgrade', upgrade: 'halugraph-mcp' } });
      req.on('response', (res) => (res.resume(), resolve(res.statusCode ?? 0)));
      req.on('upgrade', () => reject(new Error('upgraded')));
      req.on('error', reject);
      req.end();
    });
    expect(status).toBe(418);
    expect(mcp).toBe(1);
  });

  it('plain HTTP requests still reach the server', async () => {
    const h = await setup();
    const res = await fetch(`http://127.0.0.1:${h.port}/ws`);
    expect(await res.text()).toBe('plain http');
  });

  it('terminates clients that stop answering pings', async () => {
    const h = await setup({ heartbeatMs: 40 });
    const dead = connect(h, { autoPong: false });
    const live = connect(h);
    await Promise.all([dead.opened, live.opened]);
    await dead.closed;
    await sleep(150);
    expect(live.ws.readyState).toBe(WebSocket.OPEN);
    expect(h.hub.clientCount).toBe(1);
  });

  it('close() disconnects clients, stops timers and refuses new upgrades', async () => {
    const h = await setup();
    const c = connect(h);
    await c.opened;
    h.hub.scheduleState();
    await h.hub.close();
    await c.closed;
    await h.hub.close(); // idempotent
    await expect(connect(h).opened).rejects.toThrow();
  });

  it('a client error does not take the hub down', async () => {
    const h = await setup();
    const c = connect(h);
    await c.opened;
    c.ws.terminate();
    await c.closed;
    await waitFor(() => h.hub.clientCount === 0);
    h.hub.broadcast({ type: 'saved', commit: null, message: 'x' });
    const d = connect(h);
    await d.opened;
    await waitFor(() => d.messages.length === 1);
  });
});
