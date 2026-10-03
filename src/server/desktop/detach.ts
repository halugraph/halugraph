/**
 * `--detach` (spec §14.4; installers; POSIX, only from the launchers): Node spawns itself again — `process.execPath`,
 * its flags, the same script and the same arguments without `--detach` — with `detached: true` (libuv calls
 * `setsid()`: a new session), stdin ignored, stdout and stderr appended to the day's desktop log, `unref()`; the
 * caller then exits 0. The server is in no process group or session of the app, the `.desktop` launch or a terminal,
 * and the double-click is free at once (on macOS an app that kept running would only be re-activated by the next
 * one). Windows never gets here: `halugraph.exe` starts Node without a console and returns.
 */
import { spawn as nodeSpawn, type SpawnOptions } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/** `argv` without `--detach`. */
export function withoutDetach(argv: readonly string[]): string[] {
  return argv.filter((a) => a !== '--detach');
}

/** The command line of the detached copy. */
export function detachCommand(argv: readonly string[], o: { execPath: string; execArgv: readonly string[]; script: string }): { command: string; args: string[] } {
  return { command: o.execPath, args: [...o.execArgv, o.script, ...withoutDetach(argv)] };
}

export interface DetachOptions {
  /** The arguments after the script (`process.argv.slice(2)`). */
  argv: readonly string[];
  /** The day's desktop log (appended; its folder is created). */
  logFile: string;
  env?: NodeJS.ProcessEnv;
  /** Default `process.execPath`. */
  execPath?: string;
  /** Default `process.execArgv`. */
  execArgv?: readonly string[];
  /** Default `process.argv[1]` (`bin/halugraph.js`). */
  script?: string;
  cwd?: string;
  spawn?: (command: string, args: readonly string[], options: SpawnOptions) => { pid?: number; unref(): void; on(e: 'error', l: (err: Error) => void): unknown };
}

/** Start the detached copy; its pid. Throws when the log cannot be opened or the copy cannot be spawned. */
export function detachSelf(o: DetachOptions): number {
  const cmd = detachCommand(o.argv, { execPath: o.execPath ?? process.execPath, execArgv: o.execArgv ?? process.execArgv, script: o.script ?? process.argv[1] });
  fs.mkdirSync(path.dirname(o.logFile), { recursive: true });
  const fd = fs.openSync(o.logFile, 'a');
  try {
    const child = (o.spawn ?? nodeSpawn)(cmd.command, cmd.args, { detached: true, stdio: ['ignore', fd, fd], env: o.env ?? process.env, cwd: o.cwd ?? process.cwd(), windowsHide: true });
    child.on('error', () => undefined);
    child.unref();
    if (child.pid === undefined) throw new Error(`cannot start ${cmd.command}`);
    return child.pid;
  } finally {
    fs.closeSync(fd);
  }
}
