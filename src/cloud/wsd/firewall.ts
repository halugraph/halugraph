/**
 * The workspace firewall (spec §13.4 Network): two own chains, `HLG-IN` (traffic from a workspace bridge to the
 * host itself) and `HLG-FWD` (forwarded traffic, entered first from Docker's `DOCKER-USER`), plus the ip6tables
 * drops (INPUT; FORWARD; and ip6tables `DOCKER-USER` when it exists). Docker's own `FORWARD → DOCKER-USER` jump is
 * part of the plan for every tool whose rules sit in `DOCKER-USER`: a FORWARD flushed or restored without it would
 * leave our rules there unreached while they still look complete. At the top of ip6tables FORWARD our drop and
 * Docker's jump may stand in either order (Docker re-inserts its jump at FORWARD 1 at every network creation).
 * Every bridge `wsd` creates is named `hlg…` (`hlg<n>`, `hlgjobs`), so `-i hlg+` catches them all.
 *
 * The explicit host-address rule lists only the host's addresses that the blocked ranges do not cover (in practice
 * the public ones; never Docker's interfaces — exactly `docker0`, `br-<12 hex>`, `hlg<n>` / `hlgjobs`, `veth<hex>` —
 * whose addresses come and go with every workspace) plus `firewall.extra_blocked`. It is a snapshot taken when the
 * rules are installed; `check()` never recomputes it from live interfaces, and a listing that fails keeps the
 * previous snapshot (a first install without one throws: wsd fails closed).
 *
 * `wsd` installs the rules (idempotent: `-C` before anything is added), checks them before every workspace start
 * and every 60 s. Drift (a jump no longer first, a chain with a missing or extra rule, a new snapshot) is repaired
 * by `install()` without stopping workspaces; only what `install()` cannot (re)install makes wsd stop every
 * workspace and refuse starts (`cloud-firewall-missing`). Every command is a fixed argv through the
 * `CommandRunner` (no shell) with `-w 5` (dockerd edits the tables too), and every exit code is checked.
 *
 * *(spec §13.4)* With `firewall.extra_blocked_hosts` configured, the chain `HLG-HOSTS` drops each current address of
 * those names (one `-d <a>/32 -j DROP` each, then `-j RETURN`; `blockedHosts.addresses()`, read live: blockedHosts.ts
 * looks them up every 60 s) and `HLG-FWD` jumps to it **first**, above the ESTABLISHED return: a connection a workspace
 * opened before its address was blocked (the name moved to it before wsd's next lookup) is cut too. A moved address is
 * drift in `HLG-HOSTS` alone, synced without a guard (a guard there would stall every forwarded packet): the new drops
 * go in first, then what must go — stale drops, second copies, a rule that is not wsd's, a RETURN that is not last —
 * from the end; every step only ever adds a drop or removes something that is not a current drop, so the chain never
 * lets a current address through and never drops everything. A resolved address only ever adds a `/32` drop: anything
 * else is left out, never a throw that would take the other rules' install down with it. Without names there is no
 * chain and no jump (the rules are exactly those of before).
 *
 * Order matters, not only presence and count: `check()` also wants each chain's terminal rule last (`HLG-IN`'s DROP,
 * `HLG-FWD`'s RETURN — a drop below it is never reached) and the jump to `HLG-HOSTS` first in `HLG-FWD`; `HLG-HOSTS` is
 * compared rule by rule (`hostsChainProblems`, which doctor uses too).
 *
 * Rebuilding a chain starts with a DROP-all guard at rule 1, verified with `-S` before anything is deleted (else
 * the rebuild stops there); a delete or append that fails keeps the guard in place and is reported, so a rebuild
 * is closed at every step. A jump is inserted at position 1 before older copies are removed; after the insert it
 * must stand where `check()` accepts it (`jumpPlace`: first, or right below a `mayFollow` partner — Docker may
 * re-insert its FORWARD jump in between), else the repair counts as failed — unless `install()`'s final check finds that
 * very jump in place (another rule stood above it for a moment while Docker made a network): then the failure is only
 * logged. A chain's failure always counts. What still fails is tried again by core.ts before it stops any workspace.
 */
