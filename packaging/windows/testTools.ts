/**
 * Test-only helpers for packaging/windows: finding zig and makensis the way the build does (spec §14.9 Tools — never
 * downloaded), and building the C sources into a test's own temp folder. A missing tool makes a test skip with the
 * tool named in its title (plan D39); `npm run package` itself always needs them.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const WINDOWS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const PACKAGING_DIR = path.dirname(WINDOWS_DIR);
export const REPO = path.dirname(PACKAGING_DIR);

export interface Toolchain {
  zig: { version: string; tarball: string; url: string; sha256: string };
  makensis: { minimum: string };
}

export const TOOLCHAIN: Toolchain = JSON.parse(fs.readFileSync(path.join(PACKAGING_DIR, 'toolchain.json'), 'utf8'));

function onPath(name: string): string | null {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, process.platform === 'win32' ? `${name}.exe` : name);
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // not here
    }
  }
  return null;
}

/** zig at the pinned version: `HALUGRAPH_ZIG`, else `zig` on the PATH when `zig version` equals the pin. */
export function findZig(): { zig: string | null; version?: string; why: string } {
  const candidates = [process.env.HALUGRAPH_ZIG, onPath('zig')].filter((c): c is string => typeof c === 'string' && c !== '');
  for (const zig of candidates) {
    try {
      const version = execFileSync(zig, ['version'], { encoding: 'utf8', timeout: 60_000 }).trim();
      if (version === TOOLCHAIN.zig.version) return { zig, version, why: '' };
    } catch {
      // not usable
    }
  }
  return { zig: null, why: `zig ${TOOLCHAIN.zig.version} not found (HALUGRAPH_ZIG or the PATH)` };
}

function versionAtLeast(found: string, minimum: string): boolean {
  const a = found.replace(/^v/, '').split(/[.-]/).map((x) => Number.parseInt(x, 10));
  const b = minimum.split('.').map((x) => Number.parseInt(x, 10));
  for (let i = 0; i < b.length; i++) {
    const x = Number.isFinite(a[i]) ? a[i] : 0;
    if (x !== b[i]) return x > b[i];
  }
  return true;
}

/** makensis ≥ the minimum: `HALUGRAPH_MAKENSIS`, else `makensis` on the PATH (`NSISDIR` passed through). */
export function findMakensis(): { makensis: string | null; version?: string; why: string } {
  const candidates = [process.env.HALUGRAPH_MAKENSIS, onPath('makensis')].filter((c): c is string => typeof c === 'string' && c !== '');
  for (const makensis of candidates) {
    try {
      const version = execFileSync(makensis, ['-VERSION'], { encoding: 'utf8', timeout: 60_000 }).trim();
      if (versionAtLeast(version, TOOLCHAIN.makensis.minimum)) return { makensis, version, why: '' };
    } catch {
      // not usable
    }
  }
  return { makensis: null, why: `makensis ${TOOLCHAIN.makensis.minimum} or newer not found (HALUGRAPH_MAKENSIS or the PATH)` };
}

/**
 * Prepares a launcher build in `dir`: halugraph.ico (`ico`), and copies of launcher.rc and launcher.manifest next to it.
 * The .rc must sit beside the icon: zig 0.17.0's cache ignores an icon its resource compiler found in the working
 * folder, so a build there may get the icon of an earlier build [M]; beside the .rc the icon is tracked. Returns the
 * .rc copy's path.
 */
export function prepareLauncherBuild(dir: string, ico: Buffer): string {
  fs.writeFileSync(path.join(dir, 'halugraph.ico'), ico);
  for (const f of ['launcher.rc', 'launcher.manifest']) fs.copyFileSync(path.join(WINDOWS_DIR, f), path.join(dir, f));
  return path.join(dir, 'launcher.rc');
}

/** The spec §14.9 step 5 command (with the .rc copy of prepareLauncherBuild), writing `out`. */
export function launcherBuildArgs(rc: string, out: string): string[] {
  return [
    'cc', '-target', 'x86_64-windows-gnu', '-Os', '-s', '-municode', '-Wl,--subsystem,windows',
    path.join(WINDOWS_DIR, 'launcher.c'), rc,
    '-lole32', '-lshell32', '-lcomctl32', '-luuid', '-lversion', '-o', out,
  ];
}

/** Runs zig, throwing with its output on a failure. */
export function runZig(zig: string, args: readonly string[], cwd: string): void {
  const r = spawnSync(zig, args, { cwd, encoding: 'utf8', timeout: 600_000 });
  if (r.status !== 0) throw new Error(`zig ${args.join(' ')} failed (${r.status ?? r.signal}):\n${r.stdout}\n${r.stderr}`);
}

/** A tiny valid .ico (16×16, 32 bpp) for builds whose real icon comes from WP1's generated data. */
export function tinyIco(): Buffer {
  const w = 16;
  const header = Buffer.alloc(40);
  header.writeUInt32LE(40, 0);
  header.writeInt32LE(w, 4);
  header.writeInt32LE(w * 2, 8);
  header.writeUInt16LE(1, 12);
  header.writeUInt16LE(32, 14);
  const pixels = Buffer.alloc(w * w * 4, 0);
  for (let i = 0; i < w * w; i++) pixels.writeUInt32LE(0xff2266ee, i * 4);
  const mask = Buffer.alloc(4 * w, 0);
  const image = Buffer.concat([header, pixels, mask]);
  const dir = Buffer.alloc(6 + 16);
  dir.writeUInt16LE(0, 0);
  dir.writeUInt16LE(1, 2);
  dir.writeUInt16LE(1, 4);
  dir.writeUInt8(w, 6);
  dir.writeUInt8(w, 7);
  dir.writeUInt16LE(1, 10);
  dir.writeUInt16LE(32, 12);
  dir.writeUInt32LE(image.length, 14);
  dir.writeUInt32LE(22, 18);
  return Buffer.concat([dir, image]);
}
