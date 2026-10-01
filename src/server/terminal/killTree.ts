/**
 * Ending a terminal's whole process tree (spec §11: "the process group is killed"; §5.2: shutdown < 3 s).
 *
 * POSIX: a PTY shell is a session leader (setsid), so its session id and process group id are its pid.
 * But an interactive shell with job control starts every job in its OWN process group, and a program may
 * leave the session (setsid) — so the members are: every process of the shell's session (Linux: field 6 of
 * /proc/<pid>/stat), of its process group, and every descendant by parent pid. `listProcesses` reads
 * /proc on Linux, `ps -A -o pid=,ppid=,pgid=` elsewhere (macOS; no session ids there).
 * Collect the members BEFORE the hangup — once the shell exited, its children are re-parented to init
 * and the parent chain is gone.
 *
 * Windows: node-pty's kill() closes the pseudo console, which ends every process attached to it (~1 s,
 * measured); `taskkillTree` (`taskkill /PID <pid> /T /F`) is the fallback for anything still alive, and
 * `sweepSuspendedOrphans` ends what a killed Git Bash left SUSPENDED mid-spawn (see there).
 */
import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';

export interface ProcEntry {
  pid: number;
  ppid: number;
  pgid: number;
  /** Session id (-1 when unknown). */
  sid: number;
}

/** Parse one /proc/<pid>/stat line (the command name may contain spaces and parentheses). */
export function parseProcStat(text: string): ProcEntry | null {
  const close = text.lastIndexOf(')');
  const open = text.indexOf('(');
  if (open < 0 || close < open) return null;
  const pid = Number(text.slice(0, open).trim());
  // after ") ": state ppid pgrp session …
  const fields = text.slice(close + 2).trim().split(/\s+/);
  const [ppid, pgid, sid] = [Number(fields[1]), Number(fields[2]), Number(fields[3])];
  if (![pid, ppid, pgid, sid].every(Number.isInteger)) return null;
  return { pid, ppid, pgid, sid };
}

/** Parse `ps -A -o pid=,ppid=,pgid=` output. */
export function parsePsOutput(text: string): ProcEntry[] {
  const out: ProcEntry[] = [];
  for (const line of text.split('\n')) {
    const parts = line.trim().split(/\s+/).map(Number);
    if (parts.length >= 3 && parts.slice(0, 3).every(Number.isInteger)) out.push({ pid: parts[0], ppid: parts[1], pgid: parts[2], sid: -1 });
  }
  return out;
}

async function listLinux(procDir: string): Promise<ProcEntry[]> {
  const names = await fsp.readdir(procDir).catch(() => [] as string[]);
  const entries = await Promise.all(
    names
      .filter((n) => /^\d+$/.test(n))
      .map((n) =>
        fsp.readFile(`${procDir}/${n}/stat`, 'utf8').then(
          (t) => parseProcStat(t),
          () => null,
        ),
      ),
  );
  return entries.filter((e): e is ProcEntry => e !== null);
}

