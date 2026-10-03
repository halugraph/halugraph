/**
 * What a folder chosen on the desktop becomes (spec §14.5 step 4; installers): `classifyFolder` applies the six rules
 * in order — the first that matches wins:
 *
 *   1. an install folder or inside one, or `$HALUGRAPH_HOME` or inside it → refused (`refusedOther`);
 *   2. the home folder or a file-system root → refused (`refusedHome`, `refusedOther`), even with `.hlg`; so is a
 *      folder that holds the home folder, `$HALUGRAPH_HOME` or the default install folder (`refusedOther`);
 *   3. a project, or a folder inside one → that project (`projectContaining`: the nearest `.hlg`, searching up to the
 *      home folder when inside it, else up to the root — never looking at either; and only through folders another
 *      user cannot write: `searchVerdict`, Windows only inside the home folder);
 *   4. Desktop / Documents / Downloads in the home folder, the matching XDG folders of `user-dirs.dirs` (Linux), the
 *      OneDrive roots and their Desktop / Documents (Windows) → refused (`refusedUserFolder`);
 *   5. missing, empty, only `isIgnorableEntry` names, or those and a `.git` without a commit → a new project;
 *   6. anything else → ask (`confirmText`, or `confirmTextRepo` inside a git repository).
 *
 * Besides: a file → `refusedNotFolder`; a folder that cannot be listed → `refusedUnreadable`. Paths are canonical
 * (`canonicalRoot`, spec §10) and compared by the platform's rules (Windows and macOS ignore letter case). Nothing here
 * writes; git is asked through an injectable `git` (default `gitFacts`).
 *
 * `projectContaining` is also the search of §5.1's no-path rule (`NO_PATH_INSIDE_PROJECT`, `STOP_NO_PATH`).
 */
import { execFile } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { DESKTOP_TEXT, fillText, installPaths, isIgnorableEntry, itemsText } from '../../shared/desktop';
import { PORTABLE_CONFIG, REDIRECTING_ENV } from '../git';
import { HLG_FILE, canonicalRoot, isInside, pathFor, stripWin32Prefix } from '../paths';
import { insideInstallFolder } from './install';

export type FolderRefusal = 'install-folder' | 'halugraph-home' | 'home' | 'root' | 'holds-home' | 'user-folder' | 'not-folder' | 'unreadable';

/** The verdict on a folder. `path` / `root` are canonical. */
export type FolderClass =
  | { kind: 'project'; root: string }
  | { kind: 'new'; path: string }
  /** `items`: the folder's own entries but ignorable ones; `repo`: the git repository's top folder; `text`: the filled question. */
  | { kind: 'ask'; path: string; items: number; repo?: string; text: string }
  | { kind: 'refused'; path: string; reason: FolderRefusal; message: string };

/** What git says about a folder: the repository's top folder and whether it has a commit. */
export interface GitFacts {
  top: string;
  hasCommits: boolean;
}

export interface ClassifyOptions {
  /** The user's home folder. */
  home: string;
  /** `$HALUGRAPH_HOME` (`<H>`); empty = not set, the default `<home>/.halugraph` (spec §5.1). */
  halugraphHome: string;
  platform?: NodeJS.Platform;
  /** `OneDrive`, `OneDriveConsumer`, `OneDriveCommercial` (Windows), `XDG_CONFIG_HOME` (Linux). Default `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Asks git about a folder that exists (default `gitFacts`); null: not in a repository, or no git. */
  git?: (dir: string) => Promise<GitFacts | null>;
}

/** `p` is a file-system root: `/`, `C:\`, `\\server\share\` (by `platform`'s rules). */
export function isFileSystemRoot(p: string, platform: NodeJS.Platform = process.platform): boolean {
  const pp = pathFor(platform);
  const r = pp.resolve(platform === 'win32' ? stripWin32Prefix(p) : p);
  return pp.parse(r).root === r;
}

/** `a` and `b` name the same folder by `platform`'s rules (Windows and macOS: ignoring letter case). Lexical. */
export function samePath(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform === 'win32') return isInside(a, b, platform) && isInside(b, a, platform);
  const [x, y] = [path.posix.resolve(a), path.posix.resolve(b)];
  return platform === 'darwin' ? x.toLowerCase() === y.toLowerCase() : x === y;
}

