/**
 * CompileManager — the server side of the compile pipeline (spec §5.6).
 *
 * A compile is a folder `agents/compiles/<id>/` holding `input/` (a snapshot of `.hlg`, `graphs/`,
 * `nodes/` taken at request time, plus `assets/` with the attachment files the compiled graph and the
 * graphs it calls reference — same relative paths, so `<paths.input>/<attachment file>` works; spec §12)
 * and `compile.json` (the CompileRecord). The agent builds into
 * `agents/compiles/build/<id>/`; on success the server replaces `build/latest/` with a copy.
 *
 * State machine (409 for anything not listed; unknown ids → 404):
 *   queued  --start / progress-->  running
 *   queued | running  --done-->  succeeded | failed      (succeeded requires build/<id>/index.html → else 400)
 *   queued | running  --cancel-->  cancelled             (done on cancelled → no-op, returns the record)
 *   succeeded | failed  --done with the same status-->  no-op (idempotent retries)
 *   failed "interrupted (server restarted)"  behaves like running (an agent may finish it after a restart)
 *
 * While `done(succeeded)` copies the build into `build/latest` the compile is "finishing": a cancel
 * then returns false (too late — the agent already delivered), and another `done` waits for the copy
 * and is then judged against the final state (same status → no-op, other status → 409).
 *
 * `latestBuild()` names the compile whose build is in `build/latest` (the last one that succeeded), so
 * `/preview/latest/` can serve `build/<id>/` directly and never sees the folder swap.
 *
 * Seeded compile folders (spec §5.6): `request()` picks `previous` = the succeeded compile of the same
 * graph that finished last, else `latestBuild()` ("latest" always means *finished last*, like
 * `/preview/latest/`). When `agents/compiles/<previous>/app/` exists, the compile is **preparing**
 * (`preparingFrom` on the record): that app is copied into the new `app/` in the background (seedCopy.ts)
 * and `ready` settles once the copy ended — only then may the caller queue the agent's event. `ready`
 * settles in request order, so events stay in request order. While preparing, start / progress / done →
 * 409; cancel aborts the copy, removes the partial `app/` and settles `ready` as withdrawn; a failed copy
 * removes the partial `app/` and the compile goes on unseeded (`seedError`). `close()` (server shutdown)
 * aborts running copies without touching anything else: the record stays `queued` + `preparingFrom` and
 * the next `load()` marks it failed "interrupted (server restarted)" and removes its partial `app/`.
 *
 * Diagnostic code (source `server`, reported by http.ts into the Problems panel and the compile event):
 *   seed-copy-failed  warning  the previous compile's app could not be copied into the new compile's app/
 *                              (the partial copy was removed; the agent builds from the template); *(M7)* a
 *                              full disk / quota reads "the disk is full (…)"
 *
 * `remove(id)` deletes a finished compile (its folder and its build) — 409 for queued / running /
 * finishing compiles, the latest build, a compile being copied as a seed or chosen as `previous` by a
 * request in flight (claimed), and the `previous` of a queued / running compile; emits `'removed'` (id).
 * While it runs, start / progress / done of that compile → 409 and it is never chosen as `previous`.
 *
 * Every mutation persists compile.json (latest state wins, writes are chained per compile) and emits
 * `'change'` with a copy of the record. Returned records are copies.
 */
import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { isAssetPath } from '../shared/attachments';
import { ASSETS_DIR, type CompilePaths, type CompileRecord, type CompileState, type Diagnostic, type ProjectContext } from '../shared/types';
import { getOwn } from '../shared/util';
import { validateProject } from '../shared/validate';
import { Mutex, atomicWrite, copyDir, isTempFile, renameRetrying, rmrf } from './fsutil';
import { copySeed, type SeedCopyOptions } from './seedCopy';
import type { Git } from './git';
import { BUILDS_DIR, COMPILES_DIR, GRAPHS_DIR, LATEST_BUILD, NODES_DIR, StoreError, HLG_FILE, assertEntityName, entityFile, isDiskFullError } from './paths';
import { ProjectStore, diagnosticsForGraph, graphClosure } from './store';
import { compareCompileIds, compileId, isCompileId } from './timestamp';

export const INTERRUPTED_SUMMARY = 'interrupted (server restarted)';
/** Diagnostic code of a failed seed copy (see the module header). */
export const SEED_COPY_FAILED = 'seed-copy-failed';
const RECORD_FILE = 'compile.json';
/** Prefix of a deleted compile's folders while they are being removed (cleaned up by load()). */
const TRASH_PREFIX = '.deleted-';
/** Abort reasons of a seed copy. */
const CANCELLED = 'cancelled';
const SHUTDOWN = 'shutdown';
const STATES: readonly CompileState[] = ['queued', 'running', 'succeeded', 'failed', 'cancelled'];

