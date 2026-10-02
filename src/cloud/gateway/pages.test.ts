import { WorkspaceUnavailable } from '../contracts';
import { PLAIN_PAGE_CSP } from './csp';
import { accessRemovedPage, asleepPage, errorPage, landingPage, notFoundPage, previewNotFoundPage, startingPage, tooManyProjectsPage, workspaceUnavailablePage, type Page } from './pages';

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
