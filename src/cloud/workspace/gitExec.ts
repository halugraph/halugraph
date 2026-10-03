/**
 * Running git inside a workspace (spec §13.1, §13.8): fixed argv, never a shell, no prompt, the redirecting
 * variables (`GIT_DIR` …) removed so a command always acts on the folder it is given.
 *
 * *(M7, zip; spec §13.15)* `cappedGit` runs every git of a `.zip`'s import through `sh -c` (a fixed script, git's
 * arguments as `"$@"`): at most 2 GiB of address space (`ulimit -v`, failing closed), `oom_score_adj` 1000 (the
 * out-of-memory killer's first pick), a clean environment and the template's safety configuration.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { ZIP_HISTORY_LIMITS } from '../../shared/zipRules';
import { gitBaseEnv } from '../job/job';
// a cycle (templates.ts runs git through this module); used only when cappedGit runs, never while modules load
import { templateGitConfig } from './templates';

/** *(M7, zip)* `cappedGit`'s default address-space limit (KiB, `ulimit -v`). */
export const CAPPED_ADDRESS_SPACE_KIB = ZIP_HISTORY_LIMITS.addressSpaceKiB;

const REDIRECTING_ENV = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE'];

export interface GitRunOptions {
  cwd: string;
  /** Base environment (default process.env). */
  env?: NodeJS.ProcessEnv;
  /** Default 60 s; the process is killed when it runs longer. */
  timeoutMs?: number;
  /** Most stdout bytes kept (default 1 MiB). */
  maxOutput?: number;
  /** An abort kills git and everything it started (`killGit`); an already aborted signal never starts it. */
  signal?: AbortSignal;
}

export interface GitRunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** Stopped by `signal`. */
  aborted: boolean;
}

export function gitEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', LC_ALL: 'C' };
  for (const k of REDIRECTING_ENV) delete env[k];
  return env;
}

/**
 * Spawn `git <args>` (stdout / stderr pipes, stdin a pipe only with `stdin: true`) for streaming, in its own
 * process group (POSIX; see `killGit`).
 */
