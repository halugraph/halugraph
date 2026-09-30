/**
 * Test-only helper (never imported by the server or the CLI): Windows file-name aliases for security
 * tests of the static file servers (staticGuard.ts). NTFS gives most files a second, 8.3 "short" name
 * (`.gitignore` → `GITIGN~1`, `.git` → `GIT~1`) when 8.3 names are enabled on the volume — the default
 * for the system drive — and every file has streams (`name::$DATA`, `name:stream`).
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';

/**
 * The 8.3 short name of the LAST segment of an existing `file` (e.g. `GITIGN~1`), or null: not Windows,
 * the file is missing, or the volume has no 8.3 names (the short name is the long one).
 */
export function shortNameOf(file: string, platform: NodeJS.Platform = process.platform): string | null {
  if (platform !== 'win32') return null;
  // %~sI expands to the short path of an existing file (verbatim: cmd must see the quotes as written)
  const r = spawnSync('cmd.exe', ['/d', '/s', '/c', `"for %I in ("${file}") do @echo %~sI"`], { encoding: 'utf8', windowsVerbatimArguments: true });
  if (r.status !== 0 || typeof r.stdout !== 'string') return null;
  const out = r.stdout.trim();
  const short = path.win32.basename(out);
  return short && short.toLowerCase() !== path.win32.basename(file).toLowerCase() ? short : null;
}
