/**
 * Installed copies and the files in an install folder `<B>` (spec §14.7; installers).
 *
 * - **An install folder** holds `current` and an `install.json` with a string `"installer"` (`isInstallFolder`). The
 *   check is deliberately loose (any schema, unknown keys): it decides where a new project is refused and where an
 *   uninstaller may delete, so a folder that looks like one counts as one.
 * - **`<app>`** is the folder a halugraph runs from (`appDir`: the one holding `templates/project`), canonical; it is
 *   `InstanceInfo.app` (spec §5.2).
 * - **An installed copy** runs from `<B>/versions/<R>/` inside an install folder (`installedCopy`, canonical paths).
 *   Checkouts, wip builds and `npm link` are never updated.
 * - The files: `current` (`<R>` + LF, replaced atomically — on Windows the rename retries "in use" errors with
 *   `transientRetryDelay`), `install.json`, `<app>/desktop/release.json`, `update-state.json`. Their readers ignore
 *   unknown keys (`parseInstallJson` … in `src/shared/desktop.ts`), and their writers keep them, so a file written by a
 *   newer installer survives an older halugraph's `update --off`.
 * - `initRefusal`: spec §5.1's refusal to **initialize** a project inside an install folder or inside
 *   `$HALUGRAPH_HOME`, or in a folder that holds the home folder, `$HALUGRAPH_HOME` or the default install folder
 *   (every start path calls it before `initProject`; an existing project there still opens).
 * - `installInfo`: `ProjectInfo.install` for an installed copy.
 */
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DESKTOP_TEXT,
  RELEASE_NAME_RE,
  fillText,
  installPaths,
  parseInstallJson,
  parseReleaseJson,
  parseUpdateState,
  type InstallJson,
  type ReleaseJson,
  type UpdateState,
} from '../../shared/desktop';
import type { InstallInfo } from '../../shared/types';
import { atomicWrite, type RetryOptions } from '../fsutil';
import { canonicalRoot, findTemplatesDir, isInside, pathFor } from '../paths';

export const CURRENT_FILE = 'current';
export const INSTALL_JSON = 'install.json';
export const UPDATE_STATE_JSON = 'update-state.json';
export const UPDATE_LOCK = 'update.lock';
export const VERSIONS_DIR = 'versions';
/** Inside a payload (`<app>`). */
export const RELEASE_JSON = 'desktop/release.json';

/** An installed copy: the install folder, the release it runs and its app folder `<B>/versions/<R>`. */
export interface InstalledCopy {
  base: string;
  release: string;
  appDir: string;
}

/**
 * Parsed JSON of a file, or undefined when it is missing, unreadable, not a file or not JSON. The files are UTF-8
 * without a byte order mark (spec §14.7); one in front (an editor added it) is skipped.
 */
