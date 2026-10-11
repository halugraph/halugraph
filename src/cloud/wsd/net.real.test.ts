/**
 * Opt-in: a workspace's network on the real host (spec §13.11, HALUGRAPH_TEST_NET=1; ornio only, with the owner's
 * approval, as a member of the docker group). Needs halugraph-workspace:<version>; labelled and removed afterwards.
 * Its containers run with `runtime: runc` (ornio's `docker.runtime`; the uplink cap needs runc, spec §13.4).
 *
 *   - a workspace reaches GitHub and npm;
 *   - *(spec §13.4)* the resolvers answer for `firewall.extra_blocked_hosts` (HALUGRAPH_TEST_BLOCKED_HOSTS, default
 *     fg.nilware.io,tkd.nilware.io) through `createBlockedHosts`, as wsd asks them (the host's resolver and docker.dns);
 *   - *(root; after the deploy, with wsd running on that cloud.yaml)* every current address of those names is in
 *     `HLG-HOSTS` and nothing else is (`hostsChainProblems`), `HLG-FWD` jumps there first (above its ESTABLISHED
 *     return), and a workspace cannot connect to any of them;
 *   - *(root: tc and nsenter need CAP_NET_ADMIN / CAP_SYS_ADMIN)* the bandwidth caps of spec §13.4 on a real
 *     workspace: the downlink on its bridge, the uplink on its container's `eth0` inside the container's network
 *     namespace (Docker's SandboxKey — the one place `SANDBOX_KEY_RE` meets a real Docker —, the netns proof). Every
 *     command goes through `guardedNetRunner` (testReal.ts): nothing of this run can change the host's own interfaces,
 *     and the guard refused nothing. Measured at 60 Mbit/s down / 20 up from another host address (within 0.7–1.15 ×
 *     each cap: a swapped tree, down ≈ 20 and up ≈ 60, fails both) and from the bridge's own address (the host ↔
 *     workspace traffic: more than 3 × each cap), every number logged. The proof's refusals on the real kernel, read-only:
 *     the host's namespace, another address of the /28, an extra link up inside the namespace, a second container on
 *     the network. The workspace's own attempt to delete its qdisc (RTM_DELQDISC) gets EPERM, and the tree stays. With
 *     HALUGRAPH_TEST_TC_CAPTURE=<file> the raw `tc` / `ip` output of the bridge and of the namespace is written there,
 *     for shaping.test.ts's fixtures.
 *
 *   sudo -E HALUGRAPH_TEST_NET=1 HALUGRAPH_TEST_TC_CAPTURE=/tmp/tc.json npx vitest run src/cloud/wsd/net.real.test.ts
 */
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createBlockedHosts, systemResolve4 } from './blockedHosts';
import { allocateSubnet, formatIpv4, LABEL_TEST, parseCidr, workspaceBridgeName, workspaceContainerName, workspaceContainerSpec, workspaceNetworkSpec, type ContainerSpec, type DockerClient } from './docker';
import { everyHostIpv4, hostsChainProblems, listedRules } from './firewall';
import { groupFile, passwdFile } from './passwd';
import { describeFailure, execRunner, type CommandRunner } from './runner';
import { createShaper, netnsProblems, realNetnsIdentity, SANDBOX_KEY_RE, uplinkNetnsOf, UPLINK_DEV, type ShapingTarget } from './shaping';
import { guardedNetRunner, newRunId, realDocker, realSkipReason, removeLabelled, runToEnd, testImageVersion, testSeq } from './testReal';

