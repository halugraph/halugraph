import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { cpuMs, makeRng, type Rng } from '../../shared/testHelpers';
import { removeTree, pythonCommand } from '../../server/testSpawn';
import { ZIP_UPLOAD_LIMITS } from '../../shared/zipRules';
import { S_IF } from './format';
import { inspectZipBytes, openZip, readStats } from './read';
import { FIXTURE_HLG, HOST_UNIX, ZIP_FIXTURES, buildZip, project, zipFixture, type RawEntry } from './testZips';
import { ZipRefusal, type OpenedZip, type ZipEntry, type ZipWriteEntry } from './types';
import { createZipWriter } from './write';

const skip = process.platform === 'win32';
const T = new Date('2026-10-03T06:00:00Z');
const CORPUS = path.join(__dirname, 'corpus');

let dir: string;
beforeEach(async () => {
  dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg zip read ü-')));
});
afterEach(async () => {
  await removeTree(dir);
});

let n = 0;
async function save(bytes: Buffer): Promise<string> {
  const file = path.join(dir, `z${n++}.zip`);
  await fsp.writeFile(file, bytes);
  return file;
}

async function refusalOf(p: Promise<unknown>): Promise<ZipRefusal> {
  try {
    await p;
  } catch (e) {
    if (e instanceof ZipRefusal) return e;
    throw e;
  }
  throw new Error('expected a ZipRefusal');
}

function drain(s: Readable): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    s.on('data', (c: Buffer) => parts.push(c));
    s.on('end', () => resolve(Buffer.concat(parts)));
    s.on('error', reject);
  });
}

async function contents(z: OpenedZip): Promise<Map<string, Buffer>> {
  const m = new Map<string, Buffer>();
  for (const e of z.entries) if (e.kind !== 'dir') m.set(e.name, await drain(z.read(e)));
  return m;
}

