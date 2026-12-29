/**
 * Test-only host simulations for wsd's tests: `fakeHost` (loop devices, mounts, image sizes behind a recording
 * command runner), `fakeNetfilter` (iptables / ip6tables chains) and `fakeTc` (tc / ip / nsenter: the host's network
 * namespace with its own `eth0` and the workspace bridges, the workspace containers' namespaces — `dockerSandboxes`
 * links them to the fake Engine's SandboxKeys —, qdiscs, HTB classes, u32 filters, printed as iproute2 6.x prints
 * them). Never imported by product code.
 */
import fsp from 'node:fs/promises';
import type { FakeDocker } from '../testing/fakeDocker';
import { NETNS_INO_BASE } from '../testing/fakeDocker';
import { formatIpv4, parseCidr, parseIpv4, workspaceBridgeName } from './docker';
import { recordingRunner, type CommandResult } from './runner';
import type { NetnsId, NetnsIdentity } from './shaping';
import { GIB, MIB, type VolumeProbe } from './volumes';

/**
 * A host simulation for the executor: loop devices, mounts and the image file sizes. `gate(file, args)` may return
 * a promise a command waits for (a long e2fsck / resize2fs), `dumpe2fs` the answer of `dumpe2fs -h`.
 */
export function fakeHost(opts: { fsck?: number; directIoFails?: boolean; umountBusy?: number; freeBytes?: number; gate?: (file: string, args: readonly string[]) => Promise<void> | undefined; dumpe2fs?: string } = {}) {
  const mounted = new Set<string>();
  const loops = new Map<string, string>(); // dev → image
  let next = 3;
  let busy = opts.umountBusy ?? 0;
  const probe: VolumeProbe = {
    isMounted: async (dir) => mounted.has(dir),
    statfs: async (dir) =>
      mounted.has(dir)
        ? { bsize: 4096, blocks: 1000, bfree: 100, bavail: 100, files: 50, ffree: 10 }
        : { bsize: 4096, blocks: 1e9, bfree: (opts.freeBytes ?? 1000 * GIB) / 4096, bavail: (opts.freeBytes ?? 1000 * GIB) / 4096, files: 1e6, ffree: 1e6 },
  };
  const runner = recordingRunner(async (file, args): Promise<CommandResult | undefined> => {
    await opts.gate?.(file, args);
    const ok = (stdout = ''): CommandResult => ({ code: 0, stdout, stderr: '' });
    if (file === 'dumpe2fs' && opts.dumpe2fs !== undefined) return ok(opts.dumpe2fs);
    const size = (s: string) => (s.endsWith('G') ? Number(s.slice(0, -1)) * GIB : s.endsWith('M') ? Number(s.slice(0, -1)) * MIB : Number(s));
    if (file === 'fallocate' || file === 'truncate') {
      await fsp.truncate(args[2], size(args[1]));
      return ok();
    }
    if (file === 'e2fsck') return { code: opts.fsck ?? 0, stdout: '', stderr: '' };
    if (file === 'losetup' && args[0] === '--find') {
      if (opts.directIoFails && args.includes('--direct-io=on')) return { code: 1, stdout: '', stderr: 'direct io not supported' };
      const dev = `/dev/loop${next++}`;
      loops.set(dev, args[args.length - 1]);
      return ok(dev + '\n');
    }
    if (file === 'losetup' && args[0] === '--list') {
      const img = args[args.length - 1];
      return ok([...loops].filter(([, i]) => i === img).map(([dev]) => dev + '\n').join(''));
    }
    if (file === 'losetup' && args[0] === '-d') {
      loops.delete(args[1]);
      return ok();
    }
    if (file === 'mount') {
      mounted.add(args[5]);
      return ok();
    }
    if (file === 'umount') {
      if (busy > 0) {
        busy--;
        return { code: 32, stdout: '', stderr: 'target is busy' };
      }
      mounted.delete(args[0]);
      return ok();
    }
    return undefined;
  });
  return { probe, runner, mounted, loops };
}


