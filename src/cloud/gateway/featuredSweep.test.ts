/**
 * The featured sweep (spec §13.16 "What unpins a work", the sweep's table): no grace for `blocked` / `opted-out`;
 * `not-published` with its grace and the `publishedAt` rule; the graced states through the persisted `hiddenSince`;
 * compare-and-delete; lines with `actor: null` that never stop an unpin; pending removals retried; never two runs at
 * once; `stop()`. A manual clock, the fake store and the real view over fakes: runs on every OS.
 */
import { FEATURED_UNPIN_GRACE_MS } from '../../shared/featured';
import type { AclDecision, FeaturedView, FeaturedViewSource, PublishConfig, SiteRecord, UserProfile } from '../contracts';
import { fakeAcl, manualClock, memoryAudit, memoryUserStore, profile, testConfig } from '../testing/serviceFakes';
import { fakeSites } from './fakeSites';
import { startFeaturedSweeps, sweepFeatured } from './featuredSweep';
import { createFeaturedView } from './featuredView';
import { fakeSiteCards, pictureCard } from './serverTestKit';
import type { PublishingConfig } from './siteViews';

const MIB = 1024 * 1024;
const MIN = 60_000;
const GRACE = FEATURED_UNPIN_GRACE_MS;
const PUBLISH: PublishConfig = { domain: 'halugraph.cc', access: 'everyone', maxSites: 10, maxSiteBytes: 100 * MIB, maxSiteFiles: 5000 };
const proj = (id: string, slug: string) => ({ id, slug, previewId: 'p'.repeat(16), createdAt: '2026-10-01T00:00:00.000Z' });
const A1 = 'aaaaaaaaaaa1';
const B1 = 'bbbbbbbbbbb1';

function world(o: { users?: UserProfile[] } = {}) {
  const clock = manualClock();
  const config = testConfig({ publish: PUBLISH }) as PublishingConfig;
  const users = memoryUserStore(o.users ?? [profile(1, 'alice', 1, [proj(A1, 'synth')]), profile(2, 'bob', 2, [proj(B1, 'waves')])]);
  const acl = fakeAcl(config);
  const sites = fakeSites(clock);
  const cards = fakeSiteCards();
  const audit = memoryAudit();
  const logs: string[] = [];
  const log = (l: string) => logs.push(l);
  const view = createFeaturedView({ config, sites, cards, users, acl, clock, log });
  const slugs: Record<string, string> = { [A1]: 'synth', [B1]: 'waves' };
  const publish = async (userId: number, projectId: string): Promise<SiteRecord> => {
    const st = await sites.stage(userId, projectId);
    await st.add('index.html', 1, (async function* () { yield Buffer.from('x'); })());
    await st.seal({ slug: slugs[projectId], compile: '20261001-100000', skipped: 0 });
    const rec = await st.commit({ epoch: sites.ofUser(userId).epoch, makeDefault: false, stillValid: async () => true });
    cards.cards.set(rec.version, pictureCard(rec.version));
    return rec;
  };
  const pin = (userId: number, projectId: string) => sites.pin({ userId, projectId, by: 'root', max: 50 });
  const sweep = (over: Partial<Parameters<typeof sweepFeatured>[0]> = {}) => sweepFeatured({ view, sites, audit, clock, log, ...over });
  const pinOf = (projectId: string) => sites.featured().pins.find((p) => p.projectId === projectId);
  const unpins = () => audit.entries.filter((e) => e.event === 'featured-unpin').map((e) => [e.target, e.reason, e.actor, e.result]);
  const iso = (ms = clock.now()) => new Date(ms).toISOString();
  return { clock, config, users, acl, sites, cards, audit, logs, view, publish, pin, sweep, pinOf, unpins, iso };
}

type World = ReturnType<typeof world>;

/** Both works published and pinned; alice's stays shown throughout. */
async function pinned() {
  const w = world();
  await w.publish(1, A1);
  const bob = await w.publish(2, B1);
  await w.pin(1, A1);
  await w.pin(2, B1);
  return { ...w, bob };
}

