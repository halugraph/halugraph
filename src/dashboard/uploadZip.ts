/**
 * *(M7, zip; spec §13.15 New project from a .zip, API steps 1–4)* The dashboard's side of an upload.
 *
 * - `xhrUploadZip(path, file)`: `PUT <path>` with the file as the raw body and `Content-Type: application/zip` (the one
 *   non-JSON request the gateway takes, §13.3) through `XMLHttpRequest`, for its upload progress (fetch has none). The
 *   browser sends the session cookie and `Origin` itself. 200 → the operation; a refusal → `CloudApiError` with the
 *   gateway's words; a 401 → the session ended (`onSignedOut`).
 * - `followZipUpload(api, op, file)`: after `POST /_/api/projects {…, upload}` answered the operation — poll it until the
 *   workspace waits for the bytes (`uploadUrl`, taken only when it is this operation's upload route), send them, then
 *   poll until the unpacking ends. Phases for the dialog: `starting` (the gateway's progress), `uploading` (a
 *   percentage), `unpacking`.
 */
import type { CloudOperation } from '../shared/cloudApi';
import { ZIP_CONTENT_TYPE } from '../shared/cloudApi';
import { CloudApiError, routeRequest } from './api';
import { pollOperation, sleepMs } from './operations';
import { say } from '../ui/brand';

/** What the dialog says when the browser's upload breaks off (a network failure: no answer at all). */
export const UPLOAD_BROKE_OFF_TEXT = 'The upload broke off — check your connection and try again.';

export interface UploadZipOptions {
  onProgress?(loaded: number, total: number): void;
  signal?: AbortSignal;
  /** A 401: the session ended. */
  onSignedOut?(): void;
  /** Tests: a scripted XMLHttpRequest. */
  makeXhr?: () => XMLHttpRequest;
}

function abortError(): Error {
  const e = new Error('aborted');
  e.name = 'AbortError';
  return e;
}

function retryAfterOf(xhr: XMLHttpRequest): number | undefined {
  const raw = xhr.getResponseHeader('retry-after');
  const n = raw === null ? Number.NaN : Number(raw.trim());
  return Number.isFinite(n) && n >= 0 ? Math.ceil(n) : undefined;
}

/** `PUT` the `.zip` to the operation's upload route; resolves the operation the gateway answers (null without one). */
export function xhrUploadZip(path: string, file: Blob, o: UploadZipOptions = {}): Promise<CloudOperation | null> {
  return new Promise((resolve, reject) => {
    if (o.signal?.aborted) {
      reject(abortError());
      return;
    }
    const xhr = (o.makeXhr ?? (() => new XMLHttpRequest()))();
    const onAbort = () => xhr.abort();
    const cleanup = () => o.signal?.removeEventListener('abort', onAbort);
    xhr.open('PUT', path);
    xhr.setRequestHeader('Content-Type', ZIP_CONTENT_TYPE);
    xhr.setRequestHeader('Accept', 'application/json');
    xhr.upload.onprogress = (e) => o.onProgress?.(e.loaded, e.lengthComputable && e.total > 0 ? e.total : file.size);
    xhr.onload = () => {
      cleanup();
      let body: unknown;
      try {
        body = xhr.responseText.trim() === '' ? undefined : JSON.parse(xhr.responseText);
      } catch {
        body = undefined;
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        const op = (body as { operation?: unknown } | undefined)?.operation;
        resolve(op && typeof op === 'object' ? (op as CloudOperation) : null);
        return;
      }
      const err = (body ?? {}) as { error?: unknown; hint?: unknown; code?: unknown };
      const message = typeof err.error === 'string' && err.error !== '' ? err.error : say`halugraph answered ${xhr.status}`;
      const hint = typeof err.hint === 'string' ? err.hint : undefined;
      const code = typeof err.code === 'string' ? err.code : undefined;
      if (xhr.status === 401) {
        o.onSignedOut?.();
        reject(new CloudApiError(401, message, hint, code, undefined, true));
        return;
      }
      reject(new CloudApiError(xhr.status, message, hint, code, retryAfterOf(xhr)));
    };
    xhr.onerror = () => {
      cleanup();
      reject(new CloudApiError(0, UPLOAD_BROKE_OFF_TEXT));
    };
    xhr.onabort = () => {
      cleanup();
      reject(abortError());
    };
    o.signal?.addEventListener('abort', onAbort, { once: true });
    xhr.send(file);
  });
}

