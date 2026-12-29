/**
 * The gateway's request and response policies (spec §13.3, §13.6, §13.7). Pure functions over header objects; the
 * proxy (proxy.ts, ws.ts, previewHost.ts) and the pipeline (server.ts) apply them.
 *
 *   - `checkPublicRequest`: the request checks of §13.3 on the public host (OPTIONS, Service-Worker, exact Origin and
 *     JSON for mutating methods — except `PUT …/api/assets` and *(M7, zip)* the `.zip` upload `PUT
 *     /_/api/operations/<id>/upload` (`isZipUploadPath`), whose type must be exactly `application/zip` —, Fetch
 *     Metadata), before routing;
 *   - `classifyProjectPath`: what `/<login>/<slug>/<rest>` is (page, api, asset, upload, git, blocked, preview, ws) —
 *     matched the way the project server's Express router matches (any letter case, a trailing slash, percent-encoded
 *     unreserved characters), so no spelling reaches a blocked route upstream;
 *   - `proxyPathProblem`: no dot segment, encoded slash / backslash / NUL or empty segment in a proxied path (a
 *     normalising hop must never turn `/pv/<slug>/../control/…` into the supervisor's control API);
 *   - `forwardRequestHeaders` / `filterResponseHeaders`: the header allowlists;
 *   - `proxiedResponse`: the response policy (any 3xx → invalid, API answers must be JSON, assets get the asset CSP
 *     and lose scripting types, forced headers — `X-Robots-Tag: noindex, nofollow` among them, spec §13.14);
 *   - `previewResponseHeaders`: what a preview keeps and gets — the build's own headers but cookies, the
 *     service-worker scope and Clear-Site-Data, plus the response policy of preview hosts (`private, no-store` and
 *     `Cross-Origin-Resource-Policy: same-origin` replacing the build's, no-referrer, noindex, `frame-ancestors
 *     <public_url>`, HSTS over https; spec §13.7 Preview access); `isOwnPreviewOrigin`: a preview page's own Origin.
 *
 * The one frame navigation another site may make (spec §13.3, §13.7 Preview access): `GET /_/preview-handoff`
 * (`RequestFacts.previewHandoff`) with `Sec-Fetch-Mode: navigate` and `Sec-Fetch-Dest` `document`, `iframe` or `frame`,
 * whatever `Sec-Fetch-Site` says — the hand-off of the Preview frame, whose redirect chain passed through a preview host.
 * And *(spec §13.14)* a GET / HEAD of a public file (`RequestFacts.isPublicFile`: robots.txt, sitemap.xml, the icons,
 * the og picture), which another site's page may load (a link preview's picture); mutating methods meet the Origin
 * check first, as everywhere.
 */
import type { IncomingHttpHeaders } from 'node:http';
import { TERMINAL_TOKEN_HEADER } from '../../shared/api';
import { WORKSPACE_KEY_HEADER } from '../../shared/cloudApi';
import { assetCsp, hstsHeaders, mimeEssence, previewFrameAncestors, previewPolicyHeaders } from './csp';
import { NOINDEX } from './site';

export const MUTATING_METHODS: ReadonlySet<string> = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export function isMutating(method: string | undefined): boolean {
  return MUTATING_METHODS.has(method ?? '');
}

/** Request headers forwarded to a workspace (plus every `sec-fetch-*`). */
export const FORWARDED_REQUEST_HEADERS: readonly string[] = [
  'content-type',
  'content-length',
  'accept',
  'accept-language',
  'range',
  'if-none-match',
  'if-modified-since',
  'origin',
  TERMINAL_TOKEN_HEADER,
];

/** Forwarded on WebSocket upgrades too (never Sec-WebSocket-Extensions: frames are piped as they are). */
export const UPGRADE_REQUEST_HEADERS: readonly string[] = ['sec-websocket-key', 'sec-websocket-version', 'sec-websocket-protocol'];

function single(v: string | string[] | undefined): string | undefined {
  if (v === undefined) return undefined;
  return Array.isArray(v) ? v.join(', ') : v;
}

export function forwardRequestHeaders(headers: IncomingHttpHeaders, o: { upgrade: boolean; preview?: boolean }): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of FORWARDED_REQUEST_HEADERS) {
    if (o.preview && name === TERMINAL_TOKEN_HEADER) continue;
    const v = single(headers[name]);
    if (v !== undefined) out[name] = v;
  }
  for (const [name, value] of Object.entries(headers)) {
    if (name.startsWith('sec-fetch-')) {
      const v = single(value);
      if (v !== undefined) out[name] = v;
    }
  }
  if (o.upgrade) {
    out.connection = 'Upgrade';
    out.upgrade = 'websocket';
    for (const name of UPGRADE_REQUEST_HEADERS) {
      const v = single(headers[name]);
      if (v !== undefined) out[name] = v;
    }
  }
  return out;
}

