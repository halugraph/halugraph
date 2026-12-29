/**
 * *(M7, spec §13.14)* halugraph.com's public pages, search engines and link previews: the contract module the gateway
 * (landing page, robots.txt, sitemap.xml, the sign-in page's tags, the og route) and `doctor` (`og-file`, `e2e-public`,
 * `e2e-og`, `e2e-preview`) share. Pure: no I/O and no Node API, so every rule here is tested as a function. No PNG code
 * either: the gateway and doctor size the pictures with `sniffAsset` (src/server/assetSniff.ts).
 *
 * - The texts: `SITE_TITLE` (the landing page's `<title>`, h1, `og:title`, `twitter:title`), `SITE_DESCRIPTION`,
 *   `OG_IMAGE_ALT` and `LANDING_TEXT` per sign-in kind — plain text, which the page HTML-escapes. Password mode never
 *   says "GitHub". `SITE_TITLE` is the only text that is a heading and names halugraph (the e2e tests find the page by
 *   the one heading that contains "halugraph").
 * - The og picture: `/_/og/editor-<16 hex>.png` names its content (the start of its SHA-256), so every new picture
 *   gets a new URL (`ogImagePath`, `OG_PATH_RE`); `OG_SIZES`, `OG_MAX_BYTES`, `OG_WARN_BYTES` (WhatsApp shows no
 *   picture above about 300 KB).
 * - `robotsTxt` (the public host), `PREVIEW_ROBOTS_TXT` (every preview host), `sitemapXml`, `jsonLd` (one line that
 *   cannot end its `<script>` element), `shareTags` (the landing page's and the sign-in page's head tags, in the
 *   spec's order, every attribute escaped). *(featured, spec §13.16)* `scriptSafeJson` and `escapeXml` are exported:
 *   the Featured page's JSON-LD and the apex's sitemap use the same escaping.
 * - *(installers)* `downloadsDataBlock`: the dashboard and admin pages' `#hlg-downloads` data block (a `DownloadsBlock`
 *   of `src/shared/desktop.ts` as one line of JSON, escaped like the JSON-LD; never in the sign-in page, which shows
 *   only the sign-in); the words of the downloads are `DOWNLOADS_TEXT` there.
 * - `robotsVerdict` evaluates a robots.txt the way RFC 9309 says (the groups naming an agent merge, else the `*`
 *   groups apply; the longest match wins and Allow wins a tie; `*` and a final `$`; octets compared percent-encoded),
 *   so doctor checks what a file **means** — Cloudflare's managed robots.txt may put its own groups in front of ours.
 *   It never throws and is linear in the path for each rule (no regular expression is built from the file).
 */
import { escapeHtml } from '../../server/html';
import { SIGNUP_META_NAME } from '../../shared/cloudApi';
import { DOWNLOADS_BLOCK_ID, type DownloadsBlock } from '../../shared/desktop';
import type { BrandLook } from '../../shared/brand';
import { HALUGRAPH } from '../../shared/brands/halugraph';
import { siteBrand, type SiteBrand } from '../siteBrand';
import { colorScheme, themeColors } from './brandLook';

/** *(brands, spec §13.18)* What every page of halugraph shares is its brand's (`src/shared/brands/halugraph.ts`). */
const own = siteBrand({ publicUrl: 'https://halugraph.com' });
export const SITE_NAME = HALUGRAPH.name;
export const SITE_TITLE = own.text('landing.title');
export const SITE_DESCRIPTION = own.text('landing.description');
/** The picture's alt text: the landing page's `<img>`, `og:image:alt` and `twitter:image:alt`. */
export const OG_IMAGE_ALT = own.text('landing.imageAlt');