import os from 'node:os';
import type { CommandResult, CommandRunner } from './runner';

export type FirewallTool = 'iptables' | 'ip6tables';

export interface ChainPlan {
  tool: FirewallTool;
  name: 'HLG-IN' | 'HLG-FWD' | 'HLG-HOSTS';
  /** In order; each is the rule after `-A <name>`. */
  rules: string[][];
}

export interface JumpPlan {
  tool: FirewallTool;
  chain: 'INPUT' | 'DOCKER-USER' | 'FORWARD';
  /** Inserted at position 1, after `-I <chain> 1`. */
  rule: string[];
  /**
   * Rules that may stand directly above it (it is then rule 2): the other half of a pair that must both lead
   * FORWARD — Docker re-inserts its `-j DOCKER-USER` at FORWARD 1 at every network creation.
   */
  mayFollow?: string[][];
}

export interface FirewallPlan {
  chains: ChainPlan[];
  jumps: JumpPlan[];
}

/** Destinations no workspace may reach (spec §13.4). */
export const BLOCKED_RANGES: readonly string[] = [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '224.0.0.0/3',
];

const IPV4_RE = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

/** An IPv4 address or CIDR in canonical `a.b.c.d/n` form, or null. */
export function canonicalIpv4(text: string): string | null {
  const [addr, bits, extra] = text.trim().split('/');
  if (extra !== undefined || !IPV4_RE.test(addr)) return null;
  if (bits === undefined) return `${addr}/32`;
  if (!/^(3[0-2]|[12]?\d)$/.test(bits)) return null;
  return `${addr}/${bits}`;
}

/**
 * Interfaces whose addresses never go into the plan: Docker's bridges and their veth ends (they come and go), by
 * Docker's exact names — `docker0`, `br-<first 12 hex of the network id>`, ours `hlg<n>` / `hlgjobs`, `veth<hex>`.
 * A host bridge that merely looks alike (`br-wan`, `br-ex`, `hlg-uplink`) keeps its rule.
 */
export const SKIPPED_INTERFACE_RE = /^(docker0|br-[0-9a-f]{12}|hlg[0-9a-z]+|veth[0-9a-f]+)$/;

function ipv4Number(addr: string): number {
  return addr.split('.').reduce((n, p) => n * 256 + Number(p), 0);
}

/** Whether a canonical `a.b.c.d/n` lies entirely inside one of `BLOCKED_RANGES` (so it needs no rule of its own). */
export function isCoveredByBlockedRanges(cidr: string): boolean {
  const [addr, bitsText] = cidr.split('/');
  const bits = Number(bitsText);
  const start = ipv4Number(addr);
  for (const r of BLOCKED_RANGES) {
    const [raddr, rbitsText] = r.split('/');
    const rbits = Number(rbitsText);
    if (bits < rbits) continue; // wider than the blocked range
    const size = 2 ** (32 - rbits);
    const base = Math.floor(ipv4Number(raddr) / size) * size;
    if (start >= base && start < base + size) return true;
  }
  return false;
}

/**
 * The host's IPv4 addresses that need an explicit rule (spec §13.4): every interface but Docker's own
 * (`SKIPPED_INTERFACE_RE`: `docker0`, `br-<12 hex>`, `hlg<n>` / `hlgjobs`, `veth<hex>`), and only addresses the
 * blocked ranges do not cover (in practice the public ones); as `/32`, sorted, without duplicates.
 */
export function hostAddresses(ifaces: ReturnType<typeof os.networkInterfaces> = os.networkInterfaces()): string[] {
  const out = new Set<string>();
  for (const [name, list] of Object.entries(ifaces)) {
    if (SKIPPED_INTERFACE_RE.test(name)) continue;
    for (const a of list ?? []) {
      if (a.family !== 'IPv4' && (a.family as unknown) !== 4) continue;
      const c = canonicalIpv4(a.address);
      if (c && !isCoveredByBlockedRanges(c)) out.add(c);
    }
  }
  return [...out].sort(compareIpv4);
}

/**
 * Every IPv4 address of the host but loopback and Docker's bridges (private ones too), plain: what doctor's probe
 * workspace must not reach.
 */
