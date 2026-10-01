/**
 * Which dashboard page a location shows, and the links the dashboard builds (spec §13.2, §13.3, §13.8). Pure.
 *
 *   /<login>/                 the user's dashboard (the gateway serves it to the owner only)
 *   /<login>/?target=<slug>   the same, with the push target picker of <slug> open (GitRemoteInfo.github.targetUrl)
 *   /_/admin/                 the admin page (admins only; the gateway answers 404 to everyone else)
 */
import { isValidSlug, normalizeLogin } from '../shared/cloudNames';

export type DashRoute = { kind: 'dashboard'; login: string } | { kind: 'admin' } | { kind: 'unknown' };

export const ADMIN_PATH = '/_/admin/';
export const SIGN_IN_PATH = '/_/auth/login';
/** The query parameter that opens a project's push target picker. */
export const TARGET_PARAM = 'target';

export function routeOf(pathname: string): DashRoute {
  if (pathname === '/_/admin' || pathname.startsWith(ADMIN_PATH)) return { kind: 'admin' };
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

/** A same-site path the sign-in may return to (the gateway checks it again, spec §13.3). */
function safeReturn(path: string): string {
  if (!path.startsWith('/') || path.startsWith('//') || path.startsWith('/\\')) return '/';
  for (const ch of path) {
    const c = ch.codePointAt(0)!;
    if (c < 0x20 || c === 0x7f) return '/';
  }
  return path;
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
