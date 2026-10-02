/**
 * `firewall.extra_blocked_hosts` (spec §13.4 Network): DNS names no workspace may reach — e.g. the host owner's other
 * machines behind a dynamic address. wsd resolves each name (IPv4 A records, CNAMEs followed, asked as an absolute name
 * so no search domain is appended) through the host's resolver (`/etc/resolv.conf`) **and** each of `docker.dns` (the
 * servers the workspaces ask: what a workspace would get — a home router may answer its own name with its LAN address)
 * at its start and on every 60 s rule check; any answer counts (the union). The firewall drops forwarded traffic to
 * every current address (`/32` each, chain `HLG-HOSTS`, jumped to first in `HLG-FWD` — firewall.ts).
 *
 *   - **Fail closed.** A failed lookup (every resolver: timeout, SERVFAIL, refused, one that throws) keeps the last
 *     addresses; past 24 h without an answer they still stay, and the name is `stale` (logged once, doctor warns) — a
 *     failing resolver never unblocks anything. A resolver that fails while another answers is reported (`error` on an
 *     `ok` row). The last-known set is persisted (`<dirname(store.images)>/wsd-blocked-hosts.json`, root 0600, with when
 *     each address was last seen), so a restart while the resolver is down still blocks it.
 *   - **Recent addresses stay**: an address of an earlier answer stays blocked 10 min after it was last seen
 *     (`BLOCKED_HOST_RECENT_MS`) — a round-robin name answers with a part of its set each time.
 *   - **No record** (NXDOMAIN, NODATA, or an answer without an address that may be blocked — a dynamic-DNS host
 *     parked at 0.0.0.0 or 127.0.0.1) blocks nothing and is reported; the addresses of the last usable answer stay
 *     until they are 24 h old, so a passing NXDOMAIN of a dynamic-DNS name opens nothing.
 *   - **Never the host or the workspaces' DNS**: `sanitizeResolved` keeps plain dotted IPv4 only and drops every range
 *     `HLG-FWD` already drops (0.0.0.0/8, 10/8, 100.64/10, 127/8, 169.254/16, 172.16/12, 192.168/16, 224/3), the
 *     workspace subnet pool and `docker.dns` (named as `ignored`): a name that comes to point at 1.1.1.1 must not cut
 *     every workspace's DNS. At most `MAX_ADDRESSES_PER_HOST` (8) per name (the rest named as `capped`, not blocked):
 *     a hijacked or CDN name cannot take every destination down. A resolved address only ever adds a `-d <a>/32 -j DROP`.
 *   - Every change of a name's addresses is one journal line `{"event":"blocked-host-changed",name,from,to}`.
 *   - Each lookup is bounded (`LOOKUP_TIMEOUT_MS`) and then cancelled (its signal aborts: the real resolver's queries
 *     stop), so none piles up behind a dead server.
 *
 * Library code: a `Clock`, injected resolvers; no `Date.now`, no `localeCompare`.
 */
import { Resolver } from 'node:dns/promises';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { BlockedHostRow, Clock } from '../contracts';
import { LABEL_RE } from '../loopback';
import { isCoveredByBlockedRanges } from './firewall';

/** At most this many names (each is one lookup every 60 s). */
export const MAX_BLOCKED_HOSTS = 50;
/** How long the addresses of the last answer with records outlive failed lookups before they are `stale` (still blocked). */
export const BLOCKED_HOST_HOLD_MS = 24 * 3600_000;
/** An address of an earlier answer stays blocked this long after it was last seen (round-robin names). */
export const BLOCKED_HOST_RECENT_MS = 10 * 60_000;
/** At most this many addresses per name are blocked (the rest of an answer is `capped`). */
export const MAX_ADDRESSES_PER_HOST = 8;
/** The state file's name, next to wsd-state.json. */
export const BLOCKED_HOSTS_FILE = 'wsd-blocked-hosts.json';
/** One lookup's bound; then its signal aborts (the real resolver cancels its queries). */
export const LOOKUP_TIMEOUT_MS = 5_000;
/** IPv4 A records of an absolute name (`name.`), CNAMEs followed; rejects with the resolver's code; stops on `signal`. */
export type Resolve4 = (name: string, signal?: AbortSignal) => Promise<string[]>;
/** Answers that mean "the name has no A record": NXDOMAIN and NODATA. */
const NO_RECORD_CODES = new Set(['ENOTFOUND', 'ENODATA']);
/** The state file is rewritten at least this often while lookups succeed (the age doctor shows survives a restart). */
const REWRITE_MS = 3600_000;

