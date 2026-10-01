/**
 * Revocation (spec §13.3): when the ACL stops listing a user — or the operator runs `halugraph-cloud users revoke
 * <login>` — then within 15 s their sessions end (reason `revoked`: the gateway closes their WebSockets with 4403 and
 * drops their GitHub tokens through `SessionStore.onEnded`) and their workspace is stopped (`workspaces.stop(id,
 * 'acl')`), so no background process outlives the revocation. Their data stays.
 *
 * * `startRevocation(deps)` subscribes to ACL changes (the ACL source notices an edit within 10 s) and sweeps every
 *   5 s: every profile is decided against the **last valid** ACL — an invalid ACL revokes nobody, existing sessions
 *   keep the last valid one — and a denied user with sessions or a workspace that is not stopped is revoked and
 *   audited. Ending access is never refused: an audit failure is logged instead.
 * * **Sessions first, stops side by side** (round 4): a sweep first ends the sessions of every denied id (markers,
 *   ACL removals, bad profiles), then starts their workspace stops **concurrently**, with at most one stop in flight
 *   per id (an id whose stop is still in flight is skipped, never stopped twice at once), and waits for them at most
 *   `stopWaitMs` (3 s). So one stop that hangs (a stuck container: the wsd client waits up to 5 min) never delays
 *   anyone else's revocation past §13.3's 15 s; a stop that ends after the sweep stopped waiting is reported by the
 *   next sweep.
 * * **A stop counts only when wsd confirmed it.** A workspace that is running, starting, still stopping, or whose stop
 *   failed (`failed` / `stop-failed`) is stopped again by every sweep (unless its stop is in flight); the audit says
 *   `workspace stop failed, retrying` (once) until a stop succeeds, then `workspace stopped`.
 * * **Bad profiles** (unreadable, damaged, newer schema; `users.ts`) never stop the sweep: such a user is treated as
 *   denied by id — sessions ended, workspace stopped — and the problem is logged once.
 * * The host CLI never touches sessions (the gateway is their only writer); it leaves markers in
 *   `data_dir/gateway/revocations/` that the next sweep applies (also at the next gateway start):
 *   * `<id>.json` (`revoke`): a **standing denial** until the ACL file changes (its SHA-256 differs from the one when
 *     the marker was applied; an ACL that cannot be read changes nothing) — works while the ACL is invalid, too.
 *     Every sweep hands the standing markers to the ACL source (`setRevocations`), so every decision of the gateway
 *     (logins, requests, WebSocket rechecks, the workspace manager's limits and starts) denies the id, and every
 *     sweep ends the id's sessions and stops its workspace again — a restart or a login that was in flight when the
 *     marker was written cannot bring access back. The sweep removes a marker the ACL has outlived.
 *   * `<id>.rebind.json` (`users rebind <login>`): ends the old owner's sessions once (their login was parked),
 *     never blocks; a separate file, so a rebind never replaces a revoke of the same id.
 * * About once an hour the sweep also ends expired sessions (`SessionStore.sweepExpired`; audited as
 *   `session-ended: expired` through `onEnded`), so an abandoned session's file does not stay forever.
 * * The same sweep writes the host CLI's audit records (`hostAudit.ts`: `users retire`) into the audit log, so the
 *   HMAC chain keeps one writer.
 * * Audit (spec §13.10): `revoked` (an ACL removal, reason `<code>: …`; a `users revoke`, reason
 *   `halugraph-cloud users revoke: …`), `session-ended` (reason `rebind: …`), and the ACL loads themselves
 *   (`acl-loaded` with SHA-256 and entry count, `acl-invalid` with the error).
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { CloudWorkspace } from '../../shared/cloudApi';
import type { AclLoad, AclSource, Clock, GatewayDeps, SessionStore, UserProfile, UserStore } from '../contracts';
import { decideAcl, revocationStands, type StandingRevocation } from './acl';
import type { IdentityAuditEntry } from './audit';
import { ensurePrivateDir, errCode, readIfExists, removeIfExists, writeFileAtomic, type Owner } from './files';
import { drainHostAudit } from './hostAudit';
import { realTimers, type Timers } from './timers';

export const REVOCATION_SWEEP_MS = 5_000;
/** How long a sweep waits for the stops it started before it reports and ends (the rest: the next sweep). */
export const REVOCATION_STOP_WAIT_MS = 3_000;
export const SESSION_EXPIRY_SWEEP_MS = 3_600_000;

