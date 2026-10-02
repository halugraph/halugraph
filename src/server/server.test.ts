/**
 * startServer (spec §5.2–§5.4 composition): init, instance lock, TCP + agent socket (unix socket; on
 * Windows the named pipe, spec §10), instance.json / registry, WebSocket broadcasts, watcher, graceful
 * close. Real temp projects, real git, ports 0 / free. Runs on Linux and on real Windows.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import WebSocket from 'ws';
import type { WsMessage } from '../shared/api';
import { makeRng } from '../shared/testHelpers';
import { HALUGRAPH_VERSION } from '../shared/version';
import { chooseSocketPath, instanceFile, readInstance, registryFile, unixSocketPath, writeInstance } from './instance';
import { CLIENT, MCP_PROCESS_NOTE } from './instructions';
import { UpgradeTransport } from './mcp/testTransport';
import { isPipePath } from './platform';
import { AlreadyRunningError, StartupError, startServer, type RunningServer, type StartOptions } from './server';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const tmpDirs: string[] = [];
async function tmp(prefix: string): Promise<string> {
  const dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

let env: NodeJS.ProcessEnv;
const savedHome = process.env.HALUGRAPH_HOME;
const running: RunningServer[] = [];
beforeAll(async () => {
  const home = await tmp('hlg-srv-home-');
  process.env.HALUGRAPH_HOME = path.join(home, 'hlghome');
  const cfg = path.join(home, 'gitconfig');
  await fsp.writeFile(cfg, '');
  env = { ...process.env, GIT_CONFIG_GLOBAL: cfg, GIT_CONFIG_NOSYSTEM: '1', HOME: home, GIT_CEILING_DIRECTORIES: fs.realpathSync(os.tmpdir()) };
  for (const k of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'GIT_DIR', 'GIT_WORK_TREE']) delete env[k];
});
afterAll(async () => {
  await Promise.all(running.map((s) => s.close()));
  if (savedHome === undefined) delete process.env.HALUGRAPH_HOME;
  else process.env.HALUGRAPH_HOME = savedHome;
  await Promise.all(tmpDirs.map((d) => fsp.rm(d, { recursive: true, force: true })));
});

async function start(root: string, extra: Partial<StartOptions> = {}): Promise<RunningServer> {
  const s = await startServer({ root, port: 0, uiDir: null, git: { env }, ...extra });
  running.push(s);
  return s;
}

async function project(name = 'proj ✨ with spaces'): Promise<string> {
  return path.join(await tmp('hlg srv ü-'), name);
}

function getJson(url: string): Promise<any> {
  return fetch(url).then((r) => r.json());
}

function socketGet(socketPath: string, urlPath: string): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    http
      .get({ socketPath, path: urlPath, headers: { 'x-halugraph-client': 'agent' } }, (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode!, json: JSON.parse(text) }));
      })
      .on('error', reject);
  });
}

async function waitFor(pred: () => boolean | Promise<boolean>, ms = 8000): Promise<void> {
  const until = Date.now() + ms;
  while (!(await pred())) {
    if (Date.now() > until) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

const WIN = process.platform === 'win32';

async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', '']);
  const pid = child.pid!;
  await new Promise((r) => child.on('exit', r));
  return pid;
}

/**
 * Test ports: NOT from the ephemeral range. Windows hands out ephemeral ports sequentially
 * (listen(0) → 59774, then 59775 …), so "the port after an ephemeral one" is exactly what the next
 * process on the machine gets — under a parallel test run it is taken before we can hold it. Ports are
 * picked (seeded by the pid, named on failure) from 20000–31999: below Linux' 32768–60999 and Windows'
 * 49152–65535, and each is probed before use (Windows may reserve ranges anywhere: EACCES).
 */
const PORT_SEED = process.pid;
const portRng = makeRng(PORT_SEED);
const portSeedNote = `(test ports seeded with ${PORT_SEED})`;

function closeServer(server: net.Server): Promise<void> {
  return new Promise((r) => server.close(() => r()));
}

/** Listen on `port` (host default 127.0.0.1) → the server, or null when that fails. */
function hold(port: number, host = '127.0.0.1'): Promise<net.Server | null> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(null));
    server.listen({ port, host }, () => resolve(server));
  });
}

async function canBind(port: number, host = '127.0.0.1'): Promise<boolean> {
  const server = await hold(port, host);
  if (server) await closeServer(server);
  return server !== null;
}

/** The error code of listening on `port` (127.0.0.1), or null when it could be bound. */
function bindError(port: number): Promise<string | null> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', (err: NodeJS.ErrnoException) => resolve(err.code ?? 'error'));
    server.listen({ port, host: '127.0.0.1' }, () => server.close(() => resolve(null)));
  });
}

/** Does something accept connections on 127.0.0.1:port? */
function answers(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const conn = net.connect({ host: '127.0.0.1', port });
    conn.once('connect', () => (conn.destroy(), resolve(true)));
    conn.once('error', () => resolve(false));
    conn.setTimeout(1000, () => (conn.destroy(), resolve(false)));
  });
}

/** A port P held by us (on `host`) with P+1 … P+free bindable. */
async function busyPortWithFreeNext(free: number, host = '127.0.0.1'): Promise<[number, net.Server]> {
  for (let attempt = 0; attempt < 200; attempt++) {
    const p = 20000 + portRng.int(12000);
    const blocker = await hold(p, host);
    if (!blocker) continue;
    let ok = true;
    for (let i = 1; i <= free && ok; i++) ok = await canBind(p + i);
    if (ok) return [p, blocker];
    await closeServer(blocker);
  }
  throw new Error(`no usable test port found ${portSeedNote}`);
}

/** A bindable port P whose next port P+1 is held by us (on `host`). */
async function portWithBusyNext(host = '127.0.0.1'): Promise<[number, net.Server]> {
  for (let attempt = 0; attempt < 200; attempt++) {
    const p = 20000 + portRng.int(12000);
    const blocker = await hold(p + 1, host);
    if (!blocker) continue;
    if (await canBind(p)) return [p, blocker];
    await closeServer(blocker);
  }
  throw new Error(`no usable test port found ${portSeedNote}`);
}

/** Windows: the TCP port ranges the system reserved (Hyper-V, WSL, Docker …) as [start, end] pairs. */
function windowsExcludedPortRanges(): [number, number][] {
  const out = execFileSync('netsh', ['interface', 'ipv4', 'show', 'excludedportrange', 'protocol=tcp'], { encoding: 'utf8' });
  return [...out.matchAll(/^\s*(\d+)\s+(\d+)/gm)].map((m) => [Number(m[1]), Number(m[2])]);
}

