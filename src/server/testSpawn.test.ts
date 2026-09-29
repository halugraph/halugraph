/**
 * testSpawn.ts: Node processes spawned by tests never outlive the test runner, even when the runner is
 * SIGKILLed (no afterAll runs), through the same stdin-pipe + e2e/parent-watch.mjs protection as the
 * e2e harness (e2e/AGENTS.md rule 9).
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { instanceFile } from './instance';
import { spawnNodeWatched } from './testSpawn';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI = path.join(REPO, 'src', 'server', 'cli.ts');
const HELPER = pathToFileURL(fileURLToPath(new URL('./testSpawn.ts', import.meta.url))).href;

const tmpDirs: string[] = [];
const kids: ChildProcess[] = [];
const pids: number[] = [];
async function tmp(prefix: string): Promise<string> {
  const dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}
afterAll(async () => {
  for (const k of kids) if (k.exitCode === null && k.signalCode === null) k.kill('SIGKILL');
  for (const pid of pids) if (pidAlive(pid)) process.kill(pid, 'SIGKILL');
  await Promise.all(tmpDirs.map((d) => fsp.rm(d, { recursive: true, force: true })));
});

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(pred: () => boolean, ms: number, what: string): Promise<void> {
  const until = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

function collect(child: ChildProcess): { out: () => string; exit: Promise<number | null> } {
  let out = '';
  child.stdout?.setEncoding('utf8').on('data', (d: string) => (out += d));
  child.stderr?.setEncoding('utf8').on('data', (d: string) => (out += d));
  return { out: () => out, exit: new Promise((r) => child.on('close', (c) => r(c))) };
}

/**
 * A separate "test runner" process that spawns `args` through the helper and prints `READY {pid}` once
 * its child printed `ready`; the caller SIGKILLs the runner — exactly like a killed vitest worker.
 */
function spawnRunner(args: string[], env: NodeJS.ProcessEnv = process.env, marker = 'ready'): Promise<{ runner: ChildProcess; pid: number }> {
  const src =
    `const { spawnNodeWatched } = await import(${JSON.stringify(HELPER)});\n` +
    `const c = spawnNodeWatched(${JSON.stringify(args)}, { cwd: ${JSON.stringify(REPO)} });\n` +
    `let o = ''; const on = (d) => { o += d; if (o.includes(${JSON.stringify(marker)})) { console.log('READY ' + c.pid); o = ''; } };\n` +
    `c.stdout.on('data', on); c.stderr.on('data', (d) => process.stderr.write(d));\n` +
    `setInterval(() => {}, 1000);`;
  const runner = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', src], { cwd: REPO, env, stdio: ['ignore', 'pipe', 'pipe'] });
  kids.push(runner);
  return new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => (runner.kill('SIGKILL'), reject(new Error(`runner never got ready:\n${out}`))), 30_000);
    const onData = (d: Buffer) => {
      out += d.toString('utf8');
      const m = /^READY (\d+)$/m.exec(out);
      if (m) {
        clearTimeout(timer);
        pids.push(Number(m[1]));
        resolve({ runner, pid: Number(m[1]) });
      }
    };
    runner.stdout!.on('data', onData);
    runner.stderr!.on('data', onData);
    runner.once('exit', (c) => (clearTimeout(timer), reject(new Error(`runner exited (${c}):\n${out}`))));
  });
}

