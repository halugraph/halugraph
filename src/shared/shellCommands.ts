/**
 * Terminal commands for the user's shell (M4, spec §10): which OS the vibegraph SERVER runs on
 * (`ProjectInfo.platform` — the agent runs there, not necessarily where the browser is), the shells to
 * offer for it, and correct quoting of the project folder for each shell:
 *
 * - `posix` (bash / zsh / sh on Linux and macOS) and `gitbash` (Git for Windows' bash, with the folder
 *   in its `/c/Users/…` form): single quotes;
 * - `cmd`: double quotes, `cd /d` (also switches the drive), `pushd` for `\\server\share` folders; `%`
 *   is placed outside the quotes as `^%` because `%VAR%` expands even inside quotes;
 * - `powershell`: `Set-Location -LiteralPath '…'` (no wildcard matching on `[` `]`), `'` doubled —
 *   including the typographic quotes ‘ ’ ‚ ‛, which PowerShell also treats as single quotes — and `;`
 *   between commands (Windows PowerShell 5.1 has no `&&`).
 *
 * Pure: no DOM, no Node. The remembered choice lives in `state/terminalShell.ts`.
 */

export type OsFamily = 'windows' | 'posix';
export type TerminalShell = 'posix' | 'gitbash' | 'cmd' | 'powershell';
export type WindowsShell = Exclude<TerminalShell, 'posix'>;

/** The shells offered for a Windows server, in tab order (PowerShell first: what Windows Terminal opens). */
export const WINDOWS_SHELLS: readonly WindowsShell[] = ['powershell', 'cmd', 'gitbash'];

export const SHELL_INFO: Record<TerminalShell, { name: string; short: string; prompt: string }> = {
  posix: { name: 'Terminal', short: 'Terminal', prompt: '$' },
  powershell: { name: 'PowerShell', short: 'PowerShell', prompt: 'PS>' },
  cmd: { name: 'Command Prompt', short: 'cmd', prompt: '>' },
  gitbash: { name: 'Git Bash', short: 'Git Bash', prompt: '$' },
};

const DRIVE = /^([A-Za-z]):(?:[\\/]|$)/;
const UNC = /^\\\\[^\\]/;

/** True for `C:\…`, `C:/…`, `C:` and `\\server\share\…`. */
export function isWindowsPath(p: string): boolean {
  return DRIVE.test(p) || UNC.test(p);
}

/**
 * The OS family of the server: `ProjectInfo.platform` when the server sends it; else a drive or UNC
 * project root means Windows; else the browser's platform string (`navigator.platform`, user agent);
 * else POSIX.
 */
export function osFamilyOf(project: { platform?: string; root?: string } | null | undefined, browserPlatform?: string): OsFamily {
  const platform = project?.platform;
  if (platform) return platform === 'win32' ? 'windows' : 'posix';
  const root = project?.root;
  if (root) return isWindowsPath(root) ? 'windows' : 'posix';
  return browserPlatform && /^win|\bwindows\b/i.test(browserPlatform) ? 'windows' : 'posix';
}

/** The shells to offer for an OS family. */
export function shellsFor(family: OsFamily): readonly TerminalShell[] {
  return family === 'windows' ? WINDOWS_SHELLS : ['posix'];
}

/** A Windows path in Git Bash form: `C:\Users\Ada` → `/c/Users/Ada`, `\\nas\share` → `//nas/share`. */
export function toGitBashPath(p: string): string {
  const drive = DRIVE.exec(p);
  if (drive) return `/${drive[1].toLowerCase()}/${p.slice(drive[0].length).replace(/\\/g, '/')}`;
  if (UNC.test(p)) return p.replace(/\\/g, '/');
  return p;
}

/** Quote for a POSIX shell: plain when safe, single quotes otherwise (`'` → `'\''`). */
export function quotePosix(value: string): string {
  if (/^[A-Za-z0-9_\-./:@%+=,]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Quote for cmd.exe: `"…"` keeps spaces, `&`, `|`, `(`, `)`, `^` and `!` literal (Windows names cannot
 * contain `"`); each `%` goes outside the quotes as `^%`, so `%NAME%` is never expanded.
 */
export function quoteCmd(value: string): string {
  return `"${value.split('%').join('"^%"')}"`;
}

/** Quote for PowerShell: a single-quoted (verbatim) string, every kind of single quote doubled. */
export function quotePowerShell(value: string): string {
  return `'${value.replace(/['\u2018\u2019\u201A\u201B]/g, '$&$&')}'`;
}

/** The command that makes `root` the current folder in `shell`. */
export function cdCommand(shell: TerminalShell, root: string): string {
  switch (shell) {
    case 'gitbash':
      return `cd ${quotePosix(toGitBashPath(root))}`;
    case 'cmd':
      return `${UNC.test(root) ? 'pushd' : 'cd /d'} ${quoteCmd(root)}`;
    case 'powershell':
      return `Set-Location -LiteralPath ${quotePowerShell(root)}`;
    default:
      return `cd ${quotePosix(root)}`;
  }
}

/** Two commands on one line: the second only after the first succeeded (PowerShell: in sequence). */
export function andThen(shell: TerminalShell, first: string, second: string): string {
  return shell === 'powershell' ? `${first}; ${second}` : `${first} && ${second}`;
}

/** One line that starts `program` (default `claude`) in the project folder. */
export function startAgentCommand(shell: TerminalShell, root: string | undefined | null, program = 'claude'): string {
  return root ? andThen(shell, cdCommand(shell, root), program) : program;
}

/** Join an absolute server path with relative parts using the server OS's separator. */
export function joinNativePath(family: OsFamily, root: string, ...parts: string[]): string {
  const sep = family === 'windows' ? '\\' : '/';
  const norm = (s: string) => (family === 'windows' ? s.replace(/\//g, '\\') : s);
  const base = norm(root).replace(/[\\/]+$/, '');
  const rest = parts.flatMap((p) => norm(p).split(sep)).filter((p) => p !== '');
  return [base, ...rest].join(sep);
}
