/**
 * Revocation (spec §13.3): when the ACL stops listing a user — or the operator runs `halugraph-cloud users revoke
 * <login>` — then within 15 s their sessions end (reason `revoked`: the gateway closes their WebSockets with 4403 and
 * drops their GitHub tokens through `SessionStore.onEnded`) and their workspace is stopped (`workspaces.stop(id,
 * 'acl')`), so no background process outlives the revocation. Their data stays.
 *
 * * `startRevocation(deps)` subscribes to ACL changes (the ACL source notices an edit within 10 s) and sweeps every
 *   5 s: every profile is decided against the **last valid** ACL — an invalid ACL revokes nobody, existing sessions
 *   keep the last valid one — and a denied user with sessions or a running workspace is revoked and audited. A stop
 *   that failed is retried by the next sweep. Ending access is never refused: an audit failure is logged instead.
 * * The host CLI never touches sessions (the gateway is their only writer); it leaves a marker
 *   `data_dir/gateway/revocations/<id>.json` that the next sweep applies (also at the next gateway start):
 *   * `revoke`: ends sessions, stops the workspace, and blocks new logins of that id until the ACL file changes
 *     (its SHA-256 differs from the one when the marker was applied) — works while the ACL is invalid, too;
 *   * `rebind` (`users rebind <login>`): ends the old owner's sessions (their login was parked), never blocks.
 * * The ACL change itself is audited (`acl loaded` with SHA-256 and entry count, `acl invalid` with the error).
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { AclLoad, Clock, GatewayDeps } from '../contracts';
import { decideAcl } from './acl';
import { ensurePrivateDir, errCode, readIfExists, removeIfExists, writeFileAtomic, type Owner } from './files';
import { realTimers, type Timers } from './timers';

export const REVOCATION_SWEEP_MS = 5_000;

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

const isId = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
export const revocationsDir = (dataDir: string) => path.join(dataDir, 'gateway', 'revocations');
const markerFile = (dataDir: string, id: number) => path.join(revocationsDir(dataDir), `${id}.json`);

/** Leave a marker for the gateway (the host CLI). */
export async function requestRevocation(dataDir: string, r: { id: number; login: string; kind: 'revoke' | 'rebind' }, clock: Clock, owner?: Owner | null): Promise<void> {
  if (!isId(r.id)) throw new Error(`invalid GitHub id ${r.id}`);
  const m: RevocationMarker = { schema: 1, id: r.id, login: r.login, kind: r.kind, requestedAt: new Date(clock.now()).toISOString() };
  await ensurePrivateDir(revocationsDir(dataDir), owner);
  await writeFileAtomic(markerFile(dataDir, r.id), JSON.stringify(m) + '\n', { owner });
}

function parseMarker(raw: unknown): RevocationMarker | null {
  if (!raw || typeof raw !== 'object') return null;
  const m = raw as RevocationMarker;
  if (m.schema !== 1 || !isId(m.id) || typeof m.login !== 'string' || (m.kind !== 'revoke' && m.kind !== 'rebind') || typeof m.requestedAt !== 'string') return null;
  return m;
}

export async function readRevocation(dataDir: string, id: number): Promise<RevocationMarker | null> {
  if (!isId(id)) return null;
  const buf = await readIfExists(markerFile(dataDir, id));
  if (!buf) return null;
  try {
    return parseMarker(JSON.parse(buf.toString('utf8')));
  } catch {
    return null;
  }
}

/**
 * Whether a revoke marker blocks a login of `id` against the ACL file with `aclSha256`. A marker the ACL has
 * outlived (another SHA-256) is removed.
 */
export async function revocationBlocksLogin(dataDir: string, id: number, aclSha256: string | undefined): Promise<boolean> {
  const m = await readRevocation(dataDir, id);
  if (!m || m.kind !== 'revoke') return false;
  if (!m.handledAt) return true;
  if ((m.aclSha256 ?? null) === (aclSha256 ?? null)) return true;
  await removeIfExists(markerFile(dataDir, id));
  return false;
}

