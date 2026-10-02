import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  BLOCKED_HOST_HOLD_MS,
  BLOCKED_HOST_RECENT_MS,
  classifyLookupError,
  combineAnswers,
  createBlockedHosts,
  isStale,
  MAX_ADDRESSES_PER_HOST,
  MAX_BLOCKED_HOSTS,
  nextHostState,
  normalizeBlockedHost,
  sanitizeResolved,
  type HostState,
} from './blockedHosts';

const POOL = '10.213.0.0/16';
const T0 = Date.UTC(2026, 9, 2, 12, 0, 0);
const H = 3600_000;
const dnsError = (code: string) => Object.assign(new Error(`queryA ${code} x`), { code });

describe('blocked host names (spec §13.4 firewall.extra_blocked_hosts)', () => {
  it('accepts DNS names, lower-cased and without a trailing dot', () => {
    expect(normalizeBlockedHost('fg.nilware.io')).toBe('fg.nilware.io');
    expect(normalizeBlockedHost('TKD.Nilware.IO.')).toBe('tkd.nilware.io');
    expect(normalizeBlockedHost('a-b.c0.example')).toBe('a-b.c0.example');
    expect(normalizeBlockedHost(`${'a'.repeat(63)}.example`)).toBe(`${'a'.repeat(63)}.example`);
  });

  it.each(['', '.', 'localhost', 'example', '-a.example', 'a-.example', 'a..example', 'a b.example', 'a_b.example', '*.example.com', '1.2.3.4', '10.0.0.1.', 'ü.example', `${'a'.repeat(64)}.example`, `${'a.'.repeat(127)}com`, 'http://x.example', 'x.example:80', 'x.example/'])('refuses %j', (bad) => {
    expect(normalizeBlockedHost(bad)).toBeNull();
  });

  it('allows at most 50 names', () => {
    expect(MAX_BLOCKED_HOSTS).toBe(50);
  });
});

describe('sanitizeResolved: a resolved address never blocks the host itself', () => {
  it('drops 0.0.0.0/8, 127/8, the subnet pool and every range HLG-FWD already drops; keeps the rest sorted and unique', () => {
    expect(sanitizeResolved(['194.154.32.138', '2.86.135.216', '194.154.32.138', '0.0.0.0', '127.0.0.53', '10.213.0.1', '10.213.255.254', '10.214.0.1', '192.168.178.1', '172.17.0.1', '100.64.0.1'], POOL)).toEqual({
      kept: ['2.86.135.216', '194.154.32.138'],
      // a private answer (a router answering its own name inside the LAN) is already unreachable: named, never blocked
      dropped: ['0.0.0.0', '10.213.0.1', '10.213.255.254', '10.214.0.1', '100.64.0.1', '127.0.0.53', '172.17.0.1', '192.168.178.1'],
    });
    // a subnet pool outside the private ranges is still never blocked
    expect(sanitizeResolved(['198.18.0.5', '198.19.0.1'], '198.18.0.0/16')).toEqual({ kept: ['198.19.0.1'], dropped: ['198.18.0.5'] });
  });

  it("never blocks the workspaces' own DNS servers (docker.dns): a name that comes to point at 1.1.1.1 must not cut every workspace's DNS", () => {
    expect(sanitizeResolved(['1.1.1.1', '9.9.9.9', '194.154.32.138'], POOL, ['1.1.1.1', '9.9.9.9'])).toEqual({ kept: ['194.154.32.138'], dropped: ['1.1.1.1', '9.9.9.9'] });
  });

  it('drops anything that is not a plain IPv4 address (never a range, never an option)', () => {
    expect(sanitizeResolved(['1.2.3.0/24', '::1', '2001:db8::1', '-j ACCEPT', '1.2.3', '01.2.3.4', '256.1.1.1', ''], POOL)).toEqual({
      kept: [],
      dropped: ['', '-j ACCEPT', '01.2.3.4', '1.2.3', '1.2.3.0/24', '2001:db8::1', '256.1.1.1', '::1'],
    });
  });
});

