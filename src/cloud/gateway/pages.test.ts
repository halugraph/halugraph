import { WorkspaceUnavailable } from '../contracts';
import { HANDOFF_PAGE_CSP, PLAIN_PAGE_CSP, previewPageCsp } from './csp';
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
  startingPage,
  tooManyProjectsPage,
  workspaceUnavailablePage,
  type Page,
} from './pages';

const ctx = { publicUrl: 'https://halugraph.com' };

function expectScriptless(p: Page): void {
  expect(p.headers['content-security-policy']).toBe(PLAIN_PAGE_CSP);
  expect(p.headers['content-type']).toBe('text/html; charset=utf-8');
  expect(p.headers['cache-control']).toBe('no-store');
  expect(p.body).not.toMatch(/<script|javascript:|\son[a-z]+\s*=/i);
  expect(p.body).toMatch(/^<!doctype html>/);
}

describe('server-rendered pages (no script)', () => {
  it('landing: sign in, operator access and no backups', () => {
    const p = landingPage(ctx);
    expectScriptless(p);
    expect(p.status).toBe(200);
    expect(p.body).toContain('href="/_/auth/login?return=%2F"');
    expect(p.body).toMatch(/operator \(root\)/);
    expect(p.body).toMatch(/Push is your backup/);
    expect(p.headers['strict-transport-security']).toBeDefined();
  });
  it('landing with auth: password: "Sign in", no GitHub anywhere; the access-removed page says "This account"', () => {
    const pw = { ...ctx, auth: 'password' as const };
    const p = landingPage(pw);
    expectScriptless(p);
    expect(p.body).toContain('<a class="button" href="/_/auth/login?return=%2F">Sign in</a>');
    expect(p.body).not.toMatch(/GitHub/);
    expect(landingPage(ctx).body).toContain('>Sign in with GitHub</a>');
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
