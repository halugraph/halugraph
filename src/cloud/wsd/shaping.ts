/**
 * Per-workspace bandwidth caps (spec §13.4 Resources): cloud.yaml `limits.net_down_mbit` (to the workspace) and
 * `limits.net_up_mbit` (from it), ACL overrides within `limits_max`; unset = no cap. Enforced with `tc` on the
 * workspace's own bridge `hlg<n>`, so everything the workspace's containers send or receive shares one budget:
 *
 *   downlink   egress of `hlg<n>` (host → containers): `htb` root `1:` (default class `1:20`), `1:20` at the cap,
 *              `1:10` unlimited (`EXEMPT_MBIT`), `fq_codel` under each; a u32 filter puts packets **from** the bridge's
 *              own address (the /28's gateway) into `1:10`.
 *   uplink     ingress of `hlg<n>` (containers → host) is redirected (`ingress` qdisc, u32 match-all, `mirred egress
 *              redirect`) to the IFB device `hlgup<n>`, whose egress has the same tree (the filter matches packets **to**
 *              the bridge's address).
 *
 * The unlimited class is the host ↔ workspace traffic — the gateway's and the supervisor's proxying (editor, previews,
 * downloads, publish archives) is not internet traffic; everything else (the internet, DNS) is capped, and anything
 * unclassified falls into the capped default class.
 *
 * **Uplink: IFB, not a policer** (`UPLINK_METHOD`). An ingress policer drops whatever exceeds its rate at once: TCP
 * uploads see bursts of loss, back off hard and reach well below the cap, and the drops land on the sender's
 * retransmissions too. An IFB gives the uplink a real queue — HTB paces it to the cap and fq_codel keeps the queue
 * short and fair between flows — so uploads behave like on a slower line. Its cost (one virtual device per workspace,
 * the `ifb` and `act_mirred` modules, standard on Ubuntu's kernels) is checked by doctor's module preflight; a host
 * without them fails the start (no silent fallback to an uncapped or policed uplink).
 *
 * `install` rebuilds the bridge's tree from scratch (deletes of what may not be there are allowed to fail; every other
 * exit code is checked, the first failure is the answer), then `check`s it. `check` is read-only (`tc … show`, `ip -o
 * link show`) and compares against the target: the root, both classes' rates (exact: tc prints the bits it was given),
 * the leaf qdiscs, exactly one filter (wsd's u32, no action) into the unlimited class, exactly one filter on the
 * ingress (the match-all redirect to the IFB, its only action), no filter of any other kind (matchall, flower …), the
 * IFB up — and no htb root / ingress qdisc where the workspace has no cap. The bridge's qdiscs go with the bridge; `remove` deletes the
 * IFB. wsd installs at every start (after the network, before the container), checks every 60 s (reinstalling what
 * drifted) and removes at every stop; doctor runs the same `check`. Commands: `tc` / `ip` with a fixed argv through
 * the `CommandRunner` (no shell).
 */
import { isValidSeq } from './volumes';
import { formatIpv4, LABEL_NET_DOWN, LABEL_NET_UP, LABEL_TEST, LABEL_WORKSPACE, parseCidr, parseIpv4, workspaceBridgeName, type NetworkSummary } from './docker';
import type { CommandResult, CommandRunner } from './runner';

/** How the uplink is capped (the decision above): an IFB device with HTB + fq_codel. */
export const UPLINK_METHOD = 'ifb' as const;
/**
 * The kernel modules the caps need (doctor's preflight, the runbook's): HTB, fq_codel, the ingress qdisc the redirect
 * hangs on, the u32 classifier, mirred, IFB (`modprobe -n` succeeds for a built-in one too).
 */
export const NET_MODULES = ['sch_htb', 'sch_fq_codel', 'sch_ingress', 'cls_u32', 'act_mirred', 'ifb'] as const;
/** The rate of the unlimited class (host ↔ workspace), in Mbit/s: more than a veth carries. */
export const EXEMPT_MBIT = 10_000;
/** The largest cap (`limits.net_*_mbit`, `limits_max`), in Mbit/s. */
export const MAX_NET_MBIT = 10_000;
/** HTB's DRR quantum of both classes, set explicitly (the kernel otherwise warns about rate / r2q at these rates). */
export const HTB_QUANTUM = 60_000;

