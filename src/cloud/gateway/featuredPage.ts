/**
 * *(featured, spec §13.16 The Featured page)* The page the publish domain's apex serves while at least one pin is
 * shown: `featuredPage(view, ctx) → Page`. Pure (no I/O): `featuredHost.ts` serves it, memoised on the view's `key`.
 *
 * * **One document**: `<!doctype html>`, `lang="en"`, one inline `<style>` (`FEATURED_STYLE` plus, for a hero with a
 *   picture, its aspect-ratio rules), the JSON-LD data block (never run; its hash is never an allowed script source)
 *   and, last in `<body>`, the one executable script `FEATURED_SCRIPT` (constant; `FEATURED_SCRIPT_HASH` is its
 *   SHA-256, computed once). Nothing external but the pictures under `/_/featured/` and the frames the script makes.
 * * **It works without JavaScript**: each start control is a link to the work's address, ⛶ a link that opens it in a
 *   new tab, ⓘ a declarative popover (`popovertarget`).
 * * **Layout**: the bar (the mark, the `<h1>`, the tagline at ≥ 64rem, "Make your own at <public host>"; the `<h1>`
 *   and the link end in an ellipsis where they do not fit, never a sideways scroll), the skip link before it (more
 *   than one place), the hero (place 1: full width, its media box `max(18rem, 100svh − 6.25rem)` high, so the bar,
 *   the hero and its strip fill the first screen), `#works` (at most 110rem: places 2–5 two per row, 6 on three per
 *   row — two below 64rem —, one per row below 40rem, a short last row centred), the footer.
 * * **An item** is an `<article aria-labelledby>`: the 16:9 media box holding the start control (the poster or the
 *   text card and the "▶ Start" pill), then the 3.25rem strip (the `<h2>` title, "by <shown name> (<login>)" with the
 *   homepage link, on the hero " · <login>.<d>" and More works ↓, then ■ Stop, ⓘ, ⛶ and the full-window ✕), then the
 *   ⓘ panel. The frame's address and title are `data-src` / `data-name`: the script makes the frame, never the HTML.
 * * **Text from a workspace or a profile** (titles, descriptions, alt texts, names — already cleaned by
 *   `cleanDisplayText` / `artistOf`) is HTML-escaped, and shown as a `<bdi dir="auto">` box (`unicode-bidi: isolate;
 *   overflow: hidden; overflow-wrap: anywhere`), so a right-to-left text is cut at its own end. No `String.replace`
 *   ever takes a string replacement built from such text (a `$` sequence stays as it is).
 * * **Posters**: the sniffed size, the alt text (else the title), the hero eager with `fetchpriority="high"`, cards
 *   lazy with `fetchpriority="low"`; `object-fit: contain` when the picture's ratio differs from its box's by more than
 *   25 % (`posterFit`; the hero by `max-` / `min-aspect-ratio` rules). **Text cards**: the description (≤ 4 lines; 3 / 2
 *   in narrow cards by container queries), else the title in large type, over `hsl(<h> 55% 24%)` from the project id
 *   (`textCardHues`); white text has ≥ 4.5:1 on every hue.
 * * **Search engines and link previews**: indexable (no `noindex`), canonical `<A>/`, the share tags in `shareTags`'
 *   order (the hero's picture, else the first with one; none → `summary`), the JSON-LD `CollectionPage` → `ItemList` of
 *   `CreativeWork`s (escaped by `scriptSafeJson`); `featuredRobotsTxt`, `featuredSitemapXml`.
 * * **The answer**: `featuredPageHeaders` + `featuredPageCsp(the works' origins, FEATURED_SCRIPT_HASH)` (csp.ts),
 *   `text/html; charset=utf-8`, the ETag `"<first 32 hex of the body's SHA-256>"`.
 *
 * The texts are `FEATURED_PAGE_TEXT` (spec §13.16's table, word for word; a test reads the spec). `publishedDate` names
 * the month in English in UTC without a locale API.
 */
import { createHash } from 'node:crypto';
import { escapeHtml } from '../../server/html';
import { artistByline, homepageLabel, normalizeHomepage } from '../../shared/featured';
import type { FeaturedItem, FeaturedView } from '../contracts';
import { featuredPageCsp, featuredPageHeaders } from './csp';
import { LANDING_TOKENS, MARK_SVG, type Page } from './pages';
import { escapeXml, scriptSafeJson, themeTags } from './site';
import type { SiteBrand } from '../siteBrand';
import { tokensCss } from './brandLook';

/** The page's words (spec §13.16 `FEATURED_PAGE_TEXT`); placeholders are parameters, in the spec's order. */
export const FEATURED_PAGE_TEXT = {
  title: (d: string) => `Featured works — ${d}`,
  description: 'Interactive works made with halugraph. Start one right here, or open it at its own address.',
  heading: 'Featured works',
  tagline: 'Interactive works made with halugraph',
  skip: 'Skip to the works',
  make: (publicHost: string) => `Make your own at ${publicHost}`,
  start: (title: string, artist: string) => `Start ${title} by ${artist}`,
  startPill: '▶ Start',
  starting: 'Starting…',
  about: (title: string) => `About ${title}`,
  fullscreen: (title: string) => `${title} full screen`,
  exitFullWindow: 'Exit full window',
  stop: (title: string) => `Stop ${title}`,
  more: 'More works',
  by: (artist: string) => `by ${artist}`,
  published: (date: string) => `Published ${date}`,
  open: (login: string, d: string, slug: string) => `Open ${login}.${d}/${slug}/`,
  footer: (d: string) => `Works by halugraph artists, each running from its artist's own address on ${d}.`,
} as const;

/** What the page needs beyond the view: `public_url`, the publish domain `<d>` and the apex origin `<A>`. */
export interface FeaturedPageContext {
  publicUrl: string;
  domain: string;
  /** `featuredApexOrigin(…)`. */
  apex: string;
  /** *(brands, spec §13.18)* The site's brand. Absent: halugraph. */
  brand?: SiteBrand;
}

const say = (ctx: FeaturedPageContext, text: string) => (ctx.brand ? ctx.brand.say(text) : text);
const lookOf = (ctx: FeaturedPageContext) => ctx.brand?.brand.look ?? null;

