/**
 * Per-workspace bandwidth caps (spec §13.4 Network speed): cloud.yaml `limits.net_down_mbit` (to the workspace) and
 * `limits.net_up_mbit` (from it), ACL overrides within `limits_max`; unset = no cap. Enforced with `tc`, one tree per
 * direction, each on the egress of a device that carries this workspace's traffic only (a workspace network carries
 * exactly one container, so each tree is the workspace's whole budget):
 *
 *   downlink   egress of the workspace's bridge `hlg<n>` (host → container): `htb` root `1:` (default class `1:20`),
 *              `1:20` at the cap, `1:10` unlimited (`EXEMPT_MBIT`), `fq_codel` under each; a u32 filter puts packets
 *              **from** the bridge's own address (the /28's gateway) into `1:10`.
 *   uplink     egress of the workspace container's own interface `eth0` (`UPLINK_DEV`), inside the container's network
 *              namespace (container → host): the same tree, its filter matching packets **to** the bridge's address
 *              (`UPLINK_METHOD = 'container-egress'`). Each command is `nsenter --net=<Docker's SandboxKey> tc …`:
 *              util-linux's `nsenter` runs the host's own `tc` in the namespace (the image has no iproute2, and wsd never
 *              execs into a container); `--net=<key>` is one argv word (`--net <key>` would run `<key>`).
 *
 * The unlimited class is the host ↔ workspace traffic — the gateway's and the supervisor's proxying (editor, previews,
 * downloads, publish archives) is not internet traffic; everything else (the internet, DNS while `docker.dns` is off
 * the host's loopback) is capped, and anything unclassified falls into the capped default class.
 *
 * **The uplink is a real queue, not a policer.** An ingress policer drops whatever exceeds its rate at once: TCP uploads
 * see bursts of loss, back off hard and reach well below the cap. HTB on the container's own egress paces it to the
 * cap, fq_codel keeps the queue short and fair between flows, and the sender's own TCP stack sees the queue (TCP Small
 * Queues): uploads slow down without loss, like on a slower line. It needs no virtual device and no ingress redirect:
 * the kernel modules are `NET_MODULES` (HTB, fq_codel, the u32 classifier — doctor's preflight checks them), so a
 * kernel without IFB (ornio's) caps the uplink too.
 *
 * **The netns proof** (`uplinkNetnsOf`, `netnsProblems`): nothing runs in a namespace that fails it. Two independent
 * guards stand before any `nsenter`. First the key's shape: `SANDBOX_KEY_RE` (`/var/run/docker/netns/<12 hex>` —
 * never Docker's `default`, which is the host's own namespace, never a `/proc` path; `validateNetns` throws otherwise,
 * a programming error). Then the inode: the file is a namespace file (nsfs, the device of `/proc/self/ns/net`) whose
 * inode is neither this process's network namespace nor init's — the host's interfaces are never shaped. Around them:
 * Docker's inspect, fresh for every install and every check (a key is never cached: Docker makes a new namespace at
 * each start), shows the container running, named `hlg-ws-<n>`, labelled with the network's user, on `hlg-net-<n>` only,
 * at a host address of its /28; inside the namespace every link but `lo` and `eth0` is down (fallback tunnels such as
 * `tunl0` exist in every namespace while their module is loaded), `eth0` is a veth whose peer is outside, holding
 * exactly that address /28; and the bridge has exactly one port, `eth0`'s peer (a second interface or a second
 * container on the network would be uncapped). A proof that fails counts as caps missing.
 *
 * **The workspace cannot change its tree**: `--cap-drop ALL` leaves it no CAP_NET_ADMIN (no tc, no netlink change of a
 * qdisc) and no CAP_NET_RAW (no packet socket, so no PACKET_QDISC_BYPASS); no-new-privileges and the default seccomp
 * profile keep it from a new user namespace; an unprivileged SO_PRIORITY (0–6) or IP_TOS never names an HTB class
 * (`1:x`), and SO_MARK needs CAP_NET_ADMIN; its restart policy is `no` (a restarted container would get a new namespace
 * without the tree until the next check). Two host settings would defeat the uplink cap without touching the tree, and
 * doctor checks both: source routing (a source route naming the bridge's address lands in `1:10`; the host drops it
 * while `net.ipv4.conf.all.accept_source_route` is 0) and a `docker.dns` on the host's loopback (Docker's resolver
 * reaches it from the host's namespace, past `eth0`).
 *
 * **runc only**: gVisor (`runsc`) takes the interface's address into its own network stack, so the proof fails and an
 * egress qdisc would not see its packets; wsd refuses an uplink cap with runsc.
 *
 * `installDown` rebuilds the bridge's tree from scratch (its root and its ingress qdisc deleted first — deletes of what
 * may not be there are allowed to fail; every other exit code is checked, the first failure is the answer), then
 * `checkDown`s it. `installUp` validates the key, runs the proof, rebuilds eth0's tree the same way, then `checkUp`s it
 * (the proof again, then the tree). The checks are read-only (`tc … show`, `ip -j …`) and compare against the target:
 * the root, both classes' rates (exact: tc prints the bits it was given), the leaf qdiscs, exactly one filter (wsd's
 * u32, no action) into the unlimited class, no filter of any other kind (matchall, flower …), no ingress or clsact
 * qdisc — and no htb root on a bridge whose workspace has no downlink cap. The bridge's tree goes with the bridge, the
 * uplink's with the container's namespace: a stop removes nothing. wsd installs at every capped start (the downlink
 * after the network, before the container; the uplink after the container started, before the answer), checks every
 * 60 s (reinstalling what drifted), and doctor runs the same checks. Commands: `tc` / `ip` / `nsenter` with a fixed argv
 * through the `CommandRunner` (no shell); the namespace files are read in-process (`NetnsIdentity`).
 */
