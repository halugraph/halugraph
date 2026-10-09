/**
 * *(featured, spec §13.16)* The Featured page without a gateway: fixture views for the unit tests
 * (`src/cloud/gateway/featuredPage*.test.ts`, `featuredHost.test.ts`), and an in-process static server for the browser
 * tests (`e2e/featured-page.spec.ts`) and the screenshots (`scripts/screenshots-featured.mjs`).
 *
 * * **Fixtures** (pure): `FIXTURE_WORKS`, a fixed catalogue of 60 works (titles in several scripts, long ones, text
 *   cards with and without a description, a portrait picture, artists with and without a homepage); `fixtureItem` /
 *   `fixtureView` turn works into the contract's `FeaturedItem` / `FeaturedView` for a site (`FixtureSite`: the public
 *   URL, the publish domain and its port). Nothing random: every value comes from the work's index.
 * * **The demo server** (`startFeaturedDemo`, `node:http` on 127.0.0.1, an ephemeral port; Chromium resolves
 *   `*.localhost` to loopback):
 *   * `http://hlgpub.localhost:<port>/?…` — `featuredPage()` with its real headers (the CSP with its script hash and
 *     `frame-src`, Trusted Types) for the view the query names (`DemoQuery`, `demoPath`); the real page ignores the
 *     query, the demo reads it to pick a fixture;
 *   * `/_/featured/<32 hex>.png` — generated pictures under `featuredImageHeaders`; a work marked `broken` answers the
 *     site 404 page instead (a picture that stopped being shown); one marked `refused` answers the site hosts' 429
 *     (`Retry-After: 5`, as when a client's answer slots are full) the first time after each page load;
 *   * `http://<login>.hlgpub.localhost:<port>/<slug>/` — demo works by `DemoWorkKind`: `plain` (an animation and a
 *     button), `swallow` (cancels every wheel and touch move), `focus` (focuses its button on load), `navigate`
 *     (moves its own frame to `http://elsewhere.hlgpub.localhost:<port>/` — not on the page, so `frame-src` blocks it;
 *     never a host off this machine), `hold` (its `load` waits for a picture the test releases: `release(id)`),
 *     `gone` (the user host's 404 page, framed by the apex as on a real site host). Every load of a work counts
 *     (`runs(login, slug)`), so a test can prove a frame was not reloaded.
 */
import { createHash } from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { deflateSync } from 'node:zlib';
import type { FeaturedItem, FeaturedPicture, FeaturedView, SiteCard } from '../src/cloud/contracts';
import { featuredImageHeaders, siteFileHeaders } from '../src/cloud/gateway/csp';
import { featuredApexOrigin, featuredPage, featuredRobotsTxt, featuredSitemapXml } from '../src/cloud/gateway/featuredPage';
import { SITE_PAGE_TEXT, sendPage, siteErrorPage, siteNotFoundPage } from '../src/cloud/gateway/pages';
import { FEATURED_ICON_ANSWERS } from '../src/cloud/gateway/publicFiles';

/** The demo's publish domain: `hlgpub.localhost`, as the cloud e2e (`e2e/cloud.ts` `PUBLISH_DOMAIN`). */
export const DEMO_DOMAIN = 'hlgpub.localhost';
/** The demo's public URL (only linked, never served). */
export const DEMO_PUBLIC_URL = 'http://hlg.localhost';

export type DemoWorkKind = 'plain' | 'swallow' | 'focus' | 'navigate' | 'hold' | 'gone';

/** One work of the catalogue. */
export interface FixtureWork {
  login: string;
  slug: string;
  /** 12 hex. */
  projectId: string;
  title?: string;
  description?: string;
  alt?: string;
  /** The shown name (`artistOf`); the login when absent. */
  artist?: string;
  homepage?: string;
  /** null: a text card. */
  picture: { width: number; height: number } | null;
  publishedAt: string;
  kind?: DemoWorkKind;
  /** The demo answers its picture with the 404 page (a page open since an unpin). */
  broken?: boolean;
  /** The demo answers its picture with a 429 once per page load (the answer slots full for a moment). */
  refused?: boolean;
}

/** Where the fixtures live: `public_url`, the publish domain and the port of its hosts (null: none). */
export interface FixtureSite {
  publicUrl: string;
  domain: string;
  port: number | null;
}