const reason = realSkipReason('HALUGRAPH_TEST_NET');
const notRoot = process.getuid?.() === 0 ? null : 'not root (tc and iptables -S need CAP_NET_ADMIN, nsenter into a container\'s namespace CAP_SYS_ADMIN)';
const BLOCKED = (process.env.HALUGRAPH_TEST_BLOCKED_HOSTS ?? 'fg.nilware.io,tkd.nilware.io').split(',').map((s) => s.trim()).filter(Boolean);
const DNS = ['1.1.1.1', '9.9.9.9'];
/** The blocked names as wsd asks them: the host's resolver and each of docker.dns (ornio's), never those servers. */
const asWsd = (stateFile: string) =>
  createBlockedHosts({ names: BLOCKED, subnetPool: '10.213.0.0/16', resolve4: systemResolve4(), extraResolvers: DNS.map((ip) => ({ via: ip, resolve4: systemResolve4([ip]) })), neverBlock: DNS, stateFile, clock: { now: () => Date.now() } });

/**
 * D1 for real (spec §13.4 Network speed): the workspace asks the kernel to delete its own root qdisc (RTM_DELQDISC over
 * rtnetlink, which an unprivileged process may open) and prints the kernel's answer — without CAP_NET_ADMIN, EPERM.
 * The image has python3 and no iproute2.
 */
const DELQDISC_PY = `import socket, struct, sys, os
dev = sys.argv[1] if len(sys.argv) > 1 else 'eth0'
idx = socket.if_nametoindex(dev)
s = socket.socket(socket.AF_NETLINK, socket.SOCK_RAW, socket.NETLINK_ROUTE)
s.bind((0, 0))
RTM_DELQDISC, NLM_F_REQUEST, NLM_F_ACK = 37, 1, 4
tcm = struct.pack('=BxxxiIII', socket.AF_UNSPEC, idx, 0, 0xFFFFFFFF, 0)
msg = struct.pack('=IHHII', 16 + len(tcm), RTM_DELQDISC, NLM_F_REQUEST | NLM_F_ACK, 1, 0) + tcm
s.send(msg)
r = s.recv(4096)
ln, typ, fl, seq, pid = struct.unpack('=IHHII', r[:16])
err = struct.unpack('=i', r[16:20])[0] if typ == 2 else None
print(f'delqdisc {dev}: ' + ('ok' if err == 0 else os.strerror(-err) if err else f'type {typ}'))
`;

