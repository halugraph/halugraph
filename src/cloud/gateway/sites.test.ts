import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { cpuMs, makeRng } from '../../shared/testHelpers';
import type { ProjectRecord, SiteRecord, UserProfile } from '../contracts';
import { manualClock, profile } from '../testing/serviceFakes';
import {
  inspectSiteStorage,
  LEFTOVER_AGE_MS,
  openSiteStore,
  parseSiteManifest,
  QUARANTINE_MS,
  rebuildSiteIndex,
  RETIRED_KEEP_MS,
  SiteStoreError,
  type LocalSiteStore,
  type SiteStoreOptions,
} from './sites';

const WIN = process.platform === 'win32';
const COMPILE = '20261001-120000';
const MiB = 1024 * 1024;

let dataDir: string;
const stores: LocalSiteStore[] = [];
beforeEach(async () => {
  dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg sites ü-'));
});
afterEach(async () => {
  for (const s of stores.splice(0)) await s.close();
  await fsp.rm(dataDir, { recursive: true, force: true });
});

const sitesDir = () => path.join(dataDir, 'sites');
const open = async (o: Partial<SiteStoreOptions> = {}) => {
  const s = await openSiteStore({ dataDir, clock: o.clock ?? manualClock(Date.now()), refreshMs: 0, log: () => undefined, ...o });
  stores.push(s);
  return s;
};

async function* chunks(b: Buffer, size = 7): AsyncIterable<Buffer> {
  for (let i = 0; i < b.length; i += size) yield b.subarray(i, i + size);
}

type Files = Record<string, string | Buffer>;
const SITE: Files = { 'index.html': '<p>hi</p>', 'assets/app.js': 'console.log(1)', 'assets/ü.png': Buffer.from([1, 2, 3]), 'docs/index.html': 'docs' };

async function publish(
  s: LocalSiteStore,
  userId: number,
  projectId: string,
  slug: string,
  files: Files = SITE,
  o: { makeDefault?: boolean; epoch?: number; stillValid?: () => Promise<boolean>; compile?: string; skipped?: number } = {},
): Promise<SiteRecord> {
  const st = await s.stage(userId, projectId);
  try {
    for (const [p, body] of Object.entries(files)) {
      const b = Buffer.from(body);
      await st.add(p, b.length, chunks(b));
    }
    await st.seal({ slug, compile: o.compile ?? COMPILE, skipped: o.skipped ?? 0 });
    return await st.commit({ epoch: o.epoch ?? s.ofUser(userId).epoch, makeDefault: o.makeDefault ?? false, stillValid: o.stillValid ?? (async () => true) });
  } catch (e) {
    await st.discard();
    throw e;
  }
}

const P1 = 'aaaaaaaaaaaa';
const P2 = 'bbbbbbbbbbbb';
const P3 = 'cccccccccccc';
const proj = (id: string, slug: string): ProjectRecord => ({ id, slug, previewId: 'abcdefghijklmnop', createdAt: '2026-10-01T00:00:00.000Z' });
const readJson = (f: string) => JSON.parse(fs.readFileSync(f, 'utf8'));
const listDir = (d: string) => (fs.existsSync(d) ? fs.readdirSync(d).sort() : []);
const versions = () => listDir(path.join(sitesDir(), 'v'));
const staging = () => listDir(path.join(sitesDir(), '.staging'));
const expectCode = async (p: Promise<unknown>, code: string) => {
  const e = await p.then(
    () => null,
    (x: unknown) => x,
  );
  expect(e, `expected ${code}`).toBeInstanceOf(SiteStoreError);
  expect((e as SiteStoreError).code).toBe(code);
  return e as SiteStoreError;
};
/** A copy of `from` (the disk at one instant: a crash in the middle of a write). Not fs.cp (AGENTS.md). */
async function copyTree(from: string, to: string): Promise<void> {
  await fsp.mkdir(to, { recursive: true });
  for (const e of await fsp.readdir(from, { withFileTypes: true })) {
    if (e.isDirectory()) await copyTree(path.join(from, e.name), path.join(to, e.name));
    else if (e.isFile()) await fsp.copyFile(path.join(from, e.name), path.join(to, e.name));
  }
}
const enospc = () => Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
const indexFile = () => path.join(sitesDir(), 'index.json');
const readAll = async (s: LocalSiteStore, version: string, i: number) => {
  const fh = await s.open(version, i);
  try {
    return await fh.readFile();
  } finally {
    await fh.close();
  }
};

