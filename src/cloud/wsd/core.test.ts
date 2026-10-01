import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { CloudConfig, EnsureWorkspaceRequest } from '../contracts';
import { startFakeDocker, type FakeDocker } from '../testing/fakeDocker';
import { createWsdCore, type WsdCore } from './core';
import { createDockerClient, neverUsedProblems, workspaceNetworkSpec } from './docker';
import { createFirewall } from './firewall';
import { fakeHost, fakeNetfilter } from './testHost';
import { createVolumeManager, MIB, type StoreConfig } from './volumes';

const LINUX = process.platform !== 'win32';
const d = LINUX ? describe : describe.skip;
const GIB = 1024 ** 3;

const LIMITS: EnsureWorkspaceRequest['limits'] = {
  quotaBytes: 64 * MIB,
  cpus: 4,
  memoryBytes: 6 * GIB,
  pids: 2048,
  maxProjects: 20,
  maxRunningProjects: 4,
  maxAttachmentBytes: 50 * 1000 * 1000,
  tmpBytes: 2 * GIB,
};
const REQ: EnsureWorkspaceRequest = { user: 1001, seq: 7, login: 'skmp', name: 'Stefanos', limits: LIMITS, version: '0.7.0' };

d('wsd core (cloud mode is Linux-only (spec §13))', () => {
  let fake: FakeDocker;
  let dir: string;
  let store: StoreConfig;
  let host: ReturnType<typeof fakeHost>;
  let nf: ReturnType<typeof fakeNetfilter>;
  let core: WsdCore;
  let logs: string[];
  let denied: { value: boolean };

  const make = (over: Partial<Parameters<typeof createWsdCore>[0]> = {}) => {
    const config: Pick<CloudConfig, 'docker' | 'store' | 'limits' | 'limitsMax' | 'version'> = {
      docker: { runtime: 'runc', subnetPool: '10.213.0.0/16', dns: ['1.1.1.1', '9.9.9.9'], slice: 'halugraph-ws.slice', uidBase: 2000000, codexSandbox: 'none', wsdSocket: '/unused' },
      store,
      limits: { quotaGb: 50, cpus: 4, memoryGb: 6, pids: 2048, tmpGb: 2, maxProjects: 20, maxRunningProjects: 4, maxAttachmentMb: 50 },
      limitsMax: { quotaGb: 200, cpus: 8, memoryGb: 12, pids: 8192, maxProjects: 100, maxRunningProjects: 8 },
      version: '0.7.0',
    };
    const volumes = createVolumeManager({ store, uidBase: 2000000, runner: host.runner, probe: host.probe, expectedOwner: process.getuid!(), clock: { now: () => 0 }, sleep: async () => undefined });
    const runner = nf.runner;
    const gated = { run: (f: string, a: readonly string[], o?: { timeoutMs?: number }) => (denied.value ? Promise.resolve({ code: 4, stdout: '', stderr: 'Permission denied' }) : runner.run(f, a, o)) };
    const firewall = createFirewall({ runner: gated, extraBlocked: [], hostAddresses: () => ['203.0.113.7'] });
    return createWsdCore({ config, clock: { now: () => 0 }, docker: createDockerClient(fake.socketPath), volumes, firewall, jobs: null, runDir: path.join(dir, 'run'), log: (l) => logs.push(l), chownKey: false, ...over });
  };

  beforeEach(async () => {
    fake = await startFakeDocker();
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg wsd ü-'));
    store = { images: path.join(dir, 'store', 'images'), mounts: path.join(dir, 'mnt'), preallocate: true, budgetGb: 600, overcommit: 2, hostMinFreeGb: 100 };
    host = fakeHost();
    nf = fakeNetfilter();
    logs = [];
    denied = { value: false };
    core = make();
  });
  afterEach(async () => {
    await fake.close();
    await fsp.rm(dir, { recursive: true, force: true });
  });

  it('ensure_workspace: firewall, volume, network, run folder, container → the supervisor address and key', async () => {
    const ep = await core.ensureWorkspace(REQ);
    expect(ep).toEqual({ host: '10.213.0.114', port: 7070, key: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/), startedAt: expect.any(String), version: '0.7.0' });
    // firewall in place first
    expect(nf.tables.iptables.get('INPUT')![0]).toBe('-A INPUT -i hlg+ -j HLG-IN');
    // the volume was created, checked and mounted
    expect(host.runner.lines().some((l) => l.startsWith('mkfs.ext4'))).toBe(true);
    expect(host.mounted.has(path.join(store.mounts, '7'))).toBe(true);
    // the run folder
    const run = path.join(dir, 'run', 'ws', '7');
    expect(await fsp.readFile(path.join(run, 'passwd'), 'utf8')).toContain('artist:x:2000007:2000007:skmp:/home/artist:/bin/bash');
    expect((await fsp.readFile(path.join(run, 'workspace.key'), 'utf8')).trim()).toBe(ep.key);
    expect((await fsp.stat(path.join(run, 'workspace.key'))).mode & 0o777).toBe(0o640);
    expect((await fsp.stat(path.join(run, 'passwd'))).mode & 0o777).toBe(0o644);
    expect((await fsp.stat(run)).mode & 0o777).toBe(0o755);
    // network and container as specified, nothing of the never-used list
    expect(fake.find('POST', /^\/networks\/create$/)[0].body).toEqual(workspaceNetworkSpec({ seq: 7, user: 1001, subnet: '10.213.0.112/28' }));
    const create = fake.find('POST', /^\/containers\/create$/)[0];
    expect(create.query.name).toBe('hlg-ws-7');
    expect(neverUsedProblems(create.body)).toEqual([]);
    const hc = (create.body as { HostConfig: { Mounts: { Source: string }[]; Memory: number } }).HostConfig;
    expect(hc.Mounts.map((m) => m.Source)).toEqual([path.join(store.mounts, '7'), run]);
    expect(hc.Memory).toBe(6 * GIB);
    // the key is never in what Docker sees or in the journal
    expect(JSON.stringify(fake.requests)).not.toContain(ep.key);
    expect(JSON.stringify(logs)).not.toContain(ep.key);
    // the binding is remembered (root 0600)
    const st = JSON.parse(await fsp.readFile(path.join(dir, 'store', 'wsd-state.json'), 'utf8'));
    expect(st.users['1001'].seq).toBe(7);
    expect((await fsp.stat(path.join(dir, 'store', 'wsd-state.json'))).mode & 0o777).toBe(0o600);
  });

  it('a running workspace of the same version is reused; another version is replaced with a new key', async () => {
    const a = await core.ensureWorkspace(REQ);
    const b = await core.ensureWorkspace(REQ);
    expect(b).toEqual(a);
    expect(fake.find('POST', /^\/containers\/create$/)).toHaveLength(1);
    const c = await core.ensureWorkspace({ ...REQ, version: '0.8.0' });
    expect(c.version).toBe('0.8.0');
    expect(c.key).not.toBe(a.key);
    expect(fake.find('POST', /^\/containers\/create$/)).toHaveLength(2);
    expect([...fake.containers.values()].map((x) => x.Name)).toEqual(['hlg-ws-7']);
  });

  it('a user keeps one number and a number belongs to one user', async () => {
    await core.ensureWorkspace(REQ);
    await expect(core.ensureWorkspace({ ...REQ, user: 1002 })).rejects.toMatchObject({ code: 'conflict' });
    await expect(core.ensureWorkspace({ ...REQ, seq: 8 })).rejects.toMatchObject({ code: 'conflict' });
    // also after a restart of wsd (the binding is on disk)
    const again = make();
    await expect(again.ensureWorkspace({ ...REQ, user: 1002 })).rejects.toMatchObject({ code: 'conflict' });
  });

  it('limits above limits_max are refused before anything is created', async () => {
    for (const limits of [
      { ...LIMITS, quotaBytes: 201 * GIB },
      { ...LIMITS, cpus: 9 },
      { ...LIMITS, memoryBytes: 13 * GIB },
      { ...LIMITS, pids: 9000 },
      { ...LIMITS, maxRunningProjects: 9 },
      { ...LIMITS, tmpBytes: 3 * GIB },
    ]) {
      await expect(core.ensureWorkspace({ ...REQ, limits })).rejects.toMatchObject({ code: 'bad-request' });
    }
    expect(fake.requests).toEqual([]);
    expect(host.runner.calls).toEqual([]);
  });

  it('a firewall that cannot be installed stops every workspace and refuses starts (cloud-firewall-missing)', async () => {
    await core.ensureWorkspace(REQ);
    denied.value = true;
    await expect(core.ensureWorkspace({ ...REQ, user: 1002, seq: 8, login: 'other' })).rejects.toMatchObject({ code: 'cloud-firewall-missing' });
    expect(core.refusing()).toBe(true);
    expect(fake.containers.size).toBe(0);
    expect(host.mounted.size).toBe(0);
    expect(fake.find('POST', /^\/containers\/create$/)).toHaveLength(1);
    denied.value = false;
    await core.ensureWorkspace({ ...REQ, user: 1002, seq: 8, login: 'other' });
    expect(core.refusing()).toBe(false);
  });

  it('the 60 s check: a rule gone missing stops every workspace and reinstalls the rules', async () => {
    await core.ensureWorkspace(REQ);
    expect(await core.firewallTick()).toEqual([]);
    nf.tables.iptables.get('HLG-FWD')!.splice(1, 1);
    expect(await core.firewallTick()).toEqual(['iptables -A HLG-FWD -o hlg+ -j DROP']);
    expect(fake.containers.size).toBe(0);
    expect(core.refusing()).toBe(true);
    expect((await core.firewallCheck()).ok).toBe(true);
    expect(logs.some((l) => l.includes('cloud-firewall-missing'))).toBe(true);
    const stop = core.startFirewallLoop(10);
    stop();
  });

  it('stop_workspace removes container and network, measures, unmounts and drops the key; usage stays known', async () => {
    await core.ensureWorkspace(REQ);
    const live = await core.usage(1001);
    expect(live).toEqual({ bytesUsed: 900 * 4096, bytesTotal: 1000 * 4096, inodesUsed: 40, inodesTotal: 50 });
    await core.stopWorkspace(1001, 'idle');
    expect(fake.containers.size).toBe(0);
    expect(fake.networks.size).toBe(0);
    expect(host.mounted.size).toBe(0);
    expect(host.loops.size).toBe(0);
    expect(fs.existsSync(path.join(dir, 'run', 'ws', '7', 'workspace.key'))).toBe(false);
    expect(await core.usage(1001)).toEqual(live);
    expect(fake.find('POST', /\/stop$/).at(-1)!.query).toEqual({ t: '10' });
    // idempotent, and unknown users are fine
    await core.stopWorkspace(1001, 'idle');
    await core.stopWorkspace(4242, 'idle');
    expect(await core.usage(4242)).toBeNull();
  });

  it('status lists the running workspaces it started, with memory and CPU', async () => {
    const a = await core.ensureWorkspace(REQ);
    const b = await core.ensureWorkspace({ ...REQ, user: 1002, seq: 8, login: 'other' });
    // a container that looks like a workspace but that wsd never bound is ignored
    const docker = createDockerClient(fake.socketPath);
    await docker.createNetwork(workspaceNetworkSpec({ seq: 9, user: 9999, subnet: '10.213.0.144/28' }));
    const foreign = await docker.createContainer('hlg-ws-9', { ...(fake.find('POST', /^\/containers\/create$/)[0].body as object), Labels: { 'org.halugraph.workspace': '9999', 'org.halugraph.seq': '9', 'org.halugraph.version': '0.7.0' }, HostConfig: { NetworkMode: 'hlg-net-9' } } as never);
    await docker.startContainer(foreign);
    await fsp.mkdir(path.join(dir, 'run', 'ws', '9'), { recursive: true });
    await fsp.writeFile(path.join(dir, 'run', 'ws', '9', 'workspace.key'), 'k'.repeat(43));
    expect(await core.status()).toEqual([
      { user: 1001, seq: 7, endpoint: a, memoryBytes: 200 * MIB, cpuPercent: 40 },
      { user: 1002, seq: 8, endpoint: b, memoryBytes: 200 * MIB, cpuPercent: 40 },
    ]);
    await docker.removeContainer(foreign);
    await core.stopAll('shutdown');
    expect(await core.status()).toEqual([]);
    expect(host.mounted.size).toBe(0);
  });

  it('a volume that fails its check is never mounted, and nothing is left behind', async () => {
    host = fakeHost({ fsck: 8 });
    core = make();
    await expect(core.ensureWorkspace(REQ)).rejects.toMatchObject({ code: 'cloud-volume-check-failed' });
    expect(fake.find('POST', /^\/containers\/create$/)).toEqual([]);
    expect(fake.networks.size).toBe(0);
    expect(host.mounted.size).toBe(0);
  });

  it('a Docker failure while creating the container cleans up the network and the mount', async () => {
    fake.failNext('POST', /^\/containers\/create$/, 500, { message: 'no space left on device' });
    await expect(core.ensureWorkspace(REQ)).rejects.toMatchObject({ code: 'failed', message: expect.stringMatching(/no space left/) });
    expect(fake.networks.size).toBe(0);
    expect(host.mounted.size).toBe(0);
    expect(host.loops.size).toBe(0);
    // and the next attempt works
    expect((await core.ensureWorkspace(REQ)).port).toBe(7070);
  });

  it('an address Docker reports outside the workspace network is never handed out', async () => {
    await core.ensureWorkspace(REQ);
    [...fake.containers.values()][0].ip = '10.213.0.130'; // another workspace's block
    await expect(core.ensureWorkspace(REQ)).rejects.toMatchObject({ code: 'failed', message: expect.stringMatching(/no usable address/) });
    expect(await core.status()).toEqual([]);
  });

  it('a store over budget → cloud-store-full', async () => {
    store.budgetGb = 0;
    core = make();
    await expect(core.ensureWorkspace(REQ)).rejects.toMatchObject({ code: 'cloud-store-full' });
  });

  it('grow (online), retire, and jobs without an App key', async () => {
    await core.ensureWorkspace(REQ);
    host.runner.calls.length = 0;
    await core.grow(1001, 1);
    expect(host.runner.lines()).toContain(`fallocate -l 1G ${path.join(store.images, '7.img')}`);
    expect(host.runner.lines()).toContain('resize2fs /dev/loop3');
    await expect(core.grow(1001, 201)).rejects.toMatchObject({ code: 'bad-request' });
    await expect(core.grow(4242, 1)).rejects.toMatchObject({ code: 'not-found' });
    const retired = await core.retire(1001);
    expect(path.basename(retired)).toMatch(/^7-\d{8}T\d{6}Z\.img$/);
    expect(fake.containers.size).toBe(0);
    await expect(core.job({ user: 1001, seq: 7, kind: 'pull', installationId: 1, repoId: 2, fullName: 'a/b', branch: 'main', userToken: 'ghu_x' }, null)).rejects.toMatchObject({ code: 'not-configured' });
  });

  it('parallel starts of different users run side by side, the same user one at a time', async () => {
    const [a, b, c] = await Promise.all([core.ensureWorkspace(REQ), core.ensureWorkspace({ ...REQ, user: 1002, seq: 8, login: 'other' }), core.ensureWorkspace(REQ)]);
    expect(a).toEqual(c);
    expect(b.host).not.toBe(a.host);
    expect(fake.find('POST', /^\/containers\/create$/)).toHaveLength(2);
  });
});
