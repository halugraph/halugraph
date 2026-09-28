/**
 * CLI (spec §5.1). Parsing, --help / --version and `init` run in-process through main(); the server
 * commands run as real processes (`node --import tsx src/server/cli.ts …`) so signals, exit codes and
 * printed lines are the real thing. Parallel-safe: temp projects, temp VIBEGRAPH_HOME, --port 0.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { VIBEGRAPH_VERSION } from '../shared/version';
import { createSignalHandler, main, parseCli } from './cli';
import { instanceFile, readInstance, registryFile } from './instance';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI = path.join(REPO, 'src', 'server', 'cli.ts');

const tmpDirs: string[] = [];
async function tmp(prefix: string): Promise<string> {
  const dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

let env: NodeJS.ProcessEnv;
const children: ChildProcess[] = [];
const saved = { ...process.env };
beforeAll(async () => {
  const home = await tmp('vg-cli-home-');
  const cfg = path.join(home, 'gitconfig');
  await fsp.writeFile(cfg, '');
  env = {
    ...process.env,
    VIBEGRAPH_HOME: path.join(home, 'vghome'),
    GIT_CONFIG_GLOBAL: cfg,
    GIT_CONFIG_NOSYSTEM: '1',
    HOME: home,
    GIT_CEILING_DIRECTORIES: fs.realpathSync(os.tmpdir()),
  };
  for (const k of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'GIT_DIR', 'GIT_WORK_TREE', 'VIBEGRAPH_PORT', 'VIBEGRAPH_UI_DIR', 'BROWSER']) delete env[k];
  Object.assign(process.env, { VIBEGRAPH_HOME: env.VIBEGRAPH_HOME, GIT_CONFIG_GLOBAL: cfg, GIT_CONFIG_NOSYSTEM: '1', GIT_CEILING_DIRECTORIES: env.GIT_CEILING_DIRECTORIES });
});
afterAll(async () => {
  for (const c of children) if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL');
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
  await Promise.all(tmpDirs.map((d) => fsp.rm(d, { recursive: true, force: true })));
});

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { out: (l: string) => out.push(l), err: (l: string) => err.push(l), isTTY: false }, out, err };
}

interface Proc {
  child: ChildProcess;
  output: () => string;
  stdout: () => string;
  exit: Promise<number | null>;
}

function cli(args: string[], extraEnv: NodeJS.ProcessEnv = {}): Proc {
  const child = spawn(process.execPath, ['--import', 'tsx', CLI, ...args], { cwd: REPO, env: { ...env, ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  let all = '';
  let out = '';
  child.stdout!.setEncoding('utf8').on('data', (d: string) => {
    all += d;
    out += d;
  });
  child.stderr!.setEncoding('utf8').on('data', (d: string) => (all += d));
  const exit = new Promise<number | null>((resolve) => child.on('close', (code) => resolve(code)));
  return { child, output: () => all, stdout: () => out, exit };
}

async function waitFor(pred: () => boolean | Promise<boolean>, ms = 25_000, what = 'condition'): Promise<void> {
  const until = Date.now() + ms;
  while (!(await pred())) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function started(p: Proc): Promise<string> {
  await waitFor(() => /listening on (http:\/\/\S+)/.test(p.output()) || p.child.exitCode !== null, 25_000, 'server start');
  const m = /listening on (http:\/\/\S+)/.exec(p.output());
  if (!m) throw new Error(`server did not start:\n${p.output()}`);
  return m[1];
}

describe('parseCli', () => {
  it('defaults: start the current folder', () => {
    expect(parseCli([], {})).toMatchObject({ command: 'start', path: '.', port: 4747, explicitPort: false, host: '127.0.0.1' });
  });

  it('subcommands and paths', () => {
    expect(parseCli(['init', 'my dir', '--name', 'N', '--description', 'D'], {})).toMatchObject({ command: 'init', path: 'my dir', name: 'N', description: 'D' });
    expect(parseCli(['list'], {})).toMatchObject({ command: 'list' });
    expect(parseCli(['stop'], {})).toMatchObject({ command: 'stop', path: '.' });
    expect(parseCli(['stop', 'x'], {})).toMatchObject({ command: 'stop', path: 'x' });
    expect(parseCli(['./init'], {})).toMatchObject({ command: 'start', path: './init' });
  });

  it('ports: explicit flag, env, 0, invalid', () => {
    expect(parseCli(['--port', '5000'], {})).toMatchObject({ port: 5000, explicitPort: true });
    expect(parseCli([], { VIBEGRAPH_PORT: '5001' })).toMatchObject({ port: 5001, explicitPort: true });
    expect(parseCli(['--port', '0'], {})).toMatchObject({ port: 0 });
    for (const bad of ['abc', '-1', '65536', '1.5', '']) expect(() => parseCli(['--port', bad], {}), bad).toThrow(/port/);
    expect(() => parseCli([], { VIBEGRAPH_PORT: 'x' })).toThrow(/VIBEGRAPH_PORT/);
  });

  it('--open / --no-open / TTY default', () => {
    expect(parseCli([], {}, true).open).toBe(true);
    expect(parseCli([], {}, false).open).toBe(false);
    expect(parseCli(['--open'], {}, false).open).toBe(true);
    expect(parseCli(['--no-open'], {}, true).open).toBe(false);
  });

  it('--ui-dir, --host, --allow-origin (repeatable)', () => {
    expect(parseCli(['--ui-dir', '/x', '--host', '::1', '--allow-origin', 'http://localhost:5173', '--allow-origin', 'http://a:1'], {})).toMatchObject({
      uiDir: '/x',
      host: '::1',
      allowOrigins: ['http://localhost:5173', 'http://a:1'],
    });
  });

  it('bare "help" / "version" are commands, not project folders ("./help" still starts a folder)', () => {
    expect(parseCli(['help'], {}).command).toBe('help');
    expect(parseCli(['version'], {}).command).toBe('version');
    expect(parseCli(['./help'], {})).toMatchObject({ command: 'start', path: './help' });
    expect(parseCli(['init', 'help'], {})).toMatchObject({ command: 'init', path: 'help' });
  });

  it('usage errors', () => {
    expect(() => parseCli(['--bogus'], {})).toThrow();
    expect(() => parseCli(['a', 'b'], {})).toThrow(/too many/);
    expect(() => parseCli(['list', 'x'], {})).toThrow(/list/);
    expect(() => parseCli(['--port'], {})).toThrow();
  });
});

describe('createSignalHandler', () => {
  function harness(windowMs = 1000) {
    let now = 0;
    const calls: string[] = [];
    const handle = createSignalHandler({ stop: (s) => calls.push(`stop ${s}`), force: (s) => calls.push(`force ${s}`), now: () => now, duplicateWindowMs: windowMs });
    return { handle, calls, advance: (ms: number) => (now += ms) };
  }

  it('the first signal stops gracefully', () => {
    const h = harness();
    h.handle('SIGINT');
    expect(h.calls).toEqual(['stop SIGINT']);
  });

  it('a burst of signals (process group + a forwarding parent like npm / dev.mjs) counts as one', () => {
    const h = harness();
    h.handle('SIGINT');
    h.advance(5);
    h.handle('SIGTERM');
    h.advance(900);
    h.handle('SIGINT');
    expect(h.calls).toEqual(['stop SIGINT']);
  });

  it('a signal after the window forces the exit (the user pressed Ctrl+C again)', () => {
    const h = harness();
    h.handle('SIGINT');
    h.advance(1001);
    h.handle('SIGINT');
    expect(h.calls).toEqual(['stop SIGINT', 'force SIGINT']);
  });
});

describe('main (in-process)', () => {
  it('--version and --help', async () => {
    const v = capture();
    expect(await main(['--version'], v.io)).toBe(0);
    expect(v.out.join('\n')).toBe(`vibegraph ${VIBEGRAPH_VERSION}`);
    const h = capture();
    expect(await main(['--help'], h.io)).toBe(0);
    const help = h.out.join('\n');
    for (const word of ['init', 'list', 'stop', '--port', '--host', '--no-open', '--ui-dir', 'VIBEGRAPH_HOME', 'VIBEGRAPH_PORT', 'VIBEGRAPH_UI_DIR']) expect(help).toContain(word);
  });

  it('usage errors exit 1 with a hint on stderr', async () => {
    const c = capture();
    expect(await main(['--port', 'nope'], c.io)).toBe(1);
    expect(c.err.join('\n')).toMatch(/port/);
    expect(c.err.join('\n')).toMatch(/--help/);
  });

  it('init creates a project (no server), is idempotent, and reports what it did', async () => {
    const dir = path.join(await tmp('vg cli ü-'), 'new project ✨');
    const c = capture();
    expect(await main(['init', dir, '--name', 'Space Synth', '--description', 'wobbly'], c.io)).toBe(0);
    expect(fs.readFileSync(path.join(dir, '.vg'), 'utf8')).toContain('Space Synth');
    expect(fs.existsSync(instanceFile(dir))).toBe(false);
    const text = c.out.join('\n');
    expect(text).toContain('initialized');
    expect(text).toContain(dir);
    expect(text).toMatch(/vibegraph '.*new project ✨'/);
    const again = capture();
    expect(await main(['init', dir], again.io)).toBe(0);
    expect(again.out.join('\n')).toMatch(/already a vibegraph project/);
  });

  it('init on a file → exit 1 with the error', async () => {
    const file = path.join(await tmp('vg-cli-f-'), 'file');
    await fsp.writeFile(file, 'x');
    const c = capture();
    expect(await main(['init', file], c.io)).toBe(1);
    expect(c.err.join('\n')).toMatch(/not a folder/);
  });

  it('list with nothing running; stop when not running → 1', async () => {
    const c = capture();
    expect(await main(['list'], c.io)).toBe(0);
    expect(c.out.join('\n')).toMatch(/no running/);
    const j = capture();
    expect(await main(['list', '--json'], j.io)).toBe(0);
    expect(JSON.parse(j.out.join('\n'))).toEqual([]);
    const s = capture();
    expect(await main(['stop', await tmp('vg-cli-none-')], s.io)).toBe(1);
    expect(s.err.join('\n')).toMatch(/not running/);
  });
});

describe('vibegraph as a process', () => {
  it('starts, prints the documented lines, answers HTTP, stops on SIGTERM with exit 0', async () => {
    const root = path.join(await tmp('vg cli proc ü-'), 'my project ✨');
    const p = cli([root, '--port', '0', '--no-open', '--name', 'Proc ✨']);
    const url = await started(p);
    await waitFor(() => /Start your agent/.test(p.stdout()), 5000, 'all lines');
    const lines = p.stdout().split('\n');
    expect(lines[0]).toBe(`vibegraph ${VIBEGRAPH_VERSION} — project "Proc ✨" at ${root}`);
    expect(lines[1]).toMatch(/^vibegraph: listening on http:\/\/127\.0\.0\.1:\d+\/$/);
    expect(lines[2]).toBe(`vibegraph: agent socket ${root}/util/vibegraph.sock`);
    expect(lines[3]).toBe(`Start your agent:  cd '${root}' && claude   then say: "Read AGENTS.md and strictly follow it."`);
    const info = await (await fetch(`${url}api/project`)).json();
    expect(info.root).toBe(root);
    expect((await readInstance(root))?.url).toBe(url);
    p.child.kill('SIGTERM');
    expect(await p.exit).toBe(0);
    expect(fs.existsSync(instanceFile(root))).toBe(false);
  });

  it('second start for the same project → exit 3 with the documented message; list and stop work', async () => {
    const root = path.join(await tmp('vg-cli-dup-'), 'dup');
    const first = cli([root, '--port', '0', '--no-open']);
    const url = await started(first);
    const pid = first.child.pid!;

    const second = cli([root, '--port', '0', '--no-open']);
    expect(await second.exit).toBe(3);
    expect(second.output()).toContain(`vibegraph: already running for ${root} at ${url} (pid ${pid})`);

    const list = cli(['list', '--json']);
    expect(await list.exit).toBe(0);
    const entries = JSON.parse(list.stdout()) as { root: string; url: string }[];
    expect(entries.find((e) => e.root === root)?.url).toBe(url);
    const listText = cli(['list']);
    expect(await listText.exit).toBe(0);
    expect(listText.stdout()).toContain(url);
    expect(listText.stdout()).toContain(root);

    const stop = cli(['stop', root]);
    expect(await stop.exit).toBe(0);
    expect(stop.stdout()).toMatch(/stopped/);
    expect(await first.exit).toBe(0);
    expect(fs.existsSync(instanceFile(root))).toBe(false);
  });

  it('SIGINT (Ctrl+C) stops gracefully with exit 0', async () => {
    const root = path.join(await tmp('vg-cli-int-'), 'p');
    const p = cli([root, '--port', '0', '--no-open']);
    await started(p);
    p.child.kill('SIGINT');
    expect(await p.exit).toBe(0);
    expect(p.output()).toMatch(/stopping \(SIGINT\)/);
    expect(fs.existsSync(instanceFile(root))).toBe(false);
  });

  it('Ctrl+C under a forwarding parent (SIGINT + SIGTERM at once) still stops gracefully and cleans up', async () => {
    // npm run dev: the terminal signals the whole process group AND dev.mjs forwards SIGTERM
    const root = path.join(await tmp('vg-cli-burst-'), 'p');
    const p = cli([root, '--port', '0', '--no-open']);
    await started(p);
    await waitFor(() => fs.existsSync(registryFile(root)), 5000, 'registry entry');
    p.child.kill('SIGINT');
    p.child.kill('SIGTERM');
    expect(await p.exit, p.output()).toBe(0);
    expect(p.output()).not.toMatch(/exiting immediately/);
    expect(fs.existsSync(instanceFile(root))).toBe(false);
    expect(fs.existsSync(registryFile(root))).toBe(false);
  });

  it('bare "help" prints the usage and creates no folder', async () => {
    const cwd = await tmp('vg-cli-help-');
    const tsx = pathToFileURL(path.join(REPO, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href; // cwd is outside the repo
    const child = spawn(process.execPath, ['--import', tsx, CLI, 'help'], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    children.push(child);
    let out = '';
    child.stdout!.setEncoding('utf8').on('data', (d: string) => (out += d));
    const code = await new Promise<number | null>((r) => child.on('close', (c) => r(c)));
    expect(code).toBe(0);
    expect(out).toContain('Usage:');
    expect(fs.existsSync(path.join(cwd, 'help'))).toBe(false);
  });

  it('POST /api/shutdown ends the process with exit 0', async () => {
    const root = path.join(await tmp('vg-cli-sd-'), 'p');
    const p = cli([root, '--port', '0', '--no-open']);
    const url = await started(p);
    const res = await fetch(`${url}api/shutdown`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(res.status).toBe(200);
    expect(await p.exit).toBe(0);
  });

  it('startup errors → exit 1: a busy explicit port, a file as project', async () => {
    const blocker = net.createServer();
    await new Promise<void>((r) => blocker.listen(0, '127.0.0.1', r));
    const busy = (blocker.address() as net.AddressInfo).port;
    try {
      const p = cli([path.join(await tmp('vg-cli-busy-'), 'p'), '--port', String(busy), '--no-open']);
      expect(await p.exit).toBe(1);
      expect(p.output()).toContain(String(busy));
      expect(p.output()).toMatch(/--port/);
    } finally {
      await new Promise((r) => blocker.close(r));
    }
    const file = path.join(await tmp('vg-cli-file-'), 'f');
    await fsp.writeFile(file, 'x');
    const f = cli([file, '--port', '0', '--no-open']);
    expect(await f.exit).toBe(1);
    expect(f.output()).toMatch(/not a folder/);
  });

  it('usage error → exit 1', async () => {
    const p = cli(['--definitely-not-an-option']);
    expect(await p.exit).toBe(1);
  });
});
