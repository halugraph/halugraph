import { createDockerClient, workspaceContainerSpec, workspaceNetworkSpec, type DockerClient, type WorkspaceContainerInput } from '../wsd/docker';
import { createShaper, SANDBOX_KEY_RE, shapingTargetOf, uplinkNetnsOf } from '../wsd/shaping';
import { dockerSandboxes, FAKE_NIC_QDISC, fakeTc } from '../wsd/testHost';
import { NETNS_INO_BASE, startFakeDocker, type FakeDocker } from './fakeDocker';

/** The default `selfIno` of `fakeTc` (the host's own namespace): no sandbox of the fake Engine may ever get it. */
const SELF_INO = 0xf0000000n;

const ws = (seq: number, user = 1001): WorkspaceContainerInput => ({
  seq,
  user,
  login: 'skmp',
  name: 'Stefanos K',
  uid: 2_000_000 + seq,
  maxRunningProjects: 4,
  version: '0.7.0',
  runtime: 'runc',
  slice: 'halugraph-ws.slice',
  dns: ['1.1.1.1', '9.9.9.9'],
  cpus: 4,
  memoryBytes: 6 * 1024 ** 3,
  pids: 2048,
  tmpBytes: 2 * 1024 ** 3,
  homeSource: `/srv/halugraph/mnt/${seq}`,
  runSource: `/run/halugraph-wsd/ws/${seq}`,
});

