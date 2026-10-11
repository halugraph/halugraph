import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { LABEL_NET_DOWN, LABEL_NET_UP, LABEL_SEQ, LABEL_TEST, LABEL_VERSION, LABEL_WORKSPACE, workspaceNetworkSpec, type ContainerInspect } from './docker';
import * as mod from './shaping';
import {
  burstBytes,
  createShaper,
  downlinkInstallCommands,
  EXEMPT_MBIT,
  filterKinds,
  bridgeProblems,
  NET_MODULES,
  netnsProblems,
  parseHtbClasses,
  parseIpLinks,
  parseQdiscs,
  parseU32Filters,
  realNetnsIdentity,
  SANDBOX_KEY_RE,
  shapingTargetOf,
  UPLINK_DEV,
  UPLINK_METHOD,
  uplinkInstallCommands,
  uplinkNetnsOf,
  uplinkTreeProblems,
  type NetnsId,
  type ShapingTarget,
  type UplinkNetns,
} from './shaping';
import { FAKE_NIC_QDISC, fakeTc, tcRateText, type FakeSandbox } from './testHost';

const T: ShapingTarget = { seq: 7, bridge: 'hlg7', hostAddress: '10.213.0.113', downMbit: 100, upMbit: 20 };
const K = '/var/run/docker/netns/0123456789ab';
const NS: UplinkNetns = { path: K, address: '10.213.0.114' };
/** Where the uplink's problems are named. */
const W = 'eth0 of hlg-ws-7 (uplink)';
const text = (c: { file: string; args: readonly string[]; mayFail?: boolean }) => `${c.file} ${c.args.join(' ')}${c.mayFail ? '  # may fail' : ''}`;

/**
 * iproute2 6.x's `tc` output for T as installed — written from iproute2's print code (q_htb.c, q_fq_codel.c, f_u32.c),
 * not captured on ornio yet: doctor's probe (`probe:net-limits`) and net.real.test.ts run the same parser against the
 * real `tc` there, and spec §13.11's open items ask for the capture into this fixture. The bridge's tree (downlink).
 */
const REAL = {
  qdisc: `qdisc htb 1: root refcnt 2 r2q 10 default 0x20 direct_packets_stat 0 direct_qlen 1000
qdisc fq_codel 10: parent 1:10 limit 10240p flows 1024 quantum 1514 target 5ms interval 100ms memory_limit 32Mb ecn drop_batch 64
qdisc fq_codel 20: parent 1:20 limit 10240p flows 1024 quantum 1514 target 5ms interval 100ms memory_limit 32Mb ecn drop_batch 64
`,
  class: `class htb 1:10 root leaf 10: prio 0 rate 10Gbit ceil 10Gbit burst 1220Kb cburst 1220Kb
class htb 1:20 root leaf 20: prio 0 rate 100Mbit ceil 100Mbit burst 64Kb cburst 64Kb
`,
  filter: `filter protocol ip pref 1 u32 chain 0
filter protocol ip pref 1 u32 chain 0 fh 800: ht divisor 1
filter protocol ip pref 1 u32 chain 0 fh 800::800 order 2048 key ht 800 bkt 0 flowid 1:10 not_in_hw
  match 0ad50071/ffffffff at 12
`,
};
/** The same tree on the container's eth0 (uplink, 20 Mbit/s): its filter matches the destination (offset 16). */
const REAL_UP = {
  qdisc: REAL.qdisc,
  class: REAL.class.replace('100Mbit ceil 100Mbit', '20Mbit ceil 20Mbit'),
  filter: REAL.filter.replace('at 12', 'at 16'),
};
/** An ingress / clsact qdisc row (tc's q_ingress.c prints the dashes; clsact prints no options). */
const INGRESS_ROW = 'qdisc ingress ffff: parent ffff:fff1 ----------------\n';
const CLSACT_ROW = 'qdisc clsact ffff: parent ffff:fff1 \n';

/**
 * iproute2 6.1's `ip -j` output — written from its print code (ip/ipaddress.c `print_linkinfo`, lib/utils.c
 * `print_name_and_link`, `print_addrinfo`), not captured on ornio yet (spec §13.11's open items). A peer in another
 * namespace prints `link_index` + `link_netnsid`; a port prints `master`; a fallback tunnel (IFLA_LINK 0) `"link":null`.
 */
const LO = '{"ifindex":1,"ifname":"lo","flags":["LOOPBACK","UP","LOWER_UP"],"mtu":65536,"qdisc":"noqueue","operstate":"UNKNOWN","group":"default","txqlen":1000,"link_type":"loopback","address":"00:00:00:00:00:00","broadcast":"00:00:00:00:00:00","addr_info":[{"family":"inet","local":"127.0.0.1","prefixlen":8,"scope":"host","label":"lo","valid_life_time":4294967295,"preferred_life_time":4294967295},{"family":"inet6","local":"::1","prefixlen":128,"scope":"host","valid_life_time":4294967295,"preferred_life_time":4294967295}]}';
const ETH0 = '{"ifindex":45,"link_index":46,"ifname":"eth0","flags":["BROADCAST","MULTICAST","UP","LOWER_UP"],"mtu":1500,"qdisc":"noqueue","operstate":"UP","group":"default","link_type":"ether","address":"02:42:0a:d5:00:72","broadcast":"ff:ff:ff:ff:ff:ff","link_netnsid":0,"addr_info":[{"family":"inet","local":"10.213.0.114","prefixlen":28,"broadcast":"10.213.0.127","scope":"global","label":"eth0","valid_life_time":4294967295,"preferred_life_time":4294967295},{"family":"inet6","local":"fe80::42:aff:fed5:72","prefixlen":64,"scope":"link","valid_life_time":4294967295,"preferred_life_time":4294967295}]}';
const TUNL0 = '{"ifindex":2,"link":null,"ifname":"tunl0","flags":["NOARP"],"mtu":1480,"qdisc":"noop","operstate":"DOWN","group":"default","txqlen":1000,"link_type":"ipip","address":"0.0.0.0","broadcast":"0.0.0.0","addr_info":[]}';
const SIT0 = '{"ifindex":3,"link":null,"ifname":"sit0","flags":["NOARP"],"mtu":1480,"qdisc":"noop","operstate":"DOWN","group":"default","txqlen":1000,"link_type":"sit","address":"0.0.0.0","broadcast":"0.0.0.0","addr_info":[]}';
/** `ip -j addr show` inside the container's namespace. */
const NS_ADDR = `[${LO},${ETH0}]\n`;
const NS_ADDR_TUNNELS = `[${LO},${TUNL0},${SIT0},${ETH0}]\n`;
/** `ip -j link show master hlg7` on the host: the container's veth peer. */
const PORT = '{"ifindex":46,"link_index":45,"ifname":"veth5f3a2c1","flags":["BROADCAST","MULTICAST","UP","LOWER_UP"],"mtu":1500,"qdisc":"noqueue","master":"hlg7","operstate":"UP","linkmode":"DEFAULT","group":"default","link_type":"ether","address":"7a:3c:91:0e:5d:22","broadcast":"ff:ff:ff:ff:ff:ff","link_netnsid":3}';
const HOST_PORTS = `[${PORT}]\n`;

