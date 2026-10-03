/**
 * Automatic updates (spec §14.7; installers): `halugraph update [--on | --off]`, the internal `update --auto`, and the
 * background spawn after a start of an installed copy.
 *
 * `runUpdate` (what `cli.ts` calls; its exit code is the CLI's):
 * - **Not an installed copy** (`installedCopy`: a checkout, a wip build, `npm link`): `notInstalledUpdate`, exit 1.
 * - **`on` / `off`**: set `install.json` `autoUpdate` (other keys kept), print `updateOn` / `updateOff`.
 * - **`auto`**: does nothing unless `updateDue` (autoUpdate on, `HALUGRAPH_NO_UPDATE` off, the last check ≥ 24 h old,
 *   in the future or missing). Its output goes to the day's desktop log (the spawner's stdio). It ends itself at
 *   `UPDATE_AUTO_LIMIT_MS` (10 min; `limit` / `exit` injected in tests): the run is aborted (requests, tar and the
 *   `--version` check end), its `.download` / `.partial` and the lock are removed, then `exit(1)` — and nothing else is
 *   written after that point.
 * - **`now`** and `auto`: the steps of §14.7 —
 *   1. `update.lock` (`lock.ts`; held and not stale → `updateRunning`, exit 0);
 *   2–3. the manifest from `<source>/_/dl/` (`manifest.ts`: https, or a loopback http URL for a test-channel payload;
 *        no redirects; streamed caps; `User-Agent: halugraph-updater/<R>`; no `latest.json` at all — 404 — is
 *        `current`, nothing new, never a failure: a release can go out without downloads), verified with `RELEASE_KEYS` (or the
 *        `keys` argument) — a test-channel payload (`desktop/release.json` `channel: "test"`) also honours
 *        `HALUGRAPH_UPDATE_URL` / `HALUGRAPH_UPDATE_KEYS`;
 *   4. its `seq` against the **floor** — the highest of the state's `seq`, the running payload's and the payload
 *      `current` names (so an old state file never lets a replay move a re-installed copy back);
 *   5. the manifest's `node` against this Node;
 *   6–8. a complete `versions/<R>` is switched to without a download; an incomplete one is removed first when the
 *        clean-up rules allow (else the update fails); otherwise download, unpack, check, rename (`unpack.ts`,
 *        `versions.ts`);
 *   9. the stable files are rendered **before** `current` is written (a broken template fails the update with
 *      `current` unchanged), written after it — POSIX: with `install.json`'s `base` (the `<B>` `install.sh` wrote, links
 *      unresolved) when it names this install folder; Windows: `DisplayVersion` (best effort);
 *   10. the clean-up (`cleanupVersions`), with this process's own app folder counted as live.
 *   The state (`update-state.json`) records `current` / `installed` / `failed` with the time, the floor or new `seq`,
 *   the failures in a row and the error. A failure changes nothing else. `updateUpToDate` / `updateInstalled` on
 *   stdout, `updateFailed` on stderr (exit 1); `--auto` also logs `updateNotNewer` for a lower or equal `seq`.
 *
 * An exception nothing catches during a run (`crashGuard`, S-SEC-5) is recorded as `failed` (`the update stopped: …`),
 * the run's files and the lock are removed, and the process exits 1 — never a stack trace with the lock left behind.
 *
 * `maybeStartBackgroundUpdate` (a start of an installed copy, after its startup lines): when `updateDue`, spawns
 * `node <app>/bin/halugraph.js update --auto` detached, `windowsHide`, its output appended to
 * `<H>/desktop/logs/desktop-<yyyymmdd>.log` (`<H>` = `install.json` `home`), working folder `<B>` (never a version
 * folder: Windows could not remove that while it runs).
 */
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  DESKTOP_TEXT,
  DOWNLOAD_ORIGIN,
  OS_PACKAGE_KIND,
  UPDATE_AUTO_LIMIT_MS,
  desktopLogName,
  fillText,
  manifestFileUrl,
  osOf,
  parseUpdateKeys,
  updateDue,
  type InstallJson,
  type ReleaseKey,
  type UpdateState,
} from '../../shared/desktop';
import { RELEASE_KEYS } from '../../shared/releaseKeys';
import { renameRetrying } from '../fsutil';
import { listInstances } from '../instance';
import { canonicalRoot } from '../paths';
import { installedCopy, readCurrent, readInstallJson, readReleaseJson, readUpdateState, writeCurrent, writeInstallJson, writeUpdateState, VERSIONS_DIR, type InstalledCopy } from './install';
import { takeLock } from './lock';
import { checkSourceUrl, downloadPackage, fetchManifest, updateUserAgent } from './manifest';
import { unpackArchive } from './unpack';
import { applyStableRefresh, checkPayload, cleanupVersions, displayVersionCommand, keepReason, planStableRefresh } from './versions';