/** The IFB of workspace `seq` (its uplink): `hlgup<n>` — within IFNAMSIZ, and an `hlg…` name the firewall skips. */
export const workspaceIfbName = (seq: number) => `hlgup${seq}`;

/** HTB burst: 1 ms of the rate, at least one 64 KiB GSO packet. */
export function burstBytes(mbit: number): number {
  return Math.max(64 * 1024, Math.ceil(mbit * 125));
}

export interface ShapingTarget {
  seq: number;
  /** `hlg<n>`. */
  bridge: string;
  /** `hlgup<n>`. */
  ifb: string;
  /** The bridge's own address (the network's gateway): host ↔ workspace traffic, unlimited. */
  hostAddress: string;
  /** Mbit/s to the workspace; undefined = no cap. */
  downMbit?: number;
  /** Mbit/s from the workspace; undefined = no cap. */
  upMbit?: number;
}

export interface ShapingCommand {
  file: 'tc' | 'ip';
  args: string[];
  /** A delete of what may not be there: its exit code does not count. */
  mayFail?: boolean;
}

const DOTTED_RE = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const isMbit = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= MAX_NET_MBIT;

function validate(t: ShapingTarget): void {
  if (!isValidSeq(t.seq) || t.bridge !== workspaceBridgeName(t.seq) || t.ifb !== workspaceIfbName(t.seq)) throw new Error(`shaping: not workspace ${t.seq}'s devices: ${t.bridge}, ${t.ifb}`);
  if (!DOTTED_RE.test(t.hostAddress)) throw new Error(`shaping: not an IPv4 address: ${JSON.stringify(t.hostAddress)}`);
  for (const [k, v] of [['downMbit', t.downMbit], ['upMbit', t.upMbit]] as const) {
    if (v !== undefined && !isMbit(v)) throw new Error(`shaping: ${k} must be a whole number of Mbit/s from 1 to ${MAX_NET_MBIT}: ${String(v)}`);
  }
}

/** The HTB tree on `dev`: the unlimited class for `host` (src on the bridge, dst on the IFB), the capped default. */
function htbTree(dev: string, match: 'src' | 'dst', host: string, mbit: number): ShapingCommand[] {
  const cls = (id: string, m: number): ShapingCommand => ({
    file: 'tc',
    args: ['class', 'add', 'dev', dev, 'parent', '1:', 'classid', id, 'htb', 'rate', `${m}mbit`, 'ceil', `${m}mbit`, 'burst', String(burstBytes(m)), 'cburst', String(burstBytes(m)), 'quantum', String(HTB_QUANTUM)],
  });
  return [
    { file: 'tc', args: ['qdisc', 'add', 'dev', dev, 'root', 'handle', '1:', 'htb', 'default', '20'] },
    cls('1:10', EXEMPT_MBIT),
    cls('1:20', mbit),
    { file: 'tc', args: ['qdisc', 'add', 'dev', dev, 'parent', '1:10', 'handle', '10:', 'fq_codel'] },
    { file: 'tc', args: ['qdisc', 'add', 'dev', dev, 'parent', '1:20', 'handle', '20:', 'fq_codel'] },
    { file: 'tc', args: ['filter', 'add', 'dev', dev, 'parent', '1:', 'protocol', 'ip', 'prio', '1', 'u32', 'match', 'ip', match, `${host}/32`, 'flowid', '1:10'] },
  ];
}

