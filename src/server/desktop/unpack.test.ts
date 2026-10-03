/**
 * Unpacking a payload archive with the system `tar` (spec §14.1 Unpacking, §14.7 step 8). The archives here are made
 * by the real GNU / BSD tar of this machine; the Windows command (`System32\tar.exe`, by absolute path) is a pure
 * rule tested on every OS, and unpacked for real by the Windows suite (`update.test.ts`, skipped elsewhere).
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { removeTree } from '../testSpawn';
import { UNPACK_MAX_BYTES, UNPACK_MAX_ENTRIES, tarArgs, tarCommand, unpackArchive, walkPayload } from './unpack';
import { pidAlive } from './lock';
import { makeArchive } from './updateTestKit';

let world: string;
beforeEach(async () => {
  world = await fsp.mkdtemp(path.join(os.tmpdir(), "hlg-unpack ✨ it's "));
});
afterEach(async () => {
  await removeTree(world);
});

/** The top-level entries of `dir` into `out` (the payload layout: no folder around the entries; `makeArchive`). */
function makeTar(dir: string, out: string): void {
  makeArchive(dir, out);
}

async function tree(dir: string, files: Record<string, string>, modes: Record<string, number> = {}): Promise<void> {
  for (const [rel, text] of Object.entries(files)) {
    const file = path.join(dir, ...rel.split('/'));
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(file, text);
    if (modes[rel] !== undefined) await fsp.chmod(file, modes[rel]);
  }
}

describe('tarCommand / tarArgs (pure, every platform)', () => {
  it('POSIX: tar from the PATH', () => {
    expect(tarCommand('linux', {})).toBe('tar');
    expect(tarCommand('darwin', { SystemRoot: 'C:\\Windows' })).toBe('tar');
  });
  it("Windows: %SystemRoot%\\System32\\tar.exe by absolute path (never Git's GNU tar on the PATH)", () => {
    expect(tarCommand('win32', { SystemRoot: 'C:\\Windows' })).toBe('C:\\Windows\\System32\\tar.exe');
    expect(tarCommand('win32', { SYSTEMROOT: 'D:\\WINNT\\' })).toBe('D:\\WINNT\\System32\\tar.exe');
    expect(tarCommand('win32', { systemroot: 'E:\\Win' })).toBe('E:\\Win\\System32\\tar.exe');
  });
  it('Windows: a missing or relative SystemRoot falls back to C:\\Windows', () => {
    expect(tarCommand('win32', {})).toBe('C:\\Windows\\System32\\tar.exe');
    expect(tarCommand('win32', { SystemRoot: 'Windows' })).toBe('C:\\Windows\\System32\\tar.exe');
    expect(tarCommand('win32', { SystemRoot: '' })).toBe('C:\\Windows\\System32\\tar.exe');
  });
  it('the archive is named relative to the target, which is the working folder (bsdtar then never sees a non-ASCII <B>)', () => {
    expect(tarArgs('../.0.1.0-abc.download')).toEqual(['-xzf', '../.0.1.0-abc.download']);
  });
});

