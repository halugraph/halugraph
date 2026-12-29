import { safeReturnPath } from '../cloud/auth/loginRecords';
import { PREVIEW_HANDOFF_PATH } from '../shared/cloudApi';
import { targetPickerUrl } from '../cloud/gateway/gitRoutes';
import { assistantRedirect, authorizeUrl, newRepoUrl, requestFromSearch, returnFromSearch, routeOf, safeRedirect, signInUrl, SIGN_IN_PAGE_PATH,
  SIGN_UP_PAGE_PATH,
  withReturn, targetFromSearch } from './route';

describe('routeOf (spec §13.2: the dashboard is /<login>/, the admin page /_/admin/)', () => {
  it('reads the dashboard login from /<login>/', () => {
    expect(routeOf('/skmp/')).toEqual({ kind: 'dashboard', login: 'skmp' });
    expect(routeOf('/some-artist/')).toEqual({ kind: 'dashboard', login: 'some-artist' });
    expect(routeOf('/acme_ent/')).toEqual({ kind: 'dashboard', login: 'acme_ent' });
    expect(routeOf('/skmp')).toEqual({ kind: 'dashboard', login: 'skmp' });
  });

  it('lower-cases a login (the gateway 301s, but a page served anyway still works)', () => {
    expect(routeOf('/SKMP/')).toEqual({ kind: 'dashboard', login: 'skmp' });
  });

  it('knows the admin page with and without the trailing slash', () => {
    expect(routeOf('/_/admin/')).toEqual({ kind: 'admin' });
    expect(routeOf('/_/admin')).toEqual({ kind: 'admin' });
    expect(routeOf('/_/admin/index.html')).toEqual({ kind: 'admin' });
  });

  it('refuses everything else (other gateway paths, deeper paths, invalid logins, encodings)', () => {
    for (const p of ['/', '', '/_/', '/_/dash/', '/_/administrator/', '/skmp/my-synth/', '/-bad/', '/a--b/x', '/%73kmp/', '/ünï/', '/skmp//', '//skmp/']) {
      expect(routeOf(p), p).toEqual({ kind: 'unknown' });
    }
  });
});

describe('targetFromSearch (the push target deep link /<login>/?target=<slug>)', () => {
  it('returns a valid slug only', () => {
    expect(targetFromSearch('?target=my-synth')).toBe('my-synth');
    expect(targetFromSearch('target=my-synth')).toBe('my-synth');
    expect(targetFromSearch('?x=1&target=a1')).toBe('a1');
    expect(targetFromSearch('')).toBeNull();
    expect(targetFromSearch('?target=')).toBeNull();
    expect(targetFromSearch('?target=../etc')).toBeNull();
    expect(targetFromSearch('?target=CON')).toBeNull();
    expect(targetFromSearch('?target=con')).toBeNull(); // a Windows device name is never a slug
    expect(targetFromSearch('?target=My-Synth')).toBeNull();
  });
});

describe('sign-in and GitHub links', () => {
  it('signInUrl encodes the return path (spec §13.3: /_/auth/login?return=<path>)', () => {
    expect(signInUrl('/skmp/')).toBe('/_/auth/login?return=%2Fskmp%2F');
    expect(signInUrl('/skmp/?target=a b')).toBe('/_/auth/login?return=%2Fskmp%2F%3Ftarget%3Da%20b');
    expect(signInUrl('/_/admin/')).toBe('/_/auth/login?return=%2F_%2Fadmin%2F');
  });

  it('signInUrl never passes a protocol-relative or foreign return (falls back to /)', () => {
    expect(signInUrl('//evil.example/')).toBe('/_/auth/login?return=%2F');
    expect(signInUrl('/\\evil.example/')).toBe('/_/auth/login?return=%2F');
    expect(signInUrl('https://evil.example/')).toBe('/_/auth/login?return=%2F');
    expect(signInUrl('/a\nb')).toBe('/_/auth/login?return=%2F');
  });

  it('authorizeUrl comes back to the target picker of one project', () => {
    expect(authorizeUrl('skmp', 'my-synth')).toBe('/_/auth/login?return=%2Fskmp%2F%3Ftarget%3Dmy-synth');
    expect(authorizeUrl('skmp', null)).toBe('/_/auth/login?return=%2Fskmp%2F');
  });

  it('newRepoUrl uses the GitHub web origin of the install link (the fake GitHub in development)', () => {
    expect(newRepoUrl('https://github.com/apps/halugraph/installations/new', 'my-synth', 'skmp')).toBe(
      'https://github.com/new?name=my-synth&owner=skmp&visibility=private',
    );
    expect(newRepoUrl('http://127.0.0.1:4100/apps/halugraph/installations/new', 'a1', 'bob')).toBe('http://127.0.0.1:4100/new?name=a1&owner=bob&visibility=private');
    expect(newRepoUrl('not a url', 'a1', 'bob')).toBe('https://github.com/new?name=a1&owner=bob&visibility=private');
    expect(newRepoUrl('javascript:alert(1)', 'a1', 'bob')).toBe('https://github.com/new?name=a1&owner=bob&visibility=private');
  });
});

