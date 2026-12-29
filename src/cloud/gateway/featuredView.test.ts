/**
 * The featured view (spec §13.16 "Which pins are shown", "What the view holds"): the states in order, places and the
 * hero, the cards (a late one rebuilds), the pictures `/_/featured/` answers (a retired one 5 minutes), `key`, the
 * memo and `invalidate()`. Fakes only (fakeSites, memoryUserStore, fakeAcl, a fake card cache): runs on every OS.
 */
import { makeRng, cpuMs } from '../../shared/testHelpers';
import { FEATURED_UNPIN_GRACE_MS } from '../../shared/featured';
import { PASSWORD_ID_BASE } from '../auth/passwords';
import { ProfileError } from '../auth/users';
import type { FeaturedPin, FeaturedView, PublishConfig, SiteRecord, UserProfile } from '../contracts';
import { fakeAcl, manualClock, memoryUserStore, profile, testConfig } from '../testing/serviceFakes';
import { fakeSites } from './fakeSites';
import { assembleFeatured, classifyFeatured, createFeaturedView, FEATURED_CARD_BUDGET_MS, FEATURED_VIEW_MEMO_MS, featuredGraceMs, featuredPictureName, RETIRED_KEEP_MS, type FeaturedOwner } from './featuredView';
import { fakeSiteCards, pictureCard } from './serverTestKit';
import type { PublishingConfig } from './siteViews';

const MIB = 1024 * 1024;
const PUBLISH: PublishConfig = { domain: 'halugraph.cc', access: 'everyone', maxSites: 10, maxSiteBytes: 100 * MIB, maxSiteFiles: 5000 };
const proj = (id: string, slug: string) => ({ id, slug, previewId: 'p'.repeat(16), createdAt: '2026-10-01T00:00:00.000Z' });
const A1 = 'aaaaaaaaaaa1';
const A2 = 'aaaaaaaaaaa2';
const B1 = 'bbbbbbbbbbb1';
const C1 = 'ccccccccccc1';

function world(o: { publish?: Partial<PublishConfig>; users?: UserProfile[]; graceMs?: number } = {}) {
  const clock = manualClock();
  const config = testConfig({ publish: { ...PUBLISH, ...o.publish } }) as PublishingConfig;
  const users = memoryUserStore(
    o.users ?? [
      { ...profile(1, 'alice', 1, [proj(A1, 'synth'), proj(A2, 'drums')]), artistName: 'Alice Lee', homepage: 'https://alice.example.org/' },
      profile(2, 'bob', 2, [proj(B1, 'waves')]),
      { ...profile(3, 'carol', 3, [proj(C1, 'lights')]), name: 'Carol C' },
    ],
  );
  const acl = fakeAcl(config, { admins: [9] });
  const sites = fakeSites(clock);
  const cards = fakeSiteCards();
  const logs: string[] = [];
  const view = createFeaturedView({ config, sites, cards, users, acl, clock, log: (l) => logs.push(l), ...(o.graceMs !== undefined ? { graceMs: o.graceMs } : {}) });
  const slugs: Record<string, string> = { [A1]: 'synth', [A2]: 'drums', [B1]: 'waves', [C1]: 'lights' };
  /** Publish (or republish) a work straight into the fake store; its card has a picture unless `card: null`. */
  const publish = async (userId: number, projectId: string, card: 'picture' | 'text' | null = 'picture'): Promise<SiteRecord> => {
    const st = await sites.stage(userId, projectId);
    await st.add('index.html', 1, (async function* () { yield Buffer.from('x'); })());
    await st.seal({ slug: slugs[projectId], compile: '20261001-100000', skipped: 0 });
    clock.advance(1000);
    const rec = await st.commit({ epoch: sites.ofUser(userId).epoch, makeDefault: false, stillValid: async () => true });
    if (card === 'picture') cards.cards.set(rec.version, pictureCard(rec.version, { title: `The ${slugs[projectId]}` }));
    if (card === 'text') cards.cards.set(rec.version, {});
    return rec;
  };
  const pin = (userId: number, projectId: string, at?: number) => sites.pin({ userId, projectId, by: 'root', max: 200, ...(at !== undefined ? { at } : {}) });
  /** A pin written straight into featured.json (e.g. of a work that is not published). */
  const rawPin = (p: Partial<FeaturedPin> & { userId: number; projectId: string }) =>
    sites.pins.push({ version: '0'.repeat(24), compile: '20261001-100000', pinnedAt: new Date(clock.now()).toISOString(), pinnedBy: 'root', ...p });
  const fresh = async (): Promise<FeaturedView> => {
    view.invalidate();
    return view.current();
  };
  const states = (v: FeaturedView) => [...v.items.map((i) => [i.position, i.pin.projectId, `place ${i.place}`]), ...v.hidden.map((h) => [h.position, h.pin.projectId, h.state])].sort((a, b) => Number(a[0]) - Number(b[0]));
  return { clock, config, users, acl, sites, cards, logs, view, publish, pin, rawPin, fresh, states };
}

