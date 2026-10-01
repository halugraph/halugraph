/**
 * *(M7, spec §13.2, §13.6)* The few calls the project UI makes to the cloud gateway's own API (`/_/api/…`, at the
 * origin root — not under the project's base path): `me` (usage, workspace version), `restartWorkspace` and
 * `operation` (polling it). Same error semantics as the project API client (`ApiRequestError`); a 401 ends the
 * cloud session. Only used when `ProjectInfo.hosted` is present.
 */
import type { ApiError } from '../../shared/api';
import { CLOUD_API_PREFIX, type CloudMeResponse, type CloudOperation, type CloudOperationResponse } from '../../shared/cloudApi';
import { ApiRequestError, type FetchLike } from '../api/client';
import { reportSessionEnd } from './session';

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

/** A client for the gateway API (tests inject `fetch`). */
export function createCloudClient(options: CloudClientOptions = {}) {
  const doFetch: FetchLike = options.fetch ?? ((input, init) => globalThis.fetch(input, init));

  async function request<T>(method: 'GET' | 'POST', path: string): Promise<T> {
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
        ...(method === 'GET' ? {} : { body: '{}' }),
      });
      text = await res.text();
    } catch (e) {
      throw new ApiRequestError(0, { error: `cannot reach halugraph: ${e instanceof Error ? e.message : String(e)}`, hint: 'Check your connection and reload the page' });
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
  };
}

export type CloudClient = ReturnType<typeof createCloudClient>;

/** The app's gateway client (a 401 ends the cloud session). */
export const cloudApi: CloudClient = createCloudClient({ onUnauthorized: () => reportSessionEnd('signed-out') });
