/**
 * The gateway's own server-rendered pages (spec §13.2, §13.4, §13.6, §13.7): "Starting your workspace…", busy, full,
 * 404, preview asleep, too many running projects, errors. No script at all (`PLAIN_PAGE_CSP`), no external resources,
 * dark and light, not indexable (`X-Robots-Tag` and `<meta name="robots" content="noindex">`); every interpolated
 * text is HTML-escaped. A page that waits refreshes itself with `<meta http-equiv="refresh">` (no script needed).
 *
 * *(spec §13.14)* The **landing page** (`landingPage`) is the public host's one public page: indexable, with the share
 * tags, the JSON-LD data block (its only `<script>`, never run) and the editor screenshot, under `PUBLIC_PAGE_CSP`;
 * its first paint is final (colours by `prefers-color-scheme`, the picture's box reserved, no web font).
 * *(installers, spec §13.14 Downloads)* With the release's downloads installed (`LandingContext.downloads`) it shows,
 * between the lede and the sign-in link, the section **Run it on your computer** (Windows, macOS, Linux in this fixed
 * order, none highlighted; the macOS preview tag; the needs line with each dependency linked to its official page;
 * the link to `/_/download`) and the "or" line; without them the page is exactly as before. `downloadsPage` is
 * `/_/download` (no script, not indexed): the same section, what halugraph needs (spec §14.2), updates, uninstall,
 * the files with their sizes and SHA-256, and what the checksums protect — every word from `DOWNLOADS_TEXT`.
 *
 * Preview access (spec §13.7 Pages and answers): `asPreviewPage` gives a page the headers of a preview host (framed by
 * the public origin only, `private, no-store`, no-referrer …) — the 404, asleep, 429, 405 and proxy-error pages there,
 * and the new `previewSignInPage` (401 "Open this preview from halugraph") and `previewDeniedPage` (403 "This preview
 * could not be opened"); `asHandoffPage` gives a page those of the main site's hand-off (`frame-ancestors 'self'`,
 * SAMEORIGIN), with `handoffFramePage` (401 "Opening the preview…"). Every one is the same for every preview id but for
 * a link that holds the id the request named.
 *
 * Published sites (spec §13.13 Headers): the gateway's own pages on a site host (`sitePageHeaders`: never the public
 * host's `plainPageHeaders` and its noindex) — `siteNotFoundPage` (the same bytes for every miss, unknown login and
 * refused owner), `siteIndexPage` (the user index: 200, `no-cache`, `Clear-Site-Data`, indexable) and `siteErrorPage`
 * (400, 403, 405, 429, 503). Plain, with no link into halugraph.com but the small footer "Published with halugraph".
 * *(featured, spec §13.16)* With `PageContext.apex` they may be framed by the Featured page (`frame-ancestors <A>`); the
 * user index says "Published projects by <shown name>" with the artist's homepage under it. Headings and footers are
 * put in place, never by a string replacement (a `$` sequence in a name stays as it is). `MARK_SVG` and
 * `LANDING_TOKENS` are the Featured page's too.
 *
 * *(brands, spec §13.18)* With `PageContext.brand` every page speaks in that brand's name (`say`) and, when the brand has a look
 * of its own, wears its colours (`brandLook.ts`); its landing page is `brandLanding.ts`. Without one not a byte differs
 * (`brandBaseline.test.ts`).
 */
import type { ServerResponse } from 'node:http';
import { escapeHtml } from '../../server/html';
import { DESKTOP_DEPENDENCIES, dependencyLabel, DOWNLOAD_PAGE_PATH, DOWNLOADS_TEXT, fillText, formatMb, formatSize, needsSegments, oneLinerPieces, type DesktopOs, type PackageKind } from '../../shared/desktop';
import { SIGNUP_LINK } from '../../shared/cloudApi';
import { homepageLabel, normalizeHomepage } from '../../shared/featured';
import type { WorkspaceUnavailable } from '../contracts';
import type { SiteBrand } from '../siteBrand';
import { brandedFooter, brandedLandingPage, brandedStyle, brandedTop } from './brandLanding';
import { colorScheme, tokensCss, type BrandAssets } from './brandLook';
import { CLEAR_SITE_DATA, handoffPageHeaders, plainPageHeaders, previewPageHeaders, PUBLIC_PAGE_CSP, publicPageHeaders, sitePageHeaders } from './csp';
import { jsonLd, LANDING_TEXT, landingHowText, OG_IMAGE_ALT, OG_SIZES, shareTags, SITE_TITLE } from './site';

export interface Page {
  status: number;
  headers: Record<string, string>;
  body: string;
  /**
   * *(spec §13.14)* The one indexable page (the landing page): `sendPage` removes the public host's default
   * `X-Robots-Tag` from the answer. Every other page stays `noindex, nofollow`.
   */
  indexable?: boolean;
}

export interface PageContext {
  publicUrl: string;
  /** How this deployment signs in (spec §13.3); absent = `github`. Password mode never mentions GitHub. */
  auth?: 'github' | 'password';
  /**
   * *(featured, spec §13.16 Headers)* The apex origin `<A>`: the gateway's pages on a site host may be framed by the
   * Featured page there (`frame-ancestors <A>`). Absent: never framed.
   */
  apex?: string;
  /** *(brands, spec §13.18)* The site's brand: its words, and with a look of its own its colours. Absent: halugraph. */
  brand?: SiteBrand;
}

