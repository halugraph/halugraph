import {
  cloudPlatformProblem,
  diskRefusal,
  formatGb,
  HOST_LOW_ERROR,
  HOST_LOW_HINT,
  WORKSPACE_FULL_HINT,
  isValidBranchName,
  isValidLogin,
  isValidPreviewId,
  isValidSlug,
  newBranchName,
  normalizeLogin,
  parseCloudPath,
  previewHostId,
  publishHostOf,
  publishLoginProblem,
  RESERVED_PUBLISH_LOGINS,
  siteOriginOf,
  slugProblem,
  usageLevel,
} from './cloudNames';
import { makeRng } from './testHelpers';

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

describe('the disk refusal (spec §13.5; agent compiles: the gateway and the project server word it alike)', () => {
  const GIB = 1024 ** 3;
  const full = (usedBytes: number, quotaBytes: number) => diskRefusal({ level: 'full', usedBytes, quotaBytes, hostLow: false });

  it('formats sizes in GiB with at most one decimal', () => {
    expect(formatGb(50 * GIB)).toBe('50');
    expect(formatGb(49.2 * GIB)).toBe('49.2');
    expect(formatGb(49.96 * GIB)).toBe('50');
    expect(formatGb(0.05 * GIB)).toBe('0.1');
    expect(formatGb(0)).toBe('0');
  });
  it('a full volume → 507 with the numbers, the hint of spec §13.5 (exact text)', () => {
    expect(full(49.2 * GIB, 50 * GIB)).toEqual({
      status: 507,
      error: 'your workspace is full (49.2 of 50 GB)',
      hint: 'Delete old compiles (Compiles panel) or projects (dashboard), or empty the trash.',
    });
    expect(WORKSPACE_FULL_HINT).toBe('Delete old compiles (Compiles panel) or projects (dashboard), or empty the trash.');
  });
  it('the host low on disk → 507 with the host text, before the volume (exact text)', () => {
    const host = { status: 507, error: 'halugraph.com is low on disk space', hint: 'The administrator has been told. Saving still works; uploads, compiles and new projects wait until there is room.' };
    expect(HOST_LOW_ERROR).toBe(host.error);
    expect(HOST_LOW_HINT).toBe(host.hint);
    for (const level of ['ok', 'warn', 'critical', 'full'] as const) {
      expect(diskRefusal({ level, usedBytes: 49.5 * GIB, quotaBytes: 50 * GIB, hostLow: true })).toEqual(host);
    }
  });
  it.each(['ok', 'warn', 'critical'] as const)('%s → allowed (null)', (level) => {
    expect(diskRefusal({ level, usedBytes: 49 * GIB, quotaBytes: 50 * GIB, hostLow: false })).toBeNull();
  });
  it('a fresh object each time (a caller may change it)', () => {
    const a = full(1, 2)!;
    a.error = 'changed';
    expect(full(1, 2)!.error).toBe('your workspace is full (0 of 0 GB)');
  });
});

