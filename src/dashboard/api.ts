/**
 * The dashboard's client of the gateway API (`/_/api/…`, `CLOUD_ROUTES` in src/shared/cloudApi.ts; spec §13.2,
 * §13.3). Every request is same-origin with the session cookie; the browser sends `Origin` itself. Mutating
 * requests are JSON (the gateway refuses anything else), even when they have nothing to say (`{}`).
 *
 * Errors are `CloudApiError` (status, the gateway's `error` / `hint` / `code`, `Retry-After`). A 401 means the
 * session ended: `onSignedOut` runs (the app sends the browser to the sign-in) and the call rejects with
 * `signedOut: true`.
 *
 * *(auth: password)* `passwordSignIn` (`POST /_/auth/password`, the sign-in page's one call) is the exception: its
 * 401 is "Wrong login or password" (`cloud-password-wrong`), never "signed out"; a 429 / 503 says when to try again
 * (`Retry-After`), a 503 `cloud-acl-invalid` keeps the gateway's words and hint.
 *
 * *(spec §13.3 Sign-up with a CD-Key)* `signUp` (`POST /_/auth/signup`): every refusal keeps the gateway's words, its `code` and the
 * `field` it is about.
 *
 * *(spec §13.13)* Publishing: `publishSite` (202, the operation), `unpublishSite` / `setDefaultSite` (the user's new
 * `CloudPublishInfo`), and the admin's `adminSites` / `adminUnpublishSite` / `adminPublishing` (the new
 * `AdminSitesResponse`). Every route is a plain 404 while the site has no publish domain. Bodies carry only the
 * contract's keys (the gateway refuses unknown ones) and no empty `reason`.
 *
 * *(M7, zip; spec §13.15)* Download .zip: `downloadCheck` and `download` (their 429 keeps the gateway's words: which limit,
 * and when); the download itself is a navigation, never fetched. New project from a `.zip`: `uploadZip` (`PUT` of the
 * raw file through XHR, `uploadZip.ts`).
 *
 * *(featured, spec §13.16)* Featured works: `setArtist` (the caller's artist profile → the user's `CloudPublishInfo`), the
 * admin's `adminPinSite` (pin, approve with `{approve: true, build}`, or move with `{at}`) and `adminUnpinSite` (→ the
 * new `AdminSitesResponse`); bodies carry only the contract's keys. The card picture is a thumbnail's `<img src>`
 * (`adminCardPictureUrl`, its address naming the build shown: `?build=<compile>`), never fetched.
 *
 * *(spec §13.3 Sign-up with a CD-Key)* `changePassword` (its wrong current password is a 403, so it never reads as "signed
 * out"; its 429 keeps the gateway's words) and the admin's `adminCdKeys` (a 404 without `signup:` in cloud.yaml).
 *
 * *(assistants, spec §13.19)* The user's own assistants (`ASSISTANT_ROUTES`): the list, Disconnect (→ the new list), and the consent
 * page's request: `approveAssistant` keeps the gateway's words of a 429 (they say when to try the password again).
 *
 * *(halugraph AI, spec §13.17)* `me()` drops a malformed `ai` (`cloudAiInfoOf`) and `adminOverview()` a malformed `ai`
 * of the card or of a user's row (`adminAiOverviewOf`, `isAdminAiRow`), or a malformed list of models alone, keeping the rest of the answer: the cards never
 * show a half-read figure.
 */
import type { ApiError } from '../shared/api';
import type {
  AdminAiOverview,
  AdminAiRow,
  AdminAuditResponse,
  AdminCdKeysResponse,
  AdminOverviewResponse,
  AdminPinRequest,
  AdminPublishingRequest,
  AdminSitesResponse,
  AdminUnpublishSiteRequest,
  ApproveAssistantRequest,
  AssistantRedirectResponse,
  CloudArtistRequest,
  CloudAssistantRequest,
  CloudAssistantsResponse,
  CloudDefaultSiteRequest,
  CloudDownloadRequest,
  CloudDownloadResponse,
  CloudMeResponse,
  CloudOperation,
  CloudProject,
  CloudProjectCreateRequest,
  CloudPublishInfo,
  CloudPublishRequest,
  CloudSessionsResponse,
  GithubReposResponse,
  PasswordChangeRequest,
  PasswordSignInRequest,
  PasswordSignInResponse,
  SignUpRequest,
  SignUpResponse,
  CloudZipCheckResponse,
} from '../shared/cloudApi';
import { ASSISTANT_ROUTES, CLOUD_ROUTES } from '../shared/cloudApi';
import { cloudAiInfoOf, isAiModel, isAiText, isAiThinking, isIsoInstant, isUtcDay } from '../shared/halugraphAi';
import { xhrUploadZip } from './uploadZip';
import { say } from '../ui/brand';

