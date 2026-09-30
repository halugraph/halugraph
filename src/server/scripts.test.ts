/**
 * The shipping pieces around the server: scripts/build.mjs (self-contained esbuild bundle),
 * bin/vibegraph.js (bundle first, sources via tsx otherwise) and scripts/dev.mjs (server + Vite dev
 * server proxy). Everything runs as real processes in temp folders outside the repository, so a
 * bundle that silently needed node_modules would fail here.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { VIBEGRAPH_VERSION } from '../shared/version';
import { forceKill, removeTree, signalChild, spawnNodeWatched } from './testSpawn';

const WIN = process.platform === 'win32';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const tmpDirs: string[] = [];
async function tmp(prefix: string): Promise<string> {
  const dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

let env: NodeJS.ProcessEnv;
const children: ChildProcess[] = [];
const groups: number[] = [];
beforeAll(async () => {
  const home = await tmp('vg-scripts-home-');
  const cfg = path.join(home, 'gitconfig');
  await fsp.writeFile(cfg, '');
  env = { ...process.env, VIBEGRAPH_HOME: path.join(home, 'vghome'), GIT_CONFIG_GLOBAL: cfg, GIT_CONFIG_NOSYSTEM: '1', HOME: home, GIT_CEILING_DIRECTORIES: fs.realpathSync(os.tmpdir()) };
  for (const k of ['VIBEGRAPH_PORT', 'VIBEGRAPH_UI_DIR', 'VIBEGRAPH_FROM_SOURCE', 'GIT_DIR', 'GIT_WORK_TREE']) delete env[k];
});
afterAll(async () => {
  for (const pid of groups) {
    try {
      process.kill(-pid, 'SIGKILL'); // the whole group: dev.mjs, the server and vite
    } catch {
      // already gone
    }
  }
  for (const c of children) if (c.exitCode === null && c.signalCode === null) forceKill(c); // Windows: taskkill /T (dev.mjs + server + vite)
  await Promise.all(tmpDirs.map((d) => removeTree(d)));
});

interface Proc {
  child: ChildProcess;
  output: () => string;
  exit: Promise<number | null>;
}

/**
 * `detached`: own process group, so a test can signal the whole group like a terminal's Ctrl+C does
 * (POSIX). `signals`: Windows — its own console, so a real Ctrl+C reaches it and everything it spawned.
 */
function run(args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; detached?: boolean; signals?: boolean } = {}): Proc {
  // watched: a server (or dev.mjs with its server and vite) never outlives a killed runner (testSpawn.ts)
  const child = spawnNodeWatched(args, { cwd: opts.cwd ?? REPO, env: { ...env, ...opts.env }, detached: opts.detached ?? false, signals: opts.signals });
  children.push(child);
  if (opts.detached) groups.push(child.pid!);
  let out = '';
  child.stdout!.setEncoding('utf8').on('data', (d: string) => (out += d));
  child.stderr!.setEncoding('utf8').on('data', (d: string) => (out += d));
  return { child, output: () => out, exit: new Promise((r) => child.on('close', (code) => r(code))) };
}