/** After the limit fires, how long the run gets to stop by itself before its files are removed anyway. */
const LIMIT_GRACE_MS = 5_000;
/** `reg.exe`'s limit. */
const REG_TIMEOUT_MS = 10_000;

export interface UpdateIo {
  out(line: string): void;
  err(line: string): void;
  /** Milliseconds since the epoch (injected clock). */
  now(): number;
}

export interface RunUpdateOptions {
  mode: 'now' | 'auto' | 'on' | 'off';
  /** The app folder this halugraph runs from (`appDir()`). */
  appDir: string;
  env?: NodeJS.ProcessEnv;
  // ---- optional: tests and integration (an implementer may add only optional fields) ----
  /** The trusted keys instead of `RELEASE_KEYS` (unit tests). The test channel still adds `HALUGRAPH_UPDATE_KEYS`. */
  keys?: readonly ReleaseKey[];
  /** The source instead of `install.json`'s (unit tests; still checked by `checkSourceUrl`). */
  source?: string;
  fetch?: typeof fetch;
  platform?: NodeJS.Platform;
  /** This Node's major (default the running one). */
  nodeMajor?: number;
  /** The live instances of spec §5.2 (default `listInstances()`); a rejection counts as "unknown": nothing removed. */
  liveInstances?: () => Promise<readonly { app?: string }[]>;
  /** Replaces `node <dir>/bin/halugraph.js --version` (tests); gets the run's abort signal. */
  runVersion?: (dir: string, signal?: AbortSignal) => Promise<string | null>;
  /** `--auto`'s self-limit: called once with the callback to fire, returns a canceller (default: a 10-minute timer). */
  limit?: (onLimit: () => void) => () => void;
  /** Ends the process at the limit (default `process.exit`). */
  exit?: (code: number) => void;
  /** Liveness for the lock (default `pidAlive`). */
  isAlive?: (pid: number) => boolean;
  timeouts?: { manifestMs?: number; downloadMs?: number; versionMs?: number; tarMs?: number };
  /** Runs `reg.exe` for DisplayVersion (Windows; default: spawned, best effort). */
  runReg?: (cmd: { file: string; args: string[] }) => Promise<void>;
  /**
   * Installs the handler for an exception nothing caught while the run is on (default: `process`'s
   * `uncaughtException`); returns its remover. Tests inject one to fire it.
   */
  crashGuard?: (onCrash: (err: unknown) => void) => () => void;
}

type Outcome =
  /** `absent`: the source serves no manifest (latest.json answered 404, S-SEC-11): nothing new, not a failure. */
  | { kind: 'current'; release: string; seq: number; notNewer?: string; absent?: string }
  | { kind: 'installed'; release: string; seq: number }
  | { kind: 'failed'; error: string };

class Stopped extends Error {}

function defaultLimit(onLimit: () => void): () => void {
  const t = setTimeout(onLimit, UPDATE_AUTO_LIMIT_MS);
  t.unref();
  return () => clearTimeout(t);
}

/**
 * S-SEC-5: an exception nothing catches (Node 22's undici asserted from a socket handler when a server closed the
 * connection while its parser was paused) would end the process with a stack trace and leave the lock and the run's
 * files behind; the run's handler records `failed` and cleans up instead.
 */
