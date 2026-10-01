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
import { REMOVE_TREE_BUDGET_MS, consoleCtrlScript, removeTreeRetryWait, removeTreeSync, forceKill, gracefulStopSignal, pythonCommand, removeTree, signalChild, spawnNodeWatched, taskkillArgs } from './testSpawn';

const WIN = process.platform === 'win32';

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
  for (const k of kids) if (k.exitCode === null && k.signalCode === null) forceKill(k);
  for (const pid of pids) if (pidAlive(pid)) forceKill(pid);
  await Promise.all(tmpDirs.map((d) => removeTree(d)));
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
function spawnRunner(args: string[], env: NodeJS.ProcessEnv = process.env, marker = 'ready', signals = false): Promise<{ runner: ChildProcess; pid: number }> {
  const src =
    `const { spawnNodeWatched } = await import(${JSON.stringify(HELPER)});\n` +
    `const c = spawnNodeWatched(${JSON.stringify(args)}, { cwd: ${JSON.stringify(REPO)}, signals: ${signals} });\n` +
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

  it('(M5) worker threads of the child are left alone: they inherit the preload, but their stdin is not the parent-death pipe', async () => {
    // @lydell/node-pty reads ConPTY output in a worker_threads Worker on Windows; the Worker inherits
    // execArgv (--import parent-watch.mjs), and a Worker's process.stdin ends at once — the preload must not
    // take that for the runner's death and exit the Worker (terminals would never print anything)
    const dir = await tmp('hlg-spawn-worker-');
    const script = path.join(dir, 'worker-probe.mjs'); // files, not -e: a Worker inherits -e too
    await fsp.writeFile(path.join(dir, 'worker.cjs'), "const { parentPort } = require('node:worker_threads');\nsetTimeout(() => parentPort.postMessage('alive'), 1500);\n");
    await fsp.writeFile(
      script,
      [
        "import { Worker } from 'node:worker_threads';",
        "const w = new Worker(new URL('./worker.cjs', import.meta.url)); // a file worker, like node-pty's conoutSocketWorker",
        "w.on('message', (m) => { console.log('worker ' + m); process.exit(0); });",
        "w.on('exit', (code) => { console.log('worker exited ' + code); process.exit(2); });",
      ].join('\n'),
    );
    const child = spawnNodeWatched([script], { cwd: REPO });
    kids.push(child);
    const { out, exit } = collect(child);
    expect(await exit, out()).toBe(0);
    expect(out()).toContain('worker alive');
  });

  it('ending the stdin pipe (what the OS does when the runner dies) runs the child\'s SIGTERM handler', async () => {
    const child = spawnNodeWatched(['-e', 'process.on("SIGTERM", (s) => { console.log("graceful " + s); process.exit(0); }); console.log("ready"); setInterval(() => {}, 1000);'], { cwd: REPO });
    kids.push(child);
    const { out, exit } = collect(child);
    await waitFor(() => out().includes('ready'), 15_000, 'child ready');
    child.stdin!.end();
    expect(await exit).toBe(0);
    expect(out()).toContain('graceful SIGTERM');
  });

  it('(M4) a child that only handles Ctrl+C / Ctrl+Break (the Windows CLI) is stopped through that handler — in-process, never by process.kill', async () => {
    // process.kill(self, 'SIGINT') would TerminateProcess on Windows (exit 1, no cleanup)
    const child = spawnNodeWatched(['-e', 'for (const s of ["SIGINT", "SIGBREAK"]) process.on(s, (x) => { console.log("graceful " + x); process.exit(0); }); console.log("ready"); setInterval(() => {}, 1000);'], { cwd: REPO });
    kids.push(child);
    const { out, exit } = collect(child);
    await waitFor(() => out().includes('ready'), 15_000, 'child ready');
    child.stdin!.end();
    expect(await exit).toBe(0);
    expect(out()).toContain('graceful SIGINT');
  });

  it('signalChild delivers a real Ctrl+C (SIGINT) — on Windows a console control event to the child\'s own hidden console', async () => {
    const child = spawnNodeWatched(['-e', 'process.on("SIGINT", () => { console.log("ctrl-c"); process.exit(0); }); console.log("ready"); setInterval(() => {}, 1000);'], { cwd: REPO, signals: true });
    kids.push(child);
    const { out, exit } = collect(child);
    await waitFor(() => out().includes('ready'), 15_000, 'child ready');
    signalChild(child, 'SIGINT');
    expect(await exit).toBe(0);
    expect(out()).toContain('ctrl-c');
  }, 40_000);

  it('gracefulStopSignal (SIGTERM; Windows: Ctrl+Break) reaches the child\'s handler, and a burst of two signals arrives as two', async () => {
    const stop = gracefulStopSignal();
    const child = spawnNodeWatched(['-e', `let n = 0; for (const s of ["SIGINT", ${JSON.stringify(stop)}]) process.on(s, (x) => { console.log("got " + x); if (++n === 2) process.exit(0); }); console.log("ready"); setInterval(() => {}, 1000);`], { cwd: REPO, signals: true });
    kids.push(child);
    const { out, exit } = collect(child);
    await waitFor(() => out().includes('ready'), 15_000, 'child ready');
    signalChild(child, 'SIGINT', stop);
    expect(await exit).toBe(0);
    expect(out()).toContain('got SIGINT');
    expect(out()).toContain(`got ${stop}`);
  }, 40_000);

  it('gracefulStopSignal is SIGTERM on POSIX and Ctrl+Break on Windows', () => {
    expect(gracefulStopSignal('linux')).toBe('SIGTERM');
    expect(gracefulStopSignal('darwin')).toBe('SIGTERM');
    expect(gracefulStopSignal('win32')).toBe('SIGBREAK');
  });

  it.runIf(WIN)('(Windows) SIGTERM / SIGHUP cannot be sent — an error instead of a silent TerminateProcess', () => {
    const child = spawnNodeWatched(['-e', 'setInterval(() => {}, 1000)'], { cwd: REPO, signals: true });
    kids.push(child);
    expect(() => signalChild(child, 'SIGTERM')).toThrow(/cannot be sent on Windows/);
    expect(() => signalChild(child, 'SIGHUP')).toThrow(/cannot be sent on Windows/);
    expect(child.exitCode).toBeNull();
  });

  it.runIf(WIN)('(Windows) detached (a process group to signal) is refused: POSIX only', () => {
    expect(() => spawnNodeWatched(['-e', ''], { detached: true })).toThrow(/POSIX only/);
  });

  it.runIf(WIN)('(Windows) a child spawned for signals (own console, inside the runner\'s job) dies with a killed runner at once — it never outlives it', async () => {
    const { runner, pid } = await spawnRunner(['-e', 'process.on("SIGINT", () => {}); console.log("ready"); setInterval(() => {}, 1000);'], process.env, 'ready', true);
    runner.kill('SIGKILL');
    await waitFor(() => !pidAlive(pid), 5000, `pid ${pid} to be terminated with its job`);
  }, 40_000);

  // POSIX only: process groups (on Windows `detached` is refused, see the test above)
  it.skipIf(WIN)('a detached child (own process group) is watched too', async () => {
    const child = spawnNodeWatched(['-e', 'console.log("ready"); setInterval(() => {}, 1000);'], { cwd: REPO, detached: true });
    kids.push(child);
    const { out, exit } = collect(child);
    await waitFor(() => out().includes('ready'), 15_000, 'child ready');
    child.stdin!.end();
    await exit;
    expect(pidAlive(child.pid!)).toBe(false);
  });

  it('does not pass the e2e orphan-removal variable on unless asked', async () => {
    const env = { ...process.env, HALUGRAPH_E2E_ORPHAN_RM: '/nope' };
    const child = spawnNodeWatched(['-e', 'console.log("rm=" + (process.env.HALUGRAPH_E2E_ORPHAN_RM ?? "none"))'], { cwd: REPO, env });
    kids.push(child);
    const { out, exit } = collect(child);
    await exit;
    expect(out()).toContain('rm=none');
  });

  it('removeOnOrphan: the folder is removed when the runner dies', async () => {
    const dir = await tmp('hlg-testspawn-orphan-');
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

describe('helpers', () => {
  it('consoleCtrlScript attaches to the pid\'s console and sends the events in order', () => {
    const ps = consoleCtrlScript(1234, [0, 1]);
    expect(ps).toContain('AttachConsole(pid)');
    expect(ps).toContain('GenerateConsoleCtrlEvent(e, 0)');
    expect(ps).toContain('[HlgConsoleCtrl]::Send(1234, [uint32[]]@(0,1))');
    expect(() => consoleCtrlScript(0, [0])).toThrow(/bad pid/);
    expect(() => consoleCtrlScript(1.5, [0])).toThrow(/bad pid/);
    expect(() => consoleCtrlScript(12, [])).toThrow(/events/);
    expect(() => consoleCtrlScript(12, [2])).toThrow(/events/);
  });

  it('taskkillArgs ends the whole tree forcibly', () => {
    expect(taskkillArgs(4242)).toEqual(['/PID', '4242', '/T', '/F']);
  });

  it('pythonCommand: python3; on Windows python (python3 may be the Microsoft Store stub); HALUGRAPH_TEST_PYTHON wins', () => {
    expect(pythonCommand({}, 'linux')).toBe('python3');
    expect(pythonCommand({}, 'darwin')).toBe('python3');
    expect(pythonCommand({}, 'win32')).toBe('python');
    expect(pythonCommand({ HALUGRAPH_TEST_PYTHON: 'C:\\Python311\\python.exe' }, 'win32')).toBe('C:\\Python311\\python.exe');
    expect(pythonCommand({ HALUGRAPH_TEST_PYTHON: '' }, 'linux')).toBe('python3');
  });

  it('forceKill ends a process that ignores every stop signal (Windows: with its whole tree)', async () => {
    const src = WIN
      ? 'const c = require("child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" }); console.log("GRAND " + c.pid); setInterval(() => {}, 1000);'
      : 'for (const s of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(s, () => {}); console.log("GRAND none"); setInterval(() => {}, 1000);';
    const child = spawn(process.execPath, ['-e', src], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    kids.push(child);
    const { out, exit } = collect(child);
    await waitFor(() => /GRAND (\d+|none)/.test(out()), 15_000, 'child ready');
    const grand = /GRAND (\d+)/.exec(out());
    if (grand) pids.push(Number(grand[1]));
    forceKill(child);
    await exit;
    expect(pidAlive(child.pid!)).toBe(false);
    if (grand) await waitFor(() => !pidAlive(Number(grand[1])), 10_000, 'grandchild gone (taskkill /T)');
  }, 30_000);

  it('removeTree removes nested folders and tolerates a missing one', async () => {
    const dir = await tmp('hlg-testspawn-rm-');
    await fsp.mkdir(path.join(dir, 'a', 'b ✨'), { recursive: true });
    await fsp.writeFile(path.join(dir, 'a', 'b ✨', 'f.txt'), 'x');
    await removeTree(dir);
    expect(fs.existsSync(dir)).toBe(false);
    await removeTree(dir);
  });

  it('removeTree: the TOTAL retry time is bounded (fs.rm\'s own retries are per entry and back off linearly: 20 × 100 ms ≈ 21 s for EACH held file)', async () => {
    // a fake rm that always fails with EBUSY, a fake clock: the whole removal gives up within the budget
    let clock = 0;
    let calls = 0;
    const sleeps: number[] = [];
    const busy = Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
    const err = await removeTree('C:\\x', {
      platform: 'win32',
      rm: async () => {
        calls++;
        throw busy;
      },
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
      now: () => clock,
    }).catch((e: unknown) => e);
    expect(err).toBe(busy);
    expect(clock).toBeLessThanOrEqual(REMOVE_TREE_BUDGET_MS);
    expect(clock).toBeGreaterThan(REMOVE_TREE_BUDGET_MS / 2); // it did keep trying for most of the budget
    expect(calls).toBe(sleeps.length + 1);
    expect(Math.max(...sleeps)).toBeLessThanOrEqual(500);
    expect(sleeps[0]).toBeLessThanOrEqual(50);
  });

  it('removeTreeSync (sync teardowns): the same bounded policy; removes a real tree', async () => {
    let clock = 0;
    const sleeps: number[] = [];
    const busy = Object.assign(new Error('EPERM'), { code: 'EPERM' });
    expect(() =>
      removeTreeSync('C:\\x', {
        platform: 'win32',
        rm: () => {
          throw busy;
        },
        sleep: (ms) => {
          sleeps.push(ms);
          clock += ms;
        },
        now: () => clock,
      }),
    ).toThrow(busy);
    expect(clock).toBeLessThanOrEqual(REMOVE_TREE_BUDGET_MS);
    expect(clock).toBeGreaterThan(REMOVE_TREE_BUDGET_MS / 2);
    const dir = await tmp('hlg-testspawn-rmsync-');
    await fsp.mkdir(path.join(dir, 'a', 'b ✨'), { recursive: true });
    await fsp.writeFile(path.join(dir, 'a', 'b ✨', 'f.txt'), 'x');
    removeTreeSync(dir);
    expect(fs.existsSync(dir)).toBe(false);
    removeTreeSync(dir);
    // the real sleep blocks for about the asked time
    const t0 = Date.now();
    let n = 0;
    removeTreeSync('/x', { platform: 'linux', rm: () => {
      if (++n < 2) throw Object.assign(new Error('ENOTEMPTY'), { code: 'ENOTEMPTY' });
    } });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(20);
  });

  it('removeTreeRetryWait (pure): 25 ms doubling up to 500 ms, never past the budget', () => {
    expect([0, 1, 2, 3, 4, 5, 6].map((a) => removeTreeRetryWait('EBUSY', a, 0, 'win32'))).toEqual([25, 50, 100, 200, 400, 500, 500]);
    expect(removeTreeRetryWait('EBUSY', 9, REMOVE_TREE_BUDGET_MS - 500, 'win32')).toBe(500);
    expect(removeTreeRetryWait('EBUSY', 9, REMOVE_TREE_BUDGET_MS - 499, 'win32')).toBeNull();
    expect(removeTreeRetryWait('EPERM', 0, 0, 'linux')).toBeNull();
  });

  it('removeTree: retries what Windows reports while handles close (EBUSY / EPERM / EACCES / ENOTEMPTY), everywhere ENOTEMPTY / EBUSY / EMFILE; anything else fails at once', async () => {
    const fail = (code: string) => Object.assign(new Error(code), { code });
    for (const [platform, code, retried] of [
      ['win32', 'EBUSY', true],
      ['win32', 'EPERM', true],
      ['win32', 'EACCES', true],
      ['win32', 'ENOTEMPTY', true],
      ['linux', 'ENOTEMPTY', true],
      ['linux', 'EBUSY', true],
      ['linux', 'EMFILE', true],
      ['linux', 'EPERM', false],
      ['linux', 'EACCES', false],
      ['win32', 'EINVAL', false],
    ] as const) {
      let n = 0;
      const out = await removeTree('/x', { platform, rm: async () => (++n < 3 ? Promise.reject(fail(code)) : undefined), sleep: async () => undefined, now: () => 0 }).then(
        () => 'removed',
        (e: NodeJS.ErrnoException) => e.code,
      );
      expect(out, `${platform} ${code}`).toBe(retried ? 'removed' : code);
      expect(n, `${platform} ${code}`).toBe(retried ? 3 : 1);
    }
  });
});

describe('a test-spawned server never outlives its runner, even when the runner is SIGKILLed', () => {
  it('a plain child with a SIGTERM handler', async () => {
    const { runner, pid } = await spawnRunner(['-e', 'process.on("SIGTERM", () => process.exit(0)); console.log("ready"); setInterval(() => {}, 1000);']);
    expect(pidAlive(pid)).toBe(true);
    runner.kill('SIGKILL');
    await waitFor(() => !pidAlive(pid), 15_000, `pid ${pid} to exit`);
  }, 40_000);

  it('the real halugraph server (as cli.test.ts / client-server.test.ts start it) stops and releases its instance', async () => {
    const home = await tmp('hlg-testspawn-home-');
    const root = path.join(await tmp('hlg-testspawn-proj-'), 'my project');
    const cfg = path.join(home, 'gitconfig');
    await fsp.writeFile(cfg, '');
    const env: NodeJS.ProcessEnv = { ...process.env, HALUGRAPH_HOME: path.join(home, 'hlghome'), GIT_CONFIG_GLOBAL: cfg, GIT_CONFIG_NOSYSTEM: '1', HOME: home };
    delete env.HALUGRAPH_PORT;
    const { runner, pid } = await spawnRunner(['--import', 'tsx', CLI, root, '--port', '0', '--no-open'], env, 'listening on');
    const instance = instanceFile(root);
    expect(fs.existsSync(instance)).toBe(true);
    runner.kill('SIGKILL');
    await waitFor(() => !pidAlive(pid), 20_000, `server pid ${pid} to exit`);
    // a graceful stop (its stop handler, like dispose()), not a crash: the instance file is released
    expect(fs.existsSync(instance)).toBe(false);
  }, 60_000);
});