describe('the featured view (spec §13.16 Which pins are shown)', () => {
  it('no pins: ok, nothing shown, a stable key', async () => {
    const w = world();
    const v = await w.view.current();
    expect(v).toMatchObject({ state: 'ok', items: [], hidden: [], pins: 0 });
    expect(v.key).toMatch(/^[0-9a-f]{32}$/);
    expect((await w.fresh()).key).toBe(v.key);
  });

  it('a shown pin: place 1 (the hero) with its address, origin, shown name, homepage, live site, card and picture', async () => {
    const w = world();
    const rec = await w.publish(1, A1);
    await w.pin(1, A1);
    const v = await w.fresh();
    expect(v.state).toBe('ok');
    expect(v.pins).toBe(1);
    expect(v.hidden).toEqual([]);
    expect(v.items).toHaveLength(1);
    const item = v.items[0];
    const card = w.cards.cards.get(rec.version)!;
    const hex = card.image!.etag.slice(1, -1);
    expect(item).toMatchObject({
      place: 1,
      position: 1,
      login: 'alice',
      slug: 'synth',
      url: 'https://alice.halugraph.cc/synth/',
      origin: 'https://alice.halugraph.cc',
      artist: 'Alice Lee',
      homepage: 'https://alice.example.org/',
      card,
      picture: `/_/featured/${hex}.png`,
    });
    expect(item.site).toEqual(rec);
    expect(item.pin).toMatchObject({ userId: 1, projectId: A1, version: rec.version });
    // the shown name falls back to a valid GitHub name, else the login; no homepage then
    await w.publish(3, C1);
    await w.pin(3, C1);
    await w.publish(2, B1);
    await w.pin(2, B1);
    const v2 = await w.fresh();
    expect(v2.items.map((i) => [i.place, i.login, i.artist, i.homepage])).toEqual([
      [1, 'alice', 'Alice Lee', 'https://alice.example.org/'],
      [2, 'carol', 'Carol C', undefined],
      [3, 'bob', 'bob', undefined],
    ]);
    // the address follows the current slug (a rename) and the dev port
    w.users.profiles.get(1)!.projects[A1].slug = 'neon';
    expect((await w.fresh()).items[0].url).toBe('https://alice.halugraph.cc/neon/');
    const dev = world();
    (dev.config as { publicUrl: string }).publicUrl = 'http://hlg.localhost:4321';
    (dev.config as { previewPort: number | null }).previewPort = 4321;
    await dev.publish(1, A1);
    await dev.pin(1, A1);
    expect((await dev.fresh()).items[0]).toMatchObject({ url: 'http://alice.halugraph.cc:4321/synth/', origin: 'http://alice.halugraph.cc:4321' });
  });

  it('each state alone, the rest of the pins still shown and moved up', async () => {
    const w = world();
    await w.publish(1, A1);
    await w.publish(2, B1);
    await w.publish(3, C1);
    await w.pin(1, A1);
    await w.pin(2, B1);
    await w.pin(3, C1);
    const check = async (expected: string, make: () => unknown, undo: () => unknown) => {
      await make();
      const v = await w.fresh();
      expect(w.states(v), expected).toEqual([
        [1, A1, 'place 1'],
        [2, B1, expected],
        [3, C1, 'place 2'],
      ]);
      expect(v.items.map((i) => i.place)).toEqual([1, 2]);
      await undo();
      expect(w.states(await w.fresh())).toEqual([
        [1, A1, 'place 1'],
        [2, B1, 'place 2'],
        [3, C1, 'place 3'],
      ]);
    };
    const bob = () => w.users.profiles.get(2)!;
    // 1. the owner's profile cannot be read
    const get = w.users.get.bind(w.users);
    await check('unknown', () => (w.users.get = async (id) => (id === 2 ? Promise.reject(new ProfileError('users/2/profile.json: not a JSON object')) : get(id))), () => (w.users.get = get));
    // 2. siteStateOf's reasons
    await check('project-gone', () => delete bob().projects[B1], () => (bob().projects[B1] = proj(B1, 'waves')));
    const gone = bob();
    await check('project-gone', () => w.users.profiles.delete(2), () => w.users.profiles.set(2, gone));
    await check('access', () => w.acl.denied.add(2), () => w.acl.denied.delete(2));
    await check('login', () => (bob().login = '_unbound-2'), () => (bob().login = 'bob'));
    await check('blocked', () => (w.sites.users.get(2)!.block = { by: 'root', at: 'x', reason: 'spam' }), () => (w.sites.users.get(2)!.block = null));
    const decide = w.acl.decide.bind(w.acl);
    await check('not-allowed', () => (w.acl.decide = (id) => (id.id === 2 ? { ...decide(id), publish: false } as ReturnType<typeof decide> : decide(id))), () => (w.acl.decide = decide));
    // 3. no live site
    const live = w.sites.users.get(2)!.sites;
    await check('not-published', () => (w.sites.users.get(2)!.sites = []), () => (w.sites.users.get(2)!.sites = live));
    // 4. the opt-out
    await check('opted-out', () => (bob().noFeature = true), () => delete bob().noFeature);
    // 5. a republish waits for approval; the hidden pin carries the live (new) build
    const rec = await w.publish(2, B1);
    const v = await w.fresh();
    expect(v.hidden).toEqual([{ position: 2, pin: expect.objectContaining({ projectId: B1 }), state: 'changed', login: 'bob', slug: 'waves', site: rec }]);
    expect(v.items.map((i) => [i.place, i.pin.projectId])).toEqual([
      [1, A1],
      [2, C1],
    ]);
  });

  it('accounts that cannot be read since the start: a signed-up owner is unknown, never denied; a password in acl.yaml still decides', async () => {
    const w = world();
    const ID = PASSWORD_ID_BASE;
    for (const [n, login, projectId, slug] of [[1, 'pat', A2, 'drums'], [2, 'quinn', C1, 'lights']] as const) {
      w.users.profiles.set(ID + n, { ...profile(ID + n, login, 10 + n, [proj(projectId, slug)]), source: 'password' });
      await w.publish(ID + n, projectId);
      await w.pin(ID + n, projectId);
      w.acl.denied.add(ID + n);
    }
    const lastValid = w.acl.lastValid.bind(w.acl);
    expect(w.states(await w.fresh()).map((s) => s[2])).toEqual(['access', 'access']);
    w.acl.lastValid = () => ({ ...lastValid()!, acl: { version: 1, users: [{ login: 'quinn', password: 'scrypt$x', role: 'user', overrides: {} }] }, accountsUnknown: true });
    expect(w.states(await w.fresh())).toEqual([[1, A2, 'unknown'], [2, C1, 'access']]);
  });

  it('a store that cannot answer for one owner: that pin is unknown, the others shown', async () => {
    const w = world();
    await w.publish(1, A1);
    await w.publish(2, B1);
    await w.pin(1, A1);
    await w.pin(2, B1);
    const ofUser = w.sites.ofUser.bind(w.sites);
    w.sites.ofUser = (id) => {
      if (id === 2) throw new Error('EIO');
      return ofUser(id);
    };
    const v = await w.fresh();
    expect(v.state).toBe('ok');
    expect(w.states(v)).toEqual([
      [1, A1, 'place 1'],
      [2, B1, 'unknown'],
    ]);
  });

  it('the order of the rules: the first that fails names the state (pairs)', async () => {
    const w = world();
    await w.publish(2, B1);
    await w.pin(2, B1);
    const bob = w.users.profiles.get(2)!;
    const state = async () => (await w.fresh()).hidden.map((h) => h.state);
    // opted out and republished: opted-out
    bob.noFeature = true;
    await w.publish(2, B1);
    expect(await state()).toEqual(['opted-out']);
    // blocked as well: blocked
    w.sites.users.get(2)!.block = { by: 'root', at: 'x', reason: 'y' };
    expect(await state()).toEqual(['blocked']);
    // and denied by the ACL: access
    w.acl.denied.add(2);
    expect(await state()).toEqual(['access']);
    // and the project gone: project-gone
    delete bob.projects[B1];
    expect(await state()).toEqual(['project-gone']);
    // and the profile unreadable: unknown
    w.users.get = async () => Promise.reject(new ProfileError('damaged'));
    expect(await state()).toEqual(['unknown']);
    // not published beats opted-out
    const w2 = world();
    w2.rawPin({ userId: 2, projectId: B1 });
    w2.users.profiles.get(2)!.noFeature = true;
    expect((await w2.fresh()).hidden.map((h) => [h.state, h.login, h.slug, h.site])).toEqual([['not-published', 'bob', 'waves', undefined]]);
  });

  it('over-limit: the first max_featured shown pins are shown; hidden pins take no place; max 0 shows none', async () => {
    const w = world({ publish: { maxFeatured: 2 } });
    await w.publish(1, A1);
    await w.publish(2, B1);
    await w.publish(3, C1);
    await w.publish(1, A2);
    for (const [u, p] of [[2, B1], [1, A1], [3, C1], [1, A2]] as const) await w.pin(u, p);
    await w.publish(2, B1); // position 1 is now `changed`
    const v = await w.fresh();
    expect(w.states(v)).toEqual([
      [1, B1, 'changed'],
      [2, A1, 'place 1'],
      [3, C1, 'place 2'],
      [4, A2, 'over-limit'],
    ]);
    expect(v.pins).toBe(4);
    const zero = world({ publish: { maxFeatured: 0 } });
    await zero.publish(1, A1);
    await zero.pin(1, A1);
    const z = await zero.fresh();
    expect(z.items).toEqual([]);
    expect(z.hidden.map((h) => h.state)).toEqual(['over-limit']);
  });

  it('the whole view: damaged while featured.json is damaged; unknown while the store is not ok or the ACL never loaded (nothing shown, every pin unknown)', async () => {
    const w = world();
    await w.publish(1, A1);
    await w.pin(1, A1);
    w.sites.featuredDamage = 'featured.json is not valid JSON';
    expect(await w.fresh()).toMatchObject({ state: 'damaged', items: [], hidden: [], pins: 0 });
    w.sites.featuredDamage = null;
    w.sites.damaged = true;
    const u = await w.fresh();
    expect(u).toMatchObject({ state: 'unknown', items: [], pins: 1 });
    expect(u.hidden.map((h) => [h.position, h.state])).toEqual([[1, 'unknown']]);
    w.sites.damaged = false;
    w.acl.lastValid = () => null;
    const a = await w.fresh();
    expect([a.state, a.items.length, a.hidden.map((h) => h.state)]).toEqual(['unknown', 0, ['unknown']]);
    // a store without featured() has no pins
    const bare = createFeaturedView({ config: w.config, sites: { ...w.sites, featured: undefined }, cards: w.cards, users: w.users, acl: fakeAcl(w.config), clock: w.clock, log: () => {} });
    expect(await bare.current()).toMatchObject({ state: 'ok', items: [], hidden: [], pins: 0 });
    // a featured() that throws: unknown, never shown
    const throwing = createFeaturedView({ config: w.config, sites: { ...w.sites, featured: () => { throw new Error('boom'); } }, cards: w.cards, users: w.users, acl: fakeAcl(w.config), clock: w.clock, log: () => {} });
    expect((await throwing.current()).state).toBe('unknown');
  });
});