describe('the featured sweep (spec §13.16 What unpins a work)', () => {
  it('blocked and opted-out: removed at its next run, no grace; the line has no actor and names the state', async () => {
    const w = await pinned();
    w.sites.users.get(2)!.block = { by: 'root', at: 'x', reason: 'spam' }; // a block whose own write could not unpin
    const r = await w.sweep();
    expect(r.unpinned).toEqual([{ userId: 2, projectId: B1, reason: 'blocked' }]);
    expect(w.pinOf(B1)).toBeUndefined();
    expect(w.pinOf(A1)).toBeDefined();
    expect(w.audit.entries.filter((e) => e.event === 'featured-unpin')).toEqual([{ event: 'featured-unpin', actor: null, target: 'bob/waves', result: 'ok', reason: 'blocked' }]);
    // the view sees it at once (the sweep invalidates)
    expect((await w.view.current()).pins).toBe(1);
    const o = await pinned();
    o.users.profiles.get(2)!.noFeature = true;
    await o.sweep();
    expect(o.unpins()).toEqual([['bob/waves', 'opted-out', null, 'ok']]);
  });

  it('not-published: the sighting is written; kept at 9:59; removed at 10:00 with reason not-published', async () => {
    const w = await pinned();
    w.sites.users.get(2)!.sites = []; // e.g. a `sites unpublish` whose featured.json write failed
    const t0 = w.clock.now();
    expect((await w.sweep()).unpinned).toEqual([]);
    expect(w.pinOf(B1)).toMatchObject({ hiddenSince: w.iso(t0), hiddenAs: 'not-published' });
    w.clock.set(t0 + GRACE - 1);
    await w.sweep();
    expect(w.pinOf(B1)).toMatchObject({ hiddenSince: w.iso(t0), hiddenAs: 'not-published' });
    w.clock.set(t0 + GRACE);
    expect((await w.sweep()).unpinned).toEqual([{ userId: 2, projectId: B1, reason: 'not-published' }]);
    expect(w.pinOf(B1)).toBeUndefined();
    expect(w.unpins()).toEqual([['bob/waves', 'not-published', null, 'ok']]);
  });

  it('a republish within the grace (a later publishedAt) → removed at once, reason unpublished', async () => {
    const w = await pinned();
    w.sites.users.get(2)!.sites = [];
    await w.sweep();
    w.clock.advance(3 * MIN);
    await w.publish(2, B1); // publishedAt later than hiddenSince: the pin is `changed` now
    expect((await w.sweep()).unpinned).toEqual([{ userId: 2, projectId: B1, reason: 'unpublished' }]);
    expect(w.unpins()).toEqual([['bob/waves', 'unpublished', null, 'ok']]);
  });

  it('the same version back (a rebuild-index flicker): shown again, the sighting cleared, nothing removed', async () => {
    const w = await pinned();
    const live = w.sites.users.get(2)!.sites;
    w.sites.users.get(2)!.sites = [];
    await w.sweep();
    expect(w.pinOf(B1)?.hiddenAs).toBe('not-published');
    w.clock.advance(2 * MIN);
    w.sites.users.get(2)!.sites = live;
    expect((await w.sweep()).unpinned).toEqual([]);
    expect(w.pinOf(B1)).toBeDefined();
    expect(w.pinOf(B1)!.hiddenSince).toBeUndefined();
    expect(w.pinOf(B1)!.hiddenAs).toBeUndefined();
    expect((await w.view.current()).items.map((i) => i.pin.projectId)).toEqual([A1, B1]);
  });

  function denyPublishing(w: { acl: { decide(id: { id: number; login: string }): AclDecision } }): void {
    const decide = w.acl.decide.bind(w.acl);
    w.acl.decide = (id) => (id.id === 2 ? ({ ...decide(id), publish: false } as AclDecision) : decide(id));
  }
  it.each([
    ['access', (w: World) => w.acl.denied.add(2), 'bob/waves'],
    ['not-allowed', denyPublishing, 'bob/waves'],
    ['login', (w: World) => (w.users.profiles.get(2)!.login = '_unbound-2'), '_unbound-2/waves'],
    ['project-gone', (w: World) => delete w.users.profiles.get(2)!.projects[B1], 'bob/waves'],
  ] as const)('%s: graced — the sighting persisted, removed after 10 minutes of the same state', async (state, make, target) => {
    const w = await pinned();
    make(w);
    const t0 = w.clock.now();
    expect((await w.sweep()).unpinned).toEqual([]);
    const sighted = w.pinOf(B1)!;
    expect([sighted.hiddenSince, sighted.hiddenAs]).toEqual([w.iso(t0), state]);
    expect((await w.view.current()).items.map((i) => i.pin.projectId)).toEqual([A1]);
    w.clock.set(t0 + GRACE - 1);
    expect((await w.sweep()).unpinned).toEqual([]);
    w.clock.set(t0 + GRACE);
    expect((await w.sweep()).unpinned).toEqual([{ userId: 2, projectId: B1, reason: state }]);
    expect(w.unpins()).toEqual([[target, state, null, 'ok']]);
    expect(w.pinOf(A1)).toBeDefined();
  });

  it('the state clears within the grace: the sighting is cleared, a later sighting starts again', async () => {
    const w = await pinned();
    w.acl.denied.add(2);
    const t0 = w.clock.now();
    await w.sweep();
    w.clock.set(t0 + 5 * MIN);
    w.acl.denied.delete(2); // the ACL fixed
    await w.sweep();
    expect(w.pinOf(B1)!.hiddenSince).toBeUndefined();
    w.clock.set(t0 + 8 * MIN);
    w.acl.denied.add(2);
    await w.sweep();
    expect(w.pinOf(B1)!.hiddenSince).toBe(w.iso(t0 + 8 * MIN));
    w.clock.set(t0 + GRACE + MIN);
    expect((await w.sweep()).unpinned).toEqual([]);
    w.clock.set(t0 + 8 * MIN + GRACE);
    expect((await w.sweep()).unpinned).toEqual([{ userId: 2, projectId: B1, reason: 'access' }]);
  });

  it('another graced state restarts the grace (the sighting names the state)', async () => {
    const w = await pinned();
    w.acl.denied.add(2);
    const t0 = w.clock.now();
    await w.sweep();
    w.clock.set(t0 + 6 * MIN);
    w.acl.denied.delete(2);
    w.users.profiles.get(2)!.login = '_unbound-2';
    await w.sweep();
    expect([w.pinOf(B1)!.hiddenSince, w.pinOf(B1)!.hiddenAs]).toEqual([w.iso(t0 + 6 * MIN), 'login']);
    w.clock.set(t0 + GRACE);
    expect((await w.sweep()).unpinned).toEqual([]);
  });

  it('a new sweep (a gateway restart) continues from the persisted sighting', async () => {
    const w = await pinned();
    w.acl.denied.add(2);
    const t0 = w.clock.now();
    await w.sweep();
    // a restart at minute 6: a new view and a new sweep over the same store
    w.clock.set(t0 + 6 * MIN);
    const view2 = createFeaturedView({ config: w.config, sites: w.sites, cards: w.cards, users: w.users, acl: w.acl, clock: w.clock, log: () => {} });
    expect((await sweepFeatured({ view: view2, sites: w.sites, audit: w.audit, clock: w.clock, log: () => {} })).unpinned).toEqual([]);
    expect(w.pinOf(B1)!.hiddenSince).toBe(w.iso(t0));
    w.clock.set(t0 + GRACE);
    expect((await sweepFeatured({ view: view2, sites: w.sites, audit: w.audit, clock: w.clock, log: () => {} })).unpinned).toEqual([{ userId: 2, projectId: B1, reason: 'access' }]);
  });

  it('while the view (or a pin) is unknown nothing changes; the time counts only if the same state is seen again after it', async () => {
    const w = await pinned();
    w.acl.denied.add(2);
    const t0 = w.clock.now();
    await w.sweep();
    w.clock.set(t0 + 4 * MIN);
    w.sites.damaged = true; // the whole view unknown
    const marks: unknown[] = [];
    const markHidden = w.sites.markHidden.bind(w.sites);
    w.sites.markHidden = async (u) => {
      marks.push(u);
      return markHidden(u);
    };
    expect(await w.sweep()).toEqual({ unpinned: [], marked: 0, cleared: 0 });
    expect(marks).toEqual([]);
    w.clock.set(t0 + GRACE + MIN);
    expect((await w.sweep()).unpinned).toEqual([]);
    w.sites.damaged = false;
    // one pin unknown (its profile cannot be read): untouched
    const get = w.users.get.bind(w.users);
    w.users.get = async (id) => (id === 2 ? Promise.reject(new Error('damaged')) : get(id));
    expect((await w.sweep()).unpinned).toEqual([]);
    expect(w.pinOf(B1)!.hiddenSince).toBe(w.iso(t0));
    w.users.get = get;
    // the same state seen again: the time counted
    expect((await w.sweep()).unpinned).toEqual([{ userId: 2, projectId: B1, reason: 'access' }]);
    // a damaged featured.json: nothing either
    const d = await pinned();
    d.users.profiles.get(2)!.noFeature = true;
    d.sites.featuredDamage = 'featured.json is not valid JSON';
    expect((await d.sweep()).unpinned).toEqual([]);
  });

  it('changed and over-limit are never removed; a stale sighting on them (or on a shown pin) is cleared', async () => {
    const w = await pinned();
    await w.sites.markHidden([{ userId: 1, projectId: A1, pinnedAt: w.pinOf(A1)!.pinnedAt, hidden: { since: w.iso(), as: 'access' } }]);
    await w.publish(2, B1); // changed
    await w.sites.markHidden([{ userId: 2, projectId: B1, pinnedAt: w.pinOf(B1)!.pinnedAt, hidden: { since: w.iso(), as: 'login' } }]);
    w.clock.advance(GRACE * 3);
    const r = await w.sweep();
    expect(r).toEqual({ unpinned: [], marked: 0, cleared: 2 });
    expect([w.pinOf(A1)!.hiddenAs, w.pinOf(B1)!.hiddenAs]).toEqual([undefined, undefined]);
  });

  it('compare and delete: a pin unpinned and pinned again after the view was built survives; its sighting is not overwritten', async () => {
    const w = await pinned();
    w.sites.users.get(2)!.block = { by: 'root', at: 'x', reason: 'y' };
    const stale = await w.view.current();
    // meanwhile: unblocked, unpinned and pinned again (a new pinnedAt)
    w.sites.users.get(2)!.block = null;
    await w.sites.unpin(2, B1, 'admin');
    w.clock.advance(1000);
    await w.pin(2, B1);
    const fixed: FeaturedViewSource = { current: async () => stale, invalidate: () => {} };
    expect((await w.sweep({ view: fixed })).unpinned).toEqual([]);
    expect(w.pinOf(B1)).toBeDefined();
    expect(w.unpins()).toEqual([]);
    // a stale sighting for the new pin is ignored by the store (the update carries the old pinnedAt)
    w.users.profiles.get(2)!.login = '_unbound-2';
    const stale2 = await (async () => {
      w.view.invalidate();
      return w.view.current();
    })();
    await w.sites.unpin(2, B1, 'admin');
    w.clock.advance(1000);
    await w.pin(2, B1);
    await w.sweep({ view: { current: async () => stale2, invalidate: () => {} } });
    expect(w.pinOf(B1)!.hiddenSince).toBeUndefined();
  });

  it('an audit failure goes to the journal and the unpin stays', async () => {
    const w = await pinned();
    w.users.profiles.get(2)!.noFeature = true;
    w.audit.fail = true;
    expect((await w.sweep()).unpinned).toEqual([{ userId: 2, projectId: B1, reason: 'opted-out' }]);
    expect(w.pinOf(B1)).toBeUndefined();
    expect(w.logs.some((l) => l.includes('featured-unpin') && l.includes('bob/waves'))).toBe(true);
  });

  it('a store that refuses an unpin or a sighting: the journal, the other pins still handled', async () => {
    const w = await pinned();
    w.users.profiles.get(2)!.noFeature = true;
    w.users.profiles.get(1)!.noFeature = true;
    const unpin = w.sites.unpin.bind(w.sites);
    w.sites.unpin = async (userId, projectId, reason, o) => (userId === 1 ? Promise.reject(new Error('ENOSPC: no space left on device')) : unpin(userId, projectId, reason, o));
    expect((await w.sweep()).unpinned).toEqual([{ userId: 2, projectId: B1, reason: 'opted-out' }]);
    expect(w.logs.some((l) => l.includes('ENOSPC'))).toBe(true);
    const m = await pinned();
    m.acl.denied.add(2);
    m.sites.markHidden = async () => Promise.reject(new Error('EROFS: read-only file system'));
    await expect(m.sweep()).resolves.toMatchObject({ marked: 0 });
    expect(m.logs.some((l) => l.includes('EROFS'))).toBe(true);
  });

  it('retries the store\'s pending removals (a takedown whose featured.json write failed)', async () => {
    const w = await pinned();
    w.sites.faults.featuredWrite = () => new Error('EIO');
    const out = {};
    await w.sites.unpublish(2, B1, 'cli', { by: 'host', reason: 'x' }, out);
    expect(w.sites.pending).toHaveLength(1);
    expect(w.sites.pins.map((p) => p.projectId)).toEqual([A1, B1]);
    w.sites.faults.featuredWrite = undefined;
    await w.sweep();
    expect(w.sites.pending).toEqual([]);
    expect(w.sites.pins.map((p) => p.projectId)).toEqual([A1]);
  });
});

