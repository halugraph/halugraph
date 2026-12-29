/**
 * Bodies and answers of the addresses an assistant's server calls (spec §13.19 Request checks): small limits, one content type each, a
 * repeated field is an error, every answer `no-store`. Nothing here reads a cookie, and no header for other sites (CORS) is ever sent.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

export const MCP_BODY_MAX_BYTES = 64 * 1024;
export const OAUTH_BODY_MAX_BYTES = 16 * 1024;
/** A body that is not here by then is given up. */
export const BODY_TIMEOUT_MS = 10_000;

/** A body that cannot be used; `closes`: the rest of it was not read, so the connection must not be used again. */
export class BodyError extends Error {
  constructor(
    readonly status: 400 | 408 | 413 | 415,
    message: string,
    readonly closes = false,
  ) {
    super(message);
    this.name = 'BodyError';
  }
}

export function contentTypeIs(req: IncomingMessage, type: string): boolean {
  return (req.headers['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase() === type;
}

/** The body as text: at most `limit` bytes, valid UTF-8, of `type`. */
export function readBody(req: IncomingMessage, type: string, limit: number, timeoutMs = BODY_TIMEOUT_MS): Promise<string> {
  if (!contentTypeIs(req, type)) return Promise.reject(new BodyError(415, `the body must be ${type}`, true));
  if (Number(req.headers['content-length']) > limit) return Promise.reject(new BodyError(413, 'the body is too large', true));
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const done = (fn: () => void) => {
      clearTimeout(timer);
      req.off('data', onData).off('end', onEnd).off('error', onGone).off('close', onGone);
      fn();
    };
    const onData = (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) return done(() => reject(new BodyError(413, 'the body is too large', true)));
      chunks.push(chunk);
    };
    const onEnd = () =>
      done(() => {
        try {
          resolve(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
        } catch {
          reject(new BodyError(400, 'the body is not UTF-8'));
        }
      });
    const onGone = () => done(() => reject(new BodyError(400, 'the body was cut off', true)));
    const timer = setTimeout(() => done(() => reject(new BodyError(408, 'the body took too long', true))), timeoutMs);
    timer.unref();
    req.on('data', onData).on('end', onEnd).on('error', onGone).on('close', onGone);
  });
}

/** Form or query fields, each once; one without a value counts as not sent (RFC 6749 §3.1, §3.2). `repeated`: the names given more than once. */
export function fieldsOf(params: URLSearchParams): { fields: Map<string, string>; repeated: Set<string> } {
  const fields = new Map<string, string>();
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const [k, v] of params) {
    if (seen.has(k)) repeated.add(k);
    else if (v !== '') fields.set(k, v);
    seen.add(k);
  }
  return { fields, repeated };
}

const JSON_HEADERS = { 'cache-control': 'no-store', pragma: 'no-cache', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' };

/** A JSON answer, or an empty one (`body` undefined). */
export function answerJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = body === undefined ? '' : JSON.stringify(body);
  res.writeHead(status, {
    ...JSON_HEADERS,
    ...(body === undefined ? {} : { 'content-type': 'application/json; charset=utf-8' }),
    ...(status === 204 ? {} : { 'content-length': String(Buffer.byteLength(text)) }),
    ...headers,
  });
  res.end(res.req.method === 'HEAD' ? undefined : text);
}
