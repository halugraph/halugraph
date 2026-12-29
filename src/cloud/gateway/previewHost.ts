/**
 * Preview hosts `<preview-id>.<preview_domain>` (spec §13.7): one origin per project, **for its owner only** (§13.7
 * Preview access). A request is served only with the gateway's preview **access cookie**; without one it is answered
 * before any project lookup, the same way for every well-formed preview id. Every request, in this order:
 *
 *   1. the `preview` rate limit per client IP (600 a minute) → 429;
 *   2. the canonical host: upper case or a trailing dot → 301 to the canonical preview origin, same path and query;
 *   3. GET / HEAD only → else 405 (`Allow: GET, HEAD`);
 *   4. path problems / a non-ASCII query → the preview 404; `/_/preview-auth` → the **callback**, `/_/preview-denied` →
 *      the **denied page**, any other `/_` path (unreserved escapes decoded) → the 404 — `/_` is the gateway's, never
 *      proxied. Only the callback comes before step 5 (a token there is burned whatever the request);
 *   5. a service-worker script request (`Service-Worker: script`, `Sec-Fetch-Dest: serviceworker`) → 200 with the
 *      **retiring worker**, at any path but the callback's — `/_` and path problems included, so that a worker an old
 *      build registered under `/_` (reserved only since preview access) is retired too — the same for every id;
 *      then *(spec §13.14)* `/robots.txt` exactly (the query ignored) → 200 `Disallow: /` + `Disallow: /*` (the
 *      second outranks the `Allow: /` of Cloudflare's managed robots.txt), `public, max-age=86400`,
 *      noindex — public and the same for every id, so it is answered before any cookie or lookup, and a build's own
 *      robots.txt is never served here (after the worker, so a worker registered there is retired too);
 *   6. a foreign subresource (`Sec-Fetch-Site` present and not `same-origin`, not a navigation) → 401;
 *   7. the access cookie (≤ 4 values tried: format, MAC, schema, `p`, `e`, the session alive, `UserStore.ownPreview`,
 *      the ACL). Without a valid one — a failed one is cleared — a **navigation** starts a hand-off (302 to the main
 *      site's `/_/preview-handoff?id&h&r` with a new signed state cookie), unless the **loop guard** stops it (a done
 *      marker under 30 s old or more than 4 access cookies → 403 "could not be opened"); a GET without
 *      `Sec-Fetch-Mode` (curl, an agent, an old browser) → 401 "Open this preview from halugraph" linking to the
 *      hand-off, with a state cookie; anything else (HEAD, subresources, speculative loads) → the same 401 without one;
 *   8. a valid cookie with less than 6 h left is re-issued on this answer (sliding; never a redirect);
 *   9. asleep (`peekProject` null) → 503 `Retry-After: 60` — a preview request never starts anything and is not activity;
 *  10. proxied to the supervisor's `/pv/<slug><path>` with the request allowlist (never a Cookie, never the terminal
 *      token) and the workspace key, without an `Origin` that is the page's own (`isOwnPreviewOrigin`); the answer keeps
 *      the build's own headers but Set-Cookie, Service-Worker-Allowed and Clear-Site-Data, with the preview response
 *      policy (`previewResponseHeaders`).
 *
 * Every answer of a preview host — proxied, the gateway's pages (framed by `<public_url>` only), redirects, the worker —
 * carries `Cache-Control: private, no-store`, `Cross-Origin-Resource-Policy: same-origin`, `Referrer-Policy:
 * no-referrer`, noindex, nosniff and, over https, HSTS. No API, login or WebSocket here (upgrades are refused by the
 * server).
 *
 * **Callback** `GET /_/preview-auth?t&r`: HEAD → 405; the token is redeemed (burned once its MAC, schema, boot id and
 * expiry check out); a request with Fetch Metadata that is not a navigation → an empty 403; then the state cookie (its
 * hash is the token's `h`), the session, the owner and the ACL. Success → the access cookie and a done marker, 302 to
 * `r`. Failure → 302 to `r` when a valid access cookie is present, else 302 to `/_/preview-denied?r=` and a journal line
 * `cloud-preview-token: <reason>` (diagnostic code, spec Appendix A.5; at most one a minute per IPv6 /64 or IPv4
 * address). No page is ever shown at a URL that holds a token. **Denied page** `GET`/`HEAD /_/preview-denied?r`: a valid
 * cookie → 302 `r`; else 403 with "Try again" and "Open in a new tab".
 *
 * **Hand-off** `GET /_/preview-handoff?id&h&r` (the main site; `handlePreviewHandoff`, called by server.ts after the
 * request checks of §13.3, which let a frame navigation from any site reach exactly this path): not a navigation → 403;
 * not GET → 405 `Allow: GET`; `id`, `h`, `r` each once and well-formed → else 400; signed out → top level: 302 to
 * sign-in with `return` = the hand-off, in a frame: the 401 frame page; access removed → 403; the `preview-handoff`
 * bucket of the session (30 a minute) → 429; not the owner's (admins included) → the preview 404 page and a
 * `request-refused` line `preview-not-owner` (the path only); the owner → 302 to `<the record's preview
 * origin>/_/preview-auth?t&r`. Its pages run no script (`asHandoffPage`). `POST /_/api/preview-handoff` (apiRoutes.ts,
 * the UI's completion) makes the same decision (`PreviewService.handoff`).
 *
 * **One preview service per gateway** (`createPreviewService`, bound to its `GatewayDeps` with `bindPreviewService`;
 * `previewServiceFor(deps)` finds it): the core and the completion route share its keys, boot id, burned nonces,
 * liveness map and `request-refused` limiter.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { PREVIEW_CALLBACK_PATH, PREVIEW_DENIED_PATH, PREVIEW_HANDOFF_PATH, WORKSPACE_KEY_HEADER } from '../../shared/cloudApi';
import { isValidPreviewId } from '../../shared/cloudNames';
import { previewCookieAttrs, previewCookieName, previewStateCookieName, readCookies, serializeCookie } from '../auth/cookies';
import { ipRateKey } from '../auth/rateLimit';
import type { AclSource, Clock, CloudConfig, GatewayDeps, ProjectRecord, RateLimiter, SessionRecord, SessionStore, UserProfile, UserStore, WorkspaceManager } from '../contracts';
import { previewPolicyHeaders } from './csp';
import { accessRemovedPage, asHandoffPage, asleepPage, asPreviewPage, errorPage, handoffFramePage, previewDeniedPage, previewNotFoundPage, previewSignInPage, sendPage, type Page } from './pages';
import {
  createPreviewAccess,
  isNavigation,
  isServiceWorkerScript,
  isSpeculative,
  isTopLevelNavigation,
  previewCookieValues,
  PREVIEW_DONE_MARKER_MS,
  PREVIEW_STATE_MAX_AGE_MS,
  RETIRING_WORKER,
  safePreviewPath,
  singleParams,
  type AccessCookie,
  type PreviewAccess,
} from './previewAccess';
import { decodeUnreserved, forwardRequestHeaders, isOwnPreviewOrigin, previewResponseHeaders, proxyPathProblem } from './policy';
import { proxyHttp, type ProxyLimits, type UpstreamPool } from './proxy';
import { createRefusalAudit, type RefusalAudit } from './refusalAudit';
import { PREVIEW_ROBOTS_TXT } from './site';
import { siteBrand } from '../siteBrand';

/** The `request-refused` reason of a signed-in hand-off or completion for an id the user does not own (spec §13.10). */
export const PREVIEW_NOT_OWNER = 'preview-not-owner';
/** The journal's code for a refused callback (spec Appendix A.5). */
export const PREVIEW_TOKEN_CODE = 'cloud-preview-token';
const STATE_HASH_RE = /^[A-Za-z0-9_-]{43}$/;
/** Journal lines of refused callbacks: one a minute per network, at most this many networks remembered. */
const JOURNAL_KEYS = 10_000;
/**
 * *(spec §13.14 Preview hosts)* `/robots.txt` on every preview host: `PREVIEW_ROBOTS_TXT`, the same text for every id —
 * nothing private, so a shared cache may keep it a day (it replaces the preview policy's `private, no-store`).
 */
