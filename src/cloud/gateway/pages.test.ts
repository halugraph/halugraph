import { escapeHtml } from '../../server/html';
import { DESKTOP_DEPENDENCIES, dependencyLabel, DOWNLOADS_TEXT, needsSegments } from '../../shared/desktop';
import { WorkspaceUnavailable } from '../contracts';
import { HANDOFF_PAGE_CSP, PLAIN_PAGE_CSP, plainPageHeaders, previewPageCsp, PUBLIC_PAGE_CSP } from './csp';
import {
  accessRemovedPage,
  asHandoffPage,
  asleepPage,
  asPreviewPage,
  downloadsPage,
  errorPage,
  handoffFramePage,
  landingPage,
  notFoundPage,
  PREVIEW_PAGE_TEXT,
  previewDeniedPage,
  previewNotFoundPage,
  previewSignInPage,
  SITE_PAGE_TEXT,
  siteErrorPage,
  siteIndexPage,
  siteNotFoundPage,
  startingPage,
  tooManyProjectsPage,
  workspaceUnavailablePage,
  type DownloadsView,
  type LandingContext,
  type Page,
} from './pages';
import { jsonLd, LANDING_TEXT, OG_IMAGE_ALT, shareTags, SITE_TITLE } from './site';

const ctx = { publicUrl: 'https://halugraph.com' };

/** A private plain page: no script at all, noindex (header and meta, spec §13.14 Private answers). */
function expectScriptless(p: Page): void {
  expect(p.headers['content-security-policy']).toBe(PLAIN_PAGE_CSP);
  expect(p.headers['content-type']).toBe('text/html; charset=utf-8');
  expect(p.headers['cache-control']).toBe('no-store');
  expect(p.headers['x-robots-tag']).toBe('noindex, nofollow');
  expect(p.indexable).toBeFalsy();
  expect(p.body).toContain('<meta name="robots" content="noindex">');
  expect(p.body).not.toMatch(/<script|javascript:|\son[a-z]+\s*=/i);
  expect(p.body).toMatch(/^<!doctype html>/);
}