function defaultCrashGuard(onCrash: (err: unknown) => void): () => void {
  const handler = (err: unknown): void => onCrash(err);
  process.on('uncaughtException', handler);
  return () => {
    process.off('uncaughtException', handler);
  };
}

function defaultRunReg(cmd: { file: string; args: string[] }): Promise<void> {
  return new Promise((resolve) => {
    try {
      const child = spawn(cmd.file, cmd.args, { stdio: 'ignore', windowsHide: true });
      const timer = setTimeout(() => child.kill(), REG_TIMEOUT_MS);
      child.on('error', () => {
        clearTimeout(timer);
        resolve();
      });
      child.on('close', () => {
        clearTimeout(timer);
        resolve();
      });
    } catch {
      resolve();
    }
  });
}

/** One line for the state's `error` and `updateFailed`. */
function oneLine(text: string): string {
  return text.replace(/\s*[\r\n]+\s*/g, ' ').slice(0, 300);
}

/** `halugraph update [--on | --off]`, and `update --auto`. Resolves to the exit code. */
export async function runUpdate(opts: RunUpdateOptions, io: UpdateIo): Promise<number> {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const copy = await installedCopy(opts.appDir, platform);
  if (!copy) {
    io.err(fillText(DESKTOP_TEXT.notInstalledUpdate, { P: DOWNLOAD_ORIGIN }));
    return 1;
  }
  const install = await readInstallJson(copy.base);
  if (!install) {
    io.err(fillText(DESKTOP_TEXT.updateFailed, { reason: `${path.join(copy.base, 'install.json')} cannot be read — install halugraph again from ${DOWNLOAD_ORIGIN}/_/download` }));
    return 1;
  }
  if (opts.mode === 'on' || opts.mode === 'off') {
    await writeInstallJson(copy.base, { ...install, autoUpdate: opts.mode === 'on' }, { platform });
    io.out(opts.mode === 'on' ? DESKTOP_TEXT.updateOn : DESKTOP_TEXT.updateOff);
    return 0;
  }
  const auto = opts.mode === 'auto';
  const state = await readUpdateState(copy.base);
  if (auto && !updateDue(state, io.now(), { autoUpdate: install.autoUpdate, noUpdate: env.HALUGRAPH_NO_UPDATE })) return 0;

  const lock = await takeLock(copy.base, { now: io.now(), isAlive: opts.isAlive });
  if (!lock.ok) {
    io.out(DESKTOP_TEXT.updateRunning);
    return 0;
  }

  const ac = new AbortController();
  const runFiles = new Set<string>();
  let limitHit = false;
  let work: Promise<Outcome> | null = null;
  let resolveLimited!: (code: number) => void;
  const limited = new Promise<number>((resolve) => (resolveLimited = resolve));
  let crashed = false;
  /** Removes the crash guard (installed below, once the run's context is known). */
  let removeGuard: () => void = () => undefined;
  const onLimit = async (): Promise<void> => {
    if (limitHit || crashed) return;
    limitHit = true;
    ac.abort();
    let grace: NodeJS.Timeout | undefined;
    await Promise.race([work?.catch(() => undefined), new Promise<void>((resolve) => (grace = setTimeout(resolve, LIMIT_GRACE_MS)).unref())]);
    clearTimeout(grace);
    for (const f of runFiles) await fsp.rm(f, { recursive: true, force: true }).catch(() => undefined);
    await lock.release().catch(() => undefined);
    removeGuard();
    io.out(`halugraph: the update stopped itself after ${Math.round(UPDATE_AUTO_LIMIT_MS / 60_000)} minutes`);
    (opts.exit ?? ((code: number) => process.exit(code)))(1);
    resolveLimited(1);
  };
  const cancelLimit = auto ? (opts.limit ?? defaultLimit)(() => void onLimit()) : () => undefined;
  if (limitHit) return limited;

  const ctx = await context(copy, install, state);
  // an exception nothing caught (S-SEC-5): the state says failed, the run's files and the lock go, exit 1
  const onCrash = async (err: unknown): Promise<void> => {
    if (limitHit || crashed) return;
    crashed = true;
    cancelLimit();
    ac.abort();
    const error = oneLine(`the update stopped: ${(err as Error)?.message ?? String(err)}`);
    for (const f of runFiles) await fsp.rm(f, { recursive: true, force: true }).catch(() => undefined);
    await writeUpdateState(copy.base, stateAfter({ kind: 'failed', error }, ctx, state, io.now()), { platform }).catch(() => undefined);
    await lock.release().catch(() => undefined);
    removeGuard();
    io.err(fillText(DESKTOP_TEXT.updateFailed, { reason: error }));
    (opts.exit ?? ((code: number) => process.exit(code)))(1);
    resolveLimited(1);
  };
  removeGuard = (opts.crashGuard ?? defaultCrashGuard)((err) => void onCrash(err));
  work = check(ctx, { opts, env, platform, signal: ac.signal, runFiles, io, auto }).catch((err: unknown) =>
    err instanceof Stopped || ac.signal.aborted ? { kind: 'failed' as const, error: 'stopped' } : { kind: 'failed' as const, error: oneLine((err as Error)?.message ?? String(err)) },
  );
  const first = await Promise.race([work.then((o) => ({ o })), limited.then((code) => ({ code }))]);
  if ('code' in first || limitHit || crashed) return limited; // the limit's (or the crash's) handler cleans up and exits; nothing more is written
  removeGuard();
  cancelLimit();
  const outcome = first.o;
  try {
    await writeUpdateState(copy.base, stateAfter(outcome, ctx, state, io.now()), { platform });
  } catch (err) {
    io.err(`halugraph: could not write ${path.join(copy.base, 'update-state.json')} (${(err as NodeJS.ErrnoException).code ?? 'error'})`);
  } finally {
    await lock.release().catch(() => undefined);
  }
  switch (outcome.kind) {
    case 'current':
      if (auto && outcome.notNewer !== undefined) io.out(`halugraph: ${fillText(DESKTOP_TEXT.updateNotNewer, { served: outcome.notNewer, current: outcome.release })}`);
      if (auto && outcome.absent !== undefined) io.out(`halugraph: ${outcome.absent}`);
      io.out(fillText(DESKTOP_TEXT.updateUpToDate, { R: outcome.release }));
      return 0;
    case 'installed':
      io.out(fillText(DESKTOP_TEXT.updateInstalled, { R: outcome.release }));
      return 0;
    case 'failed':
      io.err(fillText(DESKTOP_TEXT.updateFailed, { reason: outcome.error }));
      return 1;
  }
}

