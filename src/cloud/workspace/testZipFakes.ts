/**
 * *(M7, zip)* Test-only stand-ins for the codec (`src/cloud/zip/`), so the workspace's download and import are tested
 * without it (never imported by product code). WP-2b adds the same tests with the real writer, reader and extractor
 * (`unpackOracle`).
 *
 * - `materializingWriter(dest)`: a `ZipWriter` whose entries are written into `dest` as files, folders and links (the
 *   entries' names relative to it, so `dest/<stem>/…`), and whose `output` carries each entry's name and data (bytes
 *   for backpressure). It records the entries in order, refuses a name with `..`, aborts like the real writer (pending
 *   `add` rejects, `output` destroyed, no end).
 * - `fakeZip(entries)`: an `OpenedZip` over in-memory entries; `fakeExtract`: an `ExtractEntries` that writes them.
 * - `zipFromFolder(dir, prefix)`: the entries of a folder (a repository's `.git` too) as a `fakeZip`'s input.
 * - `deltaBombPack()`: a git pack of about 16 KiB whose one delta declares almost 4 GiB (the history import's bomb).
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import zlib from 'node:zlib';
import type { ExtractEntries, OpenedZip, ZipEntry, ZipWriteEntry, ZipWriter } from '../zip/types';

export interface WrittenEntry {
  name: string;
  kind: 'file' | 'dir' | 'link';
  executable: boolean;
  store?: boolean;
  size: number;
}

async function readAll(data: Readable | Buffer | undefined, onChunk: (c: Buffer) => Promise<void>): Promise<number> {
  if (data === undefined) return 0;
  if (Buffer.isBuffer(data)) {
    await onChunk(data);
    return data.length;
  }
  let n = 0;
  for await (const c of data) {
    const b = c as Buffer;
    n += b.length;
    await onChunk(b);
  }
  return n;
}

export function materializingWriter(dest: string, o: { highWaterMark?: number } = {}): ZipWriter & { written: WrittenEntry[]; finished: boolean; aborted: Error | null } {
  const output = new PassThrough({ highWaterMark: o.highWaterMark ?? 16 * 1024 });
  const written: WrittenEntry[] = [];
  let aborted: Error | null = null;
  let finished = false;
  const push = async (b: Buffer): Promise<void> => {
    if (aborted) throw aborted;
    if (!output.write(b)) {
      await new Promise<void>((resolve, reject) => {
        const onDrain = (): void => {
          output.off('close', onClose);
          resolve();
        };
        const onClose = (): void => {
          output.off('drain', onDrain);
          reject(aborted ?? new Error('the output closed'));
        };
        output.once('drain', onDrain);
        output.once('close', onClose);
      });
    }
    if (aborted) throw aborted;
  };
  const w = {
    output,
    written,
    get finished() {
      return finished;
    },
    get aborted() {
      return aborted;
    },
    async add(e: ZipWriteEntry) {
      if (aborted) throw aborted;
      if (finished) throw new Error('add after finish');
      if (e.name.split('/').some((s) => s === '..' || s === '.') || e.name.startsWith('/')) throw new Error(`unsafe name ${e.name}`);
      const target = path.join(dest, ...e.name.replace(/\/$/, '').split('/'));
      await push(Buffer.from(`${e.kind} ${e.name}\n`));
      let size = 0;
      if (e.kind === 'dir') await fsp.mkdir(target, { recursive: true });
      else if (e.kind === 'link') {
        const chunks: Buffer[] = [];
        size = await readAll(e.data, async (c) => void chunks.push(c));
        await fsp.mkdir(path.dirname(target), { recursive: true });
        await fsp.symlink(Buffer.concat(chunks).toString('utf8'), target);
      } else {
        await fsp.mkdir(path.dirname(target), { recursive: true });
        const fh = await fsp.open(target, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, e.executable ? 0o755 : 0o644);
        try {
          size = await readAll(e.data, async (c) => {
            await fh.write(c);
            await push(c);
          });
        } finally {
          await fh.close();
        }
        await fsp.chmod(target, e.executable ? 0o755 : 0o644);
      }
      written.push({ name: e.name, kind: e.kind, executable: e.executable === true, ...(e.store !== undefined ? { store: e.store } : {}), size });
      return { crc: 0, size, compressedSize: size };
    },
    async finish() {
      if (aborted) throw aborted;
      finished = true;
      await push(Buffer.from('END\n'));
      output.end();
      return { entries: written.length, bytes: 0 };
    },
    abort(err: Error) {
      if (aborted || finished) return;
      aborted = err;
      output.destroy(err);
    },
  };
  return w;
}

// ---------------------------------------------------------------------------
// A fake opened .zip (the import's input)
// ---------------------------------------------------------------------------

export interface FakeEntry {
  name: string;
  kind?: 'file' | 'dir' | 'link';
  data?: Buffer | string;
  executable?: boolean;
  /** Default true. */
  unixMode?: boolean;
}

