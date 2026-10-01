/**
 * Terminal routes through a REAL server (startServer in-process: real PTYs, real HTTP / WebSocket, the agent
 * socket — a unix socket, on Windows the named pipe — and the preview listener), spec §11 "Security":
 * the token in the served UI, REST + WebSocket with and without it, Origin / Host / Fetch Metadata,
 * the socket and preview origin refusing, --no-terminal, a non-loopback host, no backend, the protocol
 * (replay, binary I/O, resize, exit, title, delete), state broadcasts and the shutdown budget.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { TERMINAL_TOKEN_HEADER, type TerminalControlMessage, type WsMessage } from '../../shared/api';
import type { ProjectInfo, TerminalInfo } from '../../shared/types';
import { startServer, type RunningServer, type StartOptions } from '../server';
import { TERMINAL_OFF_REASON } from './config';
import { pidAlive } from './killTree';
import { attachTerminalWebSocket, INPUT_HIGH_WATER, type TerminalAccess, type TerminalRoutePlugin } from './routes';
import type { TerminalClient, TerminalManager, TerminalSession } from './sessions';
import { POSIX_DIALECT, WINDOWS_DIALECTS, pidsWithCommandLine, stripAnsi, waitFor } from './testTerminal';

const WIN = process.platform === 'win32';
const D = WIN ? WINDOWS_DIALECTS.cmd : POSIX_DIALECT('sh');
const SHELL = WIN ? 'cmd' : 'sh';

const tmpDirs: string[] = [];
async function tmp(prefix: string): Promise<string> {
  const dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

let env: NodeJS.ProcessEnv;
let uiDir: string;
const savedHome = process.env.HALUGRAPH_HOME;
const running: RunningServer[] = [];
const sockets: WebSocket[] = [];

beforeAll(async () => {
  const home = await tmp('hlg-termroutes-home-');
  process.env.HALUGRAPH_HOME = path.join(home, 'hlghome');
  const cfg = path.join(home, 'gitconfig');
  await fsp.writeFile(cfg, '');
  env = { ...process.env, GIT_CONFIG_GLOBAL: cfg, GIT_CONFIG_NOSYSTEM: '1', HOME: home, GIT_CEILING_DIRECTORIES: fs.realpathSync(os.tmpdir()) };
  for (const k of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'GIT_DIR', 'GIT_WORK_TREE']) delete env[k];
  uiDir = await tmp('hlg-termroutes-ui-');
  await fsp.writeFile(path.join(uiDir, 'index.html'), '<!doctype html>\n<html><head>\n<meta charset="utf-8"><title>halugraph</title></head><body><div id="root"></div></body></html>');
  await fsp.mkdir(path.join(uiDir, 'assets'));
  await fsp.writeFile(path.join(uiDir, 'assets', 'app.js'), 'console.log(1)');
});

afterEach(() => {
  for (const ws of sockets.splice(0)) ws.terminate();
});

afterAll(async () => {
  await Promise.all(running.map((s) => s.close()));
  if (savedHome === undefined) delete process.env.HALUGRAPH_HOME;
  else process.env.HALUGRAPH_HOME = savedHome;
  for (const d of tmpDirs) await fsp.rm(d, { recursive: true, force: true }).catch(() => undefined);
});

async function start(extra: Partial<StartOptions> = {}): Promise<RunningServer> {
  const root = path.join(await tmp('hlg termroutes ü-'), 'proj ✨');
  const s = await startServer({ root, port: 0, uiDir, git: { env }, ...extra });
  running.push(s);
  return s;
}

async function tokenOf(s: RunningServer): Promise<string> {
  const html = await (await fetch(s.url)).text();
  const m = /<meta name="halugraph-terminal-token" content="([^"]+)">/.exec(html);
  if (!m) throw new Error(`no token in ${html}`);
  return m[1];
}

function api(s: RunningServer, token: string | null, p: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  if (token !== null) headers.set(TERMINAL_TOKEN_HEADER, token);
  if (init.body !== undefined && !headers.has('content-type')) headers.set('content-type', 'application/json');
  return fetch(new URL(p, s.url), { ...init, headers });
}

async function create(s: RunningServer, token: string, body: object = { shell: SHELL, cols: 80, rows: 24 }): Promise<TerminalInfo> {
  const res = await api(s, token, 'api/terminals', { method: 'POST', body: JSON.stringify(body) });
  const json = (await res.json()) as { terminal: TerminalInfo };
  expect(res.status, JSON.stringify(json)).toBe(200);
  return json.terminal;
}

function wsUrl(s: RunningServer, id: string, token: string | null): string {
  const u = new URL(`ws/terminal/${encodeURIComponent(id)}`, s.url.replace(/^http/, 'ws'));
  if (token !== null) u.searchParams.set('token', token);
  return u.href;
}

/** The HTTP status a refused upgrade answered with (or 101 when it opened). */
function upgradeStatus(url: string, opts: WebSocket.ClientOptions = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, opts);
    sockets.push(ws);
    ws.on('unexpected-response', (_req, res) => {
      resolve(res.statusCode ?? 0);
      ws.terminate();
    });
    ws.on('open', () => {
      resolve(101);
      ws.terminate();
    });
    ws.on('error', (err) => reject(err));
  });
}

