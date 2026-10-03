/**
 * The CLI's desktop commands (spec §5.1, §14.2, §14.3, §14.4, §14.7; installers), called by `src/server/cli.ts`:
 *
 * - `halugraph check [--json]`: the dependency report (`deps.ts` through `DesktopHooks`), first line by the kind of
 *   copy (`formatReport`'s `install`); exit 1 when a required row is missing.
 * - `halugraph update [--on | --off]` (and the internal `--auto`): only in an installed copy (`installedCopy`), else
 *   `notInstalledUpdate`, exit 1; then `runUpdate` (`update.ts`).
 * - `halugraph uninstall [--yes]`: only in an installed copy, else `notInstalledUninstall`; hands over to the install's
 *   own uninstaller with the same rules — POSIX `sh <B>/uninstall.sh [--yes]`, Windows (after the `TERM_PROGRAM`
 *   refusal, `uninstallInTerminal`) `<B>\uninstall.exe` (`/S` with `--yes`, after `uninstallBackground`: the silent
 *   uninstaller goes on by itself and shows nothing) — stdio inherited, its exit code.
 * - `halugraph stop --all [--app-under <dir>]`: every live instance in parallel, one line each in root order
 *   (`stopAllNothing` when there is none); with `--app-under` only those whose `app` lies inside `<dir>` (canonical,
 *   `liveInstancesUnder`'s rule), naming each one left running (`stopAllLeft`, instances without `app` included).
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { DESKTOP_TEXT, DOWNLOAD_ORIGIN, fillText } from '../../shared/desktop';
import { HALUGRAPH_VERSION } from '../../shared/version';
import { instanceFile, type InstanceInfo } from '../instance';
import { canonicalRoot, isInside, pathFor } from '../paths';
import type { DesktopHooks } from './hooks';
import { installedCopy, readInstallJson, readReleaseJson } from './install';

export interface CommandIO {
  out(line: string): void;
  err(line: string): void;
}

export interface CommandDeps {
  hooks: DesktopHooks;
  /** The app folder this halugraph runs from (`appDir()`). */
  appDir: string;
  /** The platform whose rules apply (the uninstaller's form, the terminal refusal); files are read by this host's rules. */
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  now(): number;
  /** Runs the uninstaller with inherited stdio; its exit code (default: `spawn`). */
  runUninstaller?(command: string, args: string[]): Promise<number>;
}

/**
 * The release name of the app folder: `desktop/release.json`'s (a payload), else `<version>-<commit>` of
 * `dist/build-info.json` (a build), else `<version>-dev` (the sources).
 */
export async function appRelease(appDir: string): Promise<string> {
  const rel = await readReleaseJson(appDir);
  if (rel) return rel.release;
  try {
    const info = JSON.parse(await fsp.readFile(path.join(appDir, 'dist', 'build-info.json'), 'utf8')) as { version?: unknown; commit?: unknown };
    if (typeof info.version === 'string' && typeof info.commit === 'string' && info.version && info.commit) return `${info.version}-${info.commit}`;
  } catch {
    // no build
  }
  return `${HALUGRAPH_VERSION}-dev`;
}

/** `halugraph check [--json]` (spec §14.2). */
export async function runCheck(json: boolean, io: CommandIO, deps: CommandDeps): Promise<number> {
  let report;
  try {
    report = await deps.hooks.dependencyReport({ platform: deps.platform, env: deps.env, now: deps.now });
  } catch (err) {
    io.err(`halugraph: error: the dependency check failed: ${(err as Error).message}`);
    return 1;
  }
  if (json) {
    io.out(JSON.stringify(report, null, 2));
  } else {
    const copy = await installedCopy(deps.appDir);
    const install = copy ? { base: copy.base, autoUpdate: (await readInstallJson(copy.base))?.autoUpdate ?? false } : null;
    io.out(deps.hooks.formatReport(report, { release: await appRelease(deps.appDir), appDir: deps.appDir, install }).replace(/\n$/, ''));
  }
  return report.ok ? 0 : 1;
}

/** `halugraph update [--on | --off | --auto]` (spec §14.7). */
export async function runUpdateCommand(mode: 'now' | 'auto' | 'on' | 'off', io: CommandIO, deps: CommandDeps): Promise<number> {
  if (!(await installedCopy(deps.appDir))) {
    io.err(fillText(DESKTOP_TEXT.notInstalledUpdate, { P: DOWNLOAD_ORIGIN }));
    return 1;
  }
  return deps.hooks.runUpdate({ mode, appDir: deps.appDir, env: deps.env }, { out: io.out, err: io.err, now: deps.now });
}

