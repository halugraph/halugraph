/**
 * The gateway's receiver of a site archive (spec §13.13 "The gateway's receiver", "Wire format"). The stream comes from
 * a workspace, so every byte is hostile: this parser accepts the wire format and nothing else, and passes each file to
 * the site store's staging (`SiteStaging.add`) — **the received path is never handed to a file-system call here**;
 * the store writes `f/<n>` under names it makes up itself.
 *
 *   header  one JSON line ≤ 4096 bytes with its "\n": exactly {v, compile, files, bytes, pathBytes, skipped}
 *   file    u16 BE path length (1…1024) · the path (UTF-8) · u32 BE size · exactly size bytes     — N times
 *   end     u16 BE 0, then the end of the response
 *   abort   u16 BE 0xFFFF · u8 reason (1 = changed), then the end of the response
 *
 * Outcomes (`SiteReceiveResult`):
 * * `ok` — every declared file arrived, the counts (files, bytes, path bytes) equal the header's exactly, `index.html`
 *   is one of them, and the response ended right after the end marker;
 * * `refused-content` with a structured `SiteRefusal` (`SITE_REFUSAL_RULES`): `header` (a malformed or overlong header,
 *   a value out of range, another compile than the one asked for), `declared` (more files, bytes or path bytes than
 *   declared, a size that does not fit what is left, fewer at the end), `path-length` (a u16 in 1025…65534),
 *   `not-utf8` (a path a fatal decoder refuses; shown escaped), the path rule (`sitePathProblem`), the collisions
 *   (`duplicate`, `case`, `file-folder`), `no-index`, `trailing` (a byte after the end marker or the abort frame),
 *   `abort` (an unknown abort reason);
 * * `preview-link` — a body holds `.<preview_domain>` (ASCII, lower case, found across chunk borders) preceded by one of
 *   the user's current preview ids: an accident guard, not an adversary guard;
 * * `changed` — the abort frame with reason 1;
 * * `interrupted` — the stream ended or was reset between frames or inside one, without a violation;
 * * `timeout` — the header did not arrive within 60 s, the whole archive within `60 s + declared bytes ÷ 1 MiB/s` (at
 *   most 20 min) — both counted from the archive request (`since`, else the call), so time spent before the header
 *   line buys no more time for the rest —, or 15 s passed waiting for a byte (time the store spends writing does not
 *   count);
 * * `cancelled` — the operation's signal aborted (the body is destroyed, which stops the supervisor);
 * * `failed` — the staging refused a file (a full disk: `error.code` ENOSPC / EDQUOT), or consumed other than the size.
 *
 * Memory: only the header (≤ 4 KiB), one path (≤ 1 KiB), the scan's tail and the collision set (≤ 2 MiB of path bytes
 * plus its keys) are held; bodies stream to the staging with its backpressure.
 */
import type { Readable } from 'node:stream';
import { isCompileIdText } from '../../shared/compileIds';
import { MAX_SITE_PATH_BYTES, MAX_SITE_PATH_TOTAL_BYTES, SITE_INDEX_FILE, SitePathSet, escapeSitePath, sitePathProblem, type SiteRefusal } from '../../shared/sitePaths';
import type { SiteArchiveHeader, SiteStaging } from '../contracts';
import { MAX_SITE_HEADER_BYTES, SITE_ARCHIVE_VERSION } from '../workspace/protocol';

/** The time rules of spec §13.13 (tests lower them). */
export interface SiteReceiveTiming {
  /** The header must arrive within this long, and the whole archive gets it as a base (60 s). */
  baseMs: number;
  /** Declared bytes per second added to the deadline (1 MiB/s). */
  bytesPerSec: number;
  /** The whole archive's deadline never exceeds this (20 min). */
  maxMs: number;
  /** The longest wait for a byte (15 s). */
  idleMs: number;
}

export const SITE_RECEIVE_TIMING: Readonly<SiteReceiveTiming> = { baseMs: 60_000, bytesPerSec: 1024 * 1024, maxMs: 20 * 60_000, idleMs: 15_000 };

/** The most `skipped` a header may declare (display only). */
export const MAX_SITE_SKIPPED = 1_000_000;

export interface SiteReceiveProgress {
  files: number;
  totalFiles: number;
  bytes: number;
  totalBytes: number;
}

export interface SiteReceiveOptions {
  /** The archive body (hostile). Destroyed on a timeout, a cancel and a refusal. */
  body: Readable;
  /** Where the files go (`add` writes `f/<n>`; the path is only recorded). */
  staging: Pick<SiteStaging, 'add'>;
  /** The compile asked for: an id (the header must name it) or `latest`. */
  requested: string;
  maxFiles: number;
  maxBytes: number;
  /** The preview domain and the user's current preview ids (16 base32 characters each). */
  previewDomain: string;
  previewIds: readonly string[];
  signal?: AbortSignal;
  onProgress?: (p: SiteReceiveProgress) => void;
  timing?: Partial<SiteReceiveTiming>;
  /** `performance.now()` when the archive was asked for (default: this call): the deadlines count from it. */
  since?: number;
}