/** A production-like site (`https://halugraph.cc`, no port): the unit tests'. */
export const FIXTURE_SITE: FixtureSite = { publicUrl: 'https://halugraph.com', domain: 'halugraph.cc', port: null };

const TITLES: readonly (string | undefined)[] = [
  'Neon Synth',
  'Tidepool',
  'Paper Birds',
  'Glass Harmonica',
  'Night Bus Through the Sleeping City, With Every Window Lit and the Rain Still Falling Softly',
  'Ночной город',
  'موسيقى الصحراء',
  'Moss Garden',
  undefined,
  'Orbit Toy',
  '東京の雨',
  'Pixel Loom',
  'Wind Chimes 🌬️',
  'Echo Valley',
  'Café Ölüdeniz',
  'Rain on Tin',
];
const DESCRIPTIONS: readonly (string | undefined)[] = [
  'Play chords with your keyboard and watch them glow; every note leaves a trail of light that fades with the sound.',
  undefined,
  'Fold, throw and watch a flock of paper birds find their way home across a windy evening sky.',
  'A harmonica of glass bowls: drag across them to play. Supercalifragilisticexpialidociousglassbowlsthatneverstopringing.',
  'Ride the last bus across town while the city sleeps — listen to the engine, the rain and the conversations of other passengers on the way home.',
  'Прогулка по ночному городу: огни, дождь и шум машин.',
  'رحلة موسيقية عبر الصحراء عند غروب الشمس.',
];
const ARTISTS: readonly { login: string; artist?: string; homepage?: string }[] = [
  { login: 'bob', artist: 'Bob Rivera', homepage: 'https://bob-rivera.example.net/works' },
  { login: 'carol' },
  { login: 'dave', artist: 'Dave Ó Briain', homepage: 'https://dave.example.org/' },
  { login: 'erin', artist: 'إيرين' },
  { login: 'frank', artist: 'Frank Underwood-Montgomery the Third of Very Long Names', homepage: 'https://a-very-long-subdomain-name.studio.example.com/portfolio/2026/interactive' },
  { login: 'grace', artist: 'Grace' },
  { login: 'heidi', artist: 'Heidi Kraus' },
];

const pad = (n: number, w: number) => String(n).padStart(w, '0');
const slugOf = (title: string | undefined, i: number) =>
  `${(title ?? 'untitled')
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24)
    .replace(/-+$/, '') || 'work'}-${i}`;

/** The catalogue: 60 works, every 5th a text card (one without a description), work 4 a portrait picture. */
export const FIXTURE_WORKS: readonly FixtureWork[] = Array.from({ length: 60 }, (_, i): FixtureWork => {
  const a = ARTISTS[i % ARTISTS.length];
  const title = TITLES[i % TITLES.length];
  const description = DESCRIPTIONS[i % DESCRIPTIONS.length];
  const textCard = i % 5 === 2;
  const w: FixtureWork = {
    login: a.login,
    slug: slugOf(title, i + 1),
    // the first 4 hex give the text card's first hue: spread them over the circle
    projectId: `${(((i * 2654435761) >>> 0) % 65536).toString(16).padStart(4, '0')}${pad(i, 8)}`,
    picture: textCard ? null : i % 16 === 3 ? { width: 600, height: 900 } : { width: 1200, height: 630 },
    publishedAt: `2026-${pad(1 + (i % 9), 2)}-${pad(1 + ((i * 7) % 28), 2)}T12:00:00.000Z`,
  };
  if (title !== undefined) w.title = title;
  if (description !== undefined && !(textCard && i % 10 === 7)) w.description = description;
  if (!textCard && i % 3 === 0) w.alt = `A still of ${title ?? 'the work'}`;
  if (a.artist) w.artist = a.artist;
  if (a.homepage) w.homepage = a.homepage;
  return w;
});

/** The 32 hex naming a work's picture: content-addressed in production, here from the work's key. */
export function fixturePictureHash(w: Pick<FixtureWork, 'login' | 'slug'>): string {
  return createHash('sha256').update(`${w.login}/${w.slug}`).digest('hex').slice(0, 32);
}

function originOf(s: FixtureSite, login: string): string {
  const scheme = /^https:/i.test(s.publicUrl) ? 'https:' : 'http:';
  return `${scheme}//${login}.${s.domain}${s.port ? `:${s.port}` : ''}`;
}