describe.skipIf(WIN)('the site store (spec §13.13 Storage) — cloud mode is Linux-only (spec §13)', () => {
  it('opens sites/ (0700) with an empty index: state ok, unknown users have epoch 0 and nothing', async () => {
    const s = await open();
    expect(fs.statSync(sitesDir()).mode & 0o777).toBe(0o700);
    expect(s.state()).toBe('ok');
    expect(s.ofUser(7)).toEqual({ userId: 7, login: '', defaultProjectId: null, epoch: 0, sites: [], block: null });
    expect(s.all()).toEqual([]);
    expect(s.totals()).toEqual({ users: 0, sites: 0, bytes: 0, quarantinedBytes: 0, pendingBytes: 0 });
  });

  it('the gateway writes an empty index.json (0600) at start when there is none and v/ holds nothing; a crash in the first switch then leaves an unnamed leftover, not damaged storage', async () => {
    const clock = manualClock(Date.now());
    const s = await open({
      clock,
      faults: {
        // the first publish ever dies between the switch's rename and its index write: the disk at that instant
        indexWrite: async () => {
          await copyTree(sitesDir(), path.join(dataDir, 'crashed', 'sites'));
          throw new Error('the gateway died here');
        },
      },
    });
    expect(readJson(indexFile())).toEqual({ schema: 1, users: {}, retired: [], quarantined: [] });
    expect(fs.statSync(indexFile()).mode & 0o777).toBe(0o600);
    await expect(publish(s, 1, P1, 'synth')).rejects.toThrow(/died/);
    const crashed = path.join(dataDir, 'crashed');
    expect(listDir(path.join(crashed, 'sites', 'v'))).toHaveLength(1);
    const after = await open({ dataDir: crashed, clock });
    expect(after.state(), String(after.damage())).toBe('ok');
    expect(after.ofUser(1).sites).toEqual([]);
    // the unnamed snapshot is a crash leftover: deleted after an hour, never made live
    const [v] = listDir(path.join(crashed, 'sites', 'v'));
    const old = new Date(Date.now() - LEFTOVER_AGE_MS - 60_000);
    fs.utimesSync(path.join(crashed, 'sites', 'v', v), old, old);
    expect((await after.sweep([])).deleted).toEqual([{ version: v, why: 'leftover' }]);
    // the host CLI never writes it
    await fsp.rm(sitesDir(), { recursive: true, force: true });
    await fsp.mkdir(sitesDir());
    expect((await open({ create: false })).state()).toBe('ok');
    expect(fs.existsSync(indexFile())).toBe(false);
  });

  it('the host CLI opens without creating: no sites/ → an empty, unwritten store', async () => {
    const s = await open({ create: false });
    expect(fs.existsSync(sitesDir())).toBe(false);
    expect(s.state()).toBe('ok');
    expect(s.all()).toEqual([]);
  });

  it('a publish: staged files under names the store makes up, a manifest in code-point order, an index entry (0600)', async () => {
    const clock = manualClock(Date.parse('2026-10-01T12:00:00.000Z'));
    const s = await open({ clock });
    const r = await publish(s, 1, P1, 'synth', SITE, { makeDefault: true, skipped: 3 });
    expect(r).toMatchObject({ userId: 1, projectId: P1, slug: 'synth', compile: COMPILE, publishedAt: '2026-10-01T12:00:00.000Z', files: 4, skipped: 3 });
    expect(r.bytes).toBe(9 + 14 + 3 + 4);
    expect(r.version).toMatch(/^[0-9a-f]{24}$/);
    const vdir = path.join(sitesDir(), 'v', r.version);
    // only names the gateway made: manifest.json and f/<n>, n in arrival order
    expect(listDir(vdir)).toEqual(['f', 'manifest.json']);
    expect(listDir(path.join(vdir, 'f'))).toEqual(['0', '1', '2', '3']);
    expect(fs.statSync(path.join(vdir, 'f', '0')).mode & 0o777).toBe(0o600);
    const manifestBytes = fs.readFileSync(path.join(vdir, 'manifest.json'));
    expect(r.sha256).toBe(createHash('sha256').update(manifestBytes).digest('hex'));
    const m = JSON.parse(manifestBytes.toString('utf8'));
    const sha32 = (x: string | Buffer) => createHash('sha256').update(x).digest('hex').slice(0, 32);
    expect(m).toEqual({
      schema: 1,
      userId: 1,
      projectId: P1,
      slug: 'synth',
      compile: COMPILE,
      publishedAt: '2026-10-01T12:00:00.000Z',
      skipped: 3,
      files: [
        ['assets/app.js', 14, sha32('console.log(1)'), 1],
        ['assets/ü.png', 3, sha32(Buffer.from([1, 2, 3])), 2],
        ['docs/index.html', 4, sha32('docs'), 3],
        ['index.html', 9, sha32('<p>hi</p>'), 0],
      ],
    });
    const idx = readJson(path.join(sitesDir(), 'index.json'));
    expect(fs.statSync(path.join(sitesDir(), 'index.json')).mode & 0o777).toBe(0o600);
    expect(idx.schema).toBe(1);
    expect(idx.users['1']).toMatchObject({ default: P1, epoch: 0, sites: { [P1]: { version: r.version, slug: 'synth', compile: COMPILE, bytes: r.bytes, files: 4, skipped: 3, sha256: r.sha256 } } });
    expect(staging()).toEqual([]);
    expect(s.ofUser(1)).toMatchObject({ userId: 1, defaultProjectId: P1, sites: [r], block: null });
    expect(s.totals()).toEqual({ users: 1, sites: 1, bytes: r.bytes, quarantinedBytes: 0, pendingBytes: 0 });
  });

  it('the manifest: lookups by NFC path, folders, top-level names, sizes, strong content ETags; open() gives the bytes', async () => {
    const s = await open();
    const r = await publish(s, 1, P1, 'synth', { ...SITE, 'über/index.html': 'nfd' });
    const m = (await s.manifest(r.version))!;
    expect(m.version).toBe(r.version);
    expect(m.compile).toBe(COMPILE);
    expect(m.topNames).toEqual(['assets', 'docs', 'index.html', 'über']);
    const i = m.lookup('über/index.html');
    expect(i).toBeGreaterThanOrEqual(0);
    expect(m.lookup('über/index.html')).toBe(-1); // callers look up NFC
    expect(m.lookup('nope')).toBe(-1);
    expect(m.isFolder('assets')).toBe(true);
    expect(m.isFolder('über')).toBe(true);
    expect(m.isFolder('assets/app.js')).toBe(false);
    expect(m.isFolder('asset')).toBe(false);
    const j = m.lookup('assets/app.js');
    expect(m.size(j)).toBe(14);
    expect(m.etag(j)).toBe(`"${createHash('sha256').update('console.log(1)').digest('hex').slice(0, 32)}"`);
    expect((await readAll(s, r.version, j)).toString()).toBe('console.log(1)');
    expect((await readAll(s, r.version, i)).toString()).toBe('nfd');
    expect(await s.manifest('f'.repeat(24))).toBeNull();
    expect(await s.manifest('../x')).toBeNull();
  });

  it('a republish replaces the snapshot; the old version is retired and deleted 5 min later (an open file keeps working)', async () => {
    const clock = manualClock(Date.now());
    const s = await open({ clock });
    const a = await publish(s, 1, P1, 'synth', SITE, { makeDefault: true });
    const ma = (await s.manifest(a.version))!;
    const held = await s.open(a.version, ma.lookup('index.html'));
    const b = await publish(s, 1, P1, 'synth', { 'index.html': 'v2' });
    expect(s.ofUser(1).sites).toEqual([b]);
    expect(s.ofUser(1).defaultProjectId).toBe(P1);
    expect(readJson(path.join(sitesDir(), 'index.json')).retired).toEqual([{ version: a.version, since: new Date(clock.now()).toISOString(), bytes: a.bytes }]);
    expect(s.totals().pendingBytes).toBe(a.bytes);
    clock.advance(RETIRED_KEEP_MS - 1000);
    expect((await s.sweep([])).deleted).toEqual([]);
    expect(versions()).toEqual([a.version, b.version].sort());
    clock.advance(2000);
    expect((await s.sweep([])).deleted).toEqual([{ version: a.version, why: 'retired' }]);
    expect(versions()).toEqual([b.version]);
    expect(s.totals().pendingBytes).toBe(0);
    // the descriptor opened before the switch still reads the old bytes (Linux)
    expect((await held.readFile()).toString()).toBe('<p>hi</p>');
    await held.close();
    expect(await s.manifest(a.version)).toBeNull();
  });

  it('commit refuses and leaves nothing behind: the epoch moved, max_sites, a block, the project gone', async () => {
    const s = await open({ publish: { maxSites: 2, maxSiteBytes: 100 * MiB, maxSiteFiles: 5000 } });
    await publish(s, 1, P1, 'synth');
    const started = s.ofUser(1).epoch;
    await s.unpublish(1, P1, 'user');
    await expectCode(publish(s, 1, P2, 'drums', SITE, { epoch: started }), 'cancelled');
    await publish(s, 1, P1, 'synth');
    await publish(s, 1, P2, 'drums');
    await expectCode(publish(s, 1, P3, 'third'), 'too-many-sites');
    // a republish of a published project is not one more site
    await publish(s, 1, P2, 'drums');
    await expectCode(publish(s, 2, P3, 'x', SITE, { stillValid: async () => false }), 'project-gone');
    await s.block(2, 'admin', 'spam');
    await expectCode(publish(s, 2, P3, 'x'), 'publish-blocked');
    const live = new Set(s.all().flatMap((u) => u.sites.map((x) => x.version)));
    const retired = new Set(readJson(path.join(sitesDir(), 'index.json')).retired.map((x: { version: string }) => x.version));
    expect(versions().filter((v) => !live.has(v) && !retired.has(v))).toEqual([]);
    expect(staging()).toEqual([]);
  });

  it('fault injection: ENOSPC while receiving and in the switch leaves no v/ or staging, and nothing changes', async () => {
    const enospc = () => Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    let failWrite = -1;
    let failRename = false;
    let failIndex = false;
    const s = await open({
      faults: {
        write: (n) => {
          if (n === failWrite) throw enospc();
        },
        rename: () => {
          if (failRename) throw enospc();
        },
        indexWrite: () => {
          if (failIndex) throw enospc();
        },
      },
    });
    const first = await publish(s, 1, P1, 'synth');
    const before = fs.readFileSync(path.join(sitesDir(), 'index.json'), 'utf8');
    failWrite = 1;
    await expect(publish(s, 1, P1, 'synth')).rejects.toThrow(/ENOSPC/);
    failWrite = -1;
    failRename = true;
    await expect(publish(s, 1, P1, 'synth')).rejects.toThrow(/ENOSPC/);
    failRename = false;
    failIndex = true;
    await expect(publish(s, 1, P1, 'synth')).rejects.toThrow(/ENOSPC/);
    failIndex = false;
    expect(fs.readFileSync(path.join(sitesDir(), 'index.json'), 'utf8')).toBe(before);
    expect(versions()).toEqual([first.version]);
    expect(staging()).toEqual([]);
    expect(s.ofUser(1).sites).toEqual([first]);
    // the switch marked the live version retired before its index write failed: the mark is removed again
    expect(fs.existsSync(path.join(sitesDir(), 'v', first.version, 'retired.json'))).toBe(false);
  });

  it('staging refuses what cannot be published: a bad path, more or fewer bytes than declared, the limits; seal checks the manifest', async () => {
    const s = await open({ publish: { maxSites: 10, maxSiteBytes: 10, maxSiteFiles: 3 } });
    const st = await s.stage(1, P1);
    const e1 = await expectCode(st.add('../x', 1, chunks(Buffer.from('x'))), 'refused-content');
    expect(e1.refusal).toEqual({ code: 'refused-content', rule: 'dot', path: '../x' });
    await expectCode(st.add('a', 2, chunks(Buffer.from('abc'))), 'refused-content');
    await expectCode(st.add('b', 4, chunks(Buffer.from('abc'))), 'refused-content');
    await expectCode(st.add('c', 11, chunks(Buffer.alloc(11))), 'too-large');
    await st.discard();
    const st2 = await s.stage(1, P1);
    await st2.add('a.html', 1, chunks(Buffer.from('a')));
    await st2.add('A.html', 1, chunks(Buffer.from('b')));
    const e2 = await expectCode(st2.seal({ slug: 'synth', compile: COMPILE, skipped: 0 }), 'refused-content');
    expect(e2.refusal).toMatchObject({ rule: 'case' });
    await st2.discard();
    const st3 = await s.stage(1, P1);
    await st3.add('a.html', 1, chunks(Buffer.from('a')));
    expect((await expectCode(st3.seal({ slug: 'synth', compile: COMPILE, skipped: 0 }), 'refused-content')).refusal).toEqual({ code: 'refused-content', rule: 'no-index' });
    await st3.discard();
    expect(staging()).toEqual([]);
  });

  it('unpublish raises the epoch (max(previous + 1, clock)), clears the default and retires the snapshot; nothing to unpublish still raises it', async () => {
    const clock = manualClock(Date.parse('2026-10-01T12:00:00.000Z'));
    const s = await open({ clock });
    const r = await publish(s, 1, P1, 'synth', SITE, { makeDefault: true });
    const removed = await s.unpublish(1, P1, 'user');
    expect(removed).toEqual(r);
    const u = s.ofUser(1);
    expect(u.sites).toEqual([]);
    expect(u.defaultProjectId).toBeNull();
    expect(u.epoch).toBe(clock.now());
    // the clock standing still: still grows
    expect(await s.unpublish(1, P1, 'trash')).toBeNull();
    expect(s.ofUser(1).epoch).toBe(clock.now() + 1);
    // a user with no entry yet (a trash during a first publish)
    expect(await s.unpublish(9, P3, 'trash')).toBeNull();
    expect(s.ofUser(9).epoch).toBe(clock.now());
  });

  it('an admin or CLI unpublish quarantines the snapshot for 30 days (never served), --purge until now', async () => {
    const clock = manualClock(Date.parse('2026-10-01T12:00:00.000Z'));
    const s = await open({ clock });
    const r = await publish(s, 1, P1, 'synth');
    await s.unpublish(1, P1, 'admin', { by: 'skmp', reason: 'phishing' });
    expect(readJson(path.join(sitesDir(), 'index.json')).quarantined).toEqual([
      {
        version: r.version,
        userId: 1,
        projectId: P1,
        slug: 'synth',
        by: 'skmp',
        at: '2026-10-01T12:00:00.000Z',
        reason: 'phishing',
        until: new Date(clock.now() + QUARANTINE_MS).toISOString(),
        compile: COMPILE,
        publishedAt: r.publishedAt,
        bytes: r.bytes,
        files: r.files,
      },
    ]);
    expect(readJson(path.join(sitesDir(), 'v', r.version, 'quarantine.json'))).toEqual({ by: 'skmp', at: '2026-10-01T12:00:00.000Z', reason: 'phishing', until: new Date(clock.now() + QUARANTINE_MS).toISOString() });
    expect(s.quarantined().map((q) => q.version)).toEqual([r.version]);
    expect(await s.manifest(r.version)).toBeNull();
    expect(s.totals().quarantinedBytes).toBe(r.bytes);
    clock.advance(QUARANTINE_MS - 60_000);
    expect((await s.sweep([])).deleted).toEqual([]);
    clock.advance(60_000);
    expect((await s.sweep([])).deleted).toEqual([{ version: r.version, why: 'quarantine' }]);
    expect(versions()).toEqual([]);
    // --purge: deleted at the next sweep
    const r2 = await publish(s, 1, P1, 'synth');
    await s.unpublish(1, P1, 'cli', { by: 'host', reason: 'illegal', purge: true });
    expect((await s.sweep([])).deleted).toEqual([{ version: r2.version, why: 'quarantine' }]);
  });

  it('unpublishAll takes every site of a user down at once', async () => {
    const s = await open();
    const a = await publish(s, 1, P1, 'synth', SITE, { makeDefault: true });
    const b = await publish(s, 1, P2, 'drums');
    const c = await publish(s, 2, P3, 'other');
    const gone = await s.unpublishAll(1, 'retired');
    expect(gone.map((x) => x.projectId).sort()).toEqual([P1, P2]);
    expect(s.ofUser(1).sites).toEqual([]);
    expect(s.ofUser(1).defaultProjectId).toBeNull();
    expect(s.ofUser(2).sites).toEqual([c]);
    expect(readJson(path.join(sitesDir(), 'index.json')).retired.map((x: { version: string }) => x.version).sort()).toEqual([a.version, b.version].sort());
  });

  it('setDefault: one of the user\'s sites or null; another project → not-published', async () => {
    const s = await open();
    await publish(s, 1, P1, 'synth');
    await publish(s, 2, P2, 'drums');
    expect((await s.setDefault(1, P1)).defaultProjectId).toBe(P1);
    await expectCode(s.setDefault(1, P2), 'not-published');
    await expectCode(s.setDefault(1, 'zzzzzzzzzzzz'), 'not-published');
    expect((await s.setDefault(1, null)).defaultProjectId).toBeNull();
    expect(s.ofUser(1).defaultProjectId).toBeNull();
  });

  it('blocks live in blocks.json (0600), apart from the index; a block raises the epoch, unblock lifts it', async () => {
    const clock = manualClock(Date.parse('2026-10-01T12:00:00.000Z'));
    const s = await open({ clock });
    await publish(s, 1, P1, 'synth');
    await s.block(1, 'skmp', 'spam');
    expect(readJson(path.join(sitesDir(), 'blocks.json'))).toEqual({ schema: 1, users: { '1': { by: 'skmp', at: '2026-10-01T12:00:00.000Z', reason: 'spam' } } });
    expect(fs.statSync(path.join(sitesDir(), 'blocks.json')).mode & 0o777).toBe(0o600);
    expect(s.ofUser(1).block).toEqual({ by: 'skmp', at: '2026-10-01T12:00:00.000Z', reason: 'spam' });
    expect(s.ofUser(1).epoch).toBe(clock.now());
    expect(s.ofUser(1).sites).toHaveLength(1); // kept, not served
    // a blocked user with no sites is listed too (the admin page shows blocks)
    await s.block(5, 'skmp', 'x');
    expect(s.all().map((u) => u.userId).sort()).toEqual([1, 5]);
    await s.unblock(1);
    expect(s.ofUser(1).block).toBeNull();
    expect(readJson(path.join(sitesDir(), 'blocks.json')).users).toEqual({ '5': { by: 'skmp', at: '2026-10-01T12:00:00.000Z', reason: 'x' } });
  });

  it('epochs only grow, across a rebuilt index too: max(previous + 1, clock ms)', async () => {
    const clock = manualClock(1000);
    const s = await open({ clock });
    await s.unpublish(1, P1, 'user');
    expect(s.ofUser(1).epoch).toBe(1000);
    clock.set(500); // a clock that went back
    await s.unpublish(1, P1, 'user');
    expect(s.ofUser(1).epoch).toBe(1001);
  });
});

