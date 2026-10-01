import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { PrivilegeOps } from '../auth/files';
import { drainHostAudit, hostAuditDir } from '../auth/hostAudit';
import { fakePrivileges } from '../auth/testPrivileges';
import { fakeWsd, manualClock, memoryAudit, memoryUserStore, profile, testConfig } from '../testing/serviceFakes';
import { parseDuration, parseWorkspacesArgs, runWorkspacesCli, WORKSPACES_USAGE, type WorkspacesCliDeps } from './workspacesCli';

let dataDir: string;
beforeEach(async () => {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hlg ws-cli ü-'));
});
afterEach(async () => {
  await fs.rm(dataDir, { recursive: true, force: true });
});

/** The host CLI's audit records (spec §13.10), in the order they were made. */
async function hostRecords(dir: string): Promise<Record<string, unknown>[]> {
  const folder = hostAuditDir(dir);
  const names = (await fs.readdir(folder).catch(() => [] as string[])).filter((n) => n.endsWith('.json')).sort();
  return Promise.all(names.map(async (n) => JSON.parse(await fs.readFile(path.join(folder, n), 'utf8')) as Record<string, unknown>));
}

function run(argv: string[], o: { backend?: 'docker' | 'process'; stopAllMs?: number; privileges?: PrivilegeOps | null; extra?: Partial<WorkspacesCliDeps>; dataDir?: string } = {}) {
  const config = testConfig({ backend: o.backend ?? 'docker', dataDir: o.dataDir ?? dataDir });
  const wsd = fakeWsd(config.version);
  wsd.running.set(1, { user: 1, seq: 1, endpoint: { host: '10.213.0.2', port: 7070, key: 'k', startedAt: '2026-10-01T09:00:00.000Z', version: '0.7.0' }, memoryBytes: 2 * 1024 ** 3, cpuPercent: 12 });
  wsd.running.set(2, { user: 2, seq: 2, endpoint: { host: '10.213.0.18', port: 7070, key: 'k', startedAt: '2026-10-01T09:30:00.000Z', version: '0.6.9' } });
  if (o.stopAllMs !== undefined) {
    const orig = wsd.stopAll.bind(wsd);
    wsd.stopAll = (reason) => new Promise((r) => setTimeout(r, o.stopAllMs)).then(() => orig(reason));
  }
  let closed = 0;
  const close = wsd.close;
  wsd.close = () => {
    closed++;
    close();
  };
  const users = memoryUserStore([profile(1, 'alice'), profile(2, 'bob')]);
  const out: string[] = [];
  const err: string[] = [];
  const sleeps: number[] = [];
  const configs: string[] = [];
  const code = runWorkspacesCli(argv, {
    loadConfig: async (file) => {
      configs.push(file);
      if (file === 'broken.yaml') throw new Error('broken.yaml: invalid YAML');
      return config;
    },
    wsd: async () => wsd,
    users: async () => users,
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    sleep: async (ms) => void sleeps.push(ms),
    clock: manualClock(),
    privileges: o.privileges === undefined ? null : o.privileges,
    ...o.extra,
  });
  return { code, out, err, wsd, sleeps, configs, closed: () => closed };
}

describe('workspaces CLI arguments', () => {
  it.each([
    [['list'], { cmd: 'list', config: '/etc/halugraph/cloud.yaml', json: false }],
    [['list', '--json', '--config', '/x y/cloud.yaml'], { cmd: 'list', config: '/x y/cloud.yaml', json: true }],
    [['stop', 'Alice'], { cmd: 'stop', config: '/etc/halugraph/cloud.yaml', login: 'alice' }],
    [['stop', '--outdated', '--grace', '10m'], { cmd: 'stop-outdated', config: '/etc/halugraph/cloud.yaml', graceMs: 600_000 }],
    [['stop-all', '--timeout', '30'], { cmd: 'stop-all', config: '/etc/halugraph/cloud.yaml', timeoutMs: 30_000 }],
    [['stop-all'], { cmd: 'stop-all', config: '/etc/halugraph/cloud.yaml', timeoutMs: 30_000 }],
    [['--help'], { cmd: 'help' }],
  ])('parses %j', (argv, want) => {
    expect(parseWorkspacesArgs(argv)).toEqual(want);
  });
  it.each([[[]], [['nope']], [['stop']], [['stop', 'a', 'b']], [['stop', '../x']], [['stop', 'a', '--grace', '1m']], [['stop-all', '--timeout', '0']], [['list', '--bogus']], [['list', 'x']], [['--config']]])(
    'refuses %j',
    (argv) => {
      expect(typeof parseWorkspacesArgs(argv)).toBe('string');
    },
  );
  it('parses durations', () => {
    expect(parseDuration('90s')).toBe(90_000);
    expect(parseDuration('2h')).toBe(7_200_000);
    expect(parseDuration('5')).toBe(5000);
    expect(parseDuration('-1')).toBeNull();
    expect(parseDuration('1d')).toBeNull();
  });
});