/**
 * `user-dirs.dirs` (Linux, `xdg-user-dirs`): `XDG_<NAME>_DIR="$HOME/…"` or `="/abs/…"` lines → `{XDG_<NAME>_DIR: path}`.
 * `$HOME` and `${HOME}` are the home folder; relative values, unquoted values and comments are ignored.
 */
export function parseUserDirs(text: string, home: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(XDG_[A-Z]+_DIR)\s*=\s*"([^"]*)"\s*$/.exec(line);
    if (!m) continue;
    const value = m[2];
    const h = /^(?:\$HOME|\$\{HOME\})(?=\/|$)/.exec(value);
    if (h) out[m[1]] = path.posix.join(home, value.slice(h[0].length) || '.');
    else if (value.startsWith('/')) out[m[1]] = value;
  }
  return out;
}

const USER_DIR_NAMES = ['Desktop', 'Documents', 'Downloads'] as const;
const XDG_KEYS = ['XDG_DESKTOP_DIR', 'XDG_DOCUMENTS_DIR', 'XDG_DOWNLOAD_DIR'] as const;
const ONEDRIVE_VARS = ['OneDrive', 'OneDriveConsumer', 'OneDriveCommercial'] as const;

/**
 * Rule 4's folders, as paths (pure): Desktop / Documents / Downloads in `home`; on Linux (every platform but win32 and
 * darwin) the matching folders of `userDirsText` (`user-dirs.dirs`, or null); on Windows each OneDrive variable's
 * folder and its Desktop / Documents. Duplicates (by `samePath`) are left out.
 */
export function userFolderCandidates(platform: NodeJS.Platform, home: string, env: Readonly<Record<string, string | undefined>>, userDirsText: string | null): string[] {
  const pp = pathFor(platform);
  const out: string[] = [];
  const add = (p: string) => {
    if (!out.some((q) => samePath(q, p, platform))) out.push(p);
  };
  for (const name of USER_DIR_NAMES) add(pp.join(home, name));
  if (platform === 'win32') {
    for (const v of ONEDRIVE_VARS) {
      const root = env[v];
      if (!root) continue;
      const trimmed = pp.normalize(root).replace(/[\\/]+$/, '');
      add(/^[A-Za-z]:$/.test(trimmed) ? `${trimmed}\\` : trimmed || root);
      add(pp.join(root, 'Desktop'));
      add(pp.join(root, 'Documents'));
    }
  } else if (platform !== 'darwin' && userDirsText !== null) {
    const dirs = parseUserDirs(userDirsText, home);
    for (const key of XDG_KEYS) if (dirs[key]) add(dirs[key]);
  }
  return out;
}

/** Rule 4's folders on this computer, canonical (Linux reads `${XDG_CONFIG_HOME:-~/.config}/user-dirs.dirs`). */
async function userFolders(home: string, platform: NodeJS.Platform, env: Readonly<Record<string, string | undefined>>): Promise<string[]> {
  let text: string | null = null;
  if (platform !== 'win32' && platform !== 'darwin') {
    const config = env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.startsWith('/') ? env.XDG_CONFIG_HOME : path.join(home, '.config');
    text = await fsp.readFile(path.join(config, 'user-dirs.dirs'), 'utf8').catch(() => null);
  }
  return userFolderCandidates(platform, home, env, text).map((p) => canonicalRoot(p, platform));
}

async function hasProjectFile(dir: string): Promise<boolean> {
  const st = await fsp.stat(path.join(dir, HLG_FILE)).catch(() => null);
  return st?.isFile() ?? false;
}

