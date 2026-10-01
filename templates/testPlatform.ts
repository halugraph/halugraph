/**
 * Helpers for the template tests that run the agent's documented commands on every platform (spec §10).
 *
 *  - `posixShell()` / `sh()`: the shell the agent's commands run in — /bin/bash on POSIX, **Git Bash** on
 *    Windows (found through `git --exec-path`; `bash` on the Windows PATH is WSL's bash.exe, never used).
 *  - `findPython()`: a working python ≥ 3.8 (probed like the client's own launcher, so the Microsoft Store
 *    `python3` stub is skipped).
 *  - `linkDir()`: a directory link that needs no privileges (a junction on Windows).
 *  - `copyDir()`: a recursive copy — Node 22's `fs.cpSync(…, { recursive: true })` silently copies nothing
 *    into a destination path with non-ASCII characters on Windows.
 *
 * Not a test file itself: templates/testPlatform.test.ts covers it.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const IS_WINDOWS = process.platform === 'win32';

/**
 * Where Git Bash may live, best first: `<git>/bin/bash.exe` above `git --exec-path`
 * (`<git>/mingw64/libexec/git-core`), then `<dir>/Git/bin/bash.exe` for each program folder. Pure.
 */
export function gitBashCandidates(execPath: string, programDirs: Array<string | undefined>): string[] {
  const out: string[] = [];
  let dir = execPath.trim().replace(/\//g, '\\').replace(/\\+$/, '');
  for (let i = 0; dir && i < 4; i++) {
    const cut = dir.lastIndexOf('\\');
    if (cut <= 0) break;
    dir = dir.slice(0, cut);
    out.push(`${dir}\\bin\\bash.exe`);
  }
  for (const base of programDirs) if (base) out.push(`${base.replace(/[\\/]+$/, '')}\\Git\\bin\\bash.exe`);
  return [...new Set(out)];
}

let cachedShell: string | null | undefined;

/** The POSIX shell for the documented commands; throws with a clear message when Windows has no Git Bash. */
export function posixShell(): string {
  if (!IS_WINDOWS) return '/bin/bash';
  if (cachedShell === undefined) {
    const git = spawnSync('git', ['--exec-path'], { encoding: 'utf8' });
    const dirs = [process.env.ProgramFiles, process.env.ProgramW6432, process.env['ProgramFiles(x86)']];
    if (process.env.LOCALAPPDATA) dirs.push(path.join(process.env.LOCALAPPDATA, 'Programs'));
    cachedShell = gitBashCandidates(git.status === 0 ? git.stdout : '', dirs).find((c) => fs.existsSync(c)) ?? null;
  }
  if (!cachedShell) throw new Error('Git Bash not found: install Git for Windows (the agent runs its commands in Git Bash)');
  return cachedShell;
}

/**
 * Runs `command` exactly as the agent's shell would (`bash -c`), in `cwd`. The command travels in an
 * environment variable: a Windows command line would be re-quoted and globbed on its way into MSYS.
 */
export function sh(cwd: string, command: string, timeout = 120000): { status: number | null; out: string } {
  const r = spawnSync(posixShell(), ['-c', 'eval "$HLG_TEST_COMMAND"'], {
    cwd,
    encoding: 'utf8',
    timeout,
    env: { ...process.env, HLG_TEST_COMMAND: command, NO_COLOR: '1', FORCE_COLOR: '0' },
  });
  if (r.error) throw r.error;
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

/** Candidate python commands in the order the client's launchers try them. Pure. */
export function pythonCandidates(platform: NodeJS.Platform): string[][] {
  return platform === 'win32' ? [['py', '-3'], ['python'], ['python3']] : [['python3'], ['python']];
}

const PROBE = 'import sys; sys.version_info[:2] >= (3, 8) and print("halugraph-python " + sys.platform)';
let cachedPython: string[] | null | undefined;

/** A working python ≥ 3.8 as `[command, ...args]`, or null. */
export function findPython(): string[] | null {
  if (cachedPython === undefined) {
    cachedPython = null;
    const override = process.env.HALUGRAPH_PYTHON;
    for (const cand of override ? [[override]] : pythonCandidates(process.platform)) {
      const r = spawnSync(cand[0], [...cand.slice(1), '-c', PROBE], { encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'ignore'] });
      if (r.status === 0 && /^halugraph-python /.test(r.stdout ?? '')) {
        cachedPython = cand;
        break;
      }
    }
  }
  return cachedPython;
}

/** Links directory `link` to `target` (a junction on Windows: no Developer Mode or admin rights needed). */
export function linkDir(target: string, link: string): void {
  fs.symlinkSync(target, link, IS_WINDOWS ? 'junction' : 'dir');
}

/** Copies the directory `src` to `dst` recursively (file contents and the exec bit). */
export function copyDir(src: string, dst: string): void {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name);
    const to = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDir(from, to);
    else if (entry.isFile()) fs.copyFileSync(from, to);
  }
}