export function everyHostIpv4(ifaces: ReturnType<typeof os.networkInterfaces> = os.networkInterfaces()): string[] {
  const out = new Set<string>();
  for (const [name, list] of Object.entries(ifaces)) {
    if (SKIPPED_INTERFACE_RE.test(name)) continue;
    for (const a of list ?? []) {
      if ((a.family !== 'IPv4' && (a.family as unknown) !== 4) || a.internal) continue;
      const c = canonicalIpv4(a.address);
      if (c) out.add(c);
    }
  }
  return [...out].sort(compareIpv4).map((c) => c.replace(/\/32$/, ''));
}

function compareIpv4(a: string, b: string): number {
  const num = (s: string) => s.split('/')[0].split('.').reduce((n, p) => n * 256 + Number(p), 0) * 64 + Number(s.split('/')[1]);
  return num(a) - num(b);
}

/** Where the IPv6 forward drop goes: ip6tables `DOCKER-USER` when it exists (Docker keeps it first), else `FORWARD`. */
export type Ip6ForwardChain = 'DOCKER-USER' | 'FORWARD';

/** The chain of `firewall.extra_blocked_hosts` (spec §13.4): jumped to from `HLG-FWD`, rebuilt alone when a name's addresses move. */
export const HOSTS_CHAIN = 'HLG-HOSTS' as const;

/** The addresses `HLG-HOSTS` drops: plain `/32` ones only (anything else is left out, never a throw), sorted, plain. */
function hostsChainAddresses(addresses: readonly string[]): string[] {
  const set = new Set<string>();
  for (const a of addresses) {
    const c = typeof a === 'string' ? canonicalIpv4(a) : null;
    if (c && c.endsWith('/32')) set.add(c);
  }
  return [...set].sort(compareIpv4).map((c) => c.slice(0, -3));
}

/** The rules of `HLG-HOSTS` for the resolved addresses: one `-d <a>/32 -j DROP` each, then RETURN. */
function hostsChainRules(addresses: readonly string[]): string[][] {
  return [...hostsChainAddresses(addresses).map((a) => ['-d', `${a}/32`, '-j', 'DROP']), ['-j', 'RETURN']];
}

const HOSTS_DROP_RE = new RegExp(`^-A ${HOSTS_CHAIN} -d ((?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)(?:\\.(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)){3})/32 -j DROP$`);
const HOSTS_RETURN = `-A ${HOSTS_CHAIN} -j RETURN`;

/**
 * `HLG-HOSTS` as `iptables -S` lists it (its `-A` lines, `listedRules`) against the addresses it must drop (pure; empty =
 * in order): every address dropped once, nothing else dropped, no rule that is not wsd's (an ACCEPT there would let
 * everything through `HLG-FWD`), the RETURN once and last (a RETURN above a drop makes it unreachable). wsd's check and
 * doctor's `blocked-hosts` use it.
 */
export function hostsChainProblems(rules: readonly string[], addresses: readonly string[]): string[] {
  const want = hostsChainAddresses(addresses);
  const drops = new Map<string, number>();
  const foreign: string[] = [];
  const returns: number[] = [];
  rules.forEach((line, i) => {
    const m = HOSTS_DROP_RE.exec(line);
    if (m) drops.set(m[1], (drops.get(m[1]) ?? 0) + 1);
    else if (line === HOSTS_RETURN) returns.push(i);
    else foreign.push(line);
  });
  const out: string[] = [];
  for (const a of want) if (!drops.has(a)) out.push(`iptables -A ${HOSTS_CHAIN} -d ${a}/32 -j DROP`);
  for (const [a, n] of drops) {
    if (!want.includes(a)) out.push(`iptables ${HOSTS_CHAIN}: drops ${a}/32, not a current address`);
    else if (n > 1) out.push(`iptables ${HOSTS_CHAIN}: drops ${a}/32 twice`);
  }
  for (const f of foreign) out.push(`iptables ${HOSTS_CHAIN}: a rule that is not wsd's: ${f.slice(0, 200)}`);
  if (returns.length !== 1 || returns[0] !== rules.length - 1) out.push(`iptables ${HOSTS_CHAIN}: -j RETURN must be its last rule, once`);
  return out;
}