describe.skipIf(WIN)('the site store: damaged storage deletes nothing (spec §13.13 Damaged storage) — cloud mode is Linux-only (spec §13)', () => {
  it('an index.json that cannot be parsed: damaged; staging refused; the sweep deletes nothing', async () => {
    const clock = manualClock(Date.now());
    const s = await open({ clock });
    const a = await publish(s, 1, P1, 'synth');
    await publish(s, 1, P1, 'synth'); // a retired version
    fs.writeFileSync(path.join(sitesDir(), 'index.json'), '{"schema":1,"users":');
    await s.refresh();
    expect(s.state()).toBe('damaged');
    await expectCode(s.stage(1, P2), 'sites-unavailable');
    clock.advance(QUARANTINE_MS * 2);
    expect(await s.sweep([])).toMatchObject({ deleted: [], stagingRemoved: 0 });
    expect(versions()).toContain(a.version);
    await expectCode(s.unpublish(1, P1, 'user'), 'sites-unavailable');
  });

  it('a compile id the shared rule refuses (a 116-character suffix) is never sealed; a caller\'s bug fails its one write instead of poisoning index.json', async () => {
    const s = await open();
    await expect(publish(s, 7, P1, 'abuse', SITE, { compile: `20261001-120000-${'9'.repeat(100)}` })).rejects.toThrow(/compile id/);
    expect(staging()).toEqual([]);
    await publish(s, 7, P1, 'abuse');
    await publish(s, 8, P2, 'other');
    const before = fs.readFileSync(indexFile(), 'utf8');
    const live = s.ofUser(7).sites[0].version;
    // text the index check refuses (here an overlong "by"): the takedown fails, nothing is written or marked
    await expect(s.unpublish(7, P1, 'admin', { by: 'x'.repeat(300), reason: 'abuse' })).rejects.toThrow(/index\.json/);
    expect(fs.readFileSync(indexFile(), 'utf8')).toBe(before);
    expect(fs.existsSync(path.join(sitesDir(), 'v', live, 'quarantine.json'))).toBe(false);
    expect(s.state()).toBe('ok');
    // every later takedown, block and publish still works, and a fresh process reads the file
    await s.unpublish(7, P1, 'admin', { by: 'skmp', reason: 'abuse' });
    await s.block(8, 'skmp', 'next takedown');
    await s.unpublish(8, P2, 'user');
    await publish(s, 9, P3, 'fine');
    const fresh = await open({ create: false });
    expect(fresh.state(), String(fresh.damage())).toBe('ok');
    expect(fresh.quarantined().map((q) => q.projectId)).toEqual([P1]);
  });

  it('a schema violation, a newer schema and a damaged blocks.json are damaged too', async () => {
    const q = (compile: string) =>
      `{"schema":1,"users":{},"retired":[],"quarantined":[{"version":"${'a'.repeat(24)}","userId":1,"projectId":"${P1}","slug":"a","by":"x","at":"2026-10-01T00:00:00.000Z","reason":"","until":"2026-11-01T00:00:00.000Z","compile":"${compile}","publishedAt":"2026-10-01T00:00:00.000Z","bytes":1,"files":1}]}`;
    fs.mkdirSync(sitesDir(), { recursive: true });
    fs.writeFileSync(indexFile(), q(COMPILE));
    expect((await open()).state()).toBe('ok');
    for (const [file, text] of [
      // a quarantined entry is checked like a site entry: its compile must be a compile id
      ['index.json', q('not-a-compile-id')],
      ['index.json', '{"schema":2,"users":{},"retired":[],"quarantined":[]}'],
      ['index.json', '{"schema":1,"users":{"1":{"login":"a","epoch":-1,"sites":{}}},"retired":[],"quarantined":[]}'],
      ['index.json', '{"schema":1,"users":{"1":{"login":"a","epoch":1,"sites":{"aaaaaaaaaaaa":{"version":"../../etc","compile":"20261001-120000","slug":"a","publishedAt":"x","bytes":1,"files":1,"skipped":0,"sha256":"0"}}}},"retired":[],"quarantined":[]}'],
      ['blocks.json', '[]'],
      ['blocks.json', '{"schema":1,"users":{"x":{}}}'],
    ] as const) {
      await fsp.rm(sitesDir(), { recursive: true, force: true });
      await fsp.mkdir(sitesDir(), { recursive: true });
      fs.writeFileSync(path.join(sitesDir(), file), text);
      const s = await open();
      expect(s.state(), `${file}: ${text}`).toBe('damaged');
    }
  });

  it('a missing index.json while v/ holds a snapshot is damaged (a lost index is not an empty one) and deletes nothing; with no snapshot it is empty', async () => {
    const clock = manualClock(Date.now());
    const s = await open({ clock });
    const r = await publish(s, 1, P1, 'synth');
    await s.close();
    fs.rmSync(path.join(sitesDir(), 'index.json'));
    const t = await open({ clock });
    expect(t.state()).toBe('damaged');
    expect(fs.existsSync(indexFile())).toBe(false); // a lost index is never replaced by an empty one
    clock.advance(LEFTOVER_AGE_MS * 10);
    const old = new Date(Date.now() - LEFTOVER_AGE_MS * 10);
    fs.utimesSync(path.join(sitesDir(), 'v', r.version), old, old);
    expect((await t.sweep([])).deleted).toEqual([]);
    expect(versions()).toEqual([r.version]);
    fs.rmSync(path.join(sitesDir(), 'v'), { recursive: true });
    await t.refresh();
    expect(t.state()).toBe('ok');
  });

  it('a symbolic link or a FIFO in place of index.json is damaged, never followed', async () => {
    await fsp.mkdir(sitesDir(), { recursive: true });
    const target = path.join(dataDir, 'elsewhere.json');
    fs.writeFileSync(target, '{"schema":1,"users":{},"retired":[],"quarantined":[]}');
    fs.symlinkSync(target, path.join(sitesDir(), 'index.json'));
    expect((await open()).state()).toBe('damaged');
  });
});

