/**
 * *(featured, spec §13.16 Card data)* `siteCards.ts`, the per-version card cache, on a real site store in a temp
 * folder: one extraction per version, at most 4 at once, the budget of `getAll` and `onLate`, definitive outcomes kept
 * (an LRU), I/O errors retried after 60 s on the injected clock, `forget`.
 */
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { SiteRecord, SiteStore } from '../contracts';
import { manualClock } from '../testing/serviceFakes';
import { createSiteCards, SITE_CARD_CACHE_VERSIONS, SITE_CARD_CONCURRENCY, SITE_CARD_RETRY_MS } from './siteCards';
import { openSiteStore, type LocalSiteStore } from './sites';

const WIN = process.platform === 'win32';

/** A 1200 × 630 PNG (IHDR, IDAT, IEND; the checks read only the header and the chunk order). */
function png(w = 1200, h = 630): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    return Buffer.concat([len, Buffer.from(type, 'latin1'), data, Buffer.alloc(4)]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', Buffer.alloc(10)), chunk('IEND', Buffer.alloc(0))]);
}

let dataDir: string;
let store: LocalSiteStore;
beforeEach(async () => {
  dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg site cards ü-'));
  store = await openSiteStore({ dataDir, clock: manualClock(), refreshMs: 0, log: () => undefined });
});
afterEach(async () => {
  await store.close();
  await fsp.rm(dataDir, { recursive: true, force: true });
});

let next = 0;
async function publish(files: Record<string, Buffer | string>): Promise<SiteRecord> {
  const projectId = (++next).toString(16).padStart(12, '0');
  const st = await store.stage(1, projectId);
  for (const [p, body] of Object.entries(files)) {
    const b = Buffer.from(body);
    await st.add(
      p,
      b.length,
      (async function* () {
        yield b;
      })(),
    );
  }
  await st.seal({ slug: `w${next}`, compile: '20261001-120000', skipped: 0 });
  return st.commit({ epoch: store.ofUser(1).epoch, makeDefault: false, stillValid: async () => true });
}
const withPicture = (title: string) => publish({ 'index.html': `<head><title>${title}</title><meta property="og:image" content="og.png"></head>`, 'og.png': png() });

/** The store's two reads, counted, with hooks to hold or fail them. */
function counted(s: SiteStore) {
  const c = {
    manifests: [] as string[],
    opens: [] as string[],
    running: 0,
    most: 0,
    hold: null as Promise<void> | null,
    failOpen: null as (() => Error | null) | null,
  };
  const sites: Pick<SiteStore, 'manifest' | 'open'> = {
    async manifest(version) {
      c.manifests.push(version);
      c.running++;
      c.most = Math.max(c.most, c.running);
      try {
        if (c.hold) await c.hold;
        return await s.manifest(version);
      } finally {
        c.running--;
      }
    },
    async open(version, index) {
      c.opens.push(version);
      const e = c.failOpen?.();
      if (e) throw e;
      return s.open(version, index);
    },
  };
  return { c, sites };
}
const deferred = () => {
  let release!: () => void;
  const p = new Promise<void>((r) => (release = r));
  return { p, release };
};
const emfile = () => Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' });