interface Conn {
  ws: WebSocket;
  frames: (Buffer | string)[];
  text(): string;
  controls(): TerminalControlMessage[];
  closed: Promise<{ code: number; reason: string }>;
  type(line: string): void;
  waitText(re: RegExp, ms?: number): Promise<RegExpMatchArray>;
}

async function connect(s: RunningServer, id: string, token: string): Promise<Conn> {
  const ws = new WebSocket(wsUrl(s, id, token));
  sockets.push(ws);
  const frames: (Buffer | string)[] = [];
  ws.on('message', (data, isBinary) => frames.push(isBinary ? Buffer.from(data as Buffer) : (data as Buffer).toString('utf8')));
  const closed = new Promise<{ code: number; reason: string }>((r) => ws.on('close', (code, reason) => r({ code, reason: reason.toString() })));
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  const conn: Conn = {
    ws,
    frames,
    text: () => Buffer.concat(frames.filter((f): f is Buffer => Buffer.isBuffer(f))).toString('utf8'),
    controls: () => frames.filter((f): f is string => typeof f === 'string').map((f) => JSON.parse(f) as TerminalControlMessage),
    closed,
    type: (line) => ws.send(Buffer.from(`${line}\r`, 'utf8'), { binary: true }),
    waitText: (re, ms) => waitFor(() => stripAnsi(conn.text()).match(re), `${re}; got ${JSON.stringify(stripAnsi(conn.text()).slice(-400))}`, ms),
  };
  return conn;
}