/** A work as the featured view hands it to the page (`place` 1 = the hero). */
export function fixtureItem(w: FixtureWork, place: number, s: FixtureSite = FIXTURE_SITE): FeaturedItem {
  const origin = originOf(s, w.login);
  const hash = fixturePictureHash(w);
  const card: SiteCard = {};
  if (w.title !== undefined) card.title = w.title;
  if (w.description !== undefined) card.description = w.description;
  if (w.picture) {
    card.image = { path: 'og-image.png', index: 0, etag: `"${hash}"`, mime: 'image/png', width: w.picture.width, height: w.picture.height, size: 4096 };
    if (w.alt !== undefined) card.image.alt = w.alt;
  }
  const item: FeaturedItem = {
    place,
    position: place,
    pin: { userId: 1000 + place, projectId: w.projectId, version: `${w.projectId}${'0'.repeat(12)}`, compile: '20261001-120000', pinnedAt: '2026-10-01T12:00:00.000Z', pinnedBy: 'alice' },
    login: w.login,
    slug: w.slug,
    url: `${origin}/${w.slug}/`,
    origin,
    artist: w.artist ?? w.login,
    site: { userId: 1000 + place, projectId: w.projectId, slug: w.slug, version: `${w.projectId}${'0'.repeat(12)}`, compile: '20261001-120000', publishedAt: w.publishedAt, bytes: 123_456, files: 4, skipped: 0, sha256: '0'.repeat(64) },
    card,
  };
  if (w.homepage !== undefined) item.homepage = w.homepage;
  if (w.picture) item.picture = `/_/featured/${hash}.png`;
  return item;
}

/** A view showing `works` in order (`key` from their keys unless given). */
export function fixtureView(works: readonly FixtureWork[], s: FixtureSite = FIXTURE_SITE, o: { key?: string; state?: FeaturedView['state'] } = {}): FeaturedView {
  const items = works.map((w, i) => fixtureItem(w, i + 1, s));
  const pictures = new Map<string, FeaturedPicture>();
  for (const it of items) {
    const img = it.card.image;
    if (img && it.picture) pictures.set(it.picture.slice('/_/featured/'.length), { version: it.site.version, index: img.index, size: img.size, etag: img.etag, mime: img.mime });
  }
  return {
    state: o.state ?? 'ok',
    key: o.key ?? createHash('sha256').update(works.map((w) => `${w.login}/${w.slug}`).join('\n')).digest('hex').slice(0, 16),
    items,
    hidden: [],
    pins: items.length,
    picture: (name) => pictures.get(name) ?? null,
  };
}

// ---------------------------------------------------------------------------------------------------------- pictures

/** HSL (h in degrees, s / l 0…1) → [r, g, b] 0…255. */
function hsl(h: number, s: number, l: number): [number, number, number] {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const hp = (((h % 360) + 360) % 360) / 60;
  const x = c * (1 - Math.abs((hp % 2) - 1));
  const [r, g, b] = hp < 1 ? [c, x, 0] : hp < 2 ? [x, c, 0] : hp < 3 ? [0, c, x] : hp < 4 ? [0, x, c] : hp < 5 ? [x, 0, c] : [c, 0, x];
  const m = l - c / 2;
  return [Math.round((r + m) * 255), Math.round((g + m) * 255), Math.round((b + m) * 255)];
}