describe.skipIf(skip)('openZip: the fixture catalogue (spec §13.15 Reading) — cloud mode is Linux-only (spec §13)', () => {
  it('has unique ids and covers every stage', () => {
    const ids = ZIP_FIXTURES.map((f) => f.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(new Set(ZIP_FIXTURES.map((f) => f.stage))).toEqual(new Set(['open', 'read', 'layout']));
  });

  it.each(ZIP_FIXTURES.map((f) => [f.id, f] as const))('%s', async (_id, f) => {
    const file = await save(f.build());
    if (f.stage === 'open' && f.expect) {
      const r = await refusalOf(openZip(file, f.limits));
      expect(r.info).toMatchObject(f.expect);
      for (const k of ['path', 'path2', 'target'] as const) if (r.info[k] !== undefined) expect(r.info[k]!.length).toBeLessThanOrEqual(1024);
      return;
    }
    const z = await openZip(file, f.limits);
    try {
      if (f.stage === 'read') {
        const e = z.entries.find((x) => x.name === f.entry)!;
        expect(e).toBeDefined();
        expect((await refusalOf(drain(z.read(e)))).info).toMatchObject(f.expect!);
        expect((await refusalOf(z.readBuffer(e, e.size))).info).toMatchObject(f.expect!);
        // the other entries read cleanly
        for (const o of z.entries) if (o !== e && o.kind !== 'dir') await drain(z.read(o));
        return;
      }
      for (const want of f.entries ?? []) expect(z.entries.find((e) => e.name === want.name), want.name).toMatchObject(want);
      if (f.warnings) expect(z.warnings).toMatchObject(f.warnings);
      for (const e of z.entries) if (e.kind !== 'dir') await drain(z.read(e));
    } finally {
      await z.close();
    }
  });

  it('bomb-lying: inflating stops one byte past the declared size', async () => {
    const z = await openZip(await save(zipFixture('bomb-lying').build()));
    try {
      const e = z.entries.find((x) => x.name === 'lie.bin')!;
      await refusalOf(drain(z.read(e)));
      const s = readStats(z)!;
      expect(s.bytesInflated).toBe(1025);
      expect(s.maxOverrun).toBe(1);
    } finally {
      await z.close();
    }
  });

  it('bomb-declared and the overlap bomb are refused before any entry is inflated', async () => {
    for (const id of ['bomb-declared', 'bomb-overlap']) {
      const r = await refusalOf(openZip(await save(zipFixture(id).build())));
      expect(r.info.code === 'zip-too-large' || r.info.rule === 'overlap').toBe(true);
    }
  });
});

describe.skipIf(skip)('openZip: limits, paths and the stream API — cloud mode is Linux-only (spec §13)', () => {
  it('a file larger than fileBytes → upload-bytes', async () => {
    const bytes = project([{ name: 'a.txt', data: Buffer.from('a') }]);
    const file = await save(bytes);
    expect((await refusalOf(openZip(file, { fileBytes: bytes.length - 1 }))).info).toEqual({ code: 'zip-too-large', rule: 'upload-bytes', count: bytes.length, limit: bytes.length - 1 });
    await (await openZip(file, { fileBytes: bytes.length })).close();
  });

  it('a raw name over 1024 bytes is a structure error; a decoded name over 1024 bytes is name-long (path cut to 1024)', async () => {
    const r1 = await refusalOf(openZip(await save(project([{ name: 'x'.repeat(1025), data: Buffer.from('a') }]))));
    expect(r1.info).toMatchObject({ code: 'zip-invalid', rule: 'structure' });
    // 600 CP437 bytes decode to 1200 UTF-8 bytes
    const cp = Buffer.alloc(600, 0x82);
    for (let i = 100; i < 600; i += 101) cp[i] = 0x2f;
    const r2 = await refusalOf(openZip(await save(project([{ name: cp, data: Buffer.from('a'), utf8: false }]))));
    expect(r2.info).toMatchObject({ code: 'zip-invalid', rule: 'name-long' });
    expect(r2.info.path!.length).toBeLessThanOrEqual(1024);
  });

  it('a central directory over 32 MiB is refused before it is read (the reader holds at most 32 MiB of it)', () => {
    // a forged end record whose central directory (32 MiB + 1) ends right where it begins
    const cdSize = 32 * 1024 * 1024 + 1;
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(1, 8);
    end.writeUInt16LE(1, 10);
    end.writeUInt32LE(cdSize, 12);
    end.writeUInt32LE(0, 16);
    const bytes = Buffer.concat([Buffer.alloc(cdSize), end]);
    const stats = { recordsParsed: 0, localHeadersRead: 0, entriesRead: 0, bytesInflated: 0, maxOverrun: 0, bytesRead: 0 };
    let err: unknown;
    try {
      inspectZipBytes(bytes, {}, stats);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ZipRefusal);
    expect((err as ZipRefusal).info).toMatchObject({ code: 'zip-too-large', rule: 'central-directory', limit: 32 * 1024 * 1024 });
    expect(stats.bytesRead).toBeLessThan(70 * 1024);
    expect(stats.recordsParsed).toBe(0);
  });

  it('read(): abort with a signal; concurrent reads; readBuffer bounds; close', async () => {
    const big = Buffer.alloc(4 * 1024 * 1024, 0x61);
    const z = await openZip(await save(project([{ name: 'big.txt', data: big }, { name: 'small.txt', data: Buffer.from('small') }])));
    const e = (n: string) => z.entries.find((x) => x.name === n)!;
    const [a, b] = await Promise.all([drain(z.read(e('big.txt'))), drain(z.read(e('small.txt')))]);
    expect(a.equals(big)).toBe(true);
    expect(b.toString()).toBe('small');
    expect((await z.readBuffer(e('small.txt'), 5)).toString()).toBe('small');
    expect((await refusalOf(z.readBuffer(e('small.txt'), 4))).info).toMatchObject({ code: 'zip-too-large', rule: 'uncompressed-bytes', path: 'small.txt', count: 5, limit: 4 });
    const ac = new AbortController();
    const s = z.read(e('big.txt'), { signal: ac.signal });
    const got = drain(s);
    ac.abort();
    await expect(got).rejects.toThrow(/abort/i);
    // an entry of another archive
    await expect(async () => drain(z.read({ ...e('small.txt'), offset: 12345 } as ZipEntry))).rejects.toThrow(/not an entry/);
    await z.close();
    await expect(drain(z.read(e('small.txt')))).rejects.toThrow();
  });
});

describe.skipIf(skip)('openZip reads what real tools write — cloud mode is Linux-only (spec §13)', () => {
  async function tree(root: string): Promise<void> {
    await fsp.mkdir(path.join(root, 'sub', 'empty'), { recursive: true });
    await fsp.mkdir(path.join(root, 'tools', 'cmd'), { recursive: true });
    await fsp.writeFile(path.join(root, '.hlg'), FIXTURE_HLG);
    await fsp.writeFile(path.join(root, 'sub', 'é ü.txt'), 'unicode\n');
    await fsp.writeFile(path.join(root, 'sub', '日本.md'), '# 日本\n'.repeat(100));
    await fsp.writeFile(path.join(root, 'empty.txt'), '');
    await fsp.writeFile(path.join(root, 'tools', 'cmd', 'run'), '#!/bin/sh\necho run\n', { mode: 0o755 });
    await fsp.symlink('sub/日本.md', path.join(root, 'link'));
  }
  async function expectTree(z: OpenedZip, prefix: string, o: { links: boolean; modes: 'all' | 'exec' }): Promise<void> {
    const names = z.entries.map((e) => e.name);
    for (const n of ['.hlg', 'sub/é ü.txt', 'sub/日本.md', 'empty.txt', 'tools/cmd/run', 'link']) expect(names, n).toContain(prefix + n);
    const c = await contents(z);
    expect(c.get(`${prefix}sub/é ü.txt`)!.toString()).toBe('unicode\n');
    expect(c.get(`${prefix}sub/日本.md`)!.toString()).toBe('# 日本\n'.repeat(100));
    expect(c.get(`${prefix}empty.txt`)!.length).toBe(0);
    const link = z.entries.find((e) => e.name === `${prefix}link`)!;
    if (o.links) {
      expect(link.kind).toBe('link');
      expect(c.get(`${prefix}link`)!.toString()).toBe('sub/日本.md');
    } else expect(link.kind).toBe('file');
    expect(z.entries.find((e) => e.name === `${prefix}tools/cmd/run`)).toMatchObject({ executable: true, unixMode: true });
    // git archive writes only executables and links with a Unix mode (archive-zip.c): other files have none
    expect(z.entries.find((e) => e.name === `${prefix}empty.txt`)).toMatchObject({ executable: false, unixMode: o.modes === 'all' });
  }

  it('Info-ZIP zip -r (links followed) and zip -ry (links kept)', async () => {
    const root = path.join(dir, 'p');
    await tree(root);
    for (const [flags, links] of [['-qr', false], ['-qry', true]] as const) {
      const out = path.join(dir, `info${flags}.zip`);
      execFileSync('zip', [flags, out, '.'], { cwd: root, env: { ...process.env, LC_ALL: 'C.UTF-8' } });
      const z = await openZip(out);
      try {
        await expectTree(z, '', { links, modes: 'all' });
        expect(z.entries.find((e) => e.name === 'sub/empty/')).toMatchObject({ kind: 'dir' });
      } finally {
        await z.close();
      }
    }
  });

  it('git archive --format=zip --prefix=repo-main/', async () => {
    const root = path.join(dir, 'repo');
    await tree(root);
    const git = (...a: string[]) => execFileSync('git', a, { cwd: root, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', HOME: dir, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x' } });
    git('init', '-q');
    git('add', '-A');
    git('commit', '-qm', 'x');
    const out = path.join(dir, 'git.zip');
    git('archive', '--format=zip', '--prefix=repo-main/', '-o', out, 'HEAD');
    const z = await openZip(out);
    try {
      await expectTree(z, 'repo-main/', { links: true, modes: 'exec' });
    } finally {
      await z.close();
    }
  });

  it('Python zipfile: stored, deflated, force_zip64', async () => {
    const script = String.raw`
import sys, zipfile
out = sys.argv[1]
for name, comp in (('stored.zip', zipfile.ZIP_STORED), ('deflated.zip', zipfile.ZIP_DEFLATED)):
    with zipfile.ZipFile(out + '/' + name, 'w', compression=comp) as z:
        z.writestr('.hlg', ${JSON.stringify(FIXTURE_HLG)})
        z.writestr('dir/', '')
        z.writestr('dir/é.txt', 'unicode\n' * 50)
        z.writestr('empty.txt', '')
with zipfile.ZipFile(out + '/zip64.zip', 'w', compression=zipfile.ZIP_DEFLATED) as z:
    for name, data in (('.hlg', ${JSON.stringify(FIXTURE_HLG)}.encode()), ('dir/é.txt', b'unicode\n' * 50), ('empty.txt', b'')):
        with z.open(name, 'w', force_zip64=True) as f:
            f.write(data)
`;
    execFileSync(pythonCommand(), ['-c', script, dir]);
    for (const name of ['stored.zip', 'deflated.zip', 'zip64.zip']) {
      const z = await openZip(path.join(dir, name));
      try {
        const c = await contents(z);
        expect(c.get('.hlg')!.toString(), name).toBe(FIXTURE_HLG);
        expect(c.get('dir/é.txt')!.toString()).toBe('unicode\n'.repeat(50));
        expect(c.get('empty.txt')!.length).toBe(0);
        expect(z.warnings).toEqual([]);
      } finally {
        await z.close();
      }
    }
  });

  const has7z = spawnSync('7z', ['i'], { encoding: 'utf8' }).status === 0;
  it.skipIf(!has7z)('7-Zip (7z a -tzip) made at runtime (without 7z on the PATH the corpus\' 7zip.zip covers 7-Zip)', async () => {
    const root = path.join(dir, 'p7');
    await tree(root);
    await fsp.rm(path.join(root, 'link'));
    const file = path.join(dir, '7z.zip');
    execFileSync('7z', ['a', '-tzip', '-bd', '-bso0', file, '.'], { cwd: root, env: { ...process.env, LC_ALL: 'C.UTF-8' } });
    const z = await openZip(file);
    try {
      const c = await contents(z);
      expect(c.get('.hlg')!.toString()).toBe(FIXTURE_HLG);
      expect(c.get('sub/é ü.txt')!.toString()).toBe('unicode\n');
      expect(c.get('tools/cmd/run')!.toString()).toContain('echo run');
      expect(z.entries.find((e) => e.name === 'sub/empty/')).toMatchObject({ kind: 'dir' });
    } finally {
      await z.close();
    }
  });

  // made on Windows 11 (10.0.26200) by corpus/make-corpus.ps1: see corpus/README.md
  it.each([
    ['ps51-compress-archive.zip', 'PowerShell 5.1 Compress-Archive: "\\" separators, the UTF-8 flag, no folder bits', 0],
    ['explorer-send-to.zip', 'Explorer\'s compressed folder: "/" separators, é in CP437', 1],
    ['7zip.zip', '7-Zip 26.02 on Windows: é in CP437, NTFS times', 1],
  ] as const)('the corpus: %s (%s) reads with the expected names, kinds and modes', async (name, _what, codepage) => {
    const z = await openZip(path.join(CORPUS, name));
    try {
      const c = await contents(z);
      expect(c.get('p/.hlg')!.toString()).toBe(FIXTURE_HLG);
      expect(c.get('p/dir/file.txt')!.toString()).toBe('hello from Windows\r\n');
      expect(c.get('p/dir/é.txt')!.toString()).toBe('unicode\r\n');
      expect(c.get('p/tools/cmd/run')!.toString()).toBe('#!/bin/sh\necho run\n');
      expect(z.entries.find((e) => e.name === 'p/dir/sub/')).toMatchObject({ kind: 'dir' });
      for (const e of z.entries) expect({ name: e.name, unixMode: e.unixMode, executable: e.executable }).toEqual({ name: e.name, unixMode: false, executable: false });
      expect(z.entries.every((e) => !e.name.includes('\\'))).toBe(true);
      expect(z.warnings).toEqual(codepage ? [{ rule: 'name-codepage', count: 1 }] : []);
    } finally {
      await z.close();
    }
  });
});