export interface ProjectSearchOptions {
  /** The user's home folder. */
  home: string;
  platform?: NodeJS.Platform;
  /**
   * Look at the home folder and a file-system root too (still never above them): `halugraph stop` without a path
   * (spec §5.1), which initializes and commits nothing. Starts never do (rule 2).
   */
  includeHomeAndRoot?: boolean;
  /** Whether a folder holds `.hlg` (default: a `.hlg` file there; tests fake a root). */
  hasProject?: (dir: string) => Promise<boolean>;
  /**
   * Whether the search may look at `dir` (`start`: the folder it starts in) — false ends it there, looking at nothing
   * above (default `searchableFolder`: `searchVerdict` on POSIX, the home-folder rule on Windows).
   */
  searchable?: (dir: string, start: boolean) => Promise<boolean>;
}

/**
 * POSIX: whether the project search may look at a folder (spec §14.5 rule 3), from its `stat` (null: it does not exist
 * — passed, it holds nothing) and the user's uid (undefined: not known, only the mode counts). The folder the search
 * starts in — the one chosen, or the current folder — is looked at unless it is a shared temp folder (writable by
 * everyone, with the sticky bit: `/tmp`, `/var/tmp`, `/Users/Shared`). A parent is looked at only when it is the
 * user's own and not writable by everyone (git's ownership rule): anyone else could plant a `.hlg` there, and the
 * project it names would run its agent configuration as this user. `stop` ends the search below that folder.
 */
export function searchVerdict(st: { uid: number; mode: number } | null, uid: number | undefined, start: boolean): 'look' | 'stop' {
  if (!st) return 'look';
  const everyone = (st.mode & 0o002) !== 0;
  if (start) return everyone && (st.mode & 0o1000) !== 0 ? 'stop' : 'look';
  if (everyone) return 'stop';
  if (uid !== undefined && st.uid !== uid) return 'stop';
  return 'look';
}

/**
 * The default of `ProjectSearchOptions.searchable`: on POSIX `searchVerdict` of the folder's `stat`; on Windows (no
 * owner in Node's `stat`) the folder chosen, and above it only folders inside the home folder (`C:\Users\Public` and a
 * drive's folders are writable by every user).
 */
function searchableFolder(platform: NodeJS.Platform, home: string): (dir: string, start: boolean) => Promise<boolean> {
  if (platform === 'win32') return async (dir, start) => start || isInside(dir, home, platform);
  if (process.platform === 'win32') return async () => true; // a POSIX rule asked on Windows (tests): no modes to read
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  return async (dir, start) => searchVerdict(await fsp.stat(dir).catch(() => null), uid, start) === 'look';
}

/**
 * The project `dir` is in: `dir` itself or the nearest parent holding a `.hlg` file — searching up to the home folder
 * when `dir` is inside it, else up to the file-system root, and never looking at the home folder or a root (unless
 * `includeHomeAndRoot`), nor at or above a folder `searchable` refuses. Null when there is none. (Spec §14.5 rule 3,
 * and §5.1's no-path rules.)
 */
export async function projectContaining(dir: string, opts: ProjectSearchOptions): Promise<string | null> {
  const platform = opts.platform ?? process.platform;
  const pp = pathFor(platform);
  const home = canonicalRoot(opts.home, platform);
  const has = opts.hasProject ?? hasProjectFile;
  const searchable = opts.searchable ?? searchableFolder(platform, home);
  for (let cur = canonicalRoot(dir, platform), start = true; ; start = false) {
    const last = samePath(cur, home, platform) || isFileSystemRoot(cur, platform);
    if (last && !opts.includeHomeAndRoot) return null;
    if (!(await searchable(cur, start))) return null;
    if (await has(cur)) return cur;
    const parent = pp.dirname(cur);
    if (last || parent === cur) return null;
    cur = parent;
  }
}

/**
 * Ask git about `dir` (which must exist): the repository's top folder (canonical) and whether HEAD has a commit; null
 * outside a repository or without git. `GIT_DIR` and the other redirecting variables of the environment are dropped,
 * no shell, `windowsHide`, `timeoutMs` per call.
 */
