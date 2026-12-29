/**
 * The gateway's typed client of a workspace's supervisor (`SupervisorClient`, src/cloud/contracts.ts; spec
 * §13.1). Every request carries the workspace key. Everything the supervisor answers is untrusted (spec §13
 * invariant 1): answers are size-limited (JSON ≤ 1 MiB, headers ≤ 16 KiB, bundles ≤ 2 GiB), must be JSON where
 * JSON is expected, and are shape-checked (protocol.ts `as…`); a violation is a `SupervisorError` with status
 * 502. Requests time out (30 s; create 60 s; start 120 s; template 7 min — the supervisor's budget is 5;
 * pull / import 20 min); a timeout is status 504, a
 * connection failure 502 with code `unreachable`. Refusals of the supervisor are `SupervisorError`s with its
 * status, message, hint and code (and `running` / `pid` for the 409s of a start).
 *
 * `siteArchive` (spec §13.13 The snapshot copy): `POST /control/projects/<slug>/site-archive`; the answer's headers
 * within 60 s (the walk runs first). A 200 must carry exactly `SITE_ARCHIVE_CONTENT_TYPE`; its body is returned through
 * a byte limit (what the largest allowed archive can take) for the gateway's hostile receiver (siteReceive.ts). A
 * refusal is JSON of at most 64 KiB, checked field by field: `nothing-built` / `no-such-build` as they are,
 * `too-large` / `refused-content` only with a valid structured refusal (`asSiteRefusal`) — else an invalid answer — and a
 * 404 (or 405) without a `code` is a supervisor older than the route: `outdated`. They are thrown as
 * `SiteArchiveFailure`s (a `SiteArchiveError`); the supervisor's free text (`error`) travels only as `journal`, for the
 * gateway's journal, never into a page, a toast or the audit log. Any other refusal (the project is gone: 404
 * `not-found`) is a `SupervisorError`.
 *
 * *(M7, zip; spec §13.15)* Project archives: `zipProbe` (`GET /control/zip` → true; 404 → false), `zipCheck` (95 s,
 * `asZipCheck`), `zip` (copies `bundle`: exactly `application/zip`, through a byte limit of the content limit + 512 MiB),
 * `saveUpload` (the raw body with `Content-Length: bytes`; the answer's id and size checked), `createFromZip` (waits 7
 * minutes; the project and `asZipWarnings`). Every request is checked before it is sent (slug, stem, upload id, file
 * name, size: 400). Every refusal is a `ZipWorkspaceFailure` (a `ZipWorkspaceError`): a structured one (`zip-too-large`,
 * `zip-invalid`, `not-a-project`, `history-unavailable`) only with a valid `asZipRefusal` — else an invalid answer —, a
 * 404 / 405 without a `code` → `outdated` (503), a code of the shared list kept, any other → `failed`; the supervisor's
 * free text travels only as `journal`.
 *
 * *(agent compiles, spec §13.5)* `disk`: `PUT /control/disk` with the gateway's disk state (`asDiskState` checks it
 * before it is sent: 400); a 404 / 405 without a `code` is a supervisor older than the route — a `SupervisorError` with
 * code `outdated` (the gateway then skips the push until the workspace restarts).
 */
import http from 'node:http';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { isValidBranchName, isValidSlug } from '../../shared/cloudNames';
import { isCompileIdText } from '../../shared/compileIds';
import { MAX_SITE_PATH_TOTAL_BYTES, asSiteRefusal, type SiteRefusal } from '../../shared/sitePaths';
import type { GitPullResult, GitRemoteInfo } from '../../shared/api';
import { SiteArchiveError, ZipWorkspaceError, type SiteArchiveErrorCode, type SiteArchiveRequest, type SupervisorActivity, type SupervisorClient, type SupervisorProject, type SupervisorStartOptions, type SupervisorZipCreate } from '../contracts';
import { ZIP_DOWNLOAD_LIMITS, ZIP_HISTORY_LIMITS, ZIP_RULES, ZIP_STEM_RE, ZIP_STREAM_LIMITS, asZipRefusal, asZipWarnings, type ZipRefusalInfo } from '../../shared/zipRules';
import { templateRepoProblem } from '../templateRepo';
import {
  BUNDLE_CONTENT_TYPE,
  MAX_BUNDLE_BYTES,
  MAX_SITE_HEADER_BYTES,
  MAX_SITE_REFUSAL_BYTES,
  SITE_ARCHIVE_CONTENT_TYPE,
  MAX_ZIP_REFUSAL_BYTES,
  MAX_ZIP_UPLOAD_BYTES,
  UPLOAD_ID_RE,
  WORKSPACE_KEY_HEADER,
  ZIP_CONTENT_TYPE,
  asZipCheck,
  asDiskState,
  asGitPullResult,
  asGitRemoteInfo,
  asSupervisorActivity,
  asSupervisorProject,
  asSupervisorUsage,
  isSha,
  parseTrashEntryName,
  type SupervisorUsage,
} from './protocol';
import { SITE_NAMES_HEADER, type SiteNames } from '../../shared/siteNames';

