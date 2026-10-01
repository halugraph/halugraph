/**
 * Push and pull with the user's own git credentials (M7, spec §13.8 "Local mode") — the pure rules and the
 * process runner. The operations themselves (one per project at a time, the save lock, the merge rules) live in
 * gitRoutes.ts.
 *
 *  - `checkRemoteUrl(url, platform)`: accepted are `https://`, `http://` (with a warning), `ssh://`, scp style
 *    `user@host:path`, `file://` and absolute paths (POSIX `/…`; Windows `C:\…`, `C:/…`, `\\server\share`).
 *    Refused: `ext::`, `fd::` and every other `<transport>::` (git's remote helpers run commands), a leading
 *    `-` (an option), control characters, a host or user starting with `-` (ssh option injection), any other
 *    scheme, relative paths. Surrounding whitespace (a pasted line) is trimmed.
 *  - `stripCredentials(url)` / `redactCredentials(text)`: the user info of http(s) URLs (a token often sits in
 *    the user name) and the password of ssh URLs never leave the server — not in `GitRemoteInfo.url`, not in an
 *    error message or a progress line.
 *  - `chooseRemote(upstreamRemote, remotes)`: the current branch's upstream remote, else `origin`, else none.
 *  - Parsing: `git push --porcelain` lines, `rev-list --left-right --count`, `status --porcelain -z` entries
 *    (renames / copies carry a second path), the last progress line of git's stderr.
 *  - `classifyGitFailure(stderr)` → a `GitErrorCode` (`auth-failed`, `full`, `failed`) with a hint a person can
 *    act on (credential manager, SSH key, the network, free disk space).
 *  - `remoteGitEnv(base, …)`: `GIT_TERMINAL_PROMPT=0`, `GCM_INTERACTIVE=never` and — unless the user chose an
 *    ssh command (`core.sshCommand`, `GIT_SSH_COMMAND`, `GIT_SSH`) — `GIT_SSH_COMMAND="ssh -o BatchMode=yes"`;
 *    variables that would redirect git away from the project (GIT_DIR …) are removed. Names compare without
 *    case on Windows.
 *  - `runGit(args, opts)`: `git` with `PORTABLE_CONFIG`, never a shell, stdin closed; POSIX in its own process
 *    group. A timeout (default 10 min) or `kill()` ends the whole tree (POSIX: the group plus every descendant,
 *    SIGKILL; Windows: `taskkill /T /F`). Never rejects.
 */
import { spawn } from 'node:child_process';
import type { GitErrorCode } from '../shared/api';
import { isValidBranchName } from '../shared/cloudNames';
import { PORTABLE_CONFIG, REDIRECTING_ENV } from './git';
import { DISK_FULL_HINT } from './paths';
import { listProcesses, pidAlive, signalAll, taskkillTree, treeMembers } from './terminal/killTree';

/** How long one push / pull may take (spec §13.8). */
export const GIT_REMOTE_TIMEOUT_MS = 10 * 60 * 1000;
/** The ssh command used when the user chose none: never ask for a password or a host key. */
export const BATCH_SSH_COMMAND = 'ssh -o BatchMode=yes';
const MAX_STDOUT = 16 * 1024 * 1024;
const MAX_STDERR = 256 * 1024;
const MAX_PROGRESS = 200;

// ---------------------------------------------------------------------------
// remote URLs
// ---------------------------------------------------------------------------

export type RemoteUrlKind = 'https' | 'http' | 'ssh' | 'scp' | 'file' | 'path';
export type RemoteUrlCheck = { ok: true; url: string; kind: RemoteUrlKind; warning?: string } | { ok: false; problem: string };

const ACCEPTED = 'Use an https:// URL (e.g. https://github.com/<you>/<repo>.git), ssh://, git@host:path, file:// or an absolute folder path.';
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
const HELPER = /^[A-Za-z][A-Za-z0-9+.-]*::/;
const SCHEME = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//;
const SCP = /^([^@/\\\s]+)@(\[[0-9A-Fa-f:.]+\]|[^:/\\\s[\]]+):(.*)$/;

