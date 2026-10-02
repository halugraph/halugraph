import type { AclDecision, PublishConfig, SiteRecord, UserSites } from '../contracts';
import { limitsOf, manualClock, profile, testConfig } from '../testing/serviceFakes';
import { fakeSites } from './fakeSites';
import { adminSiteRowOf, cloudSiteOf, effectiveDefault, notServedOf, publishInfoOf, type PublishingConfig } from './siteViews';

const publish: PublishConfig = { domain: 'halugraph.cc', access: 'everyone', maxSites: 10, maxSiteBytes: 100 * 1024 * 1024, maxSiteFiles: 5000 };
const config = testConfig({ publish }) as PublishingConfig;
const allowed: AclDecision = { allowed: true, role: 'user', limits: limitsOf(config) };
const denied: AclDecision = { allowed: false, code: 'cloud-acl-denied', reason: 'not in the ACL' };
const proj = (id: string, slug: string) => ({ id, slug, previewId: 'p'.repeat(16), createdAt: '2026-10-01T00:00:00.000Z' });
const rec = (projectId: string, slug: string, extra: Partial<SiteRecord> = {}): SiteRecord => ({
  userId: 1,
  projectId,
  slug,
  version: `${projectId}000000000000`,
  compile: '20261001-100000',
  publishedAt: '2026-10-01T10:00:00.000Z',
  bytes: 1000,
  files: 3,
  skipped: 0,
  sha256: 'a'.repeat(64),
  ...extra,
});
const sitesOf = (sites: SiteRecord[], o: Partial<UserSites> = {}): UserSites => ({ userId: 1, login: 'skmp', defaultProjectId: null, epoch: 1, sites, block: null, ...o });