function socketRequest(socketPath: string, method: string, urlPath: string, headers: Record<string, string>, body?: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const all = body === undefined ? headers : { ...headers, 'content-length': String(Buffer.byteLength(body)) };
    const req = http.request({ socketPath, method, path: urlPath, headers: all }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode!, text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

const T = WIN ? 60_000 : 30_000;

describe('the token in the served UI', () => {
  it('/, /index.html and app routes carry it (not cached); every start gets a new one; assets are unchanged', async () => {
    const [a, b] = await Promise.all([start(), start()]);
    const token = await tokenOf(a);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await tokenOf(b)).not.toBe(token);
    for (const p of ['', 'index.html', 'some-route']) {
      const res = await fetch(new URL(p, a.url));
      const html = await res.text();
      expect(html, p).toContain(`<head><meta name="halugraph-terminal-token" content="${token}">`);
      expect(res.headers.get('cache-control'), p).toBe('no-cache, no-store');
      expect(res.headers.get('content-type'), p).toMatch(/^text\/html/);
    }
    const head = await fetch(a.url, { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(await (await fetch(new URL('assets/app.js', a.url))).text()).toBe('console.log(1)');
  });

  it('also in the "UI not built" page (npm run dev: the Vite dev server copies it from there)', async () => {
    const s = await start({ uiDir: null });
    const html = await (await fetch(s.url)).text();
    expect(html).toContain('UI not built');
    expect(html).toMatch(/<head><meta name="halugraph-terminal-token" content="[A-Za-z0-9_-]{43}">/);
  });

  it('never on the preview origin', async () => {
    const s = await start();
    const res = await fetch(s.previewBaseUrl);
    expect(await res.text()).not.toContain('halugraph-terminal-token');
    const root = await fetch(new URL('/', s.previewBaseUrl));
    expect(await root.text()).not.toContain('halugraph-terminal-token');
  });
});

describe('REST security', () => {
  let s: RunningServer;
  let token: string;
  beforeAll(async () => {
    s = await start();
    token = await tokenOf(s);
  });

  it('ProjectInfo.terminal says the terminals are available and with which backend', async () => {
    const info = (await (await fetch(new URL('api/project', s.url))).json()) as ProjectInfo;
    expect(info.terminal).toEqual({ available: true, backend: '@lydell/node-pty' });
  });

  it('missing / wrong / query-string token → 403 (GET, POST, DELETE)', async () => {
    for (const t of [null, '', 'wrong', token.slice(0, -1), `${token}x`, token.toUpperCase()]) {
      expect((await api(s, t, 'api/terminals')).status, String(t)).toBe(403);
      expect((await api(s, t, 'api/terminals', { method: 'POST', body: '{"cols":80,"rows":24}' })).status).toBe(403);
      expect((await api(s, t, 'api/terminals/t1-000000', { method: 'DELETE', body: '{}' })).status).toBe(403);
    }
    const res = await fetch(new URL(`api/terminals?token=${token}`, s.url));
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: 'forbidden: missing or wrong terminal token' });
  });

  it('with the token: an empty list', async () => {
    const res = await api(s, token, 'api/terminals');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ terminals: [] });
  });

  it('a foreign Origin, a foreign Host, a cross-site no-cors request, a form post → refused even with the token', async () => {
    expect((await api(s, token, 'api/terminals', { headers: { origin: 'http://evil.example' } })).status).toBe(403);
    const hostRes = await new Promise<number>((resolve) => {
      http.get(new URL('api/terminals', s.url), { headers: { host: 'evil.example', [TERMINAL_TOKEN_HEADER]: token } }, (res) => {
        res.resume();
        resolve(res.statusCode!);
      });
    });
    expect(hostRes).toBe(403);
    expect((await api(s, token, 'api/terminals', { headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors' } })).status).toBe(403);
    // the preview origin is "same-site" — also refused
    expect((await api(s, token, 'api/terminals', { headers: { 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'no-cors' } })).status).toBe(403);
    expect((await api(s, token, 'api/terminals', { method: 'POST', body: 'cols=80', headers: { 'content-type': 'application/x-www-form-urlencoded' } })).status).toBe(415);
    expect((await api(s, token, 'api/terminals', { method: 'POST', body: '{"cols":80,"rows":24}', headers: { 'content-type': 'text/plain' } })).status).toBe(415);
  });

  it('bad requests → 400; unknown id → 404', async () => {
    for (const body of ['[]', '{"cols":0,"rows":24}', '{"cols":80}', '{"cols":80,"rows":24,"shell":"fish"}', '{"cols":80,"rows":24,"shell":5}', '{"cols":"80","rows":"24"}']) {
      const res = await api(s, token, 'api/terminals', { method: 'POST', body });
      expect(res.status, body).toBe(400);
      expect(await res.json()).toHaveProperty('hint');
    }
    const del = await api(s, token, 'api/terminals/nope', { method: 'DELETE', body: '{}' });
    expect(del.status).toBe(404);
    expect(await del.json()).toMatchObject({ error: 'unknown terminal "nope"' });
  });

  it('the agent socket / named pipe never has terminal routes — not even with the token (404)', async () => {
    expect(s.socket).toBeTruthy();
    const headers = { [TERMINAL_TOKEN_HEADER]: token, 'content-type': 'application/json', 'x-halugraph-client': 'agent' };
    expect((await socketRequest(s.socket!, 'GET', '/api/terminals', headers)).status).toBe(404);
    expect((await socketRequest(s.socket!, 'POST', '/api/terminals', headers, '{"cols":80,"rows":24}')).status).toBe(404);
    expect((await socketRequest(s.socket!, 'DELETE', '/api/terminals/x', headers, '{}')).status).toBe(404);
    // the rest of the API is still there
    expect((await socketRequest(s.socket!, 'GET', '/api/project', headers)).status).toBe(200);
    expect(s.terminals.list()).toEqual([]);
  });

  it('the UI page served over the agent socket / named pipe carries no token (only a browser over TCP needs it)', async () => {
    for (const p of ['/', '/index.html', '/graphs/x']) {
      const r = await socketRequest(s.socket!, 'GET', p, {});
      expect(r.text, p).not.toContain(token);
      expect(r.text, p).not.toContain('halugraph-terminal-token');
    }
    const home = await socketRequest(s.socket!, 'GET', '/', {});
    expect(home.status).toBe(200);
    expect(home.text).toContain('<div id="root">'); // still the UI page
    expect(await (await fetch(s.url)).text()).toContain(token); // over TCP it is there
  });

  it('the preview listener has no terminal routes and refuses the WebSocket', async () => {
    const base = new URL('/', s.previewBaseUrl);
    const res = await fetch(new URL('api/terminals', base), { headers: { [TERMINAL_TOKEN_HEADER]: token } });
    expect(res.status).toBe(404);
    const status = await upgradeStatus(`${base.href.replace(/^http/, 'ws')}ws/terminal/x?token=${token}`).catch(() => -1);
    expect(status).not.toBe(101);
  });
});

describe('sessions over REST + WebSocket', () => {
  it('create → state lists it → attach (replay framing) → echo over binary frames → resize → exit → delete', async () => {
    const s = await start();
    const token = await tokenOf(s);
    // the /ws state channel still works next to the terminal channel, and carries ServerState.terminals
    const hub = new WebSocket(s.url.replace(/^http/, 'ws') + 'ws');
    sockets.push(hub);
    const states: WsMessage[] = [];
    hub.on('message', (d) => states.push(JSON.parse(d.toString()) as WsMessage));
    await waitFor(() => states.some((m) => m.type === 'state'), 'the first state');

    const t = await create(s, token);
    expect(t).toMatchObject({ kind: 'shell', shell: SHELL, cols: 80, rows: 24, running: true });
    expect(((await (await api(s, token, 'api/terminals')).json()) as { terminals: TerminalInfo[] }).terminals.map((x) => x.id)).toEqual([t.id]);
    const state = (await (await fetch(new URL('api/state', s.url))).json()) as { terminals: TerminalInfo[] };
    expect(state.terminals.map((x) => x.id)).toEqual([t.id]);
    await waitFor(() => states.some((m) => m.type === 'state' && m.state.terminals?.some((x) => x.id === t.id)), 'a state broadcast with the terminal');

    const c = await connect(s, t.id, token);
    await waitFor(() => c.controls().some((m) => m.type === 'replay' && m.phase === 'end'), 'replay end');
    expect(c.controls()[0]).toEqual({ type: 'replay', phase: 'start' });
    c.type(D.echo42);
    await c.waitText(/hi_42/);
    // a character split across two binary frames arrives whole
    const typed = Buffer.from(`echo "sp=ü😀"\r`);
    const cut = typed.indexOf(Buffer.from('😀')) + 2;
    if (!WIN) {
      c.ws.send(typed.subarray(0, cut), { binary: true });
      c.ws.send(typed.subarray(cut), { binary: true });
      await c.waitText(/sp=ü😀/);
    }
    c.ws.send(JSON.stringify({ type: 'resize', cols: 120, rows: 40 }));
    await waitFor(() => s.terminals.list()[0]?.cols === 120, 'the resize');
    expect(s.terminals.list()[0]).toMatchObject({ cols: 120, rows: 40 });
    c.type('exit 5');
    await waitFor(() => c.controls().find((m) => m.type === 'exit'), 'the exit message', 20_000);
    expect(c.controls().find((m) => m.type === 'exit')).toEqual({ type: 'exit', code: 5, signal: null });
    await waitFor(() => states.some((m) => m.type === 'state' && m.state.terminals?.some((x) => x.id === t.id && !x.running && x.exitCode === 5)), 'a state with the exit');

    const del = await api(s, token, `api/terminals/${t.id}`, { method: 'DELETE', body: '{}' });
    expect(await del.json()).toEqual({ deleted: t.id });
    expect((await c.closed).code).toBe(1000);
    await waitFor(() => states.some((m) => m.type === 'state' && m.state.terminals?.length === 0), 'a state without it');
  }, T);

  it('reattaching after a disconnect replays the output (a reload keeps the session)', async () => {
    const s = await start();
    const token = await tokenOf(s);
    const t = await create(s, token);
    const a = await connect(s, t.id, token);
    a.type(D.echo42);
    await a.waitText(/hi_42/);
    a.ws.close();
    await a.closed;
    await waitFor(() => s.terminals.get(t.id)!.clientCount === 0, 'the detach');
    const b = await connect(s, t.id, token);
    await waitFor(() => b.controls().some((m) => m.type === 'replay' && m.phase === 'end'), 'replay end');
    const endAt = b.frames.findIndex((f) => typeof f === 'string' && f.includes('"end"'));
    const replay = Buffer.concat(b.frames.slice(1, endAt) as Buffer[]).toString('utf8');
    expect(stripAnsi(replay)).toMatch(/hi_42/);
    b.type(D.pwd);
    await b.waitText(/cwd=\[[^\]%$]*proj ✨\]/);
  }, T);

  it('WebSocket refusals: no / wrong / doubled token → 403, foreign Origin → 403, unknown id → 404', async () => {
    const s = await start();
    const token = await tokenOf(s);
    const t = await create(s, token);
    expect(await upgradeStatus(wsUrl(s, t.id, null))).toBe(403);
    expect(await upgradeStatus(wsUrl(s, t.id, 'wrong'))).toBe(403);
    expect(await upgradeStatus(`${wsUrl(s, t.id, token)}&token=${token}`)).toBe(403);
    expect(await upgradeStatus(wsUrl(s, t.id, token), { origin: 'http://evil.example' })).toBe(403);
    expect(await upgradeStatus(wsUrl(s, t.id, token), { headers: { host: 'evil.example' } })).toBe(403);
    expect(await upgradeStatus(wsUrl(s, 'nope', token))).toBe(404);
    expect(await upgradeStatus(wsUrl(s, t.id, token).replace(`/ws/terminal/${t.id}`, `/ws/terminal/${t.id}/x`))).toBe(404);
    expect(await upgradeStatus(wsUrl(s, t.id, token), { origin: s.url.replace(/\/$/, '') })).toBe(101);
    // the plain /ws hub is unaffected; other /ws/* paths stay 404
    expect(await upgradeStatus(s.url.replace(/^http/, 'ws') + 'ws/other')).toBe(404);
  }, T);

  it('input back-pressure: a client flooding 1 MiB frames into a program that is not reading never makes the server buffer more than ~2 MiB — the socket is paused — and (POSIX) every byte still arrives once the program reads; (Windows) a delete while blocked is prompt', async () => {
    const s = await start();
    const token = await tokenOf(s);
    const t = await create(s, token);
    const c = await connect(s, t.id, token);
    await waitFor(() => c.text().length > 0, 'a prompt', 20_000);
    const MIB = 1024 * 1024;
    const total = (WIN ? 3 : 8) * MIB;
    // a raw-mode program that reads nothing for 3 s (the PTY input buffer fills; on Windows conhost's input
    // pipe pushes back too), then counts. The code has no $ ! " % (sh and cmd both quote it). Windows: node
    // reads ConPTY input one key event at a time (~6 KB/s, measured) — megabytes would take minutes, so
    // there the bound is checked and the session deleted while blocked (the POSIX run checks every byte).
    const reader = `process.stdin.setRawMode(true);let n=0;setTimeout(()=>process.stdin.on('data',d=>{n+=d.length;if(n>=${total}){console.log('n='+n);process.exit(0)}}),3000)`;
    c.type(`"${process.execPath}" -e "${reader}"`);
    await new Promise((r) => setTimeout(r, WIN ? 2000 : 800)); // node started, raw mode set
    const session = s.terminals.get(t.id)!;
    let maxPending = 0;
    const sampler = setInterval(() => (maxPending = Math.max(maxPending, session.pendingInput)), 5);
    try {
      const frame = Buffer.alloc(MIB, 0x61);
      for (let i = 0; i < total / MIB; i++) c.ws.send(frame, { binary: true });
      await new Promise((r) => setTimeout(r, 1000));
      expect(session.pendingInput).toBeGreaterThan(0); // blocked
      if (!WIN) await c.waitText(new RegExp(`n=${total}\\b`), 60_000);
    } finally {
      clearInterval(sampler);
    }
    expect(maxPending, `max pending input ${maxPending}`).toBeLessThanOrEqual(2 * MIB + 64 * 1024);
    if (!WIN) expect(session.pendingInput).toBe(0);
    else {
      const t0 = Date.now();
      expect((await api(s, token, `api/terminals/${t.id}`, { method: 'DELETE', body: '{}' })).status).toBe(200);
      expect((await c.closed).code).toBe(1000);
      expect(Date.now() - t0).toBeLessThan(3000);
    }
  }, 90_000);

  it('the session cap answers 409 with a hint', async () => {
    const s = await start({ maxTerminals: 1 });
    const token = await tokenOf(s);
    await create(s, token);
    const res = await api(s, token, 'api/terminals', { method: 'POST', body: JSON.stringify({ cols: 80, rows: 24, shell: SHELL }) });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: expect.stringContaining('at most 1'), hint: expect.any(String) });
  }, T);

  it('close() with running terminals and attached clients stays within the 3 s budget and leaves no shell behind', async () => {
    const s = await start();
    const token = await tokenOf(s);
    const ts = await Promise.all([create(s, token), create(s, token)]);
    const conns = await Promise.all(ts.map((t) => connect(s, t.id, token)));
    const marker = 5000 + (process.pid % 997) * 2 + 1;
    const needle = WIN ? `-n ${marker}` : `sleep ${marker}`;
    await Promise.all(conns.map((c) => waitFor(() => c.text().length > 0, 'a prompt', 20_000)));
    conns[0].type(D.background(marker));
    await waitFor(() => pidsWithCommandLine(needle).length > 0 || null, 'the background child', 20_000);
    const pids = await Promise.all(ts.map((t) => waitFor(() => s.terminals.get(t.id)!.pid || null, 'pid')));
    const t0 = Date.now();
    await s.close();
    expect(Date.now() - t0).toBeLessThan(3000);
    await waitFor(() => pids.every((p) => !pidAlive(p)), 'the shells gone', 5000);
    await waitFor(() => pidsWithCommandLine(needle).length === 0, 'the background child gone', 5000);
    for (const c of conns) await c.closed;
  }, T);
});

