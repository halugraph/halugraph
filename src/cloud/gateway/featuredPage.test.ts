/**
 * Spec §13.16 The Featured page: `featuredPage(view, ctx)` — the sections by count, escaping (incl. `$` sequences),
 * `<bdi>` isolation, the constant script and its hash (the JSON-LD's never in `script-src`), posters and text cards
 * (contrast for all 360 hues), the strip, ⓘ, the share tags, the JSON-LD, robots.txt and the sitemap, and
 * `FEATURED_PAGE_TEXT` against the spec's table. Pure: runs on every OS. The script itself runs in
 * featuredPage.dom.test.ts (jsdom) and in e2e/featured-page.spec.ts (Chromium).
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { FIXTURE_SITE, FIXTURE_WORKS, fixtureItem, fixtureView, type FixtureWork } from '../../../e2e/featuredDemo';
import { artistByline, homepageLabel } from '../../shared/featured';
import { cpuMs } from '../../shared/testHelpers';
import type { FeaturedItem, FeaturedView } from '../contracts';
import { inlineScriptHashes } from './csp';
import {
  FEATURED_PAGE_TEXT,
  FEATURED_SCRIPT,
  FEATURED_SCRIPT_HASH,
  FEATURED_STYLE,
  featuredApexOrigin,
  featuredPage,
  featuredRobotsTxt,
  featuredSitemapXml,
  posterFit,
  publishedDate,
  textCardHues,
} from './featuredPage';
import { robotsVerdict } from './site';

/** jsdom ships no type declarations here: its constructor, typed by hand. */
const { JSDOM } = createRequire(import.meta.url)('jsdom') as { JSDOM: new (html: string, o?: { url?: string; runScripts?: 'outside-only' }) => { window: Window & typeof globalThis } };

const CTX = { publicUrl: 'https://halugraph.com', domain: 'halugraph.cc', apex: 'https://halugraph.cc' };
const DEV_SITE = { publicUrl: 'http://hlg.localhost:4321', domain: 'hlgpub.localhost', port: 4321 };
const DEV_CTX = { publicUrl: DEV_SITE.publicUrl, domain: DEV_SITE.domain, apex: 'http://hlgpub.localhost:4321' };
/** The crawlers doctor checks (src/cloud/doctor.ts `ROBOTS_AGENTS`). */
const ROBOTS_AGENTS = ['*', 'Googlebot', 'Twitterbot', 'LinkedInBot', 'Slackbot-LinkExpanding', 'facebookexternalhit', 'Discordbot'];

const repoFile = (...p: string[]) => fs.readFileSync(path.join(__dirname, '..', '..', '..', ...p), 'utf8');
const works = (n: number) => FIXTURE_WORKS.slice(0, n);
const render = (ws: readonly FixtureWork[], ctx = CTX) => featuredPage(fixtureView(ws), ctx);
const viewOf = (items: FeaturedItem[]): FeaturedView => ({ state: 'ok', key: 'k', items, hidden: [], pins: items.length, picture: () => null });
const dom = (html: string) => new JSDOM(html).window.document;
const WITH_PICTURE = FIXTURE_WORKS.filter((w) => w.picture && w.picture.width > w.picture.height);
const TEXT_CARD = FIXTURE_WORKS.filter((w) => !w.picture);

/** Relative luminance (WCAG 2) of an sRGB colour, 0…255 per channel. */
function luminance([r, g, b]: number[]): number {
  const lin = (c: number) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}
/** CSS `hsl(h s l)` → sRGB (0…255, unrounded). */
function hslToRgb(h: number, s: number, l: number): number[] {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const hp = (((h % 360) + 360) % 360) / 60;
  const x = c * (1 - Math.abs((hp % 2) - 1));
  const [r, g, b] = hp < 1 ? [c, x, 0] : hp < 2 ? [x, c, 0] : hp < 3 ? [0, c, x] : hp < 4 ? [0, x, c] : hp < 5 ? [x, 0, c] : [c, 0, x];
  const m = l - c / 2;
  return [(r + m) * 255, (g + m) * 255, (b + m) * 255];
}
const contrast = (a: number[], b: number[]) => {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
};

