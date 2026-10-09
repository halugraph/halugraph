import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { makeRng } from '../../shared/testHelpers';
import type { SiteRecord, UserSites } from '../contracts';
import {
  featuredPinState,
  ifRangeAllows,
  lookupSiteFile,
  MAX_SITE_TARGET_CHARS,
  MAX_SITE_TARGET_SEGMENTS,
  parseRange,
  parseSiteTarget,
  routeSitePath,
  servedSites,
  shadowedNames,
  siteConditional,
  siteContentType,
  siteStateOf,
  type SiteTarget,
} from './siteRouting';

const ok = (raw: string): SiteTarget & { ok: true } => {
  const t = parseSiteTarget(raw);
  if (!t.ok) throw new Error(`${raw}: ${t.problem}`);
  return t;
};

describe('parseSiteTarget (spec §13.13 Serving, step 4)', () => {
  it('splits and decodes a path; the query is kept apart', () => {
    expect(ok('/')).toEqual({ ok: true, segments: [], trailingSlash: true, path: '/', query: '' });
    expect(ok('/a/b.html?x=1&y')).toEqual({ ok: true, segments: ['a', 'b.html'], trailingSlash: false, path: '/a/b.html', query: '?x=1&y' });
    expect(ok('/neon-synth/')).toEqual({ ok: true, segments: ['neon-synth'], trailingSlash: true, path: '/neon-synth/', query: '' });
    expect(ok('/a%20b/%C3%BC.png').segments).toEqual(['a b', 'ü.png']);
    expect(ok('/x?').query).toBe('?');
  });

  it('takes each segment in NFC (a request in NFD finds the NFC name)', () => {
    // "ü" as u + U+0308
    expect(ok('/u%CC%88ber.html').segments).toEqual(['über.html']);
  });

  it('refuses what browsers never send: 400 for raw non-ASCII bytes, controls, spaces, encoded slashes, dot segments, empty segments', () => {
    const bad = [
      '',
      'a/b',
      '*',
      'http://x/',
      '/a b',
      '/ü',
      '/a\tb',
      '/a\x7f',
      '/a%2Fb',
      '/a%2fb',
      '/a%5Cb',
      '/a%00b',
      '/a%0Ab',
      '/a%7F',
      '/a%C2%80', // C1
      '/a\\b',
      '/.',
      '/..',
      '/a/../b',
      '/%2e%2e/b',
      '/%2E',
      '/.well-known/x',
      '/%2ewell-known/x',
      '/a/.git/config',
      '/.env',
      '//a',
      '/a//b',
      '/%zz',
      '/%e',
      '/%C3', // a lone lead byte
      '/%C3%28', // invalid continuation
      '/%ED%A0%80', // a surrogate
      '/%C0%AF', // overlong
      '/a?ÿ',
    ];
    for (const raw of bad) expect(parseSiteTarget(raw).ok, JSON.stringify(raw)).toBe(false);
  });

  it('limits the target to 4096 characters and 64 segments', () => {
    expect(ok(`/${'a'.repeat(MAX_SITE_TARGET_CHARS - 1)}`).segments[0]).toHaveLength(MAX_SITE_TARGET_CHARS - 1);
    expect(parseSiteTarget(`/${'a'.repeat(MAX_SITE_TARGET_CHARS)}`).ok).toBe(false);
    expect(parseSiteTarget(`/${'a'.repeat(4000)}?${'q'.repeat(200)}`).ok).toBe(false);
    const segs = (n: number) => `/${Array.from({ length: n }, () => 'a').join('/')}`;
    expect(ok(segs(MAX_SITE_TARGET_SEGMENTS)).segments).toHaveLength(MAX_SITE_TARGET_SEGMENTS);
    expect(parseSiteTarget(segs(MAX_SITE_TARGET_SEGMENTS + 1)).ok).toBe(false);
    // a trailing slash is not a segment
    expect(ok(`${segs(MAX_SITE_TARGET_SEGMENTS)}/`).trailingSlash).toBe(true);
  });

  it('a seeded fuzz: an accepted target never yields a segment that is empty, dotted or holds / \\ or a control (seed 1313)', () => {
    const rng = makeRng(1313);
    const alphabet = ['a', 'Z', '.', '/', '%', '2', 'e', 'E', 'f', 'F', '5', 'c', 'C', '0', '?', '~', '-', '%2e', '%2F', '%5c', '%00', '%C3%BC', '%E2%80%AE'];
    for (let i = 0; i < 4000; i++) {
      let raw = '/';
      const n = 1 + rng.int(12);
      for (let k = 0; k < n; k++) raw += rng.pick(alphabet);
      const t = parseSiteTarget(raw);
      if (!t.ok) continue;
      for (const s of t.segments) {
        expect(s, `seed 1313, ${raw}`).not.toBe('');
        expect(s.startsWith('.'), `seed 1313, ${raw}`).toBe(false);
        expect(/[/\\\p{Cc}]/u.test(s), `seed 1313, ${raw}`).toBe(false);
        expect(s, `seed 1313, ${raw}`).toBe(s.normalize('NFC'));
      }
    }
  });
});

