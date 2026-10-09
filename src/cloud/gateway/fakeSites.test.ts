import { FEATURED_BY_HOST, FEATURED_REFUSAL_TEXT } from '../../shared/featured';
import { manualClock } from '../testing/serviceFakes';
import type { FeaturedOut, FeaturedPin, FeaturedPinRequest, FeaturedStoreErrorCode, SiteRecord } from '../contracts';
import { fakeSites } from './fakeSites';
import { checkedFeaturedText } from './featuredFile';
import { SiteStoreError } from './sites';

// The fake store's featured part (spec §13.16; the `SiteStore` contract's featured / pin / unpin / markHidden and the
// takedowns' `out` collector), which the routes', the view's and the sweep's unit tests run on. Pure memory: every OS.

const T0 = Date.parse('2026-10-09T12:00:00.000Z');
const P = (n: number) => n.toString(16).padStart(12, '0');
const V = (n: number) => n.toString(16).padStart(24, '0');
const iso = (ms: number) => new Date(ms).toISOString();
const rec = (userId: number, n: number, version = V(n), compile = '20261009-110000'): SiteRecord => ({
  userId,
  projectId: P(n),
  slug: `work-${n}`,
  version,
  compile,
  publishedAt: iso(T0 - 3600_000),
  bytes: 10,
  files: 1,
  skipped: 0,
  sha256: 'a'.repeat(64),
});
const pinOf = (userId: number, n: number, over: Partial<FeaturedPin> = {}): FeaturedPin => ({
  userId,
  projectId: P(n),
  version: V(n),
  compile: '20261009-110000',
  pinnedAt: iso(T0 - 60_000 * n),
  pinnedBy: 'alice',
  ...over,
});

/** alice (1) with works 1–3, bob (2) with works 4–5, all published; carol (3) with none. */
function setup() {
  const clock = manualClock(T0);
  const s = fakeSites(clock);
  s.put({ userId: 1, login: 'alice', sites: [rec(1, 1), rec(1, 2), rec(1, 3)] });
  s.put({ userId: 2, login: 'bob', sites: [rec(2, 4), rec(2, 5)] });
  s.put({ userId: 3, login: 'carol' });
  const req = (userId: number, n: number, over: Partial<FeaturedPinRequest> = {}): FeaturedPinRequest => ({ userId, projectId: P(n), by: 'alice', max: 50, ...over });
  const keys = () => s.featured().pins.map((p) => `${p.userId}/${parseInt(p.projectId, 16)}`);
  const writes = () => s.calls.filter((c) => c.startsWith('featured-write')).length;
  return { clock, s, req, keys, writes };
}

async function refusal(p: Promise<unknown>): Promise<SiteStoreError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(SiteStoreError);
    return e as SiteStoreError;
  }
  throw new Error('expected a refusal');
}

describe('fakeSites: featured.json in memory (spec §13.16 Pins)', () => {
  it('no pins at first; putFeatured reads a text by featuredFile.ts; a damaged one has a problem and no pins', () => {
    const { s } = setup();
    expect(s.featured()).toEqual({ state: 'ok', pins: [] });
    s.putFeatured(checkedFeaturedText([pinOf(1, 1), pinOf(2, 4)]));
    expect(s.featured()).toEqual({ state: 'ok', pins: [pinOf(1, 1), pinOf(2, 4)] });
    s.putFeatured('{"schema":2,"pins":[]}');
    expect(s.featured()).toEqual({ state: 'damaged', pins: [], problem: 'featured.json has schema 2, not 1' });
    expect(s.featuredDamage).toBe('featured.json has schema 2, not 1');
    s.putFeatured(checkedFeaturedText([]));
    expect(s.featured()).toEqual({ state: 'ok', pins: [] });
  });

  it('featured() hands out a copy', () => {
    const { s } = setup();
    s.pins = [pinOf(1, 1)];
    const got = s.featured();
    (got.pins as FeaturedPin[]).pop();
    expect(s.featured().pins).toHaveLength(1);
  });
});

