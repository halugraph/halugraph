/**
 * Open a URL in the user's browser (spec §5.1 `--open`). Best effort: every failure is silent.
 *
 * Order: `$BROWSER` (a command, optionally with arguments and `%s` for the URL; `a:b` lists — Windows:
 * `a;b` — take the first; `"C:\Program Files\…\firefox.exe" --new-window` may quote a path with spaces)
 * → macOS `open` → Windows `cmd /c start "" <url>` → WSL (`/proc/version` mentions Microsoft):
 * `wslview` when installed, else `cmd.exe /c start <url>` (cmd.exe from PATH or the C: drive mount) →
 * other Linux / BSD (and WSL without a reachable Windows side) `xdg-open`.
 *
 * Quoting: cmd.exe does not understand the `\"` escapes Node (Windows) and WSL interop (Linux) produce
 * for an argument like `""`. On Windows the arguments are therefore passed verbatim; from WSL the
 * empty title is left out (`start <url>` takes an unquoted URL as the thing to open). cmd.exe
 * metacharacters in the URL are escaped with `^`, and every `%` is followed by `^` so `%NAME%` can never
 * expand to an environment variable (cmd removes the caret again; `cmdEscape`, verified on real Windows).
 */
import { spawn as nodeSpawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

interface ChildLike {
  on(event: 'error', listener: (err: Error) => void): unknown;
  unref(): void;
}

/** What to run to open a URL. */
export interface BrowserCommand {
  command: string;
  args: string[];
  /** Pass the arguments to the Windows command line unquoted (cmd.exe on Windows). */
  windowsVerbatimArguments?: boolean;
}

/** cmd.exe of a default WSL setup when the Windows PATH is not appended to the Linux one. */
export const WSL_CMD_EXE = '/mnt/c/Windows/System32/cmd.exe';

/** Injectable environment (tests); every field defaults to the real thing. */
export interface OpenDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  /** Launches a detached process. */
  spawn?: (command: string, args: string[], options: { windowsVerbatimArguments: boolean }) => ChildLike;
  /** Reads a text file (null when unreadable) — used for /proc/version. */
  readFile?: (file: string) => string | null;
  /** True when `command` is an executable on PATH. */
  which?: (command: string) => boolean;
  /** True when the file exists (the C: drive cmd.exe on WSL). */
  exists?: (file: string) => boolean;
}

function readFileOrNull(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function onPath(command: string, env: NodeJS.ProcessEnv = process.env): boolean {
  for (const dir of (env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    try {
      fs.accessSync(path.join(dir, command), fs.constants.X_OK);
      return true;
    } catch {
      // keep looking
    }
  }
  return false;
}

function spawnDetached(command: string, args: string[], options: { windowsVerbatimArguments: boolean }): ChildLike {
  return nodeSpawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: options.windowsVerbatimArguments });
}

/**
 * Escape a URL for an unquoted argument of a `cmd /c` command line: `& | < > ^` get a `^`, `%` becomes
 * `%^` (no `%NAME%` expansion: the variable name would start with `^`, and cmd then drops the caret).
 */
export function cmdEscape(text: string): string {
  return text.replace(/[\^&|<>]/g, (c) => `^${c}`).replace(/%/g, '%^');
}

/** Split a command line on whitespace; double quotes group (a Windows path with spaces), no escapes. */
export function splitCommandLine(line: string): string[] {
  const words: string[] = [];
  const re = /"([^"]*)"|([^\s"]+)/g;
  let current: string | null = null;
  let last = -1;
  for (let m = re.exec(line); m; m = re.exec(line)) {
    const part = m[1] ?? m[2];
    // "C:\Program Files\x"--flag or a"b" stay one word when there is no space between the pieces
    if (current !== null && m.index === last) current += part;
    else {
      if (current !== null) words.push(current);
      current = part;
    }
    last = re.lastIndex;
  }
  if (current !== null) words.push(current);
  return words;
}

/** True on Linux under WSL (1 or 2). */
export function isWsl(deps: OpenDeps = {}): boolean {
  if ((deps.platform ?? process.platform) !== 'linux') return false;
  const version = (deps.readFile ?? readFileOrNull)('/proc/version');
  return typeof version === 'string' && /microsoft/i.test(version);
}

/** The command that opens `url` here, or null when there is none. */
export function browserCommand(url: string, deps: OpenDeps = {}): BrowserCommand | null {
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  // the platform's list separator (':' / Windows ';' — a Windows path has a ':' after its drive letter)
  const browser = (env.BROWSER ?? '').split(platform === 'win32' ? ';' : ':')[0].trim();
  if (browser) {
    const [command, ...rest] = splitCommandLine(browser);
    const withUrl = rest.some((a) => a.includes('%s'));
    return { command, args: withUrl ? rest.map((a) => a.replace(/%s/g, url)) : [...rest, url] };
  }
  if (platform === 'darwin') return { command: 'open', args: [url] };
  if (platform === 'win32') return { command: 'cmd', args: ['/c', 'start', '""', cmdEscape(url)], windowsVerbatimArguments: true };
  if (platform === 'linux' && isWsl(deps)) {
    const which = deps.which ?? ((c: string) => onPath(c, env));
    if (which('wslview')) return { command: 'wslview', args: [url] };
    const cmd = which('cmd.exe') ? 'cmd.exe' : (deps.exists ?? fs.existsSync)(WSL_CMD_EXE) ? WSL_CMD_EXE : null;
    if (cmd) return { command: cmd, args: ['/c', 'start', cmdEscape(url)] };
  }
  if (platform === 'linux' || platform === 'freebsd' || platform === 'openbsd' || platform === 'netbsd' || platform === 'sunos') {
    return { command: 'xdg-open', args: [url] };
  }
  return null;
}

/** Try to open `url`; returns whether a command was launched. Never throws. */
export function openBrowser(url: string, deps: OpenDeps = {}): boolean {
  const cmd = browserCommand(url, deps);
  if (!cmd) return false;
  try {
    const child = (deps.spawn ?? spawnDetached)(cmd.command, cmd.args, { windowsVerbatimArguments: cmd.windowsVerbatimArguments === true });
    child.on('error', () => undefined);
    child.unref();
    return true;
  } catch {
    return false;
  }
}