export interface CompileRequestResult {
  record: CompileRecord;
  /** Project-relative paths the agent works with. */
  paths: CompilePaths;
  /** Validator + yaml diagnostics of the snapshot, narrowed to the compiled graph (see diagnosticsForGraph). */
  diagnostics: Diagnostic[];
  /** Attachments of the compiled graph and the graphs it calls, by role (spec §12; files in `input/assets/`). */
  attachments: { reference: number; embed: number };
  /** The succeeded compile this one builds on (same graph first, see the module header). */
  previous?: string;
  /** Compile whose `app/` is being copied into this compile's `app/` (the record's `preparingFrom`). */
  seed?: string;
  /** True when `ready` waits for a copy (this compile's or an earlier compile's) — false: it settles at once. */
  preparing: boolean;
  /** Settles when the agent's event may be queued (never rejects). */
  ready: Promise<CompilePreparation>;
}

/** How the preparation of a compile ended. */
export interface CompilePreparation {
  /**
   * `ready`: queue the compile event now. `withdrawn`: queue nothing — the compile was cancelled while it
   * was prepared (`reason: 'cancelled'`) or the server is shutting down (`reason: 'shutdown'`).
   */
  outcome: 'ready' | 'withdrawn';
  reason?: 'cancelled' | 'shutdown';
  /** The record at that moment. */
  record: CompileRecord;
  /** Set when the app was pre-seeded from that compile. */
  seededFrom?: string;
  /** Why the seed copy failed (the partial app/ was removed; the compile goes on unseeded). */
  seedError?: string;
}

interface Preparation {
  from: string;
  abort: AbortController;
  /** Settles when the copy ended and its result (or cleanup) is on disk and in the record. */
  done: Promise<void>;
}

export interface CompileManagerOptions {
  /** Clock for requestedAt (unless request() is given `now`), startedAt and finishedAt (default: new Date()). */
  clock?: () => Date;
  /** Options passed to every seed copy (tests: `beforeEntry` to hold or slow a copy, `concurrency`). */
  seedCopy?: Omit<SeedCopyOptions, 'signal'>;
}

/** Project-relative folders and files of compile `id` (spec §8). */
export function compilePaths(id: string): CompilePaths {
  const root = `${COMPILES_DIR}/${id}`;
  return {
    root,
    input: `${root}/input`,
    app: `${root}/app`,
    build: `${BUILDS_DIR}/${id}`,
    latest: `${BUILDS_DIR}/${LATEST_BUILD}`,
    plan: `${root}/plan.md`,
    log: `${root}/build.log`,
  };
}

/** Preview URL path of a compile's build. */
export function previewPath(id: string): string {
  return `/preview/${id}/`;
}

function copy(record: CompileRecord): CompileRecord {
  return structuredClone(record);
}

/** The record that finished last (by `finishedAt`, ties → the newer id), or undefined. */
function newestFinished(records: CompileRecord[]): CompileRecord | undefined {
  let best: CompileRecord | undefined;
  for (const r of records) {
    if (!best) {
      best = r;
      continue;
    }
    const [a, b] = [r.finishedAt ?? '', best.finishedAt ?? ''];
    if (a > b || (a === b && compareCompileIds(r.id, best.id) > 0)) best = r;
  }
  return best;
}

/** A folder that is not a symlink. */
function isRealDir(p: string): boolean {
  return fs.lstatSync(p, { throwIfNoEntry: false })?.isDirectory() === true;
}

/** rmrf that never rejects (cleanup of leftovers: a failure must not fail the caller). */
async function tryRmrf(p: string): Promise<void> {
  await rmrf(p).catch(() => undefined);
}

function isInterrupted(r: CompileRecord): boolean {
  return r.state === 'failed' && r.summary === INTERRUPTED_SUMMARY;
}

/** Shape-check a compile.json read from disk. */
function asRecord(value: unknown, id: string): CompileRecord | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (v.id !== id || typeof v.graph !== 'string' || typeof v.requestedAt !== 'string' || !STATES.includes(v.state as CompileState)) return null;
  return v as unknown as CompileRecord;
}