/** Whether `HLG-FWD`'s listing (`listedRules`) starts with the jump to `HLG-HOSTS` (doctor's `blocked-hosts`). */
export const hostsJumpFirst = (fwdRules: readonly string[]) => fwdRules[0] === `-A HLG-FWD -j ${HOSTS_CHAIN}`;

/**
 * The rules of spec §13.4 for these host addresses (those inside the blocked ranges are left out: the ranges
 * cover them) and `firewall.extra_blocked` (validated, kept as given). With `blockedHostAddresses` (the names of
 * `firewall.extra_blocked_hosts` are configured; possibly none resolved yet) the chain `HLG-HOSTS` drops each address
 * and `HLG-FWD` jumps to it first — above the ESTABLISHED return, so an established connection to an address that
 * becomes blocked is cut too; syncing it when an address moves never touches `HLG-FWD`.
 */
export function firewallPlan(p: { hostAddresses: readonly string[]; extraBlocked: readonly string[]; ip6ForwardChain?: Ip6ForwardChain; blockedHostAddresses?: readonly string[] }): FirewallPlan {
  const own = new Set<string>();
  for (const a of p.extraBlocked) {
    const c = canonicalIpv4(a);
    if (!c) throw new Error(`firewall: not an IPv4 address or range: ${JSON.stringify(a)}`);
    own.add(c);
  }
  for (const a of p.hostAddresses) {
    const c = canonicalIpv4(a);
    if (!c) throw new Error(`firewall: not an IPv4 address or range: ${JSON.stringify(a)}`);
    if (!isCoveredByBlockedRanges(c)) own.add(c);
  }
  const ownList = [...own].sort(compareIpv4);
  const hosts = p.blockedHostAddresses === undefined ? null : hostsChainRules(p.blockedHostAddresses);
  const fwd: string[][] = [
    // first, above the ESTABLISHED return: a connection opened before its address was blocked is cut too
    ...(hosts ? [['-j', HOSTS_CHAIN]] : []),
    ['-m', 'conntrack', '--ctstate', 'ESTABLISHED,RELATED', '-j', 'RETURN'],
    ['-o', 'hlg+', '-j', 'DROP'],
    ['-d', BLOCKED_RANGES.join(','), '-j', 'DROP'],
  ];
  if (ownList.length > 0) fwd.push(['-d', ownList.join(','), '-j', 'DROP']);
  fwd.push(
    ['-p', 'tcp', '-m', 'multiport', '--dports', '25,465,587', '-j', 'DROP'],
    ['-m', 'conntrack', '--ctstate', 'NEW', '-m', 'hashlimit', '--hashlimit-above', '50/sec', '--hashlimit-burst', '200', '--hashlimit-mode', 'srcip', '--hashlimit-name', 'hlg-new', '-j', 'DROP'],
    ['-j', 'RETURN'],
  );
  const drop6 = ['-i', 'hlg+', '-j', 'DROP'];
  const toDockerUser = ['-j', 'DOCKER-USER'];
  // ip6tables: the forward drop leads FORWARD always; with an ip6tables DOCKER-USER it also leads that chain, and
  // Docker's FORWARD → DOCKER-USER jump must exist (else our first rule there is never reached). The pair may stand
  // in either order at the top of FORWARD: Docker re-inserts its jump at FORWARD 1 at every network creation.
  const ip6Forward: JumpPlan[] =
    (p.ip6ForwardChain ?? 'DOCKER-USER') === 'DOCKER-USER'
      ? [
          { tool: 'ip6tables', chain: 'DOCKER-USER', rule: drop6 },
          { tool: 'ip6tables', chain: 'FORWARD', rule: toDockerUser, mayFollow: [drop6] },
          { tool: 'ip6tables', chain: 'FORWARD', rule: drop6, mayFollow: [toDockerUser] },
        ]
      : [{ tool: 'ip6tables', chain: 'FORWARD', rule: drop6 }];
  return {
    chains: [
      { tool: 'iptables', name: 'HLG-IN', rules: [['-m', 'conntrack', '--ctstate', 'ESTABLISHED,RELATED', '-j', 'ACCEPT'], ['-j', 'DROP']] },
      // before HLG-FWD: its jump needs the chain to exist
      ...(hosts ? [{ tool: 'iptables' as const, name: HOSTS_CHAIN, rules: hosts } satisfies ChainPlan] : []),
      { tool: 'iptables', name: 'HLG-FWD', rules: fwd },
    ],
    jumps: [
      { tool: 'iptables', chain: 'INPUT', rule: ['-i', 'hlg+', '-j', 'HLG-IN'] },
      { tool: 'iptables', chain: 'DOCKER-USER', rule: ['-i', 'hlg+', '-j', 'HLG-FWD'] },
      // Docker's own jump: without it (a flushed or restored FORWARD) DOCKER-USER and HLG-FWD are never reached
      { tool: 'iptables', chain: 'FORWARD', rule: toDockerUser },
      { tool: 'ip6tables', chain: 'INPUT', rule: drop6 },
      ...ip6Forward,
    ],
  };
}