describe('startServer', () => {
  it('initializes a new folder, listens on TCP + the agent socket (Windows: named pipe) and writes instance.json + registry', async () => {
    const root = await project();
    const s = await start(root, { name: 'My Synth ✨', description: 'wobbly' });
    expect(s.root).toBe(root);
    expect(s.initialized?.created).toContain('.hlg');
    expect(fs.existsSync(path.join(root, '.hlg'))).toBe(true);
    expect(s.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);

    const info = await getJson(`${s.url}api/project`);
    expect(info).toMatchObject({ root, url: s.url, previewBaseUrl: s.previewBaseUrl, version: HALUGRAPH_VERSION, pid: process.pid, socket: s.socket, platform: process.platform });
    expect(info.hlg.name).toBe('My Synth ✨');
    expect(s.previewBaseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/preview\/$/);
    expect(new URL(s.previewBaseUrl).origin).not.toBe(new URL(s.url).origin);

    const inst = await readInstance(root);
    expect(inst).toMatchObject({ pid: process.pid, root, url: s.url, host: '127.0.0.1', socket: chooseSocketPath(root), version: HALUGRAPH_VERSION });
    expect(inst!.port).toBe(Number(new URL(s.url).port));
    expect(inst!.previewPort).toBe(Number(new URL(s.previewBaseUrl).port));
    expect(JSON.parse(fs.readFileSync(registryFile(root), 'utf8')).previewPort).toBe(inst!.previewPort);
    expect(Date.parse(inst!.startedAt)).not.toBeNaN();
    expect(JSON.parse(fs.readFileSync(registryFile(root), 'utf8')).url).toBe(s.url);

    expect(s.socket).toBe(chooseSocketPath(root));
    const viaSocket = await socketGet(s.socket!, '/api/project');
    expect(viaSocket.status).toBe(200);
    expect(viaSocket.json.root).toBe(root);
    if (WIN) {
      // Windows: a named pipe (no file, no chmod — its default security admits only this user for writing)
      expect(isPipePath(s.socket!)).toBe(true);
      expect(fs.existsSync(path.join(root, 'util', 'halugraph.sock'))).toBe(false);
    } else {
      expect((fs.statSync(s.socket!).mode & 0o077)).toBe(0); // only the user may connect
    }
  });

  it('(M4) every ProjectInfo carries platform (process.platform): GET /api/project, GET /api/state, the WebSocket state, the agent hello, the agent socket', async () => {
    const s = await start(await project('platform everywhere'));
    expect(s.info().platform).toBe(process.platform);
    expect((await getJson(`${s.url}api/project`)).platform).toBe(process.platform);
    expect((await getJson(`${s.url}api/state`)).project.platform).toBe(process.platform);
    expect((await socketGet(s.socket!, '/api/project')).json.platform).toBe(process.platform);
    const hello = await fetch(`${s.url}api/agent/hello`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-halugraph-client': 'agent' }, body: JSON.stringify({ name: 'test' }) }).then((r) => r.json());
    expect(hello.project.platform).toBe(process.platform);
    const ws = new WebSocket(`${s.url.replace('http', 'ws')}ws`);
    try {
      const first = await new Promise<WsMessage>((resolve, reject) => {
        ws.once('message', (d) => resolve(JSON.parse(String(d))));
        ws.once('error', reject);
      });
      expect((first as Extract<WsMessage, { type: 'state' }>).state.project.platform).toBe(process.platform);
    } finally {
      ws.close();
    }
  });

  it.runIf(WIN)('(M4, Windows) a pipe name taken by another process → TCP only (socket null), and the next start gets the pipe back', async () => {
    const root = await project('pipe squatted');
    const squatter = net.createServer();
    await new Promise<void>((r) => squatter.listen(chooseSocketPath(root), r));
    const logs: string[] = [];
    try {
      const s = await start(root, { log: (l) => logs.push(l) });
      expect(s.socket).toBeNull();
      expect((await readInstance(root))!.socket).toBeNull();
      expect(logs.join('\n')).toMatch(/in use by another process — the agent will connect over TCP/);
      await s.close();
    } finally {
      await new Promise((r) => squatter.close(r));
    }
    const again = await start(root);
    expect(again.socket).toBe(chooseSocketPath(root));
    expect((await socketGet(again.socket!, '/api/project')).json.root).toBe(root);
  });

  it.runIf(WIN)('(M4, Windows) the pipe is released on close (a pipe disappears with its listener; nothing to delete)', async () => {
    const root = await project('pipe released');
    const s = await start(root);
    const pipe = s.socket!;
    await s.close();
    await expect(socketGet(pipe, '/api/project')).rejects.toThrow(/ENOENT/);
    const probe = net.createServer(); // the name is free again
    await new Promise<void>((r) => probe.listen(pipe, r));
    await new Promise((r) => probe.close(r));
  });

  it('(M3) ProjectInfo.maxAttachmentBytes is the upload limit (default 50 MB; --max-attachment-mb), and the route enforces the same number', async () => {
    const plain = await start(await project('default limit'));
    expect((await getJson(`${plain.url}api/project`)).maxAttachmentBytes).toBe(50 * 1024 * 1024);
    const s = await start(await project('small limit'), { maxAttachmentMb: 0.001 });
    const limit = (await getJson(`${s.url}api/project`)).maxAttachmentBytes;
    expect(limit).toBe(Math.floor(0.001 * 1024 * 1024));
    const put = (n: number) =>
      fetch(`${s.url}api/assets?name=x.bin`, { method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: Buffer.alloc(n, 7) });
    expect((await put(limit)).status).toBe(200);
    expect((await put(limit + 1)).status).toBe(413);
  });

  it('(M3) every ProjectInfo carries maxAttachmentBytes: GET /api/project, GET /api/state, the WebSocket state, the agent hello', async () => {
    const s = await start(await project('limit everywhere'), { maxAttachmentMb: 3 });
    const limit = 3 * 1024 * 1024;
    expect((await getJson(`${s.url}api/project`)).maxAttachmentBytes).toBe(limit);
    expect((await getJson(`${s.url}api/state`)).project.maxAttachmentBytes).toBe(limit);
    expect(s.info().maxAttachmentBytes).toBe(limit);
    const hello = await fetch(`${s.url}api/agent/hello`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-halugraph-client': 'agent' }, body: JSON.stringify({ name: 'test' }) }).then((r) => r.json());
    expect(hello.project.maxAttachmentBytes).toBe(limit);
    const ws = new WebSocket(`${s.url.replace('http', 'ws')}ws`);
    try {
      const first = await new Promise<WsMessage>((resolve, reject) => {
        ws.once('message', (d) => resolve(JSON.parse(String(d))));
        ws.once('error', reject);
      });
      expect(first.type).toBe('state');
      expect((first as Extract<WsMessage, { type: 'state' }>).state.project.maxAttachmentBytes).toBe(limit);
    } finally {
      ws.close();
    }
  });

  it('(M3) start removes upload temp files a crashed server left in agents/tmp/', async () => {
    const root = await project('stale uploads');
    const first = await start(root);
    await first.close();
    const stale = path.join(root, 'agents', 'tmp', '.hlg-upload-2147483646-00ff00ff00ff.tmp');
    await fsp.writeFile(stale, 'half an upload');
    await start(root);
    expect(fs.existsSync(stale)).toBe(false);
    expect(fs.existsSync(path.join(root, 'agents', 'tmp', 'README.md'))).toBe(true);
  });

  it('close() shuts down within 3 s, releases blocked waits with shutdown events and removes the runtime files', async () => {
    const root = await project();
    const s = await start(root);
    const wait = fetch(`${s.url}api/agent/wait`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"timeout":60}' }).then((r) => r.json());
    await waitFor(() => s.bridge.waiting === 1);
    const began = Date.now();
    await s.close();
    expect(Date.now() - began).toBeLessThan(3000);
    expect((await wait).type).toBe('shutdown');
    await expect(fetch(s.previewBaseUrl)).rejects.toThrow(); // the preview listener is closed too
    expect(fs.existsSync(instanceFile(root))).toBe(false);
    expect(fs.existsSync(registryFile(root))).toBe(false);
    expect(fs.existsSync(chooseSocketPath(root))).toBe(false);
    await expect(fetch(`${s.url}api/project`)).rejects.toThrow();
    await s.closed;
    await s.close(); // idempotent
  });

  it('close() leaves nothing behind that keeps the process alive (it exits on its own right away)', async () => {
    // a leaked timer / handle shows up as a process that lingers after close() (the CLI then only exits via its 2 s force-exit)
    const root = await project();
    const serverModule = pathToFileURL(fileURLToPath(new URL('./server.ts', import.meta.url))).href;
    const script = `const { startServer } = await import(${JSON.stringify(serverModule)});
const s = await startServer({ root: process.env.HLG_TEST_ROOT, port: 0, uiDir: null });
await s.close();
process.stdout.write('closed\\n');`;
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
      cwd: REPO,
      env: { ...env, HLG_TEST_ROOT: root },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let closedAt = 0;
    child.stdout!.on('data', (d: Buffer) => {
      out += d.toString();
      if (!closedAt && out.includes('closed')) closedAt = Date.now();
    });
    child.stderr!.on('data', (d: Buffer) => (out += d.toString()));
    const killer = setTimeout(() => child.kill('SIGKILL'), 25_000);
    const code = await new Promise<number | null>((r) => child.on('exit', (c) => r(c)));
    clearTimeout(killer);
    expect(code, out).toBe(0);
    expect(closedAt, out).toBeGreaterThan(0);
    expect(Date.now() - closedAt, 'the process lingered after close()').toBeLessThan(3000);
  }, 30_000);

  it('(M6) with an MCP session blocked in wait_for_event: close() answers it with the shutdown event, ends the pipe, and the process exits on its own', async () => {
    const root = await project();
    const serverModule = pathToFileURL(fileURLToPath(new URL('./server.ts', import.meta.url))).href;
    const script = `import http from 'node:http';
const { startServer } = await import(${JSON.stringify(serverModule)});
const s = await startServer({ root: process.env.HLG_TEST_ROOT, port: 0, uiDir: null, terminal: { enabled: false } });
const target = s.socket ? { socketPath: s.socket } : { host: '127.0.0.1', port: Number(new URL(s.url).port) };
const socket = await new Promise((resolve, reject) => {
  const req = http.request({ ...target, path: '/mcp', headers: { host: 'localhost', connection: 'Upgrade', upgrade: 'halugraph-mcp' } });
  req.on('upgrade', (_res, sock) => resolve(sock));
  req.on('response', (res) => reject(new Error('HTTP ' + res.statusCode)));
  req.on('error', reject);
  req.end();
});
let lines = '';
let ended = false;
socket.on('data', (d) => (lines += d.toString()));
socket.on('close', () => (ended = true));
socket.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', clientInfo: { name: 'claude-code' } } }) + '\\n');
socket.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'wait_for_event', arguments: { timeout_s: 60 } } }) + '\\n');
for (let i = 0; i < 400 && s.bridge.waiting === 0; i++) await new Promise((r) => setTimeout(r, 10));
const t0 = Date.now();
await s.close();
const took = Date.now() - t0;
for (let i = 0; i < 200 && !ended; i++) await new Promise((r) => setTimeout(r, 10));
const shutdown = lines.split('\\n').filter(Boolean).map((l) => JSON.parse(l)).find((m) => m.id === 2);
process.stdout.write('closed ' + took + ' ' + (shutdown?.result?.structuredContent?.type ?? 'none') + ' ' + ended + '\\n');`;
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
      cwd: REPO,
      env: { ...env, HLG_TEST_ROOT: root },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let closedAt = 0;
    child.stdout!.on('data', (d: Buffer) => {
      out += d.toString();
      if (!closedAt && out.includes('closed')) closedAt = Date.now();
    });
    child.stderr!.on('data', (d: Buffer) => (out += d.toString()));
    const killer = setTimeout(() => child.kill('SIGKILL'), 25_000);
    const code = await new Promise<number | null>((r) => child.on('exit', (c) => r(c)));
    clearTimeout(killer);
    expect(code, out).toBe(0);
    const m = /closed (\d+) (\S+) (\S+)/.exec(out);
    expect(m, out).not.toBeNull();
    expect(Number(m![1]), 'close() took too long').toBeLessThan(3000);
    expect(m![2], 'the blocked wait_for_event got the shutdown event').toBe('shutdown');
    expect(m![3], 'the pipe was closed').toBe('true');
    expect(Date.now() - closedAt, 'the process lingered after close()').toBeLessThan(3000);
  }, 30_000);

  it.each(WIN ? ['@lydell/node-pty'] : ['@lydell/node-pty', 'python-pty'])('(M5) with a running terminal (%s): close() ends it and the process still exits on its own right away', async (backend) => {
    const root = await project();
    const serverModule = pathToFileURL(fileURLToPath(new URL('./server.ts', import.meta.url))).href;
    const pyModule = pathToFileURL(fileURLToPath(new URL('./terminal/pyhelper.ts', import.meta.url))).href;
    const script = `const { startServer } = await import(${JSON.stringify(serverModule)});
const { pythonPtyBackend } = await import(${JSON.stringify(pyModule)});
const terminal = process.env.HLG_BACKEND === 'python-pty' ? { load: async () => ({ backend: pythonPtyBackend('python3'), availability: { available: true, backend: 'python-pty' } }) } : {};
const s = await startServer({ root: process.env.HLG_TEST_ROOT, port: 0, uiDir: null, terminal });
const t = s.terminals.createSession({ cols: 80, rows: 24 });
const session = s.terminals.get(t.id);
let out = '';
session.attach({ send: (d) => { if (typeof d !== 'string') out += d.toString(); }, bufferedAmount: 0, close() {}, terminate() {} });
for (let i = 0; i < 400 && !out; i++) await new Promise((r) => setTimeout(r, 25));
const pid = session.pid;
const t0 = Date.now();
await s.close();
process.stdout.write('closed ' + (Date.now() - t0) + ' ' + pid + ' ' + s.info().terminal.backend + '\\n');`;
    // a script FILE, not `-e`: node-pty on Windows runs a worker thread, which inherits execArgv (an `-e`
    // script would run again in it instead of the worker's own code)
    const scriptFile = path.join(await tmp('hlg-srv-term-script-'), 'run.mts');
    await fsp.writeFile(scriptFile, script);
    const child = spawn(process.execPath, ['--import', 'tsx', scriptFile], {
      cwd: REPO,
      env: { ...env, HLG_TEST_ROOT: root, HLG_BACKEND: backend },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let closedAt = 0;
    child.stdout!.on('data', (d: Buffer) => {
      out += d.toString();
      if (!closedAt && out.includes('closed')) closedAt = Date.now();
    });
    child.stderr!.on('data', (d: Buffer) => (out += d.toString()));
    const killer = setTimeout(() => child.kill('SIGKILL'), 25_000);
    const code = await new Promise<number | null>((r) => child.on('exit', (c) => r(c)));
    clearTimeout(killer);
    expect(code, out).toBe(0);
    const m = /closed (\d+) (\d+) (\S+)/.exec(out);
    expect(m, out).not.toBeNull();
    expect(m![3]).toBe(backend);
    expect(Number(m![1]), 'close() took too long').toBeLessThan(3000);
    expect(Number(m![2])).toBeGreaterThan(0);
    expect(Date.now() - closedAt, 'the process lingered after close()').toBeLessThan(3000);
    let alive = true;
    for (let i = 0; i < 100 && alive; i++) {
      try {
        process.kill(Number(m![2]), 0);
        await new Promise((r) => setTimeout(r, 20));
      } catch {
        alive = false;
      }
    }
    expect(alive, 'the shell outlived the server').toBe(false);
  }, 30_000);

  it('a second start for the same project → AlreadyRunningError (url, pid); the first keeps working', async () => {
    const root = await project();
    const first = await start(root);
    const err = await start(root).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AlreadyRunningError);
    expect(err).toMatchObject({ url: first.url, pid: process.pid, root });
    expect((await getJson(`${first.url}api/project`)).root).toBe(root);
  });

  // Windows only (case-insensitive file names); the rule itself is unit-tested for every platform (instance.test.ts › sameRoot)
  it.runIf(WIN)('(M4, Windows) the same folder spelled in another letter case is the same project: AlreadyRunningError, also for concurrent starts', async () => {
    const root = await project('Case Project');
    const first = await start(root);
    for (const variant of [root.toUpperCase(), root.toLowerCase()]) {
      const err = await start(variant).catch((e: unknown) => e);
      expect(err, variant).toBeInstanceOf(AlreadyRunningError);
      expect(err).toMatchObject({ url: first.url });
    }
    await first.close();
    const both = await Promise.allSettled([start(root.toUpperCase()), start(root.toLowerCase())]);
    expect(both.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(both.filter((r) => r.status === 'rejected' && r.reason instanceof AlreadyRunningError)).toHaveLength(1);
  });

  it('two concurrent starts for the same project: exactly one wins', async () => {
    const root = await project();
    await start(root, { name: 'init once' }).then((s) => s.close()); // initialize first
    const results = await Promise.allSettled([start(root), start(root)]);
    const ok = results.filter((r) => r.status === 'fulfilled');
    const failed = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    expect(ok).toHaveLength(1);
    expect(failed).toHaveLength(1);
    expect(failed[0].reason).toBeInstanceOf(AlreadyRunningError);
  });

  it('takes over a stale instance (dead pid, leftover socket file)', async () => {
    const root = await project();
    await start(root).then((s) => s.close());
    const pid = await deadPid();
    await writeInstance({ pid, root, url: 'http://127.0.0.1:1/', host: '127.0.0.1', port: 1, previewPort: 2, socket: chooseSocketPath(root), version: '0.0.1', startedAt: 'x' });
    // POSIX: the dead server's socket file; Windows: its pipe is gone with it, but a socket file a WSL run
    // of the same folder left behind is removed all the same
    await fsp.writeFile(unixSocketPath(root), 'stale');
    const s = await start(root);
    expect((await readInstance(root))!.pid).toBe(process.pid);
    expect((await socketGet(s.socket!, '/api/project')).json.root).toBe(root);
    if (WIN) expect(fs.existsSync(unixSocketPath(root))).toBe(false);
  });

  it('auto-increments a busy default port, but not an explicit one', async () => {
    const blocker = net.createServer();
    await new Promise<void>((r) => blocker.listen(0, '127.0.0.1', r));
    const busy = (blocker.address() as net.AddressInfo).port;
    try {
      const s = await start(await project(), { port: busy });
      const got = Number(new URL(s.url).port);
      expect(got).toBeGreaterThan(busy);
      expect(got).toBeLessThanOrEqual(busy + 20);
      const err = await start(await project(), { port: busy, explicitPort: true }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(StartupError);
      expect((err as StartupError).message).toContain(String(busy));
      expect((err as StartupError).hint).toMatch(/--port/);
    } finally {
      await new Promise((r) => blocker.close(r));
    }
  });

  it('serves previews on their own origin; the API origin redirects there and refuses that origin', async () => {
    const s = await start(await project());
    const { compile } = await (await fetch(`${s.url}api/compile`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json();
    const build = path.join(s.root, 'agents', 'compiles', 'build', compile.id);
    await fsp.mkdir(build, { recursive: true });
    await fsp.writeFile(path.join(build, 'index.html'), '<h1>built ✨</h1>');
    await s.compiles.done(compile.id, 'succeeded');
    const direct = await fetch(`${s.previewBaseUrl}latest/`);
    expect(direct.status).toBe(200);
    expect(await direct.text()).toBe('<h1>built ✨</h1>');
    const redirected = await fetch(`${s.url}preview/${compile.id}/`, { redirect: 'manual' });
    expect(redirected.status).toBe(302);
    expect(redirected.headers.get('location')).toBe(`${s.previewBaseUrl}${compile.id}/`);
    // the preview origin has no API, and the API does not answer it
    expect((await fetch(`${new URL(s.previewBaseUrl).origin}/api/project`)).status).toBe(404);
    const previewOrigin = new URL(s.previewBaseUrl).origin;
    expect((await fetch(`${s.url}api/project`, { headers: { origin: previewOrigin } })).status).toBe(403);
    const ws = new WebSocket(`${s.url.replace('http', 'ws')}ws`, { origin: previewOrigin });
    const outcome = await new Promise<string>((resolve) => {
      ws.once('open', () => resolve('open'));
      ws.once('unexpected-response', (_req, res) => resolve(`http ${res.statusCode}`));
      ws.once('error', () => resolve('error'));
    });
    ws.terminate();
    expect(outcome).toBe('http 403');
  });

  it('the preview port defaults to the first free port after the main port', async () => {
    // P free and P+1 busy (held by us), so the preview must skip it
    const [mainPort, blocker] = await portWithBusyNext();
    try {
      const s = await start(await project(), { port: mainPort, explicitPort: true });
      expect(Number(new URL(s.url).port), portSeedNote).toBe(mainPort);
      const pp = Number(new URL(s.previewBaseUrl).port);
      expect(pp, portSeedNote).toBeGreaterThan(mainPort + 1);
      expect(pp, portSeedNote).toBeLessThanOrEqual(mainPort + 22);
    } finally {
      await closeServer(blocker);
    }
  });

  it('an explicit preview port is used as given; a busy one is a StartupError that leaves nothing behind', async () => {
    const probe = net.createServer();
    await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
    const free = (probe.address() as net.AddressInfo).port;
    await new Promise((r) => probe.close(r));
    const s = await start(await project(), { previewPort: free });
    expect(s.previewBaseUrl).toBe(`http://127.0.0.1:${free}/preview/`);
    expect((await readInstance(s.root))!.previewPort).toBe(free);

    const root = await project();
    const err = await start(root, { previewPort: free }).catch((e: unknown) => e); // busy: taken by `s`
    expect(err).toBeInstanceOf(StartupError);
    expect((err as StartupError).message).toContain(String(free));
    expect((err as StartupError).hint).toMatch(/--preview-port/);
    expect(fs.existsSync(instanceFile(root))).toBe(false);
    expect(fs.existsSync(registryFile(root))).toBe(false);
  });

  it('a busy default port skips over an explicit preview port instead of taking it (and then failing)', async () => {
    // P busy (held by us) with P+1 and P+2 free; start on P with --preview-port P+1
    const [busy, blocker] = await busyPortWithFreeNext(2);
    try {
      const s = await start(await project(), { port: busy, previewPort: busy + 1 });
      expect(s.previewBaseUrl, portSeedNote).toBe(`http://127.0.0.1:${busy + 1}/preview/`);
      expect(Number(new URL(s.url).port), portSeedNote).toBeGreaterThan(busy + 1);
    } finally {
      await closeServer(blocker);
    }
  });

  it.each(['0.0.0.0', '::'])('(M4) a port another program listens on for ALL interfaces (%s) is busy — also on Windows, where binding 127.0.0.1 would succeed and silently shadow it', async (wildcard) => {
    const [busy, blocker] = await busyPortWithFreeNext(2, wildcard);
    try {
      const err = await start(await project(), { port: busy, explicitPort: true }).catch((e: unknown) => e);
      expect(err, portSeedNote).toBeInstanceOf(StartupError);
      expect((err as StartupError).message).toContain(`port ${busy} is already in use`);
      const s = await start(await project(), { port: busy });
      expect(Number(new URL(s.url).port), portSeedNote).toBeGreaterThan(busy);
      // an explicit preview port on it is refused the same way
      const perr = await start(await project(), { previewPort: busy }).catch((e: unknown) => e);
      expect(perr, portSeedNote).toBeInstanceOf(StartupError);
      expect((perr as StartupError).hint).toMatch(/--preview-port/);
    } finally {
      await closeServer(blocker);
    }
  }, 90_000);

  it('(M4) the default preview port skips a port another program listens on for all interfaces', async () => {
    const [mainPort, blocker] = await portWithBusyNext('0.0.0.0');
    try {
      const s = await start(await project(), { port: mainPort, explicitPort: true });
      expect(Number(new URL(s.previewBaseUrl).port), portSeedNote).toBeGreaterThan(mainPort + 1);
    } finally {
      await closeServer(blocker);
    }
  });

  it.runIf(WIN)('(M4, Windows only: excluded port ranges exist only there — the POSIX counterpart is the privileged-port hint, platform.test.ts deniedPortProblem) ports Windows reserved (netsh excludedportrange → EACCES) are skipped by the default port search and explained for an explicit port', async () => {
    const ranges = windowsExcludedPortRanges();
    // a reserved range with a free port right after it, below the ephemeral range's busy end
    let chosen: [number, number] | null = null;
    // (a range whose port some system service still serves, e.g. 5357 = WSD over http.sys, is busy rather than reserved)
    for (const [lo, hi] of ranges) {
      if (chosen || hi >= 65000 || lo <= 1024) continue;
      if ((await bindError(lo)) === 'EACCES' && !(await answers(lo)) && (await canBind(hi + 1)) && (await canBind(hi + 2))) chosen = [lo, hi];
    }
    if (!chosen) {
      // no excluded range on this machine: nothing to skip — prove that at least the explanation holds
      console.warn('server.test: this Windows machine has no usable excluded port range (netsh int ipv4 show excludedportrange protocol=tcp)');
      return;
    }
    const [lo, hi] = chosen;
    const s = await start(await project(), { port: lo });
    expect(Number(new URL(s.url).port), `excluded ${lo}–${hi}`).toBeGreaterThan(hi);
    const err = await start(await project(), { port: lo, explicitPort: true }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StartupError);
    expect((err as StartupError).message).toMatch(new RegExp(`port ${lo} is reserved by Windows`));
    expect((err as StartupError).hint).toMatch(/netsh interface ipv4 show excludedportrange protocol=tcp/);
    const perr = await start(await project(), { previewPort: lo }).catch((e: unknown) => e);
    expect(perr).toBeInstanceOf(StartupError);
    expect((perr as StartupError).message).toMatch(new RegExp(`preview port ${lo} is reserved by Windows`));
    expect((perr as StartupError).hint).toMatch(/--preview-port/);
  }, 90_000);

  it('with port 0 the preview port is ephemeral too', async () => {
    const s = await start(await project(), { port: 0 });
    const [main, prev] = [Number(new URL(s.url).port), Number(new URL(s.previewBaseUrl).port)];
    expect(prev).toBeGreaterThan(0);
    expect(prev).not.toBe(main);
  });

  it('poll: true forces a polling watcher that still reports external edits; false / default → native events', async () => {
    const polled = await start(await project(), { poll: true });
    expect(polled.polling).toMatch(/--poll/);
    const messages: WsMessage[] = [];
    const ws = new WebSocket(`${polled.url.replace('http', 'ws')}ws`);
    ws.on('message', (d) => messages.push(JSON.parse(String(d))));
    await new Promise((r) => ws.once('open', r));
    await fsp.writeFile(path.join(polled.root, 'graphs', 'polled.yml'), 'description: polled\nnodes: []\n');
    await waitFor(() => messages.some((m) => m.type === 'files' && m.changes.some((c) => c.name === 'polled')));
    ws.close();
    expect((await start(await project(), { poll: false })).polling).toBeNull();
    expect((await start(await project())).polling).toBeNull(); // a local temp folder: native events
  });

  it('uses the tmp-dir socket for long project paths (Windows: the same short pipe name as always)', async () => {
    const root = path.join(await tmp('hlg-long-'), 'x'.repeat(90));
    const s = await start(root);
    expect(s.socket).toBe(chooseSocketPath(root));
    if (WIN) expect(isPipePath(s.socket!)).toBe(true);
    else expect(s.socket!.startsWith(os.tmpdir())).toBe(true);
    expect((await socketGet(s.socket!, '/api/project')).json.root).toBe(root);
    await s.close();
    if (!WIN) expect(fs.existsSync(s.socket!)).toBe(false);
  });

  // POSIX only: on Windows a folder cannot be "in the way" of a pipe — its counterpart is the squatted-pipe test above
  it.skipIf(WIN)('continues TCP-only (socket null) when the socket cannot be created', async () => {
    const root = await project();
    await start(root).then((s) => s.close());
    await fsp.mkdir(chooseSocketPath(root)); // a folder is in the way
    const s = await start(root);
    expect(s.socket).toBeNull();
    expect((await getJson(`${s.url}api/project`)).socket).toBeNull();
    expect((await readInstance(root))!.socket).toBeNull();
  });

  it('listens on the IPv6 loopback when asked (URL bracketed)', async () => {
    const probe = net.createServer();
    const v6 = await new Promise<boolean>((resolve) => {
      probe.once('error', () => resolve(false));
      probe.listen(0, '::1', () => probe.close(() => resolve(true)));
    });
    if (!v6) return; // no IPv6 loopback on this machine
    const s = await start(await project(), { host: '::1' });
    expect(s.url).toMatch(/^http:\/\/\[::1\]:\d+\/$/);
    expect((await getJson(`${s.url}api/project`)).url).toBe(s.url);
    expect(s.previewBaseUrl).toMatch(/^http:\/\/\[::1\]:\d+\/preview\/$/);
    expect((await fetch(s.previewBaseUrl)).status).toBe(200); // the index of builds, on [::1] too
    expect((await readInstance(s.root))!.host).toBe('::1');
  });

  it.runIf(WIN)('(M4, Windows only — the POSIX counterpart is the 0600 check of the socket file in the first test) the named pipe\'s access rules: full access for the user, SYSTEM and Administrators only; everyone else (other users, anonymous) may at most open it for READING, which cannot send a request', async () => {
    const s = await start(await project());
    expect(isPipePath(s.socket!)).toBe(true);
    const name = s.socket!.replace(/^\\\\\.\\pipe\\/, '');
    // the pipe's security descriptor, read through a client handle (ReadData + ReadPermissions)
    const ps = [
      "$ErrorActionPreference = 'Stop'",
      `$c = New-Object System.IO.Pipes.NamedPipeClientStream('.', '${name}', [System.IO.Pipes.PipeAccessRights]'ReadData,ReadPermissions', [System.IO.Pipes.PipeOptions]::None, [System.Security.Principal.TokenImpersonationLevel]::None, [System.IO.HandleInheritability]::None)`,
      '$c.Connect(5000)',
      "$c.GetAccessControl().GetSecurityDescriptorSddlForm('Owner,Access')",
      '$c.Dispose()',
      '[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
    ].join('; ');
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', windowsHide: true }).trim().split(/\r?\n/);
    const [sddl, me] = [out[0].trim(), out[out.length - 1].trim()];
    expect(sddl.startsWith(`O:${me}`), sddl).toBe(true);
    const aces = [...sddl.matchAll(/\(([^)]*)\)/g)].map((m) => m[1].split(';'));
    expect(aces.length, sddl).toBeGreaterThan(0);
    for (const [type, , rights, , , sid] of aces) {
      expect(type, sddl).toBe('A');
      const full = ['SY', 'BA', me].includes(sid);
      // FR = FILE_GENERIC_READ (no FILE_WRITE_DATA, no FILE_CREATE_PIPE_INSTANCE): cannot send a request or add an instance
      if (!full) expect(rights, `${sid} in ${sddl}`).toBe('FR');
    }
    expect(aces.some(([, , rights, , , sid]) => sid === me && rights === 'FA'), sddl).toBe(true);
  });

  it('can run without a unix socket on request', async () => {
    const s = await start(await project(), { socket: false });
    expect(s.socket).toBeNull();
  });

  it('startup errors: git missing, root is a file', async () => {
    const gitless = await start(await project(), { git: { env, binary: '/nonexistent/git-xyz' } }).catch((e: unknown) => e);
    expect(gitless).toBeInstanceOf(StartupError);
    expect((gitless as Error).message).toMatch(/git/);
    expect((gitless as StartupError).hint).toMatch(/install/i);
    const file = path.join(await tmp('hlg-file-'), 'not-a-folder');
    await fsp.writeFile(file, 'x');
    const notDir = await start(file).catch((e: unknown) => e);
    expect(notDir).toBeInstanceOf(StartupError);
  });

  it('close() during a seed copy stays within 3 s; the next start marks that compile interrupted and removes its partial app/', async () => {
    const root = await project();
    let hold = false;
    let entered = 0;
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const s = await start(root, {
      seedCopy: {
        beforeEntry: async () => {
          if (!hold) return;
          entered++;
          await held;
        },
      },
    });
    const post = (p: string, body: unknown) => fetch(`${s.url}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
    const prev = (await post('api/compile', {})).compile.id as string;
    await fsp.mkdir(path.join(root, 'agents/compiles', prev, 'app/src'), { recursive: true });
    await fsp.writeFile(path.join(root, 'agents/compiles', prev, 'app/src/main.ts'), 'x');
    await fsp.writeFile(path.join(root, 'agents/compiles', prev, 'app/src/other.ts'), 'y');
    await fsp.mkdir(path.join(root, 'agents/compiles/build', prev), { recursive: true });
    await fsp.writeFile(path.join(root, 'agents/compiles/build', prev, 'index.html'), 'ok');
    await post('api/compile/done', { id: prev, status: 'succeeded' });
    hold = true;
    const { compile } = await post('api/compile', {});
    expect(compile.preparingFrom).toBe(prev);
    await waitFor(() => entered > 0);
    const began = Date.now();
    const closing = s.close();
    setTimeout(release, 100); // the in-flight file operation settles; nothing after it starts
    await closing;
    expect(Date.now() - began).toBeLessThan(3000);
    const second = await start(root);
    const rec = (await getJson(`${second.url}api/compiles`)).compiles.find((c: { id: string }) => c.id === compile.id);
    expect(rec).toMatchObject({ state: 'failed', summary: 'interrupted (server restarted)' });
    expect(rec.preparingFrom).toBeUndefined();
    expect(fs.existsSync(path.join(root, 'agents/compiles', compile.id, 'app'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'agents/compiles', prev, 'app/src/main.ts'))).toBe(true);
  });

  it('recovers compiles interrupted by a previous run', async () => {
    const root = await project();
    const first = await start(root);
    const res = await fetch(`${first.url}api/compile`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    const id = (await res.json()).compile.id;
    await first.close();
    const second = await start(root);
    const compiles = (await getJson(`${second.url}api/compiles`)).compiles;
    expect(compiles[0]).toMatchObject({ id, state: 'failed', summary: 'interrupted (server restarted)' });
  });
});

describe('WebSocket broadcasts from the running server', () => {
  let s: RunningServer;
  let messages: WsMessage[];
  let ws: WebSocket;

  beforeAll(async () => {
    s = await start(await project());
    messages = [];
    ws = new WebSocket(`${s.url.replace('http', 'ws')}ws`);
    ws.on('message', (d) => messages.push(JSON.parse(String(d))));
    await new Promise((r) => ws.once('open', r));
    await waitFor(() => messages.length > 0);
  });
  afterAll(() => ws.close());

  const post = (p: string, body: unknown) => fetch(`${s.url}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());

  it('sends the state on connect', () => {
    expect(messages[0].type).toBe('state');
    expect((messages[0] as { state: { project: { root: string } } }).state.project.root).toBe(s.root);
  });

  it('broadcasts notifications and a following state', async () => {
    await post('api/agent/notify', { message: 'hello from the agent ✨' });
    await waitFor(() => messages.some((m) => m.type === 'notification' && m.notification.message === 'hello from the agent ✨'));
    await waitFor(() => messages.some((m) => m.type === 'state' && m.state.notifications.some((n) => n.message === 'hello from the agent ✨')));
  });

  it('broadcasts saved (and the new head in the state)', async () => {
    const saved = await post('api/save', { graphs: { 'ws/test': { description: 'x', nodes: [] } } });
    await waitFor(() => messages.some((m) => m.type === 'saved' && m.commit === saved.commit));
    await waitFor(() => messages.some((m) => m.type === 'state' && m.state.head === saved.commit.slice(0, 7)));
  });

  it('broadcasts files for external edits (watcher) and for API writes', async () => {
    await fsp.writeFile(path.join(s.root, 'graphs', 'external.yml'), 'description: from an editor\nnodes: []\n');
    await waitFor(() => messages.some((m) => m.type === 'files' && m.changes.some((c) => c.name === 'external' && c.event === 'add')));
    await fetch(`${s.url}api/graph?name=api-written`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ graph: { description: '', nodes: [] } }) });
    await waitFor(() => messages.some((m) => m.type === 'files' && m.changes.some((c) => c.name === 'api-written')));
  });

  /** Every `files` change seen so far for an entity. */
  const changesOf = (kind: string, name: string) => messages.flatMap((m) => (m.type === 'files' ? m.changes.filter((c) => c.kind === kind && c.name === name) : []));
  /** Wait until the watcher delivered an external sentinel edit — everything earlier has been broadcast by then. */
  const barrier = async (tag: string) => {
    await fsp.writeFile(path.join(s.root, 'graphs', `barrier-${tag}.yml`), `description: ${tag}\nnodes: []\n`);
    await waitFor(() => changesOf('graph', `barrier-${tag}`).length > 0);
  };

  it('agent writes over the agent socket (PUT / DELETE of graphs and node types) reach the UI as files — exactly once each', async () => {
    const viaSocket = (method: string, urlPath: string, body?: unknown) =>
      new Promise<number>((resolve, reject) => {
        const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
        const req = http.request({ socketPath: s.socket!, method, path: urlPath, headers: { 'content-type': 'application/json', 'x-halugraph-client': 'agent', ...(data ? { 'content-length': String(data.length) } : {}) } }, (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode!));
        });
        req.on('error', reject);
        req.end(data);
      });
    expect(await viaSocket('PUT', '/api/graph?name=agent/made', { graph: { description: 'by the agent', nodes: [] } })).toBe(200);
    await waitFor(() => changesOf('graph', 'agent/made').some((c) => c.event === 'add'));
    expect(await viaSocket('PUT', '/api/graph?name=agent/made', { text: 'description: edited by the agent\nnodes: []\n' })).toBe(200);
    await waitFor(() => changesOf('graph', 'agent/made').some((c) => c.event === 'change'));
    expect(await viaSocket('PUT', '/api/node?name=agent/type', { nodeType: { function: 'made by the agent' } })).toBe(200);
    await waitFor(() => changesOf('node', 'agent/type').some((c) => c.event === 'add'));
    expect(await viaSocket('DELETE', '/api/node?name=agent/type')).toBe(200);
    await waitFor(() => changesOf('node', 'agent/type').some((c) => c.event === 'unlink'));
    expect(await viaSocket('DELETE', '/api/graph?name=agent/made')).toBe(200);
    await waitFor(() => changesOf('graph', 'agent/made').some((c) => c.event === 'unlink'));
    await barrier('api');
    // the watcher's echoes of these writes are suppressed: one message per write, no duplicates
    expect(changesOf('graph', 'agent/made').map((c) => c.event)).toEqual(['add', 'change', 'unlink']);
    expect(changesOf('node', 'agent/type').map((c) => c.event)).toEqual(['add', 'unlink']);
  });

  it('an identical PUT (nothing changed on disk) broadcasts nothing', async () => {
    const body = JSON.stringify({ graph: { description: 'same', nodes: [] } });
    const putSame = () => fetch(`${s.url}api/graph?name=same-twice`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body }).then((r) => r.json());
    expect((await putSame()).changed).toBe(true);
    expect((await putSame()).changed).toBe(false);
    await barrier('same');
    expect(changesOf('graph', 'same-twice')).toEqual([{ kind: 'graph', name: 'same-twice', event: 'add' }]);
  });

  it('the UI\'s own saves arrive as saved only — their watcher echoes are suppressed (no files)', async () => {
    const saved = await post('api/save', { graphs: { 'ui/saved': { description: 'from the UI', nodes: [] } }, deleted: { graphs: ['external'] } });
    await waitFor(() => messages.some((m) => m.type === 'saved' && m.commit === saved.commit));
    await barrier('save');
    expect(changesOf('graph', 'ui/saved')).toEqual([]);
    expect(changesOf('graph', 'external').map((c) => c.event)).toEqual(['add']); // the add from the first test only
  });

  it('broadcasts compile records and state changes of the compile pipeline', async () => {
    const { compile } = await post('api/compile', {});
    await waitFor(() => messages.some((m) => m.type === 'compile' && m.compile.id === compile.id && m.compile.state === 'queued'));
    await waitFor(() => messages.some((m) => m.type === 'state' && m.state.pendingEvents > 0 && m.state.statuses.some((st) => st.key === 'compile')));
  });

  it('a deleted compile disappears from the next state broadcast', async () => {
    const { compile } = await post('api/compile', { graph: 'examples/synth' });
    await post('api/compile/cancel', { id: compile.id });
    await waitFor(() => messages.some((m) => m.type === 'state' && m.state.compiles.some((c) => c.id === compile.id && c.state === 'cancelled')));
    const res = await fetch(`${s.url}api/compiles/${compile.id}`, { method: 'DELETE', headers: { 'content-type': 'application/json' } });
    expect(res.status).toBe(200);
    const from = messages.length;
    await waitFor(() => messages.slice(from).some((m) => m.type === 'state' && !m.state.compiles.some((c) => c.id === compile.id)));
  });

  it('(M3) the state carries the asset listing from the first message on', () => {
    const first = messages[0] as { state: { assets?: { file: string }[] } };
    expect(Array.isArray(first.state.assets)).toBe(true);
    expect(first.state.assets!.map((a) => a.file)).toEqual(s.store.assets.current().map((a) => a.file));
  });

  it('(M3) an upload broadcasts a state with the new asset; a duplicate upload broadcasts nothing new', async () => {
    const data = Buffer.from('ws upload ✨ bytes');
    const res = await fetch(`${s.url}api/assets?name=${encodeURIComponent('ws note.txt')}`, { method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: data });
    expect(res.status).toBe(200);
    const up = (await res.json()) as { file: string };
    await waitFor(() => messages.some((m) => m.type === 'state' && (m.state.assets ?? []).some((a) => a.file === up.file)));
  });

  it('(M3) a file dropped into assets/ from outside (watcher) and its removal reach the state', async () => {
    const data = Buffer.from('dropped in by hand');
    const name = `${createHash('sha256').update(data).digest('hex').slice(0, 16)}-by-hand.txt`;
    await fsp.writeFile(path.join(s.root, 'assets', name), data);
    await waitFor(() => messages.some((m) => m.type === 'state' && (m.state.assets ?? []).some((a) => a.file === `assets/${name}` && a.mime === 'text/plain')));
    await fsp.rm(path.join(s.root, 'assets', name));
    const from = messages.length;
    await waitFor(() => messages.slice(from).some((m) => m.type === 'state' && !(m.state.assets ?? []).some((a) => a.file === `assets/${name}`)));
  });

  it('(M3) a cleanup that commits broadcasts saved and a state without the files', async () => {
    const data = Buffer.from('to be cleaned up');
    const up = (await (await fetch(`${s.url}api/assets?name=gone.txt`, { method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: data })).json()) as { file: string };
    // commit it via a reference, then drop the reference
    const g = { description: 'refs', nodes: [{ id: 'c', type: 'comment', action: '', inputs: [], outputs: [], attachments: [{ file: up.file, name: 'gone', role: 'reference' }] }] };
    await post('api/save', { graphs: { 'ws/refs': g } });
    await post('api/save', { deleted: { graphs: ['ws/refs'] } });
    const cleaned = await post('api/assets/cleanup', { files: [up.file] });
    expect(cleaned.removed).toEqual([up.file]);
    expect(cleaned.commit).toMatch(/^[0-9a-f]{40}$/);
    await waitFor(() => messages.some((m) => m.type === 'saved' && m.commit === cleaned.commit));
    await waitFor(() => messages.some((m) => m.type === 'state' && m.state.head === cleaned.commit.slice(0, 7) && !(m.state.assets ?? []).some((a) => a.file === up.file)));
  });

  it('project settings edits refresh ProjectInfo.hlg', async () => {
    const hlgFile = path.join(s.root, '.hlg');
    const text = fs.readFileSync(hlgFile, 'utf8').replace(/^main: .*$/m, 'main: examples/synth');
    await fsp.writeFile(hlgFile, text);
    await waitFor(async () => (await getJson(`${s.url}api/project`)).hlg.main === 'examples/synth');
  });
});

// ---------------------------------------------------------------------------
// *(M7)* hosted mode (spec §13.1), activity (§13.4), push / pull wiring (§13.8)
// ---------------------------------------------------------------------------

/** A PTY that prints a prompt at once and records what is typed (no real shell). */
class PromptPty {
  pid = 0;
  written: string[] = [];
  private data: ((d: Buffer) => void)[] = [];
  private exit: ((e: { exitCode: number | null; signal: string | null }) => void)[] = [];
  constructor() {
    setTimeout(() => this.emit('$ '), 5);
  }
  onData(cb: (d: Buffer) => void) {
    this.data.push(cb);
  }
  onExit(cb: (e: { exitCode: number | null; signal: string | null }) => void) {
    this.exit.push(cb);
  }
  write(d: Buffer | string) {
    this.written.push(d.toString());
  }
  emit(text: string) {
    for (const cb of this.data) cb(Buffer.from(text));
  }
  resize() {}
  kill() {
    queueMicrotask(() => {
      for (const cb of this.exit.splice(0)) cb({ exitCode: null, signal: 'SIGHUP' });
    });
  }
  pause() {}
  resume() {}
}

describe('(M7) hosted mode', () => {
  const HOSTED = {
    publicUrl: 'https://halugraph.example/ada/my-synth/',
    basePath: '/ada/my-synth',
    storageScope: '12.p7',
    login: 'ada',
    project: 'my-synth',
    dashboardUrl: 'https://halugraph.example/ada/',
    signInUrl: 'https://halugraph.example/_/auth/login?return=%2Fada%2Fmy-synth%2F',
    version: HALUGRAPH_VERSION,
  };
  const PREVIEW = 'https://abcdefghijklmnop.hlgpv.example/preview/';
  const ptys: PromptPty[] = [];
  const fakeTerminals = {
    load: async () => ({
      backend: {
        name: 'fake',
        spawn: () => {
          const p = new PromptPty();
          ptys.push(p);
          return p;
        },
      },
      availability: { available: true, backend: 'fake' },
    }),
  };
  let saved: { agentPath?: string; codexHome?: string; playwright?: string };
  let codexHome: string;
  beforeAll(async () => {
    // *(spec §13.7)* these hosted servers read HALUGRAPH_PLAYWRIGHT_VERSION from process.env: not from the runner's own
    // (a suite run inside a halugraph workspace has it) — the Playwright tests below pass theirs
    saved = { playwright: process.env.HALUGRAPH_PLAYWRIGHT_VERSION };
    delete process.env.HALUGRAPH_PLAYWRIGHT_VERSION;
    // a fake `codex` (current version) found through the detection-only PATH; its login folder is empty
    const dir = await tmp('hlg srv agents ✨ ');
    if (process.platform === 'win32') await fsp.writeFile(path.join(dir, 'codex.cmd'), '@echo codex-cli 0.159.2\r\n');
    else await fsp.writeFile(path.join(dir, 'codex'), '#!/bin/sh\necho codex-cli 0.159.2\n', { mode: 0o755 });
    codexHome = path.join(dir, 'codex home');
    await fsp.mkdir(codexHome);
    saved = { ...saved, agentPath: process.env.HALUGRAPH_AGENT_PATH, codexHome: process.env.CODEX_HOME };
    process.env.HALUGRAPH_AGENT_PATH = dir;
    process.env.CODEX_HOME = codexHome;
  });
  afterAll(() => {
    for (const [k, v] of [['HALUGRAPH_AGENT_PATH', saved.agentPath], ['CODEX_HOME', saved.codexHome], ['HALUGRAPH_PLAYWRIGHT_VERSION', saved.playwright]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('publishes ProjectInfo.hosted and the public previewBaseUrl; url, instance.json and the local listeners stay as locally', async () => {
    const s = await start(await project(), { hosted: { info: HOSTED, previewBaseUrl: PREVIEW, codexSandbox: 'none' } });
    const info = await getJson(`${s.url}api/project`);
    expect(info.hosted).toEqual({ ...HOSTED, localPreviewBaseUrl: `http://127.0.0.1:${s.previewPort}/preview/` });
    expect(info.previewBaseUrl).toBe(PREVIEW);
    expect(info.url).toBe(s.url);
    expect(s.url).toBe(`http://127.0.0.1:${s.port}/`);
    expect(s.previewBaseUrl).toBe(`http://127.0.0.1:${s.previewPort}/preview/`); // the local preview listener
    expect(s.terminalToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect((await readInstance(s.root))!.url).toBe(s.url);
    // the preview 404 page links to the project's public page
    const page = await (await fetch(`${s.previewBaseUrl}no-such-build/`)).text();
    expect(page).toContain(HOSTED.publicUrl);
    expect(page).not.toContain(s.url);
    // *(Preview access)* the API origin sends /preview to the preview listener inside the workspace, never the public origin
    const r = await fetch(`${s.url}preview/latest/`, { redirect: 'manual' });
    expect(r.status).toBe(302);
    expect(r.headers.get('location')).toBe(`http://127.0.0.1:${s.previewPort}/preview/latest/`);
    // local mode: no hosted field
    const local = await start(await project());
    expect((await getJson(`${local.url}api/project`)).hosted).toBeUndefined();
  });

  // a browser sends Origin with every <script type="module"> and every crossorigin stylesheet (what Vite emits): the
  // preview listener behind the public preview origin must serve those, or every hosted build is a blank page (it
  // answered them 403 JSON on ornio)
  it("the preview listener serves a page of the project's public preview origin (Origin header); the API still refuses that origin", async () => {
    const getWith = (url: string, origin: string): Promise<{ status: number; type: string }> =>
      new Promise((resolve, reject) => {
        const req = http.get(url, { headers: { origin, 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'script' }, agent: false }, (res) => {
          res.resume();
          res.on('end', () => resolve({ status: res.statusCode ?? 0, type: String(res.headers['content-type'] ?? '') }));
        });
        req.on('error', reject);
      });
    const root = await project();
    const build = path.join(root, 'agents', 'compiles', 'build', 'latest', 'assets');
    await fsp.mkdir(build, { recursive: true });
    await fsp.writeFile(path.join(build, 'index-abc.js'), 'export const ok = 1;\n');
    await fsp.writeFile(path.join(build, 'index-abc.css'), 'body { color: red; }\n');
    // as the project server starts it (projectServer.ts hostedStartOptions): the API admits the editor's public origin
    const s = await start(root, { hosted: { info: HOSTED, previewBaseUrl: PREVIEW, codexSandbox: 'none' }, allowOrigins: [new URL(HOSTED.publicUrl).origin] });
    const previewOrigin = new URL(PREVIEW).origin;
    const js = await getWith(`${s.previewBaseUrl}latest/assets/index-abc.js`, previewOrigin);
    expect(js).toEqual({ status: 200, type: expect.stringMatching(/javascript/) });
    expect(await getWith(`${s.previewBaseUrl}latest/assets/index-abc.css`, previewOrigin)).toEqual({ status: 200, type: expect.stringMatching(/^text\/css/) });
    // only that origin: not another scheme or host, not the editor's public origin
    for (const other of ['http://abcdefghijklmnop.hlgpv.example', 'https://abcdefghijklmnop.hlgpv.example:8443', 'https://abcdefghijklmnoq.hlgpv.example', 'https://halugraph.example', 'https://evil.example', 'null']) {
      expect((await getWith(`${s.previewBaseUrl}latest/assets/index-abc.js`, other)).status, other).toBe(403);
    }
    // the preview origin never reaches the API, the WebSocket or MCP (a build must not call halugraph)
    expect((await getWith(`${s.url}api/project`, previewOrigin)).status).toBe(403);
    const upgradeStatus = (p: string, headers: Record<string, string>): Promise<number> =>
      new Promise((resolve, reject) => {
        const req = http.request(`${s.url}${p}`, { headers: { connection: 'Upgrade', ...headers }, agent: false });
        req.on('upgrade', (res, sock) => {
          sock.destroy();
          resolve(res.statusCode ?? 0);
        });
        req.on('response', (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.on('error', reject);
        req.end();
      });
    const wsHeaders = { upgrade: 'websocket', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13' };
    expect(await upgradeStatus('ws', { ...wsHeaders, origin: previewOrigin })).toBe(403);
    expect(await upgradeStatus('ws', { ...wsHeaders, origin: new URL(HOSTED.publicUrl).origin })).toBe(101);
    expect(await upgradeStatus('mcp', { upgrade: 'halugraph-mcp', origin: previewOrigin })).toBe(403);
    expect((await getWith(`${s.url}api/project`, new URL(HOSTED.publicUrl).origin)).status).toBe(200);
    // local mode: the preview listener still knows no public origin
    const other = await project();
    await fsp.mkdir(path.join(other, 'agents', 'compiles', 'build', 'latest'), { recursive: true });
    await fsp.writeFile(path.join(other, 'agents', 'compiles', 'build', 'latest', 'index.html'), '<p>x</p>\n');
    const l = await start(other);
    expect((await getWith(`${l.previewBaseUrl}latest/`, previewOrigin)).status).toBe(403);
    expect((await getWith(`${l.previewBaseUrl}latest/`, `http://127.0.0.1:${l.previewPort}`)).status).toBe(200);
  });

  it('codex_sandbox none: the Codex line gains --sandbox danger-full-access; its card names codex login --device-auth while ~/.codex/auth.json is missing', async () => {
    const s = await start(await project(), { hosted: { info: HOSTED, previewBaseUrl: PREVIEW, codexSandbox: 'none' }, terminal: fakeTerminals });
    const headers = { 'content-type': 'application/json', 'x-halugraph-terminal-token': s.terminalToken };
    const available = await (await fetch(`${s.url}api/agents/available?refresh=1`, { headers })).json();
    const codex = available.agents.find((a: { id: string }) => a.id === 'codex');
    expect(codex).toMatchObject({ found: true, version: '0.159.2' });
    expect(codex.hint).toContain('codex login --device-auth');
    const before = ptys.length;
    const res = await fetch(`${s.url}api/agents/launch`, { method: 'POST', headers, body: JSON.stringify({ agent: 'codex', cols: 80, rows: 24 }) });
    expect(res.status).toBe(200);
    await waitFor(() => ptys.length > before && ptys[ptys.length - 1].written.length > 0);
    const typed = ptys[ptys.length - 1].written.join('');
    expect(typed).toContain('--sandbox danger-full-access');
    expect(typed).toContain('Read AGENTS.md and strictly follow it.');
    // logged in → no hint
    await fsp.writeFile(path.join(codexHome, 'auth.json'), '{}');
    const after = await (await fetch(`${s.url}api/agents/available?refresh=1`, { headers })).json();
    expect(after.agents.find((a: { id: string }) => a.id === 'codex').hint).toBeUndefined();
    await fsp.rm(path.join(codexHome, 'auth.json'));
  });

  it('codex_sandbox native, and local mode: the plain Codex line; no login hint locally', async () => {
    for (const extra of [{ hosted: { info: HOSTED, previewBaseUrl: PREVIEW, codexSandbox: 'native' as const } }, {}]) {
      const s = await start(await project(), { ...extra, terminal: fakeTerminals });
      const headers = { 'content-type': 'application/json', 'x-halugraph-terminal-token': s.terminalToken };
      const before = ptys.length;
      expect((await fetch(`${s.url}api/agents/launch`, { method: 'POST', headers, body: JSON.stringify({ agent: 'codex', cols: 80, rows: 24 }) })).status).toBe(200);
      await waitFor(() => ptys.length > before && ptys[ptys.length - 1].written.length > 0);
      expect(ptys[ptys.length - 1].written.join('')).not.toContain('--sandbox');
      if (!('hosted' in extra)) {
        const available = await (await fetch(`${s.url}api/agents/available?refresh=1`, { headers })).json();
        expect(available.agents.find((a: { id: string }) => a.id === 'codex').hint).toBeUndefined();
      }
    }
  });

  // *(spec §13.7 Preview access)* the agent, curl and Playwright test builds at the project server's own preview listener:
  // the public preview URL opens only in the artist's signed-in browser
  describe('Preview access: hosted.localPreviewBaseUrl', () => {
    const hostedOpts = (): Partial<StartOptions> => ({ hosted: { info: HOSTED, previewBaseUrl: PREVIEW, codexSandbox: 'none' } });
    const localBase = (s: RunningServer): string => `http://127.0.0.1:${s.previewPort}/preview/`;
    type Raw = { status: number; location?: string; type: string; body: string };
    /** A raw request over TCP or the agent socket / named pipe, with exactly the headers given (Host included). */
    const raw = (target: { socketPath: string } | { host: string; port: number }, method: string, urlPath: string, headers: Record<string, string> = {}): Promise<Raw> =>
      new Promise((resolve, reject) => {
        const req = http.request({ ...target, method, path: urlPath, headers, agent: false }, (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (c: string) => (body += c));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, location: res.headers.location, type: String(res.headers['content-type'] ?? ''), body }));
        });
        req.on('error', reject);
        req.end();
      });
    async function seedLatest(root: string): Promise<void> {
      const dir = path.join(root, 'agents', 'compiles', 'build', 'latest');
      await fsp.mkdir(path.join(dir, 'assets'), { recursive: true });
      await fsp.writeFile(path.join(dir, 'index.html'), '<h1>hosted build ✨</h1><script type="module" src="./assets/index-abc.js"></script>\n');
      await fsp.writeFile(path.join(dir, 'assets', 'index-abc.js'), 'export const ok = 1;\n');
    }

    it('is the running preview listener; previewBaseUrl stays public; /api/project, /api/state, the agent socket, hello and the WebSocket state carry it; local mode has no hosted', async () => {
      const s = await start(await project(), hostedOpts());
      const local = localBase(s);
      expect(s.info().hosted?.localPreviewBaseUrl).toBe(local);
      expect(s.info().previewBaseUrl).toBe(PREVIEW);
      expect(s.previewBaseUrl).toBe(local); // RunningServer.previewBaseUrl: the listener the supervisor proxies to
      expect((await getJson(`${s.url}api/project`)).hosted.localPreviewBaseUrl).toBe(local);
      expect((await getJson(`${s.url}api/project`)).previewBaseUrl).toBe(PREVIEW);
      expect((await getJson(`${s.url}api/state`)).project.hosted.localPreviewBaseUrl).toBe(local);
      if (s.socket) expect((await socketGet(s.socket, '/api/project')).json.hosted.localPreviewBaseUrl).toBe(local);
      const hello = await fetch(`${s.url}api/agent/hello`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-halugraph-client': 'agent' }, body: JSON.stringify({ name: 'Codex' }) }).then((r) => r.json());
      expect(hello.project.hosted.localPreviewBaseUrl).toBe(local);
      expect((hello.instructions as string).split('\n')[1]).toContain(`inside this workspace at ${local} (hosted.localPreviewBaseUrl)`);
      const ws = new WebSocket(`${s.url.replace('http', 'ws')}ws`);
      try {
        const first = await new Promise<WsMessage>((resolve, reject) => {
          ws.once('message', (d) => resolve(JSON.parse(String(d))));
          ws.once('error', reject);
        });
        expect((first as Extract<WsMessage, { type: 'state' }>).state.project.hosted?.localPreviewBaseUrl).toBe(local);
      } finally {
        ws.close();
      }
      // local mode: no hosted at all, so no local preview address and the texts of before
      const l = await start(await project());
      expect(l.info().hosted).toBeUndefined();
      expect('hosted' in (await getJson(`${l.url}api/project`))).toBe(false);
    });

    it('only the project server sets it: a value in the supervisor’s info is replaced by the listener’s own', async () => {
      const s = await start(await project(), { hosted: { info: { ...HOSTED, localPreviewBaseUrl: 'http://evil.example/preview/' }, previewBaseUrl: PREVIEW, codexSandbox: 'none' } });
      expect((await getJson(`${s.url}api/project`)).hosted.localPreviewBaseUrl).toBe(localBase(s));
    });

    it('after a restart the port and the field change together', async () => {
      const root = await project();
      const first = await start(root, hostedOpts());
      const oldPort = first.previewPort;
      expect(first.info().hosted?.localPreviewBaseUrl).toBe(localBase(first));
      await first.close();
      const blocker = await hold(oldPort); // the next start cannot get the same port back
      try {
        const again = await start(root, hostedOpts());
        expect(again.previewPort).not.toBe(oldPort);
        const local = `http://127.0.0.1:${again.previewPort}/preview/`;
        expect(again.info().hosted?.localPreviewBaseUrl).toBe(local);
        expect((await getJson(`${again.url}api/project`)).hosted.localPreviewBaseUrl).toBe(local);
        expect((await fetch(`${again.url}preview/latest/`, { redirect: 'manual' })).headers.get('location')).toBe(`${local}latest/`);
      } finally {
        if (blocker) await closeServer(blocker);
      }
    });

    it('the API listener’s /preview → 302 to the local listener whatever the Host, over TCP and over the agent socket; following it serves the build', async () => {
      const root = await project();
      await seedLatest(root);
      const s = await start(root, hostedOpts());
      const expected = `${localBase(s)}latest/?x=1`;
      const tcp = { host: '127.0.0.1', port: s.port };
      for (const host of [`127.0.0.1:${s.port}`, `localhost:${s.port}`, `[::1]:${s.port}`]) {
        for (const method of ['GET', 'HEAD']) {
          const r = await raw(tcp, method, '/preview/latest/?x=1', { host });
          expect(r.status, `${method} ${host}`).toBe(302);
          expect(r.location, `${method} ${host}`).toBe(expected);
        }
      }
      if (s.socket) {
        // the agent socket admits any Host the client invents: the target is still the fixed local origin
        for (const host of ['localhost', 'example.test', `abcdefghijklmnop.hlgpv.example`]) {
          for (const method of ['GET', 'HEAD']) {
            const r = await raw({ socketPath: s.socket }, method, '/preview/latest/?x=1', { host, 'x-halugraph-client': 'agent' });
            expect(r.status, `socket ${method} ${host}`).toBe(302);
            expect(r.location, `socket ${method} ${host}`).toBe(expected);
          }
        }
      }
      const followed = await fetch(`${s.url}preview/latest/`);
      expect(followed.status).toBe(200);
      expect(followed.url).toBe(`${localBase(s)}latest/`);
      expect(await followed.text()).toContain('<h1>hosted build ✨</h1>');
    });

    it('the local base serves a seeded build to curl (its own Host) and to a module script of its own origin (Playwright in the workspace)', async () => {
      const root = await project();
      await seedLatest(root);
      const s = await start(root, { ...hostedOpts(), allowOrigins: [new URL(HOSTED.publicUrl).origin] });
      const local = new URL(s.info().hosted!.localPreviewBaseUrl!);
      const target = { host: local.hostname, port: Number(local.port) };
      const page = await raw(target, 'GET', '/preview/latest/', { host: local.host });
      expect(page.status).toBe(200);
      expect(page.body).toContain('<h1>hosted build ✨</h1>');
      for (const name of ['127.0.0.1', 'localhost']) {
        const script = await raw(target, 'GET', '/preview/latest/assets/index-abc.js', { host: `${name}:${local.port}`, origin: `http://${name}:${local.port}`, 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'script' });
        expect(script.status, name).toBe(200);
        expect(script.type).toMatch(/javascript/);
      }
    });

    it('MCP: project_info and halugraph://project carry it; a compile event from wait_for_event names the local URL and keeps the path previewUrl', async () => {
      const s = await start(await project(), hostedOpts());
      const local = localBase(s);
      const transport = new UpgradeTransport(s.socket ? { socketPath: s.socket } : { host: '127.0.0.1', port: s.port }, s.socket ? {} : { host: `127.0.0.1:${s.port}` });
      const client = new Client({ name: 'preview-access-test', version: '1.0.0' }, { capabilities: {} });
      await client.connect(transport);
      try {
        await client.listTools();
        const info = (await client.callTool({ name: 'project_info', arguments: {} })) as { structuredContent: { previewBaseUrl: string; hosted: { localPreviewBaseUrl: string } } };
        expect(info.structuredContent.hosted.localPreviewBaseUrl).toBe(local);
        expect(info.structuredContent.previewBaseUrl).toBe(PREVIEW);
        const resource = await client.readResource({ uri: 'halugraph://project' });
        expect(JSON.parse((resource.contents[0] as { text: string }).text).hosted.localPreviewBaseUrl).toBe(local);
        await client.callTool({ name: 'hello', arguments: { name: 'Claude Code' } });
        const { compile } = await (await fetch(`${s.url}api/compile`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json();
        let event: { type: string; compileId?: string; previewUrl?: string; instructions: string } | undefined;
        for (let i = 0; i < 20 && event?.type !== 'compile'; i++) {
          event = ((await client.callTool({ name: 'wait_for_event', arguments: { timeout_s: 5 } })) as { structuredContent: typeof event }).structuredContent;
        }
        expect(event).toMatchObject({ type: 'compile', compileId: compile.id, previewUrl: `/preview/${compile.id}/` });
        const step9 = event!.instructions.split('\n').find((l) => l.startsWith('9. '));
        expect(step9).toContain(`inside this workspace at ${local}${compile.id}/`);
        expect(step9).toContain(`${PREVIEW}${compile.id}/; that address opens only in their signed-in browser`);
        expect(event!.instructions.split(MCP_PROCESS_NOTE).join('')).not.toContain(CLIENT);
      } finally {
        await client.close().catch(() => undefined);
      }
    });
  });

  // *(spec §13.7 Agent texts)* the workspace image's Playwright (HALUGRAPH_PLAYWRIGHT_VERSION): the hello and compile
  // texts name it, so an agent of a project created before the image had it still finds its browsers
  describe('Playwright in the workspace: hosted.playwrightVersion', () => {
    const PW = 'HALUGRAPH_PLAYWRIGHT_VERSION';
    const hostedWith = (env: NodeJS.ProcessEnv | undefined, info: Record<string, unknown> = HOSTED): Partial<StartOptions> => ({
      hosted: { info: info as typeof HOSTED, previewBaseUrl: PREVIEW, codexSandbox: 'none', ...(env ? { env } : {}) },
    });
    const helloOver = async (s: RunningServer): Promise<{ project: { hosted?: Record<string, unknown> }; instructions: string }> =>
      (await fetch(`${s.url}api/agent/hello`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-halugraph-client': 'agent' }, body: JSON.stringify({ name: 'Claude Code' }) })).json();

    it('a hosted server publishes it from its environment; the hello over HTTP and MCP and a compile event’s step 9 name it', async () => {
      const s = await start(await project(), hostedWith({ [PW]: '1.63.0' }));
      expect(s.info().hosted?.playwrightVersion).toBe('1.63.0');
      expect((await getJson(`${s.url}api/project`)).hosted).toEqual({ ...HOSTED, localPreviewBaseUrl: `http://127.0.0.1:${s.previewPort}/preview/`, playwrightVersion: '1.63.0' });
      const hello = await helloOver(s);
      expect(hello.project.hosted?.playwrightVersion).toBe('1.63.0');
      const lines = hello.instructions.split('\n');
      expect(lines[1]).toMatch(/^Builds are served inside this workspace at /);
      expect(lines[2]).toMatch(/^Playwright 1\.63\.0 with Chromium, Firefox and WebKit is installed here: playwright, chromium and firefox are on the PATH, the browsers in \$PLAYWRIGHT_BROWSERS_PATH — never install/);
      // the hello over MCP: the same line; a compile event (the HTTP wait: the cli text; http.ts passes the same context to both)
      const transport = new UpgradeTransport(s.socket ? { socketPath: s.socket } : { host: '127.0.0.1', port: s.port }, s.socket ? {} : { host: `127.0.0.1:${s.port}` });
      const client = new Client({ name: 'playwright-hint-test', version: '1.0.0' }, { capabilities: {} });
      await client.connect(transport);
      try {
        const mcpHello = (await client.callTool({ name: 'hello', arguments: { name: 'Codex' } })) as { structuredContent: { instructions: string } };
        expect(mcpHello.structuredContent.instructions.split('\n')[2]).toBe(lines[2]);
      } finally {
        await client.close().catch(() => undefined);
      }
      const { compile } = await (await fetch(`${s.url}api/compile`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json();
      let event: { type: string; compileId?: string; instructions: string } | undefined;
      for (let i = 0; i < 20 && event?.type !== 'compile'; i++) {
        event = await (await fetch(`${s.url}api/agent/wait`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-halugraph-client': 'agent' }, body: '{"timeout":5}' })).json();
      }
      expect(event).toMatchObject({ type: 'compile', compileId: compile.id });
      const step9 = event!.instructions.split('\n').find((l) => l.startsWith('9. '));
      expect(step9).toContain(`inside this workspace at http://127.0.0.1:${s.previewPort}/preview/${compile.id}/`);
      expect(step9).toContain('test it there with curl or Playwright (1.63.0 and its browsers are installed here; never install others), where your sandbox allows local connections');
    });

    it('read from process.env at start by default; only an x.y.z value counts; a value in the supervisor’s info is dropped', async () => {
      const saved = process.env[PW];
      try {
        process.env[PW] = '1.62.1';
        const fromProcess = await start(await project(), hostedWith(undefined));
        delete process.env[PW];
        expect(fromProcess.info().hosted?.playwrightVersion).toBe('1.62.1'); // read once, at start
        for (const bad of ['', '1.63', 'latest', '1.63.0-beta.1', ' 1.63.0']) {
          const s = await start(await project(), hostedWith({ [PW]: bad }));
          const hosted = (await getJson(`${s.url}api/project`)).hosted;
          expect('playwrightVersion' in hosted, JSON.stringify(bad)).toBe(false);
          expect((await helloOver(s)).instructions, JSON.stringify(bad)).not.toMatch(/Playwright|PLAYWRIGHT/);
          await s.close();
        }
        // only this server's environment decides: the supervisor's (gateway's) info never sets it
        const forged = await start(await project(), hostedWith({}, { ...HOSTED, playwrightVersion: '9.9.9' }));
        expect('playwrightVersion' in (await getJson(`${forged.url}api/project`)).hosted).toBe(false);
        expect((await helloOver(forged)).instructions).not.toMatch(/Playwright/);
        const replaced = await start(await project(), hostedWith({ [PW]: '1.63.0' }, { ...HOSTED, playwrightVersion: '9.9.9' }));
        expect((await getJson(`${replaced.url}api/project`)).hosted.playwrightVersion).toBe('1.63.0');
      } finally {
        if (saved === undefined) delete process.env[PW];
        else process.env[PW] = saved;
      }
    });

    it('local mode never names it, whatever the environment says', async () => {
      const saved = process.env[PW];
      try {
        process.env[PW] = '1.63.0';
        const l = await start(await project());
        expect(l.info().hosted).toBeUndefined();
        expect((await helloOver(l)).instructions).not.toMatch(/Playwright|PLAYWRIGHT/);
      } finally {
        if (saved === undefined) delete process.env[PW];
        else process.env[PW] = saved;
      }
    });
  });

  it('a malformed hosted option is a StartupError', async () => {
    await expect(start(await project(), { hosted: { info: HOSTED, previewBaseUrl: 'javascript:alert(1)', codexSandbox: 'none' } })).rejects.toBeInstanceOf(StartupError);
    await expect(start(await project(), { hosted: { info: HOSTED, previewBaseUrl: PREVIEW, codexSandbox: 'maybe' as never } })).rejects.toBeInstanceOf(StartupError);
  });

  // *(M7, auth: password, spec §13.8)* Push in the workspace: the hosted server serves the git routes as locally
  it("(auth: password) push: 'workspace' publishes hosted.push and adds a remote, pushes and pulls as in local mode", async () => {
    const remote = path.join(await tmp('hlg srv ws remote ✨ '), 'remote ✨.git');
    execFileSync('git', ['init', '--quiet', '--bare', '--initial-branch=main', remote], { env });
    const s = await start(await project(), { hosted: { info: HOSTED, previewBaseUrl: PREVIEW, codexSandbox: 'none', push: 'workspace' } });
    expect((await getJson(`${s.url}api/project`)).hosted).toEqual({ ...HOSTED, push: 'workspace', localPreviewBaseUrl: `http://127.0.0.1:${s.previewPort}/preview/` });
    const post = (p: string, body: unknown) => fetch(`${s.url}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const added = await post('api/git/remote', { url: remote });
    expect(added.status).toBe(200);
    expect((await added.json()).remote).toBe('origin');
    const op = await (await post('api/git/push', {})).json();
    let cur = op;
    await waitFor(async () => (cur = await getJson(`${s.url}api/git/operations/${op.id}`)).state !== 'running');
    expect(cur.state, JSON.stringify(cur.error)).toBe('done');
    expect(execFileSync('git', ['rev-parse', 'refs/heads/main'], { cwd: remote, env, encoding: 'utf8' }).trim()).toBe(cur.result.to);
  });

  it("(auth: password) HostedInfo.push 'workspace' alone counts too; push 'gateway' (the default) keeps the published info as given", async () => {
    const ws = await start(await project(), { hosted: { info: { ...HOSTED, push: 'workspace' }, previewBaseUrl: PREVIEW, codexSandbox: 'none' } });
    expect((await getJson(`${ws.url}api/project`)).hosted.push).toBe('workspace');
    const post = (base: string, body: unknown) => fetch(`${base}api/git/remote`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    expect((await post(ws.url, { url: 'https://github.com/ada/my-synth.git' })).status).toBe(200);
    for (const hosted of [{ info: HOSTED, previewBaseUrl: PREVIEW, codexSandbox: 'none' as const }, { info: { ...HOSTED, push: 'gateway' as const }, previewBaseUrl: PREVIEW, codexSandbox: 'none' as const, push: 'gateway' as const }]) {
      const gw = await start(await project(), { hosted });
      expect((await getJson(`${gw.url}api/project`)).hosted).toEqual({ ...HOSTED, localPreviewBaseUrl: `http://127.0.0.1:${gw.previewPort}/preview/` });
      const res = await post(gw.url, { url: 'https://github.com/ada/my-synth.git' });
      expect(res.status).toBe(409);
      expect((await res.json()).code).toBe('no-target');
    }
  });

  it('(auth: password) an unknown or contradicting push mode is a StartupError', async () => {
    await expect(start(await project(), { hosted: { info: HOSTED, previewBaseUrl: PREVIEW, codexSandbox: 'none', push: 'github' as never } })).rejects.toBeInstanceOf(StartupError);
    await expect(start(await project(), { hosted: { info: { ...HOSTED, push: 'yes' as never }, previewBaseUrl: PREVIEW, codexSandbox: 'none' } })).rejects.toBeInstanceOf(StartupError);
    await expect(start(await project(), { hosted: { info: { ...HOSTED, push: 'gateway' }, previewBaseUrl: PREVIEW, codexSandbox: 'none', push: 'workspace' } })).rejects.toThrow(/push/);
  });
});

describe('(M7) GET /api/activity on a running server', () => {
  it('terminal I/O, agent requests over TCP and the agent socket, MCP-independent; UI clients = open /ws', async () => {
    const ptysHere: PromptPty[] = [];
    const s = await start(await project(), {
      terminal: {
        load: async () => ({
          backend: {
            name: 'fake',
            spawn: () => {
              const p = new PromptPty();
              ptysHere.push(p);
              return p;
            },
          },
          availability: { available: true, backend: 'fake' },
        }),
      },
    });
    const activity = async () => getJson(`${s.url}api/activity`);
    expect(await activity()).toEqual({ lastIoAt: null, lastAgentActivityAt: null, compileActive: false, uiClients: 0 });
    const ws = new WebSocket(`${s.url.replace('http', 'ws')}ws`);
    await new Promise((r) => ws.once('message', r));
    expect((await activity()).uiClients).toBe(1);
    const headers = { 'content-type': 'application/json', 'x-halugraph-terminal-token': s.terminalToken };
    expect((await fetch(`${s.url}api/terminals`, { method: 'POST', headers, body: JSON.stringify({ cols: 80, rows: 24 }) })).status).toBe(200);
    await waitFor(async () => (await activity()).lastIoAt !== null);
    expect(Date.parse((await activity()).lastIoAt)).toBeGreaterThan(Date.now() - 60_000);
    await fetch(`${s.url}api/agent/hello`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-halugraph-client': 'agent' }, body: '{}' });
    expect((await activity()).lastAgentActivityAt).toBeNull();
    if (s.socket && !isPipePath(s.socket)) await socketGet(s.socket, '/api/graphs');
    else await fetch(`${s.url}api/graphs`, { headers: { 'x-halugraph-client': 'agent' } });
    expect((await activity()).lastAgentActivityAt).not.toBeNull();
    ws.close();
    await waitFor(async () => (await activity()).uiClients === 0);
  });

  it('close() stops a running push (its git process tree) within the shutdown budget', async () => {
    const dir = await tmp('hlg srv push hang ✨ ');
    const script = path.join(dir, 'hang ssh.mjs');
    await fsp.writeFile(script, 'setInterval(() => {}, 1000);\n');
    const sshEnv = { ...env, GIT_SSH_COMMAND: `'${process.execPath.replace(/\\/g, '/')}' '${script.replace(/\\/g, '/')}'` };
    const s = await startServer({ root: await project(), port: 0, uiDir: null, git: { env: sshEnv } });
    const post = (p: string, body: unknown) => fetch(`${s.url}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    expect((await post('api/git/remote', { url: 'ssh://example.invalid/x.git' })).status).toBe(200);
    const op = await (await post('api/git/push', {})).json();
    expect(op.state).toBe('running');
    await new Promise((r) => setTimeout(r, 300));
    const started = Date.now();
    await s.close();
    expect(Date.now() - started).toBeLessThan(3000);
  });
});