interface Context {
  copy: InstalledCopy;
  install: InstallJson;
  /** The running release and its channel. */
  running: string;
  channel: 'release' | 'test';
  /** The release `current` names (the running one when unreadable). */
  current: string;
  /** The highest `seq` this copy has accepted (state, running payload, current payload). */
  floor: number;
}

/** What the run starts from (reads only; every reader answers null rather than throw). */
async function context(copy: InstalledCopy, install: InstallJson, state: UpdateState | null): Promise<Context> {
  const running = await readReleaseJson(copy.appDir);
  const current = (await readCurrent(copy.base)) ?? running?.release ?? copy.release;
  const currentRel = await readReleaseJson(path.join(copy.base, VERSIONS_DIR, current));
  return {
    copy,
    install,
    running: running?.release ?? copy.release,
    channel: running?.channel ?? 'release',
    current,
    floor: Math.max(state?.seq ?? 0, running?.seq ?? 0, currentRel?.seq ?? 0, 1),
  };
}

function stateAfter(o: Outcome, ctx: Context, old: UpdateState | null, now: number): UpdateState {
  const lastCheck = new Date(now).toISOString();
  if (o.kind === 'failed') {
    const before = old?.result === 'failed' ? old.failures : 0;
    return { lastCheck, result: 'failed', seq: ctx.floor, failures: before + 1, release: ctx.current, error: o.error };
  }
  return { lastCheck, result: o.kind, seq: o.seq, failures: 0, release: o.release };
}