// The fake Engine listens on a unix socket: POSIX only (cloud mode is Linux-only, spec §13).
describe.skipIf(process.platform === 'win32')("fakeDocker: Docker's SandboxKey and a namespace per start (unix socket: cloud mode is Linux-only, spec §13)", () => {
  let fake: FakeDocker;
  let d: DockerClient;
  const subnet = (seq: number) => `10.213.${Math.floor((seq * 16) / 256)}.${(seq * 16) % 256}/28`;
  const startWs = async (seq: number) => {
    await d.createNetwork(workspaceNetworkSpec({ seq, user: 1001, subnet: subnet(seq), netDownMbit: 100, netUpMbit: 20 }));
    const id = await d.createContainer(`hlg-ws-${seq}`, workspaceContainerSpec(ws(seq)));
    await d.startContainer(id);
    return id;
  };
  const key = async (id: string) => (await d.inspectContainer(id))?.NetworkSettings?.SandboxKey;
  const ino = (id: string) => fake.containers.get(id)!.netnsIno;

  beforeEach(async () => {
    fake = await startFakeDocker();
    d = createDockerClient(fake.socketPath);
  });
  afterEach(async () => {
    await fake.close();
  });

  it("a running container's inspect has a SandboxKey of Docker's shape; a stopped one's is empty", async () => {
    await d.createNetwork(workspaceNetworkSpec({ seq: 7, user: 1001, subnet: '10.213.0.112/28' }));
    const id = await d.createContainer('hlg-ws-7', workspaceContainerSpec(ws(7)));
    // created, not started: no namespace yet
    expect(await key(id)).toBe('');
    expect(fake.containers.get(id)).toMatchObject({ sandbox: null, netnsIno: null });
    await d.startContainer(id);
    const k = await key(id);
    expect(k).toMatch(/^\/var\/run\/docker\/netns\/[0-9a-f]{12}$/);
    expect(SANDBOX_KEY_RE.test(k!)).toBe(true);
    await d.stopContainer(id, 1);
    expect(await key(id)).toBe('');
    expect(fake.containers.get(id)).toMatchObject({ sandbox: null, netnsIno: null });
  });

  it('a stop + start gives a new key and a new namespace inode (Docker makes a new sandbox at every start)', async () => {
    const id = await startWs(7);
    const k1 = await key(id);
    const i1 = ino(id);
    await d.stopContainer(id, 1);
    await d.startContainer(id);
    const k2 = await key(id);
    const i2 = ino(id);
    expect(SANDBOX_KEY_RE.test(k2!)).toBe(true);
    expect(k2).not.toBe(k1);
    expect(i2).not.toBeNull();
    expect(i2).not.toBe(i1);
  });

  it('the first 20 starts of a fresh fake: 20 distinct inodes from NETNS_INO_BASE on (a counter per fake), never the host\'s own', async () => {
    // another fake started first: the counter is the fake's own, not the module's
    const other = await startFakeDocker();
    const od = createDockerClient(other.socketPath);
    await od.createNetwork(workspaceNetworkSpec({ seq: 3, user: 1001, subnet: '10.213.0.48/28' }));
    await od.startContainer(await od.createContainer('hlg-ws-3', workspaceContainerSpec(ws(3))));
    await other.close();

    await d.createNetwork(workspaceNetworkSpec({ seq: 7, user: 1001, subnet: '10.213.0.112/28' }));
    const id = await d.createContainer('hlg-ws-7', workspaceContainerSpec(ws(7)));
    const seen: bigint[] = [];
    for (let i = 0; i < 20; i++) {
      await d.startContainer(id);
      seen.push(ino(id)!);
      await d.stopContainer(id, 1);
    }
    expect(new Set(seen).size).toBe(20);
    expect(seen.every((x) => x >= NETNS_INO_BASE && x !== SELF_INO)).toBe(true);
    expect(seen).toEqual(Array.from({ length: 20 }, (_, i) => NETNS_INO_BASE + BigInt(i)));
    expect(NETNS_INO_BASE).toBe(0xe0000001n);
  });

  it('two running containers never share a key or a namespace', async () => {
    const a = await startWs(7);
    const b = await startWs(8);
    expect(await key(a)).not.toBe(await key(b));
    expect(ino(a)).not.toBe(ino(b));
  });

  it("the sandboxKey option overrides the key a running container's inspect reports (odd keys for the proof's tests)", async () => {
    const odd = ['default', '/proc/1/ns/net', '', '/var/run/docker/netns/0123456789AB'];
    let n = 0;
    fake.options.sandboxKey = () => odd[n++ % odd.length];
    const id = await startWs(7);
    for (const k of odd) expect(await key(id)).toBe(k);
    // a stopped container still reports none
    await d.stopContainer(id, 1);
    expect(await key(id)).toBe('');
    const custom = await startFakeDocker({ sandboxKey: (c) => `/run/docker/netns/${c.sandbox}` });
    try {
      const cd = createDockerClient(custom.socketPath);
      await cd.createNetwork(workspaceNetworkSpec({ seq: 7, user: 1001, subnet: '10.213.0.112/28' }));
      const cid = await cd.createContainer('hlg-ws-7', workspaceContainerSpec(ws(7)));
      await cd.startContainer(cid);
      expect((await cd.inspectContainer(cid))?.NetworkSettings?.SandboxKey).toBe(`/run/docker/netns/${custom.containers.get(cid)!.sandbox}`);
    } finally {
      await custom.close();
    }
  });

  it('dockerSandboxes: the namespaces of the running containers, keyed by the SandboxKey inspect reports', async () => {
    const a = await startWs(7);
    const b = await startWs(8);
    const boxes = dockerSandboxes(fake);
    const ka = (await key(a))!;
    const kb = (await key(b))!;
    expect([...boxes().keys()].sort()).toEqual([ka, kb].sort());
    expect(boxes().get(ka)).toEqual({ ino: ino(a), bridge: 'hlg7', eth0: { address: '10.213.0.114', prefix: 28 }, hostIfindex: 100 + Number(ino(a)! - NETNS_INO_BASE) });
    expect(boxes().get(kb)).toMatchObject({ bridge: 'hlg8', eth0: { address: '10.213.0.130', prefix: 28 } });
    // a stopped container's namespace is gone
    await d.stopContainer(a, 1);
    expect([...boxes().keys()]).toEqual([kb]);
    // honouring the sandboxKey option
    fake.options.sandboxKey = () => '/run/docker/netns/abcdefabcdef';
    expect([...boxes().keys()]).toEqual(['/run/docker/netns/abcdefabcdef']);
  });

  it('linked fakes: the shaper installs and checks both trees of a running workspace; a stop takes the namespace with it', async () => {
    const id = await startWs(7);
    const h = fakeTc({ bridges: /^hlg\d+$/, sandboxes: dockerSandboxes(fake) });
    const s = createShaper({ runner: h.runner, netnsIdentity: h.identity });
    const tg = shapingTargetOf((await d.inspectNetwork('hlg-net-7'))!)!;
    expect(tg).toMatchObject({ user: 1001, subnet: '10.213.0.112/28', target: { downMbit: 100, upMbit: 20 } });
    const u = uplinkNetnsOf((await d.inspectContainer(id))!, { seq: 7, user: tg.user, subnet: tg.subnet });
    if (!u.ok) throw new Error(u.problem);
    expect(await s.installDown(tg.target)).toEqual([]);
    expect(await s.installUp(tg.target, u.ns)).toEqual([]);
    expect(await s.check(tg.target, u.ns)).toEqual([]);
    expect(h.qdiscShow('eth0', ino(id)!)).toMatch(/^qdisc htb 1: root/);
    expect(h.qdiscShow('eth0')).toBe(FAKE_NIC_QDISC);
    // stopped (and started again: a new namespace without the tree)
    await d.stopContainer(id, 1);
    expect((await s.checkUp(tg.target, u.ns)).join('\n')).toMatch(/ENOENT/);
    await d.startContainer(id);
    const again = uplinkNetnsOf((await d.inspectContainer(id))!, { seq: 7, user: tg.user, subnet: tg.subnet });
    if (!again.ok) throw new Error(again.problem);
    expect(again.ns.path).not.toBe(u.ns.path);
    expect(await s.checkUp(tg.target, again.ns)).toEqual(['eth0 of hlg-ws-7 (uplink): no htb root 1: (default 20)']);
    expect(h.qdiscShow('eth0')).toBe(FAKE_NIC_QDISC);
  });
});
