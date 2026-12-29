/**
 * The Featured works routes (spec §13.16 API): `POST /_/api/artist` and the admin's pin, unpin and card-picture
 * routes — every refusal, the audit lines (and their order with the store's re-check), the opt-out's unpins, and the
 * answers. The fake store, the real view over fakes, `invokeRoute`.
 */
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CLOUD_ROUTES, FEATURED_ROUTE_KEYS, type AdminSitesResponse, type CloudSitesResponse } from '../../shared/cloudApi';
import { ARTIST_NAME_PROBLEM_TEXT, FEATURED_REFUSAL_TEXT, HOMEPAGE_PROBLEM_TEXT } from '../../shared/featured';
import { ProfileError } from '../auth/users';
import type { AclDecision, GatewayDeps, PublishConfig, SiteRecord, UserProfile } from '../contracts';
import { fakeAcl, fakeDeps, invokeRoute, profile, testConfig } from '../testing/serviceFakes';
import { fakeSites, type FakeSites } from './fakeSites';
import { featuredRoutes, featuredRoutesWith } from './featuredRoutes';
import { createFeaturedView } from './featuredView';
import { createOperationStore } from './operations';
import { fakeSiteCards, ogPng, pictureCard, type FakeSiteCards } from './serverTestKit';
import type { PublishingConfig } from './siteViews';
import { HALUGRAPH } from '../../shared/brands/halugraph';

const MIB = 1024 * 1024;
const skipWin = process.platform === 'win32';
const PUBLISH: PublishConfig = { domain: 'halugraph.cc', access: 'everyone', maxSites: 10, maxSiteBytes: 100 * MIB, maxSiteFiles: 5000 };
const proj = (id: string, slug: string) => ({ id, slug, previewId: 'p'.repeat(16), createdAt: '2026-10-01T00:00:00.000Z' });
const A1 = 'aaaaaaaaaaa1';
const A2 = 'aaaaaaaaaaa2';
const B1 = 'bbbbbbbbbbb1';
const ROOT = 1;
const ALICE = 2;
const BOB = 3;

function setup(o: { publish?: Partial<PublishConfig> | null; users?: UserProfile[] } = {}) {
  const config = testConfig({ publish: o.publish === null ? undefined : { ...PUBLISH, ...o.publish } });
  const base = fakeDeps({
    config,
    users: o.users ?? [profile(ROOT, 'root', 1), profile(ALICE, 'alice', 2, [proj(A1, 'synth'), proj(A2, 'drums')]), profile(BOB, 'bob', 3, [proj(B1, 'waves')])],
    admins: [ROOT],
  });
  const sites = fakeSites(base.clock);
  const cards = fakeSiteCards();
  const featured = config.publish ? createFeaturedView({ config: config as PublishingConfig, sites, cards, users: base.users, acl: base.acl, clock: base.clock, log: base.log }) : undefined;
  const deps = { ...base, sites, cards, ...(featured ? { featured } : {}), operations: createOperationStore(base.clock) } as unknown as GatewayDeps & typeof base & { sites: FakeSites; cards: FakeSiteCards; acl: ReturnType<typeof fakeAcl> };
  const statfs = async () => ({ bavail: 1000, bsize: 4096, ffree: 77 });
  const routes = featuredRoutesWith({ statfs })(deps);
  const call = async (method: 'GET' | 'POST', p: string, body?: unknown, as = ALICE) => invokeRoute(routes, { method, path: p, user: (await base.users.get(as))!, body });
  const slugs: Record<string, string> = { [A1]: 'synth', [A2]: 'drums', [B1]: 'waves' };
  let builds = 0;
  /** Publish (or republish) a work into the fake store: a new compile id each time, a card with a picture. */
  const publish = async (userId: number, projectId: string, files: Record<string, Buffer> = { 'index.html': Buffer.from('<p>x</p>') }): Promise<SiteRecord> => {
    const st = await sites.stage(userId, projectId);
    for (const [p, b] of Object.entries(files)) await st.add(p, b.length, (async function* () { yield b; })());
    builds++;
    await st.seal({ slug: slugs[projectId], compile: `20261001-1000${String(builds).padStart(2, '0')}`, skipped: 0 });
    base.clock.advance(1000);
    const rec = await st.commit({ epoch: sites.ofUser(userId).epoch, makeDefault: false, stillValid: async () => true });
    cards.cards.set(rec.version, pictureCard(rec.version, { title: `The ${slugs[projectId]}` }));
    return rec;
  };
  const pinDirect = (userId: number, projectId: string) => sites.pin({ userId, projectId, by: 'root', max: 50 });
  const lines = (event?: string) => base.audit.entries.filter((e) => event === undefined || e.event === event).map((e) => [e.event, e.target, e.result, e.reason, e.actor?.login ?? null]);
  const pinned = () => sites.featured().pins.map((p) => `${p.userId}/${p.projectId}`);
  const prof = (id: number) => base.users.profiles.get(id)!;
  return { deps, config, routes, sites, cards, call, publish, pinDirect, lines, pinned, prof, featured };
}

const key = (r: { method: string; path: string }) => `${r.method} /_${r.path.replace(/:(\w+)/g, '<$1>')}`;

describe('Featured works routes: structure (spec §13.16 API)', () => {
  it('serves setArtist (auth user) and the three admin pin routes (auth admin), only while publishing is on', () => {
    const t = setup();
    const want = [...FEATURED_ROUTE_KEYS, 'adminPinSite', 'adminUnpinSite', 'adminSiteCardPicture'].map((k) => CLOUD_ROUTES[k as keyof typeof CLOUD_ROUTES]).sort();
    expect(t.routes.map(key).sort()).toEqual(want);
    for (const r of t.routes) {
      expect(r.scope).toBe('gateway');
      expect([r.auth, r.body]).toEqual(FEATURED_ROUTE_KEYS.some((k) => CLOUD_ROUTES[k] === key(r)) ? ['user', 'json'] : r.method === 'GET' ? ['admin', 'none'] : ['admin', 'json']);
    }
    expect(setup({ publish: null }).routes).toEqual([]);
    expect(featuredRoutes).toBeTypeOf('function');
  });
});