function listPs(): Promise<ProcEntry[]> {
  return new Promise((resolve) => {
    let out = '';
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn('ps', ['-A', '-o', 'pid=,ppid=,pgid='], { stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      resolve([]);
      return;
    }
    const timer = setTimeout(() => child.kill('SIGKILL'), 2000);
    timer.unref();
    child.stdout!.on('data', (d: Buffer) => (out += d.toString('utf8')));
    child.on('error', () => resolve([]));
    child.on('close', () => {
      clearTimeout(timer);
      resolve(parsePsOutput(out));
    });
  });
}

/** Every process of this machine (POSIX; see the module header). Never rejects. */
export function listProcesses(platform: NodeJS.Platform = process.platform, procDir = '/proc'): Promise<ProcEntry[]> {
  if (platform === 'win32') return Promise.resolve([]);
  return platform === 'linux' ? listLinux(procDir) : listPs();
}

/** The pids that belong to the tree of `root` (session, process group, descendants), `root` first. */
export function treeMembers(root: number, procs: readonly ProcEntry[]): number[] {
  const members = new Set<number>([root]);
  for (const p of procs) if (p.pid !== root && (p.sid === root || p.pgid === root)) members.add(p.pid);
  const children = new Map<number, number[]>();
  for (const p of procs) {
    const list = children.get(p.ppid) ?? [];
    list.push(p.pid);
    children.set(p.ppid, list);
  }
  const queue = [...members];
  while (queue.length) {
    const pid = queue.shift()!;
    for (const c of children.get(pid) ?? []) {
      if (!members.has(c) && c > 1) {
        members.add(c);
        queue.push(c);
      }
    }
  }
  return [...members];
}

export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Send `signal` to each pid and to the process group of `group` (errors ignored: already gone). */
export function signalAll(pids: Iterable<number>, signal: NodeJS.Signals, group?: number): void {
  if (group && group > 1) {
    try {
      process.kill(-group, signal);
    } catch {
      // no such group
    }
  }
  for (const pid of pids) {
    if (pid <= 1 || pid === process.pid) continue;
    try {
      process.kill(pid, signal);
    } catch {
      // gone
    }
  }
}

/** `taskkill /PID <pid> /T /F` (Windows; resolves when it finished, at most 5 s). */
export function taskkillTree(pid: number): Promise<void> {
  return new Promise((resolve) => {
    if (!Number.isInteger(pid) || pid <= 0) return resolve();
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } catch {
      return resolve();
    }
    const timer = setTimeout(() => {
      child.kill();
      resolve();
    }, 5000);
    timer.unref();
    child.on('error', () => {
      clearTimeout(timer);
      resolve();
    });
    child.on('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/** What `sweepSuspendedOrphans` looks for (see there). */
export interface OrphanSweep {
  /** Only processes started at or after this time (epoch ms) — the kill window. */
  since: number;
  /** The process that owns the pseudo consoles (this server: their conhost.exe / OpenConsole.exe parent). */
  ownerPid: number;
  /** Pseudo consoles that should still exist (running sessions); the suspended check only runs when more survive. */
  consolesInUse: number;
  /**
   * The killed shells (pid, start time in epoch ms): their children still alive are ended with their trees
   * — the parent pid names them exactly (a child started after its shell, whose parent pid is gone or now
   * belongs to a younger process).
   */
  roots?: { pid: number; since: number }[];
  /**
   * Folders whose programs the suspended pass may end (the killed Git Bash's installation — MSYS is what
   * starts programs suspended); none → no suspended pass. Another program's suspended process is never
   * touched. The image is the process's ExecutablePath, else its command line's first word (a process
   * that never ran has no ExecutablePath in WMI — measured).
   */
  images?: string[];
}

/**
 * Windows: the PowerShell program behind `sweepSuspendedOrphans`. It prints the pid of every process it
 * ended, one per line. Pure (tested); the numbers are validated so nothing but digits reaches the script.
 */
export function suspendedOrphanScript(o: OrphanSweep): string {
  const check = (k: string, v: unknown) => {
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) throw new Error(`suspendedOrphanScript: ${k} must be a whole number ≥ 0 (got ${String(v)})`);
  };
  check('since', o.since);
  check('ownerPid', o.ownerPid);
  check('consolesInUse', o.consolesInUse);
  for (const r of o.roots ?? []) {
    check('roots.pid', r.pid);
    check('roots.since', r.since);
  }
  for (const i of o.images ?? []) {
    if (typeof i !== 'string' || !/^[A-Za-z]:\\[^\0\r\n]*$/.test(i)) throw new Error(`suspendedOrphanScript: images must be absolute Windows folders (got ${JSON.stringify(i)})`);
  }
  // single-quoted PowerShell strings: only ' is special (doubled)
  const images = (o.images ?? []).map((i) => `'${i.replace(/[\\/]+$/, '').replace(/'/g, "''")}\\'`);
  const fileTime = (ms: number) => BigInt(ms) * 10_000n + 116_444_736_000_000_000n; // epoch ms → FILETIME (100 ns since 1601)
  const roots = (o.roots ?? []).filter((r) => r.pid > 0).map((r) => `$roots[${r.pid}] = [DateTime]::FromFileTimeUtc(${fileTime(r.since)})`);
  return [
    "$ErrorActionPreference = 'SilentlyContinue'",
    `$since = [DateTime]::FromFileTimeUtc(${fileTime(o.since)})`,
    "$procs = @(Get-CimInstance -Query 'SELECT ProcessId, ParentProcessId, CreationDate, Name, ExecutablePath, CommandLine FROM Win32_Process')",
    '$byId = @{}; foreach ($p in $procs) { $byId[[int]$p.ProcessId] = $p }',
    // the killed shells' children (and their trees): exact, by parent pid
    '$roots = @{}',
    ...roots,
    'foreach ($p in $procs) {',
    '  $started = $roots[[int]$p.ParentProcessId]',
    '  if (-not $started -or -not $p.CreationDate -or $p.CreationDate.ToUniversalTime() -lt $started) { continue }',
    '  $parent = $byId[[int]$p.ParentProcessId]',
    '  if ($parent -and $parent.CreationDate -and $parent.CreationDate -le $p.CreationDate) { continue }',
    '  & taskkill.exe /PID $p.ProcessId /T /F *> $null',
    '  if ($LASTEXITCODE -eq 0) { Write-Output $p.ProcessId }',
    '}',
    `$images = @(${images.join(', ')})`,
    'if ($images.Count -eq 0) { exit 0 }',
    `$consoles = @($procs | Where-Object { $_.ParentProcessId -eq ${o.ownerPid} -and ($_.Name -eq 'conhost.exe' -or $_.Name -eq 'OpenConsole.exe') }).Count`,
    `if ($consoles -le ${o.consolesInUse}) { exit 0 }`,
    'foreach ($p in $procs) {',
    '  if (-not $p.CreationDate -or $p.CreationDate.ToUniversalTime() -lt $since) { continue }',
    '  $parent = $byId[[int]$p.ParentProcessId]',
    '  if ($parent -and $parent.CreationDate -and $parent.CreationDate -le $p.CreationDate) { continue }',
    '  $exe = [string]$p.ExecutablePath',
    '  if (-not $exe) { $c = ([string]$p.CommandLine).Trim(); if ($c.StartsWith([char]34)) { $exe = $c.Substring(1).Split([char]34)[0] } else { $exe = $c.Split(\' \')[0] } }',
    '  $inside = $false; foreach ($i in $images) { if ($exe.StartsWith($i, [StringComparison]::OrdinalIgnoreCase)) { $inside = $true; break } }',
    '  if (-not $inside) { continue }',
    '  $gp = Get-Process -Id $p.ProcessId; if (-not $gp) { continue }',
    '  $threads = @($gp.Threads); if ($threads.Count -eq 0) { continue }',
    '  $suspended = $true',
    "  foreach ($t in $threads) { try { if ($t.ThreadState -ne 'Wait' -or $t.WaitReason -ne 'Suspended') { $suspended = $false; break } } catch { $suspended = $false; break } }",
    '  if (-not $suspended) { continue }',
    '  Stop-Process -Id $p.ProcessId -Force',
    '  if ($?) { Write-Output $p.ProcessId }',
    '}',
  ].join('\n');
}

/**
 * Windows: end what a killed shell left behind. (1) Its children (`roots`): a program started with a
 * console of its own (`Start-Process -WindowStyle Hidden`) is not ended by closing the session's pseudo
 * console, and Git's launcher (bin\\bash.exe) killed while it started the real bash left that bash running,
 * blocked on the closed console (measured in the e2e suite) — both are the shell's children, ended like
 * POSIX ends a tree's descendants. (2) Programs a killed Git Bash left SUSPENDED. MSYS starts a program suspended and resumes
 * it after its setup; a shell ended in between (any hard end — the pseudo console's close event, node-pty's
 * TerminateProcess, taskkill) leaves it suspended forever, and it keeps its pseudo console (a headless
 * conhost) alive. Git Bash's prompt runs git on every prompt (__git_ps1), so closing a tab right after it
 * opened did this (measured: one suspended git.exe + conhost in about one of ten closes).
 *
 * Such a process never ran and never will: it was started within the kill window (`since`), its parent is
 * gone (or the pid was reused by a younger process), and every thread is suspended. It is only looked for
 * while more of `ownerPid`'s pseudo consoles exist than sessions run (an orphan keeps its console) — its
 * parent pid names no root (a forked subshell's). Resolves with the pids it ended; never rejects; at most
 * 15 s.
 */
export function sweepSuspendedOrphans(o: OrphanSweep): Promise<number[]> {
  return new Promise((resolve) => {
    let script: string;
    let child: ReturnType<typeof spawn>;
    try {
      script = suspendedOrphanScript(o);
      const encoded = Buffer.from(script, 'utf16le').toString('base64');
      child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    } catch {
      return resolve([]);
    }
    let out = '';
    const timer = setTimeout(() => child.kill(), 15_000);
    timer.unref();
    child.stdout!.on('data', (d: Buffer) => (out += d.toString('utf8')));
    const done = () => {
      clearTimeout(timer);
      resolve(
        out
          .split(/\r?\n/)
          .map((l) => Number(l.trim()))
          .filter((n) => Number.isInteger(n) && n > 0),
      );
    };
    child.on('error', done);
    child.on('close', done);
  });
}