/** `<A>`: the scheme of `public_url`, the publish domain (lower case, no trailing dot) and the preview port rule. */
export function featuredApexOrigin(publicUrl: string, domain: string, port: number | null): string {
  const scheme = /^https:/i.test(publicUrl.trim()) ? 'https:' : 'http:';
  return `${scheme}//${domain.trim().toLowerCase().replace(/\.$/, '')}${port ? `:${port}` : ''}`;
}

/** An origin or URL without a trailing slash; a control character never reaches a line-based format. */
function base(url: string): string {
  return url.replace(/[\x00-\x1f\x7f]/g, '').replace(/\/+$/, '');
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** "9 October 2026" of an ISO time, in UTC; "" when it is not a time. */
export function publishedDate(iso: string): string {
  const ms = typeof iso === 'string' && iso !== '' ? Date.parse(iso) : NaN;
  if (!Number.isFinite(ms)) return '';
  const t = new Date(ms);
  return `${t.getUTCDate()} ${MONTHS[t.getUTCMonth()]} ${t.getUTCFullYear()}`;
}

/** The text card's two hues: h1 = the project id's first 4 hex mod 360, h2 = h1 + 40 + (its next 2 hex mod 80). */
export function textCardHues(projectId: string): [number, number] {
  const a = parseInt(String(projectId).slice(0, 4), 16);
  const b = parseInt(String(projectId).slice(4, 6), 16);
  const h1 = Number.isFinite(a) ? a % 360 : 0;
  return [h1, h1 + 40 + (Number.isFinite(b) ? b % 80 : 0)];
}

/** `contain` when a picture's aspect ratio differs from its box's by more than 25 %, else `cover`. */
export function posterFit(pictureRatio: number, boxRatio: number): 'cover' | 'contain' {
  if (!(pictureRatio > 0) || !(boxRatio > 0)) return 'cover';
  return Math.max(pictureRatio / boxRatio, boxRatio / pictureRatio) > 1.25 + 1e-9 ? 'contain' : 'cover';
}

const CARD_RATIO = 16 / 9;

// ---------------------------------------------------------------------------------------------------------- style

/** An icon as a CSS mask (a `data:` picture, allowed by `img-src`): every control shares one rule, not a copy per item. */
const icon = (inner: string) => `url("data:image/svg+xml,${encodeURIComponent(`<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'>${inner}</svg>`)}")`;

/** The controls' pictures (no font has ⛶ everywhere); their names are the buttons' `aria-label`s. */
const ICONS = `
  .ic { display: block; width: 22px; height: 22px; background: currentColor; -webkit-mask: var(--ic) center / contain no-repeat; mask: var(--ic) center / contain no-repeat; }
  .stop .ic { --ic: ${icon("<rect x='6.5' y='6.5' width='11' height='11' rx='1.5'/>")}; }
  .about .ic { --ic: ${icon("<circle cx='12' cy='12' r='9' fill='none' stroke='#000' stroke-width='1.8'/><circle cx='12' cy='7.9' r='1.3'/><path d='M12 11.2v5.6' stroke='#000' stroke-width='2.2' stroke-linecap='round'/>")}; }
  .full .ic { --ic: ${icon("<path d='M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5' fill='none' stroke='#000' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'/>")}; }
  .exit .ic { --ic: ${icon("<path d='M6 6l12 12M18 6L6 18' stroke='#000' stroke-width='2.2' stroke-linecap='round'/>")}; }
  @media (forced-colors: active) { .ic { forced-color-adjust: none; background: ButtonText; } }
`;

/**
 * The page's style: the landing page's tokens (dark and light by `prefers-color-scheme`), every box reserved (the
 * first paint is final), the item and strip layout, container queries for text cards, the full-window mode, and
 * reduced motion (no fade, no spinner; the script scrolls smoothly to `#works` only without it).
 */
export const FEATURED_STYLE = `
${LANDING_TOKENS}
  * { box-sizing: border-box; }
  html { -webkit-text-size-adjust: 100%; text-size-adjust: 100%; }
  body { margin: 0; font: 16px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; background: var(--bg); color: var(--fg); }
  a { color: var(--link); }
  :focus-visible { outline: 2px solid var(--link); outline-offset: 2px; }
  .sr { position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; overflow: hidden; clip-path: inset(50%); white-space: nowrap; border: 0; }
  .skip { position: absolute; left: .5rem; top: .25rem; z-index: 80; padding: .6rem 1rem; border-radius: 6px; background: var(--btn); color: var(--btnfg); font-weight: 600; text-decoration: none; }
  .skip:not(:focus) { width: 1px; height: 1px; padding: 0; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  .bar { display: flex; align-items: center; gap: .6rem; height: 3rem; padding: 0 .75rem 0 1rem; }
  .bar svg { display: block; flex: none; }
  .bar h1 { margin: 0; font-size: 1.05rem; line-height: 1.2; font-weight: 650; color: var(--strong); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .tagline { display: none; min-width: 0; margin: 0 0 0 .35rem; padding-left: .9rem; border-left: 1px solid var(--line); color: var(--muted); font-size: .9rem; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .make { margin-left: auto; padding: 0 .25rem; font-size: .92rem; line-height: 44px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  @media (min-width: 64rem) { .tagline { display: block; } }
  @media (max-width: 39.99rem) { .make-lead { display: none; } }
  .item { position: relative; min-width: 0; }
  .media { position: relative; aspect-ratio: 16 / 9; overflow: hidden; border-radius: 10px 10px 0 0; background: linear-gradient(135deg, hsl(var(--h1) 55% 24%), hsl(var(--h2) 55% 24%)); }
  .hero .media { aspect-ratio: auto; height: max(18rem, calc(100vh - 6.25rem)); height: max(18rem, calc(100svh - 6.25rem)); border-radius: 0; }
  .start { position: absolute; inset: 0; z-index: 1; display: block; color: #fff; text-decoration: none; }
  .start:focus-visible { outline: 3px solid var(--link); outline-offset: -3px; box-shadow: inset 0 0 0 6px rgba(0, 0, 0, .55); }
  .poster { display: block; width: 100%; height: 100%; object-fit: cover; }
  .poster.contain { object-fit: contain; }
  .poster[hidden] { display: none; }
  .text { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; padding: 1rem 1.25rem 3.5rem; container-type: inline-size; }
  .text[hidden] { display: none; }
  .tc { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 4; line-clamp: 4; max-width: 42rem; margin: 0; color: #fff; font-size: 1.05rem; line-height: 1.45; text-align: center; unicode-bidi: isolate; overflow: hidden; overflow-wrap: anywhere; }
  .tc.big { font-size: 1.5rem; line-height: 1.2; font-weight: 700; -webkit-line-clamp: 3; line-clamp: 3; }
  @container (max-width: 26rem) { .tc { -webkit-line-clamp: 3; line-clamp: 3; } .tc.big { font-size: 1.25rem; -webkit-line-clamp: 2; line-clamp: 2; } }
  @container (max-width: 20rem) { .tc { -webkit-line-clamp: 2; line-clamp: 2; } }
  .hero .text { padding: 2rem 2rem 5rem; }
  .hero .tc { max-width: 48rem; font-size: clamp(1.15rem, 1rem + 1vw, 1.9rem); }
  .hero .tc.big { font-size: clamp(1.8rem, 1.2rem + 3vw, 4rem); }
  .pill { position: absolute; left: .75rem; bottom: .75rem; display: inline-flex; align-items: center; gap: .45rem; padding: .3rem .85rem; border-radius: 999px; background: rgba(0, 0, 0, .62); color: #fff; font-size: .9rem; font-weight: 600; line-height: 1.4; white-space: nowrap; transition: background-color .15s; }
  .start:hover .pill, .start:focus-visible .pill { background: #0a5fc2; }
  .hero .pill { left: 1rem; bottom: 1rem; padding: .45rem 1.1rem; font-size: 1rem; }
  .starting .pill::before { content: ""; width: .8em; height: .8em; border: 2px solid rgba(255, 255, 255, .35); border-top-color: #fff; border-radius: 50%; animation: spin .8s linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }
  .media iframe { position: absolute; inset: 0; display: block; width: 100%; height: 100%; border: 0; background: transparent; opacity: 0; transition: opacity .25s; }
  .live .media { background: var(--card); }
  .live .media iframe { opacity: 1; }
  .live .start { display: none; }
  .strip { display: flex; align-items: center; gap: .5rem; height: 3.25rem; padding: 0 .25rem 0 .85rem; background: var(--card); border: 1px solid var(--line); border-top: 0; border-radius: 0 0 10px 10px; }
  .hero .strip { padding: 0 .5rem 0 1rem; border-width: 0 0 1px; border-radius: 0; }
  .words { flex: 1 1 auto; min-width: 0; }
  .words h2 { margin: 0; font-size: 1rem; line-height: 1.3; font-weight: 650; color: var(--strong); }
  .hero .words h2 { font-size: 1.08rem; }
  .line { display: block; text-align: left; white-space: nowrap; unicode-bidi: isolate; overflow: hidden; text-overflow: ellipsis; overflow-wrap: anywhere; }
  .strip .by { display: flex; min-width: 0; margin: 0; color: var(--muted); font-size: .85rem; line-height: 1.35; white-space: nowrap; }
  .by .lead, .by .tail { flex: none; white-space: pre; }
  .by .nm { flex: 0 1 auto; min-width: 0; unicode-bidi: isolate; overflow: hidden; text-overflow: ellipsis; overflow-wrap: anywhere; }
  .by .host { display: none; flex: 0 1000 auto; min-width: 0; white-space: pre; overflow: hidden; text-overflow: ellipsis; }
  @media (min-width: 40rem) { .hero .by .host { display: block; } }
  .by a, .info .who a { color: var(--link); text-underline-offset: 2px; }
  .more { flex: none; display: inline-flex; align-items: center; justify-content: center; gap: .4rem; min-width: 44px; min-height: 44px; padding: 0 .9rem; border: 1px solid var(--line); border-radius: 999px; color: var(--fg); font-size: .9rem; font-weight: 600; text-decoration: none; white-space: nowrap; }
  .more:hover { border-color: var(--muted); }
  @media (max-width: 39.99rem) { .more { width: 44px; padding: 0; } .more-text { display: none; } }
  .controls { flex: none; display: flex; align-items: center; }
  .controls button, .controls a { display: inline-flex; align-items: center; justify-content: center; width: 44px; height: 44px; padding: 0; border: 0; border-radius: 8px; background: transparent; color: var(--fg); font: inherit; text-decoration: none; cursor: pointer; }
  .controls button:hover, .controls a:hover { background: rgba(128, 128, 128, .2); }
  .controls button[hidden] { display: none; }
  .works { max-width: 110rem; margin: 0 auto; padding: 1.5rem 1rem 0; outline: none; }
  .g2, .g3 { display: flex; flex-wrap: wrap; justify-content: center; gap: 1.25rem 1rem; }
  .g2 + .g3 { margin-top: 1.25rem; }
  .g2 > .item { flex: 0 0 calc((100% - 1rem) / 2); }
  .g3 > .item { flex: 0 0 calc((100% - 2rem) / 3); }
  @media (max-width: 63.99rem) { .g3 > .item { flex-basis: calc((100% - 1rem) / 2); } }
  @media (max-width: 39.99rem) { .g2 > .item, .g3 > .item { flex-basis: 100%; } }
  .info { display: none; width: min(22rem, calc(100vw - 1rem)); padding: .9rem 1rem 1rem; border: 1px solid var(--line); border-radius: 10px; background: var(--card); color: var(--fg); box-shadow: 0 10px 30px rgba(0, 0, 0, .35); font-size: .92rem; line-height: 1.45; overflow-wrap: anywhere; }
  .info:popover-open { display: block; }
  .info.open { display: block; position: fixed; z-index: 90; }
  .info h3 { margin: 0 0 .35rem; color: var(--strong); font-size: 1rem; line-height: 1.3; }
  .info h3 bdi, .info .desc { display: block; unicode-bidi: isolate; overflow: hidden; overflow-wrap: anywhere; }
  .info p { margin: .35rem 0 0; }
  .info .desc { margin: .5rem 0 0; }
  .info .date { color: var(--muted); font-size: .85rem; }
  .info .home { white-space: nowrap; }
  .foot { max-width: 110rem; margin: 2.5rem auto 0; padding: 0 1rem 2.5rem; color: var(--muted); font-size: .9rem; }
  .foot::before { content: ""; display: block; margin-bottom: 1.25rem; border-top: 1px solid var(--line); }
  .foot p { margin: 0; }
  html.fw-on { overflow: hidden; }
  .fw .strip { position: fixed; z-index: 70; top: 0; left: 0; right: 0; height: 3rem; border-width: 0 0 1px; border-radius: 0; }
  .fw .media { position: fixed; z-index: 70; top: 3rem; left: 0; right: 0; height: calc(100vh - 3rem); height: calc(100dvh - 3rem); aspect-ratio: auto; border-radius: 0; }
  .fw .more, .fw .controls .about, .fw .controls .full, .fw .controls .stop { display: none; }
  @media (prefers-reduced-motion: reduce) {
    .media iframe, .pill { transition: none; }
    .starting .pill::before { display: none; }
  }
${ICONS}`;

// ---------------------------------------------------------------------------------------------------------- script

/**
 * The page's one executable script (spec §13.16 The script): reads `data-*` attributes only (never the JSON-LD); builds
 * nodes with `createElement` / `setAttribute` / `textContent` / `classList` only; listeners only; no network, storage,
 * `window.open` or message listener. Its state: the running item, the ⓘ hover timers, the hero's start conditions,
 * whether the last input was a key, and each failed poster's one retry.
 *
 * * Starting an item (its start link, or ⛶) first removes the running frame (one live work); the frame is made behind
 *   the poster (`opacity: 0`) with "Starting…" (`aria-busy`, the polite status) until its `load` or 10 s; a click on the
 *   poster meanwhile shows it at once; a frame started by a click gets focus. Ctrl-, Cmd-, Shift-, Alt- and middle
 *   clicks are the browser's. Every address is checked first (the page's scheme, `<label>.` + the page's host, `/<slug>/`,
 *   nothing else).
 * * The hero starts by itself — `allow` without `autoplay`, focus left where it is — once the page is visible, the
 *   hero's media box half in view and the page loaded (or 1.5 s passed), unless the visitor asked for reduced motion or
 *   data saving, or started or stopped an item first. Within 5 s, a focus the hero's frame takes without any key or
 *   pointer on the page is given back, once.
 * * ■ Stop unloads the item and focuses its start link. ⛶: element fullscreen on the frame in the same click; without
 *   it (or refused) the full-window mode (the same frame, never reloaded) with ✕.
 * * ⓘ: the browser's popover (or a class where there is none), placed above ⓘ inside the viewport (again on scroll and
 *   resize), opened by resting 400 ms on ⓘ with a mouse (closed 300 ms after the pointer left; a click on ⓘ cancels
 *   that pending open), closed when the window loses focus; focus returns to ⓘ, without scrolling the page unless a
 *   key closed it. "Open …" stops the work's copy in the page.
 * * A poster that fails to load swaps its item to the text card at once and is asked for once more 5 s later (eagerly):
 *   it comes back if it loads, else it is removed.
 * * The skip link and More works move focus to `#works` and scroll there smoothly (instantly with reduced motion); the
 *   page itself never scrolls smoothly, so the browser's own jumps (find in page, a restored position) stay instant.
 */
const SCRIPT_SOURCE = String.raw`(function () {
  'use strict';
  var d = document, root = d.documentElement, main = d.getElementById('featured');
  if (!main || !d.querySelector || !window.URL) return;
  var items = Array.prototype.slice.call(d.querySelectorAll('article.item'));
  var hero = d.querySelector('article.hero'), status = d.getElementById('status');
  var STARTING = main.getAttribute('data-starting') || '';
  var SANDBOX = 'allow-scripts allow-same-origin allow-pointer-lock allow-popups allow-popups-to-escape-sandbox allow-orientation-lock';
  var LABEL = /^[a-z0-9-]{1,63}$/, PATH = /^\/[a-z0-9-]{1,40}\/$/;
  var running = null, acted = false, heroTried = false, ready = false, inView = false, pageInput = false, byKey = false, info = null;
  var hasPopover = typeof HTMLElement === 'function' && 'showPopover' in HTMLElement.prototype;
  function mq(q) { return !!(window.matchMedia && window.matchMedia(q).matches); }
  function part(el, sel) { return el.querySelector(sel); }
  function say(t) { if (status) status.textContent = t; }
  function plainClick(e) { return e.button === 0 && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey; }

  function addressOk(src) {
    if (typeof src !== 'string' || /[?#@\s\\]/.test(src)) return false;
    var u;
    try { u = new URL(src); } catch (e) { return false; }
    var suffix = '.' + location.host, host = u.host;
    if (u.protocol !== location.protocol || u.username || u.password || u.search || u.hash || u.href !== src) return false;
    if (host.length <= suffix.length || host.slice(-suffix.length) !== suffix) return false;
    return LABEL.test(host.slice(0, -suffix.length)) && PATH.test(u.pathname);
  }

  function reveal(r) {
    if (running !== r || !r.starting) return;
    r.starting = false;
    clearTimeout(r.timer);
    r.item.classList.remove('starting');
    r.item.classList.add('live');
    r.media.removeAttribute('aria-busy');
    r.pill.textContent = r.pillText;
    say('');
    var a = d.activeElement;
    if (r.focus && (!a || a === d.body || a === r.start)) r.frame.focus();
  }

  function stop(focus) {
    var r = running;
    if (!r) return;
    running = null;
    clearTimeout(r.timer);
    if (r.item.classList.contains('fw')) leaveWindow(r.item, false);
    if (r.frame.parentNode) r.frame.parentNode.removeChild(r.frame);
    r.item.classList.remove('live');
    r.item.classList.remove('starting');
    r.media.removeAttribute('aria-busy');
    r.pill.textContent = r.pillText;
    r.stopButton.hidden = true;
    say('');
    if (focus) r.start.focus();
  }

  function start(item, how) {
    var src = item.getAttribute('data-src');
    if (!addressOk(src)) return null;
    stop(false);
    var f = d.createElement('iframe');
    f.setAttribute('title', item.getAttribute('data-name') || '');
    f.setAttribute('allow', how === 'auto' ? 'fullscreen; gamepad' : 'autoplay; fullscreen; gamepad');
    f.setAttribute('allowfullscreen', '');
    f.setAttribute('sandbox', SANDBOX);
    f.setAttribute('referrerpolicy', 'strict-origin-when-cross-origin');
    f.setAttribute('src', src);
    var r = { item: item, frame: f, media: part(item, '.media'), start: part(item, 'a.start'), pill: part(item, '.pill'), stopButton: part(item, 'button.stop'), focus: how !== 'auto', starting: true, timer: 0, pillText: '' };
    r.pillText = r.pill.textContent;
    running = r;
    item.classList.add('starting');
    r.media.setAttribute('aria-busy', 'true');
    r.pill.textContent = STARTING;
    say(STARTING);
    r.stopButton.hidden = false;
    f.addEventListener('load', function () { reveal(r); });
    r.timer = setTimeout(function () { reveal(r); }, 10000);
    r.media.appendChild(f);
    return r;
  }

  function enterWindow(item) {
    item.style.minHeight = item.offsetHeight + 'px';
    item.classList.add('fw');
    root.classList.add('fw-on');
    part(item, 'button.exit').hidden = false;
  }

  function leaveWindow(item, focus) {
    item.classList.remove('fw');
    root.classList.remove('fw-on');
    item.style.minHeight = '';
    part(item, 'button.exit').hidden = true;
    if (focus) part(item, 'a.full').focus();
  }

  function full(item) {
    var r = running && running.item === item ? running : start(item, 'click');
    if (!r) return;
    r.focus = false;
    reveal(r);
    var f = r.frame, can = d.fullscreenEnabled || d.webkitFullscreenEnabled, req = f.requestFullscreen || f.webkitRequestFullscreen;
    var fallback = function () {
      if (running !== r) return;
      enterWindow(item);
      f.focus();
    };
    if (!can || !req) return fallback();
    try {
      var p = req.call(f);
      if (p && typeof p.then === 'function') p.then(function () { f.focus(); }, fallback);
      else f.focus();
    } catch (e) { fallback(); }
  }

  function maybeHero() {
    if (!hero || heroTried || acted || running || !ready || !inView || d.visibilityState !== 'visible') return;
    if (mq('(prefers-reduced-motion: reduce)')) return;
    var c = navigator.connection;
    if (c && c.saveData) return;
    heroTried = true;
    var before = d.activeElement, r = start(hero, 'auto');
    if (!r) return;
    pageInput = false;
    var until = Date.now() + 5000, done = false;
    var off = function () { done = true; window.removeEventListener('blur', heroBlur); };
    var heroBlur = function () {
      setTimeout(function () {
        if (done) return;
        if (Date.now() > until || pageInput || running !== r) return off();
        if (d.activeElement !== r.frame) return;
        off();
        if (before && before !== d.body && d.contains(before) && before.focus) before.focus();
        else r.frame.blur();
      }, 0);
    };
    window.addEventListener('blur', heroBlur);
    setTimeout(off, 5000);
  }

  function panelOf(btn) { return d.getElementById(btn.getAttribute('popovertarget') || ''); }
  function isOpen(p) { return hasPopover ? p.matches(':popover-open') : p.classList.contains('open'); }

  function place() {
    if (!info) return;
    var b = info.btn.getBoundingClientRect(), p = info.panel, w = p.offsetWidth, h = p.offsetHeight, vw = root.clientWidth, vh = window.innerHeight;
    var left = Math.max(8, Math.min(b.right - w, vw - w - 8)), top = b.top - h - 8;
    if (top < 8) top = Math.max(8, Math.min(b.bottom + 8, vh - h - 8));
    p.style.position = 'fixed';
    p.style.margin = '0';
    p.style.inset = 'auto';
    p.style.left = left + 'px';
    p.style.top = top + 'px';
  }

  function show(btn, byHover) {
    var p = panelOf(btn);
    if (!p) return;
    if (info && info.panel !== p) hide(false);
    info = { btn: btn, panel: p, hover: byHover };
    if (hasPopover) { if (!isOpen(p)) p.showPopover(); }
    else p.classList.add('open');
    btn.setAttribute('aria-expanded', 'true');
    place();
  }

  function hide(refocus) {
    var o = info;
    if (!o) return;
    info = null;
    if (hasPopover) { if (isOpen(o.panel)) o.panel.hidePopover(); }
    else o.panel.classList.remove('open');
    o.btn.setAttribute('aria-expanded', 'false');
    if (refocus) o.btn.focus({ preventScroll: !byKey });
  }

  items.forEach(function (item) {
    var btn = part(item, 'button.about'), p = btn && panelOf(btn);
    if (!p) return;
    var tOpen = 0, tClose = 0, over = 0;
    btn.setAttribute('aria-expanded', 'false');
    btn.addEventListener('click', function () { clearTimeout(tOpen); });
    if (hasPopover) {
      p.addEventListener('toggle', function (e) {
        if (e.newState === 'open') {
          if (!info || info.panel !== p) info = { btn: btn, panel: p, hover: false };
          btn.setAttribute('aria-expanded', 'true');
          place();
        } else if (info && info.panel === p) {
          var wasHover = info.hover;
          info = null;
          btn.setAttribute('aria-expanded', 'false');
          setTimeout(function () {
            var a = d.activeElement;
            if (!wasHover && (!a || a === d.body || p.contains(a))) btn.focus({ preventScroll: !byKey });
          }, 0);
        }
      });
    }
    if (!mq('(hover: hover) and (pointer: fine)')) return;
    var enter = function (e) {
      if (e.pointerType && e.pointerType !== 'mouse') return;
      over++;
      clearTimeout(tClose);
      if (e.currentTarget === btn && !(info && info.panel === p)) tOpen = setTimeout(function () { show(btn, true); }, 400);
    };
    var leave = function (e) {
      if (e.pointerType && e.pointerType !== 'mouse') return;
      over = Math.max(0, over - 1);
      clearTimeout(tOpen);
      if (info && info.panel === p && info.hover) tClose = setTimeout(function () { if (!over && info && info.panel === p && info.hover) hide(false); }, 300);
    };
    btn.addEventListener('pointerenter', enter);
    btn.addEventListener('pointerleave', leave);
    p.addEventListener('pointerenter', enter);
    p.addEventListener('pointerleave', leave);
  });

  d.addEventListener('click', function (e) {
    var target = e.target;
    if (!target || !target.closest) return;
    if (info && !hasPopover && !info.panel.contains(target) && !info.btn.contains(target)) hide(!target.closest('a, button, [tabindex]'));
    if (e.defaultPrevented) return;
    var t = target.closest('a.start, a.full, a.open, a.skip, a.more, button.stop, button.exit, button.about');
    var item = t && (t.closest('article.item') || (t.matches('a.skip') ? t : null));
    if (!item) return;
    if (t.matches('button.about')) {
      var p = panelOf(t);
      if (!p) return;
      if (info && info.panel === p && info.hover) { e.preventDefault(); info.hover = false; return; }
      if (!hasPopover) {
        e.preventDefault();
        if (info && info.panel === p) hide(false);
        else show(t, false);
      }
      return;
    }
    if (t.matches('a.open')) {
      if (running && running.item === item) stop(false);
      return;
    }
    if (t.matches('button.stop')) { acted = true; stop(true); return; }
    if (t.matches('a.skip, a.more')) {
      if (!plainClick(e)) return;
      var works = d.getElementById('works');
      if (!works) return;
      e.preventDefault();
      works.focus({ preventScroll: true });
      if (works.scrollIntoView) works.scrollIntoView({ behavior: mq('(prefers-reduced-motion: reduce)') ? 'auto' : 'smooth', block: 'start' });
      return;
    }
    if (t.matches('button.exit')) { leaveWindow(item, true); return; }
    if (!plainClick(e)) return;
    e.preventDefault();
    acted = true;
    if (t.matches('a.full')) { full(item); return; }
    if (running && running.item === item) { running.focus = true; reveal(running); return; }
    start(item, 'click');
  });

  d.addEventListener('keydown', function (e) {
    pageInput = byKey = true;
    if (e.key !== 'Escape') return;
    if (info && !hasPopover) { hide(true); return; }
    if (running && running.item.classList.contains('fw')) leaveWindow(running.item, true);
  }, true);
  d.addEventListener('pointerdown', function () { pageInput = true; byKey = false; }, true);
  window.addEventListener('blur', function () { hide(false); });
  window.addEventListener('scroll', place, { passive: true });
  window.addEventListener('resize', place);

  function textOf(img) { var item = img.closest('article.item'); return item && part(item, '.text'); }
  function swap(img) {
    var tc = textOf(img);
    if (tc) tc.hidden = false;
    if (img.classList.contains('retried')) { if (img.parentNode) img.parentNode.removeChild(img); return; }
    img.classList.add('retried');
    img.hidden = true;
    setTimeout(function () { img.removeAttribute('loading'); img.setAttribute('src', img.getAttribute('src')); }, 5000);
  }
  function poster(e) { var t = e.target; return t && t.tagName === 'IMG' && t.classList.contains('poster') ? t : null; }
  d.addEventListener('error', function (e) { var t = poster(e); if (t) swap(t); }, true);
  d.addEventListener('load', function (e) {
    var t = poster(e), tc = t && t.hidden && textOf(t);
    if (!tc) return;
    t.hidden = false;
    tc.hidden = true;
  }, true);
  Array.prototype.forEach.call(d.querySelectorAll('img.poster'), function (img) {
    if (img.complete && img.currentSrc && !img.naturalWidth) swap(img);
  });

  function markReady() { ready = true; maybeHero(); }
  if (d.readyState === 'complete') ready = true;
  else window.addEventListener('load', markReady);
  setTimeout(markReady, 1500);
  d.addEventListener('visibilitychange', maybeHero);
  if (hero) {
    if (window.IntersectionObserver) {
      new IntersectionObserver(function (entries) {
        var en = entries[entries.length - 1];
        inView = en.isIntersecting && en.intersectionRatio >= 0.499;
        maybeHero();
      }, { threshold: [0, 0.5, 1] }).observe(part(hero, '.media'));
    } else inView = true;
  }
  maybeHero();
})();`;

/** The script as served: the source above without its indentation and blank lines (smaller; the same code). */
export const FEATURED_SCRIPT = SCRIPT_SOURCE.replace(/^ +/gm, '').replace(/\n{2,}/g, '\n');

/** The SHA-256 (base64) of `FEATURED_SCRIPT`: the page's CSP allows exactly this script. */
export const FEATURED_SCRIPT_HASH = createHash('sha256').update(FEATURED_SCRIPT, 'utf8').digest('base64');

// ---------------------------------------------------------------------------------------------------------- the page

const h = escapeHtml;
/** A workspace or profile text, isolated (spec §13.16: `<bdi>`, `dir="auto"`). */
const bdi = (text: string, cls = '') => `<bdi${cls ? ` class="${cls}"` : ''} dir="auto">${h(text)}</bdi>`;
const titleOf = (it: FeaturedItem) => (typeof it.card.title === 'string' && it.card.title !== '' ? it.card.title : it.slug);
const homepageOf = (it: FeaturedItem) => (typeof it.homepage === 'string' ? normalizeHomepage(it.homepage) : null);

/** "by <name> (<login>)" in parts (`artistByline`): the lead, the name and the tail. */
function bylineParts(name: string, login: string): { lead: string; name: string; tail: string } {
  const lead = FEATURED_PAGE_TEXT.by('');
  const line = artistByline(name, login);
  return line === `${lead}${login}` ? { lead, name: login, tail: '' } : { lead, name, tail: line.slice(lead.length + name.length) };
}

function homepageLink(href: string, text: string, cls = ''): string {
  return `<a${cls ? ` class="${cls}"` : ''} href="${h(href)}" rel="noopener nofollow ugc" target="_blank">${text}</a>`;
}

function itemHtml(it: FeaturedItem, ctx: FeaturedPageContext, o: { hero: boolean; more: boolean }): string {
  const n = it.place;
  const title = titleOf(it);
  const artist = it.artist;
  const home = homepageOf(it);
  const [h1, h2] = textCardHues(it.pin.projectId);
  const img = it.card.image && typeof it.picture === 'string' ? it.card.image : null;
  const fit = img && !o.hero ? posterFit(img.width / img.height, CARD_RATIO) : 'cover';
  const loading = o.hero ? ' fetchpriority="high"' : ' loading="lazy" decoding="async" fetchpriority="low"';
  const poster = img ? `<img class="poster${fit === 'contain' ? ' contain' : ''}" src="${h(it.picture!)}" width="${img.width}" height="${img.height}" alt="${h(img.alt ?? title)}"${loading}>` : '';
  const desc = it.card.description;
  const text = `<div class="text"${img ? ' hidden' : ''}>${desc !== undefined && desc !== '' ? bdi(desc, 'tc') : bdi(title, 'tc big')}</div>`;
  const by = bylineParts(artist, it.login);
  const nameHtml = home ? homepageLink(home, h(by.name)) : h(by.name);
  const host = o.hero ? `<span class="host"> · ${h(`${it.login}.${ctx.domain}`)}</span>` : '';
  const more = o.more ? `<a class="more" href="#works" aria-label="${h(FEATURED_PAGE_TEXT.more)}"><span class="more-text">${h(FEATURED_PAGE_TEXT.more)}</span><span aria-hidden="true">↓</span></a>` : '';
  const date = publishedDate(it.site.publishedAt);
  return [
    `<article class="item${o.hero ? ' hero' : ''}" id="w-${n}" data-place="${n}" data-src="${h(it.url)}" data-name="${h(`${title} by ${artist}`)}" aria-labelledby="t-${n}">`,
    `<div class="media" style="--h1:${h1};--h2:${h2}"><a class="start" href="${h(it.url)}" aria-label="${h(FEATURED_PAGE_TEXT.start(title, artist))}">${poster}${text}<span class="pill">${h(FEATURED_PAGE_TEXT.startPill)}</span></a></div>`,
    `<div class="strip"><div class="words"><h2 id="t-${n}">${bdi(title, 'line')}</h2><p class="by"><span class="lead">${h(by.lead)}</span><bdi class="nm" dir="auto">${nameHtml}</bdi>${by.tail ? `<span class="tail">${h(by.tail)}</span>` : ''}${host}</p></div>${more}<div class="controls">` +
      `<button type="button" class="stop" hidden aria-label="${h(FEATURED_PAGE_TEXT.stop(title))}"><i class="ic"></i></button>` +
      `<button type="button" class="about" popovertarget="i-${n}" aria-label="${h(FEATURED_PAGE_TEXT.about(title))}"><i class="ic"></i></button>` +
      `<a class="full" href="${h(it.url)}" target="_blank" rel="noopener" aria-label="${h(FEATURED_PAGE_TEXT.fullscreen(title))}"><i class="ic"></i></a>` +
      `<button type="button" class="exit" hidden aria-label="${h(FEATURED_PAGE_TEXT.exitFullWindow)}"><i class="ic"></i></button></div></div>`,
    `<div class="info" id="i-${n}" popover="auto" aria-labelledby="it-${n}"><h3 id="it-${n}">${bdi(title)}</h3>` +
      `<p class="who">${h(by.lead)}<bdi dir="auto">${nameHtml}</bdi>${h(by.tail)}${home ? ` · ${homepageLink(home, h(homepageLabel(home)), 'home')}` : ''}</p>` +
      `${desc !== undefined && desc !== '' ? bdi(desc, 'desc') : ''}` +
      `${date ? `<p class="date">${h(FEATURED_PAGE_TEXT.published(date))}</p>` : ''}` +
      `<p><a class="open" href="${h(it.url)}" target="_blank" rel="noopener">${h(FEATURED_PAGE_TEXT.open(it.login, ctx.domain, it.slug))}</a></p></div>`,
    '</article>',
  ].join('\n');
}

/** The hero picture's `contain` rules: the viewport's ratio stands for its box's (the hero is the full width). */
function heroRules(it: FeaturedItem | undefined): string {
  const img = it?.card.image;
  if (!it || !img || typeof it.picture !== 'string' || !(img.width > 0 && img.height > 0)) return '';
  const r = img.width / img.height;
  return `  @media (max-aspect-ratio: ${Math.round((r / 1.25) * 1000)}/1000) { .hero .poster { object-fit: contain; } }
  @media (min-aspect-ratio: ${Math.round(r * 1.25 * 1000)}/1000) { .hero .poster { object-fit: contain; } }
`;
}

/** The share tags (spec §13.16 Search engines and link previews), in `shareTags`' order. */
function featuredShareTags(items: readonly FeaturedItem[], ctx: FeaturedPageContext): string {
  const a = base(ctx.apex);
  const title = FEATURED_PAGE_TEXT.title(ctx.domain);
  const description = say(ctx, FEATURED_PAGE_TEXT.description);
  const meta = (attr: 'name' | 'property', key: string, content: string, extra = '') => `<meta ${attr}="${key}" content="${h(content)}"${extra}>`;
  const link = (rel: string, href: string, extra = '') => `<link rel="${rel}" href="${h(href)}"${extra}>`;
  const pic = items.find((it) => it.card.image && typeof it.picture === 'string');
  const img = pic?.card.image;
  const imgUrl = pic ? `${a}${pic.picture}` : null;
  const alt = img ? (img.alt ?? titleOf(pic!)) : '';
  return [
    meta('name', 'description', description),
    meta('name', 'robots', 'index, follow, max-image-preview:large'),
    link('canonical', `${a}/`),
    ...themeTags(lookOf(ctx)),
    link('icon', '/favicon.ico', ' sizes="48x48"'),
    link('icon', '/favicon.svg', ' type="image/svg+xml"'),
    link('apple-touch-icon', '/apple-touch-icon.png'),
    meta('property', 'og:type', 'website'),
    meta('property', 'og:site_name', ctx.domain),
    meta('property', 'og:locale', 'en_US'),
    meta('property', 'og:title', title),
    meta('property', 'og:description', description),
    meta('property', 'og:url', `${a}/`),
    ...(img && imgUrl
      ? [meta('property', 'og:image', imgUrl), meta('property', 'og:image:type', img.mime), meta('property', 'og:image:width', String(img.width)), meta('property', 'og:image:height', String(img.height)), meta('property', 'og:image:alt', alt)]
      : []),
    meta('name', 'twitter:card', imgUrl ? 'summary_large_image' : 'summary'),
    meta('name', 'twitter:title', title),
    meta('name', 'twitter:description', description),
    ...(imgUrl ? [meta('name', 'twitter:image', imgUrl), meta('name', 'twitter:image:alt', alt)] : []),
  ].join('\n');
}

/** The JSON-LD (one line, `scriptSafeJson`): a CollectionPage whose mainEntity is the ItemList of the works. */
function featuredJsonLd(items: readonly FeaturedItem[], ctx: FeaturedPageContext): string {
  const a = base(ctx.apex);
  return scriptSafeJson({
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'CollectionPage',
        '@id': `${a}/#featured`,
        url: `${a}/`,
        name: FEATURED_PAGE_TEXT.title(ctx.domain),
        description: say(ctx, FEATURED_PAGE_TEXT.description),
        inLanguage: 'en',
        mainEntity: {
          '@type': 'ItemList',
          itemListElement: items.map((it, i) => {
            const home = homepageOf(it);
            const desc = it.card.description;
            return {
              '@type': 'ListItem',
              position: i + 1,
              item: {
                '@type': 'CreativeWork',
                name: titleOf(it),
                url: it.url,
                ...(desc !== undefined && desc !== '' ? { description: desc } : {}),
                ...(it.card.image && typeof it.picture === 'string' ? { image: `${a}${it.picture}` } : {}),
                datePublished: it.site.publishedAt,
                author: { '@type': 'Person', name: it.artist, ...(home ? { url: home } : {}) },
              },
            };
          }),
        },
      },
    ],
  });
}