describe('per-workspace bandwidth caps: the decisions (spec §13.4 Network speed)', () => {
  it('the uplink is shaped on the egress of the container\'s own eth0 (a real queue, no IFB); the modules either direction needs', () => {
    expect(UPLINK_METHOD).toBe('container-egress');
    expect(UPLINK_DEV).toBe('eth0');
    expect(NET_MODULES).toEqual(['sch_htb', 'sch_fq_codel', 'cls_u32']);
    // the IFB method is gone: no name of an IFB device is exported any more
    expect('workspaceIfbName' in mod).toBe(false);
    expect('shapingInstallCommands' in mod).toBe(false);
    expect('shapingProblems' in mod).toBe(false);
    expect('parseLinkFlags' in mod).toBe(false);
  });

  it("SANDBOX_KEY_RE: only Docker's key of a container with its own namespace (never `default` — the host's —, a /proc path or a relative one)", () => {
    for (const ok of ['/var/run/docker/netns/0123456789ab', '/run/docker/netns/0123456789ab', '/var/run/docker/netns/ffffffffffff']) expect(SANDBOX_KEY_RE.test(ok), ok).toBe(true);
    for (const bad of [
      'default',
      '/var/run/docker/netns/default',
      '',
      '/var/run/docker/netns/0123456789a', // 11 hex
      '/var/run/docker/netns/0123456789abc', // 13 hex
      '/var/run/docker/netns/0123456789AB', // upper case: not libnetwork's
      'var/run/docker/netns/0123456789ab', // relative
      'run/docker/netns/0123456789ab',
      '/var/run/docker/netns/0123456789ab\n', // a trailing newline
      '/proc/1/ns/net',
      '/proc/self/ns/net',
      '/var/run/docker/netns/../0123456789ab',
      '/var/run/docker/netns/0123456789ab/',
      ' /var/run/docker/netns/0123456789ab',
    ]) {
      expect(SANDBOX_KEY_RE.test(bad), JSON.stringify(bad)).toBe(false);
    }
  });

  it('downlinkInstallCommands: exactly these commands on hlg<n> — two deletes (a root, an ingress), then the tree; the host ↔ workspace traffic in an unlimited class', () => {
    expect(downlinkInstallCommands(T).map(text)).toEqual([
      'tc qdisc del dev hlg7 root  # may fail',
      'tc qdisc del dev hlg7 ingress  # may fail',
      'tc qdisc add dev hlg7 root handle 1: htb default 20',
      `tc class add dev hlg7 parent 1: classid 1:10 htb rate ${EXEMPT_MBIT}mbit ceil ${EXEMPT_MBIT}mbit burst 1250000 cburst 1250000 quantum 60000`,
      'tc class add dev hlg7 parent 1: classid 1:20 htb rate 100mbit ceil 100mbit burst 65536 cburst 65536 quantum 60000',
      'tc qdisc add dev hlg7 parent 1:10 handle 10: fq_codel',
      'tc qdisc add dev hlg7 parent 1:20 handle 20: fq_codel',
      'tc filter add dev hlg7 parent 1: protocol ip prio 1 u32 match ip src 10.213.0.113/32 flowid 1:10',
    ]);
    // no downlink cap: the bridge is only cleared (an up-only start; an earlier release's ingress redirect goes too)
    expect(downlinkInstallCommands({ ...T, downMbit: undefined }).map(text)).toEqual(['tc qdisc del dev hlg7 root  # may fail', 'tc qdisc del dev hlg7 ingress  # may fail']);
    expect(downlinkInstallCommands({ ...T, downMbit: undefined, upMbit: undefined }).map(text)).toEqual(['tc qdisc del dev hlg7 root  # may fail', 'tc qdisc del dev hlg7 ingress  # may fail']);
    // nothing of the IFB method
    for (const c of downlinkInstallCommands(T)) expect(text(c)).not.toMatch(/ifb|mirred|ffff:/);
  });

  it('uplinkInstallCommands: the same tree on the container\'s eth0 by destination, each command `nsenter --net=<key> tc …` (one argv word: `--net <key>` would run <key>)', () => {
    const cmds = uplinkInstallCommands(T, NS);
    expect(cmds.map(text)).toEqual([
      `nsenter --net=${K} tc qdisc del dev eth0 root  # may fail`,
      `nsenter --net=${K} tc qdisc add dev eth0 root handle 1: htb default 20`,
      `nsenter --net=${K} tc class add dev eth0 parent 1: classid 1:10 htb rate ${EXEMPT_MBIT}mbit ceil ${EXEMPT_MBIT}mbit burst 1250000 cburst 1250000 quantum 60000`,
      `nsenter --net=${K} tc class add dev eth0 parent 1: classid 1:20 htb rate 20mbit ceil 20mbit burst 65536 cburst 65536 quantum 60000`,
      `nsenter --net=${K} tc qdisc add dev eth0 parent 1:10 handle 10: fq_codel`,
      `nsenter --net=${K} tc qdisc add dev eth0 parent 1:20 handle 20: fq_codel`,
      `nsenter --net=${K} tc filter add dev eth0 parent 1: protocol ip prio 1 u32 match ip dst 10.213.0.113/32 flowid 1:10`,
    ]);
    for (const c of cmds) {
      expect(c.file).toBe('nsenter');
      expect(c.args[0]).toBe(`--net=${K}`);
      expect(c.args[1]).toBe('tc');
      expect(text(c)).not.toMatch(/ifb|mirred|ffff:/);
    }
    expect(cmds[0].mayFail).toBe(true);
    expect(cmds.slice(1).every((c) => !c.mayFail)).toBe(true);
    expect(cmds[cmds.length - 1].args).toContain('dst');
    expect(cmds[cmds.length - 1].args).not.toContain('src');
    // the /run spelling of the key works the same
    expect(uplinkInstallCommands(T, { ...NS, path: '/run/docker/netns/0123456789ab' })[1].args[0]).toBe('--net=/run/docker/netns/0123456789ab');
  });

  it('uplinkInstallCommands throws without an uplink cap, for a key not of Docker\'s shape, and for an address that is not a workspace host of the /28', () => {
    expect(() => uplinkInstallCommands({ ...T, upMbit: undefined }, NS)).toThrow(/uplink/);
    for (const p of ['default', '/var/run/docker/netns/default', '', '/var/run/docker/netns/0123456789a', '/var/run/docker/netns/0123456789abc', '/var/run/docker/netns/0123456789AB', 'var/run/docker/netns/0123456789ab', '/var/run/docker/netns/0123456789ab\n', '/proc/1/ns/net', '/proc/self/ns/net', '/var/run/docker/netns/../0123456789ab']) {
      expect(() => uplinkInstallCommands(T, { ...NS, path: p }), JSON.stringify(p)).toThrow(/SandboxKey/);
    }
    for (const a of ['10.213.0', '10.213.0.114; rm', '010.213.0.114', '10.213.0.130', '10.213.1.114', '10.213.0.113', '10.213.0.112', '10.213.0.127', '']) {
      expect(() => uplinkInstallCommands(T, { ...NS, address: a }), JSON.stringify(a)).toThrow();
    }
    // the hosts of the /28 other than the bridge are fine
    for (const a of ['10.213.0.114', '10.213.0.126']) expect(() => uplinkInstallCommands(T, { ...NS, address: a })).not.toThrow();
  });

  it('burst covers 1 ms of the rate and at least one 64 KiB GSO packet', () => {
    expect(burstBytes(20)).toBe(65536);
    expect(burstBytes(100)).toBe(65536);
    expect(burstBytes(1000)).toBe(125000);
    expect(burstBytes(EXEMPT_MBIT)).toBe(1_250_000);
  });

  it('refuses a target it could not express exactly (never a shell word, never a fractional or huge rate)', () => {
    for (const bad of [{ downMbit: 0 }, { downMbit: 1.5 }, { upMbit: 10_001 }, { hostAddress: '10.213.0.113; rm' }, { bridge: 'eth0' }, { bridge: 'hlg8' }, { seq: 0 }]) {
      expect(() => downlinkInstallCommands({ ...T, ...bad } as ShapingTarget), JSON.stringify(bad)).toThrow();
      expect(() => uplinkInstallCommands({ ...T, ...bad } as ShapingTarget, NS), JSON.stringify(bad)).toThrow();
    }
  });
});