export class SupervisorError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
    readonly hint?: string,
    /** too-many-projects: the running slugs. */
    readonly running?: string[],
    /** running-elsewhere: the pid of the server started from a terminal. */
    readonly pid?: number,
  ) {
    super(message);
    this.name = 'SupervisorError';
  }
}

export interface SupervisorClientOptions {
  host: string;
  port: number;
  key: string;
  /** Default timeout of a JSON request (30 s). */
  timeoutMs?: number;
  /** Largest JSON answer (1 MiB). */
  maxJsonBytes?: number;
  /** Largest bundle answer (2 GiB). */
  maxBundleBytes?: number;
  /** How long a site archive's answer may take to begin (default 60 s: the supervisor walks the build first). */
  siteArchiveHeadersMs?: number;
  /** *(brands, spec §13.18)* The site's names, sent with every request (`SITE_NAMES_HEADER`); null or absent: halugraph. */
  names?: SiteNames | null;
}

/** The answer of a site archive must begin within this long (spec §13.13 The gateway's receiver, Time). */
export const SITE_ARCHIVE_HEADERS_MS = 60_000;

/**
 * A refused site archive (`SiteArchiveError`), with the supervisor's free text as `journal` — for the gateway's journal
 * only, never shown (spec §13.13 Refusals).
 */
export class SiteArchiveFailure extends SiteArchiveError {
  constructor(
    code: SiteArchiveErrorCode,
    refusal?: SiteRefusal,
    readonly journal?: string,
  ) {
    super(code, refusal);
  }
}

/** The most bytes an archive within these limits can take: the header, every frame, the paths, the bodies, the end. */
export function siteArchiveByteLimit(req: Pick<SiteArchiveRequest, 'maxFiles' | 'maxBytes'>): number {
  return MAX_SITE_HEADER_BYTES + req.maxFiles * 6 + MAX_SITE_PATH_TOTAL_BYTES + req.maxBytes + 3;
}

/** A site archive's refusal (status + its JSON, null when it was no JSON or too large) → the error to throw. */
export function siteArchiveRefusal(status: number, body: unknown): SiteArchiveFailure | SupervisorError {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return invalid(`site archive status ${status}`);
  const b = body as Record<string, unknown>;
  const journal = typeof b.error === 'string' ? b.error.slice(0, 1000) : undefined;
  // a supervisor older than the route: the path matched nothing (404), or another route's path (405)
  if (b.code === undefined && (status === 404 || status === 405)) return new SiteArchiveFailure('outdated', undefined, journal);
  if (b.code === 'nothing-built' || b.code === 'no-such-build') return new SiteArchiveFailure(b.code, undefined, journal);
  if (b.code === 'too-large' || b.code === 'refused-content') {
    const r = asSiteRefusal(b);
    if (!r || r.code !== b.code) return invalid('site archive refusal');
    return new SiteArchiveFailure(b.code, r, journal);
  }
  return errorFrom(status, body);
}

/** *(M7, zip)* A refused zip request (`ZipWorkspaceError`), with the supervisor's free text as `journal` (never shown). */
export class ZipWorkspaceFailure extends ZipWorkspaceError {
  constructor(
    code: string,
    status: number,
    refusal?: ZipRefusalInfo,
    readonly journal?: string,
  ) {
    super(code, status, refusal);
  }
}

