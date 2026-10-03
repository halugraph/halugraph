import { escapeHtml } from '../../server/html';
import { WorkspaceUnavailable } from '../contracts';
import { HANDOFF_PAGE_CSP, PLAIN_PAGE_CSP, previewPageCsp, PUBLIC_PAGE_CSP } from './csp';
import {
  accessRemovedPage,
  asHandoffPage,
  asleepPage,
  asPreviewPage,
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

  it('the user index: "<login>\'s published projects", links /<slug>/ in slug order, no-cache, clears cookies, indexable', () => {
    const p = siteIndexPage(ctx, 'skmp', ['neon-synth', 'drums', 'a-b']);
    onSiteHost(p, 'no-cache');
    expect(p.status).toBe(200);
    expect(p.headers['clear-site-data']).toBe('"cookies"');
    expect(p.body).toContain('<title>skmp&#39;s published projects</title>');
    expect([...p.body.matchAll(/<a href="(\/[^"]*)">/g)].map((m) => m[1])).toEqual(['/a-b/', '/drums/', '/neon-synth/']);
    expect(p.body).not.toContain('noindex');
    expect(siteIndexPage(ctx, 'x<y', ['a"b']).body).toContain('x&lt;y');
    expect(siteIndexPage(ctx, 'x<y', ['a"b']).body).toContain('href="/a&quot;b/"');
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