/** A host name of `extra_blocked_hosts`: lower-cased, a trailing dot dropped; LDH labels, two or more, not an IPv4 literal. */
export function normalizeBlockedHost(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const h = raw.toLowerCase().replace(/\.$/, '');
  if (h === '' || h.length > 253) return null;
  const labels = h.split('.');
  if (labels.length < 2 || !labels.every((l) => LABEL_RE.test(l))) return null;
  if (/^[0-9]+$/.test(labels[labels.length - 1])) return null;
  return h;
}

const DOTTED_RE = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const ipv4Number = (a: string) => a.split('.').reduce((n, p) => n * 256 + Number(p), 0);
const inRange = (n: number, base: number, bits: number) => {
  const size = 2 ** (32 - bits);
  return n >= Math.floor(base / size) * size && n < Math.floor(base / size) * size + size;
};
/** Valid dotted IPv4 first (numeric order), the rest after it (code-unit order). */
function sortAddresses(list: Iterable<string>): string[] {
  const valid = [...list].filter((a) => DOTTED_RE.test(a)).sort((a, b) => ipv4Number(a) - ipv4Number(b));
  const other = [...list].filter((a) => !DOTTED_RE.test(a)).sort();
  return [...valid, ...other];
}

/**
 * The addresses of an answer that may be blocked: plain dotted IPv4 (never a range or anything else), not in a range
 * `HLG-FWD` already drops (0.0.0.0/8, 127/8, the private ranges … — a private answer is a router answering its own name
 * inside the LAN), not in the workspace subnet pool (the host's own bridges), not one of `neverBlock` (`docker.dns`).
 * Both lists sorted, without duplicates.
 */
export function sanitizeResolved(addrs: readonly string[], subnetPool: string, neverBlock: readonly string[] = []): { kept: string[]; dropped: string[] } {
  const pool = /^([0-9.]+)\/(\d{1,2})$/.exec(subnetPool);
  const poolBase = pool && DOTTED_RE.test(pool[1]) ? ipv4Number(pool[1]) : null;
  const poolBits = pool ? Number(pool[2]) : 32;
  const never = new Set(neverBlock);
  const kept = new Set<string>();
  const dropped = new Set<string>();
  for (const a of addrs) {
    const s = typeof a === 'string' ? a : String(a);
    if (!DOTTED_RE.test(s)) {
      dropped.add(s);
      continue;
    }
    const n = ipv4Number(s);
    if (isCoveredByBlockedRanges(`${s}/32`) || never.has(s) || (poolBase !== null && poolBits <= 32 && inRange(n, poolBase, poolBits))) dropped.add(s);
    else kept.add(s);
  }
  return { kept: sortAddresses(kept), dropped: sortAddresses(dropped) };
}

/** One lookup's answer; `partialError`: a resolver that failed while another answered. */
export type LookupAnswer = { kind: 'ok'; addresses: string[]; partialError?: string } | { kind: 'none'; code: string } | { kind: 'failed'; error: string };

/**
 * The answers of several resolvers for one name, as one (pure): any answer with records counts — the union, sorted —
 * with the resolvers that failed meanwhile named (`partialError`); else a failure (the addresses are held); else no
 * record. One resolver: its answer as it is.
 */
export function combineAnswers(list: readonly { via: string; answer: LookupAnswer }[]): LookupAnswer {
  if (list.length === 1) return list[0].answer;
  const failures = list.flatMap((x) => (x.answer.kind === 'failed' ? [`via ${x.via}: ${x.answer.error}`] : []));
  const oks = list.flatMap((x) => (x.answer.kind === 'ok' ? [x.answer] : []));
  if (oks.length > 0) {
    const all = new Set<string>();
    for (const a of oks) for (const addr of a.addresses) all.add(addr);
    return { kind: 'ok', addresses: sortAddresses(all), ...(failures.length > 0 ? { partialError: failures.join('; ').slice(0, 200) } : {}) };
  }
  if (failures.length > 0) return { kind: 'failed', error: failures.join('; ').slice(0, 200) };
  const none = list.find((x) => x.answer.kind === 'none')?.answer;
  return none ?? { kind: 'none', code: 'ENOTFOUND' };
}

