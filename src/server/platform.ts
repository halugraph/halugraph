/**
 * Platform differences of the transport and process model (spec §10 "Platform support", M4), as pure
 * helpers that take the platform as an argument — so both variants are unit-tested on every OS.
 *
 *  - Agent socket: POSIX → a unix socket file (instance.ts `chooseSocketPath`); Windows → the named pipe
 *    `\\.\pipe\halugraph-<sha1(root)[0:12]>` (`pipePath`). Pipe names are machine-global and vanish
 *    with the process that listens, so there is no stale pipe to delete and no length limit. The root
 *    is case-folded first (`rootKey`): Windows file names ignore case, so every spelling of one folder
 *    maps to one pipe (and one start lock, server.ts).
 *  - Stop signals (`stopSignals`): POSIX SIGINT / SIGTERM / SIGHUP; Windows SIGINT (Ctrl+C), SIGBREAK
 *    (Ctrl+Break) and SIGHUP (Node's name for the console window being closed — Windows ends the
 *    process ~10 s later, the graceful stop takes < 3 s). Windows has no SIGTERM: `process.kill` /
 *    `child.kill` terminate a process there without running any handler, so graceful stops of another
 *    process go through `POST /api/shutdown` (`halugraph stop`).
 *  - The "Start your agent" line (`agentStartLine`) and arguments the user types (`userShellQuote`): the
 *    commands of shared/shellCommands.ts (one source of truth with the UI's connect card) for the shell
 *    the user started halugraph from (`userShell`: POSIX; Windows cmd.exe, PowerShell or Git Bash).
 *  - Ports (`reservedPort`, `deniedPortProblem`): Windows answers EACCES for its excluded port ranges.
 */
import path from 'node:path';
import { sha1 } from './fsutil';
import { SHELL_INFO, quoteCmd, quotePosix, quotePowerShell, startAgentCommand, type TerminalShell } from '../shared/shellCommands';

/** Prefix of every local named pipe path. */
export const PIPE_PREFIX = '\\\\.\\pipe\\';

/**
 * The key that identifies a project root on this machine: the resolved absolute path, case-folded on
 * Windows (`C:\Art\Synth` and `c:/art/synth/` are one folder there).
 */
export function rootKey(root: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') return path.win32.resolve(root).toLowerCase();
  return path.posix.resolve(root);
}

/** The Windows named pipe of a project: `\\.\pipe\halugraph-<sha1(rootKey)[0:12]>` (spec §10). */
export function pipePath(root: string): string {
  return `${PIPE_PREFIX}halugraph-${sha1(rootKey(root, 'win32')).slice(0, 12)}`;
}

/** True for a local Windows named pipe path (`\\.\pipe\name`, `\\?\pipe\name`, any case, / or \). */
export function isPipePath(p: string): boolean {
  return /^[\\/]{2}[.?][\\/]pipe[\\/][^\\/]+/i.test(p);
}

/** Signals that stop the server gracefully (cli.ts installs a handler for each). */
export function stopSignals(platform: NodeJS.Platform = process.platform): NodeJS.Signals[] {
  return platform === 'win32' ? ['SIGINT', 'SIGBREAK', 'SIGHUP'] : ['SIGINT', 'SIGTERM', 'SIGHUP'];
}

/**
 * The terminal the user started halugraph from (best effort, for the commands we print for them):
 * POSIX → the POSIX shell. Windows → Git Bash when `MSYSTEM` is set (checked first: Git Bash started
 * from PowerShell inherits its variables); PowerShell (5.1 and 7) when `PSModulePath` holds a per-user
 * module folder — PowerShell prepends `<Documents>\WindowsPowerShell\Modules` (7: `…\PowerShell\Modules`)
 * for itself and every child, while the system value only lists Program Files / System32 folders; else
 * cmd.exe. (`bin/halugraph.cmd` always runs in a cmd.exe, so `PROMPT` / `ComSpec` say nothing.)
 */
export function userShell(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): TerminalShell {
  if (platform !== 'win32') return 'posix';
  if (env.MSYSTEM) return 'gitbash';
  const profile = (env.USERPROFILE ?? '').replace(/[\\/]+$/, '').toLowerCase();
  const perUser = (env.PSModulePath ?? '')
    .split(';')
    .map((e) => e.trim().replace(/[\\/]+$/, ''))
    .some((e) => /[\\/](WindowsPowerShell|PowerShell)[\\/]Modules$/i.test(e) && ((profile !== '' && e.toLowerCase().startsWith(`${profile}\\`)) || /[\\/]Documents[\\/]/i.test(e)));
  return perUser ? 'powershell' : 'cmd';
}

/**
 * Quote an argument of a command the USER types into their terminal (e.g. `Start it with:  halugraph
 * <root>`), for the shell they started halugraph from (`userShell`, quoting from shared/shellCommands.ts):
 * POSIX / Git Bash single quotes, cmd.exe double quotes (`%` outside them), PowerShell single quotes —
 * each only when needed. Commands for the AGENT keep POSIX quoting everywhere (Claude Code runs Git Bash
 * on Windows).
 */
export function userShellQuote(value: string, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string {
  const shell = userShell(platform, env);
  if (shell === 'posix' || shell === 'gitbash') return quotePosix(value);
  if (/^[A-Za-z0-9_\-.\\/:]+$/.test(value)) return value;
  return shell === 'cmd' ? quoteCmd(value) : quotePowerShell(value);
}

export const AGENT_PROMPT = 'Read AGENTS.md and strictly follow it.';

/**
 * The fourth startup line (spec §5.1): `startAgentCommand` of shared/shellCommands.ts — the same command
 * the UI's connect card offers — for the user's shell (`userShell`). Windows names the shell it is for:
 * cmd `cd /d "<root>" && claude` (`/d` switches the drive; `pushd` for a UNC share), PowerShell
 * `Set-Location -LiteralPath '<root>'; claude` (5.1 has no `&&`; no wildcards, no `$` expansion), Git Bash
 * `cd '/c/…' && claude`.
 */
export function agentStartLine(root: string, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string {
  const shell = userShell(platform, env);
  const label = platform === 'win32' ? ` (${SHELL_INFO[shell].name})` : '';
  return `Start your agent${label}:  ${startAgentCommand(shell, root)}   then say: "${AGENT_PROMPT}"`;
}

/**
 * Is this listen error a port the SYSTEM reserved (skip it like a busy one)? Windows answers EACCES for a
 * port inside an excluded port range (`netsh interface ipv4 show excludedportrange protocol=tcp` —
 * Hyper-V, WSL and Docker reserve blocks of ~100 ports, often inside 49152–65535 but anywhere in
 * principle); there are no privileged ports there. On POSIX EACCES is a privileged port — never skipped.
 */
export function reservedPort(code: string | undefined, platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32' && code === 'EACCES';
}

/** The StartupError text for an EACCES on listen (`kind`: the main `port` or the `preview port`). */
export function deniedPortProblem(port: number, kind: 'port' | 'preview port', platform: NodeJS.Platform = process.platform): { message: string; hint: string } {
  const flag = kind === 'port' ? '--port' : '--preview-port';
  if (platform === 'win32') {
    return {
      message: `${kind} ${port} is reserved by Windows (an excluded port range, e.g. for Hyper-V, WSL or Docker)`,
      hint: `Start halugraph with a port outside the ranges that \`netsh interface ipv4 show excludedportrange protocol=tcp\` lists: ${flag} <n>.`,
    };
  }
  return { message: `not allowed to listen on ${kind} ${port}`, hint: `Use a port above 1024: ${flag} ${kind === 'port' ? 4747 : 4748}.` };
}