interface RunCtx {
  opts: RunUpdateOptions;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  signal: AbortSignal;
  runFiles: Set<string>;
  io: UpdateIo;
  auto: boolean;
}

async function check(ctx: Context, r: RunCtx): Promise<Outcome> {
  const { opts, env, platform, signal } = r;
  const guard = (): void => {
    if (signal.aborted) throw new Stopped('stopped');
  };
  const fail = (error: string): Outcome => {
    guard();
    return { kind: 'failed', error: oneLine(error) };
  };
  const base = ctx.copy.base;

  // the source and the keys (a test-channel payload also honours the environment's)
  let source = opts.source ?? ctx.install.source;
  const keys: ReleaseKey[] = [...(opts.keys ?? RELEASE_KEYS)];
  if (ctx.channel === 'test') {
    if (env.HALUGRAPH_UPDATE_URL) source = env.HALUGRAPH_UPDATE_URL;
    const extra = parseUpdateKeys(env.HALUGRAPH_UPDATE_KEYS);
    if (extra === null) return fail('HALUGRAPH_UPDATE_KEYS is not a comma-separated list of base64 ed25519 public keys');
    keys.push(...extra);
  }
  const urlError = checkSourceUrl(source, ctx.channel);
  if (urlError !== null) return fail(urlError);
  const os = osOf(platform);
  const kind = OS_PACKAGE_KIND[os];
  const userAgent = updateUserAgent(ctx.running);
  const t = opts.timeouts ?? {};

  // 2–3: fetch and verify
  const m = await fetchManifest(source, { keys, need: [kind], userAgent, timeoutMs: t.manifestMs, signal, fetch: opts.fetch });
  if (!m.ok && m.absent) {
    guard();
    return { kind: 'current', release: ctx.current, seq: ctx.floor, absent: `${source.replace(/\/+$/, '')} serves no update (latest.json: HTTP 404)` };
  }
  if (!m.ok) return fail(m.error);
  const man = m.manifest;

  // 4: compare
  if (man.seq <= ctx.floor) return { kind: 'current', release: ctx.current, seq: ctx.floor, notNewer: man.release !== ctx.current ? man.release : undefined };
  if (man.release === ctx.current) return { kind: 'current', release: ctx.current, seq: man.seq };

  // 5: Node
  const nodeMajor = opts.nodeMajor ?? Number(process.versions.node.split('.')[0]);
  if (nodeMajor < man.node) return fail(fillText(DESKTOP_TEXT.updateNeedsNode, { n: man.node }));

  const versions = path.join(base, VERSIONS_DIR);
  const target = path.join(versions, man.release);
  const checkOpts = {
    cwd: base,
    env,
    timeoutMs: t.versionMs,
    signal,
    runVersion: opts.runVersion ? (d: string) => opts.runVersion!(d, signal) : undefined,
  };
  const live = async (): Promise<readonly { app?: string }[]> => {
    try {
      return [...(await (opts.liveInstances ?? listInstances)()), { app: ctx.copy.appDir }];
    } catch {
      return [{}]; // unknown: conservative
    }
  };

  // 6: already there?
  let have = false;
  if (fs.existsSync(target)) {
    const why = await checkPayload(target, man.release, checkOpts);
    guard();
    if (why === null) have = true;
    else {
      const keep = await keepReason(target, await live(), platform); // (never current: step 4 returned for that)
      if (keep !== null) return fail(`${target} is incomplete (${why}) and cannot be replaced: ${keep}`);
      guard();
      await fsp.rm(target, { recursive: true, force: true });
    }
  }

  // 7–8: download, unpack, check, rename
  if (!have) {
    const file = man.files.find((f) => f.kind === kind)!;
    const download = path.join(versions, `.${man.release}.download`);
    const partial = path.join(versions, `.${man.release}.partial`);
    r.runFiles.add(download);
    r.runFiles.add(partial);
    guard();
    await fsp.mkdir(versions, { recursive: true });
    await fsp.rm(download, { force: true });
    const d = await downloadPackage(manifestFileUrl(source, file), file, download, { userAgent, timeoutMs: t.downloadMs, signal, fetch: opts.fetch });
    if (!d.ok) return fail(d.error);
    guard();
    const u = await unpackArchive(download, partial, { platform, env, timeoutMs: t.tarMs, signal });
    await fsp.rm(download, { force: true }).catch(() => undefined);
    if (!u.ok) return fail(u.error);
    const why = await checkPayload(partial, man.release, checkOpts);
    if (why !== null) {
      guard();
      await fsp.rm(partial, { recursive: true, force: true });
      return fail(why);
    }
    guard();
    await renameRetrying(partial, target, { platform });
    r.runFiles.delete(partial);
    r.runFiles.delete(download);
  }

  // 9: switch (the stable files are rendered first: a broken template fails before current changes) — with <B> as
  // install.sh wrote it into them (install.json `base`, when it names this install folder): `base` here is canonical,
  // and a <B> reached through a symbolic link would otherwise no longer match the command and the app entry
  const written = ctx.install.base;
  const renderBase = written !== undefined && canonicalRoot(written, platform) === base ? written : base;
  const plan = await planStableRefresh(platform, renderBase, target, ctx.install.home);
  if (!plan.ok) return fail(plan.error);
  guard();
  await writeCurrent(base, man.release, { platform });
  for (const e of await applyStableRefresh(plan.files, platform)) r.io.out(`halugraph: ${e}`);
  if (platform === 'win32') {
    const cmd = displayVersionCommand(env, ctx.install.uninstallKey, man.release);
    if (cmd) await (opts.runReg ?? defaultRunReg)(cmd).catch(() => undefined);
  }

  // 10: clean up
  const report = await cleanupVersions(base, { keep: [man.release, ctx.current], live: await live(), now: r.io.now(), platform });
  if (r.auto) for (const k of report.kept) r.io.out(`halugraph: kept ${k.path}: ${k.why}`);
  return { kind: 'installed', release: man.release, seq: man.seq };
}