async function listMarkers(dataDir: string): Promise<RevocationMarker[]> {
  let names: string[];
  try {
    names = await fsp.readdir(revocationsDir(dataDir));
  } catch (e) {
    if (errCode(e) === 'ENOENT') return [];
    throw e;
  }
  const out: RevocationMarker[] = [];
  for (const n of names) {
    const m = /^([1-9][0-9]{0,15})\.json$/.exec(n);
    if (!m) continue;
    const r = await readRevocation(dataDir, Number(m[1]));
    if (r) out.push(r);
  }
  return out;
}

export type RevocationDeps = Pick<GatewayDeps, 'config' | 'acl' | 'users' | 'sessions' | 'workspaces' | 'audit' | 'clock' | 'log'> & {
  intervalMs?: number;
  timers?: Timers;
  owner?: Owner | null;
};

export type RevocationHandle = (() => void) & {
  /** Resolves when no sweep is running (tests). */
  idle(): Promise<void>;
  /** Sweep now (also what the interval does). */
  sweepNow(): Promise<void>;
};

export function startRevocation(deps: RevocationDeps): RevocationHandle {
  const timers = deps.timers ?? realTimers;
  const dataDir = deps.config.dataDir;
  let running: Promise<void> | null = null;
  let again = false;
  let stopped = false;

  const audit = async (entry: Parameters<GatewayDeps['audit']['write']>[0]) => {
    try {
      await deps.audit.write(entry);
    } catch (e) {
      deps.log(`revocation: audit failed (${(e as Error).message}); the action went ahead`);
    }
  };

  async function stopIfRunning(id: number): Promise<boolean> {
    const st = deps.workspaces.status(id).status;
    if (st !== 'running' && st !== 'starting') return false;
    await deps.workspaces.stop(id, 'acl');
    return true;
  }

  async function applyMarkers(): Promise<void> {
    for (const m of await listMarkers(dataDir)) {
      if (m.handledAt) continue;
      try {
        const n = await deps.sessions.endAllFor(m.id, 'revoked');
        const ws = m.kind === 'revoke' ? await stopIfRunning(m.id) : false;
        if (m.kind === 'revoke') {
          const handled: RevocationMarker = { ...m, handledAt: new Date(deps.clock.now()).toISOString(), aclSha256: deps.acl.current().sha256 ?? null };
          await writeFileAtomic(markerFile(dataDir, m.id), JSON.stringify(handled) + '\n', { owner: deps.owner });
        } else await removeIfExists(markerFile(dataDir, m.id));
        await audit({
          event: m.kind === 'revoke' ? 'revocation' : 'rebind',
          actor: null,
          target: `${m.login} (${m.id})`,
          result: 'ok',
          reason: `halugraph-cloud users ${m.kind}: ${n} session(s) ended${ws ? ', workspace stopped' : ''}`,
        });
      } catch (e) {
        deps.log(`revocation: ${m.kind} of ${m.id} failed, retrying: ${(e as Error).message}`);
      }
    }
  }

  async function applyAcl(): Promise<void> {
    const lv = deps.acl.lastValid();
    if (!lv) return;
    for (const p of await deps.users.list()) {
      const d = decideAcl(lv.acl, { id: p.id, login: p.login }, deps.config);
      if (d.allowed) continue;
      try {
        const n = await deps.sessions.endAllFor(p.id, 'revoked');
        const ws = await stopIfRunning(p.id);
        if (n > 0 || ws)
          await audit({ event: 'revocation', actor: null, target: `${p.login} (${p.id})`, result: 'ok', reason: `${d.code}: ${n} session(s) ended${ws ? ', workspace stopped' : ''}` });
      } catch (e) {
        deps.log(`revocation: ${p.login} (${p.id}) failed, retrying: ${(e as Error).message}`);
      }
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
        try {
          await applyMarkers();
          await applyAcl();
        } catch (e) {
          deps.log(`revocation: sweep failed: ${(e as Error).message}`);
        }
      } while (again && !stopped);
    })().finally(() => {
      running = null;
    });
    return running;
  }

  const auditLoad = (load: AclLoad, why: string) =>
    audit(
      load.ok
        ? { event: 'acl loaded', actor: null, target: deps.config.aclPath, result: 'ok', reason: `${why}: sha256 ${load.sha256}, ${load.acl.users.length} entries` }
        : { event: 'acl invalid', actor: null, target: deps.config.aclPath, result: 'failed', reason: `${why}: sha256 ${load.sha256 ?? 'none'}: ${load.error}` },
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