const PREVIEW_ROBOTS_BODY = Buffer.from(PREVIEW_ROBOTS_TXT, 'utf8');
const PREVIEW_ROBOTS_HEADERS = { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'public, max-age=86400' } as const;

// ---------------------------------------------------------------------------------------------------------------
// the service

export interface PreviewServiceOptions {
  config: CloudConfig;
  sessionKey: Uint8Array;
  clock: Clock;
  users: Pick<UserStore, 'get'> & Partial<Pick<UserStore, 'ownPreview'>>;
  sessions: Pick<SessionStore, 'peek' | 'list' | 'onEnded'>;
  acl: Pick<AclSource, 'decide'>;
  rate: RateLimiter;
  /** `request-refused` lines (`preview-not-owner`); the gateway passes its own limiter. */
  refusals: Pick<RefusalAudit, 'refused'>;
  /** The journal. */
  log: (line: string) => void;
  monotonic?: () => number;
  bootId?: string;
}

/** What a hand-off or a completion decided for a signed-in, allowed user with valid parameters. */
export type HandoffOutcome = { kind: 'ok'; url: string } | { kind: 'limited'; retryAfterSec: number } | { kind: 'not-owner' };

/** A valid access cookie and what it opens. */
export interface ValidPreviewCookie {
  cookie: AccessCookie;
  slug: string;
  /** The session's expiresAt as last seen (renewals never pass it). */
  expiresAt: number;
}