describe.skipIf(skipWin)('POST /_/api/artist (spec §13.16 Artist profile) — cloud mode is Linux-only (spec §13)', () => {
  it("(brands) refuses a name of the site's brand", async () => {
    const t = setup();
    const branded = featuredRoutesWith()({ ...t.deps, config: { ...t.config, brand: { ...HALUGRAPH, reserved: ['sample'] } } });
    // the brand's own name is taken without a list, and nobody reads another one
    const plain = featuredRoutesWith()({ ...t.deps, config: { ...t.config, brand: { ...HALUGRAPH, name: 'Sample Studio', look: { modes: ['dark'], colors: {}, shape: { button: 6, input: 4, card: 8 }, fontFamily: null }, reserved: [] } } });
    for (const artistName of ['Sample Studio', 'halugraph fan']) {
      const a = await invokeRoute(plain, { method: 'POST', path: '/api/artist', user: t.prof(ALICE), body: { artistName } });
      expect([a.status, (a.json as { hint?: string }).hint], artistName).toEqual([400, ARTIST_NAME_PROBLEM_TEXT.brand]);
    }
    expect(branded.map(key)).toEqual(t.routes.map(key));
    const r = await invokeRoute(branded, { method: 'POST', path: '/api/artist', user: t.prof(ALICE), body: { artistName: 'Sample' } });
    expect([r.status, (r.json as { hint?: string }).hint]).toEqual([400, ARTIST_NAME_PROBLEM_TEXT.brand]);
  });

  it('refuses what the shared rules refuse: 400 bad-request with the rule\'s sentence as the hint; nothing written or audited', async () => {
    const t = setup();
    const cases: [unknown, string | undefined][] = [
      [{ artistName: 'x'.repeat(61) }, ARTIST_NAME_PROBLEM_TEXT.length],
      [{ artistName: 'Ann\u202ELee' }, ARTIST_NAME_PROBLEM_TEXT.invisible],
      [{ artistName: 'Security Team' }, ARTIST_NAME_PROBLEM_TEXT.reserved],
      [{ artistName: 'HaluGraph Fan' }, ARTIST_NAME_PROBLEM_TEXT.reserved],
      [{ artistName: '   ' }, ARTIST_NAME_PROBLEM_TEXT.noLetter],
      [{ homepage: 'http://example.org/' }, HOMEPAGE_PROBLEM_TEXT.https],
      [{ homepage: 'https://user:pw@example.org/' }, HOMEPAGE_PROBLEM_TEXT.credentials],
      [{ homepage: 'https://127.0.0.1/' }, HOMEPAGE_PROBLEM_TEXT.ip],
      [{ homepage: `https://example.org/${'x'.repeat(200)}` }, HOMEPAGE_PROBLEM_TEXT.length],
      [{ artistName: 42 }, undefined],
      [{ homepage: ['https://example.org/'] }, undefined],
      [{ noFeature: 'yes' }, undefined],
      [{ noFeature: null }, undefined],
      [{ name: 'Ann' }, undefined],
      [[1], undefined],
      ['x', undefined],
    ];
    for (const [body, hint] of cases) {
      const r = await t.call('POST', '/api/artist', body);
      expect([r.status, r.json.code], JSON.stringify(body)).toEqual([400, 'bad-request']);
      expect(r.json.hint, JSON.stringify(body)).toBe(hint);
    }
    expect(t.deps.users.writes).toBe(0);
    expect(t.lines()).toEqual([]);
  });

  it('stores the normalised values, records them, sets artistUpdatedAt and answers CloudSitesResponse with the artist', async () => {
    const t = setup();
    const r = await t.call('POST', '/api/artist', { artistName: '  Ann Lee ', homepage: 'https://Example.ORG/a b' });
    expect(r.status).toBe(200);
    const body = r.json as CloudSitesResponse;
    expect(body.publish.artist).toEqual({ shownName: 'Ann Lee', artistName: 'Ann Lee', homepage: 'https://example.org/a%20b', noFeature: false });
    expect(t.prof(ALICE)).toMatchObject({ artistName: 'Ann Lee', homepage: 'https://example.org/a%20b', artistUpdatedAt: '2026-10-01T10:00:00.000Z' });
    expect(t.lines()).toEqual([['artist-updated', 'alice', 'ok', 'name "Ann Lee", homepage https://example.org/a%20b', 'alice']]);
    // a NEL at the end is trimmed as white space (not a JS trim)
    await t.call('POST', '/api/artist', { artistName: 'Ann\u0085' });
    expect(t.prof(ALICE).artistName).toBe('Ann');
    // null and "" clear; the line says so
    t.deps.clock.advance(60_000);
    expect((await t.call('POST', '/api/artist', { artistName: null, homepage: '' })).status).toBe(200);
    expect('artistName' in t.prof(ALICE) || 'homepage' in t.prof(ALICE)).toBe(false);
    expect(t.prof(ALICE).artistUpdatedAt).toBe('2026-10-01T10:01:00.000Z');
    expect(t.lines().at(-1)).toEqual(['artist-updated', 'alice', 'ok', 'name cleared, homepage cleared', 'alice']);
    // a name with a quote is recorded unambiguously
    await t.call('POST', '/api/artist', { artistName: 'Ann "the" Lee' });
    expect(t.lines().at(-1)?.[3]).toBe('name "Ann \\"the\\" Lee"');
  });

  it('a request that changes nothing writes nothing; the opt-out alone keeps artistUpdatedAt', async () => {
    const t = setup();
    await t.call('POST', '/api/artist', { artistName: 'Ann Lee' });
    const writes = t.deps.users.writes;
    const n = t.lines().length;
    for (const body of [{}, { artistName: 'Ann Lee' }, { artistName: ' Ann Lee' }, { homepage: null }, { noFeature: false }]) {
      expect((await t.call('POST', '/api/artist', body)).status, JSON.stringify(body)).toBe(200);
    }
    expect([t.deps.users.writes, t.lines().length]).toEqual([writes, n]);
    t.deps.clock.advance(60_000);
    await t.call('POST', '/api/artist', { noFeature: true });
    expect(t.prof(ALICE)).toMatchObject({ noFeature: true, artistUpdatedAt: '2026-10-01T10:00:00.000Z' });
    expect(t.lines().at(-1)).toEqual(['artist-updated', 'alice', 'ok', 'opt-out on', 'alice']);
    await t.call('POST', '/api/artist', { noFeature: false });
    expect('noFeature' in t.prof(ALICE)).toBe(false);
    expect(t.lines().at(-1)).toEqual(['artist-updated', 'alice', 'ok', 'opt-out off', 'alice']);
  });

  it('turning the opt-out on unpins every work of the caller (featured-unpin opted-out, by the caller); turning it off brings nothing back', async () => {
    const t = setup();
    await t.publish(ALICE, A1);
    await t.publish(ALICE, A2);
    await t.publish(BOB, B1);
    await t.pinDirect(ALICE, A1);
    await t.pinDirect(BOB, B1);
    await t.pinDirect(ALICE, A2);
    const r = await t.call('POST', '/api/artist', { noFeature: true });
    expect(r.status).toBe(200);
    expect(t.pinned()).toEqual([`${BOB}/${B1}`]);
    expect(t.lines()).toEqual([
      ['artist-updated', 'alice', 'ok', 'opt-out on', 'alice'],
      ['featured-unpin', 'alice/synth', 'ok', 'opted-out', 'alice'],
      ['featured-unpin', 'alice/drums', 'ok', 'opted-out', 'alice'],
    ]);
    expect((r.json as CloudSitesResponse).publish.artist?.noFeature).toBe(true);
    expect((r.json as CloudSitesResponse).publish.sites.every((s) => s.featured === undefined)).toBe(true);
    await t.call('POST', '/api/artist', { noFeature: false });
    expect(t.pinned()).toEqual([`${BOB}/${B1}`]);
  });

  it('the chips in the answer come from a fresh view (the write is seen at once)', async () => {
    const t = setup();
    await t.publish(ALICE, A1);
    await t.pinDirect(ALICE, A1);
    await t.featured!.current();
    const r = await t.call('POST', '/api/artist', { artistName: 'Ann Lee' });
    expect((r.json as CloudSitesResponse).publish.sites[0].featured).toEqual({ url: 'https://halugraph.cc/', hero: true });
    const off = await t.call('POST', '/api/artist', { noFeature: true });
    expect((off.json as CloudSitesResponse).publish.sites[0].featured).toBeUndefined();
  });

  it('an audit failure refuses a name or homepage change (503 audit-failed, nothing written) …', async () => {
    const t = setup();
    t.deps.audit.fail = true;
    for (const body of [{ artistName: 'Ann Lee' }, { homepage: 'https://example.org/' }, { noFeature: false, artistName: 'Ann' }]) {
      const r = await t.call('POST', '/api/artist', body);
      expect([r.status, r.json.code], JSON.stringify(body)).toEqual([503, 'audit-failed']);
    }
    expect(t.deps.users.writes).toBe(0);
  });

  it('… but a request that turns the opt-out on goes ahead: 200, the profile written, the works unpinned (the journal gets the lines)', async () => {
    const t = setup();
    await t.publish(ALICE, A1);
    await t.pinDirect(ALICE, A1);
    t.deps.audit.fail = true;
    const r = await t.call('POST', '/api/artist', { noFeature: true });
    expect(r.status).toBe(200);
    expect(t.prof(ALICE).noFeature).toBe(true);
    expect(t.pinned()).toEqual([]);
    expect(t.deps.logs.some((l) => l.includes('artist-updated'))).toBe(true);
    expect(t.deps.logs.some((l) => l.includes('featured-unpin'))).toBe(true);
  });

  it('a profile write that fails after the line: a second line, result failed; nothing unpinned', async () => {
    const t = setup();
    await t.publish(ALICE, A1);
    await t.pinDirect(ALICE, A1);
    t.deps.users.update = async () => Promise.reject(Object.assign(new Error('EIO: i/o error'), { code: 'EIO' }));
    const r = await t.call('POST', '/api/artist', { artistName: 'Ann Lee', noFeature: true });
    expect(r.status).toBeGreaterThanOrEqual(500);
    expect(t.lines()).toEqual([
      ['artist-updated', 'alice', 'ok', 'name "Ann Lee", opt-out on', 'alice'],
      ['artist-updated', 'alice', 'failed', 'the profile could not be written', 'alice'],
    ]);
    expect(t.pinned()).toEqual([`${ALICE}/${A1}`]);
  });

  it('a store that cannot unpin then: still 200 (the profile hides the works; the sweep removes them)', async () => {
    const t = setup();
    await t.publish(ALICE, A1);
    await t.pinDirect(ALICE, A1);
    t.sites.featuredDamage = 'featured.json is not valid JSON';
    const r = await t.call('POST', '/api/artist', { noFeature: true });
    expect(r.status).toBe(200);
    expect(t.prof(ALICE).noFeature).toBe(true);
    expect(t.deps.logs.some((l) => l.includes('opted-out') || l.includes('opt-out'))).toBe(true);
    // a store whose unpin throws anything else: the same
    const u = setup();
    await u.publish(ALICE, A1);
    await u.pinDirect(ALICE, A1);
    u.sites.unpin = async () => Promise.reject(new Error('ENOSPC'));
    expect((await u.call('POST', '/api/artist', { noFeature: true })).status).toBe(200);
  });
});

