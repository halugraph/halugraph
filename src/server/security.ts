/**
 * Transport security for the halugraph server (spec §5.3). The server only ever listens on this machine,
 * but a browser on it may visit hostile pages, so:
 *
 *  - Mutating requests (POST/PUT/PATCH/DELETE) must be `Content-Type: application/json` → else 415.
 *    Browsers cannot send that cross-origin without a CORS preflight, which we never answer.
 *    The one exception *(M3, spec §12)* is the attachment upload `PUT /api/assets` (`isAssetUpload`): raw
 *    bytes with any well-formed content type that is NOT CORS-safelisted (`application/octet-stream` or the
 *    file's own type) — such a request needs a preflight just the same. `text/plain`,
 *    `multipart/form-data`, `application/x-www-form-urlencoded` (what a form or a no-preflight fetch can
 *    send), a missing or malformed type → 415 (`uploadContentTypeProblem`).
 *  - An `Origin` header, when present, must be the server's own origin → else 403. Accepted: `http://`
 *    + localhost / 127.0.0.1 / [::1] / the configured host, on the server's port; an explicitly allowed
 *    origin (`--allow-origin`, the Vite dev server); or an origin equal to the request's Host header
 *    (a same-origin page reached through a proxy that keeps the Host, again only for allowed hosts).
 *  - The `Host` header (TCP only; the unix socket has no Host semantics) must name localhost,
 *    127.0.0.1, [::1] or the configured host — the port is not compared, DNS rebinding changes the
 *    name — else 403. When bound to all interfaces (0.0.0.0 / ::) any IP literal is accepted, never a
 *    DNS name.
 *  - A browser request made by a page of ANOTHER origin without CORS — `<img>`, `<script>`,
 *    `fetch(…, {mode: 'no-cors'})`: no `Origin` header, Fetch Metadata `Sec-Fetch-Site: same-site |
 *    cross-site` and a mode other than navigation — → 403. The preview origin (same host, another port)
 *    is "same-site", so a generated app cannot even fire GETs at the API; links and frames (navigations)
 *    still open the UI. Clients without Fetch Metadata (curl, the python client) are unaffected.
 *  - Every response carries `Cross-Origin-Resource-Policy: same-origin` (no cross-origin no-cors reads,
 *    also in browsers without Fetch Metadata).
 *  - JSON bodies are limited to 10 MB (→ 413 from the parser).
 *  - No CORS headers are ever sent.
 *  - Upgrades (`/ws`, `/ws/terminal/*`, *(M6)* the MCP endpoint `/mcp`, spec §6.5) go through
 *    `checkUpgrade`: the same Host / Origin rules (a browser cannot send `Upgrade: halugraph-mcp` anyway).
 */
import type { IncomingMessage } from 'node:http';
import net from 'node:net';
import express, { type RequestHandler } from 'express';
import { AGENT_CLIENT_HEADER, AGENT_CLIENT_VALUE } from '../shared/api';
import { say } from './siteWords';

export const BODY_LIMIT_BYTES = 10 * 1024 * 1024;
const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const LOOPBACK_NAMES = ['localhost', '127.0.0.1', '[::1]'];
const WILDCARD_HOSTS = new Set(['0.0.0.0', '::', '[::]', '']);

export interface SecurityOptions {
  /** The configured listen host (`--host`), e.g. 127.0.0.1, ::1, 0.0.0.0, my-box.local. */
  host: string;
  /** The actual TCP port; null while unknown (then any port of an allowed host is accepted). */
  port: () => number | null;
  /** Extra origins accepted verbatim (e.g. `http://localhost:5173` for the Vite dev server). */
  allowOrigins?: string[];
}

/** A rejected request: HTTP status + ApiError body. */
export interface SecurityRejection {
  status: 403 | 415;
  error: string;
  hint: string;
}

/**
 * True for requests that arrived over the unix socket (or, later, a Windows named pipe): the listening
 * server's address is a path. Fails closed — a socket whose server is unknown counts as TCP, so the Host
 * check applies. (Checking for a missing `localPort` would fail open: it is also undefined once a TCP
 * connection has been destroyed.)
 */
export function isUnixSocketRequest(req: Pick<IncomingMessage, 'socket'>): boolean {
  const server = (req.socket as (net.Socket & { server?: { address?: () => unknown } | null }) | undefined)?.server;
  return typeof server?.address === 'function' && typeof server.address() === 'string';
}

/**
 * True only for requests that positively arrived over TCP (the listening server's address is an
 * AddressInfo with a port). The terminal routes (spec §11) use it: they must never answer on the agent's
 * unix socket / named pipe, and an unknown server counts as NOT TCP (fails closed, the opposite direction
 * of `isUnixSocketRequest`).
 */
export function isTcpRequest(req: Pick<IncomingMessage, 'socket'>): boolean {
  const server = (req.socket as (net.Socket & { server?: { address?: () => unknown } | null }) | undefined)?.server;
  if (typeof server?.address !== 'function') return false;
  const address = server.address() as { port?: unknown } | string | null;
  return typeof address === 'object' && address !== null && typeof address.port === 'number';
}