describe.skipIf(WIN)('the card cache (spec §13.16 Card data) — cloud mode is Linux-only (spec §13)', () => {
  it('the constants of the spec', () => {
    expect([SITE_CARD_CONCURRENCY, SITE_CARD_CACHE_VERSIONS, SITE_CARD_RETRY_MS]).toEqual([4, 4096, 60_000]);
  });

  it('one extraction per version: concurrent gets share it, later ones are answered from memory', async () => {
    const v = await withPicture('Synth');
    const { c, sites } = counted(store);
    const cards = createSiteCards({ sites, clock: manualClock(), log: () => undefined });
    const [a, b] = await Promise.all([cards.get(v.version), cards.get(v.version)]);
    expect(a).toEqual({ title: 'Synth', image: expect.objectContaining({ path: 'og.png', mime: 'image/png', width: 1200, height: 630 }) });
    expect(b).toBe(a);
    expect(await cards.get(v.version)).toEqual(a);
    expect(c.manifests).toEqual([v.version]);
    expect(c.opens).toEqual([v.version, v.version]);
    // a definitive "no picture" is kept too
    const plain = await publish({ 'index.html': '<title>Plain</title><meta property="og:image" content="nope.png">' });
    expect(await cards.get(plain.version)).toEqual({ title: 'Plain' });
    expect(await cards.get(plain.version)).toEqual({ title: 'Plain' });
    expect(c.manifests.filter((x) => x === plain.version)).toHaveLength(1);
  });

  it(`at most ${SITE_CARD_CONCURRENCY} extractions at once (the gateway's option sets it)`, async () => {
    const versions = await Promise.all(Array.from({ length: 10 }, (_, i) => withPicture(`W${i}`)));
    const { c, sites } = counted(store);
    const gate = deferred();
    c.hold = gate.p;
    const cards = createSiteCards({ sites, clock: manualClock(), log: () => undefined });
    const all = versions.map((v) => cards.get(v.version));
    await new Promise((r) => setTimeout(r, 30));
    expect(c.running).toBe(SITE_CARD_CONCURRENCY);
    gate.release();
    expect((await Promise.all(all)).map((x) => x?.title)).toEqual(versions.map((_, i) => `W${i}`));
    expect(c.most).toBe(SITE_CARD_CONCURRENCY);
    const two = counted(store);
    const g2 = deferred();
    two.c.hold = g2.p;
    const narrow = createSiteCards({ sites: two.sites, clock: manualClock(), log: () => undefined, concurrency: 2 });
    const p = versions.map((v) => narrow.get(v.version));
    await new Promise((r) => setTimeout(r, 30));
    expect(two.c.running).toBe(2);
    g2.release();
    await Promise.all(p);
  });

  it('getAll answers the cards ready within the budget; a late card arrives through onLate, then from memory', async () => {
    const fast = await withPicture('Fast');
    const slow = await withPicture('Slow');
    const { c, sites } = counted(store);
    const cards = createSiteCards({ sites, clock: manualClock(), log: () => undefined });
    await cards.get(fast.version);
    const gate = deferred();
    c.hold = gate.p;
    const late: string[] = [];
    const off = cards.onLate((v) => late.push(v));
    const began = performance.now();
    const got = await cards.getAll([fast.version, slow.version, fast.version], 80);
    expect(performance.now() - began).toBeLessThan(1500);
    expect([...got.keys()]).toEqual([fast.version]);
    expect(late).toEqual([]);
    gate.release();
    await cards.get(slow.version);
    await new Promise((r) => setTimeout(r, 0));
    expect(late).toEqual([slow.version]);
    expect([...(await cards.getAll([slow.version, fast.version], 0)).keys()].sort()).toEqual([fast.version, slow.version].sort());
    off();
    // a budget that suffices: no late event
    const third = await withPicture('Third');
    c.hold = null;
    expect((await cards.getAll([third.version], 5000)).get(third.version)?.title).toBe('Third');
    expect(late).toEqual([slow.version]);
  });

  it('an I/O error (EMFILE) is retried after 60 s on the injected clock; null meanwhile, without trying', async () => {
    const v = await withPicture('Retry');
    const clock = manualClock();
    const lines: string[] = [];
    const { c, sites } = counted(store);
    let failures = 1;
    c.failOpen = () => (failures-- > 0 ? emfile() : null);
    const cards = createSiteCards({ sites, clock, log: (l) => lines.push(l) });
    expect(await cards.get(v.version)).toBeNull();
    expect(lines.join('\n')).toMatch(new RegExp(`${v.version}.*EMFILE`));
    clock.advance(SITE_CARD_RETRY_MS - 1);
    expect(await cards.get(v.version)).toBeNull();
    expect((await cards.getAll([v.version], 50)).size).toBe(0);
    expect(c.manifests).toHaveLength(1);
    clock.advance(1);
    expect(await cards.get(v.version)).toMatchObject({ title: 'Retry' });
    expect(c.manifests).toHaveLength(2);
  });

  it('a version that is gone (no manifest) is null and tried again after 60 s; a damaged one is logged', async () => {
    const clock = manualClock();
    const lines: string[] = [];
    const { c, sites } = counted(store);
    const cards = createSiteCards({ sites, clock, log: (l) => lines.push(l) });
    const gone = 'a'.repeat(24);
    expect(await cards.get(gone)).toBeNull();
    expect(await cards.get(gone)).toBeNull();
    expect(c.manifests).toEqual([gone]);
    clock.advance(SITE_CARD_RETRY_MS);
    expect(await cards.get(gone)).toBeNull();
    expect(c.manifests).toEqual([gone, gone]);
    expect(await cards.get('not a version')).toBeNull();
    const v = await withPicture('Damaged');
    await fsp.writeFile(path.join(dataDir, 'sites', 'v', v.version, 'manifest.json'), '{');
    expect(await cards.get(v.version)).toBeNull();
    expect(lines.join('\n')).toMatch(new RegExp(`${v.version}.*damaged`));
  });

  it('the LRU holds at least the largest getAll (the admin page asks for every live site\'s card): repeated loads extract each card once', async () => {
    const vs: string[] = [];
    for (const t of ['A', 'B', 'C', 'D', 'E']) vs.push((await withPicture(t)).version);
    const { c, sites } = counted(store);
    const cards = createSiteCards({ sites, clock: manualClock(), log: () => undefined, maxVersions: 2 });
    for (let load = 0; load < 3; load++) expect((await cards.getAll(vs, 5000)).size, `load ${load}`).toBe(5);
    expect(c.manifests).toHaveLength(5);
    // still an LRU past that size: a sixth version evicts the least recently used one (A)
    const f = (await withPicture('F')).version;
    await cards.get(f);
    const count = (v: string) => c.manifests.filter((x) => x === v).length;
    for (const v of vs.slice(1)) await cards.get(v);
    expect(vs.slice(1).map(count)).toEqual([1, 1, 1, 1]);
    await cards.get(vs[0]);
    expect(count(vs[0])).toBe(2);
  });

  it('the LRU keeps the most recently used versions; forget drops one (also while it is being made)', async () => {
    const [a, b, d] = [await withPicture('A'), await withPicture('B'), await withPicture('D')];
    const { c, sites } = counted(store);
    const cards = createSiteCards({ sites, clock: manualClock(), log: () => undefined, maxVersions: 2 });
    await cards.get(a.version);
    await cards.get(b.version);
    await cards.get(a.version); // a is the most recent now
    await cards.get(d.version); // b goes
    const count = (v: string) => c.manifests.filter((x) => x === v).length;
    await cards.get(a.version);
    expect([count(a.version), count(b.version), count(d.version)]).toEqual([1, 1, 1]);
    await cards.get(b.version);
    expect(count(b.version)).toBe(2);
    // forget
    cards.forget(b.version);
    await cards.get(b.version);
    expect(count(b.version)).toBe(3);
    // forgotten while being made: the result is not kept (the next get makes it again)
    cards.forget(d.version);
    const gate = deferred();
    c.hold = gate.p;
    const making = cards.get(d.version);
    await new Promise((r) => setTimeout(r, 10));
    cards.forget(d.version);
    gate.release();
    expect(await making).toMatchObject({ title: 'D' });
    c.hold = null;
    const before = count(d.version);
    await cards.get(d.version);
    expect(count(d.version)).toBe(before + 1);
    // a get while one is being made, after a forget, starts its own and keeps it
    const g2 = deferred();
    c.hold = g2.p;
    cards.forget(d.version);
    const first = cards.get(d.version);
    cards.forget(d.version);
    const second = cards.get(d.version);
    g2.release();
    await Promise.all([first, second]);
    c.hold = null;
    const after = count(d.version);
    await cards.get(d.version);
    expect(count(d.version)).toBe(after);
  });

  it('a large index.html and picture are read only as far as the spec says (256 KiB each)', async () => {
    const big = Buffer.concat([Buffer.from('<head><title>Big</title><meta property="og:image" content="og.png"></head>'), Buffer.alloc(3 * 1024 * 1024, 0x20)]);
    const pic = Buffer.concat([png(), Buffer.alloc(2 * 1024 * 1024)]);
    const v = await publish({ 'index.html': big, 'og.png': pic });
    const read: number[] = [];
    const sites: Pick<SiteStore, 'manifest' | 'open'> = {
      manifest: (version) => store.manifest(version),
      async open(version, index) {
        const fh = await store.open(version, index);
        const orig = fh.read.bind(fh) as (...a: unknown[]) => Promise<{ bytesRead: number }>;
        (fh as unknown as { read: (...a: unknown[]) => Promise<{ bytesRead: number }> }).read = async (...a: unknown[]) => {
          const r = await orig(...a);
          read.push(r.bytesRead);
          return r;
        };
        return fh;
      },
    };
    const cards = createSiteCards({ sites, clock: manualClock(), log: () => undefined });
    expect(await cards.get(v.version)).toMatchObject({ title: 'Big', image: { size: pic.length } });
    expect(read.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(2 * 256 * 1024);
  });
});
