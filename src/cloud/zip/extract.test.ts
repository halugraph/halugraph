import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { removeTree } from '../../server/testSpawn';
import { ExtractFullError, defaultExtractIo, extractEntries, extractEntriesWith, type ExtractIo } from './extract';
import { S_IF } from './format';
import { openZip } from './read';
import { FIXTURE_HLG, HOST_DOS, buildZip, project, zipFixture } from './testZips';
import { ZipRefusal, type OpenedZip, type ZipWriteEntry } from './types';
import { treeOf } from './unpackOracle';
import { createZipWriter } from './write';

const skip = process.platform === 'win32';
const T = new Date('2026-10-03T06:00:00Z');

let dir: string;
let dest: string;
beforeEach(async () => {
  dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg zip extract ü-')));
  dest = path.join(dir, 'staging');
  await fsp.mkdir(dest);
});
afterEach(async () => {
  await removeTree(dir);
});

let k = 0;
async function writerZip(entries: ZipWriteEntry[]): Promise<OpenedZip> {
  const w = createZipWriter();
  const parts: Buffer[] = [];
  w.output.on('data', (c: Buffer) => parts.push(c));
  for (const e of entries) await w.add(e);
  await w.finish();
  const file = path.join(dir, `w${k++}.zip`);
  await fsp.writeFile(file, Buffer.concat(parts));
  return openZip(file);
}

async function rawZip(bytes: Buffer): Promise<OpenedZip> {
  const file = path.join(dir, `r${k++}.zip`);
  await fsp.writeFile(file, bytes);
  return openZip(file);
}

const SAMPLE: ZipWriteEntry[] = [
  { name: 'p/', kind: 'dir', mtime: T },
  { name: 'p/.hlg', kind: 'file', mtime: T, data: Buffer.from(FIXTURE_HLG) },
  { name: 'p/a/b/c.txt', kind: 'file', mtime: T, data: Buffer.from('deep') },
  { name: 'p/tools/cmd/run', kind: 'file', executable: true, mtime: T, data: Buffer.from('#!/bin/sh\n') },
  { name: 'p/empty/', kind: 'dir', mtime: T },
  { name: 'p/link', kind: 'link', mtime: T, data: Buffer.from('a/b/c.txt') },
  { name: 'p/z.txt', kind: 'file', mtime: T, data: Buffer.alloc(100_000, 0x7a) },
];

/** Every path under `root` (parent of the staging folder), for "nothing outside dest". */
async function outside(): Promise<string[]> {
  return (await treeOf(dir)).map((t) => t.path).filter((p) => p !== 'staging' && !p.startsWith('staging/') && !p.endsWith('.zip'));
}