describe('the push target deep link survives the gateway (spec §13.8 "Target")', () => {
  it("the gateway's GitRemoteInfo.github.targetUrl opens the picker of that project", () => {
    for (const [publicUrl, slug] of [
      ['https://halugraph.com', 'my-synth'],
      ['https://halugraph.com/', 'a1'],
      ['http://hlg.localhost:4321', 'x'.repeat(40)],
    ]) {
      const u = new URL(targetPickerUrl(publicUrl, 'skmp', slug));
      expect(u.origin).toBe(new URL(publicUrl).origin);
      expect(routeOf(u.pathname)).toEqual({ kind: 'dashboard', login: 'skmp' });
      expect(targetFromSearch(u.search)).toBe(slug);
    }
  });

  it("the GitHub re-authorization comes back to the same picker through the gateway's return check", () => {
    for (const slug of ['my-synth', 'a1', 'x'.repeat(40)]) {
      const signIn = new URL(authorizeUrl('skmp', slug), 'https://halugraph.com');
      expect(signIn.pathname).toBe('/_/auth/login');
      const back = safeReturnPath(signIn.searchParams.get('return')); // what the callback redirects to
      expect(back).toBe(`/skmp/?target=${slug}`);
      const u = new URL(back, 'https://halugraph.com');
      expect(routeOf(u.pathname)).toEqual({ kind: 'dashboard', login: 'skmp' });
      expect(targetFromSearch(u.search)).toBe(slug);
    }
  });

  it('a sign-in that started on the deep link (a 401) comes back to it as well', () => {
    const signIn = new URL(signInUrl('/skmp/?target=my-synth'), 'https://halugraph.com');
    expect(safeReturnPath(signIn.searchParams.get('return'))).toBe('/skmp/?target=my-synth');
  });
});

