/**
 * Content security policies of the gateway (spec §13.6, §13.7):
 *   - `pageCsp`: the project UI page and the dashboard — scripts only from the gateway's own files
 *     (`<public_url>/_/ui/` or `/_/dash/`) plus the sha256 of each inline script of that index.html; frames from the
 *     preview hosts and the page's own origin (a PDF attachment in the viewer, sandboxed by `assetCsp`);
 *   - `plainPageHeaders`: the server-rendered pages (starting, busy, 404 …), which run no script at all and are
 *     `X-Robots-Tag: noindex, nofollow`; *(spec §13.14)* `publicPageHeaders` / `PUBLIC_PAGE_CSP` for the landing page,
 *     the one indexable page (no `x-robots-tag`, `img-src 'self'` for its picture, still no script);
 *   - `assetCsp`: proxied attachments — passive media may display, everything else is sandboxed;
 *   - `previewFrameAncestors`: only the UI's Preview panel may frame a preview.
 *   - preview access (spec §13.7): `previewPolicyHeaders`, the response policy of every answer of a preview host
 *     (`private, no-store` — no CDN may cache it —, CORP same-origin, no-referrer, noindex, nosniff, HSTS over https);
 *     `previewPageHeaders` for the gateway's own pages there (`PLAIN_PAGE_CSP` framed by `<public_url>` only, no
 *     X-Frame-Options, so the Preview panel shows them); `handoffPageHeaders` for the main site's hand-off pages
 *     (`PLAIN_PAGE_CSP` with `frame-ancestors 'self'` and SAMEORIGIN — no script at all: they can be shown in the
 *     Preview frame, whose sandbox allows same-origin scripts).
 *   - published sites (spec §13.13 Headers): `siteFileHeaders` on every site file (nosniff, CORP same-origin,
 *     `strict-origin-when-cross-origin`, `no-cache`, the site host's HSTS `max-age=31536000` without
 *     `includeSubDomains`); `CLEAR_SITE_DATA` on 200 HTML answers; `sitePageHeaders` for the gateway's own pages on a
 *     site host (`PLAIN_PAGE_CSP`, DENY, `no-store` — the user index `no-cache`). None of them builds on
 *     `plainPageHeaders`, whose HSTS, referrer policy and `X-Robots-Tag` are the public host's: a published site is
 *     public and may be indexed. `publishApexHsts`: the apex and `www.` of the publish domain (`includeSubDomains`).
 * HSTS only over https (development runs on plain http).
 */
import { createHash } from 'node:crypto';
import { NOINDEX } from './site';

export interface CspOrigins {
  publicUrl: string;
  previewDomain: string;
  previewPort: number | null;
}

const SCRIPT_RE = /<script\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/script\s*>/gi;
const SRC_ATTR_RE = /(?:^|\s)src\s*=/i;

/** `'sha256-…'` of every inline `<script>` (no `src` attribute), in document order. */
export function inlineScriptHashes(html: string): string[] {
  const out: string[] = [];
  for (const m of html.matchAll(SCRIPT_RE)) {
    const attrs = m[1].replace(/"[^"]*"|'[^']*'/g, '""');
    if (SRC_ATTR_RE.test(attrs)) continue;
    out.push(`'sha256-${createHash('sha256').update(m[2], 'utf8').digest('base64')}'`);
  }
  return out;
}

/** `wss://host` for an https public URL, `ws://host` for http. */
export function wsOrigin(publicUrl: string): string {
  const u = new URL(publicUrl);
  return `${u.protocol === 'https:' ? 'wss:' : 'ws:'}//${u.host}`;
}

/** `https://*.<preview_domain>` (+ `:port` in development). */
export function previewSourcePattern(o: CspOrigins): string {
  const scheme = new URL(o.publicUrl).protocol;
  return `${scheme}//*.${o.previewDomain}${o.previewPort ? `:${o.previewPort}` : ''}`;
}