/** How many kernel rules a rule becomes (`-d a,b,c` is one rule per address). */
export function expandedCount(rule: readonly string[]): number {
  const i = rule.indexOf('-d');
  return i >= 0 ? rule[i + 1].split(',').length : 1;
}

/** `-A <chain> …` lines of an `iptables -S <chain>` listing, in order. */
export function listedRules(chain: string, listing: string): string[] {
  return listing
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith(`-A ${chain} `));
}

/** The plan as the commands an operator would type (for the runbook and `doctor`). */
export function planCommands(plan: FirewallPlan): string[] {
  const out: string[] = [];
  for (const c of plan.chains) {
    out.push(`${c.tool} -N ${c.name}`);
    for (const r of c.rules) out.push(`${c.tool} -A ${c.name} ${r.join(' ')}`);
  }
  for (const j of plan.jumps) out.push(`${j.tool} -I ${j.chain} 1 ${j.rule.join(' ')}`);
  return out;
}

const W = ['-w', '5'];

/**
 * Where a jump stands as the plan wants it, in a chain's `-A` listing: 0 when it is the first rule, 1 when it is
 * second directly below one of its `mayFollow` partners (nothing else above it), -1 otherwise. `check()` and the
 * check after an insert use this one test.
 */
export function jumpPlace(j: JumpPlan, rules: readonly string[]): number {
  const want = `-A ${j.chain} ${j.rule.join(' ')}`;
  if (rules[0] === want) return 0;
  if (rules[1] === want && (j.mayFollow ?? []).some((r) => rules[0] === `-A ${j.chain} ${r.join(' ')}`)) return 1;
  return -1;
}

export interface Firewall {
  /** The plan the last `install()` took (its host-address snapshot); before any install, one from live interfaces. */
  plan(): FirewallPlan;
  /** Read-only: what is missing or misplaced against the snapshot (empty = all in place). */
  check(): Promise<string[]>;
  /**
   * Take a new snapshot of the host addresses and install what is missing (idempotent); returns what is still
   * missing afterwards, with the reason of every command that failed. A jump that failed but that the final check finds
   * in place is not missing (logged only).
   */
  install(): Promise<string[]>;
}

