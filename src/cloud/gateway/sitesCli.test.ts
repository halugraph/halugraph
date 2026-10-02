import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fakePrivileges } from '../auth/testPrivileges';
import { drainHostAudit, hostAuditDir } from '../auth/hostAudit';
import { createUserStore } from '../auth/users';
import type { CloudLimits } from '../../shared/cloudApi';
import type { AclDecision, CloudConfig, ProjectRecord, PublishConfig } from '../contracts';
import { manualClock, memoryAudit, testConfig } from '../testing/serviceFakes';
import { openSiteStore, type LocalSiteStore } from './sites';
import { parseSitesArgs, runSitesCli, SITES_USAGE, type SitesCliDeps } from './sitesCli';

const WIN = process.platform === 'win32';
const MiB = 1024 * 1024;
const PUBLISH: PublishConfig = { domain: 'halugraph.cc', access: 'acl', maxSites: 10, maxSiteBytes: 100 * MiB, maxSiteFiles: 5000 };
const SYNTH = 'aaaaaaaaaaaa';
const DRUMS = 'bbbbbbbbbbbb';
const ANNA = 'cccccccccccc';

describe('sites CLI arguments', () => {
  it.each([
    [['list'], { cmd: 'list', config: '/etc/halugraph/cloud.yaml', json: false }],
    [['list', '--json', '--config', '/a b/cloud.yaml'], { cmd: 'list', config: '/a b/cloud.yaml', json: true }],
    [['unpublish', 'Skmp', 'neon-synth'], { cmd: 'unpublish', config: '/etc/halugraph/cloud.yaml', login: 'skmp', target: { slug: 'neon-synth' }, purge: false, reason: null }],
    [['unpublish', 'skmp', '--project', SYNTH, '--purge', '--reason', 'illegal content'], { cmd: 'unpublish', config: '/etc/halugraph/cloud.yaml', login: 'skmp', target: { projectId: SYNTH }, purge: true, reason: 'illegal content' }],
    [['unpublish', 'skmp', '--all'], { cmd: 'unpublish', config: '/etc/halugraph/cloud.yaml', login: 'skmp', target: { all: true }, purge: false, reason: null }],
    [['block', 'skmp', '--reason', 'spam'], { cmd: 'block', config: '/etc/halugraph/cloud.yaml', login: 'skmp', reason: 'spam' }],
    [['unblock', 'skmp'], { cmd: 'unblock', config: '/etc/halugraph/cloud.yaml', login: 'skmp' }],
    [['rebuild-index'], { cmd: 'rebuild-index', config: '/etc/halugraph/cloud.yaml', apply: false, force: false }],
    [['rebuild-index', '--apply', '--force'], { cmd: 'rebuild-index', config: '/etc/halugraph/cloud.yaml', apply: true, force: true }],
    [['--help'], { cmd: 'help' }],
  ])('parses %j', (argv, want) => {
    expect(parseSitesArgs(argv)).toEqual(want);
  });
  it.each([
    [[]],
    [['nope']],
    [['list', 'x']],
    [['unpublish', 'skmp']],
    [['unpublish', 'skmp', 'a', '--all']],
    [['unpublish', 'skmp', '--project', 'xyz']],
    [['unpublish', 'skmp', 'a', 'b']],
    [['unpublish', '../x', 'a']],
    [['unpublish', 'skmp', 'a', '--reason', 'x'.repeat(201)]],
    [['block', 'skmp']],
    [['block', 'skmp', '--reason', '']],
    [['unblock']],
    [['rebuild-index', '--purge']],
    [['list', '--apply']],
    [['--config']],
  ])('refuses %j', (argv) => {
    expect(typeof parseSitesArgs(argv)).toBe('string');
  });
});