describe.skipIf(WIN)('the site store: freshness and the sweep (spec §13.13 Freshness, Cleanup) — cloud mode is Linux-only (spec §13)', () => {
  it('a change by another process (the host CLI) is seen within 1 s', async () => {
    const gw = await open({ clock: { now: () => Date.now() }, refreshMs: 1000 });
    await publish(gw, 1, P1, 'synth');
    const cli = await open({ create: false });
    const began = performance.now();
    await cli.unpublish(1, P1, 'cli', { by: 'host', reason: 'x' });
    await cli.block(1, 'host', 'x');
    while (gw.ofUser(1).sites.length > 0 || gw.ofUser(1).block === null) {
      expect(performance.now() - began).toBeLessThan(2500);
      await new Promise((r) => setTimeout(r, 20));
    }
  });

  it('leftovers: an unnamed v/* and an unowned .staging/* older than 1 h go; younger ones, a running publish, quarantined snapshots and other names stay', async () => {
    const clock = manualClock(Date.now());
    const s = await open({ clock });
    const live = await publish(s, 1, P1, 'synth');
    const old = new Date(Date.now() - LEFTOVER_AGE_MS - 60_000);
    const mk = (d: string, age: Date | null) => {
      fs.mkdirSync(d, { recursive: true });
      if (age) fs.utimesSync(d, age, age);
    };
    const v = (n: string) => path.join(sitesDir(), 'v', n);
    mk(v('1'.repeat(24)), old); // crash leftover → deleted
    mk(v('2'.repeat(24)), null); // young → kept
    mk(v('3'.repeat(24)), null);
    fs.writeFileSync(path.join(v('3'.repeat(24)), 'quarantine.json'), '{}'); // evidence → kept, however old
    fs.utimesSync(v('3'.repeat(24)), old, old);
    mk(v('not-a-version'), old); // not ours → kept
    mk(path.join(sitesDir(), '.staging', '4'.repeat(24)), old); // unowned → deleted
    const running = await s.stage(1, P2);
    for (const d of fs.readdirSync(path.join(sitesDir(), '.staging'))) fs.utimesSync(path.join(sitesDir(), '.staging', d), old, old);
    fs.utimesSync(v(live.version), old, old);
    const ev = await s.sweep([profile(1, 'skmp', 1, [proj(P1, 'synth')])]);
    expect(ev.deleted).toEqual([{ version: '1'.repeat(24), why: 'leftover' }]);
    expect(ev.stagingRemoved).toBe(1);
    expect(versions()).toEqual(['2'.repeat(24), '3'.repeat(24), live.version, 'not-a-version'].sort());
    expect(staging()).toHaveLength(1);
    await running.discard();
    expect(staging()).toEqual([]);
  });

  it('a full disk: the sweep still deletes expired snapshots and leftovers (that needs no index write); the index entries go at a later sweep', async () => {
    const clock = manualClock(Date.now());
    let failIndex = false;
    const s = await open({
      clock,
      faults: {
        indexWrite: () => {
          if (failIndex) throw enospc();
        },
      },
    });
    const old = await publish(s, 1, P1, 'synth');
    const live = await publish(s, 1, P1, 'synth', { 'index.html': 'v2' }); // old is retired
    const quarantined = await publish(s, 2, P2, 'bad');
    await s.unpublish(2, P2, 'cli', { by: 'host', reason: 'x', purge: true });
    const aged = new Date(Date.now() - LEFTOVER_AGE_MS - 60_000);
    const leftover = path.join(sitesDir(), 'v', '1'.repeat(24));
    fs.mkdirSync(leftover, { recursive: true });
    fs.utimesSync(leftover, aged, aged);
    const stale = path.join(sitesDir(), '.staging', '4'.repeat(24));
    fs.mkdirSync(stale, { recursive: true });
    fs.utimesSync(stale, aged, aged);
    clock.advance(RETIRED_KEEP_MS);
    failIndex = true;
    await expect(s.sweep([])).rejects.toThrow(/ENOSPC/);
    expect(versions()).toEqual([live.version]);
    expect(staging()).toEqual([]);
    // still named in the index (harmless: nothing serves a retired or quarantined version), retried next time
    expect(readJson(indexFile()).retired.map((r: { version: string }) => r.version)).toEqual([old.version]);
    expect(readJson(indexFile()).quarantined.map((r: { version: string }) => r.version)).toEqual([quarantined.version]);
    expect(s.ofUser(1).sites.map((x) => x.version)).toEqual([live.version]);
    failIndex = false;
    await s.sweep([]);
    expect(readJson(indexFile())).toMatchObject({ retired: [], quarantined: [] });
    expect(versions()).toEqual([live.version]);
  });

  it('orphans are reported once and re-attached to a same-slug project without a site; the default follows; host changes are reported', async () => {
    const clock = manualClock(Date.parse('2026-10-01T12:00:00.000Z'));
    const s = await open({ clock });
    await publish(s, 1, P1, 'synth', SITE, { makeDefault: true });
    await publish(s, 1, P2, 'drums');
    const skmp = (projects: ProjectRecord[], login = 'skmp'): UserProfile => profile(1, login, 1, projects);
    // the first sweep learns the login
    expect(await s.sweep([skmp([proj(P1, 'synth'), proj(P2, 'drums')])])).toMatchObject({ orphaned: [], reattached: [], hostChanged: [] });
    expect(s.ofUser(1).login).toBe('skmp');
    // drums disappears (a terminal delete), synth is renamed in a terminal (a new record, a new id)
    const ev = await s.sweep([skmp([proj(P3, 'synth')])]);
    expect(ev.orphaned).toEqual([{ userId: 1, login: 'skmp', projectId: P2, slug: 'drums' }]);
    expect(ev.reattached).toEqual([{ userId: 1, login: 'skmp', slug: 'synth', fromProjectId: P1, projectId: P3 }]);
    expect(s.ofUser(1).defaultProjectId).toBe(P3);
    expect(s.ofUser(1).sites.map((x) => x.projectId).sort()).toEqual([P2, P3]);
    // reported once
    expect((await s.sweep([skmp([proj(P3, 'synth')])])).orphaned).toEqual([]);
    // the project comes back (a listing that missed it): no longer an orphan, nothing reported
    expect((await s.sweep([skmp([proj(P3, 'synth'), proj(P2, 'drums')])])).orphaned).toEqual([]);
    // a rename on GitHub: the host moves
    const moved = await s.sweep([skmp([proj(P3, 'synth'), proj(P2, 'drums')], 'skmp-new')]);
    expect(moved.hostChanged).toEqual([{ userId: 1, from: 'skmp', to: 'skmp-new' }]);
    expect(s.ofUser(1)).toMatchObject({ login: 'skmp-new', previousLogin: { login: 'skmp', at: '2026-10-01T12:00:00.000Z' } });
    // a user missing from the listing (a damaged profile) is left alone
    expect(await s.sweep([])).toMatchObject({ orphaned: [], reattached: [], hostChanged: [] });
    expect(s.ofUser(1).sites).toHaveLength(2);
  });
});