/** A random tree for the round trip: unique names (also after NFC), no file / folder clashes, links to siblings. */
function randomTree(rng: Rng): ZipWriteEntry[] {
  const pieces = ['a', 'B', 'c d', 'é', 'éx', '日本', '🎵', 'x.txt', 'y-z', 'n_1', 'tools', 'cmd', 'Zz'];
  const out: ZipWriteEntry[] = [{ name: 'top/', kind: 'dir', mtime: T }];
  const used = new Set<string>(['top']);
  const nfc = new Set<string>(['top']);
  const dirs = ['top'];
  const count = 1 + rng.int(25);
  for (let i = 0; i < count; i++) {
    const parent = rng.pick(dirs);
    const name = `${rng.pick(pieces)}${rng.int(50)}`;
    const p = `${parent}/${name}`;
    if (used.has(p) || nfc.has(p.normalize('NFC'))) continue;
    used.add(p);
    nfc.add(p.normalize('NFC'));
    const roll = rng.next();
    if (roll < 0.2) {
      out.push({ name: `${p}/`, kind: 'dir', mtime: T });
      dirs.push(p);
    } else if (roll < 0.3) {
      out.push({ name: p, kind: 'link', mtime: T, data: Buffer.from(`${rng.pick(pieces)}${rng.int(5)}`) });
    } else {
      const big = rng.chance(0.1);
      const len = big ? rng.int(256 * 1024) : rng.int(2000);
      const data = Buffer.alloc(len);
      const text = rng.chance(0.5);
      for (let j = 0; j < len; j++) data[j] = text ? 97 + rng.int(4) : rng.int(256);
      out.push({ name: p, kind: 'file', mtime: T, data, executable: rng.chance(0.3) });
    }
  }
  return out;
}

