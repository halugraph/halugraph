import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fakePrivileges } from '../auth/testPrivileges';
import { drainHostAudit, hostAuditDir } from '../auth/hostAudit';
import { signupConfig } from '../config';
import { signupFile } from '../auth/signupStore';
import { seedAccount } from '../auth/testSignup';
import { createUserStore } from '../auth/users';
import type { CloudLimits } from '../../shared/cloudApi';
import { FEATURED_BY_HOST, FEATURED_REFUSAL_TEXT, FEATURED_STATE_TEXT } from '../../shared/featured';
import type { AclDecision, CloudConfig, ProjectRecord, PublishConfig, UserProfile } from '../contracts';
import { manualClock, memoryAudit, testConfig } from '../testing/serviceFakes';
import { checkedFeaturedText } from './featuredFile';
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
    // *(featured, spec §13.16 Host CLI)*
    [['featured'], { cmd: 'featured', config: '/etc/halugraph/cloud.yaml', json: false }],
    [['featured', '--json'], { cmd: 'featured', config: '/etc/halugraph/cloud.yaml', json: true }],
    [['pin', 'Skmp', 'neon-synth'], { cmd: 'pin', config: '/etc/halugraph/cloud.yaml', login: 'skmp', target: { slug: 'neon-synth' }, at: null, build: null }],
    [['pin', 'skmp', '--project', SYNTH, '--at', '3', '--build', '20261001-120000'], { cmd: 'pin', config: '/etc/halugraph/cloud.yaml', login: 'skmp', target: { projectId: SYNTH }, at: 3, build: '20261001-120000' }],
    [['unpin', 'skmp', 'neon-synth'], { cmd: 'unpin', config: '/etc/halugraph/cloud.yaml', login: 'skmp', target: { slug: 'neon-synth' } }],
    [['unpin', 'skmp', '--project', SYNTH], { cmd: 'unpin', config: '/etc/halugraph/cloud.yaml', login: 'skmp', target: { projectId: SYNTH } }],
    [['unpin', 'skmp', '--all'], { cmd: 'unpin', config: '/etc/halugraph/cloud.yaml', login: 'skmp', target: { all: true } }],
  ])('parses %j', (argv, want) => {
    expect(parseSitesArgs(argv)).toEqual(want);
  });
  it.each([
    [['featured', 'x'], /featured takes only --json/],
    [['featured', '--all'], /featured takes only --json/],
    [['pin', 'skmp'], /exactly one of <slug> or --project/],
    [['pin', 'skmp', 'a', '--project', SYNTH], /exactly one of <slug> or --project/],
    [['pin', 'skmp', '--all'], /pin takes/],
    [['pin', 'skmp', 'a', '--at', '0'], /--at wants a position/],
    [['pin', 'skmp', 'a', '--at', 'x'], /--at wants a position/],
    [['pin', 'skmp', 'a', '--at', '1.5'], /--at wants a position/],
    [['pin', 'skmp', 'a', '--at', '-1'], /--at wants a position/],
    [['pin', 'skmp', 'a', '--at', '1000000'], /--at wants a position/],
    [['pin', 'skmp', 'a', '--build', 'yesterday'], /--build wants a compile id/],
    [['pin', 'skmp', 'a', '--reason', 'x'], /pin takes/],
    [['pin', '../x', 'a'], /not a login/],
    [['unpin', 'skmp'], /exactly one of <slug>, --project <id> or --all/],
    [['unpin', 'skmp', 'a', '--all'], /exactly one of <slug>, --project <id> or --all/],
    [['unpin', 'skmp', 'a', '--at', '1'], /unpin takes/],
    [['list', '--at', '1'], /list takes only --json/],
    [['unpublish', 'skmp', 'a', '--build', '20261001-120000'], /unpublish takes/],
  ])('refuses %j with a usage problem', (argv, why) => {
    expect(parseSitesArgs(argv)).toMatch(why);
  });
  it('the usage names the featured commands', () => {
    for (const line of ['featured [--json]', 'pin <login> (<slug> | --project <id>) [--at N] [--build <compile>]', 'unpin <login> (<slug> | --project <id> | --all)']) expect(SITES_USAGE).toContain(line);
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

  it('(spec §13.3 Sign-up with a CD-Key) an account decides like the gateway; accounts that cannot be read: unknown, and stderr says why', async () => {
    const users = createUserStore({ dataDir, clock: manualClock(), log: () => undefined });
    const bob = await users.upsertPasswordLogin('bob');
    if (!bob.ok) throw new Error('setup');
    const st = await store.stage(bob.profile.id, 'dddddddddddd');
    await st.add('index.html', 2, (async function* () {
      yield Buffer.from('hi');
    })());
    await st.seal({ slug: 'mine', compile: '20261001-120000', skipped: 0 });
    await st.commit({ epoch: store.ofUser(bob.profile.id).epoch, makeDefault: false, stillValid: async () => true });
    await users.update(bob.profile.id, (p) => ({ ...p, projects: { dddddddddddd: { id: 'dddddddddddd', slug: 'mine', previewId: 'abcdefghijklmnop', createdAt: '2026-10-01T00:00:00.000Z' } } }));
    const aclPath = path.join(dataDir, 'acl.yaml');
    await fsp.writeFile(aclPath, 'version: 1\nusers: []\n', { mode: 0o640 });
    await seedAccount(dataDir, 'bob');
    const o = (publish: boolean) => ({ config: { auth: 'password' as const, aclPath, signup: signupConfig({ publish }) }, extra: { acl: undefined } });
    const yes = run(['list'], o(true));
    expect(await yes.code).toBe(0);
    expect(yes.out.join('\n')).toMatch(/bob\s+mine.*served/);
    const no = run(['list'], o(false));
    await no.code;
    expect(no.out.join('\n')).toMatch(/bob\s+mine.*not-allowed/);
    await fsp.writeFile(signupFile(dataDir), '{broken');
    const bad = run(['list'], o(true));
    expect(await bad.code).toBe(0);
    expect(bad.out.join('\n')).toMatch(/bob\s+mine.*unknown/);
    expect(bad.err.join('\n')).toContain('signup.json');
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

  // ------------------------------------------------------------------------------------ *(featured, spec §13.16)*

  const featuredPins = () => {
    const f = path.join(dataDir, 'sites', 'featured.json');
    return fs.existsSync(f) ? (JSON.parse(fs.readFileSync(f, 'utf8')) as { pins: { userId: number; projectId: string; version: string; compile: string; pinnedBy: string; approvedBy?: string }[] }).pins : null;
  };
  const audited = async () => {
    const audit = memoryAudit();
    await drainHostAudit({ dataDir, audit, clock: manualClock(), log: () => undefined });
    return audit.entries.map((e) => [e.event, e.target, e.result, e.reason?.replace(/^halugraph-cloud at [^:]+:\d\d:[\d.]+Z: /, '')]);
  };
  const republish = async (userId: number, projectId: string, slug: string, compile: string) => {
    const st = await store.stage(userId, projectId);
    await st.add('index.html', 2, (async function* () {
      yield Buffer.from('v2');
    })());
    await st.seal({ slug, compile, skipped: 0 });
    return st.commit({ epoch: store.ofUser(userId).epoch, makeDefault: false, stillValid: async () => true });
  };

  it('pin: the live build at the end (or --at), by halugraph-cloud (host), with a featured-pin record written first', async () => {
    const r = run(['pin', 'skmp', 'synth']);
    expect(await r.code, r.err.join('\n')).toBe(0);
    expect(r.out.join('\n')).toMatch(/pinned skmp\/synth \(build 20261001-120000\) at 1 on the Featured page/);
    const live = store.ofUser(1).sites.find((s) => s.projectId === SYNTH)!;
    expect(featuredPins()).toEqual([expect.objectContaining({ userId: 1, projectId: SYNTH, version: live.version, compile: '20261001-120000', pinnedBy: FEATURED_BY_HOST })]);
    expect(await run(['pin', 'skmp', '--project', DRUMS, '--at', '1']).code).toBe(0);
    expect(featuredPins()?.map((p) => p.projectId)).toEqual([DRUMS, SYNTH]);
    expect((await audited()).sort()).toEqual([
      ['featured-pin', 'skmp/drums', 'ok', 'at 1, build 20261001-120000'],
      ['featured-pin', 'skmp/synth', 'ok', 'at 1, build 20261001-120000'],
    ]);
  });

  it('pin refuses what would not be shown, with the API\'s sentences, and writes nothing', async () => {
    const users = createUserStore({ dataDir, clock: manualClock(), log: () => undefined });
    const refused = async (argv: string[], want: string, o: Parameters<typeof run>[1] = {}) => {
      const r = run(argv, o);
      expect(await r.code, argv.join(' ')).toBe(1);
      expect(r.err.join('\n'), argv.join(' ')).toContain(want);
    };
    // anna may not publish (the ACL entry has no publish key under access: acl)
    await refused(['pin', 'anna', 'tune'], FEATURED_REFUSAL_TEXT.notServed('not-allowed'));
    // the ACL denies skmp; the ACL cannot be read
    const denied: AclDecision = { allowed: false, code: 'cloud-acl-denied', reason: 'not invited' };
    await refused(['pin', 'skmp', 'synth'], FEATURED_REFUSAL_TEXT.notServed('access'), { decide: () => denied });
    await refused(['pin', 'skmp', 'synth'], FEATURED_REFUSAL_TEXT.notServed('unknown'), { decide: null });
    // a build that is not the live one
    await refused(['pin', 'skmp', 'synth', '--build', '20250101-000000'], FEATURED_REFUSAL_TEXT.buildChanged('skmp', 'synth'));
    // the limit, and featuring turned off
    await refused(['pin', 'skmp', 'synth'], FEATURED_REFUSAL_TEXT.turnedOff, { config: { publish: { ...PUBLISH, maxFeatured: 0 } } });
    // a position past the end
    await refused(['pin', 'skmp', 'synth', '--at', '2'], '--at 2 is not between 1 and 1');
    // no such work; publishing off
    await refused(['pin', 'skmp', 'nope'], 'skmp has no published site nope');
    await refused(['pin', 'skmp', 'synth'], 'publishing is off', { config: { publish: null } });
    // the owner opted out
    await users.update(1, (p) => ({ ...p, noFeature: true }));
    await refused(['pin', 'skmp', 'synth'], FEATURED_REFUSAL_TEXT.optedOut('skmp'));
    await users.update(1, (p) => ({ ...p, noFeature: undefined }));
    // a block
    await store.block(1, 'alice', 'spam');
    await refused(['pin', 'skmp', 'synth'], FEATURED_REFUSAL_TEXT.notServed('blocked'));
    await store.unblock(1);
    // an orphan: the project is gone from the profile (found by the slug it was published under)
    await users.update(1, (p) => ({ ...p, projects: {} }));
    await refused(['pin', 'skmp', 'drums'], FEATURED_REFUSAL_TEXT.notServed('project-gone'));
    expect(featuredPins()).toBeNull();
    expect(await records()).toEqual([]);
  });

  it('pin re-reads the profile under sites/.lock: an opt-out or a removed project meanwhile refuses it (a failed record), nothing pinned', async () => {
    const changed = (change: (p: UserProfile) => UserProfile): Partial<SitesCliDeps> => ({
      // byLogin (the in-memory checks) sees the profile as it was; get (the store's check under the lock) as it is now
      wrapUsers: (u) => ({ ...u, get: async (id: number) => {
        const p = await u.get(id);
        return p && change(p);
      } }),
    });
    const optedOut = run(['pin', 'skmp', 'synth'], { extra: changed((p) => ({ ...p, noFeature: true })) });
    expect(await optedOut.code).toBe(1);
    expect(optedOut.err.join('\n')).toContain(FEATURED_REFUSAL_TEXT.optedOut('skmp'));
    const gone = run(['pin', 'skmp', 'synth'], { extra: changed((p) => ({ ...p, projects: {} })) });
    expect(await gone.code).toBe(1);
    expect(gone.err.join('\n')).toContain(FEATURED_REFUSAL_TEXT.notServed('project-gone'));
    expect(featuredPins()).toBeNull();
    expect((await audited()).sort()).toEqual([
      ['featured-pin', 'skmp/synth', 'failed', 'refused feature-opt-out'],
      ['featured-pin', 'skmp/synth', 'failed', 'refused not-served'],
    ]);
  });

  it('pin at the limit: N works are pinned — the most is M', async () => {
    const config = { publish: { ...PUBLISH, maxFeatured: 1 } };
    expect(await run(['pin', 'skmp', 'synth'], { config }).code).toBe(0);
    const before = await records();
    const r = run(['pin', 'skmp', 'drums'], { config });
    expect(await r.code).toBe(1);
    expect(r.err.join('\n')).toContain(FEATURED_REFUSAL_TEXT.tooMany(1, 1));
    expect(featuredPins()?.map((p) => p.projectId)).toEqual([SYNTH]);
    // refused before anything was tried: no record
    expect(await records()).toEqual(before);
  });

  it('pin changes nothing when its host-audit record cannot be written', async () => {
    await fsp.mkdir(path.join(dataDir, 'gateway'), { recursive: true });
    await fsp.writeFile(hostAuditDir(dataDir), 'not a folder');
    const r = run(['pin', 'skmp', 'synth']);
    expect(await r.code).toBe(1);
    expect(r.err.join('\n')).toMatch(/cannot record featured-pin skmp\/synth in the audit log.*nothing was pinned/s);
    expect(featuredPins()).toBeNull();
  });

  it('pin on a pinned work approves its live build — the build it already holds again renews the approval — and moves it with --at', async () => {
    expect(await run(['pin', 'skmp', 'synth']).code).toBe(0);
    expect(await run(['pin', 'skmp', 'drums']).code).toBe(0);
    // the build it already holds: approved again (approvedBy / approvedAt), recorded as an approval
    const same = run(['pin', 'skmp', 'synth']);
    expect(await same.code, same.err.join('\n')).toBe(0);
    expect(same.out.join('\n')).toMatch(/approved build 20261001-120000 of skmp\/synth \(at 1\)/);
    expect(featuredPins()?.[0]).toEqual(expect.objectContaining({ projectId: SYNTH, compile: '20261001-120000', approvedBy: FEATURED_BY_HOST }));
    // with --at: approved and moved
    const moved = run(['pin', 'skmp', 'synth', '--at', '2']);
    expect(await moved.code).toBe(0);
    expect(moved.out.join('\n')).toMatch(/approved build 20261001-120000 of skmp\/synth \(at 2\)/);
    expect(featuredPins()?.map((p) => p.projectId)).toEqual([DRUMS, SYNTH]);
    // a republish waits; pin approves the live build (a --build that is not live is refused)
    const v2 = await republish(1, SYNTH, 'synth', '20261002-120000');
    expect(featuredPins()?.[1].version).not.toBe(v2.version);
    const stale = run(['pin', 'skmp', 'synth', '--build', '20261001-120000']);
    expect(await stale.code).toBe(1);
    expect(stale.err.join('\n')).toContain(FEATURED_REFUSAL_TEXT.buildChanged('skmp', 'synth'));
    const ok = run(['pin', 'skmp', 'synth', '--build', '20261002-120000', '--at', '1']);
    expect(await ok.code, ok.err.join('\n')).toBe(0);
    expect(ok.out.join('\n')).toMatch(/approved build 20261002-120000 of skmp\/synth \(at 1\)/);
    expect(featuredPins()?.[0]).toEqual(expect.objectContaining({ projectId: SYNTH, version: v2.version, compile: '20261002-120000', approvedBy: FEATURED_BY_HOST }));
    expect((await audited()).filter((e) => e[0] !== 'featured-pin' || String(e[3]).startsWith('approved')).sort()).toEqual([
      ['featured-pin', 'skmp/synth', 'ok', 'approved build 20261001-120000'],
      ['featured-pin', 'skmp/synth', 'ok', 'approved build 20261001-120000, at 2'],
      ['featured-pin', 'skmp/synth', 'ok', 'approved build 20261002-120000, at 1'],
    ]);
  });

  it('pin on a pinned work whose site is gone (a restored older copy): --at moves it (featured-move, no approval); without --at, or with --build: not published', async () => {
    expect(await run(['pin', 'skmp', 'synth']).code).toBe(0);
    expect(await run(['pin', 'skmp', 'drums']).code).toBe(0);
    const file = path.join(dataDir, 'sites', 'featured.json');
    const older = fs.readFileSync(file);
    await store.unpublish(1, SYNTH, 'user');
    fs.writeFileSync(file, older);
    const moved = run(['pin', 'skmp', '--project', SYNTH, '--at', '2']);
    expect(await moved.code, moved.err.join('\n')).toBe(0);
    expect(moved.out.join('\n')).toMatch(/moved skmp\/synth from 1 to 2/);
    expect(featuredPins()?.map((p) => p.projectId)).toEqual([DRUMS, SYNTH]);
    expect(featuredPins()?.[1]).not.toHaveProperty('approvedBy');
    for (const argv of [['pin', 'skmp', '--project', SYNTH], ['pin', 'skmp', '--project', SYNTH, '--at', '1', '--build', '20261001-120000']]) {
      const r = run(argv);
      expect(await r.code, argv.join(' ')).toBe(1);
      expect(r.err.join('\n'), argv.join(' ')).toContain(FEATURED_STATE_TEXT['not-published']);
    }
    // the same place: nothing to change
    const same = run(['pin', 'skmp', '--project', SYNTH, '--at', '2']);
    expect(await same.code).toBe(0);
    expect(same.out.join('\n')).toMatch(/nothing to change/);
    expect(featuredPins()?.map((p) => p.projectId)).toEqual([DRUMS, SYNTH]);
    expect((await audited()).filter((e) => e[0] !== 'featured-pin')).toEqual([['featured-move', 'skmp/synth', 'ok', '1 → 2']]);
  });

  it('pin on a pinned work that can\'t be shown now (here: access) is an approval, so it is refused (the admin page\'s Move moves it)', async () => {
    expect(await run(['pin', 'skmp', 'synth']).code).toBe(0);
    expect(await run(['pin', 'skmp', 'drums']).code).toBe(0);
    const denied: AclDecision = { allowed: false, code: 'cloud-acl-denied', reason: 'not invited' };
    const r = run(['pin', 'skmp', 'drums', '--at', '1', '--build', '20261001-120000'], { decide: () => denied });
    expect(await r.code).toBe(1);
    expect(r.err.join('\n')).toContain(FEATURED_REFUSAL_TEXT.notServed('access'));
    expect(featuredPins()?.map((p) => p.projectId)).toEqual([SYNTH, DRUMS]);
  });

  it('pin re-checks the store under sites/.lock too: a block made after the CLI opened its store refuses it (a failed record), nothing pinned', async () => {
    let blocked = false;
    const r = run(['pin', 'skmp', 'synth'], {
      extra: {
        wrapUsers: (u) => ({
          ...u,
          // after the CLI opened its store (refreshMs 0), before its in-memory checks and its lock: an admin blocks skmp
          byLogin: async (login: string) => {
            if (!blocked) {
              blocked = true;
              await store.block(1, 'alice', 'spam');
            }
            return u.byLogin(login);
          },
        }),
      },
    });
    expect(await r.code).toBe(1);
    expect(r.err.join('\n')).toContain(FEATURED_REFUSAL_TEXT.notServed('blocked'));
    expect(featuredPins() ?? []).toEqual([]);
    expect(await audited()).toEqual([['featured-pin', 'skmp/synth', 'failed', 'refused not-served']]);
  });

  it('pin refuses when the pins changed between its look and the lock (another process unpinned the work it would move): pins-changed, a failed record', async () => {
    expect(await run(['pin', 'skmp', 'synth']).code).toBe(0);
    expect(await run(['pin', 'skmp', 'drums']).code).toBe(0);
    const file = path.join(dataDir, 'sites', 'featured.json');
    const older = fs.readFileSync(file);
    await store.unpublish(1, SYNTH, 'user');
    fs.writeFileSync(file, older);
    let unpinned = false;
    const r = run(['pin', 'skmp', '--project', SYNTH, '--at', '2'], {
      extra: {
        wrapUsers: (u) => ({
          ...u,
          byLogin: async (login: string) => {
            const p = await u.byLogin(login);
            if (!unpinned) {
              unpinned = true;
              // the CLI read featured.json at open; the gateway unpins the work now
              await store.refresh();
              await store.unpin(1, SYNTH, 'admin');
            }
            return p;
          },
        }),
      },
    });
    expect(await r.code).toBe(1);
    expect(r.err.join('\n')).toContain('skmp/synth was unpinned meanwhile, so nothing was changed');
    expect(featuredPins()?.map((p) => p.projectId)).toEqual([DRUMS]);
    expect((await audited()).filter((e) => e[0] === 'featured-move')).toEqual([['featured-move', 'skmp/synth', 'failed', 'refused pins-changed']]);
  });

  it('unpin: reason cli, with a featured-unpin record — and it goes on without one (a warning and the journal)', async () => {
    expect(await run(['pin', 'skmp', 'synth']).code).toBe(0);
    expect(await run(['pin', 'skmp', 'drums']).code).toBe(0);
    const one = run(['unpin', 'skmp', 'synth']);
    expect(await one.code).toBe(0);
    expect(one.out.join('\n')).toMatch(/unpinned skmp\/synth from the Featured page \(was 1\)/);
    expect(featuredPins()?.map((p) => p.projectId)).toEqual([DRUMS]);
    expect((await audited()).filter((e) => e[0] === 'featured-unpin')).toEqual([['featured-unpin', 'skmp/synth', 'ok', 'cli']]);
    // not pinned: nothing to do
    const none = run(['unpin', 'skmp', 'synth']);
    expect(await none.code).toBe(0);
    expect(none.out.join('\n')).toMatch(/not pinned/);
    // the record cannot be written: the unpin goes on
    await fsp.mkdir(path.join(dataDir, 'gateway'), { recursive: true });
    await fsp.rm(hostAuditDir(dataDir), { recursive: true, force: true });
    await fsp.writeFile(hostAuditDir(dataDir), 'not a folder');
    const all = run(['unpin', 'skmp', '--all']);
    expect(await all.code).toBe(0);
    expect(all.err.join('\n')).toMatch(/not recorded in the audit log: featured-unpin skmp\/drums/);
    expect(all.journal.join('\n')).toMatch(/featured-unpin skmp\/drums/);
    expect(featuredPins()).toEqual([]);
  });

  it('unpin --project reaches a pin whose site is gone (a restored older copy)', async () => {
    const pin = { userId: 1, projectId: 'dddddddddddd', version: 'f'.repeat(24), compile: '20261001-120000', pinnedAt: '2026-09-30T10:00:00.000Z', pinnedBy: 'alice' };
    fs.writeFileSync(path.join(dataDir, 'sites', 'featured.json'), checkedFeaturedText([pin]));
    const r = run(['unpin', 'skmp', '--project', 'dddddddddddd']);
    expect(await r.code).toBe(0);
    expect(r.out.join('\n')).toMatch(/unpinned skmp\/dddddddddddd from the Featured page \(was 1\)/);
    expect(featuredPins()).toEqual([]);
  });

  it('unpublish and block print and record every pin they remove (quarantined / blocked); a failed featured.json write is a warning', async () => {
    expect(await run(['pin', 'skmp', 'synth']).code).toBe(0);
    expect(await run(['pin', 'skmp', 'drums']).code).toBe(0);
    const u = run(['unpublish', 'skmp', 'synth']);
    expect(await u.code).toBe(0);
    expect(u.out.join('\n')).toMatch(/unpinned skmp\/synth from the Featured page \(was 1\)/);
    expect(featuredPins()?.map((p) => p.projectId)).toEqual([DRUMS]);
    // a failing featured.json write: the block goes on, the pin stays in the file for the gateway to remove
    const b = run(['block', 'skmp', '--reason', 'spam'], { extra: { faults: { featuredWrite: () => {
      throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    } } } });
    expect(await b.code).toBe(0);
    expect(b.err.join('\n')).toContain('the pin could not be removed from featured.json; the gateway removes it within 10 minutes');
    expect(b.err.join('\n')).toMatch(/skmp\/drums/);
    expect(featuredPins()?.map((p) => p.projectId)).toEqual([DRUMS]);
    await store.refresh();
    expect(store.ofUser(1).block).not.toBeNull();
    await store.unblock(1);
    const b2 = run(['block', 'skmp', '--reason', 'spam']);
    expect(await b2.code).toBe(0);
    expect(b2.out.join('\n')).toMatch(/unpinned skmp\/drums from the Featured page \(was 1\)/);
    expect(featuredPins()).toEqual([]);
    // (one manual clock: the records carry the same time, so they are compared sorted)
    const lines = (await audited()).filter((e) => e[0] === 'featured-unpin').sort();
    expect(lines).toEqual([
      ['featured-unpin', 'skmp/drums', 'ok', 'blocked'],
      ['featured-unpin', 'skmp/synth', 'ok', 'quarantined'],
    ]);
  });

  it('list marks featured works (featured N; --json featured: n)', async () => {
    expect(await run(['pin', 'skmp', 'drums']).code).toBe(0);
    expect(await run(['pin', 'skmp', 'synth']).code).toBe(0);
    const t = run(['list']);
    expect(await t.code).toBe(0);
    expect(t.out.join('\n')).toMatch(/skmp\s+drums\s.*served\s+featured 1/);
    expect(t.out.join('\n')).toMatch(/skmp\s+synth\s.*served\s+featured 2/);
    const j = run(['list', '--json']);
    expect(await j.code).toBe(0);
    const data = JSON.parse(j.out.join('\n'));
    expect(data.sites.find((s: { projectId: string }) => s.projectId === SYNTH).featured).toBe(2);
    expect(data.sites.find((s: { projectId: string }) => s.projectId === ANNA).featured).toBeUndefined();
  });

  it('featured: the pins in order — position, place or state, the work, its title, the builds, who pinned and approved it', async () => {
    const empty = run(['featured']);
    expect(await empty.code).toBe(0);
    expect(empty.out.join('\n')).toMatch(/no pins/);
    expect(await run(['pin', 'skmp', 'synth']).code).toBe(0);
    expect(await run(['pin', 'skmp', 'drums']).code).toBe(0);
    await republish(1, DRUMS, 'drums', '20261002-120000');
    const t = run(['featured']);
    expect(await t.code).toBe(0);
    const text = t.out.join('\n');
    expect(text).toMatch(/1\s+hero\s+skmp\/synth\s+20261001-120000\s+20261001-120000\s+halugraph-cloud \(host\)/);
    expect(text).toMatch(/2\s+changed\s+skmp\/drums\s+20261001-120000\s+20261002-120000/);
    expect(text).toMatch(/1 shown of 2 \(at most 50\)/);
    const j = run(['featured', '--json']);
    expect(await j.code).toBe(0);
    const data = JSON.parse(j.out.join('\n'));
    expect(data).toMatchObject({ storage: 'ok', max: 50 });
    expect(data.pins).toEqual([
      expect.objectContaining({ position: 1, place: 1, state: 'shown', login: 'skmp', slug: 'synth', title: 'synth', compile: '20261001-120000', live: expect.objectContaining({ compile: '20261001-120000' }), pinnedBy: FEATURED_BY_HOST }),
      expect.objectContaining({ position: 2, state: 'changed', login: 'skmp', slug: 'drums', compile: '20261001-120000', live: expect.objectContaining({ compile: '20261002-120000' }) }),
    ]);
    expect(data.pins[1].place).toBeUndefined();
    // the ACL cannot be read: every state unknown
    const u = run(['featured', '--json'], { decide: null });
    expect(await u.code).toBe(0);
    expect(JSON.parse(u.out.join('\n')).pins.map((p: { state: string }) => p.state)).toEqual(['unknown', 'unknown']);
    // over the limit
    const o = run(['featured', '--json'], { config: { publish: { ...PUBLISH, maxFeatured: 0 } } });
    expect(await o.code).toBe(0);
    expect(JSON.parse(o.out.join('\n')).pins.map((p: { state: string }) => p.state)).toEqual(['over-limit', 'changed']);
  });

  it('featured, pin and unpin on a damaged featured.json: the problem (never the content), exit 1, nothing changed', async () => {
    fs.writeFileSync(path.join(dataDir, 'sites', 'featured.json'), '{"schema":1,"pins":[ SECRET');
    for (const argv of [['featured'], ['featured', '--json'], ['pin', 'skmp', 'synth'], ['unpin', 'skmp', '--all']]) {
      const r = run(argv);
      expect(await r.code, argv.join(' ')).toBe(1);
      const all = r.out.join('\n') + r.err.join('\n');
      expect(all, argv.join(' ')).toMatch(/featured\.json/);
      expect(all, argv.join(' ')).not.toContain('SECRET');
    }
    expect(fs.readFileSync(path.join(dataDir, 'sites', 'featured.json'), 'utf8')).toContain('SECRET');
    // takedowns go on without touching it
    expect(await run(['unpublish', 'skmp', 'synth']).code).toBe(0);
  });
});