/**
 * A fake netfilter: chains of rule strings per tool, `-d a,b` expanded into one rule per address (like the
 * kernel), `-S` listings, `-C` by exact (expanded) rule text. Built-in chains INPUT / FORWARD exist; DOCKER-USER
 * exists unless `noDockerUser`; an ip6tables DOCKER-USER (Docker ≥ 27 with ip6tables on) with `ip6DockerUser`.
 * `fail(tool, argv)` may answer a command instead of the fake (a failure, or a "success" that does nothing).
 */
export function fakeNetfilter(opts: { noDockerUser?: boolean; ip6DockerUser?: boolean; denied?: boolean; fail?: (tool: string, argv: readonly string[]) => CommandResult | undefined } = {}) {
  const tables: Record<string, Map<string, string[]>> = {
    iptables: new Map([
      ['INPUT', ['-A INPUT -i lo -j ACCEPT']],
      ['FORWARD', ['-A FORWARD -j DOCKER-USER']],
    ]),
    ip6tables: new Map([
      ['INPUT', []],
      ['FORWARD', opts.ip6DockerUser ? ['-A FORWARD -j DOCKER-USER'] : []],
    ]),
  };
  if (!opts.noDockerUser) tables.iptables.set('DOCKER-USER', ['-A DOCKER-USER -j RETURN']);
  if (opts.ip6DockerUser) tables.ip6tables.set('DOCKER-USER', ['-A DOCKER-USER -j RETURN']);
  const expand = (chain: string, rule: string[]): string[] => {
    const i = rule.indexOf('-d');
    if (i < 0) return [`-A ${chain} ${rule.join(' ')}`];
    return rule[i + 1].split(',').map((d) => `-A ${chain} ${[...rule.slice(0, i + 1), d, ...rule.slice(i + 2)].join(' ')}`);
  };
  const runner = recordingRunner((tool, argv): CommandResult => {
    const ok = (stdout = ''): CommandResult => ({ code: 0, stdout, stderr: '' });
    const fail = (msg: string, code = 1): CommandResult => ({ code, stdout: '', stderr: msg });
    if (opts.denied) return fail('Permission denied (you must be root)', 4);
    if (argv[0] !== '-w' || argv[1] !== '5') throw new Error(`iptables without -w 5: ${argv.join(' ')}`);
    const injected = opts.fail?.(tool, argv);
    if (injected) return injected;
    const [op, chain, ...rest] = argv.slice(2);
    const t = tables[tool];
    const rules = t.get(chain);
    switch (op) {
      case '-S':
        return rules ? ok([`-N ${chain}`, ...rules].join('\n') + '\n') : fail(`No chain/target/match by that name.`);
      case '-N':
        if (rules) return fail('Chain already exists.');
        t.set(chain, []);
        return ok();
      case '-C': {
        if (!rules) return fail('No chain', 2);
        return expand(chain, rest).every((r) => rules.includes(r)) ? ok() : fail('Bad rule (does a matching rule exist in that chain?).');
      }
      case '-A':
        if (!rules) return fail('No chain', 2);
        if (rest.includes('-j') && !['ACCEPT', 'DROP', 'RETURN'].includes(rest[rest.indexOf('-j') + 1]) && !t.has(rest[rest.indexOf('-j') + 1])) return fail('target missing', 2);
        rules.push(...expand(chain, rest));
        return ok();
      case '-I': {
        if (!rules) return fail('No chain', 2);
        const target = rest[rest.indexOf('-j') + 1];
        if (!['ACCEPT', 'DROP', 'RETURN'].includes(target) && !t.has(target)) return fail('target missing', 2);
        rules.splice(Number(rest[0]) - 1, 0, ...expand(chain, rest.slice(1)));
        return ok();
      }
      case '-D': {
        if (!rules) return fail('No chain', 2);
        if (/^\d+$/.test(rest[0]) && rest.length === 1) {
          const n = Number(rest[0]);
          if (n < 1 || n > rules.length) return fail('Index of deletion too big.');
          rules.splice(n - 1, 1);
          return ok();
        }
        const i = rules.indexOf(expand(chain, rest)[0]);
        if (i < 0) return fail('Bad rule');
        rules.splice(i, 1);
        return ok();
      }
      default:
        return fail(`unexpected ${op}`, 2);
    }
  });
  return { runner, tables };
}