/** A resolver's rejection: NXDOMAIN / NODATA are "no record", anything else a failed lookup. */
export function classifyLookupError(e: unknown): LookupAnswer {
  const code = (e as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && NO_RECORD_CODES.has(code)) return { kind: 'none', code };
  const message = e instanceof Error ? e.message : String(e);
  const text = typeof code === 'string' && !message.includes(code) ? `${code}: ${message}` : message;
  return { kind: 'failed', error: text.replace(/\s+/g, ' ').trim().slice(0, 200) || 'the lookup failed' };
}

export interface HostState {
  /** Dotted IPv4, sorted: what is blocked now. */
  addresses: string[];
  status: BlockedHostRow['status'];
  /** The last answer with an address that may be blocked (ms), null when there never was one. */
  resolvedAt: number | null;
  checkedAt: number | null;
  /** When each address was last in an answer (ms); absent: `resolvedAt` (a state from before it was kept). */
  seen?: Record<string, number>;
  error?: string;
  ignored?: string[];
  capped?: string[];
}

const pick = (seen: Record<string, number> | undefined, addresses: readonly string[]) => (seen ? Object.fromEntries(addresses.flatMap((a) => (seen[a] !== undefined ? [[a, seen[a]]] : []))) : undefined);

/** One lookup's effect on a name (pure). `neverBlock`: `docker.dns`. */
export function nextHostState(prev: HostState, answer: LookupAnswer, now: number, subnetPool: string, neverBlock: readonly string[] = []): HostState {
  // no record: the last usable answer's addresses stay until they are 24 h old — a passing NXDOMAIN opens nothing
  const noRecord = (error: string, extra: Partial<HostState> = {}): HostState => {
    const hold = prev.resolvedAt !== null && now - prev.resolvedAt < BLOCKED_HOST_HOLD_MS;
    const seen = hold ? pick(prev.seen, prev.addresses) : undefined;
    return { addresses: hold ? [...prev.addresses] : [], status: 'none', resolvedAt: prev.resolvedAt, checkedAt: now, ...(seen ? { seen } : {}), error, ...extra };
  };
  if (answer.kind === 'ok') {
    const { kept, dropped } = sanitizeResolved(answer.addresses, subnetPool, neverBlock);
    const ignored = dropped.length > 0 ? { ignored: dropped } : {};
    // nothing that may be blocked (0.0.0.0, 127.0.0.1, a private address: a host parked offline) is no record, never an unblock
    if (kept.length === 0) return noRecord(`no address that may be blocked${dropped.length > 0 ? ` (${dropped.join(', ')})` : ''}`, ignored);
    const capped = kept.slice(MAX_ADDRESSES_PER_HOST);
    const lastSeen = (a: string) => prev.seen?.[a] ?? prev.resolvedAt ?? Number.NEGATIVE_INFINITY;
    // the answer first; then addresses of earlier answers seen in the last 10 min (newest first) while there is room
    const recent = prev.addresses.filter((a) => !kept.includes(a) && now - lastSeen(a) < BLOCKED_HOST_RECENT_MS).sort((a, b) => lastSeen(b) - lastSeen(a) || ipv4Number(a) - ipv4Number(b));
    const held = [...kept, ...recent].slice(0, MAX_ADDRESSES_PER_HOST);
    const seen = Object.fromEntries(sortAddresses(held).map((a) => [a, kept.includes(a) ? now : lastSeen(a)]));
    return {
      addresses: sortAddresses(held),
      status: 'ok',
      resolvedAt: now,
      checkedAt: now,
      seen,
      ...ignored,
      ...(capped.length > 0 ? { capped } : {}),
      ...(answer.partialError ? { error: answer.partialError } : {}),
    };
  }
  if (answer.kind === 'none') return noRecord(answer.code);
  // fail closed: a failed lookup never removes an address, however long it lasts
  const seen = pick(prev.seen, prev.addresses);
  return { addresses: [...prev.addresses], status: 'failed', resolvedAt: prev.resolvedAt, checkedAt: now, ...(seen ? { seen } : {}), error: answer.error };
}

/** Failed lookups have held the addresses for 24 h or more (still blocked; doctor warns). */
export function isStale(s: HostState, now: number): boolean {
  return s.status === 'failed' && s.addresses.length > 0 && (s.resolvedAt === null || now - s.resolvedAt >= BLOCKED_HOST_HOLD_MS);
}