const LANDING_SHARED = {
  lede: 'halugraph is a node editor for apps. Wire nodes on a canvas and say in plain words what each one does; an AI coding agent — Claude Code, Codex or OpenCode — writes the code, builds the app and shows it in the Preview.',
  /** Muted, next to the sign-in link. */
  signInNote: 'For invited users only.',
  howTitle: 'How it works',
  /** Each `<li>`: `<strong>{term}</strong> {text}`. "how 3" is the owner's shortened text (previews are owner-only). */
  how: [
    { term: 'Patch.', text: 'Drop nodes from the Library — buttons, sliders, sound, canvases, shaders — and wire them together.' },
    { term: 'Describe.', text: 'Say in plain words what each node does, and attach a sketch, a screenshot or a sound where a picture says more.' },
    { term: 'Compile.', text: 'Your agent writes the code and builds the app; the Preview shows it at once.' },
  ],
  workspaceTitle: 'Your own workspace',
  /** The footer's operator and backup notice. */
  notice:
    "Your projects live in an isolated workspace; the host's operator (root) can technically read every workspace's data, including the agents' credentials. halugraph.com keeps no backups — Push or Download .zip is your backup.",
} as const;

/** What "how 3" appends where the site publishes (spec §13.14 Texts, §13.13): the owner-approved clause. */
export const LANDING_PUBLISH_CLAUSE = ', and Publish puts it online for everyone';

/**
 * A "How it works" item's text as the landing page shows it: "how 3" (the Preview's item) gains
 * `LANDING_PUBLISH_CLAUSE` before its full stop where the site has a publish domain (`publish`); every other item and
 * a site without publishing keep the text as it is.
 */
export function landingHowText(text: string, publish: boolean): string {
  const preview = LANDING_SHARED.how[2].text;
  return publish && text === preview ? `${preview.slice(0, -1)}${LANDING_PUBLISH_CLAUSE}.` : text;
}

/**
 * The landing page's texts per sign-in kind (spec §13.14 Texts); the h1 is `SITE_TITLE`. `signIn` is the page's only
 * sign-in link (`/_/auth/login?return=%2F`).
 */
export const LANDING_TEXT = {
  github: {
    ...LANDING_SHARED,
    signIn: 'Sign in with GitHub',
    workspace:
      'Each invited account gets a private workspace in the cloud: your projects, terminals, Claude Code and Codex, and browsers to test with. Push sends a project to your own GitHub repository.',
  },
  password: {
    ...LANDING_SHARED,
    signIn: 'Sign in',
    workspace:
      'Each account gets a private workspace in the cloud: your projects, terminals, Claude Code and Codex, and browsers to test with. Push sends a project to a git repository of yours.',
  },
} as const satisfies Record<'github' | 'password', { lede: string; signIn: string; workspace: string }>;

/** `[width, height]` of `editor.png` (the share tags' picture) and `editor@2x.png` (the landing page's `srcset` only). */
export const OG_SIZES = { x1: [1200, 630], x2: [2400, 1260] } as const;
export const OG_MAX_BYTES = { x1: 4 * 1024 * 1024, x2: 8 * 1024 * 1024 } as const;
/** WhatsApp shows no picture above about 300 KB: the release and doctor warn above this. */
export const OG_WARN_BYTES = 300_000;
/** The `X-Robots-Tag` of every private answer of the public host (and of every plain page). */
export const NOINDEX = 'noindex, nofollow';
/** The plain pages' `--bg`, dark and light: the `theme-color` tags. */
export const THEME_COLORS = { dark: '#1e1e1e', light: '#fafafa' } as const;

/** The og route's path (matched against the path without its query): group 1 is the 16 hex digits. */
export const OG_PATH_RE = /^\/_\/og\/editor-([0-9a-f]{16})\.png$/;

/** `/_/og/editor-<hash16>.png`; throws unless `hash16` is 16 lower-case hex digits (the only names the route serves). */
export function ogImagePath(hash16: string): string {
  if (!/^[0-9a-f]{16}$/.test(hash16)) throw new Error(`ogImagePath: not 16 lower-case hex digits: ${JSON.stringify(hash16)}`);
  return `/_/og/editor-${hash16}.png`;
}

/** `public_url` without a trailing slash (`<P>`); a control character never reaches a line-based format. */
function base(publicUrl: string): string {
  return publicUrl.replace(/[\u0000-\u001f\u007f]/g, '').replace(/\/+$/, '');
}

