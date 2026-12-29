/**
 * The gateway's own cookies (spec §13.3): the session (`__Host-halugraph`) and the login record
 * (`__Host-halugraph-login`). Over plain http — development only — the names are `hlg_session` / `hlg_login` and
 * `Secure` is left out (a browser drops `__Host-` cookies without it). The scheme of `public_url` decides, never a
 * request header. Values never contain anything but cookie-octets, so no attribute can be injected.
 *
 * Preview access (spec §13.7): on a preview host the access cookie (`__Host-halugraph-preview`) and the state cookie of
 * a hand-off (`__Host-halugraph-preview-state`) are `Secure; HttpOnly; SameSite=None; Partitioned; Path=/` in every
 * deployment — over plain http too (variant A: Chromium keeps `Secure` and partitioned cookies on `http://*.localhost`,
 * measured before this was built); only the names lose `__Host-` there (`hlg_preview`, `hlg_preview_state`).
 * `SameSite=None` and `Partitioned` each need `Secure` (`serializeCookie` throws otherwise). `readCookies` returns every
 * value of a name: a browser may hold a partitioned and an unpartitioned one, and a junk value a script wrote.
 */
import type { IncomingMessage } from 'node:http';
import {
  ASSISTANT_COOKIE_DEV,
  ASSISTANT_COOKIE_SECURE,
  LOGIN_COOKIE_DEV,
  LOGIN_COOKIE_SECURE,
  PREVIEW_COOKIE_DEV,
  PREVIEW_COOKIE_SECURE,
  PREVIEW_STATE_COOKIE_DEV,
  PREVIEW_STATE_COOKIE_SECURE,
  SESSION_COOKIE_DEV,
  SESSION_COOKIE_SECURE,
} from '../../shared/cloudApi';
import type { CloudConfig } from '../contracts';

type UrlConfig = Pick<CloudConfig, 'publicUrl'>;

export function isHttpsPublic(config: UrlConfig): boolean {
  return /^https:\/\//i.test(config.publicUrl);
}

export function sessionCookieName(config: UrlConfig): string {
  return isHttpsPublic(config) ? SESSION_COOKIE_SECURE : SESSION_COOKIE_DEV;
}

export function loginCookieName(config: UrlConfig): string {
  return isHttpsPublic(config) ? LOGIN_COOKIE_SECURE : LOGIN_COOKIE_DEV;
}

/** *(assistants, spec §13.19)* The cookie that binds an assistant's request to its browser. */
export function assistantCookieName(config: UrlConfig): string {
  return isHttpsPublic(config) ? ASSISTANT_COOKIE_SECURE : ASSISTANT_COOKIE_DEV;
}

/** The preview access cookie of a preview host (spec §13.7). */
export function previewCookieName(config: UrlConfig): string {
  return isHttpsPublic(config) ? PREVIEW_COOKIE_SECURE : PREVIEW_COOKIE_DEV;
}

/** The state cookie of a preview hand-off, and its done marker (spec §13.7). */
export function previewStateCookieName(config: UrlConfig): string {
  return isHttpsPublic(config) ? PREVIEW_STATE_COOKIE_SECURE : PREVIEW_STATE_COOKIE_DEV;
}

export interface CookieAttrs {
  path?: string;
  /** Seconds; 0 deletes the cookie. */
  maxAge?: number;
  secure?: boolean;
  httpOnly?: boolean;
  /** `None` needs `secure`. */
  sameSite?: 'Lax' | 'Strict' | 'None';
  /** CHIPS: keyed to the top-level site; needs `secure`. */
  partitioned?: boolean;
}

/** The attributes of every gateway cookie: Path=/, HttpOnly, SameSite=Lax, Secure over https. */
export function cookieAttrs(config: UrlConfig, maxAge?: number): CookieAttrs {
  return { path: '/', maxAge, secure: isHttpsPublic(config), httpOnly: true, sameSite: 'Lax' };
}

/**
 * The attributes of the preview access and state cookies (spec §13.7), over https and http alike:
 * `Path=/; Max-Age=<s>; Secure; HttpOnly; SameSite=None; Partitioned` (no `Domain`: host-only).
 */
export function previewCookieAttrs(maxAge: number): CookieAttrs {
  return { path: '/', maxAge, secure: true, httpOnly: true, sameSite: 'None', partitioned: true };
}

const NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
// RFC 6265 cookie-octet: %x21 / %x23-2B / %x2D-3A / %x3C-5B / %x5D-7E
const VALUE_RE = /^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]*$/;

export function serializeCookie(name: string, value: string, attrs: CookieAttrs): string {
  if (!NAME_RE.test(name)) throw new Error(`invalid cookie name ${JSON.stringify(name)}`);
  if (!VALUE_RE.test(value)) throw new Error(`invalid value for cookie ${name}`);
  if (name.startsWith('__Host-')) {
    if (!attrs.secure) throw new Error(`${name}: a __Host- cookie needs Secure`);
    if (attrs.path !== '/') throw new Error(`${name}: a __Host- cookie needs Path=/`);
  }
  if (name.startsWith('__Secure-') && !attrs.secure) throw new Error(`${name}: a __Secure- cookie needs Secure`);
  if (attrs.sameSite === 'None' && !attrs.secure) throw new Error(`${name}: SameSite=None needs Secure`);
  if (attrs.partitioned && !attrs.secure) throw new Error(`${name}: Partitioned needs Secure`);
  const parts = [`${name}=${value}`];
  if (attrs.path !== undefined) {
    if (!/^\/[\x21-\x3a\x3c-\x7e]*$/.test(attrs.path)) throw new Error(`invalid cookie path ${JSON.stringify(attrs.path)}`);
    parts.push(`Path=${attrs.path}`);
  }
  if (attrs.maxAge !== undefined) {
    if (!Number.isSafeInteger(attrs.maxAge) || attrs.maxAge < 0) throw new Error(`invalid Max-Age ${attrs.maxAge}`);
    parts.push(`Max-Age=${attrs.maxAge}`);
  }
  if (attrs.secure) parts.push('Secure');
  if (attrs.httpOnly) parts.push('HttpOnly');
  if (attrs.sameSite) parts.push(`SameSite=${attrs.sameSite}`);
  if (attrs.partitioned) parts.push('Partitioned');
  return parts.join('; ');
}

/** A Set-Cookie value that deletes the gateway cookie `name`. */
export function clearCookie(config: UrlConfig, name: string): string {
  return serializeCookie(name, '', cookieAttrs(config, 0));
}

/** Every value of the cookies named exactly `name`, in the order the browser sent them (quotes stripped). */
function* cookieValues(req: Pick<IncomingMessage, 'headers'>, name: string): Generator<string> {
  const raw = req.headers.cookie;
  if (raw === undefined) return;
  const header = Array.isArray(raw) ? raw.join('; ') : raw;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    let value = part.slice(eq + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    yield value;
  }
}

/** The value of the first cookie named exactly `name` in the request, or null. */
export function readCookie(req: Pick<IncomingMessage, 'headers'>, name: string): string | null {
  for (const v of cookieValues(req, name)) return v;
  return null;
}

/** Every value of the cookies named exactly `name`, in order (spec §13.7: the preview cookies). */
export function readCookies(req: Pick<IncomingMessage, 'headers'>, name: string): string[] {
  return [...cookieValues(req, name)];
}