describe('fakeSites.pin: a new pin', () => {
  it('pins the live build last, at the clock time, by the caller; no approval fields', async () => {
    const { s, req, keys, clock } = setup();
    s.users.get(1)!.sites[0] = rec(1, 1, V(99), '20261009-115900-2');
    const r = await s.pin(req(1, 1, { by: FEATURED_BY_HOST }));
    expect(r).toEqual({ action: 'pinned', position: 1, pin: { userId: 1, projectId: P(1), version: V(99), compile: '20261009-115900-2', pinnedAt: iso(T0), pinnedBy: FEATURED_BY_HOST } });
    clock.advance(1000);
    expect(await s.pin(req(2, 4))).toMatchObject({ action: 'pinned', position: 2, pin: { pinnedAt: iso(T0 + 1000) } });
    expect(keys()).toEqual(['1/1', '2/4']);
    expect(s.pins).toEqual(s.featured().pins);
  });

  it('at 1, in the middle and at n + 1; approve on a new pin is a plain pin', async () => {
    const { s, req, keys } = setup();
    await s.pin(req(1, 1));
    await s.pin(req(1, 2, { at: 1 }));
    await s.pin(req(1, 3, { at: 3 }));
    expect(await s.pin(req(2, 4, { at: 2, approve: true }))).toMatchObject({ action: 'pinned', position: 2 });
    expect(keys()).toEqual(['1/2', '2/4', '1/1', '1/3']);
    expect(s.featured().pins[1]).not.toHaveProperty('approvedAt');
  });

  it.each([0, 3, -1, 1.5])('at %s of 1 → bad-position, nothing written', async (at) => {
    const { s, req, writes } = setup();
    await s.pin(req(1, 1));
    const e = await refusal(s.pin(req(1, 2, { at })));
    expect(e.code).toBe('bad-position');
    expect(writes()).toBe(1);
  });

  it('not-published: no site of that project (or no user)', async () => {
    const { s, req, writes } = setup();
    expect((await refusal(s.pin(req(1, 9)))).code).toBe('not-published');
    expect((await refusal(s.pin(req(3, 1)))).code).toBe('not-published');
    expect((await refusal(s.pin(req(77, 1)))).code).toBe('not-published');
    expect(writes()).toBe(0);
  });

  it('too-many-pins at the maximum (the API sentence), and always with max 0 ("turned off")', async () => {
    const { s, req, writes } = setup();
    await s.pin(req(1, 1, { max: 2 }));
    await s.pin(req(1, 2, { max: 2 }));
    const e = await refusal(s.pin(req(1, 3, { max: 2 })));
    expect(e.code).toBe('too-many-pins');
    expect(e.message).toBe(FEATURED_REFUSAL_TEXT.tooMany(2, 2));
    const off = await refusal(s.pin(req(2, 4, { max: 0 })));
    expect(off.code).toBe('too-many-pins');
    expect(off.message).toBe(FEATURED_REFUSAL_TEXT.turnedOff);
    // lowering the maximum never removes pins
    expect(s.featured().pins).toHaveLength(2);
    expect(writes()).toBe(2);
    const empty = setup();
    expect((await refusal(empty.s.pin(empty.req(1, 1, { max: 0 })))).message).toBe(FEATURED_REFUSAL_TEXT.turnedOff);
  });

  it('build: equal → pinned; another compile → build-changed, nothing written', async () => {
    const { s, req, writes } = setup();
    const e = await refusal(s.pin(req(1, 1, { build: '20261009-100000' })));
    expect(e.code).toBe('build-changed');
    expect(e.message).toBe(FEATURED_REFUSAL_TEXT.buildChanged('alice', 'work-1'));
    expect(writes()).toBe(0);
    expect(await s.pin(req(1, 1, { build: '20261009-110000' }))).toMatchObject({ action: 'pinned' });
  });

  it('check runs once, after the site is found and before the write; its refusal writes nothing', async () => {
    const { s, req, writes } = setup();
    const seen: number[] = [];
    const check = vi.fn(async () => {
      seen.push(s.featured().pins.length);
      return null;
    });
    await s.pin(req(1, 1, { check }));
    expect(check).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([0]);
    for (const code of ['feature-opt-out', 'not-served'] as FeaturedStoreErrorCode[]) {
      const e = await refusal(s.pin(req(2, 4, { check: async () => code })));
      expect(e.code).toBe(code);
    }
    expect((await refusal(s.pin(req(2, 4, { check: async () => 'feature-opt-out' })))).message).toBe(FEATURED_REFUSAL_TEXT.optedOut('bob'));
    expect(writes()).toBe(1);
    // not called when the site is missing
    const notCalled = vi.fn(async () => null);
    await refusal(s.pin(req(1, 9, { check: notCalled })));
    expect(notCalled).not.toHaveBeenCalled();
  });

  it('the site is read again after check (a republish meanwhile is the live build; an unpublish is not-published)', async () => {
    const { s, req } = setup();
    const r = await s.pin(
      req(1, 1, {
        check: async () => {
          s.users.get(1)!.sites[0] = rec(1, 1, V(42), '20261009-115959');
          return null;
        },
      }),
    );
    expect(r.pin).toMatchObject({ version: V(42), compile: '20261009-115959' });
    const gone = await refusal(
      s.pin(
        req(1, 2, {
          check: async () => {
            s.users.get(1)!.sites.splice(1, 1);
            return null;
          },
        }),
      ),
    );
    expect(gone.code).toBe('not-published');
  });

  it('a damaged site store → sites-unavailable; a damaged featured.json → featured-unavailable; check is not called', async () => {
    const { s, req } = setup();
    const check = vi.fn(async () => null);
    s.damaged = true;
    expect((await refusal(s.pin(req(1, 1, { check })))).code).toBe('sites-unavailable');
    s.damaged = false;
    s.putFeatured('{');
    expect((await refusal(s.pin(req(1, 1, { check })))).code).toBe('featured-unavailable');
    expect(check).not.toHaveBeenCalled();
  });

  it('a failing featured.json write throws its error and changes nothing', async () => {
    const { s, req } = setup();
    s.faults.featuredWrite = () => Object.assign(new Error('no space left'), { code: 'ENOSPC' });
    await expect(s.pin(req(1, 1))).rejects.toMatchObject({ code: 'ENOSPC' });
    expect(s.featured().pins).toEqual([]);
  });
});

