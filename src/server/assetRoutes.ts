/**
 * The attachment routes (spec §12 "Server & API"), mounted by http.ts at `/api/assets`:
 *
 *  - `PUT /api/assets?name=<original name>` — the raw bytes (the one mutating request that is not JSON;
 *    the content-type rule lives in security.ts, re-checked here) → `AssetUploadResponse`. A
 *    `Content-Length` above the limit → 413 before reading; a streamed body crossing it → 413 as soon as
 *    it does. Either way the rest of the body is read and discarded (bounded in time) before the 413 is
 *    sent, so the client gets it instead of a reset connection (Windows resets a connection closed with
 *    unread data), and nothing is stored. A client that disconnects mid-upload
 *    aborts it (its temp file is removed).
 *  - `GET /api/assets` → `AssetListResponse` (referencedBy from the graphs on disk).
 *  - `GET|HEAD /api/assets/<file name>` — only listed files directly in `assets/` (content-address shape,
 *    regular file, no symlink; the name is checked after decoding, so traversal in any encoding is a 404).
 *    Headers: the sniffed `Content-Type` (text types with `charset=utf-8`), `X-Content-Type-Options:
 *    nosniff`, `Content-Security-Policy: sandbox; frame-ancestors 'self'` for everything but raster images,
 *    audio, video and fonts (`frame-ancestors 'self'` alone for those) — an SVG / HTML / PDF attachment can
 *    never run script on the UI's origin —, `ETag: "<sha256>"`, `Cache-Control: private, max-age=31536000,
 *    immutable` (content-addressed), `Content-Disposition: inline` with the original name; Range requests
 *    (audio / video seeking), HEAD and conditional GETs through `res.sendFile`. Error answers (416, a file
 *    removed mid-request) are plain JSON errors: no asset type / ETag / disposition, `no-store`.
 *  - `POST /api/assets/cleanup {files?}` → `AssetCleanupResponse` (ProjectStore.cleanupAssets).
 */
import path from 'node:path';
import express, { type Request, type Response } from 'express';
import type { AssetCleanupRequest, AssetCleanupResponse, AssetListResponse, AssetUploadResponse } from '../shared/api';
import { isPassiveType, isScriptingType } from './assetSniff';
import { DEFAULT_MAX_ATTACHMENT_BYTES, formatMb } from './assets';
import type { Git } from './git';
import { StoreError } from './paths';
import { UPLOAD_CONTENT_TYPE_HINT, uploadContentTypeProblem } from './security';
import type { HeadTracker } from './state';
import type { ProjectStore } from './store';
import { say } from './siteWords';

/** How long a refused upload's remaining body is read (and discarded) before the connection is dropped. */
const DRAIN_MS = 10_000;

export interface AssetRoutesContext {
  store: ProjectStore;
  git: Git;
  head: HeadTracker;
  /** Per-file upload limit (default 50 MB). */
  maxAttachmentBytes?: number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The request body will not be used (refused upload): read and discard it, close the connection after the
 * response, and drop it if the client keeps sending for too long. Resolves once the body was read to its
 * end (or dropped): the error response is sent only then — closing a connection with unread data resets
 * it (Windows reliably, so the client would see ECONNRESET instead of the 413).
 */
function discardBody(req: Request, res: Response): Promise<void> {
  res.setHeader('Connection', 'close');
  if (req.complete || req.readableEnded || req.destroyed) return Promise.resolve();
  req.unpipe();
  req.resume();
  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => req.destroy(), DRAIN_MS);
    timer.unref();
    const done = (): void => {
      clearTimeout(timer);
      resolve();
    };
    req.once('end', done);
    req.once('close', done);
  });
}