describe('lookup answers', () => {
  it('NXDOMAIN and NODATA are "no record"; everything else is a failed lookup', () => {
    expect(classifyLookupError(dnsError('ENOTFOUND'))).toEqual({ kind: 'none', code: 'ENOTFOUND' });
    expect(classifyLookupError(dnsError('ENODATA'))).toEqual({ kind: 'none', code: 'ENODATA' });
    for (const code of ['ESERVFAIL', 'ETIMEOUT', 'ECONNREFUSED', 'EREFUSED', 'EBADRESP', 'ECANCELLED', 'EAI_AGAIN']) {
      expect(classifyLookupError(dnsError(code))).toMatchObject({ kind: 'failed', error: expect.stringContaining(code) });
    }
    expect(classifyLookupError(new Error('boom'))).toMatchObject({ kind: 'failed', error: 'boom' });
    expect(classifyLookupError('odd')).toMatchObject({ kind: 'failed' });
  });

  const fresh: HostState = { addresses: [], status: 'pending', resolvedAt: null, checkedAt: null };
  const held: HostState = { addresses: ['194.154.32.138'], status: 'ok', resolvedAt: T0, checkedAt: T0 };

  it('an answer with records sets the addresses (sanitized) and dates them; an address of an earlier answer stays 10 min (round-robin names answer with a part of their set)', () => {
    expect(nextHostState(fresh, { kind: 'ok', addresses: ['194.154.32.138', '127.0.0.1'] }, T0, POOL)).toEqual({
      addresses: ['194.154.32.138'],
      status: 'ok',
      resolvedAt: T0,
      checkedAt: T0,
      seen: { '194.154.32.138': T0 },
      ignored: ['127.0.0.1'],
    });
    const moved = nextHostState(held, { kind: 'ok', addresses: ['194.154.32.139'] }, T0 + 60_000, POOL);
    expect(moved).toEqual({ addresses: ['194.154.32.138', '194.154.32.139'], status: 'ok', resolvedAt: T0 + 60_000, checkedAt: T0 + 60_000, seen: { '194.154.32.138': T0, '194.154.32.139': T0 + 60_000 } });
    expect(BLOCKED_HOST_RECENT_MS).toBe(10 * 60_000);
    expect(nextHostState(moved, { kind: 'ok', addresses: ['194.154.32.139'] }, T0 + BLOCKED_HOST_RECENT_MS - 1, POOL).addresses).toEqual(['194.154.32.138', '194.154.32.139']);
    expect(nextHostState(moved, { kind: 'ok', addresses: ['194.154.32.139'] }, T0 + BLOCKED_HOST_RECENT_MS, POOL)).toMatchObject({ addresses: ['194.154.32.139'], seen: { '194.154.32.139': T0 + BLOCKED_HOST_RECENT_MS } });
  });

  it('at most 8 addresses per name: the rest of an answer is named (capped), never blocked — a hijacked name cannot take every destination down', () => {
    expect(MAX_ADDRESSES_PER_HOST).toBe(8);
    const many = Array.from({ length: 11 }, (_, i) => `198.51.100.${20 - i}`);
    const s = nextHostState(fresh, { kind: 'ok', addresses: many }, T0, POOL);
    expect(s.addresses).toEqual(['198.51.100.10', '198.51.100.11', '198.51.100.12', '198.51.100.13', '198.51.100.14', '198.51.100.15', '198.51.100.16', '198.51.100.17']);
    expect(s.capped).toEqual(['198.51.100.18', '198.51.100.19', '198.51.100.20']);
    // the answer's addresses come first, then the recent ones (newest first) while there is room
    const recent: HostState = { ...held, addresses: ['203.0.113.1', '203.0.113.2'], seen: { '203.0.113.1': T0 - 60_000, '203.0.113.2': T0 } };
    expect(nextHostState(recent, { kind: 'ok', addresses: many.slice(0, 7) }, T0 + 60_000, POOL).addresses).toEqual(['198.51.100.14', '198.51.100.15', '198.51.100.16', '198.51.100.17', '198.51.100.18', '198.51.100.19', '198.51.100.20', '203.0.113.2']);
  });

  it('an answer with no address that may be blocked (0.0.0.0, 127.0.0.1, a private one — a dynamic-DNS host parked offline) is no record: the last addresses stay up to 24 h', () => {
    const a = nextHostState(held, { kind: 'ok', addresses: ['0.0.0.0'] }, T0 + H, POOL);
    expect(a).toEqual({ addresses: ['194.154.32.138'], status: 'none', resolvedAt: T0, checkedAt: T0 + H, error: 'no address that may be blocked (0.0.0.0)', ignored: ['0.0.0.0'] });
    const b = nextHostState(a, { kind: 'ok', addresses: ['127.0.0.1'] }, T0 + BLOCKED_HOST_HOLD_MS, POOL);
    expect(b).toMatchObject({ addresses: [], status: 'none', resolvedAt: T0 });
    expect(nextHostState(fresh, { kind: 'ok', addresses: [] }, T0, POOL)).toEqual({ addresses: [], status: 'none', resolvedAt: null, checkedAt: T0, error: 'no address that may be blocked' });
  });

  it("a resolver that failed while another answered: the answer counts, the failure is reported (doctor warns)", () => {
    expect(nextHostState(held, { kind: 'ok', addresses: ['194.154.32.138'], partialError: 'via 9.9.9.9: queryA ETIMEOUT fg.nilware.io' }, T0 + 60_000, POOL)).toMatchObject({ status: 'ok', addresses: ['194.154.32.138'], error: 'via 9.9.9.9: queryA ETIMEOUT fg.nilware.io' });
  });

  it("combineAnswers: the host's resolver and the workspaces' DNS servers together — any answer counts (union), else a failure (held), else no record", () => {
    const ok = (addresses: string[]) => ({ kind: 'ok' as const, addresses });
    const failed = (error: string) => ({ kind: 'failed' as const, error });
    const none = { kind: 'none' as const, code: 'ENOTFOUND' };
    expect(combineAnswers([{ via: 'host', answer: ok(['192.168.178.1']) }, { via: '1.1.1.1', answer: ok(['2.86.135.216']) }])).toEqual(ok(['2.86.135.216', '192.168.178.1']));
    expect(combineAnswers([{ via: 'host', answer: none }, { via: '1.1.1.1', answer: ok(['2.86.135.216']) }])).toEqual(ok(['2.86.135.216']));
    expect(combineAnswers([{ via: 'host', answer: ok(['2.86.135.216']) }, { via: '9.9.9.9', answer: failed('ETIMEOUT') }])).toEqual({ ...ok(['2.86.135.216']), partialError: 'via 9.9.9.9: ETIMEOUT' });
    expect(combineAnswers([{ via: 'host', answer: none }, { via: '9.9.9.9', answer: failed('ETIMEOUT') }])).toEqual(failed('via 9.9.9.9: ETIMEOUT'));
    expect(combineAnswers([{ via: 'host', answer: failed('a') }, { via: '9.9.9.9', answer: failed('b') }])).toEqual(failed('via host: a; via 9.9.9.9: b'));
    expect(combineAnswers([{ via: 'host', answer: none }, { via: '9.9.9.9', answer: { kind: 'none', code: 'ENODATA' } }])).toEqual(none);
    // one resolver: its answer as it is (no "via")
    expect(combineAnswers([{ via: 'host', answer: failed('queryA ETIMEOUT x') }])).toEqual(failed('queryA ETIMEOUT x'));
  });

  it('fail closed: a failed lookup keeps the last addresses — also past 24 h, then stale (a warning, never an unblock)', () => {
    const a = nextHostState(held, { kind: 'failed', error: 'queryA ETIMEOUT fg.nilware.io' }, T0 + H, POOL);
    expect(a).toEqual({ addresses: ['194.154.32.138'], status: 'failed', resolvedAt: T0, checkedAt: T0 + H, error: 'queryA ETIMEOUT fg.nilware.io' });
    expect(isStale(a, T0 + H)).toBe(false);
    const b = nextHostState(a, { kind: 'failed', error: 'x' }, T0 + BLOCKED_HOST_HOLD_MS + 1, POOL);
    expect(b.addresses).toEqual(['194.154.32.138']);
    expect(isStale(b, T0 + BLOCKED_HOST_HOLD_MS + 1)).toBe(true);
    const c = nextHostState(b, { kind: 'failed', error: 'x' }, T0 + 30 * 24 * H, POOL);
    expect(c.addresses).toEqual(['194.154.32.138']);
    // a name that never resolved has nothing to keep
    expect(nextHostState(fresh, { kind: 'failed', error: 'x' }, T0, POOL)).toMatchObject({ addresses: [], status: 'failed', resolvedAt: null });
    expect(isStale(nextHostState(fresh, { kind: 'failed', error: 'x' }, T0, POOL), T0)).toBe(false);
  });

  it('no record (NXDOMAIN / NODATA) blocks nothing — after holding the last addresses up to 24 h from their last answer (a passing NXDOMAIN of a dynamic-DNS name opens nothing)', () => {
    const a = nextHostState(held, { kind: 'none', code: 'ENOTFOUND' }, T0 + H, POOL);
    expect(a).toEqual({ addresses: ['194.154.32.138'], status: 'none', resolvedAt: T0, checkedAt: T0 + H, error: 'ENOTFOUND' });
    const b = nextHostState(a, { kind: 'none', code: 'ENODATA' }, T0 + BLOCKED_HOST_HOLD_MS, POOL);
    expect(b).toEqual({ addresses: [], status: 'none', resolvedAt: T0, checkedAt: T0 + BLOCKED_HOST_HOLD_MS, error: 'ENODATA' });
    expect(nextHostState(fresh, { kind: 'none', code: 'ENOTFOUND' }, T0, POOL)).toMatchObject({ addresses: [], status: 'none' });
    expect(isStale(b, T0 + 100 * H)).toBe(false);
  });
});

