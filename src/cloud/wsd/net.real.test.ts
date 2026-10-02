/**
 * Opt-in: a workspace's network on the real host (spec §13.11, HALUGRAPH_TEST_NET=1; ornio only, with the owner's
 * approval, as a member of the docker group). Needs halugraph-workspace:<version>; labelled and removed afterwards.
 *
 *   - a workspace reaches GitHub and npm;
 *   - *(spec §13.4)* the resolvers answer for `firewall.extra_blocked_hosts` (HALUGRAPH_TEST_BLOCKED_HOSTS, default
 *     fg.nilware.io,tkd.nilware.io) through `createBlockedHosts`, as wsd asks them (the host's resolver and docker.dns);
 *   - *(root; after the deploy, with wsd running on that cloud.yaml)* every current address of those names is in
 *     `HLG-HOSTS` and nothing else is (`hostsChainProblems`), `HLG-FWD` jumps there first (above its ESTABLISHED
 *     return), and a workspace cannot connect to any of them;
 *   - *(root: tc and the IFB need CAP_NET_ADMIN)* the bandwidth caps of spec §13.4 Resources on a real bridge: wsd's
 *     parser reads this host's `tc` (install, then check clean; with HALUGRAPH_TEST_TC_CAPTURE=<file> the raw `tc` /
 *     `ip` output is written there, for shaping.test.ts's fixture), a test workspace network capped at 20 / 10 Mbit/s,
 *     measured through the bridge from another host address (capped, both directions) and from the bridge's own address
 *     (the host ↔ workspace traffic: not capped).
 */
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createBlockedHosts, systemResolve4 } from './blockedHosts';
import { allocateSubnet, formatIpv4, LABEL_TEST, parseCidr, workspaceBridgeName, workspaceContainerSpec, workspaceNetworkName, workspaceNetworkSpec, type ContainerSpec, type DockerClient } from './docker';
import { everyHostIpv4, hostsChainProblems, listedRules } from './firewall';
import { groupFile, passwdFile } from './passwd';
import { execRunner } from './runner';
import { createShaper, workspaceIfbName, type ShapingTarget } from './shaping';
import { newRunId, realDocker, realSkipReason, removeLabelled, runToEnd, testImageVersion, testSeq } from './testReal';

const reason = realSkipReason('HALUGRAPH_TEST_NET');
const notRoot = process.getuid?.() === 0 ? null : 'not root (tc, the IFB and iptables -S need CAP_NET_ADMIN)';
const BLOCKED = (process.env.HALUGRAPH_TEST_BLOCKED_HOSTS ?? 'fg.nilware.io,tkd.nilware.io').split(',').map((s) => s.trim()).filter(Boolean);
const DNS = ['1.1.1.1', '9.9.9.9'];
/** The blocked names as wsd asks them: the host's resolver and each of docker.dns (ornio's), never those servers. */
const asWsd = (stateFile: string) =>
  createBlockedHosts({ names: BLOCKED, subnetPool: '10.213.0.0/16', resolve4: systemResolve4(), extraResolvers: DNS.map((ip) => ({ via: ip, resolve4: systemResolve4([ip]) })), neverBlock: DNS, stateFile, clock: { now: () => Date.now() } });

