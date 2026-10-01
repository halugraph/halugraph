/**
 * Byte-stream helpers of the terminal sessions (spec §11). Pure (Buffers only).
 *
 *  - `Utf8Splitter`: PTY output → WebSocket frames that never split a multi-byte UTF-8 character (an
 *    incomplete trailing sequence is held back until the next chunk; invalid bytes are passed on, never
 *    held forever). The browser decodes a stream anyway — this keeps every frame valid on its own
 *    (replay chunks, logs, tests).
 *  - `OscTitleParser`: window titles from `ESC ] 0 ; t BEL|ST` and `ESC ] 2 ; t BEL|ST`, fed chunk by
 *    chunk (sequences may be split anywhere). Overlong (> 4 KiB) or aborted (CAN / SUB / a new ESC
 *    sequence) titles are dropped. 8-bit C1 OSC (0x9d) is not recognised: in UTF-8 it is a continuation byte.
 *  - `ReplayBuffer`: the last `limit` bytes of output (default ~1 MiB, sessions.ts), trimmed so it never
 *    starts inside a character; `chunks(max)` frames it for the replay (never splitting a character).
 *  - `sanitizeTitle`: control / bidi characters out, trimmed, at most MAX_TITLE_LENGTH UTF-16 units
 *    (never half a surrogate pair).
 */

/** Longest title kept (UTF-16 code units). */
export const MAX_TITLE_LENGTH = 200;
/** Longest OSC payload collected (bytes); longer sequences are skipped. */
const MAX_OSC_BYTES = 4096;

const isContinuation = (b: number) => (b & 0xc0) === 0x80;

/** Length of the UTF-8 sequence a lead byte starts, or 0 when it is not a valid lead byte. */
function sequenceLength(lead: number): number {
  if (lead < 0x80) return 1;
  if (lead >= 0xc2 && lead <= 0xdf) return 2;
  if (lead >= 0xe0 && lead <= 0xef) return 3;
  if (lead >= 0xf0 && lead <= 0xf4) return 4;
  return 0;
}

/** Number of bytes at the end of `buf` that form an incomplete (but so far valid) UTF-8 sequence. */
function incompleteTail(buf: Buffer): number {
  const n = buf.length;
  for (let back = 1; back <= Math.min(3, n); back++) {
    const b = buf[n - back];
    if (isContinuation(b)) continue;
    const len = sequenceLength(b);
    return len > back ? back : 0;
  }
  return 0;
}

/** The first character start at or after `offset` (skips at most 3 continuation bytes). */
export function utf8Boundary(buf: Buffer, offset: number): number {
  let p = Math.min(Math.max(0, offset), buf.length);
  for (let skipped = 0; p < buf.length && skipped < 3 && isContinuation(buf[p]); skipped++) p++;
  return p;
}

/** Splits a byte stream into chunks of whole UTF-8 characters (see the module header). */
export class Utf8Splitter {
  private held: Buffer = Buffer.alloc(0);

  /** Bytes currently held back. */
  get pending(): number {
    return this.held.length;
  }

  /** The complete characters of held + chunk; an incomplete trailing sequence is kept for the next call. */
  push(chunk: Buffer): Buffer {
    const buf = this.held.length ? Buffer.concat([this.held, chunk]) : chunk;
    const keep = incompleteTail(buf);
    this.held = keep ? Buffer.from(buf.subarray(buf.length - keep)) : Buffer.alloc(0);
    return keep ? buf.subarray(0, buf.length - keep) : buf;
  }

  /** Whatever is held back (the stream ended). */
  flush(): Buffer {
    const out = this.held;
    this.held = Buffer.alloc(0);
    return out;
  }
}

