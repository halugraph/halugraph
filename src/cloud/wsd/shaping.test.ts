import { LABEL_NET_DOWN, LABEL_NET_UP, LABEL_TEST, LABEL_WORKSPACE, workspaceNetworkSpec } from './docker';
import { SKIPPED_INTERFACE_RE } from './firewall';
import {
  burstBytes,
  createShaper,
  EXEMPT_MBIT,
  filterKinds,
  NET_MODULES,
  parseHtbClasses,
  parseLinkFlags,
  parseQdiscs,
  parseU32Filters,
  shapingInstallCommands,
  shapingProblems,
  shapingTargetOf,
  UPLINK_METHOD,
  workspaceIfbName,
  type ShapingTarget,
} from './shaping';
import { fakeTc, tcRateText } from './testHost';

const T: ShapingTarget = { seq: 7, bridge: 'hlg7', ifb: 'hlgup7', hostAddress: '10.213.0.113', downMbit: 100, upMbit: 50 };
const text = (c: { file: string; args: readonly string[]; mayFail?: boolean }) => `${c.file} ${c.args.join(' ')}${c.mayFail ? '  # may fail' : ''}`;

/**
 * iproute2 6.x's output for T as installed — written from iproute2's print code (q_htb.c, f_u32.c, m_mirred.c), not
 * captured on ornio yet: doctor's probe (`probe:net-limits`) and net.real.test.ts run the same parser against the real
 * `tc` there, and spec §13.11's open items ask for the capture into this fixture.
 */
const REAL = {
  qdisc: `qdisc htb 1: root refcnt 2 r2q 10 default 0x20 direct_packets_stat 0 direct_qlen 1000
qdisc fq_codel 10: parent 1:10 limit 10240p flows 1024 quantum 1514 target 5ms interval 100ms memory_limit 32Mb ecn drop_batch 64
qdisc fq_codel 20: parent 1:20 limit 10240p flows 1024 quantum 1514 target 5ms interval 100ms memory_limit 32Mb ecn drop_batch 64
qdisc ingress ffff: parent ffff:fff1 ----------------
`,
  class: `class htb 1:10 root leaf 10: prio 0 rate 10Gbit ceil 10Gbit burst 1220Kb cburst 1220Kb
class htb 1:20 root leaf 20: prio 0 rate 100Mbit ceil 100Mbit burst 64Kb cburst 64Kb
`,
  filter: `filter protocol ip pref 1 u32 chain 0
filter protocol ip pref 1 u32 chain 0 fh 800: ht divisor 1
filter protocol ip pref 1 u32 chain 0 fh 800::800 order 2048 key ht 800 bkt 0 flowid 1:10 not_in_hw
  match 0ad50071/ffffffff at 12
`,
  ingress: `filter protocol all pref 1 u32 chain 0
filter protocol all pref 1 u32 chain 0 fh 800: ht divisor 1
filter protocol all pref 1 u32 chain 0 fh 800::800 order 2048 key ht 800 bkt 0 terminal flowid not_in_hw
  match 00000000/00000000 at 0
	action order 1: mirred (Egress Redirect to device hlgup7) stolen
 	index 1 ref 1 bind 1

`,
  link: '41: hlgup7: <BROADCAST,NOARP,UP,LOWER_UP> mtu 1500 qdisc htb state UNKNOWN mode DEFAULT group default qlen 32\\    link/ether 6e:2a:1b:00:00:01 brd ff:ff:ff:ff:ff:ff\n',
};