describe.skipIf(skipWin)('POST /_/api/admin/users/<id>/sites/<project>/pin (spec §13.16 Pinning, approving and moving) — cloud mode is Linux-only (spec §13)', () => {
  const pinPath = (user: number, project: string) => `/api/admin/users/${user}/sites/${project}/pin`;

  it('everyone but admins gets 404 on every admin route; nothing changes', async () => {
    const t = setup();
    await t.publish(ALICE, A1);
    await t.pinDirect(ALICE, A1);
    for (const [m, p] of [
      ['POST', pinPath(ALICE, A1)],
      ['POST', `/api/admin/users/${ALICE}/sites/${A1}/unpin`],
      ['GET', `/api/admin/users/${ALICE}/sites/${A1}/card-picture`],
    ] as const) {
      const r = await t.call(m, p, m === 'POST' ? {} : undefined, ALICE);
      expect(r.status, p).toBe(404);
    }
    expect(t.pinned()).toEqual([`${ALICE}/${A1}`]);
  });

  it('pins the live build at the end (or at `at`), audited featured-pin "at <n>, build <compile>"; answers AdminSitesResponse with the card', async () => {
    const t = setup();
    const a1 = await t.publish(ALICE, A1);
    const b1 = await t.publish(BOB, B1);
    const r = await t.call('POST', pinPath(ALICE, A1), {}, ROOT);
    expect(r.status).toBe(200);
    const body = r.json as AdminSitesResponse;
    expect(body.featured).toMatchObject({ url: 'https://halugraph.cc/', max: 50, live: true, storage: 'ok', waiting: 0 });
    expect(body.featured!.pins.map((p) => [p.position, p.place, p.login, p.slug, p.state, p.pinnedBy, p.approvedCompile])).toEqual([[1, 1, 'alice', 'synth', 'shown', 'root', a1.compile]]);
    expect(body.sites.find((s) => s.projectId === A1)).toMatchObject({ featured: 1, title: 'The synth', hasPicture: true, artist: 'alice' });
    expect(t.lines()).toEqual([['featured-pin', 'alice/synth', 'ok', `at 1, build ${a1.compile}`, 'root']]);
    const r2 = await t.call('POST', pinPath(BOB, B1), { at: 1, build: b1.compile }, ROOT);
    expect(r2.status).toBe(200);
    expect(t.pinned()).toEqual([`${BOB}/${B1}`, `${ALICE}/${A1}`]);
    expect(t.lines().at(-1)).toEqual(['featured-pin', 'bob/waves', 'ok', `at 1, build ${b1.compile}`, 'root']);
  });

  it('no site of that user with that project id → 404 not-published (also another user\'s project, a malformed id)', async () => {
    const t = setup();
    await t.publish(BOB, B1);
    for (const [u, p] of [[ALICE, A1], [ALICE, B1], [ALICE, 'XYZ'], [99, A1]] as const) {
      const r = await t.call('POST', pinPath(u, p), {}, ROOT);
      expect([r.status, r.json.code], `${u}/${p}`).toEqual([404, 'not-published']);
    }
    expect(t.lines()).toEqual([]);
  });

  it('a work that would not be shown (rules 1–2) → 409 not-served with the state\'s sentence; nothing audited', async () => {
    const t = setup();
    await t.publish(ALICE, A1);
    const decide = t.deps.acl.decide.bind(t.deps.acl);
    const cases: [string, () => void, () => void][] = [
      ['access', () => t.deps.acl.denied.add(ALICE), () => t.deps.acl.denied.delete(ALICE)],
      ['blocked', () => (t.sites.users.get(ALICE)!.block = { by: 'r', at: 'x', reason: 'y' }), () => (t.sites.users.get(ALICE)!.block = null)],
      ['login', () => (t.prof(ALICE).login = '_unbound-2'), () => (t.prof(ALICE).login = 'alice')],
      ['not-allowed', () => (t.deps.acl.decide = (id): AclDecision => (id.id === ALICE ? ({ ...decide(id), publish: false } as AclDecision) : decide(id))), () => (t.deps.acl.decide = decide)],
      ['project-gone', () => delete t.prof(ALICE).projects[A1], () => (t.prof(ALICE).projects[A1] = proj(A1, 'synth'))],
    ];
    for (const [state, make, undo] of cases) {
      make();
      const r = await t.call('POST', pinPath(ALICE, A1), {}, ROOT);
      expect([r.status, r.json.code, r.json.hint], state).toEqual([409, 'not-served', FEATURED_REFUSAL_TEXT.notServed(state as 'access')]);
      undo();
    }
    // a profile that cannot be read: halugraph can't tell
    const get = t.deps.users.get.bind(t.deps.users);
    t.deps.users.get = async (id) => (id === ALICE ? Promise.reject(new ProfileError('damaged')) : get(id));
    const u = await t.call('POST', pinPath(ALICE, A1), {}, ROOT);
    expect([u.status, u.json.code, u.json.hint]).toEqual([409, 'not-served', FEATURED_REFUSAL_TEXT.notServed('unknown')]);
    t.deps.users.get = get;
    expect(t.lines()).toEqual([]);
    expect(t.pinned()).toEqual([]);
    expect((await t.call('POST', pinPath(ALICE, A1), {}, ROOT)).status).toBe(200);
  });

  it('an owner who opted out → 409 feature-opt-out naming the login only (every 409\'s hint is its FEATURED_REFUSAL_TEXT sentence)', async () => {
    const t = setup();
    t.prof(ALICE).artistName = 'Ann Lee';
    t.prof(ALICE).noFeature = true;
    await t.publish(ALICE, A1);
    const r = await t.call('POST', pinPath(ALICE, A1), {}, ROOT);
    expect([r.status, r.json.code, r.json.hint]).toEqual([409, 'feature-opt-out', 'alice asked not to feature their works']);
    expect(r.body).not.toContain('Ann');
  });

  it('build: not the live build → 409 build-changed; not a compile id → 400', async () => {
    const t = setup();
    await t.publish(ALICE, A1);
    const r = await t.call('POST', pinPath(ALICE, A1), { build: '20200101-000000' }, ROOT);
    expect([r.status, r.json.code, r.json.hint]).toEqual([409, 'build-changed', FEATURED_REFUSAL_TEXT.buildChanged('alice', 'synth')]);
    for (const build of ['latest', 'x', 42, null]) expect((await t.call('POST', pinPath(ALICE, A1), { build }, ROOT)).json.code, String(build)).toBe('bad-request');
    expect(t.lines()).toEqual([]);
  });

  it('too-many-pins at max_featured (and turned off at 0); at out of range and approve other than true → 400', async () => {
    const t = setup({ publish: { maxFeatured: 1 } });
    await t.publish(ALICE, A1);
    const b1 = await t.publish(BOB, B1);
    expect((await t.call('POST', pinPath(ALICE, A1), {}, ROOT)).status).toBe(200);
    const r = await t.call('POST', pinPath(BOB, B1), {}, ROOT);
    expect([r.status, r.json.code, r.json.hint]).toEqual([409, 'too-many-pins', FEATURED_REFUSAL_TEXT.tooMany(1, 1)]);
    const z = setup({ publish: { maxFeatured: 0 } });
    await z.publish(ALICE, A1);
    const r0 = await z.call('POST', pinPath(ALICE, A1), {}, ROOT);
    expect([r0.status, r0.json.code, r0.json.hint]).toEqual([409, 'too-many-pins', FEATURED_REFUSAL_TEXT.turnedOff]);
    // positions: a new pin 1…n+1 (Undo's {at, build}), a pinned one 1…n
    for (const at of [0, 3, -1, 1.5, '1', null]) expect((await t.call('POST', pinPath(BOB, B1), { at, build: b1.compile }, ROOT)).json.code, String(at)).toBe('bad-request');
    for (const at of [0, 2]) expect((await t.call('POST', pinPath(ALICE, A1), { at }, ROOT)).json.code, `move ${at}`).toBe('bad-request');
    for (const approve of [false, 'true', 1, null]) expect((await t.call('POST', pinPath(ALICE, A1), { approve }, ROOT)).json.code, String(approve)).toBe('bad-request');
    expect((await t.call('POST', pinPath(ALICE, A1), { unknown: 1 }, ROOT)).json.code).toBe('bad-request');
    expect(t.lines().map((l) => l[0])).toEqual(['featured-pin']);
  });

  it('approve: a republished (changed) work takes the live build — "approved build <compile>" (", at <n>" when moved)', async () => {
    const t = setup();
    await t.publish(ALICE, A1);
    await t.publish(BOB, B1);
    await t.pinDirect(BOB, B1);
    await t.pinDirect(ALICE, A1);
    const a2 = await t.publish(ALICE, A1);
    const before = (await t.call('POST', pinPath(ALICE, A1), {}, ROOT)).json as AdminSitesResponse;
    expect(before.featured!.waiting).toBe(1);
    expect(t.lines()).toEqual([]); // {} on a pinned work changes nothing
    const r = await t.call('POST', pinPath(ALICE, A1), { approve: true, build: a2.compile, at: 1 }, ROOT);
    expect(r.status).toBe(200);
    expect(t.lines()).toEqual([['featured-pin', 'alice/synth', 'ok', `approved build ${a2.compile}, at 1`, 'root']]);
    expect((r.json as AdminSitesResponse).featured!.pins.map((p) => [p.position, p.state, p.approvedBy])).toEqual([
      [1, 'shown', 'root'],
      [2, 'shown', undefined],
    ]);
    // a stale build → 409, nothing changes, no line
    const a3 = await t.publish(ALICE, A1);
    const stale = await t.call('POST', pinPath(ALICE, A1), { approve: true, build: a2.compile }, ROOT);
    expect([stale.status, stale.json.code]).toEqual([409, 'build-changed']);
    expect(t.lines()).toHaveLength(1);
    expect((await t.call('POST', pinPath(ALICE, A1), { approve: true, build: a3.compile }, ROOT)).status).toBe(200);
    expect(t.lines().at(-1)).toEqual(['featured-pin', 'alice/synth', 'ok', `approved build ${a3.compile}`, 'root']);
    // approving the build already approved re-approves it: a new approvedAt / approvedBy, the same line
    t.deps.clock.advance(60_000);
    expect((await t.call('POST', pinPath(ALICE, A1), { approve: true, build: a3.compile }, ROOT)).status).toBe(200);
    expect(t.lines()).toHaveLength(3);
    expect(t.lines().at(-1)).toEqual(['featured-pin', 'alice/synth', 'ok', `approved build ${a3.compile}`, 'root']);
    expect(t.sites.featured().pins[0]).toMatchObject({ compile: a3.compile, approvedAt: new Date(t.deps.clock.now()).toISOString(), approvedBy: 'root' });
  });

  it('Approve of a shown pin renews its approval and so clears "Artist profile changed since approved" (profileChanged)', async () => {
    const t = setup();
    const a1 = await t.publish(ALICE, A1);
    await t.pinDirect(ALICE, A1);
    t.deps.clock.advance(60_000);
    expect((await t.call('POST', '/api/artist', { artistName: 'Ann Lee' })).status).toBe(200);
    t.deps.clock.advance(1000);
    const before = (await t.call('POST', pinPath(ALICE, A1), {}, ROOT)).json as AdminSitesResponse;
    expect(before.featured!.pins[0]).toMatchObject({ state: 'shown', profileChanged: true });
    const r = await t.call('POST', pinPath(ALICE, A1), { approve: true, build: a1.compile }, ROOT);
    expect(r.status).toBe(200);
    const pin = (r.json as AdminSitesResponse).featured!.pins[0];
    expect(pin).toMatchObject({ state: 'shown', approvedCompile: a1.compile, approvedBy: 'root' });
    expect(pin.profileChanged).toBeUndefined();
    expect(t.lines('featured-pin')).toEqual([['featured-pin', 'alice/synth', 'ok', `approved build ${a1.compile}`, 'root']]);
  });

  it('a page that thought the work pinned (Move, Make hero, Approve) for a work no longer pinned → 409 pins-changed: never a new pin of the live build, nothing written', async () => {
    const t = setup();
    await t.publish(BOB, B1);
    const a1 = await t.publish(ALICE, A1);
    await t.pinDirect(BOB, B1);
    await t.pinDirect(ALICE, A1);
    const a2 = await t.publish(ALICE, A1); // changed: waits for approval
    // admin A unpins it; admin B's page still lists it
    expect((await t.call('POST', `/api/admin/users/${ALICE}/sites/${A1}/unpin`, {}, ROOT)).status).toBe(200);
    const n = t.lines().length;
    for (const body of [{ at: 1 }, { at: 2 }, { approve: true, build: a2.compile }, { approve: true, build: a2.compile, at: 1 }, { approve: true }]) {
      const r = await t.call('POST', pinPath(ALICE, A1), body, ROOT);
      expect([r.status, r.json.code, r.json.hint], JSON.stringify(body)).toEqual([409, 'pins-changed', FEATURED_REFUSAL_TEXT.pinsChanged('alice', 'synth')]);
    }
    expect(t.pinned()).toEqual([`${BOB}/${B1}`]);
    expect(t.lines()).toHaveLength(n);
    // Pin and Undo name the build they showed: an old one is refused, the live one pins
    expect((await t.call('POST', pinPath(ALICE, A1), { at: 1, build: a1.compile }, ROOT)).json.code).toBe('build-changed');
    expect((await t.call('POST', pinPath(ALICE, A1), { at: 1, build: a2.compile }, ROOT)).status).toBe(200);
    expect(t.pinned()).toEqual([`${ALICE}/${A1}`, `${BOB}/${B1}`]);
  });

  it('the pin removed between the route\'s look and the store\'s lock (an Unpin, an opt-out), or added (a Pin): refused under the lock (pins-changed, a failed line), never turned into a pin or a move', async () => {
    const t = setup();
    await t.publish(BOB, B1);
    await t.publish(ALICE, A1);
    await t.pinDirect(BOB, B1);
    await t.pinDirect(ALICE, A1);
    const a2 = await t.publish(ALICE, A1);
    const pin = t.sites.pin.bind(t.sites);
    // another admin's Unpin lands while the featured-move line is written
    t.sites.pin = async (r) => {
      await t.sites.unpin(ALICE, A1, 'admin');
      return pin(r);
    };
    const r = await t.call('POST', pinPath(ALICE, A1), { at: 1 }, ROOT);
    expect([r.status, r.json.code, r.json.hint]).toEqual([409, 'pins-changed', FEATURED_REFUSAL_TEXT.pinsChanged('alice', 'synth')]);
    expect(t.lines()).toEqual([
      ['featured-move', 'alice/synth', 'ok', '2 → 1', 'root'],
      ['featured-move', 'alice/synth', 'failed', 'refused pins-changed', 'root'],
    ]);
    expect(t.pinned()).toEqual([`${BOB}/${B1}`]);
    // the owner's opt-out (which unpins every work) lands while an approval's line is written
    t.sites.pin = pin;
    await t.pinDirect(ALICE, A1);
    t.sites.pin = async (r2) => {
      t.prof(ALICE).noFeature = true;
      await t.sites.unpin(ALICE, null, 'opted-out');
      return pin(r2);
    };
    const ap = await t.call('POST', pinPath(ALICE, A1), { approve: true, build: a2.compile }, ROOT);
    expect([ap.status, ap.json.code]).toEqual([409, 'pins-changed']);
    expect(t.lines().at(-1)).toEqual(['featured-pin', 'alice/synth', 'failed', 'refused pins-changed', 'root']);
    expect(t.pinned()).toEqual([`${BOB}/${B1}`]);
    // another admin's Pin lands while this Pin's line is written: refused, not a move
    delete t.prof(ALICE).noFeature;
    t.sites.pin = async (r3) => {
      await pin({ userId: ALICE, projectId: A1, by: 'other', max: 50 });
      return pin(r3);
    };
    const np = await t.call('POST', pinPath(ALICE, A1), { at: 1, build: a2.compile }, ROOT);
    expect([np.status, np.json.code]).toEqual([409, 'pins-changed']);
    expect(t.lines().at(-1)).toEqual(['featured-pin', 'alice/synth', 'failed', 'refused pins-changed', 'root']);
    expect(t.pinned()).toEqual([`${BOB}/${B1}`, `${ALICE}/${A1}`]);
  });

  it('move: `at` alone, in any state, never approves — "featured-move <from> → <to>"; the same place writes nothing', async () => {
    const t = setup();
    await t.publish(ALICE, A1);
    await t.publish(BOB, B1);
    await t.pinDirect(ALICE, A1);
    await t.pinDirect(BOB, B1);
    await t.publish(BOB, B1); // changed
    t.deps.acl.denied.add(BOB); // and not servable: a move is still allowed
    const r = await t.call('POST', pinPath(BOB, B1), { at: 1 }, ROOT);
    expect(r.status).toBe(200);
    expect(t.lines()).toEqual([['featured-move', 'bob/waves', 'ok', '2 → 1', 'root']]);
    expect((r.json as AdminSitesResponse).featured!.pins.map((p) => [p.position, p.login, p.state])).toEqual([
      [1, 'bob', 'access'],
      [2, 'alice', 'shown'],
    ]);
    t.deps.acl.denied.delete(BOB);
    t.deps.clock.advance(1000); // the view sees an ACL change within a second
    const again = await t.call('POST', pinPath(BOB, B1), { at: 1 }, ROOT);
    expect((again.json as AdminSitesResponse).featured!.pins[0].state).toBe('changed');
    expect(t.lines()).toHaveLength(1);
    // an owner who opted out can still be moved
    t.prof(BOB).noFeature = true;
    expect((await t.call('POST', pinPath(BOB, B1), { at: 2 }, ROOT)).status).toBe(200);
    expect(t.lines().at(-1)).toEqual(['featured-move', 'bob/waves', 'ok', '1 → 2', 'root']);
    // a build given with a move is checked like any: not the live one → 409, nothing moved
    const stale = await t.call('POST', pinPath(BOB, B1), { at: 1, build: '20200101-000000' }, ROOT);
    expect([stale.status, stale.json.code]).toEqual([409, 'build-changed']);
    expect(t.lines()).toHaveLength(2);
    // a work no longer published can still be moved (without a build), not with one
    t.sites.users.get(BOB)!.sites = [];
    t.deps.clock.advance(1000);
    expect((await t.call('POST', pinPath(BOB, B1), { at: 1, build: '20261001-100002' }, ROOT)).json.code).toBe('not-published');
    expect((await t.call('POST', pinPath(BOB, B1), { at: 1, approve: true }, ROOT)).json.code).toBe('not-published');
    expect(t.lines()).toHaveLength(2);
    const gone = await t.call('POST', pinPath(BOB, B1), { at: 1 }, ROOT);
    expect(gone.status).toBe(200);
    expect(t.lines().at(-1)).toEqual(['featured-move', 'bob/waves', 'ok', '2 → 1', 'root']);
    expect((gone.json as AdminSitesResponse).featured!.pins.map((p) => [p.position, p.login, p.state])).toEqual([
      [1, 'bob', 'not-published'],
      [2, 'alice', 'shown'],
    ]);
  });

  it('an audit failure refuses a pin, an approval or a move: 503 audit-failed, nothing changes', async () => {
    const t = setup();
    await t.publish(ALICE, A1);
    await t.publish(ALICE, A2);
    await t.publish(BOB, B1);
    await t.pinDirect(BOB, B1);
    await t.pinDirect(ALICE, A2);
    const a2 = await t.publish(ALICE, A2);
    t.deps.audit.fail = true;
    for (const [u, p, body] of [[ALICE, A1, {}], [ALICE, A2, { at: 1 }], [ALICE, A2, { approve: true, build: a2.compile }]] as const) {
      const r = await t.call('POST', pinPath(u, p), body, ROOT);
      expect([r.status, r.json.code], JSON.stringify(body)).toEqual([503, 'audit-failed']);
    }
    expect(t.pinned()).toEqual([`${BOB}/${B1}`, `${ALICE}/${A2}`]);
    expect(t.sites.featured().pins[1].version).not.toBe(a2.version);
  });

  it('a refusal of the store after the line (the re-check under the lock): a second line, failed "refused <code>", and its answer', async () => {
    const t = setup();
    await t.publish(ALICE, A1);
    // the owner opts out while the admin pins: the store's check (the profile re-read) sees it
    const pin = t.sites.pin.bind(t.sites);
    t.sites.pin = async (r) => {
      t.prof(ALICE).noFeature = true;
      return pin(r);
    };
    const r = await t.call('POST', pinPath(ALICE, A1), {}, ROOT);
    expect([r.status, r.json.code]).toEqual([409, 'feature-opt-out']);
    expect(t.lines()).toEqual([
      ['featured-pin', 'alice/synth', 'ok', expect.stringMatching(/^at 1, build /), 'root'],
      ['featured-pin', 'alice/synth', 'failed', 'refused feature-opt-out', 'root'],
    ]);
    expect(t.pinned()).toEqual([]);
    // the project renamed away meanwhile: not-served
    t.sites.pin = async (r2) => {
      delete t.prof(ALICE).projects[A1];
      return pin(r2);
    };
    delete t.prof(ALICE).noFeature;
    const g = await t.call('POST', pinPath(ALICE, A1), {}, ROOT);
    expect([g.status, g.json.code]).toEqual([409, 'not-served']);
    expect(t.lines().at(-1)).toEqual(['featured-pin', 'alice/synth', 'failed', 'refused not-served', 'root']);
    // a full disk
    t.prof(ALICE).projects[A1] = proj(A1, 'synth');
    t.sites.pin = async () => Promise.reject(Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }));
    const f = await t.call('POST', pinPath(ALICE, A1), {}, ROOT);
    expect(f.status).toBe(503);
    expect(t.lines().at(-1)).toEqual(['featured-pin', 'alice/synth', 'failed', 'refused ENOSPC', 'root']);
  });

  it('damaged storage → 503 sites-unavailable; a damaged featured.json → 503 featured-unavailable (pin, approve, move, unpin)', async () => {
    const t = setup();
    await t.publish(ALICE, A1);
    await t.pinDirect(ALICE, A1);
    t.sites.featuredDamage = 'featured.json is not valid JSON';
    for (const [p, body] of [[pinPath(ALICE, A1), {}], [pinPath(ALICE, A1), { at: 1 }], [`/api/admin/users/${ALICE}/sites/${A1}/unpin`, {}]] as const) {
      const r = await t.call('POST', p, body, ROOT);
      expect([r.status, r.json.code], p).toEqual([503, 'featured-unavailable']);
    }
    t.sites.featuredDamage = null;
    t.sites.damaged = true;
    const r = await t.call('POST', pinPath(ALICE, A1), { at: 1 }, ROOT);
    expect([r.status, r.json.code]).toEqual([503, 'sites-unavailable']);
    expect(t.lines()).toEqual([]);
  });
});