/** Where an upload is (the dialog's progress line and bar). */
export type ZipUploadPhase = { phase: 'starting'; progress?: string } | { phase: 'uploading'; percent: number } | { phase: 'unpacking'; progress?: string };

export interface FollowOptions {
  intervalMs?: number;
  signal?: AbortSignal;
  onPhase?(p: ZipUploadPhase): void;
  /** Each step of the latest operation (the dialog's Hide hands it to the Projects card). */
  onOperation?(op: CloudOperation): void;
  /** Tests. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface ZipUploadApi {
  operation(id: string): Promise<CloudOperation>;
  uploadZip(path: string, file: Blob, o?: { onProgress?(loaded: number, total: number): void; signal?: AbortSignal }): Promise<CloudOperation | null>;
}

const TRANSIENT = new Set([0, 429, 502, 503, 504]);
const MAX_FAILURES = 5;

/** The operation once it waits for the bytes (`uploadUrl`) or ended; as `pollOperation` for failures. */
async function untilWaiting(api: ZipUploadApi, first: CloudOperation, o: FollowOptions): Promise<CloudOperation> {
  const sleep = o.sleep ?? sleepMs;
  const interval = o.intervalMs ?? 1000;
  let op = first;
  let failures = 0;
  while (op.state === 'running' && !op.uploadUrl) {
    await sleep(interval, o.signal);
    if (o.signal?.aborted) throw abortError();
    try {
      op = await api.operation(op.id);
      failures = 0;
    } catch (e) {
      if (e instanceof CloudApiError && e.status === 404) {
        return { ...op, state: 'failed', error: { code: 'gone', message: 'The operation is no longer known — reload the page to see where it got.' } };
      }
      failures++;
      if (!(e instanceof CloudApiError && TRANSIENT.has(e.status)) || failures >= MAX_FAILURES) throw e;
      continue;
    }
    if (o.signal?.aborted) throw abortError();
    o.onOperation?.(op);
    if (op.state === 'running' && !op.uploadUrl) o.onPhase?.({ phase: 'starting', progress: op.progress });
  }
  return op;
}

/** Follow a create from a `.zip` to its end (spec §13.15 API steps 2–4). Rejects with the `PUT`'s refusal. */
export async function followZipUpload(api: ZipUploadApi, first: CloudOperation, file: Blob, opts: FollowOptions = {}): Promise<CloudOperation> {
  // each phase once (a poll that changes nothing says nothing)
  let shown = '';
  const o: FollowOptions = {
    ...opts,
    onPhase: (p) => {
      const key = JSON.stringify(p);
      if (key === shown) return;
      shown = key;
      opts.onPhase?.(p);
    },
  };
  o.onPhase?.({ phase: 'starting', progress: first.progress });
  const waiting = await untilWaiting(api, first, o);
  if (waiting.state !== 'running') return waiting;
  const path = routeRequest('uploadZip', { id: waiting.id }).path;
  if (waiting.uploadUrl !== path) throw new CloudApiError(200, say('halugraph sent an unexpected upload address'));
  o.onPhase?.({ phase: 'starting', progress: waiting.progress });
  o.onPhase?.({ phase: 'uploading', percent: 0 });
  let last = 0;
  const sent = await api.uploadZip(path, file, {
    signal: o.signal,
    onProgress: (loaded, total) => {
      const pct = total > 0 ? Math.min(100, Math.floor((loaded / total) * 100)) : 0;
      if (pct !== last) {
        last = pct;
        o.onPhase?.({ phase: 'uploading', percent: pct });
      }
    },
  });
  const after = sent && sent.id === waiting.id ? sent : waiting;
  o.onOperation?.(after);
  o.onPhase?.({ phase: 'unpacking', progress: after.progress });
  return pollOperation((id) => api.operation(id), { ...after, state: after.state === 'running' || after.state === 'done' || after.state === 'failed' ? after.state : 'running' }, {
    intervalMs: o.intervalMs,
    signal: o.signal,
    sleep: o.sleep,
    onUpdate: (u) => {
      o.onOperation?.(u);
      if (u.state === 'running') o.onPhase?.({ phase: 'unpacking', progress: u.progress });
    },
  });
}