export interface RevocationMarker {
  schema: 1;
  id: number;
  login: string;
  kind: 'revoke' | 'rebind';
  requestedAt: string;
  handledAt?: string;
  /** SHA-256 of the ACL file when the gateway applied the marker (null: none could be read). */
  aclSha256?: string | null;
}

type MarkerKind = RevocationMarker['kind'];
const isId = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
export const revocationsDir = (dataDir: string) => path.join(dataDir, 'gateway', 'revocations');
const markerFile = (dataDir: string, id: number, kind: MarkerKind) => path.join(revocationsDir(dataDir), kind === 'revoke' ? `${id}.json` : `${id}.rebind.json`);

/** Leave a marker for the gateway (the host CLI). A rebind never replaces a revoke of the same id (separate files). */
export async function requestRevocation(dataDir: string, r: { id: number; login: string; kind: MarkerKind }, clock: Clock, owner?: Owner | null): Promise<void> {
  if (!isId(r.id)) throw new Error(`invalid GitHub id ${r.id}`);
  const m: RevocationMarker = { schema: 1, id: r.id, login: r.login, kind: r.kind, requestedAt: new Date(clock.now()).toISOString() };
  await ensurePrivateDir(revocationsDir(dataDir), owner);
  await writeFileAtomic(markerFile(dataDir, r.id, r.kind), JSON.stringify(m) + '\n', { owner });
}

function parseMarker(raw: unknown): RevocationMarker | null {
  if (!raw || typeof raw !== 'object') return null;
  const m = raw as RevocationMarker;
  if (m.schema !== 1 || !isId(m.id) || typeof m.login !== 'string' || (m.kind !== 'revoke' && m.kind !== 'rebind') || typeof m.requestedAt !== 'string') return null;
  return m;
}

async function readMarkerFile(file: string): Promise<RevocationMarker | null> {
  const buf = await readIfExists(file);
  if (!buf) return null;
  try {
    return parseMarker(JSON.parse(buf.toString('utf8')));
  } catch {
    return null;
  }
}

/** The `revoke` (default) or `rebind` marker of `id`, or null. */
export async function readRevocation(dataDir: string, id: number, kind: MarkerKind = 'revoke'): Promise<RevocationMarker | null> {
  if (!isId(id)) return null;
  const m = await readMarkerFile(markerFile(dataDir, id, kind));
  return m && m.kind === kind && m.id === id ? m : null;
}

const standingOf = (m: RevocationMarker): StandingRevocation => ({ handled: m.handledAt !== undefined, aclSha256: m.aclSha256 ?? null });

/**
 * Whether a revoke marker blocks a login of `id` against the ACL file with `aclSha256` (undefined: it cannot be read,
 * which changes nothing). A marker the ACL has outlived (another SHA-256) is removed.
 */
export async function revocationBlocksLogin(dataDir: string, id: number, aclSha256: string | undefined): Promise<boolean> {
  const m = await readRevocation(dataDir, id);
  if (!m) return false;
  if (revocationStands(standingOf(m), aclSha256)) return true;
  await removeIfExists(markerFile(dataDir, id, 'revoke'));
  return false;
}

interface MarkerAt {
  marker: RevocationMarker;
  file: string;
}