describe('FEATURED_PAGE_TEXT (spec §13.16 The Featured page)', () => {
  /** The placeholders each text takes, in its parameters' order (the spec's names). */
  const ARGS: Record<string, string[]> = {
    title: ['<d>'],
    make: ['<public host>'],
    start: ['<title>', '<artist>'],
    about: ['<title>'],
    fullscreen: ['<title>'],
    stop: ['<title>'],
    by: ['<artist>'],
    published: ['<date>'],
    open: ['<login>', '<d>', '<slug>'],
    footer: ['<d>'],
  };
  it('is the spec table word for word, every key and no other', () => {
    const spec = repoFile('docs', 'spec.md');
    const at = spec.indexOf('| `FEATURED_PAGE_TEXT` | text |');
    expect(at).toBeGreaterThan(0);
    const rows: [string, string][] = [];
    for (const line of spec.slice(at).split('\n').slice(2)) {
      if (!line.startsWith('|')) break;
      const m = /^\| (\w+) \| `([^`]+)` \|$/.exec(line);
      expect(m, line).not.toBeNull();
      rows.push([m![1], m![2]]);
    }
    expect(rows.length).toBe(18);
    expect(Object.keys(FEATURED_PAGE_TEXT).sort()).toEqual(rows.map((r) => r[0]).sort());
    for (const [key, text] of rows) {
      const v = (FEATURED_PAGE_TEXT as Record<string, unknown>)[key];
      const got = typeof v === 'function' ? (v as (...a: string[]) => string)(...(ARGS[key] ?? [])) : v;
      expect(got, key).toBe(text);
    }
  });
});

describe('featuredApexOrigin (<A>: the scheme of public_url, the preview port rule)', () => {
  it('production, development, and a domain as configured', () => {
    expect(featuredApexOrigin('https://halugraph.com', 'halugraph.cc', null)).toBe('https://halugraph.cc');
    expect(featuredApexOrigin('http://hlg.localhost:4321/', 'hlgpub.localhost', 4321)).toBe('http://hlgpub.localhost:4321');
    expect(featuredApexOrigin(' HTTPS://halugraph.com', ' HaluGraph.CC. ', 0)).toBe('https://halugraph.cc');
  });
});

describe('sections by count (spec §13.16 Layout)', () => {
  const places = (doc: Document, sel: string) => [...doc.querySelectorAll(`${sel} > article.item`)].map((a) => Number(a.getAttribute('data-place')));
  it.each([
    [1, [], []],
    [2, [2], []],
    [5, [2, 3, 4, 5], []],
    [6, [2, 3, 4, 5], [6]],
    [12, [2, 3, 4, 5], [6, 7, 8, 9, 10, 11, 12]],
  ])('%i works: the hero, places 2–5 two per row, 6 on three per row', (n, two, three) => {
    const doc = dom(render(works(n)).body);
    const hero = doc.querySelectorAll('article.item.hero');
    expect(hero).toHaveLength(1);
    expect(hero[0].getAttribute('data-place')).toBe('1');
    expect(places(doc, '#works .g2')).toEqual(two);
    expect(places(doc, '#works .g3')).toEqual(three);
    expect(doc.querySelectorAll('article.item')).toHaveLength(n);
    // the skip link and More works only with more than one place
    expect(doc.querySelectorAll('a.skip[href="#works"]')).toHaveLength(n > 1 ? 1 : 0);
    expect(doc.querySelectorAll('a.more[href="#works"]')).toHaveLength(n > 1 ? 1 : 0);
    expect(doc.querySelectorAll('#works')).toHaveLength(n > 1 ? 1 : 0);
  });

  it('one <h1>; the skip link comes first, then the bar; each item an <article aria-labelledby> naming the <h2> in its strip', () => {
    const doc = dom(render(works(6)).body);
    expect(doc.querySelectorAll('h1')).toHaveLength(1);
    expect(doc.querySelector('h1')!.textContent).toBe(FEATURED_PAGE_TEXT.heading);
    expect(doc.body.firstElementChild!.matches('a.skip')).toBe(true);
    expect(doc.querySelector('#works')!.getAttribute('tabindex')).toBe('-1');
    for (const a of doc.querySelectorAll('article.item')) {
      const h2 = doc.getElementById(a.getAttribute('aria-labelledby')!)!;
      expect(h2.tagName).toBe('H2');
      expect(h2.closest('.strip')!.parentElement).toBe(a);
      // DOM order follows the visual order: the media box, then the strip
      expect([...a.children].map((c) => c.className.split(' ')[0]).slice(0, 2)).toEqual(['media', 'strip']);
    }
  });

  it('the bar: the mark, "Featured works", the tagline, "Make your own at <public host>" → <P>/; the footer text and a link to <P>/', () => {
    const doc = dom(render(works(2)).body);
    const bar = doc.querySelector('header.bar')!;
    expect(bar.querySelector('svg')).not.toBeNull();
    expect(bar.querySelector('.tagline')!.textContent).toBe(FEATURED_PAGE_TEXT.tagline);
    const make = bar.querySelector('a.make')!;
    expect(make.getAttribute('href')).toBe('https://halugraph.com/');
    expect(make.textContent).toBe(FEATURED_PAGE_TEXT.make('halugraph.com'));
    expect(make.querySelector('.make-lead')!.textContent).toBe(FEATURED_PAGE_TEXT.make(''));
    const foot = doc.querySelector('footer')!;
    expect(foot.textContent).toContain(FEATURED_PAGE_TEXT.footer('halugraph.cc'));
    expect(foot.querySelector('a')!.getAttribute('href')).toBe('https://halugraph.com/');
    expect(doc.title).toBe(FEATURED_PAGE_TEXT.title('halugraph.cc'));
    expect(doc.documentElement.getAttribute('lang')).toBe('en');
  });

  it('places follow the view\'s order (its items, never resorted)', () => {
    const ws = [FIXTURE_WORKS[7], FIXTURE_WORKS[0], FIXTURE_WORKS[3]];
    const doc = dom(render(ws).body);
    expect([...doc.querySelectorAll('article.item')].map((a) => a.getAttribute('data-src'))).toEqual(ws.map((w) => `https://${w.login}.halugraph.cc/${w.slug}/`));
  });
});

