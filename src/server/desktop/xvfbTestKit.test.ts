/**
 * xvfbTestKit.ts: the X display of the real-zenity tests never outlives its test (AGENTS.md) — stopped by the test,
 * left behind by a test that failed or timed out (the files' `afterEach(stopAllXvfb)`), or with the runner itself
 * SIGKILLed (a child runner here): every process of its group gone (the X server included), its lock file and its
 * folder gone, no `/tmp/xvfb-run.*` folder made, nothing left carrying its marker. A start that never comes up (a fake
 * xvfb-run that hangs with a child, as the real one does when it misses Xvfb's ready signal) is ended at its limit.
 * `runInGroup` kills the whole group at its limit and what a command left in its group after it exits.
 *
 * Linux with xvfb-run and xdpyinfo only (the kit reads /proc); elsewhere the title says why.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { removeTree, spawnNodeWatched } from '../testSpawn';
import { groupMembers, markedProcesses, pidRuns, runInGroup, startXvfb, stopAllXvfb, xvfbLeftovers, type XvfbDisplay } from './xvfbTestKit';

const which = (cmd: string) => spawnSync('sh', ['-c', `command -v ${cmd}`], { stdio: 'ignore' }).status === 0;
const HAVE = process.platform === 'linux' && which('xvfb-run') && which('Xvfb') && which('xdpyinfo');
const WHY = process.platform !== 'linux' ? 'Linux only (/proc, xvfb-run)' : 'needs xvfb-run, Xvfb and xdpyinfo';

const tmpDirs: string[] = [];
async function tmp(prefix: string): Promise<string> {
  const d = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}
afterEach(stopAllXvfb);
afterAll(async () => {
  const left = xvfbLeftovers();
  await Promise.all(tmpDirs.map((d) => removeTree(d)));
  expect(left).toEqual([]);
});

const xvfbRunDirs = () => new Set(fs.readdirSync('/tmp').filter((n) => n.startsWith('xvfb-run.')));

async function until(fn: () => boolean, ms: number): Promise<boolean> {
  for (let waited = 0; ; waited += 25) {
    if (fn()) return true;
    if (waited >= ms) return false;
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** The display is gone: no process of its group, not the X server, no folder, no marker, its lock not the server's. */
function gone(x: Pick<XvfbDisplay, 'pgid' | 'serverPid' | 'dir' | 'display'>): boolean {
  let lockPid = '';
  try {
    lockPid = fs.readFileSync(`/tmp/.X${x.display}-lock`, 'utf8').trim(); // (another test may have taken the number since)
  } catch {
    // removed
  }
  return groupMembers(x.pgid).length === 0 && !pidRuns(x.serverPid) && !fs.existsSync(x.dir) && markedProcesses(x.dir).length === 0 && lockPid !== String(x.serverPid);
}