describe('turned off / unavailable', () => {
  it('--no-terminal: ProjectInfo says so, routes 503 (after the token check), the WebSocket 503; no backend is loaded', async () => {
    const load = vi.fn();
    const s = await start({ terminal: { enabled: false, load } });
    expect(load).not.toHaveBeenCalled();
    const token = await tokenOf(s);
    const info = (await (await fetch(new URL('api/project', s.url))).json()) as ProjectInfo;
    expect(info.terminal).toEqual({ available: false, reason: TERMINAL_OFF_REASON });
    expect((await api(s, null, 'api/terminals')).status).toBe(403);
    const res = await api(s, token, 'api/terminals', { method: 'POST', body: '{"cols":80,"rows":24}' });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: `terminals are unavailable: ${TERMINAL_OFF_REASON}`, hint: TERMINAL_OFF_REASON });
    expect(await upgradeStatus(wsUrl(s, 't1-000000', token))).toBe(503);
  });

  it('no PTY backend: 503 with the loader reason', async () => {
    const s = await start({ terminal: { load: async () => ({ backend: null, availability: { available: false, reason: 'no terminal backend could be loaded (test)' } }) } });
    const token = await tokenOf(s);
    expect(s.info().terminal).toEqual({ available: false, reason: 'no terminal backend could be loaded (test)' });
    const res = await api(s, token, 'api/terminals');
    expect(res.status).toBe(503);
    expect((await res.json()) as object).toMatchObject({ hint: 'no terminal backend could be loaded (test)' });
  });

  it('a non-loopback host (0.0.0.0): off unless allowRemote; then on and flagged remote', async () => {
    const off = await start({ host: '0.0.0.0' });
    expect(off.info().terminal).toMatchObject({ available: false, reason: expect.stringContaining('--allow-remote-terminal') });
    expect(off.remoteTerminals).toBe(false);
    const on = await start({ host: '0.0.0.0', terminal: { allowRemote: true } });
    expect(on.info().terminal).toEqual({ available: true, backend: '@lydell/node-pty' });
    expect(on.remoteTerminals).toBe(true);
    const local = await start({ host: '127.0.0.1', terminal: { allowRemote: true } });
    expect(local.remoteTerminals).toBe(false);
  });
});