describe('the featured view: cards and pictures (spec §13.16 Card data, Serving a picture)', () => {
  it('asks the cache for the shown builds only, within the 2 s budget; a card not ready is a text card until it arrives, then the view is rebuilt', async () => {
    const w = world();
    const a = await w.publish(1, A1);
    const b = await w.publish(2, B1);
    await w.pin(1, A1);
    await w.pin(2, B1);
    await w.publish(2, B1); // b is now `changed`: its card is not asked for
    w.cards.slow.add(a.version);
    const v1 = await w.fresh();
    expect(FEATURED_CARD_BUDGET_MS).toBe(2000);
    expect(w.cards.asked.at(-1)).toEqual({ versions: [a.version], budgetMs: 2000 });
    expect(v1.items[0].card).toEqual({});
    expect(v1.items[0].picture).toBeUndefined();
    expect(b.version).not.toBe(a.version);
    // it arrives: the memo is dropped, the next current() has it — and a new key
    w.cards.arrive(a.version);
    const v2 = await w.view.current();
    expect(v2).not.toBe(v1);
    expect(v2.items[0].card.title).toBe('The synth');
    expect(v2.items[0].picture).toMatch(/^\/_\/featured\/[0-9a-f]{32}\.png$/);
    expect(v2.key).not.toBe(v1.key);
    // a text card: no picture
    const t = world();
    await t.publish(1, A1, 'text');
    await t.pin(1, A1);
    const textItem = (await t.fresh()).items[0];
    expect([textItem.card, textItem.picture, 'picture' in textItem]).toEqual([{}, undefined, false]);
  });

  it('a failing card cache: text cards and a journal line, never a failed view', async () => {
    const w = world();
    await w.publish(1, A1);
    await w.pin(1, A1);
    w.cards.fail = Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' });
    const v = await w.fresh();
    expect(v.items.map((i) => [i.place, i.card, i.picture])).toEqual([[1, {}, undefined]]);
    expect(w.logs.some((l) => l.includes('card') && l.includes('EMFILE'))).toBe(true);
  });

  it('picture names: <32 hex of the ETag>.<png|jpg|webp> by the sniffed type', () => {
    const etag = `"${'ab'.repeat(16)}"`;
    expect(featuredPictureName({ etag, mime: 'image/png' })).toBe(`${'ab'.repeat(16)}.png`);
    expect(featuredPictureName({ etag, mime: 'image/jpeg' })).toBe(`${'ab'.repeat(16)}.jpg`);
    expect(featuredPictureName({ etag, mime: 'image/webp' })).toBe(`${'ab'.repeat(16)}.webp`);
    for (const bad of ['', '"abc"', `W/${etag}`, 'ab'.repeat(16), `"${'AB'.repeat(16)}"`, `"${'ab'.repeat(17)}"`]) expect(featuredPictureName({ etag: bad, mime: 'image/png' }), bad).toBeNull();
    expect(featuredPictureName({ etag, mime: 'image/gif' as 'image/png' })).toBeNull();
  });

  it('picture(name): a shown picture; the right extension only; a picture that stops being shown is answered 5 more minutes', async () => {
    const w = world();
    const a = await w.publish(1, A1);
    const b = await w.publish(2, B1);
    await w.pin(1, A1);
    await w.pin(2, B1);
    const v = await w.fresh();
    const img = w.cards.cards.get(a.version)!.image!;
    const name = featuredPictureName(img)!;
    expect(v.picture(name)).toEqual({ version: a.version, index: img.index, size: img.size, etag: img.etag, mime: 'image/png' });
    const hex = name.slice(0, 32);
    for (const other of [`${hex}.jpg`, `${hex}.webp`, `${hex}.PNG`, `${hex}.png.png`, `x${name}`, '', `../${name}`, `${'0'.repeat(32)}.png`]) expect(v.picture(other), other).toBeNull();
    expect(RETIRED_KEEP_MS).toBe(5 * 60_000);
    // unpinned: the new view keeps answering it for 5 minutes (a page already open does not lose it at once)
    await w.sites.unpin(1, A1, 'admin');
    const after = await w.fresh();
    expect(after.items.map((i) => i.pin.projectId)).toEqual([B1]);
    expect(after.picture(name)).toEqual(v.picture(name));
    w.clock.advance(RETIRED_KEEP_MS - 1);
    expect(after.picture(name)).not.toBeNull();
    expect((await w.fresh()).picture(name)).not.toBeNull();
    w.clock.advance(1);
    expect(after.picture(name)).toBeNull();
    expect((await w.fresh()).picture(name)).toBeNull();
    // b's picture is still shown
    expect((await w.view.current()).picture(featuredPictureName(w.cards.cards.get(b.version)!.image!)!)).not.toBeNull();
  });

  it('a picture shown again is no longer retired; retired again, it gets a fresh 5 minutes; an approval retires the old build\'s picture', async () => {
    const w = world();
    const a = await w.publish(1, A1);
    await w.pin(1, A1);
    const name = featuredPictureName(w.cards.cards.get(a.version)!.image!)!;
    await w.fresh();
    w.sites.users.get(1)!.block = { by: 'r', at: 'x', reason: 'y' }; // hidden at once
    expect((await w.fresh()).items).toEqual([]);
    w.clock.advance(4 * 60_000);
    w.sites.users.get(1)!.block = null; // shown again
    expect((await w.fresh()).picture(name)).not.toBeNull();
    w.sites.users.get(1)!.block = { by: 'r', at: 'x', reason: 'y' };
    const hidden = await w.fresh();
    w.clock.advance(4 * 60_000);
    expect(hidden.picture(name)).not.toBeNull();
    w.clock.advance(60_000);
    expect(hidden.picture(name)).toBeNull();
    // a new approved build with another picture: the old one is retired, the new one shown
    w.sites.users.get(1)!.block = null;
    const b = await w.publish(1, A1);
    await w.sites.pin({ userId: 1, projectId: A1, approve: true, by: 'root', max: 50 });
    const v = await w.fresh();
    const newName = featuredPictureName(w.cards.cards.get(b.version)!.image!)!;
    expect(newName).not.toBe(name);
    expect(v.picture(newName)).not.toBeNull();
  });
});