export interface BackgroundDeps {
  spawn?: typeof spawn;
  platform?: NodeJS.Platform;
}

/**
 * After a start of an installed copy: spawn `update --auto` when `updateDue`. Resolves true when it spawned. Never
 * throws (a start must not fail because of the update check).
 */
export async function maybeStartBackgroundUpdate(appDir: string, env: NodeJS.ProcessEnv, now: number, deps: BackgroundDeps = {}): Promise<boolean> {
  try {
    const copy = await installedCopy(appDir, deps.platform ?? process.platform);
    if (!copy) return false;
    const install = await readInstallJson(copy.base);
    if (!install) return false;
    const state = await readUpdateState(copy.base);
    if (!updateDue(state, now, { autoUpdate: install.autoUpdate, noUpdate: env.HALUGRAPH_NO_UPDATE })) return false;
    let fd: number | null = null;
    try {
      const logs = path.join(install.home, 'desktop', 'logs');
      await fsp.mkdir(logs, { recursive: true });
      fd = fs.openSync(path.join(logs, desktopLogName(new Date(now))), 'a');
    } catch {
      fd = null;
    }
    try {
      const options: SpawnOptions = {
        detached: true,
        windowsHide: true,
        stdio: ['ignore', fd ?? 'ignore', fd ?? 'ignore'],
        cwd: copy.base,
        env,
      };
      const child: ChildProcess = (deps.spawn ?? spawn)(process.execPath, [path.join(copy.appDir, 'bin', 'halugraph.js'), 'update', '--auto'], options);
      child.on('error', () => undefined);
      child.unref();
      return true;
    } finally {
      if (fd !== null) fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}