export interface PreviewService {
  readonly config: CloudConfig;
  readonly access: PreviewAccess;
  /** The access and state cookie names of this deployment (`__Host-` over https). */
  readonly cookieNames: { access: string; state: string };
  /** The response policy of every preview-host answer (`previewPolicyHeaders`), computed once. */
  readonly policy: Readonly<Record<string, string>>;
  /** `<scheme>//<id>.<preview_domain>[:<preview_port>]`, the canonical preview origin. */
  previewOrigin(previewId: string): string;
  /** `id` and `h` well-formed (r is checked by the caller). */
  validParams(id: string, h: string): boolean;
  /** Steps 6–8 of the hand-off (rate limit, owner, mint) for a signed-in, allowed user; audits a refusal. */
  handoff(o: { user: UserProfile; session: SessionRecord; id: string; h: string; r: string; ip: string; requestId?: string; target: string }): HandoffOutcome;
  /** User `userId`'s project with preview id `previewId` (`UserStore.ownPreview`), if the ACL allows them. */
  checkOwner(userId: number, previewId: string): Promise<{ slug: string; login: string } | null>;
  /** The first valid access cookie of the request for preview `hostId` (≤ 4 tried), and whether one was present. */
  checkCookie(req: Pick<IncomingMessage, 'headers'>, hostId: string): Promise<{ valid: ValidPreviewCookie | null; present: boolean; tooMany: boolean }>;
  /** A refused callback, to the journal: at most one line a minute per IPv6 /64 or IPv4 address. */
  journalTokenRefusal(ip: string, reason: string): void;
  close(): void;
}