describe('the featured view: key, memo and invalidate (spec §13.16 What the view holds)', () => {
  it('key changes exactly when what the page shows changes', async () => {
    const w = world();
    await w.publish(1, A1);
    await w.publish(2, B1);
    await w.publish(3, C1);
    await w.pin(1, A1);
    await w.pin(2, B1);
    await w.pin(3, C1);
    await w.publish(3, C1); // C1 hidden (changed)
    const k0 = (await w.fresh()).key;
    const same = async (why: string, change: () => unknown) => {
      await change();
      expect((await w.fresh()).key, why).toBe(k0);
    };
    await same('a rebuild', () => {});
    await same('a hidden pin republished again', () => w.publish(3, C1));
    await same("a hidden pin's sighting", () => w.sites.markHidden([{ userId: 3, projectId: C1, pinnedAt: w.sites.pins[2].pinnedAt, hidden: { since: new Date(w.clock.now()).toISOString(), as: 'access' } }]));
    await same('an unrelated profile change', () => (w.users.profiles.get(3)!.artistName = 'Carol Z'));
    await same('the clock', () => w.clock.advance(60_000));
    const keys = new Set([k0]);
    const changed = async (why: string, change: () => unknown) => {
      await change();
      const k = (await w.fresh()).key;
      expect(keys.has(k), why).toBe(false);
      keys.add(k);
    };
    await changed('the order', () => w.sites.pin({ userId: 2, projectId: B1, at: 1, by: 'root', max: 50 }));
    await changed('the shown name', () => (w.users.profiles.get(1)!.artistName = 'Alice Smith'));
    await changed('the homepage', () => (w.users.profiles.get(1)!.homepage = 'https://other.example.org/'));
    await changed('a rename (the address)', () => (w.users.profiles.get(2)!.projects[B1].slug = 'oceans'));
    await changed('a hidden pin approved (shown)', () => w.sites.pin({ userId: 3, projectId: C1, approve: true, by: 'root', max: 50 }));
    await changed('an unpin', () => w.sites.unpin(1, A1, 'admin'));
  });

  it('memoised a second on the injected clock; invalidate() rebuilds at once; concurrent callers share a build', async () => {
    const w = world();
    let reads = 0;
    const featured = w.sites.featured.bind(w.sites);
    w.sites.featured = () => {
      reads++;
      return featured();
    };
    const v1 = await w.view.current();
    expect(reads).toBe(1);
    expect(FEATURED_VIEW_MEMO_MS).toBe(1000);
    w.clock.advance(999);
    expect(await w.view.current()).toBe(v1);
    expect(reads).toBe(1);
    w.clock.advance(1);
    const v2 = await w.view.current();
    expect(v2).not.toBe(v1);
    expect(reads).toBe(2);
    w.view.invalidate();
    await w.view.current();
    expect(reads).toBe(3);
    const [x, y] = await Promise.all([w.view.current(), w.view.current()]);
    expect(x).toBe(y);
    expect(reads).toBe(3);
    w.view.invalidate();
    const [p, q] = await Promise.all([w.view.current(), w.view.current()]);
    expect(p).toBe(q);
    expect(reads).toBe(4);
  });

  it('a write during a build: callers after invalidate() get a build that sees it; the older build never becomes the memo', async () => {
    const w = world();
    await w.publish(1, A1);
    await w.pin(1, A1);
    await w.fresh();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const get = w.users.get.bind(w.users);
    let hold = true;
    w.users.get = async (id) => {
      if (hold) await gate;
      return get(id);
    };
    w.view.invalidate();
    const before = w.view.current();
    // the write lands while that build waits; the route invalidates
    await w.sites.unpin(1, A1, 'admin');
    hold = false;
    w.view.invalidate();
    const after = await w.view.current();
    expect(after.items).toEqual([]);
    release();
    expect((await before).pins).toBe(1);
    expect(await w.view.current()).toBe(after);
  });

  it('close() stops listening for late cards', async () => {
    const w = world();
    const a = await w.publish(1, A1);
    await w.pin(1, A1);
    w.cards.slow.add(a.version);
    const v1 = await w.fresh();
    w.view.close();
    w.cards.arrive(a.version);
    expect(await w.view.current()).toBe(v1);
  });

  it('featuredGraceMs: the grace the view was made with (the admin card\'s unpinAt), else the default', () => {
    const w = world({ graceMs: 1234 });
    expect(featuredGraceMs(w.view)).toBe(1234);
    expect(featuredGraceMs(world().view)).toBe(FEATURED_UNPIN_GRACE_MS);
    expect(featuredGraceMs(undefined)).toBe(FEATURED_UNPIN_GRACE_MS);
  });
});