import fsp from 'node:fs/promises';
import { isValidSeq } from './volumes';
import {
  formatIpv4,
  isHostInSubnet,
  LABEL_NET_DOWN,
  LABEL_NET_UP,
  LABEL_SEQ,
  LABEL_TEST,
  LABEL_WORKSPACE,
  parseCidr,
  parseIpv4,
  workspaceBridgeName,
  workspaceContainerName,
  workspaceNetworkName,
  type ContainerInspect,
  type NetworkSummary,
} from './docker';
import type { CommandResult, CommandRunner } from './runner';

/** How the uplink is capped (the decision above): on the egress of the workspace container's own interface, inside its namespace. */
export const UPLINK_METHOD = 'container-egress' as const;
/** The workspace container's interface (Docker names a container's first network's interface eth0). */
export const UPLINK_DEV = 'eth0';
/**
 * The kernel modules either direction needs (doctor's preflight, the runbook's `for` line): HTB, fq_codel, the u32
 * classifier (`modprobe -n` succeeds for a built-in one too).
 */
export const NET_MODULES = ['sch_htb', 'sch_fq_codel', 'cls_u32'] as const;
/** Docker's SandboxKey of a container with its own network namespace (libnetwork: `<exec-root>/netns/<12 hex>`). */
export const SANDBOX_KEY_RE = /^\/(?:var\/)?run\/docker\/netns\/[0-9a-f]{12}$/;
/** The rate of the unlimited class (host ↔ workspace), in Mbit/s: more than a veth carries. */
export const EXEMPT_MBIT = 10_000;
/** The largest cap (`limits.net_*_mbit`, `limits_max`), in Mbit/s. */
export const MAX_NET_MBIT = 10_000;
/** HTB's DRR quantum of both classes, set explicitly (the kernel otherwise warns about rate / r2q at these rates). */
export const HTB_QUANTUM = 60_000;

/** HTB burst: 1 ms of the rate, at least one 64 KiB GSO packet. */
export function burstBytes(mbit: number): number {
  return Math.max(64 * 1024, Math.ceil(mbit * 125));
}