describe('escaping (every interpolated value), <bdi> isolation', () => {
  const EVIL = '</script><img src=x onerror=alert(1)>&"\'';
  const DOLLARS = "$`$'$&$1$$";
  function hostile(): FeaturedView {
    const a = fixtureItem(FIXTURE_WORKS[0], 1);
    a.card = { title: `${EVIL} ${DOLLARS}`, description: `${DOLLARS} ${EVIL}\u2028x`, image: { ...a.card.image!, alt: `${EVIL}${DOLLARS}` } };
    a.artist = `${EVIL}${DOLLARS}`;
    a.homepage = 'https://bob.example.net/a?x=%22%3C%3E';
    const b = fixtureItem(FIXTURE_WORKS[1], 2);
    b.card = { title: DOLLARS };
    return viewOf([a, b]);
  }

  it('no hostile markup survives; `$` sequences stay literal in titles, names, descriptions and the heading', () => {
    const p = featuredPage(hostile(), CTX);
    expect(p.body).not.toContain('<img src=x');
    expect(p.body).not.toMatch(/<\/script><img/);
    const doc = dom(p.body);
    expect(doc.querySelectorAll('img:not(.poster)')).toHaveLength(0);
    expect(doc.querySelector('#t-1')!.textContent).toBe(`${EVIL} ${DOLLARS}`);
    expect(doc.querySelector('#t-2')!.textContent).toBe(DOLLARS);
    expect(doc.querySelector('article.hero .by')!.textContent).toContain(`${EVIL}${DOLLARS}`);
    expect(doc.querySelector('article.hero a.start')!.getAttribute('aria-label')).toBe(FEATURED_PAGE_TEXT.start(`${EVIL} ${DOLLARS}`, `${EVIL}${DOLLARS}`));
    expect(doc.querySelector('article.hero img.poster')!.getAttribute('alt')).toBe(`${EVIL}${DOLLARS}`);
    expect(doc.querySelector('.info .desc')!.textContent).toBe(`${DOLLARS} ${EVIL}\u2028x`);
  });

  it('the JSON-LD survives </script> and U+2028: one data block, parsed back to the raw texts', () => {
    const p = featuredPage(hostile(), CTX);
    const blocks = [...p.body.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)];
    expect(blocks).toHaveLength(1);
    expect(blocks[0][1]).not.toMatch(/[<>&\u2028\u2029]/);
    const data = JSON.parse(blocks[0][1]);
    const first = data['@graph'][0].mainEntity.itemListElement[0].item;
    expect(first.name).toBe(`${EVIL} ${DOLLARS}`);
    expect(first.description).toBe(`${DOLLARS} ${EVIL}\u2028x`);
    expect(first.author).toEqual({ '@type': 'Person', name: `${EVIL}${DOLLARS}`, url: 'https://bob.example.net/a?x=%22%3C%3E' });
  });

  it('every workspace or profile text shown is inside a <bdi> under a dir="auto" box', () => {
    const view = viewOf([fixtureItem({ ...FIXTURE_WORKS[0], title: 'TtlMark', description: 'DscMark', artist: 'ArtMark' }, 1), fixtureItem({ ...FIXTURE_WORKS[2], title: 'TtlTwo', description: 'DscTwo' }, 2)]);
    const doc = dom(featuredPage(view, CTX).body);
    let seen = 0;
    const walk = (n: Node) => {
      if (n.nodeType === 3 && /TtlMark|DscMark|ArtMark|TtlTwo|DscTwo/.test(n.textContent!)) {
        seen++;
        const el = n.parentElement!.closest('bdi');
        expect(el, n.textContent!).not.toBeNull();
        expect(el!.textContent, 'the bdi holds the text alone').toBe(n.textContent);
        expect(el!.getAttribute('dir'), n.textContent!).toBe('auto');
      }
      for (const c of n.childNodes) walk(c);
    };
    walk(doc.body);
    expect(seen).toBeGreaterThanOrEqual(10);
  });

  it('no inline event handler, no javascript: URL, nothing external but the pictures and the frames', () => {
    const p = render(works(12));
    expect(p.body).not.toMatch(/\son[a-z]+\s*=/i);
    expect(p.body).not.toMatch(/javascript:/i);
    const doc = dom(p.body);
    for (const el of doc.querySelectorAll('[src]')) expect(el.getAttribute('src')).toMatch(/^\/_\/featured\/[0-9a-f]{32}\.png$/);
    expect(doc.querySelectorAll('iframe, link[rel=stylesheet], script[src], object, embed, form, base')).toHaveLength(0);
    expect(doc.querySelectorAll('style')).toHaveLength(1);
  });
});