/**
 * The request comes from the user's window: over TCP and without the agent client's header. The client uses TCP on
 * Windows, where {@link isTcpRequest} alone would take it for the window. It keeps an agent that follows its tools out
 * of what is the user's; any local program can leave the header away.
 */
export function isUserRequest(req: Pick<IncomingMessage, 'socket' | 'headers'>): boolean {
  return isTcpRequest(req) && req.headers[AGENT_CLIENT_HEADER] !== AGENT_CLIENT_VALUE;
}

/**
 * Is `--host` a loopback-only bind (terminals are on by default only then, spec §11)? localhost,
 * 127.0.0.0/8, ::1 and ::ffff:127.x (any case, IPv6 bracketed or not). Wildcards (0.0.0.0, ::) and every
 * other name / address are not.
 */
export function isLoopbackHost(host: string): boolean {
  const h = unbracket(host.trim().toLowerCase());
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  if (net.isIPv4(h)) return h.split('.')[0] === '127';
  if (net.isIPv6(h)) {
    if (h === '::1' || /^(0{1,4}:){7}0{0,3}1$/.test(h) || h === '0:0:0:0:0:0:0:1') return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(h);
    return mapped !== null && mapped[1].split('.')[0] === '127';
  }
  return false;
}

/** Bracket IPv6 literals and lowercase, so hosts compare like the Host header spells them. */
function normalizeHostname(host: string): string {
  const h = host.trim().toLowerCase();
  return net.isIPv6(h) ? `[${h}]` : h;
}

function unbracket(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
}

/** Split a Host header into hostname (lowercase, IPv6 bracketed) and port ('' when none); null when malformed. */
export function parseHostHeader(value: string | undefined): { hostname: string; port: string } | null {
  if (!value) return null;
  const v = value.trim().toLowerCase();
  if (!v) return null;
  if (v.startsWith('[')) {
    const end = v.indexOf(']');
    if (end < 0) return null;
    const rest = v.slice(end + 1);
    if (rest && !/^:\d+$/.test(rest)) return null;
    return { hostname: v.slice(0, end + 1), port: rest.slice(1) };
  }
  const parts = v.split(':');
  if (parts.length > 2 || !parts[0] || (parts[1] !== undefined && !/^\d+$/.test(parts[1]))) return null;
  return { hostname: parts[0], port: parts[1] ?? '' };
}

function hostnameAllowed(hostname: string, opts: SecurityOptions): boolean {
  const h = normalizeHostname(hostname);
  if (LOOPBACK_NAMES.includes(h) || h === normalizeHostname(opts.host)) return true;
  return WILDCARD_HOSTS.has(opts.host.trim()) && net.isIP(unbracket(h)) !== 0;
}

/** Host header check (DNS-rebinding guard). */
export function isAllowedHost(hostHeader: string | undefined, opts: SecurityOptions): boolean {
  const parsed = parseHostHeader(hostHeader);
  return parsed !== null && hostnameAllowed(parsed.hostname, opts);
}

function originOf(value: string): URL | null {
  try {
    const url = new URL(value);
    return url.origin === 'null' ? null : url;
  } catch {
    return null;
  }
}

/** Origin header check (see the module header). `hostHeader` is the request's Host header. */
export function isAllowedOrigin(origin: string, hostHeader: string | undefined, opts: SecurityOptions): boolean {
  const url = originOf(origin);
  if (!url) return false;
  const extra = (opts.allowOrigins ?? []).map((o) => originOf(o)?.origin).filter(Boolean);
  if (extra.includes(url.origin)) return true;
  if (url.protocol !== 'http:' || !hostnameAllowed(url.hostname, opts)) return false;
  const port = opts.port();
  if (port === null) return true;
  if ((url.port || '80') === String(port)) return true;
  const host = parseHostHeader(hostHeader);
  return host !== null && url.host === (host.port ? `${host.hostname}:${host.port}` : host.hostname);
}

function hostRejection(): SecurityRejection {
  return {
    status: 403,
    error: 'forbidden: unexpected Host header',
    hint: say('Open halugraph via http://localhost:<port>/ or http://127.0.0.1:<port>/ (or the --host it was started with).'),
  };
}

function originRejection(origin: string): SecurityRejection {
  return {
    status: 403,
    error: `forbidden: requests from origin ${JSON.stringify(origin)} are not allowed`,
    hint: say('Only the halugraph UI itself may call this API. Open the UI from the URL halugraph printed.'),
  };
}

/** Host + Origin checks shared by HTTP requests and WebSocket upgrades; null when allowed. */
function checkHostAndOrigin(req: Pick<IncomingMessage, 'headers' | 'socket'>, opts: SecurityOptions): SecurityRejection | null {
  const host = req.headers.host;
  if (!isUnixSocketRequest(req) && !isAllowedHost(host, opts)) return hostRejection();
  const origin = req.headers.origin;
  if (origin !== undefined && !isAllowedOrigin(origin, host, opts)) return originRejection(origin);
  return null;
}