/** robots.txt of the public host (spec §13.14): the landing page and the picture are public, `/_/` is not. */
export function robotsTxt(o: { publicUrl: string; auth?: 'github' | 'password'; signup?: boolean; brand?: SiteBrand }): string {
  return [
    `# ${(o.brand ?? own).brand.name}: the landing page and its picture are public; everything else needs a sign-in.`,
    'User-agent: *',
    'Allow: /_/og/',
    ...(o.auth === 'password' ? ['Allow: /_/signin'] : []),
    // (spec §13.3 Sign-up with a CD-Key) for the same reason: a bot that obeys robots.txt builds a card for a shared link
    ...(o.auth === 'password' && o.signup ? ['Allow: /_/signup'] : []),
    'Disallow: /_/',
    '',
    `Sitemap: ${base(o.publicUrl)}/sitemap.xml`,
    '',
  ].join('\n');
}

/**
 * robots.txt of every preview host, answered before the preview id is looked up. `Disallow: /` for parsers without
 * wildcards; `Disallow: /*` (2 octets) outranks the `Allow: /` (1 octet) that Cloudflare's managed robots.txt puts in
 * front of the origin's file — `Disallow: /` alone would tie with it, and Allow wins a tie (RFC 9309) — so that setting
 * cannot open the previews, also where they share the public host's zone (ornio).
 */
export const PREVIEW_ROBOTS_TXT = 'User-agent: *\nDisallow: /\nDisallow: /*\n';

// ---------------------------------------------------------------------------------------------------------------------
// RFC 9309

interface Rule {
  allow: boolean;
  /** Normalised (percent-encoded) octets, without a final `$`; `*` is the wildcard. */
  pattern: string;
  anchored: boolean;
  /** The match's length: the normalised pattern's, with its `$`. */
  priority: number;
}

interface Group {
  agents: string[];
  rules: Rule[];
}

interface Parsed {
  groups: Group[];
  sitemaps: string[];
}

const HEX = '0123456789ABCDEF';
const UNRESERVED = /[A-Za-z0-9\-._~]/;

function pctByte(b: number): string {
  return `%${HEX[b >> 4]}${HEX[b & 15]}`;
}

/** UTF-8 of one code point (a lone surrogate counts as U+FFFD). */
function utf8(cp: number): number[] {
  if (cp >= 0xd800 && cp <= 0xdfff) cp = 0xfffd;
  if (cp < 0x80) return [cp];
  if (cp < 0x800) return [0xc0 | (cp >> 6), 0x80 | (cp & 63)];
  if (cp < 0x10000) return [0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63)];
  return [0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63)];
}

/**
 * RFC 9309 §2.2.2 / §2.2.3: the octets compared. Non-ASCII is percent-encoded as UTF-8, an escape's hex is upper-case,
 * an escaped unreserved character is decoded; in a URI path a literal `*` / `$` becomes `%2A` / `%24` (a rule names it
 * so), and in a rule a `$` that does not end it does too. The result is ASCII.
 */
function normalise(s: string, isPattern: boolean): string {
  let out = '';
  for (let i = 0; i < s.length; ) {
    const cp = s.codePointAt(i)!;
    const width = cp > 0xffff ? 2 : 1;
    if (cp === 0x25 /* % */ && /^[0-9A-Fa-f]{2}$/.test(s.slice(i + 1, i + 3))) {
      const b = parseInt(s.slice(i + 1, i + 3), 16);
      const c = String.fromCharCode(b);
      out += b < 0x80 && UNRESERVED.test(c) ? c : pctByte(b);
      i += 3;
      continue;
    }
    if (cp >= 0x80) out += utf8(cp).map(pctByte).join('');
    else if (cp === 0x2a /* * */) out += isPattern ? '*' : '%2A';
    else if (cp === 0x24 /* $ */) out += '%24';
    else out += String.fromCharCode(cp);
    i += width;
  }
  return out;
}