/** The codes a zip refusal keeps as they are (the template routes' and the upload's); any other becomes `failed`. */
const ZIP_SHARED_CODES: readonly string[] = ['busy', 'exists', 'full', 'timeout', 'cancelled', 'not-found', 'bad-request', 'upload-missing', 'upload-failed'];

/** A zip route's refusal (status + its JSON, null when it was no JSON or too large) → the error to throw. */
export function zipRefusal(status: number, body: unknown): ZipWorkspaceFailure | SupervisorError {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return invalid(`zip status ${status}`);
  const b = body as Record<string, unknown>;
  const journal = typeof b.error === 'string' ? b.error.slice(0, 1000) : undefined;
  if (b.code === undefined && (status === 404 || status === 405)) return new ZipWorkspaceFailure('outdated', 503, undefined, journal);
  if (typeof b.code === 'string' && Object.prototype.hasOwnProperty.call(ZIP_RULES, b.code)) {
    const r = asZipRefusal(b);
    if (!r || r.code !== b.code) return invalid('zip refusal');
    return new ZipWorkspaceFailure(r.code, status, r, journal);
  }
  if (typeof b.code === 'string' && ZIP_SHARED_CODES.includes(b.code)) return new ZipWorkspaceFailure(b.code, status, undefined, journal);
  return new ZipWorkspaceFailure('failed', status >= 400 && status < 600 ? status : 502, undefined, journal);
}

/** A file name an upload may carry (spec §13.15 API 1): 1–255 characters ending in `.zip`, no control character, `/` or `\`. */
export function isUploadFileName(v: unknown): v is string {
  // eslint-disable-next-line no-control-regex
  return typeof v === 'string' && v.length >= 1 && v.length <= 255 && /\.zip$/i.test(v) && !/[\u0000-\u001f\u007f/\\]/.test(v);
}

/** A zip download's answer is cut past this many bytes: the content limit plus the slack (headers, the directory). */
export const ZIP_STREAM_BYTE_LIMIT = ZIP_DOWNLOAD_LIMITS.bytes + ZIP_STREAM_LIMITS.slackBytes;
/** How long the gateway waits for a check (spec §13.15: 504 after 95 s). */
export const ZIP_CHECK_TIMEOUT_MS = 95_000;

const MAX_HEADER_BYTES = 16 * 1024;
/** A create from a template waits this long: the supervisor's own budget is 5 minutes (spec §13.8). */
export const TEMPLATE_TIMEOUT_MS = 7 * 60_000;

const invalid = (what: string): SupervisorError => new SupervisorError(502, `the workspace sent an invalid answer (${what})`, 'invalid-answer');

function errorFrom(status: number, body: unknown): SupervisorError {
  const b = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  const text = (v: unknown, max: number): string | undefined => (typeof v === 'string' ? v.slice(0, max) : undefined);
  const running = Array.isArray(b.running) && b.running.length <= 64 && b.running.every((s) => typeof s === 'string' && isValidSlug(s)) ? (b.running as string[]) : undefined;
  const pid = typeof b.pid === 'number' && Number.isInteger(b.pid) && b.pid > 0 ? b.pid : undefined;
  const code = text(b.code, 64);
  return new SupervisorError(status, text(b.error, 1000) ?? `the workspace answered ${status}`, code && /^[a-z-]+$/.test(code) ? code : undefined, text(b.hint, 1000), running, pid);
}

function checkSlug(slug: string): void {
  if (!isValidSlug(slug)) throw new SupervisorError(400, 'invalid project name', 'bad-request');
}

function checkBranchName(branch: string): void {
  if (!isValidBranchName(branch)) throw new SupervisorError(400, 'invalid branch name', 'bad-request');
}

/** A pass-through that fails once more than `max` bytes went through. */
function byteLimit(max: number): Transform {
  let n = 0;
  return new Transform({
    transform(chunk: Buffer, _enc, cb) {
      n += chunk.length;
      if (n > max) cb(new SupervisorError(502, `the workspace sent more than ${max} bytes`, 'too-large'));
      else cb(null, chunk);
    },
  });
}