describe.skipIf(reason !== null)(`a workspace's network on the real host${reason ? ` — skipped: ${reason}` : ''}`, () => {
  let docker: DockerClient;
  let runId: string;
  let dir: string;
  const shapedSeqs: number[] = [];
  beforeAll(async () => {
    docker = realDocker();
    runId = newRunId();
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-real-net-'));
  });
  afterAll(async () => {
    await removeLabelled(docker, runId);
    for (const seq of shapedSeqs) await createShaper({ runner: execRunner() }).remove(seq);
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

  it.skipIf(notRoot !== null)(`the bandwidth caps on a real bridge: capped both ways through tc + IFB, the host ↔ workspace traffic not${notRoot ? ` — skipped: ${notRoot}` : ''}`, async () => {
    const DOWN = 20;
    const UP = 10;
    const N = 4 * 1024 * 1024;
    const { seq, subnet, spec } = await workspace(2, { netDownMbit: DOWN, netUpMbit: UP });
    shapedSeqs.push(seq);
    const bridgeAddress = formatIpv4(parseCidr(subnet)!.base + 1);
    const target: ShapingTarget = { seq, bridge: workspaceBridgeName(seq), ifb: workspaceIfbName(seq), hostAddress: bridgeAddress, downMbit: DOWN, upMbit: UP };
    const shaper = createShaper({ runner: execRunner() });
    expect(await shaper.install(target)).toEqual([]);
    expect(await shaper.check(target)).toEqual([]);
    // the raw output, for shaping.test.ts's fixture (spec §13.11 open items)
    if (process.env.HALUGRAPH_TEST_TC_CAPTURE) {
      const r = execRunner();
      const out = async (file: string, args: string[]) => (await r.run(file, args)).stdout;
      const captured = {
        tc: await out('tc', ['-V']),
        qdisc: await out('tc', ['qdisc', 'show', 'dev', target.bridge]),
        class: await out('tc', ['class', 'show', 'dev', target.bridge]),
        filter: await out('tc', ['filter', 'show', 'dev', target.bridge, 'parent', '1:']),
        ingress: await out('tc', ['filter', 'show', 'dev', target.bridge, 'parent', 'ffff:']),
        ifbLink: await out('ip', ['-o', 'link', 'show', 'dev', target.ifb]),
        ifbQdisc: await out('tc', ['qdisc', 'show', 'dev', target.ifb]),
        ifbClass: await out('tc', ['class', 'show', 'dev', target.ifb]),
        ifbFilter: await out('tc', ['filter', 'show', 'dev', target.ifb, 'parent', '1:']),
      };
      await fsp.writeFile(process.env.HALUGRAPH_TEST_TC_CAPTURE, JSON.stringify({ target, captured }, null, 2));
    }
    // the workspace: a sink on 7070 (the host sends into it: downlink) and a source on 7071 (it sends N bytes: uplink)
    spec.Cmd = [
      'node',
      '-e',
      `const net=require('net');const N=${N};net.createServer(s=>{s.resume();s.on('end',()=>s.end())}).listen(7070,'0.0.0.0');` +
        `net.createServer(s=>{let left=N;const c=Buffer.alloc(65536);const pump=()=>{while(left>0){const n=Math.min(left,c.length);left-=n;if(!s.write(c.subarray(0,n)))return s.once('drain',pump)}s.end()};pump()}).listen(7071,'0.0.0.0');setInterval(()=>{},1e6)`,
    ];
    const id = await docker.createContainer(`hlg-ws-${seq}`, spec);
    await docker.startContainer(id);
    const ip = (await docker.inspectContainer(id))?.NetworkSettings?.Networks?.[workspaceNetworkName(seq)]?.IPAddress ?? '';
    expect(ip).toMatch(/^10\.213\./);
    await new Promise((r) => setTimeout(r, 1500));
    /** Mbit/s of sending N bytes into the workspace (download) or reading N from it (upload), from `localAddress`. */
    const measure = (port: number, localAddress?: string) =>
      new Promise<number>((resolve, reject) => {
        const t0 = process.hrtime.bigint();
        const s = net.connect({ host: ip, port, ...(localAddress ? { localAddress } : {}) });
        s.on('error', reject);
        s.on('close', () => resolve((N * 8) / 1e6 / (Number(process.hrtime.bigint() - t0) / 1e9)));
        if (port === 7070) {
          s.on('connect', () => s.end(Buffer.alloc(N)));
          s.resume();
        } else s.resume();
      });
    // another address of the host (its LAN address): not the bridge's, so capped
    const other = everyHostIpv4().find((a) => a !== bridgeAddress);
    expect(other, 'a host IPv4 address other than the bridge').toBeDefined();
    const down = await measure(7070, other);
    const up = await measure(7071, other);
    expect(down, `downlink ${down.toFixed(1)} Mbit/s`).toBeLessThan(DOWN * 1.25);
    expect(down, `downlink ${down.toFixed(1)} Mbit/s`).toBeGreaterThan(DOWN * 0.5);
    expect(up, `uplink ${up.toFixed(1)} Mbit/s`).toBeLessThan(UP * 1.25);
    expect(up, `uplink ${up.toFixed(1)} Mbit/s`).toBeGreaterThan(UP * 0.5);
    // from the bridge's own address (what the gateway and the supervisor's proxy use): the unlimited class
    const exemptDown = await measure(7070);
    const exemptUp = await measure(7071);
    expect(exemptDown, `host → workspace ${exemptDown.toFixed(1)} Mbit/s`).toBeGreaterThan(DOWN * 3);
    expect(exemptUp, `workspace → host ${exemptUp.toFixed(1)} Mbit/s`).toBeGreaterThan(UP * 3);
    // what an operator reads on ornio (runbook): tc -s qdisc show dev hlg<n> / hlgup<n>
    const stats = await execRunner().run('tc', ['-s', 'qdisc', 'show', 'dev', target.bridge]);
    expect(stats.stdout).toMatch(/qdisc htb 1: root/);
    await docker.removeContainer(id);
  }, 120_000);
});
