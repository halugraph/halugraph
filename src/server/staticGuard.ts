/**
 * One name per served file (M4, spec §10 security) — the guard in front of every static file server
 * that hides files by NAME: the preview listener (build folders, `dotfiles: 'ignore'`) and the UI build
 * (http.ts). `/api/assets` needs none: it serves only names from its own directory listing.
 *
 * express.static decides "hidden" from the name in the URL. On Windows one file has several names:
 *
 *  - 8.3 short names: `.gitignore` is also `GITIGN~1`, `.git\config` is also `GIT~1\config` (enabled on
 *    the system drive by default) — the requested name has no leading dot, so it would be served;
 *  - streams: `index.html::$DATA` is index.html, `data.json:secret` a hidden alternate data stream;
 *  - trailing dots / spaces (`index.html.`), device names (`NUL`, `con.txt`), drive-relative `C:x`;
 *  - junctions / symlinks inside the folder lead elsewhere.
 *
 * So on Windows a request is served only when the file's real on-disk path (`realpath.native`: long
 * names, links resolved) relative to the served folder is exactly the requested path (case aside —
 * Windows ignores case). Segments Windows would reinterpret are refused on every platform the rules
 * are asked for (`aliasSegmentProblem`); traversal, NUL bytes and malformed escapes never pass.
 * POSIX names are exact (express.static's own rules stay in force everywhere).
 *
 * *(M7, spec §13.7)* On EVERY platform a file is served only when its real path (links resolved) is inside the
 * served folder's real path — a symlink checked out from a repository (git writes links anywhere) must not let a
 * build read `~/.claude/.credentials.json`. A folder request is answered with its `index.html`, so that file is
 * checked too. A missing file passes (nothing to read — the static server 404s it) unless the part of its path that
 * exists already leads out; any other realpath failure (a link loop, no access) is refused. `isLinkFreeFolder(root, dir)`: the served folder itself is reached from
 * the project root without a link (the preview listener checks its build folder with it).
 *
 * *(M7, round 5)* A backslash separates folders on Windows only: there a request segment is split at it, elsewhere a
 * decoded segment that holds one is refused (→ 404) — on POSIX `a\b` is one name, and a link of that name (a build
 * output, an archive) would be checked as the missing `a/b` and served by express.static as itself.
 *
 * *(M7, round 4)* The cost of one request is bounded by the real tree, not by the URL (previews are anonymous):
 * `requestSegments` refuses a path longer than `MAX_REQUEST_PATH` characters or with more than
 * `MAX_REQUEST_SEGMENTS` segments before any file system call (→ the caller's 404), and for a missing file the part
 * that exists is found by walking down from the served folder with `lstat`, stopping at the first missing component
 * — then one `realpath` of that part (two when it ends in a dangling link).
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import { WINDOWS_RESERVED_NAMES } from '../shared/names';
import { isInside } from './paths';

/** Longest request path (URL-encoded characters) and most segments the guard looks at; longer → refused. */
export const MAX_REQUEST_PATH = 4096;
export const MAX_REQUEST_SEGMENTS = 64;
/** `fs.promises.realpath` has the semantics of `fs.realpath.native` (long names, links resolved, every platform). */
const realpathNative = (p: string): Promise<string> => fsp.realpath(p);
const DEVICES = new Set([...WINDOWS_RESERVED_NAMES, 'conin$', 'conout$', 'clock$']);

/** Why Windows would read this URL path segment as ANOTHER file's name, or null (POSIX: always null). */
export function aliasSegmentProblem(segment: string, platform: NodeJS.Platform = process.platform): string | null {
  if (platform !== 'win32') return null;
  if (segment.includes(':')) return 'a stream or drive name (":")';
  if (/[. ]$/.test(segment)) return 'a trailing dot or space (Windows drops it)';
  const stem = segment.split('.')[0].trimEnd().toLowerCase();
  if (DEVICES.has(stem)) return 'a device name';
  return null;
}

/**
 * The decoded segments of a request path (below the served folder, still URL-encoded), or null when it is refused
 * before any file system call: too long or too many segments (`MAX_REQUEST_PATH`, `MAX_REQUEST_SEGMENTS`), a
 * malformed escape, a NUL byte, `.` / `..`, a Windows alias segment, *(round 5)* a backslash anywhere but on Windows
 * (where it separates segments, as `/` does). Pure and synchronous.
 */