describe.skipIf(WIN)('snapshot files and manifests on disk (spec §13.13 Manifest cache) — cloud mode is Linux-only (spec §13)', () => {
  it('open() refuses a file whose size differs from the manifest, and a link in place of the file', async () => {
    const s = await open();
    const r = await publish(s, 1, P1, 'synth');
    const m = (await s.manifest(r.version))!;
    const i = m.lookup('index.html');
    const f = path.join(sitesDir(), 'v', r.version, 'f', '0');
    fs.appendFileSync(f, 'x');
    await expectCode(s.open(r.version, i), 'sites-unavailable');
    fs.rmSync(f);
    fs.symlinkSync(path.join(sitesDir(), 'v', r.version, 'f', '1'), f);
    await expect(s.open(r.version, i)).rejects.toThrow();
  });

  it('a damaged manifest answers sites-unavailable (503), a missing one null; loads are single-flight', async () => {
    let reads = 0;
    const s = await open({ faults: { manifestRead: () => void reads++ } });
    const r = await publish(s, 1, P1, 'synth');
    const [a, b] = await Promise.all([s.manifest(r.version), s.manifest(r.version)]);
    expect(a).toBe(b);
    expect(reads).toBe(1);
    const r2 = await publish(s, 1, P2, 'drums');
    fs.writeFileSync(path.join(sitesDir(), 'v', r2.version, 'manifest.json'), '{"schema":1');
    await expectCode(s.manifest(r2.version), 'sites-unavailable');
  });

  it('the manifest cache is an LRU bounded by path bytes + 100 per file', async () => {
    let reads = 0;
    const s = await open({ manifestCacheBytes: 2000, faults: { manifestRead: () => void reads++ } });
    const files = (n: number): Files => Object.fromEntries([['index.html', 'x'], ...Array.from({ length: n }, (_, i) => [`f${i}.txt`, 'y'])]);
    const a = await publish(s, 1, P1, 'a', files(6)); // 7 × 100 + path bytes ≈ 750
    const b = await publish(s, 1, P2, 'b', files(6));
    const c = await publish(s, 1, P3, 'c', files(6));
    await s.manifest(a.version);
    await s.manifest(b.version);
    await s.manifest(a.version); // a is the most recent now
    expect(reads).toBe(2);
    await s.manifest(c.version); // b goes
    await s.manifest(a.version);
    expect(reads).toBe(3);
    await s.manifest(b.version);
    expect(reads).toBe(4);
  });

  it('parseSiteManifest refuses what the store never writes', () => {
    const good = { schema: 1, userId: 1, projectId: P1, slug: 'synth', compile: COMPILE, publishedAt: '2026-10-01T12:00:00.000Z', skipped: 0, files: [['index.html', 1, '0'.repeat(32), 0]] };
    const v = 'a'.repeat(24);
    expect(parseSiteManifest(Buffer.from(JSON.stringify(good)), v).lookup('index.html')).toBe(0);
    const bad: unknown[] = [
      { ...good, schema: 2 },
      { ...good, userId: 0 },
      { ...good, projectId: 'x' },
      { ...good, compile: 'latest' },
      { ...good, files: [] },
      { ...good, files: [['a.html', 1, '0'.repeat(32), 0]] },
      { ...good, files: [['index.html', -1, '0'.repeat(32), 0]] },
      { ...good, files: [['index.html', 1, 'zz', 0]] },
      { ...good, files: [['index.html', 1, '0'.repeat(32), 1]] },
      { ...good, files: [['../index.html', 1, '0'.repeat(32), 0]] },
      { ...good, files: [['index.html', 1, '0'.repeat(32), 0], ['index.html', 1, '0'.repeat(32), 1]] },
      { ...good, files: [['index.html', 1, '0'.repeat(32), 0], ['b', 1, '0'.repeat(32), 0]] },
      [],
    ];
    for (const m of bad) expect(() => parseSiteManifest(Buffer.from(JSON.stringify(m)), v), JSON.stringify(m)).toThrow(SiteStoreError);
    expect(() => parseSiteManifest(Buffer.from('not json'), v)).toThrow(SiteStoreError);
  });

  it('budgets: loading a 20 000-file manifest and looking paths up (cpuMs, seed 77)', () => {
    const rng = makeRng(77);
    const names: string[] = ['index.html'];
    for (let i = 0; names.length < 20_000; i++) {
      const depth = 1 + rng.int(4);
      names.push(Array.from({ length: depth }, (_, k) => (k === depth - 1 ? `file-${i}.${rng.pick(['js', 'css', 'png', 'html'])}` : `dir${rng.int(40)}`)).join('/'));
    }
    names.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const files = names.map((p, n) => [p, 100 + n, createHash('md5').update(p).digest('hex'), n]);
    const bytes = Buffer.from(JSON.stringify({ schema: 1, userId: 1, projectId: P1, slug: 'synth', compile: COMPILE, publishedAt: '2026-10-01T12:00:00.000Z', skipped: 0, files }));
    const load = cpuMs(() => parseSiteManifest(bytes, 'a'.repeat(24)), { runs: 3 });
    expect(load.ms, `seed 77: ${load.ms} ms (${load.clock})`).toBeLessThan(120);
    const m = load.result;
    const probes = Array.from({ length: 10_000 }, () => rng.pick(names));
    const look = cpuMs(() => {
      let hit = 0;
      for (const p of probes) if (m.lookup(p) >= 0 && !m.isFolder(p)) hit++;
      return hit;
    });
    expect(look.result).toBe(probes.length);
    expect(look.ms, `seed 77: ${look.ms} ms for ${probes.length} lookups (${look.clock})`).toBeLessThan(25);
  });
});

