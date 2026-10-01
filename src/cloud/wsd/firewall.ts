/**
 * The workspace firewall (spec §13.4 Network): two own chains, `HLG-IN` (traffic from a workspace bridge to the
 * host itself) and `HLG-FWD` (forwarded traffic, entered first from Docker's `DOCKER-USER`), plus two ip6tables
 * drops. Every bridge `wsd` creates is named `hlg…` (`hlg<n>`, `hlgjobs`), so `-i hlg+` catches them all.
 *
 * `wsd` installs the rules (idempotent: `-C` before anything is added), checks them before every workspace start
 * and every 60 s, and when a rule cannot be installed or has gone missing it stops every workspace and refuses
 * starts (`cloud-firewall-missing`). Every command is a fixed argv through the `CommandRunner` (no shell); `-w 5`
 * waits for the xtables lock (dockerd edits the tables too).
 *
 * Rebuilding a chain whose rules are incomplete or out of count starts with a DROP-all guard, so a rebuild
 * fails closed; the jumps into the chains are inserted first (position 1) before older copies are removed.
 */
import os from 'node:os';
import type { CommandRunner } from './runner';

export type FirewallTool = 'iptables' | 'ip6tables';

export interface ChainPlan {
  tool: FirewallTool;
  name: 'HLG-IN' | 'HLG-FWD';
  /** In order; each is the rule after `-A <name>`. */
  rules: string[][];
}