describe('routeSitePath (spec §13.13 Routing on a user\'s host)', () => {
  const served = new Set(['neon-synth', 'drums', 'home']);
  const route = (raw: string, defaultSlug: string | null = 'home') => routeSitePath(ok(raw), { slugs: served, defaultSlug });

  it('a published slug comes first; the rest is looked up in its snapshot', () => {
    expect(route('/neon-synth/')).toEqual({ kind: 'project', slug: 'neon-synth', rest: [], trailingSlash: true });
    expect(route('/neon-synth/assets/app.js')).toEqual({ kind: 'project', slug: 'neon-synth', rest: ['assets', 'app.js'], trailingSlash: false });
    expect(route('/drums/a/')).toEqual({ kind: 'project', slug: 'drums', rest: ['a'], trailingSlash: true });
  });

  it('/<slug> without the slash → 301 to /<slug>/ with the query kept', () => {
    expect(route('/neon-synth')).toEqual({ kind: 'redirect', location: '/neon-synth/' });
    expect(route('/neon-synth?a=1')).toEqual({ kind: 'redirect', location: '/neon-synth/?a=1' });
  });

  it('every other path goes to the default, looked up as a whole (shadowing: the slug wins, the default\'s own slug included)', () => {
    expect(route('/')).toEqual({ kind: 'default', rest: [], trailingSlash: true });
    expect(route('/about.html')).toEqual({ kind: 'default', rest: ['about.html'], trailingSlash: false });
    expect(route('/Neon-Synth/x')).toEqual({ kind: 'default', rest: ['Neon-Synth', 'x'], trailingSlash: false });
    expect(route('/home/x')).toEqual({ kind: 'project', slug: 'home', rest: ['x'], trailingSlash: false });
  });

  it('no default: / is the index, every other path a 404', () => {
    expect(route('/', null)).toEqual({ kind: 'index' });
    expect(route('/about.html', null)).toEqual({ kind: 'not-found' });
    expect(route('/neon-synth/', null)).toEqual({ kind: 'project', slug: 'neon-synth', rest: [], trailingSlash: true });
  });
});