describe.skipIf(reason !== null)(`a workspace's network on the real host${reason ? ` — skipped: ${reason}` : ''}`, () => {
  let docker: DockerClient;
  let runId: string;
  let dir: string;
  beforeAll(async () => {
    docker = realDocker();
    runId = newRunId();
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-real-net-'));
  });
  afterAll(async () => {
    // the bridge's tree goes with the test network, the uplink's with the container's namespace: nothing else to remove
    await removeLabelled(docker, runId);
    await fsp.rm(dir, { recursive: true, force: true });
  });

  /** A test workspace network (optionally with caps in its labels) and the container options of a workspace. */
  async function workspace(k: number, caps: { netDownMbit?: number; netUpMbit?: number } = {}): Promise<{ seq: number; subnet: string; spec: ContainerSpec }> {
    const seq = testSeq(k);
    const uid = 2_000_000 + seq;
    const used = (await docker.listNetworks()).flatMap((n) => (n.IPAM?.Config ?? []).map((c) => c.Subnet ?? '')).filter(Boolean);
    const subnet = allocateSubnet('10.213.0.0/16', used, seq)!;
    await docker.createNetwork(workspaceNetworkSpec({ seq, user: seq, subnet, extraLabels: { [LABEL_TEST]: runId }, ...caps }));
    const run = path.join(dir, `run-${seq}`);
    await fsp.mkdir(path.join(dir, `home-${seq}`), { recursive: true });
    await fsp.mkdir(run, { recursive: true });
    await fsp.writeFile(path.join(run, 'passwd'), passwdFile(uid, 'realtest'));
    await fsp.writeFile(path.join(run, 'group'), groupFile(uid, 'realtest'));
    const spec = workspaceContainerSpec({
      seq,
      user: seq,
      login: 'realtest',
      uid,
      maxRunningProjects: 1,
      version: testImageVersion(),
      runtime: 'runc',
      slice: 'halugraph-ws.slice',
      dns: ['1.1.1.1', '9.9.9.9'],
      cpus: 1,
      memoryBytes: 512 * 1024 * 1024,
      pids: 256,
      tmpBytes: 64 * 1024 * 1024,
      homeSource: path.join(dir, `home-${seq}`),
      runSource: run,
      extraLabels: { [LABEL_TEST]: runId },
    });
    return { seq, subnet, spec };
  }

  it('GitHub and npm answer from inside a workspace', async () => {
    const { seq, spec } = await workspace(0);
    spec.Cmd = [
      'node',
      '-e',
      `Promise.all(['https://api.github.com/','https://registry.npmjs.org/-/ping','https://github.com/'].map(u=>fetch(u,{headers:{'user-agent':'halugraph-test'}}).then(r=>u+' '+r.status,e=>u+' '+e.message))).then(l=>console.log(l.join('\\n')))`,
    ];
    const r = await runToEnd(docker, `hlg-ws-${seq}`, spec, { timeoutMs: 60_000 });
    expect(r.stdout).toMatch(/^https:\/\/api\.github\.com\/ 200$/m);
    expect(r.stdout).toMatch(/^https:\/\/registry\.npmjs\.org\/-\/ping 200$/m);
    expect(r.stdout).toMatch(/^https:\/\/github\.com\/ 200$/m);
  });

  it(`the resolvers answer for the blocked names (${BLOCKED.join(', ')}) as wsd asks them: public IPv4 addresses, every resolver answering`, async () => {
    const hosts = asWsd(path.join(dir, 'wsd-blocked-hosts.json'));
    await hosts.load();
    await hosts.refresh();
    for (const row of hosts.report()) {
      // an `error` on an ok row: a resolver failed while another answered; `ignored`: e.g. the router's LAN address
      // for its own name (the union still blocks the public one) — printed for the open items of spec §13.11
      expect(row, JSON.stringify(row)).toMatchObject({ status: 'ok' });
      expect(row.error, JSON.stringify(row)).toBeUndefined();
      expect(row.addresses.length, row.name).toBeGreaterThan(0);
      expect(row.capped, row.name).toBeUndefined();
      if (row.ignored) console.log(`${row.name}: ignores ${row.ignored.join(', ')}`);
    }
  });

  it.skipIf(notRoot !== null)(`a workspace cannot connect to any current address of the blocked names (wsd's HLG-HOSTS; after the deploy)${notRoot ? ` — skipped: ${notRoot}` : ''}`, async () => {
    const hosts = asWsd(path.join(dir, 'wsd-blocked-hosts-2.json'));
    await hosts.refresh();
    const addresses = hosts.addresses();
    expect(addresses.length).toBeGreaterThan(0);
    const runner = execRunner();
    const chain = await runner.run('iptables', ['-w', '5', '-S', 'HLG-HOSTS']);
    expect(chain.code, `iptables -S HLG-HOSTS: ${chain.stderr} (is wsd running with firewall.extra_blocked_hosts?)`).toBe(0);
    for (const a of addresses) expect(chain.stdout, a).toContain(`-A HLG-HOSTS -d ${a}/32 -j DROP`);
    // the chain as wsd's check reads it on this host's iptables: every drop once, the RETURN last, nothing else (an
    // address that moved within the last 10 min may still be listed: wsd keeps it that long)
    expect(hostsChainProblems(listedRules('HLG-HOSTS', chain.stdout), addresses).filter((p) => !/not a current address/.test(p))).toEqual([]);
    // first in HLG-FWD, above the ESTABLISHED return: a connection opened before an address was blocked is cut too
    const fwd = await runner.run('iptables', ['-w', '5', '-S', 'HLG-FWD']);
    expect(listedRules('HLG-FWD', fwd.stdout)[0]).toBe('-A HLG-FWD -j HLG-HOSTS');
    expect(listedRules('HLG-FWD', fwd.stdout).at(-1)).toBe('-A HLG-FWD -j RETURN');
    const { seq, spec } = await workspace(1);
    const probe = (host: string, port: number) => `new Promise(r=>{const s=require('net').connect({host:'${host}',port:${port},timeout:3000});s.on('connect',()=>{s.destroy();r('${host}:${port} open')});s.on('timeout',()=>{s.destroy();r('${host}:${port} blocked')});s.on('error',e=>r('${host}:${port} '+e.code))})`;
    spec.Cmd = ['node', '-e', `Promise.all([${[...addresses.flatMap((a) => [probe(a, 443), probe(a, 80)]), probe('140.82.112.5', 443)].join(',')}]).then(l=>console.log(l.join('\\n')))`];
    const r = await runToEnd(docker, `hlg-ws-${seq}`, spec, { timeoutMs: 60_000 });
    for (const a of addresses) {
      expect(r.stdout, a).not.toMatch(new RegExp(`^${a.replace(/\./g, '\\.')}:(443|80) open$`, 'm'));
      expect(r.stdout, a).toMatch(new RegExp(`^${a.replace(/\./g, '\\.')}:443 `, 'm'));
    }
  });

  it.skipIf(notRoot !== null)(`capped both ways (the bridge, the container's eth0), the host ↔ workspace traffic not${notRoot ? ` — skipped: ${notRoot}` : ''}`, async () => {
    const DOWN = 60;
    const UP = 20;
    /** Each about 3.4 s at its cap. */
    const N_DOWN = 24 * 1024 * 1024;
    const N_UP = 8 * 1024 * 1024;
    const { seq, subnet, spec } = await workspace(2, { netDownMbit: DOWN, netUpMbit: UP });
    const base = parseCidr(subnet)!.base;
    const bridgeAddress = formatIpv4(base + 1);
    const t: ShapingTarget = { seq, bridge: workspaceBridgeName(seq), hostAddress: bridgeAddress, downMbit: DOWN, upMbit: UP };
    // every command of this test goes through the guard; `ran` lists those it passed to the real runner. No namespace
    // is allowed until the container runs and Docker named its key.
    let key: string | null = null;
    const ran: string[] = [];
    const exec = execRunner();
    const recorded: CommandRunner = {
      run(file, args, o) {
        ran.push([file, ...args].join(' '));
        return exec.run(file, args, o);
      },
    };
    const runner = guardedNetRunner(recorded, { bridge: t.bridge, netns: () => key });
    const shaper = createShaper({ runner });
    /** A command through the guard that must succeed → its stdout. */
    const sh = async (file: 'tc' | 'ip' | 'nsenter', args: string[]) => {
      const r = await runner.run(file, args, { timeoutMs: 15_000 });
      if (r.code !== 0) throw new Error(describeFailure(file, args, r));
      return r.stdout;
    };
    const inNs = (file: 'tc' | 'ip', args: string[]) => sh('nsenter', [`--net=${key}`, file, ...args]);
    /** `check` until it answers `want` (Docker tears an endpoint down as it removes a container), at most 10 s. */
    const checkSettles = async (ns: Parameters<typeof shaper.check>[1], want: string[]) => {
      let last: string[] = [];
      for (let i = 0; i < 50; i++) {
        last = await shaper.check(t, ns);
        if (JSON.stringify(last) === JSON.stringify(want)) break;
        await new Promise((r) => setTimeout(r, 200));
      }
      return last;
    };

    // 1. the downlink on the bridge, before the container exists (as wsd does)
    const downProblems = await shaper.installDown(t);

    // 2. the workspace: a sink on 7070 (the host sends into it: downlink), a source of N_UP on 7071 (uplink), and on
    //    7072 its own attempt to delete eth0's qdisc (D1), answered with the kernel's reply
    spec.Cmd = [
      'node',
      '-e',
      `const net=require('net');const cp=require('child_process');const N=${N_UP};const PY=${JSON.stringify(DELQDISC_PY)};` +
        `net.createServer(s=>{s.on('error',()=>{});s.resume();s.on('end',()=>s.end())}).listen(7070,'0.0.0.0');` +
        `net.createServer(s=>{s.on('error',()=>{});let left=N;const c=Buffer.alloc(65536);const pump=()=>{while(left>0){const n=Math.min(left,c.length);left-=n;if(!s.write(c.subarray(0,n)))return s.once('drain',pump)}s.end()};pump()}).listen(7071,'0.0.0.0');` +
        `net.createServer(s=>{s.on('error',()=>{});cp.execFile('python3',['-I','-c',PY,'${UPLINK_DEV}'],{timeout:15000},(e,o,er)=>s.end(String(o)+String(er)+(e&&!o?String(e.message):'')))}).listen(7072,'0.0.0.0');` +
        `setInterval(()=>{},1e6)`,
    ];

    // 3. create → start → inspect: Docker's SandboxKey has the shape the shaper accepts (the only check of
    //    SANDBOX_KEY_RE against a real Docker)
    const id = await docker.createContainer(workspaceContainerName(seq), spec);
    await docker.startContainer(id);
    const info = await docker.inspectContainer(id);
    const sandboxKey = info?.NetworkSettings?.SandboxKey ?? '';
    console.log(`${workspaceContainerName(seq)}: SandboxKey ${JSON.stringify(sandboxKey)}`);
    expect(sandboxKey).toMatch(SANDBOX_KEY_RE);
    key = sandboxKey;

    // 4. the namespace from Docker's inspect (P1), the uplink inside it, then the check of both directions
    const of = uplinkNetnsOf(info!, { seq, user: seq, subnet, test: runId });
    if (!of.ok) throw new Error(of.problem);
    const ns = of.ns;
    const upProblems = await shaper.installUp(t, ns);
    // the raw output first (for shaping.test.ts's fixtures, spec §13.11 open items): written even when wsd's parser
    // disagrees with this host's iproute2 — which is when it is needed
    if (process.env.HALUGRAPH_TEST_TC_CAPTURE) {
      const out = async (file: 'tc' | 'ip' | 'nsenter', args: string[]) => (await runner.run(file, args, { timeoutMs: 15_000 })).stdout;
      const inside = (file: 'tc' | 'ip', args: string[]) => out('nsenter', [`--net=${key}`, file, ...args]);
      const captured = {
        tc: await out('tc', ['-V']),
        ip: await out('ip', ['-V']),
        qdisc: await out('tc', ['qdisc', 'show', 'dev', t.bridge]),
        class: await out('tc', ['class', 'show', 'dev', t.bridge]),
        filter: await out('tc', ['filter', 'show', 'dev', t.bridge, 'parent', '1:']),
        uplinkQdisc: await inside('tc', ['qdisc', 'show', 'dev', UPLINK_DEV]),
        uplinkClass: await inside('tc', ['class', 'show', 'dev', UPLINK_DEV]),
        uplinkFilter: await inside('tc', ['filter', 'show', 'dev', UPLINK_DEV, 'parent', '1:']),
        addr: await inside('ip', ['-j', 'addr', 'show']),
        master: await out('ip', ['-j', 'link', 'show', 'master', t.bridge]),
      };
      await fsp.writeFile(process.env.HALUGRAPH_TEST_TC_CAPTURE, JSON.stringify({ target: t, ns, captured }, null, 2));
    }
    expect(downProblems).toEqual([]);
    expect(upProblems).toEqual([]);
    expect(await shaper.check(t, ns)).toEqual([]);

    // 5. the proof's refusals on the real kernel, read-only
    //    (a) its kernel side: Docker's key is a bind mount on nsfs (self's device), another namespace than this
    //        process's and init's; the host's own namespace is refused (P2d)
    const known = async (p: string) => {
      const v = await realNetnsIdentity(p);
      if ('error' in v) throw new Error(`stat ${p}: ${v.error}`);
      return v;
    };
    const [self, init, file] = [await known('/proc/self/ns/net'), await known('/proc/1/ns/net'), await known(key)];
    console.log(`namespaces: self ${self.dev}:${self.ino}, init ${init.dev}:${init.ino}, ${key} ${file.dev}:${file.ino}`);
    expect(file.dev).toBe(self.dev);
    expect(file.ino).not.toBe(self.ino);
    expect(file.ino).not.toBe(init.ino);
    expect(netnsProblems(t, { path: '/proc/1/ns/net', address: ns.address }, { self, init, file: init, links: null, ports: null })).toEqual([
      expect.stringMatching(/this host's own network namespace/),
    ]);
    //    (b) a path not of Docker's shape is refused before any command — the guard saw nothing
    let mark = ran.length;
    const refusedBefore = runner.refused.length;
    await expect(shaper.installUp(t, { path: '/proc/1/ns/net', address: ns.address })).rejects.toThrow(/SandboxKey|netns/);
    expect(ran.slice(mark)).toEqual([]);
    expect(runner.refused.length).toBe(refusedBefore);
    //    (c) another host address of the /28: P4 refuses before any tree is read inside
    const another = [base + 14, base + 13].map(formatIpv4).find((a) => a !== ns.address)!;
    mark = ran.length;
    expect(await shaper.check(t, { ...ns, address: another })).toEqual([expect.stringMatching(/not exactly/)]);
    expect(ran.slice(mark).filter((l) => l.startsWith(`nsenter --net=${key} tc `))).toEqual([]);
    //    (d) a second link up inside the namespace: a veth pair there, living and dying with it (nothing on the host)
    try {
      await inNs('ip', ['link', 'add', 'hlgx0', 'type', 'veth', 'peer', 'name', 'hlgx1']);
      await inNs('ip', ['link', 'set', 'hlgx0', 'up']);
      expect(await shaper.check(t, ns)).toEqual([expect.stringMatching(/hlgx0 .* is up/)]);
    } finally {
      await runner.run('nsenter', [`--net=${key}`, 'ip', 'link', 'del', 'hlgx0'], { timeoutMs: 15_000 });
    }
    expect(await shaper.check(t, ns)).toEqual([]);
    //    (e) a second container on the workspace network (test-labelled: removeLabelled catches a killed run)
    let second: string | null = null;
    try {
      second = await docker.createContainer(`${workspaceContainerName(seq)}-second`, { ...spec, Cmd: ['sleep', '600'] });
      await docker.startContainer(second);
      expect(await shaper.check(t, ns)).toEqual([expect.stringMatching(/has 2 ports/)]);
    } finally {
      if (second) await docker.removeContainer(second);
    }
    expect(await checkSettles(ns, [])).toEqual([]);
    expect(runner.refused).toEqual([]);

    // 6. measured: from another address of the host (its LAN address: capped both ways) and from the bridge's own
    //    address (what the gateway and the supervisor's proxy use: the unlimited class both ways)
    const ip = ns.address;
    for (let i = 0; ; i++) {
      const up = await new Promise<boolean>((resolve) => {
        const s = net.connect({ host: ip, port: 7070 });
        s.on('connect', () => {
          s.destroy();
          resolve(true);
        });
        s.on('error', () => resolve(false));
      });
      if (up) break;
      if (i >= 100) throw new Error(`the workspace's program does not listen on ${ip}:7070`);
      await new Promise((r) => setTimeout(r, 200));
    }
    /** Mbit/s of sending `bytes` into the workspace (7070, download) or reading them from it (7071, upload), from `localAddress`. */
    const measure = (port: 7070 | 7071, bytes: number, localAddress?: string) =>
      new Promise<number>((resolve, reject) => {
        const t0 = process.hrtime.bigint();
        let got = 0;
        const s = net.connect({ host: ip, port, ...(localAddress ? { localAddress } : {}) });
        s.on('error', reject);
        s.on('data', (d: Buffer) => (got += d.length));
        s.on('close', () => {
          if (port === 7071 && got !== bytes) return reject(new Error(`read ${got} of ${bytes} bytes from ${ip}:7071`));
          resolve((bytes * 8) / 1e6 / (Number(process.hrtime.bigint() - t0) / 1e9));
        });
        if (port === 7070) s.on('connect', () => s.end(Buffer.alloc(bytes)));
      });
    const other = everyHostIpv4().find((a) => a !== bridgeAddress);
    expect(other, 'a host IPv4 address other than the bridge').toBeDefined();
    const down = await measure(7070, N_DOWN, other);
    const up = await measure(7071, N_UP, other);
    const exemptDown = await measure(7070, N_DOWN);
    const exemptUp = await measure(7071, N_UP);
    console.log(
      [
        `downlink from ${other}: ${down.toFixed(1)} Mbit/s (cap ${DOWN}, window ${(DOWN * 0.7).toFixed(1)}–${(DOWN * 1.15).toFixed(1)})`,
        `uplink to ${other}: ${up.toFixed(1)} Mbit/s (cap ${UP}, window ${(UP * 0.7).toFixed(1)}–${(UP * 1.15).toFixed(1)})`,
        `host → workspace from ${bridgeAddress}: ${exemptDown.toFixed(1)} Mbit/s (more than ${DOWN * 3})`,
        `workspace → host to ${bridgeAddress}: ${exemptUp.toFixed(1)} Mbit/s (more than ${UP * 3})`,
      ].join('\n'),
    );
    // within 0.7–1.15 × each cap: a tree on the wrong device (down ≈ 20 < 42, up ≈ 60 > 23) fails both
    expect(down, `downlink ${down.toFixed(1)} Mbit/s`).toBeGreaterThan(DOWN * 0.7);
    expect(down, `downlink ${down.toFixed(1)} Mbit/s`).toBeLessThan(DOWN * 1.15);
    expect(up, `uplink ${up.toFixed(1)} Mbit/s`).toBeGreaterThan(UP * 0.7);
    expect(up, `uplink ${up.toFixed(1)} Mbit/s`).toBeLessThan(UP * 1.15);
    expect(exemptDown, `host → workspace ${exemptDown.toFixed(1)} Mbit/s`).toBeGreaterThan(DOWN * 3);
    expect(exemptUp, `workspace → host ${exemptUp.toFixed(1)} Mbit/s`).toBeGreaterThan(UP * 3);

    // 7. D1 for real: the workspace cannot delete its own qdisc (no CAP_NET_ADMIN), and the tree is still in place
    const d1 = await new Promise<string>((resolve, reject) => {
      let text = '';
      const s = net.connect({ host: ip, port: 7072 });
      s.setEncoding('utf8');
      s.on('data', (d: string) => (text += d));
      s.on('error', reject);
      s.on('close', () => resolve(text));
    });
    console.log(`the workspace's own RTM_DELQDISC: ${d1.trim()}`);
    expect(d1).toMatch(/Operation not permitted/);
    expect(await shaper.check(t, ns)).toEqual([]);

    // 8. what an operator reads on ornio (runbook): the counters of both trees, the uplink's through nsenter
    expect(await inNs('tc', ['-s', 'qdisc', 'show', 'dev', UPLINK_DEV])).toMatch(/qdisc htb 1: root[\s\S]*Sent \d+ bytes/);
    expect(await sh('tc', ['-s', 'qdisc', 'show', 'dev', t.bridge])).toMatch(/qdisc htb 1: root[\s\S]*Sent \d+ bytes/);
    expect(runner.refused).toEqual([]);
    await docker.removeContainer(id);
  }, 180_000);
});