/** The policy of the UI page (`scriptPath` "/_/ui/") and of the dashboard ("/_/dash/"). */
export function pageCsp(o: CspOrigins & { scriptPath: string; scriptHashes: readonly string[] }): string {
  const scriptSrc = [`${o.publicUrl}${o.scriptPath}`, ...o.scriptHashes].join(' ');
  return [
    "default-src 'none'",
    `script-src ${scriptSrc}`,
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self' data:",
    "img-src 'self' data: blob:",
    "media-src 'self' blob:",
    `connect-src 'self' ${wsOrigin(o.publicUrl)}`,
    "worker-src 'self' blob:",
    // the previews, and the page's own origin: the attachment viewer frames a PDF from …/api/assets (sandboxed by
    // the asset CSP), which must not be a violation (spec §13.6)
    `frame-src ${previewSourcePattern(o)} 'self'`,
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'self'",
    "object-src 'none'",
    "manifest-src 'none'",
  ].join('; ');
}

export function hstsHeaders(publicUrl: string): Record<string, string> {
  return publicUrl.startsWith('https:') ? { 'strict-transport-security': 'max-age=31536000; includeSubDomains' } : {};
}

/** Headers of the UI page and the dashboard (spec §13.6). */
export function uiPageHeaders(o: Pick<CspOrigins, 'publicUrl'>, csp: string): Record<string, string> {
  return {
    'content-security-policy': csp,
    ...hstsHeaders(o.publicUrl),
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'same-origin',
    'cross-origin-opener-policy': 'same-origin',
    'cross-origin-resource-policy': 'same-origin',
    'x-frame-options': 'SAMEORIGIN',
    'cache-control': 'no-store',
  };
}

/** The gateway's own server-rendered pages: inline styles, no script, never framed. */
export const PLAIN_PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** *(spec §13.14)* The landing page: the plain policy plus its own pictures (`/_/og/…`); no script source at all. */
export const PUBLIC_PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** The plain pages' headers; `X-Robots-Tag: noindex, nofollow` (spec §13.14 Private answers: they are all private). */
export function plainPageHeaders(o: Pick<CspOrigins, 'publicUrl'>): Record<string, string> {
  return {
    'content-security-policy': PLAIN_PAGE_CSP,
    ...hstsHeaders(o.publicUrl),
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'same-origin',
    'cross-origin-opener-policy': 'same-origin',
    'cross-origin-resource-policy': 'same-origin',
    'x-frame-options': 'DENY',
    'cache-control': 'no-store',
    'x-robots-tag': NOINDEX,
  };
}

/**
 * *(spec §13.14)* The landing page's headers: `plainPageHeaders` with `PUBLIC_PAGE_CSP` and without `x-robots-tag`
 * (the one indexable page). §13.13's published-site pages never build on `plainPageHeaders` (they would inherit the
 * noindex).
 */
export function publicPageHeaders(o: Pick<CspOrigins, 'publicUrl'>): Record<string, string> {
  const headers: Record<string, string> = { ...plainPageHeaders(o), 'content-security-policy': PUBLIC_PAGE_CSP };
  delete headers['x-robots-tag'];
  return headers;
}

/** `PLAIN_PAGE_CSP` with another `frame-ancestors`. */
function plainCspFramedBy(ancestors: string): string {
  return PLAIN_PAGE_CSP.replace("frame-ancestors 'none'", `frame-ancestors ${ancestors}`);
}

/** The gateway's pages on a preview host: no script, framed only by the public origin (the UI's Preview panel). */
export function previewPageCsp(publicUrl: string): string {
  return plainCspFramedBy(publicUrl);
}

/** The main site's hand-off pages (spec §13.7 Pages of the hand-off): no script, framed by the main site only. */
export const HANDOFF_PAGE_CSP = plainCspFramedBy("'self'");

/** The response policy of every answer of a preview host (spec §13.7 Preview access), CSP aside. */
export function previewPolicyHeaders(publicUrl: string): Record<string, string> {
  return {
    'cache-control': 'private, no-store',
    'cross-origin-resource-policy': 'same-origin',
    'referrer-policy': 'no-referrer',
    'x-robots-tag': 'noindex, nofollow',
    'x-content-type-options': 'nosniff',
    ...hstsHeaders(publicUrl),
  };
}