/**
 * *(spec §13.7)* Whether `origin` is the preview page's own origin — the public URL's scheme and the Host header the
 * browser sent (port and trailing dot as sent). A page sends it with its module scripts, `crossorigin` styles and
 * fonts; the preview host drops it before proxying, so the project server's preview listener serves its own page
 * whatever preview URL it was started with (a link rotated while it runs, a trailing-dot host). Any other Origin is
 * passed on and refused there.
 */
export function isOwnPreviewOrigin(origin: string | undefined, host: string | undefined, publicUrl: string): boolean {
  if (typeof origin !== 'string' || typeof host !== 'string') return false;
  const h = host.trim().toLowerCase();
  if (h === '') return false;
  return origin.trim().toLowerCase() === `${new URL(publicUrl).protocol}//${h}`;
}

/** `Sec-Fetch-Dest` values refused on proxied paths: nothing from a workspace may run as script or style. */
export const REFUSED_FETCH_DESTS: ReadonlySet<string> = new Set(['script', 'style', 'worker', 'sharedworker', 'serviceworker', 'audioworklet', 'paintworklet']);

export function refusedFetchDest(headers: IncomingHttpHeaders): boolean {
  const d = single(headers['sec-fetch-dest']);
  return d !== undefined && REFUSED_FETCH_DESTS.has(d.trim().toLowerCase());
}

/** Response headers kept from a workspace (plus `x-halugraph-*` other than the workspace key). */
export const KEPT_RESPONSE_HEADERS: readonly string[] = [
  'content-type',
  'content-length',
  'content-encoding',
  'content-range',
  'accept-ranges',
  'etag',
  'last-modified',
  'cache-control',
  'content-disposition',
  'vary',
  'allow',
  'retry-after',
];
export const KEPT_UPGRADE_RESPONSE_HEADERS: readonly string[] = ['upgrade', 'connection', 'sec-websocket-accept', 'sec-websocket-protocol'];

export function filterResponseHeaders(headers: IncomingHttpHeaders, o: { upgrade: boolean }): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    const keep =
      KEPT_RESPONSE_HEADERS.includes(name) ||
      (name.startsWith('x-halugraph-') && name !== WORKSPACE_KEY_HEADER) ||
      (o.upgrade && KEPT_UPGRADE_RESPONSE_HEADERS.includes(name));
    const v = single(value);
    if (keep && v !== undefined) out[name] = v;
  }
  return out;
}

const SCRIPT_ESSENCES = new Set(['application/wasm', 'text/jscript', 'text/livescript', 'application/x-wasm']);

/** JavaScript MIME types (WHATWG list and variants) and WebAssembly. */
export function isScriptingType(contentType: string | undefined): boolean {
  const e = mimeEssence(contentType);
  if (e === '') return false;
  if (SCRIPT_ESSENCES.has(e)) return true;
  const sub = e.slice(e.indexOf('/') + 1);
  return /(^|[-.+])(x-)?(java|ecma|j|live)script[0-9.]*$/.test(sub);
}

/** What the proxy is forwarding: an asset GET (`…/api/assets/<file>`) or any other API request. */
export type ProxyKind = 'api' | 'asset';

export type ResponseVerdict = { ok: true; status: number; headers: Record<string, string> } | { ok: false; reason: string };

/** Cache-Control directives that would let a shared cache (Cloudflare) keep a per-user answer. */
const SHARED_CACHE_DIRECTIVES = new Set(['public', 's-maxage', 'proxy-revalidate', 'private']);

/** Split a header value at commas outside quoted strings. */
function splitDirectives(value: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < value.length; i++) {
    const c = value[i];
    if (c === '"') quoted = !quoted;
    else if (c === '\\' && quoted && i + 1 < value.length) {
      cur += c + value[++i];
      continue;
    }
    if (c === ',' && !quoted) {
      out.push(cur);
      cur = '';
    } else cur += c;
  }
  out.push(cur);
  return out.map((d) => d.trim()).filter((d) => d !== '');
}

/**
 * A workspace's Cache-Control as the gateway passes it on (spec §13.6): never shared-cacheable — `public`,
 * `s-maxage` and `proxy-revalidate` are dropped and `private` is added (a `private="field"` becomes plain `private`)
 * unless the answer is `no-store`; no value → `no-store`. Only `/_/ui/…` and `/_/dash/…` are cacheable by others.
 */
