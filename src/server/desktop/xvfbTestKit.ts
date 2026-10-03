/**
 * Test-only (never imported by the product): an X display for the real-zenity tests (picker.test.ts, dialogs.test.ts,
 * packaging/posixLauncher.test.ts) that never outlives its test — not when the test fails, not when it times out, not
 * when the runner itself is killed (AGENTS.md: nothing a test spawns may outlive it).
 *
 * Why: `xvfb-run` starts Xvfb in the background and stops it only from its EXIT trap, which dash does not run when the
 * shell itself is killed by a signal. So a `spawnSync(xvfb-run …, { timeout })` whose limit fired (the first
 * posixLauncher.test.ts: zenity without a D-Bus session hangs) killed only that shell and left `Xvfb :101` running
 * under init for hours; a SIGTERM to xvfb-run's process group (the first stop of picker.test.ts / dialogs.test.ts) ended
 * Xvfb but left every `/tmp/xvfb-run.XXXXXX` folder behind; a start that failed before its `stop` existed left the
 * display running until its `sleep 600` ended.
 *
 * How (`startXvfb`):
 *  - A watchdog `sh`, spawned detached (its own process group, which everything below joins), runs
 *    `xvfb-run -a -f <auth> -e <log>` — the auth file and the log in our own temp folder, so xvfb-run makes no folder
 *    of its own — around a command that writes the display and then runs `cat <&4`: it lives exactly as long as fd 4,
 *    a pipe (a socket pair) whose other end only this process holds. Every process of the group carries
 *    `HLG_XVFB_TEST=<the temp folder>` in its environment.
 *  - That pipe ends when `stop` closes it, or when the runner dies, however it dies (the OS closes it). Then the
 *    command ends and xvfb-run's own clean-up stops the X server; the watchdog, which read the same end of file, waits
 *    for xvfb-run and for the X server (its pid from `/tmp/.X<n>-lock`; each at most 5 s), removes the temp folder and
 *    SIGKILLs its whole group: whatever was still there (an xvfb-run that never got to run its command) goes too.
 *  - `stop` waits for the watchdog, SIGKILLs the group when anything of it is still there, and throws if that did not
 *    help. Every display is in a registry: `stopAllXvfb` (each file's `afterEach`) ends those a failed or timed-out
 *    test left behind; `xvfbLeftovers` (each file's `afterAll`) lists every process still carrying the marker of a
 *    display this runner started — the leftover guard.
 *  - A start that does not come up within `startMs` (default 20 s) is ended the same way and throws, with xvfb-run's
 *    log.
 *
 * `runInGroup`: a command in its own process group with a limit that kills the whole group (spawnSync's `timeout`
 * kills only the first process); after the command exits, anything it left in its group is killed too.
 *
 * Linux only (the /proc scans; xvfb-run).
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import type { Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';

/** The environment variable every process of a display's group carries (its value: the display's temp folder). */
export const XVFB_MARKER = 'HLG_XVFB_TEST';

/** The command xvfb-run runs: write `$DISPLAY` and `$XAUTHORITY`, then live as long as fd 4. */
const INNER = 'printf \'%s\\n%s\\n\' "$DISPLAY" "$XAUTHORITY" > "$1/display.tmp" && mv "$1/display.tmp" "$1/display" && exec cat <&4 >/dev/null';

/** The watchdog: `$1` the temp folder, then the xvfb-run command line. */
const WATCHDOG = [
  'dir=$1',
  'shift',
  '"$@" &',
  'run=$!',
  'cat <&4 >/dev/null',
  'i=0',
  'while kill -0 "$run" 2>/dev/null && [ "$i" -lt 100 ]; do sleep 0.05; i=$((i + 1)); done',
  'n=$(sed -n \'1s/^:\\([0-9][0-9]*\\)$/\\1/p\' "$dir/display" 2>/dev/null)',
  'x=',
  'if [ -n "$n" ]; then x=$(tr -dc 0-9 < "/tmp/.X$n-lock" 2>/dev/null); fi',
  'i=0',
  'while [ -n "$x" ] && kill -0 "$x" 2>/dev/null && [ "$i" -lt 100 ]; do sleep 0.05; i=$((i + 1)); done',
  'rm -rf "$dir"',
  'kill -KILL 0',
].join('\n');

