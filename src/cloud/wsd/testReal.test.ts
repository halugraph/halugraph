/**
 * `guardedNetRunner` (testReal.ts): the runner the root real suite `net.real.test.ts` sends every command through, so
 * that nothing of that run can change the host's own network even if the netns proof regressed (spec §13.4 Network
 * speed, §13.11). Each case runs it over a recording inner runner: a refused line never reaches it. Pure (injected
 * namespace identities) except the Linux-only case, which reads this machine's real `/proc/self/ns/net`. Also
 * `testSeq`: one run's test workspace numbers stay distinct, within MAX_SEQ, and bridges the guard accepts.
 */
import { recordingRunner } from './runner';
import { createShaper, realNetnsIdentity, type NetnsId, type NetnsIdentity, type ShapingTarget, type UplinkNetns } from './shaping';
import { FAKE_NIC_QDISC, fakeTc } from './testHost';
import { guardedNetRunner, TEST_SEQ_SPAN, testSeq, testSeqBase } from './testReal';
import { MAX_SEQ } from './volumes';

/** A Docker-shaped SandboxKey: the namespace the guard allows. */
const K = '/var/run/docker/netns/0123456789ab';
const OTHER_KEY = '/var/run/docker/netns/fedcba987654';
const BRIDGE = 'hlg900002';
const NSFS = 4n;
/** This process's network namespace, init's (another one: wsd may run in a namespace of its own), the container's. */
const SELF_INO = 0xeffffff9n;
const INIT_INO = 0xf0000099n;
const BOX_INO = 0xe0000001n;

/** Injected identities: self, init and both keys on nsfs with their own inodes; `over` replaces answers. */
function ids(over: Record<string, NetnsId> = {}): NetnsIdentity {
  const all: Record<string, NetnsId> = {
    '/proc/self/ns/net': { dev: NSFS, ino: SELF_INO },
    '/proc/1/ns/net': { dev: NSFS, ino: INIT_INO },
    [K]: { dev: NSFS, ino: BOX_INO },
    [OTHER_KEY]: { dev: NSFS, ino: BOX_INO + 1n },
    ...over,
  };
  return async (f) => all[f] ?? { error: 'ENOENT' };
}

/** The guard over a recording runner (which answers `ran <file>`), allowing BRIDGE and `netns` (default K). */
function guarded(o: { netns?: string | null; identity?: NetnsIdentity } = {}) {
  const inner = recordingRunner((file) => ({ code: 0, stdout: `ran ${file}\n`, stderr: '' }));
  const g = guardedNetRunner(inner, { bridge: BRIDGE, netns: () => (o.netns === undefined ? K : o.netns), identity: o.identity ?? ids() });
  const run = (argv: string[]) => g.run(argv[0], argv.slice(1));
  /** It reached the inner runner (its answer passed through), and nothing was refused for it. */
  const passes = async (argv: string[]) => {
    const before = g.refused.length;
    const r = await run(argv);
    expect(r, argv.join(' ')).toEqual({ code: 0, stdout: `ran ${argv[0]}\n`, stderr: '' });
    expect(inner.lines().at(-1)).toBe(argv.join(' '));
    expect(g.refused.length, argv.join(' ')).toBe(before);
  };
  /** Exit 255, nothing run, the line recorded; `why` matches the stderr. */
  const refuses = async (argv: string[], why?: RegExp) => {
    const calls = inner.calls.length;
    const r = await run(argv);
    expect(r.code, argv.join(' ')).toBe(255);
    expect(r.stdout).toBe('');
    expect(r.stderr).toMatch(/^guardedNetRunner: refused /);
    if (why) expect(r.stderr, argv.join(' ')).toMatch(why);
    expect(inner.calls.length, `${argv.join(' ')} reached the inner runner`).toBe(calls);
    expect(g.refused.at(-1)).toBe(argv.join(' '));
  };
  return { inner, g, run, passes, refuses };
}

const inK = (...argv: string[]) => ['nsenter', `--net=${K}`, ...argv];

