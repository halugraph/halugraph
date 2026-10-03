/**
 * Version folders `<B>/versions/<R>/` and the files around them (spec §14.7 steps 6, 8, 9, 10; installers).
 *
 * - **Complete** (`checkPayload`): `bin/halugraph.js`, `dist/server/cli.mjs`, `dist/ui/index.html` and
 *   `templates/project/AGENTS.md` exist, `desktop/release.json` names the release, and
 *   `node <dir>/bin/halugraph.js --version` exits 0 within 10 s (`runVersionCheck`: `windowsHide`, its working folder
 *   **outside** the version folder — on Windows a process's working folder cannot be renamed or removed).
 * - **The stable files** (`planStableRefresh`, then `applyStableRefresh`): rendered and compared **before** the switch
 *   (a template without a value fails the update before `current` changes), written after it, and only where the
 *   bytes differ:
 *   - Windows: `halugraph.exe`, `halugraph.ico`, `bin\halugraph.cmd`, `bin\halugraph`, copied as they are. A file that
 *     exists is first **renamed aside** to `<name>.old-<n>` (`oldAsideName`): a running `halugraph.exe` can be renamed
 *     but not replaced, and cmd.exe re-reads `halugraph.cmd` by name.
 *   - POSIX: `<B>/halugraph` and `<B>/uninstall.sh`, rendered with `installTimeValues(<B>, <H>)` exactly as
 *     `install.sh` renders them (§14.9 Templates); on Linux also the `.desktop` entry
 *     (`<XDG data>/applications/halugraph.desktop`, only when it carries this `<B>`'s `Exec=… --desktop` line) and the
 *     hicolor icons that exist (`LINUX_ICONS`; `<XDG data>` = the folder `<B>` is in). Each is written to a temp file
 *     in its folder and renamed over the old one, never rewritten in place (an open descriptor keeps the old bytes).
 *     Never the macOS `.app` (§14.4). A `<B>` a Desktop Entry cannot hold (a control character, a `%`) gets no entry.
 * - **DisplayVersion** (`displayVersionCommand`): `%SystemRoot%\System32\reg.exe add <uninstallKey> /v DisplayVersion …`,
 *   HKCU only; the caller runs it best effort with `windowsHide`.
 * - **Clean-up** (`cleanupVersions`), conservative (AGENTS.md): `*.old-<n>` in `<B>` and `<B>/bin`; `.<R>.download` /
 *   `.<R>.partial` leftovers older than 1 h; version folders that are not kept (current, the one it replaced), not a
 *   live instance's (its `app` inside, both canonical), made by halugraph (`isVersionFolder`: `desktop/release.json`
 *   names the release, or `bin/halugraph.js` and `dist/server/cli.mjs` exist), not holding a `.hlg` anywhere below
 *   (`holdsProject`; a folder it cannot read counts as holding one) — and none at all while a live instance has no
 *   `app`. Nothing inside `versions/` when it is a link or junction (moved to another disk). Other entries of
 *   `versions/` are never touched. On Windows `EBUSY` / `EPERM` means "in use": skipped until the next update.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  RELEASE_NAME_RE,
  desktopEntryExec,
  desktopEntryString,
  parseReleaseJson,
  renderTemplate,
  shQuote,
} from '../../shared/desktop';
import { renameRetrying } from '../fsutil';
import { canonicalRoot, HLG_FILE, isInside } from '../paths';
import { RELEASE_JSON, VERSIONS_DIR } from './install';

/** What a complete payload holds (spec §14.7 step 8). */
export const PAYLOAD_REQUIRED: readonly string[] = ['bin/halugraph.js', 'dist/server/cli.mjs', 'dist/ui/index.html', 'templates/project/AGENTS.md'];
/** `node <dir>/bin/halugraph.js --version` must answer within this. */
export const VERSION_CHECK_TIMEOUT_MS = 10_000;
/** `.download` / `.partial` leftovers younger than this are kept (spec §14.7 step 10). */
export const LEFTOVER_AGE_MS = 60 * 60 * 1000;

/**
 * The Linux icons: the payload's `desktop/<payload>` → `<XDG data>/icons/hicolor/<hicolor>` (spec §14.4 Icons).
 * `scripts/package.mjs` stages these names and `install.sh` copies them (the payload names are this module's).
 */