export interface JumpPlan {
  tool: FirewallTool;
  chain: 'INPUT' | 'DOCKER-USER' | 'FORWARD';
  /** Inserted at position 1, after `-I <chain> 1`. */
  rule: string[];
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

/** Every IPv4 address of this host (os.networkInterfaces), as `/32`, sorted and without duplicates. */
export function hostAddresses(ifaces: ReturnType<typeof os.networkInterfaces> = os.networkInterfaces()): string[] {
  const out = new Set<string>();
  for (const list of Object.values(ifaces)) {
    for (const a of list ?? []) {
      if (a.family !== 'IPv4' && (a.family as unknown) !== 4) continue;
      const c = canonicalIpv4(a.address);
      if (c) out.add(c);
    }
  }
  return [...out].sort(compareIpv4);
}

function compareIpv4(a: string, b: string): number {
  const num = (s: string) => s.split('/')[0].split('.').reduce((n, p) => n * 256 + Number(p), 0) * 64 + Number(s.split('/')[1]);
  return num(a) - num(b);
}

/** The rules of spec §13.4 for these host addresses and `firewall.extra_blocked` (validated). */
export function firewallPlan(p: { hostAddresses: readonly string[]; extraBlocked: readonly string[] }): FirewallPlan {
  const own = new Set<string>();
  for (const a of [...p.hostAddresses, ...p.extraBlocked]) {
    const c = canonicalIpv4(a);
    if (!c) throw new Error(`firewall: not an IPv4 address or range: ${JSON.stringify(a)}`);
    own.add(c);
  }
  const ownList = [...own].sort(compareIpv4);
  const fwd: string[][] = [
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
  return {
    chains: [
      { tool: 'iptables', name: 'HLG-IN', rules: [['-m', 'conntrack', '--ctstate', 'ESTABLISHED,RELATED', '-j', 'ACCEPT'], ['-j', 'DROP']] },
      { tool: 'iptables', name: 'HLG-FWD', rules: fwd },
    ],
    jumps: [
      { tool: 'iptables', chain: 'INPUT', rule: ['-i', 'hlg+', '-j', 'HLG-IN'] },
      { tool: 'iptables', chain: 'DOCKER-USER', rule: ['-i', 'hlg+', '-j', 'HLG-FWD'] },
      { tool: 'ip6tables', chain: 'INPUT', rule: ['-i', 'hlg+', '-j', 'DROP'] },
      { tool: 'ip6tables', chain: 'FORWARD', rule: ['-i', 'hlg+', '-j', 'DROP'] },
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

export interface Firewall {
  plan(): FirewallPlan;
  /** Read-only: what is missing or misplaced (empty = all in place). */
  check(): Promise<string[]>;
  /** Install what is missing (idempotent); returns what is still missing afterwards. */
  install(): Promise<string[]>;
}

export function createFirewall(o: { runner: CommandRunner; extraBlocked: readonly string[]; hostAddresses?: () => string[] }): Firewall {
  const { runner } = o;
  const addrs = o.hostAddresses ?? (() => hostAddresses());
  const plan = (): FirewallPlan => firewallPlan({ hostAddresses: addrs(), extraBlocked: o.extraBlocked });
  // validate extra_blocked at creation (a configuration error, not a runtime one)
  firewallPlan({ hostAddresses: [], extraBlocked: o.extraBlocked });

  const run = (tool: FirewallTool, args: string[]) => runner.run(tool, [...W, ...args], { timeoutMs: 30_000 });

  async function chainProblems(c: ChainPlan): Promise<string[]> {
    const listing = await run(c.tool, ['-S', c.name]);
    if (listing.code !== 0) return [`${c.tool} -N ${c.name}`];
    const missing: string[] = [];
    for (const r of c.rules) {
      if ((await run(c.tool, ['-C', c.name, ...r])).code !== 0) missing.push(`${c.tool} -A ${c.name} ${r.join(' ')}`);
    }
    const expected = c.rules.reduce((n, r) => n + expandedCount(r), 0);
    const actual = listedRules(c.name, listing.stdout).length;
    if (missing.length === 0 && actual !== expected) missing.push(`${c.tool} ${c.name}: ${actual} rules, expected ${expected} (rebuild the chain)`);
    return missing;
  }

  async function jumpProblem(j: JumpPlan): Promise<string | null> {
    const text = `${j.tool} -I ${j.chain} 1 ${j.rule.join(' ')}`;
    if ((await run(j.tool, ['-C', j.chain, ...j.rule])).code !== 0) return text;
    const listing = await run(j.tool, ['-S', j.chain]);
    const first = listedRules(j.chain, listing.stdout)[0];
    if (listing.code !== 0 || first !== `-A ${j.chain} ${j.rule.join(' ')}`) return `${text} (not the first rule of ${j.chain})`;
    return null;
  }

  async function check(): Promise<string[]> {
    const p = plan();
    const missing: string[] = [];
    for (const c of p.chains) missing.push(...(await chainProblems(c)));
    for (const j of p.jumps) {
      const m = await jumpProblem(j);
      if (m) missing.push(m);
    }
    return missing;
  }

  async function installChain(c: ChainPlan): Promise<void> {
    if ((await run(c.tool, ['-S', c.name])).code !== 0) await run(c.tool, ['-N', c.name]);
    if ((await chainProblems(c)).length === 0) return;
    // Rebuild in order behind a DROP-all guard, so the chain fails closed at every step: the guard goes in
    // first, then every older rule below it goes (by number, from the end), then the rules, then the guard.
    await run(c.tool, ['-I', c.name, '1', '-j', 'DROP']);
    const old = listedRules(c.name, (await run(c.tool, ['-S', c.name])).stdout).length;
    for (let n = old; n >= 2; n--) await run(c.tool, ['-D', c.name, String(n)]);
    for (const r of c.rules) await run(c.tool, ['-A', c.name, ...r]);
    await run(c.tool, ['-D', c.name, '1']);
  }

  async function installJump(j: JumpPlan): Promise<void> {
    if ((await jumpProblem(j)) === null) return;
    await run(j.tool, ['-I', j.chain, '1', ...j.rule]);
    // remove older copies further down (by number, highest first, so the numbers stay valid)
    const listing = await run(j.tool, ['-S', j.chain]);
    const want = `-A ${j.chain} ${j.rule.join(' ')}`;
    const positions = listedRules(j.chain, listing.stdout)
      .map((l, i) => (l === want && i > 0 ? i + 1 : 0))
      .filter((n) => n > 0)
      .reverse();
    for (const n of positions) await run(j.tool, ['-D', j.chain, String(n)]);
  }

  return {
    plan,
    check,
    async install() {
      const p = plan();
      for (const c of p.chains) await installChain(c);
      for (const j of p.jumps) await installJump(j);
      return check();
    },
  };
}