export type SiteReceiveResult =
  | { ok: true; header: SiteArchiveHeader }
  | { ok: false; code: 'refused-content' | 'too-large' | 'preview-link'; refusal: SiteRefusal }
  | { ok: false; code: 'changed' | 'interrupted' | 'timeout' | 'cancelled' }
  | { ok: false; code: 'failed'; error: unknown };

const HEADER_KEYS = ['v', 'compile', 'files', 'bytes', 'pathBytes', 'skipped'];
const EMPTY = Buffer.alloc(0);
const PREVIEW_ID_LENGTH = 16;

/** A violation of the format or a rule: ends the receive with its refusal. */
class Refused extends Error {
  constructor(readonly refusal: SiteRefusal) {
    super(refusal.rule);
  }
}

/** The stream ended early (without a violation). */
class Interrupted extends Error {}

/** Reading the stream failed (a reset, the workspace aborted it, the client's byte limit): `cause` says which. */
class StreamFailed extends Error {
  constructor(readonly reason: unknown) {
    super('the archive stream failed');
  }
}

const refuse = (rule: string, extra: Omit<SiteRefusal, 'code' | 'rule'> = {}): Refused => new Refused({ code: 'refused-content', rule, ...extra });

const isWhole = (v: unknown, min: number, max: number): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max;

/** The header line's JSON → the header, or a `header` refusal. */
function checkHeader(v: unknown, o: Pick<SiteReceiveOptions, 'requested' | 'maxFiles' | 'maxBytes'>): SiteArchiveHeader {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw refuse('header');
  const h = v as Record<string, unknown>;
  const keys = Object.keys(h);
  if (keys.length !== HEADER_KEYS.length || !HEADER_KEYS.every((k) => keys.includes(k))) throw refuse('header');
  if (h.v !== SITE_ARCHIVE_VERSION) throw refuse('header');
  if (!isCompileIdText(h.compile) || (o.requested !== 'latest' && h.compile !== o.requested)) throw refuse('header');
  if (!isWhole(h.files, 1, o.maxFiles) || !isWhole(h.bytes, 0, o.maxBytes) || !isWhole(h.pathBytes, 1, MAX_SITE_PATH_TOTAL_BYTES) || !isWhole(h.skipped, 0, MAX_SITE_SKIPPED)) {
    throw refuse('header');
  }
  return { v: 1, compile: h.compile, files: h.files, bytes: h.bytes, pathBytes: h.pathBytes, skipped: h.skipped };
}

/** Reads a hostile stream in exact pieces; `wait` wraps every pull of a chunk (the idle timer). */
class Reader {
  private readonly it: AsyncIterator<unknown>;
  private buf: Buffer = EMPTY;
  private off = 0;
  private done = false;

  constructor(
    body: Readable,
    private readonly wait: <T>(p: Promise<T>) => Promise<T>,
  ) {
    this.it = body[Symbol.asyncIterator]();
  }

  /** Bytes buffered and not read yet. */
  private get left(): number {
    return this.buf.length - this.off;
  }

  /** Pull one more chunk; false at the end of the stream. */
  private async pull(): Promise<boolean> {
    if (this.done) return false;
    let r: IteratorResult<unknown>;
    try {
      r = await this.wait(this.it.next());
    } catch (e) {
      throw new StreamFailed(e);
    }
    if (r.done) {
      this.done = true;
      return false;
    }
    const c = r.value;
    const chunk = Buffer.isBuffer(c) ? c : typeof c === 'string' ? Buffer.from(c) : Buffer.from(c as Uint8Array);
    this.buf = this.left > 0 ? Buffer.concat([this.buf.subarray(this.off), chunk]) : chunk;
    this.off = 0;
    return true;
  }

  /** Exactly `n` bytes (a small piece: a frame head, a path), or null when the stream ended first. */
  async take(n: number): Promise<Buffer | null> {
    while (this.left < n) if (!(await this.pull())) return null;
    const out = Buffer.from(this.buf.subarray(this.off, this.off + n));
    this.off += n;
    return out;
  }

  /** The header line (with "\n" ≤ `max` bytes) without its "\n"; `too-long`; null when the stream ended first. */
  async line(max: number): Promise<Buffer | 'too-long' | null> {
    for (;;) {
      const at = this.buf.indexOf(0x0a, this.off);
      if (at >= 0 && at - this.off + 1 <= max) {
        const out = Buffer.from(this.buf.subarray(this.off, at));
        this.off = at + 1;
        return out;
      }
      if (this.left >= max) return 'too-long';
      if (!(await this.pull())) return null;
    }
  }