describe.skipIf(skip)('extractEntries (spec §13.15 Writing the working tree) — cloud mode is Linux-only (spec §13)', () => {
  it('writes folders, then files, then links, with the root prefix stripped', async () => {
    const z = await writerZip(SAMPLE);
    const ops: string[] = [];
    const io: ExtractIo = {
      mkdir: async (p, m) => {
        ops.push(`mkdir ${path.relative(dest, p)}`);
        return defaultExtractIo.mkdir(p, m);
      },
      chmodDir: (p, m) => defaultExtractIo.chmodDir(p, m),
      open: async (p, f, m) => {
        ops.push(`file ${path.relative(dest, p)}`);
        return defaultExtractIo.open(p, f, m);
      },
      symlink: async (t, p) => {
        ops.push(`link ${path.relative(dest, p)}`);
        return defaultExtractIo.symlink(t, p);
      },
    };
    const r = await extractEntriesWith(z, z.entries, dest, { stripPrefix: 'p/', maxBytes: 1 << 30 }, io);
    await z.close();
    expect(ops).toEqual(['mkdir a', 'mkdir empty', 'mkdir tools', 'mkdir a/b', 'mkdir tools/cmd', 'file .hlg', 'file a/b/c.txt', 'file tools/cmd/run', 'file z.txt', 'link link']);
    expect(r).toEqual({ files: 5, bytes: FIXTURE_HLG.length + 4 + 10 + 100_000 + 9 });
    const tree = await treeOf(dest);
    expect(tree.find((t) => t.path === 'link')).toMatchObject({ kind: 'link', content: 'a/b/c.txt' });
    expect(await fsp.readFile(path.join(dest, 'link'), 'utf8')).toBe('deep');
    expect(await outside()).toEqual([]);
  });

  it('modes are 0644 / 0755 and folders 0755 whatever the umask', async () => {
    const z = await writerZip(SAMPLE);
    const old = process.umask(0o077);
    try {
      await extractEntries(z, z.entries, dest, { stripPrefix: 'p/', maxBytes: 1 << 30 });
    } finally {
      process.umask(old);
      await z.close();
    }
    const tree = await treeOf(dest);
    const mode = (p: string) => tree.find((t) => t.path === p)!.mode;
    expect(mode('.hlg')).toBe(0o644);
    expect(mode('tools/cmd/run')).toBe(0o755);
    expect(mode('a')).toBe(0o755);
    expect(mode('a/b')).toBe(0o755);
    expect(mode('empty')).toBe(0o755);
  });

  it('setuid and world-writable modes are never kept (0755 / 0644)', async () => {
    const z = await rawZip(zipFixture('mode-setuid').build());
    await extractEntries(z, z.entries, dest, { stripPrefix: '', maxBytes: 1 << 30 });
    await z.close();
    expect((await fsp.stat(path.join(dest, 'suid'))).mode & 0o7777).toBe(0o755);
    expect((await fsp.stat(path.join(dest, 'ww'))).mode & 0o7777).toBe(0o644);
  });

  it('asks executableFor only for entries without a Unix mode', async () => {
    const asked: string[] = [];
    const executableFor = (_e: unknown, rel: string) => {
      asked.push(rel);
      return rel.startsWith('tools/cmd/');
    };
    const unix = await writerZip(SAMPLE);
    await extractEntries(unix, unix.entries, dest, { stripPrefix: 'p/', maxBytes: 1 << 30, executableFor });
    await unix.close();
    expect(asked).toEqual([]);
    const dos = await rawZip(zipFixture('powershell-shape').build());
    const dest2 = path.join(dir, 'staging2');
    await fsp.mkdir(dest2);
    await extractEntries(dos, dos.entries, dest2, { stripPrefix: '', maxBytes: 1 << 30, executableFor });
    await dos.close();
    expect(asked.sort()).toEqual(['.hlg', 'dir/file.txt', 'tools/cmd/run']);
    expect((await fsp.stat(path.join(dest2, 'tools/cmd/run'))).mode & 0o777).toBe(0o755);
    expect((await fsp.stat(path.join(dest2, 'dir/file.txt'))).mode & 0o777).toBe(0o644);
    expect((await fsp.stat(path.join(dest2, 'dir/sub'))).isDirectory()).toBe(true);
  });

  it('never overwrites: a file already in dest is refused (O_EXCL) and keeps its content', async () => {
    await fsp.writeFile(path.join(dest, 'z.txt'), 'original');
    const z = await writerZip(SAMPLE);
    await expect(extractEntries(z, z.entries, dest, { stripPrefix: 'p/', maxBytes: 1 << 30 })).rejects.toMatchObject({ code: 'EEXIST' });
    await z.close();
    expect(await fsp.readFile(path.join(dest, 'z.txt'), 'utf8')).toBe('original');
    expect(await outside()).toEqual([]);
  });

  it('never writes through a link: dest/a → outside with an entry a/b fails, nothing lands outside', async () => {
    const out = path.join(dir, 'outside');
    await fsp.mkdir(out);
    await fsp.symlink(out, path.join(dest, 'a'));
    const z = await writerZip(SAMPLE);
    await expect(extractEntries(z, z.entries, dest, { stripPrefix: 'p/', maxBytes: 1 << 30 })).rejects.toMatchObject({ code: 'EEXIST' });
    await z.close();
    expect(await fsp.readdir(out)).toEqual([]);
    // also a link where a file goes
    await fsp.rm(path.join(dest, 'a'));
    const victim = path.join(dir, 'victim.txt');
    await fsp.writeFile(victim, 'keep');
    const dest2 = path.join(dir, 'staging2');
    await fsp.mkdir(dest2);
    await fsp.symlink(victim, path.join(dest2, '.hlg'));
    const z2 = await writerZip(SAMPLE);
    await expect(extractEntries(z2, z2.entries, dest2, { stripPrefix: 'p/', maxBytes: 1 << 30 })).rejects.toMatchObject({ code: 'EEXIST' });
    await z2.close();
    expect(await fsp.readFile(victim, 'utf8')).toBe('keep');
  });

  it('counts the bytes against maxBytes again', async () => {
    const z = await writerZip(SAMPLE);
    const err = await extractEntries(z, z.entries, dest, { stripPrefix: 'p/', maxBytes: 50_000 }).catch((e: unknown) => e);
    await z.close();
    expect(err).toBeInstanceOf(ZipRefusal);
    expect((err as ZipRefusal).info).toMatchObject({ code: 'zip-too-large', rule: 'uncompressed-bytes', limit: 50_000 });
    const z2 = (await fsp.stat(path.join(dest, 'z.txt')).catch(() => null))?.size ?? 0;
    expect(z2).toBeLessThanOrEqual(50_000);
    expect(await outside()).toEqual([]);
  });

  it('ENOSPC / EDQUOT → full (an injected open and write)', async () => {
    for (const code of ['ENOSPC', 'EDQUOT']) {
      const z = await writerZip(SAMPLE);
      const d = path.join(dir, `s-${code}`);
      await fsp.mkdir(d);
      const io: ExtractIo = {
        ...defaultExtractIo,
        open: async (p, f, m) => {
          const fh = await defaultExtractIo.open(p, f, m);
          if (p.endsWith('z.txt')) {
            return new Proxy(fh, {
              get(t, prop) {
                if (prop === 'write') return async () => Promise.reject(Object.assign(new Error(`${code}: no space left`), { code }));
                const v = Reflect.get(t, prop);
                return typeof v === 'function' ? v.bind(t) : v;
              },
            });
          }
          return fh;
        },
      };
      const err = await extractEntriesWith(z, z.entries, d, { stripPrefix: 'p/', maxBytes: 1 << 30 }, io).catch((e: unknown) => e);
      await z.close();
      expect(err).toBeInstanceOf(ExtractFullError);
      expect(err).toMatchObject({ code: 'full' });
    }
    // and at open
    const z = await writerZip(SAMPLE);
    const io: ExtractIo = { ...defaultExtractIo, open: async () => Promise.reject(Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' })) };
    await expect(extractEntriesWith(z, z.entries, dest, { stripPrefix: 'p/', maxBytes: 1 << 30 }, io)).rejects.toBeInstanceOf(ExtractFullError);
    await z.close();
  });

  it('a refused entry while inflating stops the extraction; nothing outside dest', async () => {
    const z = await rawZip(zipFixture('lie-crc').build());
    const err = await extractEntries(z, z.entries, dest, { stripPrefix: '', maxBytes: 1 << 30 }).catch((e: unknown) => e);
    await z.close();
    expect((err as ZipRefusal).info).toMatchObject({ code: 'zip-invalid', rule: 'crc' });
    expect(await outside()).toEqual([]);
  });

  it('an entry outside the stripped prefix, or one the name rules refuse, is an internal error', async () => {
    const z = await rawZip(project([{ name: 'a.txt', data: Buffer.from('a') }]));
    await expect(extractEntries(z, z.entries, dest, { stripPrefix: 'p/', maxBytes: 1 << 30 })).rejects.toThrow(/outside the root/);
    await z.close();
  });

  it('stops on abort', async () => {
    const z = await writerZip(SAMPLE);
    const ac = new AbortController();
    ac.abort();
    await expect(extractEntries(z, z.entries, dest, { stripPrefix: 'p/', maxBytes: 1 << 30, signal: ac.signal })).rejects.toThrow(/abort/i);
    await z.close();
  });

  it('a mode-less archive with the DOS folder bit only on folders', async () => {
    const z = await rawZip(buildZip([{ name: 'x/', versionMadeBy: HOST_DOS, externalAttr: 0x10 }, { name: 'x/y', data: Buffer.from('y'), versionMadeBy: HOST_DOS }, { name: 'u', mode: S_IF.reg | 0o600, data: Buffer.from('u') }]));
    await extractEntries(z, z.entries, dest, { stripPrefix: '', maxBytes: 1 << 30 });
    await z.close();
    expect(await fsp.readFile(path.join(dest, 'x/y'), 'utf8')).toBe('y');
    expect((await fsp.stat(path.join(dest, 'u'))).mode & 0o777).toBe(0o644);
  });
});
