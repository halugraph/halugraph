/**
 * The terminal reaper (POSIX): terminal trees end with the server even when the server is killed hard
 * (SIGKILL, an OOM kill, a crash) — spec §11 "Sessions end … when the server shuts down", §5.2.
 *
 * Why: a graceful shutdown kills each tree itself (killTree.ts: SIGHUP, then SIGKILL for what ignored it).
 * A hard-killed server cannot; the kernel then only hangs the PTY up, which ends the shell and every job
 * that obeys SIGHUP — a background job that ignores it (`nohup`, `trap '' HUP`) would live on forever.
 * Measured on Linux before this module: both survived a SIGKILLed server.
 *
 * How: one small detached `node` process per server (started with the first terminal, ~40 ms), reading
 * `+<pid>` / `-<pid>` lines on its stdin — the shells of the running sessions. When that pipe closes
 * (the OS closes it whenever the server process ends, however it ends) it ends every registered tree the
 * way killTree.ts does — the session (Linux: /proc stat field 6, which survives re-parenting), the process
 * group and the descendants get SIGHUP + SIGCONT, whatever is left SIGKILL after 800 ms — and exits. A
 * graceful shutdown removes every pid first (`close()`), so the reaper then just exits. It runs in its own
 * session (`detached`), so a Ctrl+C or hangup of the server's terminal never reaches it, and ignores
 * SIGINT / SIGHUP for good measure. Its child handle and pipe are unref'd: it never keeps the server alive.
 * Programs that deliberately leave the session AND the parent chain (a double-forking daemon) escape, as
 * they do from a graceful shutdown and from any terminal emulator.
 *
 * Windows needs none of this (`startReaper` → null): the pseudo console closes with the server process,
 * which ends every process attached to it — measured on real Windows with cmd (`start /b`), PowerShell
 * (`Start-Process -NoNewWindow`) and Git Bash (background jobs, also ones ignoring SIGHUP) after
 * `taskkill /F` of the server alone; cli.test.ts keeps proving it.
 */
import { spawn } from 'node:child_process';
import type { Writable } from 'node:stream';

/** The reaper program (CommonJS, run with `node -e`; plain JavaScript, no imports from the server). */
export const REAPER_SOURCE = String.raw`
'use strict';
const fs = require('fs');
const { spawnSync } = require('child_process');
const roots = new Set();
let buf = '';
let reaping = false;
for (const s of ['SIGINT', 'SIGHUP']) process.on(s, () => {});
process.stdin.on('data', (d) => {
  buf += d.toString('latin1');
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (!/^[+-][0-9]{1,10}$/.test(line)) continue;
    const pid = Number(line.slice(1));
    if (pid <= 1 || pid === process.pid) continue;
    if (line[0] === '+') roots.add(pid);
    else roots.delete(pid);
  }
});
process.stdin.on('end', reap);
process.stdin.on('error', reap);
process.stdin.on('close', reap);

function list() {
  const out = [];
  if (process.platform === 'linux') {
    let names = [];
    try { names = fs.readdirSync('/proc'); } catch (e) {}
    for (const n of names) {
      if (!/^[0-9]+$/.test(n)) continue;
      let t;
      try { t = fs.readFileSync('/proc/' + n + '/stat', 'latin1'); } catch (e) { continue; }
      const close = t.lastIndexOf(')');
      if (close < 0) continue;
      const f = t.slice(close + 2).trim().split(/\s+/);
      out.push({ pid: Number(n), ppid: Number(f[1]), pgid: Number(f[2]), sid: Number(f[3]) });
    }
    return out;
  }
  const r = spawnSync('ps', ['-A', '-o', 'pid=,ppid=,pgid='], { encoding: 'latin1', timeout: 2000 });
  for (const line of String(r.stdout || '').split('\n')) {
    const p = line.trim().split(/\s+/).map(Number);
    if (p.length >= 3 && p.slice(0, 3).every(Number.isInteger)) out.push({ pid: p[0], ppid: p[1], pgid: p[2], sid: -1 });
  }
  return out;
}

function members() {
  const procs = list();
  const set = new Set();
  for (const p of procs) if (roots.has(p.pid) || roots.has(p.sid) || roots.has(p.pgid)) set.add(p.pid);
  const children = new Map();
  for (const p of procs) {
    if (!children.has(p.ppid)) children.set(p.ppid, []);
    children.get(p.ppid).push(p.pid);
  }
  const queue = [...set, ...roots];
  while (queue.length) {
    const pid = queue.shift();
    for (const c of children.get(pid) || []) if (!set.has(c) && c > 1) { set.add(c); queue.push(c); }
  }
  set.delete(process.pid);
  set.delete(1);
  return set;
}

function signal(pids, sig) {
  for (const root of roots) { try { process.kill(-root, sig); } catch (e) {} }
  for (const pid of pids) { try { process.kill(pid, sig); } catch (e) {} }
}

function reap() {
  if (reaping) return;
  reaping = true;
  if (!roots.size) process.exit(0);
  const before = members();
  signal(before, 'SIGHUP');
  signal(before, 'SIGCONT');
  setTimeout(() => {
    const left = new Set([...before, ...members()]);
    signal(left, 'SIGKILL');
    process.exit(0);
  }, 800);
}
`;

export interface Reaper {
  /** The reaper's pid (0 if it could not be started). */
  readonly pid: number;
  /** Register a terminal's shell (its session / group leader). */
  add(pid: number): void;
  /** Forget it (the shell exited, or its tree was already ended). */
  remove(pid: number): void;
  /** Graceful end: forget everything and let the reaper exit. Idempotent; later calls are no-ops. */
  close(): void;
  /** Close the pipe WITHOUT forgetting (what the OS does when the server dies) — tests. */
  hangup(): void;
  /** Raw protocol text (tests). */
  write(text: string): void;
}

/** Start a reaper (see the module header); null on Windows (not needed there). Never throws. */
export function startReaper(opts: { platform?: NodeJS.Platform } = {}): Reaper | null {
  if ((opts.platform ?? process.platform) === 'win32') return null;
  const registered = new Set<number>();
  let stdin: Writable | null = null;
  let pid = 0;
  try {
    // only PATH (ps on macOS): never NODE_OPTIONS / loaders of the server's own start; cwd `/`: it never
    // pins the project folder
    const child = spawn(process.execPath, ['-e', REAPER_SOURCE], { detached: true, cwd: '/', stdio: ['pipe', 'ignore', 'ignore'], env: { PATH: process.env.PATH ?? '/usr/bin:/bin' } });
    child.on('error', () => undefined);
    child.unref();
    stdin = child.stdin;
    stdin?.on('error', () => undefined);
    (stdin as unknown as { unref?: () => void } | null)?.unref?.();
    pid = child.pid ?? 0;
  } catch {
    stdin = null;
  }
  const send = (text: string) => {
    if (stdin && !stdin.destroyed && stdin.writable) stdin.write(text);
  };
  return {
    get pid() {
      return pid;
    },
    add(p) {
      if (!Number.isInteger(p) || p <= 1 || registered.has(p) || !stdin) return;
      registered.add(p);
      send(`+${p}\n`);
    },
    remove(p) {
      if (!registered.delete(p)) return;
      send(`-${p}\n`);
    },
    close() {
      if (!stdin) return;
      for (const p of registered) send(`-${p}\n`);
      registered.clear();
      stdin.end();
      stdin = null;
    },
    hangup() {
      if (!stdin) return;
      stdin.destroy();
      stdin = null;
    },
    write: send,
  };
}