export interface ShapingTarget {
  seq: number;
  /** `hlg<n>`. */
  bridge: string;
  /** The bridge's own address (the network's gateway): host ↔ workspace traffic, unlimited. */
  hostAddress: string;
  /** Mbit/s to the workspace; undefined = no cap. */
  downMbit?: number;
  /** Mbit/s from the workspace; undefined = no cap. */
  upMbit?: number;
}

/** A running workspace container's network namespace, as Docker's inspect gives it (`uplinkNetnsOf`). */
export interface UplinkNetns {
  /** Docker's SandboxKey (`SANDBOX_KEY_RE`). */
  path: string;
  /** The container's address on its workspace network. */
  address: string;
}

/** A namespace file's identity (`stat`: its device and inode), or why it could not be read (`ENOENT`, `EACCES` …). */
export type NetnsId = { dev: bigint; ino: bigint } | { error: string };
export type NetnsIdentity = (file: string) => Promise<NetnsId>;

/** `fs.promises.stat(file, { bigint: true })` → `{ dev, ino }`, or `{ error: <code or message> }`; never throws. */
export const realNetnsIdentity: NetnsIdentity = async (file) => {
  try {
    const s = await fsp.stat(file, { bigint: true });
    return { dev: s.dev, ino: s.ino };
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    return { error: err.code ?? err.message };
  }
};

export interface ShapingCommand {
  file: 'tc' | 'ip' | 'nsenter';
  args: string[];
  /** A delete of what may not be there: its exit code does not count. */
  mayFail?: boolean;
}

const DOTTED_RE = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const isMbit = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= MAX_NET_MBIT;
const SELF_NS = '/proc/self/ns/net';
const INIT_NS = '/proc/1/ns/net';

function validate(t: ShapingTarget): void {
  if (!isValidSeq(t.seq) || t.bridge !== workspaceBridgeName(t.seq)) throw new Error(`shaping: not workspace ${t.seq}'s bridge: ${t.bridge}`);
  if (!DOTTED_RE.test(t.hostAddress)) throw new Error(`shaping: not an IPv4 address: ${JSON.stringify(t.hostAddress)}`);
  for (const [k, v] of [['downMbit', t.downMbit], ['upMbit', t.upMbit]] as const) {
    if (v !== undefined && !isMbit(v)) throw new Error(`shaping: ${k} must be a whole number of Mbit/s from 1 to ${MAX_NET_MBIT}: ${String(v)}`);
  }
}

function needUp(t: ShapingTarget): number {
  validate(t);
  if (t.upMbit === undefined) throw new Error(`shaping: workspace ${t.seq} has no uplink limit`);
  return t.upMbit;
}

/**
 * The shaper's guard before anything enters a namespace (a programming error when it throws): the key has Docker's
 * shape — the first of two independent guards (the inode comparison of the proof is the second) —, and the address is
 * a host of the bridge's /28 other than the bridge itself.
 */
function validateNetns(t: ShapingTarget, ns: UplinkNetns): void {
  if (typeof ns.path !== 'string' || !SANDBOX_KEY_RE.test(ns.path)) throw new Error(`shaping: not Docker's SandboxKey of a container's own network namespace: ${JSON.stringify(ns.path)}`);
  const a = typeof ns.address === 'string' && DOTTED_RE.test(ns.address) ? parseIpv4(ns.address) : null;
  const host = parseIpv4(t.hostAddress);
  if (a === null || host === null) throw new Error(`shaping: not an IPv4 address: ${JSON.stringify(ns.address)}`);
  const base = Math.floor(host / 16) * 16;
  if (a < base || a > base + 15 || a === base || a === base + 15 || a === host) throw new Error(`shaping: ${ns.address} is not a workspace address of ${formatIpv4(base)}/28 (the bridge is ${t.hostAddress})`);
}

