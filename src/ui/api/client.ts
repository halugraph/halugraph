/**
 * Typed REST client for the vibegraph HTTP API (see src/shared/api.ts and docs/spec.md §5.4).
 *
 * - Every endpoint of the contract has one method (the UI uses a subset; agent endpoints exist for
 *   tests, fake agents and tooling).
 * - Mutations (POST/PUT/DELETE) always send `Content-Type: application/json`.
 * - Failures throw {@link ApiRequestError} with the HTTP status (0 = network error) and the ApiError body.
 * - Endpoints whose response body the contract leaves unspecified resolve to `void`.
 */
import {
  AGENT_CLIENT_HEADER,
  AGENT_CLIENT_VALUE,
  type AgentMessageRequest,
  type AllResponse,
  type ApiError,
  type CompileDeleteResponse,
  type CompileDoneRequest,
  type CompileListResponse,
  type CompileProgressRequest,
  type CompileRequest,
  type CompileResponse,
  type DiagnosticsPostRequest,
  type DiagnosticsResponse,
  type DialogAnswerRequest,
  type DialogRequest,
  type DialogResponse,
  type EventsResponse,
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
  type ValidateResponse,
  type WaitRequest,
  type WaitResponse,
} from '../../shared/api';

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
}

export interface ApiClientOptions {
  /** Prefix for every request, e.g. "http://127.0.0.1:4747". Default "" (same origin). */
  baseUrl?: string;
  fetch?: FetchLike;
  /** Send the agent marker header (only for tests / tooling acting as an agent). */
  agent?: boolean;
}

export interface RequestOptions {
  signal?: AbortSignal;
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
    return typeof value.hint === 'string' ? { error: value.error, hint: value.hint } : { error: value.error };
  }
  return { error: `HTTP ${status}${statusText ? ` ${statusText}` : ''}` };
}

/** Create a client. The default export `api` uses same-origin relative URLs and the global fetch. */
export function createApiClient(options: ApiClientOptions = {}) {
  const base = (options.baseUrl ?? '').replace(/\/+$/, '');
  const doFetch: FetchLike = options.fetch ?? ((input, init) => globalThis.fetch(input, init));

  async function request<T>(method: Method, path: string, init: { query?: Query; body?: unknown; signal?: AbortSignal } = {}): Promise<T> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (method !== 'GET') headers['Content-Type'] = 'application/json';
    if (options.agent) headers[AGENT_CLIENT_HEADER] = AGENT_CLIENT_VALUE;
    const url = `${base}${path}${buildQuery(init.query)}`;
    const networkError = (e: unknown): ApiRequestError => {
      if (isAbortError(e)) return new ApiRequestError(0, { error: 'request aborted' }, true);
      const msg = e instanceof Error ? e.message : String(e);
      return new ApiRequestError(0, {
        error: `cannot reach the vibegraph server: ${msg}`,
        hint: 'Is vibegraph still running? Start it again with: vibegraph <project folder>',
      });
    };
    let res: Response;
    let text: string;
    try {
      res = await doFetch(url, {
        method,
        headers,
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        signal: init.signal,
      });
      // Reading the body can fail too (connection dropped, abort mid-download).
      text = await res.text();
    } catch (e) {
      throw networkError(e);
    }
    let parsed: unknown = undefined;
    let parseFailed = false;
    if (text.trim() !== '') {
      try {
        parsed = JSON.parse(text);
      } catch {
        parseFailed = true;
      }
    }
    if (!res.ok) throw new ApiRequestError(res.status, toApiError(parseFailed ? undefined : parsed, res.status, res.statusText));
    if (parseFailed) throw new ApiRequestError(res.status, { error: `malformed JSON response from ${path}` });
    return parsed as T; // response bodies follow the typed contract in src/shared/api.ts
  }

  const get = <T>(path: string, query?: Query, signal?: AbortSignal) => request<T>('GET', path, { query, signal });
  const post = <T>(path: string, body: unknown = {}, signal?: AbortSignal) => request<T>('POST', path, { body, signal });
  const put = <T>(path: string, query: Query, body: unknown) => request<T>('PUT', path, { query, body });
  const del = <T>(path: string, query?: Query) => request<T>('DELETE', path, { query });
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
    // ---- lifecycle
    shutdown: () => done(post('/api/shutdown', {})),
  };
}

export type ApiClient = ReturnType<typeof createApiClient>;

/** Same-origin client used by the app. */
export const api: ApiClient = createApiClient();