describe('publish logins (spec §13.13 Logins)', () => {
  const D = 'halugraph.cc';
  const sentence = (login: string, why: string) => `You can't publish: your login “${login}” can't be a web address on ${D} — ${why}.`;

  it('the reserved names are exactly those of §13.13, sorted and unique', () => {
    expect(RESERVED_PUBLISH_LOGINS).toEqual([
      'account', 'accounts', 'admin', 'administrator', 'api', 'app', 'assets', 'auth', 'autoconfig', 'autodiscover', 'billing', 'blog',
      'cdn', 'dashboard', 'dev', 'dns', 'docs', 'doctor', 'email', 'ftp', 'github', 'help', 'id', 'imap', 'isatap', 'localhost', 'login',
      'mail', 'mta-sts', 'mx', 'ns', 'ns1', 'ns2', 'ns3', 'ns4', 'oauth', 'origin', 'pop', 'pop3', 'portal', 'preview', 'publish', 'root',
      'secure', 'security', 'sftp', 'sign-in', 'signin', 'smtp', 'ssh', 'sso', 'static', 'status', 'support', 'test', 'verify', 'webmail',
      'wpad', 'www',
    ]);
    const sorted = [...RESERVED_PUBLISH_LOGINS].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    expect(RESERVED_PUBLISH_LOGINS).toEqual(sorted);
    expect(new Set(RESERVED_PUBLISH_LOGINS).size).toBe(RESERVED_PUBLISH_LOGINS.length);
    expect(Object.isFrozen(RESERVED_PUBLISH_LOGINS)).toBe(true);
  });

  it.each(['skmp', 'some-artist', 'a', 'a-b-c', 'x1', 'abc-d', 'ab-c', 'a'.repeat(39), 'hlgx', 'xhlg', 'hlg2', 'my-hlgteam', 'hal-ugraph', 'docs2', 'wwww'])(
    '%j can publish',
    (login) => {
      expect(publishLoginProblem(login, D)).toBeNull();
    },
  );

  it('letter case does not matter: the login is taken in lower case', () => {
    expect(publishLoginProblem('SKMP', D)).toBeNull();
    expect(publishLoginProblem('Admin', D)).toBe(sentence('admin', '“admin” is reserved on halugraph.cc'));
    expect(publishLoginProblem('My_Name', D)).toBe(sentence('my_name', 'it contains “_”, which a web address cannot hold'));
  });

  it('each rule of the table, with its sentence', () => {
    expect(publishLoginProblem('octocat_acme', D)).toBe(sentence('octocat_acme', 'it contains “_”, which a web address cannot hold'));
    expect(publishLoginProblem('_unbound-42', D)).toBe(sentence('_unbound-42', 'it contains “_”, which a web address cannot hold'));
    expect(publishLoginProblem('old-', D)).toBe(sentence('old-', 'it ends with a hyphen'));
    expect(publishLoginProblem('ab--x', D)).toBe(sentence('ab--x', 'it has hyphens in the third and fourth places, which web addresses reserve'));
    expect(publishLoginProblem('xn--80ak6aa92e', D)).toBe(sentence('xn--80ak6aa92e', 'it has hyphens in the third and fourth places, which web addresses reserve'));
    expect(publishLoginProblem('www', D)).toBe(sentence('www', '“www” is reserved on halugraph.cc'));
  });

  it('the order of the table: “_” before the hyphen rules before reserved names', () => {
    expect(publishLoginProblem('ab--_x', D)).toMatch(/contains “_”/);
    expect(publishLoginProblem('admin-', D)).toMatch(/ends with a hyphen/);
    expect(publishLoginProblem('hl--g', D)).toMatch(/third and fourth/);
    expect(publishLoginProblem('hlg--', D)).toMatch(/ends with a hyphen/);
  });

  it('only the third and fourth places: other double hyphens are fine (GitHub still has such logins)', () => {
    expect(publishLoginProblem('a--b', D)).toBeNull();
    expect(publishLoginProblem('abcd--e', D)).toBeNull();
    expect(publishLoginProblem('abc--d', D)).toBeNull();
    expect(publishLoginProblem('zz--d', D)).toMatch(/third and fourth/);
  });

  it('every reserved name is refused, and nothing else of the same shape', () => {
    for (const name of RESERVED_PUBLISH_LOGINS) expect(publishLoginProblem(name, D), name).toBe(sentence(name, `“${name}” is reserved on halugraph.cc`));
    for (const name of RESERVED_PUBLISH_LOGINS) expect(publishLoginProblem(`${name}x`, D), `${name}x`).toBeNull();
  });

  it('“halugraph” anywhere and “hlg” as a hyphen-separated part are reserved', () => {
    for (const login of ['halugraph', 'halugraph-team', 'myhalugraph', 'xhalugraphx', 'the-halugraph-fan', 'hlg', 'hlg-team', 'my-hlg', 'a-hlg-b']) {
      expect(publishLoginProblem(login, D), login).toBe(sentence(login, `“${login}” is reserved on halugraph.cc`));
    }
    for (const login of ['hlgteam', 'myhlg', 'hlg2', 'h-lg', 'halu-graph']) expect(publishLoginProblem(login, D), login).toBeNull();
  });

  it('longer than 63 characters (cannot happen with LOGIN_RE today; given directly)', () => {
    expect(publishLoginProblem('a'.repeat(63), D)).toBeNull();
    expect(publishLoginProblem('a'.repeat(64), D)).toBe(sentence('a'.repeat(64), 'it is longer than 63 characters'));
  });

  it('input no login can hold is refused too, and never echoed raw (a guard for the function’s own input)', () => {
    expect(publishLoginProblem('', D)).toBe(sentence('', 'it is empty'));
    expect(publishLoginProblem('-a', D)).toBe(sentence('-a', 'it starts with a hyphen'));
    const odd = publishLoginProblem('a.b', D)!;
    expect(odd).toBe(sentence('a?b', 'it contains characters a web address cannot hold'));
    const hostile = publishLoginProblem('a\u202eb\u0000c', D)!;
    expect(hostile).not.toMatch(/[\u0000-\u001f\u202e]/);
    expect(publishLoginProblem('x'.repeat(500), D)!.length).toBeLessThan(250);
  });

  it('the publish domain is shown in lower case without a trailing dot', () => {
    expect(publishLoginProblem('www', 'HALUGRAPH.cc.')).toBe(sentence('www', '“www” is reserved on halugraph.cc'));
    expect(publishLoginProblem('skmp', 'hlgpub.localhost')).toBeNull();
  });
});