const ROUTES = { ...CLOUD_ROUTES, ...ASSISTANT_ROUTES };
export type CloudRouteKey = keyof typeof ROUTES;

export class CloudApiError extends Error {
  constructor(
    /** HTTP status; 0 when the gateway could not be reached. */
    readonly status: number,
    message: string,
    readonly hint?: string,
    readonly code?: string,
    /** From `Retry-After` (429, 503). */
    readonly retryAfterSec?: number,
    /** true for a 401: the session ended (the app is already on its way to the sign-in). */
    readonly signedOut = false,
    /** The form field the problem is about (the sign-up's `key`, `login`, `password`). */
    readonly field?: string,
  ) {
    super(message);
    this.name = 'CloudApiError';
  }
}

/** The method and path of a route, with `<slug>` / `<id>` filled in (URL-encoded). */
export function routeRequest(key: CloudRouteKey, params: Record<string, string | number> = {}): { method: string; path: string } {
  const [method, template] = ROUTES[key].split(' ');
  const path = template.replace(/<([a-z]+)>/g, (_m, name: string) => {
    const v = params[name];
    if (v === undefined || v === '') throw new Error(`${key}: missing parameter ${name}`);
    return encodeURIComponent(String(v));
  });
  return { method, path };
}

export interface CloudApi {
  /** *(auth: password)* Sign in (sets the session cookie); resolves where to go next. */
  passwordSignIn(r: PasswordSignInRequest): Promise<PasswordSignInResponse>;
  /** *(spec §13.3 Sign-up with a CD-Key)* Make an account with a CD-Key (sets the session cookie); resolves where to go next. */
  signUp(r: SignUpRequest): Promise<SignUpResponse>;
  me(): Promise<CloudMeResponse>;
  logout(): Promise<void>;
  sessions(): Promise<CloudSessionsResponse>;
  endSession(id: string): Promise<void>;
  endAllSessions(): Promise<void>;
  /** 202: the create / import operation. */
  createProject(r: CloudProjectCreateRequest): Promise<CloudOperation>;
  renameProject(slug: string, to: string): Promise<CloudProject | null>;
  trashProject(slug: string, confirm: string): Promise<void>;
  stopProject(slug: string): Promise<void>;
  rotatePreview(slug: string): Promise<CloudProject | null>;
  setTarget(slug: string, repoId: number | null): Promise<CloudProject | null>;
  emptyTrash(): Promise<void>;
  stopWorkspace(): Promise<void>;
  /** The restart operation, when the gateway answers with one. */
  restartWorkspace(): Promise<CloudOperation | null>;
  operation(id: string): Promise<CloudOperation>;
  githubRepos(): Promise<GithubReposResponse['repos']>;
  adminOverview(): Promise<AdminOverviewResponse>;
  adminAudit(before?: string): Promise<AdminAuditResponse>;
  adminStopWorkspace(userId: number): Promise<void>;
  adminEndSessions(userId: number): Promise<void>;
  /** *(spec §13.13)* 202: the publish operation (`compile`: a compile id or "latest"). */
  publishSite(slug: string, r: CloudPublishRequest): Promise<CloudOperation>;
  /** One of the caller's sites (orphans included), by project id → the user's publishing info afterwards. */
  unpublishSite(projectId: string): Promise<CloudPublishInfo>;
  /** One of the caller's served sites, or null for none → the user's publishing info afterwards. */
  setDefaultSite(projectId: string | null): Promise<CloudPublishInfo>;
  adminSites(): Promise<AdminSitesResponse>;
  /** Takes a site down; its snapshot is quarantined for 30 days. */
  adminUnpublishSite(userId: number, projectId: string, reason?: string): Promise<AdminSitesResponse>;
  /** Blocks (`true`) or unblocks a user's publishing. */
  adminPublishing(userId: number, blocked: boolean, reason?: string): Promise<AdminSitesResponse>;
  /** *(M7, zip; spec §13.15)* What a download of the project would hold (the dialog shape-checks it again). */
  downloadCheck(slug: string): Promise<CloudZipCheckResponse>;
  /** *(M7, zip)* A single-use download link `{url, file}` (the dialog follows it as a browser download). */
  download(slug: string, history: boolean): Promise<CloudDownloadResponse>;
  /**
   * *(M7, zip)* New project from a `.zip`: `PUT` the file to the operation's upload route (an XHR with progress,
   * `uploadZip.ts`; never `fetch`) → the operation, or null when the answer has none.
   */
  uploadZip(path: string, file: Blob, o?: { onProgress?(loaded: number, total: number): void; signal?: AbortSignal }): Promise<CloudOperation | null>;
  /**
   * *(featured, spec §13.16)* The caller's artist profile: an absent key is unchanged, `null` clears a text → the user's
   * publishing info afterwards (with `artist`).
   */
  setArtist(r: CloudArtistRequest): Promise<CloudPublishInfo>;
  /** *(featured)* Pin a work (at `at`, default last), approve its live build (`{approve: true, build}`) or move it (`{at}`). */
  adminPinSite(userId: number, projectId: string, r: AdminPinRequest): Promise<AdminSitesResponse>;
  /** *(featured)* Unpin a work (not pinned: nothing changes). */
  adminUnpinSite(userId: number, projectId: string): Promise<AdminSitesResponse>;
  /** *(spec §13.3 Sign-up with a CD-Key)* A new password; this browser gets a new session, every other one ends. */
  changePassword(r: PasswordChangeRequest): Promise<void>;
  /** *(spec §13.3)* The CD-Keys by batch and number, never a key. */
  adminCdKeys(): Promise<AdminCdKeysResponse>;
  /** *(assistants, spec §13.19)* The address to give an assistant, and the connected ones. */
  assistants(): Promise<CloudAssistantsResponse>;
  /** Ends a connection → the list afterwards. */
  disconnectAssistant(id: string): Promise<CloudAssistantsResponse>;
  /** What the consent page shows; 404 `assistant-request-gone` once it is used, over, or another browser's or account's. */
  assistantRequest(id: string): Promise<CloudAssistantRequest>;
  /** Agree → where the browser goes now. */
  approveAssistant(id: string, r: ApproveAssistantRequest): Promise<AssistantRedirectResponse>;
  refuseAssistant(id: string): Promise<AssistantRedirectResponse>;
}