async function listMarkers(dataDir: string): Promise<{ revokes: MarkerAt[]; rebinds: MarkerAt[] }> {
  let names: string[];
  try {
    names = await fsp.readdir(revocationsDir(dataDir));
  } catch (e) {
    if (errCode(e) === 'ENOENT') return { revokes: [], rebinds: [] };
    throw e;
  }
  const revokes: MarkerAt[] = [];
  const rebinds: MarkerAt[] = [];
  for (const n of names.sort()) {
    const m = /^([1-9][0-9]{0,15})(\.rebind)?\.json$/.exec(n);
    if (!m) continue;
    const file = path.join(revocationsDir(dataDir), n);
    const marker = await readMarkerFile(file);
    if (!marker || marker.id !== Number(m[1])) continue;
    // `<id>.json` holding a rebind was written by an older CLI: applied (and removed) as a rebind
    if (marker.kind === 'rebind') rebinds.push({ marker, file });
    else if (!m[2]) revokes.push({ marker, file });
  }
  return { revokes, rebinds };
}

export type RevocationDeps = Pick<GatewayDeps, 'config' | 'acl' | 'users' | 'sessions' | 'workspaces' | 'audit' | 'clock' | 'log'> & {
  intervalMs?: number;
  /** How long a sweep waits for its stops (default `REVOCATION_STOP_WAIT_MS`; wall time). */
  stopWaitMs?: number;
  timers?: Timers;
  owner?: Owner | null;
};

export type RevocationHandle = (() => void) & {
  /** Resolves when no sweep is running (tests). */
  idle(): Promise<void>;
  /** Sweep now (also what the interval does). */
  sweepNow(): Promise<void>;
};

/** What the identity stores of this area offer beyond the contracts (a stand-in store may lack them). */
type AclExtras = AclSource & { setRevocations?(m: ReadonlyMap<number, StandingRevocation>): void };
type SessionExtras = SessionStore & { usersWithSessions?(): Promise<Set<number>>; sweepExpired?(): Promise<number> };
type ProfileProblemLike = { id: number; file: string; kind: string; message: string };
type UserExtras = UserStore & { scan?(): Promise<{ profiles: UserProfile[]; problems: ProfileProblemLike[] }> };

type StopOutcome = 'none' | 'stopped' | 'failed' | 'pending';

/** A workspace that may still run processes: running, starting, stopping, or a stop that failed. */
function needsStop(w: CloudWorkspace): boolean {
  return w.status === 'running' || w.status === 'starting' || w.status === 'stopping' || (w.status === 'failed' && w.reason === 'stop-failed');
}

/** A denied id of one sweep: who it is, and how its outcome is audited. */
interface Target {
  id: number;
  who: string;
  /** Audit (or record) the outcome: sessions ended, and the workspace text (null: nothing new). */
  report(n: number, ws: string | null): Promise<void>;
}

interface StopTask {
  done: boolean;
  outcome: StopOutcome;
  promise: Promise<void>;
}

