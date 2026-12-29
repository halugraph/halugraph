/**
 * Small response helpers shared by every gateway route module (spec §13.3, §13.6). Every gateway JSON answer is
 * `no-store` and `nosniff`; errors are `ApiError` (`{error, hint?, code?}`).
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ApiError } from '../../shared/api';

/** Largest JSON body the gateway reads (spec §13.6: bodies other than uploads ≤ 10 MB). */
export const MAX_JSON_BODY_BYTES = 10 * 1024 * 1024;

/** An error with an HTTP status, turned into an `ApiError` answer by the router. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly hint?: string,
    readonly code?: string,
    readonly headers: Record<string, string> = {},
    /** The form field the problem is about (`ApiError.field`). */
    readonly field?: string,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

/** What every GitHub-only feature answers with `auth: password` (spec §13.3: no GitHub App). */
export const GITHUB_NOT_AVAILABLE = 'GitHub is not connected on this server';

/** 409 `not-available`: a GitHub-only route or call with `auth: password`. *(brands)* `say`: `SiteBrand.say`. */
export function githubNotAvailable(say: (text: string) => string = (t) => t): HttpError {
  return new HttpError(409, GITHUB_NOT_AVAILABLE, say('This halugraph signs in with passwords; push from your project with your own git credentials.'), 'not-available');
}

const BASE_HEADERS: Record<string, string> = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
};

export function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    ...BASE_HEADERS,
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(text)),
    ...headers,
  });
  res.end(text);
}

export function sendError(res: ServerResponse, status: number, error: string, hint?: string, code?: string, headers: Record<string, string> = {}, field?: string): void {
  const body: ApiError = { error };
  if (hint !== undefined) body.hint = hint;
  if (code !== undefined) body.code = code;
  if (field !== undefined) body.field = field;
  sendJson(res, status, body, headers);
}

export function sendHttpError(res: ServerResponse, e: HttpError): void {
  sendError(res, e.status, e.message, e.hint, e.code, e.headers, e.field);
}

/** Read and parse a JSON body; 413 over `limit`, 400 when it is not JSON. Does not check the content type. */
export async function readJsonBody(req: IncomingMessage, limit = MAX_JSON_BODY_BYTES): Promise<unknown> {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > limit) throw new HttpError(413, 'the request body is too large');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, 'the request body is too large');
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (text.trim() === '') return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new HttpError(400, 'the request body is not valid JSON');
  }
}
