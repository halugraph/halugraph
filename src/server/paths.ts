/**
 * Project layout constants, locating the templates / UI build, and safe path resolution.
 *
 * Everything that turns a user-supplied name into a filesystem path goes through here, so
 * traversal (`../x`, `/abs`) is rejected in one place. Also home of `StoreError`, the typed error
 * the server's HTTP layer maps to a status code (`{ error, hint }` body).
 *
 * Windows (spec §10 "Filesystem"): containment checks (`isInside`, `safeJoin`) compare case-insensitively,
 * accept both separators and any drive-letter case, and see through the `\\?\` / `\\.\` prefixes
 * (`\\?\UNC\server\share` = `\\server\share`); they take a `platform` argument so both rule sets are
 * tested everywhere. `safeJoin` also refuses what Windows would silently reinterpret: `:` (an alternate
 * data stream), and segments ending in a dot or a space (Windows drops those, so `a.` is `a`).
 * Entity files are looked up with their exact spelling (`existingEntityFiles`), so `Main` never finds
 * `main.yml` on a case-insensitive disk. `nonPortableNameProblem` names what a new graph / node type
 * name would break on Windows (reserved device names like `con`, `aux`, `nul`, `com1`).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GRAPH_EXTENSIONS, NODE_EXTENSIONS, isValidEntityName } from '../shared/names';

// ---------------------------------------------------------------------------
// Layout (spec §2). All project-relative, posix separators.
// ---------------------------------------------------------------------------

export const HLG_FILE = '.hlg';
export const GRAPHS_DIR = 'graphs';
export const NODES_DIR = 'nodes';
export const AGENTS_DIR = 'agents';
export const COMPILES_DIR = 'agents/compiles';
export const BUILDS_DIR = 'agents/compiles/build';
/** Folder name under BUILDS_DIR holding a copy of the latest successful build. */
export const LATEST_BUILD = 'latest';
export const UTIL_DIR = 'util';
export const INSTANCE_FILE = 'util/instance.json';
export const SOCKET_FILE = 'util/halugraph.sock';

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/**
 * An expected, user-facing failure with an HTTP status (400 invalid input, 404 missing, 409 wrong
 * state, 500 environment problem) and an optional hint telling a human or agent how to fix it.
 */
export class StoreError extends Error {
  readonly status: number;
  readonly hint?: string;
  /** *(M7)* Machine-readable reason (`ApiError.code`, e.g. a `GitErrorCode`). */
  readonly code?: string;

  constructor(status: number, message: string, hint?: string, code?: string) {
    super(message);
    this.name = 'StoreError';
    this.status = status;
    if (hint !== undefined) this.hint = hint;
    if (code !== undefined) this.code = code;
  }
}

/** *(M7)* The hint of every 507 for a full disk (spec §5.3, §13.5). */
export const DISK_FULL_HINT = 'the disk is full — free some space (delete old compiles in the Compiles panel, unused attachments, or files and projects you no longer need), then try again.';

/**
 * *(M7)* A write failed because the disk (or the user's quota) is full: `ENOSPC` / `EDQUOT` as the error code, or
 * in the message / stderr of a failed git command ("No space left on device", "Disk quota exceeded").
 */
export function isDiskFullError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as { code?: unknown; stderr?: unknown; message?: unknown };
  if (e.code === 'ENOSPC' || e.code === 'EDQUOT') return true;
  const text = `${typeof e.stderr === 'string' ? e.stderr : ''}\n${typeof e.message === 'string' ? e.message : ''}`;
  return /no space left on device|disk quota exceeded|\bENOSPC\b|\bEDQUOT\b/i.test(text);
}

/** Type guard for StoreError (also works across duplicated module instances in bundles). */
export function isStoreError(value: unknown): value is StoreError {
  return value instanceof StoreError || (value instanceof Error && value.name === 'StoreError' && typeof (value as StoreError).status === 'number');
}

// ---------------------------------------------------------------------------
// Locating shipped folders
// ---------------------------------------------------------------------------

/** Directory of this module (src/server when run via tsx, dist/server when bundled). */
function moduleDir(): string {
  return path.dirname(fileURLToPath(import.meta.url));
}