describe.skipIf(skipWin)('POST /_/api/admin/users/<id>/sites/<project>/unpin (spec §13.16) — cloud mode is Linux-only (spec §13)', () => {
  const unpinPath = (user: number, project: string) => `/api/admin/users/${user}/sites/${project}/unpin`;

  it('unpins (featured-unpin admin, by the admin); not pinned → 200 and nothing; a failing audit still unpins', async () => {
    const t = setup();
    await t.publish(ALICE, A1);
    await t.publish(BOB, B1);
    await t.pinDirect(ALICE, A1);
    await t.pinDirect(BOB, B1);
    const r = await t.call('POST', unpinPath(ALICE, A1), {}, ROOT);
    expect(r.status).toBe(200);
    expect((r.json as AdminSitesResponse).featured!.pins.map((p) => p.login)).toEqual(['bob']);
    expect(t.lines()).toEqual([['featured-unpin', 'alice/synth', 'ok', 'admin', 'root']]);
    const again = await t.call('POST', unpinPath(ALICE, A1), {}, ROOT);
    expect(again.status).toBe(200);
    expect(t.lines()).toHaveLength(1);
    t.deps.audit.fail = true;
    expect((await t.call('POST', unpinPath(BOB, B1), {}, ROOT)).status).toBe(200);
    expect(t.pinned()).toEqual([]);
    expect(t.deps.logs.some((l) => l.includes('featured-unpin'))).toBe(true);
    // the body is {} only
    expect((await t.call('POST', unpinPath(BOB, B1), { at: 1 }, ROOT)).json.code).toBe('bad-request');
  });

  it('a store that cannot write the unpin: a second line, failed "refused <code>", and 503; the pin stays', async () => {
    const t = setup();
    await t.publish(ALICE, A1);
    await t.pinDirect(ALICE, A1);
    t.sites.faults.featuredWrite = () => Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    const r = await t.call('POST', unpinPath(ALICE, A1), {}, ROOT);
    expect(r.status).toBe(503);
    expect(t.lines()).toEqual([
      ['featured-unpin', 'alice/synth', 'ok', 'admin', 'root'],
      ['featured-unpin', 'alice/synth', 'failed', 'refused ENOSPC', 'root'],
    ]);
    expect(t.pinned()).toEqual([`${ALICE}/${A1}`]);
  });

  it('unpins a work in any state, also one that is no longer published', async () => {
    const t = setup();
    await t.publish(ALICE, A1);
    await t.pinDirect(ALICE, A1);
    t.sites.users.get(ALICE)!.sites = [];
    t.deps.acl.denied.add(ALICE);
    expect((await t.call('POST', unpinPath(ALICE, A1), {}, ROOT)).status).toBe(200);
    expect(t.pinned()).toEqual([]);
    expect(t.lines()).toEqual([['featured-unpin', 'alice/synth', 'ok', 'admin', 'root']]);
  });
});

