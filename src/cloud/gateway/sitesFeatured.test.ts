/**
 * *(featured, spec §13.16 Pins)* The pins of the site store (`sites.ts`): `featured.json` on disk next to `index.json`
 * and `blocks.json` — freshness, pin / approve / move, compare-and-delete, contained damage, takedowns that unpin in
 * the same write (featured.json first), pending removals, re-attached orphans, `rebuild-index`, and the opt-out / pin
 * race under `sites/.lock`.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { FEATURED_REFUSAL_TEXT } from '../../shared/featured';
import { makeRng } from '../../shared/testHelpers';
import type { FeaturedOut, FeaturedPin, FeaturedPinRequest, ProjectRecord, SiteRecord, UserProfile } from '../contracts';
import { manualClock, profile } from '../testing/serviceFakes';
import { checkedFeaturedText, featuredTextProblem } from './featuredFile';
import { openSiteStore, rebuildSiteIndex, SiteStoreError, type LocalSiteStore, type SiteStoreOptions } from './sites';

const WIN = process.platform === 'win32';
const COMPILE = '20261001-120000';
const COMPILE2 = '20261002-120000';
const T0 = Date.parse('2026-10-01T10:00:00.000Z');

let dataDir: string;
const stores: LocalSiteStore[] = [];
beforeEach(async () => {
  dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg featured ü-'));
});
afterEach(async () => {
  for (const s of stores.splice(0)) await s.close();
  await fsp.rm(dataDir, { recursive: true, force: true });
});

const sitesDir = () => path.join(dataDir, 'sites');
const featuredFile = () => path.join(sitesDir(), 'featured.json');
const open = async (o: Partial<SiteStoreOptions> = {}) => {
  const s = await openSiteStore({ dataDir, clock: o.clock ?? manualClock(T0), refreshMs: 0, log: () => undefined, ...o });
  stores.push(s);
  return s;
};

async function* chunks(b: Buffer): AsyncIterable<Buffer> {
  yield b;
}

async function publish(s: LocalSiteStore, userId: number, projectId: string, slug: string, o: { compile?: string; body?: string } = {}): Promise<SiteRecord> {
  const st = await s.stage(userId, projectId);
  const b = Buffer.from(o.body ?? `<p>${slug}</p>`);
  await st.add('index.html', b.length, chunks(b));
  await st.seal({ slug, compile: o.compile ?? COMPILE, skipped: 0 });
  return st.commit({ epoch: s.ofUser(userId).epoch, makeDefault: false, stillValid: async () => true });
}

const P1 = 'aaaaaaaaaaaa';
const P2 = 'bbbbbbbbbbbb';
const P3 = 'cccccccccccc';
const P4 = 'dddddddddddd';
const proj = (id: string, slug: string): ProjectRecord => ({ id, slug, previewId: 'abcdefghijklmnop', createdAt: '2026-10-01T00:00:00.000Z' });
const enospc = () => Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
const readText = () => fs.readFileSync(featuredFile(), 'utf8');
const filePins = (): FeaturedPin[] => (JSON.parse(readText()) as { pins: FeaturedPin[] }).pins;
const keys = (pins: readonly FeaturedPin[]) => pins.map((p) => `${p.userId}/${p.projectId}`);
const req = (r: Partial<FeaturedPinRequest> & Pick<FeaturedPinRequest, 'userId' | 'projectId'>): FeaturedPinRequest => ({ by: 'alice', max: 50, ...r });
const expectCode = async (p: Promise<unknown>, code: string) => {
  const e = await p.then(
    () => null,
    (x: unknown) => x,
  );
  expect(e, `expected ${code}`).toBeInstanceOf(SiteStoreError);
  expect((e as SiteStoreError).code).toBe(code);
  return e as SiteStoreError;
};
/** A pin as an older copy of featured.json (or a hand edit) holds it. */
const handPin = (userId: number, projectId: string, o: Partial<FeaturedPin> = {}): FeaturedPin => ({
  userId,
  projectId,
  version: 'f'.repeat(24),
  compile: COMPILE,
  pinnedAt: '2026-09-30T10:00:00.000Z',
  pinnedBy: 'alice',
  ...o,
});
const writeFeatured = (pins: FeaturedPin[]) => fs.writeFileSync(featuredFile(), checkedFeaturedText(pins), { mode: 0o600 });

/** Two users: ann (1) with synth and drums, bob (2) with tune; the sweep has learned their logins. */
async function world(o: Partial<SiteStoreOptions> = {}) {
  const s = await open(o);
  const sites = { synth: await publish(s, 1, P1, 'synth'), drums: await publish(s, 1, P2, 'drums'), tune: await publish(s, 2, P3, 'tune') };
  const profiles: UserProfile[] = [profile(1, 'ann', 1, [proj(P1, 'synth'), proj(P2, 'drums'), proj(P4, 'empty')]), profile(2, 'bob', 2, [proj(P3, 'tune')])];
  await s.sweep(profiles);
  return { s, sites, profiles };
}