/** The jump `racingDocker` puts above Docker's own (Docker's other FORWARD rules go in at rule 1 as well). */
export const RACING_RULE = '-A FORWARD -j DOCKER-FORWARD';

/**
 * Docker creating a network at the worst moment, `times` times: right after wsd's `-I FORWARD 1 -j DOCKER-USER`
 * (iptables) another rule lands at FORWARD 1, so wsd's listing finds its jump second. With `settles` Docker re-inserts
 * its `-j DOCKER-USER` at rule 1 right after that listing (wsd's next look finds everything in place); without, the
 * other rule stays on top until wsd inserts its jump again. → how often it happened.
 */
export function racingDocker(nf: ReturnType<typeof fakeNetfilter>, o: { times: number; settles: boolean }): { hits: number } {
  const seen = { hits: 0 };
  const jump = '-A FORWARD -j DOCKER-USER';
  let settle = false;
  const run = nf.runner.run.bind(nf.runner);
  nf.runner.run = async (f, a, opts) => {
    const r = await run(f, a, opts);
    const fwd = nf.tables.iptables.get('FORWARD')!;
    const line = f === 'iptables' ? a.slice(2).join(' ') : '';
    if (line === '-I FORWARD 1 -j DOCKER-USER' && seen.hits < o.times) {
      seen.hits++;
      fwd.unshift(RACING_RULE);
      settle = o.settles;
    } else if (line === '-S FORWARD' && settle) {
      settle = false;
      fwd.splice(fwd.indexOf(jump), 1);
      fwd.unshift(jump);
    }
    return r;
  };
  return seen;
}


/** tc's rate as iproute2 prints it (`sprint_rate`, SI units): 100000000 → "100Mbit", 1500000000 → "1500Mbit". */
export function tcRateText(bits: number): string {
  const units = ['', 'K', 'M', 'G', 'T'];
  let i = 0;
  let r = bits;
  for (; i < units.length - 1; i++) {
    if (r < 1000) break;
    if (r % 1000 !== 0 && r < 1000 * 1000) break;
    r /= 1000;
  }
  return `${Math.round(r)}${units[i]}bit`;
}

const ipv4Hex = (a: string) => a.split('.').map((o) => Number(o).toString(16).padStart(2, '0')).join('');

/**
 * A network namespace of the fake host, as the fake Engine (`dockerSandboxes`) or a test says it exists now — keyed by
 * the file that names it (Docker's SandboxKey).
 */
export interface FakeSandbox {
  /** Its inode on nsfs. A sandbox whose `ino` is the host's (`selfIno`) IS the host's namespace: it shares its devices. */
  ino: bigint;
  /** The bridge its `eth0`'s peer is a port of (`hlg<n>`), or none. */
  bridge: string | null;
  /** Its `eth0` (a veth) and the address on it; null = no eth0. */
  eth0: { address: string; prefix: number } | null;
  /** The ifindex of eth0's peer on the host (the bridge's port `veth<hex>`). */
  hostIfindex: number;
}

/** The host NIC `eth0`'s default root qdisc as `tc qdisc show dev eth0` prints it (what a proof bypass would replace). */
export const FAKE_NIC_QDISC = 'qdisc fq_codel 0: root refcnt 2 limit 10240p flows 1024 quantum 1514 target 5ms interval 100ms memory_limit 32Mb ecn drop_batch 64 \n';
/** The host's own network namespace inode by default (`/proc/self/ns/net`, `/proc/1/ns/net`): 4026531840. */
export const FAKE_SELF_INO = 0xf0000000n;
/** nsfs's device in the fake (every namespace file's `dev`). */
export const FAKE_NSFS_DEV = 4n;

const ERRNO_TEXT: Record<string, string> = { ENOENT: 'No such file or directory', EACCES: 'Permission denied', EPERM: 'Operation not permitted' };

