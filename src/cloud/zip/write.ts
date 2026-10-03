/**
 * *(M7, zip; spec §13.15 The format)* The streaming `.zip` writer of Download .zip (`projectZip.ts` drives it):
 *
 * - `output` is a byte stream with backpressure: `add` waits whenever the consumer is behind, and pulls the entry's
 *   source one chunk at a time, so a paused consumer stops the source's reads (at most a few highWaterMarks ahead).
 * - Each entry: a local header (bit 3; bit 11 only when the name has a byte over 0x7f; version made by Unix 6.3,
 *   needed 20; the DOS time in UTC and the 0x5455 field), its data (method 8, raw deflate at `level` (6), or 0 —
 *   stored — for folders, links, empty files and the names `storeByName` lists), then a data descriptor with its
 *   signature. Then `finish`: the central directory and the end record, plus the zip64 end record and its locator
 *   (with 0xFFFF / 0xFFFFFFFF in the classic end record) above 65 535 entries.
 * - It refuses (rejects, and destroys `output` — an internal error that cuts the download, never a wrong file): a
 *   name `nameProblem` refuses, a folder name without the trailing `/` (or a file / link name with one), a name
 *   written already, an entry below a link or a file entry, and anything that would need a zip64 extra field (a
 *   local header at or past 4 GiB − 1, an entry of 4 GiB − 1 bytes or more, a central directory past it). A source
 *   that fails also cuts it.
 * - `abort(err)` destroys `output` with `err` and the running source; no end record is ever written after it, so
 *   a cut download is never a valid `.zip`.
 *
 * The writer yields to the event loop at least once per MiB written, so a fast source and a fast consumer never keep
 * the supervisor's event loop to themselves.
 *
 * `createZipWriterWith(o, hooks)` is the same writer with test hooks on its counters (`startOffset`,
 * `maxEntryBytes`): the 4 GiB rules are tested without 4 GiB of data.
 */
import { Readable } from 'node:stream';
import zlib from 'node:zlib';
import { crc32 } from './crc32';
import {
  FLAG,
  MAX16,
  MAX32,
  VERSION_MADE_BY,
  VERSION_NEEDED,
  centralRecord,
  dataDescriptor,
  dosDateTime,
  endRecord,
  externalAttributes,
  localHeader,
  storeByName,
  timestampExtra,
  zip64EndRecord,
  zip64Locator,
} from './format';
import { nameProblem } from './names';
import type { CreateZipWriter, ZipWriteEntry, ZipWriter, ZipWriterOptions } from './types';

export interface ZipWriterHooks {
  /** The offset the first local header is counted at (default 0). */
  startOffset?: number;
  /** The largest size / compressed size of one entry (default 0xFFFFFFFE: 0xFFFFFFFF means zip64). */
  maxEntryBytes?: number;
}

interface Rec {
  name: Buffer;
  flags: number;
  method: number;
  time: number;
  date: number;
  crc: number;
  csize: number;
  size: number;
  externalAttr: number;
  offset: number;
  extra: Buffer;
}

const NON_ASCII = /[^\u0000-\u007f]/; // eslint-disable-line no-control-regex
const CHUNK = 64 * 1024;
/** At least one event-loop turn per this many bytes written. */
const YIELD_BYTES = 1024 * 1024;
const EMPTY = Buffer.alloc(0);

function writerError(message: string): Error {
  return new Error(`zip writer: ${message}`);
}

async function* bufferChunks(b: Buffer): AsyncGenerator<Buffer> {
  for (let i = 0; i < b.length; i += CHUNK) yield b.subarray(i, i + CHUNK);
}

/** Resolves on `drain`, rejects when the stream errors or closes first. */
function drained(s: NodeJS.WritableStream & NodeJS.EventEmitter): Promise<void> {
  return new Promise((resolve, reject) => {
    const done = (err?: unknown) => {
      s.off('drain', onDrain);
      s.off('error', onError);
      s.off('close', onClose);
      if (err) reject(err);
      else resolve();
    };
    const onDrain = () => done();
    const onError = (err: unknown) => done(err);
    const onClose = () => done(writerError('the deflate stream closed'));
    s.on('drain', onDrain);
    s.on('error', onError);
    s.on('close', onClose);
  });
}

