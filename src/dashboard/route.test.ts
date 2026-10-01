import { authorizeUrl, newRepoUrl, routeOf, signInUrl, targetFromSearch } from './route';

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
