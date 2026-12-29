/**
 * *(M7, spec §13.2, §13.6)* The few calls the project UI makes to the cloud gateway's own API (`/_/api/…`, at the
 * origin root — not under the project's base path): `me` (usage, workspace version), `restartWorkspace` and
 * `operation` (polling it), `previewHandoff` (the Preview frame's completion, spec §13.7 Preview access), and
 * *(Publishing, spec §13.13)* `publish`, `unpublishSite`, `setDefaultSite` and `rotatePreview` (the Publish dialog's
 * **Rotate preview link**), and *(M7, zip; spec §13.15)* `downloadCheck` and `download` (the Download .zip dialog; the
 * download itself is a navigation to the minted link, never fetched). Same error semantics as the project API client
 * (`ApiRequestError`); a 401 ends the cloud session. Only used on a hosted page.
 */
import type { ApiError } from '../../shared/api';
import {
  CLOUD_API_PREFIX,
  CLOUD_ROUTES,
  type CloudMeResponse,
  type CloudOperation,
  type CloudOperationResponse,
  type CloudPreviewHandoffRequest,
  type CloudDownloadRequest,
  type CloudDownloadResponse,
  type CloudPreviewHandoffResponse,
  type CloudProject,
  type CloudPublishRequest,
  type CloudSitesResponse,
  type CloudZipCheckResponse,
} from '../../shared/cloudApi';
import { ApiRequestError, type FetchLike } from '../api/client';
import { reportSessionEnd } from './session';
import { say } from '../brand';

export interface CloudClientOptions {
  fetch?: FetchLike;
  /** Called on a 401 (signed out). */
  onUnauthorized?: () => void;
}

const STATES = new Set(['running', 'done', 'failed']);

/** The operation of a gateway answer (`{operation}` or the operation itself), or null when malformed. */
export function operationOf(value: unknown): CloudOperation | null {
  const v = typeof value === 'object' && value !== null && 'operation' in value ? (value as { operation: unknown }).operation : value;
  if (typeof v !== 'object' || v === null) return null;
  const op = v as Partial<CloudOperation>;
  return typeof op.id === 'string' && typeof op.state === 'string' && STATES.has(op.state) ? (v as CloudOperation) : null;
}

function apiErrorOf(value: unknown, status: number): ApiError {
  if (typeof value === 'object' && value !== null && typeof (value as { error?: unknown }).error === 'string') {
    const v = value as { error: string; hint?: unknown; code?: unknown };
    const out: ApiError = { error: v.error };
    if (typeof v.hint === 'string') out.hint = v.hint;
    if (typeof v.code === 'string') out.code = v.code;
    return out;
  }
  return { error: `HTTP ${status}` };
}

/**
 * Why `POST /_/api/preview-handoff` refused (spec §13.7 Preview access, The Preview frame): `signed-out` (401 — the
 * cloud session ended, `SessionDialog` says so), `not-found` (404 — no project of this user has that preview id any
 * more: the address changed), `rate-limited` (429 — the `preview-handoff` bucket), `failed` (anything else: 400, 403,
 * 5xx, a network failure, an answer without a `url`).
 */
export type PreviewHandoffRefusal = 'signed-out' | 'not-found' | 'rate-limited' | 'failed';

/** The completion's refusal: an `ApiRequestError` (status 0 = not reached) with a {@link PreviewHandoffRefusal}. */
export class PreviewHandoffError extends ApiRequestError {
  readonly reason: PreviewHandoffRefusal;

  constructor(status: number, body: ApiError) {
    super(status, body);
    this.name = 'PreviewHandoffError';
    this.reason = status === 401 ? 'signed-out' : status === 404 ? 'not-found' : status === 429 ? 'rate-limited' : 'failed';
  }
}

/**
 * The path of the gateway route `key` (`CLOUD_ROUTES`) with its `<param>`s encoded as one segment each, without the
 * `/_/api` prefix the request adds. A missing parameter is a programming error (it would make `//`).
 */
function routePath(key: keyof typeof CLOUD_ROUTES, params: Record<string, string> = {}): string {
  const template = CLOUD_ROUTES[key].slice(CLOUD_ROUTES[key].indexOf(' ') + 1);
  const path = template.replace(/<([a-z]+)>/g, (_m, name: string) => {
    const v = params[name];
    if (typeof v !== 'string' || v === '') throw new Error(`${key}: missing parameter ${name}`);
    return encodeURIComponent(v);
  });
  return path.startsWith(`${CLOUD_API_PREFIX}/`) ? path.slice(CLOUD_API_PREFIX.length) : path;
}

