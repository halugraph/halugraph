/**
 * The login shell's PATH for a desktop start on Linux and macOS (spec §14.5 step 2; installers). An app launched from
 * the desktop gets the session's PATH, not the one the user's terminal builds in `~/.profile`, `~/.zshrc`, nvm, conda
 * …: without this, agent detection (§11.6) and terminals would not find what the user's terminal finds.
 *
 * - `$SHELL` runs with `-i -l -c` (csh and tcsh: `-i -c`, because tcsh is a login shell only with `-l` alone) and a
 *   command that makes **Node** print a marker, `process.env.PATH` and the marker again: `'<node>' -e '<script>'
 *   <marker>` — nu: `^'<node>' …` — with the node path quoted for that shell (`loginShellCommand`). The script
 *   (`PATH_SCRIPT`) holds nothing any of these shells expands inside single quotes; the marker is passed as an
 *   argument (`process.argv[1]`).
 * - stdin is `/dev/null`; stdout and stderr are captured; the shell runs in its own process group (`detached`), which
 *   is killed at the limit (`SHELL_ENV_LIMIT_MS`, injected in tests) or when the run is aborted (the picker was
 *   cancelled). The answer is taken as soon as the second marker arrives (an rc file may leave a daemon holding the
 *   pipe).
 * - `mergeLoginPath`: the shell's entries first, then the server's own, then the folder of `process.execPath`; on a
 *   failure the PATH stays as it was plus that folder, and `applyLoginShellPath` logs why.
 *
 * Windows has no such step: `halugraph.exe` starts Node with the registry's PATH (§14.3).
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { SHELL_ENV_LIMIT_MS } from '../../shared/desktop';
import { msLimit, type LimitTimer, type SpawnFn } from './picker';

export type LoginShellKind = 'sh' | 'fish' | 'nu' | 'csh';

/** What `node -e` runs: the marker (its first argument), the PATH, the marker. No quote, `$`, `!` or backslash. */
export const PATH_SCRIPT = 'process.stdout.write(process.argv[1]+String(process.env.PATH||[])+process.argv[1])';

/** The command-line dialect of a shell, by its file name (sh, bash, zsh, dash, ksh … are `sh`). */
export function loginShellKind(shell: string): LoginShellKind {
  const name = path.posix.basename(shell);
  if (name === 'fish') return 'fish';
  if (name === 'nu') return 'nu';
  if (name === 'csh' || name === 'tcsh') return 'csh';
  return 'sh';
}

/** `value` single-quoted for `kind`; null when this shell cannot take it safely. */
function quoteFor(kind: LoginShellKind, value: string): string | null {
  switch (kind) {
    case 'sh':
    case 'csh':
      return `'${value.replace(/'/g, `'\\''`)}'`;
    case 'fish':
      return `'${value.replace(/[\\']/g, (c) => `\\${c}`)}'`;
    case 'nu':
      // nu's single quotes have no escapes: a ' moves the value into double quotes (\\ and \" escapes there)
      return value.includes("'") ? `"${value.replace(/[\\"]/g, (c) => `\\${c}`)}"` : `'${value}'`;
  }
}

/**
 * The login shell's command line: `[shell, args]`, or `{error}` for a node path it cannot quote safely (a line break
 * anywhere; a `!` for csh / tcsh, whose history expansion reaches into single quotes).
 */
export function loginShellCommand(shell: string, nodePath: string, marker: string): { command: string; args: string[] } | { error: string } {
  const kind = loginShellKind(shell);
  if (!/^[A-Za-z0-9_]+$/.test(marker)) return { error: `the marker ${JSON.stringify(marker)} is not a plain word` };
  if (/[\r\n]/.test(nodePath)) return { error: 'the Node path holds a line break' };
  if (kind === 'csh' && nodePath.includes('!')) return { error: `${path.posix.basename(shell)} would expand the ! in the Node path` };
  const node = quoteFor(kind, nodePath)!;
  const line = `${kind === 'nu' ? '^' : ''}${node} -e '${PATH_SCRIPT}' ${marker}`;
  return { command: shell, args: [...(kind === 'csh' ? ['-i', '-c'] : ['-i', '-l', '-c']), line] };
}

/** The PATH between the first two markers of the shell's output, or null. */
export function parseLoginShellOutput(stdout: string, marker: string): string | null {
  const a = stdout.indexOf(marker);
  if (a < 0) return null;
  const b = stdout.indexOf(marker, a + marker.length);
  return b < 0 ? null : stdout.slice(a + marker.length, b);
}

/** The shell's entries, then the server's own ones not among them, then `execDir` (empty entries and repeats dropped). */
export function mergeLoginPath(shellPath: string | null, ownPath: string, execDir: string, delimiter: string = path.delimiter): string {
  const out: string[] = [];
  for (const list of [shellPath ?? '', ownPath, execDir]) {
    for (const entry of list.split(delimiter)) if (entry !== '' && !out.includes(entry)) out.push(entry);
  }
  return out.join(delimiter);
}

