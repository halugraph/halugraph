/**
 * startServer (spec §5.2–§5.4 composition): init, instance lock, TCP + unix socket, instance.json /
 * registry, WebSocket broadcasts, watcher, graceful close. Real temp projects, real git, ports 0 / free.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import WebSocket from 'ws';
import type { WsMessage } from '../shared/api';
import { VIBEGRAPH_VERSION } from '../shared/version';
import { chooseSocketPath, instanceFile, readInstance, registryFile, writeInstance } from './instance';
import { AlreadyRunningError, StartupError, startServer, type RunningServer, type StartOptions } from './server';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const tmpDirs: string[] = [];
async function tmp(prefix: string): Promise<string> {
  const dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

let env: NodeJS.ProcessEnv;
const savedHome = process.env.VIBEGRAPH_HOME;
const running: RunningServer[] = [];
beforeAll(async () => {
  const home = await tmp('vg-srv-home-');
  process.env.VIBEGRAPH_HOME = path.join(home, 'vghome');
  const cfg = path.join(home, 'gitconfig');
  await fsp.writeFile(cfg, '');
  env = { ...process.env, GIT_CONFIG_GLOBAL: cfg, GIT_CONFIG_NOSYSTEM: '1', HOME: home, GIT_CEILING_DIRECTORIES: fs.realpathSync(os.tmpdir()) };
  for (const k of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'GIT_DIR', 'GIT_WORK_TREE']) delete env[k];
});
afterAll(async () => {
  await Promise.all(running.map((s) => s.close()));
  if (savedHome === undefined) delete process.env.VIBEGRAPH_HOME;
  else process.env.VIBEGRAPH_HOME = savedHome;
  await Promise.all(tmpDirs.map((d) => fsp.rm(d, { recursive: true, force: true })));
});

async function start(root: string, extra: Partial<StartOptions> = {}): Promise<RunningServer> {
  const s = await startServer({ root, port: 0, uiDir: null, git: { env }, ...extra });
  running.push(s);
  return s;
}

async function project(name = 'proj ✨ with spaces'): Promise<string> {
  return path.join(await tmp('vg srv ü-'), name);
}

function getJson(url: string): Promise<any> {
  return fetch(url).then((r) => r.json());
}

function socketGet(socketPath: string, urlPath: string): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    http
      .get({ socketPath, path: urlPath, headers: { 'x-vibegraph-client': 'agent' } }, (res) => {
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

async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', '']);
  const pid = child.pid!;
  await new Promise((r) => child.on('exit', r));
  return pid;
}

describe('startServer', () => {
  it('initializes a new folder, listens on TCP + unix socket and writes instance.json + registry', async () => {
    const root = await project();
    const s = await start(root, { name: 'My Synth ✨', description: 'wobbly' });
    expect(s.root).toBe(root);
    expect(s.initialized?.created).toContain('.vg');
    expect(fs.existsSync(path.join(root, '.vg'))).toBe(true);
    expect(s.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);

    const info = await getJson(`${s.url}api/project`);
    expect(info).toMatchObject({ root, url: s.url, previewBaseUrl: `${s.url}preview/`, version: VIBEGRAPH_VERSION, pid: process.pid, socket: s.socket });
    expect(info.vg.name).toBe('My Synth ✨');

    const inst = await readInstance(root);
    expect(inst).toMatchObject({ pid: process.pid, root, url: s.url, host: '127.0.0.1', socket: chooseSocketPath(root), version: VIBEGRAPH_VERSION });
    expect(inst!.port).toBe(Number(new URL(s.url).port));
    expect(Date.parse(inst!.startedAt)).not.toBeNaN();
    expect(JSON.parse(fs.readFileSync(registryFile(root), 'utf8')).url).toBe(s.url);

    expect(s.socket).toBe(chooseSocketPath(root));
    const viaSocket = await socketGet(s.socket!, '/api/project');
    expect(viaSocket.status).toBe(200);
    expect(viaSocket.json.root).toBe(root);
    expect((fs.statSync(s.socket!).mode & 0o077)).toBe(0); // only the user may connect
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
const s = await startServer({ root: process.env.VG_TEST_ROOT, port: 0, uiDir: null });
await s.close();
process.stdout.write('closed\\n');`;
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
      cwd: REPO,
      env: { ...env, VG_TEST_ROOT: root },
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

  it('a second start for the same project → AlreadyRunningError (url, pid); the first keeps working', async () => {
    const root = await project();
    const first = await start(root);
    const err = await start(root).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AlreadyRunningError);
    expect(err).toMatchObject({ url: first.url, pid: process.pid, root });
    expect((await getJson(`${first.url}api/project`)).root).toBe(root);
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
    await writeInstance({ pid, root, url: 'http://127.0.0.1:1/', host: '127.0.0.1', port: 1, socket: chooseSocketPath(root), version: '0.0.1', startedAt: 'x' });
    await fsp.writeFile(chooseSocketPath(root), 'stale');
    const s = await start(root);
    expect((await readInstance(root))!.pid).toBe(process.pid);
    expect((await socketGet(s.socket!, '/api/project')).json.root).toBe(root);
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

  it('uses the tmp-dir socket for long project paths', async () => {
    const root = path.join(await tmp('vg-long-'), 'x'.repeat(90));
    const s = await start(root);
    expect(s.socket).toBe(chooseSocketPath(root));
    expect(s.socket!.startsWith(os.tmpdir())).toBe(true);
    expect((await socketGet(s.socket!, '/api/project')).json.root).toBe(root);
    await s.close();
    expect(fs.existsSync(s.socket!)).toBe(false);
  });

  it('continues TCP-only (socket null) when the socket cannot be created', async () => {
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
    expect((await readInstance(s.root))!.host).toBe('::1');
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
    const file = path.join(await tmp('vg-file-'), 'not-a-folder');
    await fsp.writeFile(file, 'x');
    const notDir = await start(file).catch((e: unknown) => e);
    expect(notDir).toBeInstanceOf(StartupError);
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

  it('broadcasts compile records and state changes of the compile pipeline', async () => {
    const { compile } = await post('api/compile', {});
    await waitFor(() => messages.some((m) => m.type === 'compile' && m.compile.id === compile.id && m.compile.state === 'queued'));
    await waitFor(() => messages.some((m) => m.type === 'state' && m.state.pendingEvents > 0 && m.state.statuses.some((st) => st.key === 'compile')));
  });

  it('project settings edits refresh ProjectInfo.vg', async () => {
    const vgFile = path.join(s.root, '.vg');
    const text = fs.readFileSync(vgFile, 'utf8').replace(/^main: .*$/m, 'main: examples/synth');
    await fsp.writeFile(vgFile, text);
    await waitFor(async () => (await getJson(`${s.url}api/project`)).vg.main === 'examples/synth');
  });
});