  /** `n` body bytes as they arrive (slices of the chunks); throws `Interrupted` when the stream ends first. */
  async *body(n: number): AsyncGenerator<Buffer> {
    let left = n;
    while (left > 0) {
      if (this.left === 0 && !(await this.pull())) throw new Interrupted('the archive ended inside a file');
      const k = Math.min(left, this.left);
      const piece = this.buf.subarray(this.off, this.off + k);
      this.off += k;
      left -= k;
      yield piece;
    }
  }

  /** True when nothing follows (the response ended). */
  async atEnd(): Promise<boolean> {
    if (this.left > 0) return false;
    while (await this.pull()) if (this.left > 0) return false;
    return true;
  }
}

/** The preview-address scan of one file body (see the module header). */
class PreviewScan {
  private tail: Buffer = EMPTY;
  private readonly keep: number;

  constructor(
    private readonly needle: Buffer,
    private readonly ids: ReadonlySet<string>,
  ) {
    this.keep = PREVIEW_ID_LENGTH + needle.length - 1;
  }

  /**
   * The preview id found in `chunk` (with what came before it in this file), or null. Never copies the chunk: the
   * border (the tail and the chunk's first `keep` bytes) is searched in a small buffer, the rest in place — so a
   * 100 MB body makes no 100 MB of garbage.
   */
  feed(chunk: Buffer): string | null {
    if (chunk.length === 0) return null;
    const head = chunk.subarray(0, Math.min(chunk.length, this.keep));
    // the border: occurrences wholly inside the tail were looked at with the previous chunk
    const border = this.tail.length > 0 ? Buffer.concat([this.tail, head]) : head;
    const found = this.search(border, Math.max(0, this.tail.length - this.needle.length + 1)) ?? this.search(chunk, PREVIEW_ID_LENGTH);
    if (found !== null) return found;
    // what the next chunk needs: the last `keep` bytes of this file so far
    this.tail = chunk.length >= this.keep ? Buffer.from(chunk.subarray(chunk.length - this.keep)) : Buffer.from(border.subarray(Math.max(0, border.length - this.keep)));
    return null;
  }

  /** A hit in `hay` from `from` on whose 16 bytes before it are one of the ids (a hit with fewer before it: skipped). */
  private search(hay: Buffer, from: number): string | null {
    let i = hay.indexOf(this.needle, from);
    while (i >= 0) {
      if (i >= PREVIEW_ID_LENGTH) {
        const id = hay.toString('latin1', i - PREVIEW_ID_LENGTH, i);
        if (this.ids.has(id)) return id;
      }
      i = hay.indexOf(this.needle, i + 1);
    }
    return null;
  }
}

