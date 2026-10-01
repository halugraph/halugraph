/**
 * Running git inside a workspace (spec §13.1, §13.8): fixed argv, never a shell, no prompt, the redirecting
 * variables (`GIT_DIR` …) removed so a command always acts on the folder it is given.
 */
import { spawn, type ChildProcess } from 'node:child_process';

const REDIRECTING_ENV = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE'];

export interface GitRunOptions {
  cwd: string;
  /** Base environment (default process.env). */
  env?: NodeJS.ProcessEnv;
  /** Default 60 s; the process is killed when it runs longer. */
  timeoutMs?: number;
  /** Most stdout bytes kept (default 1 MiB). */
  maxOutput?: number;
}

export interface GitRunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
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
  return new Promise((resolve, reject) => {
    // its own process group (POSIX): a timeout ends git and everything it started (helpers, aliases)
    const child = spawn('git', [...args], { cwd: o.cwd, env: gitEnv(o.env), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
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
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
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