export function createPreviewService(o: PreviewServiceOptions): PreviewService {
  const config = o.config;
  const access = createPreviewAccess({ sessionKey: o.sessionKey, clock: o.clock, sessions: o.sessions, ...(o.monotonic ? { monotonic: o.monotonic } : {}), ...(o.bootId ? { bootId: o.bootId } : {}) });
  const mono = o.monotonic ?? (() => performance.now());
  const scheme = new URL(config.publicUrl).protocol;
  const domain = config.previewDomain.trim().toLowerCase().replace(/\.$/, '');
  const portPart = config.previewPort ? `:${config.previewPort}` : '';
  const previewOrigin = (id: string) => `${scheme}//${id}.${domain}${portPart}`;
  const journaled = new Map<string, number>();
  const cookieNames = { access: previewCookieName(config), state: previewStateCookieName(config) };
  const policy = Object.freeze(previewPolicyHeaders(config.publicUrl));

  const ownerOf = async (userId: number, previewId: string): Promise<{ slug: string; login: string } | null> => {
    let own: { slug: string; login: string } | null;
    if (typeof o.users.ownPreview === 'function') own = await o.users.ownPreview(userId, previewId);
    else {
      // a store without ownPreview: its profile (a clone) — correct, only dearer
      const p = await o.users.get(userId).catch(() => null);
      const r = p ? Object.values(p.projects).find((x) => x.previewId === previewId) : undefined;
      own = p && r ? { slug: r.slug, login: p.login } : null;
    }
    if (!own) return null;
    return o.acl.decide({ id: userId, login: own.login }).allowed ? own : null;
  };

  return {
    config,
    access,
    cookieNames,
    policy,
    previewOrigin,

    checkOwner: ownerOf,

    validParams(id, h) {
      return isValidPreviewId(id) && STATE_HASH_RE.test(h);
    },

    handoff(h) {
      const limited = o.rate.take('preview-handoff', h.session.publicId);
      if (!limited.ok) return { kind: 'limited', retryAfterSec: limited.retryAfterSec };
      // the user's own profile only — O(projects), never another user's (admins included)
      const project: ProjectRecord | undefined = Object.values(h.user.projects).find((p) => p.previewId === h.id);
      if (!project) {
        o.refusals.refused({ session: { publicId: h.session.publicId, actor: { id: h.user.id, login: h.user.login } }, ip: h.ip, requestId: h.requestId, target: h.target, reason: PREVIEW_NOT_OWNER });
        return { kind: 'not-owner' };
      }
      const t = access.mintToken({ p: project.previewId, u: h.user.id, s: h.session.publicId, h: h.h });
      return { kind: 'ok', url: `${previewOrigin(project.previewId)}${PREVIEW_CALLBACK_PATH}?${new URLSearchParams({ t, r: h.r }).toString()}` };
    },

    async checkCookie(req, hostId) {
      const { values, tooMany } = previewCookieValues(req, cookieNames.access);
      const present = values.length > 0 || tooMany;
      for (const v of values) {
        const cookie = access.openCookie(v, hostId);
        if (!cookie) continue;
        const pending = access.liveness(cookie.s, cookie.u);
        const live = pending instanceof Promise ? await pending : pending;
        if (!live.ok) continue;
        const own = await ownerOf(cookie.u, hostId);
        if (!own) continue;
        return { valid: { cookie, slug: own.slug, expiresAt: live.expiresAt }, present, tooMany };
      }
      return { valid: null, present, tooMany };
    },

    journalTokenRefusal(ip, reason) {
      const key = ipRateKey(ip);
      const now = mono();
      const last = journaled.get(key);
      if (last !== undefined && now - last < 60_000) return;
      journaled.delete(key);
      journaled.set(key, now);
      if (journaled.size > JOURNAL_KEYS) journaled.delete(journaled.keys().next().value as string);
      o.log(`gateway: ${PREVIEW_TOKEN_CODE}: ${reason} (client ${key})`);
    },

    close() {
      access.close();
    },
  };
}

const services = new WeakMap<GatewayDeps, PreviewService>();

/** The gateway binds its preview service to its deps, for the route modules (the completion). */
export function bindPreviewService(deps: GatewayDeps, service: PreviewService): void {
  services.set(deps, service);
}

/**
 * The preview service of these deps: the one the gateway bound, else (route modules tested without a gateway) one made
 * from the deps, with a `request-refused` limiter of its own.
 */