export function requestSegments(urlPath: string, platform: NodeJS.Platform = process.platform): string[] | null {
  if (urlPath.length > MAX_REQUEST_PATH) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  if (decoded.includes('\0')) return null;
  // (round 5) POSIX: a backslash is part of a name, which the checks below would read as two (→ refused)
  if (platform !== 'win32' && decoded.includes('\\')) return null;
  const segments = decoded.split(platform === 'win32' ? /[\\/]+/ : /\/+/).filter((s) => s !== '');
  if (segments.length > MAX_REQUEST_SEGMENTS) return null;
  if (segments.some((s) => s === '.' || s === '..')) return null;
  if (segments.some((s) => aliasSegmentProblem(s, platform) !== null)) return null;
  return segments;
}

/**
 * May the static server answer `urlPath` (the request path below the served folder, still URL-encoded)
 * from `root` under that name? See the module header. Missing files pass (the static server 404s them).
 */
export async function isCanonicalRequest(root: string, urlPath: string, platform: NodeJS.Platform = process.platform): Promise<boolean> {
  const segments = requestSegments(urlPath, platform);
  if (!segments) return false;
  let realRoot: string;
  try {
    realRoot = await realpathNative(root);
  } catch {
    return true; // no folder: nothing to serve (the static server 404s)
  }
  let real: string;
  try {
    real = await realpathNative(path.join(root, ...segments));
  } catch (err) {
    if (!isMissing(err)) return false;
    // missing: nothing to alias, nothing to read — unless the part that exists already leads out
    return existingPartInside(root, segments, realRoot);
  }
  // (M7) every platform: links never lead out of the served folder
  if (!isInside(real, realRoot)) return false;
  if (platform === 'win32' && segments.length > 0) {
    const rel = path.relative(realRoot, real).split(/[\\/]+/).filter((s) => s !== '');
    if (rel.join('/').toLowerCase() !== segments.join('/').toLowerCase()) return false;
  }
  // a folder is answered with its index.html: that file must not lead out either
  const st = await fsp.stat(real).catch(() => null);
  if (st?.isDirectory()) {
    try {
      if (!isInside(await realpathNative(path.join(real, 'index.html')), realRoot)) return false;
    } catch (err) {
      if (!isMissing(err)) return false;
    }
  }
  return true;
}

/**
 * *(M7, round 4)* For a missing request path: the part of it that exists stays inside `realRoot`. Walks down from
 * `root` with `lstat` (the kernel follows the links on the way, as it would for the file) and stops at the first
 * missing component — as many calls as the real tree is deep, whatever the URL —, then resolves that part once
 * (when it ends in a dangling link, its folder instead: nothing can be read through it).
 */
async function existingPartInside(root: string, segments: readonly string[], realRoot: string): Promise<boolean> {
  let at = root;
  let n = 0;
  for (; n < segments.length; n++) {
    const next = path.join(at, segments[n]);
    try {
      await fsp.lstat(next);
    } catch (err) {
      if (!isMissing(err)) return false;
      break;
    }
    at = next;
  }
  try {
    return isInside(await realpathNative(at), realRoot);
  } catch (err) {
    if (!isMissing(err) || n === 0) return false;
  }
  // `at` is a dangling link: its folder was reached by the walk, so it resolves
  try {
    return isInside(await realpathNative(path.dirname(at)), realRoot);
  } catch {
    return false;
  }
}

function isMissing(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/**
 * *(M7)* `dir` (below `root`) is reached from `root` without a symlink or junction on the way: its real path is
 * `realpath(root)` + the same names (case aside on Windows and macOS). Missing → false.
 */
export async function isLinkFreeFolder(root: string, dir: string, platform: NodeJS.Platform = process.platform): Promise<boolean> {
  const rel = path.relative(root, dir);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return rel === '';
  let realRoot: string;
  let realDir: string;
  try {
    realRoot = await realpathNative(root);
    realDir = await realpathNative(dir);
  } catch {
    return false;
  }
  const expected = path.join(realRoot, rel);
  return platform === 'win32' || platform === 'darwin' ? expected.toLowerCase() === realDir.toLowerCase() : expected === realDir;
}