/** The page of `view`'s shown works (see the module header). */
export function featuredPage(view: Pick<FeaturedView, 'items'>, ctx: FeaturedPageContext): Page {
  const items = view.items;
  const p = base(ctx.publicUrl);
  let publicHost = p;
  try {
    publicHost = new URL(p).host;
  } catch {
    // keep the configured text
  }
  const several = items.length > 1;
  const hero = items[0];
  const rest = items.slice(1);
  const two = rest.slice(0, 4);
  const three = rest.slice(4);
  const card = (it: FeaturedItem) => itemHtml(it, ctx, { hero: false, more: false });
  const works = several
    ? `<div id="works" class="works" tabindex="-1">${two.length ? `<div class="g2">\n${two.map(card).join('\n')}\n</div>` : ''}${three.length ? `<div class="g3">\n${three.map(card).join('\n')}\n</div>` : ''}</div>\n`
    : '';
  const lead = FEATURED_PAGE_TEXT.make('');
  // the brand's words first: the domain is not one of them
  const footer = say(ctx, FEATURED_PAGE_TEXT.footer('\n')).replace('\n', () => ctx.domain);
  const look = lookOf(ctx);
  const body = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${h(FEATURED_PAGE_TEXT.title(ctx.domain))}</title>
${featuredShareTags(items, ctx)}
<script type="application/ld+json">${featuredJsonLd(items, ctx)}</script>
<style>${look === null ? FEATURED_STYLE : FEATURED_STYLE.replace(LANDING_TOKENS, () => tokensCss(look))}${heroRules(hero)}</style>
</head>
<body>
${several ? `<a class="skip" href="#works">${h(FEATURED_PAGE_TEXT.skip)}</a>\n` : ''}<header class="bar">${look === null ? MARK_SVG : '<img src="/favicon.svg" width="24" height="24" alt="">'}<h1>${h(FEATURED_PAGE_TEXT.heading)}</h1><p class="tagline">${h(say(ctx, FEATURED_PAGE_TEXT.tagline))}</p><a class="make" href="${h(`${p}/`)}"><span class="make-lead">${h(lead)}</span>${h(publicHost)}</a></header>
<main id="featured" data-starting="${h(FEATURED_PAGE_TEXT.starting)}">
${hero ? `${itemHtml(hero, ctx, { hero: true, more: several })}\n` : ''}${works}<p id="status" class="sr" role="status" aria-live="polite"></p>
</main>
<footer class="foot"><p>${h(footer)} <a href="${h(`${p}/`)}">${h(publicHost)}</a></p></footer>
<script>${FEATURED_SCRIPT}</script>
</body>
</html>
`;
  const origins = items.map((it) => it.origin);
  return {
    status: 200,
    headers: {
      ...featuredPageHeaders(ctx.publicUrl),
      'content-security-policy': featuredPageCsp(origins, FEATURED_SCRIPT_HASH),
      'content-type': 'text/html; charset=utf-8',
      etag: `"${createHash('sha256').update(body, 'utf8').digest('hex').slice(0, 32)}"`,
    },
    body,
    indexable: true,
  };
}

/** `<A>/robots.txt` while the page is shown (spec §13.16): the page and its pictures, not the rest of `/_/`. */
export function featuredRobotsTxt(apex: string): string {
  return `User-agent: *\nAllow: /\nDisallow: /_/\nAllow: /_/featured/\n\nSitemap: ${base(apex)}/sitemap.xml\n`;
}

/** `<A>/sitemap.xml`: one `<url>` for `<A>/` with an `<image:image>` per shown picture (`sitemapXml`'s format). */
export function featuredSitemapXml(apex: string, items: readonly FeaturedItem[]): string {
  const a = base(apex);
  const images = items
    .filter((it) => it.card.image && typeof it.picture === 'string')
    .map((it) => `    <image:image><image:loc>${escapeXml(`${a}${it.picture}`)}</image:loc></image:image>\n`)
    .join('');
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">
  <url>
    <loc>${escapeXml(`${a}/`)}</loc>
${images}  </url>
</urlset>
`;
}