/** A client for the gateway API (tests inject `fetch`). */
export function createCloudClient(options: CloudClientOptions = {}) {
  const doFetch: FetchLike = options.fetch ?? ((input, init) => globalThis.fetch(input, init));

  async function request<T>(method: 'GET' | 'POST', path: string, body: unknown = {}): Promise<T> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (method !== 'GET') headers['Content-Type'] = 'application/json';
    let res: Response;
    let text: string;
    try {
      res = await doFetch(`${CLOUD_API_PREFIX}${path}`, {
        method,
        headers,
        credentials: 'same-origin',
        cache: 'no-store',
        ...(method === 'GET' ? {} : { body: JSON.stringify(body) }),
      });
      text = await res.text();
    } catch (e) {
      throw new ApiRequestError(0, { error: say`cannot reach halugraph: ${e instanceof Error ? e.message : String(e)}`, hint: 'Check your connection and reload the page' });
    }
    let parsed: unknown;
    let parseFailed = false;
    try {
      parsed = text.trim() === '' ? undefined : JSON.parse(text);
    } catch {
      parseFailed = true;
    }
    if (res.status === 401) {
      try {
        options.onUnauthorized?.();
      } catch (e) {
        console.error('halugraph: onUnauthorized failed', e);
      }
    }
    if (!res.ok) throw new ApiRequestError(res.status, apiErrorOf(parseFailed ? undefined : parsed, res.status));
    if (parseFailed) throw new ApiRequestError(res.status, { error: `malformed JSON response from ${CLOUD_API_PREFIX}${path}` });
    return parsed as T; // the gateway's typed contract (src/shared/cloudApi.ts); callers check what they rely on
  }

  return {
    /** `GET /_/api/me`: user, workspace (version, outdated), usage, projects. */
    me: () => request<CloudMeResponse>('GET', '/me'),
    /** `POST /_/api/workspace/restart` → 202 with the operation. */
    restartWorkspace: () => request<CloudOperationResponse>('POST', '/workspace/restart'),
    /** `GET /_/api/operations/<id>`. */
    operation: (id: string) => request<CloudOperationResponse>('GET', `/operations/${encodeURIComponent(id)}`),
    /**
     * `POST /_/api/preview-handoff` `{id, h, r}` → `{url}`: the callback (with a single-use token bound to the frame's
     * state cookie) for the Preview frame that rests on the hand-off page. Every refusal — an HTTP error, a network
     * failure, an answer without a string `url` — throws a {@link PreviewHandoffError}. The caller still checks where
     * `url` points before using it (`panels/preview/hostedFrame.ts`).
     */
    previewHandoff: async (req: CloudPreviewHandoffRequest): Promise<CloudPreviewHandoffResponse> => {
      let answer: unknown;
      try {
        answer = await request<unknown>('POST', '/preview-handoff', { id: req.id, h: req.h, r: req.r });
      } catch (e) {
        if (e instanceof ApiRequestError) throw new PreviewHandoffError(e.status, e.body);
        throw e;
      }
      const url = typeof answer === 'object' && answer !== null && !Array.isArray(answer) ? (answer as { url?: unknown }).url : undefined;
      if (typeof url !== 'string') throw new PreviewHandoffError(200, { error: `malformed answer from ${CLOUD_API_PREFIX}/preview-handoff` });
      return { url };
    },
    /**
     * *(spec §13.13)* `POST /_/api/projects/<slug>/publish {compile, makeDefault?}` → 202 with the publish operation.
     * The project page always sends the compile id it shows (never `latest`); only the two known keys are sent.
     */
    publish: (slug: string, req: CloudPublishRequest) =>
      request<CloudOperationResponse>('POST', routePath('publishSite', { slug }), {
        compile: req.compile,
        ...(typeof req.makeDefault === 'boolean' ? { makeDefault: req.makeDefault } : {}),
      }),
    /** *(spec §13.13)* `POST /_/api/sites/<project id>/unpublish {}` → the caller's sites. */
    unpublishSite: (projectId: string) => request<CloudSitesResponse>('POST', routePath('unpublishSite', { id: projectId })),
    /** *(spec §13.13)* `POST /_/api/sites/default {projectId}` (null: no default) → the caller's sites. */
    setDefaultSite: (projectId: string | null) => request<CloudSitesResponse>('POST', routePath('setDefaultSite'), { projectId }),
    /** *(spec §13.7)* `POST /_/api/projects/<slug>/preview/rotate {}` → `{project}`; a running project server restarts. */
    rotatePreview: (slug: string) => request<{ project: CloudProject }>('POST', routePath('rotatePreview', { slug })),
    /**
     * *(M7, zip; spec §13.15)* `POST /_/api/projects/<slug>/download/check {}` → what the `.zip` would hold (the dialog
     * shape-checks it again, `zipCheckOf`).
     */
    downloadCheck: (slug: string) => request<CloudZipCheckResponse>('POST', routePath('downloadCheck', { slug })),
    /**
     * *(M7, zip)* `POST /_/api/projects/<slug>/download {history}` → `{url, file}`: a single-use link the page follows as
     * a browser download (`ZipDownloadDialog` takes only `/_/api/downloads/<token>`). Only `history` is sent.
     */
    download: (slug: string, req: CloudDownloadRequest) =>
      request<CloudDownloadResponse>('POST', routePath('download', { slug }), { history: req.history === true } satisfies CloudDownloadRequest),
  };
}

export type CloudClient = ReturnType<typeof createCloudClient>;

/** The app's gateway client (a 401 ends the cloud session). */
export const cloudApi: CloudClient = createCloudClient({ onUnauthorized: () => reportSessionEnd('signed-out') });