describe.skipIf(skipWin)('GET /_/api/admin/users/<id>/sites/<project>/card-picture (spec §13.16 The admin\'s preview) — cloud mode is Linux-only (spec §13)', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg card picture ü-'));
  });
  afterEach(async () => {
    await fsp.rm(dir, { recursive: true, force: true });
  });

  /** A work whose card's picture is a real file of its snapshot (the fake's `open` serves it from a temp file). */
  async function withPicture() {
    const t = setup();
    const png = ogPng(1200, 630);
    const rec = await t.publish(ALICE, A1, { 'index.html': Buffer.from('<p>x</p>'), 'og.png': png });
    const m = (await t.sites.manifest(rec.version))!;
    const index = m.lookup('og.png');
    t.cards.cards.set(rec.version, { title: 'Synth', image: { path: 'og.png', index, etag: m.etag(index), mime: 'image/png', width: 1200, height: 630, size: png.length } });
    t.sites.open = async (version, i) => {
      const files = t.sites.versions.get(version)!.files;
      const file = path.join(dir, `${version}-${i}`);
      await fsp.writeFile(file, [...files.values()][i]);
      return fsp.open(file, 'r');
    };
    return { t, png, rec };
  }

  it('admins get the live build\'s card picture with the admin headers', async () => {
    const { t, png } = await withPicture();
    const r = await t.call('GET', `/api/admin/users/${ALICE}/sites/${A1}/card-picture`, undefined, ROOT);
    expect(r.status).toBe(200);
    expect(r.headers).toMatchObject({
      'content-type': 'image/png',
      'cache-control': 'no-store',
      'cross-origin-resource-policy': 'same-origin',
      'content-security-policy': "default-src 'none'; sandbox",
      'x-content-type-options': 'nosniff',
      'content-length': String(png.length),
    });
    expect(r.body.length).toBeGreaterThan(0);
    // others: 404
    expect((await t.call('GET', `/api/admin/users/${ALICE}/sites/${A1}/card-picture`, undefined, ALICE)).status).toBe(404);
  });

  it('404 without a picture: a text card, no card, no site, a file that is not the card\'s', async () => {
    const { t, rec } = await withPicture();
    const get = () => t.call('GET', `/api/admin/users/${ALICE}/sites/${A1}/card-picture`, undefined, ROOT);
    const card = t.cards.cards.get(rec.version)!;
    t.cards.cards.set(rec.version, {});
    expect((await get()).status).toBe(404);
    t.cards.cards.delete(rec.version);
    expect((await get()).status).toBe(404);
    for (const size of [card.image!.size + 1, card.image!.size - 1]) {
      t.cards.cards.set(rec.version, { ...card, image: { ...card.image!, size } });
      expect((await get()).status, `size ${size}`).toBe(404);
    }
    t.cards.cards.set(rec.version, { ...card, image: { ...card.image!, etag: `"${'0'.repeat(32)}"` } });
    expect((await get()).status).toBe(404);
    t.cards.cards.set(rec.version, card);
    expect((await get()).status).toBe(200);
    expect((await t.call('GET', `/api/admin/users/${ALICE}/sites/${A2}/card-picture`, undefined, ROOT)).status).toBe(404);
    expect((await t.call('GET', `/api/admin/users/${ALICE}/sites/xyz/card-picture`, undefined, ROOT)).status).toBe(404);
  });
});