export function spawnGit(args: readonly string[], o: Omit<GitRunOptions, 'timeoutMs' | 'maxOutput'> & { stdin?: boolean }): ChildProcess {
  return spawn('git', [...args], { cwd: o.cwd, env: gitEnv(o.env), stdio: [o.stdin ? 'pipe' : 'ignore', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' });
}

/** SIGKILL a git started by `spawnGit` / `runGit` and everything it started (its process group on POSIX). */
export function killGit(child: ChildProcess): void {
  try {
    if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL');
    else child.kill('SIGKILL');
  } catch {
    child.kill('SIGKILL');
  }
}

/** Run `git <args>` to completion. Never rejects for a non-zero exit (see `code`); rejects when git cannot start. */
export function runGit(args: readonly string[], o: GitRunOptions): Promise<GitRunResult> {
  const maxOutput = o.maxOutput ?? 1024 * 1024;
  if (o.signal?.aborted) return Promise.resolve({ code: null, stdout: '', stderr: '', timedOut: false, aborted: true });
  return new Promise((resolve, reject) => {
    // its own process group (POSIX): a timeout ends git and everything it started (helpers, aliases)
    const child = spawn('git', [...args], { cwd: o.cwd, env: gitEnv(o.env), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let aborted = false;
    const onAbort = (): void => {
      aborted = true;
      killGit(child);
    };
    o.signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout!.setEncoding('utf8');
    child.stderr!.setEncoding('utf8');
    child.stdout!.on('data', (d: string) => {
      if (stdout.length < maxOutput) stdout += d.slice(0, maxOutput - stdout.length);
    });
    child.stderr!.on('data', (d: string) => {
      if (stderr.length < 64 * 1024) stderr += d.slice(0, 64 * 1024 - stderr.length);
    });
    const timer = setTimeout(() => {
      timedOut = true;
      killGit(child);
    }, o.timeoutMs ?? 60_000);
    timer.unref();
    child.on('error', (err) => {
      clearTimeout(timer);
      o.signal?.removeEventListener('abort', onAbort);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      o.signal?.removeEventListener('abort', onAbort);
      resolve({ code, stdout, stderr, timedOut, aborted });
    });
  });
}

/** The last non-empty line of git's stderr (for error messages), at most 300 characters. */
export function gitErrorLine(stderr: string): string {
  const lines = stderr
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  return (lines.at(-1) ?? 'git failed').slice(0, 300);
}

/**
 * The first line of git's stderr that names a failed object check (an fsck message id, e.g. `badDateOverflow`), at
 * most 300 characters; null when there is none. Its last line may say nothing about it: git 2.53 refuses a bundle
 * while it clones it (`error: object <sha>: <id>: …` … `fatal: remote transport reported error`), git 2.43 clones it
 * unchecked and `git fsck` refuses it after (`error in <type> <sha>: <id>: …`). Warnings do not count.
 */
export function gitObjectProblem(stderr: string): string | null {
  for (const raw of stderr.split('\n')) {
    const line = raw.trim();
    if (/^error(?: in [a-z]+ [0-9a-f]{4,64}|: object [0-9a-f]{4,64}): [a-z][A-Za-z]*: /.test(line)) return line.slice(0, 300);
  }
  return null;
}

// ---------------------------------------------------------------------------
// *(M7, zip; spec §13.15 History)* every git of a .zip's import: memory-capped, the OOM killer's first pick
// ---------------------------------------------------------------------------

/** The `-c` pairs `cappedGit` adds for memory (pack windows, delta caches, one thread). */
export const CAPPED_GIT_MEMORY_CONFIG: readonly string[] = [
  'core.packedGitWindowSize=32m',
  'core.packedGitLimit=256m',
  'core.bigFileThreshold=16m',
  'core.deltaBaseCacheLimit=64m',
  'pack.threads=1',
].flatMap((p) => ['-c', p]);

/** The shell line `cappedGit` runs: the address-space limit (failing closed), the OOM score, then git itself (`$0`). */
export const CAPPED_GIT_SCRIPT = 'ulimit -v "$HLG_ADDRESS_SPACE_KIB" || exit 125; echo 1000 > /proc/self/oom_score_adj 2>/dev/null; exec "$0" "$@"';

export interface CappedGitOptions {
  cwd: string;
  /** The workspace's environment: only PATH is taken (`gitBaseEnv`: HOME=/nonexistent, no system or global configuration). */
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  /** Most stdout bytes kept (default 1 MiB); `onStdout` sees every byte. */
  maxOutput?: number;
  signal?: AbortSignal;
  /** Fed to git's stdin (a stream is piped with backpressure; ended when it ends). */
  input?: string | Buffer | import('node:stream').Readable;
  /** Every stdout chunk (a listing streamed past `maxOutput`). */
  onStdout?: (chunk: Buffer) => void;
  /** Default `ZIP_HISTORY_LIMITS.addressSpaceKiB` (2 GiB). */
  addressSpaceKiB?: number;
  /** The git executable (tests: a script that reports its limits). */
  gitBinary?: string;
  /** Extra environment (`GIT_AUTHOR_*` of a commit, `GIT_INDEX_FILE` is never allowed through). */
  extraEnv?: Record<string, string>;
}

export interface CappedGitResult extends GitRunResult {
  /** git ran out of memory, could not map a pack, or died by a signal (not our timeout or abort): `history-size`. */
  outOfMemory: boolean;
}

const OOM_RE = /out of memory|cannot allocate memory|unable to mmap|mmap failed|failed to map|could not mmap|memory exhausted|cannot allocate/i;

/**
 * Run `git <args>` for an import (spec §13.15 `cappedGit`): `sh -c CAPPED_GIT_SCRIPT git <config> <args>` — at most
 * `addressSpaceKiB` of address space and `oom_score_adj` 1000 — with `gitBaseEnv` (PATH only, HOME=/nonexistent, no
 * system or global configuration), `templateGitConfig(false)`, `core.fsmonitor=false`, `core.hooksPath=/dev/null` and
 * the memory pairs. Its own process group; a timeout or an abort kills it. Never rejects for a failure of git (see
 * `code`, `outOfMemory`); rejects when sh cannot start.
 */
export function cappedGit(args: readonly string[], o: CappedGitOptions): Promise<CappedGitResult> {
  const maxOutput = o.maxOutput ?? 1024 * 1024;
  if (o.signal?.aborted) return Promise.resolve({ code: null, stdout: '', stderr: '', timedOut: false, aborted: true, outOfMemory: false });
  const env: NodeJS.ProcessEnv = { ...gitBaseEnv(o.env ?? process.env), ...(o.extraEnv ?? {}), HLG_ADDRESS_SPACE_KIB: String(o.addressSpaceKiB ?? CAPPED_ADDRESS_SPACE_KIB) };
  for (const k of REDIRECTING_ENV) delete env[k];
  const config = [...templateGitConfig(false), '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', ...CAPPED_GIT_MEMORY_CONFIG];
  return new Promise((resolve, reject) => {
    const child = spawn('sh', ['-c', CAPPED_GIT_SCRIPT, o.gitBinary ?? 'git', ...config, ...args], {
      cwd: o.cwd,
      env,
      stdio: [o.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      windowsHide: true,
      detached: true,
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let aborted = false;
    const onAbort = (): void => {
      aborted = true;
      killGit(child);
    };
    o.signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout!.on('data', (d: Buffer) => {
      o.onStdout?.(d);
      if (stdout.length < maxOutput) stdout += d.toString('utf8').slice(0, maxOutput - stdout.length);
    });
    child.stderr!.setEncoding('utf8');
    child.stderr!.on('data', (d: string) => {
      if (stderr.length < 64 * 1024) stderr += d.slice(0, 64 * 1024 - stderr.length);
    });
    if (o.input !== undefined) {
      const stdin = child.stdin!;
      stdin.on('error', () => undefined); // git may exit before reading everything (a refusal)
      if (typeof o.input === 'string' || Buffer.isBuffer(o.input)) stdin.end(o.input);
      else {
        const src = o.input;
        src.on('error', (err) => {
          stderr += `\n(input failed: ${err.message})`;
          killGit(child);
        });
        src.pipe(stdin);
      }
    }
    const timer = setTimeout(() => {
      timedOut = true;
      killGit(child);
    }, o.timeoutMs ?? 60_000);
    timer.unref();
    child.on('error', (err) => {
      clearTimeout(timer);
      o.signal?.removeEventListener('abort', onAbort);
      reject(err);
    });
    child.on('close', (code, sig) => {
      clearTimeout(timer);
      o.signal?.removeEventListener('abort', onAbort);
      const killed = sig !== null && !timedOut && !aborted;
      resolve({ code, stdout, stderr, timedOut, aborted, outOfMemory: killed || (code !== 0 && OOM_RE.test(stderr)) });
    });
  });
}