/** *(M7, auth: password, spec §13.3)* The sign-in page `/_/signin?return=<path>` and where it may send the browser. */
describe('the password sign-in page', () => {
  it('routeOf knows /_/signin (with and without the trailing slash) and nothing deeper', () => {
    expect(SIGN_IN_PAGE_PATH).toBe('/_/signin');
    expect(routeOf('/_/signin')).toEqual({ kind: 'signin' });
    expect(routeOf('/_/signin/')).toEqual({ kind: 'signin' });
    for (const p of ['/_/signin/x', '/_/signinx', '/_/sign-in', '/_/SIGNIN']) expect(routeOf(p), p).toEqual({ kind: 'unknown' });
  });

  it('(sign-up) routeOf knows /_/signup, no return leads there, and the two pages hand the return on', () => {
    expect(routeOf('/_/signup')).toEqual({ kind: 'signup' });
    expect(routeOf('/_/signup/')).toEqual({ kind: 'signup' });
    for (const p of ['/_/signup/x', '/_/signups', '/_/sign-up']) expect(routeOf(p), p).toEqual({ kind: 'unknown' });
    for (const bad of ['/_/signup', '/_/signup/', '/_/SIGNUP?return=/x']) expect(safeRedirect(bad), bad).toBe('/');
    expect(withReturn(SIGN_UP_PAGE_PATH, null)).toBe('/_/signup');
    expect(withReturn(SIGN_UP_PAGE_PATH, '/alice/?target=x')).toBe('/_/signup?return=%2Falice%2F%3Ftarget%3Dx');
  });

  it('returnFromSearch reads a same-site return path, else null', () => {
    expect(returnFromSearch('?return=%2Falice%2Fmy-synth%2F')).toBe('/alice/my-synth/');
    expect(returnFromSearch('?return=%2Falice%2F%3Ftarget%3Dideas')).toBe('/alice/?target=ideas');
    for (const q of ['', '?return=', '?return=%2F%2Fevil.example%2F', '?return=https%3A%2F%2Fevil.example%2F', '?return=%2F%5Cevil', '?return=%2Fa%0Ab', '?return=%2F_%2Fauth%2Flogin', '?return=%2F_%2Fsignin']) {
      expect(returnFromSearch(q), q).toBeNull();
    }
  });

  it("safeRedirect keeps a same-site path and sends anything else to / (and never back to a sign-in)", () => {
    for (const ok of ['/', '/alice/', '/alice/my-synth/', '/alice/?target=ideas', '/_/admin/']) expect(safeRedirect(ok), ok).toBe(ok);
    for (const bad of ['//evil.example/', 'https://evil.example/', '/\\evil.example', 'javascript:alert(1)', '/a\nb', '/a\u007fb', '', '/_/auth/login', '/_/AUTH/callback', '/_/signin', '/_/signin/', 'x'.repeat(10)]) {
      expect(safeRedirect(bad), JSON.stringify(bad)).toBe('/');
    }
    expect(safeRedirect(undefined)).toBe('/');
    expect(safeRedirect(42)).toBe('/');
  });

  it('keeps the longest preview hand-off path unchanged (spec §13.7 Preview access: r ≤ 600, every character encoded → 1887)', () => {
    // a signed-out visitor of a preview comes back to the hand-off after signing in (/_/signin?return=<it>)
    const r = `/${'!'.repeat(599)}`;
    const handoff = `${PREVIEW_HANDOFF_PATH}?${new URLSearchParams({ id: 'abcdefghijklmnop', h: 'Zm9vYmFyYmF6cXV4cXV1eGNvcmdlZ3JhdWx0Z2Fy_-x', r }).toString()}`;
    expect(r).toHaveLength(600);
    expect(handoff).toHaveLength(87 + 3 * 600);
    expect(safeRedirect(handoff)).toBe(handoff);
    expect(safeReturnPath(handoff)).toBe(handoff);
    expect(returnFromSearch(`?${new URLSearchParams({ return: handoff }).toString()}`)).toBe(handoff);
    expect(new URLSearchParams(new URL(safeRedirect(handoff), 'https://halugraph.com').search).get('r')).toBe(r);
  });

  it("agrees with the gateway's own return check on what it keeps", () => {
    for (const raw of ['/alice/', '/alice/my-synth/', '/alice/?target=ideas', '/_/admin/', '//evil.example/', '/\\x', 'https://evil.example/', '/_/auth/login']) {
      const gateway = safeReturnPath(raw);
      expect(safeRedirect(raw), raw).toBe(gateway);
    }
  });
});

describe('the consent page (assistants, spec §13.19)', () => {
  it('is exactly /_/connect', () => {
    expect(routeOf('/_/connect')).toEqual({ kind: 'connect' });
    for (const p of ['/_/connect/', '/_/connected', '/_/Connect', '/connect/x']) expect(routeOf(p), p).toEqual({ kind: 'unknown' });
  });

  it('requestFromSearch: an id, nothing else', () => {
    expect(requestFromSearch('?request=aB3_-x')).toBe('aB3_-x');
    for (const s of ['', '?request=', '?request=a/b', '?request=a%20b', `?request=${'a'.repeat(101)}`, '?Request=abc']) expect(requestFromSearch(s), s).toBeNull();
  });

  it('assistantRedirect: only an https address of the host the page named; http only for a program on this computer', () => {
    const claude = { returnHost: 'claude.ai' };
    const good = 'https://claude.ai/api/mcp/auth_callback?code=x&state=y';
    expect(assistantRedirect(good, claude)).toBe(good);
    for (const bad of ['http://claude.ai/', 'https://claude.ai.evil.example/', 'https://claude.ai@evil.example/', 'https://bob@claude.ai/', 'https://claude.ai:8443/', 'javascript:alert(1)', '//claude.ai/', '/x', '']) expect(assistantRedirect(bad, claude), bad).toBeNull();
    const local = { returnHost: '127.0.0.1:4000', local: true as const };
    expect(assistantRedirect('http://127.0.0.1:4000/callback?code=x', local)).not.toBeNull();
    expect(assistantRedirect('http://127.0.0.1:4001/callback', local)).toBeNull();
    expect(assistantRedirect('ftp://127.0.0.1:4000/callback', local)).toBeNull();
  });
});