function crc32(buf: Buffer): number {
  let c = ~0;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

/** A poster for screenshots: a diagonal two-hue gradient with three soft discs, from `seed`. */
export function demoPng(width: number, height: number, seed: number): Buffer {
  const h1 = (seed * 47) % 360;
  const h2 = (h1 + 70 + (seed % 5) * 20) % 360;
  const a = hsl(h1, 0.6, 0.42);
  const b = hsl(h2, 0.65, 0.3);
  const discs = [0, 1, 2].map((k) => ({ x: ((seed * 13 + k * 37) % 100) / 100, y: ((seed * 29 + k * 53) % 100) / 100, r: 0.12 + ((seed + k) % 4) * 0.05, c: hsl(h1 + 150 + k * 40, 0.7, 0.6) }));
  const stride = width * 3 + 1;
  const raw = Buffer.alloc(stride * height);
  const min = Math.min(width, height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const t = (x / width + y / height) / 2;
      let r = a[0] + (b[0] - a[0]) * t;
      let g = a[1] + (b[1] - a[1]) * t;
      let bl = a[2] + (b[2] - a[2]) * t;
      for (const d of discs) {
        const dx = x - d.x * width;
        const dy = y - d.y * height;
        const dist = Math.sqrt(dx * dx + dy * dy) / (d.r * min);
        if (dist < 1) {
          const k = 0.55 * (1 - dist * dist);
          r += (d.c[0] - r) * k;
          g += (d.c[1] - g) * k;
          bl += (d.c[2] - bl) * k;
        }
      }
      const o = y * stride + 1 + x * 3;
      raw[o] = r;
      raw[o + 1] = g;
      raw[o + 2] = bl;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

// ---------------------------------------------------------------------------------------------------------- the server

/** What the demo's page shows: picked by the query of `/`. */
export interface DemoQuery {
  /** How many works (1…60), from the catalogue's start; default 5. */
  n?: number;
  /** The hero's kind; default `plain`. */
  hero?: DemoWorkKind;
  /** Kinds of other places (1-based). */
  kinds?: Record<number, DemoWorkKind>;
  /** Every work a text card (`text`), or every work with a picture (`pictures`); default as catalogued. */
  cards?: 'text' | 'pictures';
  /** Places whose picture the demo answers with 404. */
  broken?: number[];
  /** Places whose picture the demo answers with 429 once per page load. */
  refused?: number[];
  /** The id a `hold` work's picture waits for. */
  hold?: string;
  /** Catalogue indexes to show instead of the first `n`. */
  pick?: number[];
}

/** The page's path for `q` (`/?n=…`). */
export function demoPath(q: DemoQuery = {}): string {
  const p = new URLSearchParams();
  if (q.n !== undefined) p.set('n', String(q.n));
  if (q.hero) p.set('hero', q.hero);
  for (const [place, kind] of Object.entries(q.kinds ?? {})) p.set(`k${place}`, kind);
  if (q.cards) p.set('cards', q.cards);
  if (q.broken?.length) p.set('broken', q.broken.join(','));
  if (q.refused?.length) p.set('refused', q.refused.join(','));
  if (q.hold) p.set('hold', q.hold);
  if (q.pick?.length) p.set('pick', q.pick.join(','));
  const s = p.toString();
  return s ? `/?${s}` : '/';
}

const KINDS: readonly DemoWorkKind[] = ['plain', 'swallow', 'focus', 'navigate', 'hold', 'gone'];

/** The works of a query, kinds and flags applied. */
export function demoWorks(q: DemoQuery): FixtureWork[] {
  const n = Math.max(1, Math.min(60, q.n ?? 5));
  const base = q.pick?.length ? q.pick.map((i) => FIXTURE_WORKS[i % FIXTURE_WORKS.length]) : FIXTURE_WORKS.slice(0, n);
  return base.map((w0, i) => {
    const place = i + 1;
    const w: FixtureWork = { ...w0, kind: place === 1 ? (q.hero ?? 'plain') : (q.kinds?.[place] ?? 'plain') };
    if (q.cards === 'text') w.picture = null;
    if (q.cards === 'pictures' && !w.picture) w.picture = { width: 1200, height: 630 };
    if (q.broken?.includes(place)) w.broken = true;
    if (q.refused?.includes(place)) w.refused = true;
    return w;
  });
}

function queryOf(search: URLSearchParams): DemoQuery {
  const q: DemoQuery = {};
  const num = (k: string) => (search.has(k) ? Number(search.get(k)) : undefined);
  const list = (k: string) => (search.get(k) ?? '').split(',').filter(Boolean).map(Number);
  q.n = num('n');
  const hero = search.get('hero');
  if (hero && (KINDS as string[]).includes(hero)) q.hero = hero as DemoWorkKind;
  const kinds: Record<number, DemoWorkKind> = {};
  for (const [k, v] of search) if (/^k\d+$/.test(k) && (KINDS as string[]).includes(v)) kinds[Number(k.slice(1))] = v as DemoWorkKind;
  q.kinds = kinds;
  const cards = search.get('cards');
  if (cards === 'text' || cards === 'pictures') q.cards = cards;
  q.broken = list('broken');
  q.refused = list('refused');
  q.hold = search.get('hold') ?? undefined;
  q.pick = list('pick');
  return q;
}

export interface FeaturedDemo {
  port: number;
  /** `http://hlgpub.localhost:<port>` */
  apex: string;
  site: FixtureSite;
  /** `<apex><demoPath(q)>`. */
  url(q?: DemoQuery): string;
  /** Let a `hold` work's held picture (and so its frame's `load`) finish. */
  release(id: string): void;
  /** How often a work's page was loaded. */
  runs(login: string, slug: string): number;
  close(): Promise<void>;
}

/** A demo work's page (see the module header). */
function workHtml(w: FixtureWork, apex: string, holdId: string): string {
  const kind = w.kind ?? 'plain';
  const title = (w.title ?? w.slug).replace(/[<>&"]/g, '');
  const elsewhere = apex.replace('//', '//elsewhere.');
  const script = {
    plain: '',
    swallow: "addEventListener('wheel',e=>e.preventDefault(),{passive:false});addEventListener('touchmove',e=>e.preventDefault(),{passive:false});addEventListener('touchstart',e=>e.preventDefault(),{passive:false});",
    focus: "addEventListener('load',()=>document.querySelector('button').focus());",
    navigate: `addEventListener('load',()=>setTimeout(()=>{location.href=${JSON.stringify(`${elsewhere}/`)}},300));`,
    hold: '',
    gone: '',
  }[kind];
  const hold = kind === 'hold' ? `<img src="hold.png?id=${encodeURIComponent(holdId)}" width="1" height="1" alt="">` : '';
  const hue = parseInt(w.projectId.slice(0, 4), 16) % 360;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title><style>
html,body{margin:0;height:100%;overflow:hidden;font:600 20px/1.3 system-ui,sans-serif;color:#fff;background:hsl(${hue} 50% 18%)}
main{height:100%;display:grid;place-items:center;text-align:center}
.dot{position:fixed;left:0;top:40%;width:3rem;height:3rem;border-radius:50%;background:hsl(${(hue + 160) % 360} 80% 60%);animation:go 4s linear infinite alternate}
@keyframes go{to{transform:translateX(calc(100vw - 3rem))}}
button{font:inherit;padding:.4rem 1rem;border-radius:6px;border:0}
</style></head><body><div class="dot"></div><main><div><p data-kind="${kind}">${title}</p><button type="button">Play</button></div></main>${hold}<script>${script}</script></body></html>`;
}

/**
 * Start the demo server (see the module header). Every page is fresh per request: tests in parallel workers each start
 * their own.
 */
export async function startFeaturedDemo(): Promise<FeaturedDemo> {
  const runs = new Map<string, number>();
  const held = new Map<string, ServerResponse[]>();
  const released = new Set<string>();
  const pngs = new Map<string, Buffer>();
  let site: FixtureSite = { publicUrl: DEMO_PUBLIC_URL, domain: DEMO_DOMAIN, port: 0 };
  let apex = '';
  /** Works seen on a page, by `<login>/<slug>` (with the hold id of that page), and pictures by name. */
  const works = new Map<string, { work: FixtureWork; holdId: string }>();
  const pictures = new Map<string, { work: FixtureWork; seed: number }>();
  /** Pictures to refuse once more (a `refused` work's, set again by each page load). */
  const refuse = new Set<string>();

  const server = http.createServer((req: IncomingMessage, res: ServerResponse) => {
    const host = (req.headers.host ?? '').toLowerCase();
    const url = new URL(req.url ?? '/', `http://${host || 'x'}`);
    const ctx = { publicUrl: site.publicUrl, apex };
    const notFound = () => sendPage(res, siteNotFoundPage(ctx), req.method === 'HEAD');
    if (host === `${DEMO_DOMAIN}:${site.port}`) {
      if (url.pathname === '/') {
        const q = queryOf(url.searchParams);
        const list = demoWorks(q);
        for (const w of list) {
          works.set(`${w.login}/${w.slug}`, { work: w, holdId: q.hold ?? '' });
          pictures.set(`${fixturePictureHash(w)}.png`, { work: w, seed: FIXTURE_WORKS.findIndex((x) => x.slug === w.slug) + 1 });
          if (w.refused) refuse.add(`${fixturePictureHash(w)}.png`);
        }
        const page = featuredPage(fixtureView(list, site), { publicUrl: site.publicUrl, domain: site.domain, apex });
        return sendPage(res, page, req.method === 'HEAD');
      }
      if (url.pathname === '/robots.txt') {
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
        return res.end(featuredRobotsTxt(apex));
      }
      if (url.pathname === '/sitemap.xml') {
        res.writeHead(200, { 'content-type': 'application/xml; charset=utf-8' });
        return res.end(featuredSitemapXml(apex, fixtureView(demoWorks({}), site).items));
      }
      const icon = FEATURED_ICON_ANSWERS.get(url.pathname);
      if (icon) {
        res.writeHead(200, { ...icon.headers, 'content-length': String(icon.body.length) });
        return res.end(icon.body);
      }
      const m = /^\/_\/featured\/([0-9a-f]{32}\.png)$/.exec(url.pathname);
      const pic = m ? pictures.get(m[1]) : undefined;
      if (!pic || pic.work.broken || !pic.work.picture) return notFound();
      const key = m![1];
      if (refuse.delete(key)) return sendPage(res, siteErrorPage(ctx, 429, SITE_PAGE_TEXT.tooManyTitle, SITE_PAGE_TEXT.streaming, { 'retry-after': '5' }), req.method === 'HEAD');
      let png = pngs.get(key);
      if (!png) {
        png = demoPng(pic.work.picture.width, pic.work.picture.height, pic.seed);
        pngs.set(key, png);
      }
      res.writeHead(200, { ...featuredImageHeaders(site.publicUrl, 'png'), etag: `"${key.slice(0, 32)}"`, 'content-length': String(png.length) });
      return res.end(req.method === 'HEAD' ? undefined : png);
    }
    if (host === `elsewhere.${DEMO_DOMAIN}:${site.port}`) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end('<!doctype html><title>elsewhere</title><p>A page the Featured page never frames.</p>');
    }
    const label = host.endsWith(`.${DEMO_DOMAIN}:${site.port}`) ? host.slice(0, host.length - `.${DEMO_DOMAIN}:${site.port}`.length) : null;
    const seg = /^\/([a-z0-9-]{1,40})\/(.*)$/.exec(url.pathname);
    const seen = label && seg ? works.get(`${label}/${seg[1]}`) : undefined;
    const w = seen?.work;
    if (!seen || !w || w.kind === 'gone') return notFound();
    if (seg![2] === 'hold.png') {
      const id = url.searchParams.get('id') ?? '';
      const answer = (r: ServerResponse) => {
        const png = demoPng(1, 1, 1);
        r.writeHead(200, { 'content-type': 'image/png', 'content-length': String(png.length) });
        r.end(png);
      };
      if (released.has(id)) return answer(res);
      held.set(id, [...(held.get(id) ?? []), res]);
      res.on('close', () => held.set(id, (held.get(id) ?? []).filter((r) => r !== res)));
      return;
    }
    if (seg![2] !== '') return notFound();
    runs.set(`${w.login}/${w.slug}`, (runs.get(`${w.login}/${w.slug}`) ?? 0) + 1);
    const body = Buffer.from(workHtml(w, apex, seen.holdId), 'utf8');
    res.writeHead(200, { ...siteFileHeaders(site.publicUrl), 'content-type': 'text/html; charset=utf-8', 'content-length': String(body.length) });
    res.end(req.method === 'HEAD' ? undefined : body);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as AddressInfo).port;
  site = { publicUrl: DEMO_PUBLIC_URL, domain: DEMO_DOMAIN, port };
  apex = featuredApexOrigin(site.publicUrl, site.domain, port);
  return {
    port,
    apex,
    site,
    url: (q = {}) => `${apex}${demoPath(q)}`,
    release(id) {
      released.add(id);
      for (const r of held.get(id) ?? []) {
        const png = demoPng(1, 1, 1);
        r.writeHead(200, { 'content-type': 'image/png', 'content-length': String(png.length) });
        r.end(png);
      }
      held.delete(id);
    },
    runs: (login, slug) => runs.get(`${login}/${slug}`) ?? 0,
    close: async () => {
      for (const list of held.values()) for (const r of list) r.destroy();
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}