/** Exactly the commands of an install (pure): the bridge cleared, the downlink tree, the IFB and its tree, the redirect. */
export function shapingInstallCommands(t: ShapingTarget): ShapingCommand[] {
  validate(t);
  const out: ShapingCommand[] = [
    { file: 'tc', args: ['qdisc', 'del', 'dev', t.bridge, 'root'], mayFail: true },
    { file: 'tc', args: ['qdisc', 'del', 'dev', t.bridge, 'ingress'], mayFail: true },
  ];
  if (t.downMbit !== undefined) out.push(...htbTree(t.bridge, 'src', t.hostAddress, t.downMbit));
  if (t.upMbit !== undefined) {
    out.push(
      // it may be left from an earlier start (wsd crashed before its stop): `set up` below fails when there is none
      { file: 'ip', args: ['link', 'add', 'name', t.ifb, 'type', 'ifb'], mayFail: true },
      { file: 'ip', args: ['link', 'set', 'dev', t.ifb, 'up'] },
      { file: 'tc', args: ['qdisc', 'del', 'dev', t.ifb, 'root'], mayFail: true },
      ...htbTree(t.ifb, 'dst', t.hostAddress, t.upMbit),
      // the redirect last: nothing enters the IFB before its tree is there
      { file: 'tc', args: ['qdisc', 'add', 'dev', t.bridge, 'handle', 'ffff:', 'ingress'] },
      { file: 'tc', args: ['filter', 'add', 'dev', t.bridge, 'parent', 'ffff:', 'protocol', 'all', 'prio', '1', 'u32', 'match', 'u32', '0', '0', 'action', 'mirred', 'egress', 'redirect', 'dev', t.ifb] },
    );
  } else out.push({ file: 'ip', args: ['link', 'del', 'dev', t.ifb], mayFail: true });
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Reading tc (iproute2's text output; `-j` is not complete for u32 / mirred across versions)

export interface QdiscRow {
  kind: string;
  handle: string;
  /** `root`, or the parent's handle. */
  parent: string;
  /** htb: the default class's minor, in hex as tc takes it (`20`). */
  defaultMinor?: string;
}

/** `tc qdisc show dev <d>`. */
export function parseQdiscs(text: string): QdiscRow[] {
  const out: QdiscRow[] = [];
  for (const line of text.split('\n')) {
    const m = /^qdisc (\S+) (\S+) (root|parent (\S+))\b(.*)$/.exec(line.trim());
    if (!m) continue;
    const row: QdiscRow = { kind: m[1], handle: m[2], parent: m[3] === 'root' ? 'root' : m[4] };
    const def = /\bdefault (?:0x)?([0-9a-f]+)\b/.exec(m[5]);
    if (m[1] === 'htb' && def) row.defaultMinor = def[1];
    out.push(row);
  }
  return out;
}

export interface HtbClassRow {
  classid: string;
  rateBits: number;
  ceilBits: number;
  leaf?: string;
}

const UNIT: Record<string, number> = { '': 1, K: 1e3, M: 1e6, G: 1e9, T: 1e12 };
const rateBits = (n: string, unit: string) => Math.round(Number(n) * UNIT[unit]);

/** `tc class show dev <d>` (HTB classes; rates as iproute2 prints them, SI units). */
export function parseHtbClasses(text: string): HtbClassRow[] {
  const out: HtbClassRow[] = [];
  for (const line of text.split('\n')) {
    const m = /^class htb (\S+) .*?\brate (\d+(?:\.\d+)?)([KMGT]?)bit ceil (\d+(?:\.\d+)?)([KMGT]?)bit\b/.exec(line.trim());
    if (!m) continue;
    const leaf = /\bleaf (\S+)/.exec(line);
    out.push({ classid: m[1], rateBits: rateBits(m[2], m[3]), ceilBits: rateBits(m[4], m[5]), ...(leaf ? { leaf: leaf[1] } : {}) });
  }
  return out;
}

export interface U32Node {
  flowid?: string;
  /** `<value>/<mask> at <offset>` (hex, as tc prints them without -p). */
  matches: string[];
  /** Each `action order <n>: …` line's text (an skbedit, a mirred …). */
  actions: string[];
  /** A `mirred (Egress Redirect to device <d>)` action's device. */
  redirectTo?: string;
}

/** `tc filter show dev <d> parent <p>`: the u32 key nodes (`fh <ht>::<n>`) with their matches and actions. */
export function parseU32Filters(text: string): U32Node[] {
  const out: U32Node[] = [];
  let cur: U32Node | null = null;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line.startsWith('filter ')) {
      cur = null;
      if (!/\bu32\b/.test(line) || !/\bfh [0-9a-f]+:[0-9a-f]*:[0-9a-f]+\b/.test(line)) continue;
      const flow = /\bflowid (\d+:[0-9a-f]+)\b/.exec(line);
      cur = { matches: [], actions: [], ...(flow ? { flowid: flow[1] } : {}) };
      out.push(cur);
      continue;
    }
    if (!cur) continue;
    const m = /^match ([0-9a-f]{8}\/[0-9a-f]{8} at \d+)$/.exec(line);
    if (m) cur.matches.push(m[1]);
    const a = /^action order \d+:\s*(.*)$/.exec(line);
    if (a) cur.actions.push(a[1].replace(/\s+/g, ' ').trim());
    const r = /mirred \(Egress Redirect to device (\S+)\)/.exec(line);
    if (r) cur.redirectTo = r[1];
  }
  return out;
}