describe('reading tc and ip (iproute2 text and JSON output)', () => {
  it('parses qdiscs (also ingress / clsact rows), HTB classes, u32 filters with their matches and actions', () => {
    expect(parseQdiscs(REAL.qdisc + INGRESS_ROW + CLSACT_ROW)).toEqual([
      { kind: 'htb', handle: '1:', parent: 'root', defaultMinor: '20' },
      { kind: 'fq_codel', handle: '10:', parent: '1:10' },
      { kind: 'fq_codel', handle: '20:', parent: '1:20' },
      { kind: 'ingress', handle: 'ffff:', parent: 'ffff:fff1' },
      { kind: 'clsact', handle: 'ffff:', parent: 'ffff:fff1' },
    ]);
    // older iproute2 prints the default class without 0x
    expect(parseQdiscs('qdisc htb 1: root refcnt 2 r2q 10 default 20 direct_packets_stat 0\n')[0]).toMatchObject({ defaultMinor: '20' });
    expect(parseQdiscs('qdisc noqueue 0: root refcnt 2 \n')).toEqual([{ kind: 'noqueue', handle: '0:', parent: 'root' }]);
    expect(parseHtbClasses(REAL.class)).toEqual([
      { classid: '1:10', rateBits: 10e9, ceilBits: 10e9, leaf: '10:' },
      { classid: '1:20', rateBits: 100e6, ceilBits: 100e6, leaf: '20:' },
    ]);
    expect(parseHtbClasses('class htb 1:20 root prio 0 rate 1500Mbit ceil 2Gbit burst 64Kb cburst 64Kb \n')).toEqual([{ classid: '1:20', rateBits: 1.5e9, ceilBits: 2e9 }]);
    expect(parseU32Filters(REAL.filter)).toEqual([{ flowid: '1:10', matches: ['0ad50071/ffffffff at 12'], actions: [] }]);
    expect(parseU32Filters(REAL_UP.filter)).toEqual([{ flowid: '1:10', matches: ['0ad50071/ffffffff at 16'], actions: [] }]);
    const skbedit = REAL.filter.replace(/\n$/, '\n\taction order 1:  skbedit  priority 1:10 pipe\n\t index 1 ref 1 bind 1\n');
    expect(parseU32Filters(skbedit)[0].actions).toEqual(['skbedit priority 1:10 pipe']);
    // the kinds of filter attached (anything but u32 is not wsd's)
    expect(filterKinds(REAL.filter + 'filter protocol all pref 49152 matchall chain 0 \nfilter protocol all pref 49152 matchall chain 0 handle 0x1 flowid 1:10 \n')).toEqual(['u32', 'matchall']);
    expect(filterKinds('')).toEqual([]);
    expect(parseU32Filters('')).toEqual([]);
  });

  it('tc prints the rates it was given exactly (the fake prints them as iproute2 does)', () => {
    for (const [bits, shown] of [[100e6, '100Mbit'], [50e6, '50Mbit'], [20e6, '20Mbit'], [10e9, '10Gbit'], [1.5e9, '1500Mbit'], [33e6, '33Mbit'], [999e3, '999Kbit']] as const) expect(tcRateText(bits)).toBe(shown);
    for (const mbit of [1, 7, 20, 33, 50, 100, 999, 1000, 1500, 10_000]) expect(parseHtbClasses(`class htb 1:20 root prio 0 rate ${tcRateText(mbit * 1e6)} ceil ${tcRateText(mbit * 1e6)} \n`)[0].rateBits).toBe(mbit * 1e6);
  });

  it("parseIpLinks: the namespace's `ip -j addr show` (a veth whose peer is outside, its IPv4 only) and the bridge's ports", () => {
    expect(parseIpLinks(NS_ADDR)).toEqual([
      { ifindex: 1, ifname: 'lo', flags: ['LOOPBACK', 'UP', 'LOWER_UP'], inet: [{ local: '127.0.0.1', prefixlen: 8 }] },
      { ifindex: 45, ifname: 'eth0', flags: ['BROADCAST', 'MULTICAST', 'UP', 'LOWER_UP'], linkIndex: 46, linkNetnsid: 0, inet: [{ local: '10.213.0.114', prefixlen: 28 }] },
    ]);
    // fallback tunnels (down, no address, `"link":null`)
    expect(parseIpLinks(NS_ADDR_TUNNELS)?.map((l) => [l.ifname, l.flags, l.linkIndex, l.inet])).toEqual([
      ['lo', ['LOOPBACK', 'UP', 'LOWER_UP'], undefined, [{ local: '127.0.0.1', prefixlen: 8 }]],
      ['tunl0', ['NOARP'], undefined, []],
      ['sit0', ['NOARP'], undefined, []],
      ['eth0', ['BROADCAST', 'MULTICAST', 'UP', 'LOWER_UP'], 46, [{ local: '10.213.0.114', prefixlen: 28 }]],
    ]);
    expect(parseIpLinks(HOST_PORTS)).toEqual([{ ifindex: 46, ifname: 'veth5f3a2c1', flags: ['BROADCAST', 'MULTICAST', 'UP', 'LOWER_UP'], linkIndex: 45, linkNetnsid: 3, master: 'hlg7', inet: [] }]);
    expect(parseIpLinks('[]\n')).toEqual([]);
  });

  it('parseIpLinks: null for anything that is not iproute2\'s JSON (never a list it guessed)', () => {
    for (const bad of ['', '{}', '[1]', '[null]', '[{"ifname":"eth0","flags":[]}]', '[{"ifindex":"2","ifname":"eth0","flags":[]}]', '[{"ifindex":2,"ifname":7,"flags":[]}]', '[{"ifindex":2,"flags":[]}]', '[{"ifindex":2,"ifname":"eth0","flags":"UP"}]', '[{"ifindex":2,"ifname":"eth0"}]', '[{"ifindex":2,"ifname":"eth0","flags":[1]}]', 'not json', '[{"ifindex":2', 'Device "hlg7" does not exist.']) {
      expect(parseIpLinks(bad), bad).toBeNull();
    }
  });
});

describe('the problems of a tree (bridgeProblems, uplinkTreeProblems)', () => {
  it('bridgeProblems: the real output of an installed bridge is in order; each kind of drift is named', () => {
    const live = REAL;
    expect(bridgeProblems(T, live)).toEqual([]);
    expect(bridgeProblems(T, { ...live, class: live.class.replace('100Mbit ceil 100Mbit', '200Mbit ceil 200Mbit') })).toEqual(['hlg7 (downlink): class 1:20 is 200/200 Mbit (rate/ceil), not 100']);
    expect(bridgeProblems(T, { ...live, qdisc: 'qdisc noqueue 0: root refcnt 2 \n' })).toEqual(['hlg7 (downlink): no htb root 1: (default 20)']);
    // the host's own traffic must be the only thing in the unlimited class
    expect(bridgeProblems(T, { ...live, filter: live.filter + live.filter.split('\n').slice(2).join('\n').replace('0ad50071/ffffffff', '00000000/00000000') })).toEqual([
      'hlg7 (downlink): the unlimited class 1:10 must hold only the host ↔ workspace traffic (one filter: 10.213.0.113 at 12)',
    ]);
    expect(bridgeProblems(T, { ...live, filter: live.filter.replace('at 12', 'at 16') })[0]).toMatch(/one filter: 10\.213\.0\.113 at 12/);
    expect(bridgeProblems(T, { ...live, qdisc: live.qdisc.replace(/qdisc fq_codel 20:[^\n]*\n/, '') })).toEqual(['hlg7 (downlink): no fq_codel 20: under 1:20']);
    expect(bridgeProblems(T, { ...live, class: live.class.replace(/class htb 1:10[^\n]*\n/, '') })).toEqual(['hlg7 (downlink): class 1:10 (host ↔ workspace, unlimited) is missing']);
    // the unlimited class throttled (its rate, or its ceil alone): the host ↔ workspace traffic is never capped
    expect(bridgeProblems(T, { ...live, class: live.class.replace('rate 10Gbit ceil 10Gbit', 'rate 1Mbit ceil 1Mbit') })).toEqual([`hlg7 (downlink): class 1:10 (host ↔ workspace) is 1 Mbit, not unlimited (${EXEMPT_MBIT})`]);
    expect(bridgeProblems(T, { ...live, class: live.class.replace('rate 10Gbit ceil 10Gbit', 'rate 10Gbit ceil 1Mbit') })).toEqual([expect.stringMatching(/^hlg7 \(downlink\): class 1:10 \(host ↔ workspace\) is /)]);
    // only wsd's one u32 filter may classify: any other kind, a second u32 node, or an action on the steering filter
    const matchall = 'filter protocol all pref 49152 matchall chain 0 \nfilter protocol all pref 49152 matchall chain 0 handle 0x1 flowid 1:10 \n  not_in_hw\n';
    expect(bridgeProblems(T, { ...live, filter: live.filter + matchall })).toEqual(["hlg7 (downlink): a matchall filter is attached (only wsd's one u32 filter may classify)"]);
    const skbedit = live.filter.replace(/\n$/, '\n\taction order 1:  skbedit  priority 1:10 pipe\n\t index 1 ref 1 bind 1\n');
    expect(bridgeProblems(T, { ...live, filter: skbedit })[0]).toMatch(/the unlimited class 1:10 must hold only the host ↔ workspace traffic/);
    const unflowed = live.filter + 'filter protocol ip pref 1 u32 chain 0 fh 800::801 order 2049 key ht 800 bkt 0 not_in_hw \n  match 00000000/00000000 at 0\n\taction order 1:  skbedit  priority 1:10 pipe\n';
    expect(bridgeProblems(T, { ...live, filter: unflowed })[0]).toMatch(/the unlimited class 1:10 must hold only the host ↔ workspace traffic/);
  });

  it('bridgeProblems: an ingress or clsact qdisc is never wsd\'s (an earlier release\'s uplink redirect), with or without caps', () => {
    const ingress = "hlg7: an ingress qdisc ffff: is attached (not wsd's: only its htb tree may shape this device)";
    const clsact = "hlg7: a clsact qdisc ffff: is attached (not wsd's: only its htb tree may shape this device)";
    expect(bridgeProblems(T, { ...REAL, qdisc: REAL.qdisc + INGRESS_ROW })).toEqual([ingress]);
    expect(bridgeProblems(T, { ...REAL, qdisc: REAL.qdisc + CLSACT_ROW })).toEqual([clsact]);
    const none = { ...T, downMbit: undefined, upMbit: undefined };
    expect(bridgeProblems(none, { qdisc: 'qdisc noqueue 0: root refcnt 2 \n' + INGRESS_ROW, class: '', filter: '' })).toEqual([ingress]);
    expect(bridgeProblems(none, { qdisc: 'qdisc noqueue 0: root refcnt 2 \n' + CLSACT_ROW, class: '', filter: '' })).toEqual([clsact]);
    // up only: the bridge holds no tree, and no redirect either
    expect(bridgeProblems({ ...T, downMbit: undefined }, { qdisc: 'qdisc noqueue 0: root refcnt 2 \n' + INGRESS_ROW, class: '', filter: '' })).toEqual([ingress]);
  });

  it('bridgeProblems: an htb root on a bridge whose workspace has no downlink cap is named; none, nothing', () => {
    const none = { ...T, downMbit: undefined, upMbit: undefined };
    expect(bridgeProblems(none, REAL)).toEqual(['hlg7: an htb root although the workspace has no downlink limit']);
    expect(bridgeProblems({ ...T, downMbit: undefined }, REAL)).toEqual(['hlg7: an htb root although the workspace has no downlink limit']);
    expect(bridgeProblems(none, { qdisc: 'qdisc noqueue 0: root refcnt 2 \n', class: '', filter: '' })).toEqual([]);
  });

  it("uplinkTreeProblems: eth0's tree by destination; drift and foreign qdiscs / filters named as `eth0 of hlg-ws-<n> (uplink)`", () => {
    expect(uplinkTreeProblems(T, REAL_UP)).toEqual([]);
    expect(uplinkTreeProblems({ ...T, upMbit: 50 }, REAL_UP)).toEqual([`${W}: class 1:20 is 20/20 Mbit (rate/ceil), not 50`]);
    expect(uplinkTreeProblems(T, { ...REAL_UP, qdisc: 'qdisc noqueue 0: root refcnt 2 \n' })).toEqual([`${W}: no htb root 1: (default 20)`]);
    expect(uplinkTreeProblems(T, { ...REAL_UP, class: REAL_UP.class.replace(/class htb 1:20[^\n]*\n/, '') })).toEqual([`${W}: class 1:20 (the limit) is missing`]);
    // a filter by source (the downlink's) would exempt nothing the container sends to the host — and is not wsd's tree
    expect(uplinkTreeProblems(T, { ...REAL_UP, filter: REAL.filter })).toEqual([`${W}: the unlimited class 1:10 must hold only the host ↔ workspace traffic (one filter: 10.213.0.113 at 16)`]);
    const flower = 'filter protocol ip pref 2 flower chain 0 \nfilter protocol ip pref 2 flower chain 0 handle 0x1 classid 1:10 \n  eth_type ipv4\n  not_in_hw\n';
    expect(uplinkTreeProblems(T, { ...REAL_UP, filter: REAL_UP.filter + flower })).toEqual([`${W}: a flower filter is attached (only wsd's one u32 filter may classify)`]);
    const matchall = 'filter protocol all pref 49152 matchall chain 0 \nfilter protocol all pref 49152 matchall chain 0 handle 0x1 flowid 1:10 \n  not_in_hw\n';
    expect(uplinkTreeProblems(T, { ...REAL_UP, filter: REAL_UP.filter + matchall })).toEqual([`${W}: a matchall filter is attached (only wsd's one u32 filter may classify)`]);
    expect(uplinkTreeProblems(T, { ...REAL_UP, qdisc: REAL_UP.qdisc + INGRESS_ROW })).toEqual([`${W}: an ingress qdisc ffff: is attached (not wsd's: only its htb tree may shape this device)`]);
    expect(uplinkTreeProblems(T, { ...REAL_UP, qdisc: REAL_UP.qdisc + CLSACT_ROW })).toEqual([`${W}: a clsact qdisc ffff: is attached (not wsd's: only its htb tree may shape this device)`]);
    expect(() => uplinkTreeProblems({ ...T, upMbit: undefined }, REAL_UP)).toThrow(/uplink/);
  });
});

