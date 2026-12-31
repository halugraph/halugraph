/**
 * Typed REST client for the halugraph HTTP API (see src/shared/api.ts and docs/spec.md §5.4).
 *
 * - Every endpoint of the contract has one method (the UI uses a subset; agent endpoints exist for
 *   tests, fake agents and tooling).
 * - Mutations (POST/PUT/DELETE) always send `Content-Type: application/json` — except the asset upload
 *   `uploadAsset` *(M3)*: raw bytes with a non-CORS-safelisted content type ({@link uploadContentType}),
 *   through XMLHttpRequest when the caller wants upload progress (fetch cannot report it).
 * - Failures throw {@link ApiRequestError} with the HTTP status (0 = network error) and the ApiError body.
 * - Endpoints whose response body the contract leaves unspecified resolve to `void`.
 * - *(M5)* Terminal routes (`/api/terminals*`, `/api/agents/*`) also send the per-launch terminal token
 *   (`x-halugraph-terminal-token`, read from the page's `<meta>` tag by default — spec §11 Security).
 * - *(M7, spec §13.6)* Requests go to the page's base path (`appBase`: '' locally, `/<login>/<slug>` behind the
 *   cloud gateway), so asset URLs and the token refresh follow it. A 401 calls `onUnauthorized` — the app's client
 *   asks the gateway (`GET /_/api/me`) and ends the cloud session when it agrees (`cloud/session.ts`). An error's `code` (e.g. a
 *   `GitErrorCode`) is kept. Push / pull: `gitRemote`, `setGitRemote`, `gitPush`, `gitPull`, `gitOperation`.
 * - *(installers, spec §14.2)* `dependencies(refresh?)`: `GET /api/dependencies[?refresh=1]` (local mode; 404 hosted).
 */
import {
  AGENT_CLIENT_HEADER,
  AGENT_CLIENT_VALUE,
  TERMINAL_TOKEN_HEADER,
  type AgentLaunchRequest,
  type AgentLaunchResponse,
  type AgentMessageRequest,
  type AgentsAvailableResponse,
  type AgentFilesDismissResponse,
  type AutoStartRequest,
  type AutoStartResponse,
  type AllResponse,
  type ApiError,
  type AssetCleanupRequest,
  type AssetCleanupResponse,
  type AssetListResponse,
  type AssetUploadResponse,
  type CompileDeleteResponse,
  type CompileDoneRequest,
  type CompileListResponse,
  type CompileProgressRequest,
  type CompileRequest,
  type CompileResponse,
  type DependencyReport,
  type ConversationChoiceRequest,
  type ConversationChoiceResponse,
  type ConversationDeleteRequest,
  type ConversationDeleteResponse,
  type ConversationResponse,
  type DiagnosticsPostRequest,
  type DiagnosticsResponse,
  type DialogAnswerRequest,
  type DialogRequest,
  type DialogResponse,
  type EventsResponse,
  type GitOperation,
  type GitPullRequest,
  type GitPushRequest,
  type GitRemoteInfo,
  type GitRemoteSetRequest,
  type GraphChangeUndoRequest,
  type GraphChangeUndoResponse,
  type GraphListResponse,
  type GraphResponse,
  type HelloRequest,
  type HelloResponse,
  type HistoryResponse,
  type LogRequest,
  type NodeListResponse,
  type NodeResponse,
  type NotifyRequest,
  type NotifyResponse,
  type ProjectResponse,
  type PutGraphRequest,
  type PutNodeRequest,
  type ResolvedResponse,
  type SaveRequest,
  type SaveResponse,
  type StateResponse,
  type StatusRequest,
  type StatusResponse,
  type TaskCancelResponse,
  type TaskListResponse,
  type TaskResponse,
  type TaskStartRequest,
  type TaskUpdateRequest,
  type TerminalCreateRequest,
  type TerminalCreateResponse,
  type TerminalDeleteResponse,
  type TerminalListResponse,
  type ValidateResponse,
  type WaitRequest,
  type WaitResponse,
} from '../../shared/api';
import type { AttoFileResponse, AttoListResponse } from '../../shared/atto/contract';
import { readTerminalToken, setTerminalToken, tokenFromHtml } from '../terminal/token';
import { confirmSessionEnd } from '../cloud/session';
import { readStorageScope } from '../state/storageScope';
import { API_PREFIX, appBase } from './base';
import { say } from '../brand';

