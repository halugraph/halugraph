import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { cpuMs, makeRng, type Rng } from '../../shared/testHelpers';
import { removeTree } from '../../server/testSpawn';
import { extractEntries } from './extract';
import { S_IF } from './format';
import { inspectZipBytes, openZip, readStats } from './read';
import { HOST_DOS, buildZip, project, zip64Extra } from './testZips';
import { ZipRefusal, type ZipWriteEntry } from './types';
import { createZipWriter } from './write';

const skip = process.platform === 'win32';
const T = new Date('2026-10-03T06:00:00Z');

let dir: string;
beforeEach(async () => {
  dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg zip fuzz ü-')));
});
afterEach(async () => {
  await removeTree(dir);
});

async function writerArchive(): Promise<Buffer> {
  const text = (n: number) => Buffer.from('lorem ipsum dolor sit amet '.repeat(n));
  const entries: ZipWriteEntry[] = [
    { name: 'p/', kind: 'dir', mtime: T },
    { name: 'p/.hlg', kind: 'file', mtime: T, data: Buffer.from('halugraph: 0.1.0\nname: f\n') },
    { name: 'p/graphs/', kind: 'dir', mtime: T },
    { name: 'p/graphs/main.yaml', kind: 'file', mtime: T, data: text(40) },
    { name: 'p/graphs/é 日本.yaml', kind: 'file', mtime: T, data: text(3) },
    { name: 'p/tools/cmd/run', kind: 'file', executable: true, mtime: T, data: Buffer.from('#!/bin/sh\n') },
    { name: 'p/img.png', kind: 'file', mtime: T, data: text(5) },
    { name: 'p/empty', kind: 'file', mtime: T, data: Buffer.alloc(0) },
    { name: 'p/link', kind: 'link', mtime: T, data: Buffer.from('graphs/main.yaml') },
  ];
  const w = createZipWriter();
  const parts: Buffer[] = [];
  w.output.on('data', (c: Buffer) => parts.push(c));
  for (const e of entries) await w.add(e);
  await w.finish();
  return Buffer.concat(parts);
}

/** Three valid archives: the writer's (descriptors, links), a plain one (sizes in the local headers, a DOS host), a zip64 one. */
async function bases(): Promise<Buffer[]> {
  const plain = buildZip([
    { name: '.hlg', data: Buffer.from('halugraph: 0.1.0\n') },
    { name: 'dir\\a.txt', data: Buffer.from('aaaa'.repeat(50)), versionMadeBy: HOST_DOS },
    { name: 'dir\\sub\\', versionMadeBy: HOST_DOS, externalAttr: 0x10 },
    { name: 'b.bin', data: Buffer.from([1, 2, 3, 4, 5]), method: 0, mode: S_IF.reg | 0o755 },
  ]);
  const data = Buffer.from('zip64 content '.repeat(20));
  const zip64 = project(
    [
      { name: 'a.txt', data, local: { size: 0xffffffff, csize: 0xffffffff }, localExtra: zip64Extra([data.length, (await import('node:zlib')).deflateRawSync(data).length]) },
      { name: 'l', mode: S_IF.lnk | 0o777, data: Buffer.from('a.txt'), method: 8 },
    ],
    { zip64: true, end: { entries: 0xffff, entriesOnDisk: 0xffff, cdSize: 0xffffffff, cdOffset: 0xffffffff } },
  );
  return [await writerArchive(), plain, zip64];
}

const SIGS = [0x04034b50, 0x02014b50, 0x06054b50, 0x08074b50, 0x06064b50, 0x07064b50];

function signatures(b: Buffer): { at: number; sig: number }[] {
  const out: { at: number; sig: number }[] = [];
  for (let i = 0; i + 4 <= b.length; i++) {
    if (b[i] !== 0x50 || b[i + 1] !== 0x4b) continue;
    const s = b.readUInt32LE(i);
    if (SIGS.includes(s)) out.push({ at: i, sig: s });
  }
  return out;
}

function flip(rng: Rng, b: Buffer, from: number, to: number, n: number): void {
  for (let k = 0; k < n; k++) {
    const at = from + rng.int(Math.max(1, Math.min(to, b.length) - from));
    if (at < b.length) b[at] = rng.chance(0.5) ? b[at] ^ (1 << rng.int(8)) : rng.int(256);
  }
}

type Kind = 'flip-header' | 'flip-any' | 'truncate' | 'splice' | 'dup-central' | 'shift-offset' | 'flip-end';
const KINDS: Kind[] = ['flip-header', 'flip-any', 'truncate', 'splice', 'dup-central', 'shift-offset', 'flip-end'];