function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/** Walk from `start` up to the filesystem root, returning the first `<dir>/<rel>` accepted by `test`. */
function searchUpward(start: string, rel: string, test: (candidate: string) => boolean): string | null {
  let dir = path.resolve(start);
  for (;;) {
    const candidate = path.join(dir, rel);
    if (test(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * Absolute path of the project template folder (`templates/project`), searched upward from `from`
 * (default: this module's directory). Works from `src/server` (tsx) and from a bundled
 * `<app>/dist/server/cli.mjs` next to `<app>/templates`. Throws when it cannot be found.
 */
export function findTemplatesDir(from: string = moduleDir()): string {
  const found = searchUpward(from, path.join('templates', 'project'), isDir);
  if (!found) {
    throw new Error(`halugraph: cannot find templates/project above ${from} — the installation is incomplete`);
  }
  return found;
}

/**
 * Directory of the built web UI: `override` (e.g. `--ui-dir`), else `$HALUGRAPH_UI_DIR`, else the first
 * `dist/ui` containing `index.html` found upward from `from` (default: this module's directory).
 * An override / env dir without `index.html` yields null (the server then serves a "UI not built" page).
 */
export function findUiDir(override?: string, from: string = moduleDir()): string | null {
  const explicit = override || process.env.HALUGRAPH_UI_DIR;
  if (explicit) {
    const dir = path.resolve(explicit);
    return isFile(path.join(dir, 'index.html')) ? dir : null;
  }
  const found = searchUpward(from, path.join('dist', 'ui', 'index.html'), isFile);
  return found ? path.dirname(found) : null;
}

// ---------------------------------------------------------------------------
// Safe paths
// ---------------------------------------------------------------------------

/** Posix project-relative path of `abs` ("" for the root itself). */
export function relPath(root: string, abs: string): string {
  return path.relative(path.resolve(root), path.resolve(abs)).split(path.sep).join('/');
}

/** The path module whose rules apply on `platform`. */
export function pathFor(platform: NodeJS.Platform = process.platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix;
}

/**
 * A Windows path without its `\\?\` (long path) or `\\.\` (device namespace) prefix when it names a
 * drive or UNC path: `\\?\C:\x` → `C:\x`, `\\?\UNC\srv\share\x` → `\\srv\share\x`. Other
 * device paths (`\\.\pipe\x`) and ordinary paths are returned unchanged. Either separator is accepted.
 */
export function stripWin32Prefix(p: string): string {
  const m = /^[\\/]{2}[?.][\\/]/.exec(p);
  if (!m) return p;
  const rest = p.slice(m[0].length);
  const unc = /^UNC[\\/]/i.exec(rest);
  if (unc) return `\\\\${rest.slice(unc[0].length)}`;
  return /^[A-Za-z]:([\\/]|$)/.test(rest) ? rest : p;
}

/**
 * True when `child` is `parent` or lies below it, by the rules of `platform` (default: this one): on
 * win32 case-insensitive (`C:\Proj` = `c:\proj`), both separators, `\\?\` prefixes seen through, UNC
 * paths compared as such; a different drive is never inside. Paths are resolved lexically (`a/../b`), not
 * through symlinks. A name that merely starts with dots (`..foo`) is inside.
 */
export function isInside(child: string, parent: string, platform: NodeJS.Platform = process.platform): boolean {
  const p = pathFor(platform);
  const norm = (x: string): string => (platform === 'win32' ? stripWin32Prefix(x) : x);
  // (path.win32.relative compares case-insensitively and returns an absolute path across drives / shares)
  const rel = p.relative(p.resolve(norm(parent)), p.resolve(norm(child)));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${p.sep}`) && !p.isAbsolute(rel));
}

/** `fs.realpathSync.native(p)` (Windows: the long name and on-disk case), or `p` resolved when it does not exist. */
export function realpathOr(p: string): string {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

/**
 * True when `a` and `b` are the same folder after resolving symlinks — by the platform's rules (Windows:
 * `C:\Proj` = `c:/proj`, the spelling git prints for a top level there).
 */
export function sameFolder(a: string, b: string): boolean {
  const [x, y] = [realpathOr(a), realpathOr(b)];
  return isInside(x, y) && isInside(y, x);
}

/** The two realpath flavours canonicalRoot consults (tests inject a fake disk). */
export interface Realpaths {
  /** `fs.realpathSync`: resolves links component by component, keeps the spelling (case, drive) as given. */
  js(p: string): string;
  /** `fs.realpathSync.native` (Windows: GetFinalPathNameByHandle — the on-disk case, but subst / mapped drives resolved away). */
  native(p: string): string;
}

const REALPATHS: Realpaths = { js: (p) => fs.realpathSync(p), native: (p) => fs.realpathSync.native(p) };

/**
 * Canonical absolute project root: symlinks resolved for the existing part of the path, so the same
 * folder always yields the same string (registry keys, instance.json `root`, socket hashes, the root the
 * UI shows and the lines it prints). A missing tail is appended as given.
 *
 * Windows (spec §10): the on-disk case of every existing folder and an upper-case drive letter
 * (`c:\users\me\my synth` → `C:\Users\Me\My Synth`, from `fs.realpathSync.native`); `\\?\` prefixes are
 * dropped. A subst drive or a mapped network drive keeps its letter (`Q:\My Synth`, not the folder / the
 * `\\server\share` path it resolves to — cmd.exe cannot `cd` to a UNC path, and the user knows the drive),
 * with the on-disk case below it. A file system without a native realpath falls back to the JS one.
 * POSIX (macOS too) is unchanged: `fs.realpathSync`.
 */
export function canonicalRoot(root: string, platform: NodeJS.Platform = process.platform, real: Realpaths = REALPATHS): string {
  const p = pathFor(platform);
  const win = platform === 'win32';
  const abs = win ? upperDrive(p.resolve(stripWin32Prefix(root))) : p.resolve(root);
  const resolve = win ? (x: string): string => win32Realpath(x, real) : (x: string): string => real.js(x);
  const missing: string[] = [];
  let existing = abs;
  for (;;) {
    try {
      return p.join(resolve(existing), ...missing.reverse());
    } catch {
      const parent = p.dirname(existing);
      if (parent === existing) return abs;
      missing.push(p.basename(existing));
      existing = parent;
    }
  }
}

/** `c:\x` → `C:\x` (Windows drive letters are shown upper-case; the native realpath does the same). */
function upperDrive(p: string): string {
  return /^[a-z]:/.test(p) ? p[0].toUpperCase() + p.slice(1) : p;
}

/** canonicalRoot's realpath on Windows (see there); throws when `x` does not exist. */
function win32Realpath(x: string, real: Realpaths): string {
  const w = path.win32;
  const attempt = (f: (p: string) => string): string | null => {
    try {
      return stripWin32Prefix(f(x));
    } catch {
      return null;
    }
  };
  const native = attempt(real.native);
  const js = attempt(real.js);
  if (native === null && js === null) throw new Error(`no such folder: ${x}`);
  if (native === null) return upperDrive(js!);
  if (js === null) return upperDrive(native);
  const rootOf = (q: string): string => w.parse(q).root;
  if (rootOf(js).toLowerCase() === rootOf(native).toLowerCase()) return upperDrive(native);
  // a subst / mapped drive: the drive as the user has it, the folder names as the disk has them
  const parts = (q: string): string[] => q.slice(rootOf(q).length).split(/[\\/]+/).filter(Boolean);
  const [typed, disk] = [parts(js), parts(native)];
  const tail = disk.slice(disk.length - typed.length);
  if (typed.length > disk.length || tail.some((seg, i) => seg.toLowerCase() !== typed[i].toLowerCase())) return upperDrive(js);
  return w.join(upperDrive(rootOf(js)), ...tail);
}

/**
 * Join a relative path onto `root`, rejecting anything that escapes it (`../x`, `a/../../b`), absolute
 * paths, NUL bytes, `:` (a Windows drive / alternate data stream: `C:x`, `x.yml:s`) and `\\` (project paths
 * are `/`-separated; a backslash would be a separator on Windows only: `..\\x`, `\\\\srv\\share`) with
 * StoreError 400 — on every platform. On win32 also segments ending in `.` or a space: Windows strips
 * those (`a.` is `a`), so they would reach another file than the one named.
 */
export function safeJoin(root: string, rel: string, platform: NodeJS.Platform = process.platform): string {
  const p = pathFor(platform);
  const base = p.resolve(root);
  const invalid = (): StoreError => new StoreError(400, `invalid path ${JSON.stringify(rel)}`, 'Use a path relative to the project folder.');
  if (typeof rel !== 'string' || /[\0:\\]/.test(rel) || path.posix.isAbsolute(rel)) throw invalid();
  if (platform === 'win32' && rel.split('/').some((seg) => seg !== '.' && seg !== '..' && /[. ]$/.test(seg))) throw invalid();
  const abs = p.resolve(base, rel);
  if (!isInside(abs, base, platform)) {
    throw new StoreError(400, `path ${JSON.stringify(rel)} is outside the project`, 'Paths must stay inside the project folder.');
  }
  return abs;
}

/**
 * True when every segment of `rel` (below `root`, `/`-separated) exists with exactly this spelling —
 * `readdir` decides, so on a case-insensitive disk (Windows, macOS) `graphs/Main.yml` does not count
 * as `graphs/main.yml`. `root` itself is not checked.
 */
export function existsWithExactCase(root: string, rel: string): boolean {
  let dir = root;
  for (const seg of rel.split('/').filter(Boolean)) {
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return false;
    }
    if (!names.includes(seg)) return false;
    dir = path.join(dir, seg);
  }
  return true;
}

/** Portability of names (moved to src/shared/names.ts so the UI refuses the same names). */
export { WINDOWS_RESERVED_NAMES, nonPortableNameProblem } from '../shared/names';

// ---------------------------------------------------------------------------
// Graph / node type files
// ---------------------------------------------------------------------------

export type EntityKind = 'graph' | 'node';

/** Where an entity lives: absolute + project-relative path, and whether that file exists. */
export interface EntityFile {
  abs: string;
  rel: string;
  exists: boolean;
}

/** Folder (project-relative) holding entities of `kind`. */
export function entityDir(kind: EntityKind): string {
  return kind === 'graph' ? GRAPHS_DIR : NODES_DIR;
}

/** File extensions of `kind` in preference order (the first is used for new files). */
export function entityExtensions(kind: EntityKind): readonly string[] {
  return kind === 'graph' ? GRAPH_EXTENSIONS : NODE_EXTENSIONS;
}

/** Throws StoreError 400 unless `name` is a valid graph / node type name (spec §3.2, names.ts). */
export function assertEntityName(kind: EntityKind, name: string): void {
  if (!isValidEntityName(name)) {
    const what = kind === 'graph' ? 'graph' : 'node type';
    throw new StoreError(
      400,
      `invalid ${what} name ${JSON.stringify(name)}`,
      'Names are folder paths like "main" or "synth/voice": letters, digits, "_", "." and "-" per segment, separated by "/" (no spaces, no "..").',
    );
  }
}

/**
 * Existing files for an entity (both extensions, preferred one first), spelled exactly like `name` (a
 * case variant on a case-insensitive disk is another entity, see existsWithExactCase). Validates the name.
 */
export function existingEntityFiles(root: string, kind: EntityKind, name: string): string[] {
  assertEntityName(kind, name);
  const rel = `${entityDir(kind)}/${name}`;
  const base = safeJoin(root, rel);
  return entityExtensions(kind)
    .map((ext) => [base + ext, rel + ext] as const)
    .filter(([abs, r]) => isFile(abs) && existsWithExactCase(path.resolve(root), r))
    .map(([abs]) => abs);
}

/**
 * Resolve an entity's file: the existing one (preferred extension first when both exist), else the
 * path a new file gets (graphs `.yml`, node types `.yaml`). Invalid names → StoreError 400.
 */
export function entityFile(root: string, kind: EntityKind, name: string): EntityFile {
  const existing = existingEntityFiles(root, kind, name);
  const abs = existing[0] ?? safeJoin(root, `${entityDir(kind)}/${name}${entityExtensions(kind)[0]}`);
  return { abs, rel: relPath(root, abs), exists: existing.length > 0 };
}

/** Absolute path of graph `name` (existing `.yml`/`.yaml`, else the new `.yml` path). */
export function graphFile(root: string, name: string): string {
  return entityFile(root, 'graph', name).abs;
}

/** Absolute path of node type `name` (existing `.yaml`/`.yml`, else the new `.yaml` path). */
export function nodeFile(root: string, name: string): string {
  return entityFile(root, 'node', name).abs;
}