export const LINUX_ICONS: readonly { payload: string; hicolor: string }[] = [
  { payload: 'halugraph.svg', hicolor: 'scalable/apps/halugraph.svg' },
  { payload: 'halugraph-48.png', hicolor: '48x48/apps/halugraph.png' },
  { payload: 'halugraph-128.png', hicolor: '128x128/apps/halugraph.png' },
  { payload: 'halugraph-256.png', hicolor: '256x256/apps/halugraph.png' },
];

/** The uninstall entry when `install.json` names none (spec §14.3). */
export const DEFAULT_UNINSTALL_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\halugraph';

// ---------------------------------------------------------------------------------------------------
// Completeness
// ---------------------------------------------------------------------------------------------------

export interface VersionCheckOptions {
  /** The working folder (never inside the version folder). */
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** Default `VERSION_CHECK_TIMEOUT_MS`. */
  timeoutMs?: number;
  signal?: AbortSignal;
  onChild?: (child: ChildProcess) => void;
}

/** `node <dir>/bin/halugraph.js --version` with this Node: null when it exits 0 in time, else the reason. */
export function runVersionCheck(dir: string, opts: VersionCheckOptions): Promise<string | null> {
  return new Promise((resolve) => {
    if (opts.signal?.aborted) return resolve('stopped');
    let stopReason: string | null = null;
    let settled = false;
    const child = spawn(process.execPath, [path.join(dir, 'bin', 'halugraph.js'), '--version'], {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      stdio: ['ignore', 'ignore', 'ignore'],
      windowsHide: true,
    });
    const finish = (r: string | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      resolve(r);
    };
    const stop = (why: string): void => {
      stopReason ??= why;
      child.kill('SIGKILL');
    };
    const timer = setTimeout(() => stop('bin/halugraph.js --version did not answer in time'), opts.timeoutMs ?? VERSION_CHECK_TIMEOUT_MS);
    const onAbort = (): void => stop('stopped');
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    child.on('error', (err) => finish(`bin/halugraph.js --version could not run (${(err as NodeJS.ErrnoException).code ?? err.message})`));
    child.on('close', (code, signal) => {
      if (stopReason !== null) return finish(stopReason);
      finish(code === 0 ? null : `bin/halugraph.js --version failed (${code === null ? `signal ${signal}` : `exit ${code}`})`);
    });
    opts.onChild?.(child);
  });
}

async function isFile(p: string): Promise<boolean> {
  return (await fsp.stat(p).catch(() => null))?.isFile() ?? false;
}

/** null when `dir` is a complete payload of `release` (spec §14.7 step 8), else the reason. */
export async function checkPayload(dir: string, release: string, opts: VersionCheckOptions & { runVersion?: (dir: string) => Promise<string | null> }): Promise<string | null> {
  for (const rel of PAYLOAD_REQUIRED) if (!(await isFile(path.join(dir, ...rel.split('/'))))) return `the package lacks ${rel}`;
  let rel: unknown;
  try {
    rel = JSON.parse((await fsp.readFile(path.join(dir, ...RELEASE_JSON.split('/')), 'utf8')).replace(/^\uFEFF/, ''));
  } catch {
    return `the package lacks a readable ${RELEASE_JSON}`;
  }
  if (parseReleaseJson(rel)?.release !== release) return `the package's ${RELEASE_JSON} does not name ${release}`;
  return (opts.runVersion ?? ((d) => runVersionCheck(d, opts)))(dir);
}

// ---------------------------------------------------------------------------------------------------
// The stable files
// ---------------------------------------------------------------------------------------------------

/** One stable file to write: its new bytes and (POSIX) mode. */
export interface PlannedFile {
  target: string;
  bytes: Buffer;
  /** POSIX mode to give it; null on Windows. */
  mode: number | null;
}

export type StablePlan = { ok: true; files: PlannedFile[] } | { ok: false; error: string };

interface StableSource {
  /** In the payload's `desktop/`. */
  source: string;
  target: string;
  render: boolean;
  /** A missing source fails the plan (else the file is skipped). */
  required: boolean;
  /** Only refreshed when the target exists. */
  onlyIfExists: boolean;
  /** Only refreshed when the existing target contains this line. */
  mustContainLine?: string;
}

/**
 * The install-time values (§14.9 Templates) for `<B>` and `<H>`: `installTimeValues` where `<B>` can be written into
 * a Desktop Entry; otherwise (a control character, a `%`) `EXEC` / `TRYEXEC` have no value and are left as they stand (as
 * `install.sh`'s `hlg_render` leaves them), and `entry` is false — `install.sh` then writes no entry either.
 */
