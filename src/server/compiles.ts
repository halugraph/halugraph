/**
 * CompileManager — the server side of the compile pipeline (spec §5.6).
 *
 * A compile is a folder `agents/compiles/<id>/` holding `input/` (a snapshot of `.vg`, `graphs/`,
 * `nodes/` taken at request time) and `compile.json` (the CompileRecord). The agent builds into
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
 * Every mutation persists compile.json (latest state wins, writes are chained per compile) and emits
 * `'change'` with a copy of the record. Returned records are copies.
 */
import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { CompilePaths, CompileRecord, CompileState, Diagnostic, ProjectContext } from '../shared/types';
import { validateProject } from '../shared/validate';
import { Mutex, atomicWrite, copyDir, isTempFile, rmrf } from './fsutil';
import type { Git } from './git';
import { BUILDS_DIR, COMPILES_DIR, GRAPHS_DIR, LATEST_BUILD, NODES_DIR, StoreError, VG_FILE, assertEntityName, entityFile } from './paths';
import { ProjectStore, diagnosticsForGraph } from './store';
import { compareCompileIds, compileId, isCompileId } from './timestamp';

export const INTERRUPTED_SUMMARY = 'interrupted (server restarted)';
const RECORD_FILE = 'compile.json';
const STATES: readonly CompileState[] = ['queued', 'running', 'succeeded', 'failed', 'cancelled'];

export interface CompileRequestResult {
  record: CompileRecord;
  /** Project-relative paths the agent works with. */
  paths: CompilePaths;
  /** Validator + yaml diagnostics of the snapshot, narrowed to the compiled graph (see diagnosticsForGraph). */
  diagnostics: Diagnostic[];
  /** Id of the latest succeeded compile before this one. */
  previous?: string;
}

export interface CompileManagerOptions {
  /** Clock for requestedAt (unless request() is given `now`), startedAt and finishedAt (default: new Date()). */
  clock?: () => Date;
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

  constructor(root: string, store: ProjectStore, git: Git, opts: CompileManagerOptions = {}) {
    super();
    this.root = path.resolve(root);
    this.store = store;
    this.git = git;
    this.clock = opts.clock ?? (() => new Date());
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

  /** The newest succeeded compile. */
  latestSucceeded(): CompileRecord | undefined {
    return this.list().find((r) => r.state === 'succeeded');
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
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(this.abs(COMPILES_DIR), { withFileTypes: true });
    } catch {
      return;
    }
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
    for (const r of loaded) {
      if (!r) continue;
      if (r.state === 'queued' || r.state === 'running') {
        r.state = 'failed';
        r.summary = INTERRUPTED_SUMMARY;
        r.finishedAt = this.clock().toISOString();
        interrupted.push(r.id);
      }
      this.records.set(r.id, r);
    }
    await Promise.all(interrupted.map((id) => this.commitChange(id)));
  }

  /**
   * Request a compile of `graph` (default: `.vg` main): unknown / invalid graph → 400; allocate the id,
   * snapshot `.vg`, `graphs/`, `nodes/` into `input/`, write compile.json (queued, HEAD commit) and
   * validate the snapshot.
   */
  async request(graph?: string, now: Date = this.clock()): Promise<CompileRequestResult> {
    const name = graph ?? (await this.mainGraph());
    assertEntityName('graph', name);
    if (!entityFile(this.root, 'graph', name).exists) throw await this.store.unknownGraph(name, 400);
    const previous = this.latestSucceeded()?.id;
    const id = await this.allocate(now);
    const paths = compilePaths(id);
    try {
      await this.snapshot(this.abs(paths.input));
    } catch (err) {
      this.reserved.delete(id);
      await rmrf(this.abs(paths.root));
      throw err;
    }
    const commit = await this.git.head().catch(() => null);
    const record: CompileRecord = { id, graph: name, state: 'queued', requestedAt: now.toISOString(), commit };
    this.records.set(id, record);
    this.reserved.delete(id);
    await this.commitChange(id);

    const { ctx, diagnostics } = await new ProjectStore(this.abs(paths.input)).loadContext();
    const all = diagnosticsForGraph([...diagnostics, ...validateProject(ctx)], ctx, name);
    const result: CompileRequestResult = { record: copy(record), paths, diagnostics: all };
    if (previous !== undefined) result.previous = previous;
    return result;
  }

  /** Agent: `compile start`. queued → running (idempotent while running). */
  async start(id: string): Promise<CompileRecord> {
    const r = this.require(id);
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
    if ((r.state !== 'queued' && r.state !== 'running') || this.finishing.has(id)) return false;
    r.state = 'cancelled';
    r.finishedAt = this.clock().toISOString();
    await this.commitChange(id);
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

  /** 409 unless the compile can still make progress (queued, running or interrupted). */
  private assertActive(r: CompileRecord): void {
    if (r.state === 'queued' || r.state === 'running' || isInterrupted(r)) return;
    if (r.state === 'cancelled') {
      throw new StoreError(409, `compile ${r.id} was cancelled`, 'Stop working on it and call wait for the next event.');
    }
    throw new StoreError(409, `compile ${r.id} already finished (${r.state})`, 'Call wait for the next event.');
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
      return (await this.store.readVg()).main;
    } catch {
      throw new StoreError(400, 'no graph given and the project has no .vg main graph', 'Pass the graph name to compile.');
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

  /** Copy `.vg`, `graphs/`, `nodes/` (without dotfiles / temp files) into `input`. */
  private async snapshot(input: string): Promise<void> {
    await fsp.mkdir(input, { recursive: true });
    const skipNoise = (rel: string) => !rel.split('/').some((s) => s.startsWith('.') || isTempFile(s));
    const vg = path.join(this.root, VG_FILE);
    if (fs.existsSync(vg)) await fsp.copyFile(vg, path.join(input, VG_FILE));
    for (const dir of [GRAPHS_DIR, NODES_DIR]) {
      const src = path.join(this.root, dir);
      if (fs.existsSync(src)) await copyDir(src, path.join(input, dir), { filter: skipNoise });
      else await fsp.mkdir(path.join(input, dir), { recursive: true });
    }
  }

  /** Replace build/latest with a copy of build/<id>: copy to a temp folder, then swap by renames. */
  private async replaceLatest(id: string): Promise<void> {
    const builds = this.abs(BUILDS_DIR);
    const latest = path.join(builds, LATEST_BUILD);
    const suffix = `${process.pid}-${randomBytes(4).toString('hex')}`;
    const fresh = path.join(builds, `.latest-new-${suffix}`);
    const old = path.join(builds, `.latest-old-${suffix}`);
    try {
      await copyDir(path.join(builds, id), fresh);
      const hadLatest = fs.existsSync(latest);
      if (hadLatest) await fsp.rename(latest, old);
      try {
        await fsp.rename(fresh, latest);
      } catch (err) {
        if (hadLatest) await fsp.rename(old, latest).catch(() => undefined);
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