describe('the netns proof (D2): netnsProblems — the kernel side and what ip shows inside', () => {
  const NSFS = 4n;
  const SELF = { dev: NSFS, ino: 4026531840n };
  const FILE = { dev: NSFS, ino: 4026532501n };
  const OK = () => ({ self: SELF as NetnsId, init: SELF as NetnsId, file: FILE as NetnsId, links: parseIpLinks(NS_ADDR), ports: parseIpLinks(HOST_PORTS) });
  const eth0 = (patch: Record<string, unknown>) => JSON.stringify({ ...JSON.parse(ETH0), ...patch });

  it('OK: a namespace file of its own, lo and eth0, eth0 the veth peer of the bridge\'s only port holding exactly the address /28 → []', () => {
    expect(netnsProblems(T, NS, OK())).toEqual([]);
    // fallback tunnels exist in every namespace while their module is loaded: down, they are fine
    expect(netnsProblems(T, NS, { ...OK(), links: parseIpLinks(NS_ADDR_TUNNELS) })).toEqual([]);
  });

  it('P2a: the key file unreadable (gone, or doctor not as root)', () => {
    expect(netnsProblems(T, NS, { ...OK(), file: { error: 'ENOENT' } })).toEqual([`${W}: ${K}: ENOENT`]);
    expect(netnsProblems(T, NS, { ...OK(), file: { error: 'EACCES' } })).toEqual([`${W}: ${K}: EACCES`]);
  });

  it("P2b: this process's or init's namespace unreadable", () => {
    expect(netnsProblems(T, NS, { ...OK(), self: { error: 'EACCES' } })).toEqual([`${W}: this host's own network namespace cannot be read (/proc/self/ns/net: EACCES) — wsd and doctor run as root`]);
    expect(netnsProblems(T, NS, { ...OK(), init: { error: 'EACCES' } })).toEqual([`${W}: this host's own network namespace cannot be read (/proc/1/ns/net: EACCES) — wsd and doctor run as root`]);
  });

  it('P2c: not on nsfs (another device than /proc/self/ns/net)', () => {
    expect(netnsProblems(T, NS, { ...OK(), file: { dev: 2049n, ino: FILE.ino } })).toEqual([`${W}: ${K} is not a namespace file (nsfs)`]);
  });

  it("P2d: this process's own namespace, or init's (when they differ) — the host's interfaces are never shaped", () => {
    const own = `${W}: ${K} is this host's own network namespace — refused (the host's interfaces are never shaped)`;
    // init elsewhere (wsd in a namespace of its own): its own namespace is still refused
    const init = { dev: NSFS, ino: 4026531999n };
    expect(netnsProblems(T, NS, { ...OK(), init, file: { dev: NSFS, ino: SELF.ino } })).toEqual([own]);
    expect(netnsProblems(T, NS, { ...OK(), init, file: { dev: NSFS, ino: init.ino } })).toEqual([own]);
    expect(netnsProblems(T, NS, { ...OK(), file: { dev: NSFS, ino: SELF.ino } })).toEqual([own]);
  });

  it('a P2 failure returns at once: what ip would show is not looked at (and was never read)', () => {
    const none = { links: null, ports: null };
    expect(netnsProblems(T, NS, { ...OK(), ...none, file: { error: 'ENOENT' } })).toHaveLength(1);
    expect(netnsProblems(T, NS, { ...OK(), ...none, self: { error: 'EACCES' } })).toHaveLength(1);
    expect(netnsProblems(T, NS, { ...OK(), ...none, file: { dev: 9n, ino: 1n } })).toHaveLength(1);
    expect(netnsProblems(T, NS, { ...OK(), ...none, file: SELF })).toHaveLength(1);
  });

  it('P3a: `ip -j addr show` in the namespace is not iproute2\'s JSON', () => {
    expect(netnsProblems(T, NS, { ...OK(), links: null })).toEqual([`${W}: ip -j addr show in ${K}: not iproute2's JSON`]);
  });

  it('P3b: no eth0', () => {
    expect(netnsProblems(T, NS, { ...OK(), links: parseIpLinks(`[${LO}]`) })).toEqual([`${W}: no eth0 in ${K}`]);
  });

  it('P3c: any link but lo and eth0 up (a second interface would be uncapped)', () => {
    const up = TUNL0.replace('"flags":["NOARP"]', '"flags":["NOARP","UP","LOWER_UP"]');
    expect(netnsProblems(T, NS, { ...OK(), links: parseIpLinks(`[${LO},${up},${ETH0}]`) })).toEqual([`${W}: tunl0 in ${K} is up (only lo and eth0 may be)`]);
    // administratively up without a carrier still counts (UP is printed next to NO-CARRIER)
    const veth = '{"ifindex":7,"link":"hlgx1","ifname":"hlgx0","flags":["NO-CARRIER","BROADCAST","MULTICAST","UP"],"mtu":1500,"qdisc":"noqueue","operstate":"LOWERLAYERDOWN","group":"default","link_type":"ether","address":"aa:bb:cc:dd:ee:ff","broadcast":"ff:ff:ff:ff:ff:ff","addr_info":[]}';
    expect(netnsProblems(T, NS, { ...OK(), links: parseIpLinks(`[${LO},${ETH0},${veth}]`) })).toEqual([`${W}: hlgx0 in ${K} is up (only lo and eth0 may be)`]);
  });

  it('P3d: eth0 not a veth whose peer is outside the namespace', () => {
    expect(netnsProblems(T, NS, { ...OK(), links: parseIpLinks(`[${LO},${eth0({ link_index: undefined })}]`) })).toEqual([`${W}: eth0 in ${K} is not a veth whose peer is outside the namespace`]);
    expect(netnsProblems(T, NS, { ...OK(), links: parseIpLinks(`[${LO},${eth0({ link_netnsid: undefined })}]`) })).toEqual([`${W}: eth0 in ${K} is not a veth whose peer is outside the namespace`]);
  });

  it('P4: eth0 holds exactly the inspected address, /28', () => {
    const addr = (local: string, prefixlen = 28) => ({ family: 'inet', local, prefixlen, scope: 'global', label: 'eth0' });
    const with_ = (info: unknown[]) => ({ ...OK(), links: parseIpLinks(`[${LO},${eth0({ addr_info: info })}]`) });
    const tail = 'not exactly 10.213.0.114/28 (Docker\'s address of hlg-ws-7)';
    expect(netnsProblems(T, NS, with_([addr('10.213.0.115')]))).toEqual([`${W}: eth0 holds 10.213.0.115/28, ${tail}`]);
    expect(netnsProblems(T, NS, with_([addr('10.213.0.114', 24)]))).toEqual([`${W}: eth0 holds 10.213.0.114/24, ${tail}`]);
    expect(netnsProblems(T, NS, with_([addr('10.213.0.114'), addr('10.213.0.120')]))).toEqual([`${W}: eth0 holds 10.213.0.114/28, 10.213.0.120/28, ${tail}`]);
    expect(netnsProblems(T, NS, with_([]))).toEqual([`${W}: eth0 holds no IPv4 address, ${tail}`]);
    // an IPv6 address alone is no IPv4 address
    expect(netnsProblems(T, NS, with_([{ family: 'inet6', local: 'fe80::1', prefixlen: 64 }]))).toEqual([`${W}: eth0 holds no IPv4 address, ${tail}`]);
  });

  it("P5a: the bridge's ports are not iproute2's JSON", () => {
    expect(netnsProblems(T, NS, { ...OK(), ports: null })).toEqual([`${W}: ip -j link show master hlg7: not iproute2's JSON`]);
  });

  it('P5b: the bridge has exactly one port (a second container on the network would be uncapped)', () => {
    const second = PORT.replace('"ifindex":46', '"ifindex":48').replace('veth5f3a2c1', 'nrt1');
    expect(netnsProblems(T, NS, { ...OK(), ports: parseIpLinks(`[${PORT},${second}]`) })).toEqual([`${W}: hlg7 has 2 ports (veth5f3a2c1, nrt1), not exactly one — a workspace network carries one container`]);
    expect(netnsProblems(T, NS, { ...OK(), ports: [] })).toEqual([`${W}: hlg7 has 0 ports (none), not exactly one — a workspace network carries one container`]);
  });

  it("P5c: eth0 is the peer of the bridge's only port, both ways", () => {
    const other = PORT.replace('"ifindex":46', '"ifindex":52');
    expect(netnsProblems(T, NS, { ...OK(), ports: parseIpLinks(`[${other}]`) })).toEqual([`${W}: eth0 in ${K} is not the peer of hlg7's port veth5f3a2c1`]);
    const back = PORT.replace('"link_index":45', '"link_index":2');
    expect(netnsProblems(T, NS, { ...OK(), ports: parseIpLinks(`[${back}]`) })).toEqual([`${W}: eth0 in ${K} is not the peer of hlg7's port veth5f3a2c1`]);
  });
});