describe.skipIf(skip)('writer → reader round trip (seeded property) — cloud mode is Linux-only (spec §13)', () => {
  it('200 random trees come back with the same names, kinds, modes and bytes', { timeout: 120_000 }, async () => {
    const seed = 0x21_9c0d;
    const rng = makeRng(seed);
    for (let t = 0; t < 200; t++) {
      const entries = randomTree(rng);
      const w = createZipWriter();
      const out = drain(w.output);
      for (const e of entries) await w.add(e);
      await w.finish();
      const file = await save(await out);
      let z: OpenedZip;
      try {
        z = await openZip(file);
      } catch (err) {
        throw new Error(`seed ${seed}, tree ${t}: ${(err as Error).message}`);
      }
      try {
        expect(z.entries.map((e) => e.name), `seed ${seed}, tree ${t}`).toEqual(entries.map((e) => e.name));
        const c = await contents(z);
        for (const [i, e] of entries.entries()) {
          const got = z.entries[i];
          expect({ kind: got.kind, executable: got.executable, unixMode: got.unixMode }, `seed ${seed}, tree ${t}, ${e.name}`).toEqual({ kind: e.kind, executable: e.kind === 'file' && e.executable === true, unixMode: true });
          if (e.kind !== 'dir') expect(c.get(e.name)!.equals(e.data as Buffer), `seed ${seed}, tree ${t}, ${e.name}`).toBe(true);
        }
      } finally {
        await z.close();
      }
    }
  });
});

