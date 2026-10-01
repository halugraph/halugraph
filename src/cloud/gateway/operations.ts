/**
 * Long gateway operations (spec §13.6 "Long operations", §13.8): workspace start, project creation, import,
 * restart (`CloudOperation`), push and pull (`GitOperation`). They answer 202 at once; the UI polls
 * `GET /_/api/operations/<id>` or `GET …/api/git/operations/<id>`. Only the owner sees an operation; it is kept
 * 1 h after it ends. In memory only (a gateway restart forgets them; the work they describe ends with it).
 *
 * Also the state the dashboard API and the git routes share per gateway (`servicesState(deps)`): the job slots
 * (at most one push / pull / import per user and `capacity.max_concurrent_jobs` overall) and the projects with a
 * git operation running (one per project, else `busy`).
 */
import { randomBytes } from 'node:crypto';
import type { GitOperation, GitPushResult } from '../../shared/api';
import type { CloudOperation } from '../../shared/cloudApi';
import type { Clock, GatewayDeps, OperationStore } from '../contracts';

export const OPERATION_RETENTION_MS = 60 * 60 * 1000;

type AnyOperation = GitOperation | CloudOperation;

interface Entry {
  op: AnyOperation;
  ownerId: number;
  endedAtMs: number | null;
}

export interface OperationStoreOptions {
  /** Default 1 h. */
  retentionMs?: number;
  /** Most operations kept per owner (default 200); the oldest ended ones go first. */
  maxPerOwner?: number;
}

function copy<T>(v: T): T {
  return structuredClone(v);
}

export function createOperationStore(clock: Clock, o: OperationStoreOptions = {}): OperationStore & { size(): number } {
  const retention = o.retentionMs ?? OPERATION_RETENTION_MS;
  const maxPerOwner = o.maxPerOwner ?? 200;
  const entries = new Map<string, Entry>();

  const sweep = () => {
    const now = clock.now();
    for (const [id, e] of entries) if (e.endedAtMs !== null && now - e.endedAtMs >= retention) entries.delete(id);
  };

  const trim = (ownerId: number) => {
    const mine = [...entries.entries()].filter(([, e]) => e.ownerId === ownerId);
    if (mine.length <= maxPerOwner) return;
    const ended = mine.filter(([, e]) => e.endedAtMs !== null).sort((a, b) => a[1].endedAtMs! - b[1].endedAtMs!);
    for (const [id] of ended.slice(0, mine.length - maxPerOwner)) entries.delete(id);
  };

  return {
    create<T extends AnyOperation>(op: Omit<T, 'id' | 'startedAt' | 'state'>, ownerId: number): T {
      sweep();
      const id = `op_${randomBytes(16).toString('base64url')}`;
      const full = { ...copy(op), id, startedAt: new Date(clock.now()).toISOString(), state: 'running' } as unknown as T;
      entries.set(id, { op: full, ownerId, endedAtMs: null });
      trim(ownerId);
      return copy(full);
    },
    update(id, patch) {
      const e = entries.get(id);
      if (!e || e.endedAtMs !== null) return;
      const { id: _id, startedAt: _s, ...rest } = patch as Partial<AnyOperation>;
      const next = { ...e.op, ...copy(rest) } as AnyOperation;
      if (next.state !== 'running') {
        e.endedAtMs = clock.now();
        if (next.endedAt === undefined) next.endedAt = new Date(e.endedAtMs).toISOString();
      }
      e.op = next;
      trim(e.ownerId);
    },
    get(id, ownerId) {
      sweep();
      const e = entries.get(id);
      if (!e || e.ownerId !== ownerId) return null;
      return copy(e.op);
    },
    size() {
      return entries.size;
    },
  };
}

export type JobSlot = { ok: true; release(): void } | { ok: false; reason: 'user' | 'capacity' };

export interface JobSlots {
  acquire(userId: number): JobSlot;
  running(): number;
}

export function createJobSlots(maxConcurrent: number): JobSlots {
  const users = new Set<number>();
  return {
    acquire(userId) {
      if (users.has(userId)) return { ok: false, reason: 'user' };
      if (users.size >= maxConcurrent) return { ok: false, reason: 'capacity' };
      users.add(userId);
      let released = false;
      return {
        ok: true,
        release() {
          if (released) return;
          released = true;
          users.delete(userId);
        },
      };
    },
    running: () => users.size,
  };
}

export interface ServicesState {
  jobs: JobSlots;
  /** Project ids with a git operation (push / pull) running. */
  gitBusy: Set<string>;
  /** The last finished push per project id (`GitRemoteInfo.lastPush`). */
  lastPush: Map<string, GitPushResult & { at: string }>;
  /** Which project each git operation belongs to (operation id → project id). */
  gitOps: Map<string, string>;
}

const states = new WeakMap<object, ServicesState>();

/** The state shared by the service route modules of one gateway (keyed by its deps object). */
export function servicesState(deps: Pick<GatewayDeps, 'config'>): ServicesState {
  let s = states.get(deps);
  if (!s) {
    s = { jobs: createJobSlots(deps.config.capacity.maxConcurrentJobs), gitBusy: new Set(), lastPush: new Map(), gitOps: new Map() };
    states.set(deps, s);
  }
  return s;
}