/**
 * The kinds of filter a `tc filter show` lists (`… pref <n> <kind> …`), each once, in order: anything but `u32` is not
 * wsd's — a matchall, flower, fw or bpf filter could steer everything into the unlimited class.
 */
export function filterKinds(text: string): string[] {
  const kinds: string[] = [];
  for (const raw of text.split('\n')) {
    const k = /^filter\b.*?\bpref \d+ (\S+)/.exec(raw.trim());
    if (k && !kinds.includes(k[1])) kinds.push(k[1]);
  }
  return kinds;
}

/** A problem for every kind of filter that is not wsd's u32 (empty = none). */
const foreignFilters = (where: string, text: string) => filterKinds(text).filter((k) => k !== 'u32').map((k) => `${where}: a ${k} filter is attached (only wsd's one u32 filter may classify)`);

/** `ip -o link show dev <d>`: its flags, or null when the output names no link. */
export function parseLinkFlags(text: string): string[] | null {
  const m = /^\d+: \S+: <([^>]*)>/.exec(text.trim());
  return m ? m[1].split(',').filter(Boolean) : null;
}

/** What `check` reads (each `tc … show` output; the IFB's link line, null when it does not exist). */
export interface ShapingObserved {
  qdisc: string;
  class: string;
  filter: string;
  ingress: string;
  ifbLink: string | null;
  ifbQdisc: string;
  ifbClass: string;
  ifbFilter: string;
}

const ipv4Hex = (a: string) => a.split('.').map((o) => Number(o).toString(16).padStart(2, '0')).join('');

function treeProblems(dev: string, dir: 'downlink' | 'uplink', at: 12 | 16, host: string, mbit: number, qdisc: string, classes: string, filters: string): string[] {
  const where = `${dev} (${dir})`;
  const q = parseQdiscs(qdisc);
  const root = q.find((r) => r.parent === 'root');
  if (!root || root.kind !== 'htb' || root.handle !== '1:' || root.defaultMinor !== '20') return [`${where}: no htb root 1: (default 20)`];
  const out: string[] = [];
  const c = parseHtbClasses(classes);
  const exempt = c.find((x) => x.classid === '1:10');
  const capped = c.find((x) => x.classid === '1:20');
  if (!exempt) out.push(`${where}: class 1:10 (host ↔ workspace, unlimited) is missing`);
  else if (exempt.rateBits < EXEMPT_MBIT * 1e6 || exempt.ceilBits < EXEMPT_MBIT * 1e6) out.push(`${where}: class 1:10 (host ↔ workspace) is ${exempt.rateBits / 1e6} Mbit, not unlimited (${EXEMPT_MBIT})`);
  if (!capped) out.push(`${where}: class 1:20 (the limit) is missing`);
  else if (capped.rateBits !== mbit * 1e6 || capped.ceilBits !== mbit * 1e6) out.push(`${where}: class 1:20 is ${capped.rateBits / 1e6}/${capped.ceilBits / 1e6} Mbit (rate/ceil), not ${mbit}`);
  for (const [cls, h] of [['1:10', '10:'], ['1:20', '20:']] as const) {
    if (!q.some((r) => r.kind === 'fq_codel' && r.handle === h && r.parent === cls)) out.push(`${where}: no fq_codel ${h} under ${cls}`);
  }
  // exactly one filter classifies, into the unlimited class, by the host's address, with no action (an skbedit
  // priority picks an HTB class too); no filter of another kind (a matchall to 1:10 would exempt everything)
  const nodes = parseU32Filters(filters);
  const want = `${ipv4Hex(host)}/ffffffff at ${at}`;
  if (nodes.length !== 1 || nodes[0].flowid !== '1:10' || nodes[0].matches.length !== 1 || nodes[0].matches[0] !== want || nodes[0].actions.length > 0) {
    out.push(`${where}: the unlimited class 1:10 must hold only the host ↔ workspace traffic (one filter: ${host} at ${at})`);
  }
  out.push(...foreignFilters(where, filters));
  return out;
}