/** Headers of the gateway's own pages on a preview host (404, 401, 403, asleep, 429, errors): no X-Frame-Options. */
export function previewPageHeaders(publicUrl: string): Record<string, string> {
  return { 'content-security-policy': previewPageCsp(publicUrl), ...previewPolicyHeaders(publicUrl), 'cross-origin-opener-policy': 'same-origin' };
}

/** Headers of the main site's hand-off pages: the plain pages' with `frame-ancestors 'self'`, SAMEORIGIN, private, no-referrer. */
export function handoffPageHeaders(o: Pick<CspOrigins, 'publicUrl'>): Record<string, string> {
  return {
    ...plainPageHeaders(o),
    'content-security-policy': HANDOFF_PAGE_CSP,
    'x-frame-options': 'SAMEORIGIN',
    'cache-control': 'private, no-store',
    'referrer-policy': 'no-referrer',
  };
}

/** The essence of a Content-Type ("image/png"), lower case; "" when absent or malformed. */
export function mimeEssence(contentType: string | undefined): string {
  const e = (contentType ?? '').split(';')[0].trim().toLowerCase();
  return /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(e) ? e : '';
}

/** Raster images (not SVG), audio, video and fonts display without running anything. */
export function isPassiveMedia(contentType: string | undefined): boolean {
  const e = mimeEssence(contentType);
  if (e === '' || e.startsWith('image/svg')) return false;
  return /^(image|audio|video|font)\//.test(e);
}

export const ASSET_CSP_PASSIVE = "default-src 'none'; img-src 'self'; media-src 'self'; frame-ancestors 'self'";
export const ASSET_CSP_SANDBOX = "sandbox; default-src 'none'; frame-ancestors 'self'";

export function assetCsp(contentType: string | undefined): string {
  return isPassiveMedia(contentType) ? ASSET_CSP_PASSIVE : ASSET_CSP_SANDBOX;
}

export function previewFrameAncestors(publicUrl: string): string {
  return `frame-ancestors ${publicUrl}`;
}

/** The site host's HSTS (spec §13.13 Headers): one year, without includeSubDomains (other users' hosts are siblings). */
function siteHsts(publicUrl: string): Record<string, string> {
  return publicUrl.startsWith('https:') ? { 'strict-transport-security': 'max-age=31536000' } : {};
}

/** HSTS of the publish domain's apex and `www.` (their 302 to the public URL): with includeSubDomains. */
export function publishApexHsts(publicUrl: string): Record<string, string> {
  return hstsHeaders(publicUrl);
}

/**
 * Headers of every published site file (spec §13.13 Headers), Content-Type, ETag, Accept-Ranges and the length aside:
 * browsers revalidate every use (a 304 is cheap) and Cloudflare stores nothing. No CSP (the site's content decides its
 * own), no X-Frame-Options, no X-Robots-Tag, no CORS header.
 */
export function siteFileHeaders(publicUrl: string): Record<string, string> {
  return {
    'x-content-type-options': 'nosniff',
    'cross-origin-resource-policy': 'same-origin',
    'referrer-policy': 'strict-origin-when-cross-origin',
    'cache-control': 'no-cache',
    ...siteHsts(publicUrl),
  };
}

/**
 * On a site host's 200 HTML answers (files and the user index): clears the registrable domain's cookies, so a cookie
 * tossed by another user's site does not survive the next page (spec §13.13: sites keep no cookies).
 */
export const CLEAR_SITE_DATA: Readonly<Record<string, string>> = Object.freeze({ 'clear-site-data': '"cookies"' });

/**
 * The gateway's own pages on a site host (404, the user index, 400, 403, 405, 429, 503): no script, never framed,
 * `no-store` (the user index `no-cache`), the site host's HSTS and referrer policy — not `plainPageHeaders`.
 */
export function sitePageHeaders(publicUrl: string, o: { cache?: 'no-store' | 'no-cache' } = {}): Record<string, string> {
  return {
    'content-security-policy': PLAIN_PAGE_CSP,
    'x-content-type-options': 'nosniff',
    'cross-origin-resource-policy': 'same-origin',
    'x-frame-options': 'DENY',
    'cache-control': o.cache ?? 'no-store',
    'referrer-policy': 'strict-origin-when-cross-origin',
    ...siteHsts(publicUrl),
  };
}