function refused(problem: string): RemoteUrlCheck {
  return { ok: false, problem };
}

/** Whether a remote URL may be added (see the module header). `platform` selects the absolute-path rules. */
export function checkRemoteUrl(input: string, platform: NodeJS.Platform = process.platform): RemoteUrlCheck {
  if (typeof input !== 'string') return refused('a remote URL is required');
  const url = input.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '');
  if (url === '') return refused('a remote URL is required');
  if (CONTROL.test(url)) return refused('the URL contains control characters');
  if (url.startsWith('-')) return refused('the URL must not start with "-" (git would read it as an option)');
  if (HELPER.test(url)) return refused(`"${url.slice(0, url.indexOf('::') + 2)}" URLs (git remote helpers / transports such as ext:: and fd::) can run commands and are not allowed`);
  const scheme = SCHEME.exec(url);
  if (scheme) {
    const name = scheme[1].toLowerCase();
    const rest = url.slice(scheme[0].length);
    if (name === 'file') {
      if (rest === '' || rest === '/') return refused('a file:// URL needs a path');
      return { ok: true, url, kind: 'file' };
    }
    if (name !== 'https' && name !== 'http' && name !== 'ssh') return refused(`"${name}://" remotes are not supported. ${ACCEPTED}`);
    const authority = rest.split(/[/?#]/, 1)[0];
    const at = authority.lastIndexOf('@');
    const userinfo = at >= 0 ? authority.slice(0, at) : '';
    const hostPort = at >= 0 ? authority.slice(at + 1) : authority;
    if (hostPort === '') return refused('the URL needs a host');
    if (hostPort.startsWith('-')) return refused('the host must not start with "-"');
    if (userinfo.startsWith('-')) return refused('the user name must not start with "-"');
    try {
      const parsed = new URL(url);
      if (!parsed.hostname) return refused('the URL needs a host');
    } catch {
      return refused(`the URL cannot be read. ${ACCEPTED}`);
    }
    if (name === 'http') return { ok: true, url, kind: 'http', warning: 'This remote uses plain http: your code (and any password) travel unencrypted. Prefer https:// or ssh.' };
    return { ok: true, url, kind: name };
  }
  if (platform === 'win32') {
    if (/^[A-Za-z]:[\\/]/.test(url) || /^\\\\[^\\]+\\[^\\]+/.test(url)) return { ok: true, url, kind: 'path' };
  } else if (url.startsWith('/')) {
    return { ok: true, url, kind: 'path' };
  }
  const scp = SCP.exec(url);
  if (scp) {
    const [, user, host, rest] = scp;
    if (user.startsWith('-')) return refused('the user name must not start with "-"');
    if (host.startsWith('-')) return refused('the host must not start with "-"');
    if (rest === '') return refused('git@host:path needs a path after the ":"');
    return { ok: true, url, kind: 'scp' };
  }
  if (/^[^@/\\\s]+@-/.test(url)) return refused('the host must not start with "-"');
  // (the URL itself is not repeated: it may carry a password)
  return refused(`this is not a remote halugraph accepts. ${ACCEPTED}`);
}

/** The URL without credentials: http(s) loses its whole user info, ssh its password (see the module header). */
export function stripCredentials(url: string): string {
  const m = SCHEME.exec(url);
  if (!m) return url;
  const name = m[1].toLowerCase();
  const rest = url.slice(m[0].length);
  const end = rest.search(/[/?#]/);
  const authority = end < 0 ? rest : rest.slice(0, end);
  const tail = end < 0 ? '' : rest.slice(end);
  const at = authority.lastIndexOf('@');
  if (at < 0) return url;
  const userinfo = authority.slice(0, at);
  const host = authority.slice(at + 1);
  if (name === 'ssh' || name === 'git+ssh' || name === 'ssh+git') {
    const colon = userinfo.indexOf(':');
    return colon < 0 ? url : `${m[0]}${userinfo.slice(0, colon)}@${host}${tail}`;
  }
  if (name === 'file') return url;
  return `${m[0]}${host}${tail}`;
}

/** Every URL with credentials in `text` (a git error message, a progress line) without them. */
export function redactCredentials(text: string): string {
  return text.replace(/\b([A-Za-z][A-Za-z0-9+.-]*:\/\/)([^\s/?#'"]*)@/g, (whole, scheme: string, userinfo: string) => {
    const name = scheme.slice(0, -3).toLowerCase();
    if (name === 'ssh' || name === 'git+ssh' || name === 'ssh+git') {
      const colon = userinfo.indexOf(':');
      return colon < 0 ? whole : `${scheme}${userinfo.slice(0, colon)}@`;
    }
    return scheme;
  });
}

/** A remote name halugraph will pass to git: the branch-name rules (no leading `-`, no `:`, `+`, spaces …). */
export function isValidRemoteName(name: string): boolean {
  return typeof name === 'string' && isValidBranchName(name);
}

/** The remote a push / pull uses: the branch's upstream remote, else `origin`, else null. */
export function chooseRemote(upstreamRemote: string | null, remotes: readonly string[]): string | null {
  if (upstreamRemote && upstreamRemote !== '.' && remotes.includes(upstreamRemote)) return upstreamRemote;
  return remotes.includes('origin') ? 'origin' : null;
}

// ---------------------------------------------------------------------------
// parsing
// ---------------------------------------------------------------------------

export interface PushRefLine {
  /** ` ` fast-forward, `+` forced, `-` deleted, `*` new, `!` rejected, `=` up to date. */
  flag: ' ' | '+' | '-' | '*' | '!' | '=';
  from: string;
  to: string;
  summary: string;
  reason?: string;
  /** For `old..new` / `old...new` summaries: the (abbreviated) shas. */
  old?: string;
  new?: string;
}

/** The ref lines of `git push --porcelain` stdout. */
export function parsePushPorcelain(stdout: string): PushRefLine[] {
  const out: PushRefLine[] = [];
  for (const raw of stdout.split('\n')) {
    const line = raw.replace(/\r$/, '');
    const m = /^([ +\-*!=])\t([^\t]*)\t(.*)$/.exec(line);
    if (!m) continue;
    const colon = m[2].indexOf(':');
    const from = colon < 0 ? m[2] : m[2].slice(0, colon);
    const to = colon < 0 ? '' : m[2].slice(colon + 1);
    const sm = /^(.*?)(?: \((.*)\))?$/.exec(m[3])!;
    const entry: PushRefLine = { flag: m[1] as PushRefLine['flag'], from, to, summary: sm[1] };
    if (sm[2] !== undefined) entry.reason = sm[2];
    const range = /^([0-9a-f]{4,64})\.\.\.?([0-9a-f]{4,64})$/.exec(sm[1]);
    if (range) {
      entry.old = range[1];
      entry.new = range[2];
    }
    out.push(entry);
  }
  return out;
}

/** `git rev-list --left-right --count A...B` → `{ahead, behind}` (left, right), or null. */
export function parseAheadBehind(stdout: string): { ahead: number; behind: number } | null {
  const m = /^\s*(\d+)\s+(\d+)\s*$/.exec(stdout);
  return m ? { ahead: Number(m[1]), behind: Number(m[2]) } : null;
}

/** The number of entries in `git status --porcelain=v1 -z` output. */
export function countStatusEntries(stdout: string): number {
  const tokens = stdout.split('\0');
  let n = 0;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.length < 3) continue;
    n++;
    if ('RC'.includes(t[0]) || 'RC'.includes(t[1])) i++; // the original path follows
  }
  return n;
}

/** Remove ANSI escape sequences. */
function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b\[[0-?]*[ -/]*[@-~]|\u001b[@-Z\\-_]/g, '');
}

/** The last non-empty line git wrote (progress uses `\r`), cleaned for display, ≤ 200 characters; or null. */
export function lastProgressLine(text: string): string | null {
  const parts = stripAnsi(text).split(/[\r\n]+/);
  for (let i = parts.length - 1; i >= 0; i--) {
    // eslint-disable-next-line no-control-regex
    const clean = redactCredentials(parts[i].replace(/[\u0000-\u001f\u007f]/g, '')).trim();
    if (clean) return clean.length > MAX_PROGRESS ? `${clean.slice(0, MAX_PROGRESS - 1)}…` : clean;
  }
  return null;
}

// ---------------------------------------------------------------------------
// failures
// ---------------------------------------------------------------------------

const AUTH = [
  /authentication failed/i,
  /could not read (username|password)/i,
  /terminal prompts disabled/i,
  /permission denied \((publickey|keyboard-interactive|password)/i,
  /host key verification failed/i,
  /access denied/i,
  /invalid (username|credentials) or (password|token)/i,
  /permission to .* denied/i,
  /the requested url returned error: 40[13]/i,
  /logon failed/i,
];
const FULL = /no space left on device|disk quota exceeded/i;

/** The `GitErrorCode` and a hint for a failed push / pull, from git's stderr. `remote` is named in hints. */
export function classifyGitFailure(stderr: string, remote = 'the remote'): { code: Extract<GitErrorCode, 'auth-failed' | 'full' | 'failed'>; hint: string } {
  if (FULL.test(stderr)) return { code: 'full', hint: DISK_FULL_HINT };
  if (/host key verification failed/i.test(stderr)) {
    return { code: 'auth-failed', hint: `ssh does not know the host of ${remote} yet. Connect once from a terminal (e.g. \`ssh -T git@github.com\`) and accept its key, then push again.` };
  }
  if (AUTH.some((re) => re.test(stderr))) {
    return {
      code: 'auth-failed',
      hint: `git could not sign in to ${remote}. HTTPS: set up a credential manager (Git Credential Manager, or \`gh auth setup-git\` for GitHub) or push once from a terminal, which stores your login. SSH: add your SSH key to the ssh-agent and to your account. halugraph never asks for a password itself.`,
    };
  }
  if (/repository not found|does not appear to be a git repository|not found/i.test(stderr)) {
    return { code: 'failed', hint: `Check the URL of ${remote} (\`git remote -v\` in a terminal) and that your account can access the repository.` };
  }
  if (/could not resolve host|connection (refused|timed out|reset)|network is unreachable|failed to connect|unable to access/i.test(stderr)) {
    return { code: 'failed', hint: `${remote} could not be reached. Check the network connection (and a proxy, if you use one), then try again.` };
  }
  return { code: 'failed', hint: 'Run the same git command in a terminal of the project to see the whole message.' };
}

// ---------------------------------------------------------------------------
// environment
// ---------------------------------------------------------------------------

function findKey(env: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform): string | undefined {
  if (platform !== 'win32') return Object.prototype.hasOwnProperty.call(env, name) ? name : undefined;
  const lower = name.toLowerCase();
  return Object.keys(env).find((k) => k.toLowerCase() === lower);
}

function setVar(env: NodeJS.ProcessEnv, name: string, value: string, platform: NodeJS.Platform): void {
  if (platform === 'win32') for (const k of Object.keys(env)) if (k.toLowerCase() === name.toLowerCase()) delete env[k];
  env[name] = value;
}

/** The environment of a push / pull (see the module header). `base` is not changed. */
export function remoteGitEnv(base: NodeJS.ProcessEnv, opts: { sshCommandConfigured: boolean; platform?: NodeJS.Platform }): NodeJS.ProcessEnv {
  const platform = opts.platform ?? process.platform;
  const env: NodeJS.ProcessEnv = { ...base };
  for (const name of REDIRECTING_ENV) {
    const key = findKey(env, name, platform);
    if (key !== undefined) delete env[key];
  }
  setVar(env, 'GIT_TERMINAL_PROMPT', '0', platform);
  setVar(env, 'GCM_INTERACTIVE', 'never', platform);
  const userSsh = opts.sshCommandConfigured || findKey(env, 'GIT_SSH_COMMAND', platform) !== undefined || findKey(env, 'GIT_SSH', platform) !== undefined;
  if (!userSsh) setVar(env, 'GIT_SSH_COMMAND', BATCH_SSH_COMMAND, platform);
  return env;
}

// ---------------------------------------------------------------------------
// the runner
// ---------------------------------------------------------------------------

export interface GitRunResult {
  /** Exit code; null when it did not exit by itself (timeout, kill, spawn failure). */
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** Ended by `kill()` (shutdown). */
  killed: boolean;
  /** Spawning failed (ENOENT …). */
  error?: string;
}

export interface GitRunOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** Default "git". */
  binary?: string;
  /** Default 10 min. */
  timeoutMs?: number;
  /** Each new progress line of stderr (`lastProgressLine`). */
  onProgress?: (line: string) => void;
}

export type GitRun = Promise<GitRunResult> & { kill(): void };

/** How long the tree gets after SIGTERM (git removes its lock files then) before SIGKILL. */
const TERM_GRACE_MS = 1000;

/**
 * End a process tree (see the module header). POSIX: the members are collected first (the parent chain is gone
 * once git exited), SIGTERM — git removes its `index.lock` then — and SIGKILL for what is left after 1 s.
 */
async function killProcessTree(pid: number | undefined): Promise<void> {
  if (!pid) return;
  if (process.platform === 'win32') {
    await taskkillTree(pid);
    return;
  }
  const members = treeMembers(pid, await listProcesses());
  signalAll(members, 'SIGTERM', pid);
  const deadline = Date.now() + TERM_GRACE_MS;
  while (members.some(pidAlive) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
  signalAll(members, 'SIGKILL', pid);
}

/** Run git (see the module header). Never rejects. */
export function runGit(args: readonly string[], opts: GitRunOptions): GitRun {
  let killFn: () => void = () => undefined;
  const promise = new Promise<GitRunResult>((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(opts.binary ?? 'git', [...PORTABLE_CONFIG, ...args], {
        cwd: opts.cwd,
        env: opts.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        detached: process.platform !== 'win32',
      });
    } catch (err) {
      resolve({ code: null, stdout: '', stderr: '', timedOut: false, killed: false, error: (err as Error).message });
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let killed = false;
    let exitCode: number | null = null;
    let lastProgress: string | null = null;
    child.stdout!.setEncoding('utf8');
    child.stderr!.setEncoding('utf8');
    child.stdout!.on('data', (d: string) => {
      if (stdout.length < MAX_STDOUT) stdout += d.slice(0, MAX_STDOUT - stdout.length);
    });
    child.stderr!.on('data', (d: string) => {
      stderr += d;
      if (stderr.length > MAX_STDERR) stderr = stderr.slice(stderr.length - MAX_STDERR);
      if (opts.onProgress) {
        const line = lastProgressLine(d);
        if (line && line !== lastProgress) {
          lastProgress = line;
          try {
            opts.onProgress(line);
          } catch {
            // a listener's bug must not break the run
          }
        }
      }
    });
    const finish = (extra: Partial<GitRunResult> = {}) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (closeTimer) clearTimeout(closeTimer);
      child.stdout!.destroy();
      child.stderr!.destroy();
      resolve({ code: exitCode, stdout, stderr, timedOut, killed, ...extra });
    };
    const end = (why: 'timeout' | 'kill') => {
      if (settled) return;
      if (why === 'timeout') timedOut = true;
      else killed = true;
      void killProcessTree(child.pid).finally(() => finish({ code: null }));
    };
    killFn = () => end('kill');
    const timer = setTimeout(() => end('timeout'), opts.timeoutMs ?? GIT_REMOTE_TIMEOUT_MS);
    timer.unref();
    let closeTimer: NodeJS.Timeout | null = null;
    child.once('error', (err) => finish({ code: null, error: err.message }));
    child.once('exit', (code) => {
      exitCode = code;
      if (timedOut || killed) return;
      // the pipes normally close right after; a grandchild that keeps them open must not hold the result
      closeTimer = setTimeout(() => finish(), 2000);
      closeTimer.unref();
    });
    child.once('close', () => {
      if (!timedOut && !killed) finish();
    });
  });
  return Object.assign(promise, { kill: () => killFn() });
}
