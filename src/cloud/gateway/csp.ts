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
 *     *(featured, spec §13.16 Headers)* `sitePageHeaders` with `frameAncestors` (the apex origin `<A>`): the Featured
 *     page may frame those pages; `X-Frame-Options: DENY` stays.
 *   - *(featured, spec §13.16 Headers)* the Featured page on the apex: `featuredPageCsp` (only the executable script's
 *     hash — never the JSON-LD's —, `frame-src` exactly the works' origins, Trusted Types with no policy),
 *     `featuredPageHeaders` (no-cache, DENY, COOP / CORP same-origin, Origin-Agent-Cluster, `Clear-Site-Data`,
 *     `FEATURED_PERMISSIONS_POLICY`, the apex HSTS); its pictures `featuredImageHeaders` (type by extension, immutable
 *     but `CDN-Cache-Control: no-store`, `FEATURED_IMAGE_CSP`, CORP cross-origin).
 *   - *(assistants, spec §13.19 The page)* `connectPageHeaders`: `/_/connect`, the dashboard build that nobody may frame, not even
 *     this site, and `keepsOpener`: it and the sign-in on the way to it send `Cross-Origin-Opener-Policy: unsafe-none`.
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

/**
 * *(assistants, spec §13.19 The page)* An assistant may open our sign-in in a small window and wait for it: `same-origin` anywhere on the
 * way would cut that window off from the one that opened it, for good, and the assistant would never hear that it is done.
 */
export const keepsOpener = (headers: Record<string, string>): Record<string, string> => ({ ...headers, 'cross-origin-opener-policy': 'unsafe-none' });

/** The `return` of a sign-in that leads to the consent page, exactly as `/_/oauth/authorize` writes it. */
const TO_CONNECT = /^\/_\/connect\?request=[A-Za-z0-9_-]{1,100}$/;
export const leadsToConnect = (ret: string | null): boolean => ret !== null && TO_CONNECT.test(ret);