describe.skipIf(WIN)('halugraph-cloud sites (spec §13.13 Access and takedown) — cloud mode is Linux-only (spec §13)', () => {
  let dataDir: string;
  let store: LocalSiteStore;
  beforeEach(async () => {
    dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg sites-cli ü-'));
    const users = createUserStore({ dataDir, clock: manualClock(), log: () => undefined });
    const proj = (id: string, slug: string): ProjectRecord => ({ id, slug, previewId: 'abcdefghijklmnop', createdAt: '2026-10-01T00:00:00.000Z' });
    const skmp = await users.upsertOnLogin({ id: 1, login: 'skmp' });
    const anna = await users.upsertOnLogin({ id: 2, login: 'anna' });
    if (!skmp.ok || !anna.ok) throw new Error('setup');
    await users.update(1, (p) => ({ ...p, projects: { [SYNTH]: proj(SYNTH, 'synth'), [DRUMS]: proj(DRUMS, 'drums') } }));
    await users.update(2, (p) => ({ ...p, projects: { [ANNA]: proj(ANNA, 'tune') } }));
    store = await openSiteStore({ dataDir, clock: manualClock(), refreshMs: 0 });
    for (const [user, id, slug] of [
      [1, SYNTH, 'synth'],
      [1, DRUMS, 'drums'],
      [2, ANNA, 'tune'],
    ] as const) {
      const st = await store.stage(user, id);
      await st.add('index.html', 2, (async function* () {
        yield Buffer.from('hi');
      })());
      await st.seal({ slug, compile: '20261001-120000', skipped: 0 });
      await st.commit({ epoch: store.ofUser(user).epoch, makeDefault: id === SYNTH, stillValid: async () => true });
    }
  });
  afterEach(async () => {
    await store.close();
    await fsp.rm(dataDir, { recursive: true, force: true });
  });

  function run(argv: string[], o: { config?: Partial<CloudConfig>; decide?: ((id: number) => AclDecision) | null; extra?: Partial<SitesCliDeps> } = {}) {
    const config = testConfig({ dataDir, publish: PUBLISH, ...o.config });
    const out: string[] = [];
    const err: string[] = [];
    const journal: string[] = [];
    const allowed = (publish?: boolean): AclDecision => ({ allowed: true, role: 'user', limits: {} as CloudLimits, ...(publish === undefined ? {} : { publish }) });
    const decide = o.decide === undefined ? (id: number) => (id === 1 ? allowed(true) : allowed()) : o.decide;
    const code = runSitesCli(argv, {
      loadConfig: async () => config,
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      clock: manualClock(),
      privileges: null,
      acl: async () => (decide === null ? null : (identity) => decide(identity.id)),
      journal: async (l) => void journal.push(l),
      ...o.extra,
    });
    return { code, out, err, journal };
  }
  const records = async () => {
    const dir = hostAuditDir(dataDir);
    const names = (await fsp.readdir(dir).catch(() => [] as string[])).filter((n) => n.endsWith('.json')).sort();
    return Promise.all(names.map(async (n) => JSON.parse(await fsp.readFile(path.join(dir, n), 'utf8')) as Record<string, unknown>));
  };

  it('--help prints the usage; a usage error exits 2', async () => {
    const h = run(['--help']);
    expect(await h.code).toBe(0);
    expect(h.out.join('\n')).toBe(SITES_USAGE);
    const bad = run(['block', 'skmp']);
    expect(await bad.code).toBe(2);
    expect(bad.err.join('\n')).toMatch(/--reason/);
  });

  it('list: every site with its state and address; --json the same as data', async () => {
    const r = run(['list']);
    expect(await r.code).toBe(0);
    const text = r.out.join('\n');
    expect(text).toMatch(/skmp\s+synth\s+aaaaaaaaaaaa.*default\s+served/);
    expect(text).toMatch(/anna\s+tune\s+cccccccccccc.*not-allowed/);
    const j = run(['list', '--json']);
    expect(await j.code).toBe(0);
    const data = JSON.parse(j.out.join('\n'));
    expect(data.storage).toBe('ok');
    expect(data.sites).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ userId: 1, login: 'skmp', projectId: SYNTH, slug: 'synth', isDefault: true, state: 'served', url: 'https://skmp.halugraph.cc/synth/' }),
        expect.objectContaining({ userId: 2, login: 'anna', projectId: ANNA, slug: 'tune', isDefault: false, state: 'not-allowed' }),
      ]),
    );
    expect(data.sites.find((s: { state: string }) => s.state !== 'served').url).toBeUndefined();
  });

  it('list without a sites folder: nothing published; with an unreadable ACL the states are unknown', async () => {
    const r = run(['list'], { decide: null });
    expect(await r.code).toBe(0);
    expect(r.out.join('\n')).toMatch(/unknown/);
    await fsp.rm(path.join(dataDir, 'sites'), { recursive: true });
    const none = run(['list']);
    expect(await none.code).toBe(0);
    expect(none.out.join('\n')).toMatch(/no published sites/);
  });

  it('unpublish <login> <slug>: quarantined for 30 days, a host-audit record site-unpublished, the gateway sees it', async () => {
    const r = run(['unpublish', 'skmp', 'synth', '--reason', 'phishing']);
    expect(await r.code).toBe(0);
    expect(r.out.join('\n')).toMatch(/unpublished skmp\/synth.*30 days/s);
    await store.refresh();
    expect(store.ofUser(1).sites.map((s) => s.projectId)).toEqual([DRUMS]);
    expect(store.quarantined()).toEqual([expect.objectContaining({ projectId: SYNTH, by: 'halugraph-cloud (host)', reason: 'phishing' })]);
    expect(await records()).toEqual([expect.objectContaining({ event: 'site-unpublished', target: 'skmp/synth', state: 'done', result: 'ok', reason: 'cli: phishing' })]);
    const audit = memoryAudit();
    expect(await drainHostAudit({ dataDir, audit, clock: manualClock(), log: () => undefined })).toBe(1);
    expect(audit.entries[0]).toMatchObject({ event: 'site-unpublished', target: 'skmp/synth' });
  });

  it('unpublish --project, --all and --purge; an unknown slug or login → exit 1', async () => {
    expect(await run(['unpublish', 'skmp', 'nope']).code).toBe(1);
    expect(await run(['unpublish', 'nobody', 'synth']).code).toBe(1);
    expect(await run(['unpublish', 'anna', '--project', ANNA, '--purge']).code).toBe(0);
    await store.refresh();
    const q = store.quarantined().find((x) => x.projectId === ANNA)!;
    expect(Date.parse(q.until)).toBeLessThanOrEqual(Date.parse(q.at));
    const all = run(['unpublish', 'skmp', '--all']);
    expect(await all.code).toBe(0);
    await store.refresh();
    expect(store.ofUser(1).sites).toEqual([]);
    expect((await records()).filter((x) => x.event === 'site-unpublished').map((x) => x.target).sort()).toEqual(['anna/tune', 'skmp/drums', 'skmp/synth']);
  });

  it('an orphan is found by the slug it was published under', async () => {
    const users = createUserStore({ dataDir, clock: manualClock(), log: () => undefined });
    await users.update(1, (p) => ({ ...p, projects: {} }));
    expect(await run(['unpublish', 'skmp', 'drums']).code).toBe(0);
    await store.refresh();
    expect(store.ofUser(1).sites.map((s) => s.projectId)).toEqual([SYNTH]);
  });

  it('a takedown goes on when its host-audit record cannot be written: a warning naming it, the system journal', async () => {
    await fsp.mkdir(path.join(dataDir, 'gateway'), { recursive: true });
    await fsp.writeFile(hostAuditDir(dataDir), 'not a folder');
    const u = run(['unpublish', 'skmp', 'synth', '--reason', 'malware']);
    expect(await u.code).toBe(0);
    expect(u.err.join('\n')).toMatch(/not recorded.*site-unpublished skmp\/synth/s);
    expect(u.journal.join('\n')).toMatch(/site-unpublished skmp\/synth/);
    const b = run(['block', 'skmp', '--reason', 'malware']);
    expect(await b.code).toBe(0);
    expect(b.journal.join('\n')).toMatch(/site-blocked skmp/);
    await store.refresh();
    expect(store.ofUser(1).sites.map((s) => s.projectId)).toEqual([DRUMS]);
    expect(store.ofUser(1).block).toMatchObject({ reason: 'malware' });
    // an unblock is refused without its record
    const ub = run(['unblock', 'skmp']);
    expect(await ub.code).toBe(1);
    expect(ub.err.join('\n')).toMatch(/nothing was unblocked/);
    await store.refresh();
    expect(store.ofUser(1).block).not.toBeNull();
  });

  it('block and unblock: blocks.json, records site-blocked / site-unblocked with the reason', async () => {
    expect(await run(['block', 'anna', '--reason', 'spam']).code).toBe(0);
    await store.refresh();
    expect(store.ofUser(2).block).toMatchObject({ by: 'halugraph-cloud (host)', reason: 'spam' });
    expect(await run(['unblock', 'anna']).code).toBe(0);
    await store.refresh();
    expect(store.ofUser(2).block).toBeNull();
    // (one manual clock: both records carry the same time, so they are compared by event)
    expect((await records()).map((x) => [x.event, x.target, x.result, x.reason]).sort((a, b) => (String(a[0]) < String(b[0]) ? -1 : 1))).toEqual([
      ['site-blocked', 'anna', 'ok', 'cli: spam'],
      ['site-unblocked', 'anna', 'ok', 'cli'],
    ]);
  });

  it('rebuild-index: refused on a valid index; on a lost one a dry run, then --apply', async () => {
    const valid = run(['rebuild-index']);
    expect(await valid.code).toBe(1);
    expect(valid.err.join('\n')).toMatch(/valid.*--force/s);
    fs.rmSync(path.join(dataDir, 'sites', 'index.json'));
    const dry = run(['rebuild-index']);
    expect(await dry.code).toBe(0);
    expect(dry.out.join('\n')).toMatch(/would write/);
    expect(dry.out.join('\n')).toMatch(/skmp\s+synth/);
    expect(fs.existsSync(path.join(dataDir, 'sites', 'index.json'))).toBe(false);
    const apply = run(['rebuild-index', '--apply']);
    expect(await apply.code).toBe(0);
    expect(apply.out.join('\n')).toMatch(/wrote/);
    await store.refresh();
    expect(store.state()).toBe('ok');
    expect(store.ofUser(1).sites.map((s) => s.projectId).sort()).toEqual([SYNTH, DRUMS].sort());
    expect(store.ofUser(1).login).toBe('skmp');
    // an owner's unpublish shortly before the index was lost: the dry run names it, and it never comes back
    const drums = store.ofUser(1).sites.find((s) => s.projectId === DRUMS)!.version;
    await store.unpublish(1, DRUMS, 'user');
    fs.rmSync(path.join(dataDir, 'sites', 'index.json'));
    const again = run(['rebuild-index']);
    expect(await again.code).toBe(0);
    expect(again.out.join('\n')).toContain(`taken down or replaced (never made live again; the gateway deletes it in 5 min): ${drums}`);
    expect(again.out.join('\n')).not.toMatch(/skmp\s+drums/);
  });

  it('damaged storage: a takedown says how to repair it (the emergency takedown is at the edge)', async () => {
    fs.writeFileSync(path.join(dataDir, 'sites', 'index.json'), '{');
    const r = run(['unpublish', 'skmp', 'synth']);
    expect(await r.code).toBe(1);
    expect(r.err.join('\n')).toMatch(/rebuild-index/);
    const l = run(['list']);
    expect(await l.code).toBe(1);
    expect(l.out.join('\n') + l.err.join('\n')).toMatch(/damaged/);
  });

  it('as root: reads the ACL first, then drops to the data folder\'s owner before it touches data_dir', async () => {
    const seen: string[] = [];
    const priv = fakePrivileges(0, () => seen.push('dropped'));
    const r = run(['list'], {
      extra: {
        privileges: priv,
        acl: async () => {
          seen.push(priv.dropped() ? 'acl after the drop' : 'acl as root');
          return (): AclDecision => ({ allowed: true, role: 'user', limits: {} as CloudLimits, publish: true });
        },
      },
    });
    expect(await r.code).toBe(0);
    const st = await fsp.stat(dataDir);
    expect(priv.calls).toEqual([`setgroups ${st.gid}`, `setgid ${st.gid}`, `setuid ${st.uid}`]);
    expect(seen).toEqual(['acl as root', 'dropped']);
  });
});