export interface XvfbDisplay {
  env: { DISPLAY: string; XAUTHORITY: string };
  /** The display's number (`:<n>`). */
  display: number;
  /** The watchdog's pid: the process group of everything else. */
  pgid: number;
  /** The X server's pid (`/tmp/.X<n>-lock`). */
  serverPid: number;
  /** The temp folder (the auth file, xvfb-run's log); also the value of `XVFB_MARKER`. */
  dir: string;
  /** End the display: the whole group gone, the temp folder removed. Idempotent. */
  stop(): Promise<void>;
}

export interface StartXvfbOptions {
  /** The xvfb-run to run (tests inject a fake). Default `xvfb-run` from the PATH. */
  xvfbRun?: string;
  /** How long the display may take to come up (default 20 000 ms). */
  startMs?: number;
  /** Called at once with the watchdog's process group and the temp folder (tests that kill something mid-start). */
  onSpawn?: (s: { pgid: number; dir: string }) => void;
}

interface Proc {
  pid: number;
  pgid: number;
  state: string;
  cmd: string;
}

/** Every process (Linux /proc), zombies left out. */
function processes(): Proc[] {
  const out: Proc[] = [];
  for (const n of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(n)) continue;
    try {
      const stat = fs.readFileSync(`/proc/${n}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      if (fields[0] === 'Z') continue;
      out.push({ pid: Number(n), pgid: Number(fields[2]), state: fields[0], cmd: fs.readFileSync(`/proc/${n}/cmdline`, 'utf8').replace(/\0/g, ' ').trim() });
    } catch {
      // gone meanwhile
    }
  }
  return out;
}

/** The live processes of process group `pgid`. */
export function groupMembers(pgid: number): Proc[] {
  return processes().filter((p) => p.pgid === pgid);
}

/** The live processes whose environment holds `XVFB_MARKER=<marker>` (a display's `dir`). */
export function markedProcesses(marker: string): Proc[] {
  const want = `${XVFB_MARKER}=${marker}`;
  return processes().filter((p) => {
    try {
      return fs.readFileSync(`/proc/${p.pid}/environ`, 'utf8').split('\0').includes(want);
    } catch {
      return false;
    }
  });
}

/** Whether `pid` runs (a zombie does not). */
export function pidRuns(pid: number): boolean {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2)[0] !== 'Z';
  } catch {
    return false;
  }
}

async function until(fn: () => boolean, ms: number): Promise<boolean> {
  for (let waited = 0; ; waited += 20) {
    if (fn()) return true;
    if (waited >= ms) return false;
    await new Promise((r) => setTimeout(r, 20));
  }
}

function exited(child: ChildProcess, ms: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(false), ms);
    child.once('exit', () => {
      clearTimeout(t);
      resolve(true);
    });
  });
}

/** SIGKILL group `pgid` while it has members (the leader alive or not; never an empty, reusable id). */
async function killGroup(pgid: number): Promise<void> {
  if (!groupMembers(pgid).length) return;
  try {
    process.kill(-pgid, 'SIGKILL');
  } catch {
    // gone meanwhile
  }
  await until(() => groupMembers(pgid).length === 0, 5000);
}

const live = new Set<XvfbDisplay>();
const markers = new Set<string>();

/** The base of the temp folders: xvfb-run does not quote the auth file's path, so no white space in it. */
function tempBase(): string {
  return /\s/.test(os.tmpdir()) ? '/tmp' : os.tmpdir();
}

/** Start a display (see the module header). */
export async function startXvfb(opts: StartXvfbOptions = {}): Promise<XvfbDisplay> {
  const dir = await fsp.mkdtemp(path.join(tempBase(), 'hlg-xvfb-'));
  const auth = path.join(dir, 'auth');
  const log = path.join(dir, 'xvfb.log');
  const child = spawn('sh', ['-c', WATCHDOG, 'hlg-xvfb-watchdog', dir, opts.xvfbRun ?? 'xvfb-run', '-a', '-e', log, '-f', auth, 'sh', '-c', INNER, 'sh', dir], {
    detached: true,
    stdio: ['ignore', 'ignore', 'ignore', 'ignore', 'pipe'],
    env: { ...process.env, [XVFB_MARKER]: dir, TMPDIR: tempBase() },
  });
  child.unref();
  const lifeLine = child.stdio[4] as Socket;
  lifeLine.unref();
  markers.add(dir);
  const pgid = child.pid!;
  let stopping: Promise<void> | null = null;
  const display: XvfbDisplay = {
    env: { DISPLAY: '', XAUTHORITY: '' },
    display: -1,
    pgid,
    serverPid: -1,
    dir,
    stop: () =>
      (stopping ??= (async () => {
        lifeLine.destroy();
        await exited(child, 15_000);
        await killGroup(pgid);
        await fsp.rm(dir, { recursive: true, force: true });
        live.delete(display);
        const left = groupMembers(pgid);
        if (left.length) throw new Error(`xvfbTestKit: the display's group ${pgid} is still running: ${left.map((p) => `${p.pid} ${p.cmd}`).join('; ')}`);
      })()),
  };
  live.add(display);
  opts.onSpawn?.({ pgid, dir });
  const file = path.join(dir, 'display');
  const up = await until(() => fs.existsSync(file) || child.exitCode !== null || child.signalCode !== null, opts.startMs ?? 20_000);
  if (!up || !fs.existsSync(file)) {
    const why = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().slice(-2000) : '';
    await display.stop();
    throw new Error(`xvfbTestKit: no display within ${opts.startMs ?? 20_000} ms${why ? ` (xvfb-run: ${why})` : ''}`);
  }
  const [DISPLAY, XAUTHORITY] = fs.readFileSync(file, 'utf8').split('\n');
  const n = /^:(\d+)$/.exec(DISPLAY);
  let serverPid = Number.NaN;
  try {
    serverPid = Number(fs.readFileSync(`/tmp/.X${n?.[1]}-lock`, 'utf8').trim());
  } catch {
    // below
  }
  const server = processes().find((p) => p.pid === serverPid);
  if (!n || !server || server.pgid !== pgid) {
    await display.stop();
    throw new Error(`xvfbTestKit: the display ${DISPLAY} has no X server of its own (lock pid ${serverPid})`);
  }
  Object.assign(display, { env: { DISPLAY, XAUTHORITY }, display: Number(n[1]), serverPid });
  return display;
}