describe('the script and the CSP (spec §13.16 The script, Headers)', () => {
  const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('base64');

  it('FEATURED_SCRIPT_HASH is the SHA-256 of FEATURED_SCRIPT; the page holds it once, as the last thing in <body>', () => {
    expect(FEATURED_SCRIPT_HASH).toBe(sha(FEATURED_SCRIPT));
    const p = render(works(3));
    expect(p.body).toContain(`<script>${FEATURED_SCRIPT}</script>\n</body>`);
    expect(p.body.split(FEATURED_SCRIPT)).toHaveLength(2);
  });

  it('only the executable script is hashed: script-src is exactly its hash, never the JSON-LD\'s', () => {
    const p = render(works(3));
    const hashes = inlineScriptHashes(p.body);
    expect(hashes).toHaveLength(2);
    const ld = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(p.body)![1];
    expect(hashes).toEqual([`'sha256-${sha(ld)}'`, `'sha256-${FEATURED_SCRIPT_HASH}'`]);
    const csp = p.headers['content-security-policy'];
    expect(/(?:^|; )script-src ([^;]*)/.exec(csp)![1]).toBe(`'sha256-${FEATURED_SCRIPT_HASH}'`);
    expect(csp).not.toContain(sha(ld));
    expect(csp).toContain("require-trusted-types-for 'script'; trusted-types 'none'");
  });

  it('frame-src lists exactly the distinct origins of the works on the page (with the development port)', () => {
    const p = featuredPage(fixtureView(works(8), DEV_SITE), DEV_CTX);
    const frame = /(?:^|; )frame-src ([^;]*)/.exec(p.headers['content-security-policy'])![1].split(' ');
    const want = [...new Set(works(8).map((w) => `http://${w.login}.hlgpub.localhost:4321`))];
    expect(frame.sort()).toEqual(want.sort());
  });

  it('it compiles, and holds no HTML sink, eval, network, storage, cookie, window.open or message listener', () => {
    expect(() => new vm.Script(FEATURED_SCRIPT)).not.toThrow();
    for (const banned of ['eval', 'Function(', 'innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'srcdoc', 'fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'sendBeacon', 'window.open', 'localStorage', 'sessionStorage', 'indexedDB', 'cookie', "addEventListener('message'", 'postMessage', 'importScripts', 'import(', '</script', '<!--', 'ld+json']) {
      expect(FEATURED_SCRIPT, banned).not.toContain(banned);
    }
    // timers only with functions
    expect(FEATURED_SCRIPT).not.toMatch(/set(?:Timeout|Interval)\(\s*['"`]/);
    // about 10 KB: a guard against growth (gzip makes it about 3 KB)
    expect(FEATURED_SCRIPT.length).toBeLessThan(12_000);
  });

  it('the answer: text/html, no-cache, an ETag of the body (first 32 hex of its SHA-256); the same view gives the same bytes', () => {
    const p = render(works(4));
    expect(p.status).toBe(200);
    expect(p.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(p.headers['cache-control']).toBe('no-cache');
    expect(p.headers.etag).toBe(`"${createHash('sha256').update(p.body).digest('hex').slice(0, 32)}"`);
    expect(render(works(4)).body).toBe(p.body);
    expect(p.indexable).toBe(true);
    expect(p.headers['x-robots-tag']).toBeUndefined();
  });
});

describe('the frame is never in the HTML; the start control and the frame\'s data (spec §13.16 An item, The frame)', () => {
  it('each item: one start link to its address named "Start <title> by <artist>", with the "▶ Start" pill; the frame\'s title in data-name', () => {
    const view = fixtureView(works(3));
    const doc = dom(featuredPage(view, CTX).body);
    view.items.forEach((it, i) => {
      const a = doc.querySelectorAll('article.item')[i];
      const title = it.card.title ?? it.slug;
      const starts = a.querySelectorAll('a.start');
      expect(starts).toHaveLength(1);
      expect(starts[0].getAttribute('href')).toBe(it.url);
      expect(starts[0].getAttribute('aria-label')).toBe(FEATURED_PAGE_TEXT.start(title, it.artist));
      expect(starts[0].querySelector('.pill')!.textContent).toBe(FEATURED_PAGE_TEXT.startPill);
      expect(a.getAttribute('data-src')).toBe(it.url);
      expect(a.getAttribute('data-name')).toBe(`${title} by ${it.artist}`);
    });
    expect(doc.querySelector('main')!.getAttribute('data-starting')).toBe(FEATURED_PAGE_TEXT.starting);
    expect(doc.querySelectorAll('[role="status"][aria-live="polite"]')).toHaveLength(1);
  });
});

describe('posters (spec §13.16 Posters)', () => {
  it('the sniffed size, the alt text (else the title); the hero eager with fetchpriority high, cards lazy and low', () => {
    const ws = [WITH_PICTURE[0], WITH_PICTURE[1], WITH_PICTURE[2]];
    const view = fixtureView(ws);
    const doc = dom(featuredPage(view, CTX).body);
    const imgs = [...doc.querySelectorAll('img.poster')];
    expect(imgs).toHaveLength(3);
    imgs.forEach((img, i) => {
      const it = view.items[i];
      expect(img.getAttribute('src')).toBe(it.picture);
      expect(img.getAttribute('width')).toBe(String(it.card.image!.width));
      expect(img.getAttribute('height')).toBe(String(it.card.image!.height));
      expect(img.getAttribute('alt')).toBe(it.card.image!.alt ?? it.card.title ?? it.slug);
    });
    expect(imgs[0].getAttribute('fetchpriority')).toBe('high');
    expect(imgs[0].hasAttribute('loading')).toBe(false);
    for (const img of imgs.slice(1)) {
      expect(img.getAttribute('loading')).toBe('lazy');
      expect(img.getAttribute('decoding')).toBe('async');
      expect(img.getAttribute('fetchpriority')).toBe('low');
    }
  });

  it('contain when the ratios differ by more than 25 %, else cover', () => {
    const box = 16 / 9;
    expect(posterFit(1200 / 630, box)).toBe('cover');
    expect(posterFit(box * 1.25, box)).toBe('cover');
    expect(posterFit(box * 1.2501, box)).toBe('contain');
    expect(posterFit(box / 1.25, box)).toBe('cover');
    expect(posterFit(box / 1.2501, box)).toBe('contain');
    expect(posterFit(600 / 900, box)).toBe('contain');
    const portrait = FIXTURE_WORKS.find((w) => w.picture && w.picture.height > w.picture.width)!;
    const doc = dom(render([FIXTURE_WORKS[0], portrait, WITH_PICTURE[1]]).body);
    const imgs = [...doc.querySelectorAll('img.poster')];
    expect(imgs.map((i) => i.classList.contains('contain'))).toEqual([false, true, false]);
  });

  it('the hero gets max- / min-aspect-ratio media rules from its picture\'s ratio (contain beyond 25 %)', () => {
    const body = render([WITH_PICTURE[0]]).body;
    const r = 1200 / 630;
    expect(body).toContain(`@media (max-aspect-ratio: ${Math.round((r / 1.25) * 1000)}/1000) { .hero .poster { object-fit: contain; } }`);
    expect(body).toContain(`@media (min-aspect-ratio: ${Math.round(r * 1.25 * 1000)}/1000) { .hero .poster { object-fit: contain; } }`);
    // a hero without a picture: no rule
    expect(render([TEXT_CARD[0]]).body).not.toContain('max-aspect-ratio');
  });

  it('every box is reserved: 16:9 media, the hero\'s height, 3.25rem strips (the first paint is final)', () => {
    expect(FEATURED_STYLE).toContain('aspect-ratio: 16 / 9');
    expect(FEATURED_STYLE).toContain('height: max(18rem, calc(100svh - 6.25rem))');
    expect(FEATURED_STYLE).toMatch(/\.strip \{[^}]*height: 3\.25rem/);
    expect(FEATURED_STYLE).toMatch(/\.bar \{[^}]*height: 3rem/);
    expect(FEATURED_STYLE).toContain('max-width: 110rem');
  });
});

describe('text cards (spec §13.16 Text card)', () => {
  it('the two hues from the project id: h1 = first 4 hex mod 360, h2 = h1 + 40 + (next 2 hex mod 80)', () => {
    expect(textCardHues('0000ff000000')).toEqual([0, 40 + (255 % 80)]);
    expect(textCardHues('ffff00000000')).toEqual([65535 % 360, (65535 % 360) + 40]);
    expect(textCardHues('016800000000')).toEqual([0, 40]);
    expect(textCardHues('abcdef012345')).toEqual([0xabcd % 360, (0xabcd % 360) + 40 + (0xef % 80)]);
  });

  it('white text has at least 4.5:1 on hsl(h 55% 24%) for all 360 hues (both ends of the gradient), in both themes', () => {
    let worst = Infinity;
    for (let h = 0; h < 360; h++) worst = Math.min(worst, contrast([255, 255, 255], hslToRgb(h, 0.55, 0.24)));
    expect(worst).toBeGreaterThanOrEqual(4.5);
    expect(FEATURED_STYLE).toContain('hsl(var(--h1) 55% 24%)');
    expect(FEATURED_STYLE).toContain('hsl(var(--h2) 55% 24%)');
    // the colours do not change with the theme
    const light = FEATURED_STYLE.match(/@media \(prefers-color-scheme: light\) \{ :root \{[^}]*\} \}/g);
    expect(light).toHaveLength(1);
    expect(light![0]).not.toMatch(/--h[12]|55% 24%/);
  });

  it('the description (≤ 4 lines by container queries), else the title in large type, else the slug; the gradient on the media box', () => {
    const noDesc = TEXT_CARD.find((w) => w.description === undefined)!;
    const withDesc = TEXT_CARD.find((w) => w.description !== undefined)!;
    const untitled = { ...noDesc, title: undefined };
    const view = fixtureView([FIXTURE_WORKS[0], withDesc, noDesc, untitled]);
    const doc = dom(featuredPage(view, CTX).body);
    const items = [...doc.querySelectorAll('article.item')];
    expect(items[1].querySelector('.text .tc')!.textContent).toBe(withDesc.description);
    expect(items[1].querySelector('.text .tc')!.classList.contains('big')).toBe(false);
    expect(items[2].querySelector('.text .tc.big')!.textContent).toBe(noDesc.title);
    expect(items[3].querySelector('.text .tc.big')!.textContent).toBe(noDesc.slug);
    const [h1, h2] = textCardHues(withDesc.projectId);
    expect(items[1].querySelector('.media')!.getAttribute('style')).toBe(`--h1:${h1};--h2:${h2}`);
    for (const it of items.slice(1)) expect(it.querySelector('img')).toBeNull();
    expect(FEATURED_STYLE).toMatch(/@container \(max-width: 26rem\) \{[^}]*line-clamp: 3/);
    expect(FEATURED_STYLE).toMatch(/@container \(max-width: 20rem\) \{[^}]*line-clamp: 2/);
    expect(FEATURED_STYLE).toMatch(/unicode-bidi: isolate;[^}]*overflow: hidden;[^}]*overflow-wrap: anywhere/);
  });

  it('an item with a picture carries its text card too, hidden (the script swaps to it when the picture fails)', () => {
    const doc = dom(render([WITH_PICTURE[0], WITH_PICTURE[1]]).body);
    for (const a of doc.querySelectorAll('article.item')) {
      expect(a.querySelector('img.poster')).not.toBeNull();
      expect(a.querySelector('.text')!.hasAttribute('hidden')).toBe(true);
    }
  });
});

describe('the strip (spec §13.16 An item)', () => {
  it('the title (<h2>), "by <shown name> (<login>)", or "by <login>" when they are equal ignoring case', () => {
    const bob = FIXTURE_WORKS.find((w) => w.login === 'bob')!;
    const carol = FIXTURE_WORKS.find((w) => w.login === 'carol')!;
    const grace = FIXTURE_WORKS.find((w) => w.login === 'grace')!;
    const doc = dom(render([bob, carol, grace]).body);
    const by = [...doc.querySelectorAll('.strip .by')].map((p) => p.textContent!.split(' · ')[0]);
    expect(by).toEqual([artistByline('Bob Rivera', 'bob'), 'by carol', 'by grace']);
    expect(by[0]).toBe('by Bob Rivera (bob)');
  });

  it('the name links to the homepage (https only; rel noopener nofollow ugc, a new tab); an http homepage is dropped', () => {
    const bob = fixtureItem(FIXTURE_WORKS.find((w) => w.login === 'bob')!, 1);
    const http = fixtureItem(FIXTURE_WORKS[1], 2);
    http.homepage = 'http://plain.example.net/';
    http.artist = 'Plain Name';
    const doc = dom(featuredPage(viewOf([bob, http]), CTX).body);
    const link = doc.querySelector('article.hero .strip .by a')!;
    expect(link.getAttribute('href')).toBe(bob.homepage);
    expect(link.getAttribute('rel')).toBe('noopener nofollow ugc');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.textContent).toBe('Bob Rivera');
    expect(doc.querySelectorAll('article.item')[1].querySelector('.strip .by a')).toBeNull();
    expect(doc.body.innerHTML).not.toContain('plain.example.net');
  });

  it('the hero adds " · <login>.<d>"; More works ↓ on the hero; the controls Stop (hidden), ⓘ and ⛶ with their names', () => {
    const view = fixtureView(works(2));
    const doc = dom(featuredPage(view, CTX).body);
    const hero = doc.querySelector('article.hero')!;
    const first = view.items[0];
    const title = first.card.title ?? first.slug;
    expect(hero.querySelector('.by .host')!.textContent).toBe(` · ${first.login}.halugraph.cc`);
    expect(doc.querySelectorAll('.by .host')).toHaveLength(1);
    const more = hero.querySelector('a.more')!;
    expect(more.getAttribute('aria-label')).toBe(FEATURED_PAGE_TEXT.more);
    expect(more.textContent).toContain('↓');
    const stop = hero.querySelector('.controls button.stop')!;
    expect(stop.hasAttribute('hidden')).toBe(true);
    expect(stop.getAttribute('aria-label')).toBe(FEATURED_PAGE_TEXT.stop(title));
    const about = hero.querySelector('.controls button.about')!;
    expect(about.getAttribute('aria-label')).toBe(FEATURED_PAGE_TEXT.about(title));
    const panel = doc.getElementById(about.getAttribute('popovertarget')!)!;
    expect(panel.getAttribute('popover')).toBe('auto');
    const full = hero.querySelector('.controls a.full')!;
    expect(full.getAttribute('href')).toBe(first.url);
    expect(full.getAttribute('target')).toBe('_blank');
    expect(full.getAttribute('rel')).toBe('noopener');
    expect(full.getAttribute('aria-label')).toBe(FEATURED_PAGE_TEXT.fullscreen(title));
    const exit = hero.querySelector('.controls button.exit')!;
    expect(exit.getAttribute('aria-label')).toBe(FEATURED_PAGE_TEXT.exitFullWindow);
    expect(exit.hasAttribute('hidden')).toBe(true);
    // the order: stop, ⓘ, ⛶ at the right; the exit button last (full window only)
    expect([...hero.querySelectorAll('.controls > *')].map((e) => e.className)).toEqual(['stop', 'about', 'full', 'exit']);
    for (const b of hero.querySelectorAll('button')) expect(b.getAttribute('type')).toBe('button');
  });
});