describe('the featured view\'s pure core (classifyFeatured, assembleFeatured)', () => {
  /** 200 pins of 100 users, two works each, seeded states; the facts as the source reads them. */
  function facts(seed: number) {
    const rng = makeRng(seed);
    const config = testConfig({ publish: { ...PUBLISH, maxFeatured: 100 } }) as PublishingConfig;
    const owners = new Map<number, FeaturedOwner>();
    const pins: FeaturedPin[] = [];
    const cards = new Map<string, ReturnType<typeof pictureCard>>();
    for (let u = 1; u <= 100; u++) {
      const ids = [`${u.toString(16).padStart(10, '0')}a1`, `${u.toString(16).padStart(10, '0')}b2`];
      const p = { ...profile(u, `user-${u}`, u, ids.map((id, i) => proj(id, `work-${i}`))), ...(rng.chance(0.1) ? { noFeature: true as const } : {}) };
      const sites: SiteRecord[] = ids.map((id, i) => ({ userId: u, projectId: id, slug: `work-${i}`, version: `${id}${'0'.repeat(12)}`, compile: '20261001-100000', publishedAt: '2026-10-01T10:00:00.000Z', bytes: 10, files: 1, skipped: 0, sha256: 'a'.repeat(64) }));
      owners.set(u, { profile: rng.chance(0.05) ? undefined : p, sites: { userId: u, login: `user-${u}`, defaultProjectId: null, epoch: 1, sites, block: rng.chance(0.05) ? { by: 'r', at: 'x', reason: 'y' } : null }, decision: { allowed: true, role: 'user', limits: {} as never } });
      for (const s of sites) {
        pins.push({ userId: u, projectId: s.projectId, version: rng.chance(0.1) ? 'f'.repeat(24) : s.version, compile: s.compile, pinnedAt: '2026-10-01T10:00:00.000Z', pinnedBy: 'root' });
        cards.set(s.version, pictureCard(s.version));
      }
    }
    return { config, file: { state: 'ok' as const, pins }, storeOk: true, aclOk: true, owners, cards };
  }

  it(`classifies 200 pins and assembles the view within a tight CPU budget`, () => {
    const f = facts(20261009);
    const c = classifyFeatured(f);
    const view = assembleFeatured(c, f.cards);
    expect(view.items.length + view.hidden.length, 'seed 20261009').toBe(200);
    expect(view.items.length, 'seed 20261009').toBe(100);
    expect(new Set(view.hidden.map((h) => h.state)), 'seed 20261009').toEqual(new Set(['unknown', 'blocked', 'opted-out', 'changed', 'over-limit']));
    const { ms } = cpuMs(() => assembleFeatured(classifyFeatured(f), f.cards), { runs: 5 });
    // measured about 4.5 ms (artistOf and featuredPinState dominate)
    expect(ms).toBeLessThan(10);
  });

  it('places are 1…n in position order and every pin is either an item or hidden, never both (seeded)', () => {
    for (const seed of [1, 2, 3, 4, 5]) {
      const f = facts(seed);
      const v = assembleFeatured(classifyFeatured(f), f.cards);
      expect(v.items.map((i) => i.place), `seed ${seed}`).toEqual(v.items.map((_, i) => i + 1));
      const positions = [...v.items.map((i) => i.position), ...v.hidden.map((h) => h.position)].sort((a, b) => a - b);
      expect(positions, `seed ${seed}`).toEqual(f.file.pins.map((_, i) => i + 1));
      const items = v.items.map((i) => i.position);
      expect(items, `seed ${seed}`).toEqual([...items].sort((a, b) => a - b));
    }
  });
});