export function createFirewall(o: {
  runner: CommandRunner;
  extraBlocked: readonly string[];
  hostAddresses?: () => string[];
  /** `firewall.extra_blocked_hosts` (blockedHosts.ts): its current addresses; absent when no name is configured. */
  blockedHosts?: { addresses(): readonly string[] };
  log?: (line: string) => void;
}): Firewall {
  const { runner } = o;
  const addrs = o.hostAddresses ?? (() => hostAddresses());
  const log = o.log ?? (() => undefined);
  // validate extra_blocked at creation (a configuration error, not a runtime one)
  firewallPlan({ hostAddresses: [], extraBlocked: o.extraBlocked });
  /** The host addresses of the last install: check() compares against these, never against live interfaces. */
  let snapshot: string[] | null = null;
  // the resolved names are read live (they change only on wsd's own lookups, every 60 s): a move is drift in HLG-HOSTS
  const hostsNow = () => (o.blockedHosts ? [...o.blockedHosts.addresses()] : undefined);
  const planFor = (ip6: Ip6ForwardChain): FirewallPlan => firewallPlan({ hostAddresses: snapshot ?? addrs(), extraBlocked: o.extraBlocked, ip6ForwardChain: ip6, blockedHostAddresses: hostsNow() });

  const run = (tool: FirewallTool, args: string[]) => runner.run(tool, [...W, ...args], { timeoutMs: 30_000 });
  const why = (r: CommandResult) => (r.stderr || r.stdout).replace(/\s+/g, ' ').trim().slice(0, 200) || `exit ${r.code}`;

  async function ip6ForwardChain(): Promise<Ip6ForwardChain> {
    return (await run('ip6tables', ['-S', 'DOCKER-USER'])).code === 0 ? 'DOCKER-USER' : 'FORWARD';
  }

  /** The addresses a plan's `HLG-HOSTS` drops. */
  const hostsOf = (c: ChainPlan) => c.rules.filter((r) => r[0] === '-d').map((r) => r[1].replace(/\/32$/, ''));

  /** `extra`: rules of a guard above the chain's own (a rebuild's DROP-all at rule 1), left out of the order checks. */
  async function chainProblems(c: ChainPlan, extra = 0): Promise<string[]> {
    const listing = await run(c.tool, ['-S', c.name]);
    if (listing.code !== 0) return [`${c.tool} -N ${c.name}`];
    const listed = listedRules(c.name, listing.stdout);
    if (c.name === HOSTS_CHAIN) return hostsChainProblems(listed, hostsOf(c));
    const missing: string[] = [];
    for (const r of c.rules) {
      if ((await run(c.tool, ['-C', c.name, ...r])).code !== 0) missing.push(`${c.tool} -A ${c.name} ${r.join(' ')}`);
    }
    const expected = c.rules.reduce((n, r) => n + expandedCount(r), 0) + extra;
    if (missing.length === 0 && listed.length !== expected) missing.push(`${c.tool} ${c.name}: ${listed.length} rules, expected ${expected - extra} (rebuild the chain)`);
    if (missing.length > 0) return missing;
    // the order: the terminal rule last (a drop below HLG-FWD's RETURN is never reached), the jump to HLG-HOSTS first
    // (iptables prints these simple rules exactly as given; the others are only checked for presence)
    const own = listed.slice(extra);
    const last = c.rules[c.rules.length - 1];
    if (last && !last.includes('-d') && own[own.length - 1] !== `-A ${c.name} ${last.join(' ')}`) missing.push(`${c.tool} ${c.name}: ${last.join(' ')} is not its last rule (rebuild the chain)`);
    if (c.rules[0]?.join(' ') === `-j ${HOSTS_CHAIN}` && own[0] !== `-A ${c.name} -j ${HOSTS_CHAIN}`) missing.push(`${c.tool} ${c.name}: -j ${HOSTS_CHAIN} is not its first rule (rebuild the chain)`);
    return missing;
  }

  async function jumpProblem(j: JumpPlan): Promise<string | null> {
    const text = `${j.tool} -I ${j.chain} 1 ${j.rule.join(' ')}`;
    if ((await run(j.tool, ['-C', j.chain, ...j.rule])).code !== 0) return text;
    const listing = await run(j.tool, ['-S', j.chain]);
    if (listing.code !== 0 || jumpPlace(j, listedRules(j.chain, listing.stdout)) < 0) return `${text} (not the first rule of ${j.chain})`;
    return null;
  }

  const jumpKey = (j: JumpPlan) => `${j.tool} ${j.chain} ${j.rule.join(' ')}`;

  /** What is missing, and the jumps (`jumpKey`) this look found in place. */
  async function look(): Promise<{ missing: string[]; jumpsInPlace: Set<string> }> {
    const p = planFor(await ip6ForwardChain());
    const missing: string[] = [];
    const jumpsInPlace = new Set<string>();
    for (const c of p.chains) missing.push(...(await chainProblems(c)));
    for (const j of p.jumps) {
      const m = await jumpProblem(j);
      if (m) missing.push(m);
      else jumpsInPlace.add(jumpKey(j));
    }
    return { missing, jumpsInPlace };
  }

  const check = async (): Promise<string[]> => (await look()).missing;

  /** → why the chain could not be put in order (empty = in order). */
  async function installChain(c: ChainPlan): Promise<string[]> {
    if ((await run(c.tool, ['-S', c.name])).code !== 0) {
      const made = await run(c.tool, ['-N', c.name]);
      if (made.code !== 0) return [`${c.tool} -N ${c.name}: ${why(made)}`];
    }
    if ((await chainProblems(c)).length === 0) return [];
    // Rebuild in order behind a DROP-all guard, so the chain is closed at every step: the guard goes in first and
    // is verified to be rule 1, then every older rule below it goes (by number, from the end), then the rules,
    // then the guard. Any failure stops there with the guard (if it is in) still in place.
    const guardRule = `-A ${c.name} -j DROP`;
    const guard = await run(c.tool, ['-I', c.name, '1', '-j', 'DROP']);
    if (guard.code !== 0) return [`${c.tool} ${c.name}: the guard could not be inserted (${why(guard)}); the chain was left as it was`];
    const listed = await run(c.tool, ['-S', c.name]);
    const rules = listedRules(c.name, listed.stdout);
    if (listed.code !== 0 || rules[0] !== guardRule) return [`${c.tool} ${c.name}: the guard is not rule 1 after its insert; nothing was removed`];
    for (let n = rules.length; n >= 2; n--) {
      const del = await run(c.tool, ['-D', c.name, String(n)]);
      if (del.code !== 0) return [`${c.tool} ${c.name}: rule ${n} could not be removed (${why(del)}); the guard stays in place`];
    }
    for (const r of c.rules) {
      const add = await run(c.tool, ['-A', c.name, ...r]);
      if (add.code !== 0) return [`${c.tool} -A ${c.name} ${r.join(' ')}: ${why(add)}; the guard stays in place`];
    }
    // the guard leaves only when it is still rule 1 and every rule of the plan is in place below it
    const final = await run(c.tool, ['-S', c.name]);
    if (final.code !== 0 || listedRules(c.name, final.stdout)[0] !== guardRule || (await chainProblems(c, 1)).length > 0) {
      return [`${c.tool} ${c.name}: the rebuilt chain does not match the plan; the guard stays in place`];
    }
    const off = await run(c.tool, ['-D', c.name, '1']);
    if (off.code !== 0) return [`${c.tool} ${c.name}: the guard could not be removed (${why(off)})`];
    return [];
  }

  /**
   * `HLG-HOSTS` synced to the plan without a guard (the jump to it is HLG-FWD's first rule: a guard would stall every
   * forwarded packet): the missing drops go in first (at the top), then what must go is removed from the end — stale
   * drops, second copies, rules that are not wsd's, a RETURN that is not last — then the RETURN is appended if missing.
   * A failure stops there (nothing a current address needs was removed). → why it could not be synced (empty = done).
   */
  async function installHostsChain(c: ChainPlan): Promise<string[]> {
    if ((await run(c.tool, ['-S', c.name])).code !== 0) {
      const made = await run(c.tool, ['-N', c.name]);
      if (made.code !== 0) return [`${c.tool} -N ${c.name}: ${why(made)}`];
    }
    const want = hostsOf(c);
    const read = async (): Promise<string[] | CommandResult> => {
      const l = await run(c.tool, ['-S', c.name]);
      return l.code === 0 ? listedRules(c.name, l.stdout) : l;
    };
    let rules = await read();
    if (!Array.isArray(rules)) return [`${c.tool} -S ${c.name}: ${why(rules)}`];
    if (hostsChainProblems(rules, want).length === 0) return [];
    // each at the top, the last first: a fresh chain lists them in order
    for (const a of [...want].reverse()) {
      if (rules.includes(`-A ${c.name} -d ${a}/32 -j DROP`)) continue;
      const ins = await run(c.tool, ['-I', c.name, '1', '-d', `${a}/32`, '-j', 'DROP']);
      if (ins.code !== 0) return [`${c.tool} -I ${c.name} 1 -d ${a}/32 -j DROP: ${why(ins)}; nothing was removed`];
    }
    rules = await read();
    if (!Array.isArray(rules)) return [`${c.tool} -S ${c.name}: ${why(rules)}`];
    const keptReturn = rules[rules.length - 1] === HOSTS_RETURN ? rules.length - 1 : -1;
    const kept = new Set<string>();
    const remove: number[] = [];
    rules.forEach((line, i) => {
      const m = HOSTS_DROP_RE.exec(line);
      if (m && want.includes(m[1]) && !kept.has(m[1])) kept.add(m[1]);
      else if (i !== keptReturn) remove.push(i + 1);
    });
    for (const n of remove.reverse()) {
      const del = await run(c.tool, ['-D', c.name, String(n)]);
      if (del.code !== 0) return [`${c.tool} ${c.name}: rule ${n} could not be removed (${why(del)})`];
    }
    if (keptReturn < 0) {
      const add = await run(c.tool, ['-A', c.name, '-j', 'RETURN']);
      if (add.code !== 0) return [`${c.tool} -A ${c.name} -j RETURN: ${why(add)}`];
    }
    return [];
  }

  /** → why the jump could not be put first (empty = first). */
  async function installJump(j: JumpPlan): Promise<string[]> {
    if ((await jumpProblem(j)) === null) return [];
    const text = `${j.tool} -I ${j.chain} 1 ${j.rule.join(' ')}`;
    const ins = await run(j.tool, ['-I', j.chain, '1', ...j.rule]);
    if (ins.code !== 0) return [`${text}: ${why(ins)}`];
    // remove older copies further down (by number, highest first, so the numbers stay valid)
    const listing = await run(j.tool, ['-S', j.chain]);
    if (listing.code !== 0) return [`${j.tool} -S ${j.chain}: ${why(listing)}`];
    const want = `-A ${j.chain} ${j.rule.join(' ')}`;
    const rules = listedRules(j.chain, listing.stdout);
    // the same placement check() accepts: Docker may re-insert its FORWARD jump above our new drop meanwhile
    const kept = jumpPlace(j, rules);
    if (kept < 0) return [`${text} (not the first rule of ${j.chain} after its insert)`];
    const positions = rules
      .map((l, i) => (l === want && i > kept ? i + 1 : 0))
      .filter((n) => n > 0)
      .reverse();
    for (const n of positions) {
      const del = await run(j.tool, ['-D', j.chain, String(n)]);
      if (del.code !== 0) return [`${j.tool} ${j.chain}: an older copy of the jump (rule ${n}) could not be removed (${why(del)})`];
    }
    return [];
  }

  return {
    plan: () => firewallPlan({ hostAddresses: snapshot ?? addrs(), extraBlocked: o.extraBlocked, blockedHostAddresses: hostsNow() }),
    check,
    async install() {
      try {
        snapshot = addrs();
      } catch (e) {
        // a failed listing (getifaddrs: ENOMEM) never empties the rule: the previous snapshot stays; a first install
        // has none, and throws (wsd then stops every workspace and refuses starts)
        if (!snapshot) throw new Error(`the firewall could not list the host's addresses: ${(e as Error).message}`);
        log(`wsd: the firewall could not list the host's addresses (${(e as Error).message}); it keeps the previous snapshot (${snapshot.join(', ') || 'none'})`);
      }
      const p = planFor(await ip6ForwardChain());
      const failed: string[] = [];
      for (const c of p.chains) failed.push(...(await (c.name === HOSTS_CHAIN ? installHostsChain(c) : installChain(c))));
      const failedJumps: { key: string; reasons: string[] }[] = [];
      for (const j of p.jumps) failedJumps.push({ key: jumpKey(j), reasons: await installJump(j) });
      const { missing: still, jumpsInPlace } = await look();
      for (const { key, reasons } of failedJumps) {
        // seen in place now: a rule stood above it only for a moment (Docker making a network). A jump this look did not
        // cover (the plan changed meanwhile) stays a failure
        if (!jumpsInPlace.has(key)) failed.push(...reasons);
        else for (const r of reasons) log(`wsd: the firewall's final check finds a jump in place that had failed a moment before: ${r}`);
      }
      // a failure already names the rule check() reports: keep the one with the reason
      return [...failed, ...still.filter((m) => !failed.some((f) => f === m || f.startsWith(`${m}:`) || f.startsWith(`${m} (`)))];
    },
  };
}