describe.skipIf(process.platform === 'win32')('workspaces CLI (spec §13.9 halugraph-workspaces.service) — cloud mode is Linux-only (spec §13): POSIX modes and owners of the host audit records', () => {
  it('prints usage with exit 2 for bad arguments and 0 for --help', async () => {
    const bad = run(['frobnicate']);
    expect(await bad.code).toBe(2);
    expect(bad.err.join('\n')).toContain(WORKSPACES_USAGE);
    const help = run(['--help']);
    expect(await help.code).toBe(0);
    expect(help.out).toEqual([WORKSPACES_USAGE]);
  });

  it('lists the running workspaces with logins and marks outdated ones', async () => {
    const r = run(['list', '--config', 'my cloud.yaml']);
    expect(await r.code).toBe(0);
    expect(r.configs).toEqual(['my cloud.yaml']);
    expect(r.out[1]).toMatch(/^alice\s+1\s+10\.213\.0\.2:7070\s+2026-10-01T09:00:00\.000Z\s+0\.7\.0\s+2\.0 GiB\s+12 %$/);
    expect(r.out[2]).toMatch(/^bob\s+2\s+10\.213\.0\.18:7070\s+.*0\.6\.9\*/);
    expect(r.out.at(-1)).toBe('* older than this gateway (0.7.0)');
    expect(r.closed()).toBe(1);
    const j = run(['list', '--json']);
    expect(await j.code).toBe(0);
    expect(JSON.parse(j.out[0])).toEqual([
      { user: 1, login: 'alice', seq: 1, address: '10.213.0.2:7070', startedAt: '2026-10-01T09:00:00.000Z', version: '0.7.0', outdated: false, memoryBytes: 2 * 1024 ** 3, cpuPercent: 12 },
      { user: 2, login: 'bob', seq: 2, address: '10.213.0.18:7070', startedAt: '2026-10-01T09:30:00.000Z', version: '0.6.9', outdated: true, memoryBytes: null, cpuPercent: null },
    ]);
  });

  it('stops one user by login', async () => {
    const r = run(['stop', 'bob']);
    expect(await r.code).toBe(0);
    expect(r.wsd.stops).toEqual([{ user: 2, reason: 'admin' }]);
    const unknown = run(['stop', 'carol']);
    expect(await unknown.code).toBe(1);
    expect(unknown.wsd.stops).toEqual([]);
  });

  it('stops the outdated workspaces after the grace period', async () => {
    const r = run(['stop', '--outdated', '--grace', '10m']);
    expect(await r.code).toBe(0);
    expect(r.sleeps).toEqual([600_000]);
    expect(r.wsd.stops).toEqual([{ user: 2, reason: 'outdated' }]);
  });

  it('stops every workspace at host shutdown, failing when it takes longer than --timeout', async () => {
    const r = run(['stop-all', '--timeout', '30']);
    expect(await r.code).toBe(0);
    expect(r.wsd.stops.map((s) => s.reason)).toEqual(['shutdown', 'shutdown']);
    const slow = run(['stop-all', '--timeout', '1'], { stopAllMs: 1500 });
    expect(await slow.code).toBe(1);
    expect(slow.err[0]).toContain('did not finish within 1 s');
  });

  it('refuses the process backend and a broken config', async () => {
    const p = run(['list'], { backend: 'process' });
    expect(await p.code).toBe(1);
    expect(p.err[0]).toContain('process backend has no wsd');
    const b = run(['list', '--config', 'broken.yaml']);
    expect(await b.code).toBe(1);
    expect(b.err[0]).toContain('invalid YAML');
  });
});