describe.skipIf(WIN)('rebuildSiteIndex (spec §13.13 Access and takedown: sites rebuild-index) — cloud mode is Linux-only (spec §13)', () => {
  it('a lost index: a dry run plans the newest snapshot per project, quarantined ones as quarantined, older ones unnamed; --apply writes it', async () => {
    const clock = manualClock(Date.parse('2026-10-01T12:00:00.000Z'));
    const s = await open({ clock });
    const old = await publish(s, 1, P1, 'synth');
    clock.advance(1000);
    const live = await publish(s, 1, P1, 'synth', { 'index.html': 'v2' });
    const drums = await publish(s, 1, P2, 'drums');
    const anna = await publish(s, 2, P3, 'other');
    const gone = await publish(s, 2, 'dddddddddddd', 'gone');
    await s.unpublish(2, 'dddddddddddd', 'admin', { by: 'skmp', reason: 'phishing' });
    await s.block(2, 'skmp', 'spam');
    const blocksBefore = fs.readFileSync(path.join(sitesDir(), 'blocks.json'), 'utf8');
    await s.close();
    fs.rmSync(path.join(sitesDir(), 'index.json'));
    clock.advance(60_000);
    const logins = new Map([
      [1, 'skmp'],
      [2, 'anna'],
    ]);
    const dry = await rebuildSiteIndex({ dataDir, clock, logins, apply: false, force: false });
    expect(dry.indexWas).toBe('missing');
    expect(dry.written).toBe(false);
    expect(dry.sites.map((x) => [x.userId, x.projectId, x.version]).sort()).toEqual(
      [
        [1, P1, live.version],
        [1, P2, drums.version],
        [2, P3, anna.version],
      ].sort(),
    );
    expect(dry.quarantined.map((q) => [q.version, q.by, q.reason])).toEqual([[gone.version, 'skmp', 'phishing']]);
    expect(dry.older).toEqual([]);
    expect(dry.retired).toEqual([old.version]); // replaced by the republish: marked retired.json, never live again
    expect(fs.existsSync(path.join(sitesDir(), 'index.json'))).toBe(false);
    const done = await rebuildSiteIndex({ dataDir, clock, logins, apply: true, force: false });
    expect(done.written).toBe(true);
    const idx = readJson(path.join(sitesDir(), 'index.json'));
    expect(idx.users['1']).toMatchObject({ login: 'skmp', epoch: clock.now() });
    expect(idx.users['1'].default).toBeUndefined(); // defaults are not recoverable
    expect(idx.users['1'].sites[P1]).toMatchObject({ version: live.version, sha256: live.sha256, slug: 'synth', bytes: 2, files: 1 });
    expect(idx.retired).toEqual([{ version: old.version, since: new Date(clock.now()).toISOString(), bytes: old.bytes }]);
    expect(fs.readFileSync(path.join(sitesDir(), 'blocks.json'), 'utf8')).toBe(blocksBefore);
    const t = await open({ clock });
    expect(t.state()).toBe('ok');
    expect(t.ofUser(1).sites.map((x) => x.version).sort()).toEqual([live.version, drums.version].sort());
    expect(t.ofUser(2).block).toMatchObject({ reason: 'spam' });
    expect(t.quarantined().map((q) => q.version)).toEqual([gone.version]);
  });

  it('refuses while index.json is valid unless forced (epochs then only grow); a damaged one is kept as a backup', async () => {
    const clock = manualClock(Date.parse('2026-10-01T12:00:00.000Z'));
    const s = await open({ clock });
    await publish(s, 1, P1, 'synth');
    await s.unpublish(1, P2, 'user');
    const epoch = s.ofUser(1).epoch;
    await s.close();
    await expect(rebuildSiteIndex({ dataDir, clock, logins: new Map(), apply: true, force: false })).rejects.toThrow(/valid/);
    clock.set(0);
    const forced = await rebuildSiteIndex({ dataDir, clock, logins: new Map([[1, 'skmp']]), apply: true, force: true });
    expect(forced.indexWas).toBe('valid');
    expect(readJson(path.join(sitesDir(), 'index.json')).users['1'].epoch).toBe(epoch + 1);
    fs.writeFileSync(path.join(sitesDir(), 'index.json'), '{broken');
    const fixed = await rebuildSiteIndex({ dataDir, clock, logins: new Map(), apply: true, force: false });
    expect(fixed.indexWas).toBe('damaged');
    expect(fs.readFileSync(fixed.backup!, 'utf8')).toBe('{broken');
    expect(path.dirname(fixed.backup!)).toBe(sitesDir());
  });

  it('never makes live again what was taken down or replaced: retired.json marks it, and a readable previous index\'s retired and quarantined lists count too (--force)', async () => {
    const clock = manualClock(Date.parse('2026-10-01T12:00:00.000Z'));
    const s = await open({ clock });
    const shop = await publish(s, 7, P1, 'shop');
    clock.advance(1000);
    await s.unpublish(7, P1, 'user'); // the owner took it down: still on disk for 5 min
    expect(readJson(path.join(sitesDir(), 'v', shop.version, 'retired.json'))).toEqual({ at: '2026-10-01T12:00:01.000Z' });
    const blog1 = await publish(s, 7, P2, 'blog');
    clock.advance(1000);
    const blog2 = await publish(s, 7, P2, 'blog', { 'index.html': 'v2' }); // blog1 replaced
    await s.unpublish(7, P2, 'admin', { by: 'skmp', reason: 'phishing' }); // the new one taken down by an admin
    const trashed = await publish(s, 8, P3, 'x');
    await s.unpublishAll(8, 'retired');
    const live = await publish(s, 9, 'dddddddddddd', 'live');
    await s.close();
    clock.advance(60_000);
    const check = async (o: { force: boolean }) => {
      const plan = await rebuildSiteIndex({ dataDir, clock, logins: new Map(), apply: true, ...o });
      expect(plan.sites.map((x) => x.version)).toEqual([live.version]);
      expect(plan.retired).toEqual([shop.version, blog1.version, trashed.version].sort());
      expect(plan.quarantined.map((q) => [q.version, q.by, q.reason])).toEqual([[blog2.version, 'skmp', 'phishing']]);
      expect(plan.older).toEqual([]);
      const t = await open({ clock });
      expect(t.state()).toBe('ok');
      expect(t.ofUser(7).sites).toEqual([]);
      expect(t.ofUser(8).sites).toEqual([]);
      expect(t.quarantined().map((q) => q.version)).toEqual([blog2.version]);
      // retired again: deleted 5 min from now
      expect(readJson(indexFile()).retired.map((r: { version: string }) => r.version).sort()).toEqual([shop.version, blog1.version, trashed.version].sort());
      await t.close();
      return plan;
    };
    // the valid index, rebuilt with --force
    await check({ force: true });
    // a lost index: the markers alone
    fs.rmSync(indexFile());
    await check({ force: false });
    // a marker that could not be written (a full disk): the previous index alone
    await check({ force: true });
    for (const v of versions()) {
      fs.rmSync(path.join(sitesDir(), 'v', v, 'retired.json'), { force: true });
      fs.rmSync(path.join(sitesDir(), 'v', v, 'quarantine.json'), { force: true });
    }
    await check({ force: true });
    // evidence the index lists stays quarantined even when its manifest cannot be read
    fs.writeFileSync(path.join(sitesDir(), 'v', blog2.version, 'manifest.json'), 'nope');
    const plan = await rebuildSiteIndex({ dataDir, clock, logins: new Map(), apply: true, force: true });
    expect(plan.quarantined.map((q) => q.version)).toEqual([blog2.version]);
    expect(plan.skipped).toEqual([]);
  });

  it('a marker left by a crash on a version the readable index still serves does not take it down', async () => {
    const clock = manualClock(Date.parse('2026-10-01T12:00:00.000Z'));
    const s = await open({ clock });
    const r = await publish(s, 1, P1, 'synth');
    await s.close();
    fs.writeFileSync(path.join(sitesDir(), 'v', r.version, 'retired.json'), '{"at":"2026-10-01T12:00:00.000Z"}');
    const plan = await rebuildSiteIndex({ dataDir, clock, logins: new Map(), apply: false, force: true });
    expect(plan.sites.map((x) => x.version)).toEqual([r.version]);
    expect(plan.retired).toEqual([]);
  });

  it('a snapshot whose manifest cannot be read is reported and left alone', async () => {
    const clock = manualClock(Date.now());
    const s = await open({ clock });
    const r = await publish(s, 1, P1, 'synth');
    await s.close();
    fs.writeFileSync(path.join(sitesDir(), 'v', r.version, 'manifest.json'), 'nope');
    fs.rmSync(path.join(sitesDir(), 'index.json'));
    const plan = await rebuildSiteIndex({ dataDir, clock, logins: new Map(), apply: true, force: false });
    expect(plan.sites).toEqual([]);
    expect(plan.skipped).toEqual([{ version: r.version, why: expect.stringMatching(/manifest/) }]);
    expect(versions()).toEqual([r.version]);
  });
});