/** The landing page: no executable script — its one `<script>` is the JSON-LD data block —, indexable, its own CSP. */
function expectPublicPage(p: Page): void {
  expect(p.status).toBe(200);
  expect(p.headers['content-security-policy']).toBe(PUBLIC_PAGE_CSP);
  expect(p.headers['content-type']).toBe('text/html; charset=utf-8');
  expect(p.headers['cache-control']).toBe('no-store');
  expect('x-robots-tag' in p.headers).toBe(false);
  expect(p.indexable).toBe(true);
  expect(p.body).toMatch(/^<!doctype html>\n<html lang="en">/);
  expect([...p.body.matchAll(/<script\b[^>]*>/gi)].map((m) => m[0])).toEqual(['<script type="application/ld+json">']);
  expect(p.body).not.toMatch(/javascript:|\son[a-z]+\s*=/i);
  // nothing from another origin, no web font
  expect(p.body).not.toMatch(/@import|@font-face|url\(|<link\b[^>]*rel="stylesheet"/i);
}

describe('server-rendered pages (no script)', () => {
  it('the access-removed page says "This account" in password mode (no GitHub)', () => {
    const pw = { ...ctx, auth: 'password' as const };
    const removed = accessRemovedPage(pw);
    expectScriptless(removed);
    expect(removed.body).toContain('This account is no longer invited');
    expect(removed.body).not.toMatch(/GitHub/);
    expect(accessRemovedPage(ctx).body).toContain('This GitHub account');
  });
  it('starting: 200 with a 2 s refresh', () => {
    const p = startingPage(ctx);
    expectScriptless(p);
    expect(p.status).toBe(200);
    expect(p.body).toContain('<meta http-equiv="refresh" content="2">');
  });
  it('busy: 503, Retry-After and a 15 s refresh', () => {
    const p = workspaceUnavailablePage(ctx, new WorkspaceUnavailable('busy', 'Too many workspaces are running.', 15), '/skmp/');
    expectScriptless(p);
    expect(p.status).toBe(503);
    expect(p.headers['retry-after']).toBe('15');
    expect(p.body).toContain('content="15"');
  });
  it.each([
    ['full', 507],
    ['store-full', 507],
    ['volume-check-failed', 503],
    ['running-elsewhere', 409],
    ['failed', 503],
    ['starting', 200],
  ] as const)('%s → %i', (reason, status) => {
    const p = workspaceUnavailablePage(ctx, new WorkspaceUnavailable(reason, `msg <b>${reason}</b>`), '/skmp/');
    expectScriptless(p);
    expect(p.status).toBe(status);
    if (reason !== 'starting') expect(p.body).toContain('msg &lt;b&gt;');
  });
  it('too many projects: lists the running ones (escaped) and links to the dashboard', () => {
    const p = workspaceUnavailablePage(ctx, new WorkspaceUnavailable('too-many-projects', 'Stop one first.', undefined, ['synth', '<x>']), '/skmp/');
    expectScriptless(p);
    expect(p.status).toBe(409);
    expect(p.body).toContain('<code>synth</code>');
    expect(p.body).toContain('&lt;x&gt;');
    expect(p.body).toContain('href="/skmp/"');
    expect(tooManyProjectsPage(ctx, [], '/a"b/').body).toContain('href="/a&quot;b/"');
  });
  it('404, preview 404, asleep, errors and access removed', () => {
    for (const p of [notFoundPage(ctx), previewNotFoundPage(ctx), asleepPage(ctx), errorPage(ctx, 502, 'Bad <gateway>', 'x & y'), accessRemovedPage(ctx)]) expectScriptless(p);
    expect(notFoundPage(ctx).status).toBe(404);
    expect(asleepPage(ctx).status).toBe(503);
    expect(asleepPage(ctx).headers['retry-after']).toBe('60');
    expect(previewNotFoundPage(ctx).body).not.toContain('href');
    expect(errorPage(ctx, 502, 'Bad <gateway>', 'x & y').body).toContain('Bad &lt;gateway&gt;');
    expect(notFoundPage({ publicUrl: 'http://hlg.localhost:1' }).headers['strict-transport-security']).toBeUndefined();
  });
});

describe('the landing page (spec §13.14 The landing page)', () => {
  const P = 'https://halugraph.com';
  const H = '0123456789abcdef';
  const H2 = 'fedcba9876543210';
  const OG = { url: `${P}/_/og/editor-${H}.png`, url2x: `${P}/_/og/editor-${H2}.png` };
  const V = '0.7.0-abc1234';
  const lctx = (auth: 'github' | 'password' | undefined, og: LandingContext['og'] = OG): LandingContext => ({ publicUrl: P, ...(auth ? { auth } : {}), version: V, og });
  const headOf = (body: string) => body.slice(body.indexOf('<head>'), body.indexOf('</head>'));
  const bodyOf = (body: string) => body.slice(body.indexOf('<body>'));

  it('where the site publishes (spec §13.13), "how 3" says so; elsewhere it does not', () => {
    const how3 = (publish: boolean | undefined) => /<li><strong>Compile\.<\/strong> ([^<]*)<\/li>/.exec(landingPage({ ...lctx('github'), ...(publish === undefined ? {} : { publish }) }).body)![1];
    expect(how3(true)).toBe('Your agent writes the code and builds the app; the Preview shows it at once, and Publish puts it online for everyone.');
    expect(how3(false)).toBe('Your agent writes the code and builds the app; the Preview shows it at once.');
    expect(how3(undefined)).toBe(how3(false));
  });

  it('(sign-up) while it is open, "Have a CD-Key? Sign up" stands under the button instead of the note; else not a byte changes', () => {
    const plain = landingPage(lctx('password')).body;
    const open = landingPage({ ...lctx('password'), signupOpen: true });
    expectPublicPage(open);
    expect(open.body).toContain('rel="nofollow">Sign in</a> <span class="signup">Have a CD-Key? <a href="/_/signup" rel="nofollow">Sign up</a></span></p>');
    expect(open.body).not.toContain('For invited users only.');
    expect(plain).not.toContain('.signup');
    expect(landingPage({ ...lctx('password'), signupOpen: false }).body).toBe(plain);
    expect(landingPage({ ...lctx('github'), signupOpen: true }).body).toBe(landingPage(lctx('github')).body);
  });

  it.each(['github', 'password'] as const)('%s: every text of the spec\'s table, escaped, in document order', (auth) => {
    const p = landingPage(lctx(auth));
    expectPublicPage(p);
    const t = LANDING_TEXT[auth];
    const order = [
      '<header class="top"><a class="brand" href="/">',
      '<main>',
      `<h1>${escapeHtml(SITE_TITLE)}</h1>`,
      `<p class="lede">${escapeHtml(t.lede)}</p>`,
      `<p class="cta"><a class="button" href="/_/auth/login?return=%2F" rel="nofollow">${escapeHtml(t.signIn)}</a> <span class="muted">${escapeHtml(t.signInNote)}</span></p>`,
      '<img class="shot" ',
      `<section class="how"><h2>${escapeHtml(t.howTitle)}</h2><ol>`,
      ...t.how.map((h) => `<li><strong>${escapeHtml(h.term)}</strong> ${escapeHtml(h.text)}</li>`),
      `<section class="workspace"><h2>${escapeHtml(t.workspaceTitle)}</h2><p>${escapeHtml(t.workspace)}</p></section>`,
      '</main>',
      `<footer><p class="muted">${escapeHtml(t.notice)}</p><p class="muted">halugraph ${V}</p></footer>`,
    ];
    let at = 0;
    for (const piece of order) {
      const i = p.body.indexOf(piece, at);
      expect(i, piece).toBeGreaterThanOrEqual(at);
      at = i + piece.length;
    }
    expect(p.body).toContain(`<title>${escapeHtml(SITE_TITLE)}</title>`);
    // the brand link holds the mark (hidden from screen readers) and the name; it is not a heading
    expect(p.body).toMatch(/<a class="brand" href="\/"><svg [^>]*aria-hidden="true"[^>]*>[\s\S]*?<\/svg><span>halugraph<\/span><\/a>/);
    // the operator and backup notice is kept
    expect(p.body).toMatch(/operator \(root\)/);
    expect(p.body).toContain('halugraph.com keeps no backups — Push or Download .zip is your backup.');
    expect(p.headers['strict-transport-security']).toBe('max-age=31536000; includeSubDomains');
  });

  it.each(['github', 'password'] as const)('%s: one <h1> (with "halugraph"), no other heading names halugraph; exactly one sign-in link, rel="nofollow"', (auth) => {
    const p = landingPage(lctx(auth));
    const headings = [...p.body.matchAll(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi)];
    expect(headings.filter((h) => h[1] === '1')).toHaveLength(1);
    expect(headings.filter((h) => /halugraph/i.test(h[2])).map((h) => h[1])).toEqual(['1']);
    expect(p.body.split('href="/_/auth/login?return=%2F"')).toHaveLength(2);
    expect(p.body).toContain(`href="/_/auth/login?return=%2F" rel="nofollow">${auth === 'password' ? 'Sign in' : 'Sign in with GitHub'}</a>`);
    // the e2e tests find the link by its name: no other link's name contains it
    const links = [...bodyOf(p.body).matchAll(/<a\b[^>]*>([\s\S]*?)<\/a>/gi)].map((m) => m[1].replace(/<[^>]*>/g, ''));
    expect(links.filter((l) => l.includes('Sign in'))).toHaveLength(1);
  });

  it('the head: charset, viewport, the title, the share tags (verbatim, absolute URLs), the JSON-LD, one <style>', () => {
    const p = landingPage(lctx('github'));
    const head = headOf(p.body);
    expect(head).toMatch(/^<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<title>/);
    expect(head).toContain(`</title>\n${shareTags({ publicUrl: P, ogImageUrl: OG.url, page: 'landing' })}\n<script type="application/ld+json">${jsonLd({ publicUrl: P, version: V, ogImageUrl: OG.url })}</script>\n<style>`);
    expect(head.match(/<style>/g)).toHaveLength(1);
    expect(head).toContain(`<meta property="og:image" content="${OG.url}">`);
    expect(head).toContain('<link rel="canonical" href="https://halugraph.com/">');
    // the share tags name the 1× picture only
    expect(head).not.toContain(H2);
  });

  it('the picture: the 1× URL, its box reserved (1200 × 630), the alt, fetchpriority; srcset / sizes only with a 2× picture', () => {
    const one = landingPage(lctx('github', { url: OG.url }));
    expect(one.body).toContain(`<img class="shot" src="${OG.url}" width="1200" height="630" alt="${escapeHtml(OG_IMAGE_ALT)}" fetchpriority="high">`);
    expect(/<img\b[^>]*>/.exec(one.body)![0]).not.toMatch(/srcset|sizes=/);
    expect(one.body).not.toContain('srcset');
    const two = landingPage(lctx('github'));
    expect(two.body).toContain(
      `<img class="shot" src="${OG.url}" srcset="${OG.url} 1200w, ${OG.url2x} 2400w" sizes="(min-width: 70rem) 68rem, calc(100vw - 2rem)" width="1200" height="630" alt="${escapeHtml(OG_IMAGE_ALT)}" fetchpriority="high">`,
    );
    // the box keeps its size before the pixels arrive: the attributes, an aspect ratio and the editor's background
    expect(two.body).toMatch(/\.shot \{[^}]*aspect-ratio: 1200 \/ 630;[^}]*\}/);
    expect(two.body).toMatch(/\.shot \{[^}]*height: auto;[^}]*\}/);
    expect(two.body).toMatch(/\.shot \{[^}]*background: #1f1f1f;[^}]*\}/);
  });

  it('without a picture: no <img>, no image tags, twitter:card summary, no image in the JSON-LD', () => {
    const p = landingPage(lctx('github', null));
    expectPublicPage(p);
    expect(p.body).not.toMatch(/<img|og:image|twitter:image|"image"|"screenshot"|\/_\/og\//);
    expect(p.body).toContain('<meta name="twitter:card" content="summary">');
    expect(headOf(p.body)).toContain(shareTags({ publicUrl: P, ogImageUrl: null, page: 'landing' }));
  });

  it('password mode never says GitHub (the page, the tags, the JSON-LD); GitHub mode does on its link and workspace text', () => {
    for (const og of [OG, null]) expect(landingPage(lctx('password', og)).body).not.toMatch(/GitHub/i);
    expect(landingPage(lctx(undefined)).body).toContain('>Sign in with GitHub</a>');
    expect(landingPage(lctx('github')).body).toContain('your own GitHub repository');
  });

  it('every interpolated value is escaped: the version, the picture URLs, a public URL with a quote', () => {
    const p = landingPage({ publicUrl: 'https://h.test/"><b>', version: '1.0.0-"<x>&', og: { url: 'https://h.test/_/og/editor-"x".png', url2x: 'https://h.test/a<b>.png' } });
    expectPublicPage(p);
    expect(p.body).not.toMatch(/"><b>|<x>|"x"|a<b>/);
    expect(p.body).toContain('<p class="muted">halugraph 1.0.0-&quot;&lt;x&gt;&amp;</p>');
    expect(p.body).toContain('src="https://h.test/_/og/editor-&quot;x&quot;.png"');
  });

  it('the style: the plain pages\' tokens in dark and light, one column below 40rem, a 1rem gutter, nothing wider than the page', () => {
    const p = landingPage(lctx('github'));
    expect(p.body).toContain(':root { color-scheme: dark light; --bg: #1e1e1e;');
    expect(p.body).toContain('@media (prefers-color-scheme: light) { :root { --bg: #fafafa;');
    expect(p.body).toMatch(/@media \(max-width: 40rem\)/);
    expect(p.body).toMatch(/max-width: 70rem;[^}]*padding: 0 1rem;|padding: 0 1rem;[^}]*max-width: 70rem;/);
  });
});