export function fakeZip(list: readonly FakeEntry[], o: { warnings?: OpenedZip['warnings'] } = {}): OpenedZip & { reads: string[]; closed: boolean } {
  const data = new Map<ZipEntry, Buffer>();
  const entries: ZipEntry[] = list.map((f, i) => {
    const kind = f.kind ?? (f.name.endsWith('/') ? 'dir' : 'file');
    const bytes = Buffer.from(f.data ?? '');
    const e: ZipEntry = { name: f.name, raw: Buffer.from(f.name), kind, executable: f.executable === true, unixMode: f.unixMode !== false, method: 0, crc32: 0, compressedSize: bytes.length, size: bytes.length, offset: i * 100 };
    data.set(e, bytes);
    return e;
  });
  const z = {
    entries,
    warnings: o.warnings ?? [],
    reads: [] as string[],
    closed: false,
    read(e: ZipEntry) {
      z.reads.push(e.name);
      return Readable.from([data.get(e) ?? Buffer.alloc(0)]);
    },
    async readBuffer(e: ZipEntry, max: number) {
      z.reads.push(e.name);
      const b = data.get(e) ?? Buffer.alloc(0);
      if (b.length > max) throw new Error(`${e.name} is larger than ${max} bytes`);
      return b;
    },
    async close() {
      z.closed = true;
    },
  };
  return z;
}

/** Writes the entries like the real extractor (folders, files, links; modes 0644 / 0755; `executableFor` for mode-less files). */
export const fakeExtract: ExtractEntries = async (zip, entries, dest, o) => {
  let files = 0;
  let bytes = 0;
  const rel = (e: ZipEntry): string => e.name.slice(o.stripPrefix.length).replace(/\/$/, '');
  const order = { dir: 0, file: 1, link: 2 } as const;
  for (const e of [...entries].sort((a, b) => order[a.kind] - order[b.kind])) {
    const r = rel(e);
    if (r === '') continue;
    const target = path.join(dest, ...r.split('/'));
    if (e.kind === 'dir') {
      await fsp.mkdir(target, { recursive: true });
      continue;
    }
    await fsp.mkdir(path.dirname(target), { recursive: true });
    const buf = await zip.readBuffer(e, Number.MAX_SAFE_INTEGER);
    if (e.kind === 'link') {
      await fsp.symlink(buf.toString('utf8'), target);
      continue;
    }
    const exec = e.unixMode ? e.executable : (o.executableFor?.(e, r) ?? false);
    await fsp.writeFile(target, buf, { flag: 'wx', mode: exec ? 0o755 : 0o644 });
    await fsp.chmod(target, exec ? 0o755 : 0o644);
    files++;
    bytes += buf.length;
    if (bytes > o.maxBytes) throw new Error('too many bytes');
  }
  return { files, bytes };
};

/** Every file, folder and link below `dir` as `FakeEntry`s named `<prefix><rel>` (folders end in `/`), in byte order. */
export async function zipFromFolder(dir: string, prefix = ''): Promise<FakeEntry[]> {
  const out: FakeEntry[] = [];
  const walk = async (rel: string): Promise<void> => {
    const names = (await fsp.readdir(path.join(dir, rel))).sort();
    for (const name of names) {
      const r = rel ? `${rel}/${name}` : name;
      const abs = path.join(dir, r);
      const st = await fsp.lstat(abs);
      if (st.isDirectory()) {
        out.push({ name: `${prefix}${r}/`, kind: 'dir' });
        await walk(r);
      } else if (st.isSymbolicLink()) out.push({ name: `${prefix}${r}`, kind: 'link', data: await fsp.readlink(abs) });
      else if (st.isFile()) out.push({ name: `${prefix}${r}`, kind: 'file', data: await fsp.readFile(abs), executable: (st.mode & 0o111) !== 0 });
    }
  };
  await walk('');
  return out;
}

// ---------------------------------------------------------------------------
// History bombs
// ---------------------------------------------------------------------------

/**
 * A pack of two objects: a blob of 16 MiB of zeros and a ref-delta on it of 256 copy instructions (16 MiB − 1 each)
 * that declares a result of almost 4 GiB — about 16 KiB on the wire. Resolving it needs a 4 GiB buffer.
 */
export function deltaBombPack(): Buffer {
  const header = (type: number, size: number): Buffer => {
    const out: number[] = [];
    let c = (type << 4) | (size & 0x0f);
    let rest = Math.floor(size / 16);
    while (rest > 0) {
      out.push(c | 0x80);
      c = rest & 0x7f;
      rest = Math.floor(rest / 128);
    }
    out.push(c);
    return Buffer.from(out);
  };
  const varint = (v: number): Buffer => {
    const out: number[] = [];
    do {
      let b = v % 128;
      v = Math.floor(v / 128);
      if (v > 0) b |= 0x80;
      out.push(b);
    } while (v > 0);
    return Buffer.from(out);
  };
  const blob = Buffer.alloc(16 * 1024 * 1024);
  const blobId = createHash('sha1').update(Buffer.concat([Buffer.from(`blob ${blob.length}\0`), blob])).digest();
  const copies = Array.from({ length: 256 }, () => Buffer.from([0x80 | 0x10 | 0x20 | 0x40, 0xff, 0xff, 0xff]));
  const delta = Buffer.concat([varint(blob.length), varint(256 * 0xffffff), ...copies]);
  const head = Buffer.alloc(12);
  head.write('PACK', 0);
  head.writeUInt32BE(2, 4);
  head.writeUInt32BE(2, 8);
  const body = Buffer.concat([head, header(3, blob.length), zlib.deflateSync(blob), header(7, delta.length), blobId, zlib.deflateSync(delta)]);
  return Buffer.concat([body, createHash('sha1').update(body).digest()]);
}