export function createZipWriterWith(o: ZipWriterOptions = {}, hooks: ZipWriterHooks = {}): ZipWriter {
  const level = o.level ?? 6;
  const maxEntry = hooks.maxEntryBytes ?? MAX32 - 1;
  let offset = hooks.startOffset ?? 0;
  let written = 0;
  const records: Rec[] = [];
  /** Entries written, by name without the trailing `/`. */
  const kinds = new Map<string, 'file' | 'dir' | 'link'>();
  /** Folders implied by the names written. */
  const implied = new Set<string>();
  let failed: Error | null = null;
  let finished = false;
  let queue: Promise<unknown> = Promise.resolve();
  let waiter: { resolve: () => void; reject: (e: Error) => void } | null = null;
  /** The running entry's source and deflate stream (destroyed on failure). */
  let current: { source?: AsyncIterator<unknown> & { return?: () => unknown }; readable?: Readable; deflate?: zlib.DeflateRaw } | null = null;

  const output = new Readable({
    highWaterMark: CHUNK,
    read() {
      const w = waiter;
      waiter = null;
      w?.resolve();
    },
    destroy(err, cb) {
      fail(err ?? writerError('the output was closed'));
      cb(err);
    },
  });

  function fail(err: Error): void {
    if (failed) return;
    failed = err;
    const w = waiter;
    waiter = null;
    w?.reject(err);
    if (current) {
      current.readable?.destroy();
      current.deflate?.destroy();
      void Promise.resolve(current.source?.return?.()).catch(() => undefined);
    }
  }

  function abort(err: Error): void {
    fail(err);
    if (!output.destroyed) output.destroy(err);
  }

  let sinceYield = 0;
  async function emit(buf: Buffer): Promise<void> {
    if (failed) throw failed;
    if (buf.length === 0) return;
    offset += buf.length;
    written += buf.length;
    sinceYield += buf.length;
    if (!output.push(buf)) {
      await new Promise<void>((resolve, reject) => {
        waiter = { resolve, reject };
      });
    }
    if (sinceYield >= YIELD_BYTES) {
      // a source and a consumer in memory would otherwise keep the event loop to themselves (a consumer's demand
      // can arrive by process.nextTick, without an event-loop turn)
      sinceYield = 0;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    if (failed) throw failed;
  }

  function checkName(e: ZipWriteEntry): string {
    const isDir = e.kind === 'dir';
    if (e.kind !== 'dir' && e.kind !== 'file' && e.kind !== 'link') throw writerError('unknown entry kind');
    if (isDir !== e.name.endsWith('/')) throw writerError(isDir ? 'a folder name must end with "/"' : 'a file or link name must not end with "/"');
    const rule = nameProblem(e.name);
    if (rule) throw writerError(`unsafe name (${rule})`);
    const key = isDir ? e.name.slice(0, -1) : e.name;
    if (kinds.has(key) || (!isDir && implied.has(key))) throw writerError('the name is written already');
    for (let i = key.indexOf('/'); i !== -1; i = key.indexOf('/', i + 1)) {
      const k = kinds.get(key.slice(0, i));
      if (k !== undefined && k !== 'dir') throw writerError('an entry below a link or a file');
    }
    return key;
  }

  function remember(key: string, kind: 'file' | 'dir' | 'link'): void {
    kinds.set(key, kind);
    for (let i = key.lastIndexOf('/'); i > 0; i = key.lastIndexOf('/', i - 1)) {
      const anc = key.slice(0, i);
      if (implied.has(anc)) break;
      implied.add(anc);
    }
  }

  async function addEntry(e: ZipWriteEntry): Promise<{ crc: number; size: number; compressedSize: number }> {
    const key = checkName(e);
    if (e.kind === 'dir' && e.data !== undefined) throw writerError('a folder has no content');
    if (e.kind === 'link' && e.data === undefined) throw writerError('a link needs its target');
    if (offset >= MAX32) throw writerError('the entry would start at 4 GiB (it needs zip64)');

    // the source, its first chunk read before the header: an empty file is stored
    let iter: AsyncIterator<unknown> | null = null;
    let readable: Readable | undefined;
    if (e.data instanceof Readable) {
      readable = e.data;
      iter = readable[Symbol.asyncIterator]();
    } else if (Buffer.isBuffer(e.data) && e.data.length > 0) iter = bufferChunks(e.data);
    current = { source: iter ?? undefined, readable };
    let first: IteratorResult<unknown> = iter ? await iter.next() : { done: true, value: undefined };
    if (failed) throw failed;
    const empty = first.done === true;
    const method: 0 | 8 = e.kind === 'file' && !empty && !(e.store ?? storeByName(e.name)) ? 8 : 0;

    const name = Buffer.from(e.name, 'utf8');
    const flags = FLAG.descriptor | (NON_ASCII.test(e.name) ? FLAG.utf8 : 0);
    const { date, time } = dosDateTime(e.mtime);
    const extra = timestampExtra(e.mtime);
    const headerOffset = offset;
    remember(key, e.kind);
    await emit(localHeader({ versionNeeded: VERSION_NEEDED, flags, method, time, date, crc: 0, csize: 0, size: 0, name, extra }));

    let crc = 0;
    let size = 0;
    let csize = 0;
    const account = (chunk: Buffer): void => {
      size += chunk.length;
      if (size > maxEntry) throw writerError('the entry reached 4 GiB (it needs zip64)');
      crc = crc32(chunk, crc);
    };
    const asBuffer = (v: unknown): Buffer => (Buffer.isBuffer(v) ? v : typeof v === 'string' ? Buffer.from(v) : Buffer.from(v as Uint8Array));

    if (iter && method === 0) {
      for (; !first.done; first = await iter.next()) {
        const chunk = asBuffer(first.value);
        account(chunk);
        csize += chunk.length;
        await emit(chunk);
      }
    } else if (iter) {
      const d = zlib.createDeflateRaw({ level });
      current.deflate = d;
      const src = iter;
      let feedErr: unknown = null;
      const feeding = (async () => {
        for (let r = first; !r.done; r = await src.next()) {
          const chunk = asBuffer(r.value);
          account(chunk);
          if (!d.write(chunk)) await drained(d);
        }
        d.end();
      })().catch((err: unknown) => {
        feedErr = err;
        d.destroy(err instanceof Error ? err : new Error(String(err)));
      });
      try {
        for await (const out of d as AsyncIterable<Buffer>) {
          csize += out.length;
          if (csize > maxEntry) throw writerError('the entry reached 4 GiB compressed (it needs zip64)');
          await emit(out);
        }
      } catch (err) {
        await feeding;
        throw feedErr ?? err;
      }
      await feeding;
      if (feedErr) throw feedErr;
    }
    if (failed) throw failed;
    current = null;
    await emit(dataDescriptor(crc, csize, size));
    records.push({ name, flags, method, time, date, crc, csize, size, externalAttr: externalAttributes(e.kind, e.kind === 'file' && e.executable === true), offset: headerOffset, extra });
    return { crc, size, compressedSize: csize };
  }

  async function finishNow(): Promise<{ entries: number; bytes: number }> {
    if (finished) throw writerError('finish was called already');
    finished = true;
    const cdOffset = offset;
    if (cdOffset >= MAX32) throw writerError('the central directory would start at 4 GiB (it needs zip64)');
    let cdSize = 0;
    let batch: Buffer[] = [];
    let batchBytes = 0;
    for (const r of records) {
      const b = centralRecord({
        versionMadeBy: VERSION_MADE_BY,
        versionNeeded: VERSION_NEEDED,
        flags: r.flags,
        method: r.method,
        time: r.time,
        date: r.date,
        crc: r.crc,
        csize: r.csize,
        size: r.size,
        name: r.name,
        extra: r.extra,
        comment: EMPTY,
        diskStart: 0,
        internalAttr: 0,
        externalAttr: r.externalAttr,
        offset: r.offset,
      });
      cdSize += b.length;
      batch.push(b);
      batchBytes += b.length;
      if (batchBytes >= CHUNK) {
        await emit(Buffer.concat(batch));
        batch = [];
        batchBytes = 0;
      }
    }
    if (batch.length) await emit(Buffer.concat(batch));
    if (cdSize >= MAX32) throw writerError('the central directory reached 4 GiB (it needs zip64)');
    const n = records.length;
    if (n > MAX16) {
      const end64 = offset;
      await emit(Buffer.concat([zip64EndRecord({ entries: n, cdSize, cdOffset }), zip64Locator(end64), endRecord({ disk: 0, cdDisk: 0, entriesOnDisk: MAX16, entries: MAX16, cdSize: MAX32, cdOffset: MAX32, comment: EMPTY })]));
    } else {
      await emit(endRecord({ disk: 0, cdDisk: 0, entriesOnDisk: n, entries: n, cdSize, cdOffset, comment: EMPTY }));
    }
    output.push(null);
    return { entries: n, bytes: written };
  }

  /** Runs `fn` after the calls before it; a failure aborts the writer. */
  function serial<T>(fn: () => Promise<T>): Promise<T> {
    const p = queue.then(async () => {
      if (failed) throw failed;
      try {
        return await fn();
      } catch (err) {
        const e = err instanceof Error ? err : new Error(String(err));
        abort(e);
        throw failed ?? e;
      }
    });
    queue = p.catch(() => undefined);
    return p;
  }

  return {
    output,
    add: (e) =>
      serial(() => {
        if (finished) throw writerError('add after finish');
        return addEntry(e);
      }),
    finish: () => serial(finishNow),
    abort,
  };
}

export const createZipWriter: CreateZipWriter = (o) => createZipWriterWith(o);