describe('fakeSites.pin: a pinned work (approve, move — moving never approves)', () => {
  async function pinned() {
    const t = setup();
    await t.s.pin(t.req(1, 1));
    await t.s.pin(t.req(1, 2));
    await t.s.pin(t.req(2, 4));
    // work 2 republished: its pin is `changed`
    t.s.users.get(1)!.sites[1] = rec(1, 2, V(200), '20261009-120500');
    t.clock.advance(5000);
    return t;
  }

  it('approve: takes the live build, records who and when, keeps pinnedAt and the place, clears the sighting', async () => {
    const { s, req, keys } = await pinned();
    await s.markHidden([{ userId: 1, projectId: P(2), pinnedAt: s.featured().pins[1].pinnedAt, hidden: { since: iso(T0), as: 'not-published' } }]);
    const before = s.featured().pins[1];
    const r = await s.pin(req(1, 2, { approve: true, by: 'bob', build: '20261009-120500' }));
    expect(r).toEqual({ action: 'approved', from: 2, position: 2, pin: { userId: 1, projectId: P(2), version: V(200), compile: '20261009-120500', pinnedAt: before.pinnedAt, pinnedBy: 'alice', approvedAt: iso(T0 + 5000), approvedBy: 'bob' } });
    expect(keys()).toEqual(['1/1', '1/2', '2/4']);
  });

  it('approve with at: approved and moved', async () => {
    const { s, req, keys } = await pinned();
    expect(await s.pin(req(1, 2, { approve: true, at: 1 }))).toMatchObject({ action: 'approved', from: 2, position: 1, pin: { version: V(200) } });
    expect(keys()).toEqual(['1/2', '1/1', '2/4']);
  });

  it('a move keeps the approved build (the pin stays changed)', async () => {
    const { s, req, keys } = await pinned();
    const r = await s.pin(req(1, 2, { at: 3 }));
    expect(r).toMatchObject({ action: 'moved', from: 2, position: 3, pin: { version: V(2) } });
    expect(r.pin).not.toHaveProperty('approvedAt');
    expect(keys()).toEqual(['1/1', '2/4', '1/2']);
  });

  it('nothing to do → unchanged and nothing written: no at, at its own place', async () => {
    const { s, req, writes } = await pinned();
    const n = writes();
    expect(await s.pin(req(1, 1))).toMatchObject({ action: 'unchanged', position: 1 });
    expect(await s.pin(req(1, 1, { at: 1 }))).toMatchObject({ action: 'unchanged', position: 1 });
    expect(writes()).toBe(n);
  });

  it('approve always re-approves: the build a pin already holds gets a new approvedAt / approvedBy, in place or moved', async () => {
    const { s, req, writes, clock } = await pinned();
    const n = writes();
    const before = s.featured().pins[0];
    expect(await s.pin(req(1, 1, { approve: true, by: 'bob' }))).toEqual({ action: 'approved', from: 1, position: 1, pin: { ...before, approvedAt: iso(T0 + 5000), approvedBy: 'bob' } });
    clock.advance(1000);
    expect(await s.pin(req(1, 1, { approve: true, at: 2, by: 'carol' }))).toMatchObject({ action: 'approved', from: 1, position: 2, pin: { version: V(1), approvedAt: iso(T0 + 6000), approvedBy: 'carol' } });
    expect(writes()).toBe(n + 2);
  });

  it('expectPinned: a move or an approval of a work no longer pinned, or a new pin of a work pinned meanwhile → pins-changed, nothing written', async () => {
    const { s, req, keys, writes } = await pinned();
    await s.unpin(1, P(2), 'admin');
    const n = writes();
    const check = vi.fn(async () => null);
    const e = await refusal(s.pin(req(1, 2, { at: 1, expectPinned: true, check })));
    expect(e.code).toBe('pins-changed');
    expect(e.message).toBe(FEATURED_REFUSAL_TEXT.pinsChanged('alice', 'work-2'));
    expect((await refusal(s.pin(req(1, 2, { approve: true, build: '20261009-120500', expectPinned: true })))).code).toBe('pins-changed');
    expect((await refusal(s.pin(req(1, 1, { expectPinned: false })))).code).toBe('pins-changed');
    expect(check).not.toHaveBeenCalled();
    expect(writes()).toBe(n);
    expect(keys()).toEqual(['1/1', '2/4']);
    expect(await s.pin(req(1, 2, { expectPinned: false }))).toMatchObject({ action: 'pinned', position: 3 });
    expect(await s.pin(req(1, 2, { at: 1, expectPinned: true }))).toMatchObject({ action: 'moved', from: 3, position: 1 });
  });

  it.each([0, 4, 2.5])('at %s of 3 → bad-position (a pinned work moves within 1…n)', async (at) => {
    const { s, req } = await pinned();
    expect((await refusal(s.pin(req(1, 2, { at, approve: true })))).code).toBe('bad-position');
    expect(s.featured().pins[1].version).toBe(V(2));
  });

  it('the maximum does not stop an approval or a move (also with max 0)', async () => {
    const { s, req } = await pinned();
    expect(await s.pin(req(1, 2, { approve: true, max: 0 }))).toMatchObject({ action: 'approved' });
    expect(await s.pin(req(1, 1, { at: 3, max: 2 }))).toMatchObject({ action: 'moved' });
  });

  it('build-changed when the admin saw another build: nothing changes', async () => {
    const { s, req } = await pinned();
    const e = await refusal(s.pin(req(1, 2, { approve: true, build: '20261009-110000' })));
    expect(e.code).toBe('build-changed');
    expect(e.message).toBe(FEATURED_REFUSAL_TEXT.buildChanged('alice', 'work-2'));
    expect(s.featured().pins[1].version).toBe(V(2));
  });

  it('check refuses an approval: nothing changes', async () => {
    const { s, req } = await pinned();
    expect((await refusal(s.pin(req(1, 2, { approve: true, check: async () => 'not-served' })))).code).toBe('not-served');
    expect(s.featured().pins[1].version).toBe(V(2));
  });

  it('the site is gone: a move is allowed (any state, as the real store); an approval or a build → not-published', async () => {
    const { s, req, keys, writes } = await pinned();
    s.users.get(1)!.sites.splice(1, 1); // work 2 unpublished, its pin still there
    const n = writes();
    for (const over of [{ approve: true as const }, { build: '20261009-120500' }, { at: 1, approve: true as const }, { at: 1, build: '20261009-110000' }]) {
      expect((await refusal(s.pin(req(1, 2, over)))).code).toBe('not-published');
    }
    expect(writes()).toBe(n);
    // check runs for a move too, when the caller gives one
    const check = vi.fn(async () => null);
    expect(await s.pin(req(1, 2, { at: 1, check }))).toMatchObject({ action: 'moved', from: 2, position: 1, pin: { version: V(2) } });
    expect(check).toHaveBeenCalledTimes(1);
    expect(keys()).toEqual(['1/2', '1/1', '2/4']);
    expect(await s.pin(req(1, 2))).toMatchObject({ action: 'unchanged', position: 1 });
    expect((await refusal(s.pin(req(1, 2, { at: 2, check: async () => 'not-served' })))).code).toBe('not-served');
  });
});