function templateValues(base: string, home: string): { values: Record<string, string>; entry: boolean } {
  const launcher = `${base.replace(/\/+$/, '')}/halugraph`;
  try {
    return { values: { B: shQuote(base), H: shQuote(home), EXEC: desktopEntryExec(launcher), TRYEXEC: desktopEntryString(launcher) }, entry: true };
  } catch {
    return { values: { B: shQuote(base), H: shQuote(home) }, entry: false };
  }
}

function stableSources(platform: NodeJS.Platform, base: string, values: Record<string, string>, entry: boolean): StableSource[] {
  if (platform === 'win32') {
    return [
      { source: 'halugraph.exe', target: path.join(base, 'halugraph.exe') },
      { source: 'halugraph.ico', target: path.join(base, 'halugraph.ico') },
      { source: 'halugraph.cmd', target: path.join(base, 'bin', 'halugraph.cmd') },
      { source: 'halugraph', target: path.join(base, 'bin', 'halugraph') },
    ].map((s) => ({ ...s, render: false, required: true, onlyIfExists: false }));
  }
  const out: StableSource[] = [
    { source: 'halugraph', target: path.join(base, 'halugraph'), render: true, required: true, onlyIfExists: false },
    { source: 'uninstall.sh', target: path.join(base, 'uninstall.sh'), render: true, required: true, onlyIfExists: false },
  ];
  if (platform !== 'darwin' && path.basename(base) === 'halugraph' && entry) {
    const data = path.dirname(base);
    out.push({
      source: 'halugraph.desktop.in',
      target: path.join(data, 'applications', 'halugraph.desktop'),
      render: true,
      required: false,
      onlyIfExists: true,
      mustContainLine: `Exec=${values.EXEC} --desktop`,
    });
    for (const icon of LINUX_ICONS) {
      out.push({ source: icon.payload, target: path.join(data, 'icons', 'hicolor', ...icon.hicolor.split('/')), render: false, required: false, onlyIfExists: true });
    }
  }
  return out;
}

/**
 * The stable files of `appDir`'s `desktop/` whose bytes differ from what is in place, rendered for `<B>` = `base` and
 * `<H>` = `home` (POSIX). Reads only.
 */
export async function planStableRefresh(platform: NodeJS.Platform, base: string, appDir: string, home: string): Promise<StablePlan> {
  const { values, entry } = templateValues(base, home);
  const files: PlannedFile[] = [];
  for (const s of stableSources(platform, base, values, entry)) {
    const src = path.join(appDir, 'desktop', s.source);
    let raw: Buffer;
    let srcMode: number;
    try {
      [raw, srcMode] = await Promise.all([fsp.readFile(src), fsp.stat(src).then((st) => st.mode & 0o777)]);
    } catch {
      if (s.required) return { ok: false, error: `the package's desktop/ lacks ${s.source}` };
      continue;
    }
    const existing = await fsp.readFile(s.target).catch(() => null);
    const st = existing ? await fsp.stat(s.target).catch(() => null) : null;
    if (s.onlyIfExists && existing === null) continue;
    if (s.mustContainLine !== undefined && !(existing ?? Buffer.alloc(0)).toString('utf8').split(/\r?\n/).includes(s.mustContainLine)) continue;
    let bytes: Buffer;
    if (s.render) {
      try {
        bytes = Buffer.from(renderTemplate(raw.toString('utf8'), values, entry ? [] : ['EXEC', 'TRYEXEC']));
      } catch (err) {
        return { ok: false, error: `desktop/${s.source}: ${(err as Error).message}` };
      }
    } else bytes = raw;
    if (existing && existing.equals(bytes)) continue;
    files.push({ target: s.target, bytes, mode: platform === 'win32' ? null : st ? st.mode & 0o7777 : srcMode });
  }
  return { ok: true, files };
}

/** `<target>.old-<n>` with the first `n` ≥ 1 that `exists` says is free. */
export function oldAsideName(target: string, exists: (p: string) => boolean): string {
  for (let n = 1; ; n++) {
    const name = `${target}.old-${n}`;
    if (!exists(name)) return name;
  }
}