// The kernel side of P2 on this machine: Linux only (cloud mode is Linux-only, spec §13; /proc/<pid>/ns is Linux's).
// Unprivileged: a process may stat its own /proc/self/ns/net (init's needs root, so `init` is this process's here).
describe.skipIf(process.platform !== 'linux')('the netns proof against this machine\'s kernel (Linux only: /proc/self/ns and nsfs — cloud mode is Linux-only, spec §13)', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-netns-'));
  });
  afterEach(async () => {
    await fsp.rm(dir, { recursive: true, force: true });
  });

  it('realNetnsIdentity reads (dev, ino) as bigints; P2d refuses this process\'s namespace, P2c a regular file, P2a a missing one', async () => {
    const self = await realNetnsIdentity('/proc/self/ns/net');
    if ('error' in self) throw new Error(`stat /proc/self/ns/net: ${self.error}`);
    expect(typeof self.dev).toBe('bigint');
    expect(typeof self.ino).toBe('bigint');
    const links = parseIpLinks(NS_ADDR);
    const ports = parseIpLinks(HOST_PORTS);
    const ns = (p: string): UplinkNetns => ({ path: p, address: NS.address });
    // the namespace this process runs in, given as a Docker-shaped key: refused by the inode (P2d)
    expect(netnsProblems(T, NS, { self, init: self, file: self, links, ports })).toEqual([`${W}: ${K} is this host's own network namespace — refused (the host's interfaces are never shaped)`]);
    // a regular file: another device than nsfs (P2c) — this proves the file lives on nsfs, not that it is a *network*
    // namespace (/proc/self/ns/uts passes P2c; `nsenter --net` then fails with EINVAL, still closed): Docker's key is
    // a network namespace by construction (spec §13.4)
    const file = path.join(dir, 'plain');
    await fsp.writeFile(file, 'x');
    expect(netnsProblems(T, ns(file), { self, init: self, file: await realNetnsIdentity(file), links, ports })).toEqual([`${W}: ${file} is not a namespace file (nsfs)`]);
    // a missing file (P2a)
    const missing = path.join(dir, 'missing');
    expect(await realNetnsIdentity(missing)).toEqual({ error: 'ENOENT' });
    expect(netnsProblems(T, ns(missing), { self, init: self, file: await realNetnsIdentity(missing), links, ports })).toEqual([`${W}: ${missing}: ENOENT`]);
  });
});

describe('uplinkNetnsOf (P1): a running workspace container\'s namespace from Docker\'s inspect', () => {
  const X = { seq: 7, user: 1001, subnet: '10.213.0.112/28' };
  const P1 = 'hlg-ws-7 (uplink)';
  const inspect = (over: { running?: boolean; name?: string; labels?: Record<string, string | undefined>; networks?: Record<string, { IPAddress?: string }>; key?: string | undefined } = {}): ContainerInspect => {
    const labels: Record<string, string> = {};
    for (const [k, v] of Object.entries({ [LABEL_WORKSPACE]: '1001', [LABEL_VERSION]: '0.7.0', [LABEL_SEQ]: '7', ...over.labels })) if (v !== undefined) labels[k] = v;
    return {
      Id: 'c0ffee',
      Name: over.name ?? '/hlg-ws-7',
      State: { Status: over.running === false ? 'exited' : 'running', Running: over.running ?? true, StartedAt: '2026-10-11T08:00:00Z' },
      Config: { Labels: labels, Image: 'halugraph-workspace:0.7.0' },
      NetworkSettings: { Networks: over.networks ?? { 'hlg-net-7': { IPAddress: '10.213.0.114' } }, ...('key' in over ? (over.key === undefined ? {} : { SandboxKey: over.key }) : { SandboxKey: K }) },
    };
  };

  it('OK: the key and the address Docker gives', () => {
    expect(uplinkNetnsOf(inspect(), X)).toEqual({ ok: true, ns: { path: K, address: '10.213.0.114' } });
    expect(uplinkNetnsOf(inspect({ key: '/run/docker/netns/abcdef012345' }), X)).toEqual({ ok: true, ns: { path: '/run/docker/netns/abcdef012345', address: '10.213.0.114' } });
    // a test run's own container (the probe, the real tests): its label must be that run's
    expect(uplinkNetnsOf(inspect({ labels: { [LABEL_TEST]: 'run-1' } }), { ...X, test: 'run-1' })).toMatchObject({ ok: true });
  });

  it('refuses a container that is not running', () => {
    expect(uplinkNetnsOf(inspect({ running: false }), X)).toEqual({ ok: false, problem: `${P1}: not running` });
  });

  it('refuses another container (Docker answered for another name)', () => {
    expect(uplinkNetnsOf(inspect({ name: '/hlg-ws-8' }), X)).toEqual({ ok: false, problem: `${P1}: Docker answered for /hlg-ws-8` });
  });

  it("refuses a container not labelled as that workspace's (seq, user, the test label)", () => {
    expect(uplinkNetnsOf(inspect({ labels: { [LABEL_SEQ]: '8' } }), X)).toEqual({ ok: false, problem: `${P1}: not workspace 7's container of user 1001 (labels seq 8, workspace 1001)` });
    expect(uplinkNetnsOf(inspect({ labels: { [LABEL_WORKSPACE]: '1002' } }), X)).toEqual({ ok: false, problem: `${P1}: not workspace 7's container of user 1001 (labels seq 7, workspace 1002)` });
    expect(uplinkNetnsOf(inspect({ labels: { [LABEL_SEQ]: undefined } }), X)).toEqual({ ok: false, problem: `${P1}: not workspace 7's container of user 1001 (labels seq none, workspace 1001)` });
    // a test container is never taken for a workspace, and a test run takes only its own
    expect(uplinkNetnsOf(inspect({ labels: { [LABEL_TEST]: 'real-1' } }), X)).toEqual({ ok: false, problem: `${P1}: not workspace 7's container of user 1001 (labels seq 7, workspace 1001, test real-1)` });
    expect(uplinkNetnsOf(inspect(), { ...X, test: 'run-1' })).toEqual({ ok: false, problem: `${P1}: not workspace 7's container of user 1001 (labels seq 7, workspace 1001, test none)` });
    expect(uplinkNetnsOf(inspect({ labels: { [LABEL_TEST]: 'run-2' } }), { ...X, test: 'run-1' })).toMatchObject({ ok: false });
  });

  it('refuses a container on two networks, or on none', () => {
    expect(uplinkNetnsOf(inspect({ networks: { 'hlg-net-7': { IPAddress: '10.213.0.114' }, bridge: { IPAddress: '172.17.0.2' } } }), X)).toEqual({ ok: false, problem: `${P1}: attached to hlg-net-7, bridge — a workspace container is on hlg-net-7 only` });
    expect(uplinkNetnsOf(inspect({ networks: {} }), X)).toEqual({ ok: false, problem: `${P1}: attached to no network — a workspace container is on hlg-net-7 only` });
    expect(uplinkNetnsOf(inspect({ networks: { 'hlg-net-8': { IPAddress: '10.213.0.130' } } }), X)).toEqual({ ok: false, problem: `${P1}: attached to hlg-net-8 — a workspace container is on hlg-net-7 only` });
  });

  it('refuses an address that is not a host of the /28 (outside it, the bridge, the network, the broadcast, none)', () => {
    for (const ip of ['10.213.0.130', '10.213.0.113', '10.213.0.112', '10.213.0.127']) {
      expect(uplinkNetnsOf(inspect({ networks: { 'hlg-net-7': { IPAddress: ip } } }), X)).toEqual({ ok: false, problem: `${P1}: its address ${ip} is not a host address of 10.213.0.112/28` });
    }
    expect(uplinkNetnsOf(inspect({ networks: { 'hlg-net-7': { IPAddress: '' } } }), X)).toEqual({ ok: false, problem: `${P1}: its address none is not a host address of 10.213.0.112/28` });
    expect(uplinkNetnsOf(inspect({ networks: { 'hlg-net-7': {} } }), X)).toEqual({ ok: false, problem: `${P1}: its address none is not a host address of 10.213.0.112/28` });
  });

  it("refuses each key not of Docker's shape (`default` is the host's namespace; a /proc path; none)", () => {
    for (const key of ['default', '/var/run/docker/netns/default', '', '/var/run/docker/netns/0123456789a', '/var/run/docker/netns/0123456789abc', '/var/run/docker/netns/0123456789AB', 'var/run/docker/netns/0123456789ab', '/var/run/docker/netns/0123456789ab\n', '/proc/1/ns/net', '/var/run/docker/netns/../0123456789ab']) {
      expect(uplinkNetnsOf(inspect({ key }), X), JSON.stringify(key)).toEqual({ ok: false, problem: `${P1}: Docker's SandboxKey ${JSON.stringify(key)} is not /var/run/docker/netns/<12 hex> (no namespace of its own, or a custom exec-root)` });
    }
    expect(uplinkNetnsOf(inspect({ key: undefined }), X)).toEqual({ ok: false, problem: `${P1}: Docker's SandboxKey "" is not /var/run/docker/netns/<12 hex> (no namespace of its own, or a custom exec-root)` });
  });
});