export function previewServiceFor(deps: GatewayDeps): PreviewService {
  let s = services.get(deps);
  if (!s) {
    s = createPreviewService({
      config: deps.config,
      sessionKey: deps.secrets.sessionKey,
      clock: deps.clock,
      users: deps.users,
      sessions: deps.sessions,
      acl: deps.acl,
      rate: deps.rate,
      refusals: createRefusalAudit(deps.audit, { clock: deps.clock, log: deps.log }),
      log: deps.log,
    });
    services.set(deps, s);
  }
  return s;
}

// ---------------------------------------------------------------------------------------------------------------
// the preview host

export interface PreviewHostOptions {
  service: PreviewService;
  workspaces: Pick<WorkspaceManager, 'peekProject'>;
  rate: RateLimiter;
  pool: Pick<UpstreamPool, 'agentFor'>;
  /** The Host header the supervisor gets (the public host). */
  upstreamHost: string;
  limits?: Partial<ProxyLimits>;
  log?: (line: string) => void;
  /** Tests: instead of the real proxy. */
  proxy?: typeof proxyHttp;
}

function headerValue(req: Pick<IncomingMessage, 'headers'>, name: string): string | undefined {
  const v = req.headers[name];
  return v === undefined ? undefined : (Array.isArray(v) ? v.join(', ') : v).trim().toLowerCase();
}

/** Any Fetch Metadata (or a speculative load's purpose) — a browser that says what the request is. */
function hasFetchMetadata(req: Pick<IncomingMessage, 'headers'>): boolean {
  return req.headers['sec-fetch-mode'] !== undefined || req.headers['sec-fetch-site'] !== undefined || req.headers['sec-fetch-dest'] !== undefined || isSpeculative(req.headers);
}

/** One preview-host answer in the making: the cookies it sets, and how it is sent (no closures per request). */
interface PreviewAnswer {
  req: IncomingMessage;
  res: ServerResponse;
  svc: PreviewService;
  previewId: string;
  ip: string;
  head: boolean;
  setCookies: string[];
}

function withCookies(a: PreviewAnswer, h: Record<string, string>): Record<string, string | string[]> {
  return a.setCookies.length > 0 ? { ...h, 'set-cookie': a.setCookies } : h;
}

function sendPreviewPage(a: PreviewAnswer, p: Page): void {
  const q = asPreviewPage({ publicUrl: a.svc.config.publicUrl }, p);
  sendPage(a.res, { ...q, headers: withCookies(a, q.headers) as Record<string, string> }, a.head);
}

function sendPreviewRedirect(a: PreviewAnswer, status: 301 | 302, location: string): void {
  a.res.writeHead(status, withCookies(a, { ...a.svc.policy, location, 'content-length': '0' }));
  a.res.end();
}

function sendPreviewEmpty(a: PreviewAnswer, status: number, extra: Record<string, string> = {}): void {
  a.res.writeHead(status, withCookies(a, { ...a.svc.policy, 'content-length': '0', ...extra }));
  a.res.end();
}

/** A new state cookie (set on the answer), and the hand-off URL bound to it. */
function startHandoff(a: PreviewAnswer, to: string): string {
  const state = a.svc.access.newState(a.previewId);
  a.setCookies.push(serializeCookie(a.svc.cookieNames.state, state.value, previewCookieAttrs(PREVIEW_STATE_MAX_AGE_MS / 1000)));
  return `${a.svc.config.publicUrl}${PREVIEW_HANDOFF_PATH}?${new URLSearchParams({ id: a.previewId, h: state.hash, r: to }).toString()}`;
}