/**
 * A fake `tc` / `ip` (iproute2) / `nsenter` (util-linux) host for the shaping tests. Device state lives per network
 * namespace, keyed by inode (`nets`): the host's (`selfIno`, its devices also as `devs`) has a NIC `eth0` with its
 * default `fq_codel` root (`FAKE_NIC_QDISC`) and the bridges `addBridge` made (Docker does; `bridges`: a bridge whose
 * name matches exists on demand — a probe or a workspace whose number the test does not know); each sandbox of
 * `sandboxes()` (the namespaces that exist now: a stopped container's is gone) has `lo` and a veth `eth0` (default
 * root `noqueue`) whose peer is a port of its bridge. Per device: the root qdisc (htb `1:` or the default), HTB
 * classes, leaf qdiscs, u32 filters, a seedable ingress / clsact qdisc (`seedIngress`; never wsd's). `show` prints
 * iproute2 6.x's text format, `ip -j` its JSON (written from iproute2 6.1's print code).
 *
 * `nsenter --net=<file> tc|ip …` (one argv word; anything else exits 255) runs in the namespace `identity(file)` names
 * (an unknown file: exit 1 "cannot open"); `nsenter --version` is util-linux's. `identity` answers the shaper's
 * `NetnsIdentity`: `/proc/self/ns/net` and `/proc/1/ns/net` → the host's, a sandbox's file → its inode, else ENOENT;
 * `setIdentity` overrides one answer (another device, an error, init in another namespace). `fail(file, args)` may
 * answer a command instead of the fake. **Every other program exits 255** — never the recording runner's empty
 * success, so a vacuous pass is impossible.
 */