/** `fn` with a display that is stopped afterwards, whatever `fn` does. */
export async function withXvfb<T>(fn: (x: XvfbDisplay) => Promise<T>, opts: StartXvfbOptions = {}): Promise<T> {
  const x = await startXvfb(opts);
  try {
    return await fn(x);
  } finally {
    await x.stop();
  }
}

/** Stop every display this runner started that is still running (each file's `afterEach`). */
export async function stopAllXvfb(): Promise<void> {
  await Promise.all([...live].map((x) => x.stop()));
}

/** Every process that still carries the marker of a display this runner started (each file's `afterAll`: none). */
export function xvfbLeftovers(): { pid: number; cmd: string }[] {
  return [...markers].flatMap((m) => markedProcesses(m).map((p) => ({ pid: p.pid, cmd: p.cmd })));
}

export interface GroupRun {
  /** The command's pid: its process group. */
  pgid: number;
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/** `file args…` in its own process group (see the module header). */
export async function runInGroup(file: string, args: readonly string[], opts: { env?: NodeJS.ProcessEnv; cwd?: string; timeoutMs: number }): Promise<GroupRun> {
  const child = spawn(file, args, { detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: opts.env, cwd: opts.cwd });
  const pgid = child.pid!;
  let stdout = '';
  let stderr = '';
  child.stdout!.setEncoding('utf8').on('data', (d: string) => (stdout += d));
  child.stderr!.setEncoding('utf8').on('data', (d: string) => (stderr += d));
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    void killGroup(pgid);
  }, opts.timeoutMs);
  const [status, signal] = await new Promise<[number | null, NodeJS.Signals | null]>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, sig) => resolve([code, sig]));
  });
  clearTimeout(timer);
  // what the command left in its group (a background child holding its output open, too)
  await killGroup(pgid);
  await Promise.race([closed, new Promise((r) => setTimeout(r, 5000))]);
  return { pgid, status, signal, stdout, stderr, timedOut };
}