export async function handlePreviewRequest(req: IncomingMessage, res: ServerResponse, previewId: string, ip: string, o: PreviewHostOptions): Promise<void> {
  const svc = o.service;
  const config = svc.config;
  const access = svc.access;
  const ctx = { publicUrl: config.publicUrl, brand: siteBrand(config) };
  const a: PreviewAnswer = { req, res, svc, previewId, ip, head: req.method === 'HEAD', setCookies: [] };

  // 1. rate limit
  const limited = o.rate.take('preview', ip);
  if (!limited.ok) return sendPreviewPage(a, errorPage(ctx, 429, 'Too many requests', 'Slow down a little.', { 'retry-after': String(limited.retryAfterSec) }));
  // 2. the canonical host (cookies and the callback live on one host)
  const origin = svc.previewOrigin(previewId);
  const raw = req.url ?? '';
  if ((req.headers.host ?? '') !== origin.slice(origin.indexOf('//') + 2)) {
    return sendPreviewRedirect(a, 301, `${origin}${raw.startsWith('/') && !/[^\x21-\x7e]/.test(raw) ? raw : '/'}`);
  }
  // 3. method
  if (req.method !== 'GET' && req.method !== 'HEAD') return sendPreviewPage(a, errorPage(ctx, 405, 'Not allowed', 'A preview only answers GET and HEAD.', { allow: 'GET, HEAD' }));
  // 4. path and query; /_ is the gateway's. Only the callback comes before step 5: a token there is burned and
  //    refused whatever the request, a service-worker script request included.
  const q = raw.indexOf('?');
  const path = q < 0 ? raw : raw.slice(0, q);
  const query = q < 0 ? '' : raw.slice(q);
  const pathOk = proxyPathProblem(path) === null && !/[^\x21-\x7e]/.test(query);
  if (pathOk && path === PREVIEW_CALLBACK_PATH) return previewCallback(a, query);
  // 5. service workers: a fixed worker that removes itself, before any cookie and at any other path — /_ included:
  //    nothing there was reserved before preview access, so an old build's worker may live at /_/sw.js, and its
  //    update must get this worker, not the 404 (a failed update keeps the old worker installed)
  if (isServiceWorkerScript(req.headers)) {
    const body = Buffer.from(RETIRING_WORKER, 'utf8');
    res.writeHead(200, { ...svc.policy, 'content-type': 'text/javascript; charset=utf-8', 'content-length': String(body.length) });
    res.end(a.head ? undefined : body);
    return;
  }
  // 5b. robots.txt (spec §13.14 Preview hosts): the gateway's fixed `PREVIEW_ROBOTS_TXT`, public, before any cookie or
  //     lookup — the same for every id, so it tells nothing; a build's own robots.txt is never served here
  if (path === '/robots.txt') {
    res.writeHead(200, { ...svc.policy, ...PREVIEW_ROBOTS_HEADERS, 'content-length': String(PREVIEW_ROBOTS_BODY.length) });
    res.end(a.head ? undefined : PREVIEW_ROBOTS_BODY);
    return;
  }
  if (!pathOk) return sendPreviewPage(a, previewNotFoundPage(ctx));
  if (path === PREVIEW_DENIED_PATH) return previewDenied(a, query);
  const decoded = path.includes('%') ? decodeUnreserved(path) : path;
  if (decoded === '/_' || decoded.startsWith('/_/')) return sendPreviewPage(a, previewNotFoundPage(ctx));
  // 6. foreign subresources: never with the owner's cookie
  const site = headerValue(req, 'sec-fetch-site');
  const navigation = isNavigation(req.method, req.headers);
  if (site !== undefined && site !== 'same-origin' && !navigation) return sendPreviewPage(a, previewSignInPage(ctx, safePreviewPath(path + query)));
  // 7. the access cookie
  const checked = await svc.checkCookie(req, previewId);
  const valid = checked.valid;
  if (!valid) {
    if (checked.present) a.setCookies.push(serializeCookie(svc.cookieNames.access, '', previewCookieAttrs(0)));
    const r = safePreviewPath(path + query);
    if (navigation) {
      if (checked.tooMany || access.freshDoneMarker(readCookies(req, svc.cookieNames.state), previewId)) return sendPreviewPage(a, previewDeniedPage(ctx, r));
      return sendPreviewRedirect(a, 302, startHandoff(a, r));
    }
    if (req.method === 'GET' && req.headers['sec-fetch-mode'] === undefined && !isSpeculative(req.headers)) return sendPreviewPage(a, previewSignInPage(ctx, startHandoff(a, r)));
    return sendPreviewPage(a, previewSignInPage(ctx, r));
  }
  // 8. sliding renewal
  if (access.needsRenewal(valid.cookie)) {
    const next = access.issueCookie(valid.cookie, valid.expiresAt);
    a.setCookies.push(serializeCookie(svc.cookieNames.access, next.value, previewCookieAttrs(next.maxAgeSec)));
  }
  // 9. asleep: a preview never starts anything
  const target = o.workspaces.peekProject(valid.cookie.u, valid.slug);
  if (!target) return sendPreviewPage(a, asleepPage(ctx));
  // 10. the proxy
  const forwarded = forwardRequestHeaders(req.headers, { upgrade: false, preview: true });
  if (forwarded.origin !== undefined && isOwnPreviewOrigin(forwarded.origin, req.headers.host, config.publicUrl)) delete forwarded.origin;
  const setCookies = a.setCookies;
  await (o.proxy ?? proxyHttp)({
    req,
    res,
    host: target.host,
    port: target.port,
    path: `${target.previewPathPrefix}${path}${query}`,
    headers: { ...forwarded, host: o.upstreamHost, [WORKSPACE_KEY_HEADER]: target.key },
    agent: o.pool.agentFor(valid.cookie.u),
    limits: o.limits,
    judge: (up) => {
      const status = up.statusCode ?? 502;
      if (status < 200 || status > 599) return { ok: false, reason: `status ${status}` };
      const headers = previewResponseHeaders(up.headers, config.publicUrl);
      if (setCookies.length > 0) headers['set-cookie'] = setCookies;
      return { ok: true, status, headers };
    },
    fail: (status, error) => sendPreviewPage(a, errorPage(ctx, status, status === 504 ? 'The preview did not answer' : 'The preview is not available', error)),
    log: o.log,
  });
}