export function fakeTc(opts: { fail?: (file: string, args: readonly string[]) => CommandResult | undefined; bridges?: RegExp; sandboxes?: () => ReadonlyMap<string, FakeSandbox>; selfIno?: bigint } = {}) {
  interface Filter {
    flowid?: string;
    match: string;
  }
  interface Dev {
    kind: 'bridge' | 'nic' | 'veth';
    root: { handle: string; defaultMinor: string } | null;
    classes: Map<string, { rate: number; ceil: number; leaf?: string }>;
    leaves: Map<string, { handle: string; kind: string }>;
    filters: Filter[];
    /** An ingress or clsact qdisc at `ffff:` (never wsd's: `seedIngress`). */
    ingress: 'ingress' | 'clsact' | null;
  }
  const selfIno = opts.selfIno ?? FAKE_SELF_INO;
  const newDev = (kind: Dev['kind']): Dev => ({ kind, root: null, classes: new Map(), leaves: new Map(), filters: [], ingress: null });
  /** Devices per network namespace (by inode); the host's are `devs`. */
  const nets = new Map<bigint, Map<string, Dev>>();
  const devs = new Map<string, Dev>([['eth0', newDev('nic')]]);
  nets.set(selfIno, devs);
  const extraLinks = new Map<bigint, { name: string; up: boolean }[]>();
  const extraPorts = new Map<string, string[]>();
  const identities = new Map<string, NetnsId>();
  const addBridge = (name: string) => devs.set(name, newDev('bridge'));
  const boxes = () => opts.sandboxes?.() ?? new Map<string, FakeSandbox>();
  const boxByIno = (ino: bigint) => [...boxes().values()].find((b) => b.ino === ino) ?? null;
  const vethName = (ifindex: number) => `veth${ifindex.toString(16)}`;

  const resolve = (file: string): NetnsId => {
    const set = identities.get(file);
    if (set) return set;
    if (file === '/proc/self/ns/net' || file === '/proc/1/ns/net') return { dev: FAKE_NSFS_DEV, ino: selfIno };
    const box = boxes().get(file);
    return box ? { dev: FAKE_NSFS_DEV, ino: box.ino } : { error: 'ENOENT' };
  };
  /** The devices of namespace `ino` (a sandbox's eth0 appears while the sandbox has one). */
  const nsDevs = (ino: bigint): Map<string, Dev> => {
    let m = nets.get(ino);
    if (!m) nets.set(ino, (m = new Map()));
    if (ino !== selfIno && boxByIno(ino)?.eth0 && !m.has('eth0')) m.set('eth0', newDev('veth'));
    return m;
  };

  const ok = (stdout = ''): CommandResult => ({ code: 0, stdout, stderr: '' });
  const err = (stderr: string, code = 2): CommandResult => ({ code, stdout: '', stderr });
  const rateOf = (s: string) => {
    const m = /^(\d+)(k|m|g)?bit$/.exec(s);
    if (!m) throw new Error(`fake tc: rate ${s}`);
    const unit: Record<string, number> = { '': 1, k: 1e3, m: 1e6, g: 1e9 };
    return Number(m[1]) * unit[m[2] ?? ''];
  };
  const showQdisc = (d: Dev) => {
    const lines: string[] = [];
    if (d.root) lines.push(`qdisc htb ${d.root.handle} root refcnt 2 r2q 10 default 0x${d.root.defaultMinor} direct_packets_stat 0 direct_qlen 1000`);
    else lines.push(d.kind === 'nic' ? FAKE_NIC_QDISC.trimEnd() + ' ' : 'qdisc noqueue 0: root refcnt 2 ');
    for (const [parent, l] of d.leaves) lines.push(`qdisc ${l.kind} ${l.handle} parent ${parent} limit 10240p flows 1024 quantum 1514 target 5ms interval 100ms memory_limit 32Mb ecn drop_batch 64 `);
    if (d.ingress === 'ingress') lines.push('qdisc ingress ffff: parent ffff:fff1 ---------------- ');
    if (d.ingress === 'clsact') lines.push('qdisc clsact ffff: parent ffff:fff1 ');
    return lines.join('\n') + '\n';
  };
  const showClass = (d: Dev) =>
    [...d.classes]
      .map(([id, c]) => `class htb ${id} root ${c.leaf ? `leaf ${c.leaf} ` : ''}prio 0 rate ${tcRateText(c.rate)} ceil ${tcRateText(c.ceil)} burst 64Kb cburst 64Kb \n`)
      .join('');
  const showFilters = (list: Filter[]) => {
    if (list.length === 0) return '';
    const out = ['filter protocol ip pref 1 u32 chain 0 ', 'filter protocol ip pref 1 u32 chain 0 fh 800: ht divisor 1 '];
    list.forEach((f, i) => {
      out.push(`filter protocol ip pref 1 u32 chain 0 fh 800::${(0x800 + i).toString(16)} order ${2048 + i} key ht 800 bkt 0 ${f.flowid ? `flowid ${f.flowid} ` : ''}not_in_hw `);
      out.push(`  match ${f.match}`);
    });
    return out.join('\n') + '\n';
  };

  /** `tc …` against the devices of one namespace (the host's: bridges matching `bridges` appear on demand). */
  function tc(m: Map<string, Dev>, isHost: boolean, a: string[]): CommandResult {
    if (a.length === 1 && a[0] === '-V') return ok('tc utility, iproute2-6.1.0, libbpf 1.3.0\n');
    const [obj, verb, devKw, dev, ...rest] = a;
    if (devKw !== 'dev' || dev === undefined) return err(`fake tc: unexpected ${a.join(' ')}`, 255);
    if (isHost && !m.has(dev) && opts.bridges?.test(dev)) addBridge(dev);
    const d = m.get(dev);
    if (!d) return err(`Cannot find device "${dev}"`, 1);
    const line = rest.join(' ');
    if (obj === 'qdisc' && verb === 'show' && rest.length === 0) return ok(showQdisc(d));
    if (obj === 'class' && verb === 'show' && rest.length === 0) return ok(showClass(d));
    if (obj === 'filter' && verb === 'show' && line === 'parent 1:') return ok(showFilters(d.filters));
    if (obj === 'qdisc' && verb === 'del' && line === 'root') {
      if (!d.root) return err('Error: Cannot delete qdisc with handle of zero.');
      d.root = null;
      d.classes.clear();
      d.leaves.clear();
      d.filters = [];
      return ok();
    }
    // `del … ingress` (or clsact) removes whatever sits at ffff:fff1 — the kernel's ingress queue holds either
    if (obj === 'qdisc' && verb === 'del' && (line === 'ingress' || line === 'clsact')) {
      if (!d.ingress) return err('Error: Cannot find specified qdisc on specified device.');
      d.ingress = null;
      return ok();
    }
    let mm: RegExpExecArray | null;
    if (obj === 'qdisc' && verb === 'add' && (mm = /^root handle (\S+) htb default (\S+)$/.exec(line))) {
      if (d.root) return err('Error: Exclusivity flag on, cannot modify.');
      d.root = { handle: mm[1], defaultMinor: mm[2] };
      return ok();
    }
    if (obj === 'qdisc' && verb === 'add' && (mm = /^parent (\S+) handle (\S+) (fq_codel)$/.exec(line))) {
      const c = d.classes.get(mm[1]);
      if (!c) return err('Error: Failed to find specified class.');
      if (d.leaves.has(mm[1])) return err('Error: Exclusivity flag on, cannot modify.');
      d.leaves.set(mm[1], { handle: mm[2], kind: mm[3] });
      c.leaf = mm[2];
      return ok();
    }
    if (obj === 'class' && verb === 'add' && (mm = /^parent 1: classid (\S+) htb rate (\S+) ceil (\S+) burst \d+ cburst \d+ quantum \d+$/.exec(line))) {
      if (!d.root) return err('Error: Specified qdisc kind is unknown.');
      if (d.classes.has(mm[1])) return err('RTNETLINK answers: File exists');
      d.classes.set(mm[1], { rate: rateOf(mm[2]), ceil: rateOf(mm[3]) });
      return ok();
    }
    if (obj === 'filter' && verb === 'add' && (mm = /^parent 1: protocol ip prio 1 u32 match ip (src|dst) (\S+)\/32 flowid (\S+)$/.exec(line))) {
      if (!d.root) return err("Error: Parent Qdisc doesn't exists.");
      d.filters.push({ flowid: mm[3], match: `${ipv4Hex(mm[2])}/ffffffff at ${mm[1] === 'src' ? 12 : 16}` });
      return ok();
    }
    return err(`fake tc: unexpected ${a.join(' ')}`, 255);
  }

  // `ip -j` objects in iproute2 6.1's key order (ip/ipaddress.c print_linkinfo; lib/utils.c print_name_and_link)
  const inetInfo = (address: string, prefix: number, label: string) => {
    const n = parseIpv4(address) ?? 0;
    const size = 2 ** (32 - prefix);
    return { family: 'inet', local: address, prefixlen: prefix, broadcast: formatIpv4(Math.floor(n / size) * size + size - 1), scope: 'global', label, valid_life_time: 4294967295, preferred_life_time: 4294967295 };
  };
  const lo = () => ({
    ifindex: 1,
    ifname: 'lo',
    flags: ['LOOPBACK', 'UP', 'LOWER_UP'],
    mtu: 65536,
    qdisc: 'noqueue',
    operstate: 'UNKNOWN',
    group: 'default',
    txqlen: 1000,
    link_type: 'loopback',
    address: '00:00:00:00:00:00',
    broadcast: '00:00:00:00:00:00',
    addr_info: [{ family: 'inet', local: '127.0.0.1', prefixlen: 8, scope: 'host', label: 'lo', valid_life_time: 4294967295, preferred_life_time: 4294967295 }],
  });
  const extra = (ino: bigint, from: number) =>
    (extraLinks.get(ino) ?? []).map((l, i) => ({
      ifindex: from + i,
      link: null,
      ifname: l.name,
      flags: ['NOARP', ...(l.up ? ['UP', 'LOWER_UP'] : [])],
      mtu: 1480,
      qdisc: 'noop',
      operstate: l.up ? 'UNKNOWN' : 'DOWN',
      group: 'default',
      txqlen: 1000,
      link_type: 'ipip',
      address: '0.0.0.0',
      broadcast: '0.0.0.0',
      addr_info: [],
    }));
  const addrShow = (ino: bigint): unknown[] => {
    if (ino === selfIno) {
      const nic = { ifindex: 2, ifname: 'eth0', flags: ['BROADCAST', 'MULTICAST', 'UP', 'LOWER_UP'], mtu: 1500, qdisc: 'fq_codel', operstate: 'UP', group: 'default', txqlen: 1000, link_type: 'ether', address: '48:b0:2d:00:00:20', broadcast: 'ff:ff:ff:ff:ff:ff', addr_info: [inetInfo('192.168.1.20', 24, 'eth0')] };
      const bridges = [...devs].filter(([, d]) => d.kind === 'bridge').map(([name], i) => ({ ifindex: 10 + i, ifname: name, flags: ['BROADCAST', 'MULTICAST', 'UP', 'LOWER_UP'], mtu: 1500, qdisc: 'noqueue', operstate: 'UP', group: 'default', link_type: 'ether', address: '02:42:00:00:00:00', broadcast: 'ff:ff:ff:ff:ff:ff', addr_info: [] }));
      return [lo(), nic, ...bridges, ...extra(ino, 1000)];
    }
    const box = boxByIno(ino);
    const eth0 = box?.eth0
      ? [{ ifindex: 2, link_index: box.hostIfindex, ifname: 'eth0', flags: ['BROADCAST', 'MULTICAST', 'UP', 'LOWER_UP'], mtu: 1500, qdisc: nsDevs(ino).get('eth0')?.root ? 'htb' : 'noqueue', operstate: 'UP', group: 'default', link_type: 'ether', address: `02:42:${ipv4Hex(box.eth0.address).replace(/(..)(?!$)/g, '$1:')}`, broadcast: 'ff:ff:ff:ff:ff:ff', link_netnsid: 0, addr_info: [inetInfo(box.eth0.address, box.eth0.prefix, 'eth0')] }]
      : [];
    return [lo(), ...eth0, ...extra(ino, 3)];
  };
  const port = (ifindex: number, linkIndex: number, ifname: string, master: string, netnsid: number) => ({
    ifindex,
    link_index: linkIndex,
    ifname,
    flags: ['BROADCAST', 'MULTICAST', 'UP', 'LOWER_UP'],
    mtu: 1500,
    qdisc: 'noqueue',
    master,
    operstate: 'UP',
    linkmode: 'DEFAULT',
    group: 'default',
    link_type: 'ether',
    address: `7a:3c:91:${ifindex.toString(16).padStart(6, '0').replace(/(..)(?!$)/g, '$1:')}`,
    broadcast: 'ff:ff:ff:ff:ff:ff',
    link_netnsid: netnsid,
  });
  const portsOf = (br: string) => [
    ...[...boxes().values()].filter((b) => b.bridge === br && b.eth0 && b.ino !== selfIno).map((b) => port(b.hostIfindex, 2, vethName(b.hostIfindex), br, Number(b.ino % 1000n))),
    ...(extraPorts.get(br) ?? []).map((name, i) => port(300 + i, 2, name, br, 90 + i)),
  ];

  /** `ip …` in namespace `ino`: `-V`, `-j addr show`, and on the host `-j link show master <bridge>`. */
  function ip(ino: bigint, a: string[]): CommandResult {
    if (a.length === 1 && a[0] === '-V') return ok('ip utility, iproute2-6.1.0, libbpf 1.3.0\n');
    const line = a.join(' ');
    if (line === '-j addr show') return ok(JSON.stringify(addrShow(ino)) + '\n');
    const mm = /^-j link show master (\S+)$/.exec(line);
    if (mm) {
      const br = mm[1];
      if (ino === selfIno && !devs.has(br) && opts.bridges?.test(br)) addBridge(br);
      // iproute2's invarg(): exit(-1)
      if (ino !== selfIno || devs.get(br)?.kind !== 'bridge') return err(`Error: argument "${br}" is wrong: Device does not exist\n`, 255);
      return ok(JSON.stringify(portsOf(br)) + '\n');
    }
    return err(`fake ip: unexpected ${line}`, 255);
  }

  /** `nsenter --net=<file> tc|ip …`, or `nsenter --version`. */
  function nsenter(a: string[]): CommandResult {
    if (a.length === 1 && a[0] === '--version') return ok('nsenter from util-linux 2.39.3\n');
    const m = /^--net=(\/.+)$/.exec(a[0] ?? '');
    if (!m) return err(`fake nsenter: unexpected ${a.join(' ')}`, 255);
    const id = resolve(m[1]);
    if ('error' in id) return err(`nsenter: cannot open ${m[1]}: ${ERRNO_TEXT[id.error] ?? id.error}\n`, 1);
    if (id.dev !== FAKE_NSFS_DEV) return err("nsenter: reassociate to namespace 'ns/net' failed: Invalid argument\n", 1);
    const [prog, ...rest] = a.slice(1);
    if (prog === 'tc') return tc(nsDevs(id.ino), id.ino === selfIno, rest);
    if (prog === 'ip') return ip(id.ino, rest);
    return err(`fake nsenter: unexpected ${a.join(' ')}`, 255);
  }

  const runner = recordingRunner((file, args): CommandResult => {
    const injected = opts.fail?.(file, args);
    if (injected) return injected;
    if (file === 'nsenter') return nsenter([...args]);
    if (file === 'tc') return tc(devs, true, [...args]);
    if (file === 'ip') return ip(selfIno, [...args]);
    return err(`fake host: no ${file} here (only tc, ip and nsenter)`, 255);
  });

  /** A device of namespace `ino` (default the host's); throws when there is none. */
  const dev = (name: string, ino: bigint = selfIno): Dev => {
    const d = nsDevs(ino).get(name);
    if (!d) throw new Error(`fakeTc: no device ${name} in namespace ${ino}`);
    return d;
  };
  const identity: NetnsIdentity = async (file) => resolve(file);
  return {
    runner,
    /** The host's devices (its own namespace). */
    devs,
    /** Every namespace's devices, by inode. */
    nets,
    addBridge,
    selfIno,
    nsfsDev: FAKE_NSFS_DEV,
    /** The shaper's `netnsIdentity`. */
    identity,
    /** Override what `identity(path)` (and `nsenter --net=<path>`) finds. */
    setIdentity: (path: string, value: NetnsId) => void identities.set(path, value),
    /** An extra link in namespace `ino` (a fallback tunnel such as `tunl0`; `up`: someone brought it up). */
    addLink: (ino: bigint, name: string, o: { up: boolean }) => void extraLinks.set(ino, [...(extraLinks.get(ino) ?? []), { name, up: o.up }]),
    /** An extra port of a host bridge (a second container's veth). */
    addPort: (bridge: string, name: string) => void extraPorts.set(bridge, [...(extraPorts.get(bridge) ?? []), name]),
    /** An ingress (or clsact) qdisc on a device — an earlier release's redirect, or someone else's. */
    seedIngress: (name: string, o: { ino?: bigint; kind?: 'ingress' | 'clsact' } = {}) => void (dev(name, o.ino).ingress = o.kind ?? 'ingress'),
    /** `tc qdisc show dev <name>` in namespace `ino` (default the host's). */
    qdiscShow: (name: string, ino?: bigint) => showQdisc(dev(name, ino)),
    dev,
  };
}

