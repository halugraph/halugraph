import type { AclDecision, PublishConfig, SiteCard, SiteRecord, UserSites } from '../contracts';
import { fakeAcl, limitsOf, manualClock, memoryUserStore, profile, testConfig } from '../testing/serviceFakes';
import { fakeSites } from './fakeSites';
import { createFeaturedView } from './featuredView';
import { fakeSiteCards, pictureCard } from './serverTestKit';
import { adminFeaturedOf, adminSiteRowOf, cloudSiteOf, effectiveDefault, featuredPageUrl, notServedOf, publishInfoOf, type PublishingConfig } from './siteViews';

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

const skmpProfile = () => profile(1, 'skmp', 1, [proj('aaaaaaaaaaaa', 'neon-synth'), proj('bbbbbbbbbbbb', 'drums')]);

describe('site views (spec §13.13 API)', () => {
  const skmp = skmpProfile();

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

describe('site views: Featured works (spec §13.16)', () => {
  const A1 = 'aaaaaaaaaaa1';
  const A2 = 'aaaaaaaaaaa2';
  const B1 = 'bbbbbbbbbbb1';
  const C1 = 'ccccccccccc1';
  async function featuredWorld(o: { publish?: Partial<PublishConfig> } = {}) {
    const clock = manualClock();
    const cfg = testConfig({ publish: { ...publish, ...o.publish } }) as PublishingConfig;
    const users = memoryUserStore([
      { ...profile(1, 'alice', 1, [proj(A1, 'synth'), proj(A2, 'drums')]), artistName: 'Alice Lee', homepage: 'https://alice.example.org/', artistUpdatedAt: '2026-10-01T09:00:00.000Z' },
      { ...profile(2, 'bob', 2, [proj(B1, 'waves')]), noFeature: true as const },
      profile(3, 'carol', 3, [proj(C1, 'lights'), proj('ddddddddddd1', 'dots')]),
    ]);
    const acl = fakeAcl(cfg);
    const sites = fakeSites(clock);
    const cards = fakeSiteCards();
    const view = createFeaturedView({ config: cfg, sites, cards, users, acl, clock, log: () => {} });
    const slugs: Record<string, string> = { [A1]: 'synth', [A2]: 'drums', [B1]: 'waves', [C1]: 'lights' };
    const publishWork = async (userId: number, projectId: string, card: SiteCard | null = null): Promise<SiteRecord> => {
      const st = await sites.stage(userId, projectId);
      await st.add('index.html', 1, (async function* () { yield Buffer.from('x'); })());
      await st.seal({ slug: slugs[projectId], compile: `20261001-10000${sites.stagings.length % 10}`, skipped: 0 });
      clock.advance(1000);
      const r = await st.commit({ epoch: sites.ofUser(userId).epoch, makeDefault: false, stillValid: async () => true });
      cards.cards.set(r.version, card ?? pictureCard(r.version, { title: `The ${slugs[projectId]}`, description: 'Press keys' }));
      return r;
    };
    const fresh = async () => {
      view.invalidate();
      return view.current();
    };
    return { clock, cfg, users, acl, sites, cards, view, publishWork, fresh };
  }

  it('featuredPageUrl: the apex origin of public_url\'s scheme and the preview port rule, with a slash', () => {
    expect(featuredPageUrl(config)).toBe('https://halugraph.cc/');
    expect(featuredPageUrl({ ...config, publicUrl: 'http://hlg.localhost:4321', previewPort: 4321, publish: { ...publish, domain: 'HLGPUB.localhost.' } })).toBe('http://hlgpub.localhost:4321/');
  });

  it('cloudSiteOf: the chip while shown (hero, text card), waiting while changed, nothing otherwise or without a view', async () => {
    const w = await featuredWorld();
    const a1 = await w.publishWork(1, A1);
    const a2 = await w.publishWork(1, A2, {});
    await w.sites.pin({ userId: 1, projectId: A1, by: 'root', max: 50 });
    await w.sites.pin({ userId: 1, projectId: A2, by: 'root', max: 50 });
    const alice = (await w.users.get(1))!;
    const us = () => w.sites.ofUser(1);
    let v = await w.fresh();
    const site = (rec: SiteRecord, view: typeof v | null | undefined) => cloudSiteOf(w.cfg, alice, allowed, us(), us().sites.find((s) => s.projectId === rec.projectId)!, view).featured;
    expect(site(a1, v)).toEqual({ url: 'https://halugraph.cc/', hero: true });
    expect(site(a2, v)).toEqual({ url: 'https://halugraph.cc/', textCard: true });
    expect(site(a1, undefined)).toBeUndefined();
    expect(site(a1, null)).toBeUndefined();
    // a republish: waiting (not shown); the other is the hero now
    await w.publishWork(1, A1);
    v = await w.fresh();
    expect(site(a1, v)).toEqual({ url: 'https://halugraph.cc/', waiting: true });
    expect(site(a2, v)).toEqual({ url: 'https://halugraph.cc/', hero: true, textCard: true });
    // another state: no chip; a view that cannot tell: none
    w.sites.users.get(1)!.block = { by: 'r', at: 'x', reason: 'y' };
    v = await w.fresh();
    expect([site(a1, v), site(a2, v)]).toEqual([undefined, undefined]);
    w.sites.users.get(1)!.block = null;
    w.sites.damaged = true;
    expect(site(a2, await w.fresh())).toBeUndefined();
    // the same project id of another user is not this site
    w.sites.damaged = false;
    v = await w.fresh();
    const other: UserSites = { ...us(), userId: 3, sites: us().sites.map((s) => ({ ...s, userId: 3 })) };
    expect(cloudSiteOf(w.cfg, { login: 'carol', projects: alice.projects }, allowed, other, other.sites[1], v).featured).toBeUndefined();
  });

  it('publishInfoOf: the artist (shown name, name, homepage, opt-out) and each site\'s chip — only from a gateway with Featured works', async () => {
    const w = await featuredWorld();
    await w.publishWork(1, A1);
    await w.sites.pin({ userId: 1, projectId: A1, by: 'root', max: 50 });
    const v = await w.fresh();
    const alice = (await w.users.get(1))!;
    const info = await publishInfoOf(w.cfg, w.sites, alice, allowed, v);
    expect(info.artist).toEqual({ shownName: 'Alice Lee', artistName: 'Alice Lee', homepage: 'https://alice.example.org/', noFeature: false });
    expect(info.sites.map((s) => [s.slug, s.featured])).toEqual([['synth', { url: 'https://halugraph.cc/', hero: true }]]);
    const bob = (await w.users.get(2))!;
    expect((await publishInfoOf(w.cfg, w.sites, bob, allowed, null)).artist).toEqual({ shownName: 'bob', noFeature: true });
    const plain = await publishInfoOf(w.cfg, w.sites, alice, allowed);
    expect('artist' in plain).toBe(false);
    expect(plain.sites[0].featured).toBeUndefined();
  });

  it('adminSiteRowOf: the position while pinned, the opt-out, the shown name, the card\'s title and picture — only when asked', async () => {
    const us = sitesOf([rec('aaaaaaaaaaaa', 'neon-synth')]);
    const p = { ...skmpProfile(), artistName: 'Skmp Art', noFeature: true as const };
    const row = adminSiteRowOf(config, p, allowed, us, us.sites[0], undefined, { position: 3, card: { title: 'Neon <synth>', image: pictureCard('v').image } });
    expect(row).toMatchObject({ featured: 3, noFeature: true, artist: 'Skmp Art', title: 'Neon <synth>', hasPicture: true });
    const bare = adminSiteRowOf(config, skmpProfile(), allowed, us, us.sites[0], undefined, { card: {} });
    expect(bare.artist).toBe('skmp');
    for (const k of ['featured', 'noFeature', 'title', 'hasPicture'] as const) expect(k in bare, k).toBe(false);
    const none = adminSiteRowOf(config, null, null, us, us.sites[0], undefined, { card: null });
    for (const k of ['featured', 'noFeature', 'artist', 'title', 'hasPicture'] as const) expect(k in none, k).toBe(false);
    const old = adminSiteRowOf(config, skmpProfile(), allowed, us, us.sites[0]);
    for (const k of ['featured', 'noFeature', 'artist', 'title', 'hasPicture'] as const) expect(k in old, k).toBe(false);
  });

  it('adminFeaturedOf: every pin in order with its state, place, card, builds, sizes, who and when, unpinAt and the profile change', async () => {
    const w = await featuredWorld({ publish: { maxFeatured: 2 } });
    const a1 = await w.publishWork(1, A1, { title: 'Synth', description: 'Keys', image: pictureCard('x').image, scriptHosts: ['cdn.example.com'] });
    await w.publishWork(3, C1);
    await w.publishWork(1, A2, {});
    await w.sites.pin({ userId: 1, projectId: A1, by: 'root', max: 50 });
    await w.sites.pin({ userId: 3, projectId: C1, by: 'ops', max: 50 });
    await w.sites.pin({ userId: 1, projectId: A2, by: 'root', max: 50 }); // over-limit
    // carol republished (changed); bob is opted out but was pinned before (hand-made pin)
    const c2 = await w.publishWork(3, C1);
    const b1 = await w.publishWork(2, B1);
    w.sites.pins.push({ userId: 2, projectId: B1, version: b1.version, compile: b1.compile, pinnedAt: '2026-10-01T09:00:00.000Z', pinnedBy: 'root' });
    // a pin of a work that is gone, with the sweep's sighting
    w.sites.pins.push({ userId: 3, projectId: 'ddddddddddd1', version: '0'.repeat(24), compile: '20261001-100000', pinnedAt: '2026-10-01T09:00:00.000Z', pinnedBy: 'root', hiddenSince: '2026-10-01T10:00:00.000Z', hiddenAs: 'not-published' });
    // alice changed her artist name after the pin was approved
    w.users.profiles.get(1)!.artistUpdatedAt = new Date(w.clock.now() + 60_000).toISOString();
    const v = await w.fresh();
    const profiles = new Map((await w.users.list()).map((p) => [p.id, p]));
    const cards = new Map([...w.cards.cards]);
    const f = adminFeaturedOf(w.cfg, v, { profiles, cards, graceMs: 600_000 });
    expect(f).toMatchObject({ url: 'https://halugraph.cc/', max: 2, live: true, storage: 'ok', waiting: 1 });
    expect(f.pins.map((p) => [p.position, p.place, p.login, p.slug, p.state])).toEqual([
      [1, 1, 'alice', 'synth', 'shown'],
      [2, undefined, 'carol', 'lights', 'changed'],
      [3, 2, 'alice', 'drums', 'shown'],
      [4, undefined, 'bob', 'waves', 'opted-out'],
      [5, undefined, 'carol', 'dots', 'not-published'],
    ]);
    expect(f.pins[0]).toEqual({
      position: 1,
      place: 1,
      userId: 1,
      login: 'alice',
      projectId: A1,
      slug: 'synth',
      url: 'https://alice.halugraph.cc/synth/',
      artist: 'Alice Lee',
      homepage: 'https://alice.example.org/',
      title: 'Synth',
      description: 'Keys',
      hasPicture: true,
      scriptHosts: ['cdn.example.com'],
      bytes: a1.bytes,
      compile: a1.compile,
      publishedAt: a1.publishedAt,
      approvedCompile: a1.compile,
      pinnedAt: w.sites.pins[0].pinnedAt,
      pinnedBy: 'root',
      profileChanged: true,
      state: 'shown',
    });
    // the changed pin: the live (new) build's card and facts, the approved build's compile
    expect(f.pins[1]).toMatchObject({ url: 'https://carol.halugraph.cc/lights/', artist: 'carol', title: 'The lights', compile: c2.compile, publishedAt: c2.publishedAt, pinnedBy: 'ops', hasPicture: true });
    expect(f.pins[1].approvedCompile).toBe(w.sites.pins[1].compile);
    expect(f.pins[1].profileChanged).toBeUndefined();
    // a text card: the slug as the title
    expect(f.pins[2]).toMatchObject({ title: 'drums', hasPicture: false, state: 'shown', place: 2 });
    // the gone work: no address, no build facts, unpinAt from the sighting
    expect(f.pins[4]).toMatchObject({ title: 'dots', hasPicture: false, unpinAt: '2026-10-01T10:10:00.000Z' });
    for (const k of ['url', 'bytes', 'compile', 'publishedAt'] as const) expect(k in f.pins[4], k).toBe(false);
    // the whole view unknown: every pin listed as unknown, not live
    w.sites.damaged = true;
    const u = adminFeaturedOf(w.cfg, await w.fresh(), { profiles, cards, graceMs: 600_000 });
    expect([u.storage, u.live, u.waiting, u.pins.map((p) => p.state)]).toEqual(['unknown', false, 0, ['unknown', 'unknown', 'unknown', 'unknown', 'unknown']]);
    w.sites.damaged = false;
    w.sites.featuredDamage = 'featured.json is not valid JSON';
    expect(adminFeaturedOf(w.cfg, await w.fresh(), { profiles, cards, graceMs: 600_000 })).toMatchObject({ storage: 'damaged', live: false, pins: [] });
  });
});