describe('per-workspace bandwidth caps: the plan (spec §13.4 Resources)', () => {
  it('the uplink is shaped through an IFB device (HTB + fq_codel), not policed — the decision, named', () => {
    expect(UPLINK_METHOD).toBe('ifb');
    // sch_ingress: the `ingress` qdisc the redirect hangs on (CONFIG_NET_SCH_INGRESS)
    expect(NET_MODULES).toEqual(['sch_htb', 'sch_fq_codel', 'sch_ingress', 'cls_u32', 'act_mirred', 'ifb']);
  });

  it('names the IFB hlgup<n>: within IFNAMSIZ for every workspace number, and one of the names the firewall skips', () => {
    expect(workspaceIfbName(7)).toBe('hlgup7');
    expect(workspaceIfbName(999_999).length).toBeLessThanOrEqual(15);
    expect(SKIPPED_INTERFACE_RE.test(workspaceIfbName(42))).toBe(true);
  });

  it('is exactly these commands: downlink on hlg<n>, uplink on its IFB, the host ↔ workspace traffic in an unlimited class', () => {
    expect(shapingInstallCommands(T).map(text)).toEqual([
      'tc qdisc del dev hlg7 root  # may fail',
      'tc qdisc del dev hlg7 ingress  # may fail',
      'tc qdisc add dev hlg7 root handle 1: htb default 20',
      `tc class add dev hlg7 parent 1: classid 1:10 htb rate ${EXEMPT_MBIT}mbit ceil ${EXEMPT_MBIT}mbit burst 1250000 cburst 1250000 quantum 60000`,
      'tc class add dev hlg7 parent 1: classid 1:20 htb rate 100mbit ceil 100mbit burst 65536 cburst 65536 quantum 60000',
      'tc qdisc add dev hlg7 parent 1:10 handle 10: fq_codel',
      'tc qdisc add dev hlg7 parent 1:20 handle 20: fq_codel',
      'tc filter add dev hlg7 parent 1: protocol ip prio 1 u32 match ip src 10.213.0.113/32 flowid 1:10',
      'ip link add name hlgup7 type ifb  # may fail',
      'ip link set dev hlgup7 up',
      'tc qdisc del dev hlgup7 root  # may fail',
      'tc qdisc add dev hlgup7 root handle 1: htb default 20',
      `tc class add dev hlgup7 parent 1: classid 1:10 htb rate ${EXEMPT_MBIT}mbit ceil ${EXEMPT_MBIT}mbit burst 1250000 cburst 1250000 quantum 60000`,
      'tc class add dev hlgup7 parent 1: classid 1:20 htb rate 50mbit ceil 50mbit burst 65536 cburst 65536 quantum 60000',
      'tc qdisc add dev hlgup7 parent 1:10 handle 10: fq_codel',
      'tc qdisc add dev hlgup7 parent 1:20 handle 20: fq_codel',
      'tc filter add dev hlgup7 parent 1: protocol ip prio 1 u32 match ip dst 10.213.0.113/32 flowid 1:10',
      'tc qdisc add dev hlg7 handle ffff: ingress',
      'tc filter add dev hlg7 parent ffff: protocol all prio 1 u32 match u32 0 0 action mirred egress redirect dev hlgup7',
    ]);
    // downlink only: no IFB (an old one goes); uplink only: no htb root on the bridge
    expect(shapingInstallCommands({ ...T, upMbit: undefined }).map(text).filter((l) => /ifb|hlgup7|ingress/.test(l))).toEqual(['tc qdisc del dev hlg7 ingress  # may fail', 'ip link del dev hlgup7  # may fail']);
    expect(shapingInstallCommands({ ...T, downMbit: undefined }).map(text).some((l) => /dev hlg7 root handle/.test(l))).toBe(false);
    // no caps: everything of ours goes
    expect(shapingInstallCommands({ ...T, downMbit: undefined, upMbit: undefined }).map(text)).toEqual(['tc qdisc del dev hlg7 root  # may fail', 'tc qdisc del dev hlg7 ingress  # may fail', 'ip link del dev hlgup7  # may fail']);
  });

  it('burst covers 1 ms of the rate and at least one 64 KiB GSO packet', () => {
    expect(burstBytes(50)).toBe(65536);
    expect(burstBytes(1000)).toBe(125000);
    expect(burstBytes(EXEMPT_MBIT)).toBe(1_250_000);
  });

  it('refuses a target it could not express exactly (never a shell word, never a fractional or huge rate)', () => {
    for (const bad of [{ downMbit: 0 }, { downMbit: 1.5 }, { upMbit: 10_001 }, { hostAddress: '10.213.0.113; rm' }, { bridge: 'eth0' }, { ifb: 'eth0' }, { bridge: 'hlg8' }]) {
      expect(() => shapingInstallCommands({ ...T, ...bad } as ShapingTarget), JSON.stringify(bad)).toThrow();
    }
  });
});