/** One of our own sentences in the words of the site (`sayAs`). */
const say = (ctx: PageContext, text: string): string => (ctx.brand ? ctx.brand.say(text) : text);
/** Whether the page has a brand pack's look (halugraph's own is the code's). */
const branded = <C extends PageContext>(ctx: C): ctx is C & { brand: SiteBrand } => (ctx.brand?.brand.look ?? null) !== null;

/** The plain pages' colours, dark and light (by `prefers-color-scheme`). */
const PLAIN_TOKENS = `  :root { color-scheme: dark light; --bg: #1e1e1e; --fg: #ddd; --strong: #fff; --muted: #999; --link: #4daafc; --btn: #3794ff; --btnfg: #fff; }
  @media (prefers-color-scheme: light) { :root { --bg: #fafafa; --fg: #333; --strong: #111; --muted: #666; --link: #0066b8; --btn: #0066b8; } }`;

/**
 * A plain page. `heading`: the h1's HTML when it differs from the escaped title; `footer`: HTML after `</main>`. Both are
 * put in place, never by a string replacement (a `$` sequence in a text must stay as it is).
 */
function template(ctx: PageContext, title: string, body: string, refreshSec?: number, o: { indexable?: boolean; heading?: string; footer?: string } = {}): string {
  const refresh = refreshSec === undefined ? '' : `<meta http-equiv="refresh" content="${Math.max(1, Math.round(refreshSec))}">`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${refresh}
${o.indexable ? '' : '<meta name="robots" content="noindex">\n'}<title>${escapeHtml(title)}</title>
<style>
${branded(ctx) ? tokensCss(ctx.brand.brand.look!) : PLAIN_TOKENS}
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; font: 15px/1.5 system-ui, sans-serif; background: var(--bg); color: var(--fg); }
  main { max-width: 34rem; width: 100%; box-sizing: border-box; padding: 2rem 1rem; overflow-wrap: anywhere; }
  h1 { font-size: 1.3rem; margin: 0 0 .5rem; color: var(--strong); }
  a { color: var(--link); }
  a.button { display: inline-block; margin: .75rem 0; padding: .5rem 1rem; border-radius: ${ctx.brand?.brand.look?.shape.button ?? 6}px; background: var(--btn); color: var(--btnfg); text-decoration: none; font-weight: 600; }
  .muted { color: var(--muted); font-size: .9rem; }
  ul { padding-left: 1.2rem; }
  footer { position: fixed; bottom: .75rem; left: 0; right: 0; text-align: center; font-size: .8rem; }
  footer a { color: var(--muted); }