export class CompileManager extends EventEmitter {
  readonly root: string;
  private readonly store: ProjectStore;
  private readonly git: Git;
  private readonly clock: () => Date;
  private readonly records = new Map<string, CompileRecord>();
  private readonly reserved = new Set<string>();
  private readonly writes = new Map<string, Promise<void>>();
  /** Compiles whose `done(succeeded)` is copying the build (see the header); settles once the state is final. */
  private readonly finishing = new Map<string, Promise<void>>();
  private readonly latestLock = new Mutex();
  /** Id of the compile that succeeded last in this process (its build is the one in build/latest). */
  private latestId: string | null = null;
  private readonly seedOptions: Omit<SeedCopyOptions, 'signal'>;
  /** Compiles whose app is being seeded, by id. */
  private readonly preparations = new Map<string, Preparation>();
  /** Settles after the `ready` of the last request (events stay in request order). */
  private readyChain: Promise<unknown> = Promise.resolve();
  /** Compiles being deleted. */
  private readonly deleting = new Set<string>();
  /**
   * Compiles a request in flight has chosen as `previous` (count per id) — held from the choice until the
   * record (and its seed copy) exists, so remove() cannot pull the seed away in between.
   */
  private readonly claims = new Map<string, number>();
  /** `previous` of every compile requested by this process (remove() keeps it while that compile is active). */
  private readonly previousOf = new Map<string, string>();
  private closed = false;

  constructor(root: string, store: ProjectStore, git: Git, opts: CompileManagerOptions = {}) {
    super();
    this.root = path.resolve(root);
    this.store = store;
    this.git = git;
    this.clock = opts.clock ?? (() => new Date());
    this.seedOptions = opts.seedCopy ?? {};
  }

  // -------------------------------------------------------------------------
  // queries
  // -------------------------------------------------------------------------

  /** All records, newest first. */
  list(): CompileRecord[] {
    return [...this.records.values()].sort((a, b) => compareCompileIds(b.id, a.id)).map(copy);
  }

  /** One record, or undefined. */
  get(id: string): CompileRecord | undefined {
    const r = this.records.get(id);
    return r && copy(r);
  }

  /** The succeeded compile that finished last — the same as latestBuild() (kept for callers of M1). */
  latestSucceeded(): CompileRecord | undefined {
    return this.latestBuild();
  }

  /**
   * The compile a new compile of `graph` builds on (the event's `previous`, spec §5.6): the succeeded
   * compile of the same graph that finished last (by `finishedAt`, ties → the newer id), else the one of
   * any graph that finished last — the build `/preview/latest/` serves.
   */
  previousFor(graph: string): CompileRecord | undefined {
    const latest = this.latestBuild();
    if (latest?.graph === graph) return latest; // (also decides finishedAt ties the way build/latest did)
    // (a compile being deleted is going away: never build on it)
    const own = newestFinished([...this.records.values()].filter((r) => r.state === 'succeeded' && r.graph === graph && !this.deleting.has(r.id)));
    return own ? copy(own) : latest;
  }

  /**
   * The compile whose build is in `build/latest`: the one that succeeded last (by `finishedAt`, ties →
   * the newer id, e.g. after a restart). Undefined while nothing succeeded. `/preview/latest/` serves
   * `build/<its id>/` directly, so the `build/latest` swap never shows through.
   */
  latestBuild(): CompileRecord | undefined {
    const tracked = this.latestId === null ? undefined : this.records.get(this.latestId);
    if (tracked?.state === 'succeeded') return copy(tracked);
    const best = newestFinished([...this.records.values()].filter((r) => r.state === 'succeeded'));
    return best && copy(best);
  }

  /** True while compile `id` is being prepared (its app is being seeded). */
  isPreparing(id: string): boolean {
    return this.preparations.has(id);
  }

  /** Project-relative paths of a compile (see compilePaths). */
  paths(id: string): CompilePaths {
    return compilePaths(id);
  }

  /** ProjectContext loaded from a compile's snapshot (for GET /api/resolved?compile=). Unknown id → 404. */
  async snapshotContext(id: string): Promise<ProjectContext> {
    this.require(id);
    const input = this.abs(compilePaths(id).input);
    if (!fs.existsSync(input)) throw new StoreError(404, `the snapshot of compile ${id} is missing`, `Expected ${compilePaths(id).input}/ — it may have been deleted.`);
    return (await new ProjectStore(input).loadContext()).ctx;
  }

  // -------------------------------------------------------------------------
  // lifecycle
  // -------------------------------------------------------------------------

