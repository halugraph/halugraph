/**
 * startServer's desktop hooks (installers, spec §5.1, §5.2, §14.5): the refusal to initialize a project inside an
 * install folder or inside `$HALUGRAPH_HOME` (nothing written), an existing project there still opening,
 * `instance.json`'s `app`, and the idle stop of `--desktop` servers with an injected clock and timer (never while a UI
 * tab is open, an agent request is recent or a terminal's shell runs — a real PTY, ended by the test and checked gone;
 * never for a server started without it). Real temp projects, real git, port 0.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { DESKTOP_TEXT, IDLE_CHECK_MS, fillText } from '../shared/desktop';
import { appDir } from './desktop/install';
import { initProject } from './init';
import { readInstance, registryFile } from './instance';
import { StartupError, startServer, type RunningServer, type StartOptions } from './server';
import { pidAlive } from './terminal/killTree';
import { waitFor } from './terminal/testTerminal';
import { removeTree } from './testSpawn';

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
  const home = await tmp('hlg-srvd-home-');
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
  await Promise.all(tmpDirs.map((d) => removeTree(d)));
});

async function start(root: string, extra: Partial<StartOptions> = {}): Promise<RunningServer> {
  const s = await startServer({ root, port: 0, uiDir: null, git: { env }, terminal: { enabled: false }, ...extra });
  running.push(s);
  return s;
}

function snapshot(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string, rel: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const r = `${rel}/${e.name}`;
      out.push(e.isDirectory() ? `${r}/` : `${r} ${fs.statSync(path.join(d, e.name)).size}`);
      if (e.isDirectory()) walk(path.join(d, e.name), r);
    }
  };
  walk(dir, '');
  return out;
}

/** A fake install folder `<B>`: `current` + `install.json` with `installer`. */
async function installFolder(): Promise<string> {
  const b = path.join(await tmp('hlg srvd B ü-'), 'halugraph');
  await fsp.mkdir(path.join(b, 'versions', '0.1.0-1a4dd61'), { recursive: true });
  await fsp.writeFile(path.join(b, 'current'), '0.1.0-1a4dd61\n');
  await fsp.writeFile(path.join(b, 'install.json'), JSON.stringify({ schema: 1, installer: 'install.sh' }));
  return b;
}

describe('startServer refuses to initialize inside an install folder or $HALUGRAPH_HOME (spec §5.1)', () => {
  it('a new folder inside an install folder → StartupError refusedOther; nothing written', async () => {
    const b = await installFolder();
    const before = snapshot(b);
    for (const root of [path.join(b, 'my project'), path.join(b, 'versions', '0.1.0-1a4dd61', 'deep', 'p'), b]) {
      const err = await start(root).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(StartupError);
      expect((err as StartupError).message).toBe(fillText(DESKTOP_TEXT.refusedOther, { path: root }));
      expect((err as StartupError).code).toBe('init-refused');
    }
    expect(snapshot(b)).toEqual(before);
  });

  it('a new folder inside $HALUGRAPH_HOME (the option, else the environment) → refused, nothing written', async () => {
    const hh = path.join(await tmp('hlg-srvd-hh-'), 'hh');
    await fsp.mkdir(hh);
    const before = snapshot(hh);
    for (const root of [path.join(hh, 'p'), hh]) {
      const err = await start(root, { halugraphHome: hh }).catch((e: unknown) => e);
      expect((err as StartupError).message).toBe(fillText(DESKTOP_TEXT.refusedOther, { path: root }));
    }
    const fromEnv = await start(path.join(process.env.HALUGRAPH_HOME!, 'x')).catch((e: unknown) => e);
    expect(fromEnv).toBeInstanceOf(StartupError);
    expect(snapshot(hh)).toEqual(before);
  });

  it('an existing project there still opens', async () => {
    const b = await installFolder();
    const root = path.join(b, 'saved here');
    await initProject(root, { git: { env } });
    const s = await start(root);
    expect(s.root).toBe(root);
    expect(s.initialized).toBeNull();
    await s.close();
  });

  it('git missing is a StartupError with code git-missing (the desktop shows the Get Git link)', async () => {
    const err = await start(path.join(await tmp('hlg-srvd-nogit-'), 'p'), { git: { env, binary: path.join(os.tmpdir(), 'no-such-git-binary') } as StartOptions['git'] }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StartupError);
    expect((err as StartupError).code).toBe('git-missing');
  });
});