describe('createShaper against a fake tc / ip / nsenter host (network namespaces, the host\'s own eth0)', () => {
  const INO = 0xe0000001n;
  const box = (over: Partial<FakeSandbox> = {}): FakeSandbox => ({ ino: INO, bridge: 'hlg7', eth0: { address: '10.213.0.114', prefix: 28 }, hostIfindex: 100, ...over });
  const world = (o: { boxes?: Record<string, FakeSandbox>; fail?: (file: string, args: readonly string[]) => { code: number; stdout: string; stderr: string } | undefined } = {}) => {
    const boxes = new Map<string, FakeSandbox>(Object.entries(o.boxes ?? { [K]: box() }));
    const h = fakeTc({ ...(o.fail ? { fail: o.fail } : {}), sandboxes: () => boxes });
    h.addBridge('hlg7');
    const s = createShaper({ runner: h.runner, netnsIdentity: h.identity });
    return { h, s, boxes };
  };
  const nsenters = (h: ReturnType<typeof fakeTc>) => h.runner.calls.filter((c) => c.file === 'nsenter');
  const tcAdds = (h: ReturnType<typeof fakeTc>) => h.runner.calls.filter((c) => c.args.includes('tc') && c.args.includes('add'));

  it('installDown → [] and the bridge holds the tree; installUp → [] and the namespace\'s eth0 holds it; the checks are clean', async () => {
    const { h, s } = world();
    expect(await s.checkDown(T)).toEqual(['hlg7 (downlink): no htb root 1: (default 20)']);
    expect(await s.installDown(T)).toEqual([]);
    expect(h.devs.get('hlg7')!.classes.get('1:20')).toMatchObject({ rate: 100e6, ceil: 100e6 });
    expect(await s.installUp(T, NS)).toEqual([]);
    expect(h.dev('eth0', INO).classes.get('1:20')).toMatchObject({ rate: 20e6, ceil: 20e6 });
    expect(h.qdiscShow('eth0', INO)).toMatch(/^qdisc htb 1: root/);
    expect(await s.check(T, NS)).toEqual([]);
    expect(await s.checkDown(T)).toEqual([]);
    expect(await s.checkUp(T, NS)).toEqual([]);
    // a second install changes nothing
    expect(await s.installDown(T)).toEqual([]);
    expect(await s.installUp(T, NS)).toEqual([]);
    expect(await s.check(T, NS)).toEqual([]);
    // the host's own eth0 never got a tree
    expect(h.qdiscShow('eth0')).toBe(FAKE_NIC_QDISC);
    // no shell, a fixed environment: every command is tc, ip or nsenter with its argv
    expect(new Set(h.runner.calls.map((c) => c.file))).toEqual(new Set(['tc', 'ip', 'nsenter']));
    expect(nsenters(h).every((c) => c.args[0] === `--net=${K}`)).toBe(true);
  });

  it('check(t, null) (the container is not running) reads the bridge only: no nsenter', async () => {
    const { h, s } = world();
    await s.installDown(T);
    expect(await s.check(T, null)).toEqual([]);
    expect(await s.check({ ...T, upMbit: undefined }, NS)).toEqual([]);
    expect(nsenters(h)).toEqual([]);
  });

  it("check reads eth0's tree only after the proof's two ip calls", async () => {
    const { h, s } = world();
    await s.installDown(T);
    await s.installUp(T, NS);
    h.runner.calls.length = 0;
    expect(await s.check(T, NS)).toEqual([]);
    const lines = h.runner.lines();
    const addr = lines.indexOf(`nsenter --net=${K} ip -j addr show`);
    const ports = lines.indexOf('ip -j link show master hlg7');
    const firstTree = lines.findIndex((l) => l.startsWith(`nsenter --net=${K} tc`));
    expect(addr).toBeGreaterThanOrEqual(0);
    expect(ports).toBeGreaterThan(addr);
    expect(firstTree).toBeGreaterThan(ports);
    expect(lines.slice(firstTree)).toEqual([`nsenter --net=${K} tc qdisc show dev eth0`, `nsenter --net=${K} tc class show dev eth0`, `nsenter --net=${K} tc filter show dev eth0 parent 1:`]);
  });

  describe('nothing runs in an unproved namespace, and nothing reaches the host', () => {
    const refused = async (setup: (w: ReturnType<typeof world>) => void, boxes: Record<string, FakeSandbox>, want: string) => {
      const w = world({ boxes });
      setup(w);
      expect(await w.s.installUp(T, NS)).toEqual([want]);
      expect(nsenters(w.h)).toEqual([]);
      expect(w.h.qdiscShow('eth0')).toBe(FAKE_NIC_QDISC);
      // the check refuses the same way, and enters nothing either
      expect(await w.s.checkUp(T, NS)).toEqual([want]);
      expect(nsenters(w.h)).toEqual([]);
    };
    const own = `${W}: ${K} is this host's own network namespace — refused (the host's interfaces are never shaped)`;

    it("a Docker-shaped key naming the host's own namespace (its sandbox shares the host's devices)", async () => {
      await refused(() => undefined, { [K]: box({ ino: fakeTc().selfIno }) }, own);
      // the same with init in another namespace: this process's own is refused by itself
      await refused((w) => w.h.setIdentity('/proc/1/ns/net', { dev: w.h.nsfsDev, ino: 0xe0000777n }), { [K]: box({ ino: fakeTc().selfIno }) }, own);
    });

    it("a key naming init's namespace (init ≠ this process)", async () => {
      await refused((w) => w.h.setIdentity('/proc/1/ns/net', { dev: w.h.nsfsDev, ino: 0xe0000777n }), { [K]: box({ ino: 0xe0000777n }) }, own);
    });

    it('the key file missing', async () => {
      await refused(() => undefined, {}, `${W}: ${K}: ENOENT`);
    });

    it('another device (not nsfs)', async () => {
      await refused((w) => w.h.setIdentity(K, { dev: 2049n, ino: INO }), { [K]: box() }, `${W}: ${K} is not a namespace file (nsfs)`);
    });

    it("init's namespace unreadable (EACCES)", async () => {
      await refused((w) => w.h.setIdentity('/proc/1/ns/net', { error: 'EACCES' }), { [K]: box() }, `${W}: this host's own network namespace cannot be read (/proc/1/ns/net: EACCES) — wsd and doctor run as root`);
    });
  });

  it('a key of another shape (/proc/1/ns/net, default), or an address that is no workspace host, throws before any command', async () => {
    const { h, s } = world();
    for (const p of ['/proc/1/ns/net', '/proc/self/ns/net', 'default', '/var/run/docker/netns/default']) {
      await expect(s.installUp(T, { ...NS, path: p }), p).rejects.toThrow(/SandboxKey/);
      await expect(s.checkUp(T, { ...NS, path: p }), p).rejects.toThrow(/SandboxKey/);
      await expect(s.check(T, { ...NS, path: p }), p).rejects.toThrow(/SandboxKey/);
    }
    await expect(s.installUp(T, { ...NS, address: '10.213.0.113' })).rejects.toThrow();
    await expect(s.installUp({ ...T, upMbit: undefined }, NS)).rejects.toThrow(/uplink/);
    await expect(s.check(T, { ...NS, address: '10.213.0.130' })).rejects.toThrow();
    // a programming error: refused before the bridge is even read
    expect(h.runner.calls).toEqual([]);
  });

  it('P3–P5 refusals (an extra link up, a second port, another address, a port of another bridge): the problem, and no tc add ran', async () => {
    const up = world();
    up.h.addLink(INO, 'tunl0', { up: true });
    expect(await up.s.installUp(T, NS)).toEqual([`${W}: tunl0 in ${K} is up (only lo and eth0 may be)`]);
    expect(tcAdds(up.h)).toEqual([]);
    const down = world();
    down.h.addLink(INO, 'tunl0', { up: false });
    expect(await down.s.installUp(T, NS)).toEqual([]);

    const port = world();
    port.h.addPort('hlg7', 'nrt1');
    expect(await port.s.installUp(T, NS)).toEqual([`${W}: hlg7 has 2 ports (veth${(100).toString(16)}, nrt1), not exactly one — a workspace network carries one container`]);
    expect(tcAdds(port.h)).toEqual([]);

    const addr = world({ boxes: { [K]: box({ eth0: { address: '10.213.0.115', prefix: 28 } }) } });
    expect(await addr.s.installUp(T, NS)).toEqual([`${W}: eth0 holds 10.213.0.115/28, not exactly 10.213.0.114/28 (Docker's address of hlg-ws-7)`]);
    expect(tcAdds(addr.h)).toEqual([]);

    // the namespace's eth0 is the peer of another bridge's port; hlg7's only port belongs to another namespace
    const K2 = '/var/run/docker/netns/fedcba987654';
    const peer = world({ boxes: { [K]: box({ bridge: 'hlg8' }), [K2]: box({ ino: INO + 1n, hostIfindex: 101 }) } });
    expect(await peer.s.installUp(T, NS)).toEqual([`${W}: eth0 in ${K} is not the peer of hlg7's port veth${(101).toString(16)}`]);
    expect(tcAdds(peer.h)).toEqual([]);

    const noEth0 = world({ boxes: { [K]: box({ eth0: null }) } });
    expect(await noEth0.s.installUp(T, NS)).toEqual([`${W}: no eth0 in ${K}`]);
  });

  it('installUp reads back what it built: a command that exits 0 without effect is reported, never taken on trust', async () => {
    // class 1:20 (and so its leaf) "added" without effect
    const noop = (f: string, a: readonly string[]) => (f === 'nsenter' && a.includes('add') && (a.includes('1:20') && (a.includes('classid') || a.includes('parent'))) ? { code: 0, stdout: '', stderr: '' } : undefined);
    const { s } = world({ fail: noop });
    const problems = await s.installUp(T, NS);
    expect(problems[0]).toBe(`${W}: class 1:20 (the limit) is missing`);
    // the downlink the same way: a filter that "succeeds" without effect
    const d = world({ fail: (f, a) => (f === 'tc' && a[0] === 'filter' && a[1] === 'add' && a.includes('src') ? { code: 0, stdout: '', stderr: '' } : undefined) });
    expect(await d.s.installDown(T)).toEqual(['hlg7 (downlink): the unlimited class 1:10 must hold only the host ↔ workspace traffic (one filter: 10.213.0.113 at 12)']);
  });

  it('a command that fails is reported as its argv and reason, on one line; nsenter missing names util-linux', async () => {
    const tcFails = world({ fail: (f, a) => (f === 'nsenter' && a.join(' ').includes('classid 1:20 htb rate 20mbit') ? { code: 2, stdout: '', stderr: 'Error: Specified qdisc kind is unknown.\nmore\n' } : undefined) });
    expect(await tcFails.s.installUp(T, NS)).toEqual([`nsenter --net=${K} tc class add dev eth0 parent 1: classid 1:20 htb rate 20mbit ceil 20mbit burst 65536 cburst 65536 quantum 60000: Error: Specified qdisc kind is unknown. more`]);
    const down = world({ fail: (f, a) => (f === 'tc' && a.join(' ').includes('classid 1:20 htb rate 100mbit') ? { code: 2, stdout: '', stderr: 'Error: Specified qdisc kind is unknown.' } : undefined) });
    expect(await down.s.installDown(T)).toEqual(['tc class add dev hlg7 parent 1: classid 1:20 htb rate 100mbit ceil 100mbit burst 65536 cburst 65536 quantum 60000: Error: Specified qdisc kind is unknown.']);
    // nsenter not installed (the runner's exit 127): util-linux named, in the proof's first nsenter already
    const missing = world({ fail: (f) => (f === 'nsenter' ? { code: 127, stdout: '', stderr: 'spawn nsenter ENOENT' } : undefined) });
    const p = await missing.s.installUp(T, NS);
    expect(p).toHaveLength(1);
    expect(p[0]).toMatch(/util-linux/);
    expect(p[0]).toMatch(/nsenter --net=/);
    expect(p[0]).not.toMatch(/\n/);
    // the bridge gone (Docker removed the network meanwhile)
    const gone = fakeTc();
    expect((await createShaper({ runner: gone.runner, netnsIdentity: gone.identity }).installDown(T)).join('\n')).toMatch(/Cannot find device "hlg7"/);
  });

  it("drift: eth0's class gone in the namespace, an ingress seeded on the bridge — check names them, the installs repair them", async () => {
    const { h, s } = world();
    await s.installDown(T);
    await s.installUp(T, NS);
    h.dev('eth0', INO).classes.delete('1:20');
    expect(await s.check(T, NS)).toEqual([`${W}: class 1:20 (the limit) is missing`]);
    h.seedIngress('hlg7');
    expect(await s.check(T, NS)).toEqual(["hlg7: an ingress qdisc ffff: is attached (not wsd's: only its htb tree may shape this device)", `${W}: class 1:20 (the limit) is missing`]);
    expect(await s.installDown(T)).toEqual([]);
    expect(h.qdiscShow('hlg7')).not.toMatch(/ingress/);
    expect(await s.installUp(T, NS)).toEqual([]);
    expect(await s.check(T, NS)).toEqual([]);
    // a clsact qdisc on the bridge goes the same way (`del … ingress` removes whatever sits at ffff:fff1)
    h.seedIngress('hlg7', { kind: 'clsact' });
    expect(await s.checkDown(T)).toEqual(["hlg7: a clsact qdisc ffff: is attached (not wsd's: only its htb tree may shape this device)"]);
    expect(await s.installDown(T)).toEqual([]);
  });

  it('limits that changed (or went away) replace the old tree at the next install', async () => {
    const { s } = world();
    await s.installDown(T);
    await s.installUp(T, NS);
    const faster = { ...T, downMbit: 200, upMbit: 40 };
    expect(await s.check(faster, NS)).toEqual(['hlg7 (downlink): class 1:20 is 100/100 Mbit (rate/ceil), not 200', `${W}: class 1:20 is 20/20 Mbit (rate/ceil), not 40`]);
    expect(await s.installDown(faster)).toEqual([]);
    expect(await s.installUp(faster, NS)).toEqual([]);
    expect(await s.check(faster, NS)).toEqual([]);
    const upOnly = { ...T, downMbit: undefined };
    expect(await s.checkDown(upOnly)).toEqual(['hlg7: an htb root although the workspace has no downlink limit']);
    expect(await s.installDown(upOnly)).toEqual([]);
    expect(await s.checkDown(upOnly)).toEqual([]);
  });

  it('the shaper has no remove (the trees go with the bridge and the namespace)', () => {
    const { s } = world();
    expect('remove' in s).toBe(false);
    expect(Object.keys(s).sort()).toEqual(['check', 'checkDown', 'checkUp', 'installDown', 'installUp']);
  });
});

