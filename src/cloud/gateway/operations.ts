/**
 * Long gateway operations (spec §13.6 "Long operations", §13.8): workspace start, project creation, import,
 * restart (`CloudOperation`), push and pull (`GitOperation`). They answer 202 at once; the UI polls
 * `GET /_/api/operations/<id>` or `GET …/api/git/operations/<id>`. Only the owner sees an operation; it is kept
 * 1 h after it ends. In memory only (a gateway restart forgets them; the work they describe ends with it).
 *
 * Also the state the dashboard API and the git routes share per gateway (`servicesState(deps)`): the job slots
 * (at most one push / pull / import per user and `capacity.max_concurrent_jobs` overall) and the projects with a
 * git operation running (one per project, else `busy`); *(spec §13.13)* the publish slots (`publishing`: one publish
 * per user, `MAX_CONCURRENT_PUBLISHES` in all — apart from the job slots —, which project each user publishes, so a
 * rename or trash of it waits and an unpublish can abort it) and the 5-minute cooldown after a publish that ended
 * `timeout` or `refused-content`; *(M7, zip; spec §13.15)* the creates from a `.zip` waiting for their upload
 * (`uploads`: operation id → `UploadWaiter`, the seam between the create operation and the `PUT`).
 */
import { randomBytes } from 'node:crypto';
import type { Readable } from 'node:stream';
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

/** At most this many publishes run at once (spec §13.13 Concurrency). */
export const MAX_CONCURRENT_PUBLISHES = 3;
/** After a publish that ended `timeout` or `refused-content`, that user's next one waits this long. */
export const PUBLISH_COOLDOWN_MS = 5 * 60_000;

/** A running publish: its project, operation and the abort of its copy. */
export interface PublishRun {
  projectId: string;
  opId: string;
  abort: AbortController;
}

export interface PublishSlots {
  acquire(userId: number, run: PublishRun): { ok: true; release(): void } | { ok: false; reason: 'user' | 'capacity' };
  /** Publishes running now. */
  count(): number;
  /** The user's running publish, if any. */
  get(userId: number): PublishRun | undefined;
  /** True while that project of the user publishes (rename and trash answer 409 busy). */
  busyProject(userId: number, projectId: string): boolean;
  /** Abort the user's running publish (an unpublish in the gateway wins); false when none runs. */
  abort(userId: number): boolean;
  /** Milliseconds left of the user's cooldown at `now` (0: none). */
  cooldownLeft(userId: number, now: number): number;
  startCooldown(userId: number, now: number): void;
}

export function createPublishSlots(max = MAX_CONCURRENT_PUBLISHES, cooldownMs = PUBLISH_COOLDOWN_MS): PublishSlots {
  const runs = new Map<number, PublishRun>();
  const cooldowns = new Map<number, number>();
  return {
    acquire(userId, run) {
      if (runs.has(userId)) return { ok: false, reason: 'user' };
      if (runs.size >= max) return { ok: false, reason: 'capacity' };
      runs.set(userId, run);
      return {
        ok: true,
        release() {
          if (runs.get(userId) === run) runs.delete(userId);
        },
      };
    },
    count: () => runs.size,
    get: (userId) => runs.get(userId),
    busyProject: (userId, projectId) => runs.get(userId)?.projectId === projectId,
    abort(userId) {
      const r = runs.get(userId);
      if (!r) return false;
      r.abort.abort();
      return true;
    },
    cooldownLeft(userId, now) {
      const until = cooldowns.get(userId);
      if (until === undefined) return 0;
      if (until <= now) {
        cooldowns.delete(userId);
        return 0;
      }
      return until - now;
    },
    startCooldown(userId, now) {
      cooldowns.set(userId, now + cooldownMs);
    },
  };
}

/**
 * *(M7, zip; spec §13.15 New project from a .zip)* An operation waiting for its `.zip`: registered by the create
 * operation (apiRoutes.ts) once `uploadUrl` is set, taken out of `ServicesState.uploads` by the `PUT` (zipRoutes.ts),
 * which hands it the counted body. `deliver` streams the body to the workspace (`SupervisorClient.saveUpload`, sent with
 * `Content-Length: bytes`) and resolves once the workspace saved it; the operation then goes on (unpacking).
 */
export interface UploadWaiter {
  userId: number;
  /** The size the create announced (`CloudZipUpload.bytes`). */
  bytes: number;
  /** The browser's file name (for the progress lines; never logged or audited). */
  file: string;
  deliver(body: Readable, signal: AbortSignal): Promise<{ upload: string; bytes: number }>;
}

export interface ServicesState {
  jobs: JobSlots;
  /** Project ids with a git operation (push / pull) running. */
  gitBusy: Set<string>;
  /** The last finished push per project id (`GitRemoteInfo.lastPush`). */
  lastPush: Map<string, GitPushResult & { at: string }>;
  /** Which project each git operation belongs to (operation id → project id). */
  gitOps: Map<string, string>;
  /** *(spec §13.13)* Running publishes and the cooldowns. */
  publishing: PublishSlots;
  /** *(M7, zip; spec §13.15)* Creates from a `.zip` waiting for their `PUT`, by operation id (P18). */
  uploads: Map<string, UploadWaiter>;
  /**
   * *(M7, zip; spec §13.15)* The downloads streaming now, by project id. A rename or a trash marks them `changed`
   * (`markZipStreamsChanged`) before it asks the workspace, which cuts them: the audit then says `project changed`.
   */
  zipStreams: Map<string, Set<{ changed: boolean }>>;
}

const states = new WeakMap<object, ServicesState>();

/** The state shared by the service route modules of one gateway (keyed by its deps object). */
export function servicesState(deps: Pick<GatewayDeps, 'config'>): ServicesState {
  let s = states.get(deps);
  if (!s) {
    s = { jobs: createJobSlots(deps.config.capacity.maxConcurrentJobs), gitBusy: new Set(), lastPush: new Map(), gitOps: new Map(), publishing: createPublishSlots(), uploads: new Map(), zipStreams: new Map() };
    states.set(deps, s);
  }
  return s;
}

/**
 * *(M7, zip; spec §13.15)* A rename or a trash of `projectId` is about to cut its downloads (the workspace aborts them
 * first, before the profile changes): each is marked so its audit line says `project changed`, not `upstream`. Returns
 * the undo for a rename or trash the workspace refused: it clears the marks this call set (a download marked already
 * keeps its mark), so a later, unrelated failure of that download is audited `upstream` again.
 */
export function markZipStreamsChanged(deps: Pick<GatewayDeps, 'config'>, projectId: string): () => void {
  const marked: { changed: boolean }[] = [];
  for (const live of servicesState(deps).zipStreams.get(projectId) ?? []) {
    if (live.changed) continue;
    live.changed = true;
    marked.push(live);
  }
  return () => {
    for (const live of marked) live.changed = false;
  };
}