describe.runIf(HAVE)('startXvfb: a display that never outlives its test (Linux)', () => {
  it('a client can open it; stop() ends the whole group — watchdog, xvfb-run, the X server, the command — and removes its folder; xvfb-run makes no folder of its own', async () => {
    const before = xvfbRunDirs();
    const x = await startXvfb();
    expect(x.env.DISPLAY).toBe(`:${x.display}`);
    expect(x.env.XAUTHORITY).toBe(path.join(x.dir, 'auth'));
    const r = spawnSync('xdpyinfo', [], { env: { PATH: process.env.PATH, ...x.env }, encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(0);
    const members = groupMembers(x.pgid);
    expect(members.map((p) => p.pid)).toContain(x.serverPid);
    expect(members.some((p) => p.cmd.startsWith('Xvfb '))).toBe(true);
    expect(members.length).toBeGreaterThanOrEqual(4); // the watchdog, xvfb-run, Xvfb, the command (cat)
    await x.stop();
    expect(gone(x)).toBe(true);
    for (const p of members) expect(pidRuns(p.pid), `${p.pid} ${p.cmd}`).toBe(false);
    expect([...xvfbRunDirs()].filter((n) => !before.has(n))).toEqual([]);
    await x.stop(); // idempotent
  }, 60_000);

  it('a test that failed or timed out before its own stop: the afterEach hook (stopAllXvfb) ends it all the same', async () => {
    const x = await startXvfb();
    const members = groupMembers(x.pgid);
    expect(pidRuns(x.serverPid)).toBe(true);
    // (the test body would end here, throwing or abandoned by its time limit, without x.stop())
    await stopAllXvfb();
    expect(gone(x)).toBe(true);
    for (const p of members) expect(pidRuns(p.pid), `${p.pid} ${p.cmd}`).toBe(false);
  }, 60_000);

  it('the runner killed with SIGKILL (no hook runs): the display ends by itself — the pipe it lives on closes', async () => {
    const before = xvfbRunDirs();
    const dir = await tmp('hlg-xvfb-runner-');
    const runner = path.join(dir, 'runner.mjs');
    await fsp.writeFile(
      runner,
      [
        `import { startXvfb } from ${JSON.stringify(pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), 'xvfbTestKit.ts')).href)};`,
        'const x = await startXvfb();',
        'process.stdout.write(JSON.stringify({ pgid: x.pgid, serverPid: x.serverPid, dir: x.dir, display: x.display }) + "\\n");',
        'setInterval(() => undefined, 1000);',
      ].join('\n'),
    );
    const child = spawnNodeWatched([runner]);
    let out = '';
    child.stdout!.on('data', (d) => (out += d));
    let err = '';
    child.stderr!.on('data', (d) => (err += d));
    expect(await until(() => out.includes('\n') || child.exitCode !== null, 30_000), err).toBe(true);
    const x = JSON.parse(out) as Pick<XvfbDisplay, 'pgid' | 'serverPid' | 'dir' | 'display'>;
    const members = groupMembers(x.pgid);
    expect(members.map((p) => p.pid)).toContain(x.serverPid);
    child.kill('SIGKILL');
    await new Promise((r) => (child.exitCode !== null || child.signalCode !== null ? r(null) : child.once('exit', r)));
    expect(await until(() => gone(x), 15_000), JSON.stringify(groupMembers(x.pgid))).toBe(true);
    for (const p of members) expect(pidRuns(p.pid), `${p.pid} ${p.cmd}`).toBe(false);
    expect([...xvfbRunDirs()].filter((n) => !before.has(n))).toEqual([]);
  }, 60_000);

  /** An xvfb-run that hangs with a child running, as the real one does when it misses Xvfb's ready signal. */
  async function hangingXvfbRun(): Promise<string> {
    const fake = path.join(await tmp('hlg-xvfb-fake-'), 'xvfb-run');
    await fsp.writeFile(fake, '#!/bin/sh\nsleep 1000 &\nwait\n', { mode: 0o755 });
    return fake;
  }

  it('the runner killed while xvfb-run hangs (its command never ran): the watchdog kills the whole group by itself', async () => {
    const fake = await hangingXvfbRun();
    const runner = path.join(await tmp('hlg-xvfb-runner-'), 'runner.mjs');
    await fsp.writeFile(
      runner,
      [
        `import { startXvfb } from ${JSON.stringify(pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), 'xvfbTestKit.ts')).href)};`,
        `startXvfb({ xvfbRun: ${JSON.stringify(fake)}, startMs: 600000, onSpawn: (s) => process.stdout.write(JSON.stringify(s) + "\\n") }).catch(() => undefined);`,
        'setInterval(() => undefined, 1000);',
      ].join('\n'),
    );
    const child = spawnNodeWatched([runner]);
    let out = '';
    child.stdout!.on('data', (d) => (out += d));
    expect(await until(() => out.includes('\n') || child.exitCode !== null, 30_000)).toBe(true);
    const s = JSON.parse(out) as { pgid: number; dir: string };
    expect(await until(() => markedProcesses(s.dir).some((p) => p.cmd === 'sleep 1000'), 10_000)).toBe(true);
    const members = groupMembers(s.pgid);
    child.kill('SIGKILL');
    expect(await until(() => groupMembers(s.pgid).length === 0 && markedProcesses(s.dir).length === 0 && !fs.existsSync(s.dir), 15_000), JSON.stringify(groupMembers(s.pgid))).toBe(true);
    for (const p of members) expect(pidRuns(p.pid), `${p.pid} ${p.cmd}`).toBe(false);
  }, 60_000);

  it('a watchdog that was itself killed, with xvfb-run hanging: stop() still kills the whole group', async () => {
    const fake = await hangingXvfbRun();
    let spawned: { pgid: number; dir: string } | undefined;
    const pending = startXvfb({ xvfbRun: fake, startMs: 600_000, onSpawn: (s) => (spawned = s) });
    pending.catch(() => undefined);
    expect(await until(() => spawned !== undefined && markedProcesses(spawned.dir).some((p) => p.cmd === 'sleep 1000'), 10_000)).toBe(true);
    const members = groupMembers(spawned!.pgid);
    process.kill(spawned!.pgid, 'SIGKILL'); // the watchdog alone
    await stopAllXvfb();
    await expect(pending).rejects.toThrow(/no display/);
    expect(groupMembers(spawned!.pgid)).toEqual([]);
    for (const p of members) expect(pidRuns(p.pid), `${p.pid} ${p.cmd}`).toBe(false);
  }, 60_000);

  it('a start that never comes up (xvfb-run hangs with a child running) is ended at its limit, group and all, and throws', async () => {
    const fake = await hangingXvfbRun();
    const pending = startXvfb({ xvfbRun: fake, startMs: 1500 });
    let failed = '';
    pending.catch((e: Error) => (failed = e.message));
    // the stand-in for the X server runs (it carries the marker) …
    expect(await until(() => xvfbLeftovers().some((p) => p.cmd === 'sleep 1000') || failed !== '', 10_000)).toBe(true);
    const sleeper = xvfbLeftovers().find((p) => p.cmd === 'sleep 1000');
    expect(sleeper).toBeDefined();
    // … and goes with the rest at the limit
    await expect(pending).rejects.toThrow(/no display within 1500 ms/);
    expect(pidRuns(sleeper!.pid)).toBe(false);
    expect(xvfbLeftovers()).toEqual([]);
  }, 60_000);
});

describe.runIf(process.platform === 'linux')('runInGroup (Linux)', () => {
  it('its limit kills the whole group, not just the first process', async () => {
    const r = await runInGroup('sh', ['-c', 'sleep 1000 & exec sleep 1001'], { timeoutMs: 500 });
    expect(r.timedOut).toBe(true);
    expect(r.signal).toBe('SIGKILL');
    expect(groupMembers(r.pgid)).toEqual([]);
  });

  it('what a command leaves running in its group (holding its output open) is killed after it exits; the output is kept', async () => {
    const r = await runInGroup('sh', ['-c', 'sleep 1000 & echo done'], { timeoutMs: 30_000 });
    expect(r).toMatchObject({ status: 0, signal: null, stdout: 'done\n', timedOut: false });
    expect(groupMembers(r.pgid)).toEqual([]);
  });
});

it.skipIf(HAVE)(`startXvfb — skipped: ${WHY}`, () => undefined);
it.skipIf(process.platform === 'linux')('runInGroup — skipped: Linux only (/proc)', () => undefined);