export function privateCacheControl(value: string | undefined): string {
  const all = splitDirectives(value ?? '');
  if (all.length === 0) return 'no-store';
  const nameOf = (d: string) => d.split('=')[0].trim().toLowerCase();
  const kept = all.filter((d) => !SHARED_CACHE_DIRECTIVES.has(nameOf(d)));
  if (kept.some((d) => nameOf(d) === 'no-store')) return kept.join(', ');
  return ['private', ...kept].join(', ');
}

/** The forced headers of every proxied answer (spec §13.6; `x-robots-tag`: §13.14, a workspace's answer is private). */
function forced(publicUrl: string, headers: Record<string, string>): Record<string, string> {
  return {
    ...headers,
    'x-content-type-options': 'nosniff',
    'cross-origin-resource-policy': 'same-origin',
    'referrer-policy': 'same-origin',
    'cache-control': privateCacheControl(headers['cache-control']),
    'x-robots-tag': NOINDEX,
    ...hstsHeaders(publicUrl),
  };
}

/**
 * Judge an upstream answer (status + headers) for the browser. 304 is not a redirect (no Location survives
 * filtering) and passes; every other 3xx is invalid. A 401 is invalid too: "signed out" is the gateway's own answer
 * (the UI then ends the session), so a workspace must never be able to say it (spec §13.6).
 */
export function proxiedResponse(o: { status: number; headers: IncomingHttpHeaders; kind: ProxyKind; method: string; publicUrl: string }): ResponseVerdict {
  const { status } = o;
  if (!Number.isInteger(status) || status < 200 || status > 599) return { ok: false, reason: `status ${status}` };
  if (status >= 300 && status < 400 && status !== 304) return { ok: false, reason: `redirect ${status}` };
  if (status === 401) return { ok: false, reason: 'status 401 (signed out is the gateway’s answer)' };
  const headers = filterResponseHeaders(o.headers, { upgrade: false });
  if (o.kind === 'asset') {
    if (isScriptingType(headers['content-type'])) headers['content-type'] = 'application/octet-stream';
    headers['content-security-policy'] = assetCsp(headers['content-type']);
    return { ok: true, status, headers: forced(o.publicUrl, headers) };
  }
  const bodiless = status === 204 || status === 304 || o.method === 'HEAD' || headers['content-length'] === '0';
  if (!bodiless && mimeEssence(headers['content-type']) !== 'application/json') return { ok: false, reason: `content type ${JSON.stringify(headers['content-type'] ?? '')}` };
  return { ok: true, status, headers: forced(o.publicUrl, headers) };
}

const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'te', 'trailer', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection']);
/**
 * Dropped from previews: cookies, the service-worker scope, and Clear-Site-Data — its `"cookies"` clears the whole
 * registrable domain, so a same-site preview (`preview_same_site: true`) could sign its viewer out of halugraph.
 */
const PREVIEW_DROPPED = new Set(['set-cookie', 'service-worker-allowed', 'clear-site-data']);

/** Replaced on every preview answer by the response policy of preview hosts (`previewPolicyHeaders`). */
const PREVIEW_REPLACED = new Set(['content-security-policy', 'cache-control', 'referrer-policy', 'x-robots-tag', 'x-content-type-options', 'cross-origin-resource-policy', 'strict-transport-security']);

/**
 * A preview's headers (spec §13.7): its own, minus cookies, service-worker scope and Clear-Site-Data, plus the response
 * policy of preview hosts — `Cache-Control: private, no-store` (access control rests on it: no shared cache may keep
 * one owner's build) and `Cross-Origin-Resource-Policy: same-origin` replace the build's own; its CSP is kept besides
 * `frame-ancestors <public_url>`.
 */
export function previewResponseHeaders(headers: IncomingHttpHeaders, publicUrl: string): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [rawName, value] of Object.entries(headers)) {
    const name = rawName.toLowerCase();
    if (value === undefined || HOP_BY_HOP.has(name) || PREVIEW_DROPPED.has(name) || PREVIEW_REPLACED.has(name)) continue;
    out[name] = value;
  }
  const csps: string[] = [];
  for (const [rawName, value] of Object.entries(headers)) {
    if (rawName.toLowerCase() !== 'content-security-policy' || value === undefined) continue;
    csps.push(...(Array.isArray(value) ? value : [value]));
  }
  out['content-security-policy'] = csps.length === 0 ? previewFrameAncestors(publicUrl) : [...csps, previewFrameAncestors(publicUrl)];
  Object.assign(out, previewPolicyHeaders(publicUrl));
  return out;
}