export interface CloudApiOptions {
  fetch?: typeof fetch;
  /** Called on every 401 (the session ended). */
  onSignedOut?: () => void;
}

const MUTATING = new Set(['POST', 'PUT', 'DELETE', 'PATCH']);
/**
 * *(M7, zip; spec §13.15)* Routes whose 429 keeps the gateway's own words: they say which limit ran out and when
 * ("too many downloads …", "your downloads for today are used up (10 GB a day) …"); the password change's and the sign-up's, in minutes.
 */
const OWN_429 = new Set<CloudRouteKey>(['downloadCheck', 'download', 'changePassword', 'signUp', 'approveAssistant']);

/** The sign-in's 401, whatever the body says (spec §13.3: every failure reads the same). */
export const WRONG_PASSWORD_TEXT = 'Wrong login or password';

/** "30 s", "5 min" (rounded up). */
export function waitText(sec: number): string {
  return sec < 60 ? `${sec} s` : `${Math.ceil(sec / 60)} min`;
}

function retryAfter(res: Response): number | undefined {
  const raw = res.headers.get('retry-after');
  if (raw === null) return undefined;
  const n = Number(raw.trim());
  return Number.isFinite(n) && n >= 0 ? Math.ceil(n) : undefined;
}

function isJson(res: Response): boolean {
  return /^application\/json\b/i.test(res.headers.get('content-type') ?? '');
}

function operationOf(body: unknown): CloudOperation | null {
  const op = (body as { operation?: unknown } | null)?.operation;
  return op && typeof op === 'object' ? (op as CloudOperation) : null;
}

