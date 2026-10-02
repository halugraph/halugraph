import { makeRng } from '../shared/testHelpers';
import { isTemplatePlaceholder, MAX_TEMPLATE_URL, templateRepoProblem } from './templateRepo';

const https = { allowHttp: false };
const dev = { allowHttp: true };

describe('templateRepoProblem (spec §13.8 New project from a template: the URL rule)', () => {
  it.each([
    'https://github.com/acme/haluworld.git',
    'https://github.com/acme/haluworld',
    'https://git.example.org/group/sub/group/repo.git',
    'https://git.example.org:8443/repo.git',
    'https://bücher.example/a/b.git',
    'https://203.0.113.9/a.git',
    'https://[2001:db8::1]:443/a.git',
    'https://github.com/a/b%20c.git',
  ])('https: %s is fine', (url) => {
    expect(templateRepoProblem(url, https)).toBeNull();
    expect(templateRepoProblem(url, dev)).toBeNull();
  });

  it.each(['http://127.0.0.1:4000/templates/haluworld.git', 'http://localhost/x.git', 'http://git.localhost:9/x.git', 'http://[::1]:8080/x.git', 'http://127.9.9.9/a/b'])(
    'http on a loopback host with allowHttp: %s is fine, without it refused',
    (url) => {
      expect(templateRepoProblem(url, dev)).toBeNull();
      expect(templateRepoProblem(url, https)).toBe('is plain http, which is allowed only for a loopback host with insecure_dev: true (development)');
    },
  );

  it.each(['http://github.com/a/b.git', 'http://10.0.0.1/a.git', 'http://localhost.evil.example/a.git', 'http://0.0.0.0/a.git'])('http on another host is refused even with allowHttp: %s', (url) => {
    expect(templateRepoProblem(url, dev)).toBe('is plain http, which is allowed only for a loopback host with insecure_dev: true (development)');
  });

  it.each([
    'ssh://git@github.com/a/b.git',
    'git://github.com/a/b.git',
    'file:///srv/git/a.git',
    'ext::sh -c touch% /tmp/pwned',
    'ext::git-remote-x',
    'git@github.com:a/b.git',
    '/abs/path/repo.git',
    './relative.git',
    'HTTPS://github.com/a/b.git',
    'Https://github.com/a/b.git',
    'ftp://example.org/a.git',
    'github.com/a/b.git',
    'fd::17',
    'https:/github.com/a/b.git',
    'https:github.com/a/b.git',
  ])('not https: %s', (url) => {
    expect(templateRepoProblem(url, dev), url).toMatch(/^(must be an https:\/\/ git URL|contains a space or a control character)$/);
  });

  it('a space or a control character (before anything else)', () => {
    for (const url of ['https://github.com/a b.git', 'https://github.com/a\tb.git', 'https://github.com/a\u0000.git', 'https://github.com/a\u007f.git', 'https://github.com/a\n.git', 'https://github.com/a b.git', ' https://github.com/a.git', 'https://github.com/a.git ']) {
      expect(templateRepoProblem(url, https), JSON.stringify(url)).toBe('contains a space or a control character');
    }
  });

  it('credentials, a query or a fragment', () => {
    expect(templateRepoProblem('https://user:pw@github.com/a/b.git', https)).toBe('must not contain credentials');
    expect(templateRepoProblem('https://token@github.com/a/b.git', https)).toBe('must not contain credentials');
    expect(templateRepoProblem('https://@github.com/a/b.git', https)).toBe('must not contain credentials');
    expect(templateRepoProblem('http://localhost@evil.example/a.git', dev)).toBe('must not contain credentials');
    expect(templateRepoProblem('https://github.com/a/b.git?x=1', https)).toBe('must not have a query or fragment');
    expect(templateRepoProblem('https://github.com/a/b.git?', https)).toBe('must not have a query or fragment');
    expect(templateRepoProblem('https://github.com/a/b.git#main', https)).toBe('must not have a query or fragment');
    expect(templateRepoProblem('https://github.com/a/b.git#', https)).toBe('must not have a query or fragment');
  });

  it('no repository path', () => {
    for (const url of ['https://github.com', 'https://github.com/', 'http://127.0.0.1:4000/']) {
      expect(templateRepoProblem(url, dev), url).toBe('must name a repository (a path such as /owner/repo.git)');
    }
  });

  it('a host that starts with "-" (also percent-encoded: git decodes it)', () => {
    expect(templateRepoProblem('https://-oProxyCommand=x/a.git', https)).toBe('has a host that starts with "-"');
    expect(templateRepoProblem('https://%2DoProxyCommand=x/a.git', https)).toMatch(/^(has a host that starts with "-"|is not a URL)$/);
    expect(templateRepoProblem('https://%2doProxyCommand/a.git', https)).toMatch(/^(has a host that starts with "-"|is not a URL)$/);
    expect(templateRepoProblem('https://-x.example/a.git', https)).toBe('has a host that starts with "-"');
  });

  it('not a URL', () => {
    for (const url of ['https://', 'https://[::1/a.git', 'https://exa mple', 'https://host:99999/a.git', 'https://host\\evil/a.git', '']) {
      expect(templateRepoProblem(url, https), JSON.stringify(url)).toMatch(/^(is not a URL|contains a space or a control character|must be an https:\/\/ git URL)$/);
    }
    expect(templateRepoProblem('https://host:99999/a.git', https)).toBe('is not a URL');
    expect(templateRepoProblem('https://host\\evil/a.git', https)).toBe('is not a URL');
    expect(templateRepoProblem('', https)).toBe('must be an https:// git URL');
  });

  it('the placeholder of the shipped example (checked before the URL rules: a URL parser percent-encodes "<")', () => {
    expect(templateRepoProblem('https://github.com/<owner>/haluworld.git', https)).toBe('still holds a placeholder (<…>)');
    expect(templateRepoProblem('https://github.com/owner>/haluworld.git', https)).toBe('still holds a placeholder (<…>)');
    expect(templateRepoProblem('<repo>', https)).toBe('still holds a placeholder (<…>)');
    expect(isTemplatePlaceholder('https://github.com/<owner>/haluworld.git')).toBe(true);
    expect(isTemplatePlaceholder('https://github.com/>')).toBe(true);
    expect(isTemplatePlaceholder('https://github.com/acme/haluworld.git')).toBe(false);
  });

  it('at most 2048 characters (checked first)', () => {
    const base = 'https://github.com/a/';
    const fits = base + 'x'.repeat(MAX_TEMPLATE_URL - base.length);
    expect(fits).toHaveLength(2048);
    expect(templateRepoProblem(fits, https)).toBeNull();
    expect(templateRepoProblem(`${fits}y`, https)).toBe('is too long (at most 2048 characters)');
    expect(templateRepoProblem(`${fits} <`, https)).toBe('is too long (at most 2048 characters)');
  });

  it('never throws on any text (a seeded walk over odd characters)', () => {
    const alphabet = ['h', 't', 'p', 's', ':', '/', '@', '%', '2', 'D', '-', '[', ']', '?', '#', '.', '\\', 'é', '<', '\u0000', ' ', 'x', 'g', 'i'];
    const seed = 12345;
    const rng = makeRng(seed);
    for (let i = 0; i < 3000; i++) {
      let s = rng.chance(0.5) ? 'https://' : '';
      const n = rng.int(30);
      for (let j = 0; j < n; j++) s += rng.pick(alphabet);
      const p = templateRepoProblem(s, dev);
      expect(p === null || typeof p === 'string', `seed ${seed}, step ${i}: ${JSON.stringify(s)}`).toBe(true);
      if (p === null) {
        // whatever passes is an https:// (or loopback http://) URL a URL parser takes, without credentials, query or fragment
        expect(s.startsWith('https://') || s.startsWith('http://'), `seed ${seed}: ${s}`).toBe(true);
        expect(s, `seed ${seed}`).not.toMatch(/[\s<>?#\\]/);
        expect(s.slice(s.indexOf('//') + 2).split('/')[0], `seed ${seed}: ${s}`).not.toContain('@');
      }
    }
  });
});