describe('(installers) the landing page with downloads (spec §13.14 The landing page, Downloads)', () => {
  const P = 'https://halugraph.com';
  const R = '0.7.0-abc1234';
  const SETUP = `/_/dl/0123456789abcdef/halugraph-${R}-windows-setup.exe`;
  const OG = { url: `${P}/_/og/editor-0123456789abcdef.png` };
  const DL: DownloadsView = {
    release: R,
    windows: { href: SETUP, size: 3_412_345 },
    installSh: `${P}/install.sh`,
    macosPreview: true,
    files: [
      { kind: 'windows-setup', name: `halugraph-${R}-windows-setup.exe`, href: SETUP, size: 3_412_345, sha256: 'a'.repeat(64) },
      { kind: 'windows', name: `halugraph-${R}-windows.tar.gz`, href: `/_/dl/1111111111111111/halugraph-${R}-windows.tar.gz`, size: 3_356_789, sha256: 'b'.repeat(64) },
      { kind: 'macos', name: `halugraph-${R}-macos.tar.gz`, href: `/_/dl/2222222222222222/halugraph-${R}-macos.tar.gz`, size: 2_101_234, sha256: 'c'.repeat(64) },
      { kind: 'linux', name: `halugraph-${R}-linux.tar.gz`, href: `/_/dl/3333333333333333/halugraph-${R}-linux.tar.gz`, size: 2_098_765, sha256: 'd'.repeat(64) },
      { kind: 'install-sh', name: 'install.sh', href: '/install.sh', size: 14_321, sha256: 'e'.repeat(64) },
    ],
  };
  const lctx = (auth: 'github' | 'password', downloads: DownloadsView | null = DL, og: LandingContext['og'] = OG): LandingContext => ({ publicUrl: P, auth, version: R, og, downloads });
  const bodyOf = (body: string) => body.slice(body.indexOf('<body>'));
  // a line may break only after the scheme and before the script's name (oneLinerPieces): never inside install.sh
  const CMD = `<code class="cmd">curl -fsSL ${P.replace('://', '://<wbr>')}<wbr>/install.sh | sh</code>`;
  const needsHtml = needsSegments()
    .map((s) => (s.href ? `<a href="${s.href}">${escapeHtml(s.text)}</a>` : escapeHtml(s.text)))
    .join('');

  it.each(['github', 'password'] as const)('%s: h1, lede, the downloads, "or", the sign-in link, the picture, how, workspace — in this order', (auth) => {
    const p = landingPage(lctx(auth));
    expect(p.status).toBe(200);
    expect(p.headers['content-security-policy']).toBe(PUBLIC_PAGE_CSP);
    expect(p.indexable).toBe(true);
    expect([...p.body.matchAll(/<script\b[^>]*>/gi)].map((m) => m[0])).toEqual(['<script type="application/ld+json">']);
    const t = LANDING_TEXT[auth];
    const order = [
      `<h1>${escapeHtml(SITE_TITLE)}</h1>`,
      `<p class="lede">${escapeHtml(t.lede)}</p>`,
      '<section class="downloads" aria-labelledby="dl">',
      `<h2 id="dl">${DOWNLOADS_TEXT.heading}</h2>`,
      '<ul class="platforms">',
      `<li class="windows"><a class="button" href="${SETUP}" download>${DOWNLOADS_TEXT.windowsButton}</a> <span class="muted">Windows 10 / 11 · 3.4 MB · installs for your user, no admin rights</span> <span class="muted">${escapeHtml(DOWNLOADS_TEXT.windowsUnsigned)}</span></li>`,
      `<li class="macos"><strong>macOS</strong> <span class="tag">${DOWNLOADS_TEXT.macosPreview}</span> ${CMD} <span class="muted">${DOWNLOADS_TEXT.macosNote}</span></li>`,
      `<li class="linux"><strong>Linux</strong> ${CMD} <span class="muted">${DOWNLOADS_TEXT.linuxNote}</span></li>`,
      '</ul>',
      `<p class="needs">${needsHtml}</p>`,
      `<p class="all"><a href="/_/download">${DOWNLOADS_TEXT.allDownloads}</a></p>`,
      '</section>',
      `<p class="or"><span>${DOWNLOADS_TEXT.or}</span></p>`,
      `<p class="cta"><a class="button" href="/_/auth/login?return=%2F" rel="nofollow">${escapeHtml(t.signIn)}</a>`,
      '<img class="shot" ',
      '<section class="how">',
      '<section class="workspace">',
      '</main>',
    ];
    let at = 0;
    for (const piece of order) {
      const i = p.body.indexOf(piece, at);
      expect(i, piece).toBeGreaterThanOrEqual(at);
      at = i + piece.length;
    }
  });

  it.each(['github', 'password'] as const)('%s: still one h1 and the only heading naming halugraph; exactly one sign-in link, and no download link named "Sign in"', (auth) => {
    const p = landingPage(lctx(auth));
    const headings = [...p.body.matchAll(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi)];
    expect(headings.filter((h) => h[1] === '1')).toHaveLength(1);
    expect(headings.filter((h) => /halugraph/i.test(h[2])).map((h) => h[1])).toEqual(['1']);
    expect(p.body.split('href="/_/auth/login?return=%2F"')).toHaveLength(2);
    const links = [...bodyOf(p.body).matchAll(/<a\b[^>]*>([\s\S]*?)<\/a>/gi)].map((m) => m[1].replace(/<[^>]*>/g, ''));
    expect(links.filter((l) => /sign in/i.test(l))).toHaveLength(1);
  });

  it('the Windows button is the hashed path with `download`; the three platforms in the fixed order; nothing highlighted', () => {
    const p = landingPage(lctx('github'));
    const lis = [...p.body.matchAll(/<li class="([a-z]+)"/g)].map((m) => m[1]);
    expect(lis).toEqual(['windows', 'macos', 'linux']);
    expect(p.body).toContain(`<a class="button" href="${SETUP}" download>`);
    const section = p.body.slice(p.body.indexOf('<section class="downloads"'), p.body.indexOf('</section>', p.body.indexOf('<section class="downloads"')));
    expect(section).not.toMatch(/class="[^"]*\b(this|current|active|highlight|primary|label)\b|aria-current/i);
    // the only "your computer" is the heading (r1's highlighted "your computer" label is gone)
    expect(section.match(/your computer/gi)).toHaveLength(1);
    // the one-liner is the same for macOS and Linux, on <P>
    expect(section.split(CMD)).toHaveLength(3);
  });

  it('macOS carries its preview tag while macosPreview; without it, no tag', () => {
    expect(landingPage(lctx('github')).body).toContain(`<strong>macOS</strong> <span class="tag">preview — not yet tested on a Mac</span>`);
    const p = landingPage(lctx('github', { ...DL, macosPreview: false }));
    expect(p.body).toContain(`<li class="macos"><strong>macOS</strong> ${CMD}`);
    expect(p.body).not.toContain('class="tag"');
  });

  it('the needs line links every dependency to its official page, in the table\'s order', () => {
    const p = landingPage(lctx('github'));
    const needs = /<p class="needs">([\s\S]*?)<\/p>/.exec(p.body)![1];
    expect([...needs.matchAll(/<a href="([^"]+)">([^<]+)<\/a>/g)].map((m) => [m[2], m[1]])).toEqual(DESKTOP_DEPENDENCIES.map((d) => [d.name, d.url]));
    expect(needs.replace(/<[^>]*>/g, '')).toBe(DOWNLOADS_TEXT.needs);
  });

  it('without downloads: no section, no "or", no download words — the page as before', () => {
    for (const auth of ['github', 'password'] as const) {
      const p = landingPage(lctx(auth, null));
      expect(p.body).not.toMatch(/class="downloads"|class="or"|\/_\/dl\/|install\.sh|\/_\/download/);
      expect(p.body).not.toContain(DOWNLOADS_TEXT.heading);
      expect(landingPage({ publicUrl: P, auth, version: R, og: OG }).body).toBe(p.body);
    }
  });

  it('password mode never says GitHub, with downloads too', () => {
    for (const og of [OG, null]) expect(landingPage(lctx('password', DL, og)).body).not.toMatch(/GitHub/i);
  });

  it('every interpolated value is escaped: the href, the size, the script URL', () => {
    const p = landingPage({ ...lctx('github'), publicUrl: 'https://h.test/"><b>', downloads: { ...DL, windows: { href: '/_/dl/x"><i>/a.exe', size: 1 }, installSh: 'https://h.test/"><u>/install.sh' } });
    expect(p.body).not.toMatch(/"><[biu]>/);
    expect(p.body).toContain('href="/_/dl/x&quot;&gt;&lt;i&gt;/a.exe"');
    expect(p.body).toContain('curl -fsSL https://h.test/&quot;&gt;&lt;u&gt;/install.sh | sh');
    expect(p.body).toContain('Windows 10 / 11 · 0.0 MB · ');
  });

  it('the style: three platforms in a row from 56rem, stacked below; the one-liner wraps anywhere and selects as a whole; a muted pill; the "or" line', () => {
    const p = landingPage(lctx('github'));
    expect(p.body).toMatch(/@media \(min-width: 56rem\) \{[^}]*\.platforms \{[^}]*grid-template-columns: repeat\(3, minmax\(0, 1fr\)\)/);
    expect(p.body).toMatch(/code\.cmd \{[^}]*overflow-wrap: anywhere;[^}]*\}/);
    expect(p.body).toMatch(/code\.cmd \{[^}]*user-select: all;[^}]*\}/);
    expect(p.body).toMatch(/\.tag \{[^}]*border-radius: 999px;[^}]*\}/);
    expect(p.body).toMatch(/\.or::before, \.or::after \{[^}]*border-top: 1px solid var\(--line\);[^}]*\}/);
    expect(p.body).toMatch(/\.or \{[^}]*color: var\(--muted\);[^}]*\}/);
  });
});