export interface BlockedHostsOptions {
  /** `firewall.extra_blocked_hosts`, normalized. */
  names: readonly string[];
  /** `docker.subnet_pool`: never blocked. */
  subnetPool: string;
  /** The host's resolver: IPv4 A records of an absolute name (`name.`), CNAMEs followed; rejects with the resolver's code. */
  resolve4: Resolve4;
  /** Asked too (`docker.dns`, each on its own: what a workspace gets); any answer counts. */
  extraResolvers?: readonly { via: string; resolve4: Resolve4 }[];
  /** Never blocked (`docker.dns`). */
  neverBlock?: readonly string[];
  /** `<dirname(store.images)>/wsd-blocked-hosts.json`. */
  stateFile: string;
  clock: Clock;
  log?: (line: string) => void;
  /** One lookup's bound (default `LOOKUP_TIMEOUT_MS`). */
  timeoutMs?: number;
}

export interface BlockedHosts {
  /** Read the last-known set (a missing file is none; a damaged one is logged and ignored). Idempotent. */
  load(): Promise<void>;
  /** Look every name up (in parallel, each bounded); never throws. Single flight. */
  refresh(): Promise<void>;
  /** Every address to drop now (dotted IPv4, sorted, unique). */
  addresses(): string[];
  /** One row per configured name, in the configured order. */
  report(): BlockedHostRow[];
}

const STATUSES: readonly BlockedHostRow['status'][] = ['ok', 'none', 'failed', 'pending'];
const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
const parseTime = (v: unknown): number | null => {
  if (typeof v !== 'string') return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
};

const isIso = (v: unknown) => typeof v === 'string' && v.length <= 40 && Number.isFinite(Date.parse(v));
const isAddressList = (v: unknown): v is string[] => Array.isArray(v) && v.length <= 1024 && v.every((a) => typeof a === 'string' && DOTTED_RE.test(a));

/**
 * `firewall_check`'s `blockedHosts` as the client takes it: only rows that look like what `report()` writes (a host
 * name, dotted IPv4, a known status, ISO times or null); anything else is dropped. undefined when there is no list.
 */
export function blockedHostRowsOf(raw: unknown): BlockedHostRow[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: BlockedHostRow[] = [];
  for (const r of raw.slice(0, MAX_BLOCKED_HOSTS)) {
    if (!r || typeof r !== 'object') continue;
    const o = r as Record<string, unknown>;
    if (typeof o.name !== 'string' || normalizeBlockedHost(o.name) !== o.name || !isAddressList(o.addresses)) continue;
    if (!STATUSES.includes(o.status as BlockedHostRow['status'])) continue;
    if (!(o.resolvedAt === null || isIso(o.resolvedAt)) || !(o.checkedAt === null || isIso(o.checkedAt))) continue;
    if (o.error !== undefined && typeof o.error !== 'string') continue;
    if (o.ignored !== undefined && !(Array.isArray(o.ignored) && o.ignored.every((a) => typeof a === 'string'))) continue;
    if (o.capped !== undefined && !(Array.isArray(o.capped) && o.capped.every((a) => typeof a === 'string'))) continue;
    out.push({
      name: o.name,
      addresses: [...o.addresses],
      status: o.status as BlockedHostRow['status'],
      resolvedAt: o.resolvedAt as string | null,
      checkedAt: o.checkedAt as string | null,
      ...(typeof o.error === 'string' ? { error: o.error.slice(0, 200) } : {}),
      ...(Array.isArray(o.ignored) ? { ignored: (o.ignored as string[]).slice(0, 64).map((a) => a.slice(0, 64)) } : {}),
      ...(Array.isArray(o.capped) ? { capped: (o.capped as string[]).slice(0, 64).map((a) => a.slice(0, 64)) } : {}),
      ...(o.stale === true ? { stale: true as const } : {}),
    });
  }
  return out;
}

/**
 * A real resolver: the host's (`/etc/resolv.conf`, read again for every lookup), or `servers` only. Each try waits
 * `tryMs`; an aborted `signal` cancels the queries (c-ares would otherwise go on retrying every server).
 */
export function systemResolve4(servers?: readonly string[], tryMs = 2_000): Resolve4 {
  return (name, signal) => {
    const r = new Resolver({ timeout: tryMs, tries: 2 });
    if (servers) r.setServers([...servers]);
    signal?.addEventListener('abort', () => r.cancel(), { once: true });
    return r.resolve4(name);
  };
}