/** Minimal fetch signature (lets tests inject a mock). */
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** Error thrown by every client method on HTTP errors, malformed responses and network failures. */
export class ApiRequestError extends Error {
  /** HTTP status; 0 when the server could not be reached (or the request was aborted). */
  readonly status: number;
  readonly body: ApiError;
  /** True when the request was aborted through its AbortSignal. */
  readonly aborted: boolean;

  constructor(status: number, body: ApiError, aborted = false) {
    super(body.error);
    this.name = 'ApiRequestError';
    this.status = status;
    this.body = body;
    this.aborted = aborted;
  }

  get hint(): string | undefined {
    return this.body.hint;
  }

  /** *(M7)* The machine-readable reason (e.g. a `GitErrorCode`), when the server sent one. */
  get code(): string | undefined {
    return this.body.code;
  }
}

/** The hint of a network failure: how to get the server back (local), or *(M7)* to reload (cloud). */
export const LOCAL_NETWORK_HINT = 'Is halugraph still running? Start it again with: halugraph <project folder>';
export const HOSTED_NETWORK_HINT = 'Lost the connection to your workspace — reload the page';

export interface ApiClientOptions {
  /**
   * Prefix for every request, e.g. "http://127.0.0.1:4747". Default *(M7)* the page's base path (`appBase()`:
   * "" for a page at `/`, `/<login>/<slug>` in the cloud) — same origin.
   */
  baseUrl?: string;
  /** *(M7)* Called when a request answers 401 (behind the cloud gateway: signed out). Never stops the error. */
  onUnauthorized?: () => void;
  /** *(M7)* Whether the page runs behind the cloud gateway (words the network-error hint for it). */
  hosted?: () => boolean;
  fetch?: FetchLike;
  /** Send the agent marker header (only for tests / tooling acting as an agent). */
  agent?: boolean;
  /**
   * XMLHttpRequest factory for uploads with progress. Default: the global XMLHttpRequest when no
   * `fetch` was injected (tests that inject fetch get fetch-only uploads unless they pass this too).
   */
  xhr?: () => XMLHttpRequest;
  /**
   * *(M5)* The terminal token for terminal routes, read before every such request (null = none: the
   * server then answers 403). Default: the page's `<meta name="halugraph-terminal-token">`.
   */
  terminalToken?: () => string | null;
  /**
   * *(M5)* Read the token again after a 403 on a terminal route (a restarted server has a new one); resolves
   * the fresh token or null. Default (with the default `terminalToken`): `GET <base>/` — the server's page —
   * and its tag replaces the page's own. Default with an injected `terminalToken`: none.
   */
  refreshTerminalToken?: (() => Promise<string | null>) | null;
}

export interface RequestOptions {
  signal?: AbortSignal;
}

/** Options of {@link ApiClient.uploadAsset}. */
export interface UploadOptions extends RequestOptions {
  /** Upload progress in bytes (`total` falls back to the blob size). Needs XMLHttpRequest. */
  onProgress?: (loaded: number, total: number) => void;
}