describe('site views (spec §13.13 API)', () => {
  const skmp = profile(1, 'skmp', 1, [proj('aaaaaaaaaaaa', 'neon-synth'), proj('bbbbbbbbbbbb', 'drums')]);

  it('a served site: its current slug and URL; an orphan keeps its last slug and is not served', () => {
    const us = sitesOf([rec('aaaaaaaaaaaa', 'old-name'), rec('cccccccccccc', 'gone', { skipped: 3 })]);
    expect(cloudSiteOf(config, skmp, allowed, us, us.sites[0])).toEqual({
      projectId: 'aaaaaaaaaaaa',
      slug: 'neon-synth',
      url: 'https://skmp.halugraph.cc/neon-synth/',
      compile: '20261001-100000',
      publishedAt: '2026-10-01T10:00:00.000Z',
      bytes: 1000,
      files: 3,
      isDefault: false,
    });
    expect(cloudSiteOf(config, skmp, allowed, us, us.sites[1])).toMatchObject({ slug: 'gone', notServed: 'project-gone', skipped: 3 });
    expect(cloudSiteOf(config, skmp, allowed, us, us.sites[1]).url).toBeUndefined();
  });

  it('not served, in order: project-gone, login, not-allowed, blocked', () => {
    const us = sitesOf([rec('aaaaaaaaaaaa', 'neon-synth')], { block: { by: 'root', at: 'x', reason: 'spam' } });
    expect(notServedOf(config, skmp, allowed, us, { projectId: 'zzzzzzzzzzzz' })).toBe('project-gone');
    expect(notServedOf(config, { ...skmp, login: 'my_name' }, allowed, us, us.sites[0])).toBe('login');
    expect(notServedOf(config, skmp, { ...allowed, publish: false }, us, us.sites[0])).toBe('not-allowed');
    expect(notServedOf({ ...config, publish: { ...publish, access: 'acl' } }, skmp, allowed, us, us.sites[0])).toBe('not-allowed');
    expect(notServedOf(config, skmp, denied, us, us.sites[0])).toBe('not-allowed');
    expect(notServedOf(config, skmp, allowed, us, us.sites[0])).toBe('blocked');
    expect(notServedOf(config, skmp, allowed, { block: null }, us.sites[0])).toBeNull();
  });

  it('the default counts only while its site is served', () => {
    const us = sitesOf([rec('aaaaaaaaaaaa', 'neon-synth')], { defaultProjectId: 'aaaaaaaaaaaa' });
    expect(effectiveDefault(config, skmp, allowed, us)).toBe('aaaaaaaaaaaa');
    expect(cloudSiteOf(config, skmp, allowed, us, us.sites[0]).isDefault).toBe(true);
    expect(effectiveDefault(config, skmp, allowed, { ...us, block: { by: 'r', at: 'x', reason: 'y' } })).toBeNull();
    expect(effectiveDefault(config, { ...skmp, projects: {} }, allowed, us)).toBeNull();
    expect(effectiveDefault(config, skmp, allowed, { ...us, defaultProjectId: 'bbbbbbbbbbbb' })).toBeNull();
  });

  it('publishInfoOf: limits, used bytes, the host, the problem, the default with its top-level names and what it shadows', async () => {
    const sites = fakeSites(manualClock());
    // the default (neon-synth) has a folder "drums", and the user also publishes drums
    for (const [projectId, slug, files] of [
      ['aaaaaaaaaaaa', 'neon-synth', ['index.html', 'drums/index.html', 'assets/a.js']],
      ['bbbbbbbbbbbb', 'drums', ['index.html']],
    ] as const) {
      const st = await sites.stage(1, projectId);
      for (const f of files) await st.add(f, 1, (async function* () { yield Buffer.from('x'); })());
      await st.seal({ slug, compile: '20261001-100000', skipped: 0 });
      await st.commit({ epoch: 0, makeDefault: projectId === 'aaaaaaaaaaaa', stillValid: async () => true });
    }
    const info = await publishInfoOf(config, sites, skmp, allowed);
    expect(info).toMatchObject({
      domain: 'halugraph.cc',
      siteUrl: 'https://skmp.halugraph.cc/',
      maxSites: 10,
      maxSiteBytes: 100 * 1024 * 1024,
      maxSiteFiles: 5000,
      usedBytes: 4,
      defaultProjectId: 'aaaaaaaaaaaa',
      defaultTopNames: ['assets', 'drums', 'index.html'],
    });
    expect(info.problem).toBeUndefined();
    expect(info.sites.map((s) => [s.slug, s.isDefault, s.shadowed])).toEqual([
      ['drums', false, undefined],
      ['neon-synth', true, ['drums']],
    ]);
    // a login that cannot publish: no host, the login problem, nothing served
    const bad = await publishInfoOf(config, sites, { ...skmp, login: 'admin' }, allowed);
    expect(bad.siteUrl).toBeUndefined();
    expect(bad.problem?.code).toBe('login');
    expect(bad.defaultProjectId).toBeUndefined();
    // blocked
    await sites.block(1, 'root', 'spam');
    expect((await publishInfoOf(config, sites, skmp, allowed)).problem).toEqual({ code: 'blocked', text: 'The administrator turned publishing off for your account. Your published sites are offline.' });
    // no store: nothing published
    expect((await publishInfoOf(config, undefined, skmp, allowed)).sites).toEqual([]);
  });

  it('admin rows: access first, then the owner\'s reasons; a URL only when served; the previous login of a host change', () => {
    const us = sitesOf([rec('aaaaaaaaaaaa', 'neon-synth')], { defaultProjectId: 'aaaaaaaaaaaa' });
    expect(adminSiteRowOf(config, skmp, allowed, us, us.sites[0], 'skmp-old')).toEqual({
      userId: 1,
      login: 'skmp',
      projectId: 'aaaaaaaaaaaa',
      slug: 'neon-synth',
      url: 'https://skmp.halugraph.cc/neon-synth/',
      compile: '20261001-100000',
      publishedAt: '2026-10-01T10:00:00.000Z',
      bytes: 1000,
      files: 3,
      isDefault: true,
      state: 'served',
      previousLogin: 'skmp-old',
    });
    expect(adminSiteRowOf(config, skmp, denied, us, us.sites[0]).state).toBe('access');
    expect(adminSiteRowOf(config, null, null, us, us.sites[0])).toMatchObject({ state: 'access', login: 'skmp' });
    expect(adminSiteRowOf(config, { ...skmp, projects: {} }, allowed, us, us.sites[0]).state).toBe('project-gone');
    expect(adminSiteRowOf(config, skmp, allowed, { ...us, block: { by: 'r', at: 'x', reason: 'y' } }, us.sites[0]).state).toBe('blocked');
    expect(adminSiteRowOf(config, skmp, allowed, us, us.sites[0]).url).toBeDefined();
  });
});