describe('publish hosts (spec §13.13 Host names)', () => {
  const D = 'halugraph.cc';
  it('the apex and www.', () => {
    expect(publishHostOf('halugraph.cc', D)).toEqual({ kind: 'apex' });
    expect(publishHostOf('HALUGRAPH.CC:443', D)).toEqual({ kind: 'apex' });
    expect(publishHostOf('halugraph.cc.', D)).toEqual({ kind: 'apex' });
    expect(publishHostOf('www.halugraph.cc', D)).toEqual({ kind: 'www' });
    expect(publishHostOf('WWW.Halugraph.cc.:8443', D)).toEqual({ kind: 'www' });
  });
  it('one label in front: a user host (case and a port ignored; a trailing dot reported)', () => {
    expect(publishHostOf('skmp.halugraph.cc', D)).toEqual({ kind: 'user', label: 'skmp', trailingDot: false });
    expect(publishHostOf(' SKMP.Halugraph.CC:443 ', D)).toEqual({ kind: 'user', label: 'skmp', trailingDot: false });
    expect(publishHostOf('skmp.halugraph.cc.', D)).toEqual({ kind: 'user', label: 'skmp', trailingDot: true });
    expect(publishHostOf('skmp.halugraph.cc.:443', D)).toEqual({ kind: 'user', label: 'skmp', trailingDot: true });
    expect(publishHostOf('alice.hlgpub.localhost:31234', 'hlgpub.localhost')).toEqual({ kind: 'user', label: 'alice', trailingDot: false });
    expect(publishHostOf('skmp.halugraph.cc', 'halugraph.cc.')).toEqual({ kind: 'user', label: 'skmp', trailingDot: false });
  });
  it('labels the login rules refuse are still user hosts (serving answers them with the 404 page)', () => {
    expect(publishHostOf('_unbound-4.halugraph.cc', D)).toEqual({ kind: 'user', label: '_unbound-4', trailingDot: false });
    expect(publishHostOf('doctor.halugraph.cc', D)).toEqual({ kind: 'user', label: 'doctor', trailingDot: false });
    expect(publishHostOf('xn--80ak6aa92e.halugraph.cc', D)).toEqual({ kind: 'user', label: 'xn--80ak6aa92e', trailingDot: false });
    expect(publishHostOf(`${'a'.repeat(63)}.halugraph.cc`, D)).toEqual({ kind: 'user', label: 'a'.repeat(63), trailingDot: false });
  });
  it.each([
    'a.b.halugraph.cc', // two labels deep → 421
    'a.www.halugraph.cc',
    'halugraph.com',
    'skmp.halugraph.com',
    'skmp.evilhalugraph.cc',
    'skmp.halugraph.cc.evil.com',
    '.halugraph.cc',
    'skmp..halugraph.cc',
    'skmp.halugraph.cc..',
    'sk mp.halugraph.cc',
    'sk%41.halugraph.cc',
    'ské.halugraph.cc',
    `${'a'.repeat(64)}.halugraph.cc`,
    'skmp.halugraph.cc:x',
    'skmp.halugraph.cc:123456',
    'skmp.halugraph.cc:',
    '[::1]:443',
    '[::1]',
    '127.0.0.1',
    '',
  ])('%j is no publish host', (host) => {
    expect(publishHostOf(host, D)).toBeNull();
  });
  it('an empty publish domain matches nothing', () => {
    expect(publishHostOf('skmp.', '')).toBeNull();
    expect(publishHostOf('', '')).toBeNull();
  });
  it('a host that is not the preview domain’s and not the public host’s — seeded fuzz never throws and never returns a dotted label', () => {
    const seed = 0x5eed13;
    const rng = makeRng(seed);
    const alphabet = 'aZ0-_.:[]%. é\u0000\u202e';
    for (let i = 0; i < 2000; i++) {
      const n = rng.int(12);
      let left = '';
      for (let j = 0; j < n; j++) left += rng.pick([...alphabet]);
      const host = rng.chance(0.5) ? `${left}.halugraph.cc` : left;
      const r = publishHostOf(host, D);
      if (r?.kind === 'user') {
        expect(r.label, `seed ${seed}: ${JSON.stringify(host)}`).toMatch(/^[a-z0-9_-]{1,63}$/);
      }
    }
  });
});

describe('site origins (spec §13.13: the preview port rule, the scheme of public_url)', () => {
  it('https in production, no port', () => {
    expect(siteOriginOf('https://halugraph.com', 'halugraph.cc', null, 'skmp')).toBe('https://skmp.halugraph.cc');
    expect(siteOriginOf('https://halugraph.com/', 'HALUGRAPH.CC.', null, 'SKMP')).toBe('https://skmp.halugraph.cc');
  });
  it('development: http and the gateway port (preview_port)', () => {
    expect(siteOriginOf('http://hlg.localhost:31234', 'hlgpub.localhost', 31234, 'alice')).toBe('http://alice.hlgpub.localhost:31234');
    expect(siteOriginOf('HTTP://hlg.localhost:31234', 'hlgpub.localhost', 0, 'alice')).toBe('http://alice.hlgpub.localhost');
  });
});
