/**
 * Which program a terminal runs (spec §11): `resolveShell(kind, sys)`, pure — the system is injected
 * (`platform`, `env`, `exists`), so the Windows rules are unit-tested on Linux too.
 *
 *  - POSIX default: the login shell `$SHELL -l` (an absolute path that exists), else `/bin/sh -l`. Its kind
 *    is named after the program (bash / zsh / sh / pwsh; anything else stays `default`). `bash` / `zsh` /
 *    `sh` / `pwsh` pick that program from PATH.
 *  - Windows default: Git Bash when installed, else Windows PowerShell. Git Bash is `<Git>\bin\bash.exe
 *    --login -i` with `CHERE_INVOKING=1` (else its /etc/profile changes to HOME), found under
 *    %ProgramFiles% / %ProgramW6432% / %ProgramFiles(x86)% / %LOCALAPPDATA%\Programs, or next to the `git`
 *    on PATH (`<Git>\cmd\git.exe`, `<Git>\bin\git.exe`, `<Git>\mingw64\bin\git.exe`). Never the `bash` on
 *    PATH: on Windows that is usually WSL's (C:\Windows\System32\bash.exe). `bash` means Git Bash there.
 *    `cmd` = %ComSpec%; `powershell` = %SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe; `pwsh`
 *    from PATH (PowerShell 7).
 *  - A kind this system does not have → StoreError 400 naming the ones it has (`availableShells`).
 *
 * `terminalEnv` builds the environment: the server's own + VIBEGRAPH_URL / VIBEGRAPH_ROOT, TERM
 * xterm-256color, COLORTERM truecolor, TERM_PROGRAM vibegraph, the shell's own variables, and on POSIX
 * LANG=C.UTF-8 when no locale is set (else unicode would not survive readline).
 */
import fs from 'node:fs';
import path from 'node:path';
import type { TerminalShellKind } from '../../shared/types';
import { StoreError } from '../paths';

export const SHELL_KINDS: readonly TerminalShellKind[] = ['default', 'bash', 'zsh', 'sh', 'gitbash', 'cmd', 'powershell', 'pwsh'];

export interface ResolvedShell {
  /** The concrete kind (never 'default' unless the program is unknown, e.g. fish). */
  kind: TerminalShellKind;
  file: string;
  args: string[];
  /** Initial tab title. */
  title: string;
  /** Variables this shell needs. */
  env?: Record<string, string>;
}

export interface ShellSystem {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  /** Is this an existing file? */
  exists: (file: string) => boolean;
}

export function currentShellSystem(): ShellSystem {
  return {
    platform: process.platform,
    env: process.env,
    exists: (file) => {
      try {
        return fs.statSync(file).isFile();
      } catch {
        return false;
      }
    },
  };
}

function pathApi(platform: NodeJS.Platform): typeof path.posix {
  return platform === 'win32' ? path.win32 : path.posix;
}

/** Case-insensitive env lookup on Windows (Path / PATH). */
function envGet(env: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform): string | undefined {
  if (platform !== 'win32') return env[name];
  const key = Object.keys(env).find((k) => k.toUpperCase() === name.toUpperCase());
  return key === undefined ? undefined : env[key];
}

/** PATH lookup (Windows: PATHEXT when the name has no extension). */
export function which(cmd: string, sys: ShellSystem): string | null {
  const p = pathApi(sys.platform);
  const sep = sys.platform === 'win32' ? ';' : ':';
  const dirs = (envGet(sys.env, 'PATH', sys.platform) ?? '').split(sep).filter(Boolean);
  const exts = sys.platform === 'win32' && !p.extname(cmd) ? (envGet(sys.env, 'PATHEXT', sys.platform) ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean) : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const file = p.join(dir.replace(/^"(.*)"$/, '$1'), cmd + ext.toLowerCase());
      if (sys.exists(file)) return file;
    }
  }
  return null;
}

/** Git Bash's bash.exe, or null (see the module header). */
export function findGitBash(sys: ShellSystem): string | null {
  if (sys.platform !== 'win32') return null;
  const w = path.win32;
  const roots: string[] = [];
  for (const v of ['ProgramFiles', 'ProgramW6432', 'ProgramFiles(x86)']) {
    const dir = envGet(sys.env, v, 'win32');
    if (dir) roots.push(w.join(dir, 'Git'));
  }
  const local = envGet(sys.env, 'LOCALAPPDATA', 'win32');
  if (local) roots.push(w.join(local, 'Programs', 'Git'));
  roots.push('C:\\Program Files\\Git');
  const git = which('git.exe', sys);
  if (git) {
    const dir = w.dirname(git);
    const base = w.basename(dir).toLowerCase();
    if (base === 'cmd' || base === 'bin') roots.push(w.dirname(dir));
    if (base === 'bin' && w.basename(w.dirname(dir)).toLowerCase() === 'mingw64') roots.push(w.dirname(w.dirname(dir)));
  }
  for (const root of roots) {
    const bash = w.join(root, 'bin', 'bash.exe');
    if (sys.exists(bash)) return bash;
  }
  return null;
}

