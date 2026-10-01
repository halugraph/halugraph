/**
 * MCP's stdio framing on the upgraded `/mcp` connection (spec §6.5): one JSON-RPC 2.0 message per line,
 * UTF-8, terminated by `\n` (a `\r` before it is tolerated, blank lines are skipped).
 *
 * Lines are split on the byte 0x0A — it never occurs inside a multi-byte UTF-8 sequence — and each whole
 * line is decoded at once, so a chunk boundary inside a character is harmless (an upgraded server-side
 * socket must not get `setEncoding()`: Node throws ERR_HTTP_SOCKET_ENCODING). Invalid UTF-8 becomes U+FFFD.
 *
 * A line longer than `maxLineBytes` is never buffered beyond the limit: the rest up to its newline is
 * discarded and `onOversized` reports it once, with the request id peeked from its first bytes (so the
 * caller can fail that request at once instead of letting the client wait forever).
 */

/** Default line limit: the HTTP API's 10 MB JSON body limit (security.ts) plus 1 MB for the JSON-RPC envelope. */
export const MAX_LINE_BYTES = 11 * 1024 * 1024;
/** How much of an oversized line is kept to peek its id. */
const PEEK_BYTES = 256;

export interface LineDecoderOptions {
  onLine: (line: string) => void;
  /** A line over the limit ended (it was discarded). */
  onOversized?: (info: { bytes: number; id: string | number | null }) => void;
  maxLineBytes?: number;
}

export class LineDecoder {
  private readonly onLine: (line: string) => void;
  private readonly onOversized: (info: { bytes: number; id: string | number | null }) => void;
  private readonly max: number;
  private parts: Buffer[] = [];
  private length = 0;
  /** Discarding an oversized line: its total size so far and its first bytes. */
  private discarding: { bytes: number; head: Buffer } | null = null;

  constructor(opts: LineDecoderOptions) {
    this.onLine = opts.onLine;
    this.onOversized = opts.onOversized ?? (() => undefined);
    this.max = opts.maxLineBytes ?? MAX_LINE_BYTES;
  }

  /** Bytes held for the current (unfinished) line. */
  get bufferedBytes(): number {
    return this.length;
  }

  push(chunk: Buffer): void {
    let start = 0;
    while (start < chunk.length) {
      const nl = chunk.indexOf(0x0a, start);
      const end = nl < 0 ? chunk.length : nl;
      this.append(chunk.subarray(start, end));
      if (nl < 0) return;
      this.finishLine();
      start = nl + 1;
    }
  }

  private append(piece: Buffer): void {
    if (piece.length === 0) return;
    if (this.discarding) {
      this.discarding.bytes += piece.length;
      return;
    }
    if (this.length + piece.length > this.max) {
      const head = Buffer.concat([...this.parts, piece.subarray(0, Math.max(0, PEEK_BYTES - this.length))]).subarray(0, PEEK_BYTES);
      this.discarding = { bytes: this.length + piece.length, head };
      this.parts = [];
      this.length = 0;
      return;
    }
    this.parts.push(Buffer.from(piece)); // a copy: the socket may reuse its chunk
    this.length += piece.length;
  }

  private finishLine(): void {
    if (this.discarding) {
      const { bytes, head } = this.discarding;
      this.discarding = null;
      this.onOversized({ bytes, id: peekRequestId(head.toString('utf8')) });
      return;
    }
    const buf = this.parts.length === 1 ? this.parts[0] : Buffer.concat(this.parts, this.length);
    this.parts = [];
    this.length = 0;
    let line = buf.toString('utf8');
    if (line.endsWith('\r')) line = line.slice(0, -1);
    if (line.trim() === '') return;
    this.onLine(line);
  }
}

const ID_AT_START = /^\s*\{\s*(?:"jsonrpc"\s*:\s*"2\.0"\s*,\s*)?"id"\s*:\s*(-?\d+(?:\.\d+)?|"(?:[^"\\]|\\.)*")/;

/**
 * The request id of a (truncated) JSON-RPC message when it is the first member, or the second after
 * `"jsonrpc":"2.0"` (how the SDKs and the CLIs serialize requests); null otherwise.
 */
export function peekRequestId(prefix: string): string | number | null {
  const m = ID_AT_START.exec(prefix);
  if (!m) return null;
  try {
    const id: unknown = JSON.parse(m[1]);
    return typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id)) ? id : null;
  } catch {
    return null;
  }
}

/** One message as a line (JSON escapes every line break inside strings). */
export function encodeLine(message: unknown): string {
  return `${JSON.stringify(message)}\n`;
}