async function readJson(file: string): Promise<unknown> {
  try {
    return JSON.parse((await fsp.readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
  } catch {
    return undefined;
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** `dir` holds `current` (a file) and an `install.json` whose object has a string `installer`. */
export async function isInstallFolder(dir: string): Promise<boolean> {
  const st = await fsp.stat(path.join(dir, CURRENT_FILE)).catch(() => null);
  if (!st?.isFile()) return false;
  const json = await readJson(path.join(dir, INSTALL_JSON));
  return isObject(json) && typeof json.installer === 'string';
}

/** `p` and its parents, nearest first, by `platform`'s path rules. */
function ancestors(p: string, platform: NodeJS.Platform): string[] {
  const pp = pathFor(platform);
  const out: string[] = [];
  for (let cur = pp.resolve(p); ; ) {
    out.push(cur);
    const parent = pp.dirname(cur);
    if (parent === cur) return out;
    cur = parent;
  }
}

/**
 * The install folder `p` is in — `p` itself or the nearest parent that is one — or null. Walks up both the path as
 * given and its canonical form (symlinks resolved), so a link into an install folder counts. `p` need not exist.
 */
export async function insideInstallFolder(p: string, platform: NodeJS.Platform = process.platform): Promise<string | null> {
  const seen = new Set<string>();
  for (const start of [pathFor(platform).resolve(p), canonicalRoot(p, platform)]) {
    for (const dir of ancestors(start, platform)) {
      if (seen.has(dir)) continue;
      seen.add(dir);
      if (await isInstallFolder(dir)) return dir;
    }
  }
  return null;
}

/**
 * `<app>`: the folder this halugraph runs from — the one holding `templates/project` (and `bin/halugraph.js`,
 * `dist/`), found upward from `from` (default: this module's folder; the bundle runs from `<app>/dist/server`) —
 * canonical (`canonicalRoot`, spec §10). It is `InstanceInfo.app` (spec §5.2); `installedCopy`, `stop --all
 * --app-under` and the updater's clean-up compare this form. Throws when there is none (an incomplete installation).
 */
export function appDir(from: string = path.dirname(fileURLToPath(import.meta.url))): string {
  return canonicalRoot(path.dirname(path.dirname(findTemplatesDir(from))));
}

/**
 * The installed copy `appDir` belongs to (`<B>/versions/<R>`, `<B>` an install folder), or null. The answer's paths
 * are canonical (`canonicalRoot`), whatever spelling `appDir` had.
 */
export async function installedCopy(appDir: string, platform: NodeJS.Platform = process.platform): Promise<InstalledCopy | null> {
  const pp = pathFor(platform);
  const app = canonicalRoot(appDir, platform);
  const release = pp.basename(app);
  const versions = pp.dirname(app);
  const name = pp.basename(versions);
  const same = platform === 'win32' ? name.toLowerCase() === VERSIONS_DIR : name === VERSIONS_DIR;
  if (!RELEASE_NAME_RE.test(release) || !same) return null;
  const base = pp.dirname(versions);
  if (base === versions || !(await isInstallFolder(base))) return null;
  return { base, release, appDir: app };
}

/** `<B>/install.json`, shape-checked; null when missing or unusable. */
export async function readInstallJson(base: string): Promise<InstallJson | null> {
  return parseInstallJson(await readJson(path.join(base, INSTALL_JSON)));
}

/** Write `file` as JSON: `value`'s keys over the existing file's keys that `known` does not list (those are kept). */
async function writeKeepingUnknown(file: string, value: object, known: readonly string[], opts: RetryOptions): Promise<void> {
  const old = await readJson(file);
  const kept: Record<string, unknown> = {};
  if (isObject(old)) for (const [k, v] of Object.entries(old)) if (!known.includes(k)) kept[k] = v;
  await atomicWrite(file, `${JSON.stringify({ ...value, ...kept }, null, 2)}\n`, opts);
}

const INSTALL_KEYS = ['schema', 'source', 'autoUpdate', 'installer', 'home', 'desktopIcon', 'created', 'base', 'uninstallKey', 'pathKey', 'runOnceKey'] as const;
const STATE_KEYS = ['lastCheck', 'result', 'seq', 'failures', 'release', 'error'] as const;

/** Write `<B>/install.json` atomically, keeping keys of the existing file that this halugraph does not know. */
export async function writeInstallJson(base: string, value: InstallJson, opts: RetryOptions = {}): Promise<void> {
  await writeKeepingUnknown(path.join(base, INSTALL_JSON), value, INSTALL_KEYS, opts);
}

/** The release `<B>/current` names, or null (missing, or not a release name). */
export async function readCurrent(base: string): Promise<string | null> {
  try {
    const name = (await fsp.readFile(path.join(base, CURRENT_FILE), 'utf8')).replace(/\r?\n$/, '');
    return RELEASE_NAME_RE.test(name) ? name : null;
  } catch {
    return null;
  }
}

/** Point `<B>/current` at `release` (`<R>` + LF), atomically; `opts` injects the platform, fs calls and sleep (tests). */
export async function writeCurrent(base: string, release: string, opts: RetryOptions = {}): Promise<void> {
  if (!RELEASE_NAME_RE.test(release)) throw new Error(`not a release name: ${JSON.stringify(release)}`);
  await atomicWrite(path.join(base, CURRENT_FILE), `${release}\n`, opts);
}

/** `<app>/desktop/release.json`, shape-checked; null when missing or unusable. */
export async function readReleaseJson(appDir: string): Promise<ReleaseJson | null> {
  return parseReleaseJson(await readJson(path.join(appDir, ...RELEASE_JSON.split('/'))));
}

/** `<B>/update-state.json`, shape-checked; null when missing or unusable. */
export async function readUpdateState(base: string): Promise<UpdateState | null> {
  return parseUpdateState(await readJson(path.join(base, UPDATE_STATE_JSON)));
}

/** Write `<B>/update-state.json` atomically, keeping keys this halugraph does not know. */
export async function writeUpdateState(base: string, state: UpdateState, opts: RetryOptions = {}): Promise<void> {
  await writeKeepingUnknown(path.join(base, UPDATE_STATE_JSON), state, STATE_KEYS, opts);
}

/** `ProjectInfo.install` for the app folder a server runs from; null unless it is an installed copy. */
export async function installInfo(appDir: string, platform: NodeJS.Platform = process.platform): Promise<InstallInfo | null> {
  const copy = await installedCopy(appDir, platform);
  if (!copy) return null;
  const [rel, current, install, state] = await Promise.all([readReleaseJson(copy.appDir), readCurrent(copy.base), readInstallJson(copy.base), readUpdateState(copy.base)]);
  const release = rel?.release ?? copy.release;
  const info: InstallInfo = { release, current: current ?? release, autoUpdate: install?.autoUpdate ?? false };
  if (state) {
    info.lastCheck = state.lastCheck;
    info.lastResult = state.result;
    info.failures = state.failures;
    if (state.error !== undefined) info.lastError = state.error;
  }
  return info;
}

/**
 * Spec §5.1: the refusal text when a new project must not be **initialized** at `folder` — inside an install folder
 * (`insideInstallFolder`) or inside `halugraphHome` (`$HALUGRAPH_HOME`, compared as given and canonically; empty = not
 * set, `~/.halugraph`, as the registry reads it), or a folder that holds the home folder, `<H>` or the default install
 * folder (`installPaths` of `env`; the home folder itself included: its first commit would take all of them) — else
 * null. Reads only; the caller asks it before `initProject`, never for a folder that already is a project.
 */
export async function initRefusal(folder: string, halugraphHome: string, platform: NodeJS.Platform = process.platform, env: Readonly<Record<string, string | undefined>> = process.env): Promise<string | null> {
  const refused = fillText(DESKTOP_TEXT.refusedOther, { path: folder });
  if (await insideInstallFolder(folder, platform)) return refused;
  const pp = pathFor(platform);
  const ip = installPaths(platform, env);
  const userHome = ip?.userHome ?? os.homedir();
  const [f, h] = [pp.resolve(folder), pp.resolve(halugraphHome || pp.join(userHome, '.halugraph'))];
  const [cf, ch] = [canonicalRoot(f, platform), canonicalRoot(h, platform)];
  if (isInside(f, h, platform) || isInside(cf, ch, platform)) return refused;
  for (const held of [userHome, h, ...(ip ? [ip.base] : [])]) {
    const r = pp.resolve(held);
    if (isInside(r, f, platform) || isInside(canonicalRoot(r, platform), cf, platform)) return refused;
  }
  return null;
}
