/**
 * Test-only host simulations for wsd's tests: `fakeHost` (loop devices, mounts, image sizes behind a recording
 * command runner), `fakeNetfilter` (iptables / ip6tables chains) and `fakeTc` (tc / ip: qdiscs, HTB classes, u32
 * filters, the ingress redirect, IFB links, printed as iproute2 6.x prints them). Never imported by product code.
 */
import fsp from 'node:fs/promises';
import { recordingRunner, type CommandResult } from './runner';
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
 * A fake `tc` / `ip` (iproute2) for the shaping tests: per device the root qdisc (htb `1:` or the default), HTB classes,
 * leaf qdiscs, u32 filters, the ingress qdisc with its mirred filter; IFB links. `show` prints iproute2 6.x's text
 * format. Bridges exist when `addBridge` made them (Docker does); `ip link add … type ifb` makes an IFB unless `noIfb`
 * (the module is missing). `fail(file, args)` may answer a command instead of the fake. `bridges`: a bridge whose name
 * matches exists on demand (Docker made it: a probe or a workspace whose number the test does not know).
 */
export function fakeTc(opts: { noIfb?: boolean; fail?: (file: string, args: readonly string[]) => CommandResult | undefined; bridges?: RegExp } = {}) {
  interface Filter {
    flowid?: string;
    match: string;
    redirect?: string;
  }
  interface Dev {
    kind: 'bridge' | 'ifb';
    up: boolean;
    root: { handle: string; defaultMinor: string } | null;
    classes: Map<string, { rate: number; ceil: number; leaf?: string }>;
    leaves: Map<string, { handle: string; kind: string }>;
    filters: Filter[];
    ingress: boolean;
    ingressFilters: Filter[];
  }
  const devs = new Map<string, Dev>();
  const newDev = (kind: Dev['kind']): Dev => ({ kind, up: kind === 'bridge', root: null, classes: new Map(), leaves: new Map(), filters: [], ingress: false, ingressFilters: [] });
  const addBridge = (name: string) => devs.set(name, newDev('bridge'));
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
    else lines.push(d.kind === 'bridge' ? 'qdisc noqueue 0: root refcnt 2 ' : 'qdisc fq_codel 0: root refcnt 2 limit 10240p flows 1024 quantum 1514 target 5ms interval 100ms memory_limit 32Mb ecn drop_batch 64 ');
    for (const [parent, l] of d.leaves) lines.push(`qdisc ${l.kind} ${l.handle} parent ${parent} limit 10240p flows 1024 quantum 1514 target 5ms interval 100ms memory_limit 32Mb ecn drop_batch 64 `);
    if (d.ingress) lines.push('qdisc ingress ffff: parent ffff:fff1 ---------------- ');
    return lines.join('\n') + '\n';
  };
  const showClass = (d: Dev) =>
    [...d.classes]
      .map(([id, c]) => `class htb ${id} root ${c.leaf ? `leaf ${c.leaf} ` : ''}prio 0 rate ${tcRateText(c.rate)} ceil ${tcRateText(c.ceil)} burst 64Kb cburst 64Kb \n`)
      .join('');
  const showFilters = (list: Filter[], proto: string) => {
    if (list.length === 0) return '';
    const out = [`filter protocol ${proto} pref 1 u32 chain 0 `, `filter protocol ${proto} pref 1 u32 chain 0 fh 800: ht divisor 1 `];
    list.forEach((f, i) => {
      const node = (0x800 + i).toString(16);
      out.push(`filter protocol ${proto} pref 1 u32 chain 0 fh 800::${node} order ${2048 + i} key ht 800 bkt 0 ${f.flowid ? `flowid ${f.flowid} ` : 'terminal flowid '}not_in_hw `);
      out.push(`  match ${f.match}`);
      if (f.redirect) out.push(`\taction order 1: mirred (Egress Redirect to device ${f.redirect}) stolen`, ' \tindex 1 ref 1 bind 1', '');
    });
    return out.join('\n') + '\n';
  };
  const runner = recordingRunner((file, args): CommandResult | undefined => {
    const injected = opts.fail?.(file, args);
    if (injected) return injected;
    const a = [...args];
    if (file === 'ip') {
      if (a[0] === '-o' && a[1] === 'link' && a[2] === 'show' && a[3] === 'dev') {
        const d = devs.get(a[4]);
        if (!d) return err(`Device "${a[4]}" does not exist.`, 1);
        const flags = d.kind === 'ifb' ? `BROADCAST,NOARP${d.up ? ',UP,LOWER_UP' : ''}` : 'BROADCAST,MULTICAST,UP,LOWER_UP';
        return ok(`41: ${a[4]}: <${flags}> mtu 1500 qdisc ${d.root ? 'htb' : 'noqueue'} state ${d.up ? 'UNKNOWN' : 'DOWN'} mode DEFAULT group default qlen 32\\    link/ether 6e:2a:1b:00:00:01 brd ff:ff:ff:ff:ff:ff\n`);
      }
      if (a.join(' ').match(/^link add name \S+ type ifb$/)) {
        if (opts.noIfb) return err('Error: Unknown device type.');
        if (devs.has(a[3])) return err('RTNETLINK answers: File exists');
        devs.set(a[3], newDev('ifb'));
        return ok();
      }
      if (a[0] === 'link' && a[1] === 'set' && a[2] === 'dev' && a[4] === 'up') {
        const d = devs.get(a[3]);
        if (!d) return err(`Cannot find device "${a[3]}"`, 1);
        d.up = true;
        return ok();
      }
      if (a[0] === 'link' && a[1] === 'del' && a[2] === 'dev') {
        if (!devs.has(a[3]) || devs.get(a[3])!.kind !== 'ifb') return err(`Cannot find device "${a[3]}"`, 1);
        devs.delete(a[3]);
        // a mirred redirect to it is gone with it (the kernel drops such packets; the action stays, pointing nowhere)
        return ok();
      }
      return err(`fake ip: unexpected ${a.join(' ')}`, 255);
    }
    if (file !== 'tc') return undefined;
    const [obj, verb, devKw, dev, ...rest] = a;
    if (devKw !== 'dev') return err(`fake tc: unexpected ${a.join(' ')}`, 255);
    if (!devs.has(dev) && opts.bridges?.test(dev)) addBridge(dev);
    const d = devs.get(dev);
    if (!d) return err(`Cannot find device "${dev}"`, 1);
    const line = rest.join(' ');
    if (obj === 'qdisc' && verb === 'show' && rest.length === 0) return ok(showQdisc(d));
    if (obj === 'class' && verb === 'show' && rest.length === 0) return ok(showClass(d));
    if (obj === 'filter' && verb === 'show' && line === 'parent 1:') return ok(showFilters(d.filters, 'ip'));
    if (obj === 'filter' && verb === 'show' && line === 'parent ffff:') return ok(showFilters(d.ingressFilters, 'all'));
    if (obj === 'qdisc' && verb === 'del' && line === 'root') {
      if (!d.root) return err('Error: Cannot delete qdisc with handle of zero.');
      d.root = null;
      d.classes.clear();
      d.leaves.clear();
      d.filters = [];
      return ok();
    }
    if (obj === 'qdisc' && verb === 'del' && line === 'ingress') {
      if (!d.ingress) return err('Error: Cannot find specified qdisc on specified device.');
      d.ingress = false;
      d.ingressFilters = [];
      return ok();
    }
    let m: RegExpExecArray | null;
    if (obj === 'qdisc' && verb === 'add' && (m = /^root handle (\S+) htb default (\S+)$/.exec(line))) {
      if (d.root) return err('Error: Exclusivity flag on, cannot modify.');
      d.root = { handle: m[1], defaultMinor: m[2] };
      return ok();
    }
    if (obj === 'qdisc' && verb === 'add' && (m = /^parent (\S+) handle (\S+) (fq_codel)$/.exec(line))) {
      const c = d.classes.get(m[1]);
      if (!c) return err('Error: Failed to find specified class.');
      if (d.leaves.has(m[1])) return err('Error: Exclusivity flag on, cannot modify.');
      d.leaves.set(m[1], { handle: m[2], kind: m[3] });
      c.leaf = m[2];
      return ok();
    }
    if (obj === 'class' && verb === 'add' && (m = /^parent 1: classid (\S+) htb rate (\S+) ceil (\S+) burst \d+ cburst \d+ quantum \d+$/.exec(line))) {
      if (!d.root) return err('Error: Specified qdisc kind is unknown.');
      if (d.classes.has(m[1])) return err('RTNETLINK answers: File exists');
      d.classes.set(m[1], { rate: rateOf(m[2]), ceil: rateOf(m[3]) });
      return ok();
    }
    if (obj === 'filter' && verb === 'add' && (m = /^parent 1: protocol ip prio 1 u32 match ip (src|dst) (\S+)\/32 flowid (\S+)$/.exec(line))) {
      if (!d.root) return err('Error: Parent Qdisc doesn\'t exists.');
      d.filters.push({ flowid: m[3], match: `${ipv4Hex(m[2])}/ffffffff at ${m[1] === 'src' ? 12 : 16}` });
      return ok();
    }
    if (obj === 'qdisc' && verb === 'add' && line === 'handle ffff: ingress') {
      if (d.ingress) return err('Error: Exclusivity flag on, cannot modify.');
      d.ingress = true;
      return ok();
    }
    if (obj === 'filter' && verb === 'add' && (m = /^parent ffff: protocol all prio 1 u32 match u32 0 0 action mirred egress redirect dev (\S+)$/.exec(line))) {
      if (!d.ingress) return err('Error: Parent Qdisc doesn\'t exists.');
      if (!devs.has(m[1])) return err(`Cannot find device "${m[1]}"`, 1);
      d.ingressFilters.push({ match: '00000000/00000000 at 0', redirect: m[1] });
      return ok();
    }
    return err(`fake tc: unexpected ${a.join(' ')}`, 255);
  });
  return { runner, devs, addBridge };
}