export function startRevocation(deps: RevocationDeps): RevocationHandle {
  const timers = deps.timers ?? realTimers;
  const dataDir = deps.config.dataDir;
  const acl = deps.acl as AclExtras;
  const sessions = deps.sessions as SessionExtras;
  const users = deps.users as UserExtras;
  const stopWaitMs = deps.stopWaitMs ?? REVOCATION_STOP_WAIT_MS;
  let running: Promise<void> | null = null;
  let again = false;
  let stopped = false;
  let lastExpirySweep = Number.NEGATIVE_INFINITY;
  /** Ids whose last stop failed ("stop failed, retrying" is audited once). */
  const stopFailing = new Set<number>();
  /** The revocation's stop per id: in flight (`done` false), or ended and not reported yet. */
  const stops = new Map<number, StopTask>();
  /** Bad profiles already logged: file → message. */
  const badReported = new Map<string, string>();

  const audit = async (entry: IdentityAuditEntry) => {
    try {
      await deps.audit.write(entry);
    } catch (e) {
      deps.log(`revocation: audit failed (${(e as Error).message}); the action went ahead`);
    }
  };

  /** Stop the workspace when it may still run; the outcome as wsd confirmed it. */
  async function stopForRevocation(id: number, who: string): Promise<StopOutcome> {
    if (!needsStop(deps.workspaces.status(id))) return 'none';
    try {
      await deps.workspaces.stop(id, 'acl');
    } catch (e) {
      deps.log(`revocation: ${who} failed, retrying: ${(e as Error).message}`);
      return 'failed';
    }
    const after = deps.workspaces.status(id);
    if (after.status === 'failed' && after.reason === 'stop-failed') {
      deps.log(`revocation: the workspace of ${who} could not be stopped, retrying`);
      return 'failed';
    }
    return needsStop(after) ? 'pending' : 'stopped';
  }

  /** Start a stop of `id` unless one is in flight or nothing may run; → the new task, or null. */
  function beginStop(id: number, who: string): StopTask | null {
    const cur = stops.get(id);
    if (cur && !cur.done) return null;
    if (!needsStop(deps.workspaces.status(id))) return null;
    const task: StopTask = { done: false, outcome: 'pending', promise: Promise.resolve() };
    task.promise = stopForRevocation(id, who)
      .then(
        (o) => {
          task.outcome = o;
        },
        (e: unknown) => {
          deps.log(`revocation: ${who} failed, retrying: ${(e as Error).message}`);
          task.outcome = 'failed';
        },
      )
      .finally(() => {
        task.done = true;
      });
    stops.set(id, task);
    return task;
  }

  /** The outcome of the id's last stop when it ended (taken: reported once), else null. */
  function takeOutcome(id: number): StopOutcome | null {
    const t = stops.get(id);
    if (!t || !t.done) return null;
    stops.delete(id);
    return t.outcome;
  }

  /** The audit text for a stop outcome; null when there is nothing new to say. */
  function stopText(id: number, outcome: StopOutcome): string | null {
    if (outcome === 'stopped') {
      stopFailing.delete(id);
      return ', workspace stopped';
    }
    if (outcome === 'failed') {
      if (stopFailing.has(id)) return null;
      stopFailing.add(id);
      return ', workspace stop failed, retrying';
    }
    return null;
  }

  /** A promise that resolves after `ms` of wall time (unref'd), and its cancel. */
  function wait(ms: number): { done: Promise<void>; cancel: () => void } {
    let t: NodeJS.Timeout | undefined;
    const done = new Promise<void>((r) => {
      t = setTimeout(r, ms);
      t.unref();
    });
    return { done, cancel: () => clearTimeout(t) };
  }

  /**
   * Cut the targets off: first every id's sessions, then their stops side by side (one in flight per id), waited for
   * at most `stopWaitMs`; then each target's outcome is reported.
   */
  async function cutOffAll(targets: Target[], active: Set<number> | null): Promise<void> {
    const ended = new Map<number, number>();
    for (const t of targets) {
      try {
        ended.set(t.id, active && !active.has(t.id) ? 0 : await sessions.endAllFor(t.id, 'revoked'));
      } catch (e) {
        deps.log(`revocation: the sessions of ${t.who} could not be ended, retrying: ${(e as Error).message}`);
      }
    }
    const earlier = new Map<number, StopOutcome>();
    const started: StopTask[] = [];
    for (const t of targets) {
      const prev = takeOutcome(t.id);
      if (prev !== null) earlier.set(t.id, prev);
      try {
        const task = beginStop(t.id, t.who);
        if (task) started.push(task);
      } catch (e) {
        deps.log(`revocation: the workspace of ${t.who} could not be stopped, retrying: ${(e as Error).message}`);
      }
    }
    if (started.length > 0) {
      const timer = wait(stopWaitMs);
      await Promise.race([Promise.all(started.map((x) => x.promise)), timer.done]);
      timer.cancel();
    }
    for (const t of targets) {
      const outcome = takeOutcome(t.id) ?? earlier.get(t.id) ?? 'none';
      // an earlier failure is reported (once) even when the retry is still in flight
      const ws = stopText(t.id, outcome === 'pending' || outcome === 'none' ? (earlier.get(t.id) ?? outcome) : outcome);
      if (!ended.has(t.id) && ws === null) continue;
      try {
        await t.report(ended.get(t.id) ?? 0, ws);
      } catch (e) {
        deps.log(`revocation: ${t.who} failed, retrying: ${(e as Error).message}`);
      }
    }
    // an ended stop of an id no longer denied is not reported
    const wanted = new Set(targets.map((t) => t.id));
    for (const [id, task] of stops) if (task.done && !wanted.has(id)) stops.delete(id);
  }

  /** `users revoke` markers: standing denials (see the module header); → the ids they cover and their targets. */
  async function revokeTargets(revokes: MarkerAt[]): Promise<{ ids: Set<number>; targets: Target[] }> {
    const curSha = deps.acl.current().sha256;
    const standing = new Map<number, StandingRevocation>();
    const live: MarkerAt[] = [];
    for (const r of revokes) {
      if (revocationStands(standingOf(r.marker), curSha)) {
        standing.set(r.marker.id, standingOf(r.marker));
        live.push(r);
      } else await removeIfExists(r.file).catch((e: unknown) => deps.log(`revocation: cannot remove ${r.file}: ${(e as Error).message}`));
    }
    // first: from now on every decision denies these ids (a start or a login in flight is refused)
    acl.setRevocations?.(standing);
    const targets: Target[] = live.map(({ marker: m, file }) => ({
      id: m.id,
      who: `${m.login} (${m.id})`,
      async report(n, ws) {
        if (!m.handledAt) {
          const handled: RevocationMarker = { ...m, handledAt: new Date(deps.clock.now()).toISOString(), aclSha256: curSha ?? null };
          await writeFileAtomic(file, JSON.stringify(handled) + '\n', { owner: deps.owner });
          await audit({ event: 'revoked', actor: null, target: `${m.login} (${m.id})`, result: 'ok', reason: `halugraph-cloud users revoke: ${n} session(s) ended${ws ?? ''}` });
        } else if (n > 0 || ws !== null)
          await audit({
            event: 'revoked',
            actor: null,
            target: `${m.login} (${m.id})`,
            result: 'ok',
            reason: `halugraph-cloud users revoke (still in force): ${n} session(s) ended${ws ?? ''}`,
          });
      },
    }));
    return { ids: new Set(standing.keys()), targets };
  }

  async function applyRebinds(rebinds: MarkerAt[]): Promise<void> {
    for (const { marker: m, file } of rebinds) {
      try {
        const n = await sessions.endAllFor(m.id, 'revoked');
        await removeIfExists(file);
        await audit({ event: 'session-ended', actor: null, target: `${m.login} (${m.id})`, result: 'ok', reason: `rebind: halugraph-cloud users rebind: ${n} session(s) ended` });
      } catch (e) {
        deps.log(`revocation: rebind of ${m.id} failed, retrying: ${(e as Error).message}`);
      }
    }
  }

  /** A target denied by the ACL (or by a profile that cannot be used): audited when something happened. */
  const aclTarget = (id: number, who: string, code: string): Target => ({
    id,
    who,
    async report(n, ws) {
      if (n > 0 || ws !== null) await audit({ event: 'revoked', actor: null, target: who, result: 'ok', reason: `${code}: ${n} session(s) ended${ws ?? ''}` });
    },
  });

  async function aclTargets(skip: Set<number>): Promise<Target[]> {
    const lv = deps.acl.lastValid();
    if (!lv) return [];
    let profiles: UserProfile[];
    let problems: ProfileProblemLike[] = [];
    if (users.scan) ({ profiles, problems } = await users.scan());
    else profiles = await deps.users.list();
    const targets: Target[] = [];
    for (const p of profiles) {
      if (skip.has(p.id)) continue;
      const d = decideAcl(lv.acl, { id: p.id, login: p.login }, deps.config);
      if (!d.allowed) targets.push(aclTarget(p.id, `${p.login} (${p.id})`, d.code));
    }
    const now = new Set(problems.map((p) => p.file));
    for (const f of [...badReported.keys()]) if (!now.has(f)) badReported.delete(f);
    for (const p of problems) {
      if (badReported.get(p.file) !== p.message) {
        badReported.set(p.file, p.message);
        deps.log(`revocation: the profile ${p.file} cannot be used (${p.kind}); its user ${p.id} is treated as denied: ${p.message}`);
      }
      if (!skip.has(p.id)) targets.push(aclTarget(p.id, `(${p.id})`, `cloud-acl-denied: the profile cannot be used (${p.kind})`));
    }
    return targets;
  }

  async function sweepOnce(): Promise<void> {
    const step = async (what: string, fn: () => Promise<void>) => {
      try {
        await fn();
      } catch (e) {
        deps.log(`revocation: sweep failed (${what}): ${(e as Error).message}`);
      }
    };
    let active: Set<number> | null = null;
    await step('sessions', async () => {
      active = sessions.usersWithSessions ? await sessions.usersWithSessions() : null;
    });
    let skip = new Set<number>();
    const targets: Target[] = [];
    await step('markers', async () => {
      const { revokes, rebinds } = await listMarkers(dataDir);
      const r = await revokeTargets(revokes);
      skip = r.ids;
      targets.push(...r.targets);
      await applyRebinds(rebinds);
    });
    await step('acl', async () => {
      targets.push(...(await aclTargets(skip)));
    });
    await step('cut off', () => cutOffAll(targets, active));
    const now = deps.clock.now();
    if (sessions.sweepExpired && now - lastExpirySweep >= SESSION_EXPIRY_SWEEP_MS) {
      lastExpirySweep = now;
      await step('expired sessions', async () => {
        await sessions.sweepExpired!();
      });
    }
  }

  function sweepNow(): Promise<void> {
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      do {
        again = false;
        await sweepOnce();
        await drainHostAudit({ dataDir, audit: deps.audit, clock: deps.clock, log: deps.log }).catch((e: unknown) =>
          deps.log(`revocation: the host CLI's audit records could not be read: ${(e as Error).message}`),
        );
      } while (again && !stopped);
    })().finally(() => {
      running = null;
    });
    return running;
  }
  const auditLoad = (load: AclLoad, why: string) =>
    audit(
      load.ok
        ? { event: 'acl-loaded', actor: null, target: deps.config.aclPath, result: 'ok', reason: `${why}: sha256 ${load.sha256}, ${load.acl.users.length} entries` }
        : { event: 'acl-invalid', actor: null, target: deps.config.aclPath, result: 'failed', reason: `${why}: sha256 ${load.sha256 ?? 'none'}: ${load.error}` },
    );

  const pending = new Set<Promise<void>>();
  const track = (p: Promise<void>) => {
    pending.add(p);
    void p.finally(() => pending.delete(p));
  };
  const unsubscribe = deps.acl.onChange((load) => {
    track(auditLoad(load, 'changed').then(() => sweepNow()));
  });
  track(auditLoad(deps.acl.current(), 'at start').then(() => sweepNow()));
  const handle = timers.setInterval(() => sweepNow(), deps.intervalMs ?? REVOCATION_SWEEP_MS);

  const stop = (() => {
    stopped = true;
    unsubscribe();
    timers.clearInterval(handle);
  }) as RevocationHandle;
  stop.sweepNow = sweepNow;
  stop.idle = async () => {
    while (pending.size > 0 || running) await Promise.all([...pending, running]);
  };
  return stop;
}