describe('servedSites and shadowedNames (who is served, and what the default loses at /)', () => {
  const site = (projectId: string, slug: string, version = 'a'.repeat(24)): SiteRecord => ({
    userId: 1,
    projectId,
    slug,
    version,
    compile: '20261001-120000',
    publishedAt: '2026-10-01T12:00:00.000Z',
    bytes: 1,
    files: 1,
    skipped: 0,
    sha256: 'f'.repeat(64),
  });
  const user = (sites: SiteRecord[], defaultProjectId: string | null): UserSites => ({ userId: 1, login: 'skmp', defaultProjectId, epoch: 1, sites, block: null });
  const projects = {
    aaaaaaaaaaaa: { id: 'aaaaaaaaaaaa', slug: 'synth-renamed', previewId: 'abcdefghijklmnop', createdAt: '' },
    bbbbbbbbbbbb: { id: 'bbbbbbbbbbbb', slug: 'drums', previewId: 'bbbbbbbbbbbbbbbb', createdAt: '' },
  };

  it('a site is served under its project\'s current slug; an orphan (project gone) is not; the default only when served', () => {
    const s = servedSites({ projects }, user([site('aaaaaaaaaaaa', 'synth'), site('bbbbbbbbbbbb', 'drums'), site('cccccccccccc', 'gone')], 'aaaaaaaaaaaa'));
    expect([...s.bySlug.keys()].sort()).toEqual(['drums', 'synth-renamed']);
    expect(s.bySlug.get('synth-renamed')!.projectId).toBe('aaaaaaaaaaaa');
    expect(s.defaultSite?.projectId).toBe('aaaaaaaaaaaa');
    expect(s.defaultSlug).toBe('synth-renamed');
    expect(s.orphans.map((o) => o.projectId)).toEqual(['cccccccccccc']);
    const noDefault = servedSites({ projects }, user([site('bbbbbbbbbbbb', 'drums'), site('cccccccccccc', 'gone')], 'cccccccccccc'));
    expect(noDefault.defaultSite).toBeNull();
    expect(noDefault.defaultSlug).toBeNull();
  });

  it('shadowedNames: the default\'s top-level names that equal a published slug (its own included), sorted', () => {
    expect(shadowedNames(['index.html', 'drums', 'assets', 'home'], ['drums', 'home', 'neon'])).toEqual(['drums', 'home']);
    expect(shadowedNames(['index.html'], ['drums'])).toEqual([]);
  });
});

describe('lookupSiteFile (spec §13.13 Serving, step 6)', () => {
  const files = ['index.html', 'about.html', 'docs/index.html', 'docs/a.html', 'empty/x.png', '404.html', 'über/index.html'];
  const m = {
    lookup: (p: string) => files.indexOf(p),
    isFolder: (p: string) => files.some((f) => f.startsWith(`${p}/`)),
  };
  const look = (raw: string) => {
    const t = ok(raw);
    return lookupSiteFile(m, t.segments, t.trailingSlash);
  };

  it('a path ending in / (or empty) → its index.html; a file → the file', () => {
    expect(look('/')).toEqual({ kind: 'file', index: 0, path: 'index.html' });
    expect(look('/docs/')).toEqual({ kind: 'file', index: 2, path: 'docs/index.html' });
    expect(look('/about.html')).toEqual({ kind: 'file', index: 1, path: 'about.html' });
    expect(look('/%C3%BCber/')).toEqual({ kind: 'file', index: 6, path: 'über/index.html' });
  });

  it('a folder with index.html, without the slash → redirect; a folder without one, a file with a slash, nothing → miss', () => {
    expect(look('/docs')).toEqual({ kind: 'folder-redirect' });
    expect(look('/empty')).toEqual({ kind: 'miss' });
    expect(look('/empty/')).toEqual({ kind: 'miss' });
    expect(look('/about.html/')).toEqual({ kind: 'miss' });
    expect(look('/nope')).toEqual({ kind: 'miss' });
  });
});

