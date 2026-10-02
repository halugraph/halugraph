import { makeRng } from '../shared/testHelpers';
import { isValidSlug } from '../shared/cloudNames';
import { formatBytes, formatCount, formatRelative, safeSiteUrl, siteAddressOf, siteAddressText, siteFactsText, slugFromRepo, uniqueSlug, usageSummary, workspaceStatusLabel } from './format';

describe('formatBytes (GB means GiB, spec §13.5)', () => {
  it('formats every unit with at most one decimal', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1024)).toBe('1 KB');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(12.34 * 1024 ** 2)).toBe('12.3 MB');
    expect(formatBytes(50 * 1024 ** 3)).toBe('50 GB');
    expect(formatBytes(49.96 * 1024 ** 3)).toBe('50 GB');
    expect(formatBytes(123.4 * 1024 ** 3)).toBe('123 GB');
    expect(formatBytes(2 * 1024 ** 4)).toBe('2 TB');
  });
  it('never prints nonsense for odd input', () => {
    expect(formatBytes(-5)).toBe('0 B');
    expect(formatBytes(Number.NaN)).toBe('0 B');
    expect(formatBytes(Number.POSITIVE_INFINITY)).toBe('0 B');
  });
});

describe('usageSummary', () => {
  it('names used, quota and the percentage', () => {
    expect(usageSummary({ usedBytes: 12.5 * 1024 ** 3, quotaBytes: 50 * 1024 ** 3, ratio: 0.25, level: 'ok', measuredAt: '' })).toBe('12.5 GB of 50 GB used (25 %)');
  });
  it('shows the inode ratio when it is the one that counts', () => {
    expect(usageSummary({ usedBytes: 1024 ** 3, quotaBytes: 50 * 1024 ** 3, inodesUsed: 900, inodesTotal: 1000, ratio: 0.9, level: 'warn', measuredAt: '' })).toBe(
      '1 GB of 50 GB used · 90 % of the files allowed (90 %)',
    );
  });
});

describe('formatRelative', () => {
  const now = Date.parse('2026-10-01T12:00:00Z');
  it('past and future', () => {
    expect(formatRelative('2026-10-01T11:59:40Z', now)).toBe('just now');
    expect(formatRelative('2026-10-01T11:55:00Z', now)).toBe('5 min ago');
    expect(formatRelative('2026-10-01T09:00:00Z', now)).toBe('3 h ago');
    expect(formatRelative('2026-09-29T12:00:00Z', now)).toBe('2 days ago');
    expect(formatRelative('2026-09-30T12:00:00Z', now)).toBe('1 day ago');
    expect(formatRelative('2026-10-01T12:10:00Z', now)).toBe('in 10 min');
    expect(formatRelative('2026-10-15T12:00:00Z', now)).toBe('in 14 days');
  });
  it('an unparsable time stays readable', () => {
    expect(formatRelative('', now)).toBe('—');
    expect(formatRelative('not a date', now)).toBe('—');
  });
});

describe('workspaceStatusLabel', () => {
  it('words every status', () => {
    expect(workspaceStatusLabel({ status: 'running', since: '' })).toBe('Running');
    expect(workspaceStatusLabel({ status: 'starting', since: '' })).toBe('Starting…');
    expect(workspaceStatusLabel({ status: 'stopping', since: '' })).toBe('Stopping…');
    expect(workspaceStatusLabel({ status: 'stopped', since: '' })).toBe('Stopped');
    expect(workspaceStatusLabel({ status: 'stopped', since: '', reason: 'idle' })).toBe('Stopped (idle)');
    expect(workspaceStatusLabel({ status: 'failed', since: '', reason: 'volume-check-failed' })).toBe('Failed (volume-check-failed)');
  });
});

