/**
 * Materialize a project template folder into a target folder (spec §2):
 *  - a path segment starting with "_" becomes a leading dot (`_hlg` → `.hlg`, `_claude/` → `.claude/`);
 *  - text files (`.md .yml .yaml .json`, `_hlg`, `_gitignore`) get `{{KEY}}` placeholder substitution;
 *  - `tools/cmd/*` is copied verbatim and made executable (755); other files keep their mode bits (POSIX —
 *    Windows has no permission bits, chmod is skipped there; init commits the launchers as 100755 anyway);
 *  - existing target files are never overwritten (reported as skipped) — also when a target file blocks
 *    a template folder: that folder's files are then skipped;
 *  - dev noise in the template (`.DS_Store`, `Thumbs.db`, `node_modules/`, `__pycache__/`, `.git/`) is ignored.
 */
import type { Dirent } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { ensureDir } from './fsutil';

export interface MaterializeResult {
  /** Target-relative posix paths of files written, sorted. */
  created: string[];
  /** Target-relative posix paths that already existed and were left alone, sorted. */
  skipped: string[];
}

const TEXT_EXTENSIONS = ['.md', '.yml', '.yaml', '.json'];
const TEXT_BASENAMES = ['_hlg', '_gitignore'];
const IGNORED_NAMES = new Set(['.DS_Store', 'Thumbs.db', 'node_modules', '__pycache__', '.git']);
/** Template folder whose files are made executable (the launchers, spec §6.1). */
export const EXECUTABLE_DIR = 'tools/cmd/';

/** Target path for a template-relative posix path: segments starting with "_" get a leading "." instead. */
export function targetRelPath(templateRel: string): string {
  return templateRel
    .split('/')
    .map((segment) => (segment.length > 1 && segment.startsWith('_') ? `.${segment.slice(1)}` : segment))
    .join('/');
}

/** True when a template file (template-relative posix path) gets placeholder substitution. */
export function isTextTemplate(templateRel: string): boolean {
  const base = templateRel.slice(templateRel.lastIndexOf('/') + 1);
  if (templateRel.startsWith(EXECUTABLE_DIR)) return false;
  if (TEXT_BASENAMES.includes(base)) return true;
  const lower = base.toLowerCase();
  return TEXT_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

/** Replace `{{KEY}}` for every key of `vars` (values inserted literally; other `{{…}}` untouched). */
export function substitute(text: string, vars: Record<string, string>): string {
  return text.replace(/\{\{([A-Za-z0-9_]+)\}\}/g, (match, key: string) => (Object.prototype.hasOwnProperty.call(vars, key) ? vars[key] : match));
}

async function listTemplate(dir: string, rel = ''): Promise<{ files: string[]; dirs: string[] }> {
  const files: string[] = [];
  const dirs: string[] = [];
  const entries: Dirent[] = await fsp.readdir(rel ? path.join(dir, rel) : dir, { withFileTypes: true });
  for (const entry of entries) {
    if (IGNORED_NAMES.has(entry.name)) continue;
    const childRel = rel ? `${rel}/${entry.name}` : entry.name;
    let isDirectory = entry.isDirectory();
    let isFile = entry.isFile();
    if (entry.isSymbolicLink()) {
      try {
        const st = await fsp.stat(path.join(dir, childRel));
        isFile = st.isFile();
        isDirectory = false; // never follow directory symlinks
      } catch {
        continue;
      }
    }
    if (isDirectory) {
      dirs.push(childRel);
      const sub = await listTemplate(dir, childRel);
      files.push(...sub.files);
      dirs.push(...sub.dirs);
    } else if (isFile) {
      files.push(childRel);
    }
  }
  return { files, dirs };
}

/**
 * Copy `templateDir` into `targetDir` (created if needed) following the rules in the module header.
 * `vars` maps placeholder keys (without braces) to values, e.g. `{ PROJECT_NAME: 'synth' }`.
 * Race-safe: a file is only ever created exclusively, so concurrent runs never overwrite each other.
 */
export async function materializeTemplate(templateDir: string, targetDir: string, vars: Record<string, string>): Promise<MaterializeResult> {
  const st = await fsp.stat(templateDir);
  if (!st.isDirectory()) throw new Error(`template ${templateDir} is not a directory`);
  const { files, dirs } = await listTemplate(templateDir);
  await ensureDir(targetDir);
  for (const d of dirs) {
    try {
      await ensureDir(path.join(targetDir, ...targetRelPath(d).split('/')));
    } catch (err) {
      // a file is in the way: the files below this folder are reported as skipped
      if (!isBlockedPath(err)) throw err;
    }
  }

  const created: string[] = [];
  const skipped: string[] = [];
  await Promise.all(
    files.map(async (rel) => {
      const src = path.join(templateDir, ...rel.split('/'));
      const outRel = targetRelPath(rel);
      const dst = path.join(targetDir, ...outRel.split('/'));
      const srcStat = await fsp.stat(src);
      const raw = await fsp.readFile(src);
      const content = isTextTemplate(rel) ? substitute(raw.toString('utf8'), vars) : raw;
      const mode = rel.startsWith(EXECUTABLE_DIR) ? 0o755 : srcStat.mode & 0o777;
      try {
        await fsp.writeFile(dst, content, { flag: 'wx', mode });
      } catch (err) {
        // already exists (as a file or a folder), or a file blocks one of its folders (Windows reports that
        // as ENOENT: then a file must be on the way)
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'EISDIR' || isBlockedPath(err) || (code === 'ENOENT' && (await fileOnTheWay(targetDir, outRel)))) {
          skipped.push(outRel);
          return;
        }
        throw err;
      }
      // writeFile's mode is filtered by the umask (Windows: no permission bits, nothing to do)
      if (process.platform !== 'win32') await fsp.chmod(dst, mode);
      created.push(outRel);
    }),
  );
  return { created: created.sort(compare), skipped: skipped.sort(compare) };
}

/** True when a folder position of `rel` (posix, below `root`) is taken by something that is not a folder. */
async function fileOnTheWay(root: string, rel: string): Promise<boolean> {
  const segs = rel.split('/').slice(0, -1);
  for (let i = 1; i <= segs.length; i++) {
    const st = await fsp.stat(path.join(root, ...segs.slice(0, i))).catch(() => null);
    if (st && !st.isDirectory()) return true;
  }
  return false;
}

/** mkdir / create failed because a file occupies a folder position on the path. */
function isBlockedPath(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'EEXIST' || code === 'ENOTDIR';
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