describe('startFeaturedSweeps (spec §13.16: every 60 s, in the background)', () => {
  it('runs once at start and every interval; never two runs at once; stop() ends it', async () => {
    let calls = 0;
    const gate: { release?: () => void } = {};
    const empty: FeaturedView = { state: 'ok', key: 'k', items: [], hidden: [], pins: 0, picture: () => null };
    const view: FeaturedViewSource = {
      current: async () => {
        calls++;
        if (calls === 2) await new Promise<void>((r) => (gate.release = r));
        return empty;
      },
      invalidate: () => {},
    };
    const sites = fakeSites(manualClock());
    const s = startFeaturedSweeps({ view, sites, audit: memoryAudit(), clock: manualClock(), log: () => {}, intervalMs: 10 });
    try {
      await vi.waitFor(() => expect(gate.release).toBeDefined());
      const held = s.runs();
      // the held run blocks every tick meanwhile
      await new Promise((r) => setTimeout(r, 60));
      expect(calls).toBe(2);
      expect(s.runs()).toBe(held);
      gate.release!();
      await vi.waitFor(() => expect(calls).toBeGreaterThan(3));
    } finally {
      s.stop();
    }
    const after = calls;
    await new Promise((r) => setTimeout(r, 50));
    expect(calls).toBeLessThanOrEqual(after + 1);
    const settled = calls;
    await new Promise((r) => setTimeout(r, 50));
    expect(calls).toBe(settled);
  });

  it('stop() clears both of its timers', () => {
    vi.useFakeTimers();
    try {
      const before = vi.getTimerCount();
      const view: FeaturedViewSource = { current: async () => ({ state: 'ok', key: 'k', items: [], hidden: [], pins: 0, picture: () => null }), invalidate: () => {} };
      const s = startFeaturedSweeps({ view, sites: fakeSites(manualClock()), audit: memoryAudit(), clock: manualClock(), log: () => {}, intervalMs: 10 });
      expect(vi.getTimerCount()).toBe(before + 2);
      s.stop();
      expect(vi.getTimerCount()).toBe(before);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a run that throws is logged and the next one runs', async () => {
    let calls = 0;
    const logs: string[] = [];
    const view: FeaturedViewSource = {
      current: async () => {
        calls++;
        throw new Error('boom');
      },
      invalidate: () => {},
    };
    const s = startFeaturedSweeps({ view, sites: fakeSites(manualClock()), audit: memoryAudit(), clock: manualClock(), log: (l) => logs.push(l), intervalMs: 10 });
    try {
      await vi.waitFor(() => expect(calls).toBeGreaterThanOrEqual(2));
      expect(logs.some((l) => l.includes('featured') && l.includes('boom'))).toBe(true);
    } finally {
      s.stop();
    }
  });
});