describe('agent launcher plugins', () => {
  it('are mounted at /api/agents behind the TCP + token guard, but not the availability check', async () => {
    const plugin: TerminalRoutePlugin = (agents, access) => {
      agents.get('/available', (_req, res) => {
        res.json({ agents: [], available: access.manager.availability.available });
      });
      agents.post('/launch', (_req, res) => {
        res.json({ terminal: access.manager.createSession({ cols: 80, rows: 24, kind: 'agent', agent: 'codex', initialCommand: 'echo launched' }) });
      });
    };
    const s = await start({ terminalPlugins: [plugin], terminal: { enabled: false } });
    const token = await tokenOf(s);
    expect((await api(s, null, 'api/agents/available')).status).toBe(403);
    const avail = await api(s, token, 'api/agents/available');
    expect(await avail.json()).toEqual({ agents: [], available: false });
    const launch = await api(s, token, 'api/agents/launch', { method: 'POST', body: '{}' });
    expect(launch.status).toBe(503); // createSession answers for itself
    const headers = { [TERMINAL_TOKEN_HEADER]: token, 'x-halugraph-client': 'agent' };
    expect((await socketRequest(s.socket!, 'GET', '/api/agents/available', headers)).status).toBe(404);
  });

  it('without plugins /api/agents/* is an unknown route (404); by default the agent launcher is there', async () => {
    const d = await start();
    expect((await api(d, await tokenOf(d), 'api/agents/available')).status).toBe(200);
    const s = await start({ terminalPlugins: [] });
    const token = await tokenOf(s);
    expect((await api(s, token, 'api/agents/available')).status).toBe(404);
  });
});