describe('Range (spec §13.13 Headers: one range, else the whole file; 416 when unsatisfiable)', () => {
  it('one range in its three forms', () => {
    expect(parseRange('bytes=0-9', 100)).toEqual({ kind: 'range', start: 0, end: 9 });
    expect(parseRange('bytes=90-200', 100)).toEqual({ kind: 'range', start: 90, end: 99 });
    expect(parseRange('bytes=10-', 100)).toEqual({ kind: 'range', start: 10, end: 99 });
    expect(parseRange('bytes=-10', 100)).toEqual({ kind: 'range', start: 90, end: 99 });
    expect(parseRange('bytes=-500', 100)).toEqual({ kind: 'range', start: 0, end: 99 });
    expect(parseRange('bytes=99-99', 100)).toEqual({ kind: 'range', start: 99, end: 99 });
    expect(parseRange('BYTES=1-2', 100)).toEqual({ kind: 'range', start: 1, end: 2 });
  });

  it('several ranges or a malformed header → the whole file', () => {
    for (const h of [undefined, '', 'bytes=0-1,2-3', 'bytes=', 'bytes=-', 'bytes=a-b', 'items=0-1', 'bytes=5-1', 'bytes=0x1-2', 'bytes=1.5-2', 'bytes=99999999999999999999-', ' bytes=0-1 x', 'bytes=0 -1'])
      expect(parseRange(h, 100), String(h)).toEqual({ kind: 'none' });
  });

  it('unsatisfiable: a start past the end, a zero suffix, any range of an empty file', () => {
    expect(parseRange('bytes=100-', 100)).toEqual({ kind: 'unsatisfiable' });
    expect(parseRange('bytes=100-200', 100)).toEqual({ kind: 'unsatisfiable' });
    expect(parseRange('bytes=-0', 100)).toEqual({ kind: 'unsatisfiable' });
    expect(parseRange('bytes=0-0', 0)).toEqual({ kind: 'unsatisfiable' });
    expect(parseRange('bytes=-5', 0)).toEqual({ kind: 'unsatisfiable' });
    expect(parseRange('bytes=0-', 0)).toEqual({ kind: 'unsatisfiable' });
  });

  it('If-Range: only the strong ETag itself keeps the range', () => {
    const etag = '"0123456789abcdef0123456789abcdef"';
    expect(ifRangeAllows(undefined, etag)).toBe(true);
    expect(ifRangeAllows(etag, etag)).toBe(true);
    expect(ifRangeAllows(`W/${etag}`, etag)).toBe(false);
    expect(ifRangeAllows('"other"', etag)).toBe(false);
    expect(ifRangeAllows('Wed, 21 Oct 2015 07:28:00 GMT', etag)).toBe(false);
  });
});

describe('conditional requests (spec §13.13 Headers)', () => {
  const etag = '"0123456789abcdef0123456789abcdef"';
  it('If-None-Match (a list or *, weak comparison) → not modified', () => {
    expect(siteConditional({}, etag)).toBe('ok');
    for (const h of [etag, `W/${etag}`, `"x", ${etag}`, '*', ` "a" ,W/${etag} `]) expect(siteConditional({ ifNoneMatch: h }, etag), h).toBe('not-modified');
    for (const h of ['"x"', '', 'W/"x"', etag.slice(0, -1)]) expect(siteConditional({ ifNoneMatch: h }, etag), h).toBe('ok');
  });
  it('If-Match that does not strongly match (and is not *) → precondition failed; it is checked first', () => {
    expect(siteConditional({ ifMatch: etag }, etag)).toBe('ok');
    expect(siteConditional({ ifMatch: `"a", ${etag}` }, etag)).toBe('ok');
    expect(siteConditional({ ifMatch: '*' }, etag)).toBe('ok');
    expect(siteConditional({ ifMatch: `W/${etag}` }, etag)).toBe('precondition-failed');
    expect(siteConditional({ ifMatch: '"x"' }, etag)).toBe('precondition-failed');
    expect(siteConditional({ ifMatch: '"x"', ifNoneMatch: etag }, etag)).toBe('precondition-failed');
  });
});