function parseRule(allow: boolean, value: string): Rule {
  const anchored = value.endsWith('$');
  const pattern = normalise(anchored ? value.slice(0, -1) : value, true);
  return { allow, pattern, anchored, priority: pattern.length + (anchored ? 1 : 0) };
}

function parseRobots(text: string): Parsed {
  const groups: Group[] = [];
  const sitemaps: string[] = [];
  let current: Group | null = null;
  let inRules = false;
  for (const raw of text.replace(/^\uFEFF/, '').split(/\r\n|\r|\n/)) {
    const hash = raw.indexOf('#');
    const line = hash >= 0 ? raw.slice(0, hash) : raw;
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (key === 'user-agent') {
      if (current === null || inRules) {
        current = { agents: [], rules: [] };
        groups.push(current);
        inRules = false;
      }
      current.agents.push(value);
    } else if (key === 'allow' || key === 'disallow') {
      if (current === null) continue; // a rule outside any group
      inRules = true; // even an empty rule ends the run of user-agent lines
      if (value !== '') current.rules.push(parseRule(key === 'allow', value));
    } else if (key === 'sitemap') {
      if (value !== '') sitemaps.push(value);
    }
    // any other record (Crawl-delay, Content-Signal …) neither starts nor ends a group
  }
  return { groups, sitemaps };
}

/** The product token a user-agent value names, lower-case: `*` (every agent), or its leading `[A-Za-z_-]` run. */
function agentToken(value: string): string {
  const v = value.trim();
  if (/^\*(\s|$)/.test(v)) return '*';
  return /^[A-Za-z_-]*/.exec(v)![0].toLowerCase();
}

/** Whether `pattern` (normalised; `*` = any run) matches the start of `path` (normalised), or all of it when anchored. */
function ruleMatches(path: string, r: Rule): boolean {
  // the positions in `path` reachable after the pattern so far, ascending, without duplicates
  let pos: number[] = [0];
  for (let k = 0; k < r.pattern.length; k++) {
    const ch = r.pattern.charCodeAt(k);
    if (ch === 0x2a /* * */) {
      const from = pos[0];
      pos = [];
      for (let p = from; p <= path.length; p++) pos.push(p);
      continue;
    }
    const next: number[] = [];
    for (const p of pos) if (p < path.length && path.charCodeAt(p) === ch) next.push(p + 1);
    if (next.length === 0) return false;
    pos = next;
  }
  return r.anchored ? pos[pos.length - 1] === path.length : true;
}

/** The path and query an RFC 9309 rule is matched against: of an absolute URL, or as given; never empty. */
function uriPath(pathOrUrl: string): string {
  let p = pathOrUrl;
  const hash = p.indexOf('#');
  if (hash >= 0) p = p.slice(0, hash);
  const abs = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?]*/.exec(p);
  if (abs) p = p.slice(abs[0].length);
  if (!p.startsWith('/')) p = `/${p}`;
  return p;
}

/**
 * Whether robots.txt `text` lets the crawler `agent` (its product token, e.g. `Twitterbot`; `*` = one with no group of
 * its own) fetch `path` (a path with its query, or an absolute URL), by RFC 9309: the groups naming the agent
 * (case-insensitive) merge, else the `*` groups do, else nothing applies; the longest matching rule wins and Allow
 * wins a tie; no match → allowed; `/robots.txt` is always allowed. Never throws.
 */
export function robotsVerdict(text: string, agent: string, path: string): 'allow' | 'disallow' {
  const target = normalise(uriPath(path), false);
  if (target === '/robots.txt') return 'allow';
  const { groups } = parseRobots(text);
  const token = agentToken(agent);
  const named = token === '*' || token === '' ? [] : groups.filter((g) => g.agents.some((a) => agentToken(a) === token));
  const chosen = named.length > 0 ? named : groups.filter((g) => g.agents.some((a) => agentToken(a) === '*'));
  let allow = -1;
  let disallow = -1;
  for (const g of chosen) {
    for (const r of g.rules) {
      if ((r.allow ? r.priority <= allow : r.priority <= disallow) || !ruleMatches(target, r)) continue;
      if (r.allow) allow = r.priority;
      else disallow = r.priority;
    }
  }
  return disallow > allow ? 'disallow' : 'allow';
}