describe('unpackArchive (the real system tar)', () => {
  it('unpacks the entries at the top level, keeping the executable bit', async () => {
    const src = path.join(world, 'src');
    await tree(src, { 'bin/halugraph.js': 'x', 'dist/ui/index.html': '<!doctype html>', 'package.json': '{}' }, { 'bin/halugraph.js': 0o755 });
    const archive = path.join(world, 'versions', '.R.download');
    await fsp.mkdir(path.dirname(archive), { recursive: true });
    makeTar(src, archive);
    const dest = path.join(world, 'versions', '.R.partial');
    expect(await unpackArchive(archive, dest)).toEqual({ ok: true });
    expect(await fsp.readFile(path.join(dest, 'dist', 'ui', 'index.html'), 'utf8')).toBe('<!doctype html>');
    if (process.platform !== 'win32') expect((await fsp.stat(path.join(dest, 'bin', 'halugraph.js'))).mode & 0o111).not.toBe(0);
  });

  it.skipIf(process.platform === 'win32')('<B> with a backslash, a dash and a space: GNU tar would read escapes in a -C argument, so none is passed (POSIX: such a name cannot exist on Windows)', async () => {
    const src = path.join(world, 'src');
    await tree(src, { 'bin/halugraph.js': 'x' });
    const base = path.join(world, 'we\\ird \\n -C', 'halugraph');
    const archive = path.join(base, 'versions', '.R.download');
    await fsp.mkdir(path.dirname(archive), { recursive: true });
    makeTar(src, archive);
    const dest = path.join(base, 'versions', '.R.partial');
    expect(await unpackArchive(archive, dest)).toEqual({ ok: true });
    expect(await fsp.readFile(path.join(dest, 'bin', 'halugraph.js'), 'utf8')).toBe('x');
  });

  it('replaces a leftover target folder', async () => {
    const src = path.join(world, 'src');
    await tree(src, { 'a.txt': 'new' });
    const archive = path.join(world, 'p.tar.gz');
    makeTar(src, archive);
    const dest = path.join(world, '.R.partial');
    await tree(dest, { 'old.txt': 'leftover' });
    expect(await unpackArchive(archive, dest)).toEqual({ ok: true });
    expect(fs.existsSync(path.join(dest, 'old.txt'))).toBe(false);
    expect(await fsp.readFile(path.join(dest, 'a.txt'), 'utf8')).toBe('new');
  });

  it.skipIf(process.platform === 'win32')('a symbolic link in the archive is refused and the folder removed (POSIX: making the link needs no privilege)', async () => {
    const src = path.join(world, 'src');
    await tree(src, { 'a.txt': 'a' });
    await fsp.symlink('/etc/passwd', path.join(src, 'link'));
    const archive = path.join(world, 'p.tar.gz');
    makeTar(src, archive);
    const dest = path.join(world, '.R.partial');
    const r = await unpackArchive(archive, dest);
    expect(r).toEqual({ ok: false, error: 'the package holds a link, a device or a pipe: link' });
    expect(fs.existsSync(dest)).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('a FIFO in the archive is refused (POSIX only: Windows has no mkfifo)', async () => {
    const src = path.join(world, 'src');
    await tree(src, { 'd/a.txt': 'a' });
    const r0 = spawnSync('mkfifo', [path.join(src, 'd', 'pipe')]);
    if (r0.status !== 0) throw new Error('mkfifo failed');
    const archive = path.join(world, 'p.tar.gz');
    makeTar(src, archive);
    const dest = path.join(world, '.R.partial');
    expect(await unpackArchive(archive, dest)).toEqual({ ok: false, error: 'the package holds a link, a device or a pipe: d/pipe' });
    expect(fs.existsSync(dest)).toBe(false);
  });

  it('more entries than the cap: refused, folder removed', async () => {
    const src = path.join(world, 'src');
    await tree(src, { 'a/1': '1', 'a/2': '2', 'b': 'b' }); // entries: a, a/1, a/2, b
    const archive = path.join(world, 'p.tar.gz');
    makeTar(src, archive);
    const dest = path.join(world, '.R.partial');
    expect(await unpackArchive(archive, dest, { limits: { maxEntries: 3 } })).toEqual({ ok: false, error: 'the package holds more than 3 entries' });
    expect(fs.existsSync(dest)).toBe(false);
    expect(await unpackArchive(archive, dest, { limits: { maxEntries: 4 } })).toEqual({ ok: true });
  });

  it('more bytes than the cap: refused, folder removed', async () => {
    const src = path.join(world, 'src');
    await tree(src, { a: 'x'.repeat(600), b: 'y'.repeat(500) });
    const archive = path.join(world, 'p.tar.gz');
    makeTar(src, archive);
    const dest = path.join(world, '.R.partial');
    expect(await unpackArchive(archive, dest, { limits: { maxBytes: 1099 } })).toEqual({ ok: false, error: 'the package unpacks to more than 1099 bytes' });
    expect(fs.existsSync(dest)).toBe(false);
    expect(await unpackArchive(archive, dest, { limits: { maxBytes: 1100 } })).toEqual({ ok: true });
  });

  it('the default caps are spec §14.1: 20 000 entries, 64 MiB', () => {
    expect(UNPACK_MAX_ENTRIES).toBe(20_000);
    expect(UNPACK_MAX_BYTES).toBe(64 * 1024 * 1024);
  });

  it('not an archive: tar fails, the reason names it, the folder is removed', async () => {
    const archive = path.join(world, 'p.tar.gz');
    await fsp.writeFile(archive, 'not a tar');
    const dest = path.join(world, '.R.partial');
    const r = await unpackArchive(archive, dest);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/^tar could not unpack the package/);
    expect(fs.existsSync(dest)).toBe(false);
  });

  it('a tar that hangs is killed at the injected limit, and the folder removed', async () => {
    const hang = path.join(world, 'hang.mjs');
    await fsp.writeFile(hang, 'setInterval(() => {}, 1000);\n');
    const dest = path.join(world, '.R.partial');
    let pid = 0;
    const r = await unpackArchive(path.join(world, 'p.tar.gz'), dest, {
      tar: { file: process.execPath, args: [hang] },
      timeoutMs: 300,
      onChild: (c) => (pid = c.pid ?? 0),
    });
    expect(r).toEqual({ ok: false, error: 'tar did not finish in time' });
    expect(pid).toBeGreaterThan(0);
    expect(pidAlive(pid)).toBe(false);
    expect(fs.existsSync(dest)).toBe(false);
  });

  it('an abort (the 10-minute limit) kills tar and removes the folder', async () => {
    const hang = path.join(world, 'hang.mjs');
    await fsp.writeFile(hang, 'setInterval(() => {}, 1000);\n');
    const dest = path.join(world, '.R.partial');
    const ac = new AbortController();
    let pid = 0;
    const p = unpackArchive(path.join(world, 'p.tar.gz'), dest, {
      tar: { file: process.execPath, args: [hang] },
      signal: ac.signal,
      onChild: (c) => {
        pid = c.pid ?? 0;
        c.once('spawn', () => ac.abort());
      },
    });
    const r = await p;
    expect(r).toEqual({ ok: false, error: 'stopped' });
    expect(pidAlive(pid)).toBe(false);
    expect(fs.existsSync(dest)).toBe(false);
  });
});

describe('walkPayload', () => {
  it('counts folders and files; a clean tree passes', async () => {
    const dir = path.join(world, 't');
    await tree(dir, { 'a/b/c.txt': 'abc', 'd.txt': 'd' });
    expect(await walkPayload(dir, { maxEntries: 4, maxBytes: 4 })).toBeNull();
    expect(await walkPayload(dir, { maxEntries: 3, maxBytes: 4 })).toBe('the package holds more than 3 entries');
    expect(await walkPayload(dir, { maxEntries: 4, maxBytes: 3 })).toBe('the package unpacks to more than 3 bytes');
  });
});