/** CORS-safelisted request content types (a cross-site form could send these without a preflight). */
const SAFELISTED_TYPES = new Set(['text/plain', 'multipart/form-data', 'application/x-www-form-urlencoded']);
/** `type/subtype` + optional parameters, header-safe characters only. */
const MIME_SHAPE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*(\s*;\s*[a-z0-9!#$&^_.+-]+=("[^"\\\r\n]*"|[a-z0-9!#$&^_.+-]+))*$/i;

/**
 * Content type of an upload (spec §12): the file's own type unless it is empty, malformed or
 * CORS-safelisted (`text/plain`, `multipart/form-data`, `application/x-www-form-urlencoded` — the server
 * answers 415 to those), else `application/octet-stream`. The server sniffs the real type anyway.
 */
export function uploadContentType(type: string): string {
  const t = type.trim();
  if (!MIME_SHAPE.test(t)) return 'application/octet-stream';
  const essence = t.split(';')[0].trim().toLowerCase();
  return SAFELISTED_TYPES.has(essence) ? 'application/octet-stream' : t;
}

type Method = 'GET' | 'POST' | 'PUT' | 'DELETE';
type Query = Record<string, string | number | undefined>;

function buildQuery(query?: Query): string {
  if (!query) return '';
  const parts = Object.entries(query)
    .filter((e): e is [string, string | number] => e[1] !== undefined)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
  return parts.length ? `?${parts.join('&')}` : '';
}

const seg = encodeURIComponent;

function isAbortError(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as { name?: unknown }).name === 'AbortError';
}

function isApiError(value: unknown): value is ApiError {
  return typeof value === 'object' && value !== null && typeof (value as { error?: unknown }).error === 'string';
}

function toApiError(value: unknown, status: number, statusText: string): ApiError {
  if (isApiError(value)) {
    const out: ApiError = { error: value.error };
    if (typeof value.hint === 'string') out.hint = value.hint;
    if (typeof value.code === 'string') out.code = value.code;
    if (typeof value.stale === 'object' && value.stale !== null) out.stale = value.stale;
    return out;
  }
  return { error: `HTTP ${status}${statusText ? ` ${statusText}` : ''}` };
}

/** Create a client. The default export `api` uses same-origin relative URLs and the global fetch. */
export function createApiClient(options: ApiClientOptions = {}) {
  const base = (options.baseUrl ?? appBase()).replace(/\/+$/, '');
  const doFetch: FetchLike = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const makeXhr: (() => XMLHttpRequest) | null =
    options.xhr ?? (!options.fetch && typeof XMLHttpRequest !== 'undefined' ? () => new XMLHttpRequest() : null);

  const networkError = (e: unknown): ApiRequestError => {
    if (isAbortError(e)) return new ApiRequestError(0, { error: 'request aborted' }, true);
    const msg = e instanceof Error ? e.message : String(e);
    return new ApiRequestError(0, {
      error: say`cannot reach the halugraph server: ${msg}`,
      hint: options.hosted?.() ? HOSTED_NETWORK_HINT : LOCAL_NETWORK_HINT,
    });
  };

  const unauthorized = () => {
    try {
      options.onUnauthorized?.();
    } catch (e) {
      console.error('halugraph: onUnauthorized failed', e);
    }
  };

  /** Turn a finished response (status + body text) into the typed result or an ApiRequestError. */
  function parseResponse<T>(path: string, status: number, ok: boolean, statusText: string, text: string): T {
    let parsed: unknown = undefined;
    let parseFailed = false;
    if (text.trim() !== '') {
      try {
        parsed = JSON.parse(text);
      } catch {
        parseFailed = true;
      }
    }
    if (status === 401) unauthorized();
    if (!ok) throw new ApiRequestError(status, toApiError(parseFailed ? undefined : parsed, status, statusText));
    if (parseFailed) throw new ApiRequestError(status, { error: `malformed JSON response from ${path}` });
    return parsed as T; // response bodies follow the typed contract in src/shared/api.ts
  }

  function baseHeaders(): Record<string, string> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (options.agent) headers[AGENT_CLIENT_HEADER] = AGENT_CLIENT_VALUE;
    return headers;
  }

  const terminalToken = options.terminalToken ?? (() => readTerminalToken());
  /** The server's page carries the current token (http.ts sendIndex; the dev server copies it). */
  const refreshFromPage = async (): Promise<string | null> => {
    const res = await doFetch(`${base}/`, { method: 'GET', headers: { Accept: 'text/html' }, cache: 'no-store' });
    if (!res.ok) return null;
    const token = tokenFromHtml(await res.text());
    if (token && typeof document !== 'undefined') setTerminalToken(token);
    return token;
  };
  const refreshTerminalToken = options.refreshTerminalToken !== undefined ? options.refreshTerminalToken : options.terminalToken ? null : refreshFromPage;

  async function request<T>(
    method: Method,
    path: string,
    init: { query?: Query; body?: unknown; raw?: { body: Blob; type: string }; signal?: AbortSignal; terminal?: boolean } = {},
  ): Promise<T> {
    const headers = baseHeaders();
    if (init.terminal) {
      const token = terminalToken();
      if (token) headers[TERMINAL_TOKEN_HEADER] = token;
    }
    if (init.raw) headers['Content-Type'] = init.raw.type;
    else if (method !== 'GET') headers['Content-Type'] = 'application/json';
    const url = `${base}${path}${buildQuery(init.query)}`;
    let res: Response;
    let text: string;
    try {
      res = await doFetch(url, {
        method,
        headers,
        body: init.raw ? init.raw.body : init.body === undefined ? undefined : JSON.stringify(init.body),
        signal: init.signal,
      });
      // Reading the body can fail too (connection dropped, abort mid-download).
      text = await res.text();
    } catch (e) {
      throw networkError(e);
    }
    return parseResponse<T>(path, res.status, res.ok, res.statusText, text);
  }

  /** PUT raw bytes through XMLHttpRequest (upload progress). */
  function xhrUpload<T>(create: () => XMLHttpRequest, path: string, query: Query, blob: Blob, opts: UploadOptions): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const aborted = () => new ApiRequestError(0, { error: 'request aborted' }, true);
      if (opts.signal?.aborted) {
        reject(aborted());
        return;
      }
      const xhr = create();
      const onAbortSignal = () => xhr.abort();
      const cleanup = () => opts.signal?.removeEventListener('abort', onAbortSignal);
      xhr.open('PUT', `${base}${path}${buildQuery(query)}`);
      const headers = { ...baseHeaders(), 'Content-Type': uploadContentType(blob.type) };
      for (const [k, v] of Object.entries(headers)) xhr.setRequestHeader(k, v);
      xhr.upload.onprogress = (e) => opts.onProgress?.(e.loaded, e.lengthComputable && e.total > 0 ? e.total : blob.size);
      xhr.onload = () => {
        cleanup();
        try {
          resolve(parseResponse<T>(path, xhr.status, xhr.status >= 200 && xhr.status < 300, xhr.statusText, xhr.responseText ?? ''));
        } catch (e) {
          reject(e);
        }
      };
      xhr.onerror = () => {
        cleanup();
        reject(networkError(new Error('upload failed')));
      };
      xhr.onabort = () => {
        cleanup();
        reject(aborted());
      };
      opts.signal?.addEventListener('abort', onAbortSignal);
      xhr.send(blob);
    });
  }

  /** PUT /api/assets?name= — raw bytes; progress through XHR when asked for and available. */
  function uploadAsset(blob: Blob, name: string, opts: UploadOptions = {}): Promise<AssetUploadResponse> {
    const query = { name };
    if (opts.onProgress && makeXhr) return xhrUpload<AssetUploadResponse>(makeXhr, '/api/assets', query, blob, opts);
    return request<AssetUploadResponse>('PUT', '/api/assets', { query, raw: { body: blob, type: uploadContentType(blob.type) }, signal: opts.signal });
  }

  const get = <T>(path: string, query?: Query, signal?: AbortSignal) => request<T>('GET', path, { query, signal });
  const post = <T>(path: string, body: unknown = {}, signal?: AbortSignal) => request<T>('POST', path, { body, signal });
  const put = <T>(path: string, query: Query, body: unknown) => request<T>('PUT', path, { query, body });
  const del = <T>(path: string, query?: Query) => request<T>('DELETE', path, { query });
  /**
   * A terminal route: the same request plus the terminal token header. A 403 (the token is stale: the
   * server restarted since the page loaded) reads the token again and retries once when it changed.
   */
  const term = async <T>(method: Method, path: string, body?: unknown): Promise<T> => {
    const send = () => request<T>(method, path, { terminal: true, ...(body === undefined ? {} : { body }) });
    const before = terminalToken();
    try {
      return await send();
    } catch (e) {
      if (!(e instanceof ApiRequestError) || e.status !== 403 || !refreshTerminalToken) throw e;
      let fresh: string | null;
      try {
        fresh = await refreshTerminalToken();
      } catch {
        throw e;
      }
      if (!fresh || fresh === before) throw e;
      return send();
    }
  };
  const done = async (p: Promise<unknown>): Promise<void> => {
    await p;
  };

  return {
    // ---- project & files
    getProject: () => get<ProjectResponse>('/api/project'),
    getState: () => get<StateResponse>('/api/state'),
    getAll: () => get<AllResponse>('/api/all'),
    listGraphs: () => get<GraphListResponse>('/api/graphs'),
    listNodes: () => get<NodeListResponse>('/api/nodes'),
    getGraph: (name: string) => get<GraphResponse>('/api/graph', { name }),
    putGraph: (name: string, body: PutGraphRequest) => done(put('/api/graph', { name }, body)),
    deleteGraph: (name: string) => done(del('/api/graph', { name })),
    getNode: (name: string) => get<NodeResponse>('/api/node', { name }),
    putNode: (name: string, body: PutNodeRequest) => done(put('/api/node', { name }, body)),
    deleteNode: (name: string) => done(del('/api/node', { name })),
    save: (body: SaveRequest) => post<SaveResponse>('/api/save', body),
    history: (limit?: number) => get<HistoryResponse>('/api/history', { limit }),
    validate: (graph?: string) => get<ValidateResponse>('/api/validate', { graph }),
    resolved: (name: string, compile?: string) => get<ResolvedResponse>('/api/resolved', { name, compile }),
    // ---- compile
    undoGraphChanges: (ids: string[]) => post<GraphChangeUndoResponse>('/api/graph-changes/undo', { ids } satisfies GraphChangeUndoRequest),
    compile: (body: CompileRequest = {}) => post<CompileResponse>('/api/compile', body),
    listCompiles: () => get<CompileListResponse>('/api/compiles'),
    cancelCompile: (id: string) => done(post('/api/compile/cancel', { id })),
    deleteCompile: (id: string) => del<CompileDeleteResponse>(`/api/compiles/${seg(id)}`),
    compileStart: (id: string) => done(post('/api/compile/start', { id })),
    compileProgress: (body: CompileProgressRequest) => done(post('/api/compile/progress', body)),
    compileDone: (body: CompileDoneRequest) => done(post('/api/compile/done', body)),
    // ---- agent bridge
    agentHello: (body: HelloRequest = {}) => post<HelloResponse>('/api/agent/hello', body),
    agentWait: (body: WaitRequest = {}, opts: RequestOptions = {}) => post<WaitResponse>('/api/agent/wait', body, opts.signal),
    agentEvents: () => get<EventsResponse>('/api/agent/events'),
    agentMessage: (body: AgentMessageRequest) => done(post('/api/agent/message', body)),
    agentNotify: (body: NotifyRequest) => post<NotifyResponse>('/api/agent/notify', body),
    agentStatus: (body: StatusRequest) => post<StatusResponse>('/api/agent/status', body),
    clearAgentStatus: (key: string) => done(del(`/api/agent/status/${seg(key)}`)),
    // (background tasks, spec §6.6) start / update / show are the agent's; cancelTask is the user's
    taskStart: (body: TaskStartRequest) => post<TaskResponse>('/api/agent/tasks', body),
    taskUpdate: (id: string, body: TaskUpdateRequest) => post<TaskResponse>(`/api/agent/tasks/${seg(id)}`, body),
    taskShow: (id: string) => get<TaskResponse>(`/api/agent/tasks/${seg(id)}`),
    listTasks: () => get<TaskListResponse>('/api/agent/tasks'),
    cancelTask: (id: string) => post<TaskCancelResponse>(`/api/agent/tasks/${seg(id)}/cancel`, {}),
    agentLog: (body: LogRequest) => done(post('/api/agent/log', body)),
    // ---- diagnostics
    getDiagnostics: () => get<DiagnosticsResponse>('/api/diagnostics'),
    postDiagnostics: (body: DiagnosticsPostRequest) => post<DiagnosticsResponse>('/api/diagnostics', body),
    clearDiagnostics: (compileId?: string) => done(del('/api/diagnostics', { compileId })),
    dismissDiagnostic: (id: string) => done(del(`/api/diagnostics/${seg(id)}`)),
    // ---- dialogs
    createDialog: (body: DialogRequest) => post<DialogResponse>('/api/dialogs', body),
    getDialog: (id: string, wait?: number, opts: RequestOptions = {}) =>
      get<DialogResponse>(`/api/dialogs/${seg(id)}`, { wait }, opts.signal),
    cancelDialog: (id: string) => done(del(`/api/dialogs/${seg(id)}`)),
    answerDialog: (id: string, body: DialogAnswerRequest) => done(post(`/api/dialogs/${seg(id)}/answer`, body)),
    // ---- the stored conversation (tracked prompts, spec §6.7)
    getConversation: () => get<ConversationResponse>('/api/conversation'),
    setConversation: (body: ConversationChoiceRequest) => post<ConversationChoiceResponse>('/api/conversation', body),
    deleteConversation: (body: ConversationDeleteRequest) => post<ConversationDeleteResponse>('/api/conversation/delete', body),
    // ---- lifecycle
    shutdown: () => done(post('/api/shutdown', {})),
    // ---- what halugraph needs on this computer (installers, spec §14.2): `refresh` checks again (`?refresh=1`)
    dependencies: (refresh?: boolean) => get<DependencyReport>('/api/dependencies', refresh ? { refresh: 1 } : undefined),
    // ---- attachments / assets (M3, spec §12)
    uploadAsset,
    /** *(atto view, spec §15.1)* The atto programs, and the text of one. */
    listAtto: () => get<AttoListResponse>('/api/atto'),
    getAttoFile: (name: string) => get<AttoFileResponse>('/api/atto/file', { name }),
    listAssets: () => get<AssetListResponse>('/api/assets'),
    cleanupAssets: (body: AssetCleanupRequest = {}) => post<AssetCleanupResponse>('/api/assets/cleanup', body),
    /** URL of an asset's bytes: `assets/<file>` (or a bare `<file>`) → `<base>/api/assets/<encoded file>`. */
    // ---- terminals & agent launcher (M5, spec §11) — terminal token header
    listTerminals: () => term<TerminalListResponse>('GET', '/api/terminals'),
    createTerminal: (body: TerminalCreateRequest) => term<TerminalCreateResponse>('POST', '/api/terminals', body),
    deleteTerminal: (id: string) => term<TerminalDeleteResponse>('DELETE', `/api/terminals/${seg(id)}`),
    agentsAvailable: () => term<AgentsAvailableResponse>('GET', '/api/agents/available'),
    /** *(M7, zip; spec §11.6)* **Hide this note**: removes the imported agent-files record (hosted servers; locally 404). */
    agentFilesDismiss: () => term<AgentFilesDismissResponse>('POST', '/api/agents/agent-files/dismiss', {}),
    /** *(auto start, spec §13.17)* Whether halugraph AI may start by itself in this project (hosted servers; locally 404). */
    setAutoStart: (body: AutoStartRequest) => term<AutoStartResponse>('POST', '/api/agents/auto-start', body),
    launchAgent: (body: AgentLaunchRequest) => term<AgentLaunchResponse>('POST', '/api/agents/launch', body),
    assetFileUrl: (file: string) => `${base}/api/assets/${seg(file.startsWith('assets/') ? file.slice('assets/'.length) : file)}`,
    // ---- push, pull (M7, spec §13.8) — the same routes locally and in the cloud (the gateway serves them)
    gitRemote: () => get<GitRemoteInfo>(`${API_PREFIX}/git/remote`),
    setGitRemote: (body: GitRemoteSetRequest) => post<GitRemoteInfo>(`${API_PREFIX}/git/remote`, body),
    /** 202 with the operation; poll `gitOperation(id)`. */
    gitPush: (body: GitPushRequest = {}) => post<GitOperation>(`${API_PREFIX}/git/push`, body),
    gitPull: (body: GitPullRequest = {}) => post<GitOperation>(`${API_PREFIX}/git/pull`, body),
    gitOperation: (id: string) => get<GitOperation>(`${API_PREFIX}/git/operations/${seg(id)}`),
  };
}

export type ApiClient = ReturnType<typeof createApiClient>;

/** Whether this page runs behind the cloud gateway: it carries the storage-scope meta (spec §13.6). */
export function isHostedPage(): boolean {
  return readStorageScope() !== null;
}

/**
 * Same-origin client used by the app (under the page's base path). *(M7)* A 401 ends the cloud session once the
 * gateway's `GET /_/api/me` confirms it (`confirmSessionEnd`): the project's answers pass through the user's
 * untrusted workspace, which could fake a 401 to show the sign-in dialog.
 */
export const api: ApiClient = createApiClient({ onUnauthorized: () => void confirmSessionEnd('signed-out'), hosted: isHostedPage });