/** Checks for a WebSocket upgrade request; null when allowed. */
export function checkUpgrade(req: Pick<IncomingMessage, 'headers' | 'socket'>, opts: SecurityOptions): SecurityRejection | null {
  return checkHostAndOrigin(req, opts);
}

/** Host + Origin checks for any request (e.g. the preview listener, which has no JSON API); null when allowed. */
export function checkRequest(req: Pick<IncomingMessage, 'headers' | 'socket'>, opts: SecurityOptions): SecurityRejection | null {
  return checkHostAndOrigin(req, opts);
}

/** Content types a cross-origin page may send without a CORS preflight (the Fetch standard's safelist). */
const CORS_SAFELISTED = new Set(['text/plain', 'multipart/form-data', 'application/x-www-form-urlencoded']);
const MIME_ESSENCE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/;

/**
 * The attachment upload (`PUT /api/assets`, spec §12), matched the way the router matches it (any case, a
 * trailing slash) — the only mutating request that is not JSON.
 */
export function isAssetUpload(req: { method?: string; path?: string; url?: string }): boolean {
  if (req.method !== 'PUT') return false;
  const p = (req.path ?? (req.url ?? '').split('?')[0]).toLowerCase().replace(/\/+$/, '');
  return p === '/api/assets';
}

/** Why a content type is not acceptable for an upload (see the module header), or null when it is. */
export function uploadContentTypeProblem(contentType: string | undefined): string | null {
  const essence = (contentType ?? '').split(';')[0].trim().toLowerCase();
  if (!essence) return 'the upload has no Content-Type';
  if (!MIME_ESSENCE.test(essence)) return `the upload's Content-Type ${JSON.stringify(contentType)} is not a media type`;
  if (CORS_SAFELISTED.has(essence)) return `the upload's content type ${essence} is not accepted (a page of another site could send it without asking)`;
  return null;
}

export const UPLOAD_CONTENT_TYPE_HINT =
  'Send the raw file bytes with "Content-Type: application/octet-stream" (or the file\'s own type such as image/png or audio/webm) — never text/plain, multipart/form-data or application/x-www-form-urlencoded.';

function contentTypeRejection(req: Pick<IncomingMessage, 'headers' | 'method'> & { path?: string; url?: string }): SecurityRejection | null {
  if (!MUTATING.has(req.method ?? '')) return null;
  if (isAssetUpload(req)) {
    const problem = uploadContentTypeProblem(req.headers['content-type']);
    return problem ? { status: 415, error: problem, hint: UPLOAD_CONTENT_TYPE_HINT } : null;
  }
  if (isJson(req.headers['content-type'])) return null;
  return { status: 415, error: 'Content-Type must be application/json', hint: 'Send the request body as JSON with the header "Content-Type: application/json" (even when it is empty).' };
}

function isJson(contentType: string | undefined): boolean {
  return (contentType ?? '').split(';')[0].trim().toLowerCase() === 'application/json';
}

const NAVIGATION_MODES = new Set(['navigate', 'nested-navigate']);

/**
 * Fetch Metadata check (see the module header): a request a page of another origin made without CORS
 * (no Origin header, `Sec-Fetch-Site` same-site / cross-site, not a navigation) → rejection; null when
 * allowed. Requests without Fetch Metadata (non-browser clients, old browsers) pass.
 */
export function checkFetchMetadata(req: Pick<IncomingMessage, 'headers'>): SecurityRejection | null {
  const site = req.headers['sec-fetch-site'];
  if (site !== 'same-site' && site !== 'cross-site') return null;
  if (req.headers.origin !== undefined) return null; // CORS-mode request: the Origin check decides
  if (NAVIGATION_MODES.has(String(req.headers['sec-fetch-mode'] ?? ''))) return null;
  return {
    status: 403,
    error: 'forbidden: request from another origin (a cross-origin subresource request)',
    hint: say('Only the halugraph UI itself may call this server. Pages of other origins — including generated apps on the preview origin — cannot use it.'),
  };
}

/** Express middleware: Host / Origin / Fetch Metadata / content-type rules. Place it before any route or body parser. */
export function securityGuard(opts: SecurityOptions): RequestHandler {
  return (req, res, next) => {
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    const rejection = checkHostAndOrigin(req, opts) ?? checkFetchMetadata(req) ?? contentTypeRejection(req);
    if (!rejection) return next();
    res.status(rejection.status).json({ error: rejection.error, hint: rejection.hint });
  };
}

/**
 * JSON body parser with the 10 MB limit (errors carry `type` / `status` for the error handler). The asset
 * upload is skipped: its body is the file (streamed by its route, with its own limit), even when the
 * file's own type is application/json.
 */
export function jsonBody(): RequestHandler {
  const parse = express.json({ limit: BODY_LIMIT_BYTES });
  return (req, res, next) => (isAssetUpload(req) ? next() : parse(req, res, next));
}