function windowsShell(kind: TerminalShellKind, sys: ShellSystem): ResolvedShell | null {
  const w = path.win32;
  const systemRoot = envGet(sys.env, 'SystemRoot', 'win32') ?? 'C:\\Windows';
  switch (kind) {
    case 'gitbash':
    case 'bash': {
      const bash = findGitBash(sys);
      return bash ? { kind: 'gitbash', file: bash, args: ['--login', '-i'], title: 'Git Bash', env: { CHERE_INVOKING: '1' } } : null;
    }
    case 'cmd': {
      const comspec = envGet(sys.env, 'ComSpec', 'win32');
      const file = comspec && sys.exists(comspec) ? comspec : w.join(systemRoot, 'System32', 'cmd.exe');
      return sys.exists(file) ? { kind: 'cmd', file, args: [], title: 'Command Prompt' } : null;
    }
    case 'powershell': {
      const file = w.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const found = sys.exists(file) ? file : which('powershell.exe', sys);
      return found ? { kind: 'powershell', file: found, args: ['-NoLogo'], title: 'PowerShell' } : null;
    }
    case 'pwsh': {
      const found = which('pwsh.exe', sys);
      return found ? { kind: 'pwsh', file: found, args: ['-NoLogo'], title: 'PowerShell 7' } : null;
    }
    case 'default':
      return windowsShell('gitbash', sys) ?? windowsShell('powershell', sys) ?? windowsShell('cmd', sys);
    default:
      return null;
  }
}

const POSIX_KINDS: Record<string, TerminalShellKind> = { bash: 'bash', zsh: 'zsh', sh: 'sh', pwsh: 'pwsh' };

function posixShell(kind: TerminalShellKind, sys: ShellSystem): ResolvedShell | null {
  const p = path.posix;
  switch (kind) {
    case 'default': {
      const shell = sys.env.SHELL;
      const file = shell && p.isAbsolute(shell) && sys.exists(shell) ? shell : '/bin/sh';
      if (!sys.exists(file) && file === '/bin/sh') return null;
      const base = p.basename(file);
      const named = POSIX_KINDS[base];
      return { kind: named ?? 'default', file, args: ['-l'], title: base };
    }
    case 'bash':
    case 'zsh':
    case 'sh': {
      const file = which(kind, sys);
      return file ? { kind, file, args: ['-l'], title: kind } : null;
    }
    case 'pwsh': {
      const file = which('pwsh', sys);
      return file ? { kind, file, args: ['-NoLogo'], title: 'PowerShell 7' } : null;
    }
    default:
      return null;
  }
}

function lookup(kind: TerminalShellKind, sys: ShellSystem): ResolvedShell | null {
  return sys.platform === 'win32' ? windowsShell(kind, sys) : posixShell(kind, sys);
}

/** The shell kinds this system can start (without 'default'). */
export function availableShells(sys: ShellSystem): TerminalShellKind[] {
  return SHELL_KINDS.filter((k) => k !== 'default' && lookup(k, sys)?.kind === k);
}

/** The program for a terminal of this kind (see the module header). */
export function resolveShell(kind: TerminalShellKind | undefined, sys: ShellSystem = currentShellSystem()): ResolvedShell {
  const requested = kind ?? 'default';
  if (!SHELL_KINDS.includes(requested)) {
    throw new StoreError(400, `unknown shell ${JSON.stringify(requested)}`, `Use one of: ${SHELL_KINDS.join(', ')} (or leave "shell" out for the default).`);
  }
  const found = lookup(requested, sys);
  if (found) return found;
  const have = availableShells(sys);
  throw new StoreError(
    400,
    requested === 'default' ? 'no shell found on this system' : `the shell "${requested}" is not available on this system`,
    have.length ? `Available here: ${have.join(', ')} (or leave "shell" out for the default).` : 'Install a shell (e.g. bash) or Git for Windows.',
  );
}

/** The environment of a terminal (see the module header). */
export function terminalEnv(base: NodeJS.ProcessEnv, shell: ResolvedShell, vars: { url: string; root: string }, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  // test-only switches of the server process must not leak into the user's shell
  delete env.VIBEGRAPH_E2E_ORPHAN_RM;
  env.TERM = 'xterm-256color';
  env.COLORTERM = 'truecolor';
  env.TERM_PROGRAM = 'vibegraph';
  env.VIBEGRAPH_URL = vars.url;
  env.VIBEGRAPH_ROOT = vars.root;
  if (platform !== 'win32' && !env.LC_ALL && !env.LC_CTYPE && !env.LANG) env.LANG = 'C.UTF-8';
  Object.assign(env, shell.env ?? {});
  return env;
}