</style></head>
<body><main><h1>${o.heading ?? escapeHtml(title)}</h1>${body}</main>${o.footer ?? ''}</body></html>
`;
}

function page(ctx: PageContext, status: number, title: string, body: string, extra: { refreshSec?: number; headers?: Record<string, string> } = {}): Page {
  return {
    status,
    headers: { ...plainPageHeaders(ctx), 'content-type': 'text/html; charset=utf-8', ...(extra.headers ?? {}) },
    body: template(ctx, title, body, extra.refreshSec),
  };
}

export function sendPage(res: ServerResponse, p: Page, headOnly = false): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  if (p.indexable) res.removeHeader('x-robots-tag');
  res.writeHead(p.status, { ...p.headers, 'content-length': String(Buffer.byteLength(p.body)) });
  res.end(headOnly ? undefined : p.body);
}

/** What the landing page needs beyond a page's context: the release name and the installed picture (absolute URLs). */
export interface LandingContext extends PageContext {
  /** The release name (`config.version`): the footer and the JSON-LD's `softwareVersion`. */
  version: string;
  /** The editor screenshot: `url` the 1200 × 630 one (the share tags' picture), `url2x` the 2400 × 1260 one; null: none. */
  og: { url: string; url2x?: string } | null;
  /** *(spec §13.13)* The site has a publish domain: "how 3" says so (`landingHowText`). */
  publish?: boolean;
  /** *(installers, spec §13.14 Downloads)* The release's downloads; absent or null: none (no section, no "or"). */
  downloads?: DownloadsView | null;
  /** *(spec §13.3 Sign-up with a CD-Key)* The sign-up is open: a link to it under the sign-in button, instead of "For invited users only.". */
  signupOpen?: boolean;
  /** *(brands)* Where the site serves the pack's font and logo, and its style sheet. */
  brandAssets?: BrandAssets;
}

/** *(installers)* What the pages show of the release's downloads (`downloads.ts` `downloadsView`). */
export interface DownloadsView {
  /** `<R>`. */
  release: string;
  /** The Windows installer: `/_/dl/<16 hex>/halugraph-<R>-windows-setup.exe` and its size in bytes. */
  windows: { href: string; size: number };
  /** `<P>/install.sh` (the one-liner's URL). */
  installSh: string;
  /** The macOS preview tag (`MACOS_PREVIEW`). */
  macosPreview: boolean;
  /** Every file, in the manifest's order, for `/_/download`'s table (`href`: where the gateway serves it). */
  files: { kind: PackageKind; name: string; href: string; size: number; sha256: string }[];
}

/** The halugraph mark (src/ui/index.html's favicon), inline: the CSP loads no image for it. *(featured)* Also the Featured page's bar. */
export const MARK_SVG =
  '<svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true" focusable="false"><path d="M6 7C12 7 10 17 18 17" fill="none" stroke="#8a7cf0" stroke-width="2" stroke-linecap="round"/><rect x="2" y="4" width="7" height="6" rx="2" fill="#3794ff"/><rect x="15" y="3" width="7" height="6" rx="2" fill="#8a7cf0"/><rect x="15" y="14" width="7" height="6" rx="2" fill="#c586c0"/></svg>';

/** *(featured)* The landing page's colour tokens, dark and light (by `prefers-color-scheme`); also the Featured page's. */
export const LANDING_TOKENS = `  :root { color-scheme: dark light; --bg: #1e1e1e; --fg: #d4d4d4; --strong: #fff; --muted: #999; --link: #4daafc; --btn: #3794ff; --btnfg: #fff; --line: #3c3c3c; --accent: #8a7cf0; --card: #252526; --code: #181818; }
  @media (prefers-color-scheme: light) { :root { --bg: #fafafa; --fg: #333; --strong: #111; --muted: #666; --link: #0066b8; --btn: #0066b8; --line: #dcdcdc; --accent: #6b5bd6; --card: #fff; --code: #f0f0f0; } }`;

/** The landing page's rules after its colours; *(brands)* also the page of a brand, with that brand's colours. */
export const LANDING_RULES = `
  * { box-sizing: border-box; }
  html { -webkit-text-size-adjust: 100%; text-size-adjust: 100%; }
  body { margin: 0; font: 16px/1.6 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; background: var(--bg); color: var(--fg); overflow-wrap: break-word; }
  a { color: var(--link); }
  .top, main, footer { max-width: 70rem; margin: 0 auto; padding: 0 1rem; }
  .top { display: flex; align-items: center; height: 3.75rem; }
  .brand { display: inline-flex; align-items: center; gap: .5rem; color: var(--strong); text-decoration: none; font-weight: 600; font-size: 1.05rem; letter-spacing: .01em; }
  .brand svg { display: block; flex: none; }
  main { display: grid; grid-template-columns: 3fr 2fr; column-gap: 3.5rem; padding-top: 2.5rem; padding-bottom: 3rem; }
  main > h1, .lede, .cta, .shot { grid-column: 1 / -1; }
  h1 { margin: 0 0 1rem; max-width: 20em; color: var(--strong); font-size: clamp(1.9rem, 1.2rem + 2.6vw, 3rem); line-height: 1.12; letter-spacing: -.015em; font-weight: 700; }
  .lede { margin: 0 0 1.75rem; max-width: 44rem; font-size: 1.15rem; line-height: 1.65; }
  .cta { display: flex; flex-wrap: wrap; align-items: center; gap: .75rem 1.25rem; margin: 0 0 2.75rem; }
  a.button { display: inline-block; padding: .7rem 1.4rem; border-radius: 6px; background: var(--btn); color: var(--btnfg); text-decoration: none; font-weight: 600; }
  a.button:hover { filter: brightness(1.1); }
  a.button:focus-visible, .brand:focus-visible { outline: 2px solid var(--link); outline-offset: 3px; }
  .muted { color: var(--muted); font-size: .9rem; }
  .shot { display: block; width: 100%; height: auto; aspect-ratio: 1200 / 630; background: #1f1f1f; border: 1px solid var(--line); border-radius: 8px; margin: 0 0 3.5rem; }
  h2 { margin: 0 0 .9rem; color: var(--strong); font-size: 1.25rem; line-height: 1.3; }
  ol { margin: 0; padding-left: 1.4rem; }
  li { margin: 0 0 .75rem; padding-left: .2rem; }
  li::marker { color: var(--accent); font-weight: 700; }
  li strong { color: var(--strong); }
  .workspace p { margin: 0; }
  .downloads, .or { grid-column: 1 / -1; }
  .downloads { margin: 0 0 1.5rem; }
  .platforms { list-style: none; margin: 0 0 1rem; padding: 0; display: grid; grid-template-columns: minmax(0, 1fr); gap: .75rem; }
  .platforms li { margin: 0; padding: 1rem 1.1rem; min-width: 0; border: 1px solid var(--line); border-radius: 8px; background: var(--card); }
  .platforms li strong { color: var(--strong); font-size: 1.05rem; }
  .platforms .muted { display: block; margin-top: .5rem; }
  .platforms a.button { padding: .55rem 1.1rem; }
  code.cmd { display: block; margin: .6rem 0 0; padding: .5rem .7rem; border-radius: 6px; background: var(--code); color: var(--strong); font: .85rem/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; overflow-wrap: anywhere; -webkit-user-select: all; user-select: all; }
  .tag { display: inline-block; margin-left: .4rem; padding: 0 .55rem; border: 1px solid var(--line); border-radius: 999px; color: var(--muted); font-size: .75rem; line-height: 1.6; vertical-align: .1em; }
  .needs, .all { margin: 0 0 .5rem; }
  .or { display: flex; align-items: center; gap: 1rem; margin: 0 0 1.5rem; color: var(--muted); }
  .or::before, .or::after { content: ""; flex: 1; border-top: 1px solid var(--line); }
  @media (min-width: 56rem) { .platforms { grid-template-columns: repeat(3, minmax(0, 1fr)); } }
  footer { padding-top: 1.5rem; padding-bottom: 2.5rem; }
  footer p { margin: 0 0 .5rem; max-width: 52rem; }
  footer::before { content: ""; display: block; border-top: 1px solid var(--line); margin-bottom: 1.5rem; }
  @media (max-width: 40rem) {
    main { grid-template-columns: 1fr; padding-top: 1.5rem; }
    .lede { font-size: 1.05rem; }
    .shot { margin-bottom: 2.5rem; }
    .how { margin-bottom: 2rem; }
  }
`;

/**
 * The landing page's style: the plain pages' tokens, colours by `prefers-color-scheme` (right from the first frame),
 * no web font; the picture's box is reserved (attributes, `aspect-ratio`, the editor's background), so nothing moves
 * when it loads. Two columns for How it works / Your own workspace, one below 40rem.
 */
const LANDING_STYLE = `
${LANDING_TOKENS}${LANDING_RULES}`;

/** *(sign-up)* Added to the style only with the link: a line of its own under the button, tall enough for a thumb. */
const SIGNUP_LINK_STYLE = `
  .cta .signup { flex-basis: 100%; }
  .cta .signup a { display: inline-block; padding: .6rem .25rem; font-weight: 600; }
`;

/** The editor's picture on the landing page, with the big one for dense screens. */
export function screenshot(og: { url: string; url2x?: string }, alt: string): string {
  const srcset = og.url2x ? ` srcset="${escapeHtml(og.url)} ${OG_SIZES.x1[0]}w, ${escapeHtml(og.url2x)} ${OG_SIZES.x2[0]}w" sizes="(min-width: 70rem) 68rem, calc(100vw - 2rem)"` : '';
  return `<img class="shot" src="${escapeHtml(og.url)}"${srcset} width="${OG_SIZES.x1[0]}" height="${OG_SIZES.x1[1]}" alt="${escapeHtml(alt)}" fetchpriority="high">\n`;
}

/**
 * `/` for every visitor, signed in or not (spec §13.14 The landing page; the same bytes for all — it never depends on
 * the session): what halugraph is, the editor screenshot and the page's only sign-in link ("Sign in with GitHub", or
 * "Sign in" with `auth: password` — which never says GitHub; at a signed-in browser it leads to the dashboard). Static,
 * no JavaScript (its one `<script>` is the JSON-LD data block), indexable (`indexable`, `publicPageHeaders`), with the
 * share tags of site.ts. The h1 is the only heading that names halugraph (the e2e tests find the page by it).
 */
export function landingPage(ctx: LandingContext): Page {
  if (branded(ctx)) return brandedLandingPage(ctx);
  const t = LANDING_TEXT[ctx.auth === 'password' ? 'password' : 'github'];
  const ogImageUrl = ctx.og === null ? null : ctx.og.url;
  const img = ctx.og === null ? '' : screenshot(ctx.og, OG_IMAGE_ALT);
  const signup = ctx.auth === 'password' && ctx.signupOpen === true;
  const note = signup
    ? `<span class="signup">${escapeHtml(SIGNUP_LINK.question)} <a href="${SIGNUP_LINK.path}" rel="nofollow">${escapeHtml(SIGNUP_LINK.link)}</a></span>`
    : `<span class="muted">${escapeHtml(t.signInNote)}</span>`;
  const body = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(SITE_TITLE)}</title>
${shareTags({ publicUrl: ctx.publicUrl, ogImageUrl, page: 'landing' })}
<script type="application/ld+json">${jsonLd({ publicUrl: ctx.publicUrl, version: ctx.version, ogImageUrl })}</script>
<style>${LANDING_STYLE}${signup ? SIGNUP_LINK_STYLE : ''}</style>
</head>
<body>
<header class="top"><a class="brand" href="/">${MARK_SVG}<span>halugraph</span></a></header>
<main>
<h1>${escapeHtml(SITE_TITLE)}</h1>
<p class="lede">${escapeHtml(t.lede)}</p>
${ctx.downloads ? `${downloadsSection(ctx.downloads, { heading: true })}\n<p class="or"><span>${escapeHtml(DOWNLOADS_TEXT.or)}</span></p>\n` : ''}<p class="cta"><a class="button" href="/_/auth/login?return=%2F" rel="nofollow">${escapeHtml(t.signIn)}</a> ${note}</p>
${img}<section class="how"><h2>${escapeHtml(t.howTitle)}</h2><ol>
${t.how.map((h) => `<li><strong>${escapeHtml(h.term)}</strong> ${escapeHtml(landingHowText(h.text, ctx.publish === true))}</li>`).join('\n')}
</ol></section>
<section class="workspace"><h2>${escapeHtml(t.workspaceTitle)}</h2><p>${escapeHtml(t.workspace)}</p></section>
</main>
<footer><p class="muted">${escapeHtml(t.notice)}</p><p class="muted">halugraph ${escapeHtml(ctx.version)}</p></footer>
</body>
</html>
`;
  return { status: 200, headers: { ...publicPageHeaders(ctx), 'content-type': 'text/html; charset=utf-8' }, body, indexable: true };
}

/** The OS names of the platforms (not texts: product names). */
const OS_NAME: Readonly<Record<DesktopOs, string>> = { windows: 'Windows', macos: 'macOS', linux: 'Linux' };

/** `DOWNLOADS_TEXT.needs` with each dependency's name linked to its official page (`needsSegments`). */
function needsHtml(): string {
  return needsSegments()
    .map((s) => (s.href ? `<a href="${escapeHtml(s.href)}">${escapeHtml(s.text)}</a>` : escapeHtml(s.text)))
    .join('');
}

/**
 * *(installers)* The downloads section (spec §13.14 The landing page, item 3): with `heading` the landing page's (an
 * `<h2 id="dl">` without "halugraph", the link to `/_/download`); without it `/_/download`'s own (no h2, no link to
 * itself). The three platforms always in the order Windows, macOS, Linux, none highlighted.
 */
export function downloadsSection(d: DownloadsView, o: { heading: boolean }): string {
  // the line may break only between oneLinerPieces (after the scheme, before the script's name): never inside install.sh
  const cmd = `<code class="cmd">${oneLinerPieces(d.installSh).map(escapeHtml).join('<wbr>')}</code>`;
  const tag = d.macosPreview ? ` <span class="tag">${escapeHtml(DOWNLOADS_TEXT.macosPreview)}</span>` : '';
  return [
    o.heading ? '<section class="downloads" aria-labelledby="dl">' : '<section class="downloads">',
    ...(o.heading ? [`<h2 id="dl">${escapeHtml(DOWNLOADS_TEXT.heading)}</h2>`] : []),
    '<ul class="platforms">',
    `<li class="windows"><a class="button" href="${escapeHtml(d.windows.href)}" download>${escapeHtml(DOWNLOADS_TEXT.windowsButton)}</a> <span class="muted">${escapeHtml(fillText(DOWNLOADS_TEXT.windowsNote, { size: formatMb(d.windows.size) }))}</span> <span class="muted">${escapeHtml(DOWNLOADS_TEXT.windowsUnsigned)}</span></li>`,
    `<li class="macos"><strong>${OS_NAME.macos}</strong>${tag} ${cmd} <span class="muted">${escapeHtml(DOWNLOADS_TEXT.macosNote)}</span></li>`,
    `<li class="linux"><strong>${OS_NAME.linux}</strong> ${cmd} <span class="muted">${escapeHtml(DOWNLOADS_TEXT.linuxNote)}</span></li>`,
    '</ul>',
    `<p class="needs">${needsHtml()}</p>`,
    ...(o.heading ? [`<p class="all"><a href="${DOWNLOAD_PAGE_PATH}">${escapeHtml(DOWNLOADS_TEXT.allDownloads)}</a></p>`] : []),
    '</section>',
  ].join('\n');
}

/** `/_/download`'s own style, after the landing page's: one column of sections, the two tables stack on a phone. */
const DOWNLOAD_PAGE_STYLE = `
  main.page { display: block; padding-top: 2rem; }
  main.page h1 { margin-bottom: 1.5rem; }
  main.page > section { margin: 0 0 2.25rem; }
  main.page > section > p { margin: 0 0 .6rem; max-width: 46rem; }
  table { width: 100%; border-collapse: collapse; font-size: .95rem; }
  th, td { text-align: left; vertical-align: top; padding: .6rem .75rem .6rem 0; border-top: 1px solid var(--line); }
  tr:last-child th, tr:last-child td { border-bottom: 1px solid var(--line); }
  table.deps th { color: var(--strong); font-weight: 600; white-space: nowrap; }
  table.deps .note { display: block; margin-top: .25rem; color: var(--muted); font-size: .85rem; }
  table.files td.size { white-space: nowrap; color: var(--muted); }
  table.files code, table.files .sha { font: .8rem/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; overflow-wrap: anywhere; word-break: break-all; }
  table.files .sha { color: var(--fg); }
  table.files .sha .muted { font-family: system-ui, sans-serif; font-size: .75rem; margin-right: .4rem; }
  @media (max-width: 40rem) {
    table, tbody, tr, th, td { display: block; }
    tr { border-top: 1px solid var(--line); padding: .5rem 0; }
    tr:last-child { border-bottom: 1px solid var(--line); }
    th, td, tr:last-child th, tr:last-child td { border: 0; padding: .15rem 0; }
  }
`;

/**
 * *(installers)* `/_/download` (spec §13.14 Downloads): no script, not indexed (`plainPageHeaders` with
 * `PUBLIC_PAGE_CSP`), the same signed in or out. The landing page's header and footer; the h1 `pageTitle`; the
 * downloads section without its h2; **Windows warnings** (the installer is not code-signed: the browser's warning,
 * SmartScreen's, Smart App Control); **What it needs** (spec §14.2: the label, why, the official link, the OS notes);
 * **Updates**; **Uninstall**; **Files of <R>** (each name a link, its size, all 64 hex digits of its SHA-256;
 * `install.sh` with "view the script"); **What the checksums protect**. Rendered once at start.
 */
export function downloadsPage(ctx: LandingContext & { downloads: DownloadsView }): Page {
  const t = LANDING_TEXT[ctx.auth === 'password' ? 'password' : 'github'];
  const d = ctx.downloads;
  const link = (url: string) => `<a href="${escapeHtml(url)}">${escapeHtml(url.replace(/^https:\/\//, ''))}</a>`;
  const deps = DESKTOP_DEPENDENCIES.map((dep) => {
    const notes = (Object.keys(OS_NAME) as DesktopOs[])
      .filter((os) => dep.os[os])
      .map((os) => {
        const n = dep.os[os]!;
        return `<span class="note">${OS_NAME[os]}: ${n.url ? `${link(n.url)} — ` : ''}${escapeHtml(n.note)}</span>`;
      })
      .join('');
    return `<tr><th scope="row">${escapeHtml(dependencyLabel(dep))}</th><td>${escapeHtml(dep.why)}${notes}</td><td>${link(dep.url)}</td></tr>`;
  });
  const files = d.files.map((f) => {
    const name = f.kind === 'install-sh' ? `<code>install.sh</code> <a href="${escapeHtml(f.href)}">${escapeHtml(DOWNLOADS_TEXT.viewScript)}</a>` : `<a href="${escapeHtml(f.href)}" download>${escapeHtml(f.name)}</a>`;
    return `<tr><td class="name">${name}</td><td class="size">${escapeHtml(formatSize(f.size))}</td><td class="sha"><span class="muted">SHA-256</span>${escapeHtml(f.sha256)}</td></tr>`;
  });
  const title = DOWNLOADS_TEXT.pageTitle;
  const body = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)}</title>
<meta name="color-scheme" content="${branded(ctx) ? colorScheme(ctx.brand.brand.look!) : 'dark light'}">
<link rel="icon" href="/favicon.ico" sizes="48x48">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<style>${branded(ctx) ? brandedStyle(ctx, DOWNLOAD_PAGE_STYLE) : `${LANDING_STYLE}${DOWNLOAD_PAGE_STYLE}`}</style>
</head>
<body>
${branded(ctx) ? brandedTop(ctx) : `<header class="top"><a class="brand" href="/">${MARK_SVG}<span>halugraph</span></a></header>`}
<main class="page">
<h1>${escapeHtml(title)}</h1>
${downloadsSection(d, { heading: false })}
<section><h2>${escapeHtml(DOWNLOADS_TEXT.warningsHeading)}</h2>
<p>${escapeHtml(DOWNLOADS_TEXT.warningsBrowser)}</p>
<p>${escapeHtml(DOWNLOADS_TEXT.warningsSmartScreen)}</p>
<p>${escapeHtml(DOWNLOADS_TEXT.warningsSac)}</p></section>
<section><h2>${escapeHtml(DOWNLOADS_TEXT.needsHeading)}</h2>
<table class="deps"><tbody>
${deps.join('\n')}
</tbody></table></section>
<section><h2>${escapeHtml(DOWNLOADS_TEXT.updatesHeading)}</h2>
<p>${escapeHtml(DOWNLOADS_TEXT.updatesText)}</p></section>
<section><h2>${escapeHtml(DOWNLOADS_TEXT.uninstallHeading)}</h2>
<p>${escapeHtml(DOWNLOADS_TEXT.uninstallWindows)}</p>
<p>${escapeHtml(DOWNLOADS_TEXT.uninstallPosix)}</p>
<p>${escapeHtml(DOWNLOADS_TEXT.uninstallKeep)}</p></section>
<section><h2>${escapeHtml(fillText(DOWNLOADS_TEXT.filesHeading, { R: d.release }))}</h2>
<table class="files"><tbody>
${files.join('\n')}
</tbody></table></section>
<section><h2>${escapeHtml(DOWNLOADS_TEXT.checksHeading)}</h2>
<p>${escapeHtml(DOWNLOADS_TEXT.checksText)}</p></section>
</main>
${branded(ctx) ? brandedFooter(ctx) : `<footer><p class="muted">${escapeHtml(t.notice)}</p><p class="muted">halugraph ${escapeHtml(ctx.version)}</p></footer>`}
</body>
</html>
`;
  return { status: 200, headers: { ...plainPageHeaders(ctx), 'content-security-policy': PUBLIC_PAGE_CSP, 'content-type': 'text/html; charset=utf-8' }, body };
}

/** "Starting your workspace…" — 200, refreshes every 2 s (spec §13.4). */
export function startingPage(ctx: PageContext): Page {
  return page(ctx, 200, 'Starting your workspace…', '<p>This takes a few seconds. The page reloads by itself.</p>', { refreshSec: 2 });
}

/** The page for a workspace that cannot be used right now (spec §13.4, §13.5). */
export function workspaceUnavailablePage(ctx: PageContext, err: WorkspaceUnavailable, dashboardUrl: string): Page {
  const message = `<p>${escapeHtml(err.message)}</p>`;
  const dash = `<p><a href="${escapeHtml(dashboardUrl)}">Your dashboard</a></p>`;
  switch (err.reason) {
    case 'starting':
      return startingPage(ctx);
    case 'busy': {
      const retry = err.retryAfterSec ?? 15;
      return page(ctx, 503, say(ctx, 'halugraph is busy'), `${message}<p>The page tries again every ${retry} seconds.</p>`, { refreshSec: retry, headers: { 'retry-after': String(retry) } });
    }
    case 'full':
      return page(ctx, 507, 'Your workspace is full', `${message}${dash}`);
    case 'store-full':
      return page(ctx, 507, say(ctx, 'halugraph is full'), `${message}<p>The administrator has been told.</p>`);
    case 'volume-check-failed':
      return page(ctx, 503, 'Your workspace needs a check by the administrator', `${message}<p>Your data is kept; the administrator has been told.</p>`);
    case 'too-many-projects':
      return tooManyProjectsPage(ctx, err.running ?? [], dashboardUrl, err.message);
    case 'running-elsewhere':
      return page(ctx, 409, 'This project is running from a terminal', `${message}${dash}`);
    default: {
      const retry = err.retryAfterSec;
      return page(ctx, 503, 'Your workspace could not start', `${message}${dash}`, retry ? { refreshSec: retry, headers: { 'retry-after': String(retry) } } : {});
    }
  }
}

/** Too many running projects (spec §13.4): lists them; the dashboard has the Stop buttons. 409. */
export function tooManyProjectsPage(ctx: PageContext, running: readonly string[], dashboardUrl: string, message?: string): Page {
  const items = running.map((slug) => `<li><code>${escapeHtml(slug)}</code></li>`).join('');
  return page(
    ctx,
    409,
    'Too many projects are running',
    `<p>${escapeHtml(message ?? 'Stop one of your running projects to open this one.')}</p>${items ? `<ul>${items}</ul>` : ''}
<p><a class="button" href="${escapeHtml(dashboardUrl)}">Stop one in your dashboard</a></p>`,
  );
}

/** The same 404 page for every path (names do not leak, spec §13.2). */
export function notFoundPage(ctx: PageContext): Page {
  return page(ctx, 404, 'Not found', `<p>There is nothing here.</p><p><a href="/">${escapeHtml(say(ctx, 'halugraph'))}</a></p>`);
}

/**
 * The words of the preview pages (spec §13.7 Pages and answers of preview access) that docs/user/cloud.md and
 * troubleshooting.md quote — src/ui/panels/docs/cloud.test.ts holds the docs to these. Plain text (escaped where used).
 */
export const PREVIEW_PAGE_TEXT = {
  notFound: 'There is no such preview.',
  asleep: 'This preview is asleep',
  signInTitle: 'Open this preview from halugraph',
  signInLink: 'Open this preview',
  /** For agents, followed by the name of the project's field that holds that address (the page's one `<code>`). */
  agentLocal: 'Inside a halugraph workspace, use the project’s local preview address',
  /** An agent of a workspace on an older image: its project server publishes no such address (spec §13.7 rollout). */
  agentRestart: 'If the project has no such address, its workspace runs an older halugraph: ask the project’s owner to restart the workspace (Restart workspace)',
  deniedTitle: 'This preview could not be opened',
  tryAgain: 'Try again',
  newTab: 'Open in a new tab',
} as const;

/** A preview host's 404 (unknown preview id): no link to the main site, nothing about the owner. */
export function previewNotFoundPage(ctx: PageContext): Page {
  return page(ctx, 404, 'Not found', `<p>${escapeHtml(PREVIEW_PAGE_TEXT.notFound)}</p>`);
}

/** Spec §13.7: a preview never starts anything. */
export function asleepPage(ctx: PageContext): Page {
  return page(ctx, 503, PREVIEW_PAGE_TEXT.asleep, `<p>${escapeHtml(say(ctx, 'Open the project in halugraph to wake it.'))}</p>`, { headers: { 'retry-after': '60' } });
}

export function errorPage(ctx: PageContext, status: number, title: string, message: string, headers: Record<string, string> = {}): Page {
  return page(ctx, status, title, `<p>${escapeHtml(message)}</p>`, { headers });
}

/** The ACL no longer lets this account in (an invalid ACL never reaches here: existing sessions keep the last valid one). */
export function accessRemovedPage(ctx: PageContext): Page {
  const who = ctx.auth === 'password' ? 'This account' : 'This GitHub account';
  return page(ctx, 403, 'Your access was removed', `<p>${who} ${escapeHtml(say(ctx, 'is no longer invited to this halugraph.'))} Ask the administrator.</p>`);
}

/** A page as a preview host answers it (spec §13.7): framed by the public origin only, the preview response policy. */
export function asPreviewPage(ctx: PageContext, p: Page): Page {
  const headers: Record<string, string> = { ...p.headers, ...previewPageHeaders(ctx.publicUrl) };
  delete headers['x-frame-options'];
  return { ...p, headers };
}

/** A page as the main site's hand-off answers it (spec §13.7 Pages of the hand-off): no script, framed by the UI only. */
export function asHandoffPage(ctx: PageContext, p: Page): Page {
  return { ...p, headers: { ...p.headers, ...handoffPageHeaders(ctx) } };
}

/**
 * 401 on a preview host without a valid access cookie (spec §13.7): `link` is the hand-off (a request without Fetch
 * Metadata, which also got a state cookie) or the path itself (a navigation from there starts one).
 */
export function previewSignInPage(ctx: PageContext, link: string): Page {
  return asPreviewPage(
    ctx,
    page(
      ctx,
      401,
      say(ctx, PREVIEW_PAGE_TEXT.signInTitle),
      `<p>${escapeHtml(say(ctx, 'This preview opens only in a browser where its owner is signed in to halugraph.'))}</p>
<p><a class="button" href="${escapeHtml(link)}">${escapeHtml(PREVIEW_PAGE_TEXT.signInLink)}</a></p>
<p class="muted">${escapeHtml(say(ctx, PREVIEW_PAGE_TEXT.agentLocal))} (<code>hosted.localPreviewBaseUrl</code>). ${escapeHtml(say(ctx, PREVIEW_PAGE_TEXT.agentRestart))}.</p>`,
    ),
  );
}

/** 403 on a preview host: the denied page, the loop guard (spec §13.7). `r` is a path on this host (`safePreviewPath`). */
export function previewDeniedPage(ctx: PageContext, r: string): Page {
  const href = escapeHtml(r);
  return asPreviewPage(
    ctx,
    page(
      ctx,
      403,
      PREVIEW_PAGE_TEXT.deniedTitle,
      `<p>${escapeHtml(say(ctx, 'halugraph could not open this preview here — this browser did not keep its sign-in for it (in a frame, some browsers keep no cookies of another site).'))}</p>
<p><a class="button" href="${href}">${escapeHtml(PREVIEW_PAGE_TEXT.tryAgain)}</a></p>
<p><a href="${href}" target="_blank" rel="noopener">${escapeHtml(PREVIEW_PAGE_TEXT.newTab)}</a></p>`,
    ),
  );
}

/** 401 on the main site: the hand-off in a frame that carried no session (spec §13.7). `plainUrl`: the preview's own URL. */
export function handoffFramePage(ctx: PageContext, plainUrl: string): Page {
  return asHandoffPage(
    ctx,
    page(ctx, 401, 'Opening the preview…', `<p>If it does not open, <a href="${escapeHtml(plainUrl)}" target="_blank" rel="noopener">open it in a new tab</a>.</p>`),
  );
}

// ---------------------------------------------------------------------------- published sites (spec §13.13)

/** The words of the gateway's pages on a site host (docs/user/cloud.md may quote them). */
export const SITE_PAGE_TEXT = {
  notFoundTitle: 'Not found',
  notFound: 'Not found — there is nothing at this address.',
  footer: 'Published with halugraph',
  /** *(featured, spec §13.16 Artist profile)* The user index: the owner's shown name (`artistOf`), else the login. */
  indexTitle: (shownName: string) => `Published projects by ${shownName}`,
  /** The error pages of site hosts and *(featured)* of the apex (spec §13.13 Serving, §13.16 Serving the apex). */
  unavailableTitle: 'Not available right now',
  unavailable: 'This site cannot be shown right now — try again in a minute.',
  tooManyTitle: 'Too many requests',
  slowDown: 'Slow down a little.',
  streaming: 'Too many answers to your network are streaming — try again in a few seconds.',
  busyTitle: 'Busy',
  busy: 'Too many requests are being answered — try again in a few seconds.',
  notAllowedTitle: 'Not allowed',
  methods: 'A published site only answers GET and HEAD.',
  noWorkers: 'Published sites cannot install service workers.',
  badRequestTitle: 'Bad request',
  badPath: 'This address is not valid.',
} as const;

/**
 * A site host's page: the plain template, the site host's headers (framed only by the apex, `ctx.apex`) and the footer
 * link to `public_url`. `heading`: the h1's HTML (built by the caller, escaped).
 */
function sitePage(ctx: PageContext, status: number, title: string, body: string, o: { headers?: Record<string, string>; heading?: string; cache?: 'no-store' | 'no-cache'; indexable?: boolean } = {}): Page {
  const footer = `<footer><a href="${escapeHtml(`${ctx.publicUrl.replace(/\/+$/, '')}/`)}">${escapeHtml(say(ctx, SITE_PAGE_TEXT.footer))}</a></footer>`;
  return {
    status,
    headers: { ...sitePageHeaders(ctx.publicUrl, { cache: o.cache, frameAncestors: ctx.apex }), 'content-type': 'text/html; charset=utf-8', ...(o.headers ?? {}) },
    body: template(ctx, title, body, undefined, { indexable: o.indexable, heading: o.heading, footer }),
  };
}

/** The site host's 404: the same bytes for a miss, an unknown or reserved login, and every owner that is not served. */
export function siteNotFoundPage(ctx: PageContext): Page {
  return sitePage(ctx, 404, SITE_PAGE_TEXT.notFoundTitle, '', { heading: escapeHtml(SITE_PAGE_TEXT.notFound) });
}

/** *(featured)* What the user index shows of the owner (`artistOf(profile)`). */
export interface SiteIndexArtist {
  shownName: string;
  homepage?: string;
}

/**
 * `/` of a user without a default: their published projects, linked as `/<slug>/` in slug order. *(featured, spec
 * §13.16 Where the artist shows)* With `artist`: the heading "Published projects by <shown name>" (isolated in a
 * `<bdi>`) and, under it, the homepage link (`https:` only, `homepageLabel`, `rel="noopener nofollow ugc"`, a new tab);
 * without it, the login stands for the name.
 */
export function siteIndexPage(ctx: PageContext, login: string, slugs: readonly string[], artist?: SiteIndexArtist): Page {
  const sorted = [...slugs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const items = sorted.map((s) => `<li><a href="${escapeHtml(`/${s}/`)}">${escapeHtml(s)}</a></li>`).join('');
  const name = artist && typeof artist.shownName === 'string' && artist.shownName !== '' ? artist.shownName : login;
  const lead = SITE_PAGE_TEXT.indexTitle('');
  const href = artist?.homepage !== undefined ? normalizeHomepage(artist.homepage) : null;
  const homepage = href === null ? '' : `<p class="homepage"><a href="${escapeHtml(href)}" rel="noopener nofollow ugc" target="_blank">${escapeHtml(homepageLabel(href))}</a></p>`;
  const p = sitePage(ctx, 200, SITE_PAGE_TEXT.indexTitle(name), `${homepage}<ul>${items}</ul>`, {
    cache: 'no-cache',
    indexable: true,
    heading: `${escapeHtml(lead)}<bdi dir="auto">${escapeHtml(name)}</bdi>`,
  });
  return { ...p, headers: { ...p.headers, ...CLEAR_SITE_DATA } };
}

/** 400, 403, 405, 429 and 503 on a site host. */
export function siteErrorPage(ctx: PageContext, status: 400 | 403 | 405 | 429 | 503, title: string, message: string, headers: Record<string, string> = {}): Page {
  return sitePage(ctx, status, title, `<p>${escapeHtml(message)}</p>`, { headers });
}