describe('the terminal WebSocket in isolation (fake session)', () => {
  /** A bare http server with only the terminal upgrade handler; the session is a stub with a settable pendingInput. */
  async function isolated(heartbeatMs: number) {
    const server = http.createServer();
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as { port: number }).port;
    const stub = { pendingInput: 0, running: true, inputs: 0, client: null as TerminalClient | null, input() { this.inputs++; }, control() {}, attach(c: TerminalClient) { this.client = c; }, detach() {} };
    const manager = { availability: { available: true }, get: (id: string) => (id === 's1' ? (stub as unknown as TerminalSession) : undefined) } as unknown as TerminalManager;
    const access: TerminalAccess = { manager, token: 'tok' };
    const tws = attachTerminalWebSocket(server, { access, security: { host: '127.0.0.1', port: () => port }, heartbeatMs });
    const close = async () => {
      await tws.close();
      await new Promise<void>((r) => server.close(() => r()));
    };
    return { url: `ws://127.0.0.1:${port}/ws/terminal/s1?token=tok`, stub, close, clients: () => tws.clientCount };
  }

  it('a socket paused for input back-pressure is not dropped by the heartbeat (it cannot read pongs then); a silent unpaused one is', async () => {
    const iso = await isolated(40);
    try {
      const ws = new WebSocket(iso.url);
      sockets.push(ws);
      await new Promise((r) => ws.once('open', r));
      let closed = false;
      ws.on('close', () => (closed = true));
      iso.stub.pendingInput = INPUT_HIGH_WATER + 1;
      ws.send(Buffer.from('x'), { binary: true });
      await waitFor(() => iso.stub.inputs === 1, 'the input');
      await new Promise((r) => setTimeout(r, 400)); // ~10 heartbeats while paused
      expect(closed).toBe(false);
      iso.stub.pendingInput = 0; // drained → resumed
      ws.send(Buffer.from('y'), { binary: true });
      await waitFor(() => iso.stub.inputs === 2, 'input after the resume');
      await new Promise((r) => setTimeout(r, 200));
      expect(closed).toBe(false); // it answers pings again
      // a client that stops answering pings (it does not read) is still dropped
      expect(iso.clients()).toBe(1);
      ws.pause(); // (it then does not see the close either — count on the server side)
      await waitFor(() => iso.clients() === 0 || null, 'the silent client dropped', 3000);
    } finally {
      await iso.close();
    }
  });

  it('closing a client that is paused for back-pressure (the session was deleted) completes at once — the close handshake is read (ws would otherwise wait 30 s)', async () => {
    const iso = await isolated(30_000);
    try {
      const ws = new WebSocket(iso.url);
      sockets.push(ws);
      await new Promise((r) => ws.once('open', r));
      const closed = new Promise<number>((r) => ws.once('close', (code) => r(code)));
      iso.stub.pendingInput = INPUT_HIGH_WATER + 1; // stays blocked
      ws.send(Buffer.from('x'), { binary: true });
      await waitFor(() => iso.stub.inputs === 1 && iso.stub.client, 'the input');
      await new Promise((r) => setTimeout(r, 100));
      const t0 = Date.now();
      iso.stub.client!.close(1000, 'terminal closed');
      expect(await closed).toBe(1000);
      expect(Date.now() - t0).toBeLessThan(1000);
      await waitFor(() => iso.clients() === 0 || null, 'gone on the server side', 2000);
    } finally {
      await iso.close();
    }
  });
});
