import { recordingRunner } from './runner';
import { fakeNetfilter } from './testHost';
import { canonicalIpv4, createFirewall, firewallPlan, hostAddresses, planCommands } from './firewall';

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
      'iptables -A HLG-FWD -d 192.168.1.10/32,198.51.100.0/24,198.51.100.9/32,203.0.113.7/32 -j DROP',
      'iptables -A HLG-FWD -p tcp -m multiport --dports 25,465,587 -j DROP',
      'iptables -A HLG-FWD -m conntrack --ctstate NEW -m hashlimit --hashlimit-above 50/sec --hashlimit-burst 200 --hashlimit-mode srcip --hashlimit-name hlg-new -j DROP',
      'iptables -A HLG-FWD -j RETURN',
      'iptables -I INPUT 1 -i hlg+ -j HLG-IN',
      'iptables -I DOCKER-USER 1 -i hlg+ -j HLG-FWD',
      'ip6tables -I INPUT 1 -i hlg+ -j DROP',
      'ip6tables -I FORWARD 1 -i hlg+ -j DROP',
    ]);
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

  it('takes every IPv4 address of the host, sorted, without duplicates, never IPv6', () => {
    const ifaces = {
      lo: [
        { address: '127.0.0.1', family: 'IPv4', internal: true },
        { address: '::1', family: 'IPv6', internal: true },
      ],
      eth0: [
        { address: '203.0.113.7', family: 'IPv4', internal: false },
        { address: '2001:db8::1', family: 'IPv6', internal: false },
      ],
      docker0: [{ address: '172.17.0.1', family: 'IPv4', internal: false }],
      wlan0: [{ address: '203.0.113.7', family: 'IPv4', internal: false }],
      odd: undefined,
    } as unknown as ReturnType<typeof import('node:os').networkInterfaces>;
    expect(hostAddresses(ifaces)).toEqual(['127.0.0.1/32', '172.17.0.1/32', '203.0.113.7/32']);
    expect(hostAddresses().length).toBeGreaterThan(0);
  });
});

describe('firewall manager', () => {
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
    expect(nf.tables.iptables.get('HLG-FWD')).toHaveLength(1 + 1 + 8 + 2 + 1 + 1 + 1);
    expect(nf.tables.iptables.get('HLG-FWD')!.at(-1)).toBe('-A HLG-FWD -j RETURN');
    expect(nf.tables.ip6tables.get('FORWARD')).toEqual(['-A FORWARD -i hlg+ -j DROP']);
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
    const states: string[][] = [];
    const run = nf.runner.run.bind(nf.runner);
    nf.runner.run = async (f, a, o) => {
      const r = await run(f, a, o);
      if (a[3] === 'HLG-FWD' && ['-I', '-D', '-A'].includes(a[2])) states.push([...nf.tables.iptables.get('HLG-FWD')!]);
      return r;
    };
    expect(await fw.install()).toEqual([]);
    expect(nf.tables.iptables.get('HLG-FWD')).toEqual(before);
    expect(states.length).toBeGreaterThan(3);
    for (const s of states.slice(0, -1)) expect(s[0]).toBe('-A HLG-FWD -j DROP');
  });

  it('an extra rule in a chain (count mismatch) also rebuilds it', async () => {
    const nf = fakeNetfilter();
    const fw = createFirewall({ runner: nf.runner, extraBlocked: [], hostAddresses: () => HOST });
    await fw.install();
    nf.tables.iptables.get('HLG-FWD')!.unshift('-A HLG-FWD -j ACCEPT');
    expect(await fw.check()).toEqual(['iptables HLG-FWD: 16 rules, expected 15 (rebuild the chain)']);
    expect(await fw.install()).toEqual([]);
    expect(nf.tables.iptables.get('HLG-FWD')![0]).toBe('-A HLG-FWD -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN');
  });

  it('a jump that is no longer first is put back first and the older copy removed', async () => {
    const nf = fakeNetfilter();
    const fw = createFirewall({ runner: nf.runner, extraBlocked: [], hostAddresses: () => HOST });
    await fw.install();
    nf.tables.iptables.get('INPUT')!.unshift('-A INPUT -j ACCEPT');
    expect(await fw.check()).toEqual(['iptables -I INPUT 1 -i hlg+ -j HLG-IN (not the first rule of INPUT)']);
    expect(await fw.install()).toEqual([]);
    expect(nf.tables.iptables.get('INPUT')).toEqual(['-A INPUT -i hlg+ -j HLG-IN', '-A INPUT -j ACCEPT', '-A INPUT -i lo -j ACCEPT']);
  });

  it('new host addresses are picked up at the next check', async () => {
    const nf = fakeNetfilter();
    let addrs = HOST;
    const fw = createFirewall({ runner: nf.runner, extraBlocked: [], hostAddresses: () => addrs });
    await fw.install();
    addrs = [...HOST, '198.51.100.1'];
    expect(await fw.check()).toEqual(['iptables -A HLG-FWD -d 192.168.1.10/32,198.51.100.1/32,203.0.113.7/32 -j DROP']);
    expect(await fw.install()).toEqual([]);
  });

  it('without DOCKER-USER (Docker not running) or without root everything stays missing', async () => {
    const noDocker = fakeNetfilter({ noDockerUser: true });
    const fw = createFirewall({ runner: noDocker.runner, extraBlocked: [], hostAddresses: () => HOST });
    expect(await fw.install()).toEqual(['iptables -I DOCKER-USER 1 -i hlg+ -j HLG-FWD']);
    const denied = fakeNetfilter({ denied: true });
    const fw2 = createFirewall({ runner: denied.runner, extraBlocked: [], hostAddresses: () => HOST });
    expect((await fw2.install()).length).toBe(6);
  });
});