describe.skipIf(WIN)('featured.json in the site store (spec §13.16 Pins) — cloud mode is Linux-only (spec §13)', () => {
  it('missing = no pins; the first pin writes it (0600, atomically, a text featuredTextProblem accepts); another instance sees it, and the first sees the other\'s change within 1 s', async () => {
    const gw = await open({ clock: { now: () => Date.now() }, refreshMs: 1000 });
    const synth = await publish(gw, 1, P1, 'synth');
    const drums = await publish(gw, 1, P2, 'drums');
    expect(gw.featured()).toEqual({ state: 'ok', pins: [] });
    expect(fs.existsSync(featuredFile())).toBe(false);
    const r = await gw.pin(req({ userId: 1, projectId: P1 }));
    expect(r).toMatchObject({ action: 'pinned', position: 1, pin: { userId: 1, projectId: P1, version: synth.version, compile: synth.compile, pinnedBy: 'alice' } });
    expect(Date.parse(r.pin.pinnedAt)).toBeGreaterThan(0);
    expect(fs.statSync(featuredFile()).mode & 0o777).toBe(0o600);
    expect(featuredTextProblem(readText())).toBeNull();
    expect(fs.readdirSync(sitesDir()).filter((n) => n.endsWith('.tmp'))).toEqual([]);
    expect(gw.featured()).toEqual({ state: 'ok', pins: [r.pin] });
    // the host CLI's store: no timer, the file read at open
    const cli = await open({ create: false });
    expect(cli.featured().pins).toEqual([r.pin]);
    const began = performance.now();
    await cli.pin(req({ userId: 1, projectId: P2, at: 1, by: 'halugraph-cloud (host)' }));
    while (keys(gw.featured().pins).join() !== `1/${P2},1/${P1}`) {
      expect(performance.now() - began).toBeLessThan(2500);
      await new Promise((res) => setTimeout(res, 20));
    }
    expect(gw.featured().pins[0]).toMatchObject({ version: drums.version, pinnedBy: 'halugraph-cloud (host)' });
  });

  it('pin, approve, move and no-op: positions, the live build, the approval, the sighting cleared; nothing written for a no-op', async () => {
    const clock = manualClock(T0);
    const { s, sites } = await world({ clock });
    expect(await s.pin(req({ userId: 1, projectId: P1 }))).toMatchObject({ action: 'pinned', position: 1 });
    expect(await s.pin(req({ userId: 1, projectId: P2 }))).toMatchObject({ action: 'pinned', position: 2 });
    const tune = await s.pin(req({ userId: 2, projectId: P3, at: 1 }));
    expect(tune).toEqual({ action: 'pinned', position: 1, pin: { userId: 2, projectId: P3, version: sites.tune.version, compile: COMPILE, pinnedAt: '2026-10-01T10:00:00.000Z', pinnedBy: 'alice' } });
    expect(keys(s.featured().pins)).toEqual([`2/${P3}`, `1/${P1}`, `1/${P2}`]);
    expect(keys(filePins())).toEqual([`2/${P3}`, `1/${P1}`, `1/${P2}`]);
    // a move: `at` alone
    expect(await s.pin(req({ userId: 1, projectId: P2, at: 1 }))).toMatchObject({ action: 'moved', from: 3, position: 1 });
    expect(keys(s.featured().pins)).toEqual([`1/${P2}`, `2/${P3}`, `1/${P1}`]);
    // no-ops write nothing: neither at nor approve; at the same place
    const before = fs.statSync(featuredFile());
    const text = readText();
    clock.advance(1000);
    expect(await s.pin(req({ userId: 1, projectId: P1 }))).toMatchObject({ action: 'unchanged', position: 3 });
    expect(await s.pin(req({ userId: 1, projectId: P1, at: 3 }))).toMatchObject({ action: 'unchanged', position: 3 });
    expect(readText()).toBe(text);
    expect(fs.statSync(featuredFile()).ino).toBe(before.ino);
    // a republish: the pin keeps the approved build
    const synth2 = await publish(s, 1, P1, 'synth', { compile: COMPILE2, body: 'v2' });
    expect(s.featured().pins[2]).toMatchObject({ version: sites.synth.version, compile: COMPILE });
    // a move never approves
    expect(await s.pin(req({ userId: 1, projectId: P1, at: 1 }))).toMatchObject({ action: 'moved', from: 3, position: 1, pin: { version: sites.synth.version } });
    // the sweep's sighting, then an approval (with a move): the live build, approvedAt / By, the sighting cleared
    const pinnedAt = s.featured().pins[0].pinnedAt;
    await s.markHidden([{ userId: 1, projectId: P1, pinnedAt, hidden: { since: '2026-10-01T10:00:00.000Z', as: 'access' } }]);
    clock.advance(60_000);
    const ok = await s.pin(req({ userId: 1, projectId: P1, approve: true, build: COMPILE2, at: 2, by: 'carol' }));
    expect(ok).toEqual({
      action: 'approved',
      from: 1,
      position: 2,
      pin: { userId: 1, projectId: P1, version: synth2.version, compile: COMPILE2, pinnedAt, pinnedBy: 'alice', approvedAt: '2026-10-01T10:01:01.000Z', approvedBy: 'carol' },
    });
    expect(filePins()[1]).toEqual(ok.pin);
    // an approval in place keeps the place
    await publish(s, 1, P1, 'synth', { compile: '20261003-120000', body: 'v3' });
    expect(await s.pin(req({ userId: 1, projectId: P1, approve: true }))).toMatchObject({ action: 'approved', from: 2, position: 2, pin: { compile: '20261003-120000' } });
    expect(featuredTextProblem(readText())).toBeNull();
  });

  it('approve always re-approves: the build a pin already holds gets a new approvedAt / approvedBy (the sighting cleared), in place or moved', async () => {
    const clock = manualClock(T0);
    const { s, sites } = await world({ clock });
    await s.pin(req({ userId: 1, projectId: P1 }));
    await s.pin(req({ userId: 1, projectId: P2 }));
    const pinnedAt = s.featured().pins[0].pinnedAt;
    await s.markHidden([{ userId: 1, projectId: P1, pinnedAt, hidden: { since: '2026-10-01T10:00:00.000Z', as: 'access' } }]);
    clock.advance(60_000);
    const r = await s.pin(req({ userId: 1, projectId: P1, approve: true, build: COMPILE, by: 'carol' }));
    expect(r).toEqual({
      action: 'approved',
      from: 1,
      position: 1,
      pin: { userId: 1, projectId: P1, version: sites.synth.version, compile: COMPILE, pinnedAt, pinnedBy: 'alice', approvedAt: '2026-10-01T10:01:00.000Z', approvedBy: 'carol' },
    });
    expect(filePins()[0]).toEqual(r.pin);
    // again, later, by another admin, with a move
    clock.advance(1000);
    const again = await s.pin(req({ userId: 1, projectId: P1, approve: true, at: 2, by: 'dave' }));
    expect(again).toMatchObject({ action: 'approved', from: 1, position: 2, pin: { version: sites.synth.version, approvedAt: '2026-10-01T10:01:01.000Z', approvedBy: 'dave' } });
    expect(keys(filePins())).toEqual([`1/${P2}`, `1/${P1}`]);
  });

  it('expectPinned: the caller\'s view of the pin, checked under the lock — a move or an approval of a work no longer pinned, or a new pin of a work pinned meanwhile, is pins-changed and writes nothing', async () => {
    const { s } = await world();
    await s.pin(req({ userId: 1, projectId: P1 }));
    // another process (the host CLI) unpins it; this store's memory still has the pin (refreshMs 0)
    const cli = await open({ create: false });
    await cli.unpin(1, P1, 'cli');
    expect(keys(s.featured().pins)).toEqual([`1/${P1}`]);
    const text = readText();
    let checked = 0;
    const check = async () => {
      checked++;
      return null;
    };
    const moved = await expectCode(s.pin(req({ userId: 1, projectId: P1, at: 1, expectPinned: true })), 'pins-changed');
    expect(moved.message).toBe(FEATURED_REFUSAL_TEXT.pinsChanged('ann', 'synth'));
    await expectCode(s.pin(req({ userId: 1, projectId: P1, approve: true, build: COMPILE, expectPinned: true, check })), 'pins-changed');
    // also when the site is gone: the pins changed comes first
    await expectCode(s.pin(req({ userId: 1, projectId: P4, at: 1, expectPinned: true })), 'pins-changed');
    expect(checked).toBe(0);
    expect(readText()).toBe(text);
    expect(keys(s.featured().pins)).toEqual([]);
    // pinned meanwhile: a new pin is refused
    await cli.pin(req({ userId: 2, projectId: P3 }));
    await expectCode(s.pin(req({ userId: 2, projectId: P3, at: 1, expectPinned: false })), 'pins-changed');
    expect(keys(filePins())).toEqual([`2/${P3}`]);
    // as the caller saw it: done
    expect(await s.pin(req({ userId: 1, projectId: P1, expectPinned: false }))).toMatchObject({ action: 'pinned', position: 2 });
    expect(await s.pin(req({ userId: 1, projectId: P1, at: 1, expectPinned: true }))).toMatchObject({ action: 'moved', from: 2, position: 1 });
  });

  it('refusals write nothing: not-published, bad-position, too-many-pins (also max 0), build-changed, the caller\'s check under the lock', async () => {
    const { s } = await world();
    await s.pin(req({ userId: 1, projectId: P1 }));
    await s.pin(req({ userId: 1, projectId: P2 }));
    const text = readText();
    // a project without a site (a new pin, an approval)
    await expectCode(s.pin(req({ userId: 1, projectId: P4 })), 'not-published');
    await expectCode(s.pin(req({ userId: 9, projectId: P1 })), 'not-published');
    // positions: a new pin 1…n+1, a pinned work 1…n
    for (const at of [0, -1, 4, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) await expectCode(s.pin(req({ userId: 2, projectId: P3, at })), 'bad-position');
    for (const at of [0, 3, 2.5]) await expectCode(s.pin(req({ userId: 1, projectId: P1, at })), 'bad-position');
    // the limit: new pins only; a move or an approval at the limit is fine
    const many = await expectCode(s.pin(req({ userId: 2, projectId: P3, max: 2 })), 'too-many-pins');
    expect(many.message).toBe(FEATURED_REFUSAL_TEXT.tooMany(2, 2));
    const off = await expectCode(s.pin(req({ userId: 2, projectId: P3, max: 0 })), 'too-many-pins');
    expect(off.message).toBe(FEATURED_REFUSAL_TEXT.turnedOff);
    // build-changed: the build the caller saw is not the live one
    const changed = await expectCode(s.pin(req({ userId: 2, projectId: P3, build: '20250101-000000' })), 'build-changed');
    expect(changed.message).toBe(FEATURED_REFUSAL_TEXT.buildChanged('bob', 'tune'));
    await expectCode(s.pin(req({ userId: 1, projectId: P1, approve: true, build: '20250101-000000' })), 'build-changed');
    // the caller's check, under the lock, once; its refusal is thrown with the code
    let calls = 0;
    const optedOut = await expectCode(
      s.pin(
        req({
          userId: 2,
          projectId: P3,
          check: async () => {
            calls++;
            expect(fs.existsSync(path.join(sitesDir(), '.lock'))).toBe(true);
            return 'feature-opt-out';
          },
        }),
      ),
      'feature-opt-out',
    );
    expect(optedOut.message).toBe(FEATURED_REFUSAL_TEXT.optedOut('bob'));
    expect(calls).toBe(1);
    await expectCode(s.pin(req({ userId: 2, projectId: P3, check: async () => 'not-served' })), 'not-served');
    expect(readText()).toBe(text);
    expect(keys(s.featured().pins)).toEqual([`1/${P1}`, `1/${P2}`]);
    // max 2 is still fine for a move and an approval
    expect(await s.pin(req({ userId: 1, projectId: P2, at: 1, max: 2 }))).toMatchObject({ action: 'moved' });
    // a check that passes, then the pin
    expect(await s.pin(req({ userId: 2, projectId: P3, max: 3, check: async () => null }))).toMatchObject({ action: 'pinned', position: 3 });
  });

  it('a check under the lock sees the store as it is on disk (a block and an unpublish by another process a moment ago)', async () => {
    const { s } = await world();
    const cli = await open({ create: false });
    await cli.block(1, 'host', 'spam');
    await cli.unpublish(2, P3, 'cli', { by: 'host', reason: 'x' });
    // this store's timer has not run (refreshMs 0): its memory is older
    expect(s.ofUser(1).block).toBeNull();
    let seen: unknown = null;
    await expectCode(
      s.pin(
        req({
          userId: 1,
          projectId: P1,
          check: async () => {
            seen = { block: s.ofUser(1).block?.reason, tune: s.ofUser(2).sites.length };
            return s.ofUser(1).block ? 'not-served' : null;
          },
        }),
      ),
      'not-served',
    );
    expect(seen).toEqual({ block: 'spam', tune: 0 });
  });

  it('a pin whose site is gone (a restored older copy): moving and unpinning are allowed, approving is not-published', async () => {
    const { s } = await world();
    writeFeatured([handPin(1, P4), handPin(1, P1)]);
    await s.refresh();
    expect(keys(s.featured().pins)).toEqual([`1/${P4}`, `1/${P1}`]);
    await expectCode(s.pin(req({ userId: 1, projectId: P4, approve: true })), 'not-published');
    await expectCode(s.pin(req({ userId: 1, projectId: P4, at: 2, build: COMPILE })), 'not-published');
    expect(await s.pin(req({ userId: 1, projectId: P4, at: 2 }))).toMatchObject({ action: 'moved', from: 1, position: 2 });
    expect(await s.unpin(1, P4, 'admin')).toEqual([{ pin: handPin(1, P4), position: 2, reason: 'admin' }]);
  });

  it('unpin and markHidden compare and delete on pinnedAt; unpinning nothing changes nothing', async () => {
    const clock = manualClock(T0);
    const { s } = await world({ clock });
    const a = (await s.pin(req({ userId: 1, projectId: P1 }))).pin;
    clock.advance(1000);
    const b = (await s.pin(req({ userId: 2, projectId: P3 }))).pin;
    clock.advance(1000);
    const c = (await s.pin(req({ userId: 1, projectId: P2 }))).pin;
    const text = readText();
    // stale sightings and unpins are left alone
    expect(await s.unpin(1, P1, 'not-published', { pinnedAt: '2026-01-01T00:00:00.000Z' })).toEqual([]);
    await s.markHidden([{ userId: 1, projectId: P1, pinnedAt: '2026-01-01T00:00:00.000Z', hidden: { since: '2026-10-01T10:00:00.000Z', as: 'access' } }]);
    expect(await s.unpin(1, P4, 'admin')).toEqual([]);
    expect(await s.unpin(7, null, 'opted-out')).toEqual([]);
    expect(readText()).toBe(text);
    // a sighting, kept across a re-read; null clears both
    await s.markHidden([
      { userId: 1, projectId: P1, pinnedAt: a.pinnedAt, hidden: { since: '2026-10-01T10:05:00.000Z', as: 'not-published' } },
      { userId: 2, projectId: P3, pinnedAt: b.pinnedAt, hidden: { since: '2026-10-01T10:05:00.000Z', as: 'login' } },
    ]);
    expect(filePins()[0]).toEqual({ ...a, hiddenSince: '2026-10-01T10:05:00.000Z', hiddenAs: 'not-published' });
    const cli = await open({ create: false });
    expect(cli.featured().pins[1]).toMatchObject({ hiddenSince: '2026-10-01T10:05:00.000Z', hiddenAs: 'login' });
    await s.markHidden([{ userId: 2, projectId: P3, pinnedAt: b.pinnedAt, hidden: null }]);
    expect(filePins()[1]).toEqual(b);
    const same = readText();
    await s.markHidden([{ userId: 2, projectId: P3, pinnedAt: b.pinnedAt, hidden: null }]);
    expect(readText()).toBe(same);
    // compare and delete: the matching pin goes, with its former position
    expect(await s.unpin(1, P1, 'not-published', { pinnedAt: a.pinnedAt })).toEqual([{ pin: { ...a, hiddenSince: '2026-10-01T10:05:00.000Z', hiddenAs: 'not-published' }, position: 1, reason: 'not-published' }]);
    // every pin of a user: positions before the removal
    expect(await s.unpin(1, null, 'opted-out')).toEqual([{ pin: c, position: 2, reason: 'opted-out' }]);
    expect(s.featured().pins).toEqual([b]);
    expect(filePins()).toEqual([b]);
  });

  it.each([
    ['not JSON', (f: string) => fs.writeFileSync(f, '{"schema":1,"pins":[ SECRET-TOKEN-ab12'), /not valid JSON/],
    ['schema 2', (f: string) => fs.writeFileSync(f, JSON.stringify({ schema: 2, pins: [], SECRET: 'SECRET-TOKEN-ab12' })), /schema 2/],
    ['a work twice', (f: string) => fs.writeFileSync(f, JSON.stringify({ schema: 1, pins: [handPin(1, P1), handPin(1, P1, { pinnedBy: 'SECRET-TOKEN-ab12' })] })), /same work/],
    [
      'a symbolic link',
      (f: string) => {
        const target = path.join(dataDir, 'elsewhere.json');
        fs.writeFileSync(target, checkedFeaturedText([handPin(1, P1, { pinnedBy: 'SECRET-TOKEN-ab12' })]));
        fs.symlinkSync(target, f);
      },
      /featured\.json/,
    ],
    ['a FIFO', (f: string) => execFileSync('mkfifo', [f]), /not a regular file/],
    [
      'larger than 64 MiB',
      (f: string) => {
        fs.writeFileSync(f, '');
        fs.truncateSync(f, 64 * 1024 * 1024 + 1);
      },
      /larger than/,
    ],
  ])('damage is contained (%s): featured() damaged, state() ok, sites served; pinning refused; takedowns go on and leave the file as it was', async (_name, damage, problem) => {
    const lines: string[] = [];
    const { s, sites } = await world({ log: (l) => lines.push(l) });
    await s.pin(req({ userId: 1, projectId: P1 }));
    fs.rmSync(featuredFile());
    damage(featuredFile());
    const st = fs.lstatSync(featuredFile());
    const bytes = st.isFile() && st.size < 1024 * 1024 ? fs.readFileSync(featuredFile()) : null;
    await s.refresh();
    const f = s.featured();
    expect(f.state).toBe('damaged');
    expect(f.pins).toEqual([]);
    expect(f.problem).toMatch(problem);
    expect(f.problem).toMatch(/featured\.json/);
    expect(f.problem).not.toContain('SECRET');
    expect(s.state()).toBe('ok');
    expect(s.damage()).toBeNull();
    // sites are served as usual
    const m = await s.manifest(sites.synth.version);
    expect(m?.lookup('index.html')).toBe(0);
    const fh = await s.open(sites.synth.version, 0);
    expect((await fh.readFile()).toString()).toBe('<p>synth</p>');
    await fh.close();
    // pinning, approving, moving, unpinning and sightings: featured-unavailable
    await expectCode(s.pin(req({ userId: 2, projectId: P3 })), 'featured-unavailable');
    await expectCode(s.pin(req({ userId: 1, projectId: P1, at: 1 })), 'featured-unavailable');
    await expectCode(s.unpin(1, P1, 'admin'), 'featured-unavailable');
    await expectCode(s.markHidden([]), 'featured-unavailable');
    // takedowns and publishes go on, without touching it
    const out: FeaturedOut = {};
    expect(await s.unpublish(1, P1, 'user', undefined, out)).toMatchObject({ projectId: P1 });
    await s.block(2, 'alice', 'spam', out);
    expect(await s.unpublishAll(1, 'retired', out)).toHaveLength(1);
    await s.setDefault(2, null);
    expect(out.unpinned ?? []).toEqual([]);
    const after = fs.lstatSync(featuredFile());
    expect([after.ino, after.size, after.mtimeMs, after.mode]).toEqual([st.ino, st.size, st.mtimeMs, st.mode]);
    if (bytes) expect(fs.readFileSync(featuredFile()).equals(bytes)).toBe(true);
    // reported once, with the diagnostic code
    expect(lines.filter((l) => l.includes('cloud-featured-damaged'))).toHaveLength(1);
    expect(lines.join('\n')).not.toContain('SECRET');
    // the fix: delete it (every pin lost) — no pins, and pinning works again
    fs.rmSync(featuredFile());
    await s.refresh();
    expect(s.featured()).toEqual({ state: 'ok', pins: [] });
  });

  it('an index.json that cannot be used refuses pinning (sites-unavailable); featured.json stays readable', async () => {
    const { s } = await world();
    await s.pin(req({ userId: 1, projectId: P1 }));
    fs.writeFileSync(path.join(sitesDir(), 'index.json'), '{');
    await s.refresh();
    expect(s.state()).toBe('damaged');
    expect(s.featured().state).toBe('ok');
    await expectCode(s.pin(req({ userId: 1, projectId: P2 })), 'sites-unavailable');
    await expectCode(s.unpin(1, P1, 'admin'), 'sites-unavailable');
  });

  it.each([
    ['the owner\'s unpublish', 'unpublished', (s: LocalSiteStore, out: FeaturedOut) => s.unpublish(1, P1, 'user', undefined, out)],
    ['a trash', 'trashed', (s: LocalSiteStore, out: FeaturedOut) => s.unpublish(1, P1, 'trash', undefined, out)],
    ['an admin unpublish', 'quarantined', (s: LocalSiteStore, out: FeaturedOut) => s.unpublish(1, P1, 'admin', { by: 'alice', reason: 'x' }, out)],
    ['sites unpublish', 'quarantined', (s: LocalSiteStore, out: FeaturedOut) => s.unpublish(1, P1, 'cli', { by: 'host', reason: 'x', purge: true }, out)],
  ])('%s removes the work\'s pin in the same write, featured.json first (reason %s, the former position)', async (_name, reason, takedown) => {
    const order: string[] = [];
    const { s } = await world({ faults: { featuredWrite: () => void order.push('featured'), indexWrite: () => void order.push('index') } });
    await s.pin(req({ userId: 2, projectId: P3 }));
    const synth = (await s.pin(req({ userId: 1, projectId: P1 }))).pin;
    await s.pin(req({ userId: 1, projectId: P2 }));
    order.length = 0;
    const out: FeaturedOut = {};
    await takedown(s, out);
    expect(order).toEqual(['featured', 'index']);
    expect(out.unpinned).toEqual([{ pin: synth, position: 2, reason }]);
    expect(keys(filePins())).toEqual([`2/${P3}`, `1/${P2}`]);
    expect(keys(s.featured().pins)).toEqual([`2/${P3}`, `1/${P2}`]);
    // nothing to remove: nothing in out
    const again: FeaturedOut = {};
    await s.unpublish(1, P1, 'user', undefined, again);
    expect(again.unpinned ?? []).toEqual([]);
  });

  it('block and unpublishAll remove every pin of the user (blocked / retired); unblock brings nothing back; a takedown without a site still unpins', async () => {
    const { s } = await world();
    await s.pin(req({ userId: 1, projectId: P1 }));
    await s.pin(req({ userId: 2, projectId: P3 }));
    await s.pin(req({ userId: 1, projectId: P2 }));
    const out: FeaturedOut = {};
    await s.block(1, 'alice', 'spam', out);
    expect(out.unpinned?.map((r) => [r.pin.projectId, r.position, r.reason])).toEqual([
      [P1, 1, 'blocked'],
      [P2, 3, 'blocked'],
    ]);
    await s.unblock(1);
    expect(keys(s.featured().pins)).toEqual([`2/${P3}`]);
    const retired: FeaturedOut = {};
    await s.unpublishAll(2, 'retired', retired);
    expect(retired.unpinned?.map((r) => [r.pin.projectId, r.position, r.reason])).toEqual([[P3, 1, 'retired']]);
    expect(filePins()).toEqual([]);
    // a pin of a project with no site left (a restored copy): the takedown still removes it
    writeFeatured([handPin(1, P4)]);
    const gone: FeaturedOut = {};
    expect(await s.unpublish(1, P4, 'trash', undefined, gone)).toBeNull();
    expect(gone.unpinned).toEqual([{ pin: handPin(1, P4), position: 1, reason: 'trashed' }]);
    writeFeatured([handPin(2, P4), handPin(1, P4)]);
    const all: FeaturedOut = {};
    expect(await s.unpublishAll(1, 'user', all)).toHaveLength(2);
    expect(all.unpinned?.map((r) => [r.pin.userId, r.position, r.reason])).toEqual([[1, 2, 'unpublished']]);
    expect(keys(filePins())).toEqual([`2/${P4}`]);
  });

  it('a crash after featured.json was written leaves the pin removed and the site still published (never the reverse)', async () => {
    let crash = false;
    const { s, sites } = await world({ faults: { indexWrite: () => {
      if (crash) throw new Error('killed');
    } } });
    await s.pin(req({ userId: 1, projectId: P1 }));
    crash = true;
    await expect(s.unpublish(1, P1, 'user', undefined, {})).rejects.toThrow('killed');
    const after = await open({ create: false });
    expect(after.featured().pins).toEqual([]);
    expect(after.ofUser(1).sites.map((x) => x.version)).toContain(sites.synth.version);
    expect(s.featured().pins).toEqual([]);
  });

  it('a failed featured.json write never fails a takedown: the removal is pending (hidden at once), written at the next locked write or sweep', async () => {
    const lines: string[] = [];
    let failing = 0;
    const { s, profiles } = await world({
      log: (l) => lines.push(l),
      faults: {
        featuredWrite: () => {
          if (failing > 0) {
            failing--;
            throw enospc();
          }
        },
      },
    });
    await s.pin(req({ userId: 1, projectId: P1 }));
    await s.pin(req({ userId: 2, projectId: P3 }));
    const synth = s.featured().pins[0];
    failing = 1;
    const out: FeaturedOut = {};
    expect(await s.unpublish(1, P1, 'user', undefined, out)).toMatchObject({ projectId: P1 });
    expect(out.unpinned).toEqual([{ pin: synth, position: 1, reason: 'unpublished', pending: true }]);
    expect(lines.join('\n')).toMatch(/featured\.json.*ENOSPC/);
    // never shown again, though still on disk (another process still sees it there)
    expect(keys(s.featured().pins)).toEqual([`2/${P3}`]);
    expect(keys(filePins())).toEqual([`1/${P1}`, `2/${P3}`]);
    expect(keys((await open({ create: false })).featured().pins)).toEqual([`1/${P1}`, `2/${P3}`]);
    // a refresh keeps it hidden
    await s.refresh();
    expect(keys(s.featured().pins)).toEqual([`2/${P3}`]);
    // the retry fails again at a publish: the publish goes on, the removal stays pending
    failing = 1;
    await publish(s, 1, P2, 'drums', { compile: COMPILE2 });
    expect(keys(filePins())).toEqual([`1/${P1}`, `2/${P3}`]);
    // the next locked write that can write it does (here the sweep)
    await s.sweep(profiles);
    expect(keys(filePins())).toEqual([`2/${P3}`]);
    expect(keys(s.featured().pins)).toEqual([`2/${P3}`]);
    // pin / unpin / markHidden refuse on a failing write and change nothing
    failing = 3;
    await expect(s.pin(req({ userId: 1, projectId: P2 }))).rejects.toThrow('ENOSPC');
    await expect(s.unpin(2, P3, 'admin')).rejects.toThrow('ENOSPC');
    await expect(s.markHidden([{ userId: 2, projectId: P3, pinnedAt: s.featured().pins[0].pinnedAt, hidden: { since: '2026-10-01T10:00:00.000Z', as: 'access' } }])).rejects.toThrow('ENOSPC');
    expect(keys(filePins())).toEqual([`2/${P3}`]);
    expect(filePins()[0].hiddenAs).toBeUndefined();
  });

  it('pending removals are written by the next locked write (an unblock); the work pinned again later (another pinnedAt) is shown', async () => {
    const clock = manualClock(T0);
    let failing = false;
    const { s } = await world({ clock, faults: { featuredWrite: () => {
      if (failing) throw enospc();
    } } });
    await s.pin(req({ userId: 2, projectId: P3 }));
    failing = true;
    const out: FeaturedOut = {};
    await s.block(2, 'alice', 'spam', out);
    expect(out.unpinned?.[0]).toMatchObject({ reason: 'blocked', pending: true });
    failing = false;
    await s.unblock(2);
    expect(filePins()).toEqual([]);
    // the same work pinned again later is a new pin, not hidden by the old removal
    clock.advance(5000);
    await s.pin(req({ userId: 2, projectId: P3 }));
    expect(keys(s.featured().pins)).toEqual([`2/${P3}`]);
  });

  it('a republish keeps the pin and its approved build; a re-attached orphan re-keys it (repinned) with its approval; rebuild-index leaves featured.json byte-identical', async () => {
    const clock = manualClock(T0);
    const { s, sites } = await world({ clock });
    await s.pin(req({ userId: 1, projectId: P1 }));
    await s.pin(req({ userId: 2, projectId: P3 }));
    const synth2 = await publish(s, 1, P1, 'synth', { compile: COMPILE2, body: 'v2' });
    await s.pin(req({ userId: 1, projectId: P1, approve: true, build: COMPILE2, by: 'carol' }));
    const approved = s.featured().pins[0];
    expect(approved).toMatchObject({ version: synth2.version, approvedBy: 'carol' });
    // synth is renamed in a terminal: a new project record P4 with the same slug; the sweep re-attaches and re-keys
    const ev = await s.sweep([profile(1, 'ann', 1, [proj(P4, 'synth'), proj(P2, 'drums')]), profile(2, 'bob', 2, [proj(P3, 'tune')])]);
    expect(ev.reattached).toEqual([{ userId: 1, login: 'ann', slug: 'synth', fromProjectId: P1, projectId: P4 }]);
    expect(ev.repinned).toEqual([{ userId: 1, fromProjectId: P1, projectId: P4 }]);
    expect(s.featured().pins[0]).toEqual({ ...approved, projectId: P4 });
    expect(filePins()[0]).toEqual({ ...approved, projectId: P4 });
    // nothing more to re-key: no event
    expect((await s.sweep([profile(1, 'ann', 1, [proj(P4, 'synth'), proj(P2, 'drums')]), profile(2, 'bob', 2, [proj(P3, 'tune')])])).repinned ?? []).toEqual([]);
    // rebuild-index (also forced) never touches featured.json
    const text = readText();
    const ino = fs.statSync(featuredFile()).ino;
    await rebuildSiteIndex({ dataDir, clock, logins: new Map([[1, 'ann'], [2, 'bob']]), apply: true, force: true });
    fs.rmSync(path.join(sitesDir(), 'index.json'));
    await rebuildSiteIndex({ dataDir, clock, logins: new Map(), apply: true, force: false });
    expect(readText()).toBe(text);
    expect(fs.statSync(featuredFile()).ino).toBe(ino);
    void sites;
  });

  it('a re-attach onto a project that is already pinned does not re-key (no work twice)', async () => {
    const { s } = await world();
    await s.pin(req({ userId: 1, projectId: P1 }));
    writeFeatured([...filePins(), handPin(1, P4)]);
    await s.refresh();
    const ev = await s.sweep([profile(1, 'ann', 1, [proj(P4, 'synth'), proj(P2, 'drums')]), profile(2, 'bob', 2, [proj(P3, 'tune')])]);
    expect(ev.reattached).toHaveLength(1);
    expect(ev.repinned ?? []).toEqual([]);
    expect(keys(filePins())).toEqual([`1/${P1}`, `1/${P4}`]);
  });

  it('the opt-out / pin race: an owner who opts out while an admin pins never keeps a pin (100 seeded interleavings, two stores on one folder)', async () => {
    for (let seed = 1; seed <= 100; seed++) {
      const rng = makeRng(seed);
      await fsp.rm(sitesDir(), { recursive: true, force: true });
      const gw = await openSiteStore({ dataDir, clock: manualClock(T0), refreshMs: 0, log: () => undefined });
      const other = await openSiteStore({ dataDir, clock: manualClock(T0), refreshMs: 0, log: () => undefined, create: false });
      try {
        await publish(gw, 1, P1, 'synth');
        await publish(gw, 1, P2, 'drums');
        if (rng.chance(0.5)) await gw.pin(req({ userId: 1, projectId: P2 }));
        const owner = { noFeature: false };
        const wait = async () => {
          for (let i = rng.int(4); i > 0; i--) await (rng.chance(0.5) ? Promise.resolve() : new Promise((r) => setImmediate(r)));
        };
        const [admin, artist] = rng.chance(0.5) ? [gw, other] : [other, gw];
        const pinning = (async () => {
          await wait();
          try {
            await admin.pin(
              req({
                userId: 1,
                projectId: P1,
                check: async () => {
                  await wait();
                  return owner.noFeature ? 'feature-opt-out' : null;
                },
              }),
            );
          } catch (e) {
            if (!(e instanceof SiteStoreError && e.code === 'feature-opt-out')) throw e;
          }
        })();
        const optingOut = (async () => {
          await wait();
          owner.noFeature = true; // the profile write
          await wait();
          await artist.unpin(1, null, 'opted-out');
        })();
        await Promise.all([pinning, optingOut]);
        await gw.refresh();
        await other.refresh();
        expect(gw.featured().pins.filter((p) => p.userId === 1), `seed ${seed}`).toEqual([]);
        expect(other.featured().pins.filter((p) => p.userId === 1), `seed ${seed}`).toEqual([]);
      } finally {
        await gw.close();
        await other.close();
      }
    }
  });

  it('every text the store writes passes featuredTextProblem and reads back as featured() says (seeded operations, seed 4242)', async () => {
    const rng = makeRng(4242);
    const clock = manualClock(T0);
    const { s, profiles } = await world({ clock });
    const works: [number, string][] = [
      [1, P1],
      [1, P2],
      [2, P3],
    ];
    for (let i = 0; i < 150; i++) {
      clock.advance(1 + rng.int(5000));
      const [userId, projectId] = rng.pick(works);
      const n = s.featured().pins.length;
      const op = rng.int(7);
      try {
        if (op === 0) await s.pin(req({ userId, projectId, at: 1 + rng.int(n + 1) }));
        else if (op === 1) await s.pin(req({ userId, projectId, approve: true, at: n > 0 ? 1 + rng.int(n) : undefined }));
        else if (op === 2) await s.unpin(userId, rng.chance(0.3) ? null : projectId, 'admin');
        else if (op === 3) {
          const p = s.featured().pins.find((x) => x.userId === userId && x.projectId === projectId);
          if (p) await s.markHidden([{ userId, projectId, pinnedAt: p.pinnedAt, hidden: rng.chance(0.5) ? null : { since: new Date(clock.now()).toISOString(), as: rng.pick(['not-published', 'access', 'login'] as const) } }]);
        } else if (op === 4) await publish(s, userId, projectId, rng.pick(['synth', 'drums', 'tune']), { compile: rng.pick([COMPILE, COMPILE2]), body: String(i) });
        else if (op === 5) await s.unpublish(userId, projectId, rng.pick(['user', 'trash', 'admin'] as const), rng.chance(0.5) ? { by: 'alice', reason: 'x' } : undefined, {});
        else await s.sweep(profiles);
      } catch (e) {
        if (!(e instanceof SiteStoreError)) throw new Error(`seed 4242, step ${i}: ${(e as Error).message}`);
      }
      if (fs.existsSync(featuredFile())) {
        expect(featuredTextProblem(readText()), `seed 4242, step ${i}`).toBeNull();
        expect(filePins(), `seed 4242, step ${i}`).toEqual(s.featured().pins);
      }
    }
  });
});
