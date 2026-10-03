import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { makeRng } from '../../shared/testHelpers';
import { removeTree } from '../../server/testSpawn';
import { crc32 } from './crc32';
import { SIG, externalAttributes } from './format';
import { pythonZipInfo } from './pythonOracle';
import type { ZipWriteEntry, ZipWriter } from './types';
import { requireUnzip, treeOf, unpack } from './unpackOracle';
import { createZipWriter, createZipWriterWith } from './write';

const skip = process.platform === 'win32';
const T = new Date('2026-10-03T06:00:00Z');

let dir: string;
beforeEach(async () => {
  dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg zip write ü-')));
});
afterEach(async () => {
  await removeTree(dir);
});

/** Collects a writer's output (resolves at its end, rejects on its error). */
function collect(w: ZipWriter): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    w.output.on('data', (c: Buffer) => parts.push(c));
    w.output.on('end', () => resolve(Buffer.concat(parts)));
    w.output.on('error', reject);
  });
}

async function zipOf(entries: ZipWriteEntry[], level?: number): Promise<Buffer> {
  const w = createZipWriter(level === undefined ? {} : { level });
  const out = collect(w);
  for (const e of entries) await w.add(e);
  await w.finish();
  return out;
}

function hasSig(buf: Buffer, sig: number): boolean {
  const s = Buffer.alloc(4);
  s.writeUInt32LE(sig);
  return buf.includes(s);
}

/** Seeded text: words, so deflate has something to do. */
function seededText(seed: number, bytes: number): Buffer {
  const rng = makeRng(seed);
  const words = ['node', 'graph', 'synth', 'port', 'halugraph', 'compile', 'agent', 'the', 'a', 'of', '\n', 'value', 'é', '日本'];
  const parts: string[] = [];
  let n = 0;
  while (n < bytes) {
    const w = rng.pick(words) + (rng.chance(0.8) ? ' ' : '');
    parts.push(w);
    n += Buffer.byteLength(w);
  }
  return Buffer.from(parts.join('')).subarray(0, bytes);
}

function seededBytes(seed: number, bytes: number): Buffer {
  const rng = makeRng(seed);
  const b = Buffer.alloc(bytes);
  for (let i = 0; i < bytes; i++) b[i] = rng.int(256);
  return b;
}

const NAMES = ['ascii.txt', 'é.txt', 'é.txt', '日本語.md', 'a space.txt', '🎵.txt'];

function sampleEntries(): ZipWriteEntry[] {
  const e: ZipWriteEntry[] = [{ name: 'top/', kind: 'dir', mtime: T }];
  NAMES.forEach((n, i) => e.push({ name: `top/${n}`, kind: 'file', mtime: T, data: Buffer.from(`content ${i} ${n}\n`.repeat(20)) }));
  e.push({ name: 'top/empty.txt', kind: 'file', mtime: T, data: Buffer.alloc(0) });
  e.push({ name: 'top/img.png', kind: 'file', mtime: T, data: Buffer.from('not really a png, stored by name') });
  e.push({ name: 'top/emptydir/', kind: 'dir', mtime: T });
  e.push({ name: 'top/tools/', kind: 'dir', mtime: T });
  e.push({ name: 'top/tools/cmd/', kind: 'dir', mtime: T });
  e.push({ name: 'top/tools/cmd/x', kind: 'file', executable: true, mtime: T, data: Readable.from([Buffer.from('#!/bin/sh\necho hi\n')]) });
  e.push({ name: 'top/link', kind: 'link', mtime: T, data: Buffer.from('ascii.txt') });
  e.push({ name: 'top/dirlink', kind: 'link', mtime: T, data: Buffer.from('tools/cmd') });
  return e;
}