/**
 * Why a raw proxied path (starting with "/") must not be forwarded, or null. Every segment is checked: a dot segment
 * (also `%2e`), an encoded slash / backslash / NUL, a backslash, an empty segment, a control or non-ASCII character.
 */
export function proxyPathProblem(raw: string): string | null {
  if (!raw.startsWith('/')) return 'the path must start with /';
  if (/[^\x21-\x7e]/.test(raw)) return 'control, space or non-ASCII character in the path';
  if (/%2f|%5c|%00|\\/i.test(raw)) return 'encoded slash, backslash or NUL in the path';
  const segs = raw.slice(1).split('/');
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i].replace(/%2e/gi, '.');
    if (s === '.' || s === '..') return 'dot segment in the path';
    if (segs[i] === '' && i !== segs.length - 1) return 'empty path segment';
  }
  return null;
}

/** Decode percent-escapes of unreserved characters (`%61` → `a`), the only ones a router may treat as literal. */
export function decodeUnreserved(s: string): string {
  return s.replace(/%([0-9A-Fa-f]{2})/g, (m, hex: string) => {
    const c = String.fromCharCode(parseInt(hex, 16));
    return /[A-Za-z0-9\-._~]/.test(c) ? c : m.toUpperCase();
  });
}

/** The segments of a project path as a router would compare them: unreserved escapes decoded, lower case, no trailing slash. */
export function routeSegments(rest: string): string[] {
  const norm = decodeUnreserved(rest).toLowerCase().replace(/\/+$/, '');
  return norm === '' ? [] : norm.slice(1).split('/');
}

export type ProjectPathKind = 'page' | 'api' | 'asset' | 'asset-upload' | 'git' | 'blocked' | 'preview' | 'ws' | 'terminal' | 'not-found';

/** What `/<login>/<slug><rest>` is (spec §13.2, §13.6). `rest` starts with "/" and passed `proxyPathProblem`. */
export function classifyProjectPath(method: string, rest: string): ProjectPathKind {
  const segs = routeSegments(rest);
  if (segs.length === 0) return 'page';
  const [first, second] = segs;
  if (first === 'mcp') return 'blocked';
  if (first === 'api') {
    if (second === 'shutdown') return 'blocked';
    if (second === 'git') return 'git';
    if (second === 'assets') {
      if (segs.length === 2 && method === 'PUT') return 'asset-upload';
      if (segs.length === 3 && (method === 'GET' || method === 'HEAD')) return 'asset';
    }
    return 'api';
  }
  if (first === 'preview') return 'preview';
  if (first === 'ws') {
    if (segs.length === 1) return 'ws';
    if (segs.length === 3 && second === 'terminal' && segs[2] !== '') return 'terminal';
    return 'not-found';
  }
  if (segs[segs.length - 1].includes('.')) return 'not-found';
  return 'page';
}

/**
 * *(M7, zip; spec §13.15)* Whether a request on the gateway scope (`rest`: the path after `/_`) is the `.zip` upload,
 * exactly `PUT /_/api/operations/<id>/upload` — in the spellings the router matches (`routeSegments`).
 */
export function isZipUploadPath(method: string, rest: string): boolean {
  if (method !== 'PUT') return false;
  const segs = routeSegments(rest);
  return segs.length === 4 && segs[0] === 'api' && segs[1] === 'operations' && segs[2] !== '' && segs[3] === 'upload';
}

/**
 * *(M7, zip; spec §13.10, §13.15)* A raw request path as the gateway's own lines write it: a download link's token never
 * appears — any spelling of `/_/api/downloads/…` (letter case, repeated slashes, escaped unreserved characters) is
 * written `/_/api/downloads/…`. *(assistants, spec §13.19)* Nor does what an assistant sends to its sign-in addresses: `/_/oauth/…` is
 * written without its query.
 */
export function loggedPath(raw: string): string {
  const norm = decodeUnreserved(raw).toLowerCase().replace(/\/{2,}/g, '/');
  if (norm.startsWith('/_/oauth/')) return raw.split('?', 1)[0];
  return /^\/_\/api\/downloads(?:\/|%2f|$)/.test(norm) ? '/_/api/downloads/…' : raw;
}

