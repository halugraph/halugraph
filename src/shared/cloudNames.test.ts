import {
  cloudPlatformProblem,
  isValidBranchName,
  isValidLogin,
  isValidPreviewId,
  isValidSlug,
  newBranchName,
  normalizeLogin,
  parseCloudPath,
  previewHostId,
  slugProblem,
  usageLevel,
} from './cloudNames';

describe('slugs (spec §13.2)', () => {
  it.each(['a', 'my-synth', 'x1', 'a'.repeat(40), '0-0'])('accepts %s', (s) => {
    expect(isValidSlug(s)).toBe(true);
    expect(slugProblem(s)).toBeNull();
  });
  it.each(['', '-a', 'a-', 'A', 'my_synth', 'a.b', 'a'.repeat(41), 'con', 'nul', 'com1', 'lpt9', 'é', 'a b', '_'])('refuses %j', (s) => {
    expect(isValidSlug(s)).toBe(false);
    expect(slugProblem(s)).not.toBeNull();
  });
});

describe('logins', () => {
  it('normalizes to lower case', () => {
    expect(normalizeLogin('SKMP')).toBe('skmp');
    expect(normalizeLogin('Some-Artist')).toBe('some-artist');
    expect(normalizeLogin('octocat_acme')).toBe('octocat_acme');
  });
  it.each(['', '_', '-a', 'a b', 'a/b', 'a'.repeat(40), 'a__b', 'a_', '_a', 'ä', 'a.b'])('refuses %j', (s) => {
    expect(isValidLogin(s)).toBe(false);
  });
  it('accepts legacy forms GitHub still has (trailing or double hyphen)', () => {
    expect(isValidLogin('old-')).toBe(true);
    expect(isValidLogin('a--b')).toBe(true);
    expect(isValidLogin('a'.repeat(39))).toBe(true);
  });
});

describe('preview hosts (spec §13.7)', () => {
  const id = 'abcdefghijklmn23';
  it('accepts exactly one base32 label in front of the preview domain', () => {
    expect(isValidPreviewId(id)).toBe(true);
    expect(previewHostId(`${id}.halugraph-preview.com`, 'halugraph-preview.com')).toBe(id);
    expect(previewHostId(`${id.toUpperCase()}.Halugraph-Preview.COM:443`, 'halugraph-preview.com')).toBe(id);
    expect(previewHostId(`${id}.halugraph-preview.com.`, 'halugraph-preview.com.')).toBe(id);
    expect(previewHostId(`${id}.hlgpv.localhost:31234`, 'hlgpv.localhost')).toBe(id);
  });
  it.each([
    'halugraph-preview.com',
    'x.halugraph-preview.com',
    'abcdefghijklmn01.halugraph-preview.com', // 0 and 1 are not base32
    'abcdefghijklmn234.halugraph-preview.com',
    'a.abcdefghijklmn23.halugraph-preview.com',
    'abcdefghijklmn23.evil-halugraph-preview.com',
    'abcdefghijklmn23.halugraph-preview.com.evil.com',
    'abcdefghijklmn23.halugraph-preview.com:x',
    '[::1]:80',
    '',
  ])('refuses %j', (host) => {
    expect(previewHostId(host, 'halugraph-preview.com')).toBeNull();
  });
  it('refuses an empty preview domain', () => {
    expect(previewHostId(`${id}.`, '')).toBeNull();
  });
});

describe('branch names (git check-ref-format --branch, spec §13.8)', () => {
  it.each(['main', 'feature/x', 'halugraph/20261001-0930', 'a.b', 'v1', 'ü', 'a-b_c'])('accepts %j', (b) => {
    expect(isValidBranchName(b)).toBe(true);
  });
  it.each([
    '', '-f', '+main', 'x:main', 'a..b', 'a b', 'a~1', 'a^', 'a?', 'a*', 'a[', 'a\\b', '/a', 'a/', 'a//b', 'a.', '.a', 'a/.b',
    'a.lock', 'a/b.lock/c', 'a@{1}', '@', 'HEAD', 'a\u0001', 'a\u007f', 'x'.repeat(201),
  ])('refuses %j', (b) => {
    expect(isValidBranchName(b)).toBe(false);
  });
  it('names the new branch in UTC', () => {
    expect(newBranchName(new Date(Date.UTC(2026, 9, 1, 9, 5)))).toBe('halugraph/20261001-0905');
    expect(isValidBranchName(newBranchName(new Date(Date.UTC(2026, 0, 2, 23, 59))))).toBe(true);
  });
});

