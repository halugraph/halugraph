/**
 * *(M7, zip; spec §13.11 Project archives, D19, C4)* Test oracle: an archive unpacked by the extractors users have —
 * Info-ZIP `unzip` on Linux (a missing `unzip` FAILS the test with a message, never skips), Windows `tar.exe`
 * (bsdtar) on Windows — and the unpacked tree described (`treeOf`) for byte-for-byte comparisons: kinds, permission
 * bits, sizes, SHA-256 of contents, link targets. Test-only (imported by `*.test.ts`).
 */
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';

export const UNZIP_MISSING = 'Info-ZIP unzip is missing: install it (apt install unzip). The zip tests use it as their unpacking oracle (spec §13.11) and never skip without it.';

/** Throws `UNZIP_MISSING` when `unzip` cannot run. */
export function requireUnzip(): void {
  const r = spawnSync('unzip', ['-v'], { encoding: 'utf8' });
  if (r.error || r.status !== 0 || !/Info-ZIP/.test(r.stdout)) throw new Error(UNZIP_MISSING);
}

function run(cmd: string, args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (c: Buffer) => (out += c.toString('utf8')));
    child.stderr.on('data', (c: Buffer) => (out += c.toString('utf8')));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, out }));
  });
}

/**
 * Unpacks `zip` into `dest` (made if missing): Info-ZIP `unzip` (UTF-8 locale, so bit-11 names stay UTF-8), or on
 * Windows `tar.exe -xf`. Rejects with the tool's output when it exits non-zero.
 */
export async function unpack(zip: string, dest: string, platform: NodeJS.Platform = process.platform): Promise<string> {
  await fsp.mkdir(dest, { recursive: true });
  if (platform === 'win32') {
    const r = await run('tar.exe', ['-xf', zip, '-C', dest], process.env);
    if (r.code !== 0) throw new Error(`tar.exe -xf failed (${r.code}): ${r.out}`);
    return r.out;
  }
  requireUnzip();
  const r = await run('unzip', ['-q', zip, '-d', dest], { ...process.env, LC_ALL: 'C.UTF-8', LANG: 'C.UTF-8' });
  if (r.code !== 0) throw new Error(`unzip failed (${r.code}): ${r.out}`);
  return r.out;
}

export interface TreeEntry {
  path: string;
  kind: 'file' | 'dir' | 'link' | 'other';
  /** Permission bits (`mode & 0o7777`). */
  mode: number;
  size: number;
  /** Files: SHA-256 hex of the content; links: the target. */
  content?: string;
}

/** Every path below `dir` (sorted by bytes, `/`-separated), described without following links. */
export async function treeOf(dir: string): Promise<TreeEntry[]> {
  const out: TreeEntry[] = [];
  async function walk(rel: string): Promise<void> {
    const names = await fsp.readdir(path.join(dir, rel));
    for (const name of names) {
      const r = rel ? `${rel}/${name}` : name;
      const abs = path.join(dir, r);
      const st = await fsp.lstat(abs);
      const mode = st.mode & 0o7777;
      if (st.isSymbolicLink()) out.push({ path: r, kind: 'link', mode, size: st.size, content: await fsp.readlink(abs) });
      else if (st.isDirectory()) {
        out.push({ path: r, kind: 'dir', mode, size: 0 });
        await walk(r);
      } else if (st.isFile()) {
        const h = crypto.createHash('sha256').update(await fsp.readFile(abs)).digest('hex');
        out.push({ path: r, kind: 'file', mode, size: st.size, content: h });
      } else out.push({ path: r, kind: 'other', mode, size: st.size });
    }
  }
  await walk('');
  return out.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
}