/** `GET /_/preview-auth?t&r`: never a page at this URL (it holds a token). */
async function previewCallback(a: PreviewAnswer, query: string): Promise<void> {
  const { req, svc, previewId } = a;
  const access = svc.access;
  if (req.method !== 'GET') return sendPreviewEmpty(a, 405, { allow: 'GET' });
  const params = new URLSearchParams(query);
  const rs = params.getAll('r');
  const ts = params.getAll('t');
  const to = rs.length === 1 ? safePreviewPath(rs[0]) : '/';
  // burned here once its MAC, schema, boot id and expiry check out — whatever happens next
  const redeemed = access.redeemToken(ts.length === 1 && rs.length === 1 ? ts[0] : null, previewId);
  if (hasFetchMetadata(req) && !isNavigation(req.method, req.headers)) {
    svc.journalTokenRefusal(a.ip, 'not a navigation');
    return sendPreviewEmpty(a, 403);
  }
  let reason: string = redeemed.ok ? 'state' : redeemed.reason;
  if (redeemed.ok) {
    const t = redeemed.token;
    if (access.stateMatches(readCookies(req, svc.cookieNames.state), previewId, t.h)) {
      const live = await access.liveness(t.s, t.u);
      reason = 'session ended';
      if (live.ok) {
        const owner = await svc.checkOwner(t.u, previewId);
        reason = 'not the owner';
        if (owner) {
          const c = access.issueCookie({ p: previewId, u: t.u, s: t.s }, live.expiresAt);
          a.setCookies.push(serializeCookie(svc.cookieNames.access, c.value, previewCookieAttrs(c.maxAgeSec)));
          a.setCookies.push(serializeCookie(svc.cookieNames.state, access.doneMarker(previewId), previewCookieAttrs(PREVIEW_DONE_MARKER_MS / 1000)));
          return sendPreviewRedirect(a, 302, to);
        }
      }
    }
  }
  // a reload of a used callback, Back, a second tab that lost the race: the cookie is there already
  if ((await svc.checkCookie(req, previewId)).valid) return sendPreviewRedirect(a, 302, to);
  svc.journalTokenRefusal(a.ip, reason);
  return sendPreviewRedirect(a, 302, `${PREVIEW_DENIED_PATH}?${new URLSearchParams({ r: to }).toString()}`);
}