describe('createBlockedHosts: resolve, hold, persist, report', () => {
  let dir: string;
  let file: string;
  let now: number;
  let logs: string[];
  let answers: Record<string, () => Promise<string[]>>;
  const clock = { now: () => now };
  const make = (names = ['fg.nilware.io', 'tkd.nilware.io'], over: Partial<Parameters<typeof createBlockedHosts>[0]> = {}) =>
    createBlockedHosts({
      names,
      subnetPool: POOL,
      stateFile: file,
      clock,
      log: (l) => logs.push(l),
      // wsd asks for the absolute name (`fg.nilware.io.`)
      resolve4: (name) => (answers[name.replace(/\.$/, '')] ?? (() => Promise.reject(dnsError('ENOTFOUND'))))(),
      ...over,
    });

  beforeEach(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg blocked ü-'));
    file = path.join(dir, 'state dir', 'wsd-blocked-hosts.json');
    now = T0;
    logs = [];
    answers = {
      'fg.nilware.io': async () => ['194.154.32.138'],
      'tkd.nilware.io': async () => ['2.86.135.216'],
    };
  });
  afterEach(async () => {
    await fsp.rm(dir, { recursive: true, force: true });
  });

  it('resolves every name, blocks the union, logs every change, and persists root 0600', async () => {
    const h = make();
    await h.load();
    expect(h.addresses()).toEqual([]);
    expect(h.report().map((r) => r.status)).toEqual(['pending', 'pending']);
    await h.refresh();
    expect(h.addresses()).toEqual(['2.86.135.216', '194.154.32.138']);
    expect(h.report()).toEqual([
      { name: 'fg.nilware.io', addresses: ['194.154.32.138'], status: 'ok', resolvedAt: new Date(T0).toISOString(), checkedAt: new Date(T0).toISOString() },
      { name: 'tkd.nilware.io', addresses: ['2.86.135.216'], status: 'ok', resolvedAt: new Date(T0).toISOString(), checkedAt: new Date(T0).toISOString() },
    ]);
    const changes = logs.map((l) => (l.startsWith('{') ? JSON.parse(l) : null)).filter(Boolean);
    expect(changes).toEqual([
      { event: 'blocked-host-changed', name: 'fg.nilware.io', from: [], to: ['194.154.32.138'] },
      { event: 'blocked-host-changed', name: 'tkd.nilware.io', from: [], to: ['2.86.135.216'] },
    ]);
    expect((await fsp.stat(file)).mode & 0o777).toBe(0o600);
    const saved = JSON.parse(await fsp.readFile(file, 'utf8'));
    expect(saved).toMatchObject({ schema: 1, hosts: { 'fg.nilware.io': { addresses: ['194.154.32.138'], status: 'ok' } } });
    // the dynamic address moves: one change line, the new address blocked; the old one 10 min more, then not
    answers['fg.nilware.io'] = async () => ['194.154.32.200'];
    now += 60_000;
    logs.length = 0;
    await h.refresh();
    expect(h.addresses()).toEqual(['2.86.135.216', '194.154.32.138', '194.154.32.200']);
    expect(logs.filter((l) => l.includes('blocked-host-changed')).map((l) => JSON.parse(l))).toEqual([{ event: 'blocked-host-changed', name: 'fg.nilware.io', from: ['194.154.32.138'], to: ['194.154.32.138', '194.154.32.200'] }]);
    now = T0 + BLOCKED_HOST_RECENT_MS;
    logs.length = 0;
    await h.refresh();
    expect(h.addresses()).toEqual(['2.86.135.216', '194.154.32.200']);
    expect(logs.filter((l) => l.includes('blocked-host-changed')).map((l) => JSON.parse(l))).toEqual([{ event: 'blocked-host-changed', name: 'fg.nilware.io', from: ['194.154.32.138', '194.154.32.200'], to: ['194.154.32.200'] }]);
    // nothing changed: no line
    logs.length = 0;
    now += 60_000;
    await h.refresh();
    expect(logs).toEqual([]);
    const again = make();
    await again.load();
    expect(again.addresses()).toEqual(['2.86.135.216', '194.154.32.200']);
  });

  it('a restart keeps when each address was last seen (an address that left the answers goes 10 min after it was last seen, not later)', async () => {
    answers['fg.nilware.io'] = async () => ['194.154.32.138', '194.154.32.139'];
    const a = make(['fg.nilware.io']);
    await a.load();
    await a.refresh();
    answers['fg.nilware.io'] = async () => ['194.154.32.139', '194.154.32.140'];
    now = T0 + 5 * 60_000;
    await a.refresh();
    expect(a.addresses()).toEqual(['194.154.32.138', '194.154.32.139', '194.154.32.140']);
    // wsd restarts; .138 was last seen at T0 (the name's last answer, written to the file, is T0 + 5 min)
    const b = make(['fg.nilware.io']);
    await b.load();
    expect(b.addresses()).toEqual(['194.154.32.138', '194.154.32.139', '194.154.32.140']);
    now = T0 + BLOCKED_HOST_RECENT_MS + 60_000;
    await b.refresh();
    expect(b.addresses()).toEqual(['194.154.32.139', '194.154.32.140']);
  });

  it('a restart keeps the last-known set: a lookup that fails at start still blocks what the file says', async () => {
    const a = make();
    await a.load();
    await a.refresh();
    // wsd restarts while the resolver is down
    answers = { 'fg.nilware.io': () => Promise.reject(dnsError('ETIMEOUT')), 'tkd.nilware.io': () => Promise.reject(dnsError('ESERVFAIL')) };
    now += 5 * 60_000;
    const b = make();
    await b.load();
    expect(b.addresses()).toEqual(['2.86.135.216', '194.154.32.138']);
    await b.refresh();
    expect(b.addresses()).toEqual(['2.86.135.216', '194.154.32.138']);
    expect(b.report()[0]).toMatchObject({ status: 'failed', error: expect.stringContaining('ETIMEOUT'), resolvedAt: new Date(T0).toISOString() });
    expect(logs.join('\n')).toMatch(/fg\.nilware\.io: the lookup failed .*ETIMEOUT.*keeps 194\.154\.32\.138 blocked/);
    // past 24 h: still blocked, stale, and said once
    now = T0 + BLOCKED_HOST_HOLD_MS + 60_000;
    logs.length = 0;
    await b.refresh();
    await b.refresh();
    expect(b.addresses()).toEqual(['2.86.135.216', '194.154.32.138']);
    expect(b.report().every((r) => r.stale === true)).toBe(true);
    expect(logs.filter((l) => /no answer for 24 h/.test(l))).toHaveLength(2);
  });

  it('names no longer configured are forgotten; a damaged file is logged and ignored (the lookups fill it again)', async () => {
    await make().load();
    const a = make();
    await a.load();
    await a.refresh();
    const b = make(['tkd.nilware.io']);
    await b.load();
    expect(b.addresses()).toEqual(['2.86.135.216']);
    expect(b.report().map((r) => r.name)).toEqual(['tkd.nilware.io']);
    await fsp.writeFile(file, '{"schema":1,"hosts":{"tkd.nilware.io":{"addresses":["127.0.0.1"]}}');
    const c = make();
    await c.load();
    expect(c.addresses()).toEqual([]);
    expect(logs.join('\n')).toMatch(/wsd-blocked-hosts\.json is damaged/);
    // an address the file holds that the sanitizer refuses is left out, never blocked
    await fsp.writeFile(file, JSON.stringify({ schema: 1, hosts: { 'tkd.nilware.io': { addresses: ['127.0.0.1', '10.213.0.1', '2.86.135.216'], status: 'ok', resolvedAt: new Date(T0).toISOString(), checkedAt: new Date(T0).toISOString() } } }));
    const d = make();
    await d.load();
    expect(d.addresses()).toEqual(['2.86.135.216']);
  });

  it('no record blocks nothing (after the hold) and is reported; addresses that resolve to the host are ignored and named', async () => {
    answers = { 'fg.nilware.io': () => Promise.reject(dnsError('ENOTFOUND')), 'tkd.nilware.io': async () => ['127.0.0.1', '10.213.0.17'] };
    const h = make();
    await h.load();
    await h.refresh();
    expect(h.addresses()).toEqual([]);
    expect(h.report()).toEqual([
      { name: 'fg.nilware.io', addresses: [], status: 'none', resolvedAt: null, checkedAt: new Date(T0).toISOString(), error: 'ENOTFOUND' },
      { name: 'tkd.nilware.io', addresses: [], status: 'none', resolvedAt: null, checkedAt: new Date(T0).toISOString(), error: 'no address that may be blocked (10.213.0.17, 127.0.0.1)', ignored: ['10.213.0.17', '127.0.0.1'] },
    ]);
    expect(logs.join('\n')).toMatch(/fg\.nilware\.io: no address record \(ENOTFOUND\)/);
    expect(logs.join('\n')).toMatch(/tkd\.nilware\.io: ignores 10\.213\.0\.17, 127\.0\.0\.1/);
  });

  it('a lookup that hangs is cut off by the timeout and cancelled (a failed lookup: the addresses stay)', async () => {
    let signal: AbortSignal | undefined;
    const h = make(['fg.nilware.io'], { timeoutMs: 20, resolve4: (name, s) => (answers[name.replace(/\.$/, '')] ?? (() => Promise.reject(dnsError('ENOTFOUND'))))().then((r) => ((signal = s), r)) });
    await h.load();
    await h.refresh();
    expect(signal?.aborted).toBe(false);
    let hanging: AbortSignal | undefined;
    const hangs = make(['fg.nilware.io'], { timeoutMs: 20, resolve4: (_n, s) => ((hanging = s), new Promise<string[]>(() => undefined)) });
    await hangs.load();
    await hangs.refresh();
    expect(hangs.addresses()).toEqual(['194.154.32.138']);
    expect(hangs.report()[0]).toMatchObject({ status: 'failed', error: expect.stringMatching(/timed out/) });
    // the resolver is told to stop (the real one cancels its queries: none piles up behind a dead server)
    expect(hanging?.aborted).toBe(true);
  });

  it("asks the workspaces' DNS servers too (what a workspace would get) and blocks the union; never their own addresses", async () => {
    const asked: string[] = [];
    const h = make(['tkd.nilware.io'], {
      // the home router answers its own name with its LAN address; the public resolvers with the public one
      resolve4: async (n) => (asked.push(`host ${n}`), ['192.168.178.1']),
      extraResolvers: [
        { via: '1.1.1.1', resolve4: async (n) => (asked.push(`1.1.1.1 ${n}`), ['2.86.135.216']) },
        { via: '9.9.9.9', resolve4: async () => Promise.reject(dnsError('ETIMEOUT')) },
      ],
      neverBlock: ['1.1.1.1', '9.9.9.9'],
    });
    await h.refresh();
    expect(asked).toEqual(['host tkd.nilware.io.', '1.1.1.1 tkd.nilware.io.']);
    expect(h.addresses()).toEqual(['2.86.135.216']);
    expect(h.report()[0]).toMatchObject({ status: 'ok', ignored: ['192.168.178.1'], error: expect.stringMatching(/^via 9\.9\.9\.9: .*ETIMEOUT/) });
    // a name that comes to point at a DNS server of the workspaces: never blocked, named
    const hijacked = make(['fg.nilware.io'], { resolve4: async () => ['1.1.1.1'], neverBlock: ['1.1.1.1', '9.9.9.9'] });
    await hijacked.refresh();
    expect(hijacked.addresses()).toEqual([]);
    expect(hijacked.report()[0]).toMatchObject({ status: 'none', ignored: ['1.1.1.1'] });
  });

  it('refresh is single flight and never throws (a resolver that throws synchronously, a state folder that cannot be written)', async () => {
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    answers['fg.nilware.io'] = async () => {
      calls++;
      await gate;
      return ['194.154.32.138'];
    };
    const h = make(['fg.nilware.io']);
    await h.load();
    const a = h.refresh();
    const b = h.refresh();
    release();
    await Promise.all([a, b]);
    expect(calls).toBe(1);
    const broken = make(['fg.nilware.io'], {
      stateFile: path.join(dir, 'file-not-folder', 'x.json'),
      resolve4: () => {
        throw new Error('sync boom');
      },
    });
    await fsp.writeFile(path.join(dir, 'file-not-folder'), '');
    await broken.load();
    await expect(broken.refresh()).resolves.toBeUndefined();
    expect(broken.report()[0]).toMatchObject({ status: 'failed', error: 'sync boom' });
  });

  it('asks for each name as an absolute name (a trailing dot: no search domain is ever appended)', async () => {
    const asked: string[] = [];
    const h = make(['fg.nilware.io'], { resolve4: async (n) => (asked.push(n), ['194.154.32.138']) });
    await h.refresh();
    expect(asked).toEqual(['fg.nilware.io.']);
  });

  it('with no names it does nothing at all (no file, no lookup)', async () => {
    const h = make([], { resolve4: () => Promise.reject(new Error('never asked')) });
    await h.load();
    await h.refresh();
    expect(h.addresses()).toEqual([]);
    expect(h.report()).toEqual([]);
    await expect(fsp.stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