/** What is off against the target (pure; empty = in place). */
export function shapingProblems(t: ShapingTarget, o: ShapingObserved): string[] {
  const out: string[] = [];
  const q = parseQdiscs(o.qdisc);
  const htbRoot = q.some((r) => r.parent === 'root' && r.kind === 'htb');
  const ingress = q.some((r) => r.kind === 'ingress');
  if (t.downMbit !== undefined) out.push(...treeProblems(t.bridge, 'downlink', 12, t.hostAddress, t.downMbit, o.qdisc, o.class, o.filter));
  else if (htbRoot) out.push(`${t.bridge}: an htb root although the workspace has no downlink limit`);
  if (t.upMbit !== undefined) {
    if (!ingress) out.push(`${t.bridge} (uplink): no ingress qdisc`);
    else {
      // one filter: everything, redirected to the IFB, no other action; nothing of another kind before it
      const nodes = parseU32Filters(o.ingress);
      const r = nodes[0];
      if (nodes.length !== 1 || r.redirectTo !== t.ifb || r.matches.join() !== '00000000/00000000 at 0' || r.actions.length !== 1) out.push(`${t.bridge} (uplink): ingress must be redirected to ${t.ifb} only`);
      out.push(...foreignFilters(`${t.bridge} (uplink)`, o.ingress));
    }
    const flags = o.ifbLink === null ? null : parseLinkFlags(o.ifbLink);
    if (flags === null) out.push(`${t.ifb} (uplink): missing`);
    else if (!flags.includes('UP')) out.push(`${t.ifb} (uplink): down`);
    else out.push(...treeProblems(t.ifb, 'uplink', 16, t.hostAddress, t.upMbit, o.ifbQdisc, o.ifbClass, o.ifbFilter));
  } else if (ingress) out.push(`${t.bridge}: an ingress qdisc although the workspace has no uplink limit`);
  return out;
}

/**
 * The target of a workspace network wsd made (`hlg-net-<n>`, labelled with its user, no test label, a /28): its caps
 * from the labels (none → undefined), the bridge's own address (the IPAM gateway inside the /28, else its first host).
 * null for anything else — also a cap label that is not a whole number of Mbit/s (not one wsd wrote).
 */
export function shapingTargetOf(n: Pick<NetworkSummary, 'Name' | 'Labels' | 'IPAM'>): { user: number; target: ShapingTarget } | null {
  const m = /^hlg-net-([1-9][0-9]*)$/.exec(n.Name ?? '');
  const seq = m ? Number(m[1]) : NaN;
  const labels = n.Labels ?? {};
  if (!m || !isValidSeq(seq) || labels[LABEL_TEST] !== undefined) return null;
  const user = /^[1-9][0-9]{0,15}$/.test(labels[LABEL_WORKSPACE] ?? '') ? Number(labels[LABEL_WORKSPACE]) : NaN;
  if (!Number.isSafeInteger(user)) return null;
  const cap = (raw: string | undefined): number | undefined | null => {
    if (raw === undefined || raw === '') return undefined;
    if (!/^[1-9][0-9]{0,4}$/.test(raw) || Number(raw) > MAX_NET_MBIT) return null;
    return Number(raw);
  };
  const downMbit = cap(labels[LABEL_NET_DOWN]);
  const upMbit = cap(labels[LABEL_NET_UP]);
  if (downMbit === null || upMbit === null) return null;
  const cfg = n.IPAM?.Config?.[0];
  const net = cfg?.Subnet ? parseCidr(cfg.Subnet) : null;
  if (!net || net.bits !== 28) return null;
  const gw = cfg?.Gateway ? parseIpv4(cfg.Gateway) : null;
  const host = gw !== null && gw > net.base && gw < net.base + 15 ? formatIpv4(gw) : formatIpv4(net.base + 1);
  return {
    user,
    target: { seq, bridge: workspaceBridgeName(seq), ifb: workspaceIfbName(seq), hostAddress: host, ...(downMbit !== undefined ? { downMbit } : {}), ...(upMbit !== undefined ? { upMbit } : {}) },
  };
}