describe('ⓘ (spec §13.16 ⓘ)', () => {
  it('a popover labelled by its title: the byline with the homepage and its label, the description, "Published <date>", "Open <login>.<d>/<slug>/"', () => {
    const w = FIXTURE_WORKS.find((x) => x.login === 'bob' && x.description)!;
    const view = fixtureView([w]);
    const doc = dom(featuredPage(view, CTX).body);
    const panel = doc.querySelector('.info')!;
    const it = view.items[0];
    expect(doc.getElementById(panel.getAttribute('aria-labelledby')!)!.textContent).toBe(w.title);
    const links = [...panel.querySelectorAll('.who a')];
    expect(links.map((a) => a.textContent)).toEqual(['Bob Rivera', homepageLabel(w.homepage!)]);
    // the label is one address: never broken at its hyphens
    expect(links[1].className).toBe('home');
    expect(FEATURED_STYLE).toContain('.info .home { white-space: nowrap; }');
    for (const a of links) expect([a.getAttribute('href'), a.getAttribute('rel'), a.getAttribute('target')]).toEqual([w.homepage, 'noopener nofollow ugc', '_blank']);
    expect(panel.querySelector('.desc')!.textContent).toBe(w.description);
    expect(panel.querySelector('.date')!.textContent).toBe(FEATURED_PAGE_TEXT.published(publishedDate(w.publishedAt)));
    const open = panel.querySelector('a.open')!;
    expect(open.textContent).toBe(FEATURED_PAGE_TEXT.open(it.login, 'halugraph.cc', it.slug));
    expect([open.getAttribute('href'), open.getAttribute('target'), open.getAttribute('rel')]).toEqual([it.url, '_blank', 'noopener']);
  });

  it('publishedDate: "9 October 2026" in UTC, English month names, without a locale API; a bad time gives ""', () => {
    expect(publishedDate('2026-10-09T23:59:59.000Z')).toBe('9 October 2026');
    expect(publishedDate('2026-01-01T00:30:00+02:00')).toBe('31 December 2025');
    expect(publishedDate('2024-02-29T12:00:00Z')).toBe('29 February 2024');
    for (const bad of ['', 'yesterday', 'NaN']) expect(publishedDate(bad)).toBe('');
    expect(fs.readFileSync(path.join(__dirname, 'featuredPage.ts'), 'utf8')).not.toMatch(/toLocale|Intl\.DateTimeFormat/);
  });
});