describe('fakeSites.unpin and markHidden', () => {
  async function three() {
    const t = setup();
    for (const [u, n] of [[1, 1], [2, 4], [1, 3]] as const) {
      await t.s.pin(t.req(u, n));
      t.clock.advance(1000);
    }
    return t;
  }

  it('unpin: one work with its reason and former position; not pinned → [] and nothing written', async () => {
    const { s, keys, writes } = await three();
    const pin2 = s.featured().pins[1];
    expect(await s.unpin(2, P(4), 'admin')).toEqual([{ pin: pin2, position: 2, reason: 'admin' }]);
    expect(keys()).toEqual(['1/1', '1/3']);
    const n = writes();
    expect(await s.unpin(2, P(4), 'admin')).toEqual([]);
    expect(await s.unpin(3, P(1), 'cli')).toEqual([]);
    expect(writes()).toBe(n);
  });

  it('unpin(null): every work of the user', async () => {
    const { s, keys } = await three();
    const removed = await s.unpin(1, null, 'opted-out');
    expect(removed.map((r) => [r.position, r.reason, r.pin.projectId])).toEqual([
      [1, 'opted-out', P(1)],
      [3, 'opted-out', P(3)],
    ]);
    expect(keys()).toEqual(['2/4']);
  });

  it('unpin compares and deletes on pinnedAt', async () => {
    const { s, keys } = await three();
    const at = s.featured().pins[0].pinnedAt;
    expect(await s.unpin(1, P(1), 'not-published', { pinnedAt: iso(T0 - 1) })).toEqual([]);
    expect(keys()).toEqual(['1/1', '2/4', '1/3']);
    expect(await s.unpin(1, P(1), 'not-published', { pinnedAt: at })).toHaveLength(1);
    expect(keys()).toEqual(['2/4', '1/3']);
  });

  it('unpin: a damaged featured.json, a damaged store, a failing write', async () => {
    const { s } = await three();
    s.damaged = true;
    expect((await refusal(s.unpin(1, P(1), 'admin'))).code).toBe('sites-unavailable');
    s.damaged = false;
    s.faults.featuredWrite = () => new Error('EIO');
    await expect(s.unpin(1, P(1), 'admin')).rejects.toThrow('EIO');
    expect(s.featured().pins).toHaveLength(3);
    s.faults.featuredWrite = undefined;
    s.putFeatured('[]');
    expect((await refusal(s.unpin(1, P(1), 'admin'))).code).toBe('featured-unavailable');
  });

  it('markHidden: records and clears a sighting; a stale pinnedAt changes nothing and writes nothing', async () => {
    const { s, writes } = await three();
    const p = s.featured().pins[1];
    await s.markHidden([{ userId: 2, projectId: P(4), pinnedAt: p.pinnedAt, hidden: { since: iso(T0 + 7), as: 'access' } }]);
    expect(s.featured().pins[1]).toEqual({ ...p, hiddenSince: iso(T0 + 7), hiddenAs: 'access' });
    const n = writes();
    await s.markHidden([{ userId: 2, projectId: P(4), pinnedAt: iso(1), hidden: null }]);
    await s.markHidden([{ userId: 2, projectId: P(4), pinnedAt: p.pinnedAt, hidden: { since: iso(T0 + 7), as: 'access' } }]);
    expect(writes()).toBe(n);
    await s.markHidden([{ userId: 2, projectId: P(4), pinnedAt: p.pinnedAt, hidden: null }]);
    expect(s.featured().pins[1]).toEqual(p);
  });

  it('markHidden: a failing write throws; damaged → featured-unavailable', async () => {
    const { s } = await three();
    const p = s.featured().pins[0];
    s.faults.featuredWrite = () => new Error('EIO');
    await expect(s.markHidden([{ userId: 1, projectId: P(1), pinnedAt: p.pinnedAt, hidden: { since: iso(T0), as: 'login' } }])).rejects.toThrow('EIO');
    expect(s.featured().pins[0]).toEqual(p);
    s.faults.featuredWrite = undefined;
    s.putFeatured('{');
    expect((await refusal(s.markHidden([]))).code).toBe('featured-unavailable');
  });
});