/** Write `bytes` to a temp file next to `target` (with `mode`), then rename it over `target`. */
async function writeViaRename(target: string, bytes: Buffer, mode: number | null, platform: NodeJS.Platform): Promise<void> {
  const tmp = path.join(path.dirname(target), `.${path.basename(target).slice(0, 40)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    await fsp.writeFile(tmp, bytes, mode === null ? undefined : { mode });
    if (mode !== null) await fsp.chmod(tmp, mode);
    await renameRetrying(tmp, target, { platform });
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

/**
 * Write the planned files (after `current` was switched): POSIX temp + rename; Windows rename-aside first. Returns the
 * failures (one line each; the update still counts — the launchers work with any release, and the next update tries
 * again because the bytes still differ).
 */
export async function applyStableRefresh(files: readonly PlannedFile[], platform: NodeJS.Platform): Promise<string[]> {
  const errors: string[] = [];
  for (const f of files) {
    try {
      await fsp.mkdir(path.dirname(f.target), { recursive: true });
      if (platform === 'win32' && fs.existsSync(f.target)) {
        const aside = oldAsideName(f.target, (p) => fs.existsSync(p));
        await renameRetrying(f.target, aside, { platform });
        try {
          await writeViaRename(f.target, f.bytes, null, platform);
        } catch (err) {
          await renameRetrying(aside, f.target, { platform }).catch(() => undefined);
          throw err;
        }
      } else await writeViaRename(f.target, f.bytes, f.mode, platform);
    } catch (err) {
      errors.push(`could not refresh ${f.target} (${(err as NodeJS.ErrnoException).code ?? (err as Error).message})`);
    }
  }
  return errors;
}

/** An environment variable by name, ignoring letter case (Windows environments do). */
function envGet(env: Readonly<Record<string, string | undefined>>, name: string): string | undefined {
  const key = Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase() && env[k] !== undefined && env[k] !== '');
  return key === undefined ? undefined : env[key];
}

/**
 * `reg.exe add <key> /v DisplayVersion /t REG_SZ /d <release> /f` (spec §14.7 step 9), `reg.exe` by absolute path.
 * `uninstallKey` is `install.json`'s (default `DEFAULT_UNINSTALL_KEY`); a key without a hive is under HKCU; any other
 * hive → null (never written).
 */
export function displayVersionCommand(env: Readonly<Record<string, string | undefined>>, uninstallKey: string | undefined, release: string): { file: string; args: string[] } | null {
  const raw = uninstallKey ?? DEFAULT_UNINSTALL_KEY;
  if (raw === '') return null;
  let key: string;
  if (/^(HKCU|HKEY_CURRENT_USER)\\/i.test(raw)) key = raw;
  else if (/^HK/i.test(raw)) return null;
  else key = `HKCU\\${raw.replace(/^\\+/, '')}`;
  const root = envGet(env, 'SystemRoot');
  const sys = root !== undefined && /^[A-Za-z]:[\\/]/.test(root) ? root.replace(/[\\/]+$/, '') : 'C:\\Windows';
  return { file: `${sys}\\System32\\reg.exe`, args: ['add', key, '/v', 'DisplayVersion', '/t', 'REG_SZ', '/d', release, '/f'] };
}

// ---------------------------------------------------------------------------------------------------
// Clean-up
// ---------------------------------------------------------------------------------------------------

/** Whether a `.hlg` exists anywhere below `dir` (links not followed). A folder that cannot be listed counts as yes. */
export async function holdsProject(dir: string): Promise<boolean> {
  const stack = [dir];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(cur, { withFileTypes: true });
    } catch {
      return true;
    }
    for (const e of entries) {
      if (e.name.toLowerCase() === HLG_FILE) return true;
      if (e.isDirectory()) stack.push(path.join(cur, e.name));
    }
  }
  return false;
}

/** Whether `p` is a symbolic link or (Windows) a junction — `lstat` reports both as links. A missing path is not. */
async function isLink(p: string): Promise<boolean> {
  return (await fsp.lstat(p).catch(() => null))?.isSymbolicLink() ?? false;
}

/** Why nothing in `<B>/versions` is removed when it is a link (moved to another disk and linked back). */
const LINKED_VERSIONS = 'it is a link: nothing in it is removed';

/**
 * A version folder halugraph made (spec §14.7 step 10): its `desktop/release.json` names `release`, or it holds
 * `bin/halugraph.js` and `dist/server/cli.mjs`. A name that only looks like a release is not enough (`photos`,
 * `backup-2024` match `RELEASE_NAME_RE`).
 */
export async function isVersionFolder(dir: string, release: string): Promise<boolean> {
  try {
    const rel = parseReleaseJson(JSON.parse((await fsp.readFile(path.join(dir, ...RELEASE_JSON.split('/')), 'utf8')).replace(/^\uFEFF/, '')));
    if (rel?.release === release) return true;
  } catch {
    // no readable release.json: the two files decide
  }
  return (await isFile(path.join(dir, 'bin', 'halugraph.js'))) && (await isFile(path.join(dir, 'dist', 'server', 'cli.mjs')));
}

/**
 * Why the version folder `dir` must stay (spec §14.7 step 10), or null when it may be removed: `<B>/versions` or the
 * folder itself is a link, a live instance without `app` (then every folder stays), a live instance's `app` inside it
 * (both canonical), it is not a folder halugraph made (`isVersionFolder`), or a `.hlg` below it.
 */
export async function keepReason(dir: string, live: readonly { app?: string }[], platform: NodeJS.Platform = process.platform): Promise<string | null> {
  if (await isLink(path.dirname(dir))) return `${path.dirname(dir)} is a link: nothing in it is removed`;
  if (await isLink(dir)) return 'it is a link';
  if (live.some((l) => typeof l.app !== 'string' || l.app === '')) return 'a running halugraph does not say where it runs from';
  const canon = canonicalRoot(dir, platform);
  if (live.some((l) => isInside(canonicalRoot(l.app!, platform), canon, platform))) return 'a running halugraph uses it';
  if (!(await isVersionFolder(dir, path.basename(dir)))) return 'it is not a halugraph version folder';
  if (await holdsProject(dir)) return 'it holds a halugraph project';
  return null;
}

export interface CleanupOptions {
  /** Release names never removed: current and the one current replaced. */
  keep: readonly string[];
  /** The live instances (spec §5.2 registry), with `app` when the server wrote one. */
  live: readonly { app?: string }[];
  /** Milliseconds since the epoch (injected clock), for the leftovers' age. */
  now: number;
  platform?: NodeJS.Platform;
  /** The removal (tests inject "in use"); default `fs.rm` recursive. */
  rm?: (p: string) => Promise<void>;
}

export interface CleanupReport {
  removed: string[];
  kept: { path: string; why: string }[];
}

const OLD_ASIDE_RE = /\.old-\d+$/;
/** `.<R>.download` / `.<R>.partial`, `<R>` a release name. */
function isLeftoverName(name: string): boolean {
  const m = /^\.(.+)\.(download|partial)$/.exec(name);
  return m !== null && RELEASE_NAME_RE.test(m[1]);
}

/** Spec §14.7 step 10. Never throws; what it could not remove is in `kept`, with why. */
export async function cleanupVersions(base: string, opts: CleanupOptions): Promise<CleanupReport> {
  const platform = opts.platform ?? process.platform;
  const rm = opts.rm ?? ((p: string) => fsp.rm(p, { recursive: true, force: true }));
  const report: CleanupReport = { removed: [], kept: [] };
  const remove = async (p: string): Promise<void> => {
    try {
      await rm(p);
      report.removed.push(p);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      const inUse = platform === 'win32' && (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES' || code === 'ENOTEMPTY');
      report.kept.push({ path: p, why: inUse ? 'in use' : `could not remove it (${code ?? 'error'})` });
    }
  };
  const list = async (dir: string): Promise<fs.Dirent[]> => fsp.readdir(dir, { withFileTypes: true }).catch(() => []);

  for (const dir of [base, path.join(base, 'bin')]) {
    for (const e of await list(dir)) if (e.isFile() && OLD_ASIDE_RE.test(e.name)) await remove(path.join(dir, e.name));
  }

  const versions = path.join(base, VERSIONS_DIR);
  if (await isLink(versions)) {
    report.kept.push({ path: versions, why: LINKED_VERSIONS });
    return report;
  }
  const entries = await list(versions);
  for (const e of entries) {
    const p = path.join(versions, e.name);
    if (isLeftoverName(e.name) && (e.isFile() || e.isDirectory())) {
      const st = await fsp.lstat(p).catch(() => null);
      if (st && opts.now - st.mtimeMs > LEFTOVER_AGE_MS) await remove(p);
      continue;
    }
    if (!e.isDirectory() || !RELEASE_NAME_RE.test(e.name)) continue;
    if (opts.keep.includes(e.name)) continue;
    const why = await keepReason(p, opts.live, platform);
    if (why !== null) report.kept.push({ path: p, why });
    else await remove(p);
  }
  return report;
}