describe('parseCloudPath (spec §13.2)', () => {
  it('routes the root, the gateway, dashboards and projects', () => {
    expect(parseCloudPath('/')).toEqual({ kind: 'root' });
    expect(parseCloudPath('/_')).toEqual({ kind: 'gateway', rest: '' });
    expect(parseCloudPath('/_/api/me')).toEqual({ kind: 'gateway', rest: '/api/me' });
    expect(parseCloudPath('/skmp/')).toEqual({ kind: 'dashboard', login: 'skmp' });
    expect(parseCloudPath('/skmp/my-synth/')).toEqual({ kind: 'project', login: 'skmp', slug: 'my-synth', rest: '/' });
    expect(parseCloudPath('/skmp/my-synth/api/state')).toEqual({ kind: 'project', login: 'skmp', slug: 'my-synth', rest: '/api/state' });
    expect(parseCloudPath('/skmp/my-synth/api/assets/a%20b.png')).toEqual({
      kind: 'project', login: 'skmp', slug: 'my-synth', rest: '/api/assets/a%20b.png',
    });
  });
  it('redirects to lower case and to the slash form', () => {
    expect(parseCloudPath('/skmp')).toEqual({ kind: 'redirect', location: '/skmp/' });
    expect(parseCloudPath('/SKMP')).toEqual({ kind: 'redirect', location: '/skmp/' });
    expect(parseCloudPath('/SKMP/my-synth/api')).toEqual({ kind: 'redirect', location: '/skmp/my-synth/api' });
    expect(parseCloudPath('/skmp/my-synth')).toEqual({ kind: 'redirect', location: '/skmp/my-synth/' });
    expect(parseCloudPath('/skmp/My-Synth/x')).toEqual({ kind: 'redirect', location: '/skmp/my-synth/x' });
  });
  it.each(['/%2e%2e/x', '/skmp/..', '/skmp/%2E/', '/a%2fb/x', '/skmp/a%5Cb', '/skmp/a\\b', '/sk%00mp/', '//skmp/', '/skmp//x', 'skmp/'])(
    'refuses %j with 400',
    (p) => {
      expect(parseCloudPath(p).kind).toBe('bad-request');
    },
  );
  it.each(['/-x/', '/a b/', '/%73kmp/', '/skmp/-bad/', '/skmp/con/', '/ä/'])('answers %j with 404', (p) => {
    expect(parseCloudPath(p)).toEqual({ kind: 'not-found' });
  });
  it('passes deeper segments on raw (the project server checks them)', () => {
    expect(parseCloudPath('/skmp/p/a/%2e%2e/b')).toEqual({ kind: 'project', login: 'skmp', slug: 'p', rest: '/a/%2e%2e/b' });
  });
});

describe('platform and usage', () => {
  it('runs on Linux (and macOS for the process backend) only', () => {
    expect(cloudPlatformProblem('linux')).toBeNull();
    expect(cloudPlatformProblem('darwin')).toBeNull();
    expect(cloudPlatformProblem('win32')).toBe('halugraph-cloud: cloud mode runs on Linux only (spec §13)');
  });
  it('maps ratios to levels', () => {
    expect(usageLevel(0)).toBe('ok');
    expect(usageLevel(0.7999)).toBe('ok');
    expect(usageLevel(0.8)).toBe('warn');
    expect(usageLevel(0.95)).toBe('critical');
    expect(usageLevel(0.98)).toBe('full');
    expect(usageLevel(1.5)).toBe('full');
    expect(usageLevel(Number.NaN)).toBe('full');
  });
});