describe('guardedNetRunner (the root real suite never changes the host\'s own network; spec §13.11)', () => {
  it('nsenter --net=<the allowed key> runs tc and ip in it, changes included: they reach the inner runner and its answer comes back', async () => {
    const t = guarded();
    await t.passes(inK('tc', 'qdisc', 'add', 'dev', 'eth0', 'root', 'handle', '1:', 'htb', 'default', '20'));
    await t.passes(inK('tc', 'qdisc', 'del', 'dev', 'eth0', 'root'));
    await t.passes(inK('ip', 'link', 'add', 'hlgx0', 'type', 'veth', 'peer', 'name', 'hlgx1'));
    await t.passes(inK('ip', 'link', 'set', 'hlgx0', 'up'));
    await t.passes(inK('ip', 'link', 'del', 'hlgx0'));
    await t.passes(inK('ip', '-j', 'addr', 'show'));
    await t.passes(inK('tc', '-s', 'qdisc', 'show', 'dev', 'eth0'));
    expect(t.g.refused).toEqual([]);
    expect(t.inner.calls).toHaveLength(7);
  });

  it('nsenter only as --net=<the allowed key> then tc or ip: another key, `--net <key>` as two words, -t 1 -n, no key yet, another program, more options', async () => {
    const t = guarded();
    await t.refuses(['nsenter', `--net=${OTHER_KEY}`, 'tc', 'qdisc', 'del', 'dev', 'eth0', 'root'], /nsenter only as --net=/);
    // util-linux's optional argument: `--net <key>` enters wsd's own namespace and runs `<key>`
    await t.refuses(['nsenter', '--net', K, 'tc', 'qdisc', 'del', 'dev', 'eth0', 'root'], /nsenter only as --net=/);
    await t.refuses(['nsenter', '-t', '1', '-n', 'tc', 'qdisc', 'del', 'dev', 'eth0', 'root']);
    await t.refuses(['nsenter', `-n${K}`, 'tc', 'qdisc', 'del', 'dev', 'eth0', 'root']);
    await t.refuses(['nsenter', `--net=${K}/`, 'ip', '-j', 'addr', 'show']);
    await t.refuses(inK('python3', '-c', 'print(1)'), /tc or ip/);
    await t.refuses(inK('sh', '-c', 'tc qdisc del dev eth0 root'), /tc or ip/);
    await t.refuses(inK('/usr/sbin/tc', 'qdisc', 'del', 'dev', 'eth0', 'root'), /tc or ip/);
    await t.refuses(inK('--mount=/proc/1/ns/mnt', 'tc', 'qdisc', 'del', 'dev', 'eth0', 'root'));
    await t.refuses(inK());
    await t.refuses(['nsenter', '--version']);
    await t.refuses(['nsenter']);
    // before the test has its container's key, no namespace is allowed
    const none = guarded({ netns: null });
    await none.refuses(inK('ip', '-j', 'addr', 'show'), /no namespace is allowed/);
    const empty = guarded({ netns: '' });
    await empty.refuses(['nsenter', '--net=', 'ip', '-j', 'addr', 'show'], /no namespace is allowed/);
    expect(t.inner.calls).toEqual([]);
  });

  it('the key must name neither this process\'s nor init\'s namespace (by inode), read at every call; an identity that cannot be read refuses', async () => {
    const line = inK('tc', 'qdisc', 'del', 'dev', 'eth0', 'root');
    await guarded({ identity: ids({ [K]: { dev: NSFS, ino: SELF_INO } }) }).refuses(line, /this process's own network namespace/);
    await guarded({ identity: ids({ [K]: { dev: NSFS, ino: INIT_INO } }) }).refuses(line, /init's network namespace/);
    // the same inode on another device still counts: refused rather than reasoned about
    await guarded({ identity: ids({ [K]: { dev: 99n, ino: SELF_INO } }) }).refuses(line, /this process's own network namespace/);
    await guarded({ identity: ids({ [K]: { error: 'ENOENT' } }) }).refuses(line, new RegExp(`${K}: ENOENT`));
    await guarded({ identity: ids({ '/proc/self/ns/net': { error: 'EACCES' } }) }).refuses(line, /\/proc\/self\/ns\/net: EACCES/);
    await guarded({ identity: ids({ '/proc/1/ns/net': { error: 'EACCES' } }) }).refuses(line, /\/proc\/1\/ns\/net: EACCES/);
    await guarded({
      identity: async () => {
        throw new Error('boom');
      },
    }).refuses(line, /boom/);
    // never cached: the key that named the container's namespace now names this process's
    const now: Record<string, NetnsId> = {};
    const base = ids();
    const t = guarded({ identity: async (f) => now[f] ?? base(f) });
    await t.passes(line);
    now[K] = { dev: NSFS, ino: SELF_INO };
    await t.refuses(line, /this process's own network namespace/);
  });

  it('inside the namespace nothing reaches another one: ip -n / -netns / -all, ip netns …, a netns or link-netns keyword, a batch file, other flags', async () => {
    const t = guarded();
    await t.refuses(inK('ip', '-n', 'host', 'link', 'del', 'eth0'), /-n/);
    await t.refuses(inK('ip', '-netns', 'host', 'link', 'del', 'eth0'));
    await t.refuses(inK('ip', '-all', 'netns', 'exec', 'tc', 'qdisc', 'del', 'dev', 'eth0', 'root'));
    await t.refuses(inK('ip', 'netns', 'exec', 'host', 'tc', 'qdisc', 'del', 'dev', 'eth0', 'root'), /another namespace/);
    await t.refuses(inK('ip', 'net', 'exec', 'host', 'tc', 'qdisc', 'del', 'dev', 'eth0', 'root'), /another namespace/);
    await t.refuses(inK('ip', 'link', 'set', 'hlgx1', 'netns', '1'), /another namespace/);
    await t.refuses(inK('ip', 'link', 'add', 'hlgx0', 'type', 'veth', 'peer', 'name', 'hlgx1', 'netns', '1'), /another namespace/);
    await t.refuses(inK('ip', 'link', 'add', 'hlgx0', 'link-netns', 'host', 'type', 'veth', 'peer', 'name', 'hlgx1'), /another namespace/);
    await t.refuses(inK('ip', 'link', 'set', 'hlgx0', 'link-netnsid', '0'), /another namespace/);
    await t.refuses(inK('ip', '-b', '/tmp/commands'), /-b/);
    await t.refuses(inK('ip', '-force', '-batch', '/tmp/commands'));
    await t.refuses(inK('tc', '-b', '/tmp/commands'));
    await t.refuses(inK('tc', '-n', 'host', 'qdisc', 'del', 'dev', 'eth0', 'root'));
    await t.refuses(inK('tc', '-V', 'qdisc', 'del', 'dev', 'eth0', 'root'));
    expect(t.inner.calls).toEqual([]);
  });

  it('on the host: tc changes only the allowed bridge (every dev it names, no shared block); ip never changes anything', async () => {
    const t = guarded();
    // wsd's downlink install and its leftovers' deletes
    await t.passes(['tc', 'qdisc', 'del', 'dev', BRIDGE, 'root']);
    await t.passes(['tc', 'qdisc', 'del', 'dev', BRIDGE, 'ingress']);
    await t.passes(['tc', 'qdisc', 'add', 'dev', BRIDGE, 'root', 'handle', '1:', 'htb', 'default', '20']);
    await t.passes(['tc', 'class', 'add', 'dev', BRIDGE, 'parent', '1:', 'classid', '1:20', 'htb', 'rate', '60mbit', 'ceil', '60mbit', 'burst', '65536', 'cburst', '65536', 'quantum', '60000']);
    await t.passes(['tc', 'filter', 'add', 'dev', BRIDGE, 'parent', '1:', 'protocol', 'ip', 'prio', '1', 'u32', 'match', 'ip', 'src', '10.213.0.113/32', 'flowid', '1:10']);
    // the host's NIC, another bridge, a second dev, no dev, a shared block, a batch file, another namespace
    await t.refuses(['tc', 'qdisc', 'del', 'dev', 'eth0', 'root'], /dev eth0, not hlg900002/);
    await t.refuses(['tc', 'qdisc', 'add', 'dev', 'hlg900003', 'root', 'handle', '1:', 'htb', 'default', '20'], /dev hlg900003, not hlg900002/);
    await t.refuses(['tc', 'qdisc', 'add', 'dev', 'hlg9000020', 'root', 'handle', '1:', 'htb', 'default', '20']);
    await t.refuses(['tc', 'filter', 'add', 'dev', BRIDGE, 'parent', '1:', 'u32', 'match', 'u32', '0', '0', 'action', 'mirred', 'egress', 'redirect', 'dev', 'eth0'], /dev eth0/);
    await t.refuses(['tc', 'qdisc', 'add', 'dev'], /dev \(none\)/);
    await t.refuses(['tc', 'filter', 'add', 'block', '1', 'protocol', 'ip', 'u32', 'match', 'u32', '0', '0', 'action', 'drop'], /without dev/);
    await t.refuses(['tc', 'qdisc', 'add', 'dev', BRIDGE, 'ingress_block', '1', 'clsact'], /shared block/);
    await t.refuses(['tc', 'filter', 'add', 'dev', BRIDGE, 'block', '1', 'u32', 'match', 'u32', '0', '0', 'action', 'drop'], /shared block/);
    await t.refuses(['tc', 'action', 'add', 'action', 'drop'], /without dev/);
    await t.refuses(['tc', '-b', '/tmp/commands'], /-b/);
    await t.refuses(['tc', '-n', 'host', 'qdisc', 'del', 'dev', BRIDGE, 'root'], /-n/);
    await t.refuses(['tc', '-V', 'qdisc', 'del', 'dev', 'eth0', 'root']);
    // ip on the host: never a change, not even on the bridge
    await t.refuses(['ip', 'link', 'add', 'x', 'type', 'veth', 'peer', 'name', 'y'], /ip that changes something/);
    await t.refuses(['ip', 'link', 'del', BRIDGE], /ip that changes something/);
    await t.refuses(['ip', 'link', 'set', 'eth0', 'down']);
    await t.refuses(['ip', '-j', 'link', 'set', 'eth0', 'down']);
    await t.refuses(['ip', 'addr', 'add', '10.0.0.1/24', 'dev', 'eth0']);
    await t.refuses(['ip', 'route', 'flush', 'table', 'main']);
    await t.refuses(['ip', 'netns', 'exec', 'x', 'tc', 'qdisc', 'del', 'dev', 'eth0', 'root']);
    await t.refuses(['ip', '-n', 'x', 'link', 'show']);
    await t.refuses(['ip', '-all', 'netns', 'exec', 'ip', 'link', 'show']);
    expect(t.inner.calls).toHaveLength(5);
  });

  it('read-only tc and ip pass anywhere: -V alone, <object> show|list after -s / -j / -o / -4', async () => {
    const t = guarded();
    for (const argv of [
      ['tc', '-V'],
      ['ip', '-V'],
      ['tc', '-s', 'qdisc', 'show', 'dev', 'eth0'],
      ['tc', 'qdisc', 'show', 'dev', 'eth0'],
      ['tc', 'class', 'show', 'dev', BRIDGE],
      ['tc', 'filter', 'show', 'dev', 'eth0', 'parent', '1:'],
      ['tc', '-j', 'qdisc', 'list'],
      ['ip', '-j', 'link', 'show', 'master', BRIDGE],
      ['ip', '-j', 'addr', 'show'],
      ['ip', '-o', '-4', 'route', 'show', 'to', 'match', '10.213.0.114'],
      ['ip', '-j', '-s', 'link', 'list'],
      ['ip', 'netns', 'list'],
    ]) {
      await t.passes(argv);
    }
    expect(t.g.refused).toEqual([]);
  });

  it('any other program is refused: python3, iptables, a shell, modprobe, tc by another name', async () => {
    const t = guarded();
    await t.refuses(['python3', '-c', 'import os'], /python3 is not tc, ip or nsenter/);
    await t.refuses(['iptables', '-F']);
    await t.refuses(['sh', '-c', 'tc qdisc del dev eth0 root']);
    await t.refuses(['modprobe', 'sch_htb']);
    await t.refuses(['/usr/sbin/tc', 'qdisc', 'del', 'dev', BRIDGE, 'root']);
    await t.refuses(['TC', '-V']);
    await t.refuses(['', '-V']);
    expect(t.inner.calls).toEqual([]);
  });

  it('a refused call never reaches the inner runner; `refused` lists each refused line in order', async () => {
    const t = guarded();
    await t.run(['tc', '-V']);
    await t.run(['python3', '-c', 'x']);
    await t.run(inK('ip', '-j', 'addr', 'show'));
    await t.run(['tc', 'qdisc', 'del', 'dev', 'eth0', 'root']);
    await t.run(['nsenter', '--net', K, 'ip', '-j', 'addr', 'show']);
    expect(t.inner.lines()).toEqual(['tc -V', `nsenter --net=${K} ip -j addr show`]);
    expect(t.g.refused).toEqual(['python3 -c x', 'tc qdisc del dev eth0 root', `nsenter --net ${K} ip -j addr show`]);
  });

  it('the bridge it allows must be a test workspace\'s (hlg<900000 …>): anything else throws at once', () => {
    const inner = recordingRunner();
    for (const bridge of ['eth0', 'hlg7', 'hlg89999', 'hlg1000000', 'hlgjobs', 'hlg900002 ', '']) {
      expect(() => guardedNetRunner(inner, { bridge, netns: () => K }), JSON.stringify(bridge)).toThrow(/test workspace's bridge/);
    }
    expect(() => guardedNetRunner(inner, { bridge: 'hlg900000', netns: () => K })).not.toThrow();
    expect(() => guardedNetRunner(inner, { bridge: 'hlg999999', netns: () => K })).not.toThrow();
  });

  it('wsd\'s shaper runs through it unrefused (fake tc host): both trees installed and checked, a proof refusal read-only; the host\'s eth0 untouched', async () => {
    const box = { ino: BOX_INO, bridge: BRIDGE, eth0: { address: '10.213.0.114', prefix: 28 }, hostIfindex: 101 };
    const h = fakeTc({ bridges: /^hlg\d+$/, sandboxes: () => new Map([[K, box]]) });
    const g = guardedNetRunner(h.runner, { bridge: BRIDGE, netns: () => K, identity: h.identity });
    const shaper = createShaper({ runner: g, netnsIdentity: h.identity });
    const t: ShapingTarget = { seq: 900002, bridge: BRIDGE, hostAddress: '10.213.0.113', downMbit: 60, upMbit: 20 };
    const ns: UplinkNetns = { path: K, address: '10.213.0.114' };
    expect(await shaper.installDown(t)).toEqual([]);
    expect(await shaper.installUp(t, ns)).toEqual([]);
    expect(await shaper.check(t, ns)).toEqual([]);
    expect(await shaper.check(t, { ...ns, address: '10.213.0.126' })).toEqual([expect.stringMatching(/not exactly 10\.213\.0\.126\/28/)]);
    expect(g.refused).toEqual([]);
    expect(h.runner.lines().filter((l) => l.startsWith('nsenter ')).length).toBeGreaterThan(0);
    expect(h.qdiscShow('eth0')).toBe(FAKE_NIC_QDISC);
    // even if the proof regressed: once the key names the host's namespace, the guard refuses the command itself
    h.setIdentity(K, { dev: h.nsfsDev, ino: h.selfIno });
    expect((await g.run('nsenter', [`--net=${K}`, 'tc', 'qdisc', 'del', 'dev', 'eth0', 'root'])).code).toBe(255);
    expect(g.refused).toEqual([`nsenter --net=${K} tc qdisc del dev eth0 root`]);
    expect(h.qdiscShow('eth0')).toBe(FAKE_NIC_QDISC);
  });

  // Linux only: /proc/<pid>/ns is Linux's (cloud mode is Linux-only, spec §13); the cases above are the pure counterpart.
  // Unprivileged: this process may stat its own /proc/self/ns/net; init's needs root (EACCES here, which refuses too).
  it.skipIf(process.platform !== 'linux')('this machine\'s real /proc/self/ns/net is refused even when allowed, by the kernel\'s own inodes; another nsfs file passes (Linux only: /proc/self/ns)', async () => {
    const SELF = '/proc/self/ns/net';
    const real = await realNetnsIdentity(SELF);
    if ('error' in real) throw new Error(`stat ${SELF}: ${real.error}`);
    const line = ['nsenter', `--net=${SELF}`, 'ip', '-j', 'addr', 'show'];
    // the real identity throughout (as root: refused by the inode; unprivileged: init cannot be read — refused too)
    await guarded({ netns: SELF, identity: realNetnsIdentity }).refuses(line, /own network namespace|\/proc\/1\/ns\/net: EACCES/);
    await guarded({ netns: SELF }).refuses(line); // the default identity is the real one
    // init answered as another namespace: the kernel's own self inode alone refuses it
    const initElsewhere: NetnsIdentity = async (f) => (f === '/proc/1/ns/net' ? { dev: real.dev, ino: 1n } : realNetnsIdentity(f));
    await guarded({ netns: SELF, identity: initElsewhere }).refuses(line, /this process's own network namespace/);
    // init answered as this process's namespace, self as another: the comparison with init's refuses it (the key is
    // this process's namespace by its pid's path, read for real)
    const byPid = `/proc/${process.pid}/ns/net`;
    const selfElsewhere: NetnsIdentity = async (f) => (f === SELF ? { dev: real.dev, ino: 1n } : f === '/proc/1/ns/net' ? real : realNetnsIdentity(f));
    await guarded({ netns: byPid, identity: selfElsewhere }).refuses(['nsenter', `--net=${byPid}`, 'ip', '-j', 'addr', 'show'], /init's network namespace/);
    // and by its pid's path with the real self: the inode, not the path, refuses it
    await guarded({ netns: byPid, identity: initElsewhere }).refuses(['nsenter', `--net=${byPid}`, 'ip', '-j', 'addr', 'show'], /this process's own network namespace/);
    // another nsfs file of this process (its UTS namespace: another inode) passes the guard (nsenter --net would refuse it)
    const UTS = '/proc/self/ns/uts';
    await guarded({ netns: UTS, identity: initElsewhere }).passes(['nsenter', `--net=${UTS}`, 'ip', '-j', 'addr', 'show']);
  });
});

describe('testSeq: the workspace numbers of one real run (spec §13.11: 900000 + k)', () => {
  it('a run draws its base once: testSeq(k) = testSeq(0) + k, so two workspaces of one run never share a number', () => {
    const first = testSeq(0);
    for (let k = 0; k < 10; k++) expect(testSeq(k), `k = ${k}`).toBe(first + k);
    expect(testSeq(TEST_SEQ_SPAN - 1)).toBe(first + TEST_SEQ_SPAN - 1);
  });

  it('every draw keeps base + k within 900000…MAX_SEQ for every k a suite may pass: a valid seq, and a bridge the guard accepts', () => {
    const inner = recordingRunner(() => ({ code: 0, stdout: '', stderr: '' }));
    // the edges of the 16-bit draw (the old formula overflowed at 49999: 999998 + k)
    for (const draw of [0, 1, 2, 48_998, 48_999, 49_000, 49_999, 50_000, 65_534, 65_535]) {
      const base = testSeqBase(draw);
      expect(Number.isSafeInteger(base), `draw ${draw}`).toBe(true);
      expect(base, `draw ${draw}`).toBeGreaterThanOrEqual(900_000);
      expect(base + TEST_SEQ_SPAN - 1, `draw ${draw}`).toBeLessThanOrEqual(MAX_SEQ);
      expect(() => guardedNetRunner(inner, { bridge: `hlg${base}`, netns: () => null })).not.toThrow();
      expect(() => guardedNetRunner(inner, { bridge: `hlg${base + TEST_SEQ_SPAN - 1}`, netns: () => null })).not.toThrow();
    }
  });

  it('a k outside 0…TEST_SEQ_SPAN − 1 (or not a whole number) throws instead of leaving the test range', () => {
    for (const k of [-1, TEST_SEQ_SPAN, TEST_SEQ_SPAN + 100, 1.5, Number.NaN]) expect(() => testSeq(k), String(k)).toThrow(/testSeq: /);
  });
});