describe('siteContentType (spec §13.13 Headers: the preview\'s express.static types)', () => {
  const EXTENSIONS = [
    '.html', '.htm', '.js', '.mjs', '.cjs', '.css', '.json', '.map', '.wasm', '.webmanifest', '.svg', '.png', '.ts', '.glsl', '.txt', '.woff2',
    '.woff', '.ttf', '.otf', '.mp4', '.webm', '.mp3', '.ogg', '.wav', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.ico', '.xml', '.md', '.csv',
    '.pdf', '.zip', '.frag', '.vert', '.yaml', '.toml', '.HTML', '.Js', '',
  ];

  it('equals express.static over an extension list (and octet-stream for an unknown one)', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hlg site types-'));
    const app = express();
    app.use(express.static(dir, { dotfiles: 'ignore' }));
    const server = http.createServer(app);
    try {
      for (const ext of EXTENSIONS) await fs.writeFile(path.join(dir, `f${ext}`), 'x');
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
      const port = (server.address() as AddressInfo).port;
      for (const ext of EXTENSIONS) {
        const res = await fetch(`http://127.0.0.1:${port}/f${ext}`);
        await res.arrayBuffer();
        expect(res.status, ext).toBe(200);
        expect(siteContentType(`a/f${ext}`), ext).toBe(res.headers.get('content-type'));
      }
    } finally {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('text types carry charset=utf-8; a dot in a folder name is not an extension', () => {
    expect(siteContentType('index.html')).toBe('text/html; charset=utf-8');
    expect(siteContentType('a.b/file')).toBe('application/octet-stream');
    expect(siteContentType('x.unknownext')).toBe('application/octet-stream');
  });
});

describe('siteStateOf (the admin page\'s and `sites list`\'s state of a site, spec §13.13 Access and takedown)', () => {
  const publish = { domain: 'halugraph.cc', access: 'acl' as const, maxSites: 10, maxSiteBytes: 1, maxSiteFiles: 1 };
  const allowed = { allowed: true as const, role: 'user' as const, limits: {} as never, publish: true };
  const projects = { aaaaaaaaaaaa: { id: 'aaaaaaaaaaaa', slug: 's', previewId: 'abcdefghijklmnop', createdAt: '' } };
  const base = { publish, decision: allowed, profile: { login: 'skmp', projects }, blocked: false, projectId: 'aaaaaaaaaaaa' };
  it('served, or the first reason it is not: project gone, access, login, blocked, not allowed', () => {
    expect(siteStateOf(base)).toBe('served');
    expect(siteStateOf({ ...base, projectId: 'bbbbbbbbbbbb' })).toBe('project-gone');
    expect(siteStateOf({ ...base, profile: null })).toBe('project-gone');
    expect(siteStateOf({ ...base, decision: { allowed: false, code: 'cloud-acl-denied', reason: 'x' } })).toBe('access');
    expect(siteStateOf({ ...base, profile: { login: 'ab_cd', projects } })).toBe('login');
    expect(siteStateOf({ ...base, profile: { login: 'admin', projects } })).toBe('login');
    expect(siteStateOf({ ...base, blocked: true })).toBe('blocked');
    expect(siteStateOf({ ...base, decision: { ...allowed, publish: undefined } })).toBe('not-allowed');
    expect(siteStateOf({ ...base, publish: { ...publish, access: 'everyone' }, decision: { ...allowed, publish: undefined } })).toBe('served');
    expect(siteStateOf({ ...base, publish: null })).toBe('off');
    expect(siteStateOf({ ...base, decision: null })).toBe('unknown');
  });
});

describe('*(featured)* featuredPinState (spec §13.16 Which pins are shown: rules 1–5, the first that fails)', () => {
  const PID = 'aaaaaaaaaaaa';
  const V1 = '0123456789abcdef01234567';
  const V2 = 'fedcba9876543210fedcba98';
  const publish = { domain: 'halugraph.cc', access: 'acl' as const, maxSites: 10, maxSiteBytes: 1, maxSiteFiles: 1 };
  const allowed = { allowed: true as const, role: 'user' as const, limits: {} as never, publish: true };
  const denied = { allowed: false as const, code: 'cloud-acl-denied' as const, reason: 'x' };
  const projects = { [PID]: { id: PID, slug: 's', previewId: 'abcdefghijklmnop', createdAt: '' } };
  type Input = Parameters<typeof featuredPinState>[0];
  const base: Input = { publish, decision: allowed, profile: { login: 'skmp', projects }, blocked: false, pin: { projectId: PID, version: V1 }, site: { version: V1 } };
  /** Each rule failing alone (the order of the spec's list). */
  const FAIL: [string, (i: Input) => Input, ReturnType<typeof featuredPinState>][] = [
    ['the profile could not be read', (i) => ({ ...i, profile: undefined }), 'unknown'],
    ['no profile (an orphan)', (i) => ({ ...i, profile: null }), 'project-gone'],
    ['the project record is gone', (i) => ({ ...i, profile: i.profile && { ...i.profile, projects: {} } }), 'project-gone'],
    ['the project record is another project', (i) => ({ ...i, profile: i.profile && { ...i.profile, projects: { [PID]: { ...projects[PID], id: 'bbbbbbbbbbbb' } } } }), 'project-gone'],
    ['publishing is off (siteStateOf: off)', (i) => ({ ...i, publish: null }), 'unknown'],
    ['the ACL could not be read', (i) => ({ ...i, decision: null }), 'unknown'],
    ['the ACL denies the owner', (i) => ({ ...i, decision: denied }), 'access'],
    ['the login cannot be a host (users rebind: _unbound-<id>)', (i) => ({ ...i, profile: i.profile && { ...i.profile, login: '_unbound-7' } }), 'login'],
    ['the login is reserved', (i) => ({ ...i, profile: i.profile && { ...i.profile, login: 'www' } }), 'login'],
    ['a block stands', (i) => ({ ...i, blocked: true }), 'blocked'],
    ['publishing access removed', (i) => ({ ...i, decision: { ...allowed, publish: false } }), 'not-allowed'],
    ['not published', (i) => ({ ...i, site: null }), 'not-published'],
    ['the owner opted out', (i) => ({ ...i, profile: i.profile && { ...i.profile, noFeature: true } }), 'opted-out'],
    ['the live build is not the approved one', (i) => ({ ...i, site: i.site && { version: V2 } }), 'changed'],
  ];

  it('shown when every rule holds (noFeature absent or false; access everyone without a publish key)', () => {
    expect(featuredPinState(base)).toBe('shown');
    expect(featuredPinState({ ...base, profile: { login: 'skmp', projects, noFeature: false } })).toBe('shown');
    expect(featuredPinState({ ...base, publish: { ...publish, access: 'everyone' }, decision: { ...allowed, publish: undefined } })).toBe('shown');
    expect(featuredPinState({ ...base, publish: { ...publish, maxFeatured: 0 } })).toBe('shown'); // rule 6 (over-limit) is the view's
  });

  it.each(FAIL)('alone: %s', (_name, change, state) => {
    expect(featuredPinState(change(base))).toBe(state);
  });

  it.each([
    ['an unreadable profile before everything (publishing off, a block, no site)', { ...base, profile: undefined, publish: null, blocked: true, site: null }, 'unknown'],
    ['project-gone before publishing off', { ...base, profile: null, publish: null }, 'project-gone'],
    ['project-gone before an unreadable ACL', { ...base, profile: { login: 'skmp', projects: {} }, decision: null }, 'project-gone'],
    ['an unreadable ACL before a block', { ...base, decision: null, blocked: true }, 'unknown'],
    ['access before login and block', { ...base, decision: denied, profile: { login: '_unbound-7', projects }, blocked: true }, 'access'],
    ['login before block', { ...base, profile: { login: '_unbound-7', projects }, blocked: true }, 'login'],
    ['blocked before not-allowed', { ...base, blocked: true, decision: { ...allowed, publish: false } }, 'blocked'],
    ['not-allowed before not-published', { ...base, decision: { ...allowed, publish: false }, site: null }, 'not-allowed'],
    ['blocked before opted-out', { ...base, blocked: true, profile: { login: 'skmp', projects, noFeature: true } }, 'blocked'],
    ['not-published before opted-out', { ...base, site: null, profile: { login: 'skmp', projects, noFeature: true } }, 'not-published'],
    ['opted-out before changed', { ...base, site: { version: V2 }, profile: { login: 'skmp', projects, noFeature: true } }, 'opted-out'],
  ] as [string, Input, string][])('order: %s', (_name, input, state) => {
    expect(featuredPinState(input)).toBe(state);
  });

  it('every combination of failing rules (2^14) names the first in the spec\'s order', () => {
    for (let mask = 0; mask < 1 << FAIL.length; mask++) {
      let input = base;
      let first: string | null = null;
      // apply in reverse so that the project-gone variants (which replace the profile) never undo an earlier change
      for (let k = FAIL.length - 1; k >= 0; k--) if (mask & (1 << k)) input = FAIL[k][1](input);
      for (let k = 0; k < FAIL.length && first === null; k++) if (mask & (1 << k)) first = FAIL[k][2];
      expect(featuredPinState(input), `mask ${mask.toString(2)}`).toBe(first ?? 'shown');
    }
  });
});