/** Every `Sitemap:` record's URL, in file order. */
export function robotsSitemaps(text: string): string[] {
  return parseRobots(text).sitemaps;
}

// ---------------------------------------------------------------------------------------------------------------------
// sitemap.xml, JSON-LD, the share tags

/** Text for XML content: the five entities, and no character XML 1.0 forbids. *(featured)* Also the apex's sitemap. */
export function escapeXml(s: string): string {
  return s
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '')
    .replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]!);
}

/** sitemap.xml of the public host: the landing page, with its picture when one is installed (`ogImageUrl`, absolute). */
export function sitemapXml(o: { publicUrl: string; ogImageUrl: string | null }): string {
  const image = o.ogImageUrl === null ? '' : `    <image:image><image:loc>${escapeXml(o.ogImageUrl)}</image:loc></image:image>\n`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">
  <url>
    <loc>${escapeXml(`${base(o.publicUrl)}/`)}</loc>
${image}  </url>
</urlset>
`;
}

/**
 * The landing page's JSON-LD (the body of its `<script type="application/ld+json">`): one line, with `<`, `>`, `&`,
 * U+2028 and U+2029 written as `\u` escapes, so it can neither end the element nor open a comment. `image` and
 * `screenshot` only with a picture (`ogImageUrl`, absolute).
 */
export function jsonLd(o: { publicUrl: string; version: string; ogImageUrl: string | null; brand?: SiteBrand }): string {
  const p = base(o.publicUrl);
  const b = o.brand ?? own;
  const data = {
    '@context': 'https://schema.org',
    '@graph': [
      { '@type': 'WebSite', '@id': `${p}/#website`, name: b.brand.name, url: `${p}/`, inLanguage: 'en' },
      {
        '@type': 'WebApplication',
        '@id': `${p}/#app`,
        name: b.brand.name,
        url: `${p}/`,
        description: b.text('landing.description'),
        applicationCategory: 'DeveloperApplication',
        operatingSystem: 'Any',
        browserRequirements: 'Requires JavaScript',
        softwareVersion: o.version,
        ...(o.ogImageUrl === null ? {} : { image: o.ogImageUrl, screenshot: o.ogImageUrl }),
      },
    ],
  };
  return scriptSafeJson(data);
}

/**
 * `JSON.stringify` with `<`, `>`, `&`, U+2028 and U+2029 as `\u` escapes: it can neither end its element nor open a
 * comment. *(featured)* Also the Featured page's JSON-LD (`featuredPage.ts`).
 */