describe('instance.json app (spec §5.2)', () => {
  it('is appDir() by default — the repository in a checkout — and the given folder when set', async () => {
    const s = await start(path.join(await tmp('hlg-srvd-app-'), 'p'));
    expect((await readInstance(s.root))?.app).toBe(appDir());
    expect(JSON.parse(fs.readFileSync(registryFile(s.root), 'utf8')).app).toBe(appDir());
    await s.close();
    const t = await start(path.join(await tmp('hlg-srvd-app2-'), 'p'), { app: '/opt/halugraph/versions/R' });
    expect((await readInstance(t.root))?.app).toBe('/opt/halugraph/versions/R');
    await t.close();
  });
});

describe('ProjectInfo.install (spec §14.7): an installed copy only', () => {
  /** `<B>/versions/<R>` of a fake install folder, with `desktop/release.json`, `install.json` and an update state. */
  async function installedApp(o: { current?: string } = {}): Promise<{ base: string; app: string }> {
    const base = await installFolder();
    const app = path.join(base, 'versions', '0.1.0-1a4dd61');
    await fsp.mkdir(path.join(app, 'desktop'), { recursive: true });
    await fsp.writeFile(path.join(app, 'desktop', 'release.json'), JSON.stringify({ release: '0.1.0-1a4dd61', seq: 5, channel: 'test' }));
    await fsp.writeFile(path.join(base, 'install.json'), JSON.stringify({ schema: 1, source: 'https://halugraph.com', autoUpdate: true, installer: 'install.sh', home: path.join(base, 'h'), desktopIcon: false }));
    if (o.current) {
      await fsp.mkdir(path.join(base, 'versions', o.current), { recursive: true });
      await fsp.writeFile(path.join(base, 'current'), `${o.current}\n`);
    }
    return { base, app: fs.realpathSync(app) };
  }

  async function firstState(s: RunningServer): Promise<{ project: { install?: unknown } }> {
    const ws = new WebSocket(`${s.url.replace(/^http/, 'ws')}ws`);
    try {
      return await new Promise((resolve, reject) => {
        ws.once('error', reject);
        ws.once('message', (d) => resolve((JSON.parse(String(d)) as { state: { project: { install?: unknown } } }).state));
      });
    } finally {
      ws.close();
    }
  }

  it('a server whose code runs from <B>/versions/<R> has install in GET /api/project, /api/state and the WebSocket state', async () => {
    const { app } = await installedApp();
    const s = await start(path.join(await tmp('hlg-srvd-inst-'), 'p'), { app });
    const want = { release: '0.1.0-1a4dd61', current: '0.1.0-1a4dd61', autoUpdate: true };
    expect((await (await fetch(new URL('api/project', s.url))).json()).install).toEqual(want);
    expect((await (await fetch(new URL('api/state', s.url))).json()).project.install).toEqual(want);
    expect((await firstState(s)).project.install).toEqual(want);
    await s.close();
  });

  it('…and reads it again: an update installed meanwhile shows current ≠ release', async () => {
    const { base, app } = await installedApp();
    const s = await start(path.join(await tmp('hlg-srvd-inst2-'), 'p'), { app });
    await fsp.mkdir(path.join(base, 'versions', '0.1.0-2b5ee72'), { recursive: true });
    await fsp.writeFile(path.join(base, 'current'), '0.1.0-2b5ee72\n');
    expect((await (await fetch(new URL('api/project', s.url))).json()).install).toMatchObject({ release: '0.1.0-1a4dd61', current: '0.1.0-2b5ee72' });
    expect((await firstState(s)).project.install).toMatchObject({ current: '0.1.0-2b5ee72' });
    await s.close();
  });

  it('a checkout (the default app) and a server without app have no install', async () => {
    for (const extra of [{}, { app: null }] as Partial<StartOptions>[]) {
      const s = await start(path.join(await tmp('hlg-srvd-noinst-'), 'p'), extra);
      expect((await (await fetch(new URL('api/project', s.url))).json()).install).toBeUndefined();
      expect((await firstState(s)).project.install).toBeUndefined();
      await s.close();
    }
  });
});