/** One resolver asked for `name`, bounded by `timeoutMs` (then its signal aborts); never throws. */
async function askOne(resolve4: Resolve4, name: string, timeoutMs: number): Promise<LookupAnswer> {
  const ac = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  try {
    const answer = await Promise.race([
      Promise.resolve().then(() => resolve4(`${name}.`, ac.signal)),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          ac.abort();
          reject(new Error(`the lookup timed out after ${timeoutMs} ms`));
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
    return { kind: 'ok', addresses: Array.isArray(answer) ? answer.map(String) : [] };
  } catch (e) {
    return classifyLookupError(e);
  } finally {
    clearTimeout(timer);
  }
}

/** `name` asked of every resolver in parallel (each bounded), as one answer (`combineAnswers`); never throws. */
export async function lookupName(name: string, resolvers: readonly { via: string; resolve4: Resolve4 }[], timeoutMs = LOOKUP_TIMEOUT_MS): Promise<LookupAnswer> {
  return combineAnswers(await Promise.all(resolvers.map(async (r) => ({ via: r.via, answer: await askOne(r.resolve4, name, timeoutMs) }))));
}

export function createBlockedHosts(o: BlockedHostsOptions): BlockedHosts {
  const log = o.log ?? (() => undefined);
  const names = [...o.names];
  const timeoutMs = o.timeoutMs ?? LOOKUP_TIMEOUT_MS;
  const states = new Map<string, HostState>(names.map((n) => [n, { addresses: [], status: 'pending', resolvedAt: null, checkedAt: null }]));
  /** Names already said to be stale (once each, until an answer comes). */
  const saidStale = new Set<string>();
  let loaded = false;
  let running: Promise<void> | null = null;
  let lastMaterial = '';
  let lastWriteAt: number | null = null;

  const material = () => JSON.stringify(names.map((n) => [n, states.get(n)!.addresses, states.get(n)!.status, states.get(n)!.error ?? null]));

  async function load(): Promise<void> {
    if (loaded || names.length === 0) {
      loaded = true;
      return;
    }
    loaded = true;
    let text: string;
    try {
      text = await fsp.readFile(o.stateFile, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log(`wsd: ${o.stateFile} is unreadable (${(e as Error).message}); the blocked hosts start from their first lookup`);
      return;
    }
    let raw: { schema?: unknown; hosts?: unknown };
    try {
      raw = JSON.parse(text) as typeof raw;
      if (raw?.schema !== 1 || !raw.hosts || typeof raw.hosts !== 'object' || Array.isArray(raw.hosts)) throw new Error('not a blocked-hosts file');
    } catch (e) {
      log(`wsd: ${path.basename(o.stateFile)} is damaged (${(e as Error).message.slice(0, 120)}); the blocked hosts start from their first lookup`);
      return;
    }
    for (const n of names) {
      const h = (raw.hosts as Record<string, unknown>)[n] as Record<string, unknown> | undefined;
      if (!h || typeof h !== 'object' || !Array.isArray(h.addresses)) continue;
      // never trust the file further than a fresh answer: the same sanitizer, at most as many addresses
      const { kept } = sanitizeResolved(h.addresses.filter((a): a is string => typeof a === 'string'), o.subnetPool, o.neverBlock);
      const addresses = kept.slice(0, 2 * MAX_ADDRESSES_PER_HOST);
      const status = STATUSES.includes(h.status as BlockedHostRow['status']) ? (h.status as BlockedHostRow['status']) : 'pending';
      const rawSeen = h.seen && typeof h.seen === 'object' && !Array.isArray(h.seen) ? (h.seen as Record<string, unknown>) : {};
      const seen = Object.fromEntries(addresses.flatMap((a) => (parseTime(rawSeen[a]) !== null ? [[a, parseTime(rawSeen[a])!]] : [])));
      states.set(n, {
        addresses,
        status,
        resolvedAt: parseTime(h.resolvedAt),
        checkedAt: parseTime(h.checkedAt),
        ...(Object.keys(seen).length > 0 ? { seen } : {}),
        ...(typeof h.error === 'string' ? { error: h.error.slice(0, 200) } : {}),
      });
    }
    lastMaterial = material();
  }

  async function persist(now: number): Promise<void> {
    const m = material();
    if (m === lastMaterial && lastWriteAt !== null && now - lastWriteAt < REWRITE_MS) return;
    const hosts: Record<string, unknown> = {};
    for (const n of names) {
      const s = states.get(n)!;
      const seen = s.seen ? Object.fromEntries(Object.entries(s.seen).map(([a, t]) => [a, iso(t)])) : undefined;
      hosts[n] = { addresses: s.addresses, status: s.status, resolvedAt: iso(s.resolvedAt), checkedAt: iso(s.checkedAt), ...(seen ? { seen } : {}), ...(s.error ? { error: s.error } : {}) };
    }
    try {
      await fsp.mkdir(path.dirname(o.stateFile), { recursive: true, mode: 0o700 });
      const tmp = `${o.stateFile}.${process.pid}.tmp`;
      await fsp.writeFile(tmp, JSON.stringify({ schema: 1, hosts }), { mode: 0o600 });
      await fsp.chmod(tmp, 0o600);
      await fsp.rename(tmp, o.stateFile);
      lastMaterial = m;
      lastWriteAt = now;
    } catch (e) {
      log(`wsd: could not write ${o.stateFile} (${(e as Error).message}); the blocked hosts stay as they are, but a restart would start from the first lookup`);
    }
  }

  const resolvers = [{ via: "the host's resolver", resolve4: o.resolve4 }, ...(o.extraResolvers ?? [])];
  const lookup = (name: string) => lookupName(name, resolvers, timeoutMs);

  function tell(name: string, prev: HostState, next: HostState, now: number): void {
    if (prev.addresses.join(',') !== next.addresses.join(',')) log(JSON.stringify({ event: 'blocked-host-changed', name, from: prev.addresses, to: next.addresses }));
    const held = next.addresses.join(', ') || 'nothing';
    if (next.status === 'failed' && prev.status !== 'failed') log(`wsd: blocked host ${name}: the lookup failed (${next.error}); wsd keeps ${held} blocked`);
    if (next.status === 'none' && (prev.status !== 'none' || prev.error !== next.error)) {
      const why = /^E[A-Z]+$/.test(next.error ?? '') ? `no address record (${next.error})` : (next.error ?? 'no address record');
      log(`wsd: blocked host ${name}: ${why}${next.addresses.length ? `; ${held} stays blocked until it is 24 h old` : '; it blocks nothing'}`);
    }
    if (next.status === 'ok' && next.error && next.error !== prev.error) log(`wsd: blocked host ${name}: ${next.error} (another resolver answered)`);
    if ((next.ignored ?? []).join() !== (prev.ignored ?? []).join() && next.ignored) {
      log(`wsd: blocked host ${name}: ignores ${next.ignored.join(', ')} (a private, loopback or bridge address — unreachable anyway —, a DNS server of the workspaces, or not an IPv4 address: never blocked here)`);
    }
    if ((next.capped ?? []).join() !== (prev.capped ?? []).join() && next.capped) {
      log(`wsd: blocked host ${name}: answers with more than ${MAX_ADDRESSES_PER_HOST} addresses; ${next.capped.join(', ')} not blocked`);
    }
    if (isStale(next, now)) {
      if (!saidStale.has(name)) log(`wsd: blocked host ${name}: no answer for 24 h; wsd still keeps ${held} blocked (a failing lookup never unblocks) — check the host's resolver`);
      saidStale.add(name);
    } else saidStale.delete(name);
  }

  async function refreshOnce(): Promise<void> {
    if (!loaded) await load();
    if (names.length === 0) return;
    const answers = await Promise.all(names.map((n) => lookup(n)));
    const now = o.clock.now();
    names.forEach((n, i) => {
      const prev = states.get(n)!;
      const next = nextHostState(prev, answers[i], now, o.subnetPool, o.neverBlock);
      tell(n, prev, next, now);
      states.set(n, next);
    });
    await persist(now);
  }

  return {
    load,
    refresh() {
      running ??= refreshOnce()
        .catch((e: unknown) => log(`wsd: the blocked hosts could not be looked up: ${(e as Error).message}`))
        .finally(() => {
          running = null;
        });
      return running;
    },
    addresses() {
      const all = new Set<string>();
      for (const s of states.values()) for (const a of s.addresses) all.add(a);
      return sortAddresses(all);
    },
    report() {
      const now = o.clock.now();
      return names.map((n): BlockedHostRow => {
        const s = states.get(n)!;
        return {
          name: n,
          addresses: [...s.addresses],
          status: s.status,
          resolvedAt: iso(s.resolvedAt),
          checkedAt: iso(s.checkedAt),
          ...(s.error !== undefined ? { error: s.error } : {}),
          ...(s.ignored ? { ignored: [...s.ignored] } : {}),
          ...(s.capped ? { capped: [...s.capped] } : {}),
          ...(isStale(s, now) ? { stale: true as const } : {}),
        };
      });
    },
  };
}