describe('reading tc (iproute2 text output)', () => {
  it('parses qdiscs, HTB classes, u32 filters with their matches and mirred redirects, and link flags', () => {
    expect(parseQdiscs(REAL.qdisc)).toEqual([
      { kind: 'htb', handle: '1:', parent: 'root', defaultMinor: '20' },
      { kind: 'fq_codel', handle: '10:', parent: '1:10' },
      { kind: 'fq_codel', handle: '20:', parent: '1:20' },
      { kind: 'ingress', handle: 'ffff:', parent: 'ffff:fff1' },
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
    expect(parseU32Filters(REAL.ingress)).toEqual([{ matches: ['00000000/00000000 at 0'], actions: ['mirred (Egress Redirect to device hlgup7) stolen'], redirectTo: 'hlgup7' }]);
    // the kinds of filter attached (anything but u32 is not wsd's)
    expect(filterKinds(REAL.filter + 'filter protocol all pref 49152 matchall chain 0 \nfilter protocol all pref 49152 matchall chain 0 handle 0x1 flowid 1:10 \n')).toEqual(['u32', 'matchall']);
    expect(filterKinds('')).toEqual([]);
    expect(parseU32Filters('')).toEqual([]);
    expect(parseLinkFlags(REAL.link)).toEqual(['BROADCAST', 'NOARP', 'UP', 'LOWER_UP']);
    expect(parseLinkFlags('')).toBeNull();
  });

  it('tc prints the rates it was given exactly (the fake prints them as iproute2 does)', () => {
    for (const [bits, shown] of [[100e6, '100Mbit'], [50e6, '50Mbit'], [10e9, '10Gbit'], [1.5e9, '1500Mbit'], [33e6, '33Mbit'], [999e3, '999Kbit']] as const) expect(tcRateText(bits)).toBe(shown);
    for (const mbit of [1, 7, 33, 50, 100, 999, 1000, 1500, 10_000]) expect(parseHtbClasses(`class htb 1:20 root prio 0 rate ${tcRateText(mbit * 1e6)} ceil ${tcRateText(mbit * 1e6)} \n`)[0].rateBits).toBe(mbit * 1e6);
  });

  it('shapingProblems: the real output of an installed workspace is in order; each kind of drift is named', () => {
    const live = { qdisc: REAL.qdisc, class: REAL.class, filter: REAL.filter, ingress: REAL.ingress, ifbLink: REAL.link, ifbQdisc: REAL.qdisc.replace(/\nqdisc ingress[^\n]*\n$/, '\n'), ifbClass: REAL.class.replace('100Mbit ceil 100Mbit', '50Mbit ceil 50Mbit'), ifbFilter: REAL.filter.replace('at 12', 'at 16') };
    expect(shapingProblems(T, live)).toEqual([]);
    expect(shapingProblems(T, { ...live, class: live.class.replace('100Mbit ceil 100Mbit', '200Mbit ceil 200Mbit') })).toEqual(['hlg7 (downlink): class 1:20 is 200/200 Mbit (rate/ceil), not 100']);
    expect(shapingProblems(T, { ...live, qdisc: 'qdisc noqueue 0: root refcnt 2 \n' })).toEqual(['hlg7 (downlink): no htb root 1: (default 20)', 'hlg7 (uplink): no ingress qdisc']);
    // the host's own traffic must be the only thing in the unlimited class
    expect(shapingProblems(T, { ...live, filter: live.filter + live.filter.split('\n').slice(2).join('\n').replace('0ad50071/ffffffff', '00000000/00000000') })).toEqual([
      'hlg7 (downlink): the unlimited class 1:10 must hold only the host ↔ workspace traffic (one filter: 10.213.0.113 at 12)',
    ]);
    expect(shapingProblems(T, { ...live, filter: live.filter.replace('at 12', 'at 16') })[0]).toMatch(/one filter: 10\.213\.0\.113 at 12/);
    expect(shapingProblems(T, { ...live, ingress: live.ingress.replace('hlgup7', 'hlgup8') })).toEqual(['hlg7 (uplink): ingress must be redirected to hlgup7 only']);
    // a redirect narrowed to some traffic (here: only what goes to the bridge's address) leaves the rest uncapped
    expect(shapingProblems(T, { ...live, ingress: live.ingress.replace('00000000/00000000 at 0', '0ad50071/ffffffff at 16') })).toEqual(['hlg7 (uplink): ingress must be redirected to hlgup7 only']);
    expect(shapingProblems(T, { ...live, ifbLink: null })).toEqual(['hlgup7 (uplink): missing']);
    expect(shapingProblems(T, { ...live, ifbLink: REAL.link.replace(',UP,LOWER_UP', '') })).toEqual(['hlgup7 (uplink): down']);
    expect(shapingProblems(T, { ...live, ifbQdisc: live.ifbQdisc.replace(/qdisc fq_codel 20:[^\n]*\n/, '') })).toEqual(['hlgup7 (uplink): no fq_codel 20: under 1:20']);
    expect(shapingProblems(T, { ...live, ifbClass: live.ifbClass.replace(/class htb 1:10[^\n]*\n/, '') })).toEqual(['hlgup7 (uplink): class 1:10 (host ↔ workspace, unlimited) is missing']);
    // the unlimited class throttled (its rate, or its ceil alone): the host ↔ workspace traffic is never capped
    expect(shapingProblems(T, { ...live, class: live.class.replace('rate 10Gbit ceil 10Gbit', 'rate 1Mbit ceil 1Mbit') })).toEqual([`hlg7 (downlink): class 1:10 (host ↔ workspace) is 1 Mbit, not unlimited (${EXEMPT_MBIT})`]);
    expect(shapingProblems(T, { ...live, ifbClass: live.ifbClass.replace('rate 10Gbit ceil 10Gbit', 'rate 10Gbit ceil 1Mbit') })).toEqual([expect.stringMatching(/^hlgup7 \(uplink\): class 1:10 \(host ↔ workspace\) is /)]);
    // only wsd's one u32 filter may classify: any other kind (matchall, flower, fw, bpf …), a second u32 node, or an
    // action on the steering filter (skbedit priority picks an HTB class too) is drift, wherever it points
    const matchall = 'filter protocol all pref 49152 matchall chain 0 \nfilter protocol all pref 49152 matchall chain 0 handle 0x1 flowid 1:10 \n  not_in_hw\n';
    expect(shapingProblems(T, { ...live, filter: live.filter + matchall })).toEqual(['hlg7 (downlink): a matchall filter is attached (only wsd\'s one u32 filter may classify)']);
    const flower = 'filter protocol ip pref 2 flower chain 0 \nfilter protocol ip pref 2 flower chain 0 handle 0x1 classid 1:10 \n  eth_type ipv4\n  not_in_hw\n';
    expect(shapingProblems(T, { ...live, ifbFilter: live.ifbFilter + flower })).toEqual(['hlgup7 (uplink): a flower filter is attached (only wsd\'s one u32 filter may classify)']);
    const skbedit = live.filter.replace(/\n$/, '\n\taction order 1:  skbedit  priority 1:10 pipe\n\t index 1 ref 1 bind 1\n');
    expect(shapingProblems(T, { ...live, filter: skbedit })[0]).toMatch(/the unlimited class 1:10 must hold only the host ↔ workspace traffic/);
    const unflowed = live.filter + 'filter protocol ip pref 1 u32 chain 0 fh 800::801 order 2049 key ht 800 bkt 0 not_in_hw \n  match 00000000/00000000 at 0\n\taction order 1:  skbedit  priority 1:10 pipe\n';
    expect(shapingProblems(T, { ...live, filter: unflowed })[0]).toMatch(/the unlimited class 1:10 must hold only the host ↔ workspace traffic/);
    // the ingress: one filter, the redirect, nothing before it (an skbedit there would steer the IFB's HTB)
    const before = 'filter protocol all pref 0 matchall chain 0 \nfilter protocol all pref 0 matchall chain 0 handle 0x1 \n  not_in_hw\n\taction order 1:  skbedit  priority 1:10 pipe\n';
    expect(shapingProblems(T, { ...live, ingress: before + live.ingress })).toEqual(['hlg7 (uplink): a matchall filter is attached (only wsd\'s one u32 filter may classify)']);
    expect(shapingProblems(T, { ...live, ingress: live.ingress.replace(/\tindex 1 ref 1 bind 1/, '\tindex 1 ref 1 bind 1\n\taction order 2:  skbedit  priority 1:10 pipe') })).toEqual(['hlg7 (uplink): ingress must be redirected to hlgup7 only']);
    // no cap asked for: our qdiscs must not be there
    expect(shapingProblems({ ...T, downMbit: undefined, upMbit: undefined }, { ...live, ifbLink: null })).toEqual([
      'hlg7: an htb root although the workspace has no downlink limit',
      'hlg7: an ingress qdisc although the workspace has no uplink limit',
    ]);
    expect(shapingProblems({ ...T, downMbit: undefined, upMbit: undefined }, { qdisc: 'qdisc noqueue 0: root refcnt 2 \n', class: '', filter: '', ingress: '', ifbLink: null, ifbQdisc: '', ifbClass: '', ifbFilter: '' })).toEqual([]);
  });
});

describe('createShaper against a fake tc / ip', () => {
  it('installs on a fresh bridge, then checks clean; a second install changes nothing', async () => {
    const h = fakeTc();
    h.addBridge('hlg7');
    const s = createShaper({ runner: h.runner });
    expect(await s.check(T)).toEqual(['hlg7 (downlink): no htb root 1: (default 20)', 'hlg7 (uplink): no ingress qdisc', 'hlgup7 (uplink): missing']);
    expect(await s.install(T)).toEqual([]);
    expect(await s.check(T)).toEqual([]);
    expect(h.devs.get('hlg7')!.classes.get('1:20')).toMatchObject({ rate: 100e6, ceil: 100e6 });
    expect(h.devs.get('hlgup7')!.classes.get('1:20')).toMatchObject({ rate: 50e6, ceil: 50e6 });
    expect(h.devs.get('hlgup7')!.up).toBe(true);
    expect(await s.install(T)).toEqual([]);
    expect(await s.check(T)).toEqual([]);
    // no shell, a fixed environment: every command is tc or ip with its argv
    expect(new Set(h.runner.calls.map((c) => c.file))).toEqual(new Set(['tc', 'ip']));
  });

  it('install reads back what it built: a command that exits 0 without effect is reported, never taken on trust', async () => {
    const h = fakeTc({ fail: (f, a) => (f === 'tc' && a[0] === 'filter' && a[1] === 'add' && a.includes('src') ? { code: 0, stdout: '', stderr: '' } : undefined) });
    h.addBridge('hlg7');
    expect(await createShaper({ runner: h.runner }).install(T)).toEqual(['hlg7 (downlink): the unlimited class 1:10 must hold only the host ↔ workspace traffic (one filter: 10.213.0.113 at 12)']);
  });

  it('drift (a class, the ingress redirect or the IFB gone) is found by check and repaired by install', async () => {
    const h = fakeTc();
    h.addBridge('hlg7');
    const s = createShaper({ runner: h.runner });
    await s.install(T);
    h.devs.get('hlg7')!.classes.delete('1:20');
    h.devs.get('hlg7')!.ingress = false;
    h.devs.get('hlg7')!.ingressFilters = [];
    h.devs.delete('hlgup7');
    expect(await s.check(T)).toEqual(['hlg7 (downlink): class 1:20 (the limit) is missing', 'hlg7 (uplink): no ingress qdisc', 'hlgup7 (uplink): missing']);
    expect(await s.install(T)).toEqual([]);
    expect(await s.check(T)).toEqual([]);
  });

  it('a command that fails is reported with its reason; a missing ifb module fails the uplink (never a silent fallback)', async () => {
    const h = fakeTc({ fail: (f, a) => (f === 'tc' && a.join(' ').includes('classid 1:20 htb rate 100mbit') ? { code: 2, stdout: '', stderr: 'Error: Specified qdisc kind is unknown.' } : undefined) });
    h.addBridge('hlg7');
    const s = createShaper({ runner: h.runner });
    const problems = await s.install(T);
    expect(problems[0]).toBe('tc class add dev hlg7 parent 1: classid 1:20 htb rate 100mbit ceil 100mbit burst 65536 cburst 65536 quantum 60000: Error: Specified qdisc kind is unknown.');
    const n = fakeTc({ noIfb: true });
    n.addBridge('hlg7');
    const s2 = createShaper({ runner: n.runner });
    expect((await s2.install(T)).join('\n')).toMatch(/ip link set dev hlgup7 up: Cannot find device "hlgup7"/);
    // a bridge that is not there (Docker removed the network meanwhile)
    const g = fakeTc();
    expect((await createShaper({ runner: g.runner }).install(T)).join('\n')).toMatch(/Cannot find device "hlg7"/);
  });

  it('limits that changed (or went away) replace the old tree at the next install; remove deletes the IFB', async () => {
    const h = fakeTc();
    h.addBridge('hlg7');
    const s = createShaper({ runner: h.runner });
    await s.install(T);
    const faster = { ...T, downMbit: 200, upMbit: undefined };
    expect(await s.check(faster)).toEqual(['hlg7 (downlink): class 1:20 is 100/100 Mbit (rate/ceil), not 200', 'hlg7: an ingress qdisc although the workspace has no uplink limit']);
    expect(await s.install(faster)).toEqual([]);
    expect(await s.check(faster)).toEqual([]);
    expect(h.devs.has('hlgup7')).toBe(false);
    await s.install(T);
    expect(h.devs.has('hlgup7')).toBe(true);
    await s.remove(7);
    expect(h.devs.has('hlgup7')).toBe(false);
    await expect(s.remove(7)).resolves.toBeUndefined();
  });
});

describe('shapingTargetOf: the target of a workspace network (its labels and subnet)', () => {
  const net = (over: { labels?: Record<string, string>; name?: string; subnet?: string } = {}) => {
    const spec = workspaceNetworkSpec({ seq: 7, user: 1001, subnet: over.subnet ?? '10.213.0.112/28', netDownMbit: 100, netUpMbit: 50 });
    return { Id: 'x', Name: over.name ?? spec.Name, Labels: { ...spec.Labels, ...over.labels }, IPAM: { Config: spec.IPAM.Config } };
  };

  it('reads the caps wsd labelled the network with and the bridge host address (the /28 gateway)', () => {
    expect(workspaceNetworkSpec({ seq: 7, user: 1001, subnet: '10.213.0.112/28', netDownMbit: 100, netUpMbit: 50 }).Labels).toMatchObject({ [LABEL_NET_DOWN]: '100', [LABEL_NET_UP]: '50' });
    expect(workspaceNetworkSpec({ seq: 7, user: 1001, subnet: '10.213.0.112/28' }).Labels).not.toHaveProperty(LABEL_NET_DOWN);
    expect(shapingTargetOf(net())).toEqual({ user: 1001, target: T });
    expect(shapingTargetOf(net({ labels: { [LABEL_NET_UP]: '' } }))?.target.upMbit).toBeUndefined();
  });

  it('is null for anything that is not a workspace network wsd made (test runs, other names, no /28)', () => {
    expect(shapingTargetOf(net({ labels: { [LABEL_TEST]: 'real-1' } }))).toBeNull();
    expect(shapingTargetOf(net({ name: 'hlg-jobs' }))).toBeNull();
    expect(shapingTargetOf(net({ name: 'hlg-net-0' }))).toBeNull();
    expect(shapingTargetOf({ ...net(), IPAM: { Config: [] } })).toBeNull();
    expect(shapingTargetOf({ ...net(), Labels: { [LABEL_WORKSPACE]: 'x' } })).toBeNull();
    // a label that is not a whole number of Mbit is not one wsd wrote: not a network wsd made
    expect(shapingTargetOf(net({ labels: { [LABEL_NET_DOWN]: '100; rm -rf' } }))).toBeNull();
  });
});