describe('parseSiteManifest counts UTF-8 bytes (spec §13.13: 1024 bytes a path, 2 MiB in all)', () => {
  it('a path of 1024 bytes passes, 1025 do not, whatever its UTF-16 length', () => {
    const entry = (p: string, n: number) => [p, 1, '0'.repeat(32), n];
    const m = (paths: string[]) => Buffer.from(JSON.stringify({ schema: 1, userId: 1, projectId: P1, slug: 's', compile: COMPILE, publishedAt: '2026-10-01T12:00:00.000Z', files: paths.map(entry) }));
    const v = 'a'.repeat(24);
    // "ü" is 2 bytes, 1 UTF-16 unit
    expect(parseSiteManifest(m(['index.html', `${'ü'.repeat(511)}xx`]), v).files).toBe(2);
    expect(() => parseSiteManifest(m(['index.html', `${'ü'.repeat(512)}x`]), v)).toThrow(SiteStoreError);
  });
});

describe.skipIf(WIN)('inspectSiteStorage (read-only, for the doctor: spec §13.13 Doctor sites-dir) — cloud mode is Linux-only (spec §13)', () => {
  it('absent, ok with totals, damaged — and a damage message never repeats the file\'s content', async () => {
    expect(await inspectSiteStorage(dataDir)).toEqual({ state: 'absent' });
    const s = await open();
    const r = await publish(s, 1, P1, 'synth');
    expect(await inspectSiteStorage(dataDir)).toEqual({ state: 'ok', users: 1, sites: 1, bytes: r.bytes, quarantinedBytes: 0, blocks: 0 });
    const secret = 'SECRET-CONTENT-ü';
    for (const text of [`{"schema":"${secret}"}`, `{"schema":1,"users":{"${secret}":{}},"retired":[],"quarantined":[]}`, `${secret} not json`]) {
      fs.writeFileSync(path.join(sitesDir(), 'index.json'), text);
      const i = await inspectSiteStorage(dataDir);
      expect(i.state, text).toBe('damaged');
      expect(JSON.stringify(i)).not.toContain('SECRET');
      await s.refresh();
      expect(s.damage()).not.toContain('SECRET');
    }
    fs.rmSync(path.join(sitesDir(), 'index.json'));
    expect(await inspectSiteStorage(dataDir)).toMatchObject({ state: 'damaged', damage: expect.stringMatching(/missing while v\/ holds snapshots/) });
  });

  it('a FIFO in place of index.json is not waited on', async () => {
    await open();
    const { execFileSync } = await import('node:child_process');
    fs.rmSync(indexFile()); // the gateway wrote an empty one at start
    execFileSync('mkfifo', [indexFile()]);
    expect(await inspectSiteStorage(dataDir)).toMatchObject({ state: 'damaged', damage: expect.stringMatching(/not a regular file/) });
  });
});