describe('fakeTc itself: a vacuous pass is impossible', () => {
  it('answers every file other than tc / ip / nsenter with exit 255 (never the recording runner\'s empty success)', async () => {
    const h = fakeTc();
    for (const f of ['python3', 'modprobe', 'sh', 'docker', 'iptables']) expect((await h.runner.run(f, ['-x'])).code, f).toBe(255);
    expect((await h.runner.run('tc', ['qdisc', 'frobnicate', 'dev', 'eth0'])).code).toBe(255);
    expect((await h.runner.run('ip', ['link', 'add', 'x', 'type', 'veth'])).code).toBe(255);
  });

  it('nsenter: `--net=<file>` as one word only; an unknown file cannot be opened; `--version` is util-linux', async () => {
    const boxes = new Map<string, FakeSandbox>([[K, { ino: 0xe0000001n, bridge: 'hlg7', eth0: { address: '10.213.0.114', prefix: 28 }, hostIfindex: 100 }]]);
    const h = fakeTc({ sandboxes: () => boxes });
    expect((await h.runner.run('nsenter', ['--net', K, 'tc', 'qdisc', 'show', 'dev', 'eth0'])).code).toBe(255);
    expect((await h.runner.run('nsenter', ['-n', K, 'tc', 'qdisc', 'show', 'dev', 'eth0'])).code).toBe(255);
    expect((await h.runner.run('nsenter', [`--net=${K}`, 'python3', '-c', 'x'])).code).toBe(255);
    const missing = await h.runner.run('nsenter', ['--net=/var/run/docker/netns/aaaaaaaaaaaa', 'tc', 'qdisc', 'show', 'dev', 'eth0']);
    expect(missing).toEqual({ code: 1, stdout: '', stderr: 'nsenter: cannot open /var/run/docker/netns/aaaaaaaaaaaa: No such file or directory\n' });
    const v = await h.runner.run('nsenter', ['--version']);
    expect(v.code).toBe(0);
    expect(v.stdout).toMatch(/util-linux/);
    // inside: the sandbox's eth0 (a veth, noqueue) — not the host's
    expect((await h.runner.run('nsenter', [`--net=${K}`, 'tc', 'qdisc', 'show', 'dev', 'eth0'])).stdout).toBe('qdisc noqueue 0: root refcnt 2 \n');
    // a stopped container's namespace is gone with it
    boxes.clear();
    expect((await h.runner.run('nsenter', [`--net=${K}`, 'tc', 'qdisc', 'show', 'dev', 'eth0'])).code).toBe(1);
  });

  it("the host's eth0 exists with its default qdisc (a proof bypass would shape it, visibly)", async () => {
    const h = fakeTc();
    expect((await h.runner.run('tc', ['qdisc', 'show', 'dev', 'eth0'])).stdout).toBe(FAKE_NIC_QDISC);
    expect(h.qdiscShow('eth0')).toBe(FAKE_NIC_QDISC);
    expect(FAKE_NIC_QDISC).toBe('qdisc fq_codel 0: root refcnt 2 limit 10240p flows 1024 quantum 1514 target 5ms interval 100ms memory_limit 32Mb ecn drop_batch 64 \n');
    const links = parseIpLinks((await h.runner.run('ip', ['-j', 'addr', 'show'])).stdout);
    expect(links?.find((l) => l.ifname === 'eth0')).toEqual({ ifindex: 2, ifname: 'eth0', flags: ['BROADCAST', 'MULTICAST', 'UP', 'LOWER_UP'], inet: [{ local: '192.168.1.20', prefixlen: 24 }] });
  });

  it("identity: this process's and init's namespace, each sandbox, overrides; anything else ENOENT", async () => {
    const boxes = new Map<string, FakeSandbox>([[K, { ino: 0xe0000001n, bridge: 'hlg7', eth0: null, hostIfindex: 100 }]]);
    const h = fakeTc({ sandboxes: () => boxes, selfIno: 77n });
    expect(h.selfIno).toBe(77n);
    expect(await h.identity('/proc/self/ns/net')).toEqual({ dev: h.nsfsDev, ino: 77n });
    expect(await h.identity('/proc/1/ns/net')).toEqual({ dev: h.nsfsDev, ino: 77n });
    expect(await h.identity(K)).toEqual({ dev: h.nsfsDev, ino: 0xe0000001n });
    expect(await h.identity('/var/run/docker/netns/aaaaaaaaaaaa')).toEqual({ error: 'ENOENT' });
    h.setIdentity(K, { error: 'EACCES' });
    expect(await h.identity(K)).toEqual({ error: 'EACCES' });
    expect(fakeTc().selfIno).toBe(0xf0000000n);
  });

  it('ip -j: the namespace shows lo + eth0 (+ injected links); the host lists a bridge\'s ports', async () => {
    const boxes = new Map<string, FakeSandbox>([[K, { ino: 0xe0000001n, bridge: 'hlg7', eth0: { address: '10.213.0.114', prefix: 28 }, hostIfindex: 100 }]]);
    const h = fakeTc({ sandboxes: () => boxes, bridges: /^hlg\d+$/ });
    h.addLink(0xe0000001n, 'tunl0', { up: false });
    const inside = parseIpLinks((await h.runner.run('nsenter', [`--net=${K}`, 'ip', '-j', 'addr', 'show'])).stdout);
    expect(inside?.map((l) => l.ifname)).toEqual(['lo', 'eth0', 'tunl0']);
    expect(inside?.find((l) => l.ifname === 'eth0')).toMatchObject({ ifindex: 2, linkIndex: 100, linkNetnsid: 0, inet: [{ local: '10.213.0.114', prefixlen: 28 }] });
    const ports = parseIpLinks((await h.runner.run('ip', ['-j', 'link', 'show', 'master', 'hlg7'])).stdout);
    expect(ports).toEqual([expect.objectContaining({ ifindex: 100, linkIndex: 2, master: 'hlg7' })]);
    expect(parseIpLinks((await h.runner.run('ip', ['-j', 'link', 'show', 'master', 'hlg9'])).stdout)).toEqual([]);
    expect((await h.runner.run('tc', ['-V'])).stdout).toMatch(/iproute2/);
  });
});