describe('(installers) the downloads page /_/download (spec §13.14 Downloads)', () => {
  const P = 'https://halugraph.com';
  const R = '0.7.0-abc1234';
  const SETUP = `/_/dl/0123456789abcdef/halugraph-${R}-windows-setup.exe`;
  const DL: DownloadsView = {
    release: R,
    windows: { href: SETUP, size: 3_412_345 },
    installSh: `${P}/install.sh`,
    macosPreview: true,
    files: [
      { kind: 'windows-setup', name: `halugraph-${R}-windows-setup.exe`, href: SETUP, size: 3_412_345, sha256: 'a'.repeat(64) },
      { kind: 'windows', name: `halugraph-${R}-windows.tar.gz`, href: `/_/dl/1111111111111111/halugraph-${R}-windows.tar.gz`, size: 3_356_789, sha256: 'b'.repeat(64) },
      { kind: 'macos', name: `halugraph-${R}-macos.tar.gz`, href: `/_/dl/2222222222222222/halugraph-${R}-macos.tar.gz`, size: 2_101_234, sha256: 'c'.repeat(64) },
      { kind: 'linux', name: `halugraph-${R}-linux.tar.gz`, href: `/_/dl/3333333333333333/halugraph-${R}-linux.tar.gz`, size: 2_098_765, sha256: 'd'.repeat(64) },
      { kind: 'install-sh', name: 'install.sh', href: '/install.sh', size: 14_321, sha256: 'e'.repeat(64) },
    ],
  };
  const dctx = (auth: 'github' | 'password' = 'github') => ({ publicUrl: P, auth, version: R, og: null, downloads: DL });

  it('a plain public page: no script, PUBLIC_PAGE_CSP over plainPageHeaders (noindex, no-store), its title', () => {
    const p = downloadsPage(dctx());
    expect(p.status).toBe(200);
    expect(p.headers).toEqual({ ...plainPageHeaders({ publicUrl: P }), 'content-security-policy': PUBLIC_PAGE_CSP, 'content-type': 'text/html; charset=utf-8' });
    expect(p.headers['x-robots-tag']).toBe('noindex, nofollow');
    expect(p.headers['cache-control']).toBe('no-store');
    expect(p.indexable).toBeFalsy();
    expect(p.body).not.toMatch(/<script|javascript:|\son[a-z]+\s*=/i);
    expect(p.body).not.toMatch(/@import|@font-face|url\(|<link\b[^>]*rel="stylesheet"/i);
    expect(p.body).toMatch(/^<!doctype html>\n<html lang="en">/);
    expect(p.body).toContain('<meta name="robots" content="noindex">');
    expect(p.body).toContain(`<title>${DOWNLOADS_TEXT.pageTitle}</title>`);
  });

  it('in order: the header, the h1, the downloads (no h2), what it needs, updates, uninstall, the files, what the checksums protect, the footer', () => {
    const p = downloadsPage(dctx());
    const order = [
      '<header class="top"><a class="brand" href="/">',
      `<h1>${DOWNLOADS_TEXT.pageTitle}</h1>`,
      '<section class="downloads">',
      '<ul class="platforms">',
      `<a class="button" href="${SETUP}" download>${DOWNLOADS_TEXT.windowsButton}</a>`,
      `<p class="needs">`,
      '</section>',
      // C-F2: what Windows and the browser say about an installer that is not code-signed, before anything else
      `<h2>${DOWNLOADS_TEXT.warningsHeading}</h2>`,
      `<p>${escapeHtml(DOWNLOADS_TEXT.warningsBrowser)}</p>`,
      `<p>${escapeHtml(DOWNLOADS_TEXT.warningsSmartScreen)}</p>`,
      `<p>${escapeHtml(DOWNLOADS_TEXT.warningsSac)}</p>`,
      `<h2>${DOWNLOADS_TEXT.needsHeading}</h2>`,
      `<h2>${DOWNLOADS_TEXT.updatesHeading}</h2>`,
      `<p>${escapeHtml(DOWNLOADS_TEXT.updatesText)}</p>`,
      `<h2>${DOWNLOADS_TEXT.uninstallHeading}</h2>`,
      `<p>${escapeHtml(DOWNLOADS_TEXT.uninstallWindows)}</p>`,
      `<p>${escapeHtml(DOWNLOADS_TEXT.uninstallPosix)}</p>`,
      `<p>${escapeHtml(DOWNLOADS_TEXT.uninstallKeep)}</p>`,
      `<h2>Files of ${R}</h2>`,
      `<h2>${DOWNLOADS_TEXT.checksHeading}</h2>`,
      `<p>${escapeHtml(DOWNLOADS_TEXT.checksText)}</p>`,
      '</main>',
      `<footer><p class="muted">${escapeHtml(LANDING_TEXT.github.notice)}</p><p class="muted">halugraph ${R}</p></footer>`,
    ];
    let at = 0;
    for (const piece of order) {
      const i = p.body.indexOf(piece, at);
      expect(i, piece).toBeGreaterThanOrEqual(at);
      at = i + piece.length;
    }
    // the section has no h2 of its own, and no "or" / sign-in link here
    expect(p.body).not.toContain(DOWNLOADS_TEXT.heading);
    expect(p.body).not.toMatch(/class="or"|\/_\/auth\/login/);
    expect(p.body.match(/<h1>/g)).toHaveLength(1);
  });

  it('what it needs: every row of spec §14.2 — the label, why, the official link — and the OS notes', () => {
    const p = downloadsPage(dctx());
    const table = /<table class="deps">([\s\S]*?)<\/table>/.exec(p.body)![1];
    const rows = [...table.matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map((m) => m[1]);
    expect(rows).toHaveLength(DESKTOP_DEPENDENCIES.length);
    DESKTOP_DEPENDENCIES.forEach((d, i) => {
      expect(rows[i]).toContain(`<th scope="row">${escapeHtml(dependencyLabel(d))}</th>`);
      expect(rows[i]).toContain(escapeHtml(d.why));
      expect(rows[i]).toContain(`<a href="${d.url}">`);
      for (const note of Object.values(d.os)) expect(rows[i]).toContain(escapeHtml(note.note));
    });
    expect(table).toContain('<a href="https://git-scm.com/downloads/win">');
  });

  it('the files: each name a link, its size, all 64 hex digits of its SHA-256; install.sh with "view the script"', () => {
    const p = downloadsPage(dctx());
    const table = /<table class="files">([\s\S]*?)<\/table>/.exec(p.body)![1];
    const rows = [...table.matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map((m) => m[1]);
    expect(rows).toHaveLength(5);
    for (const [i, f] of DL.files.entries()) {
      expect(rows[i]).toContain(f.sha256);
      if (f.kind === 'install-sh') expect(rows[i]).toContain(`<code>install.sh</code> <a href="/install.sh">${DOWNLOADS_TEXT.viewScript}</a>`);
      else expect(rows[i]).toContain(`<a href="${f.href}" download>${f.name}</a>`);
    }
    expect(rows.map((r) => /<td class="size">([^<]+)<\/td>/.exec(r)![1])).toEqual(['3.4 MB', '3.4 MB', '2.1 MB', '2.1 MB', '14 KB']);
  });

  it('password mode never says GitHub; every value is escaped', () => {
    expect(downloadsPage(dctx('password')).body).not.toMatch(/GitHub/i);
    const p = downloadsPage({ ...dctx(), version: '1<x>', downloads: { ...DL, release: 'r"<y>', files: [{ ...DL.files[0], name: 'a<b>.exe', href: '/x"y' }] } });
    expect(p.body).not.toMatch(/<x>|<y>|a<b>|"y"/);
    expect(p.body).toContain('Files of r&quot;&lt;y&gt;');
  });
});

describe('preview access pages (spec §13.7 Preview access: Pages and answers)', () => {
  const scriptless = (p: Page) => {
    expect(p.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(p.body).not.toMatch(/<script|javascript:|\son[a-z]+\s*=/i);
  };
  const onPreviewHost = (p: Page) => {
    scriptless(p);
    expect(p.headers['content-security-policy']).toBe(previewPageCsp(ctx.publicUrl));
    expect(p.headers['x-frame-options']).toBeUndefined();
    expect(p.headers['cache-control']).toBe('private, no-store');
    expect(p.headers['referrer-policy']).toBe('no-referrer');
    expect(p.headers['cross-origin-resource-policy']).toBe('same-origin');
    expect(p.headers['x-robots-tag']).toBe('noindex, nofollow');
  };
  const onMainSite = (p: Page) => {
    scriptless(p);
    expect(p.headers['content-security-policy']).toBe(HANDOFF_PAGE_CSP);
    expect(p.headers['x-frame-options']).toBe('SAMEORIGIN');
    expect(p.headers['cache-control']).toBe('private, no-store');
    expect(p.headers['referrer-policy']).toBe('no-referrer');
  };
  const A = 'aaaaaaaaaaaaaaaa';
  const B = 'bbbbbbbbbbbbbbbb';
  const handoff = (id: string) => `https://halugraph.com/_/preview-handoff?id=${id}&h=${'h'.repeat(43)}&r=%2Fpreview%2Flatest%2F`;

  it('401 "Open this preview from halugraph": the link, and for agents the local preview address — or, without one, a restart; the same for every id but the link', () => {
    const a = previewSignInPage(ctx, handoff(A));
    onPreviewHost(a);
    expect(a.status).toBe(401);
    expect(a.body).toContain('<title>Open this preview from halugraph</title>');
    expect(a.body).toContain(`href="${handoff(A).replace(/&/g, '&amp;')}">Open this preview</a>`);
    expect(a.body).toContain('<code>hosted.localPreviewBaseUrl</code>');
    expect(a.body).toMatch(/Inside a halugraph workspace, use the project’s local preview address/);
    // an agent of a workspace still on an older image: its project server publishes no such address
    expect(a.body).toContain('If the project has no such address, its workspace runs an older halugraph: ask the project’s owner to restart the workspace (Restart workspace).');
    // the words the user docs quote (src/ui/panels/docs/cloud.test.ts) are the page's own
    expect(a.body).toContain(`<title>${PREVIEW_PAGE_TEXT.signInTitle}</title>`);
    expect(a.body).toContain(`>${PREVIEW_PAGE_TEXT.signInLink}</a>`);
    expect(a.body).toContain(PREVIEW_PAGE_TEXT.agentLocal);
    expect(a.body).toContain(PREVIEW_PAGE_TEXT.agentRestart);
    expect(a.body.replaceAll(A, B)).toBe(previewSignInPage(ctx, handoff(B)).body);
    expect(previewSignInPage(ctx, '/x"><b>').body).toContain('href="/x&quot;&gt;&lt;b&gt;"');
  });
  it('403 "This preview could not be opened": Try again (same frame) and Open in a new tab (noopener), both to r; escaped', () => {
    const p = previewDeniedPage(ctx, '/preview/latest/?a=1&b=2');
    onPreviewHost(p);
    expect(p.status).toBe(403);
    expect(p.body).toContain('<title>This preview could not be opened</title>');
    expect(p.body).toContain('<a class="button" href="/preview/latest/?a=1&amp;b=2">Try again</a>');
    expect(p.body).toContain('<a href="/preview/latest/?a=1&amp;b=2" target="_blank" rel="noopener">Open in a new tab</a>');
    expect(p.body).not.toMatch(/target="_top"|target="_parent"/);
    expect(p.body).toContain(`<title>${PREVIEW_PAGE_TEXT.deniedTitle}</title>`);
    expect(p.body).toContain(`>${PREVIEW_PAGE_TEXT.tryAgain}</a>`);
    expect(p.body).toContain(`>${PREVIEW_PAGE_TEXT.newTab}</a>`);
    expect(previewDeniedPage(ctx, '/"x').body).toContain('href="/&quot;x"');
  });
  it('the main site\'s frame page "Opening the preview…": 401, a link to the plain preview URL in a new tab; framed by the UI only', () => {
    const plain = `https://${A}.halugraph-preview.com/preview/latest/`;
    const p = handoffFramePage(ctx, plain);
    onMainSite(p);
    expect(p.status).toBe(401);
    expect(p.body).toContain('<title>Opening the preview…</title>');
    expect(p.body).toContain(`<a href="${plain}" target="_blank" rel="noopener">open it in a new tab</a>`);
    expect(p.body.replaceAll(A, B)).toBe(handoffFramePage(ctx, plain.replace(A, B)).body);
  });
  it('the existing preview-host pages become frameable by the public origin; the hand-off\'s own pages by the main site only', () => {
    for (const p of [previewNotFoundPage(ctx), asleepPage(ctx), errorPage(ctx, 429, 'Too many requests', 'Slow down a little.'), errorPage(ctx, 405, 'Not allowed', 'x', { allow: 'GET, HEAD' })]) {
      const q = asPreviewPage(ctx, p);
      onPreviewHost(q);
      expect([q.status, q.body]).toEqual([p.status, p.body]);
    }
    expect(asPreviewPage(ctx, asleepPage(ctx)).headers['retry-after']).toBe('60');
    expect(asPreviewPage(ctx, errorPage(ctx, 405, 'Not allowed', 'x', { allow: 'GET, HEAD' })).headers.allow).toBe('GET, HEAD');
    for (const p of [previewNotFoundPage(ctx), accessRemovedPage(ctx), errorPage(ctx, 400, 'Bad request', 'x')]) {
      const q = asHandoffPage(ctx, p);
      onMainSite(q);
      expect([q.status, q.body]).toEqual([p.status, p.body]);
    }
    expect(previewNotFoundPage(ctx).body).toContain(`<p>${PREVIEW_PAGE_TEXT.notFound}</p>`);
    expect(asleepPage(ctx).body).toContain(`<title>${PREVIEW_PAGE_TEXT.asleep}</title>`);
    // the hand-off's 404 is the preview host's 404 (the same body: nothing tells them apart)
    expect(asHandoffPage(ctx, previewNotFoundPage(ctx)).body).toBe(asPreviewPage(ctx, previewNotFoundPage(ctx)).body);
    // the plain pages themselves stay unframeable
    expect(previewNotFoundPage(ctx).headers['x-frame-options']).toBe('DENY');
    expect(previewNotFoundPage(ctx).headers['content-security-policy']).toBe(PLAIN_PAGE_CSP);
  });
});

describe('the gateway\'s pages on a published site\'s host (spec §13.13 Headers)', () => {
  /** A site host's own page: no script, the site host's headers (never X-Robots-Tag), the footer link to public_url. */
  function onSiteHost(p: Page, cache: 'no-store' | 'no-cache' = 'no-store'): void {
    expect(p.headers['content-security-policy']).toBe(PLAIN_PAGE_CSP);
    expect(p.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(p.headers['cache-control']).toBe(cache);
    expect(p.headers['x-frame-options']).toBe('DENY');
    expect(p.headers['referrer-policy']).toBe('strict-origin-when-cross-origin');
    expect(p.headers['cross-origin-resource-policy']).toBe('same-origin');
    expect(p.headers['strict-transport-security']).toBe('max-age=31536000');
    expect(p.headers['x-robots-tag']).toBeUndefined();
    expect(p.headers['set-cookie']).toBeUndefined();
    expect(p.body).not.toMatch(/<script|javascript:|\son[a-z]+\s*=/i);
    expect(p.body).toMatch(/^<!doctype html>/);
    // the only link into halugraph.com: the small footer
    expect(p.body).toContain(`<footer><a href="https://halugraph.com/">${SITE_PAGE_TEXT.footer}</a></footer>`);
    expect(p.body.match(/halugraph\.com/g)).toHaveLength(1);
  }

  it('the 404 page: the same bytes every time, "Not found — there is nothing at this address."', () => {
    const p = siteNotFoundPage(ctx);
    onSiteHost(p);
    expect(p.status).toBe(404);
    expect(p.body).toContain(`<h1>${SITE_PAGE_TEXT.notFound}</h1>`);
    expect(siteNotFoundPage(ctx).body).toBe(p.body);
    expect(siteNotFoundPage({ publicUrl: 'http://hlg.localhost:4321' }).headers['strict-transport-security']).toBeUndefined();
  });

  it('the user index without an artist: "Published projects by <login>", links /<slug>/ in slug order, no-cache, clears cookies, indexable', () => {
    const p = siteIndexPage(ctx, 'skmp', ['neon-synth', 'drums', 'a-b']);
    onSiteHost(p, 'no-cache');
    expect(p.status).toBe(200);
    expect(p.headers['clear-site-data']).toBe('"cookies"');
    expect(p.body).toContain('<title>Published projects by skmp</title>');
    expect([...p.body.matchAll(/<a href="(\/[^"]*)">/g)].map((m) => m[1])).toEqual(['/a-b/', '/drums/', '/neon-synth/']);
    expect(p.body).not.toContain('noindex');
    expect(siteIndexPage(ctx, 'x<y', ['a"b']).body).toContain('x&lt;y');
    expect(siteIndexPage(ctx, 'x<y', ['a"b']).body).toContain('href="/a&quot;b/"');
  });

  it('(featured) the user index with an artist: "Published projects by <shown name>" (isolated), the homepage link under it', () => {
    const p = siteIndexPage(ctx, 'skmp', ['drums'], { shownName: 'Ann Lee', homepage: 'https://ann.example.net/works/2026' });
    onSiteHost(p, 'no-cache');
    expect(SITE_PAGE_TEXT.indexTitle('Ann Lee')).toBe('Published projects by Ann Lee');
    expect(p.body).toContain('<title>Published projects by Ann Lee</title>');
    expect(p.body).toContain('<h1>Published projects by <bdi dir="auto">Ann Lee</bdi></h1>');
    expect(p.body).toContain('<p class="homepage"><a href="https://ann.example.net/works/2026" rel="noopener nofollow ugc" target="_blank">ann.example.net/works/2026</a></p>');
    // the homepage comes right under the heading, before the links
    expect(p.body.indexOf('class="homepage"')).toBeLessThan(p.body.indexOf('href="/drums/"'));
  });

  it('(featured) the index escapes the name and keeps `$` sequences; an http (or any non-https) homepage is dropped', () => {
    const name = "</title><script>x</script> $`$'$&$1 & \"q\"";
    const p = siteIndexPage(ctx, 'skmp', ['a'], { shownName: name, homepage: 'http://ann.example.net/' });
    expect(p.body).not.toContain('<script>');
    expect(p.body).toContain(`<title>Published projects by ${escapeHtml(name)}</title>`);
    expect(p.body).toContain(`<h1>Published projects by <bdi dir="auto">${escapeHtml(name)}</bdi></h1>`);
    expect(p.body).not.toContain('ann.example.net');
    for (const bad of ['javascript:alert(1)', 'https://u:p@ann.example.net/', 'data:text/html,x', 'not a url']) {
      expect(siteIndexPage(ctx, 'skmp', ['a'], { shownName: 'Ann', homepage: bad }).body, bad).not.toContain('class="homepage"');
    }
    // the 404 page and the error pages are unchanged by an odd `$` in a title or a message
    const e = siteErrorPage(ctx, 400, "A $` $' $& title", "x $' y");
    expect(e.body).toContain("<h1>A $` $&#39; $&amp; title</h1>");
    expect(e.body).toContain('<p>x $&#39; y</p>');
  });

  it('(featured) with the apex origin, the site host\'s pages may be framed by the Featured page (frame-ancestors <A>), still DENY', () => {
    const apexCtx = { ...ctx, apex: 'https://halugraph.cc' };
    for (const p of [siteNotFoundPage(apexCtx), siteIndexPage(apexCtx, 'skmp', ['a']), siteErrorPage(apexCtx, 503, 'Busy', 'x')]) {
      expect(p.headers['content-security-policy']).toBe(PLAIN_PAGE_CSP.replace("frame-ancestors 'none'", 'frame-ancestors https://halugraph.cc'));
      expect(p.headers['x-frame-options']).toBe('DENY');
    }
    // the bytes do not change with the context: the 404 page is the same for every miss
    expect(siteNotFoundPage(apexCtx).body).toBe(siteNotFoundPage(ctx).body);
  });

  it('400, 403, 405, 429 and 503: the error, extra headers kept, noindex in the page', () => {
    for (const status of [400, 403, 405, 429, 503] as const) {
      const p = siteErrorPage(ctx, status, 'A <title>', 'x & y', status === 503 ? { 'retry-after': '60' } : {});
      onSiteHost(p);
      expect(p.status).toBe(status);
      expect(p.body).toContain('A &lt;title&gt;');
      expect(p.body).toContain('x &amp; y');
      expect(p.body).toContain('<meta name="robots" content="noindex">');
    }
    expect(siteErrorPage(ctx, 405, 'Not allowed', 'x', { allow: 'GET, HEAD' }).headers.allow).toBe('GET, HEAD');
  });
});