describe.skipIf(WIN)('the site store\'s memory never goes back to older files (spec §13.13 Freshness) — cloud mode is Linux-only (spec §13)', () => {
  it('a refresh that read before a write of this process does not undo it', async () => {
    let hold: { reached: () => void; gate: Promise<void> } | null = null;
    const s = await open({
      faults: {
        refreshRead: async () => {
          const h = hold;
          if (!h) return;
          h.reached();
          await h.gate;
        },
      },
    });
    await publish(s, 1, P1, 'synth');
    // another process changes the files, so the next refresh reads them (the site still there) …
    const cli = await open({ create: false });
    await cli.block(2, 'host', 'x');
    let release!: () => void;
    let reached!: () => void;
    const atHook = new Promise<void>((r) => (reached = r));
    hold = { reached, gate: new Promise<void>((r) => (release = r)) };
    const refreshing = s.refresh();
    await atHook;
    hold = null;
    // … and is held after reading, while this process unpublishes
    await s.unpublish(1, P1, 'user');
    release();
    await refreshing;
    expect(s.ofUser(1).sites).toEqual([]);
    // the next refresh brings the other process's change
    await s.refresh();
    expect(s.ofUser(2).block).not.toBeNull();
    expect(s.ofUser(1).sites).toEqual([]);
  });
});
