import { recordingRunner } from './runner';
import { fakeNetfilter, RACING_RULE, racingDocker } from './testHost';
import { canonicalIpv4, createFirewall, everyHostIpv4, firewallPlan, hostAddresses, hostsChainProblems, isCoveredByBlockedRanges, planCommands, SKIPPED_INTERFACE_RE } from './firewall';

// a public address and a LAN one (the LAN one is covered by 192.168.0.0/16, so it needs no rule of its own)
const HOST = ['203.0.113.7', '192.168.1.10'];

describe('firewall plan (spec §13.4)', () => {
  it('is exactly the rules of the spec, with the host addresses and extra_blocked', () => {
    expect(planCommands(firewallPlan({ hostAddresses: HOST, extraBlocked: ['198.51.100.9', '198.51.100.0/24'] }))).toEqual([
      'iptables -N HLG-IN',
      'iptables -A HLG-IN -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT',
      'iptables -A HLG-IN -j DROP',
      'iptables -N HLG-FWD',
      'iptables -A HLG-FWD -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN',
      'iptables -A HLG-FWD -o hlg+ -j DROP',
      'iptables -A HLG-FWD -d 0.0.0.0/8,10.0.0.0/8,100.64.0.0/10,127.0.0.0/8,169.254.0.0/16,172.16.0.0/12,192.168.0.0/16,224.0.0.0/3 -j DROP',
      'iptables -A HLG-FWD -d 198.51.100.0/24,198.51.100.9/32,203.0.113.7/32 -j DROP',
      'iptables -A HLG-FWD -p tcp -m multiport --dports 25,465,587 -j DROP',
      'iptables -A HLG-FWD -m conntrack --ctstate NEW -m hashlimit --hashlimit-above 50/sec --hashlimit-burst 200 --hashlimit-mode srcip --hashlimit-name hlg-new -j DROP',
      'iptables -A HLG-FWD -j RETURN',
      'iptables -I INPUT 1 -i hlg+ -j HLG-IN',
      'iptables -I DOCKER-USER 1 -i hlg+ -j HLG-FWD',
      // Docker's own jump: without it DOCKER-USER (and HLG-FWD with it) is never reached
      'iptables -I FORWARD 1 -j DOCKER-USER',
      'ip6tables -I INPUT 1 -i hlg+ -j DROP',
      'ip6tables -I DOCKER-USER 1 -i hlg+ -j DROP',
      'ip6tables -I FORWARD 1 -j DOCKER-USER',
      // the IPv6 forward drop is first in FORWARD too: a FORWARD rebuilt without Docker's jump still drops
      'ip6tables -I FORWARD 1 -i hlg+ -j DROP',
    ]);
    // without an ip6tables DOCKER-USER chain (Docker's ip6tables support off) the drop goes first into FORWARD only
    const v4only = planCommands(firewallPlan({ hostAddresses: HOST, extraBlocked: [], ip6ForwardChain: 'FORWARD' }));
    expect(v4only.filter((l) => l.startsWith('ip6tables'))).toEqual(['ip6tables -I INPUT 1 -i hlg+ -j DROP', 'ip6tables -I FORWARD 1 -i hlg+ -j DROP']);
  });

  it('host addresses inside the blocked ranges need no rule of their own; extra_blocked is kept as given', () => {
    expect(firewallPlan({ hostAddresses: ['10.213.0.113', '172.17.0.1', '127.0.0.1', '100.64.1.1', '169.254.1.1'], extraBlocked: [] }).chains[1].rules.some((r) => r.includes('10.213.0.113/32'))).toBe(false);
    expect(planCommands(firewallPlan({ hostAddresses: ['10.213.0.113'], extraBlocked: ['10.9.9.9'] }))).toContain('iptables -A HLG-FWD -d 10.9.9.9/32 -j DROP');
    expect(isCoveredByBlockedRanges('10.213.0.113/32')).toBe(true);
    expect(isCoveredByBlockedRanges('192.168.255.255/32')).toBe(true);
    expect(isCoveredByBlockedRanges('172.32.0.1/32')).toBe(false);
    expect(isCoveredByBlockedRanges('203.0.113.7/32')).toBe(false);
    expect(isCoveredByBlockedRanges('10.0.0.0/7')).toBe(false); // wider than 10/8
  });

  it('has no host rule when the host has no address of its own', () => {
    expect(planCommands(firewallPlan({ hostAddresses: [], extraBlocked: [] })).filter((l) => l.includes('/32'))).toEqual([]);
  });

  it.each(['', 'localhost', '1.2.3', '1.2.3.4/33', '256.1.1.1', '1.2.3.4/8/1', '::1', '1.2.3.4 -j ACCEPT', '-j ACCEPT', '01.2.3.4'])('refuses extra_blocked %j', (bad) => {
    expect(() => firewallPlan({ hostAddresses: [], extraBlocked: [bad] })).toThrow(/IPv4/);
    expect(() => createFirewall({ runner: recordingRunner(), extraBlocked: [bad], hostAddresses: () => [] })).toThrow(/IPv4/);
  });

  it('canonicalizes IPv4 addresses and ranges', () => {
    expect(canonicalIpv4('10.1.2.3')).toBe('10.1.2.3/32');
    expect(canonicalIpv4(' 10.0.0.0/8 ')).toBe('10.0.0.0/8');
    expect(canonicalIpv4('10.0.0.0/0')).toBe('10.0.0.0/0');
  });

  it('takes the public IPv4 addresses of the host, sorted, without duplicates, never IPv6 or a Docker bridge', () => {
    const ifaces = {
      lo: [
        { address: '127.0.0.1', family: 'IPv4', internal: true },
        { address: '::1', family: 'IPv6', internal: true },
      ],
      eth0: [
        { address: '203.0.113.7', family: 'IPv4', internal: false },
        { address: '192.168.1.10', family: 'IPv4', internal: false },
        { address: '2001:db8::1', family: 'IPv6', internal: false },
      ],
      docker0: [{ address: '172.17.0.1', family: 'IPv4', internal: false }],
      // bridges come and go with every workspace / job: never part of the plan, even with a public address
      hlg7: [{ address: '198.51.100.1', family: 'IPv4', internal: false }],
      hlgjobs: [{ address: '198.51.100.17', family: 'IPv4', internal: false }],
      'br-0123456789ab': [{ address: '198.51.100.33', family: 'IPv4', internal: false }],
      veth12ab3c4: [{ address: '198.51.100.49', family: 'IPv4', internal: false }],
      wlan0: [{ address: '203.0.113.7', family: 'IPv4', internal: false }],
      eth1: [{ address: '192.0.2.4', family: 4, internal: false }],
      odd: undefined,
    } as unknown as ReturnType<typeof import('node:os').networkInterfaces>;
    expect(hostAddresses(ifaces)).toEqual(['192.0.2.4/32', '203.0.113.7/32']);
    expect(Array.isArray(hostAddresses())).toBe(true);
  });

  it("skips Docker's own interface names exactly: a public address on br-wan, br-lan, br-ex … keeps its rule", () => {
    // OpenWrt / OpenStack / netplan bridges look like Docker's br-<12 hex> but are not; nor are these near-misses
    const named = ['br-wan', 'br-lan', 'br-ex', 'br-0123456789a', 'br-0123456789abc', 'br-0123456789AB', 'docker0x', 'docker1', 'hlg', 'hlg-uplink', 'hlg_x', 'vethernet', 'veth', 'veth-up'];
    named.forEach((name, i) => {
      const ifaces = { [name]: [{ address: `198.51.100.${i + 1}`, family: 'IPv4', internal: false }] } as unknown as ReturnType<typeof import('node:os').networkInterfaces>;
      expect(hostAddresses(ifaces), name).toEqual([`198.51.100.${i + 1}/32`]);
      expect(everyHostIpv4(ifaces), name).toEqual([`198.51.100.${i + 1}`]);
    });
    // Docker's and ours: docker0, br-<12 hex>, hlg<n> / hlgjobs, veth<hex>
    for (const name of ['docker0', 'br-0123456789ab', 'br-fedcba987654', 'hlg7', 'hlg123', 'hlgjobs', 'veth1a2b3c4', 'vethabc']) {
      expect(SKIPPED_INTERFACE_RE.test(name), name).toBe(true);
    }
    for (const name of named) expect(SKIPPED_INTERFACE_RE.test(name), name).toBe(false);
  });
});

