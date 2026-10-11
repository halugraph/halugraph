import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { CloudConfig, EnsureWorkspaceRequest } from '../contracts';
import { startFakeDocker, type FakeDocker } from '../testing/fakeDocker';
import { createWsdCore, type WsdCore } from './core';
import { createDockerClient, jobContainerSpec, jobsNetworkSpec, neverUsedProblems, workspaceNetworkSpec, type DockerClient } from './docker';
import { createFirewall } from './firewall';
import { dockerSandboxes, FAKE_NIC_QDISC, fakeHost, fakeNetfilter, fakeTc } from './testHost';
import { createShaper, SANDBOX_KEY_RE, type ShapingTarget, type UplinkNetns } from './shaping';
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
    // nothing new starts behind it: another maintenance is refused, and so is a start (G9: once stopping, every start
    // answers busy — the user under maintenance too)
    await expect(core.volumeCheck(1002, false, true)).rejects.toMatchObject({ code: 'busy', message: expect.stringMatching(/stopping/) });
    await expect(core.ensureWorkspace(big)).rejects.toMatchObject({ code: 'busy', message: expect.stringMatching(/stopping/) });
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
    // no maintenance runs yet; the start under way is waited for (G9), the queued maintenance is not
    let down = false;
    const stopping = core.shutdown().then(() => (down = true));
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    expect(down).toBe(false);
    g.release();
    await starting;
    await stopping;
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

  // ---------------------------------------------------------------------------- bandwidth caps (spec §13.4 Network speed)
  describe('network caps: the downlink on hlg<n>, the uplink inside the container (spec §13.4 Network speed)', () => {
    const CAPS = { ...LIMITS, netDownMbit: 100, netUpMbit: 50 };
    const CAPPED: EnsureWorkspaceRequest = { ...REQ, limits: CAPS };
    const TARGET: ShapingTarget = { seq: 7, bridge: 'hlg7', hostAddress: '10.213.0.113', downMbit: 100, upMbit: 50 };
    const UPLINK_MISSING = 'eth0 of hlg-ws-7 (uplink): no htb root 1: (default 20)';
    const keyFile = () => path.join(dir, 'run', 'ws', '7', 'workspace.key');
    /** The workspace container the fake holds now. */
    const ws = (seq = 7) => [...fake.containers.values()].find((c) => c.Name === `hlg-ws-${seq}`);
    /** The namespace the fake's inspect names now for that container. */
    const nsOf = (seq = 7): UplinkNetns => ({ path: fake.sandboxKeyOf(ws(seq)!), address: ws(seq)!.ip! });
    const settle = async (n = 20) => {
      for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
    };
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    /** A folder a case made read-only: writable again before the temp dir is removed. */
    let readOnlyDir: string | null = null;
    afterEach(async () => {
      if (readOnlyDir) await fsp.chmod(readOnlyDir, 0o755).catch(() => undefined);
      readOnlyDir = null;
    });

    /** A gate a fake call waits for: `reached` once a call waits at it, `open(v)` lets it (and every later one) go. */
    interface Gate<T> {
      opened: Promise<T>;
      reached: Promise<void>;
      open(v: T): void;
      hit(): void;
    }
    function gate<T = void>(): Gate<T> {
      let open!: (v: T) => void;
      let hit!: () => void;
      const opened = new Promise<T>((r) => (open = r));
      const reached = new Promise<void>((r) => (hit = r));
      return { opened, reached, open, hit };
    }

    /**
     * A recording shaper: `['installDown', t, reqIndex]`, `['installUp', t, ns, reqIndex]`, `['checkDown', t]`,
     * `['checkUp', t, ns]`, `['check', t, ns]` (reqIndex: how many Docker requests the fake had seen at the call).
     * Installs answer the next of `downAnswers` / `upAnswers`, else `downProblems` / `upProblems`; `check` / `checkUp`
     * answer `checkProblems`, `checkDown` `downCheckProblems`. `upGate` / `checkGate` hold installUp / check until opened
     * (`check`'s gate may open with its answer); `onInstallDown` runs inside installDown (what happens "meanwhile").
     */
    const shaperFake = () => {
      const calls: unknown[][] = [];
      const s = {
        calls,
        downProblems: [] as string[],
        downAnswers: [] as string[][],
        upProblems: [] as string[],
        upAnswers: [] as string[][],
        checkProblems: [] as string[],
        downCheckProblems: [] as string[],
        upGate: null as Gate<void> | null,
        checkGate: null as Gate<string[] | undefined> | null,
        onInstallDown: null as (() => Promise<void> | void) | null,
        of: (kind: string): unknown[][] => calls.filter((c) => c[0] === kind),
        installDown: async (t: ShapingTarget): Promise<string[]> => {
          calls.push(['installDown', t, fake.requests.length]);
          await s.onInstallDown?.();
          return [...(s.downAnswers.shift() ?? s.downProblems)];
        },
        installUp: async (t: ShapingTarget, ns: UplinkNetns): Promise<string[]> => {
          calls.push(['installUp', t, ns, fake.requests.length]);
          const g = s.upGate;
          if (g) {
            g.hit();
            await g.opened;
          }
          return [...(s.upAnswers.shift() ?? s.upProblems)];
        },
        checkDown: async (t: ShapingTarget): Promise<string[]> => (calls.push(['checkDown', t]), [...s.downCheckProblems]),
        checkUp: async (t: ShapingTarget, ns: UplinkNetns): Promise<string[]> => (calls.push(['checkUp', t, ns]), [...s.checkProblems]),
        check: async (t: ShapingTarget, ns: UplinkNetns | null): Promise<string[]> => {
          calls.push(['check', t, ns]);
          const g = s.checkGate;
          if (g) {
            g.hit();
            const answer = await g.opened;
            if (answer) return [...answer];
          }
          return [...s.checkProblems];
        },
      };
      return s;
    };

    // ------------------------------------------------------------------ a start
    it('a capped start: the downlink after the network and before the container; the uplink after the container started and before the answer, in the namespace of the container running now', async () => {
      const sh = shaperFake();
      sh.upGate = gate();
      core = make({ shaper: sh });
      let answered = false;
      const starting = core.ensureWorkspace(CAPPED).then((ep) => ((answered = true), ep));
      await sh.upGate.reached;
      await settle();
      expect(answered).toBe(false);
      expect(fake.find('POST', /^\/networks\/create$/)[0].body).toEqual(workspaceNetworkSpec({ seq: 7, user: 1001, subnet: '10.213.0.112/28', netDownMbit: 100, netUpMbit: 50 }));
      const at = (method: string, re: RegExp, from = 0) => fake.requests.findIndex((r, i) => i >= from && r.method === method && re.test(r.path));
      expect(sh.calls.map((c) => c[0])).toEqual(['installDown', 'installUp']);
      const [down] = sh.of('installDown');
      const [up] = sh.of('installUp');
      expect(down[1]).toEqual(TARGET);
      expect(at('POST', /^\/networks\/create$/)).toBeLessThan(down[2] as number);
      expect(at('POST', /^\/containers\/create$/)).toBeGreaterThanOrEqual(down[2] as number);
      expect(up[1]).toEqual(TARGET);
      const started = at('POST', /^\/containers\/[^/]+\/start$/);
      const inspected = at('GET', /^\/containers\/[^/]+\/json$/, started);
      expect(started).toBeGreaterThan(-1);
      expect(inspected).toBeGreaterThan(started);
      expect(up[3]).toBeGreaterThan(inspected);
      // the key of the container the fake holds now (Docker makes a new namespace at every start)
      expect(up[2]).toEqual({ path: fake.sandboxKeyOf(ws()!), address: '10.213.0.114' });
      expect((up[2] as UplinkNetns).path).toMatch(SANDBOX_KEY_RE);
      sh.upGate.open();
      expect((await starting).host).toBe('10.213.0.114');
      expect(answered).toBe(true);
      // the uplink goes into the container's own namespace: nothing is connected to another network
      expect(fake.requests.filter((r) => /^\/networks\/[^/]+\/connect$/.test(r.path))).toEqual([]);
    });

    it('which installs a start runs: down only → the bridge; up only → the bridge (cleared, no htb root) and the uplink; no caps → no shaper call at all; a stop → none', async () => {
      const sh = shaperFake();
      core = make({ shaper: sh });
      const base = { seq: 7, bridge: 'hlg7', hostAddress: '10.213.0.113' };
      await core.ensureWorkspace({ ...REQ, limits: { ...LIMITS, netDownMbit: 100 } });
      expect(sh.calls.map((c) => [c[0], c[1]])).toEqual([['installDown', { ...base, downMbit: 100 }]]);
      sh.calls.length = 0;
      await core.stopWorkspace(REQ.user, 'test');
      expect(sh.calls).toEqual([]);
      await core.ensureWorkspace({ ...REQ, limits: { ...LIMITS, netUpMbit: 50 } });
      expect(sh.calls.map((c) => [c[0], c[1]])).toEqual([
        ['installDown', { ...base, upMbit: 50 }],
        ['installUp', { ...base, upMbit: 50 }],
      ]);
      expect(fake.find('POST', /^\/networks\/create$/).at(-1)!.body).toEqual(workspaceNetworkSpec({ seq: 7, user: 1001, subnet: '10.213.0.112/28', netUpMbit: 50 }));
      await core.stopWorkspace(REQ.user, 'test');
      sh.calls.length = 0;
      await core.ensureWorkspace(REQ);
      await core.stopWorkspace(REQ.user, 'test');
      expect(sh.calls).toEqual([]);
      expect(fake.find('POST', /^\/networks\/create$/).at(-1)!.body).toEqual(workspaceNetworkSpec({ seq: 7, user: 1001, subnet: '10.213.0.112/28' }));
    });

    it('caps above limits_max are refused before anything is created', async () => {
      const sh = shaperFake();
      core = make({ shaper: sh, config: { ...baseConfig(), limitsMax: { ...baseConfig().limitsMax, netDownMbit: 1000, netUpMbit: 500 } } });
      await expect(core.ensureWorkspace({ ...REQ, limits: { ...CAPS, netUpMbit: 501 } })).rejects.toMatchObject({ code: 'bad-request', message: expect.stringMatching(/network up/) });
      await expect(core.ensureWorkspace({ ...REQ, limits: { ...CAPS, netDownMbit: 1001 } })).rejects.toMatchObject({ code: 'bad-request', message: expect.stringMatching(/network down/) });
      expect(fake.requests).toEqual([]);
      expect(sh.calls).toEqual([]);
    });

    it('when cloud.yaml sets the caps, a start without them is refused (an older or misbehaving gateway never starts a workspace uncapped; both units read cloud.yaml at their start)', async () => {
      const sh = shaperFake();
      const config = { ...baseConfig(), limits: { ...baseConfig().limits, netDownMbit: 100, netUpMbit: 50 }, limitsMax: { ...baseConfig().limitsMax, netDownMbit: 1000, netUpMbit: 500 } };
      core = make({ shaper: sh, config });
      await expect(core.ensureWorkspace(REQ)).rejects.toMatchObject({ code: 'bad-request', message: expect.stringMatching(/without the network limits cloud\.yaml sets: down, up \(restart halugraph-wsd and halugraph-gateway after changing limits\.net_\*_mbit: each reads cloud\.yaml at its start\)/) });
      await expect(core.ensureWorkspace({ ...REQ, limits: { ...LIMITS, netDownMbit: 100 } })).rejects.toMatchObject({ code: 'bad-request', message: expect.stringMatching(/sets: up\b/) });
      expect(fake.find('POST', /^\/networks\/create$/)).toHaveLength(0);
      // an ACL override is a number too: other caps (within limits_max) are fine
      await core.ensureWorkspace({ ...REQ, limits: { ...LIMITS, netDownMbit: 300, netUpMbit: 20 } });
      expect(sh.of('installDown').map((c) => c[1])).toEqual([{ ...TARGET, downMbit: 300, upMbit: 20 }]);
      expect(sh.of('installUp').map((c) => c[1])).toEqual([{ ...TARGET, downMbit: 300, upMbit: 20 }]);
    });

    it('a downlink that cannot be installed (or a shaper that throws) fails the start before the container exists; network and mount cleaned up', async () => {
      const sh = shaperFake();
      sh.downProblems = ['tc qdisc add dev hlg7 root handle 1: htb default 20: Error: Specified qdisc kind is unknown.'];
      core = make({ shaper: sh });
      await expect(core.ensureWorkspace(CAPPED)).rejects.toMatchObject({ code: 'failed', message: expect.stringMatching(/^the workspace's network limits could not be installed: tc qdisc add dev hlg7 root/) });
      expect(fake.find('POST', /^\/containers\/create$/)).toEqual([]);
      expect(sh.of('installUp')).toEqual([]);
      expect(fake.networks.size).toBe(0);
      expect(host.mounted.size).toBe(0);
      sh.installDown = async () => {
        throw new Error('shaping: not workspace 7\'s bridge: hlg8');
      };
      await expect(core.ensureWorkspace(CAPPED)).rejects.toMatchObject({ code: 'failed', message: expect.stringMatching(/could not be installed: shaping: not workspace 7's bridge/) });
      expect(fake.find('POST', /^\/containers\/create$/)).toEqual([]);
      expect(fake.networks.size).toBe(0);
    });

    it('an uplink that cannot be installed fails the start and cleans up: the key first, then container, network and mount', async () => {
      const sh = shaperFake();
      sh.upProblems = ['nsenter --net=/var/run/docker/netns/0123456789ab tc qdisc add dev eth0 root handle 1: htb default 20: RTNETLINK answers: Operation not permitted'];
      const real = createDockerClient(fake.socketPath);
      const keyAtStop: boolean[] = [];
      const docker: DockerClient = { ...real, stopContainer: async (id, t) => (keyAtStop.push(fs.existsSync(keyFile())), real.stopContainer(id, t)) };
      core = make({ shaper: sh, docker });
      await expect(core.ensureWorkspace(CAPPED)).rejects.toMatchObject({ code: 'failed', message: expect.stringMatching(/network limits could not be installed.*eth0/) });
      // the key went before the first Docker call of the cleanup
      expect(keyAtStop[0]).toBe(false);
      expect(fake.containers.size).toBe(0);
      expect(fake.networks.size).toBe(0);
      expect(host.mounted.size).toBe(0);
      expect(fs.existsSync(keyFile())).toBe(false);
      expect(await core.status()).toEqual([]);
      // the next start works
      sh.upProblems = [];
      expect((await core.ensureWorkspace(CAPPED)).port).toBe(7070);
      // a shaper that throws (a key the shaper refuses) is a failed start as well
      await core.stopWorkspace(REQ.user, 'test');
      sh.installUp = async () => {
        throw new Error("shaping: not Docker's SandboxKey of a container's own network namespace");
      };
      await expect(core.ensureWorkspace(CAPPED)).rejects.toMatchObject({ code: 'failed', message: expect.stringMatching(/could not be installed: shaping: not Docker's SandboxKey/) });
      expect(fake.containers.size).toBe(0);
    });

    it('a failed start whose cleanup fails (Docker refuses stop and remove) leaves no key, is never listed, and the next round stops it', async () => {
      const sh = shaperFake();
      sh.upProblems = ['eth0 of hlg-ws-7 (uplink): class 1:20 (the limit) is missing'];
      core = make({ shaper: sh });
      fake.failNext('POST', /^\/containers\/hlg-ws-7\/stop$/, 500, { message: 'dockerd hiccup' });
      fake.failNext('DELETE', /^\/containers\/hlg-ws-7$/, 500, { message: 'dockerd hiccup' });
      await expect(core.ensureWorkspace(CAPPED)).rejects.toMatchObject({ code: 'failed', message: expect.stringMatching(/network limits could not be installed/) });
      expect(ws()?.state).toBe('running');
      expect(fs.existsSync(keyFile())).toBe(false);
      expect(await core.status()).toEqual([]);
      // the seq was not left "starting": the round checks it, the reinstall keeps failing, it stops
      sh.checkProblems = [UPLINK_MISSING];
      expect(await core.shapingTick()).toEqual([UPLINK_MISSING]);
      expect(ws()).toBeUndefined();
      expect(logs.some((l) => /^wsd: cloud-net-limits-missing: workspace 7: eth0 of hlg-ws-7 \(uplink\): class 1:20/.test(l))).toBe(true);
      expect(logs.some((l) => l.includes('"event":"workspace-stopped"') && l.includes('"seq":7') && l.includes('"reason":"net-limits"'))).toBe(true);
    });

    // LIFE-1's second barrier: a fresh start forgets what this wsd saw of the old container's caps (capsInPlace), so
    // when even the key cannot be removed and Docker refuses the cleanup, the new, uncapped container is never listed.
    // Not as root: root unlinks in a read-only folder, so the key could not be kept (the case needs a non-root user).
    it.skipIf(process.getuid?.() === 0)('a fresh start that fails with its key kept (cannot be removed) and its container running is never listed on the old container\'s verified caps (needs a non-root user: root unlinks in a read-only folder)', async () => {
      const sh = shaperFake();
      core = make({ shaper: sh, firstRoundWaitMs: 50 });
      // the old container: started, its caps in place (seen by this wsd)
      await core.ensureWorkspace(CAPPED);
      expect((await core.status()).map((r) => r.seq)).toEqual([7]);
      const oldId = ws()!.Id;
      // a fresh start (another version) whose uplink fails; meanwhile the key's folder turns read-only and Docker
      // refuses the cleanup's stop and remove
      sh.upGate = gate();
      const replacing = core.ensureWorkspace({ ...CAPPED, version: '0.8.0' });
      replacing.catch(() => undefined);
      await sh.upGate.reached;
      expect(ws()!.Id).not.toBe(oldId);
      readOnlyDir = path.dirname(keyFile());
      await fsp.chmod(readOnlyDir, 0o555);
      fake.failNext('POST', /^\/containers\/hlg-ws-7\/stop$/, 500, { message: 'dockerd hiccup' });
      fake.failNext('DELETE', /^\/containers\/hlg-ws-7$/, 500, { message: 'dockerd hiccup' });
      sh.upProblems = ['eth0 of hlg-ws-7 (uplink): class 1:20 (the limit) is missing'];
      sh.upGate.open();
      await expect(replacing).rejects.toMatchObject({ code: 'failed', message: expect.stringMatching(/network limits could not be installed/) });
      expect(ws()?.state).toBe('running');
      expect(fs.existsSync(keyFile())).toBe(true);
      expect(logs.some((l) => l.startsWith('wsd: removing the key of workspace 7:'))).toBe(true);
      // the first round hangs: status decides on what this wsd has seen in place — nothing for the new container
      sh.checkGate = gate<string[] | undefined>();
      expect(await core.status()).toEqual([]);
      expect(logs.some((l) => l.startsWith('wsd: workspace 7 is not listed yet'))).toBe(true);
      // the round then finds the uplink missing, cannot reinstall it and stops the workspace (fail closed)
      await fsp.chmod(readOnlyDir, 0o755);
      readOnlyDir = null;
      sh.checkGate.open([UPLINK_MISSING]);
      expect(await core.shapingTick()).toEqual([UPLINK_MISSING]);
      expect(ws()).toBeUndefined();
      expect(await core.status()).toEqual([]);
    });

    it.each([
      ['', 'no namespace (a stopped container)'],
      ['default', "Docker's name of the host's own namespace"],
      ['/proc/1/ns/net', 'a /proc path'],
      ['/var/run/docker/netns/0123456789AB', 'upper-case hex'],
    ])('a SandboxKey %j at the start (%s) fails it before any uplink command; cleaned up', async (key) => {
      const sh = shaperFake();
      core = make({ shaper: sh });
      fake.options.sandboxKey = () => key;
      await expect(core.ensureWorkspace(CAPPED)).rejects.toMatchObject({ code: 'failed', message: expect.stringContaining(`could not be installed: hlg-ws-7 (uplink): Docker's SandboxKey ${JSON.stringify(key)}`) });
      expect(sh.of('installDown')).toHaveLength(1);
      expect(sh.of('installUp')).toEqual([]);
      expect(fake.containers.size).toBe(0);
      expect(fake.networks.size).toBe(0);
      expect(host.mounted.size).toBe(0);
      expect(fs.existsSync(keyFile())).toBe(false);
    });

    it('an uplink cap with docker.runtime: runsc is refused before anything is created; a downlink cap alone starts', async () => {
      const sh = shaperFake();
      core = make({ shaper: sh, config: { ...baseConfig(), docker: { ...baseConfig().docker, runtime: 'runsc' } } });
      await expect(core.ensureWorkspace(CAPPED)).rejects.toMatchObject({ code: 'bad-request', message: expect.stringMatching(/^the uplink cap \(net_up_mbit\) needs docker\.runtime: runc/) });
      await expect(core.ensureWorkspace({ ...REQ, limits: { ...LIMITS, netUpMbit: 20 } })).rejects.toMatchObject({ code: 'bad-request' });
      expect(fake.requests).toEqual([]);
      expect(host.runner.calls).toEqual([]);
      expect(sh.calls).toEqual([]);
      await core.ensureWorkspace({ ...REQ, limits: { ...LIMITS, netDownMbit: 100 } });
      expect(sh.calls.map((c) => c[0])).toEqual(['installDown']);
      expect(ws()?.state).toBe('running');
    });

    it('a wsd without a shaper never starts a capped workspace (failed, nothing left); an uncapped one starts', async () => {
      core = make();
      await expect(core.ensureWorkspace(CAPPED)).rejects.toMatchObject({ code: 'failed', message: expect.stringMatching(/network limits \(no shaper\)/) });
      expect(fake.find('POST', /^\/containers\/create$/)).toEqual([]);
      expect(fake.networks.size).toBe(0);
      expect(host.mounted.size).toBe(0);
      expect((await core.ensureWorkspace(REQ)).port).toBe(7070);
      expect(await core.shapingTick()).toEqual([]);
    });

    // ------------------------------------------------------------------ status
    it('status hides a start under way (its container runs, its key exists) without waiting for a round, and a reuse whose caps are being checked', async () => {
      const sh = shaperFake();
      sh.upGate = gate();
      core = make({ shaper: sh, firstRoundWaitMs: 10_000 });
      const starting = core.ensureWorkspace(CAPPED);
      await sh.upGate.reached;
      expect(ws()?.state).toBe('running');
      expect(fs.existsSync(keyFile())).toBe(true);
      expect(await Promise.race([core.status(), sleep(3_000).then(() => 'waited')])).toEqual([]);
      expect(sh.of('check')).toEqual([]);
      sh.upGate.open();
      const ep = await starting;
      expect(await core.status()).toEqual([{ user: 1001, seq: 7, endpoint: bare(ep), memoryBytes: 200 * MIB, cpuPercent: 40 }]);
      // a start that reuses the running workspace checks its caps first: hidden meanwhile, listed again after
      sh.checkGate = gate<string[] | undefined>();
      const again = core.ensureWorkspace(CAPPED);
      await sh.checkGate.reached;
      expect(await core.status()).toEqual([]);
      sh.checkGate.open(undefined);
      expect(bare(await again)).toEqual(bare(ep));
      expect((await core.status()).map((r) => r.seq)).toEqual([7]);
    });

    // ------------------------------------------------------------------ reusing a running workspace (G3)
    it('reusing a running capped workspace checks its caps with the key Docker reports now: in place → reused; drift → reinstalled and reused; uncapped → no check', async () => {
      const sh = shaperFake();
      core = make({ shaper: sh });
      const a = await core.ensureWorkspace(CAPPED);
      const id = ws()!.Id;
      sh.calls.length = 0;
      expect(bare(await core.ensureWorkspace(CAPPED))).toEqual(bare(a));
      expect(sh.calls).toEqual([['check', TARGET, nsOf()]]);
      expect(ws()!.Id).toBe(id);
      // drift: reinstalled in place (the same container, the same namespace)
      sh.calls.length = 0;
      sh.checkProblems = [UPLINK_MISSING];
      expect(bare(await core.ensureWorkspace(CAPPED))).toEqual(bare(a));
      expect(sh.calls.map((c) => c[0])).toEqual(['check', 'installDown', 'installUp']);
      expect(sh.of('installUp')[0].slice(1, 3)).toEqual([TARGET, nsOf()]);
      expect(ws()!.Id).toBe(id);
      expect(fake.find('POST', /^\/containers\/create$/)).toHaveLength(1);
      expect(logs.some((l) => /starting it again/.test(l))).toBe(false);
      // an uncapped workspace: nothing to check
      await core.ensureWorkspace({ ...REQ, user: 1002, seq: 8, login: 'other' });
      sh.calls.length = 0;
      await core.ensureWorkspace({ ...REQ, user: 1002, seq: 8, login: 'other' });
      expect(sh.calls).toEqual([]);
      expect(fake.find('POST', /^\/containers\/create$/)).toHaveLength(2);
    });

    it('a reused workspace whose caps cannot be reinstalled (twice) is started again: a new container in a new namespace, both installed', async () => {
      const sh = shaperFake();
      core = make({ shaper: sh });
      await core.ensureWorkspace(CAPPED);
      const old = { id: ws()!.Id, ns: nsOf() };
      sh.calls.length = 0;
      sh.checkProblems = [UPLINK_MISSING];
      const busy = 'nsenter --net=… tc qdisc add dev eth0 root handle 1: htb default 20: RTNETLINK answers: Device or resource busy';
      sh.upAnswers = [[busy], [busy]];
      await core.ensureWorkspace(CAPPED);
      expect(sh.calls.map((c) => c[0])).toEqual(['check', 'installDown', 'installUp', 'installDown', 'installUp', 'installDown', 'installUp']);
      expect(ws()!.Id).not.toBe(old.id);
      expect(fake.find('POST', /^\/containers\/create$/)).toHaveLength(2);
      const ups = sh.of('installUp').map((c) => c[2] as UplinkNetns);
      expect(ups[0]).toEqual(old.ns);
      expect(ups[1]).toEqual(old.ns);
      expect(ups[2].path).not.toBe(old.ns.path);
      expect(ups[2]).toEqual(nsOf());
      expect(logs.some((l) => l === `wsd: workspace 7 runs without its network limits in place (${busy}) — starting it again`)).toBe(true);
    });

    // ------------------------------------------------------------------ the 60 s round
    it('the 60 s round: in order → nothing; drift → reinstalled, nothing stops; a reinstall that fails twice stops that workspace only', async () => {
      const sh = shaperFake();
      core = make({ shaper: sh });
      await core.ensureWorkspace(CAPPED);
      await core.ensureWorkspace({ ...REQ, user: 1002, seq: 8, login: 'other' }); // no caps: not checked
      sh.calls.length = 0;
      expect(await core.shapingTick()).toEqual([]);
      expect(sh.calls).toEqual([['check', TARGET, nsOf()]]);
      // drift: repaired, logged, nothing stops
      sh.checkProblems = [UPLINK_MISSING];
      expect(await core.shapingTick()).toEqual([UPLINK_MISSING]);
      expect(sh.of('installDown').map((c) => c[1])).toEqual([TARGET]);
      expect(sh.of('installUp').map((c) => c.slice(1, 3))).toEqual([[TARGET, nsOf()]]);
      expect(logs).toContain(`wsd: network limits of workspace 7 repaired: ${UPLINK_MISSING}`);
      expect(fake.containers.size).toBe(2);
      // a reinstall that fails once (a tc timeout under load, EBUSY) is tried again at once: nothing stops
      sh.calls.length = 0;
      sh.upAnswers = [['nsenter --net=… tc qdisc add dev eth0 root handle 1: htb default 20: RTNETLINK answers: Device or resource busy']];
      expect(await core.shapingTick()).toEqual([UPLINK_MISSING]);
      expect(sh.of('installUp')).toHaveLength(2);
      expect(fake.containers.size).toBe(2);
      expect(logs.some((l) => /network limits of workspace 7: the reinstall failed .*Device or resource busy.*trying once more/.test(l))).toBe(true);
      // the reinstall fails twice: that workspace stops (never uncapped), the other keeps running
      sh.calls.length = 0;
      sh.upProblems = ['nsenter --net=… tc qdisc add dev eth0 root handle 1: htb default 20: RTNETLINK answers: Operation not supported'];
      expect(await core.shapingTick()).toEqual([UPLINK_MISSING]);
      expect(sh.of('installUp')).toHaveLength(2);
      expect([...fake.containers.values()].map((c) => c.Name)).toEqual(['hlg-ws-8']);
      expect(logs.some((l) => /cloud-net-limits-missing: workspace 7: nsenter --net=… tc qdisc add dev eth0/.test(l))).toBe(true);
      expect(logs.some((l) => l.includes('"event":"workspace-stopped"') && l.includes('"seq":7') && l.includes('"reason":"net-limits"'))).toBe(true);
      // a check that throws is a problem too (the same path)
      sh.upProblems = [];
      sh.checkProblems = [];
      await core.ensureWorkspace(CAPPED);
      sh.check = async () => {
        throw new Error('spawn tc ENOENT');
      };
      sh.upProblems = ['tc: spawn tc ENOENT'];
      expect(await core.shapingTick()).toEqual(['hlg7: the check failed: spawn tc ENOENT']);
      expect([...fake.containers.values()].map((c) => c.Name)).toEqual(['hlg-ws-8']);
    });

    it('the round inspects the container every time: each check carries the key Docker reports in that round', async () => {
      const sh = shaperFake();
      core = make({ shaper: sh });
      let n = 0;
      const keys: string[] = [];
      fake.options.sandboxKey = () => {
        const k = `/var/run/docker/netns/${(0xa00000000000 + n++).toString(16)}`;
        keys.push(k);
        return k;
      };
      await core.ensureWorkspace(CAPPED);
      expect((sh.of('installUp')[0][2] as UplinkNetns).path).toBe(keys.at(-1));
      sh.calls.length = 0;
      expect(await core.shapingTick()).toEqual([]);
      const first = (sh.of('check')[0][2] as UplinkNetns).path;
      expect(first).toBe(keys.at(-1));
      expect(await core.shapingTick()).toEqual([]);
      const second = (sh.of('check')[1][2] as UplinkNetns).path;
      expect(second).toBe(keys.at(-1));
      expect(second).not.toBe(first);
    });

    it('the round, its container stopped (it exited by itself): only the bridge is checked; nothing is installed, nothing stops', async () => {
      const sh = shaperFake();
      core = make({ shaper: sh });
      await core.ensureWorkspace(CAPPED);
      await createDockerClient(fake.socketPath).stopContainer('hlg-ws-7', 0);
      sh.calls.length = 0;
      expect(await core.shapingTick()).toEqual([]);
      expect(sh.calls).toEqual([['checkDown', TARGET]]);
      expect(ws()?.state).toBe('exited');
      expect(logs.some((l) => l.includes('workspace-stopped'))).toBe(false);
    });

    it("the round, a failed proof (Docker's key `default` for a running container): a problem, never a skip — the reinstall fails the same way, no uplink command runs, the workspace stops", async () => {
      const sh = shaperFake();
      core = make({ shaper: sh });
      await core.ensureWorkspace(CAPPED);
      sh.calls.length = 0;
      fake.options.sandboxKey = () => 'default';
      const problem = `hlg-ws-7 (uplink): Docker's SandboxKey "default" is not /var/run/docker/netns/<12 hex> (no namespace of its own, or a custom exec-root)`;
      expect(await core.shapingTick()).toEqual([problem]);
      expect(sh.calls.map((c) => c[0])).toEqual(['checkDown', 'checkDown', 'installDown', 'installDown']);
      expect(ws()).toBeUndefined();
      expect(logs).toContain(`wsd: cloud-net-limits-missing: workspace 7: ${problem} — stopping it (a workspace never runs without its network limits)`);
      expect(logs.some((l) => l.includes('"event":"workspace-stopped"') && l.includes('"seq":7') && l.includes('"reason":"net-limits"'))).toBe(true);
    });

    it('the round, a Docker error inspecting the container: only the bridge is checked, nothing stops, the workspace stays listed', async () => {
      const sh = shaperFake();
      core = make({ shaper: sh });
      await core.ensureWorkspace(CAPPED);
      expect((await core.status()).map((r) => r.seq)).toEqual([7]);
      sh.calls.length = 0;
      fake.failNext('GET', /^\/containers\/hlg-ws-7\/json$/, 500, { message: 'dockerd is restarting' });
      expect(await core.shapingTick()).toEqual([]);
      expect(sh.calls).toEqual([['checkDown', TARGET]]);
      expect(logs.some((l) => /^wsd: hlg-ws-7 could not be inspected \(.*\); its uplink is checked next round$/.test(l))).toBe(true);
      expect(logs.some((l) => /repaired/.test(l))).toBe(false);
      expect(ws()?.state).toBe('running');
      expect((await core.status()).map((r) => r.seq)).toEqual([7]);
    });

    it('reinstall outcomes in the log: the uplink not inspected (a Docker error under the lock), or its container stopped meanwhile — never "repaired:"', async () => {
      const sh = shaperFake();
      core = make({ shaper: sh });
      await core.ensureWorkspace(CAPPED);
      const DRIFT = 'hlg7 (downlink): class 1:20 (the limit) is missing';
      sh.checkProblems = [DRIFT];
      // the inspect of the reinstall (made under the lock, after the bridge's install) fails
      sh.onInstallDown = () => fake.failNext('GET', /^\/containers\/hlg-ws-7\/json$/, 500, { message: 'dockerd is restarting' });
      expect(await core.shapingTick()).toEqual([DRIFT]);
      expect(logs.some((l) => /^wsd: network limits of workspace 7: the downlink repaired \(hlg7 \(downlink\): class 1:20 \(the limit\) is missing\); the uplink not checked \(Docker: .+\) — checked next round$/.test(l))).toBe(true);
      expect(logs.some((l) => /repaired:/.test(l))).toBe(false);
      expect(sh.of('installUp')).toHaveLength(1); // the start's only
      expect(ws()?.state).toBe('running');
      // the container exits between the check and the reinstall
      sh.onInstallDown = () => createDockerClient(fake.socketPath).stopContainer('hlg-ws-7', 0);
      expect(await core.shapingTick()).toEqual([DRIFT]);
      expect(logs.some((l) => /^wsd: network limits of workspace 7: the downlink repaired \(.*\); its container stopped meanwhile$/.test(l))).toBe(true);
      expect(logs.some((l) => /repaired:/.test(l))).toBe(false);
      expect(logs.some((l) => l.includes('workspace-stopped'))).toBe(false);
    });

    it('the round skips a start under way: no check while it installs; one that begins during the check is not reinstalled behind its lock', async () => {
      const sh = shaperFake();
      core = make({ shaper: sh });
      await core.ensureWorkspace(CAPPED);
      // a start under way (another version: the container is replaced) holds its installUp
      sh.upGate = gate();
      sh.calls.length = 0;
      const replacing = core.ensureWorkspace({ ...CAPPED, version: '0.8.0' });
      await sh.upGate.reached;
      expect(await core.shapingTick()).toEqual([]);
      expect(sh.of('check')).toEqual([]);
      sh.upGate.open();
      await replacing;
      // LIFE-5: a start marked while the round checks (before it queues on the lock) holds the lock in its installUp
      sh.upGate = gate();
      sh.checkGate = gate<string[] | undefined>();
      sh.calls.length = 0;
      const round = core.shapingTick();
      await sh.checkGate.reached;
      const restarting = core.ensureWorkspace({ ...CAPPED, version: '0.9.0' });
      await sh.upGate.reached;
      sh.checkGate.open([UPLINK_MISSING]);
      expect(await Promise.race([round, sleep(2_000).then(() => 'stuck behind the lock')])).toEqual([UPLINK_MISSING]);
      expect(sh.calls.map((c) => c[0])).toEqual(['check', 'installDown', 'installUp']); // the start's own
      sh.upGate.open();
      expect((await restarting).version).toBe('0.9.0');
    });

    it('rounds are not re-entrant: a second caller joins the running round (each network checked once, the same answer)', async () => {
      const sh = shaperFake();
      core = make({ shaper: sh });
      await core.ensureWorkspace(CAPPED);
      await core.ensureWorkspace({ ...CAPPED, user: 1002, seq: 8, login: 'other' });
      sh.calls.length = 0;
      const a = core.shapingTick();
      const b = core.shapingTick();
      expect(b).toBe(a);
      const [x, y] = await Promise.all([a, b]);
      expect(y).toBe(x);
      expect(sh.of('check').map((c) => (c[1] as ShapingTarget).seq)).toEqual([7, 8]);
      // the next round is a new one
      await core.shapingTick();
      expect(sh.of('check')).toHaveLength(4);
    });

    it('the 60 s check skips networks that are not a capped workspace network wsd made (test runs, no caps, the jobs network)', async () => {
      const sh = shaperFake();
      core = make({ shaper: sh });
      const docker = createDockerClient(fake.socketPath);
      await docker.createNetwork(workspaceNetworkSpec({ seq: 900001, user: 5, subnet: '10.213.1.0/28', netDownMbit: 10, netUpMbit: 10, extraLabels: { 'org.halugraph.test': 'run-1' } }));
      await docker.createNetwork(workspaceNetworkSpec({ seq: 9, user: 6, subnet: '10.213.1.16/28' }));
      await docker.createNetwork(jobsNetworkSpec('10.213.1.32/28'));
      expect(await core.shapingTick()).toEqual([]);
      expect(sh.calls).toEqual([]);
    });

    it('the loop runs the shaping check after the firewall round', async () => {
      const sh = shaperFake();
      core = make({ shaper: sh });
      await core.ensureWorkspace(CAPPED);
      sh.calls.length = 0;
      const stop = core.startFirewallLoop(5);
      for (let i = 0; i < 200 && !sh.calls.some((c) => c[0] === 'check'); i++) await new Promise((r) => setTimeout(r, 5));
      stop();
      expect(sh.calls.some((c) => c[0] === 'check')).toBe(true);
    });

    // ------------------------------------------------------------------ the real shaper over the fake tc host
    it('with the real shaper over a fake tc host linked to the fake Engine: both trees in place; the round repairs a missing uplink class and removes an ingress qdisc from the bridge; the host eth0 is never touched', async () => {
      const tc = fakeTc({ bridges: /^hlg\d+$/, sandboxes: dockerSandboxes(fake) });
      core = make({ shaper: createShaper({ runner: tc.runner, netnsIdentity: tc.identity }) });
      await core.ensureWorkspace(CAPPED);
      const ino = ws()!.netnsIno!;
      expect(tc.dev('hlg7').classes.get('1:20')).toMatchObject({ rate: 100e6, ceil: 100e6 });
      expect(tc.dev('eth0', ino).classes.get('1:20')).toMatchObject({ rate: 50e6, ceil: 50e6 });
      expect(tc.qdiscShow('eth0')).toBe(FAKE_NIC_QDISC);
      expect(await core.shapingTick()).toEqual([]);
      tc.dev('eth0', ino).classes.delete('1:20');
      expect(await core.shapingTick()).toEqual(['eth0 of hlg-ws-7 (uplink): class 1:20 (the limit) is missing']);
      expect(logs).toContain('wsd: network limits of workspace 7 repaired: eth0 of hlg-ws-7 (uplink): class 1:20 (the limit) is missing');
      expect(tc.dev('eth0', ino).classes.get('1:20')).toMatchObject({ rate: 50e6, ceil: 50e6 });
      expect(await core.shapingTick()).toEqual([]);
      expect(tc.qdiscShow('eth0')).toBe(FAKE_NIC_QDISC);
      tc.seedIngress('hlg7');
      expect(await core.shapingTick()).toEqual(["hlg7: an ingress qdisc ffff: is attached (not wsd's: only its htb tree may shape this device)"]);
      expect(tc.dev('hlg7').ingress).toBeNull();
      expect(await core.shapingTick()).toEqual([]);
      expect(tc.qdiscShow('eth0')).toBe(FAKE_NIC_QDISC);
      expect(fake.containers.size).toBe(1);
      // every eth0 command ran inside the container's namespace (nsenter), never on the host
      expect(tc.runner.calls.filter((c) => c.file !== 'nsenter' && c.args.includes('eth0'))).toEqual([]);
      expect(tc.runner.calls.some((c) => c.file === 'nsenter' && c.args[0] === `--net=${fake.sandboxKeyOf(ws()!)}`)).toBe(true);
    });

    // ------------------------------------------------------------------ a wsd that died mid-start (G4)
    describe('a wsd that died between the start of a container and its uplink (G4)', () => {
      /** Core A starts seq 7 capped and dies in its installUp (the gate never opens); B is the next wsd on this host. */
      const crashed = async (bOver: Partial<Parameters<typeof createWsdCore>[0]> = {}) => {
        const a = shaperFake();
        a.upGate = gate();
        const coreA = make({ shaper: a });
        void coreA.ensureWorkspace(CAPPED).catch(() => undefined);
        await a.upGate.reached;
        const b = shaperFake();
        const coreB = make({ shaper: b, ...bOver });
        return { b, coreB };
      };

      it('the new wsd lists it only once its first round has reinstalled the uplink', async () => {
        const { b, coreB } = await crashed();
        b.checkProblems = [UPLINK_MISSING];
        const rows = await coreB.status();
        expect(b.calls.map((c) => c[0])).toEqual(['check', 'check', 'installDown', 'installUp']);
        expect(rows.map((r) => r.seq)).toEqual([7]);
        expect(logs.some((l) => /not listed yet/.test(l))).toBe(false);
      });

      it('a reinstall that fails twice: never listed, the workspace stopped', async () => {
        const { b, coreB } = await crashed();
        b.checkProblems = [UPLINK_MISSING];
        b.upProblems = ['nsenter --net=… tc qdisc add dev eth0 root handle 1: htb default 20: RTNETLINK answers: Operation not supported'];
        expect(await coreB.status()).toEqual([]);
        expect(ws()).toBeUndefined();
        expect(logs.some((l) => /cloud-net-limits-missing: workspace 7: /.test(l))).toBe(true);
      });

      it('a first round that hangs: status waits firstRoundWaitMs, then hides it (logged once); an uncapped workspace is listed meanwhile', async () => {
        await core.ensureWorkspace({ ...REQ, user: 1002, seq: 8, login: 'other' }); // no caps, started before the crash
        const { b, coreB } = await crashed({ firstRoundWaitMs: 50 });
        b.checkGate = gate<string[] | undefined>();
        expect((await coreB.status()).map((r) => r.seq)).toEqual([8]);
        expect(b.calls.map((c) => c[0])).toEqual(['check']); // the round still hangs in it
        const notListed = () => logs.filter((l) => l === 'wsd: workspace 7 is not listed yet: this wsd has not seen its network limits in place (its first check is still running, or Docker could not be asked)');
        expect(notListed()).toHaveLength(1);
        // asked again while the round still hangs: hidden again, said once
        expect((await coreB.status()).map((r) => r.seq)).toEqual([8]);
        expect(notListed()).toHaveLength(1);
        expect(b.calls.map((c) => c[0])).toEqual(['check']);
        b.checkGate.open(undefined);
        await vi.waitFor(async () => expect((await coreB.status()).map((r) => r.seq)).toEqual([7, 8]), { timeout: 5_000, interval: 10 });
      });
    });

    // ------------------------------------------------------------------ shutdown (G9)
    it('shutdown waits for a start under way (its uplink is never cut short) and refuses new starts meanwhile, without a Docker request', async () => {
      const sh = shaperFake();
      sh.upGate = gate();
      core = make({ shaper: sh });
      const order: string[] = [];
      const starting = core.ensureWorkspace(CAPPED).then(() => void order.push('start'));
      await sh.upGate.reached;
      const down = core.shutdown().then(() => void order.push('shutdown'));
      await sleep(30);
      expect(order).toEqual([]);
      expect(logs).toContain('wsd: stopping: waiting for 1 workspace start(s) to finish (a start cut short could leave a workspace without its uplink limit); new starts are refused');
      const before = fake.requests.length;
      await expect(core.ensureWorkspace({ ...REQ, user: 1002, seq: 8, login: 'other' })).rejects.toMatchObject({ code: 'busy', message: expect.stringMatching(/^wsd is stopping/) });
      expect(fake.requests.length).toBe(before);
      expect(order).toEqual([]);
      sh.upGate.open();
      await Promise.all([starting, down]);
      expect(order).toEqual(['start', 'shutdown']);
      expect(ws()?.state).toBe('running');
    });

    it('shutdown gives up waiting for a start after drainMs (logged) and goes on', async () => {
      const sh = shaperFake();
      sh.upGate = gate();
      core = make({ shaper: sh, drainMs: 50 });
      const starting = core.ensureWorkspace(CAPPED);
      await sh.upGate.reached;
      await core.shutdown();
      expect(logs).toContain("wsd: stopping: 1 workspace start(s) still under way after 0.05 s — going on; the next wsd's first network limits round checks those workspaces before it lists them");
      sh.upGate.open();
      await starting;
    });

    it('shutdown waits for a caps round under way; afterwards no round runs', async () => {
      const sh = shaperFake();
      core = make({ shaper: sh });
      await core.ensureWorkspace(CAPPED);
      sh.checkGate = gate<string[] | undefined>();
      const round = core.shapingTick();
      await sh.checkGate.reached;
      let down = false;
      const stopping = core.shutdown().then(() => (down = true));
      await sleep(30);
      expect(down).toBe(false);
      expect(logs.some((l) => /^wsd: stopping: waiting for the network limits round to finish/.test(l))).toBe(true);
      sh.checkGate.open(undefined);
      expect(await round).toEqual([]);
      await stopping;
      sh.calls.length = 0;
      expect(await core.shapingTick()).toEqual([]);
      expect(sh.calls).toEqual([]);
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