/** The install's own uninstaller. */
export function uninstallCommand(base: string, yes: boolean, platform: NodeJS.Platform): { command: string; args: string[] } {
  if (platform === 'win32') return { command: pathFor('win32').join(base, 'uninstall.exe'), args: yes ? ['/S'] : [] };
  return { command: 'sh', args: [path.posix.join(base, 'uninstall.sh'), ...(yes ? ['--yes'] : [])] };
}

function runInherited(command: string, args: string[]): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'inherit', windowsHide: false });
    child.on('error', reject);
    child.on('exit', (code, signal) => resolve(code ?? (signal ? 1 : 0)));
  });
}

/** `halugraph uninstall [--yes]` (spec §5.1): hand over to the install's uninstaller. */
export async function runUninstall(yes: boolean, io: CommandIO, deps: CommandDeps): Promise<number> {
  const copy = await installedCopy(deps.appDir);
  if (!copy) {
    io.err(DESKTOP_TEXT.notInstalledUninstall);
    return 1;
  }
  if (deps.platform === 'win32' && (deps.env.TERM_PROGRAM ?? '').toLowerCase() === 'halugraph') {
    io.err(DESKTOP_TEXT.uninstallInTerminal);
    return 1;
  }
  const cmd = uninstallCommand(copy.base, yes, deps.platform);
  // Windows: the silent uninstaller copies itself to %TEMP% and returns at once, showing nothing (C-F9)
  if (deps.platform === 'win32' && yes) io.out(DESKTOP_TEXT.uninstallBackground);
  try {
    return await (deps.runUninstaller ?? runInherited)(cmd.command, cmd.args);
  } catch (err) {
    io.err(`halugraph: error: cannot run ${cmd.args[0] && deps.platform !== 'win32' ? cmd.args[0] : cmd.command}: ${(err as Error).message}`);
    return 1;
  }
}

/** `halugraph stop` waits this long for a server to go away. */
export const STOP_TIMEOUT_MS = 5000;

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Stop one running instance (spec §5.1 `halugraph stop`): `POST /api/shutdown`, then wait ≤ 5 s for its process or its
 * instance.json to go. `stopped`, `timeout`, or `unreachable: <why>`.
 */
export async function stopInstance(running: InstanceInfo, timeoutMs: number = STOP_TIMEOUT_MS): Promise<'stopped' | 'timeout' | `unreachable: ${string}`> {
  try {
    const res = await fetch(new URL('api/shutdown', running.url.endsWith('/') ? running.url : `${running.url}/`), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(timeoutMs),
    });
    await res.body?.cancel();
  } catch (err) {
    return `unreachable: ${(err as Error).message}`;
  }
  const until = Date.now() + timeoutMs;
  while (pidAlive(running.pid) && fs.existsSync(instanceFile(running.root))) {
    if (Date.now() > until) return 'timeout';
    await new Promise((r) => setTimeout(r, 50));
  }
  return 'stopped';
}

export interface StopAllDeps {
  /** The live instances (`listInstances`). */
  list(): Promise<InstanceInfo[]>;
  stop(i: InstanceInfo): Promise<'stopped' | 'timeout' | `unreachable: ${string}`>;
  platform: NodeJS.Platform;
}

/** `halugraph stop --all [--app-under <dir>]` (spec §5.1). Exit 0, or 1 when one could not be stopped. */
export async function runStopAll(appUnder: string | undefined, io: CommandIO, deps: StopAllDeps): Promise<number> {
  const all = [...(await deps.list())].sort((a, b) => (a.root < b.root ? -1 : a.root > b.root ? 1 : 0));
  const dir = appUnder === undefined ? null : canonicalRoot(appUnder, deps.platform);
  const inside = dir === null ? all : all.filter((i) => i.app !== undefined && isInside(canonicalRoot(i.app, deps.platform), dir, deps.platform));
  const left = dir === null ? [] : all.filter((i) => !inside.includes(i));
  if (!inside.length) io.out(DESKTOP_TEXT.stopAllNothing);
  const results = await Promise.all(inside.map((i) => deps.stop(i)));
  let code = 0;
  inside.forEach((i, k) => {
    const r = results[k];
    if (r === 'stopped') io.out(`halugraph: stopped ${i.root} (pid ${i.pid})`);
    else {
      code = 1;
      io.err(r === 'timeout' ? `halugraph: ${i.root} did not stop within ${STOP_TIMEOUT_MS / 1000} s (pid ${i.pid})` : `halugraph: could not reach the server at ${i.url}: ${r.slice('unreachable: '.length)}`);
    }
  });
  for (const i of left) io.out(fillText(DESKTOP_TEXT.stopAllLeft, { root: i.root, pid: i.pid, dir: dir! }));
  return code;
}