describe('firewall manager', () => {
  const GUARD = '-A HLG-FWD -j DROP';
  /** Record HLG-FWD after every command that changes it. */
  const watch = (nf: ReturnType<typeof fakeNetfilter>, chain = 'HLG-FWD') => {
    const states: string[][] = [];
    const run = nf.runner.run.bind(nf.runner);
    nf.runner.run = async (f, a, o) => {
      const r = await run(f, a, o);
      if (a[3] === chain && ['-I', '-D', '-A'].includes(a[2])) states.push([...(nf.tables.iptables.get(chain) ?? [])]);
      return r;
    };
    return states;
  };

  it('installs everything on empty tables, then checks clean', async () => {
    const nf = fakeNetfilter();
    const fw = createFirewall({ runner: nf.runner, extraBlocked: [], hostAddresses: () => HOST });
    expect(await fw.check()).toEqual([
      'iptables -N HLG-IN',
      'iptables -N HLG-FWD',
      'iptables -I INPUT 1 -i hlg+ -j HLG-IN',
      'iptables -I DOCKER-USER 1 -i hlg+ -j HLG-FWD',
      'ip6tables -I INPUT 1 -i hlg+ -j DROP',
      'ip6tables -I FORWARD 1 -i hlg+ -j DROP',
    ]);
    expect(await fw.install()).toEqual([]);
    expect(nf.tables.iptables.get('INPUT')![0]).toBe('-A INPUT -i hlg+ -j HLG-IN');
    expect(nf.tables.iptables.get('DOCKER-USER')).toEqual(['-A DOCKER-USER -i hlg+ -j HLG-FWD', '-A DOCKER-USER -j RETURN']);
    expect(nf.tables.iptables.get('HLG-FWD')).toHaveLength(1 + 1 + 8 + 1 + 1 + 1 + 1);
    expect(nf.tables.iptables.get('HLG-FWD')).toContain('-A HLG-FWD -d 203.0.113.7/32 -j DROP');
    expect(nf.tables.iptables.get('HLG-FWD')!.at(-1)).toBe('-A HLG-FWD -j RETURN');
    // no ip6tables DOCKER-USER here: the drop is the first rule of FORWARD
    expect(nf.tables.ip6tables.get('FORWARD')).toEqual(['-A FORWARD -i hlg+ -j DROP']);
  });

  it('with an ip6tables DOCKER-USER (Docker ≥ 27) the IPv6 forward drop goes there and first into FORWARD; Docker re-inserting its FORWARD jump is no drift', async () => {
    const nf = fakeNetfilter({ ip6DockerUser: true });
    const fw = createFirewall({ runner: nf.runner, extraBlocked: [], hostAddresses: () => HOST });
    expect(await fw.install()).toEqual([]);
    expect(nf.tables.ip6tables.get('DOCKER-USER')).toEqual(['-A DOCKER-USER -i hlg+ -j DROP', '-A DOCKER-USER -j RETURN']);
    expect(nf.tables.ip6tables.get('FORWARD')).toEqual(['-A FORWARD -i hlg+ -j DROP', '-A FORWARD -j DOCKER-USER']);
    // what libnetwork's EnsureJumpRule does at every network creation: delete and re-insert its jump at FORWARD 1
    for (const tool of ['iptables', 'ip6tables'] as const) {
      const fwd = nf.tables[tool].get('FORWARD')!;
      fwd.splice(fwd.indexOf('-A FORWARD -j DOCKER-USER'), 1);
      fwd.unshift('-A FORWARD -j DOCKER-USER');
    }
    expect(nf.tables.ip6tables.get('FORWARD')).toEqual(['-A FORWARD -j DOCKER-USER', '-A FORWARD -i hlg+ -j DROP']);
    // Docker's jump right above our drop leads first into our drop in DOCKER-USER: nothing can accept before it
    expect(await fw.check()).toEqual([]);
    // but anything else above it is drift (an ACCEPT there would let IPv6 from hlg+ through)
    nf.tables.ip6tables.get('FORWARD')!.unshift('-A FORWARD -j ACCEPT');
    expect(await fw.check()).toEqual(['ip6tables -I FORWARD 1 -j DOCKER-USER (not the first rule of FORWARD)', 'ip6tables -I FORWARD 1 -i hlg+ -j DROP (not the first rule of FORWARD)']);
    expect(await fw.install()).toEqual([]);
    expect(nf.tables.ip6tables.get('FORWARD')!.slice(0, 2).sort()).toEqual(['-A FORWARD -i hlg+ -j DROP', '-A FORWARD -j DOCKER-USER']);
    expect(await fw.check()).toEqual([]);
  });

  /** After our `ip6tables -I FORWARD 1 -i hlg+ -j DROP`, Docker re-inserts its jump at FORWARD 1 (a network creation). */
  const dockerJumpsAfterOurDrop = (nf: ReturnType<typeof fakeNetfilter>) => {
    const run = nf.runner.run.bind(nf.runner);
    let moved = 0;
    nf.runner.run = async (f, a, o) => {
      const r = await run(f, a, o);
      if (f === 'ip6tables' && a.slice(2).join(' ') === '-I FORWARD 1 -i hlg+ -j DROP') {
        const fwd = nf.tables.ip6tables.get('FORWARD')!;
        const i = fwd.indexOf('-A FORWARD -j DOCKER-USER');
        if (i >= 0) fwd.splice(i, 1);
        fwd.unshift('-A FORWARD -j DOCKER-USER');
        moved++;
      }
      return r;
    };
    return () => moved;
  };

  it("Docker re-inserting its ip6tables FORWARD jump right after our drop's insert is the allowed order, not a failed repair", async () => {
    const nf = fakeNetfilter({ ip6DockerUser: true });
    const fw = createFirewall({ runner: nf.runner, extraBlocked: [], hostAddresses: () => HOST });
    expect(await fw.install()).toEqual([]);
    // drift: another tool's rule got in above our IPv6 forward drop; the 60 s round repairs it
    const fwd = nf.tables.ip6tables.get('FORWARD')!;
    fwd.splice(fwd.indexOf('-A FORWARD -i hlg+ -j DROP'), 1);
    fwd.push('-A FORWARD -j ufw6-before-forward', '-A FORWARD -i hlg+ -j DROP'); // the older copy: removed by the repair, never the kept one
    expect(await fw.check()).toEqual(['ip6tables -I FORWARD 1 -i hlg+ -j DROP (not the first rule of FORWARD)']);
    const moved = dockerJumpsAfterOurDrop(nf);
    expect(await fw.install()).toEqual([]);
    expect(moved()).toBe(1);
    // the kept drop is right below Docker's jump (which leads first into our drop in DOCKER-USER); the old copy is gone
    expect(nf.tables.ip6tables.get('FORWARD')).toEqual(['-A FORWARD -j DOCKER-USER', '-A FORWARD -i hlg+ -j DROP', '-A FORWARD -j ufw6-before-forward']);
    expect(await fw.check()).toEqual([]);
    // the same race on a first install (an empty ip6tables FORWARD but for Docker's jump)
    const fresh = fakeNetfilter({ ip6DockerUser: true });
    dockerJumpsAfterOurDrop(fresh);
    const fw2 = createFirewall({ runner: fresh.runner, extraBlocked: [], hostAddresses: () => HOST });
    expect(await fw2.install()).toEqual([]);
    expect(fresh.tables.ip6tables.get('FORWARD')).toEqual(['-A FORWARD -j DOCKER-USER', '-A FORWARD -i hlg+ -j DROP']);
    // a rule that is no partner standing above it after the insert is still a failed repair
    const other = fakeNetfilter();
    const run = other.runner.run.bind(other.runner);
    other.runner.run = async (f, a, o) => {
      const r = await run(f, a, o);
      if (f === 'iptables' && a.slice(2).join(' ') === '-I INPUT 1 -i hlg+ -j HLG-IN') other.tables.iptables.get('INPUT')!.unshift('-A INPUT -j f2b-sshd');
      return r;
    };
    const fw3 = createFirewall({ runner: other.runner, extraBlocked: [], hostAddresses: () => HOST });
    expect(await fw3.install()).toContain('iptables -I INPUT 1 -i hlg+ -j HLG-IN (not the first rule of INPUT after its insert)');
  });

  it("check() requires Docker's FORWARD → DOCKER-USER jump: without it HLG-FWD is never reached (a flushed or restored FORWARD)", async () => {
    const nf = fakeNetfilter();
    const fw = createFirewall({ runner: nf.runner, extraBlocked: [], hostAddresses: () => HOST });
    expect(await fw.install()).toEqual([]);
    nf.tables.iptables.set('FORWARD', ['-A FORWARD -j ACCEPT']); // netfilter-persistent restored an old rules.v4
    expect(await fw.check()).toEqual(['iptables -I FORWARD 1 -j DOCKER-USER']);
    expect(await fw.install()).toEqual([]);
    expect(nf.tables.iptables.get('FORWARD')).toEqual(['-A FORWARD -j DOCKER-USER', '-A FORWARD -j ACCEPT']);
    // pushed down below another rule: put back first
    nf.tables.iptables.get('FORWARD')!.unshift('-A FORWARD -j ufw-before-forward');
    expect(await fw.check()).toEqual(['iptables -I FORWARD 1 -j DOCKER-USER (not the first rule of FORWARD)']);
    expect(await fw.install()).toEqual([]);
    expect(nf.tables.iptables.get('FORWARD')![0]).toBe('-A FORWARD -j DOCKER-USER');
  });

  it('`ip6tables -F FORWARD` with an ip6tables DOCKER-USER: the jump and the drop are both reported, then put back', async () => {
    const nf = fakeNetfilter({ ip6DockerUser: true });
    const fw = createFirewall({ runner: nf.runner, extraBlocked: [], hostAddresses: () => HOST });
    expect(await fw.install()).toEqual([]);
    nf.tables.ip6tables.set('FORWARD', []);
    // our rule is still first in DOCKER-USER, but nothing reaches that chain any more
    expect(nf.tables.ip6tables.get('DOCKER-USER')![0]).toBe('-A DOCKER-USER -i hlg+ -j DROP');
    expect(await fw.check()).toEqual(['ip6tables -I FORWARD 1 -j DOCKER-USER', 'ip6tables -I FORWARD 1 -i hlg+ -j DROP']);
    expect(await fw.install()).toEqual([]);
    expect([...nf.tables.ip6tables.get('FORWARD')!].sort()).toEqual(['-A FORWARD -i hlg+ -j DROP', '-A FORWARD -j DOCKER-USER']);
  });

  it('the host-address listing throws (getifaddrs: ENOMEM): install keeps the previous snapshot; without one it throws', async () => {
    const nf = fakeNetfilter();
    let fail = false;
    const logs: string[] = [];
    const fw = createFirewall({
      runner: nf.runner,
      extraBlocked: [],
      hostAddresses: () => {
        if (fail) throw new Error('getifaddrs: ENOMEM');
        return HOST;
      },
      log: (l) => logs.push(l),
    });
    expect(await fw.install()).toEqual([]);
    fail = true;
    nf.tables.iptables.get('HLG-FWD')!.splice(2, 1); // the blocked ranges
    expect(await fw.install()).toEqual([]);
    expect(nf.tables.iptables.get('HLG-FWD')).toContain('-A HLG-FWD -d 203.0.113.7/32 -j DROP');
    expect(logs.join('\n')).toMatch(/could not list the host's addresses .*ENOMEM.*previous snapshot/);
    expect(await fw.check()).toEqual([]);
    // a fresh wsd has no snapshot to keep: install() throws (wsd then stops every workspace and refuses starts)
    const fresh = createFirewall({ runner: fakeNetfilter().runner, extraBlocked: [], hostAddresses: () => { throw new Error('getifaddrs: ENOMEM'); } });
    await expect(fresh.install()).rejects.toThrow(/ENOMEM/);
  });

  it('is idempotent: a second install only reads', async () => {
    const nf = fakeNetfilter();
    const fw = createFirewall({ runner: nf.runner, extraBlocked: [], hostAddresses: () => HOST });
    await fw.install();
    nf.runner.calls.length = 0;
    expect(await fw.install()).toEqual([]);
    expect(nf.runner.calls.every((c) => c.args[2] === '-S' || c.args[2] === '-C')).toBe(true);
  });

  it('a deleted rule is reported and the chain is rebuilt in order behind a DROP-all guard', async () => {
    const nf = fakeNetfilter();
    const fw = createFirewall({ runner: nf.runner, extraBlocked: [], hostAddresses: () => HOST });
    await fw.install();
    const before = [...nf.tables.iptables.get('HLG-FWD')!];
    nf.tables.iptables.get('HLG-FWD')!.splice(1, 1); // -o hlg+ -j DROP (workspace to workspace)
    expect(await fw.check()).toEqual(['iptables -A HLG-FWD -o hlg+ -j DROP']);
    nf.runner.calls.length = 0;
    // observe the chain after every command: its first rule is the guard from the first change to the last
    const states = watch(nf);
    expect(await fw.install()).toEqual([]);
    expect(nf.tables.iptables.get('HLG-FWD')).toEqual(before);
    expect(states.length).toBeGreaterThan(3);
    for (const s of states.slice(0, -1)) expect(s[0]).toBe(GUARD);
    // the guard was verified with -S before the first delete
    const lines = nf.runner.lines();
    const firstDelete = lines.findIndex((l) => / -D HLG-FWD /.test(l));
    const guardAt = lines.findIndex((l) => l.endsWith('-I HLG-FWD 1 -j DROP'));
    expect(lines.slice(guardAt + 1, firstDelete).some((l) => l.endsWith('-S HLG-FWD'))).toBe(true);
  });

  it('an extra rule in a chain (count mismatch) also rebuilds it', async () => {
    const nf = fakeNetfilter();
    const fw = createFirewall({ runner: nf.runner, extraBlocked: [], hostAddresses: () => HOST });
    await fw.install();
    nf.tables.iptables.get('HLG-FWD')!.unshift('-A HLG-FWD -j ACCEPT');
    expect(await fw.check()).toEqual(['iptables HLG-FWD: 15 rules, expected 14 (rebuild the chain)']);
    expect(await fw.install()).toEqual([]);
    expect(nf.tables.iptables.get('HLG-FWD')![0]).toBe('-A HLG-FWD -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN');
  });

  it('a guard that cannot be inserted (the xtables lock) aborts the rebuild before anything is deleted', async () => {
    const nf = fakeNetfilter({ fail: (tool, argv) => (tool === 'iptables' && argv.slice(2).join(' ') === '-I HLG-FWD 1 -j DROP' ? { code: 4, stdout: '', stderr: 'Another app is currently holding the xtables lock' } : undefined) });
    const fw = createFirewall({ runner: nf.runner, extraBlocked: [], hostAddresses: () => HOST });
    // nothing installed yet, then one rule goes missing
    const ok = fakeNetfilter();
    await createFirewall({ runner: ok.runner, extraBlocked: [], hostAddresses: () => HOST }).install();
    for (const tool of ['iptables', 'ip6tables'] as const) for (const [k, v] of ok.tables[tool]) nf.tables[tool].set(k, [...v]);
    nf.tables.iptables.get('HLG-FWD')!.splice(2, 1); // the blocked ranges
    const before = [...nf.tables.iptables.get('HLG-FWD')!];
    nf.runner.calls.length = 0;
    const missing = await fw.install();
    expect(missing).toContain('iptables HLG-FWD: the guard could not be inserted (Another app is currently holding the xtables lock); the chain was left as it was');
    expect(nf.runner.lines().filter((l) => / -[DA] HLG-FWD/.test(l))).toEqual([]);
    expect(nf.tables.iptables.get('HLG-FWD')).toEqual(before);
  });

  it('a guard that is not rule 1 after the insert aborts the rebuild (nothing deleted)', async () => {
    let swallow = false;
    const nf = fakeNetfilter({
      fail: (tool, argv) => (swallow && tool === 'iptables' && argv.slice(2).join(' ') === '-I HLG-FWD 1 -j DROP' ? { code: 0, stdout: '', stderr: '' } : undefined),
    });
    const fw = createFirewall({ runner: nf.runner, extraBlocked: [], hostAddresses: () => HOST });
    await fw.install();
    nf.tables.iptables.get('HLG-FWD')!.splice(1, 1);
    const before = [...nf.tables.iptables.get('HLG-FWD')!];
    swallow = true; // the insert "succeeds" but the guard is not there
    nf.runner.calls.length = 0;
    const missing = await fw.install();
    expect(missing.join('\n')).toMatch(/guard is not rule 1/);
    expect(nf.runner.lines().filter((l) => / -D HLG-FWD/.test(l))).toEqual([]);
    expect(nf.tables.iptables.get('HLG-FWD')).toEqual(before);
  });

  it('a rule that cannot be appended keeps the guard in place and is reported', async () => {
    let failAppend = false;
    const nf = fakeNetfilter({
      fail: (tool, argv) => (failAppend && tool === 'iptables' && argv[2] === '-A' && argv[3] === 'HLG-FWD' && argv.includes('hashlimit') ? { code: 2, stdout: '', stderr: "Couldn't load match `hashlimit'" } : undefined),
    });
    const fw = createFirewall({ runner: nf.runner, extraBlocked: [], hostAddresses: () => HOST });
    await fw.install();
    nf.tables.iptables.get('HLG-FWD')!.splice(1, 1);
    failAppend = true;
    const states = watch(nf);
    const missing = await fw.install();
    expect(missing.join('\n')).toMatch(/hashlimit .*Couldn't load match `hashlimit'; the guard stays in place/);
    expect(nf.tables.iptables.get('HLG-FWD')![0]).toBe(GUARD);
    for (const s of states) expect(s[0]).toBe(GUARD);
  });

  it('a jump that is no longer first is put back first and the older copy removed', async () => {
    const nf = fakeNetfilter();
    const fw = createFirewall({ runner: nf.runner, extraBlocked: [], hostAddresses: () => HOST });
    await fw.install();
    nf.tables.iptables.get('INPUT')!.unshift('-A INPUT -j f2b-sshd');
    expect(await fw.check()).toEqual(['iptables -I INPUT 1 -i hlg+ -j HLG-IN (not the first rule of INPUT)']);
    expect(await fw.install()).toEqual([]);
    expect(nf.tables.iptables.get('INPUT')).toEqual(['-A INPUT -i hlg+ -j HLG-IN', '-A INPUT -j f2b-sshd', '-A INPUT -i lo -j ACCEPT']);
  });

  /** An installed firewall whose FORWARD jump then drifted to rule 2. */
  const drifted = async (opts: Parameters<typeof fakeNetfilter>[0] = {}) => {
    const nf = fakeNetfilter(opts);
    const logs: string[] = [];
    const fw = createFirewall({ runner: nf.runner, extraBlocked: [], hostAddresses: () => HOST, log: (l) => logs.push(l) });
    expect(await fw.install()).toEqual([]);
    nf.tables.iptables.get('FORWARD')!.unshift('-A FORWARD -j OTHER');
    return { nf, fw, logs };
  };
  const NOT_FIRST = 'iptables -I FORWARD 1 -j DOCKER-USER (not the first rule of FORWARD after its insert)';

  it("a rule between a jump's insert and its listing, gone again at the final check: no failure (logged)", async () => {
    const { nf, fw, logs } = await drifted();
    const race = racingDocker(nf, { times: 1, settles: true });
    expect(await fw.install()).toEqual([]);
    expect(race.hits).toBe(1);
    expect(await fw.check()).toEqual([]);
    expect(logs.filter((l) => l.includes(NOT_FIRST))).toHaveLength(1);
  });

  it("a rule that stays above the jump is a failure, also at the final check; the next install repairs it", async () => {
    const { nf, fw } = await drifted();
    racingDocker(nf, { times: 1, settles: false });
    expect((await fw.install())[0]).toBe(NOT_FIRST);
    expect(nf.tables.iptables.get('FORWARD')![0]).toBe(RACING_RULE);
    expect(await fw.install()).toEqual([]);
  });

  it('only the jump the final check finds in place is dropped: another failed jump and a failed chain stay reported', async () => {
    let denied = false;
    const { nf, fw } = await drifted({ fail: (_t, argv) => (denied && (argv[2] === '-A' || argv.slice(2, 4).join(' ') === '-I INPUT') ? { code: 4, stdout: '', stderr: 'xtables lock' } : undefined) });
    racingDocker(nf, { times: 1, settles: true });
    nf.tables.iptables.get('INPUT')!.shift();
    nf.tables.iptables.get('HLG-FWD')!.splice(1, 1);
    denied = true;
    const still = await fw.install();
    expect(still.some((m) => m.includes('FORWARD 1 -j DOCKER-USER'))).toBe(false);
    expect(still).toContain('iptables -I INPUT 1 -i hlg+ -j HLG-IN: xtables lock');
    expect(still.some((m) => m.startsWith('iptables -A HLG-FWD') && m.includes('the guard stays in place'))).toBe(true);
  });

  it('a failed jump the final check no longer looks at (the ip6tables DOCKER-USER chain went meanwhile) stays a failure', async () => {
    const nf = fakeNetfilter({
      ip6DockerUser: true,
      fail: (t, argv) => {
        if (t !== 'ip6tables' || argv.slice(2, 4).join(' ') !== '-I DOCKER-USER') return undefined;
        nf.tables.ip6tables.delete('DOCKER-USER');
        nf.tables.ip6tables.set('FORWARD', []);
        return { code: 1, stdout: '', stderr: 'No chain' };
      },
    });
    const fw = createFirewall({ runner: nf.runner, extraBlocked: [], hostAddresses: () => HOST });
    expect(await fw.install()).toContain('ip6tables -I DOCKER-USER 1 -i hlg+ -j DROP: No chain');
  });

  it('a jump that cannot be inserted is reported', async () => {
    const nf = fakeNetfilter({ fail: (tool, argv) => (tool === 'iptables' && argv[2] === '-I' && argv[3] === 'INPUT' ? { code: 4, stdout: '', stderr: 'xtables lock' } : undefined) });
    const fw = createFirewall({ runner: nf.runner, extraBlocked: [], hostAddresses: () => HOST });
    const missing = await fw.install();
    expect(missing).toContain('iptables -I INPUT 1 -i hlg+ -j HLG-IN: xtables lock');
  });

  it('the host addresses are a snapshot of the install: a bridge address that comes up later is no missing rule', async () => {
    const nf = fakeNetfilter();
    let addrs = HOST;
    const fw = createFirewall({ runner: nf.runner, extraBlocked: [], hostAddresses: () => addrs });
    await fw.install();
    // a workspace started: its bridge's gateway address appears (and a new public address, too)
    addrs = [...HOST, '10.213.0.113', '198.51.100.1'];
    expect(await fw.check()).toEqual([]);
    // the next install takes the new snapshot: the public one gets its rule (rebuilt behind the guard), the bridge's not
    const states = watch(nf);
    expect(await fw.install()).toEqual([]);
    expect(nf.tables.iptables.get('HLG-FWD')).toContain('-A HLG-FWD -d 198.51.100.1/32 -j DROP');
    expect(nf.tables.iptables.get('HLG-FWD')!.some((r) => r.includes('10.213.0.113'))).toBe(false);
    for (const s of states.slice(0, -1)) expect(s[0]).toBe(GUARD);
  });

  it('without DOCKER-USER (Docker not running) or without root everything stays missing', async () => {
    const noDocker = fakeNetfilter({ noDockerUser: true });
    const fw = createFirewall({ runner: noDocker.runner, extraBlocked: [], hostAddresses: () => HOST });
    expect((await fw.install()).filter((m) => m.startsWith('iptables -I DOCKER-USER 1 -i hlg+ -j HLG-FWD'))).toHaveLength(1);
    const denied = fakeNetfilter({ denied: true });
    const fw2 = createFirewall({ runner: denied.runner, extraBlocked: [], hostAddresses: () => HOST });
    expect((await fw2.install()).length).toBeGreaterThanOrEqual(6);
  });
});

describe('firewall.extra_blocked_hosts: the HLG-HOSTS chain (spec §13.4)', () => {
  const RANGES = '0.0.0.0/8,10.0.0.0/8,100.64.0.0/10,127.0.0.0/8,169.254.0.0/16,172.16.0.0/12,192.168.0.0/16,224.0.0.0/3';

  it('a chain of its own, one drop per address, jumped to FIRST in HLG-FWD — above the ESTABLISHED return, so a connection opened before its address was blocked is cut too; created before HLG-FWD needs it', () => {
    const cmds = planCommands(firewallPlan({ hostAddresses: HOST, extraBlocked: ['2.86.135.216'], blockedHostAddresses: ['194.154.32.138', '2.86.135.216'] }));
    expect(cmds.filter((l) => /HLG-HOSTS|HLG-FWD -d|HLG-FWD -p|HLG-FWD -m conntrack --ctstate ESTABLISHED/.test(l))).toEqual([
      'iptables -N HLG-HOSTS',
      'iptables -A HLG-HOSTS -d 2.86.135.216/32 -j DROP',
      'iptables -A HLG-HOSTS -d 194.154.32.138/32 -j DROP',
      'iptables -A HLG-HOSTS -j RETURN',
      'iptables -A HLG-FWD -j HLG-HOSTS',
      'iptables -A HLG-FWD -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN',
      `iptables -A HLG-FWD -d ${RANGES} -j DROP`,
      'iptables -A HLG-FWD -d 2.86.135.216/32,203.0.113.7/32 -j DROP',
      'iptables -A HLG-FWD -p tcp -m multiport --dports 25,465,587 -j DROP',
    ]);
    expect(cmds.indexOf('iptables -N HLG-HOSTS')).toBeLessThan(cmds.indexOf('iptables -N HLG-FWD'));
    // names configured but none resolved (yet): the chain and its jump are there, the chain only returns
    expect(planCommands(firewallPlan({ hostAddresses: [], extraBlocked: [], blockedHostAddresses: [] })).filter((l) => /HLG-HOSTS/.test(l))).toEqual([
      'iptables -N HLG-HOSTS',
      'iptables -A HLG-HOSTS -j RETURN',
      'iptables -A HLG-FWD -j HLG-HOSTS',
    ]);
    // no names: exactly the rules of before (no chain, no jump)
    expect(planCommands(firewallPlan({ hostAddresses: HOST, extraBlocked: [] })).some((l) => /HLG-HOSTS/.test(l))).toBe(false);
  });

  it('a resolved address only ever adds a /32 drop: anything else is left out, never a throw that would take the other rules down', () => {
    const plan = firewallPlan({ hostAddresses: [], extraBlocked: [], blockedHostAddresses: ['194.154.32.138', '194.154.32.138/32', '1.2.3.0/24', '-j ACCEPT', '::1', '', '256.0.0.1'] });
    expect(plan.chains.find((c) => c.name === 'HLG-HOSTS')!.rules).toEqual([['-d', '194.154.32.138/32', '-j', 'DROP'], ['-j', 'RETURN']]);
    expect(() => createFirewall({ runner: recordingRunner(), extraBlocked: [], hostAddresses: () => [], blockedHosts: { addresses: () => ['-j ACCEPT'] } }).plan()).not.toThrow();
  });

  it('hostsChainProblems: the listing against the addresses — missing, stale, twice, a rule that is not wsd\'s, the RETURN not last', () => {
    const L = (...r: string[]) => r.map((x) => `-A HLG-HOSTS ${x}`);
    expect(hostsChainProblems(L('-d 2.86.135.216/32 -j DROP', '-d 194.154.32.138/32 -j DROP', '-j RETURN'), ['194.154.32.138', '2.86.135.216'])).toEqual([]);
    expect(hostsChainProblems(L('-j RETURN'), [])).toEqual([]);
    expect(hostsChainProblems(L('-d 2.86.135.216/32 -j DROP', '-j RETURN'), ['194.154.32.138', '2.86.135.216'])).toEqual(['iptables -A HLG-HOSTS -d 194.154.32.138/32 -j DROP']);
    expect(hostsChainProblems(L('-d 9.9.9.9/32 -j DROP', '-d 9.9.9.9/32 -j DROP', '-j RETURN'), ['9.9.9.9'])).toEqual(['iptables HLG-HOSTS: drops 9.9.9.9/32 twice']);
    expect(hostsChainProblems(L('-d 9.9.9.9/32 -j DROP', '-j RETURN'), [])).toEqual(['iptables HLG-HOSTS: drops 9.9.9.9/32, not a current address']);
    // a RETURN above a drop makes it unreachable; an ACCEPT would let everything through HLG-FWD
    expect(hostsChainProblems(L('-j RETURN', '-d 9.9.9.9/32 -j DROP'), ['9.9.9.9'])).toEqual(['iptables HLG-HOSTS: -j RETURN must be its last rule, once']);
    expect(hostsChainProblems(L('-d 9.9.9.9/32 -j DROP'), ['9.9.9.9'])).toEqual(['iptables HLG-HOSTS: -j RETURN must be its last rule, once']);
    expect(hostsChainProblems(L('-j ACCEPT', '-d 9.9.9.9/32 -j DROP', '-j RETURN'), ['9.9.9.9'])).toEqual(["iptables HLG-HOSTS: a rule that is not wsd's: -A HLG-HOSTS -j ACCEPT"]);
    expect(hostsChainProblems(L('-d 9.9.9.0/24 -j DROP', '-j RETURN'), [])).toEqual(["iptables HLG-HOSTS: a rule that is not wsd's: -A HLG-HOSTS -d 9.9.9.0/24 -j DROP"]);
  });

  it('a moved address is synced in HLG-HOSTS alone and without a guard: the new drop first, then the stale one goes — no moment without a current drop, no moment that drops everything; HLG-FWD never touched', async () => {
    const nf = fakeNetfilter();
    let current = ['194.154.32.138', '2.86.135.216'];
    const fw = createFirewall({ runner: nf.runner, extraBlocked: ['2.86.135.216'], hostAddresses: () => HOST, blockedHosts: { addresses: () => current } });
    expect(await fw.install()).toEqual([]);
    expect(await fw.check()).toEqual([]);
    expect(nf.tables.iptables.get('HLG-HOSTS')).toEqual(['-A HLG-HOSTS -d 2.86.135.216/32 -j DROP', '-A HLG-HOSTS -d 194.154.32.138/32 -j DROP', '-A HLG-HOSTS -j RETURN']);
    const fwd = nf.tables.iptables.get('HLG-FWD')!;
    expect(fwd[0]).toBe('-A HLG-FWD -j HLG-HOSTS');
    expect(fwd[1]).toBe('-A HLG-FWD -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN');
    const fwdBefore = [...fwd];
    // the dynamic address moves: the check names both rules, the install syncs that chain alone
    current = ['194.154.32.200', '2.86.135.216'];
    expect(await fw.check()).toEqual(['iptables -A HLG-HOSTS -d 194.154.32.200/32 -j DROP', 'iptables HLG-HOSTS: drops 194.154.32.138/32, not a current address']);
    const touched: string[] = [];
    const states: string[][] = [];
    const run = nf.runner.run.bind(nf.runner);
    nf.runner.run = async (f, a, o) => {
      const r = await run(f, a, o);
      if (['-I', '-D', '-A', '-F', '-X', '-R'].includes(a[2])) {
        touched.push(a[3]);
        states.push([...(nf.tables.iptables.get('HLG-HOSTS') ?? [])]);
      }
      return r;
    };
    expect(await fw.install()).toEqual([]);
    expect([...new Set(touched)]).toEqual(['HLG-HOSTS']);
    for (const st of states) {
      // 2.86.135.216 stays dropped at every step; no DROP-all guard ever (it would stall every established connection)
      expect(st).toContain('-A HLG-HOSTS -d 2.86.135.216/32 -j DROP');
      expect(st).not.toContain('-A HLG-HOSTS -j DROP');
    }
    // the new address is dropped before the old one goes
    expect(states.findIndex((st) => st.includes('-A HLG-HOSTS -d 194.154.32.200/32 -j DROP'))).toBeLessThan(states.findIndex((st) => !st.includes('-A HLG-HOSTS -d 194.154.32.138/32 -j DROP')));
    expect(nf.tables.iptables.get('HLG-FWD')).toEqual(fwdBefore);
    expect(nf.tables.iptables.get('HLG-HOSTS')!.slice().sort()).toEqual(['-A HLG-HOSTS -d 194.154.32.200/32 -j DROP', '-A HLG-HOSTS -d 2.86.135.216/32 -j DROP', '-A HLG-HOSTS -j RETURN'].sort());
    expect(nf.tables.iptables.get('HLG-HOSTS')!.at(-1)).toBe('-A HLG-HOSTS -j RETURN');
    expect(await fw.check()).toEqual([]);
    // a name that no longer resolves to anything leaves the RETURN alone
    current = [];
    expect(await fw.install()).toEqual([]);
    expect(nf.tables.iptables.get('HLG-HOSTS')).toEqual(['-A HLG-HOSTS -j RETURN']);
    expect(nf.tables.iptables.get('HLG-FWD')).toEqual(fwdBefore);
  });

  it('a rule in HLG-HOSTS that is not wsd\'s, a RETURN above a drop, a drop twice: found by check, removed by install (no guard)', async () => {
    const nf = fakeNetfilter();
    const fw = createFirewall({ runner: nf.runner, extraBlocked: [], hostAddresses: () => HOST, blockedHosts: { addresses: () => ['194.154.32.138'] } });
    expect(await fw.install()).toEqual([]);
    const hosts = nf.tables.iptables.get('HLG-HOSTS')!;
    hosts.unshift('-A HLG-HOSTS -j RETURN', '-A HLG-HOSTS -j ACCEPT');
    hosts.push('-A HLG-HOSTS -d 194.154.32.138/32 -j DROP');
    expect(await fw.check()).toEqual([
      'iptables HLG-HOSTS: drops 194.154.32.138/32 twice',
      "iptables HLG-HOSTS: a rule that is not wsd's: -A HLG-HOSTS -j ACCEPT",
      'iptables HLG-HOSTS: -j RETURN must be its last rule, once',
    ]);
    expect(await fw.install()).toEqual([]);
    expect(nf.tables.iptables.get('HLG-HOSTS')).toEqual(['-A HLG-HOSTS -d 194.154.32.138/32 -j DROP', '-A HLG-HOSTS -j RETURN']);
    expect(nf.runner.calls.some((c) => c.args.join(' ') === '-w 5 -I HLG-HOSTS 1 -j DROP')).toBe(false);
  });

  it('the jump to HLG-HOSTS moved below the ESTABLISHED return, or gone: drift in HLG-FWD, repaired; an insert into HLG-HOSTS that fails is reported and removes nothing (fail closed)', async () => {
    const nf = fakeNetfilter();
    let current = ['194.154.32.138'];
    const fw = createFirewall({ runner: nf.runner, extraBlocked: [], hostAddresses: () => HOST, blockedHosts: { addresses: () => current } });
    expect(await fw.install()).toEqual([]);
    const fwd = nf.tables.iptables.get('HLG-FWD')!;
    fwd.splice(0, 2, fwd[1], fwd[0]);
    expect(await fw.check()).toEqual(['iptables HLG-FWD: -j HLG-HOSTS is not its first rule (rebuild the chain)']);
    expect(await fw.install()).toEqual([]);
    expect(nf.tables.iptables.get('HLG-FWD')![0]).toBe('-A HLG-FWD -j HLG-HOSTS');
    nf.tables.iptables.get('HLG-FWD')!.shift();
    expect(await fw.check()).toEqual(['iptables -A HLG-FWD -j HLG-HOSTS']);
    expect(await fw.install()).toEqual([]);
    expect(await fw.check()).toEqual([]);
    // the insert of the new address fails: reported; the old drop stays (nothing is removed before the new one is in)
    const failing = fakeNetfilter({ fail: (tool, argv) => (argv[2] === '-I' && argv[3] === 'HLG-HOSTS' && argv.includes('194.154.32.200/32') ? { code: 1, stdout: '', stderr: 'iptables: Resource temporarily unavailable.' } : undefined) });
    const fw2 = createFirewall({ runner: failing.runner, extraBlocked: [], hostAddresses: () => HOST, blockedHosts: { addresses: () => current } });
    expect(await fw2.install()).toEqual([]);
    current = ['194.154.32.200'];
    const still = await fw2.install();
    expect(still.join('\n')).toMatch(/iptables -I HLG-HOSTS 1 -d 194\.154\.32\.200\/32 -j DROP: iptables: Resource temporarily unavailable\.; nothing was removed/);
    expect(failing.tables.iptables.get('HLG-HOSTS')).toEqual(['-A HLG-HOSTS -d 194.154.32.138/32 -j DROP', '-A HLG-HOSTS -j RETURN']);
  });
});

describe('the order of the chains (spec §13.4): the terminal rule last', () => {
  it("a rule after HLG-FWD's final RETURN, or HLG-IN's DROP not last, is drift (rebuilt in order) — presence and count alone would pass it", async () => {
    const nf = fakeNetfilter();
    const fw = createFirewall({ runner: nf.runner, extraBlocked: [], hostAddresses: () => HOST });
    expect(await fw.install()).toEqual([]);
    const fwd = nf.tables.iptables.get('HLG-FWD')!;
    // the SMTP drop moved below the final RETURN: never reached
    const smtp = fwd.findIndex((r) => r.includes('--dports 25,465,587'));
    fwd.push(...fwd.splice(smtp, 1));
    expect(await fw.check()).toEqual(['iptables HLG-FWD: -j RETURN is not its last rule (rebuild the chain)']);
    expect(await fw.install()).toEqual([]);
    expect(nf.tables.iptables.get('HLG-FWD')!.at(-1)).toBe('-A HLG-FWD -j RETURN');
    const hin = nf.tables.iptables.get('HLG-IN')!;
    hin.reverse();
    expect(await fw.check()).toEqual(['iptables HLG-IN: -j DROP is not its last rule (rebuild the chain)']);
    expect(await fw.install()).toEqual([]);
    expect(await fw.check()).toEqual([]);
  });
});