export interface RequestFacts {
  method: string;
  headers: IncomingHttpHeaders;
  /** The public origin, e.g. "https://halugraph.com". */
  publicOrigin: string;
  /** `PUT …/api/assets`: a mutating request that is not JSON. */
  isAssetUpload: boolean;
  /**
   * *(M7, zip; spec §13.3, §13.15)* `PUT /_/api/operations/<id>/upload` (`isZipUploadPath`): the other one, whose type
   * must be exactly `application/zip`.
   */
  isZipUpload?: boolean;
  /** `/_/api/…` or `…/api/…` (never a navigation target). */
  isApi: boolean;
  /** A page a top-level navigation may open (`/`, `/<login>/`, `/<login>/<slug>/…`, `/_/auth/…`, `/_/admin/`). */
  isPage: boolean;
  /** A WebSocket upgrade. */
  upgrade: boolean;
  /** Exactly `/_/preview-handoff` (spec §13.7): a frame navigation from any site may reach it. */
  previewHandoff?: boolean;
  /**
   * *(spec §13.14)* One of the public host's public files (robots.txt, sitemap.xml, the icons, the og picture): a GET /
   * HEAD of it from any site passes the Fetch Metadata rule — a chat app shows the picture from its own origin.
   */
  isPublicFile?: boolean;
}

export interface RequestRefusal {
  status: number;
  error: string;
  hint?: string;
  /**
   * Set for Origin / Fetch Metadata refusals (audited as `request-refused`, at most once a minute per session or, signed
   * out, per IPv6 /64 or IPv4 address, within the network and global bounds of refusalAudit.ts): `origin-missing`,
   * `origin-mismatch`, `fetch-site-<cross-site | same-site | none | other>`.
   */
  audit?: string;
}

const CORS_SAFELISTED = new Set(['text/plain', 'multipart/form-data', 'application/x-www-form-urlencoded']);
/** The values of Sec-Fetch-Site other than same-origin (Fetch Metadata). */
const FETCH_SITES = new Set(['cross-site', 'same-site', 'none']);

/** The request checks of spec §13.3, on the public host, before routing; null when the request may go on. */
export function checkPublicRequest(f: RequestFacts): RequestRefusal | null {
  const h = f.headers;
  if (f.method === 'OPTIONS') return { status: 405, error: 'OPTIONS is not supported (no CORS here)' };
  if (single(h['service-worker'])?.trim().toLowerCase() === 'script') return { status: 403, error: 'service workers are not allowed here' };
  const origin = single(h.origin);
  if (isMutating(f.method) || f.upgrade) {
    if (origin !== f.publicOrigin) {
      return { status: 403, error: 'this request must come from a halugraph page', hint: 'Open halugraph and use it from there.', audit: origin === undefined ? 'origin-missing' : 'origin-mismatch' };
    }
  }
  if (isMutating(f.method)) {
    const essence = mimeEssence(single(h['content-type']));
    if (f.isZipUpload) {
      // exactly application/zip, no parameters: a form (text/plain, multipart, urlencoded) can never upload a .zip
      if ((single(h['content-type']) ?? '').trim().toLowerCase() !== 'application/zip') return { status: 415, error: 'the upload must be sent as application/zip' };
    } else if (f.isAssetUpload) {
      if (essence === '' || CORS_SAFELISTED.has(essence)) return { status: 415, error: 'the upload needs its own media type (not text/plain or a form type)' };
    } else if (essence !== 'application/json') {
      return { status: 415, error: 'Content-Type must be application/json' };
    }
  }
  const site = single(h['sec-fetch-site'])?.trim().toLowerCase();
  if (site !== undefined && site !== 'same-origin') {
    const mode = single(h['sec-fetch-mode'])?.trim().toLowerCase();
    const dest = single(h['sec-fetch-dest'])?.trim().toLowerCase();
    const navigation = (f.method === 'GET' || f.method === 'HEAD') && mode === 'navigate' && dest === 'document' && f.isPage && !f.isApi && !f.upgrade;
    // the Preview frame's hand-off: its chain passed through a preview host (spec §13.7 Preview access)
    const handoffFrame = f.previewHandoff === true && f.method === 'GET' && mode === 'navigate' && (dest === 'iframe' || dest === 'frame') && !f.isApi && !f.upgrade;
    // a public file, read from anywhere (spec §13.14): an image in another site's link preview, a crawler
    const publicFile = f.isPublicFile === true && (f.method === 'GET' || f.method === 'HEAD') && !f.upgrade;
    // the audit reason names only the values Fetch Metadata defines (the header is the client's)
    if (!navigation && !handoffFrame && !publicFile) return { status: 403, error: 'cross-site requests are not allowed', audit: `fetch-site-${FETCH_SITES.has(site) ? site : 'other'}` };
  }
  return null;
}