describe.skipIf(skip)('createZipWriter (spec §13.15 The format) — cloud mode is Linux-only (spec §13)', () => {
  it('Python reads the structure: UTF-8 flag only when needed, Unix host, data descriptors, methods by name, clean CRCs', async () => {
    const file = path.join(dir, 'a.zip');
    await fsp.writeFile(file, await zipOf(sampleEntries()));
    const py = pythonZipInfo(file);
    expect(py.error).toBeUndefined();
    expect(py.testzip).toBeNull();
    expect(py.zip64).toBe(false);
    const byName = new Map(py.entries!.map((i) => [i.filename, i]));
    expect([...byName.keys()]).toEqual(sampleEntries().map((e) => e.name));
    for (const i of py.entries!) {
      const ascii = /^[\x20-\x7e]*$/.test(i.filename);
      expect({ name: i.filename, utf8: (i.flag_bits & 0x800) !== 0 }).toEqual({ name: i.filename, utf8: !ascii });
      expect(i.flag_bits & 0x8).toBe(0x8);
      expect(i.create_system).toBe(3);
      expect(i.create_version).toBe(63);
      expect(i.extract_version).toBe(20);
      expect(i.date_time).toEqual([2026, 10, 3, 6, 0, 0]);
      expect(i.extra).toBe(`5554050001${Buffer.from(new Uint32Array([T.getTime() / 1000]).buffer).toString('hex')}`);
    }
    // NFD kept as written (no normalization)
    expect(byName.has('top/é.txt')).toBe(true);
    expect(byName.has('top/é.txt')).toBe(true);
    const method = (n: string) => byName.get(n)!.compress_type;
    expect(method('top/ascii.txt')).toBe(8);
    expect(method('top/img.png')).toBe(0);
    expect(method('top/empty.txt')).toBe(0);
    expect(method('top/link')).toBe(0);
    expect(method('top/emptydir/')).toBe(0);
    expect(byName.get('top/ascii.txt')!.compress_size).toBeLessThan(byName.get('top/ascii.txt')!.file_size);
    expect(byName.get('top/tools/cmd/x')!.external_attr).toBe(externalAttributes('file', true));
    expect(byName.get('top/ascii.txt')!.external_attr).toBe(externalAttributes('file', false));
    expect(byName.get('top/emptydir/')!.external_attr).toBe(externalAttributes('dir', false));
    expect(byName.get('top/link')!.external_attr).toBe(externalAttributes('link', false));
    expect(byName.get('top/link')!.file_size).toBe(9);
  });

  it('Info-ZIP unzip unpacks it: exec bits, links as links, empty files and folders, the same bytes', async () => {
    requireUnzip();
    const file = path.join(dir, 'a.zip');
    await fsp.writeFile(file, await zipOf(sampleEntries()));
    const dest = path.join(dir, 'out');
    await unpack(file, dest);
    const tree = await treeOf(dest);
    const at = (p: string) => tree.find((t) => t.path === p)!;
    expect(at('top/tools/cmd/x')).toMatchObject({ kind: 'file', mode: 0o755 });
    expect(at('top/ascii.txt')).toMatchObject({ kind: 'file', mode: 0o644 });
    expect(at('top/empty.txt')).toMatchObject({ kind: 'file', size: 0 });
    expect(at('top/emptydir')).toMatchObject({ kind: 'dir' });
    expect(at('top/link')).toMatchObject({ kind: 'link', content: 'ascii.txt' });
    expect(at('top/dirlink')).toMatchObject({ kind: 'link', content: 'tools/cmd' });
    for (const [i, n] of NAMES.entries()) {
      const bytes = await fsp.readFile(path.join(dest, 'top', n));
      expect(bytes.toString('utf8')).toBe(`content ${i} ${n}\n`.repeat(20));
    }
    expect(tree.map((t) => t.path).sort()).toEqual(
      ['top', 'top/emptydir', 'top/tools', 'top/tools/cmd', 'top/tools/cmd/x', 'top/link', 'top/dirlink', 'top/empty.txt', 'top/img.png', ...NAMES.map((n) => `top/${n}`)].sort(),
    );
  });

  it('above 65 535 entries writes the zip64 end records (read by Python and unzip); 65 535 writes none', { timeout: 120_000 }, async () => {
    requireUnzip();
    for (const n of [65_535, 65_536]) {
      const w = createZipWriter();
      const out = collect(w);
      await w.add({ name: 'top/', kind: 'dir', mtime: T });
      for (let i = 1; i < n; i++) await w.add({ name: `top/f${i}`, kind: 'file', mtime: T, data: Buffer.alloc(0) });
      expect(await w.finish()).toMatchObject({ entries: n });
      const bytes = await out;
      const file = path.join(dir, `${n}.zip`);
      await fsp.writeFile(file, bytes);
      const end = bytes.length - 22;
      expect(bytes.readUInt32LE(end)).toBe(SIG.end);
      const zip64 = n > 65_535;
      expect(bytes.readUInt32LE(end - 20) === SIG.locator64).toBe(zip64);
      expect(bytes.readUInt16LE(end + 10)).toBe(zip64 ? 0xffff : n);
      if (zip64) {
        expect(bytes.readUInt32LE(end + 12)).toBe(0xffffffff);
        expect(bytes.readUInt32LE(end + 16)).toBe(0xffffffff);
        expect(bytes.readUInt32LE(end - 20 - 56)).toBe(SIG.end64);
      }
      const py = pythonZipInfo(file, { summary: true });
      expect(py).toMatchObject({ count: n, testzip: null, zip64 });
      const t = spawnSync('unzip', ['-tqq', file], { encoding: 'utf8' });
      expect(t.status).toBe(0);
      const l = spawnSync('unzip', ['-Z1', file], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
      expect(l.stdout.trim().split('\n').length).toBe(n);
    }
  });

  describe('refuses what it must not write (an internal error that cuts the stream)', () => {
    it.each([
      ['a\\b', 'file'],
      ['a/../b', 'file'],
      ['.GIT/x', 'file'],
      ['a\u0001b', 'file'],
      ['/abs', 'file'],
      ['', 'file'],
      ['dir', 'dir'],
      ['file/', 'file'],
      ['l/', 'link'],
    ] as const)('%j (%s)', async (name, kind) => {
      const w = createZipWriter();
      const out = collect(w);
      await w.add({ name: 'ok.txt', kind: 'file', mtime: T, data: Buffer.from('x') });
      await expect(w.add({ name, kind, mtime: T, data: kind === 'dir' ? undefined : Buffer.from('y') })).rejects.toThrow(/zip writer/);
      await expect(out).rejects.toThrow(/zip writer/);
      await expect(w.finish()).rejects.toThrow();
    });

    it('an entry below a link, a file or another entry of the same name', async () => {
      for (const seq of [
        [{ name: 'l', kind: 'link' }, { name: 'l/x', kind: 'file' }],
        [{ name: 'd/l', kind: 'link' }, { name: 'd/l/', kind: 'dir' }],
        [{ name: 'f', kind: 'file' }, { name: 'f/x', kind: 'file' }],
        [{ name: 'a', kind: 'file' }, { name: 'a', kind: 'file' }],
        [{ name: 'a/', kind: 'dir' }, { name: 'a', kind: 'file' }],
        [{ name: 'a/b', kind: 'file' }, { name: 'a', kind: 'link' }],
      ] as const) {
        const w = createZipWriter();
        const out = collect(w).catch((e: Error) => e);
        const [a, b] = seq;
        await w.add({ name: a.name, kind: a.kind, mtime: T, data: a.kind === 'dir' ? undefined : Buffer.from('t') });
        await expect(w.add({ name: b.name, kind: b.kind, mtime: T, data: b.kind === 'dir' ? undefined : Buffer.from('t') })).rejects.toThrow(/zip writer/);
        expect(await out).toBeInstanceOf(Error);
      }
    });

    it('an offset or a size that would need a zip64 extra field (counters moved by a test hook)', async () => {
      // the next local header would start at 4 GiB − 1
      {
        const w = createZipWriterWith({}, { startOffset: 0xffffffff });
        const out = collect(w).catch((e: Error) => e);
        await expect(w.add({ name: 'a', kind: 'file', mtime: T, data: Buffer.from('x') })).rejects.toThrow(/zip64/);
        expect(await out).toBeInstanceOf(Error);
      }
      // the entry fits, the central directory would not
      {
        const w = createZipWriterWith({}, { startOffset: 0xffffffff - 200 });
        const out = collect(w).catch((e: Error) => e);
        await w.add({ name: 'a', kind: 'file', mtime: T, data: Buffer.from('x'.repeat(150)), store: true });
        await expect(w.finish()).rejects.toThrow(/zip64/);
        expect(await out).toBeInstanceOf(Error);
      }
      // an entry's size reaching the limit while it streams
      for (const store of [true, false]) {
        const w = createZipWriterWith({}, { maxEntryBytes: 1000 });
        const out = collect(w).catch((e: Error) => e);
        await w.add({ name: 'ok', kind: 'file', mtime: T, data: seededText(1, 1000), store });
        await expect(w.add({ name: 'big', kind: 'file', mtime: T, data: Readable.from([seededBytes(2, 600), seededBytes(3, 600)]), store })).rejects.toThrow(/zip64/);
        const got = await out;
        expect(got).toBeInstanceOf(Error);
      }
    });
  });

  it('backpressure: a consumer that stops reading stops the reads from the source', async () => {
    for (const store of [true, false]) {
      const chunk = 64 * 1024;
      let produced = 0;
      const total = 64 * 1024 * 1024;
      const rng = makeRng(7);
      const noise = seededBytes(rng.int(1000), chunk);
      const source = new Readable({
        read() {
          if (produced >= total) return void this.push(null);
          produced += chunk;
          this.push(noise);
        },
      });
      const w = createZipWriter();
      let received = 0;
      w.output.pause();
      const added = w.add({ name: 'big.bin', kind: 'file', mtime: T, data: source, store });
      // let it run until it is stuck
      for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
      await new Promise((r) => setTimeout(r, 100));
      const stuck = produced;
      expect(stuck).toBeLessThan(1024 * 1024);
      await new Promise((r) => setTimeout(r, 100));
      expect(produced).toBe(stuck);
      // the consumer reads again: everything arrives
      const sink = new Writable({
        write(c: Buffer, _e, cb) {
          received += c.length;
          cb();
        },
      });
      w.output.pipe(sink);
      const r = await added;
      expect(r.size).toBe(total);
      const fin = w.finish();
      await fin;
      await new Promise((res) => sink.on('finish', res));
      expect(received).toBeGreaterThan(store ? total : total * 0.9);
    }
  });

  it('abort(): the output errors, a running source is destroyed, no end record is ever written', async () => {
    const w = createZipWriter();
    const parts: Buffer[] = [];
    w.output.on('data', (c: Buffer) => parts.push(c));
    const errored = new Promise<Error>((r) => w.output.on('error', r));
    await w.add({ name: 'a.txt', kind: 'file', mtime: T, data: Buffer.from('hello') });
    let destroyed = false;
    const endless = new Readable({
      read() {
        this.push(Buffer.alloc(16 * 1024, 1));
      },
      destroy(err, cb) {
        destroyed = true;
        cb(err);
      },
    });
    const running = w.add({ name: 'b.bin', kind: 'file', mtime: T, data: endless });
    await new Promise((r) => setTimeout(r, 20));
    const err = new Error('the gateway went away');
    w.abort(err);
    expect(await errored).toBe(err);
    await expect(running).rejects.toThrow();
    await expect(w.add({ name: 'c', kind: 'file', mtime: T, data: Buffer.from('x') })).rejects.toThrow();
    await expect(w.finish()).rejects.toThrow();
    expect(destroyed).toBe(true);
    const bytes = Buffer.concat(parts);
    expect(hasSig(bytes, SIG.end)).toBe(false);
    expect(hasSig(bytes, SIG.central)).toBe(false);
  });

  it('a source that fails cuts the stream', async () => {
    const w = createZipWriter();
    const out = collect(w).catch((e: Error) => e);
    const bad = new Readable({
      read() {
        this.destroy(Object.assign(new Error('EIO: i/o error'), { code: 'EIO' }));
      },
    });
    await expect(w.add({ name: 'x', kind: 'file', mtime: T, data: bad })).rejects.toThrow(/EIO/);
    expect(await out).toBeInstanceOf(Error);
  });

  it('a consumer that goes away rejects the running add', async () => {
    const w = createZipWriter();
    const endless = new Readable({
      read() {
        this.push(Buffer.alloc(16 * 1024, 2));
      },
    });
    const running = w.add({ name: 'b.bin', kind: 'file', mtime: T, data: endless, store: true });
    w.output.resume();
    await new Promise((r) => setTimeout(r, 20));
    w.output.destroy();
    await expect(running).rejects.toThrow();
    expect(endless.destroyed).toBe(true);
  });

  it('the CRC and sizes it reports are the content\'s', async () => {
    const data = seededText(3, 100_000);
    const w = createZipWriter();
    const out = collect(w);
    const r = await w.add({ name: 'a.txt', kind: 'file', mtime: T, data });
    expect(r).toMatchObject({ crc: crc32(data), size: data.length });
    expect(r.compressedSize).toBeLessThan(data.length);
    const fin = await w.finish();
    const bytes = await out;
    expect(fin).toEqual({ entries: 1, bytes: bytes.length });
  });

  it('is deterministic: the same input gives the same bytes', async () => {
    const make = () => [...sampleEntries().map((e) => (e.data instanceof Readable ? { ...e, data: Buffer.from('#!/bin/sh\necho hi\n') } : e)), { name: 'big.txt', kind: 'file' as const, mtime: T, data: seededText(5, 300_000) }];
    const a = await zipOf(make());
    const b = await zipOf(make());
    expect(a.equals(b)).toBe(true);
    const c = await zipOf(make(), 9);
    expect(c.equals(a)).toBe(false);
  });

  it('CPU: 16 MiB of seeded text through the writer (main thread and all threads)', async () => {
    const text = seededText(11, 16 * 1024 * 1024);
    const thread = (process as { threadCpuUsage?: () => { user: number; system: number } }).threadCpuUsage!;
    const ms = (u: { user: number; system: number }) => (u.user + u.system) / 1000;
    let bestMain = Infinity;
    let bestAll = Infinity;
    for (let run = 0; run < 3; run++) {
      const t0 = ms(thread());
      const p0 = process.cpuUsage();
      const w = createZipWriter();
      w.output.resume();
      await w.add({ name: 'a.txt', kind: 'file', mtime: T, data: Readable.from(chunks(text, 64 * 1024)) });
      await w.finish();
      bestMain = Math.min(bestMain, ms(thread()) - t0);
      bestAll = Math.min(bestAll, ms(process.cpuUsage(p0)));
    }
    // measured ~40 ms on the main thread and ~610 ms in all (deflate runs in libuv's pool)
    expect(bestMain).toBeLessThan(120);
    expect(bestAll).toBeLessThan(1500);
  });
});

function* chunks(b: Buffer, n: number): Generator<Buffer> {
  for (let i = 0; i < b.length; i += n) yield b.subarray(i, i + n);
}