/** A JSON body of at most `max` bytes (null when it is larger, no JSON, or the connection broke). */
function readSmallJson(res: http.IncomingMessage, max: number): Promise<unknown> {
  return new Promise((resolve) => {
    if (!/^application\/json\b/i.test(String(res.headers['content-type'] ?? ''))) {
      res.resume();
      return resolve(null);
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = (v: unknown): void => {
      if (!done) {
        done = true;
        resolve(v);
      }
    };
    res.on('data', (c: Buffer) => {
      size += c.length;
      if (size > max) {
        res.destroy();
        finish(null);
      } else chunks.push(c);
    });
    res.on('end', () => {
      try {
        finish(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))));
      } catch {
        finish(null);
      }
    });
    res.on('close', () => finish(null));
    res.on('error', () => finish(null));
  });
}

interface RequestOptions {
  json?: unknown;
  body?: Readable;
  /** *(M7, zip)* The body's content type (default the bundle's) and length (default none: chunked). */
  bodyType?: string;
  bodyLength?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export function createSupervisorClient(o: SupervisorClientOptions): SupervisorClient {
  const timeoutMs = o.timeoutMs ?? 30_000;
  const maxJson = o.maxJsonBytes ?? 1024 * 1024;
  const maxBundle = o.maxBundleBytes ?? MAX_BUNDLE_BYTES;

  /** Send a request; resolves with the response once its headers arrived (the body is not read yet). */
  const send = (method: string, path: string, r: RequestOptions): Promise<{ res: http.IncomingMessage; req: http.ClientRequest; clear: () => void }> =>
    new Promise((resolve, reject) => {
      const headers: Record<string, string> = { [WORKSPACE_KEY_HEADER]: o.key, accept: 'application/json', ...(o.names ? { [SITE_NAMES_HEADER]: JSON.stringify(o.names) } : {}) };
      let payload: Buffer | undefined;
      if (r.json !== undefined) {
        payload = Buffer.from(JSON.stringify(r.json));
        headers['content-type'] = 'application/json';
        headers['content-length'] = String(payload.length);
      } else if (r.body) {
        headers['content-type'] = r.bodyType ?? BUNDLE_CONTENT_TYPE;
        if (r.bodyLength !== undefined) headers['content-length'] = String(r.bodyLength);
      }
      else if (method !== 'GET') {
        headers['content-type'] = 'application/json';
        headers['content-length'] = '0';
      }
      const req = http.request({ host: o.host, port: o.port, method, path, headers, agent: false, maxHeaderSize: MAX_HEADER_BYTES });
      let settled = false;
      const fail = (err: SupervisorError): void => {
        clear();
        if (!settled) {
          settled = true;
          reject(err);
        }
        req.destroy();
        r.body?.destroy();
      };
      const timer = setTimeout(() => fail(new SupervisorError(504, `the workspace did not answer within ${Math.round((r.timeoutMs ?? timeoutMs) / 1000)} s`, 'timeout')), r.timeoutMs ?? timeoutMs);
      timer.unref();
      const onAbort = (): void => fail(new SupervisorError(499, 'the request was cancelled', 'aborted'));
      const clear = (): void => {
        clearTimeout(timer);
        r.signal?.removeEventListener('abort', onAbort);
      };
      if (r.signal?.aborted) return onAbort();
      r.signal?.addEventListener('abort', onAbort, { once: true });
      req.on('response', (res) => {
        if (settled) return void res.destroy();
        settled = true;
        if (r.body) {
          r.body.unpipe(req);
          if (!r.body.readableEnded) r.body.destroy();
        }
        resolve({ res, req, clear });
      });
      req.on('error', (err) => fail(err instanceof SupervisorError ? err : new SupervisorError(502, `the workspace cannot be reached: ${err.message}`, 'unreachable')));
      if (r.body) {
        r.body.on('error', () => req.destroy());
        r.body.pipe(req);
      } else req.end(payload);
    });

  /** Read a JSON answer (≤ maxJson); non-2xx → SupervisorError. */
  const readJson = async (method: string, path: string, r: RequestOptions = {}): Promise<{ status: number; json: unknown }> => {
    const { res, req, clear } = await send(method, path, r);
    try {
      const declared = Number(res.headers['content-length']);
      if (Number.isFinite(declared) && declared > maxJson) throw invalid('too large');
      const chunks: Buffer[] = [];
      let size = 0;
      await new Promise<void>((resolve, reject) => {
        res.on('data', (c: Buffer) => {
          size += c.length;
          if (size > maxJson) {
            reject(invalid('too large'));
            req.destroy();
            return;
          }
          chunks.push(c);
        });
        res.on('end', () => resolve());
        res.on('error', (err) => reject(err instanceof SupervisorError ? err : new SupervisorError(502, `the workspace connection failed: ${err.message}`, 'unreachable')));
        res.on('aborted', () => reject(new SupervisorError(502, 'the workspace closed the connection', 'unreachable')));
        req.on('error', (err) => reject(err instanceof SupervisorError ? err : new SupervisorError(502, err.message, 'unreachable')));
      });
      if (!/^application\/json\b/i.test(String(res.headers['content-type'] ?? ''))) throw invalid(`status ${res.statusCode}, not JSON`);
      let json: unknown;
      try {
        json = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        throw invalid('bad JSON');
      }
      const status = res.statusCode ?? 0;
      if (status < 200 || status >= 300) throw errorFrom(status, json);
      return { status, json };
    } finally {
      clear();
    }
  };

  const project = (v: unknown, slug: string): SupervisorProject => {
    const p = asSupervisorProject(v);
    if (!p || p.slug !== slug) throw invalid('project');
    return p;
  };
  const p = (slug: string, rest = ''): string => `/control/projects/${encodeURIComponent(slug)}${rest}`;

  return {
    async projects() {
      const { json } = await readJson('GET', '/control/projects');
      const list = (json as { projects?: unknown })?.projects;
      if (!Array.isArray(list) || list.length > 10_000) throw invalid('projects');
      return list.map((v) => {
        const one = asSupervisorProject(v);
        if (!one) throw invalid('project');
        return one;
      });
    },
    async project(slug) {
      checkSlug(slug);
      try {
        return project((await readJson('GET', p(slug))).json, slug);
      } catch (err) {
        if (err instanceof SupervisorError && err.status === 404) return null;
        throw err;
      }
    },
    async create(r) {
      checkSlug(r.slug);
      return project((await readJson('POST', '/control/projects', { json: r, timeoutMs: Math.max(timeoutMs, 60_000) })).json, r.slug);
    },
    async createFromTemplate(r) {
      checkSlug(r.slug);
      const t = r.template;
      if (typeof t?.id !== 'string' || !isValidSlug(t.id)) throw new SupervisorError(400, 'invalid template', 'bad-request');
      if (t.branch !== undefined) checkBranchName(t.branch);
      if (typeof t.url !== 'string' || templateRepoProblem(t.url, { allowHttp: t.insecureHttp === true }) !== null) throw new SupervisorError(400, 'invalid template', 'bad-request');
      return project((await readJson('POST', '/control/projects/template', { json: r, timeoutMs: Math.max(timeoutMs, TEMPLATE_TIMEOUT_MS) })).json, r.slug);
    },
    async importBundle(r, bundle) {
      checkSlug(r.slug);
      checkBranchName(r.branch);
      const q = new URLSearchParams({ slug: r.slug, branch: r.branch });
      return project((await readJson('POST', `/control/projects/import?${q}`, { body: bundle, timeoutMs: 20 * 60_000 })).json, r.slug);
    },
    async rename(slug, to) {
      checkSlug(slug);
      checkSlug(to);
      return project((await readJson('POST', p(slug, '/rename'), { json: { to } })).json, to);
    },
    async trash(slug) {
      checkSlug(slug);
      const { json } = await readJson('POST', p(slug, '/trash'));
      const trashedAs = (json as { trashedAs?: unknown })?.trashedAs;
      if (typeof trashedAs !== 'string' || parseTrashEntryName(trashedAs)?.slug !== slug) throw invalid('trash');
      return { trashedAs };
    },
    async start(slug, opts: SupervisorStartOptions) {
      checkSlug(slug);
      const r = project((await readJson('POST', p(slug, '/start'), { json: opts, timeoutMs: Math.max(timeoutMs, 120_000) })).json, slug);
      if (!r.running || r.port === undefined || r.previewPort === undefined || r.terminalToken === undefined) throw invalid('start');
      return r;
    },
    async stop(slug) {
      checkSlug(slug);
      await readJson('POST', p(slug, '/stop'));
    },
    async git(slug): Promise<GitRemoteInfo> {
      checkSlug(slug);
      const info = asGitRemoteInfo((await readJson('GET', p(slug, '/git'))).json);
      if (!info) throw invalid('git');
      return info;
    },
    async bundle(slug, branch, signal) {
      checkSlug(slug);
      checkBranchName(branch);
      const { res, clear } = await send('POST', p(slug, '/bundle'), { json: { branch }, signal, timeoutMs: Math.max(timeoutMs, 120_000) });
      clear();
      const status = res.statusCode ?? 0;
      if (status !== 200 || String(res.headers['content-type'] ?? '') !== BUNDLE_CONTENT_TYPE) {
        if (status >= 400 && status < 600 && /^application\/json\b/i.test(String(res.headers['content-type'] ?? ''))) {
          // a refusal: a small JSON error (read with the JSON limit)
          const chunks: Buffer[] = [];
          throw errorFrom(status, await new Promise<unknown>((resolve) => {
            let size = 0;
            res.resume();
            res.on('data', (c: Buffer) => {
              size += c.length;
              if (size <= maxJson) chunks.push(c);
            });
            res.on('end', () => {
              try {
                resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
              } catch {
                resolve(null);
              }
            });
            res.on('close', () => resolve(null));
          }));
        }
        res.destroy();
        throw invalid(`bundle status ${status}`);
      }
      const declared = Number(res.headers['content-length']);
      if (Number.isFinite(declared) && declared > maxBundle) {
        res.destroy();
        throw invalid('bundle too large');
      }
      const limited = byteLimit(maxBundle);
      const onAbort = (): void => {
        limited.destroy(new SupervisorError(499, 'the request was cancelled', 'aborted'));
        res.destroy();
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      res.on('aborted', () => limited.destroy(new SupervisorError(502, 'the workspace aborted the bundle', 'unreachable')));
      pipeline(res, limited)
        .catch((err: unknown) => {
          if (!limited.destroyed) limited.destroy(err instanceof Error ? err : new Error(String(err)));
        })
        .finally(() => signal?.removeEventListener('abort', onAbort));
      return limited;
    },
    async siteArchive(slug, req, signal) {
      checkSlug(slug);
      const whole = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 1;
      if ((req.compile !== 'latest' && !isCompileIdText(req.compile)) || !whole(req.maxFiles) || !whole(req.maxBytes)) {
        throw new SupervisorError(400, 'invalid site archive request', 'bad-request');
      }
      const json = { compile: req.compile, maxFiles: req.maxFiles, maxBytes: req.maxBytes };
      const { res, clear } = await send('POST', p(slug, '/site-archive'), { json, signal, timeoutMs: o.siteArchiveHeadersMs ?? SITE_ARCHIVE_HEADERS_MS });
      clear();
      const status = res.statusCode ?? 0;
      const type = String(res.headers['content-type'] ?? '');
      if (status !== 200 || type !== SITE_ARCHIVE_CONTENT_TYPE) {
        if (status >= 400 && status < 600 && /^application\/json\b/i.test(type)) {
          const body = await new Promise<unknown>((resolve) => {
            const chunks: Buffer[] = [];
            let size = 0;
            res.on('data', (c: Buffer) => {
              size += c.length;
              if (size > MAX_SITE_REFUSAL_BYTES) {
                res.destroy();
                resolve(null);
              } else chunks.push(c);
            });
            res.on('end', () => {
              try {
                resolve(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))));
              } catch {
                resolve(null);
              }
            });
            res.on('close', () => resolve(null));
            res.on('error', () => resolve(null));
          });
          throw siteArchiveRefusal(status, body);
        }
        res.destroy();
        throw invalid(`site archive status ${status}${status === 200 ? `, ${type.slice(0, 60) || 'no content type'}` : ''}`);
      }
      const max = siteArchiveByteLimit(req);
      const declared = Number(res.headers['content-length']);
      if (Number.isFinite(declared) && declared > max) {
        res.destroy();
        throw invalid('site archive too large');
      }
      const limited = byteLimit(max);
      const onAbort = (): void => {
        limited.destroy(new SupervisorError(499, 'the request was cancelled', 'aborted'));
        res.destroy();
      };
      if (signal.aborted) onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
      res.on('aborted', () => limited.destroy(new SupervisorError(502, 'the workspace aborted the site archive', 'unreachable')));
      limited.on('close', () => {
        if (!res.destroyed) res.destroy();
      });
      pipeline(res, limited)
        .catch((err: unknown) => {
          if (!limited.destroyed) limited.destroy(err instanceof Error ? err : new Error(String(err)));
        })
        .finally(() => signal.removeEventListener('abort', onAbort));
      return limited;
    },
    // ---- (M7, zip) Project archives ------------------------------------------------------------------
    async zipProbe() {
      const { res, clear } = await send('GET', '/control/zip', {});
      clear();
      const status = res.statusCode ?? 0;
      const body = await readSmallJson(res, maxJson);
      if (status === 404) return false;
      if (status !== 200) throw errorFrom(status, body);
      const zip = (body as { zip?: unknown } | null)?.zip;
      if (zip !== 1) throw invalid('zip probe');
      return true;
    },
    async zipCheck(slug, signal) {
      checkSlug(slug);
      const { res, clear } = await send('POST', p(slug, '/zip/check'), { json: {}, signal, timeoutMs: Math.max(timeoutMs, ZIP_CHECK_TIMEOUT_MS) });
      clear();
      const status = res.statusCode ?? 0;
      const body = await readSmallJson(res, MAX_ZIP_REFUSAL_BYTES);
      if (status !== 200) throw zipRefusal(status, body);
      const check = asZipCheck(body);
      if (!check) throw invalid('zip check');
      return check;
    },
    async zip(slug, o, signal) {
      checkSlug(slug);
      if (typeof o?.history !== 'boolean' || typeof o.folder !== 'string' || !ZIP_STEM_RE.test(o.folder)) throw new SupervisorError(400, 'invalid zip request', 'bad-request');
      const { res, clear } = await send('POST', p(slug, '/zip'), { json: { history: o.history, folder: o.folder }, signal, timeoutMs: Math.max(timeoutMs, 120_000) });
      clear();
      const status = res.statusCode ?? 0;
      const type = String(res.headers['content-type'] ?? '');
      if (status !== 200 || type !== ZIP_CONTENT_TYPE) {
        if (status >= 400 && status < 600 && /^application\/json\b/i.test(type)) throw zipRefusal(status, await readSmallJson(res, MAX_ZIP_REFUSAL_BYTES));
        res.destroy();
        throw invalid(`zip status ${status}${status === 200 ? `, ${type.slice(0, 60) || 'no content type'}` : ''}`);
      }
      const limited = byteLimit(ZIP_STREAM_BYTE_LIMIT);
      const onAbort = (): void => {
        limited.destroy(new SupervisorError(499, 'the request was cancelled', 'aborted'));
        res.destroy();
      };
      if (signal.aborted) onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
      res.on('aborted', () => limited.destroy(new SupervisorError(502, 'the workspace aborted the .zip', 'unreachable')));
      limited.on('close', () => {
        if (!res.destroyed) res.destroy();
      });
      pipeline(res, limited)
        .catch((err: unknown) => {
          if (!limited.destroyed) limited.destroy(err instanceof Error ? err : new Error(String(err)));
        })
        .finally(() => signal.removeEventListener('abort', onAbort));
      return limited;
    },
    async saveUpload(body, bytes, signal) {
      if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > MAX_ZIP_UPLOAD_BYTES) {
        body.destroy();
        throw new SupervisorError(400, 'invalid upload size', 'bad-request');
      }
      const { res, clear } = await send('POST', '/control/uploads', { body, bodyType: ZIP_CONTENT_TYPE, bodyLength: bytes, signal, timeoutMs: 20 * 60_000 });
      try {
        const status = res.statusCode ?? 0;
        const json = await readSmallJson(res, MAX_ZIP_REFUSAL_BYTES);
        if (status !== 200) throw zipRefusal(status, json);
        const b = json as { upload?: unknown; bytes?: unknown } | null;
        if (typeof b?.upload !== 'string' || !UPLOAD_ID_RE.test(b.upload) || b.bytes !== bytes) throw invalid('upload');
        return { upload: b.upload, bytes };
      } finally {
        clear();
      }
    },
    async createFromZip(r: SupervisorZipCreate, signal) {
      checkSlug(r.slug);
      if (typeof r.upload !== 'string' || !UPLOAD_ID_RE.test(r.upload) || !isUploadFileName(r.file)) throw new SupervisorError(400, 'invalid zip project request', 'bad-request');
      if ((r.name !== undefined && (typeof r.name !== 'string' || r.name.length > 200)) || (r.description !== undefined && (typeof r.description !== 'string' || r.description.length > 10_000))) {
        throw new SupervisorError(400, 'invalid zip project request', 'bad-request');
      }
      const json = { slug: r.slug, ...(r.name !== undefined ? { name: r.name } : {}), ...(r.description !== undefined ? { description: r.description } : {}), upload: r.upload, file: r.file };
      const { res, clear } = await send('POST', '/control/projects/zip', { json, signal, timeoutMs: Math.max(timeoutMs, ZIP_HISTORY_LIMITS.clientWaitMs) });
      try {
        const status = res.statusCode ?? 0;
        const body = await readSmallJson(res, maxJson);
        if (status !== 200) throw zipRefusal(status, body);
        const made = project(body, r.slug);
        const warnings = asZipWarnings((body as { warnings?: unknown }).warnings);
        // how many there were before the workspace's cap: a whole number above the list's length, else dropped
        const total = (body as { warningsTotal?: unknown }).warningsTotal;
        const more = typeof total === 'number' && Number.isSafeInteger(total) && total > warnings.length ? { warningsTotal: total } : {};
        return warnings.length > 0 ? { ...made, warnings, ...more } : made;
      } finally {
        clear();
      }
    },
    async pull(slug, branch, bundle, signal): Promise<GitPullResult> {
      checkSlug(slug);
      checkBranchName(branch);
      const q = new URLSearchParams({ branch });
      const result = asGitPullResult((await readJson('POST', p(slug, `/pull?${q}`), { body: bundle, signal, timeoutMs: 20 * 60_000 })).json);
      if (!result) throw invalid('pull');
      return result;
    },
    async setTracking(slug, branch, sha) {
      checkSlug(slug);
      checkBranchName(branch);
      if (!isSha(sha)) throw new SupervisorError(400, 'invalid commit sha', 'bad-request');
      await readJson('POST', p(slug, '/tracking'), { json: { branch, sha } });
    },
    async activity(): Promise<SupervisorActivity> {
      const a = asSupervisorActivity((await readJson('GET', '/control/activity')).json);
      if (!a) throw invalid('activity');
      return a;
    },
    async usage(): Promise<SupervisorUsage> {
      const u = asSupervisorUsage((await readJson('GET', '/control/usage', { timeoutMs: Math.max(timeoutMs, 120_000) })).json);
      if (!u) throw invalid('usage');
      return u;
    },
    async emptyTrash() {
      await readJson('POST', '/control/trash/empty', { timeoutMs: Math.max(timeoutMs, 120_000) });
    },
    async shutdown() {
      await readJson('POST', '/control/shutdown');
    },
    async disk(state) {
      const checked = asDiskState(state);
      if (!checked) throw new SupervisorError(400, 'invalid disk state', 'bad-request');
      try {
        await readJson('PUT', '/control/disk', { json: checked });
      } catch (err) {
        // a supervisor older than the route: the path matched nothing (404), or another route's path (405)
        if (err instanceof SupervisorError && (err.status === 404 || err.status === 405) && err.code === undefined) {
          throw new SupervisorError(err.status, 'the workspace is older than the disk state route', 'outdated');
        }
        throw err;
      }
    },
  };
}