/** Receive one site archive into `o.staging` (see the module header). Never throws. */
export async function receiveSite(o: SiteReceiveOptions): Promise<SiteReceiveResult> {
  const timing = { ...SITE_RECEIVE_TIMING, ...o.timing };
  const domain = o.previewDomain.trim().toLowerCase().replace(/\.$/, '');
  const ids = new Set(o.previewIds.filter((id) => id.length === PREVIEW_ID_LENGTH));
  const needle = domain !== '' && ids.size > 0 ? Buffer.from(`.${domain}`, 'latin1') : null;

  let stop: 'timeout' | 'cancelled' | null = null;
  let preview: { path: string; id: string } | null = null;
  /** What went wrong reading a body inside the staging (the staging may wrap the error it rejects with). */
  let readError: unknown = null;
  let ended = false;
  const halt = (why: 'timeout' | 'cancelled'): void => {
    if (stop === null) stop = why;
    o.body.destroy();
  };
  // both deadlines count from the archive request: the time until the header line is part of the whole archive's
  const t0 = o.since ?? performance.now();
  const left = (ms: number): number => Math.max(0, ms - (performance.now() - t0));
  let deadline = setTimeout(() => halt('timeout'), left(timing.baseMs));
  let idle: NodeJS.Timeout | undefined;
  const onAbort = (): void => halt('cancelled');
  if (o.signal?.aborted) halt('cancelled');
  o.signal?.addEventListener('abort', onAbort, { once: true });
  // the idle timer runs only while waiting for the workspace, never while the store writes
  const wait = async <T>(p: Promise<T>): Promise<T> => {
    idle = setTimeout(() => halt('timeout'), timing.idleMs);
    try {
      return await p;
    } finally {
      clearTimeout(idle);
    }
  };
  const reader = new Reader(o.body, wait);

  try {
    if (stop) throw new Interrupted('stopped');
    const line = await reader.line(MAX_SITE_HEADER_BYTES);
    if (line === null) throw new Interrupted('the archive ended inside its header');
    if (line === 'too-long') throw refuse('header');
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(line));
    } catch {
      throw refuse('header');
    }
    const header = checkHeader(parsed, o);
    clearTimeout(deadline);
    const total = Math.min(timing.maxMs, timing.baseMs + (header.bytes / timing.bytesPerSec) * 1000);
    deadline = setTimeout(() => halt('timeout'), left(total));

    const set = new SitePathSet();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let files = 0;
    let bytes = 0;
    let pathBytes = 0;
    let index = false;
    const progress = () => o.onProgress?.({ files, totalFiles: header.files, bytes, totalBytes: header.bytes });
    for (;;) {
      const head = await reader.take(2);
      if (head === null) throw new Interrupted('the archive ended between files');
      const len = head.readUInt16BE(0);
      if (len === 0) {
        if (files !== header.files || bytes !== header.bytes || pathBytes !== header.pathBytes) throw refuse('declared', { count: files, bytes });
        if (!index) throw refuse('no-index');
        if (!(await reader.atEnd())) throw refuse('trailing');
        ended = true;
        return { ok: true, header };
      }
      if (len === 0xffff) {
        const reason = await reader.take(1);
        if (reason === null) throw new Interrupted('the archive ended inside its abort frame');
        if (!(await reader.atEnd())) throw refuse('trailing');
        ended = true;
        if (reason[0] !== 1) throw refuse('abort');
        return { ok: false, code: 'changed' };
      }
      if (len > MAX_SITE_PATH_BYTES) throw refuse('path-length');
      if (files >= header.files) throw refuse('declared');
      const raw = await reader.take(len);
      if (raw === null) throw new Interrupted('the archive ended inside a path');
      pathBytes += len;
      if (pathBytes > header.pathBytes) throw refuse('declared');
      let path: string;
      try {
        path = decoder.decode(raw);
      } catch {
        throw refuse('not-utf8', { path: escapeSitePath(raw) });
      }
      const rule = sitePathProblem(path);
      if (rule) throw refuse(rule, { path });
      const hit = set.add(path);
      if (hit) throw refuse(hit.rule, { path: hit.path, other: hit.other });
      if (path === SITE_INDEX_FILE) index = true;
      const sizeBytes = await reader.take(4);
      if (sizeBytes === null) throw new Interrupted('the archive ended inside a file head');
      const size = sizeBytes.readUInt32BE(0);
      if (size > header.bytes - bytes) throw refuse('declared');
      const scan = needle ? new PreviewScan(needle, ids) : null;
      let delivered = 0;
      const body = async function* (): AsyncGenerator<Buffer> {
        try {
          for await (const piece of reader.body(size)) {
            const found = scan?.feed(piece) ?? null;
            if (found !== null) {
              preview = { path, id: found };
              throw new Error('the file holds a private preview address');
            }
            delivered += piece.length;
            bytes += piece.length;
            progress();
            yield piece;
          }
        } catch (e) {
          if (e instanceof Interrupted || e instanceof StreamFailed) readError = e;
          throw e;
        }
      };
      await o.staging.add(path, size, body());
      if (delivered !== size) throw new Error(`the staging took ${delivered} of ${size} bytes of a file`);
      files++;
      progress();
    }
  } catch (e) {
    if (!ended) o.body.destroy();
    if (stop === 'cancelled') return { ok: false, code: 'cancelled' };
    if (stop === 'timeout') return { ok: false, code: 'timeout' };
    const found = preview as { path: string; id: string } | null;
    if (found) return { ok: false, code: 'preview-link', refusal: { code: 'preview-link', rule: 'preview-address', path: found.path, other: `${found.id}.${domain}` } };
    if (e instanceof Refused) return { ok: false, code: e.refusal.code === 'too-large' ? 'too-large' : 'refused-content', refusal: e.refusal };
    const read = readError ?? (e instanceof Interrupted || e instanceof StreamFailed ? e : null);
    if (read instanceof StreamFailed) {
      // the client's byte limit: more than any archive within the limits can hold
      const r = read.reason as { code?: unknown; status?: unknown } | null;
      if (r?.code === 'too-large' && r.status === 502) return { ok: false, code: 'refused-content', refusal: { code: 'refused-content', rule: 'declared' } };
      return { ok: false, code: 'interrupted' };
    }
    if (read instanceof Interrupted) return { ok: false, code: 'interrupted' };
    // the staging refused a file (a full disk, a store fault) or took another number of bytes
    return { ok: false, code: 'failed', error: e };
  } finally {
    clearTimeout(deadline);
    clearTimeout(idle);
    o.signal?.removeEventListener('abort', onAbort);
  }
}