export interface LoginShellOptions {
  /** Default `$SHELL`, else the account's shell, else `/bin/sh`. */
  shell?: string;
  /** Default `process.execPath`. */
  nodePath?: string;
  /** The environment the shell starts with (default `process.env`). */
  env?: Readonly<Record<string, string | undefined>>;
  /** Default `SHELL_ENV_LIMIT_MS`. */
  limit?: LimitTimer;
  signal?: AbortSignal;
  /** Default: `HLGPATH_` + 16 random hex digits. */
  marker?: string;
  spawn?: SpawnFn;
}

/** The user's shell: `$SHELL`, else the account's (`os.userInfo().shell`), else `/bin/sh`. */
export function userLoginShell(env: Readonly<Record<string, string | undefined>>): string {
  if (env.SHELL) return env.SHELL;
  try {
    const shell = os.userInfo().shell;
    if (shell) return shell;
  } catch {
    // no passwd entry
  }
  return '/bin/sh';
}

function killGroup(child: ChildProcess): void {
  try {
    if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      // already gone
    }
  }
}

/** Ask the login shell for its PATH (see the module header). Never throws. */
export function loginShellPath(opts: LoginShellOptions = {}): Promise<{ ok: true; path: string } | { ok: false; reason: string }> {
  const env = opts.env ?? process.env;
  const shell = opts.shell ?? userLoginShell(env);
  const marker = opts.marker ?? `HLGPATH_${randomBytes(8).toString('hex')}`;
  const cmd = loginShellCommand(shell, opts.nodePath ?? process.execPath, marker);
  if ('error' in cmd) return Promise.resolve({ ok: false, reason: cmd.error });
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let done = false;
    let child: ChildProcess;
    let timer: { cancel(): void } | null = null;
    const onAbort = (): void => {
      killGroup(child);
      finish({ ok: false, reason: 'stopped (the run ended)' });
    };
    const finish = (r: { ok: true; path: string } | { ok: false; reason: string }): void => {
      if (done) return;
      done = true;
      timer?.cancel();
      opts.signal?.removeEventListener('abort', onAbort);
      resolve(r);
    };
    try {
      child = (opts.spawn ?? spawn)(cmd.command, cmd.args, { env: { ...env }, stdio: ['ignore', 'pipe', 'pipe'], detached: true, windowsHide: true });
    } catch (err) {
      finish({ ok: false, reason: `cannot start ${shell}: ${(err as Error).message}` });
      return;
    }
    child.on('error', (err) => finish({ ok: false, reason: `cannot start ${shell}: ${err.message}` }));
    child.stderr?.setEncoding('utf8').on('data', (d: string) => {
      if (stderr.length < 16_384) stderr += d;
    });
    child.stdout?.setEncoding('utf8').on('data', (d: string) => {
      if (stdout.length < 1_048_576) stdout += d;
      const found = parseLoginShellOutput(stdout, marker);
      if (found !== null) {
        finish({ ok: true, path: found });
        child.unref();
        for (const s of [child.stdout, child.stderr] as unknown as { unref?: () => void }[]) s?.unref?.();
      }
    });
    // decided once stdout and stderr are closed (all output read); a grandchild holding the pipe meets the limit
    child.on('close', (code, sig) => {
      if (code === 0) return finish({ ok: false, reason: `${shell} printed no PATH` });
      const last = stderr.trim().split('\n').pop()?.trim();
      finish({ ok: false, reason: `${shell} exited with ${sig ? `signal ${sig}` : `code ${code}`}${last ? ` (${last})` : ''}` });
    });
    if (opts.signal?.aborted) onAbort();
    else opts.signal?.addEventListener('abort', onAbort);
    timer = (opts.limit ?? msLimit(SHELL_ENV_LIMIT_MS)).start(() => {
      killGroup(child);
      finish({ ok: false, reason: `${shell} gave no answer in time` });
    });
  });
}

/**
 * Spec §14.5 step 2: set `env.PATH` (default `process.env`) to the login shell's PATH merged with the server's own and
 * the folder of `nodePath`; on a failure keep it plus that folder and log why. Never throws.
 */
export async function applyLoginShellPath(opts: LoginShellOptions & { env?: Record<string, string | undefined>; log: (line: string) => void }): Promise<void> {
  const env = opts.env ?? process.env;
  const nodePath = opts.nodePath ?? process.execPath;
  const res = await loginShellPath({ ...opts, env, nodePath });
  if (!res.ok) opts.log(`halugraph: the login shell's PATH is not used — ${res.reason}`);
  env.PATH = mergeLoginPath(res.ok ? res.path : null, env.PATH ?? '', path.dirname(nodePath), ':');
}