/**
 * Links `fakeTc` to the fake Engine (one source of truth): the namespace of every running container with a sandbox,
 * keyed by the SandboxKey its inspect reports now (honouring the `sandboxKey` option); its inode `netnsIno`, the bridge
 * `hlg<n>` of its network `hlg-net-<n>`, its address on eth0 (the network's prefix), and its host-side port's ifindex
 * `100 + (netnsIno - NETNS_INO_BASE)`. A stopped container's namespace is gone with it.
 */
export function dockerSandboxes(fake: FakeDocker): () => Map<string, FakeSandbox> {
  return () => {
    const out = new Map<string, FakeSandbox>();
    for (const c of fake.containers.values()) {
      if (c.state !== 'running' || c.sandbox === null || c.netnsIno === null) continue;
      const mode = (c.spec as { HostConfig?: { NetworkMode?: string } }).HostConfig?.NetworkMode ?? '';
      const seq = /^hlg-net-([1-9][0-9]*)$/.exec(mode)?.[1];
      const net = [...fake.networks.values()].find((n) => n.Name === mode);
      const prefix = (net?.subnet ? parseCidr(net.subnet)?.bits : undefined) ?? 28;
      out.set(fake.sandboxKeyOf(c), {
        ino: c.netnsIno,
        bridge: seq ? workspaceBridgeName(Number(seq)) : null,
        eth0: c.ip ? { address: c.ip, prefix } : null,
        hostIfindex: 100 + Number(c.netnsIno - NETNS_INO_BASE),
      });
    }
    return out;
  };
}