  /**
   * Load every `agents/compiles/<id>/compile.json` (malformed ones are skipped). Records left queued or
   * running by a previous server become failed "interrupted (server restarted)".
   */
  async load(): Promise<void> {
    this.records.clear();
    this.latestId = null;
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(this.abs(COMPILES_DIR), { withFileTypes: true });
    } catch {
      return;
    }
    // folders of compiles whose deletion was interrupted (what cannot be removed stays for the next start —
    // a leftover must never stop the server from starting)
    await Promise.all(entries.filter((e) => e.isDirectory() && e.name.startsWith(TRASH_PREFIX)).map((e) => tryRmrf(this.abs(`${COMPILES_DIR}/${e.name}`))));
    const builds = await fsp.readdir(this.abs(BUILDS_DIR), { withFileTypes: true }).catch(() => [] as fs.Dirent[]);
    await Promise.all(builds.filter((e) => e.isDirectory() && e.name.startsWith(TRASH_PREFIX)).map((e) => tryRmrf(this.abs(`${BUILDS_DIR}/${e.name}`))));
    const loaded = await Promise.all(
      entries
        .filter((e) => e.isDirectory() && isCompileId(e.name))
        .map(async (e) => {
          try {
            return asRecord(JSON.parse(await fsp.readFile(this.abs(`${COMPILES_DIR}/${e.name}/${RECORD_FILE}`), 'utf8')), e.name);
          } catch {
            return null;
          }
        }),
    );
    const interrupted: string[] = [];
    const partialApps: string[] = [];
    for (const r of loaded) {
      if (!r) continue;
      if (r.state === 'queued' || r.state === 'running') {
        r.state = 'failed';
        r.summary = INTERRUPTED_SUMMARY;
        r.finishedAt = this.clock().toISOString();
        interrupted.push(r.id);
      }
      if (r.preparingFrom !== undefined) {
        // the server stopped while this compile's app was being seeded: the copy is incomplete
        delete r.preparingFrom;
        partialApps.push(this.abs(compilePaths(r.id).app));
        if (!interrupted.includes(r.id)) interrupted.push(r.id);
      }
      this.records.set(r.id, r);
    }
    await Promise.all(partialApps.map((app) => tryRmrf(app)));
    await Promise.all(interrupted.map((id) => this.commitChange(id)));
  }

  /**
   * Request a compile of `graph` (default: `.hlg` main — also for a blank name): unknown / invalid graph
   * → 400; allocate the id, snapshot `.hlg`, `graphs/`, `nodes/` into `input/`, write compile.json
   * (queued, HEAD commit), start seeding `app/` from `previous` (see the module header) and validate the
   * snapshot. The caller queues the agent's event once `ready` settles with outcome `ready`.
   */
  async request(graph?: string, now: Date = this.clock()): Promise<CompileRequestResult> {
    const name = typeof graph === 'string' && graph.trim() !== '' ? graph : await this.mainGraph();
    assertEntityName('graph', name);
    if (!entityFile(this.root, 'graph', name).exists) throw await this.store.unknownGraph(name, 400);
    const previous = this.previousFor(name)?.id;
    const seed = previous !== undefined && !this.closed && isRealDir(this.abs(compilePaths(previous).app)) ? previous : undefined;
    // held until the record and its copy exist (remove() refuses a claimed compile)
    if (previous !== undefined) this.claim(previous, +1);
    let id: string;
    let record: CompileRecord;
    let seeding: ReturnType<CompileManager['prepare']> | undefined;
    let attachments = { reference: 0, embed: 0 };
    try {
      id = await this.allocate(now);
      try {
        attachments = await this.snapshot(this.abs(compilePaths(id).input), name);
      } catch (err) {
        this.reserved.delete(id);
        await rmrf(this.abs(compilePaths(id).root));
        throw err;
      }
      const commit = await this.git.head().catch(() => null);
      record = { id, graph: name, state: 'queued', requestedAt: now.toISOString(), commit };
      if (seed !== undefined) record.preparingFrom = seed;
      this.records.set(id, record);
      if (previous !== undefined) this.previousOf.set(id, previous);
      this.reserved.delete(id);
      await this.commitChange(id);
      seeding = seed === undefined ? undefined : this.prepare(id, seed);
    } finally {
      if (previous !== undefined) this.claim(previous, -1);
    }
    const paths = compilePaths(id);
    const waitsForEarlier = this.preparations.size > (seeding ? 1 : 0);

    const before = this.readyChain;
    const ready = (async (): Promise<CompilePreparation> => {
      const seeded = seeding ? await seeding : undefined;
      await before;
      const r = this.records.get(id);
      if (seeded?.kind === 'shutdown' || !r) return { outcome: 'withdrawn', reason: 'shutdown', record: r ? copy(r) : copy(record) };
      if (r.state === 'cancelled') return { outcome: 'withdrawn', reason: 'cancelled', record: copy(r) };
      const out: CompilePreparation = { outcome: 'ready', record: copy(r) };
      if (seeded?.kind === 'seeded') out.seededFrom = seed;
      if (seeded?.kind === 'failed') out.seedError = seeded.error;
      return out;
    })();
    this.readyChain = ready.catch(() => undefined);

    let all: Diagnostic[];
    try {
      const { ctx, diagnostics } = await new ProjectStore(this.abs(paths.input)).loadContext();
      all = diagnosticsForGraph([...diagnostics, ...validateProject(ctx)], ctx, name);
    } catch (err) {
      // (never leave a copy running for a request that failed)
      if (seed !== undefined) await this.cancel(id).catch(() => undefined);
      throw err;
    }
    const result: CompileRequestResult = { record: copy(this.records.get(id) ?? record), paths, diagnostics: all, attachments, preparing: seeding !== undefined || waitsForEarlier, ready };
    if (previous !== undefined) result.previous = previous;
    if (seed !== undefined) result.seed = seed;
    return result;
  }

  /**
   * Delete a finished compile: `agents/compiles/<id>/` and `agents/compiles/build/<id>/` are moved aside
   * (renames — the record disappears at once), the record is dropped (`'removed'` is emitted), then the
   * folders are removed. Unknown → 404; queued / preparing / running / finishing, the latest build, a
   * compile being copied as a seed, or one already being deleted → 409.
   */
  async remove(id: string): Promise<{ removed: string[] }> {
    const r = this.require(id);
    if (r.state === 'queued' || r.state === 'running' || this.finishing.has(id)) {
      const what = this.preparations.has(id) ? 'still being prepared' : this.finishing.has(id) ? 'finishing' : `still ${r.state}`;
      throw new StoreError(409, `compile ${id} is ${what}`, 'Cancel it first (Compiles panel → Cancel compile), then delete it.');
    }
    if (this.latestBuild()?.id === id) {
      throw new StoreError(409, `compile ${id} is the latest build (served at /preview/latest/)`, 'Compile again — once a newer build has succeeded, this one can be deleted.');
    }
    for (const [target, prep] of this.preparations) {
      if (prep.from === id) throw new StoreError(409, `compile ${id} is being copied into compile ${target}`, `Try again once compile ${target} has been prepared (a few seconds).`);
    }
    if (this.claims.has(id)) {
      throw new StoreError(409, `compile ${id} is being copied into a new compile`, 'A compile that builds on it was just requested: try again in a few seconds.');
    }
    for (const other of this.records.values()) {
      if (other.state !== 'queued' && other.state !== 'running') continue;
      if ((this.previousOf.get(other.id) ?? other.seededFrom) !== id) continue;
      throw new StoreError(
        409,
        `compile ${id} is the previous compile of compile ${other.id}, which is still ${other.state}`,
        `The agent compares compile ${other.id} with it (its input and app). Delete it once compile ${other.id} has finished, or cancel compile ${other.id} first.`,
      );
    }
    if (this.deleting.has(id)) throw new StoreError(409, `compile ${id} is already being deleted`, 'Wait a moment and refresh the list.');
    this.deleting.add(id);
    try {
      await this.writes.get(id); // a pending compile.json write would re-create the folder
      const suffix = `${id}-${process.pid}-${randomBytes(4).toString('hex')}`;
      const paths = compilePaths(id);
      const buildDir = this.abs(paths.build);
      const buildTrash = this.abs(`${BUILDS_DIR}/${TRASH_PREFIX}${suffix}`);
      const rootDir = this.abs(paths.root);
      const rootTrash = this.abs(`${COMPILES_DIR}/${TRASH_PREFIX}${suffix}`);
      const removed: string[] = [];
      const trash: string[] = [];
      const moveAside = async (from: string, to: string): Promise<boolean> => {
        try {
          // (Windows: retried while a scanner / indexer holds a file for a moment; a program working in the
          // folder — a terminal, a dev server — keeps it locked: 409 below)
          await renameRetrying(from, to);
          return true;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
          throw new StoreError(409, `compile ${id} could not be deleted: ${(err as Error).message}`, 'A program may be using files in its folder (an editor, a terminal, a dev server): close it and try again.');
        }
      };
      const movedBuild = await moveAside(buildDir, buildTrash);
      if (movedBuild) trash.push(buildTrash);
      try {
        if (await moveAside(rootDir, rootTrash)) {
          trash.push(rootTrash);
          removed.push(paths.root);
        }
      } catch (err) {
        if (movedBuild) await renameRetrying(buildTrash, buildDir).catch(() => undefined);
        throw err;
      }
      if (movedBuild) removed.push(paths.build);
      this.records.delete(id);
      this.writes.delete(id);
      this.previousOf.delete(id);
      if (this.latestId === id) this.latestId = null;
      this.emit('removed', id);
      // (the compile is gone either way: what cannot be removed now goes at the next start, see load())
      await Promise.all(trash.map((t) => tryRmrf(t)));
      return { removed };
    } finally {
      this.deleting.delete(id);
    }
  }

  /**
   * Server shutdown: stop every running seed copy (in-flight file operations settle first) and refuse
   * new seeds. Records are left as they are (see the module header). Idempotent.
   */
  async close(): Promise<void> {
    this.closed = true;
    const preps = [...this.preparations.values()];
    for (const p of preps) p.abort.abort(SHUTDOWN);
    await Promise.all(preps.map((p) => p.done));
  }

  /** Agent: `compile start`. queued → running (idempotent while running). */
  async start(id: string): Promise<CompileRecord> {
    const r = this.require(id);
    this.assertNotDeleting(r);
    this.assertPrepared(r);
    if (r.state === 'running') return copy(r);
    this.assertActive(r);
    this.markRunning(r);
    await this.commitChange(id);
    return copy(r);
  }

  /** Agent: `compile progress`. Text is trimmed; value (0..1) is clamped. A queued compile starts. */
  async progress(id: string, text: string, value?: number): Promise<CompileRecord> {
    const r = this.require(id);
    if (typeof text !== 'string') throw new StoreError(400, 'progress text must be a string');
    if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value))) {
      throw new StoreError(400, 'progress must be a number between 0 and 1');
    }
    this.assertNotDeleting(r);
    this.assertPrepared(r);
    this.assertActive(r);
    if (r.state !== 'running') this.markRunning(r);
    r.progress = value === undefined ? { text: text.trim() } : { text: text.trim(), value: Math.min(1, Math.max(0, value)) };
    await this.commitChange(id);
    return copy(r);
  }

  /**
   * Agent: `compile done`. `succeeded` requires `agents/compiles/build/<id>/index.html` (else 400 with a
   * hint) and replaces `build/latest` with a copy of the build. Done on a cancelled compile is a no-op.
   */
  async done(id: string, status: 'succeeded' | 'failed', summary?: string): Promise<CompileRecord> {
    const r = this.require(id);
    if (status !== 'succeeded' && status !== 'failed') throw new StoreError(400, `status must be "succeeded" or "failed", not ${JSON.stringify(status)}`);
    const pending = this.finishing.get(id);
    if (pending) {
      await pending;
      return this.done(id, status, summary);
    }
    if (r.state === 'cancelled') return copy(r);
    this.assertNotDeleting(r);
    this.assertPrepared(r);
    const resumed = isInterrupted(r);
    if ((r.state === 'succeeded' || r.state === 'failed') && !resumed) {
      if (r.state === status) return copy(r);
      throw new StoreError(409, `compile ${id} already finished (${r.state})`, 'Call wait for the next event.');
    }
    if (status === 'succeeded') {
      const paths = compilePaths(id);
      const index = this.abs(`${paths.build}/index.html`);
      if (!fs.statSync(index, { throwIfNoEntry: false })?.isFile()) {
        throw new StoreError(
          400,
          `compile ${id} has no build: ${paths.build}/index.html does not exist`,
          `Build the app into ${paths.build}/ with the shared toolchain (process/compile.md, "Build") so that ${paths.build}/index.html exists, then call "compile done ${id}" again — or report "compile done ${id} --failed --summary <why>".`,
        );
      }
      // "finishing" until the record says succeeded, so waiting calls see the final state
      let settle!: () => void;
      this.finishing.set(id, new Promise<void>((resolve) => (settle = resolve)));
      try {
        await this.latestLock.run(() => this.replaceLatest(id));
        r.previewUrl = previewPath(id);
        this.finish(r, status, summary, resumed);
        this.latestId = id;
      } finally {
        this.finishing.delete(id);
        settle();
      }
    } else {
      this.finish(r, status, summary, resumed);
    }
    await this.commitChange(id);
    return copy(r);
  }

  /**
   * UI: cancel a queued / running compile. Returns whether the state changed (false as well while a
   * successful `done` is copying the build). Unknown id → 404.
   */
  async cancel(id: string): Promise<boolean> {
    const r = this.require(id);
    if ((r.state !== 'queued' && r.state !== 'running') || this.finishing.has(id) || this.deleting.has(id)) return false;
    r.state = 'cancelled';
    r.finishedAt = this.clock().toISOString();
    const prep = this.preparations.get(id);
    if (prep) {
      delete r.preparingFrom;
      prep.abort.abort(CANCELLED);
    }
    await this.commitChange(id);
    if (prep) await prep.done; // the partial app/ is gone and no event will be queued
    return true;
  }

  // -------------------------------------------------------------------------
  // internals
  // -------------------------------------------------------------------------

  private abs(rel: string): string {
    return path.join(this.root, ...rel.split('/'));
  }

  private require(id: string): CompileRecord {
    const r = typeof id === 'string' && isCompileId(id) ? this.records.get(id) : undefined;
    if (!r) throw new StoreError(404, `unknown compile ${JSON.stringify(id)}`, 'List compiles with "compile list".');
    return r;
  }

  /** Count a request's claim on its `previous` compile up (+1) or down (-1). */
  private claim(id: string, delta: 1 | -1): void {
    const n = (this.claims.get(id) ?? 0) + delta;
    if (n > 0) this.claims.set(id, n);
    else this.claims.delete(id);
  }

  /** 409 while the compile is being deleted (an interrupted compile the agent tries to resume). */
  private assertNotDeleting(r: CompileRecord): void {
    if (!this.deleting.has(r.id)) return;
    throw new StoreError(409, `compile ${r.id} is being deleted`, `The user deleted it: stop working on compile ${r.id} and run tools/cmd/halugraph-client wait for the next event.`);
  }

  /** 409 while the compile's app is still being seeded (its event has not been queued yet). */
  private assertPrepared(r: CompileRecord): void {
    const prep = this.preparations.get(r.id);
    if (!prep) return;
    throw new StoreError(
      409,
      `compile ${r.id} is still being prepared`,
      `halugraph is copying the app of compile ${prep.from} into ${compilePaths(r.id).app}/. Its compile event arrives through tools/cmd/halugraph-client wait once the copy is done — wait for it.`,
    );
  }

  /**
   * Seed `app/` of compile `id` from compile `from` in the background. Settles (never rejects) with what
   * happened; the record is updated before it settles.
   */
  private prepare(id: string, from: string): Promise<{ kind: 'seeded' | 'cancelled' | 'shutdown' } | { kind: 'failed'; error: string }> {
    const abort = new AbortController();
    if (this.closed) abort.abort(SHUTDOWN); // close() ran while this request was on its way: copy nothing
    const app = this.abs(compilePaths(id).app);
    const task = (async () => {
      try {
        await copySeed(this.abs(compilePaths(from).app), app, { ...this.seedOptions, signal: abort.signal });
        if (!abort.signal.aborted) return { kind: 'seeded' as const };
      } catch (err) {
        if (!abort.signal.aborted) {
          await rmrf(app).catch(() => undefined);
          const message = err instanceof Error ? err.message : String(err);
          // *(M7)* a full disk / quota is named as such (spec §5.3; the copy runs after the 200, so no 507)
          return { kind: 'failed' as const, error: isDiskFullError(err) ? `the disk is full (${message})` : message };
        }
      }
      // aborted (possibly right after the copy finished)
      if (abort.signal.reason === SHUTDOWN) return { kind: 'shutdown' as const };
      await rmrf(app).catch(() => undefined);
      return { kind: 'cancelled' as const };
    })();
    const finished = task.then(async (res) => {
      const r = this.records.get(id);
      if (r && (res.kind === 'seeded' || res.kind === 'failed')) {
        if (r.state === 'cancelled') {
          // cancelled between the end of the copy and here: same result as a cancel during the copy
          await rmrf(app).catch(() => undefined);
          return { kind: 'cancelled' as const };
        }
        delete r.preparingFrom;
        if (res.kind === 'seeded') r.seededFrom = from;
        await this.commitChange(id).catch(() => undefined);
      }
      return res;
    });
    const done = finished.then(
      () => undefined,
      () => undefined,
    );
    this.preparations.set(id, { from, abort, done });
    void done.then(() => this.preparations.delete(id));
    return finished;
  }

  /** 409 unless the compile can still make progress (queued, running or interrupted). */
  private assertActive(r: CompileRecord): void {
    if (r.state === 'queued' || r.state === 'running' || isInterrupted(r)) return;
    // (the client command is spelled out here: instructions.ts imports this module)
    if (r.state === 'cancelled') {
      throw new StoreError(409, `compile ${r.id} was cancelled`, `The user cancelled it: stop working on compile ${r.id} and run tools/cmd/halugraph-client wait for the next event.`);
    }
    throw new StoreError(409, `compile ${r.id} already finished (${r.state})`, 'Run tools/cmd/halugraph-client wait for the next event.');
  }

  /** Set the final state of a compile (the caller persists it). */
  private finish(r: CompileRecord, status: 'succeeded' | 'failed', summary: string | undefined, resumed: boolean): void {
    r.state = status;
    r.finishedAt = this.clock().toISOString();
    if (typeof summary === 'string' && summary.trim()) r.summary = summary.trim();
    else if (resumed) delete r.summary;
  }

  private markRunning(r: CompileRecord): void {
    const resumed = isInterrupted(r);
    r.state = 'running';
    r.startedAt = r.startedAt && !resumed ? r.startedAt : this.clock().toISOString();
    if (resumed) {
      delete r.summary;
      delete r.finishedAt;
    }
  }

  private async mainGraph(): Promise<string> {
    try {
      return (await this.store.readHlg()).main;
    } catch {
      throw new StoreError(400, 'no graph given and the project has no .hlg main graph', 'Pass the graph name to compile.');
    }
  }

  /** Reserve a fresh id and create its folder (exclusive mkdir, so parallel requests never share one). */
  private async allocate(now: Date): Promise<string> {
    await fsp.mkdir(this.abs(COMPILES_DIR), { recursive: true });
    for (;;) {
      const id = compileId(now, (c) => this.records.has(c) || this.reserved.has(c) || fs.existsSync(this.abs(`${COMPILES_DIR}/${c}`)));
      this.reserved.add(id);
      try {
        await fsp.mkdir(this.abs(`${COMPILES_DIR}/${id}`));
        return id;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
          this.reserved.delete(id);
          throw err;
        }
      }
    }
  }

  /**
   * Copy `.hlg`, `graphs/`, `nodes/` (without dotfiles / temp files) into `input`, then the attachment
   * files referenced by `graph` and the graphs it calls (read from the copied graphs) into `input/assets/`.
   */
  private async snapshot(input: string, graph: string): Promise<{ reference: number; embed: number }> {
    await fsp.mkdir(input, { recursive: true });
    const skipNoise = (rel: string) => !rel.split('/').some((s) => s.startsWith('.') || isTempFile(s));
    const hlg = path.join(this.root, HLG_FILE);
    if (fs.existsSync(hlg)) await fsp.copyFile(hlg, path.join(input, HLG_FILE));
    for (const dir of [GRAPHS_DIR, NODES_DIR]) {
      const src = path.join(this.root, dir);
      if (fs.existsSync(src)) await copyDir(src, path.join(input, dir), { filter: skipNoise });
      else await fsp.mkdir(path.join(input, dir), { recursive: true });
    }
    return this.snapshotAssets(input, graph);
  }

  /**
   * Attachment files of `graph`'s closure → `input/assets/` (spec §12): only content-addressed paths
   * (`isAssetPath`), only regular files (a symlink or folder posing as an asset is never followed), each
   * once, cloned where the file system can (`COPYFILE_FICLONE`) and with the source's mtime — so the asset
   * facts cache knows them. Missing files are skipped: the snapshot's validation reports them
   * (`missing-attachment`, it lists `input/assets/`). Returns the closure's attachments by role.
   */
  private async snapshotAssets(input: string, graph: string): Promise<{ reference: number; embed: number }> {
    const { ctx } = await new ProjectStore(input).loadContext();
    const files = new Set<string>();
    const counts = { reference: 0, embed: 0 };
    for (const g of graphClosure(ctx, graph)) {
      for (const node of getOwn(ctx.graphs, g)?.nodes ?? []) {
        for (const a of node.attachments ?? []) {
          counts[a.role === 'embed' ? 'embed' : 'reference']++;
          if (isAssetPath(a.file)) files.add(a.file);
        }
      }
    }
    for (const file of [...files].sort()) {
      const src = path.join(this.root, ASSETS_DIR, path.posix.basename(file));
      const st = await fsp.lstat(src).catch(() => null);
      if (!st?.isFile()) continue;
      const dst = path.join(input, ASSETS_DIR, path.posix.basename(file));
      await fsp.mkdir(path.dirname(dst), { recursive: true });
      await fsp.copyFile(src, dst, fs.constants.COPYFILE_FICLONE);
      await fsp.utimes(dst, st.atimeMs / 1000, st.mtimeMs / 1000);
    }
    return counts;
  }

  /** Replace build/latest with a copy of build/<id>: copy to a temp folder, then swap by renames. */
  private async replaceLatest(id: string): Promise<void> {
    const builds = this.abs(BUILDS_DIR);
    const latest = path.join(builds, LATEST_BUILD);
    const suffix = `${process.pid}-${randomBytes(4).toString('hex')}`;
    const fresh = path.join(builds, `.latest-new-${suffix}`);
    const old = path.join(builds, `.latest-old-${suffix}`);
    try {
      await copyDir(path.join(builds, id), fresh, { linksInside: true }); // (M7) never a copy of what a link leads to outside
      const hadLatest = fs.existsSync(latest);
      // (Windows: the preview server may be reading a file of build/latest right now — retried)
      if (hadLatest) await renameRetrying(latest, old);
      try {
        await renameRetrying(fresh, latest);
      } catch (err) {
        if (hadLatest) await renameRetrying(old, latest).catch(() => undefined);
        throw err;
      }
    } finally {
      await Promise.all([rmrf(fresh), rmrf(old)]);
    }
  }

  /** Persist the record's current state (chained per id, latest wins) and emit 'change'. */
  private async commitChange(id: string): Promise<void> {
    const file = this.abs(`${COMPILES_DIR}/${id}/${RECORD_FILE}`);
    const prev = this.writes.get(id) ?? Promise.resolve();
    const next = prev.then(() => {
      const current = this.records.get(id);
      return current ? atomicWrite(file, `${JSON.stringify(current, null, 2)}\n`) : undefined;
    });
    this.writes.set(
      id,
      next.catch(() => undefined),
    );
    const r = this.records.get(id);
    if (r) this.emit('change', copy(r));
    await next;
  }
}
