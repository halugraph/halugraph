/**
 * Which dashboard page a location shows, and the links the dashboard builds (spec §13.2, §13.3, §13.8). Pure.
 *
 *   /<login>/                 the user's dashboard (the gateway serves it to the owner only)
 *   /<login>/?target=<slug>   the same, with the push target picker of <slug> open (GitRemoteInfo.github.targetUrl)
 *   /_/admin/                 the admin page (admins only; the gateway answers 404 to everyone else)
 *   /_/signin?return=<path>   *(auth: password)* the sign-in page (GET /_/auth/login sends the browser here;
 *                             it posts to POST /_/auth/password and then goes to `safeRedirect(answer.redirect)`)
 *   /_/signup?return=<path>   *(spec §13.3 Sign-up with a CD-Key)* the sign-up page (it posts to POST /_/auth/signup)
 *   /_/connect?request=<id>   *(assistants, spec §13.19)* the consent page (GET /_/oauth/authorize sends the browser here)
 */
import { SIGNUP_LINK } from '../shared/cloudApi';
import { isValidSlug, normalizeLogin } from '../shared/cloudNames';

export type DashRoute = { kind: 'dashboard'; login: string } | { kind: 'admin' } | { kind: 'signin' } | { kind: 'signup' } | { kind: 'connect' } | { kind: 'unknown' };

export const ADMIN_PATH = '/_/admin/';
export const SIGN_IN_PATH = '/_/auth/login';
/** *(auth: password)* The sign-in page (the dashboard build, served by the gateway; spec §13.3 Password sign-in). */
export const SIGN_IN_PAGE_PATH = '/_/signin';
/** *(spec §13.3 Sign-up with a CD-Key)* The sign-up page (the dashboard build too; only with `signup:` in cloud.yaml). */
export const SIGN_UP_PAGE_PATH: string = SIGNUP_LINK.path;
/** *(assistants, spec §13.19)* The consent page; `requestFromSearch` reads its one parameter. */
export const CONNECT_PATH = '/_/connect';
/** The query parameter that opens a project's push target picker. */
export const TARGET_PARAM = 'target';

export function routeOf(pathname: string): DashRoute {
  if (pathname === '/_/admin' || pathname.startsWith(ADMIN_PATH)) return { kind: 'admin' };
  if (pathname === SIGN_IN_PAGE_PATH || pathname === `${SIGN_IN_PAGE_PATH}/`) return { kind: 'signin' };
  if (pathname === SIGN_UP_PAGE_PATH || pathname === `${SIGN_UP_PAGE_PATH}/`) return { kind: 'signup' };
  if (pathname === CONNECT_PATH) return { kind: 'connect' };
  const m = /^\/([^/]+)\/?$/.exec(pathname);
  if (!m || m[1] === '_') return { kind: 'unknown' };
  const login = normalizeLogin(m[1]);
  return login === null ? { kind: 'unknown' } : { kind: 'dashboard', login };
}

/** The slug of `?target=<slug>`, when it is a valid slug. */
export function targetFromSearch(search: string): string | null {
  const slug = new URLSearchParams(search).get(TARGET_PARAM);
  return slug !== null && isValidSlug(slug) ? slug : null;
}

/** *(assistants)* The id of `?request=<id>` when it looks like one. */
export function requestFromSearch(search: string): string | null {
  const id = new URLSearchParams(search).get('request');
  return id !== null && /^[A-Za-z0-9_-]{1,100}$/.test(id) ? id : null;
}

/**
 * *(assistants)* Where the browser may go after the consent page: an https address of the host the page named (`http:` only for a
 * program on this computer), without a user name; else null.
 */
export function assistantRedirect(raw: string, request: { returnHost: string; local?: true }): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  const scheme = u.protocol === 'https:' || (request.local === true && u.protocol === 'http:');
  return scheme && u.host === request.returnHost && u.username === '' && u.password === '' ? raw : null;
}

/** A same-site path the sign-in may return to (the gateway checks it again, spec §13.3). */
function safeReturn(path: string): string {
  if (!path.startsWith('/') || path.startsWith('//') || path.startsWith('/\\')) return '/';
  for (const ch of path) {
    const c = ch.codePointAt(0)!;
    if (c < 0x20 || c === 0x7f) return '/';
  }
  return path;
}

/**
 * *(auth: password)* Where the browser may go after signing in: a path on this site (the gateway's own return rule,
 * `safeReturnPath`: no other origin, no `//`, no backslash, no control character, ≤ 2048 characters, never back to
 * `/_/auth/…`) — and never back to the sign-in or sign-up page itself. Anything else → `/`.
 */
export function safeRedirect(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2048) return '/';
  if (!raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\')) return '/';
  for (const ch of raw) {
    const c = ch.codePointAt(0)!;
    if (c < 0x20 || c === 0x7f) return '/';
  }
  let u: URL;
  try {
    u = new URL(raw, 'https://return.invalid');
  } catch {
    return '/';
  }
  if (u.origin !== 'https://return.invalid') return '/';
  const out = u.pathname + u.search;
  if (!out.startsWith('/') || out.startsWith('//') || out.includes('\\')) return '/';
  if (/^\/_\/(?:auth|signin|signup)(?:\/|$)/i.test(u.pathname)) return '/';
  return out;
}

/** *(auth: password)* The `return` of the sign-in page's query when it is a safe path (`safeRedirect`), else null. */
export function returnFromSearch(search: string): string | null {
  const raw = new URLSearchParams(search).get('return');
  if (raw === null || raw === '') return null;
  const safe = safeRedirect(raw);
  return safe === '/' && raw !== '/' ? null : safe;
}

/** `path` (the sign-in or the sign-up page) with the `return` of this page, when it has one. */
export function withReturn(path: string, ret: string | null): string {
  return ret === null ? path : `${path}?return=${encodeURIComponent(ret)}`;
}

/** The sign-in page that comes back to `returnPath`. */
export function signInUrl(returnPath: string): string {
  return `${SIGN_IN_PATH}?return=${encodeURIComponent(safeReturn(returnPath))}`;
}

/**
 * The one-click GitHub re-authorization (a new sign-in; spec §13.3: the user token lives in memory only), back to
 * the dashboard with the push target picker of `slug` open.
 */
export function authorizeUrl(login: string, slug: string | null): string {
  return signInUrl(slug === null ? `/${login}/` : `/${login}/?${TARGET_PARAM}=${encodeURIComponent(slug)}`);
}

/** "Create the repository on GitHub" (spec §13.8 step 1), on the GitHub of the app's install link. */
export function newRepoUrl(installUrl: string, slug: string, login: string): string {
  let origin = 'https://github.com';
  try {
    const u = new URL(installUrl);
    if (u.protocol === 'https:' || u.protocol === 'http:') origin = u.origin;
  } catch {
    // not a URL: the public GitHub
  }
  const q = new URLSearchParams({ name: slug, owner: login, visibility: 'private' });
  return `${origin}/new?${q.toString()}`;
}