export function scriptSafeJson(value: unknown): string {
  return JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/**
 * *(installers, spec §13.14 The sign-in page)* The dashboard and admin pages' data block, right after their
 * `<meta charset>`: `<script type="application/json" id="hlg-downloads">{…}</script>` — the spec's keys in its order,
 * escaped like the JSON-LD. A browser never runs it; the dashboard reads it with `parseDownloadsBlock`
 * (`readDownloadsBlock`: the Workspace card's link to `/_/download`). The sign-in page has none.
 */
export function downloadsDataBlock(block: DownloadsBlock): string {
  const ordered = { windows: { href: block.windows.href, size: block.windows.size }, installSh: block.installSh, all: block.all, macosPreview: block.macosPreview };
  return `<script type="application/json" id="${DOWNLOADS_BLOCK_ID}">${scriptSafeJson(ordered)}</script>`;
}

/**
 * *(spec §13.3 Sign-up with a CD-Key)* What the sign-in and sign-up pages know of the sign-up: whether it is open, and the storage a
 * new account gets. Follows their share tags; without `signup:` in cloud.yaml there is none.
 */
export function signupMeta(o: { open: boolean; quotaGb: number }): string {
  return `<meta name="${SIGNUP_META_NAME}" content="${o.open ? 'open' : 'closed'}" data-storage-gb="${o.quotaGb}">`;
}

/** The `color-scheme` and `theme-color` tags: halugraph's two colours, or *(brands)* those of the brand's modes. */
export function themeTags(look: BrandLook | null): string[] {
  const themes = look === null ? (['dark', 'light'] as const).map((mode) => ({ mode, color: THEME_COLORS[mode] })) : themeColors(look);
  const scheme = look === null ? 'dark light' : colorScheme(look);
  return [
    `<meta name="color-scheme" content="${scheme}">`,
    ...themes.map((x) => `<meta name="theme-color" content="${x.color}"${themes.length === 1 ? '' : ` media="(prefers-color-scheme: ${x.mode})"`}>`),
  ];
}

/**
 * The head tags of a public page (spec §13.14 The share tags), one per line, in the spec's order; they follow the
 * `<title>` (landing page) or the template's `<meta charset>` (sign-in page). `ogImageUrl` is the absolute URL of the
 * 1200 × 630 picture, or null: then no `og:image*` / `twitter:image*` and `twitter:card` = `summary`.
 * - `landing`: indexable, canonical, colour scheme, theme colours, the three icon links, Open Graph, Twitter.
 * - `signin`: `noindex`, no canonical, no icons but the touch icon, its own title and `og:url` (`<P>/_/signin`).
 * - `signup` *(sign-up)*: the same with its own title and `<P>/_/signup`.
 * Neither has the JSON-LD (`jsonLd`, which needs the release name) or anything scripted. Every attribute is escaped.
 */
export function shareTags(o: { publicUrl: string; ogImageUrl: string | null; page: 'landing' | 'signin' | 'signup'; brand?: SiteBrand }): string {
  const p = base(o.publicUrl);
  const landing = o.page === 'landing';
  const b = o.brand ?? own;
  const title = b.text(landing ? 'landing.title' : o.page === 'signup' ? 'signUp.h1' : 'signIn.h1');
  const description = b.text('landing.description');
  const alt = b.text('landing.imageAlt');
  const [scheme, ...themes] = themeTags(b.brand.look);
  const url = landing ? `${p}/` : `${p}/_/${o.page}`;
  const meta = (attr: 'name' | 'property', key: string, content: string, extra = '') =>
    `<meta ${attr}="${key}" content="${escapeHtml(content)}"${extra}>`;
  const link = (rel: string, href: string, extra = '') => `<link rel="${rel}" href="${escapeHtml(href)}"${extra}>`;
  const img = o.ogImageUrl;
  return [
    meta('name', 'description', description),
    meta('name', 'robots', landing ? 'index, follow, max-image-preview:large' : 'noindex'),
    ...(landing ? [link('canonical', url), scheme] : []),
    ...themes,
    ...(landing ? [link('icon', '/favicon.ico', ' sizes="48x48"'), link('icon', '/favicon.svg', ' type="image/svg+xml"')] : []),
    link('apple-touch-icon', '/apple-touch-icon.png'),
    meta('property', 'og:type', 'website'),
    meta('property', 'og:site_name', b.brand.name),
    meta('property', 'og:locale', 'en_US'),
    meta('property', 'og:title', title),
    meta('property', 'og:description', description),
    meta('property', 'og:url', url),
    ...(img === null
      ? []
      : [
          meta('property', 'og:image', img),
          meta('property', 'og:image:type', 'image/png'),
          meta('property', 'og:image:width', String(OG_SIZES.x1[0])),
          meta('property', 'og:image:height', String(OG_SIZES.x1[1])),
          meta('property', 'og:image:alt', alt),
        ]),
    meta('name', 'twitter:card', img === null ? 'summary' : 'summary_large_image'),
    meta('name', 'twitter:title', title),
    meta('name', 'twitter:description', description),
    ...(img === null ? [] : [meta('name', 'twitter:image', img), meta('name', 'twitter:image:alt', alt)]),
  ].join('\n');
}