function projectOf(body: unknown): CloudProject | null {
  const p = (body as { project?: unknown } | null)?.project;
  return p && typeof p === 'object' ? (p as CloudProject) : null;
}

/** `CloudSitesResponse.publish`, or an "unexpected answer" error. */
function publishOf(body: unknown, status = 200): CloudPublishInfo {
  const p = (body as { publish?: unknown } | null)?.publish;
  if (!p || typeof p !== 'object' || !Array.isArray((p as { sites?: unknown }).sites)) throw new CloudApiError(status, say('halugraph sent an unexpected answer (no publishing info)'));
  return p as CloudPublishInfo;
}

function adminSitesOf(body: unknown): AdminSitesResponse {
  const b = body as Partial<AdminSitesResponse> | null | undefined;
  if (!b || !Array.isArray(b.sites) || !Array.isArray(b.blocks)) throw new CloudApiError(200, say('halugraph sent an unexpected answer (no sites)'));
  return b as AdminSitesResponse;
}

function adminCdKeysOf(body: unknown): AdminCdKeysResponse {
  const b = body as Partial<AdminCdKeysResponse> | null | undefined;
  if (!b || !Array.isArray(b.batches) || !b.batches.every((x) => Array.isArray(x?.keys))) throw new CloudApiError(200, say('halugraph sent an unexpected answer (no CD-Keys)'));
  return b as AdminCdKeysResponse;
}

/** *(assistants)* The list, or an "unexpected answer" error. */
function assistantsOf(body: unknown): CloudAssistantsResponse {
  const b = body as Partial<CloudAssistantsResponse> | null | undefined;
  if (!b || typeof b.address !== 'string' || !Array.isArray(b.assistants)) throw new CloudApiError(200, say('halugraph sent an unexpected answer (no assistants)'));
  return b as CloudAssistantsResponse;
}

function requestOf(body: unknown): CloudAssistantRequest {
  const b = body as Partial<CloudAssistantRequest> | null | undefined;
  if (!b || typeof b.name !== 'string' || typeof b.returnHost !== 'string' || typeof b.login !== 'string' || !Array.isArray(b.scopes)) throw new CloudApiError(200, say('halugraph sent an unexpected answer (no request)'));
  return b as CloudAssistantRequest;
}

function redirectOf(body: unknown): AssistantRedirectResponse {
  const redirect = (body as { redirect?: unknown } | null | undefined)?.redirect;
  if (typeof redirect !== 'string') throw new CloudApiError(200, say('halugraph sent an unexpected answer (no redirect)'));
  return { redirect };
}

/** *(featured)* `POST /_/api/artist`'s body: only the keys given (a text or `null`; `noFeature` a boolean). */
function artistBody(r: CloudArtistRequest): CloudArtistRequest {
  const body: CloudArtistRequest = {};
  if (typeof r.artistName === 'string' || r.artistName === null) body.artistName = r.artistName;
  if (typeof r.homepage === 'string' || r.homepage === null) body.homepage = r.homepage;
  if (typeof r.noFeature === 'boolean') body.noFeature = r.noFeature;
  return body;
}

/** *(featured)* The pin route's body: `at` a number, `approve` only `true`, `build` a text — nothing else. */
function pinBody(r: AdminPinRequest): AdminPinRequest {
  const body: AdminPinRequest = {};
  if (typeof r.at === 'number') body.at = r.at;
  if (r.approve === true) body.approve = true;
  if (typeof r.build === 'string') body.build = r.build;
  return body;
}

/**
 * *(featured, spec §13.16 The admin's preview of a picture)* The address of a work's card picture (its live build's), for
 * an `<img src>` on the admin page (the page's `img-src 'self'`); the browser loads it, the API client never does.
 * `build` (the compile the page shows) goes into the query: a new build is a new address. Browsers reuse an image
 * already in the document for the same address whatever its `no-store`, so without it a republished work would keep
 * showing the old build's picture next to an **Approve** of the new one. The route reads only the path.
 */