describe.skipIf(skip)('the reader\'s cost — cloud mode is Linux-only (spec §13)', () => {
  it('a central directory of 50 000 records is checked within a CPU budget', () => {
    const entries: RawEntry[] = [{ name: '.hlg', data: Buffer.from(FIXTURE_HLG) }];
    for (let k = 0; k < 100; k++) entries.push({ name: `d${k}/`, versionMadeBy: HOST_UNIX, mode: S_IF.dir | 0o755 });
    for (let i = entries.length; i < 50_000; i++) entries.push({ name: `d${i % 100}/file-${i}.txt`, method: 0, versionMadeBy: HOST_UNIX, mode: S_IF.reg | 0o644 });
    const bytes = buildZip(entries);
    const { ms, result } = cpuMs(() => inspectZipBytes(bytes), { runs: 3 });
    expect(result.entries.length).toBe(50_000);
    // measured ~185 ms alone, up to ~540 ms in a full parallel run (450 failed there three times); a check of the
    // records against each other (quadratic) takes seconds
    expect(ms).toBeLessThan(900);
  });

  it('its default cap on the central directory is ZIP_UPLOAD_LIMITS\' 32 MiB', () => {
    expect(ZIP_UPLOAD_LIMITS.centralDirectoryBytes).toBe(32 * 1024 * 1024);
  });
});
