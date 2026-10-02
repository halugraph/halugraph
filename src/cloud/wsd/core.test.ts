import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { CloudConfig, EnsureWorkspaceRequest } from '../contracts';
import { startFakeDocker, type FakeDocker } from '../testing/fakeDocker';
import { createWsdCore, type WsdCore } from './core';
import { createDockerClient, jobContainerSpec, jobsNetworkSpec, neverUsedProblems, workspaceNetworkSpec } from './docker';
import { createFirewall } from './firewall';
import { fakeHost, fakeNetfilter } from './testHost';
import type { ShapingTarget } from './shaping';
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
/** An endpoint without the volume events of ensure_workspace. */
const bare = <T extends { volume?: unknown }>(e: T): Omit<T, 'volume'> => {
  const { volume: _v, ...rest } = e;
  void _v;
  return rest;
};

d('wsd core (cloud mode is Linux-only (spec §13))', () => {
  let fake: FakeDocker;
  let dir: string;
  let store: StoreConfig;
  let host: ReturnType<typeof fakeHost>;
  let nf: ReturnType<typeof fakeNetfilter>;
  let core: WsdCore;
  let logs: string[];
  let denied: { value: boolean };

  const baseConfig = (): Pick<CloudConfig, 'docker' | 'store' | 'limits' | 'limitsMax' | 'version'> => ({
    docker: { runtime: 'runc', subnetPool: '10.213.0.0/16', dns: ['1.1.1.1', '9.9.9.9'], slice: 'halugraph-ws.slice', uidBase: 2000000, codexSandbox: 'none', wsdSocket: '/unused' },
    store,
    limits: { quotaGb: 50, cpus: 4, memoryGb: 6, pids: 2048, tmpGb: 2, maxProjects: 20, maxRunningProjects: 4, maxAttachmentMb: 50 },
    limitsMax: { quotaGb: 200, cpus: 8, memoryGb: 12, pids: 8192, maxProjects: 100, maxRunningProjects: 8 },
    version: '0.7.0',
  });
  const make = (over: Partial<Parameters<typeof createWsdCore>[0]> = {}, configOver: Partial<Pick<CloudConfig, 'auth' | 'publicUrl'>> = {}) => {
    const config: Pick<CloudConfig, 'docker' | 'store' | 'limits' | 'limitsMax' | 'version'> & Partial<Pick<CloudConfig, 'auth' | 'publicUrl'>> = {
      ...baseConfig(),
      ...configOver,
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
    expect(ep).toEqual({ host: '10.213.0.114', port: 7070, key: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/), startedAt: expect.any(String), version: '0.7.0', volume: { created: true } });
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

  it('auth: password: the supervisor gets --public-host <host of public_url> (a password user\'s user.email host, spec §13.4); auth: github none', async () => {
    const cmdOf = () => (fake.find('POST', /^\/containers\/create$/).at(-1)!.body as { Cmd: string[] }).Cmd;
    await core.ensureWorkspace(REQ);
    expect(cmdOf()).not.toContain('--public-host');
    await core.stopWorkspace(REQ.user, 'test');
    // the gateway's config (auth, public_url) reaches wsd's core
    core = make({}, { auth: 'github', publicUrl: 'https://halugraph.com' });
    await core.ensureWorkspace(REQ);
    expect(cmdOf()).not.toContain('--public-host');
    await core.stopWorkspace(REQ.user, 'test');
    core = make({}, { auth: 'password', publicUrl: 'https://Demo.Halugraph.com:8443' });
    const PW = { ...REQ, user: 2 ** 50 + 1, seq: 8, login: 'alice', name: undefined };
    await core.ensureWorkspace(PW);
    expect(cmdOf().slice(-4)).toEqual(['--login', 'alice', '--public-host', 'demo.halugraph.com']);
  });

  it('a running workspace of the same version is reused; another version is replaced with a new key', async () => {
    const a = await core.ensureWorkspace(REQ);
    const b = await core.ensureWorkspace(REQ);
    expect(bare(b)).toEqual(bare(a));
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

  it('the 60 s check: drift (a jump pushed down, a deleted rule) is repaired without stopping any workspace', async () => {
    await core.ensureWorkspace(REQ);
    await core.ensureWorkspace({ ...REQ, user: 1002, seq: 8, login: 'other' });
    expect(await core.firewallTick()).toEqual([]);
    nf.tables.iptables.get('HLG-FWD')!.splice(1, 1);
    nf.tables.iptables.get('INPUT')!.unshift('-A INPUT -j f2b-sshd'); // fail2ban / ufw insert at INPUT 1
    expect(await core.firewallTick()).toEqual(['iptables -A HLG-FWD -o hlg+ -j DROP', 'iptables -I INPUT 1 -i hlg+ -j HLG-IN (not the first rule of INPUT)']);
    expect(fake.containers.size).toBe(2);
    expect(host.mounted.size).toBe(2);
    expect(core.refusing()).toBe(false);
    expect((await core.firewallCheck()).ok).toBe(true);
    expect(logs.some((l) => l.includes('workspace-stopped'))).toBe(false);
    expect(logs.some((l) => /firewall drift repaired/.test(l))).toBe(true);
    const stop = core.startFirewallLoop(10);
    stop();
  });

  it("the 60 s check: Docker re-inserting its ip6tables FORWARD jump right after the drop's repair stops no workspace", async () => {
    nf = fakeNetfilter({ ip6DockerUser: true });
    core = make();
    await core.ensureWorkspace(REQ);
    await core.ensureWorkspace({ ...REQ, user: 1002, seq: 8, login: 'other' });
    const fwd = nf.tables.ip6tables.get('FORWARD')!;
    fwd.splice(fwd.indexOf('-A FORWARD -i hlg+ -j DROP'), 1); // drift: the drop went
    // a workspace start on another user's lock creates a network: Docker re-inserts its jump at FORWARD 1, right
    // after our insert and before our listing
    const run = nf.runner.run.bind(nf.runner);
    nf.runner.run = async (f, a, o) => {
      const r = await run(f, a, o);
      if (f === 'ip6tables' && a.slice(2).join(' ') === '-I FORWARD 1 -i hlg+ -j DROP') {
        fwd.splice(fwd.indexOf('-A FORWARD -j DOCKER-USER'), 1);
        fwd.unshift('-A FORWARD -j DOCKER-USER');
      }
      return r;
    };
    expect(await core.firewallTick()).toEqual(['ip6tables -I FORWARD 1 -i hlg+ -j DROP']);
    expect(fwd).toEqual(['-A FORWARD -j DOCKER-USER', '-A FORWARD -i hlg+ -j DROP']);
    expect(core.refusing()).toBe(false);
    expect(fake.containers.size).toBe(2);
    expect(host.mounted.size).toBe(2);
    expect(logs.some((l) => l.includes('workspace-stopped') || l.includes('cloud-firewall-missing'))).toBe(false);
    expect((await core.firewallCheck()).ok).toBe(true);
  });

  it('the 60 s check: a rule that cannot be reinstalled stops every workspace and refuses starts', async () => {
    await core.ensureWorkspace(REQ);
    nf.tables.iptables.get('HLG-FWD')!.splice(1, 1);
    denied.value = true; // iptables refuses everything from now on
    expect((await core.firewallTick()).length).toBeGreaterThan(0);
    expect(fake.containers.size).toBe(0);
    expect(host.mounted.size).toBe(0);
    expect(core.refusing()).toBe(true);
    expect(logs.some((l) => l.includes('cloud-firewall-missing'))).toBe(true);
    await expect(core.ensureWorkspace(REQ)).rejects.toMatchObject({ code: 'cloud-firewall-missing' });
    // the next round that can install it lifts the refusal
    denied.value = false;
    expect(await core.firewallTick()).toEqual(['iptables -A HLG-FWD -o hlg+ -j DROP']);
    expect(core.refusing()).toBe(false);
    expect((await core.firewallCheck()).ok).toBe(true);
    await core.ensureWorkspace(REQ);
  });

  it('install() that throws (getifaddrs: ENOMEM) is "could not reinstall": every workspace stops and starts are refused (fail closed)', async () => {
    const real = createFirewall({ runner: nf.runner, extraBlocked: [], hostAddresses: () => ['203.0.113.7'] });
    const throwing = { value: false };
    const firewall = {
      plan: () => real.plan(),
      check: () => real.check(),
      install: async () => {
        if (throwing.value) throw new Error('getifaddrs: ENOMEM');
        return real.install();
      },
    };
    core = make({ firewall });
    await core.ensureWorkspace(REQ);
    nf.tables.iptables.get('HLG-FWD')!.splice(2, 1); // the blocked ranges: drift to repair
    throwing.value = true;
    // the 60 s round: never a rejection that only the loop's catch would log
    expect(await core.firewallTick()).toEqual(['iptables -A HLG-FWD -d 0.0.0.0/8,10.0.0.0/8,100.64.0.0/10,127.0.0.0/8,169.254.0.0/16,172.16.0.0/12,192.168.0.0/16,224.0.0.0/3 -j DROP']);
    expect(fake.containers.size).toBe(0);
    expect(host.mounted.size).toBe(0);
    expect(core.refusing()).toBe(true);
    expect(logs.some((l) => /cloud-firewall-missing: .*ENOMEM/.test(l))).toBe(true);
    // a start re-installs first: a throw there is a refusal as well, never a start
    await expect(core.ensureWorkspace(REQ)).rejects.toMatchObject({ code: 'cloud-firewall-missing', message: expect.stringMatching(/ENOMEM|incomplete/) });
    expect(fake.containers.size).toBe(0);
    throwing.value = false;
    expect((await core.ensureWorkspace(REQ)).port).toBe(7070);
    expect(core.refusing()).toBe(false);
  });

  it('a new wsd whose first check and install throw (no snapshot to fall back on) stops the workspaces an earlier wsd left', async () => {
    await core.ensureWorkspace(REQ);
    core = make({ firewall: createFirewall({ runner: nf.runner, extraBlocked: [], hostAddresses: () => { throw new Error('getifaddrs: ENOMEM'); } }) });
    expect((await core.firewallTick()).join('\n')).toMatch(/ENOMEM/);
    expect(fake.containers.size).toBe(0);
    expect(host.mounted.size).toBe(0);
    expect(core.refusing()).toBe(true);
  });

  it('bridge addresses that come up with every workspace (libuv lists RUNNING bridges) never make the check stop workspaces', async () => {
    // like os.networkInterfaces(): the host's public address + the gateway of every bridge with a running container
    const addrs = () => {
      const out = ['203.0.113.7'];
      for (const c of fake.containers.values()) if (c.ip) out.push(c.ip.replace(/\.\d+$/, (m) => `.${Number(m.slice(1)) - 1}`));
      return out;
    };
    core = make({ firewall: createFirewall({ runner: nf.runner, extraBlocked: [], hostAddresses: addrs }) });
    await core.ensureWorkspace(REQ);
    await core.ensureWorkspace({ ...REQ, user: 1002, seq: 8, login: 'other' });
    expect(addrs().length).toBe(3);
    expect(await core.firewallTick()).toEqual([]);
    expect(fake.containers.size).toBe(2);
    await core.stopWorkspace(1002, 'idle');
    expect(await core.firewallTick()).toEqual([]);
    expect(fake.containers.size).toBe(1);
    expect(logs.filter((l) => l.includes('workspace-stopped')).map((l) => JSON.parse(l).reason)).toEqual(['idle']);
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
      { user: 1001, seq: 7, endpoint: bare(a), memoryBytes: 200 * MIB, cpuPercent: 40 },
      { user: 1002, seq: 8, endpoint: bare(b), memoryBytes: 200 * MIB, cpuPercent: 40 },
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
    expect(bare(a)).toEqual(bare(c));
    expect(b.host).not.toBe(a.host);
    expect(fake.find('POST', /^\/containers\/create$/)).toHaveLength(2);
  });
  // ---------------------------------------------------------------------------- host-only volume verbs (D1)
  /** A host whose `e2fsck -f …` / `resize2fs <image>` waits until released. */
  const gatedHost = (match: (file: string, args: readonly string[]) => boolean, extra: Parameters<typeof fakeHost>[0] = {}) => {
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    let reached!: () => void;
    const reachedP = new Promise<void>((r) => (reached = r));
    const h = fakeHost({ ...extra, gate: (f, a) => (match(f, a) ? (reached(), released) : undefined) });
    return { h, release, reached: reachedP };
  };

  it('volume_check under the user lock: while it runs, ensure_workspace answers maintenance (not busy) and touches nothing', async () => {
    const g = gatedHost((f, a) => f === 'e2fsck' && a[0] === '-f');
    host = g.h;
    core = make();
    await core.ensureWorkspace(REQ);
    // a running workspace is never checked
    await expect(core.volumeCheck(1001, true)).rejects.toMatchObject({ code: 'busy', message: expect.stringMatching(/stop/) });
    await core.stopWorkspace(1001, 'admin');
    const checking = core.volumeCheck(1001, true);
    await g.reached;
    expect(host.runner.lines().at(-1)).toBe(`e2fsck -f -y ${path.join(store.images, '7.img')}`);
    host.runner.calls.length = 0;
    const creates = fake.find('POST', /^\/containers\/create$/).length;
    await expect(core.ensureWorkspace(REQ)).rejects.toMatchObject({ code: 'maintenance', message: expect.stringMatching(/maintenance/) });
    // a second maintenance verb for the same user is refused too, and stop_workspace answers at once
    await expect(core.volumeShrink(1001, 1)).rejects.toMatchObject({ code: 'maintenance' });
    await core.stopWorkspace(1001, 'idle');
    expect(host.runner.lines().filter((l) => /^(e2fsck -p|losetup --find|mount )/.test(l))).toEqual([]);
    expect(fake.find('POST', /^\/containers\/create$/).length).toBe(creates);
    // another user is not held up
    await core.ensureWorkspace({ ...REQ, user: 1002, seq: 8, login: 'other' });
    g.release();
    expect(await checking).toMatchObject({ seq: 7, outcome: 'clean' });
    // afterwards the workspace starts again
    expect((await core.ensureWorkspace(REQ)).port).toBe(7070);
    await expect(core.volumeCheck(4242, false)).rejects.toMatchObject({ code: 'not-found' });
  });

  it('volume_shrink under the user lock: wsd never fscks or mounts the image while it is resized and truncated', async () => {
    const dump = `Inode count: 262144\nBlock count: 524288\nFree blocks: 500000\nFree inodes: 262000\nBlock size: 4096\n`;
    const g = gatedHost((f, a) => f === 'resize2fs' && a.length === 2 && a[0].endsWith('.img'), { dumpe2fs: dump });
    host = g.h;
    core = make();
    const big = { ...REQ, limits: { ...LIMITS, quotaBytes: 2 * GIB } };
    await core.ensureWorkspace(big);
    await core.stopWorkspace(1001, 'admin');
    const shrinking = core.volumeShrink(1001, 1);
    await g.reached;
    const image = path.join(store.images, '7.img');
    expect(host.runner.lines().slice(-3)).toEqual([`e2fsck -f -p ${image}`, `dumpe2fs -h ${image}`, `resize2fs ${image} 1G`]);
    host.runner.calls.length = 0;
    await expect(core.ensureWorkspace(big)).rejects.toMatchObject({ code: 'maintenance', message: expect.stringMatching(/maintenance/) });
    expect(host.runner.lines().filter((l) => /^(e2fsck|losetup|mount|fallocate)/.test(l))).toEqual([]);
    g.release();
    await shrinking;
    expect(host.runner.lines()).toEqual([`truncate -s 1G ${image}`]);
    expect((await fsp.stat(image)).size).toBe(GIB);
    // a shrink that would not leave 10 % to spare is refused with the reason
    await expect(core.volumeShrink(1001, 2)).rejects.toMatchObject({ message: expect.stringMatching(/smaller/) });
  });

  it('grow and retire are maintenance too: ensure_workspace waits for nothing and answers maintenance meanwhile', async () => {
    const g = gatedHost((f) => f === 'fallocate');
    await core.ensureWorkspace(REQ);
    await core.stopWorkspace(1001, 'admin');
    host = g.h;
    core = make();
    const growing = core.grow(1001, 1);
    await g.reached;
    await expect(core.ensureWorkspace(REQ)).rejects.toMatchObject({ code: 'maintenance', message: expect.stringMatching(/maintenance/) });
    g.release();
    await growing;
  });

  it('ping lists the maintenance under way (what release.sh asks before it restarts wsd)', async () => {
    const g = gatedHost((f, a) => f === 'e2fsck' && a[0] === '-f');
    host = g.h;
    core = make({ clock: { now: () => Date.UTC(2026, 9, 1, 12, 0, 0) } });
    await core.ensureWorkspace(REQ);
    expect(await core.ping()).toEqual({ version: '0.7.0', maintenance: [] });
    const checking = core.volumeCheck(1001, true, true);
    await g.reached;
    expect(await core.ping()).toEqual({ version: '0.7.0', maintenance: [{ seq: 7, verb: 'volume_check', since: '2026-10-01T12:00:00.000Z', running: true }] });
    g.release();
    await checking;
    expect((await core.ping()).maintenance).toEqual([]);
  });

  it('shutdown (SIGTERM) waits for a running shrink, refuses new maintenance meanwhile and logs what it waits for', async () => {
    const dump = `Inode count: 262144\nBlock count: 524288\nFree blocks: 500000\nFree inodes: 262000\nBlock size: 4096\n`;
    const g = gatedHost((f, a) => f === 'resize2fs' && a.length === 2 && a[0].endsWith('.img'), { dumpe2fs: dump });
    host = g.h;
    core = make();
    const big = { ...REQ, limits: { ...LIMITS, quotaBytes: 2 * GIB } };
    await core.ensureWorkspace(big);
    await core.ensureWorkspace({ ...REQ, user: 1002, seq: 8, login: 'other' });
    const shrinking = core.volumeShrink(1001, 1, true);
    await g.reached;
    let down = false;
    const stopping = core.shutdown().then(() => (down = true));
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    expect(down).toBe(false);
    expect(logs.some((l) => /waiting for .*volume_shrink of workspace 7/.test(l))).toBe(true);
    // nothing new starts behind it: another maintenance is refused, the user under maintenance still hears so
    await expect(core.volumeCheck(1002, false, true)).rejects.toMatchObject({ code: 'busy', message: expect.stringMatching(/stopping/) });
    await expect(core.ensureWorkspace(big)).rejects.toMatchObject({ code: 'maintenance' });
    expect((await core.ping()).maintenance).toEqual([expect.objectContaining({ seq: 7, verb: 'volume_shrink', running: true })]);
    expect(down).toBe(false);
    g.release();
    await shrinking;
    await stopping;
    // the shrink ran to its end (resize2fs was never cut short), then wsd may go
    expect(host.runner.lines().at(-1)).toBe(`truncate -s 1G ${path.join(store.images, '7.img')}`);
    expect((await core.ping()).maintenance).toEqual([]);
  });

  it('a maintenance still queued behind the lock at shutdown is called off before it touches the image', async () => {
    // a start of user 1001 holds the lock in its e2fsck -p
    const g = gatedHost((f, a) => f === 'e2fsck' && a[0] === '-p');
    host = g.h;
    core = make();
    const starting = core.ensureWorkspace(REQ);
    await g.reached;
    const checking = core.volumeCheck(1001, true, true);
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    expect((await core.ping()).maintenance).toEqual([expect.objectContaining({ seq: 7, verb: 'volume_check', running: false })]);
    // nothing runs yet: shutdown has nothing to wait for
    await core.shutdown();
    g.release();
    await starting;
    await expect(checking).rejects.toMatchObject({ code: 'busy', message: expect.stringMatching(/stopping/) });
    expect(host.runner.lines().filter((l) => l.startsWith('e2fsck -f'))).toEqual([]);
  });

  it("the operator's bound (hours) reaches the volume manager; without it the manager's long default applies", async () => {
    const seen: unknown[] = [];
    const real = createVolumeManager({ store, uidBase: 2000000, runner: host.runner, probe: host.probe, expectedOwner: process.getuid!(), clock: { now: () => 0 }, sleep: async () => undefined });
    const volumes = {
      ...real,
      checkOffline: (seq: number, repair: boolean, mo?: unknown) => (seen.push(['check', repair, mo]), real.checkOffline(seq, repair)),
      shrink: async (seq: number, bytes: number, mo?: unknown) => void seen.push(['shrink', bytes, mo]),
    };
    core = make({ volumes });
    await core.ensureWorkspace(REQ);
    await core.volumeCheck(1001, true, true, 48);
    await core.volumeCheck(1001, false);
    await core.volumeShrink(1001, 1, false, 6);
    expect(seen).toEqual([
      ['check', true, { timeoutMs: 48 * 3600_000 }],
      ['check', false, {}],
      ['shrink', GIB, { timeoutMs: 6 * 3600_000 }],
    ]);
  });

  // ---------------------------------------------------------------------------- volume events (finding #10)
  it('ensure_workspace reports what happened to the volume: created at the first start, grown to a higher quota', async () => {
    const first = await core.ensureWorkspace(REQ);
    expect(first.volume).toEqual({ created: true });
    expect((await core.ensureWorkspace(REQ)).volume).toEqual({}); // reused: nothing happened
    await core.stopWorkspace(1001, 'idle');
    const grown = await core.ensureWorkspace({ ...REQ, limits: { ...LIMITS, quotaBytes: 2 * GIB } });
    expect(grown.volume).toEqual({ grownToGb: 2 });
    await core.stopWorkspace(1001, 'idle');
    expect((await core.ensureWorkspace({ ...REQ, limits: { ...LIMITS, quotaBytes: 2 * GIB } })).volume).toEqual({});
  });

  // ---------------------------------------------------------------------------- jobs and the firewall (#52)
  it('a job is refused while the firewall is incomplete (it would run on the same bridges)', async () => {
    const runs: unknown[] = [];
    const jobs = { run: async (r: unknown) => (runs.push(r), { outcome: { ok: true } }), active: () => 0, stopAll: async () => undefined };
    core = make({ jobs });
    const job = { user: 1001, seq: 7, kind: 'pull' as const, installationId: 1, repoId: 2, fullName: 'a/b', branch: 'main', userToken: 'ghu_x' };
    expect((await core.job(job, null)).outcome.ok).toBe(true);
    denied.value = true;
    await expect(core.job(job, null)).rejects.toMatchObject({ code: 'cloud-firewall-missing' });
    expect(runs).toHaveLength(1);
    expect(core.refusing()).toBe(true);
  });

  // ---------------------------------------------------------------------------- wsd-state.json fails closed (#53)
  it('a lost wsd-state.json: bindings come back from the containers; an image without a known owner is never handed out', async () => {
    await core.ensureWorkspace(REQ);
    await core.ensureWorkspace({ ...REQ, user: 1002, seq: 8, login: 'other' });
    await core.stopWorkspace(1002, 'idle'); // image 8 stays, no container
    await fsp.rm(path.join(dir, 'store', 'wsd-state.json'));
    core = make();
    expect((await core.status()).map((r) => [r.user, r.seq])).toEqual([[1001, 7]]);
    // nobody gets number 8 (its image's owner is unknown now), not even with another number for a known user
    await expect(core.ensureWorkspace({ ...REQ, user: 1003, seq: 8, login: 'third' })).rejects.toMatchObject({ code: 'conflict', message: expect.stringMatching(/no owner on record|wsd-state/) });
    await expect(core.ensureWorkspace({ ...REQ, user: 1001, seq: 9 })).rejects.toMatchObject({ code: 'conflict' });
    expect(logs.some((l) => /wsd-state\.json is missing/.test(l))).toBe(true);
    // the rebuilt binding was saved
    expect(JSON.parse(await fsp.readFile(path.join(dir, 'store', 'wsd-state.json'), 'utf8')).users['1001'].seq).toBe(7);
    await core.stopWorkspace(1001, 'revoked');
    expect(fake.containers.size).toBe(0);
  });

  it('a damaged wsd-state.json: no start and no job, but stop_workspace and status still find workspaces by their labels', async () => {
    await core.ensureWorkspace(REQ);
    await fsp.writeFile(path.join(dir, 'store', 'wsd-state.json'), '{"schema":1,"users":');
    core = make();
    await expect(core.ensureWorkspace(REQ)).rejects.toMatchObject({ code: 'failed', message: expect.stringMatching(/wsd-state\.json/) });
    expect((await core.status()).map((r) => [r.user, r.seq])).toEqual([[1001, 7]]);
    await core.stopWorkspace(1001, 'revoked');
    expect(fake.containers.size).toBe(0);
    expect(host.mounted.size).toBe(0);
    expect(logs.some((l) => l.includes('"reason":"revoked"'))).toBe(true);
    // the damaged file is left for the operator
    expect(await fsp.readFile(path.join(dir, 'store', 'wsd-state.json'), 'utf8')).toBe('{"schema":1,"users":');
  });

  it('stop_workspace for a user without a binding stops a container labelled with that user (never a test one)', async () => {
    await core.ensureWorkspace(REQ);
    const st = path.join(dir, 'store', 'wsd-state.json');
    await fsp.writeFile(st, JSON.stringify({ schema: 1, users: {} }));
    core = make();
    await core.stopWorkspace(1001, 'revoked');
    expect(fake.containers.size).toBe(0);
  });

  // ---------------------------------------------------------------------------- leftover jobs after a restart (#57)
  it('sweepJobs: job containers left by an earlier wsd are killed and removed (test ones are not)', async () => {
    const docker = createDockerClient(fake.socketPath);
    const spec = jobContainerSpec({ seq: 7, user: 1001, version: '0.7.0', runtime: 'runc', slice: 'halugraph-ws.slice', dns: ['1.1.1.1'] });
    await docker.createNetwork(jobsNetworkSpec('10.213.0.0/28'));
    const left = await docker.createContainer('hlg-job-7-aaaa', spec);
    await docker.startContainer(left);
    const testOne = await docker.createContainer('hlg-job-900001-bbbb', jobContainerSpec({ seq: 900001, user: 5, version: '0.7.0', runtime: 'runc', slice: 'halugraph-ws.slice', dns: ['1.1.1.1'], extraLabels: { 'org.halugraph.test': 'run-1' } }));
    expect(await core.sweepJobs()).toBe(1);
    expect([...fake.containers.values()].map((c) => c.Name)).toEqual(['hlg-job-900001-bbbb']);
    expect(fake.find('POST', new RegExp(`/containers/${left}/kill`))).toHaveLength(1);
    expect(logs.some((l) => l.includes('"event":"job-interrupted"') && l.includes('"user":1001'))).toBe(true);
    await docker.removeContainer(testOne);
  });

  // ---------------------------------------------------------------------------- bandwidth caps (spec §13.4 Resources)
  describe('network caps: tc on the workspace bridge', () => {
    const CAPS = { ...LIMITS, netDownMbit: 100, netUpMbit: 50 };
    /** A recording shaper; `installProblems` / `checkProblems` answer per call. */
    const shaperFake = () => {
      const calls: unknown[][] = [];
      const s = {
        calls,
        installProblems: [] as string[],
        /** Answers of the next installs, one each (then `installProblems`). */
        installAnswers: [] as string[][],
        checkProblems: [] as string[],
        install: async (t: ShapingTarget) => (calls.push(['install', t, fake.requests.length]), [...(s.installAnswers.shift() ?? s.installProblems)]),
        check: async (t: ShapingTarget) => (calls.push(['check', t]), [...s.checkProblems]),
        remove: async (seq: number) => void calls.push(['remove', seq]),
      };
      return s;
    };
    const TARGET: ShapingTarget = { seq: 7, bridge: 'hlg7', ifb: 'hlgup7', hostAddress: '10.213.0.113', downMbit: 100, upMbit: 50 };

    it('a start labels the network with the caps and installs them on hlg<n> after the network, before the container', async () => {
      const sh = shaperFake();
      core = make({ shaper: sh });
      await core.ensureWorkspace({ ...REQ, limits: CAPS });
      const created = fake.find('POST', /^\/networks\/create$/)[0];
      expect(created.body).toEqual(workspaceNetworkSpec({ seq: 7, user: 1001, subnet: '10.213.0.112/28', netDownMbit: 100, netUpMbit: 50 }));
      const installs = sh.calls.filter((c) => c[0] === 'install');
      expect(installs.map((c) => c[1])).toEqual([TARGET]);
      const at = installs[0][2] as number;
      const netIndex = fake.requests.findIndex((r) => r.method === 'POST' && r.path === '/networks/create');
      const ctrIndex = fake.requests.findIndex((r) => r.method === 'POST' && r.path === '/containers/create');
      expect(netIndex).toBeLessThan(at);
      expect(ctrIndex).toBeGreaterThanOrEqual(at);
      // the stop removes the IFB (the bridge's qdiscs go with the bridge)
      await core.stopWorkspace(REQ.user, 'test');
      expect(sh.calls.at(-1)).toEqual(['remove', 7]);
    });

    it('caps above limits_max are refused; a start without caps installs nothing (and clears a leftover IFB)', async () => {
      const sh = shaperFake();
      core = make({ shaper: sh, config: { ...baseConfig(), limitsMax: { ...baseConfig().limitsMax, netDownMbit: 1000, netUpMbit: 500 } } });
      await expect(core.ensureWorkspace({ ...REQ, limits: { ...CAPS, netUpMbit: 501 } })).rejects.toMatchObject({ code: 'bad-request', message: expect.stringMatching(/network up/) });
      await expect(core.ensureWorkspace({ ...REQ, limits: { ...CAPS, netDownMbit: 1001 } })).rejects.toMatchObject({ code: 'bad-request', message: expect.stringMatching(/network down/) });
      await core.ensureWorkspace(REQ);
      expect(sh.calls.filter((c) => c[0] === 'install')).toEqual([]);
      expect(sh.calls).toContainEqual(['remove', 7]);
      expect(fake.find('POST', /^\/networks\/create$/)[0].body).toEqual(workspaceNetworkSpec({ seq: 7, user: 1001, subnet: '10.213.0.112/28' }));
    });

    it('when cloud.yaml sets the caps, a start without them is refused (an older or misbehaving gateway never starts a workspace uncapped)', async () => {
      const sh = shaperFake();
      const config = { ...baseConfig(), limits: { ...baseConfig().limits, netDownMbit: 100, netUpMbit: 50 }, limitsMax: { ...baseConfig().limitsMax, netDownMbit: 1000, netUpMbit: 500 } };
      core = make({ shaper: sh, config });
      await expect(core.ensureWorkspace(REQ)).rejects.toMatchObject({ code: 'bad-request', message: expect.stringMatching(/without the network limits cloud\.yaml sets: down, up/) });
      await expect(core.ensureWorkspace({ ...REQ, limits: { ...LIMITS, netDownMbit: 100 } })).rejects.toMatchObject({ code: 'bad-request', message: expect.stringMatching(/sets: up\b/) });
      expect(fake.find('POST', /^\/networks\/create$/)).toHaveLength(0);
      // an ACL override is a number too: other caps (within limits_max) are fine
      await core.ensureWorkspace({ ...REQ, limits: { ...LIMITS, netDownMbit: 300, netUpMbit: 20 } });
      expect(sh.calls.filter((c) => c[0] === 'install').map((c) => c[1])).toEqual([{ ...TARGET, downMbit: 300, upMbit: 20 }]);
    });

    it('caps that cannot be installed fail the start: no container, the network, the mount and the IFB cleaned up', async () => {
      const sh = shaperFake();
      sh.installProblems = ['ip link set dev hlgup7 up: Cannot find device "hlgup7"'];
      core = make({ shaper: sh });
      await expect(core.ensureWorkspace({ ...REQ, limits: CAPS })).rejects.toMatchObject({ code: 'failed', message: expect.stringMatching(/network limits could not be installed.*hlgup7/) });
      expect(fake.find('POST', /^\/containers\/create$/)).toHaveLength(0);
      expect(fake.networks.size).toBe(0);
      expect(host.mounted.size).toBe(0);
      expect(sh.calls.at(-1)).toEqual(['remove', 7]);
      // a wsd without a shaper never starts a capped workspace uncapped
      core = make();
      await expect(core.ensureWorkspace({ ...REQ, limits: CAPS })).rejects.toMatchObject({ code: 'failed', message: expect.stringMatching(/network limits/) });
      expect(fake.find('POST', /^\/containers\/create$/)).toHaveLength(0);
    });

    it('the 60 s check: in order → nothing; drift → reinstalled, nothing stops; a reinstall that fails stops that workspace only', async () => {
      const sh = shaperFake();
      core = make({ shaper: sh });
      await core.ensureWorkspace({ ...REQ, limits: CAPS });
      await core.ensureWorkspace({ ...REQ, user: 1002, seq: 8, login: 'other' }); // no caps: not checked
      sh.calls.length = 0;
      expect(await core.shapingTick()).toEqual([]);
      expect(sh.calls).toEqual([['check', TARGET]]);
      // drift: repaired, logged, nothing stops
      sh.checkProblems = ['hlg7 (uplink): no ingress qdisc'];
      expect(await core.shapingTick()).toEqual(['hlg7 (uplink): no ingress qdisc']);
      expect(sh.calls.filter((c) => c[0] === 'install').map((c) => c[1])).toEqual([TARGET]);
      expect(logs.some((l) => /network limits of workspace 7 repaired: hlg7 \(uplink\): no ingress qdisc/.test(l))).toBe(true);
      expect(fake.containers.size).toBe(2);
      // a reinstall that fails once (a tc timeout under load, EBUSY) is tried again at once: nothing stops
      sh.calls.length = 0;
      sh.installAnswers = [['tc qdisc add dev hlg7 handle ffff: ingress: RTNETLINK answers: Device or resource busy']];
      expect(await core.shapingTick()).toEqual(['hlg7 (uplink): no ingress qdisc']);
      expect(sh.calls.filter((c) => c[0] === 'install')).toHaveLength(2);
      expect(fake.containers.size).toBe(2);
      expect(logs.some((l) => /network limits of workspace 7: the reinstall failed .*Device or resource busy.*trying once more/.test(l))).toBe(true);
      // the reinstall fails twice: that workspace stops (never uncapped), the other keeps running
      sh.calls.length = 0;
      sh.installProblems = ['tc qdisc add dev hlg7 handle ffff: ingress: RTNETLINK answers: Operation not supported'];
      expect(await core.shapingTick()).toEqual(['hlg7 (uplink): no ingress qdisc']);
      expect(sh.calls.filter((c) => c[0] === 'install')).toHaveLength(2);
      expect([...fake.containers.values()].map((c) => c.Name)).toEqual(['hlg-ws-8']);
      expect(logs.some((l) => /cloud-net-limits-missing: workspace 7: tc qdisc add dev hlg7 handle ffff: ingress/.test(l))).toBe(true);
      expect(logs.some((l) => l.includes('"event":"workspace-stopped"') && l.includes('"seq":7') && l.includes('"reason":"net-limits"'))).toBe(true);
      // a check that throws is a problem too (the same path)
      sh.installProblems = [];
      await core.ensureWorkspace({ ...REQ, limits: CAPS });
      sh.check = async () => {
        throw new Error('spawn tc ENOENT');
      };
      sh.installProblems = ['tc: spawn tc ENOENT'];
      expect((await core.shapingTick()).join()).toMatch(/spawn tc ENOENT/);
      expect([...fake.containers.values()].map((c) => c.Name)).toEqual(['hlg-ws-8']);
    });

    it('the 60 s check skips networks that are not a capped workspace network wsd made (test runs, no caps, the jobs network)', async () => {
      const sh = shaperFake();
      core = make({ shaper: sh });
      const docker = createDockerClient(fake.socketPath);
      await docker.createNetwork(workspaceNetworkSpec({ seq: 900001, user: 5, subnet: '10.213.1.0/28', netDownMbit: 10, extraLabels: { 'org.halugraph.test': 'run-1' } }));
      await docker.createNetwork(workspaceNetworkSpec({ seq: 9, user: 6, subnet: '10.213.1.16/28' }));
      await docker.createNetwork(jobsNetworkSpec('10.213.1.32/28'));
      expect(await core.shapingTick()).toEqual([]);
      expect(sh.calls).toEqual([]);
    });

    it('the loop runs the shaping check after the firewall round', async () => {
      const sh = shaperFake();
      core = make({ shaper: sh });
      await core.ensureWorkspace({ ...REQ, limits: CAPS });
      sh.calls.length = 0;
      const stop = core.startFirewallLoop(5);
      for (let i = 0; i < 200 && !sh.calls.some((c) => c[0] === 'check'); i++) await new Promise((r) => setTimeout(r, 5));
      stop();
      expect(sh.calls.some((c) => c[0] === 'check')).toBe(true);
    });
  });

  // ---------------------------------------------------------------------------- firewall.extra_blocked_hosts (spec §13.4)
  it('blocked hosts: the 60 s round looks the names up first (a moved address is drift, repaired without a stop); firewall_check reports them', async () => {
    let current = ['194.154.32.138'];
    const order: string[] = [];
    const rows = [{ name: 'fg.nilware.io', addresses: current, status: 'ok' as const, resolvedAt: '2026-10-02T12:00:00.000Z', checkedAt: '2026-10-02T12:00:00.000Z' }];
    const blockedHosts = { refresh: async () => void order.push('refresh'), report: () => rows, addresses: () => current };
    const firewall = createFirewall({ runner: nf.runner, extraBlocked: [], hostAddresses: () => ['203.0.113.7'], blockedHosts });
    core = make({ firewall, blockedHosts });
    await core.ensureWorkspace(REQ);
    expect(nf.tables.iptables.get('HLG-HOSTS')).toContain('-A HLG-HOSTS -d 194.154.32.138/32 -j DROP');
    current = ['194.154.32.200'];
    expect(await core.firewallTick()).toEqual(['iptables -A HLG-HOSTS -d 194.154.32.200/32 -j DROP', 'iptables HLG-HOSTS: drops 194.154.32.138/32, not a current address']);
    expect(order).toEqual(['refresh']);
    expect(nf.tables.iptables.get('HLG-HOSTS')).toEqual(['-A HLG-HOSTS -d 194.154.32.200/32 -j DROP', '-A HLG-HOSTS -j RETURN']);
    expect(fake.containers.size).toBe(1);
    expect(core.refusing()).toBe(false);
    expect(await core.firewallCheck()).toEqual({ ok: true, missing: [], blockedHosts: rows });
  });
});