/** *(assistants, spec §13.19 The page)* The consent page: never framed, by our own pages neither, and with no frames of its own. */
export function connectPageHeaders(o: CspOrigins, scriptHashes: readonly string[]): Record<string, string> {
  const csp = pageCsp({ ...o, scriptPath: '/_/dash/', scriptHashes })
    .split('; ')
    .map((d) => (d.startsWith('frame-src ') ? "frame-src 'none'" : d.startsWith('frame-ancestors ') ? "frame-ancestors 'none'" : d))
    .join('; ');
  return keepsOpener({ ...uiPageHeaders(o, csp), 'x-frame-options': 'DENY' });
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
 * (the one indexable page). *(brands)* `font`: the page loads its brand's font from the site. §13.13's published-site pages never build on `plainPageHeaders` (they would inherit the
 * noindex).
 */
export function publicPageHeaders(o: Pick<CspOrigins, 'publicUrl'>, more: { font?: boolean } = {}): Record<string, string> {
  const headers: Record<string, string> = { ...plainPageHeaders(o), 'content-security-policy': more.font ? `${PUBLIC_PAGE_CSP}; font-src 'self'` : PUBLIC_PAGE_CSP };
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

/** A plain origin as `frame-src` / `frame-ancestors` may name it: scheme, a DNS host, an optional port; nothing else. */
const PLAIN_ORIGIN = /^https?:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+(?::\d{1,5})?$/;

/**
 * The gateway's own pages on a site host (404, the user index, 400, 403, 405, 429, 503): no script, never framed,
 * `no-store` (the user index `no-cache`), the site host's HSTS and referrer policy — not `plainPageHeaders`.
 * *(featured, spec §13.16 Headers)* `frameAncestors`, the apex origin `<A>`: these pages may be framed by the Featured
 * page (a work taken down after the page loaded shows the 404 page in its frame); `X-Frame-Options: DENY` stays (a
 * browser that knows `frame-ancestors` ignores it). Anything but one plain origin keeps `'none'`.
 */
export function sitePageHeaders(publicUrl: string, o: { cache?: 'no-store' | 'no-cache'; frameAncestors?: string } = {}): Record<string, string> {
  const framed = o.frameAncestors !== undefined && PLAIN_ORIGIN.test(o.frameAncestors);
  return {
    'content-security-policy': framed ? plainCspFramedBy(o.frameAncestors!) : PLAIN_PAGE_CSP,
    'x-content-type-options': 'nosniff',
    'cross-origin-resource-policy': 'same-origin',
    'x-frame-options': 'DENY',
    'cache-control': o.cache ?? 'no-store',
    'referrer-policy': 'strict-origin-when-cross-origin',
    ...siteHsts(publicUrl),
  };
}

// ---------------------------------------------------------------------------- the Featured page (spec §13.16 Headers)

/** Features every frame may use by default that no featured work is given (the advertising and attribution APIs). */
export const FEATURED_PERMISSIONS_POLICY =
  'browsing-topics=(), join-ad-interest-group=(), run-ad-auction=(), attribution-reporting=(), private-aggregation=(), shared-storage=(), shared-storage-select-url=()';

/**
 * The Featured page's policy: only its one executable script (`'sha256-<scriptHash>'`, never the JSON-LD's), inline
 * styles, its own pictures, frames from exactly `frameOrigins` (the works on the page; distinct, in order; anything but
 * a plain origin is dropped, so no text can add a directive; none → `'none'`), Trusted Types with no policy (no HTML
 * sink can be used). Throws on a hash that is not base64 (a programming error).
 */
export function featuredPageCsp(frameOrigins: readonly string[], scriptHash: string): string {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(scriptHash)) throw new Error('featuredPageCsp: the script hash must be base64');
  const frames = [...new Set(frameOrigins.filter((x) => typeof x === 'string' && PLAIN_ORIGIN.test(x)))];
  return [
    "default-src 'none'",
    `script-src 'sha256-${scriptHash}'`,
    "style-src 'unsafe-inline'",
    "img-src 'self' data:",
    `frame-src ${frames.length ? frames.join(' ') : "'none'"}`,
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
    "object-src 'none'",
    "require-trusted-types-for 'script'",
    "trusted-types 'none'",
  ].join('; ');
}

/**
 * The Featured page's headers, its CSP, Content-Type and ETag aside: `no-cache` (revalidated, a 304 is cheap),
 * DENY, CORP / COOP same-origin, `Origin-Agent-Cluster`, `Clear-Site-Data: "cookies"` (a cookie a work tossed does not
 * survive the next visit; only on the 200), the Permissions-Policy, the apex's HSTS with includeSubDomains. Never
 * Set-Cookie, X-Robots-Tag (the page is indexable), CORS or COEP (`require-corp` would stop the works in their frames).
 */
export function featuredPageHeaders(publicUrl: string): Record<string, string> {
  return {
    'cache-control': 'no-cache',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'cross-origin-resource-policy': 'same-origin',
    'cross-origin-opener-policy': 'same-origin',
    'origin-agent-cluster': '?1',
    ...CLEAR_SITE_DATA,
    'permissions-policy': FEATURED_PERMISSIONS_POLICY,
    'referrer-policy': 'strict-origin-when-cross-origin',
    ...publishApexHsts(publicUrl),
  };
}

/** A picture of `/_/featured/` runs nothing, even opened on its own. */
export const FEATURED_IMAGE_CSP = "default-src 'none'; sandbox";

const FEATURED_IMAGE_TYPES = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' } as const;

/**
 * A picture of `/_/featured/` (ETag and length aside): the Content-Type from the extension, immutable (the URL names
 * the content) but `CDN-Cache-Control: no-store` (no cache in front may keep a picture after an unpin), sandboxed,
 * CORP cross-origin (link-preview crawlers fetch it), the apex's HSTS.
 */
export function featuredImageHeaders(publicUrl: string, ext: keyof typeof FEATURED_IMAGE_TYPES): Record<string, string> {
  return {
    'content-type': FEATURED_IMAGE_TYPES[ext],
    'content-security-policy': FEATURED_IMAGE_CSP,
    'cache-control': 'public, max-age=31536000, immutable',
    'cdn-cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'cross-origin-resource-policy': 'cross-origin',
    'referrer-policy': 'strict-origin-when-cross-origin',
    ...publishApexHsts(publicUrl),
  };
}