export interface Shaper {
  /** Rebuild the caps of `t` (idempotent) → what is still off afterwards, or the first command that failed. */
  install(t: ShapingTarget): Promise<string[]>;
  /** Read-only: what is off against `t` (empty = in place). */
  check(t: ShapingTarget): Promise<string[]>;
  /** At a stop: the IFB goes (the bridge's qdiscs went with the bridge). Never throws. */
  remove(seq: number): Promise<void>;
}

export function createShaper(o: { runner: CommandRunner; log?: (line: string) => void }): Shaper {
  const run = (c: Pick<ShapingCommand, 'file' | 'args'>) => o.runner.run(c.file, c.args, { timeoutMs: 15_000 });
  const why = (r: CommandResult) => (r.stderr || r.stdout).replace(/\s+/g, ' ').trim().slice(0, 200) || `exit ${r.code}`;
  const read = async (file: 'tc' | 'ip', args: string[]) => {
    const r = await run({ file, args });
    return r.code === 0 ? r.stdout : null;
  };

  async function check(t: ShapingTarget): Promise<string[]> {
    validate(t);
    const q = await run({ file: 'tc', args: ['qdisc', 'show', 'dev', t.bridge] });
    if (q.code !== 0) return [`${t.bridge}: ${why(q)}`];
    const needIfb = t.upMbit !== undefined;
    const ifbLink = needIfb ? await read('ip', ['-o', 'link', 'show', 'dev', t.ifb]) : null;
    const observed: ShapingObserved = {
      qdisc: q.stdout,
      class: (await read('tc', ['class', 'show', 'dev', t.bridge])) ?? '',
      filter: (await read('tc', ['filter', 'show', 'dev', t.bridge, 'parent', '1:'])) ?? '',
      ingress: (await read('tc', ['filter', 'show', 'dev', t.bridge, 'parent', 'ffff:'])) ?? '',
      ifbLink,
      ifbQdisc: ifbLink !== null ? ((await read('tc', ['qdisc', 'show', 'dev', t.ifb])) ?? '') : '',
      ifbClass: ifbLink !== null ? ((await read('tc', ['class', 'show', 'dev', t.ifb])) ?? '') : '',
      ifbFilter: ifbLink !== null ? ((await read('tc', ['filter', 'show', 'dev', t.ifb, 'parent', '1:'])) ?? '') : '',
    };
    return shapingProblems(t, observed);
  }

  return {
    check,
    async install(t) {
      let ifbAdd: string | null = null;
      for (const c of shapingInstallCommands(t)) {
        const r = await run(c);
        if (r.code === 0) continue;
        const text = `${c.file} ${c.args.join(' ')}`;
        if (c.mayFail) {
          if (c.args[1] === 'add') ifbAdd = `${text}: ${why(r)}`;
          continue;
        }
        // an IFB that could not be made (no ifb module) is named next to the step that needed it
        return [`${text}: ${why(r)}${ifbAdd && c.args.includes(t.ifb) ? ` (${ifbAdd})` : ''}`];
      }
      return check(t);
    },
    async remove(seq) {
      if (!isValidSeq(seq)) return;
      const r = await run({ file: 'ip', args: ['link', 'del', 'dev', workspaceIfbName(seq)] }).catch((e: unknown) => ({ code: 1, stdout: '', stderr: (e as Error).message }));
      if (r.code !== 0 && !/does not exist|Cannot find device/.test(why(r))) o.log?.(`wsd: removing ${workspaceIfbName(seq)}: ${why(r)}`);
    },
  };
}