/** `inline; filename="…"; filename*=UTF-8''…` with the original (sanitized) name. */
function contentDisposition(file: string): string {
  const name = path.posix.basename(file).replace(/^[0-9a-f]{16}-/, '');
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `inline; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

/** The Content-Type an asset is served with (text with `charset=utf-8`; *(M7)* never a scripting type). */
export function servedType(mime: string): string {
  // *(M7)* never a scripting type (a listing cached before the rule, a type from elsewhere): spec §12
  if (isScriptingType(mime)) return 'application/octet-stream';
  return /^text\//.test(mime) || mime === 'application/json' ? `${mime}; charset=utf-8` : mime;
}

export function assetRouter(ctx: AssetRoutesContext): express.Router {
  const { store, git, head } = ctx;
  const maxBytes = ctx.maxAttachmentBytes ?? DEFAULT_MAX_ATTACHMENT_BYTES;
  const router = express.Router();

  router.put('/', async (req, res) => {
    try {
      const problem = uploadContentTypeProblem(req.get('content-type'));
      if (problem) throw new StoreError(415, problem, UPLOAD_CONTENT_TYPE_HINT);
      const raw = req.query.name;
      if (raw !== undefined && typeof raw !== 'string') throw new StoreError(400, 'query parameter "name" must be given once', 'Pass ?name=<original file name> a single time.');
      const name = typeof raw === 'string' ? raw : '';
      if (!name.trim()) throw new StoreError(400, 'missing query parameter "name"', 'Pass the original file name: PUT /api/assets?name=layout.png (the body is the raw file).');
      const declared = Number(req.get('content-length'));
      if (Number.isFinite(declared) && declared > maxBytes) {
        throw new StoreError(
          413,
          Math.round(declared / 104857.6) === Math.round(maxBytes / 104857.6) // the same in tenths of a MB
            ? `the file (${declared} bytes) is larger than the attachment limit of ${formatMb(maxBytes)} (${maxBytes} bytes)`
            : `the file (${formatMb(declared)}) is larger than the attachment limit of ${formatMb(maxBytes)}`,
          say('Attach a smaller file (compress the audio / video, scale the image down), or start halugraph with a higher limit: --max-attachment-mb <n> (or HALUGRAPH_MAX_ATTACHMENT_MB). Files above 10 MB grow the git history; see the docs about Git LFS.'),
        );
      }
      const abort = new AbortController();
      const onClose = () => {
        if (!req.complete) abort.abort(new Error('the client closed the connection during the upload'));
      };
      req.once('close', onClose);
      try {
        // (a plain `for await` over req would destroy it when the upload stops early — a 413 could then
        // never be answered: iterate without destroy-on-return and let discardBody drain the rest)
        const body = req.iterator({ destroyOnReturn: false }) as AsyncIterable<Uint8Array>;
        const result = await store.assets.upload(name, body, { maxBytes, declared: req.get('content-type'), signal: abort.signal });
        res.json(result satisfies AssetUploadResponse);
      } finally {
        req.off('close', onClose);
      }
    } catch (err) {
      // the client went away mid-upload: nothing to answer (and no "internal error" to log)
      if (req.destroyed && !req.complete) return;
      await discardBody(req, res);
      throw err;
    }
  });

  router.get('/', async (_req, res) => {
    res.json((await store.assetList()) satisfies AssetListResponse);
  });

  router.post('/cleanup', async (req, res) => {
    const body: unknown = req.body ?? {};
    if (!isPlainObject(body)) throw new StoreError(400, 'the request body must be a JSON object', 'Send {} to remove every unused attachment file, or {"files": ["assets/<hash>-<name>", …]}.');
    const files = (body as AssetCleanupRequest).files;
    const result = await store.cleanupAssets(files === null ? undefined : files, git);
    if (result.commit) await head.refresh();
    res.json(result satisfies AssetCleanupResponse);
  });

  const serve = async (req: Request, res: Response): Promise<void> => {
    const name = String(req.params.file);
    const found = await store.assets.open(name);
    if (!found) throw new StoreError(404, `no attachment file ${JSON.stringify(name)}`, 'Attachment files are listed by GET /api/assets (their paths look like assets/<hash>-<name>).');
    const { abs, info } = found;
    res.setHeader('Content-Type', servedType(info.mime));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', isPassiveType(info.mime) ? "frame-ancestors 'self'" : "sandbox; frame-ancestors 'self'");
    res.setHeader('ETag', `"${info.sha256}"`);
    res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
    res.setHeader('Content-Disposition', contentDisposition(info.file));
    await new Promise<void>((resolve, reject) => {
      res.sendFile(abs, { etag: false, lastModified: false, dotfiles: 'deny', cacheControl: false }, (err) => {
        const e = err as (Error & { status?: number; statusCode?: number; code?: string }) | undefined;
        if (!e) return resolve();
        // 304 is answered by send itself; 416 (bad range) comes here with its Content-Range set; a vanished
        // file → 404; a client gone → nothing to answer
        if (res.headersSent || e.code === 'ECONNABORTED' || e.code === 'ECANCELED') return resolve();
        // an error answer (416, 404, …) is a JSON error, not the asset: drop its type, validators and caching
        for (const h of ['Content-Type', 'ETag', 'Last-Modified', 'Content-Disposition']) res.removeHeader(h);
        res.setHeader('Cache-Control', 'no-store');
        if (e.status === 404 || e.code === 'ENOENT') return reject(new StoreError(404, `no attachment file ${JSON.stringify(name)}`, 'It was removed a moment ago.'));
        reject(err);
      });
    });
  };
  router.get('/:file', serve);

  return router;
}