describe('shapingTargetOf: the target of a workspace network (its labels and subnet)', () => {
  const net = (over: { labels?: Record<string, string>; name?: string; subnet?: string; gateway?: string } = {}) => {
    const spec = workspaceNetworkSpec({ seq: 7, user: 1001, subnet: over.subnet ?? '10.213.0.112/28', netDownMbit: 100, netUpMbit: 20 });
    return { Id: 'x', Name: over.name ?? spec.Name, Labels: { ...spec.Labels, ...over.labels }, IPAM: { Config: over.gateway ? [{ ...spec.IPAM.Config[0], Gateway: over.gateway }] : spec.IPAM.Config } };
  };

  it('reads the caps wsd labelled the network with, its /28 and the bridge host address (the /28 gateway); no IFB', () => {
    expect(workspaceNetworkSpec({ seq: 7, user: 1001, subnet: '10.213.0.112/28', netDownMbit: 100, netUpMbit: 20 }).Labels).toMatchObject({ [LABEL_NET_DOWN]: '100', [LABEL_NET_UP]: '20' });
    expect(workspaceNetworkSpec({ seq: 7, user: 1001, subnet: '10.213.0.112/28' }).Labels).not.toHaveProperty(LABEL_NET_DOWN);
    const tg = shapingTargetOf(net());
    expect(tg).toEqual({ user: 1001, subnet: '10.213.0.112/28', target: T });
    expect(tg?.target).not.toHaveProperty('ifb');
    expect(shapingTargetOf(net({ labels: { [LABEL_NET_UP]: '' } }))?.target.upMbit).toBeUndefined();
    // the gateway inside the /28 is the host's address; one outside it is not believed (the first host instead)
    expect(shapingTargetOf(net({ gateway: '10.213.0.126' }))?.target.hostAddress).toBe('10.213.0.126');
    expect(shapingTargetOf(net({ gateway: '10.213.0.200' }))?.target.hostAddress).toBe('10.213.0.113');
  });

  it('is null for anything that is not a workspace network wsd made (test runs, other names, no /28, a bad cap label)', () => {
    expect(shapingTargetOf(net({ labels: { [LABEL_TEST]: 'real-1' } }))).toBeNull();
    expect(shapingTargetOf(net({ name: 'hlg-jobs' }))).toBeNull();
    expect(shapingTargetOf(net({ name: 'hlg-net-0' }))).toBeNull();
    expect(shapingTargetOf({ ...net(), IPAM: { Config: [{ Subnet: '10.213.0.0/24', Gateway: '10.213.0.1' }] } })).toBeNull();
    expect(shapingTargetOf({ ...net(), IPAM: { Config: [] } })).toBeNull();
    expect(shapingTargetOf({ ...net(), Labels: { [LABEL_WORKSPACE]: 'x' } })).toBeNull();
    // a label that is not a whole number of Mbit is not one wsd wrote: not a network wsd made
    expect(shapingTargetOf(net({ labels: { [LABEL_NET_DOWN]: '100; rm -rf' } }))).toBeNull();
    expect(shapingTargetOf(net({ labels: { [LABEL_NET_UP]: '0' } }))).toBeNull();
    expect(shapingTargetOf(net({ labels: { [LABEL_NET_UP]: '10001' } }))).toBeNull();
  });
});