export function adminCardPictureUrl(userId: number, projectId: string, build?: string): string {
  const path = routeRequest('adminSiteCardPicture', { id: userId, project: projectId }).path;
  return build ? `${path}?build=${encodeURIComponent(build)}` : path;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
/** A count or an amount in micro-USD: a safe integer ≥ 0. */
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

/** *(halugraph AI)* A well-formed `AdminUserRow.ai`. */
export function isAdminAiRow(v: unknown): v is AdminAiRow {
  return isObject(v) && isCount(v.usedMicroUsd) && isCount(v.budgetMicroUsd) && isCount(v.requests) && (v.listening === undefined || typeof v.listening === 'boolean');
}

/** *(halugraph AI)* A well-formed `AdminOverviewResponse.ai` (the admin page's halugraph AI card). */
export function isAdminAiOverview(v: unknown): v is AdminAiOverview {
  if (!isObject(v)) return false;
  const charged = v.chargedAsReserved;
  const problem = v.upstreamProblem;
  return (
    (v.service === 'running' || v.service === 'unreachable') &&
    typeof v.on === 'boolean' &&
    (v.reason === undefined || isAiText(v.reason)) &&
    isAiModel(v.model) &&
    isUtcDay(v.day) &&
    isCount(v.usedMicroUsd) &&
    isCount(v.budgetMicroUsd) &&
    isCount(v.requests) &&
    isCount(v.users) &&
    isObject(charged) &&
    isCount(charged.requests) &&
    isCount(charged.microUsd) &&
    isCount(v.estimateBelowActual) &&
    (problem === undefined || (isObject(problem) && isIsoInstant(problem.at) && isAiText(problem.text)))
  );
}

/** The use per model: at most 16, none twice. */
function isAdminAiModels(v: unknown): v is NonNullable<AdminAiOverview['models']> {
  return (
    Array.isArray(v) &&
    v.length <= 16 &&
    v.every((m) => isObject(m) && isAiModel(m.model) && isAiThinking(m.thinking) && isCount(m.usedMicroUsd) && isCount(m.requests)) &&
    new Set(v.map((m: { model: string }) => m.model)).size === v.length
  );
}

/** *(halugraph AI)* The overview's `ai` as the page may use it: null when malformed; malformed `models` alone are left out. */
export function adminAiOverviewOf(v: unknown): AdminAiOverview | null {
  if (!isAdminAiOverview(v)) return null;
  if (!('models' in v) || isAdminAiModels(v.models)) return v;
  const { models: _bad, ...rest } = v;
  return rest;
}

/** *(halugraph AI)* The overview without a malformed `ai` (the card's, or a row's); the rest as sent. */
function withAiChecked(o: AdminOverviewResponse): AdminOverviewResponse {
  const out = { ...o };
  if ('ai' in out) {
    const ai = adminAiOverviewOf(out.ai);
    if (ai) out.ai = ai;
    else delete out.ai;
  }
  if (Array.isArray(out.users)) {
    out.users = out.users.map((u) => {
      if (!isObject(u) || !('ai' in u) || isAdminAiRow(u.ai)) return u;
      const { ai: _dropped, ...rest } = u;
      return rest;
    });
  }
  return out;
}

/** An admin's reason, trimmed; absent when empty. */
function reasonOf(reason: string | undefined): { reason?: string } {
  const r = reason?.trim() ?? '';
  return r === '' ? {} : { reason: r };
}

export function createCloudApi(o: CloudApiOptions = {}): CloudApi {
  const doFetch = o.fetch ?? ((input, init) => fetch(input, init));

  /** `signIn`: the password sign-in (a 401 is a wrong password, not a session that ended). */
  async function call(key: CloudRouteKey, params: Record<string, string | number> = {}, body?: unknown, query?: Record<string, string | undefined>, signIn = false): Promise<unknown> {
    const { method, path } = routeRequest(key, params);
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined) q.set(k, v);
    const qs = q.toString();
    const url = qs !== '' ? `${path}?${qs}` : path;
    const headers: Record<string, string> = { accept: 'application/json' };
    const init: RequestInit = { method, headers, credentials: 'same-origin', cache: 'no-store' };
    if (MUTATING.has(method)) {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body ?? {});
    }
    let res: Response;
    try {
      res = await doFetch(url, init);
    } catch {
      throw new CloudApiError(0, say('Could not reach halugraph — check your connection and try again.'));
    }
    const parsed: unknown = isJson(res) ? await res.json().catch(() => undefined) : undefined;
    if (res.ok) {
      if (parsed === undefined && res.status !== 204) throw new CloudApiError(res.status, say`halugraph sent an unexpected answer (${res.status})`);
      return parsed;
    }
    const err = (parsed ?? {}) as Partial<ApiError>;
    const after = retryAfter(res);
    if (signIn) {
      if (res.status === 401) throw new CloudApiError(401, WRONG_PASSWORD_TEXT, undefined, 'cloud-password-wrong');
      if (res.status === 429) {
        const wait = after ?? 60;
        throw new CloudApiError(429, `Too many sign-in attempts — try again in ${waitText(wait)}.`, typeof err.hint === 'string' ? err.hint : undefined, err.code ?? 'cloud-rate-limited', wait);
      }
      if (res.status === 503 && after !== undefined && err.code !== 'cloud-acl-invalid') {
        const what = typeof err.error === 'string' && err.error !== '' ? err.error : say('halugraph is busy');
        throw new CloudApiError(503, `${what} — try again in ${waitText(after)}.`, typeof err.hint === 'string' ? err.hint : undefined, typeof err.code === 'string' ? err.code : undefined, after);
      }
    }
    if (res.status === 401) {
      o.onSignedOut?.();
      throw new CloudApiError(401, err.error ?? 'You are signed out.', err.hint, err.code, after, true);
    }
    if (res.status === 429) {
      const wait = after ?? 10;
      if (OWN_429.has(key) && typeof err.error === 'string' && err.error !== '') throw new CloudApiError(429, err.error, err.hint, err.code ?? 'cloud-rate-limited', wait);
      throw new CloudApiError(429, `Too many requests — try again in ${wait} s.`, err.hint, err.code ?? 'cloud-rate-limited', wait);
    }
    const message = typeof err.error === 'string' && err.error !== '' ? err.error : say`halugraph answered ${res.status}`;
    throw new CloudApiError(res.status, message, typeof err.hint === 'string' ? err.hint : undefined, typeof err.code === 'string' ? err.code : undefined, after, false, typeof err.field === 'string' ? err.field : undefined);
  }

  const done = async (p: Promise<unknown>) => {
    await p;
  };

  return {
    async passwordSignIn(r) {
      const body: PasswordSignInRequest = { login: r.login, password: r.password, ...(r.return !== undefined ? { return: r.return } : {}) };
      const answer = (await call('passwordSignIn', {}, body, undefined, true)) as Partial<PasswordSignInResponse> | undefined;
      if (!answer || typeof answer.redirect !== 'string') throw new CloudApiError(200, say('halugraph sent an unexpected answer (no redirect)'));
      return { redirect: answer.redirect };
    },
    async signUp(r) {
      const body: SignUpRequest = { key: r.key, login: r.login, password: r.password, ...(r.return !== undefined ? { return: r.return } : {}) };
      const answer = (await call('signUp', {}, body)) as Partial<SignUpResponse> | undefined;
      if (!answer || typeof answer.redirect !== 'string') throw new CloudApiError(200, say('halugraph sent an unexpected answer (no redirect)'));
      return { redirect: answer.redirect };
    },
    async me() {
      const body = (await call('me')) as Partial<CloudMeResponse> | undefined;
      if (!body || typeof body.user !== 'object' || body.user === null || !Array.isArray(body.projects)) {
        throw new CloudApiError(200, say('halugraph sent an unexpected answer (no user or projects)'));
      }
      // (halugraph AI) a malformed ai is dropped, the rest kept
      if ('ai' in body) {
        const { ai: sent, ...rest } = body;
        const ai = cloudAiInfoOf(sent);
        return { ...rest, ...(ai ? { ai } : {}) } as CloudMeResponse;
      }
      return body as CloudMeResponse;
    },
    logout: () => done(call('logout')),
    sessions: async () => (await call('sessions')) as CloudSessionsResponse,
    endSession: (id) => done(call('endSession', { id })),
    endAllSessions: () => done(call('endAllSessions')),
    async createProject(r) {
      const op = operationOf(await call('createProject', {}, r));
      if (!op) throw new CloudApiError(202, say('halugraph sent an unexpected answer (no operation)'));
      return op;
    },
    renameProject: async (slug, to) => projectOf(await call('renameProject', { slug }, { to })),
    trashProject: (slug, confirm) => done(call('trashProject', { slug }, { confirm })),
    stopProject: (slug) => done(call('stopProject', { slug })),
    rotatePreview: async (slug) => projectOf(await call('rotatePreview', { slug })),
    setTarget: async (slug, repoId) => projectOf(await call('setTarget', { slug }, { repoId })),
    emptyTrash: () => done(call('emptyTrash')),
    stopWorkspace: () => done(call('stopWorkspace')),
    restartWorkspace: async () => operationOf(await call('restartWorkspace')),
    async operation(id) {
      const op = operationOf(await call('operation', { id }));
      if (!op) throw new CloudApiError(200, say('halugraph sent an unexpected answer (no operation)'));
      return op;
    },
    githubRepos: async () => ((await call('githubRepos')) as GithubReposResponse).repos ?? [],
    assistants: async () => assistantsOf(await call('assistants')),
    disconnectAssistant: async (id) => assistantsOf(await call('disconnectAssistant', { id })),
    assistantRequest: async (id) => requestOf(await call('assistantRequest', { id })),
    approveAssistant: async (id, r) => redirectOf(await call('approveAssistant', { id }, { scopes: r.scopes, ...(r.current === undefined ? {} : { current: r.current }) })),
    refuseAssistant: async (id) => redirectOf(await call('refuseAssistant', { id })),
    adminOverview: async () => withAiChecked((await call('adminOverview')) as AdminOverviewResponse),
    adminAudit: async (before) => (await call('adminAudit', {}, undefined, { before })) as AdminAuditResponse,
    adminStopWorkspace: (id) => done(call('adminStopWorkspace', { id })),
    adminEndSessions: (id) => done(call('adminEndSessions', { id })),
    async publishSite(slug, r) {
      const body: CloudPublishRequest = { compile: r.compile, ...(r.makeDefault !== undefined ? { makeDefault: r.makeDefault } : {}) };
      const op = operationOf(await call('publishSite', { slug }, body));
      if (!op) throw new CloudApiError(202, say('halugraph sent an unexpected answer (no operation)'));
      return op;
    },
    unpublishSite: async (projectId) => publishOf(await call('unpublishSite', { id: projectId })),
    setDefaultSite: async (projectId) => publishOf(await call('setDefaultSite', {}, { projectId } satisfies CloudDefaultSiteRequest)),
    adminSites: async () => adminSitesOf(await call('adminSites')),
    adminUnpublishSite: async (id, project, reason) => adminSitesOf(await call('adminUnpublishSite', { id, project }, reasonOf(reason) satisfies AdminUnpublishSiteRequest)),
    adminPublishing: async (id, blocked, reason) => adminSitesOf(await call('adminPublishing', { id }, { blocked, ...reasonOf(reason) } satisfies AdminPublishingRequest)),
    async downloadCheck(slug) {
      const body = (await call('downloadCheck', { slug }, {})) as Partial<CloudZipCheckResponse> | undefined;
      if (!body || typeof body.file !== 'string' || typeof body.tree !== 'object' || body.tree === null) throw new CloudApiError(200, say('halugraph sent an unexpected answer (no download check)'));
      return body as CloudZipCheckResponse;
    },
    async download(slug, history) {
      const body = (await call('download', { slug }, { history } satisfies CloudDownloadRequest)) as Partial<CloudDownloadResponse> | undefined;
      if (!body || typeof body.url !== 'string' || typeof body.file !== 'string') throw new CloudApiError(200, say('halugraph sent an unexpected answer (no download link)'));
      return { url: body.url, file: body.file };
    },
    uploadZip: (path, file, opts = {}) => xhrUploadZip(path, file, { ...opts, onSignedOut: o.onSignedOut }),
    setArtist: async (r) => publishOf(await call('setArtist', {}, artistBody(r))),
    adminPinSite: async (id, project, r) => adminSitesOf(await call('adminPinSite', { id, project }, pinBody(r))),
    adminUnpinSite: async (id, project) => adminSitesOf(await call('adminUnpinSite', { id, project }, {})),
    changePassword: (r) => done(call('changePassword', {}, { current: r.current, next: r.next } satisfies PasswordChangeRequest)),
    adminCdKeys: async () => adminCdKeysOf(await call('adminCdKeys')),
  };
}