/** Control characters, C1, bidi overrides / isolates → removed from titles. */
// eslint-disable-next-line no-control-regex
const TITLE_STRIP = /[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g;

/** A title safe to show in a tab (see the module header). */
export function sanitizeTitle(raw: string): string {
  let t = raw.replace(TITLE_STRIP, '').trim();
  if (t.length > MAX_TITLE_LENGTH) {
    t = t.slice(0, MAX_TITLE_LENGTH);
    const last = t.charCodeAt(t.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) t = t.slice(0, -1);
  }
  return t;
}

const enum OscState {
  Ground,
  Esc,
  Osc,
  OscEsc,
  Skip,
  SkipEsc,
}

/** Streaming OSC 0 / 2 title parser (see the module header). */
export class OscTitleParser {
  private state = OscState.Ground;
  private bytes: number[] = [];

  /** Feed a chunk; returns the titles completed in it (in order). */
  push(chunk: Buffer): string[] {
    const titles: string[] = [];
    for (const b of chunk) {
      switch (this.state) {
        case OscState.Ground:
          if (b === 0x1b) this.state = OscState.Esc;
          break;
        case OscState.Esc:
          this.afterEsc(b);
          break;
        case OscState.Osc:
          if (b === 0x07) this.finish(titles);
          else if (b === 0x1b) this.state = OscState.OscEsc;
          else if (b === 0x18 || b === 0x1a) this.reset();
          else if (this.bytes.length >= MAX_OSC_BYTES) {
            this.bytes = [];
            this.state = OscState.Skip;
          } else this.bytes.push(b);
          break;
        case OscState.OscEsc:
          if (b === 0x5c) this.finish(titles);
          else {
            this.bytes = [];
            this.afterEsc(b); // aborted: this byte follows an ESC
          }
          break;
        case OscState.Skip:
          if (b === 0x07 || b === 0x18 || b === 0x1a) this.reset();
          else if (b === 0x1b) this.state = OscState.SkipEsc;
          break;
        case OscState.SkipEsc:
          if (b === 0x5c) this.reset();
          else this.afterEsc(b);
          break;
      }
    }
    return titles;
  }

  private afterEsc(b: number): void {
    if (b === 0x5d) {
      this.bytes = [];
      this.state = OscState.Osc;
    } else if (b === 0x1b) this.state = OscState.Esc;
    else this.state = OscState.Ground;
  }

  private reset(): void {
    this.bytes = [];
    this.state = OscState.Ground;
  }

  private finish(titles: string[]): void {
    const payload = Buffer.from(this.bytes).toString('utf8');
    this.reset();
    const semi = payload.indexOf(';');
    if (semi < 0) return;
    const code = payload.slice(0, semi);
    if (code === '0' || code === '2') titles.push(sanitizeTitle(payload.slice(semi + 1)));
  }
}

/** The last `limit` bytes of a byte stream (see the module header). */
export class ReplayBuffer {
  readonly limit: number;
  private list: Buffer[] = [];
  private bytes = 0;

  constructor(limit: number) {
    this.limit = Math.max(1, Math.floor(limit));
  }

  get size(): number {
    return this.bytes;
  }

  push(chunk: Buffer): void {
    if (!chunk.length) return;
    this.list.push(chunk);
    this.bytes += chunk.length;
    let excess = this.bytes - this.limit;
    while (excess > 0 && this.list.length) {
      const first = this.list[0];
      if (first.length <= excess) {
        this.list.shift();
        this.bytes -= first.length;
        excess -= first.length;
        continue;
      }
      const start = utf8Boundary(first, excess);
      this.list[0] = first.subarray(start);
      this.bytes -= start;
      excess = 0;
      if (!this.list[0].length) this.list.shift();
    }
  }

  /** The buffered bytes: the stored chunks, or frames of at most `max` bytes that never split a character. */
  chunks(max?: number): Buffer[] {
    if (max === undefined) return [...this.list];
    const all = Buffer.concat(this.list);
    const frames: Buffer[] = [];
    let start = 0;
    while (start < all.length) {
      let end = Math.min(all.length, start + max);
      if (end < all.length) {
        let p = end;
        while (p > start && isContinuation(all[p])) p--;
        end = p > start ? p : utf8Boundary(all, start + max);
      }
      frames.push(all.subarray(start, end));
      start = end;
    }
    return frames;
  }

  clear(): void {
    this.list = [];
    this.bytes = 0;
  }
}
