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
 * POSIX names are exact, so there only the traversal / NUL rules apply (express.static's own rules
 * stay in force everywhere).
 */
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { WINDOWS_RESERVED_NAMES } from '../shared/names';

const realpathNative = promisify(fs.realpath.native);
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
 * May the static server answer `urlPath` (the request path below the served folder, still URL-encoded)
 * from `root` under that name? See the module header. Missing files pass (the static server 404s them).
 */
export async function isCanonicalRequest(root: string, urlPath: string, platform: NodeJS.Platform = process.platform): Promise<boolean> {
  let decoded: string;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return false;
  }
  if (decoded.includes('\0')) return false;
  const segments = decoded.split(/[\\/]+/).filter((s) => s !== '');
  if (segments.some((s) => s === '.' || s === '..')) return false;
  if (segments.some((s) => aliasSegmentProblem(s, platform) !== null)) return false;
  if (platform !== 'win32' || segments.length === 0) return true;
  let real: string;
  let realRoot: string;
  try {
    realRoot = await realpathNative(root);
    real = await realpathNative(path.join(root, ...segments));
  } catch {
    return true; // missing: nothing to alias
  }
  const rel = path.relative(realRoot, real).split(/[\\/]+/).filter((s) => s !== '');
  return rel.join('/').toLowerCase() === segments.join('/').toLowerCase();
}