describe('slugFromRepo / uniqueSlug (import: a slug from the repository name)', () => {
  it('lower-cases and replaces what a slug cannot hold', () => {
    expect(slugFromRepo('My-Synth')).toBe('my-synth');
    expect(slugFromRepo('my_synth.v2')).toBe('my-synth-v2');
    expect(slugFromRepo('--x--')).toBe('x');
    expect(slugFromRepo('ünïcode Ünïcode')).toBe('n-code-n-code');
    expect(slugFromRepo('a'.repeat(60))).toBe('a'.repeat(40));
    expect(slugFromRepo(`${'a'.repeat(39)}-b`)).toBe('a'.repeat(39));
    expect(slugFromRepo('')).toBe('project');
    expect(slugFromRepo('___')).toBe('project');
    expect(slugFromRepo('con')).toBe('con-project'); // a Windows device name is never a slug
  });
  it('always yields a valid slug (seeded random names)', () => {
    const rng = makeRng(20261001);
    const alphabet = 'aZ09-_. ü✨/\\%';
    for (let i = 0; i < 500; i++) {
      let name = '';
      const len = rng.int(70);
      for (let j = 0; j < len; j++) name += rng.pick([...alphabet]);
      expect(isValidSlug(slugFromRepo(name)), `seed 20261001, name ${JSON.stringify(name)}`).toBe(true);
    }
  });
  it('uniqueSlug numbers a taken slug within 40 characters', () => {
    expect(uniqueSlug('synth', [])).toBe('synth');
    expect(uniqueSlug('synth', ['synth'])).toBe('synth-2');
    expect(uniqueSlug('synth', ['synth', 'synth-2'])).toBe('synth-3');
    const long = 'a'.repeat(40);
    expect(uniqueSlug(long, [long])).toBe(`${'a'.repeat(38)}-2`);
    expect(isValidSlug(uniqueSlug(long, [long]))).toBe(true);
  });
});

/** *(spec §13.13)* Published sites: addresses as the dashboard shows them, the facts line, counts. */
describe('published sites', () => {
  const now = Date.parse('2026-10-02T12:00:00Z');
  const publish = { domain: 'halugraph.cc', siteUrl: 'https://alice.halugraph.cc/', maxSites: 10, maxSiteBytes: 100 * 1024 ** 2, maxSiteFiles: 5000, usedBytes: 0, sites: [] };

  it('safeSiteUrl lets only absolute http(s) URLs through (never javascript:, data:, relative or malformed)', () => {
    expect(safeSiteUrl('https://alice.halugraph.cc/neon-synth/')).toBe('https://alice.halugraph.cc/neon-synth/');
    expect(safeSiteUrl('http://alice.hlgpub.localhost:4321/')).toBe('http://alice.hlgpub.localhost:4321/');
    for (const bad of ['javascript:alert(1)', 'JAVASCRIPT:alert(1)', 'data:text/html,x', '/alice/', '//evil.example/', 'not a url', '', undefined]) expect(safeSiteUrl(bad), String(bad)).toBeNull();
  });

  it('siteAddressText drops the scheme (the Projects card shows "alice.halugraph.cc/neon-synth/")', () => {
    expect(siteAddressText('https://alice.halugraph.cc/neon-synth/')).toBe('alice.halugraph.cc/neon-synth/');
    expect(siteAddressText('http://alice.hlgpub.localhost:4321/')).toBe('alice.hlgpub.localhost:4321/');
  });

  it('siteAddressOf: the address a project has (or would have) — the slug path under the user\'s host; none without a host', () => {
    expect(siteAddressOf(publish, 'neon-synth')).toBe('https://alice.halugraph.cc/neon-synth/');
    expect(siteAddressOf({ ...publish, siteUrl: 'https://alice.halugraph.cc' }, 'x')).toBe('https://alice.halugraph.cc/x/');
    expect(siteAddressOf({ ...publish, siteUrl: undefined }, 'neon-synth')).toBeNull();
    expect(siteAddressOf({ ...publish, siteUrl: 'javascript:alert(1)//' }, 'x')).toBeNull();
  });

  it('siteFactsText: build, when, files and size, and the hidden names left out', () => {
    const site = { projectId: 'p', slug: 'neon-synth', compile: '20261002-101500', publishedAt: '2026-10-02T11:55:00Z', bytes: 12.4 * 1024 ** 2, files: 84, isDefault: false };
    expect(siteFactsText(site, now)).toBe('Build 20261002-101500 · published 5 min ago · 84 files, 12.4 MB');
    expect(siteFactsText({ ...site, files: 1, bytes: 300, skipped: 3 }, now)).toBe('Build 20261002-101500 · published 5 min ago · 1 file, 300 B · 3 hidden files left out');
    expect(siteFactsText({ ...site, skipped: 1 }, now)).toMatch(/· 1 hidden file left out$/);
    expect(siteFactsText({ ...site, skipped: 0 }, now)).not.toMatch(/hidden/);
  });

  it('formatCount shortens large counts (free inodes) and keeps small ones exact', () => {
    expect(formatCount(0)).toBe('0');
    expect(formatCount(9999)).toBe('9999');
    expect(formatCount(12_345)).toBe('12.3 k');
    expect(formatCount(482_113)).toBe('482 k');
    expect(formatCount(3_482_113)).toBe('3.5 M');
    expect(formatCount(1_250_000_000)).toBe('1.3 G');
    expect(formatCount(-3)).toBe('0');
    expect(formatCount(Number.NaN)).toBe('0');
  });
});