describe('the idle stop of desktop servers (spec §14.5)', () => {
  function clock() {
    let now = Date.now();
    let tick: () => void = () => undefined;
    return {
      opts: { now: () => now, timer: (fn: () => void, _ms: number) => ((tick = fn), { cancel: () => (tick = () => undefined) }) },
      advance: (ms: number) => {
        now += ms;
        tick();
      },
    };
  }

  async function uiClients(s: RunningServer): Promise<number> {
    const r = await fetch(new URL('api/activity', s.url));
    return ((await r.json()) as { uiClients: number }).uiClients;
  }

  async function settle(): Promise<void> {
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  }

  it('stops 30 minutes after the last reading with a UI tab open, and logs idleStop; never while the tab is open', async () => {
    const c = clock();
    const lines: string[] = [];
    const s = await start(path.join(await tmp('hlg-srvd-idle-'), 'p'), { idleStop: c.opts, log: (l) => lines.push(l) });
    let closed = false;
    void s.closed.then(() => (closed = true));
    const ws = new WebSocket(`${s.url.replace(/^http/, 'ws')}ws`);
    await new Promise((r) => ws.once('open', r));
    for (let i = 0; i < 200 && (await uiClients(s)) === 0; i++) await new Promise((r) => setTimeout(r, 5));
    for (let i = 0; i < 90; i++) c.advance(IDLE_CHECK_MS);
    await settle();
    expect(closed).toBe(false);
    ws.close();
    for (let i = 0; i < 400 && (await uiClients(s)) > 0; i++) await new Promise((r) => setTimeout(r, 5));
    for (let i = 0; i < 29; i++) c.advance(IDLE_CHECK_MS);
    await settle();
    expect(closed).toBe(false);
    expect(lines).not.toContain(DESKTOP_TEXT.idleStop);
    c.advance(IDLE_CHECK_MS);
    await s.closed;
    expect(lines).toContain(DESKTOP_TEXT.idleStop);
  }, 30_000);

  it('an agent request moves the last use (the activity reads the same injected clock)', async () => {
    const c = clock();
    const s = await start(path.join(await tmp('hlg-srvd-agent-'), 'p'), { idleStop: c.opts });
    let closed = false;
    void s.closed.then(() => (closed = true));
    for (let i = 0; i < 20; i++) c.advance(IDLE_CHECK_MS);
    // an agent request that is not one of an idle agent's (hello, wait, …)
    const res = await fetch(new URL('api/graphs', s.url), { headers: { 'x-halugraph-client': 'agent' } });
    await res.body?.cancel();
    for (let i = 0; i < 29; i++) c.advance(IDLE_CHECK_MS);
    await settle();
    expect(closed).toBe(false);
    c.advance(IDLE_CHECK_MS);
    await s.closed;
  });

  it("a running terminal (a real shell, no tab, no I/O) holds the server's idle stop; 30 minutes after its shell exits the server stops (C-F12 wiring)", async () => {
    const c = clock();
    const lines: string[] = [];
    const s = await start(path.join(await tmp('hlg-srvd-term-'), 'p'), { idleStop: c.opts, terminal: {}, log: (l) => lines.push(l) });
    expect(s.info().terminal?.available, s.info().terminal?.reason).toBe(true);
    const t = s.terminals.createSession({ shell: process.platform === 'win32' ? 'cmd' : 'sh', cols: 80, rows: 24 });
    const session = s.terminals.get(t.id)!;
    await waitFor(() => session.pid > 1, 'the shell pid');
    const pid = session.pid;
    // no UI WebSocket, no agent, no compile; the shell's own output is stamped by the real clock, before these readings
    const t0 = c.opts.now();
    for (let i = 0; i < 90; i++) c.advance(IDLE_CHECK_MS);
    // onIdle logs at once (the close itself takes a while): the log and the last use, not `closed`, tell
    expect(lines).not.toContain(DESKTOP_TEXT.idleStop);
    expect(s.idleStop!.lastUseAt()).toBe(t0 + 90 * IDLE_CHECK_MS);
    expect(s.terminals.list().find((x) => x.id === t.id)?.running).toBe(true);
    session.input('exit\r');
    await session.whenExited();
    await waitFor(() => !pidAlive(pid), `shell ${pid} gone`);
    for (let i = 0; i < 29; i++) c.advance(IDLE_CHECK_MS);
    expect(lines).not.toContain(DESKTOP_TEXT.idleStop);
    c.advance(IDLE_CHECK_MS);
    expect(lines).toContain(DESKTOP_TEXT.idleStop);
    await s.closed;
  }, 30_000);

  it('a server started without it (a terminal start) has no idle stop', async () => {
    const s = await start(path.join(await tmp('hlg-srvd-noidle-'), 'p'));
    expect(s.idleStop).toBeUndefined();
    await s.close();
  });
});