/** The HTB tree on `dev`: the unlimited class for `host` (src on the bridge, dst on the container's eth0), the capped default. */
function htbTree(dev: string, match: 'src' | 'dst', host: string, mbit: number): { file: 'tc'; args: string[] }[] {
  const cls = (id: string, m: number) => ({
    file: 'tc' as const,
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

/**
 * Exactly the commands of the bridge's install (pure): its root and its ingress qdisc deleted (the bridge holds wsd's
 * tree only; this also removes an earlier release's uplink redirect), then the downlink tree when `t.downMbit`.
 */
export function downlinkInstallCommands(t: ShapingTarget): ShapingCommand[] {
  validate(t);
  const out: ShapingCommand[] = [
    { file: 'tc', args: ['qdisc', 'del', 'dev', t.bridge, 'root'], mayFail: true },
    { file: 'tc', args: ['qdisc', 'del', 'dev', t.bridge, 'ingress'], mayFail: true },
  ];
  if (t.downMbit !== undefined) out.push(...htbTree(t.bridge, 'src', t.hostAddress, t.downMbit));
  return out;
}

/** `nsenter --net=<key> <file> <args…>`: one argv word for the namespace (util-linux's optional argument needs the `=`). */
const inNetns = (ns: UplinkNetns, c: { file: 'tc' | 'ip'; args: string[] }): { file: 'nsenter'; args: string[] } => ({ file: 'nsenter', args: [`--net=${ns.path}`, c.file, ...c.args] });

/**
 * Exactly the commands of the uplink's install (pure): eth0's root deleted, then the tree by destination, each inside
 * the container's namespace. Throws without `t.upMbit`, and for a key or an address `validateNetns` refuses.
 */
export function uplinkInstallCommands(t: ShapingTarget, ns: UplinkNetns): ShapingCommand[] {
  const up = needUp(t);
  validateNetns(t, ns);
  return [
    { ...inNetns(ns, { file: 'tc', args: ['qdisc', 'del', 'dev', UPLINK_DEV, 'root'] }), mayFail: true },
    ...htbTree(UPLINK_DEV, 'dst', t.hostAddress, up).map((c) => inNetns(ns, c)),
  ];
}

// ---------------------------------------------------------------------------------------------------------------
// Reading tc (iproute2's text output; `-j` is not complete for u32 across versions) and ip (`ip -j`)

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
  /** Each `action order <n>: …` line's text (an skbedit, a police …). */
  actions: string[];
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

/** A link as `ip -j addr show` / `ip -j link show …` prints it (iproute2 ≥ 6.1), with what the proof reads. */
export interface IpLink {
  ifindex: number;
  ifname: string;
  flags: string[];
  /** The peer's ifindex when the peer is in another namespace (`link_index`, printed with `link_netnsid`). */
  linkIndex?: number;
  linkNetnsid?: number;
  /** The bridge a port belongs to. */
  master?: string;
  /** Its IPv4 addresses (`addr_info` entries of family `inet`). */
  inet: { local: string; prefixlen: number }[];
}

/**
 * `ip -j addr show` / `ip -j link show …` → links; null unless it is a JSON array of objects, each with a numeric
 * `ifindex`, a string `ifname` and a `flags` array of strings (iproute2 always prints them: a link whose flags cannot be
 * read is never taken for a down one).
 */
export function parseIpLinks(text: string): IpLink[] | null {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  if (!Array.isArray(v)) return null;
  const out: IpLink[] = [];
  for (const raw of v) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
    const o = raw as Record<string, unknown>;
    if (typeof o.ifindex !== 'number' || !Number.isInteger(o.ifindex) || typeof o.ifname !== 'string') return null;
    if (!Array.isArray(o.flags) || !o.flags.every((f) => typeof f === 'string')) return null;
    const inet: IpLink['inet'] = [];
    for (const a of Array.isArray(o.addr_info) ? o.addr_info : []) {
      const x = a as Record<string, unknown> | null;
      if (x && x.family === 'inet' && typeof x.local === 'string' && typeof x.prefixlen === 'number') inet.push({ local: x.local, prefixlen: x.prefixlen });
    }
    out.push({
      ifindex: o.ifindex,
      ifname: o.ifname,
      flags: [...(o.flags as string[])],
      ...(typeof o.link_index === 'number' ? { linkIndex: o.link_index } : {}),
      ...(typeof o.link_netnsid === 'number' ? { linkNetnsid: o.link_netnsid } : {}),
      ...(typeof o.master === 'string' ? { master: o.master } : {}),
      inet,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// What is off (pure; empty = in place)

/** A problem for every kind of filter that is not wsd's u32 (empty = none). */
const foreignFilters = (where: string, text: string) => filterKinds(text).filter((k) => k !== 'u32').map((k) => `${where}: a ${k} filter is attached (only wsd's one u32 filter may classify)`);

/** Every ingress / clsact qdisc (none is wsd's: an earlier release's uplink redirect, or someone else's). */
const foreignQdiscs = (where: string, qdisc: string) =>
  parseQdiscs(qdisc)
    .filter((r) => r.kind === 'ingress' || r.kind === 'clsact')
    .map((r) => `${where}: ${r.kind === 'ingress' ? 'an' : 'a'} ${r.kind} qdisc ${r.handle} is attached (not wsd's: only its htb tree may shape this device)`);

const ipv4Hex = (a: string) => a.split('.').map((o) => Number(o).toString(16).padStart(2, '0')).join('');

function treeProblems(where: string, at: 12 | 16, host: string, mbit: number, qdisc: string, classes: string, filters: string): string[] {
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

/** What `tc … show` printed for a device: its qdiscs, its classes, its filters under `1:`. */
export interface TreeObserved {
  qdisc: string;
  class: string;
  filter: string;
}

/** The bridge against t: the downlink tree when t.downMbit, else no htb root; never an ingress / clsact qdisc. */
export function bridgeProblems(t: ShapingTarget, o: TreeObserved): string[] {
  validate(t);
  const out: string[] = [];
  if (t.downMbit !== undefined) out.push(...treeProblems(`${t.bridge} (downlink)`, 12, t.hostAddress, t.downMbit, o.qdisc, o.class, o.filter));
  else if (parseQdiscs(o.qdisc).some((r) => r.parent === 'root' && r.kind === 'htb')) out.push(`${t.bridge}: an htb root although the workspace has no downlink limit`);
  out.push(...foreignQdiscs(t.bridge, o.qdisc));
  return out;
}

/** Where the uplink's problems are named: `eth0 of hlg-ws-<n> (uplink)`. */
const uplinkWhere = (seq: number) => `${UPLINK_DEV} of ${workspaceContainerName(seq)} (uplink)`;

/** eth0's tree against t (its filter by destination, at offset 16); never an ingress / clsact qdisc. Throws without t.upMbit. */
export function uplinkTreeProblems(t: ShapingTarget, o: TreeObserved): string[] {
  const up = needUp(t);
  const where = uplinkWhere(t.seq);
  return [...treeProblems(where, 16, t.hostAddress, up, o.qdisc, o.class, o.filter), ...foreignQdiscs(where, o.qdisc)];
}

/** P2 (the kernel side): the key file is nsfs and neither this process's nor init's namespace; null = proved. */
function kernelProblem(t: ShapingTarget, ns: UplinkNetns, self: NetnsId, init: NetnsId, file: NetnsId): string | null {
  const where = uplinkWhere(t.seq);
  if ('error' in file) return `${where}: ${ns.path}: ${file.error}`;
  const unreadable = (p: string, error: string) => `${where}: this host's own network namespace cannot be read (${p}: ${error}) — wsd and doctor run as root`;
  if ('error' in self) return unreadable(SELF_NS, self.error);
  if ('error' in init) return unreadable(INIT_NS, init.error);
  // the same device as /proc/self/ns/net proves the file lives on nsfs — not that it is a *network* namespace
  // (/proc/self/ns/uts passes this; `nsenter --net` then fails with EINVAL, still closed): Docker's key is a network
  // namespace by construction
  if (file.dev !== self.dev) return `${where}: ${ns.path} is not a namespace file (nsfs)`;
  if (file.ino === self.ino || file.ino === init.ino) return `${where}: ${ns.path} is this host's own network namespace — refused (the host's interfaces are never shaped)`;
  return null;
}

/**
 * The netns proof (spec §13.4 Network speed; P2–P5): `self` / `init` / `file` are the identities of
 * `/proc/self/ns/net`, `/proc/1/ns/net` and `ns.path`; `links` what `ip -j addr show` printed inside the namespace,
 * `ports` what `ip -j link show master <bridge>` printed on the host. The first failing rule is the answer.
 */
export function netnsProblems(t: ShapingTarget, ns: UplinkNetns, o: { self: NetnsId; init: NetnsId; file: NetnsId; links: IpLink[] | null; ports: IpLink[] | null }): string[] {
  const where = uplinkWhere(t.seq);
  const p2 = kernelProblem(t, ns, o.self, o.init, o.file);
  if (p2) return [p2];
  if (o.links === null) return [`${where}: ip -j addr show in ${ns.path}: not iproute2's JSON`];
  const eth0 = o.links.find((l) => l.ifname === UPLINK_DEV);
  if (!eth0) return [`${where}: no ${UPLINK_DEV} in ${ns.path}`];
  const up = o.links.find((l) => l.ifname !== 'lo' && l.ifname !== UPLINK_DEV && l.flags.includes('UP'));
  if (up) return [`${where}: ${up.ifname} in ${ns.path} is up (only lo and ${UPLINK_DEV} may be)`];
  if (eth0.linkIndex === undefined || eth0.linkNetnsid === undefined) return [`${where}: ${UPLINK_DEV} in ${ns.path} is not a veth whose peer is outside the namespace`];
  if (eth0.inet.length !== 1 || eth0.inet[0].local !== ns.address || eth0.inet[0].prefixlen !== 28) {
    const list = eth0.inet.map((a) => `${a.local}/${a.prefixlen}`).join(', ') || 'no IPv4 address';
    return [`${where}: ${UPLINK_DEV} holds ${list}, not exactly ${ns.address}/28 (Docker's address of ${workspaceContainerName(t.seq)})`];
  }
  if (o.ports === null) return [`${where}: ip -j link show master ${t.bridge}: not iproute2's JSON`];
  if (o.ports.length !== 1) return [`${where}: ${t.bridge} has ${o.ports.length} ports (${o.ports.map((p) => p.ifname).join(', ') || 'none'}), not exactly one — a workspace network carries one container`];
  const port = o.ports[0];
  if (port.ifindex !== eth0.linkIndex || port.linkIndex !== eth0.ifindex) return [`${where}: ${UPLINK_DEV} in ${ns.path} is not the peer of ${t.bridge}'s port ${port.ifname}`];
  return [];
}

/**
 * The target of a workspace network wsd made (`hlg-net-<n>`, labelled with its user, no test label, a /28): its caps
 * from the labels (none → undefined), its /28, the bridge's own address (the IPAM gateway inside the /28, else its first
 * host). null for anything else — also a cap label that is not a whole number of Mbit/s (not one wsd wrote).
 */
export function shapingTargetOf(n: Pick<NetworkSummary, 'Name' | 'Labels' | 'IPAM'>): { user: number; subnet: string; target: ShapingTarget } | null {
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
    subnet: `${formatIpv4(net.base)}/28`,
    target: { seq, bridge: workspaceBridgeName(seq), hostAddress: host, ...(downMbit !== undefined ? { downMbit } : {}), ...(upMbit !== undefined ? { upMbit } : {}) },
  };
}

/**
 * P1 — a running workspace container's namespace, from Docker's inspect (pure; wsd inspects again for every install and
 * check): running, named `hlg-ws-<n>`, labelled as workspace `<n>` of `user` (and with the test run's label exactly
 * when `test`), attached to `hlg-net-<n>` only, at a host address of `subnet` other than the bridge's, with a
 * SandboxKey of Docker's shape.
 */
export function uplinkNetnsOf(c: ContainerInspect, x: { seq: number; user: number; subnet: string; test?: string }): { ok: true; ns: UplinkNetns } | { ok: false; problem: string } {
  const where = `${workspaceContainerName(x.seq)} (uplink)`;
  const no = (problem: string) => ({ ok: false as const, problem: `${where}: ${problem}` });
  if (c.State?.Running !== true) return no('not running');
  if (c.Name !== `/${workspaceContainerName(x.seq)}`) return no(`Docker answered for ${c.Name}`);
  const labels = c.Config?.Labels ?? {};
  const [seqL, userL, testL] = [labels[LABEL_SEQ], labels[LABEL_WORKSPACE], labels[LABEL_TEST]];
  if (seqL !== String(x.seq) || userL !== String(x.user) || testL !== x.test) {
    const test = testL !== undefined || x.test !== undefined ? `, test ${testL ?? 'none'}` : '';
    return no(`not workspace ${x.seq}'s container of user ${x.user} (labels seq ${seqL ?? 'none'}, workspace ${userL ?? 'none'}${test})`);
  }
  const net = workspaceNetworkName(x.seq);
  const networks = c.NetworkSettings?.Networks ?? {};
  const keys = Object.keys(networks);
  if (keys.length !== 1 || keys[0] !== net) return no(`attached to ${keys.join(', ') || 'no network'} — a workspace container is on ${net} only`);
  const ip = networks[net]?.IPAddress ?? '';
  if (!isHostInSubnet(ip, x.subnet)) return no(`its address ${ip || 'none'} is not a host address of ${x.subnet}`);
  const key = c.NetworkSettings?.SandboxKey ?? '';
  if (!SANDBOX_KEY_RE.test(key)) return no(`Docker's SandboxKey ${JSON.stringify(key)} is not /var/run/docker/netns/<12 hex> (no namespace of its own, or a custom exec-root)`);
  return { ok: true, ns: { path: key, address: ip } };
}

// ---------------------------------------------------------------------------------------------------------------
// The shaper: the commands above through the runner

export interface Shaper {
  /** Rebuild the bridge (`downlinkInstallCommands`), then `checkDown` → what is still off, or the first command that failed. */
  installDown(t: ShapingTarget): Promise<string[]>;
  /** `validateNetns` (throws), the proof (nothing runs in an unproved namespace), rebuild eth0's tree, then `checkUp`. */
  installUp(t: ShapingTarget, ns: UplinkNetns): Promise<string[]>;
  /** Read-only: the bridge. */
  checkDown(t: ShapingTarget): Promise<string[]>;
  /** Read-only: `validateNetns` (throws), the proof, then eth0's tree. */
  checkUp(t: ShapingTarget, ns: UplinkNetns): Promise<string[]>;
  /** `checkDown`, plus `checkUp` when `t.upMbit` and `ns` (the container runs). */
  check(t: ShapingTarget, ns: UplinkNetns | null): Promise<string[]>;
}

/** What a missing `nsenter` (the runner's exit 127) is named with. */
const NSENTER_HINT = ' (nsenter is util-linux: apt-get install util-linux)';

export function createShaper(o: { runner: CommandRunner; log?: (line: string) => void; netnsIdentity?: NetnsIdentity }): Shaper {
  const identityOf = o.netnsIdentity ?? realNetnsIdentity;
  const identity = async (file: string): Promise<NetnsId> => {
    try {
      return await identityOf(file);
    } catch (e) {
      return { error: (e as Error).message };
    }
  };
  const run = (c: Pick<ShapingCommand, 'file' | 'args'>) => o.runner.run(c.file, c.args, { timeoutMs: 15_000 });
  const why = (r: CommandResult) => (r.stderr || r.stdout).replace(/\s+/g, ' ').trim().slice(0, 200) || `exit ${r.code}`;
  /** One line: the argv and the reason (util-linux named when nsenter is missing). */
  const failed = (c: Pick<ShapingCommand, 'file' | 'args'>, r: CommandResult) => `${c.file} ${c.args.join(' ')}: ${why(r)}${c.file === 'nsenter' && r.code === 127 ? NSENTER_HINT : ''}`;

  /** Run `cmds` in order: the first failure that may not fail is the answer (null = all ran). */
  async function apply(cmds: ShapingCommand[]): Promise<string | null> {
    for (const c of cmds) {
      const r = await run(c);
      if (r.code !== 0 && !c.mayFail) return failed(c, r);
    }
    return null;
  }

  /** The three `tc … show` of a device (inside the namespace when `ns`); a failing first read is the answer. */
  async function readTree(where: string, dev: string, ns: UplinkNetns | null): Promise<TreeObserved | string> {
    const cmd = (args: string[]) => (ns ? inNetns(ns, { file: 'tc', args }) : { file: 'tc' as const, args });
    const q = cmd(['qdisc', 'show', 'dev', dev]);
    const qr = await run(q);
    if (qr.code !== 0) return ns ? `${where}: ${failed(q, qr)}` : `${where}: ${why(qr)}`;
    const read = async (args: string[]) => {
      const r = await run(cmd(args));
      return r.code === 0 ? r.stdout : '';
    };
    return { qdisc: qr.stdout, class: await read(['class', 'show', 'dev', dev]), filter: await read(['filter', 'show', 'dev', dev, 'parent', '1:']) };
  }

  /** The proof: the identities first (no command runs when they fail), then what ip shows inside and on the bridge. */
  async function proof(t: ShapingTarget, ns: UplinkNetns): Promise<string[]> {
    const where = uplinkWhere(t.seq);
    const self = await identity(SELF_NS);
    const init = await identity(INIT_NS);
    const file = await identity(ns.path);
    const p2 = kernelProblem(t, ns, self, init, file);
    if (p2) return [p2];
    const addr = inNetns(ns, { file: 'ip', args: ['-j', 'addr', 'show'] });
    const a = await run(addr);
    if (a.code !== 0) return [`${where}: ${failed(addr, a)}`];
    const master = { file: 'ip' as const, args: ['-j', 'link', 'show', 'master', t.bridge] };
    const p = await run(master);
    if (p.code !== 0) return [`${where}: ${failed(master, p)}`];
    return netnsProblems(t, ns, { self, init, file, links: parseIpLinks(a.stdout), ports: parseIpLinks(p.stdout) });
  }

  async function checkDown(t: ShapingTarget): Promise<string[]> {
    validate(t);
    const tree = await readTree(t.bridge, t.bridge, null);
    return typeof tree === 'string' ? [tree] : bridgeProblems(t, tree);
  }

  async function checkUp(t: ShapingTarget, ns: UplinkNetns): Promise<string[]> {
    needUp(t);
    validateNetns(t, ns);
    const p = await proof(t, ns);
    if (p.length > 0) return p;
    const tree = await readTree(uplinkWhere(t.seq), UPLINK_DEV, ns);
    return typeof tree === 'string' ? [tree] : uplinkTreeProblems(t, tree);
  }

  return {
    async installDown(t) {
      const bad = await apply(downlinkInstallCommands(t));
      return bad ? [bad] : checkDown(t);
    },
    async installUp(t, ns) {
      const cmds = uplinkInstallCommands(t, ns); // throws before anything runs
      const p = await proof(t, ns);
      if (p.length > 0) return p;
      const bad = await apply(cmds);
      return bad ? [bad] : checkUp(t, ns);
    },
    checkDown,
    checkUp,
    async check(t, ns) {
      if (t.upMbit === undefined || ns === null) return checkDown(t);
      validate(t);
      validateNetns(t, ns); // a programming error: refused before the bridge is even read
      const down = await checkDown(t);
      return [...down, ...(await checkUp(t, ns))];
    },
  };
}