describe('spawnNodeWatched', () => {
  it('runs node with the given args; a finished child exits on its own (the watch keeps nothing alive)', async () => {
    const child = spawnNodeWatched(['-e', 'console.log("hi " + process.argv.length)'], { cwd: REPO });
    kids.push(child);
    const { out, exit } = collect(child);
    const started = Date.now();
    expect(await exit).toBe(0);
    expect(out()).toContain('hi ');
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(child.stdin, 'stdin must be a pipe (its end is the parent-death signal)').not.toBeNull();
  });

  it('ending the stdin pipe (what the OS does when the runner dies) stops the child with SIGTERM', async () => {
    const child = spawnNodeWatched(['-e', 'process.on("SIGTERM", () => { console.log("graceful"); process.exit(0); }); console.log("ready"); setInterval(() => {}, 1000);'], { cwd: REPO });
    kids.push(child);
    const { out, exit } = collect(child);
    await waitFor(() => out().includes('ready'), 15_000, 'child ready');
    child.stdin!.end();
    expect(await exit).toBe(0);
    expect(out()).toContain('graceful');
  });

  it('a detached child (own process group) is watched too', async () => {
    const child = spawnNodeWatched(['-e', 'console.log("ready"); setInterval(() => {}, 1000);'], { cwd: REPO, detached: true });
    kids.push(child);
    const { out, exit } = collect(child);
    await waitFor(() => out().includes('ready'), 15_000, 'child ready');
    child.stdin!.end();
    await exit;
    expect(pidAlive(child.pid!)).toBe(false);
  });

  it('does not pass the e2e orphan-removal variable on unless asked', async () => {
    const env = { ...process.env, VIBEGRAPH_E2E_ORPHAN_RM: '/nope' };
    const child = spawnNodeWatched(['-e', 'console.log("rm=" + (process.env.VIBEGRAPH_E2E_ORPHAN_RM ?? "none"))'], { cwd: REPO, env });
    kids.push(child);
    const { out, exit } = collect(child);
    await exit;
    expect(out()).toContain('rm=none');
  });

  it('removeOnOrphan: the folder is removed when the runner dies', async () => {
    const dir = await tmp('vg-testspawn-orphan-');
    const src =
      `const { spawnNodeWatched } = await import(${JSON.stringify(HELPER)});\n` +
      `const c = spawnNodeWatched(['-e', 'console.log("ready"); setInterval(() => {}, 1000)'], { cwd: ${JSON.stringify(REPO)}, removeOnOrphan: ${JSON.stringify(dir)} });\n` +
      `c.stdout.on('data', () => console.log('READY ' + c.pid));\nsetInterval(() => {}, 1000);`;
    const runner = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', src], { cwd: REPO, stdio: ['ignore', 'pipe', 'pipe'] });
    kids.push(runner);
    const pid = await new Promise<number>((resolve, reject) => {
      let out = '';
      const timer = setTimeout(() => reject(new Error(out)), 30_000);
      runner.stdout!.on('data', (d: Buffer) => {
        out += d.toString();
        const m = /READY (\d+)/.exec(out);
        if (m) (clearTimeout(timer), resolve(Number(m[1])));
      });
    });
    pids.push(pid);
    runner.kill('SIGKILL');
    await waitFor(() => !pidAlive(pid), 15_000, 'child exit');
    await waitFor(() => !fs.existsSync(dir), 5000, 'folder removed');
  }, 40_000);
});

describe('a test-spawned server never outlives its runner, even when the runner is SIGKILLed', () => {
  it('a plain child with a SIGTERM handler', async () => {
    const { runner, pid } = await spawnRunner(['-e', 'process.on("SIGTERM", () => process.exit(0)); console.log("ready"); setInterval(() => {}, 1000);']);
    expect(pidAlive(pid)).toBe(true);
    runner.kill('SIGKILL');
    await waitFor(() => !pidAlive(pid), 15_000, `pid ${pid} to exit`);
  }, 40_000);

  it('the real vibegraph server (as cli.test.ts / client-server.test.ts start it) stops and releases its instance', async () => {
    const home = await tmp('vg-testspawn-home-');
    const root = path.join(await tmp('vg-testspawn-proj-'), 'my project');
    const cfg = path.join(home, 'gitconfig');
    await fsp.writeFile(cfg, '');
    const env: NodeJS.ProcessEnv = { ...process.env, VIBEGRAPH_HOME: path.join(home, 'vghome'), GIT_CONFIG_GLOBAL: cfg, GIT_CONFIG_NOSYSTEM: '1', HOME: home };
    delete env.VIBEGRAPH_PORT;
    const { runner, pid } = await spawnRunner(['--import', 'tsx', CLI, root, '--port', '0', '--no-open'], env, 'listening on');
    const instance = instanceFile(root);
    expect(fs.existsSync(instance)).toBe(true);
    runner.kill('SIGKILL');
    await waitFor(() => !pidAlive(pid), 20_000, `server pid ${pid} to exit`);
    // a graceful stop (SIGTERM, like dispose()), not a crash: the instance file is released
    expect(fs.existsSync(instance)).toBe(false);
  }, 60_000);
});