describe('fakeSites takedowns unpin in the same write, first (spec §13.16 What unpins a work)', () => {
  async function pinnedAll() {
    const t = setup();
    for (const [u, n] of [[1, 1], [2, 4], [1, 2], [2, 5], [1, 3]] as const) {
      await t.s.pin(t.req(u, n));
      t.clock.advance(1000);
    }
    t.s.calls.length = 0;
    return t;
  }

  it.each([
    ['user', 'unpublished'],
    ['trash', 'trashed'],
    ['admin', 'quarantined'],
    ['cli', 'quarantined'],
    ['retired', 'retired'],
  ] as const)('unpublish (%s) → reason %s, the former position, featured.json written before the site goes', async (why, reason) => {
    const { s, keys } = await pinnedAll();
    const pin = s.featured().pins[2];
    const out: FeaturedOut = {};
    const gone = await s.unpublish(1, P(2), why, why === 'admin' || why === 'cli' ? { by: 'alice', reason: 'spam' } : undefined, out);
    expect(gone?.projectId).toBe(P(2));
    expect(out.unpinned).toEqual([{ pin, position: 3, reason }]);
    expect(keys()).toEqual(['1/1', '2/4', '2/5', '1/3']);
    expect(s.calls).toEqual([`featured-write 4`, `unpublish 1 ${P(2)} ${why}`]);
  });

  it('unpublish removes the pin even when no site is left (and without a collector)', async () => {
    const { s, keys } = await pinnedAll();
    s.users.get(1)!.sites.splice(0, 1);
    const out: FeaturedOut = { unpinned: [] };
    expect(await s.unpublish(1, P(1), 'trash', undefined, out)).toBeNull();
    expect(out.unpinned).toMatchObject([{ position: 1, reason: 'trashed' }]);
    await s.unpublish(2, P(4), 'user');
    expect(keys()).toEqual(['1/2', '2/5', '1/3']);
  });

  it('a collector keeps what it held; a takedown of a work not pinned adds nothing', async () => {
    const { s } = await pinnedAll();
    const earlier = { pin: s.featured().pins[0], position: 9, reason: 'admin' as const };
    const out: FeaturedOut = { unpinned: [earlier] };
    await s.unpublish(3, P(1), 'user', undefined, out);
    expect(out.unpinned).toEqual([earlier]);
    await s.unpublish(1, P(1), 'user', undefined, out);
    expect(out.unpinned).toHaveLength(2);
  });

  it('unpublishAll: every pin of the user, at their former positions; other users kept', async () => {
    const { s, keys } = await pinnedAll();
    const out: FeaturedOut = {};
    await s.unpublishAll(1, 'retired', out);
    expect(out.unpinned?.map((r) => [r.position, r.reason, parseInt(r.pin.projectId, 16)])).toEqual([
      [1, 'retired', 1],
      [3, 'retired', 2],
      [5, 'retired', 3],
    ]);
    expect(keys()).toEqual(['2/4', '2/5']);
    expect(s.calls[0]).toBe('featured-write 2');
  });

  it('block: every pin of the user (reason blocked), also with no site left; unblock brings nothing back', async () => {
    const { s, keys } = await pinnedAll();
    s.users.get(2)!.sites = [];
    const out: FeaturedOut = {};
    await s.block(2, 'alice', 'spam', out);
    expect(out.unpinned?.map((r) => [r.position, r.reason])).toEqual([
      [2, 'blocked'],
      [4, 'blocked'],
    ]);
    expect(s.calls).toEqual(['featured-write 3', 'block 2']);
    await s.unblock(2);
    expect(keys()).toEqual(['1/1', '1/2', '1/3']);
  });

  it('a damaged featured.json: takedowns go ahead without touching it (the pins come back when the file is restored)', async () => {
    const { s, keys } = await pinnedAll();
    const held = checkedFeaturedText(s.pins);
    s.featuredDamage = 'featured.json is not valid JSON';
    const out: FeaturedOut = {};
    expect(await s.unpublish(1, P(1), 'user', undefined, out)).not.toBeNull();
    await s.unpublishAll(2, 'retired', out);
    await s.block(1, 'alice', 'x', out);
    expect(out.unpinned ?? []).toEqual([]);
    expect(s.featured()).toEqual({ state: 'damaged', pins: [], problem: 'featured.json is not valid JSON' });
    expect(checkedFeaturedText(s.pins)).toBe(held);
    expect(s.calls.filter((c) => c.startsWith('featured-write'))).toEqual([]);
    // restored: every pin is back, the sweep's states then remove them
    s.featuredDamage = null;
    expect(keys()).toEqual(['1/1', '2/4', '1/2', '2/5', '1/3']);
    // putFeatured with a damaged text drops what was held
    s.putFeatured('not json');
    expect(s.featuredDamage).toBe('featured.json is not valid JSON');
    expect(s.pins).toEqual([]);
  });

  it('a failing featured.json write never fails a takedown: the removal is pending, hidden at once, written at the next write', async () => {
    const { s, req, keys } = await pinnedAll();
    const onDisk = structuredClone(s.pins);
    s.faults.featuredWrite = () => Object.assign(new Error('no space'), { code: 'ENOSPC' });
    const out: FeaturedOut = {};
    expect(await s.unpublish(1, P(2), 'admin', { by: 'alice', reason: 'x' }, out)).not.toBeNull();
    expect(out.unpinned).toMatchObject([{ position: 3, reason: 'quarantined', pending: true }]);
    expect(keys()).toEqual(['1/1', '2/4', '2/5', '1/3']);
    expect(s.pins).toEqual(onDisk);
    expect(s.pending).toHaveLength(1);
    // an unpin of the same work finds nothing: it is already removed
    s.faults.featuredWrite = undefined;
    expect(await s.unpin(1, P(2), 'admin')).toEqual([]);
    expect(s.pins.map((p) => p.projectId)).not.toContain(P(2));
    expect(s.pending).toEqual([]);
    // the next pin or markHidden writes a pending removal too
    s.faults.featuredWrite = () => new Error('EIO');
    await s.block(2, 'alice', 'x', {});
    s.faults.featuredWrite = undefined;
    s.users.get(1)!.sites.push(rec(1, 7));
    await s.pin(req(1, 7));
    expect(s.pins.map((p) => parseInt(p.projectId, 16))).toEqual([1, 3, 7]);
    expect(s.pending).toEqual([]);
  });

  it('the sweep retries a pending removal', async () => {
    const { s } = await pinnedAll();
    s.faults.featuredWrite = () => new Error('EIO');
    await s.unpublishAll(2, 'retired', {});
    expect(s.pins).toHaveLength(5);
    expect((await s.sweep([])).deleted).toEqual([]); // still failing: the sweep goes on
    expect(s.pending).toHaveLength(2);
    s.faults.featuredWrite = undefined;
    await s.sweep([]);
    expect(s.pins).toHaveLength(3);
    expect(s.pending).toEqual([]);
  });
});

describe('fakeSites serializes its featured writes like sites/.lock', () => {
  it('an unpublish that arrives while a pin waits on its check runs after it, and unpins what it pinned', async () => {
    const { s, req } = setup();
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const pinning = s.pin(req(1, 1, { check: () => gate.then(() => null) }));
    const out: FeaturedOut = {};
    const unpublishing = s.unpublish(1, P(1), 'user', undefined, out);
    await Promise.resolve();
    release();
    expect(await pinning).toMatchObject({ action: 'pinned' });
    expect(await unpublishing).not.toBeNull();
    expect(out.unpinned).toMatchObject([{ position: 1, reason: 'unpublished' }]);
    expect(s.featured().pins).toEqual([]);
  });

  it('a refused pin does not block the next operation', async () => {
    const { s, req } = setup();
    await refusal(s.pin(req(1, 9)));
    await expect(s.pin(req(1, 1, { check: async () => { throw new Error('profile read failed'); } }))).rejects.toThrow('profile read failed');
    expect(await s.pin(req(1, 1))).toMatchObject({ action: 'pinned' });
  });
});