function mutate(rng: Rng, all: Buffer[]): { kind: Kind; bytes: Buffer } {
  const kind = rng.pick(KINDS);
  const base = Buffer.from(rng.pick(all));
  const sigs = signatures(base);
  const centrals = sigs.filter((s) => s.sig === 0x02014b50);
  const end = sigs.filter((s) => s.sig === 0x06054b50).pop();
  switch (kind) {
    case 'flip-header': {
      const s = rng.pick(sigs);
      flip(rng, base, s.at, s.at + 62, 1 + rng.int(4));
      return { kind, bytes: base };
    }
    case 'flip-any':
      flip(rng, base, 0, base.length, 1 + rng.int(8));
      return { kind, bytes: base };
    case 'truncate':
      return { kind, bytes: base.subarray(0, rng.int(base.length)) };
    case 'splice': {
      const other = rng.pick(all);
      return { kind, bytes: Buffer.concat([base.subarray(0, rng.int(base.length)), other.subarray(rng.int(other.length))]) };
    }
    case 'dup-central': {
      if (!centrals.length || !end) return { kind, bytes: base };
      const c = rng.pick(centrals).at;
      const len = 46 + base.readUInt16LE(c + 28) + base.readUInt16LE(c + 30) + base.readUInt16LE(c + 32);
      const rec = base.subarray(c, c + len);
      const out = Buffer.concat([base.subarray(0, c + len), rec, base.subarray(c + len)]);
      const e = end.at + len;
      if (out.readUInt16LE(e + 8) !== 0xffff) {
        out.writeUInt16LE(out.readUInt16LE(e + 8) + 1, e + 8);
        out.writeUInt16LE(out.readUInt16LE(e + 10) + 1, e + 10);
        out.writeUInt32LE(out.readUInt32LE(e + 12) + len, e + 12);
      }
      return { kind, bytes: out };
    }
    case 'shift-offset': {
      if (!centrals.length) return { kind, bytes: base };
      const c = rng.pick(centrals).at;
      const off = base.readUInt32LE(c + 42);
      const delta = (1 + rng.int(64)) * (rng.chance(0.5) ? -1 : 1);
      base.writeUInt32LE(Math.max(0, Math.min(0xfffffffe, off + delta)), c + 42);
      return { kind, bytes: base };
    }
    case 'flip-end': {
      if (!end) return { kind, bytes: base };
      flip(rng, base, end.at, end.at + 22, 1 + rng.int(3));
      return { kind, bytes: base };
    }
  }
}

describe.skipIf(skip)('the reader against 2 000 seeded mutations (spec §13.15 Reading) — cloud mode is Linux-only (spec §13)', () => {
  it('raises only ZipRefusals, never writes outside its folder, and does bounded work', { timeout: 180_000 }, async () => {
    const seed = 0x2f_7a11;
    const rng = makeRng(seed);
    const all = await bases();
    // the bases are valid
    for (const b of all) inspectZipBytes(b);
    const outcomes = new Map<string, number>();
    for (let i = 0; i < 2000; i++) {
      const { kind, bytes } = mutate(rng, all);
      const where = `seed ${seed}, mutation ${i} (${kind})`;
      const file = path.join(dir, `m${i}.zip`);
      await fsp.writeFile(file, bytes);
      let z;
      try {
        z = await openZip(file);
      } catch (err) {
        if (!(err instanceof ZipRefusal)) throw new Error(`${where}: openZip threw ${(err as Error).stack}`);
        outcomes.set(`open ${err.info.rule}`, (outcomes.get(`open ${err.info.rule}`) ?? 0) + 1);
        continue;
      }
      const box = path.join(dir, `box${i}`);
      const dest = path.join(box, 'dest');
      await fsp.mkdir(dest, { recursive: true });
      try {
        await extractEntries(z, z.entries, dest, { stripPrefix: '', maxBytes: 1 << 30 });
        outcomes.set('extracted', (outcomes.get('extracted') ?? 0) + 1);
      } catch (err) {
        if (!(err instanceof ZipRefusal)) throw new Error(`${where}: extract threw ${(err as Error).stack}`);
        outcomes.set(`read ${err.info.rule}`, (outcomes.get(`read ${err.info.rule}`) ?? 0) + 1);
      } finally {
        const s = readStats(z)!;
        await z.close();
        const declared = z.entries.reduce((n, e) => n + e.size, 0);
        if (s.maxOverrun > 1) throw new Error(`${where}: inflated ${s.maxOverrun} bytes past a declared size`);
        if (s.bytesInflated > 2 * (declared + z.entries.length)) throw new Error(`${where}: inflated ${s.bytesInflated} for ${declared} declared`);
        if (s.recordsParsed !== z.entries.length) throw new Error(`${where}: parsed ${s.recordsParsed} records for ${z.entries.length} entries`);
        if (s.localHeadersRead !== z.entries.length) throw new Error(`${where}: read ${s.localHeadersRead} local headers for ${z.entries.length} entries`);
        if (s.entriesRead > 2 * z.entries.length) throw new Error(`${where}: read ${s.entriesRead} entries for ${z.entries.length}`);
        if (s.bytesRead > 4 * bytes.length + 512 * 1024) throw new Error(`${where}: read ${s.bytesRead} bytes of a ${bytes.length}-byte file`);
      }
      const inBox = await fsp.readdir(box);
      if (inBox.length !== 1 || inBox[0] !== 'dest') throw new Error(`${where}: wrote outside its folder: ${inBox.join(', ')}`);
      await removeTree(box);
      await fsp.rm(file);
    }
    // the mutations reach both sides: refusals of many kinds, and archives that still extract
    expect(outcomes.get('extracted') ?? 0).toBeGreaterThan(20);
    expect([...outcomes.keys()].filter((k) => k.startsWith('open ')).length).toBeGreaterThan(5);
  });

  it('one CPU budget covers a full inspection of the largest base archive', async () => {
    const all = await bases();
    const largest = all.reduce((a, b) => (b.length > a.length ? b : a));
    const { ms } = cpuMs(() => inspectZipBytes(largest), { runs: 3 });
    // measured well under 1 ms
    expect(ms).toBeLessThan(10);
  });
});