describe.skipIf(process.platform === 'win32')('workspaces CLI: the host audit records of its stops (spec §13.10) and the privilege drop (D6) — cloud mode is Linux-only (spec §13)', () => {
  it('stop <login>: a pending record before the stop, then its outcome — workspace-stopped, reason admin', async () => {
    let atStop: Record<string, unknown>[] = [];
    const r = run(['stop', 'bob']);
    r.wsd.hooks.stop = async () => {
      atStop = await hostRecords(dataDir);
    };
    expect(await r.code).toBe(0);
    expect(atStop).toEqual([expect.objectContaining({ event: 'workspace-stopped', target: 'bob (2)', state: 'pending' })]);
    expect(await hostRecords(dataDir)).toEqual([expect.objectContaining({ schema: 1, event: 'workspace-stopped', target: 'bob (2)', state: 'done', result: 'ok', reason: 'admin' })]);
  });

  it('the gateway writes the records into the audit log (hostAudit drain): workspace-stopped with the stop\'s reason', async () => {
    expect(await run(['stop', 'bob']).code).toBe(0);
    expect(await run(['stop-all']).code).toBe(0);
    const audit = memoryAudit();
    const logs: string[] = [];
    expect(await drainHostAudit({ dataDir, audit, clock: manualClock(), log: (l) => logs.push(l) })).toBe(2);
    expect(logs).toEqual([]);
    expect(audit.entries.map((e) => [e.event, e.target, e.result, e.reason]).sort()).toEqual([
      ['workspace-stopped', 'bob (2)', 'ok', expect.stringMatching(/: admin$/)],
      ['workspace-stopped', 'every workspace (2 running)', 'ok', expect.stringMatching(/: shutdown$/)],
    ].sort());
  });

  it('stop --outdated: one record per stopped workspace (reason outdated), a failed stop recorded as failed', async () => {
    const r = run(['stop', '--outdated']);
    r.wsd.running.set(3, { user: 3, seq: 3, endpoint: { host: '10.213.0.34', port: 7070, key: 'k', startedAt: '2026-10-01T09:30:00.000Z', version: '0.6.0' } });
    r.wsd.hooks.stop = async (user) => {
      if (user === 3) throw new Error('wsd: no such workspace');
    };
    expect(await r.code).toBe(1);
    // (one manual clock: both records carry the same time, so they are compared by target)
    const rows = (await hostRecords(dataDir)).map((x) => [x.event, x.target, x.result, x.reason] as string[]);
    expect(rows.sort((a, b) => (a[1] < b[1] ? -1 : 1))).toEqual([
      ['workspace-stopped', 'bob (2)', 'ok', 'outdated'],
      ['workspace-stopped', 'user 3 (3)', 'failed', expect.stringMatching(/^outdated: .*no such workspace/)],
    ]);
  });

  it('stop-all: one record for every workspace, reason shutdown', async () => {
    const r = run(['stop-all']);
    expect(await r.code).toBe(0);
    expect(await hostRecords(dataDir)).toEqual([expect.objectContaining({ event: 'workspace-stopped', target: 'every workspace (2 running)', state: 'done', result: 'ok', reason: 'shutdown' })]);
  });

  it('a stop ends access: it goes ahead when its record cannot be written (the failure goes to stderr, the journal)', async () => {
    await fs.writeFile(path.join(dataDir, 'gateway'), 'not a folder');
    const r = run(['stop', 'bob']);
    expect(await r.code).toBe(0);
    expect(r.wsd.stops).toEqual([{ user: 2, reason: 'admin' }]);
    expect(r.err.join('\n')).toMatch(/audit record could not be written/);
    const all = run(['stop-all']);
    expect(await all.code).toBe(0);
    expect(all.wsd.stops.map((x) => x.reason)).toEqual(['shutdown', 'shutdown']);
  });

  it('as root: drops to the data folder’s owner before it reads profiles or writes a record; stop-all still stops when the drop fails', async () => {
    const seen: string[] = [];
    const priv = fakePrivileges(0, () => seen.push('dropped'));
    const r = run(['stop', 'bob'], {
      privileges: priv,
      extra: {
        users: async () => {
          seen.push(priv.dropped() ? 'users after the drop' : 'users as root');
          return memoryUserStore([profile(2, 'bob')]);
        },
      },
    });
    expect(await r.code).toBe(0);
    const st = await fs.stat(dataDir);
    expect(priv.calls).toEqual([`setgroups ${st.gid}`, `setgid ${st.gid}`, `setuid ${st.uid}`]);
    expect(seen).toEqual(['dropped', 'users after the drop']);
    // no data folder: nothing to drop to — the stops at host shutdown still happen, without a record
    const missing = path.join(dataDir, 'missing');
    const all = run(['stop-all'], { privileges: fakePrivileges(0), dataDir: missing });
    expect(await all.code).toBe(0);
    expect(all.wsd.stops.map((x) => x.reason)).toEqual(['shutdown', 'shutdown']);
    expect(all.err.join('\n')).toMatch(/does not exist/);
    // stop <login> needs the profiles: refused
    const one = run(['stop', 'bob'], { privileges: fakePrivileges(0), dataDir: missing });
    expect(await one.code).toBe(1);
    expect(one.wsd.stops).toEqual([]);
  });
});