export async function gitFacts(dir: string, timeoutMs = 10_000): Promise<GitFacts | null> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of REDIRECTING_ENV) delete env[key];
  const run = (args: string[]) =>
    new Promise<{ code: number | null; stdout: string }>((resolve) => {
      const child = execFile('git', [...PORTABLE_CONFIG, ...args], { cwd: dir, env, encoding: 'utf8', timeout: timeoutMs, windowsHide: true }, (err, stdout) => {
        const code = err ? (typeof (err as NodeJS.ErrnoException).code === 'number' ? ((err as unknown as { code: number }).code) : null) : 0;
        resolve({ code, stdout: String(stdout) });
      });
      child.stdin?.end();
    });
  const top = await run(['rev-parse', '--show-toplevel']);
  const topPath = top.stdout.trim();
  if (top.code !== 0 || topPath === '') return null;
  const head = await run(['rev-parse', '--verify', '--quiet', 'HEAD']);
  return { top: canonicalRoot(topPath), hasCommits: head.code === 0 };
}

/** Spec §14.5 step 4: what `folder` becomes. Reads only. */
export async function classifyFolder(folder: string, opts: ClassifyOptions): Promise<FolderClass> {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const pp = pathFor(platform);
  const target = canonicalRoot(folder, platform);
  const home = canonicalRoot(opts.home, platform);
  const refuse = (reason: FolderRefusal, message: string): FolderClass => ({ kind: 'refused', path: target, reason, message });
  const other = () => fillText(DESKTOP_TEXT.refusedOther, { path: target });

  // 1. an install folder, or $HALUGRAPH_HOME
  if (await insideInstallFolder(target, platform)) return refuse('install-folder', other());
  const hh = opts.halugraphHome || pp.join(opts.home, '.halugraph');
  if (isInside(target, canonicalRoot(hh, platform), platform)) return refuse('halugraph-home', other());
  // 2. the home folder, a root — or a folder that holds the home folder, <H> or the default install folder
  if (samePath(target, home, platform)) return refuse('home', DESKTOP_TEXT.refusedHome);
  if (isFileSystemRoot(target, platform)) return refuse('root', other());
  const defaultBase = installPaths(platform, { ...env, HOME: opts.home, USERPROFILE: opts.home })?.base;
  for (const held of [home, canonicalRoot(hh, platform), ...(defaultBase ? [canonicalRoot(defaultBase, platform)] : [])]) {
    if (isInside(held, target, platform)) return refuse('holds-home', other());
  }
  // 3. a project, or inside one
  const root = await projectContaining(target, { home, platform });
  if (root) return { kind: 'project', root };
  // 4. the user's folders
  for (const uf of await userFolders(home, platform, env)) {
    if (samePath(target, uf, platform)) return refuse('user-folder', fillText(DESKTOP_TEXT.refusedUserFolder, { path: target }));
  }
  // 5. / 6. new, or ask
  let isDir: boolean;
  try {
    isDir = (await fsp.stat(target)).isDirectory();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { kind: 'new', path: target };
    if (code === 'ENOTDIR') return refuse('not-folder', fillText(DESKTOP_TEXT.refusedNotFolder, { path: target }));
    return refuse('unreadable', fillText(DESKTOP_TEXT.refusedUnreadable, { path: target }));
  }
  if (!isDir) return refuse('not-folder', fillText(DESKTOP_TEXT.refusedNotFolder, { path: target }));
  let entries: string[];
  try {
    entries = await fsp.readdir(target);
  } catch {
    return refuse('unreadable', fillText(DESKTOP_TEXT.refusedUnreadable, { path: target }));
  }
  const content = entries.filter((name) => !isIgnorableEntry(name, platform));
  if (content.length === 0) return { kind: 'new', path: target };
  const isGit = (name: string) => (platform === 'win32' || platform === 'darwin' ? name.toLowerCase() === '.git' : name === '.git');
  const facts = await (opts.git ?? gitFacts)(target);
  if (content.length === 1 && isGit(content[0]) && facts && samePath(facts.top, target, platform) && !facts.hasCommits) {
    return { kind: 'new', path: target };
  }
  const name = pp.basename(target);
  const items = itemsText(content.length);
  if (facts) {
    return { kind: 'ask', path: target, items: content.length, repo: facts.top, text: fillText(DESKTOP_TEXT.confirmTextRepo, { name, items, repo: facts.top }) };
  }
  return { kind: 'ask', path: target, items: content.length, text: fillText(DESKTOP_TEXT.confirmText, { name, items }) };
}