describe('search engines and link previews (spec §13.16)', () => {
  const meta = (doc: Document, attr: string, key: string) => [...doc.querySelectorAll(`meta[${attr}="${key}"]`)].map((m) => m.getAttribute('content'));

  it('indexable, canonical <A>/, the share tags in shareTags\' order; the hero\'s picture as og:image', () => {
    const view = fixtureView([WITH_PICTURE[0], WITH_PICTURE[1]]);
    const doc = dom(featuredPage(view, CTX).body);
    const hero = view.items[0];
    expect(meta(doc, 'name', 'robots')).toEqual(['index, follow, max-image-preview:large']);
    expect(doc.querySelector('link[rel=canonical]')!.getAttribute('href')).toBe('https://halugraph.cc/');
    expect(meta(doc, 'name', 'description')).toEqual([FEATURED_PAGE_TEXT.description]);
    expect(meta(doc, 'property', 'og:type')).toEqual(['website']);
    expect(meta(doc, 'property', 'og:site_name')).toEqual(['halugraph.cc']);
    expect(meta(doc, 'property', 'og:url')).toEqual(['https://halugraph.cc/']);
    expect(meta(doc, 'property', 'og:title')).toEqual([FEATURED_PAGE_TEXT.title('halugraph.cc')]);
    expect(meta(doc, 'property', 'og:image')).toEqual([`https://halugraph.cc${hero.picture}`]);
    expect(meta(doc, 'property', 'og:image:width')).toEqual(['1200']);
    expect(meta(doc, 'property', 'og:image:height')).toEqual(['630']);
    expect(meta(doc, 'property', 'og:image:type')).toEqual(['image/png']);
    expect(meta(doc, 'property', 'og:image:alt')).toEqual([hero.card.image!.alt ?? hero.card.title]);
    expect(meta(doc, 'name', 'twitter:card')).toEqual(['summary_large_image']);
    expect(meta(doc, 'name', 'twitter:image')).toEqual([`https://halugraph.cc${hero.picture}`]);
    const order = [...doc.head.querySelectorAll('meta[name]:not([name="viewport"]), meta[property], link')].map((m) => m.getAttribute('name') ?? m.getAttribute('property') ?? `link:${m.getAttribute('rel')}`);
    const want = ['description', 'robots', 'link:canonical', 'color-scheme', 'theme-color', 'theme-color', 'link:icon', 'link:icon', 'link:apple-touch-icon', 'og:type', 'og:site_name', 'og:locale', 'og:title', 'og:description', 'og:url', 'og:image', 'og:image:type', 'og:image:width', 'og:image:height', 'og:image:alt', 'twitter:card', 'twitter:title', 'twitter:description', 'twitter:image', 'twitter:image:alt'];
    expect(order).toEqual(want);
  });

  it('the hero without a picture: the first shown work with one; none at all: summary and no image tags', () => {
    const view = fixtureView([TEXT_CARD[0], TEXT_CARD[1], WITH_PICTURE[3]]);
    const doc = dom(featuredPage(view, CTX).body);
    expect(meta(doc, 'property', 'og:image')).toEqual([`https://halugraph.cc${view.items[2].picture}`]);
    const none = dom(render([TEXT_CARD[0], TEXT_CARD[1]]).body);
    expect(meta(none, 'name', 'twitter:card')).toEqual(['summary']);
    expect(none.querySelectorAll('meta[property^="og:image"], meta[name^="twitter:image"]')).toHaveLength(0);
  });

  it('the JSON-LD: a CollectionPage whose mainEntity is the ItemList of the works in page order', () => {
    const view = fixtureView([FIXTURE_WORKS[0], TEXT_CARD.find((w) => w.homepage === undefined)!]);
    const p = featuredPage(view, CTX);
    const data = JSON.parse(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(p.body)![1]);
    expect(data['@context']).toBe('https://schema.org');
    const page = data['@graph'][0];
    expect(page).toMatchObject({ '@type': 'CollectionPage', url: 'https://halugraph.cc/', name: FEATURED_PAGE_TEXT.title('halugraph.cc'), description: FEATURED_PAGE_TEXT.description });
    const list = page.mainEntity;
    expect(list['@type']).toBe('ItemList');
    expect(list.itemListElement.map((e: { position: number }) => e.position)).toEqual([1, 2]);
    const [a, b] = view.items;
    expect(list.itemListElement[0].item).toEqual({
      '@type': 'CreativeWork',
      name: a.card.title,
      url: a.url,
      description: a.card.description,
      image: `https://halugraph.cc${a.picture}`,
      datePublished: a.site.publishedAt,
      author: { '@type': 'Person', name: a.artist, url: a.homepage },
    });
    expect(list.itemListElement[1].item.image).toBeUndefined();
    expect(b.homepage).toBeUndefined();
    expect(list.itemListElement[1].item.author).toEqual({ '@type': 'Person', name: b.artist });
  });

  it('robots.txt: exactly the spec\'s; the pictures allowed and the rest of /_/ not, for every crawler doctor checks', () => {
    const txt = featuredRobotsTxt('https://halugraph.cc');
    expect(txt).toBe('User-agent: *\nAllow: /\nDisallow: /_/\nAllow: /_/featured/\n\nSitemap: https://halugraph.cc/sitemap.xml\n');
    for (const agent of ROBOTS_AGENTS) {
      expect(robotsVerdict(txt, agent, '/'), agent).toBe('allow');
      expect(robotsVerdict(txt, agent, '/?x=1'), agent).toBe('allow');
      expect(robotsVerdict(txt, agent, `/_/featured/${'a'.repeat(32)}.png`), agent).toBe('allow');
      expect(robotsVerdict(txt, agent, '/_/api/me'), agent).toBe('disallow');
      expect(robotsVerdict(txt, agent, '/_/'), agent).toBe('disallow');
    }
    expect(repoFile('src', 'cloud', 'doctor.ts')).toContain(`export const ROBOTS_AGENTS = [${ROBOTS_AGENTS.map((a) => `'${a}'`).join(', ')}] as const;`);
  });

  it('sitemap.xml: one <url> for <A>/ with an <image:image> per shown picture, escaped', () => {
    const view = fixtureView([WITH_PICTURE[0], TEXT_CARD[0], WITH_PICTURE[1]], DEV_SITE);
    const xml = featuredSitemapXml('http://hlgpub.localhost:4321', view.items);
    expect(xml).toContain('xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"');
    expect(xml).toContain('xmlns:image="http://www.google.com/schemas/sitemap-image/1.1"');
    expect(xml.match(/<url>/g)).toHaveLength(1);
    expect(xml).toContain('<loc>http://hlgpub.localhost:4321/</loc>');
    expect([...xml.matchAll(/<image:loc>([^<]*)<\/image:loc>/g)].map((m) => m[1])).toEqual([view.items[0].picture, view.items[2].picture].map((p) => `http://hlgpub.localhost:4321${p}`));
    expect(featuredSitemapXml('https://a&b', [])).toContain('<loc>https://a&amp;b/</loc>');
  });
});

describe('budget', () => {
  it('renders 200 works quickly (cpuMs, best of runs)', () => {
    const view = fixtureView(Array.from({ length: 200 }, (_, i) => ({ ...FIXTURE_WORKS[i % 60], slug: `${FIXTURE_WORKS[i % 60].slug}-${i}` })));
    const { ms } = cpuMs(() => featuredPage(view, CTX), { runs: 5 });
    expect(ms).toBeLessThan(30);
  });
});

it('FIXTURE_SITE is the unit tests\' production-like site', () => {
  expect(FIXTURE_SITE).toEqual({ publicUrl: CTX.publicUrl, domain: CTX.domain, port: null });
});