/** `GET`/`HEAD /_/preview-denied?r`. */
async function previewDenied(a: PreviewAnswer, query: string): Promise<void> {
  const rs = new URLSearchParams(query).getAll('r');
  const to = rs.length === 1 ? safePreviewPath(rs[0]) : '/';
  if ((await a.svc.checkCookie(a.req, a.previewId)).valid) return sendPreviewRedirect(a, 302, to);
  return sendPreviewPage(a, previewDeniedPage({ publicUrl: a.svc.config.publicUrl }, to));
}

// ---------------------------------------------------------------------------------------------------------------
// the main site's hand-off

export interface HandoffWho {
  session: SessionRecord;
  user: UserProfile;
  allowed: boolean;
}

/** `GET /_/preview-handoff?id&h&r` on the public host (see the module header). */
export async function handlePreviewHandoff(req: IncomingMessage, res: ServerResponse, who: HandoffWho | null, o: { service: PreviewService; ip: string; requestId: string }): Promise<void> {
  const svc = o.service;
  const config = svc.config;
  const ctx = { publicUrl: config.publicUrl, auth: config.auth, brand: siteBrand(config) };
  const head = req.method === 'HEAD';
  const page = (p: Page) => sendPage(res, asHandoffPage(ctx, p), head);
  const redirect = (location: string) => {
    res.writeHead(302, { location, 'cache-control': 'private, no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff', 'content-length': '0' });
    res.end();
  };
  // 1. a navigation of a document or a frame (the request checks of §13.3 refused other sites' others already)
  const mode = headerValue(req, 'sec-fetch-mode');
  const dest = headerValue(req, 'sec-fetch-dest');
  if ((mode !== undefined && mode !== 'navigate') || (dest !== undefined && !['document', 'iframe', 'frame'].includes(dest)) || isSpeculative(req.headers)) {
    return page(errorPage(ctx, 403, 'Not allowed', 'Open the preview itself.'));
  }
  // 2. GET only: minting a token is not a read
  if (req.method !== 'GET') return page(errorPage(ctx, 405, 'Not allowed', 'The preview hand-off only answers GET.', { allow: 'GET' }));
  // 3. id, h and r, each once
  const raw = req.url ?? '';
  const q = raw.indexOf('?');
  const params = singleParams(new URLSearchParams(q < 0 ? '' : raw.slice(q + 1)), ['id', 'h', 'r'] as const);
  if (!params || !svc.validParams(params.id, params.h)) return page(errorPage(ctx, 400, 'Bad request', ctx.brand.say('This preview link is damaged. Open the preview from halugraph.')));
  const r = safePreviewPath(params.r);
  const self = `${PREVIEW_HANDOFF_PATH}?${new URLSearchParams({ id: params.id, h: params.h, r }).toString()}`;
  // 4. signed out: sign in top-level (never inside a frame), then come back here
  if (!who) {
    if (isTopLevelNavigation(req.headers)) return redirect(`/_/auth/login?return=${encodeURIComponent(self)}`);
    return page(handoffFramePage(ctx, `${svc.previewOrigin(params.id)}${r}`));
  }
  // 5. access removed
  if (!who.allowed) return page(accessRemovedPage(ctx));
  // 6.–8. rate limit, owner, token
  const out = svc.handoff({ user: who.user, session: who.session, id: params.id, h: params.h, r, ip: o.ip, requestId: o.requestId, target: PREVIEW_HANDOFF_PATH });
  if (out.kind === 'limited') return page(errorPage(ctx, 429, 'Too many preview sign-ins', 'Wait a minute, then reload.', { 'retry-after': String(out.retryAfterSec) }));
  if (out.kind === 'not-owner') return page(previewNotFoundPage(ctx));
  return redirect(out.url);
}