async function waitFor<T>(fn: () => Promise<T | undefined> | T | undefined, ms: number, what: string | (() => string)): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v !== undefined && v !== null && (v as unknown) !== false) return v;
    if (Date.now() > until) throw new Error(`timed out waiting for ${typeof what === 'function' ? what() : what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function freePort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as net.AddressInfo).port;
  await new Promise((r) => srv.close(r));
  return port;
}

describe('scripts/build.mjs + bin/vibegraph.js (installed layout)', () => {
  let app: string;
  beforeAll(async () => {
    app = path.join(await tmp('vg-app-'), 'vibegraph app');
    const build = run([path.join(REPO, 'scripts', 'build.mjs'), '--server-only', '--outdir', path.join(app, 'dist')]);
    expect(await build.exit, build.output()).toBe(0);
    await fsp.mkdir(path.join(app, 'bin'), { recursive: true });
    await fsp.copyFile(path.join(REPO, 'bin', 'vibegraph.js'), path.join(app, 'bin', 'vibegraph.js'));
    await fsp.copyFile(path.join(REPO, 'bin', 'vibegraph.cmd'), path.join(app, 'bin', 'vibegraph.cmd'));
    await fsp.cp(path.join(REPO, 'templates', 'project'), path.join(app, 'templates', 'project'), { recursive: true });
    await fsp.mkdir(path.join(app, 'dist', 'ui'), { recursive: true });
    await fsp.writeFile(path.join(app, 'dist', 'ui', 'index.html'), '<!doctype html><p>bundled ui ✨</p>');
  }, 60_000);

  it('produces one ESM file whose only imports are node built-ins', async () => {
    const code = await fsp.readFile(path.join(app, 'dist', 'server', 'cli.mjs'), 'utf8');
    expect(code.startsWith("import { createRequire as __vgCreateRequire } from 'node:module';")).toBe(true);
    const specifiers = [...code.matchAll(/^\s*import\s[^'"]*?from\s*["']([^"']+)["']/gm)].map((m) => m[1]);
    for (const s of specifiers) expect(s, s).toMatch(/^node:|^(fs|path|os|url|http|https|net|events|stream|crypto|util|child_process|zlib|buffer|querystring|string_decoder|tty|assert|fs\/promises|timers|worker_threads|readline|dns|async_hooks|perf_hooks|module|process)$/);
  });

  it('bin runs the bundle (--version) from a folder without node_modules', async () => {
    const p = run([path.join(app, 'bin', 'vibegraph.js'), '--version'], { cwd: app });
    expect(await p.exit).toBe(0);
    expect(p.output().trim()).toBe(`vibegraph ${VIBEGRAPH_VERSION}`);
  });

  it('the bundled server initializes a project, serves the UI next to it (dist/ui) and the API, and stops', async () => {
    const project = path.join(await tmp('vg-bundle-proj-'), 'bundled project ✨');
    const p = run([path.join(app, 'bin', 'vibegraph.js'), project, '--port', '0', '--no-open'], { cwd: app });
    const url = await waitFor(() => /listening on (http:\/\/\S+)/.exec(p.output())?.[1], 30_000, () => `the bundled server\n${p.output()}`);
    expect(fs.existsSync(path.join(project, '.vg'))).toBe(true);
    expect(await (await fetch(url)).text()).toContain('bundled ui ✨');
    expect((await (await fetch(`${url}api/project`)).json()).root).toBe(project);
    const ws = await (await fetch(`${url}api/graphs`)).json();
    expect(ws.graphs.map((g: { name: string }) => g.name)).toContain('main');
    await fetch(`${url}api/shutdown`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(await p.exit).toBe(0);
  });
});

/** Run a .cmd through cmd.exe the way Node's shell mode does (`cmd /d /s /c ""<cmd>" <args>"`). Windows only. */
function runCmd(cmdFile: string, args: string[], opts: { cwd: string }): Proc {
  const line = [`"${cmdFile}"`, ...args.map((a) => (/[\s"]/.test(a) ? `"${a}"` : a))].join(' ');
  const child = spawn('cmd.exe', ['/d', '/s', '/c', `"${line}"`], { cwd: opts.cwd, env: { ...env }, windowsVerbatimArguments: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  let out = '';
  child.stdout!.setEncoding('utf8').on('data', (d: string) => (out += d));
  child.stderr!.setEncoding('utf8').on('data', (d: string) => (out += d));
  return { child, output: () => out, exit: new Promise((r) => child.on('close', (code) => r(code))) };
}

describe('bin/vibegraph.cmd (the Windows launcher, spec §10)', () => {
  it('is a CRLF batch file that runs node "%~dp0vibegraph.js" %* and passes the exit code through', async () => {
    const text = await fsp.readFile(path.join(REPO, 'bin', 'vibegraph.cmd'), 'utf8');
    expect(text.startsWith('@echo off\r\n')).toBe(true);
    expect(text.split('\r\n').every((line, i, all) => i === all.length - 1 || !line.includes('\n'))).toBe(true); // CRLF only
    expect(text).toContain('node "%~dp0vibegraph.js" %*\r\n');
    expect(text.trimEnd().endsWith('exit /b %ERRORLEVEL%')).toBe(true);
  });

  // Windows only: needs cmd.exe (the file's content is checked on every OS above)
  it.runIf(WIN)('(Windows) runs the bundle from an installed folder with a space in its path: --version, exit codes, arguments with spaces and unicode', async () => {
    const app = path.join(await tmp('vg-cmd-'), 'vibegraph app ✨');
    const build = run([path.join(REPO, 'scripts', 'build.mjs'), '--server-only', '--outdir', path.join(app, 'dist')]);
    expect(await build.exit, build.output()).toBe(0);
    await fsp.mkdir(path.join(app, 'bin'), { recursive: true });
    for (const f of ['vibegraph.js', 'vibegraph.cmd']) await fsp.copyFile(path.join(REPO, 'bin', f), path.join(app, 'bin', f));
    await fsp.cp(path.join(REPO, 'templates', 'project'), path.join(app, 'templates', 'project'), { recursive: true });
    const cmd = path.join(app, 'bin', 'vibegraph.cmd');
    const version = runCmd(cmd, ['--version'], { cwd: app });
    expect(await version.exit, version.output()).toBe(0);
    expect(version.output().trim()).toBe(`vibegraph ${VIBEGRAPH_VERSION}`);
    const usage = runCmd(cmd, ['--definitely-not-an-option'], { cwd: app });
    expect(await usage.exit).toBe(1);
    const project = path.join(await tmp('vg-cmd-proj-'), 'my project ✨');
    const init = runCmd(cmd, ['init', project, '--name', 'Cmd Synth'], { cwd: app });
    expect(await init.exit, init.output()).toBe(0);
    expect(fs.readFileSync(path.join(project, '.vg'), 'utf8')).toContain('Cmd Synth');
    expect(init.output()).toContain(`Start it with:  vibegraph "${project}"`);
  }, 90_000);
});

describe('bin/vibegraph.js fallbacks', () => {
  it('runs the TypeScript sources through tsx in a checkout (VIBEGRAPH_FROM_SOURCE forces it)', async () => {
    const p = run([path.join(REPO, 'bin', 'vibegraph.js'), '--version'], { env: { VIBEGRAPH_FROM_SOURCE: '1' } });
    expect(await p.exit, p.output()).toBe(0);
    expect(p.output().trim()).toBe(`vibegraph ${VIBEGRAPH_VERSION}`);
  });

  it('explains an incomplete installation', async () => {
    const lonely = path.join(await tmp('vg-lonely-'), 'bin');
    await fsp.mkdir(lonely);
    await fsp.copyFile(path.join(REPO, 'bin', 'vibegraph.js'), path.join(lonely, 'vibegraph.js'));
    const p = run([path.join(lonely, 'vibegraph.js'), '--version'], { cwd: lonely });
    expect(await p.exit).toBe(1);
    expect(p.output()).toMatch(/incomplete/);
  });

  it('is executable with a node shebang', async () => {
    const text = await fsp.readFile(path.join(REPO, 'bin', 'vibegraph.js'), 'utf8');
    expect(text.startsWith('#!/usr/bin/env node\n')).toBe(true);
    if (process.platform !== 'win32') expect(fs.statSync(path.join(REPO, 'bin', 'vibegraph.js')).mode & 0o111).not.toBe(0);
  });
});

describe('scripts/dev.mjs', () => {
  it('starts the server from source plus the Vite dev server proxying the API; Ctrl+C stops both', async () => {
    const project = path.join(await tmp('vg-dev-'), 'dev project');
    const uiPort = await freePort();
    const group = !WIN;
    const p = run([path.join(REPO, 'scripts', 'dev.mjs'), project, '--port', '0', '--ui-port', String(uiPort)], { detached: group, signals: WIN });
    const info = await waitFor(
      async () => {
        try {
          const res = await fetch(`http://localhost:${uiPort}/api/project`);
          return res.ok ? ((await res.json()) as { root: string }) : undefined;
        } catch {
          return undefined;
        }
      },
      45_000,
      () => `the dev proxy\n${p.output()}`,
    );
    expect(info.root).toBe(project);
    // a mutating request through the proxy carries the dev server's Origin and must be accepted
    const res = await fetch(`http://localhost:${uiPort}/api/agent/notify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: `http://localhost:${uiPort}` },
      body: JSON.stringify({ message: 'through the dev proxy' }),
    });
    expect(res.status).toBe(200);
    // a terminal's Ctrl+C signals the whole process group: the server gets SIGINT itself AND dev.mjs forwards
    // SIGTERM. Windows: a real Ctrl+C on dev.mjs's console reaches dev.mjs, the server and vite; dev.mjs
    // then asks the server with POST /api/shutdown (never TerminateProcess)
    if (group) process.kill(-p.child.pid!, 'SIGINT');
    else signalChild(p.child, 'SIGINT');
    expect(await p.exit).toBe(0);
    await waitFor(() => !fs.existsSync(path.join(project, 'util', 'instance.json')) || undefined, 10_000, 'server shutdown');
    expect(p.output()).not.toMatch(/exiting immediately/); // the doubled signal must not skip the cleanup
    const registry = path.join(env.VIBEGRAPH_HOME!, 'instances');
    expect(fs.existsSync(registry) ? fs.readdirSync(registry) : []).toEqual([]);
  }, 60_000);
});
