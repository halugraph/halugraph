/**
 * ProjectStore — the server's owner of `graphs/`, `nodes/` and `.hlg` (spec §5.5).
 *
 *  - Reads never throw on malformed YAML: they return the best-effort document plus `yaml` diagnostics.
 *  - Writes are atomic (temp file + rename), validate names (StoreError 400) and never escape the root.
 *  - Every write / delete is recorded for echo suppression (`isOwnWrite`), so the file watcher can
 *    ignore changes the server made itself.
 *
 * Events:
 *  - `'files'` (changes: FileChange[]) — after a direct write / delete (writeGraph, writeNode, writeHlg,
 *    deleteGraph, deleteNode). The server broadcasts these (e.g. for agent PUTs); the watcher does not,
 *    because it suppresses the server's own writes.
 *  - `'saved'` (response: SaveResponse, changes: FileChange[]) — after save(); save emits no `'files'`.
 *
 * Server diagnostics produced here (source "server", id `server:<code>:<file>`):
 *  - `invalid-file-name` (warning): a .yml/.yaml file whose path is not a valid name; it is ignored.
 *  - `duplicate-file` (warning): both `x.yml` and `x.yaml` exist; the non-preferred one is ignored.
 *  - `missing-hlg` (error): the project has no `.hlg`.
 *  - `read-error` (error): a file could not be read.
 * `duplicate-file` and `read-error` also carry `graph` / `nodeType`, so they narrow like validator ones.
 *
 * Case collisions: creating a graph / node type whose name (or one of its folders) differs only in
 * upper / lower case from an existing one → StoreError 409 (`Main` next to `main` is two files on Linux
 * but one on macOS / Windows). Writes, deletes and saves that could create names are serialized, so two
 * concurrent creations of `dup` and `Dup` cannot both pass the check.
 *
 * `.hlg` in a save is merged into the existing file: only the fields given change.
 *
 * A save with a `base` (what the sender last saw on disk) is refused as a whole when a file it would write, or delete,
 * changed since (`StaleSaveError`: 409, code `stale`, the names in `stale`); without one it is written as it comes.
 *
 * *(graphs by default, spec §5.5)* `editGraphs(ops)`: the agent's graph operations (`applyGraphEdit`), read, applied, checked
 * and written under the save lock. All of the batch is on disk afterwards or, whatever goes wrong, nothing of it.
 * `graphChanges` (graphChanges.ts) remembers each batch with the files as they were; `undoGraphChanges(ids)` takes batches
 * back the same way: under the lock, all or none, and refused (409) where it would cost work done since.
 *
 * Attachments (M3, spec §12): `assets` (AssetIndex) owns `assets/`. The context (`loadContext`) and
 * `loadAll` carry the asset listing, so the validator checks attachments (missing-attachment,
 * unused-asset). A save commits the assets the saved graphs reference together with them; uploads no
 * graph on disk references stay untracked (`Git.commitAll({ leaveUntracked })`) — a graph that references
 * a missing file is still saved (the validator's error shows). `cleanupAssets` deletes unreferenced files
 * under the save lock (so a concurrent save cannot gain a reference to a file being deleted) and commits
 * exactly the tracked removals.
 *
 * *(agent compiles, spec §5.6 step 3, §12)* `holdAssets(files, compileId)`: a compile's snapshot names its attachment
 * files under the save lock and copies them after it; until the hold is released the clean-up treats a held file as
 * used — in another Unicode form or letter case too (`looseAssetKey`): listed → 409 `<file> is being copied into
 * compile <id>` (hint `Try again in a moment.`), without a list it is skipped.
 */
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { AllResponse, ApiError, AssetCleanupResponse, AssetListResponse, EntryInfo, GraphEditResponse, GraphResponse, NodeResponse, SaveBase, SaveRequest, SaveResponse } from '../shared/api';
import { isAssetPath, looseAssetKey, referencedAssets, unusedAssets } from '../shared/attachments';
import { defaultCategory, entityNameFromRelPath, isValidEntityName } from '../shared/names';
import { SUBGRAPH_TYPE, type Diagnostic, type FileChange, type GraphChange, type GraphDoc, type NodeTypeDef, type ProjectContext, type HlgFile } from '../shared/types';
import { coerceHlgFile } from '../shared/coerce';
import { GraphEditError, applyGraphEdit, callsGraph, errorKeys, followPorts, graphChangeOf, samePortNames, type GraphEditResult } from '../shared/graphEdit';
import { compareStrings, deepEqual, defineKey, getOwn } from '../shared/util';
import { validateProject } from '../shared/validate';
import { HALUGRAPH_VERSION } from '../shared/version';
import { hasYamlComments, parseGraphYaml, parseNodeTypeYaml, parseHlgYaml, serializeGraphYaml, serializeNodeTypeYaml, serializeHlgYaml, type ParseResult } from '../shared/yaml';
import { AssetIndex } from './assets';
import { Mutex, atomicWrite, readTextIfExists, retryTransient, sha1, walkFiles } from './fsutil';
import type { Git } from './git';
import { GraphChanges, UNDO_CONFLICT_CODE, UNDO_NOTHING_CODE, commitSummary, undoFiles, type ChangeRecord, type FormerFiles, type GraphFiles, type MainFile } from './graphChanges';
import {
  DISK_FULL_HINT,
  GRAPHS_DIR,
  StoreError,
  HLG_FILE,
  assertEntityName,
  entityDir,
  entityExtensions,
  entityFile,
  existingEntityFiles,
  isDiskFullError,
  isInside,
  nonPortableNameProblem,
  relPath,
  safeJoin,
  type EntityFile,
  type EntityKind,
} from './paths';
import { say } from './siteWords';

export { StoreError, isStoreError } from './paths';

/** Default echo-suppression window (spec §5.5: same content hash within 2 s). */
export const ECHO_WINDOW_MS = 2000;
/** Own writes remembered per path within the echo window (older ones are dropped first). */
const OWN_WRITES_PER_PATH = 16;
/** Characters of a commit named to the user. */
const SHORT_SHA = 7;
/** Names listed per kind in a default save message before "(+N more)". */
const MESSAGE_LIST_LIMIT = 8;

export interface StoreOptions {
  /** Millisecond clock used for echo suppression (default Date.now). */
  clock?: () => number;
  /** Echo-suppression window in ms (default 2000). */
  echoWindowMs?: number;
}

/** `ApiError.code` of a save refused because a file changed since its `base`. */
export const STALE_CODE = 'stale';

/** What of a refused save changed on disk since its `base` (`hlg`: field names). */
export type StaleFiles = NonNullable<ApiError['stale']>;

/** A save whose `base` is not what is on disk any more (spec §5.5). Nothing was written, nothing committed. */
export class StaleSaveError extends StoreError {
  readonly stale: StaleFiles;

  constructor(stale: StaleFiles) {
    const names = [
      ...(stale.graphs ?? []).map((n) => `graph ${n}`),
      ...(stale.nodes ?? []).map((n) => `node type ${n}`),
      ...(stale.hlg?.length ? [`project settings (${stale.hlg.join(', ')})`] : []),
    ];
    super(409, `changed on disk since you loaded it: ${names.join(', ')}`, 'Nothing was saved. Load the new version, bring your changes into it, and save again with it as the base.', STALE_CODE);
    this.stale = stale;
  }
}

/** Result of writing one graph / node type. */
export interface WriteResult {
  name: string;
  /** Project-relative file. */
  file: string;
  /** Text now on disk. */
  text: string;
  /** The file did not exist before. */
  created: boolean;
  /** The content on disk changed (false when identical content was already there). */
  changed: boolean;
}

export interface HlgFileResult {
  hlg: HlgFile;
  text: string;
  diagnostics: Diagnostic[];
}

interface ScanResult {
  /** name → project-relative file, sorted by name. */
  entries: EntryInfo[];
  diagnostics: Diagnostic[];
}

/** A checked save: the file texts to write, the names to delete. */
interface SavePlan {
  graphs: [string, string][];
  nodes: [string, string][];
  deleteGraphs: string[];
  deleteNodes: string[];
  hlg: Partial<HlgFile> | null;
  base: SaveBase;
}

interface LoadedEntity<T> {
  name: string;
  file: string;
  text: string;
  value: T;
  diagnostics: Diagnostic[];
}

function serverDiagnostic(code: string, severity: Diagnostic['severity'], file: string, message: string, entity?: { kind: EntityKind; name: string }): Diagnostic {
  const d: Diagnostic = { id: `server:${code}:${file}`, severity, code, message, source: 'server', file };
  if (entity?.kind === 'graph') d.graph = entity.name;
  if (entity?.kind === 'node') d.nodeType = entity.name;
  return d;
}

function entityLabel(kind: EntityKind): string {
  return kind === 'graph' ? 'graph' : 'node type';
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function listNames(names: string[]): string {
  const sorted = [...new Set(names)].sort(compareStrings);
  if (sorted.length <= MESSAGE_LIST_LIMIT) return sorted.join(', ');
  return `${sorted.slice(0, MESSAGE_LIST_LIMIT).join(', ')} (+${sorted.length - MESSAGE_LIST_LIMIT} more)`;
}

/** `a/b/c` → `['a', 'a/b']` (the folders a name lives in). */
function folderPrefixes(name: string): string[] {
  const parts = name.split('/');
  return parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join('/'));
}

/**
 * Why `name` cannot be created next to `existing` on a case-insensitive file system: the existing
 * entity or folder whose spelling differs only in case, or null. Exact matches are not collisions.
 */
/**
 * A file the server cannot replace / delete because of its environment (spec §10), as a StoreError's
 * parts, or null for other errors: EBUSY — and on Windows EPERM / EACCES, what a file held open by
 * another program gives there once the retries are used up — → 409 "another program is holding the file";
 * POSIX EACCES / EPERM → 500 "permission denied"; EROFS → 500 "read-only file system". `rel` is the
 * project-relative path named in the message.
 */
export function fileAccessProblem(
  code: string | undefined,
  rel: string,
  action: 'write' | 'delete',
  platform: NodeJS.Platform = process.platform,
): { status: number; message: string; hint: string } | null {
  const what = `cannot ${action} ${rel}`;
  if (code === 'EBUSY' || (platform === 'win32' && (code === 'EPERM' || code === 'EACCES'))) {
    return {
      status: 409,
      message: `${what}: another program is holding the file (${code})`,
      hint: 'Close the program that has it open (an editor, a sync client such as OneDrive or Dropbox, a virus scan), then try again.',
    };
  }
  if (code === 'EACCES' || code === 'EPERM') {
    return { status: 500, message: `${what}: permission denied (${code})`, hint: say('halugraph needs write permission for the project folder and its files — check their owner and permissions.') };
  }
  if (code === 'EROFS') return { status: 500, message: `${what}: the project is on a read-only file system`, hint: 'Copy the project to a writable folder, or mount this one writable.' };
  // *(M7)* a full disk / quota (spec §5.3, §13.5)
  if (code === 'ENOSPC' || code === 'EDQUOT') return { status: 507, message: `${what}: the disk is full (${code})`, hint: DISK_FULL_HINT };
  return null;
}

export function caseCollision(name: string, existing: Iterable<string>): { kind: 'name' | 'folder'; existing: string; given: string } | null {
  const lower = name.toLowerCase();
  const folders = folderPrefixes(name);
  for (const other of existing) {
    if (other === name) continue;
    if (other.toLowerCase() === lower) return { kind: 'name', existing: other, given: name };
    const otherFolders = folderPrefixes(other);
    for (let i = 0; i < Math.min(folders.length, otherFolders.length); i++) {
      if (folders[i] !== otherFolders[i] && folders[i].toLowerCase() === otherFolders[i].toLowerCase()) {
        return { kind: 'folder', existing: otherFolders[i], given: folders[i] };
      }
    }
  }
  return null;
}

/**
 * Commit message for a save: the trimmed `message`, else `Save: <summary>` listing the graphs, node
 * types, deletions and project settings in the request (spec §5.4), or just `Save` for an empty request.
 * A name that is both written and deleted is only listed as written (that is what save does). `also`: what else is in the
 * commit (the agent's graph changes, `commitSummary`).
 */
export function saveMessage(req: SaveRequest, also = ''): string {
  if (typeof req.message === 'string' && req.message.trim()) return req.message.trim();
  const parts: string[] = [];
  const graphs = isPlainObject(req.graphs) ? Object.keys(req.graphs) : [];
  const nodes = isPlainObject(req.nodes) ? Object.keys(req.nodes) : [];
  const delGraphs = (Array.isArray(req.deleted?.graphs) ? req.deleted.graphs : []).filter((n) => !graphs.includes(n));
  const delNodes = (Array.isArray(req.deleted?.nodes) ? req.deleted.nodes : []).filter((n) => !nodes.includes(n));
  if (graphs.length) parts.push(`graphs ${listNames(graphs)}`);
  if (nodes.length) parts.push(`nodes ${listNames(nodes)}`);
  if (delGraphs.length) parts.push(`deleted graphs ${listNames(delGraphs)}`);
  if (delNodes.length) parts.push(`deleted nodes ${listNames(delNodes)}`);
  if (req.hlg) parts.push('project settings');
  if (also) parts.push(also);
  return parts.length ? `Save: ${parts.join('; ')}` : 'Save';
}

/** Graph `name` plus every graph it (transitively) calls through subgraph nodes. Cycles are cut. */
export function graphClosure(ctx: ProjectContext, name: string): Set<string> {
  const seen = new Set<string>();
  const stack = [name];
  while (stack.length) {
    const g = stack.pop()!;
    if (seen.has(g)) continue;
    seen.add(g);
    for (const node of getOwn(ctx.graphs, g)?.nodes ?? []) {
      if (node.type === SUBGRAPH_TYPE && typeof node.graph === 'string' && node.graph) stack.push(node.graph);
    }
  }
  return seen;
}

/**
 * Diagnostics relevant to compiling `graph`: those of the graph and its subgraph dependencies, of the
 * node types they use, and project-level ones (no graph / node type).
 */
export function diagnosticsForGraph(diagnostics: Diagnostic[], ctx: ProjectContext, graph: string): Diagnostic[] {
  const graphs = graphClosure(ctx, graph);
  const types = new Set<string>();
  for (const g of graphs) for (const node of getOwn(ctx.graphs, g)?.nodes ?? []) types.add(node.type);
  return diagnostics.filter((d) => {
    if (d.graph !== undefined) return graphs.has(d.graph);
    if (d.nodeType !== undefined) return types.has(d.nodeType);
    return true;
  });
}

/** `.hlg` after an undo of a change that renamed the main graph from `before` to `after`; null: it names another by now. */
function undoMain(now: MainFile, renamed: FormerFiles['hlg']): MainFile | null {
  if (!renamed || now.main === renamed.before.main) return now;
  if (now.text === renamed.after.text) return renamed.before;
  if (now.main !== renamed.after.main) return null;
  const { value, diagnostics } = parseHlgYaml(now.text);
  // written again, it would lose what halugraph does not write itself: comments, a layout of its own
  if (diagnostics.some((d) => d.severity === 'error') || serializeHlgYaml(value) !== now.text) return null;
  const { main } = renamed.before;
  return { main, text: serializeHlgYaml({ ...value, main }) };
}

/** An edit writes a graph from what was read of it, and that is without comments: say so when there were some. */
function commentsRemoved(graph: string, [was]: GraphFiles): Diagnostic[] {
  if (!was || !hasYamlComments(was.text)) return [];
  return [serverDiagnostic('comments-removed', 'info', was.file, `the YAML comments in ${was.file} were removed: graphs are written without them`, { kind: 'graph', name: graph })];
}

const undoConflict = (message: string, why = '') =>
  new StoreError(409, message, `${why}Undoing it could cost what was done since, so nothing was changed. Undo the later changes first, or change it by hand.`, UNDO_CONFLICT_CODE);

const changedSince = (names: readonly string[]) =>
  undoConflict(`${listNames([...new Set(names)].sort(compareStrings))} ${new Set(names).size === 1 ? 'was' : 'were'} changed after this`);

export class ProjectStore extends EventEmitter {
  readonly root: string;
  private readonly clock: () => number;
  private readonly echoWindowMs: number;
  /** Per absolute path: the server's own writes (content hash or 'deleted') within the echo window, oldest first. */
  private readonly ownWrites = new Map<string, { hash: string; at: number }[]>();
  /** Per absolute path: own writes / deletes recorded but not done yet (the file still shows the previous state). */
  private readonly inFlight = new Map<string, number>();
  /** Per absolute path: how many own writes / deletes were recorded (never reset; see `ownWriteVersion`). */
  private readonly ownWriteCounts = new Map<string, number>();
  private readonly saveLock = new Mutex();
  /**
   * Files (relative to root) this store deleted since its last successful commit — by a save or a direct
   * DELETE. The next save hands them to git (commitAll `removed`) so case-only renames are committed
   * where git ignores case (core.ignorecase on macOS / Windows).
   */
  private readonly removedSinceCommit = new Set<string>();
  /** The project's `assets/` folder (attached files, spec §12). */
  readonly assets: AssetIndex;
  /** *(graphs by default, spec §5.5)* The agent's batches of this run, and the undos of them. */
  readonly graphChanges = new GraphChanges();
  /** *(agent compiles)* Held asset files by `looseAssetKey` → the compiles copying them (one entry per hold). */
  private readonly heldAssets = new Map<string, string[]>();

  constructor(root: string, opts: StoreOptions = {}) {
    super();
    this.root = path.resolve(root);
    this.assets = new AssetIndex(this.root);
    this.clock = opts.clock ?? Date.now;
    this.echoWindowMs = opts.echoWindowMs ?? ECHO_WINDOW_MS;
  }

  // -------------------------------------------------------------------------
  // echo suppression
  // -------------------------------------------------------------------------

  /**
   * Remember that the server is about to write `content` to `absPath` (null = delete it). Every write
   * within the window is kept (at most OWN_WRITES_PER_PATH per path): the watcher may read the file
   * between two quick writes, or report a delete after the file was re-created — both are our echoes.
   * Entries live twice the window, so a re-check just after the window still knows the latest write.
   */
  recordOwnWrite(absPath: string, content: string | Uint8Array | null): void {
    const now = this.clock();
    for (const [key, entries] of this.ownWrites) {
      const fresh = entries.filter((e) => now - e.at <= 2 * this.echoWindowMs);
      if (fresh.length) this.ownWrites.set(key, fresh);
      else this.ownWrites.delete(key);
    }
    const key = path.resolve(absPath);
    this.ownWriteCounts.set(key, (this.ownWriteCounts.get(key) ?? 0) + 1);
    const entries = this.ownWrites.get(key) ?? [];
    entries.push({ hash: content === null ? 'deleted' : sha1(content), at: now });
    if (entries.length > OWN_WRITES_PER_PATH) entries.splice(0, entries.length - OWN_WRITES_PER_PATH);
    this.ownWrites.set(key, entries);
  }

  /** Record an own write (null = delete) and run `op`, the write itself; `isWriting` is true until it settled. */
  private async ownWrite<T>(absPath: string, content: string | Uint8Array | null, op: () => Promise<T>): Promise<T> {
    this.recordOwnWrite(absPath, content);
    const key = path.resolve(absPath);
    this.inFlight.set(key, (this.inFlight.get(key) ?? 0) + 1);
    try {
      return await op();
    } catch (err) {
      // another program holds the file / no permission: the user's environment, not a halugraph bug
      const problem = fileAccessProblem((err as NodeJS.ErrnoException | null)?.code, relPath(this.root, absPath), content === null ? 'delete' : 'write');
      if (problem) throw new StoreError(problem.status, problem.message, problem.hint);
      throw err;
    } finally {
      const left = (this.inFlight.get(key) ?? 1) - 1;
      if (left > 0) this.inFlight.set(key, left);
      else this.inFlight.delete(key);
    }
  }

  /**
   * True while an own write / delete of `absPath` is recorded but not done: the file does not show it
   * yet, so comparing it with `isLatestOwnWrite` would report the server's previous write as a change.
   */
  isWriting(absPath: string): boolean {
    return this.inFlight.has(path.resolve(absPath));
  }

  /**
   * Changes whenever the server records an own write / delete of `absPath`. A reader compares it before
   * and after reading the file: when it moved, what it read may predate the server's latest write.
   */
  ownWriteVersion(absPath: string): number {
    return this.ownWriteCounts.get(path.resolve(absPath)) ?? 0;
  }

  /**
   * True when `content` (null = file gone) at `absPath` is something the server itself wrote within the
   * window — any of its writes, so a late read of an earlier one is an echo too. Whether the file still
   * holds what the server left there is `isLatestOwnWrite`.
   */
  isOwnWrite(absPath: string, content: string | Uint8Array | null): boolean {
    const entries = this.ownWrites.get(path.resolve(absPath));
    if (!entries) return false;
    const now = this.clock();
    const hash = content === null ? 'deleted' : sha1(content);
    return entries.some((e) => now - e.at <= this.echoWindowMs && e.hash === hash);
  }

  /**
   * True when `content` (null = file gone) is the server's LAST write of `absPath` (within twice the
   * window): the state the server left there. The watcher re-checks an echo of an older write with it, so
   * an external revert to an earlier version (or a delete after the server re-created the file) is
   * still reported.
   */
  isLatestOwnWrite(absPath: string, content: string | Uint8Array | null): boolean {
    const entries = this.ownWrites.get(path.resolve(absPath));
    const last = entries?.[entries.length - 1];
    if (!last || this.clock() - last.at > 2 * this.echoWindowMs) return false;
    return last.hash === (content === null ? 'deleted' : sha1(content));
  }

  // -------------------------------------------------------------------------
  // .hlg
  // -------------------------------------------------------------------------

  /** `.hlg` with its text and yaml diagnostics. Missing → StoreError 404. */
  async readHlgFile(): Promise<HlgFileResult> {
    const text = await readTextIfExists(path.join(this.root, HLG_FILE));
    if (text === null) throw new StoreError(404, `${this.root} has no .hlg file`, 'Run "halugraph init" in the project folder.');
    const parsed = parseHlgYaml(text);
    return { hlg: parsed.value, text, diagnostics: parsed.diagnostics };
  }

  /** The parsed `.hlg` (missing fields defaulted). Missing file → StoreError 404. */
  async readHlg(): Promise<HlgFile> {
    return (await this.readHlgFile()).hlg;
  }

  /** Write `.hlg` (coerced + serialized). Emits `'files'` when the content changed. */
  async writeHlg(hlg: HlgFile): Promise<{ file: string; text: string; changed: boolean }> {
    const res = await this.writeHlgQuiet(hlg);
    if (res.changed) this.emit('files', [{ kind: 'project', name: '', event: 'change' }] satisfies FileChange[]);
    return res;
  }

  // -------------------------------------------------------------------------
  // listing
  // -------------------------------------------------------------------------

  /** Graphs as sorted `{ name, file }` (recursive; .yml preferred over .yaml; dotfiles / temp files / invalid names ignored). */
  async listGraphs(): Promise<EntryInfo[]> {
    return (await this.scan('graph')).entries;
  }

  /** Node types as sorted `{ name, file }`; with `category: true` also the palette category (reads each file). */
  async listNodes(opts: { category?: boolean } = {}): Promise<(EntryInfo & { category?: string })[]> {
    const { entries } = await this.scan('node');
    if (!opts.category) return entries;
    return Promise.all(
      entries.map(async (e) => {
        const text = (await readTextIfExists(path.join(this.root, e.file))) ?? '';
        const def = parseNodeTypeYaml(text, e.name, e.file).value;
        return { ...e, category: def.category?.trim() || defaultCategory(e.name) };
      }),
    );
  }

  // -------------------------------------------------------------------------
  // single entities
  // -------------------------------------------------------------------------

  /** One graph (text + parsed + yaml diagnostics), or null when missing. Invalid name → 400. */
  async readGraph(name: string): Promise<GraphResponse | null> {
    const e = await this.readEntity('graph', name);
    return e && { name: e.name, file: e.file, text: e.text, graph: e.value as GraphDoc, diagnostics: e.diagnostics };
  }

  /** One node type, or null when missing. Invalid name → 400. */
  async readNode(name: string): Promise<NodeResponse | null> {
    const e = await this.readEntity('node', name);
    return e && { name: e.name, file: e.file, text: e.text, nodeType: e.value as NodeTypeDef, diagnostics: e.diagnostics };
  }

  /**
   * Write a graph from a GraphDoc (canonical YAML) or raw YAML text (verbatim; must parse without
   * errors, else StoreError 400). Keeps an existing file's extension; new files get `.yml`.
   */
  async writeGraph(name: string, input: GraphDoc | string): Promise<WriteResult> {
    return this.writeDirect('graph', name, this.prepare('graph', name, input));
  }

  /** Write a node type (NodeTypeDef or YAML text; new files get `.yaml`). */
  async writeNode(name: string, input: NodeTypeDef | string): Promise<WriteResult> {
    return this.writeDirect('node', name, this.prepare('node', name, input));
  }

  /** Delete a graph (both extensions) and the folders it leaves empty below graphs/. Returns deleted files ([] = none). */
  async deleteGraph(name: string): Promise<string[]> {
    return this.deleteDirect('graph', name);
  }

  /** Delete a node type (see deleteGraph). */
  async deleteNode(name: string): Promise<string[]> {
    return this.deleteDirect('node', name);
  }

  // -------------------------------------------------------------------------
  // graph edits
  // -------------------------------------------------------------------------

  /**
   * *(graphs by default, spec §3.5, §5.5)* Apply a batch of graph operations to the files as they are now. An operation that
   * cannot be applied, or a batch that would break the project → StoreError 400 with nothing written. Emits one `'files'`
   * with every change, and records the batch (`change`; absent when nothing changed). `about` is asked when it is written.
   */
  editGraphs(ops: unknown, { summary = '', about = () => ({}) }: { summary?: string; about?: () => { messageId?: string; leftOut?: boolean } } = {}): Promise<GraphEditResponse & { change?: GraphChange }> {
    return this.saveLock.run(async () => {
      const { ctx, hlg, unreadable } = await this.loadForEdit();
      let result: GraphEditResult;
      try {
        result = applyGraphEdit(ctx, ops, unreadable);
      } catch (err) {
        if (err instanceof GraphEditError) throw new StoreError(400, err.message, err.hint);
        throw err;
      }
      const main = result.main !== ctx.main ? result.main : undefined;
      if (main !== undefined && hlg.diagnostics.some((d) => d.severity === 'error')) {
        throw new StoreError(400, `fix ${HLG_FILE} first: it cannot be read without errors, and it names the main graph`, 'See its problems with validate.');
      }
      const deletes = result.changes.filter((c) => c.event === 'unlink').map((c) => c.graph);
      const writes = result.changes.filter((c) => c.event !== 'unlink').map((c): [string, string] => [c.graph, serializeGraphYaml(result.graphs[c.graph])]);
      await this.assertNoCaseCollisions('graph', writes.map(([name]) => name), deletes);

      const graphs = new Map<string, { before: GraphFiles; after: GraphFiles }>();
      for (const name of deletes) graphs.set(name, { before: await this.graphFiles(name), after: [] });
      for (const [name, text] of writes) {
        const before = await this.graphFiles(name);
        graphs.set(name, { before, after: [{ file: this.writableFile('graph', name).rel, text }, ...before.slice(1)] });
      }
      const former: FormerFiles = { graphs, errors: result.formerErrors };
      if (main !== undefined) former.hlg = { before: { text: hlg.text, main: hlg.hlg.main }, after: { text: serializeHlgYaml({ ...hlg.hlg, main }), main } };
      await this.writeGraphFiles([...graphs].map(([name, { before, after }]) => [name, before, after]), former.hlg?.after);
      if (result.changes.length === 0) return { changes: [], diagnostics: result.diagnostics };
      const diagnostics = [...result.diagnostics, ...writes.flatMap(([name]) => commentsRemoved(name, graphs.get(name)!.before))];
      const change = this.graphChanges.add({ summary, changes: result.changes, former, ...about() });
      this.emitGraphs(change, main !== undefined);
      return { changes: result.changes, diagnostics, change };
    });
  }

  /**
   * *(graphs by default, spec §5.5)* Take back graph changes, the newest first: every graph becomes what it was before them,
   * with what was done since still in it (`undoFiles`), and who calls a graph follows its ports (`callersAfterUndo`). StoreError with nothing written: 400 / 404 / 409 (`GraphChanges
   * .toUndo`), 409 `undo-conflict` when that is not possible for all of them, or would bring an error the project had
   * neither before those changes nor now, 409 `undo-nothing`. The undo is a change itself and is returned.
   */
  undoGraphChanges(ids: unknown): Promise<GraphChange> {
    return this.saveLock.run(async () => {
      const records = this.graphChanges.toUndo(ids);
      const { ctx, hlg, unreadable } = await this.loadForEdit();
      const names = [...new Set(records.flatMap((r) => [...r.former.graphs.keys()]))];
      const start = new Map<string, GraphFiles>();
      for (const name of names) start.set(name, await this.graphFiles(name));

      const end = new Map(start);
      const conflicts = new Set<string>();
      for (const { former } of records) {
        for (const [name, files] of former.graphs) {
          const next = undoFiles(name, end.get(name)!, files);
          if (next) end.set(name, next);
          else conflicts.add(name);
        }
      }
      const nowMain: MainFile = { text: hlg.text, main: hlg.hlg.main };
      const main = records.reduce<MainFile | null>((file, { former }) => file && undoMain(file, former.hlg), nowMain);
      if (!main) conflicts.add(HLG_FILE);
      if (!main || conflicts.size) throw changedSince([...conflicts]);

      const after: ProjectContext = { ...ctx, graphs: { ...ctx.graphs }, ...(hlg.exists ? { main: main.main } : {}) };
      for (const name of names) {
        const [file] = end.get(name)!;
        if (file) defineKey(after.graphs, name, parseGraphYaml(file.text, name, file.file).value);
        else delete after.graphs[name];
      }
      const { written, blocked } = this.callersAfterUndo(ctx, after, unreadable);
      for (const name of written) {
        const now = end.get(name) ?? (await this.graphFiles(name));
        if (!start.has(name)) {
          names.push(name);
          start.set(name, now);
        }
        // written again, it would lose them
        if (hasYamlComments(now[0].text)) blocked.push(name);
        end.set(name, [{ file: now[0].file, text: serializeGraphYaml(after.graphs[name]) }, ...now.slice(1)]);
      }
      if (blocked.length) throw changedSince(blocked);

      const changes = names.flatMap((name) => {
        const same = JSON.stringify(start.get(name)) === JSON.stringify(end.get(name));
        // the text can differ where the graph does not: by its layout
        return same ? [] : (graphChangeOf(name, getOwn(ctx.graphs, name), getOwn(after.graphs, name)) ?? { graph: name, event: 'change' as const, added: [], changed: [], removed: [] });
      });
      const files = names.map((name): [string, GraphFiles, GraphFiles] => [name, start.get(name)!, end.get(name)!]);
      if (main.text === hlg.text && files.every(([, was, is]) => JSON.stringify(was) === JSON.stringify(is))) {
        throw new StoreError(409, `${listNames(names)} ${names.length === 1 ? 'is' : 'are'} already as before this change`, 'There is nothing to undo.', UNDO_NOTHING_CODE);
      }
      const errors = errorKeys(validateProject(ctx));
      this.assertUndoKeepsProject(after, [errors, ...records.map((r) => r.former.errors)]);
      const gone = names.filter((name) => !end.get(name)!.length);
      await this.assertNoCaseCollisions('graph', names.filter((name) => end.get(name)!.length && !start.get(name)!.length), gone);

      const renamed = main.text !== hlg.text;
      await this.writeGraphFiles(files, renamed ? main : undefined);
      const change = this.graphChanges.add({
        summary: this.graphChanges.undoSummary(records),
        changes,
        former: { graphs: new Map(files.map(([name, before, now]) => [name, { before, after: now }])), errors, ...(renamed ? { hlg: { before: nowMain, after: main } } : {}) },
        leftOut: records.some((r) => r.leftOut),
        undoes: records.map((r) => r.change.id).reverse(),
      });
      this.emitGraphs(change, renamed);
      return change;
    });
  }

  /**
   * Bring the callers of graphs whose ports an undo changes in step, in `after.graphs`: a renamed port keeps its wires.
   * `written`: the graphs that differ by it. `blocked`: those that would lose a wire made since, or cannot be read.
   */
  private callersAfterUndo(ctx: ProjectContext, after: ProjectContext, unreadable: Readonly<Record<string, string>>): { written: string[]; blocked: string[] } {
    const written = new Set<string>();
    const blocked: string[] = [];
    for (const called of Object.keys(after.graphs)) {
      const [was, is] = [getOwn(ctx.graphs, called), after.graphs[called]];
      if (!was || was === is || samePortNames(was, is)) continue;
      for (const [name, doc] of Object.entries(after.graphs)) {
        if (!doc.nodes.some((n) => callsGraph(n, called))) continue;
        const { doc: next, lost } = followPorts(doc, called, was, is);
        if (next === doc) continue;
        if (getOwn(unreadable, name) !== undefined || lost.some((p) => p.port.connection.length > 0)) blocked.push(name);
        defineKey(after.graphs, name, next);
        written.add(name);
      }
    }
    return { written: [...written], blocked };
  }

  /** An undo may bring back an error only when the project has it now, or had it before one of the undone changes (`known`). */
  private assertUndoKeepsProject(after: ProjectContext, known: readonly (readonly string[])[]): void {
    const count = (keys: readonly string[], key: string) => keys.filter((k) => k === key).length;
    const errors = validateProject(after).filter((d) => d.severity === 'error');
    const keys = errorKeys(errors);
    const broken = errors.find((_, i) => count(keys, keys[i]) > Math.max(...known.map((k) => count(k, keys[i]))));
    if (!broken) return;
    const message = broken.graph === undefined ? 'other graphs were changed after this' : `${broken.graph} was changed after this`;
    throw undoConflict(message, `Undoing it would break the project: ${broken.message}. `);
  }

  /** What a batch and its undo work on. `unreadable`: the graphs that are not read without errors → their file. */
  private async loadForEdit(): Promise<{ ctx: ProjectContext; hlg: Awaited<ReturnType<ProjectStore['loadHlgTolerant']>>; unreadable: Record<string, string> }> {
    const [graphs, nodes, assets, hlg] = await Promise.all([this.loadKind('graph'), this.loadKind('node'), this.assets.record(), this.loadHlgTolerant()]);
    const ctx: ProjectContext = { graphs: {}, nodeTypes: {}, assets };
    const unreadable: Record<string, string> = {};
    for (const g of graphs.loaded) {
      ctx.graphs[g.name] = g.value as GraphDoc;
      if (g.diagnostics.some((d) => d.severity === 'error')) unreadable[g.name] = g.file;
    }
    for (const d of graphs.diagnostics) if (d.severity === 'error' && d.graph !== undefined && d.file !== undefined) unreadable[d.graph] = d.file;
    for (const n of nodes.loaded) ctx.nodeTypes[n.name] = n.value as NodeTypeDef;
    if (hlg.exists) ctx.main = hlg.hlg.main;
    return { ctx, hlg, unreadable };
  }

  /** The files of a graph as they are, the one that counts first. */
  private async graphFiles(name: string): Promise<GraphFiles> {
    return Promise.all(existingEntityFiles(this.root, 'graph', name).map(async (abs) => ({ file: relPath(this.root, abs), text: await fsp.readFile(abs, 'utf8') })));
  }

  /** Turn the files of each graph (`[name, now, next]`) into its next ones, and write `.hlg`: all of it, or nothing. */
  private async writeGraphFiles(graphs: readonly [string, GraphFiles, GraphFiles][], hlg?: MainFile): Promise<void> {
    const abs = (rel: string) => safeJoin(this.root, rel);
    const files = [...new Set(graphs.flatMap(([, now, next]) => [...now, ...next].map((f) => abs(f.file))))];
    const hlgFile = path.join(this.root, HLG_FILE);
    if (hlg) files.push(hlgFile);
    await this.allOrNothing(files, async () => {
      // deletes first, as in a save: a case-only rename
      for (const [, now, next] of graphs) for (const { file } of now) if (!next.some((f) => f.file === file)) await this.deleteFiles('graph', [abs(file)]);
      for (const [name, now, next] of graphs) {
        this.writableFile('graph', name);
        for (const { file, text } of next) if (now.find((f) => f.file === file)?.text !== text) await this.ownWrite(abs(file), text, () => atomicWrite(abs(file), text));
      }
      if (hlg) await this.ownWrite(hlgFile, hlg.text, () => atomicWrite(hlgFile, hlg.text));
    });
  }

  private emitGraphs(change: GraphChange, main: boolean): void {
    const changes: FileChange[] = change.changes.map((c) => ({ kind: 'graph', name: c.graph, event: c.event }));
    if (main) changes.push({ kind: 'project', name: '', event: 'change' });
    this.emit('files', changes);
  }

  /**
   * Run `write`, which writes and deletes `files` (absolute) and no others. When it fails they get back the bytes they
   * had, and its error is thrown; it names a file that could not be put back. Under the save lock.
   */
  private async allOrNothing(files: readonly string[], write: () => Promise<void>): Promise<void> {
    const former = new Map<string, Uint8Array | null>();
    for (const file of files) former.set(file, fs.existsSync(file) ? await fsp.readFile(file) : null);
    const removed = new Set(this.removedSinceCommit);
    try {
      await write();
    } catch (err) {
      const lost: string[] = [];
      const undo = async (file: string, bytes: Uint8Array | null): Promise<void> => {
        const now = fs.existsSync(file) ? await fsp.readFile(file) : null;
        if (bytes === null ? now === null : now !== null && Buffer.compare(now, bytes) === 0) return;
        if (bytes !== null) return this.ownWrite(file, bytes, () => atomicWrite(file, bytes));
        await this.ownWrite(file, null, () => retryTransient(() => fsp.rm(file)));
        await this.pruneEmptyDirs(path.dirname(file), safeJoin(this.root, GRAPHS_DIR));
      };
      // new files go first: on a disk that ignores letter case one of them may be a former file
      for (const [file, bytes] of [...former].sort(([, a], [, b]) => Number(a !== null) - Number(b !== null))) {
        await undo(file, bytes).catch(() => lost.push(relPath(this.root, file)));
      }
      this.removedSinceCommit.clear();
      for (const file of removed) this.removedSinceCommit.add(file);
      if (lost.length) throw new StoreError(500, `${(err as Error).message}; ${lost.join(', ')} could not be put back`, 'Part of the edit is on disk. Look at it with "git status" and "git diff".');
      throw err;
    }
  }

  // -------------------------------------------------------------------------
  // bulk
  // -------------------------------------------------------------------------

  /**
   * Everything the validator / resolver needs, read from disk, plus yaml diagnostics of every file and
   * server diagnostics (ignored files, missing .hlg). Never throws on content problems.
   */
  async loadContext(): Promise<{ ctx: ProjectContext; diagnostics: Diagnostic[] }> {
    const [hlg, graphs, nodes, assets] = await Promise.all([this.loadHlgTolerant(), this.loadKind('graph'), this.loadKind('node'), this.assets.record()]);
    const ctx: ProjectContext = { graphs: {}, nodeTypes: {}, assets };
    for (const g of graphs.loaded) ctx.graphs[g.name] = g.value as GraphDoc;
    for (const n of nodes.loaded) ctx.nodeTypes[n.name] = n.value as NodeTypeDef;
    if (hlg.exists) ctx.main = hlg.hlg.main;
    const diagnostics = [
      ...hlg.diagnostics,
      ...graphs.diagnostics,
      ...nodes.diagnostics,
      ...graphs.loaded.flatMap((g) => g.diagnostics),
      ...nodes.loaded.flatMap((n) => n.diagnostics),
    ];
    return { ctx, diagnostics };
  }

  /** GET /api/all: `.hlg` (defaults when missing) + every graph and node type with text and yaml diagnostics. */
  async loadAll(): Promise<AllResponse> {
    const [hlg, graphs, nodes, assets] = await Promise.all([this.loadHlgTolerant(), this.loadKind('graph'), this.loadKind('node'), this.assets.list()]);
    const all: AllResponse = { hlg: hlg.hlg, assets, graphs: {}, nodes: {} };
    for (const g of graphs.loaded) all.graphs[g.name] = { file: g.file, text: g.text, graph: g.value as GraphDoc, diagnostics: g.diagnostics };
    for (const n of nodes.loaded) all.nodes[n.name] = { file: n.file, text: n.text, nodeType: n.value as NodeTypeDef, diagnostics: n.diagnostics };
    return all;
  }

  /**
   * yaml + server + validator diagnostics from disk (GET /api/validate). With `graph`, only those
   * relevant to compiling it (see diagnosticsForGraph); an invalid graph name → 400, an unknown one → 404.
   */
  async validate(graph?: string): Promise<Diagnostic[]> {
    if (graph !== undefined) {
      assertEntityName('graph', graph);
      if (!entityFile(this.root, 'graph', graph).exists) throw await this.unknownGraph(graph, 404);
    }
    const { ctx, diagnostics } = await this.loadContext();
    const all = [...diagnostics, ...validateProject(ctx)];
    return graph === undefined ? all : diagnosticsForGraph(all, ctx, graph);
  }

  /**
   * POST /api/save: validate the whole request (StoreError 400 before anything is written), delete the
   * listed entities (a name that is also written is kept), write graphs / node types / `.hlg` whose
   * content changed, then `git add -A` + commit (message: see saveMessage). Saves are serialized.
   * Deletes run before writes, so a case-only rename (write `Foo`, delete `foo`) cannot delete the file
   * it just wrote on a case-insensitive disk (both spellings are one file there); the deleted files are
   * also dropped from git's index first, so git records the new spelling (see Git.commitAll `removed`).
   * A git failure → StoreError 500 (the files stay written). Emits `'saved'`. *(tracked prompts, spec §6.7)*
   * `duringCommit` runs around the `git add` and the commit (`ConversationStore.duringCommit`).
   * With `req.base`, a file that is neither the base nor what this save makes of it → StaleSaveError (409) before the
   * first write or delete.
   */
  save(req: SaveRequest, git: Git, opts: { duringCommit?: <T>(commit: () => Promise<T>) => Promise<T> } = {}): Promise<SaveResponse> {
    const { duringCommit = (commit) => commit() } = opts;
    return this.saveLock.run(async () => {
      const plan = this.planSave(req);
      await this.assertNoCaseCollisions('graph', plan.graphs.map(([n]) => n), plan.deleteGraphs);
      await this.assertNoCaseCollisions('node', plan.nodes.map(([n]) => n), plan.deleteNodes);
      await this.assertNotStale(plan);
      const changes: FileChange[] = [];
      const deleted: string[] = [];
      for (const [kind, names] of [['graph', plan.deleteGraphs], ['node', plan.deleteNodes]] as const) {
        for (const name of names) {
          const files = await this.deleteEntity(kind, name);
          if (files.length) changes.push({ kind, name, event: 'unlink' });
          deleted.push(...files);
        }
      }
      const written: string[] = [];
      for (const [kind, docs] of [['graph', plan.graphs], ['node', plan.nodes]] as const) {
        for (const [name, text] of docs) {
          const res = await this.writeEntity(kind, name, text);
          if (res.changed) {
            written.push(res.file);
            changes.push({ kind, name, event: res.created ? 'add' : 'change' });
          }
        }
      }
      if (plan.hlg) {
        const res = await this.writeHlgQuiet(await this.mergeHlg(plan.hlg));
        if (res.changed) {
          written.push(res.file);
          changes.push({ kind: 'project', name: '', event: 'change' });
        }
      }
      const unsaved = await this.uncommittedChanges(git);
      const message = saveMessage(req, commitSummary(unsaved));
      let commit: string | null;
      try {
        const removed = [...this.removedSinceCommit];
        // no upload lands in assets/ between listing the unreferenced files and `git add -A` (it would be
        // committed although no graph references it): placements wait for the commit
        commit = await this.assets.pausePlacements(async () => {
          const leaveUntracked = (await this.assetReferences()).unreferenced;
          return duringCommit(() => git.commitAll(message, { removed, leaveUntracked }));
        });
        for (const file of removed) this.removedSinceCommit.delete(file);
      } catch (err) {
        // *(M7)* a full disk while committing → 507 (spec §5.3)
        if (isDiskFullError(err)) throw new StoreError(507, 'files were saved, but the git commit failed: the disk is full', DISK_FULL_HINT);
        const hint = (await git.isIgnored())
          ? `The project folder is ignored by the enclosing git repository (${(await git.toplevel()) ?? 'its .gitignore'}), so nothing can be committed. Run "git init" in the project folder to give it its own history, or stop ignoring the folder.`
          : 'Check the project with "git status" in a terminal (is it a git repository? is git configured?).';
        throw new StoreError(500, `files were saved, but the git commit failed: ${(err as Error).message}`, hint);
      }
      this.graphChanges.saved(commit?.slice(0, SHORT_SHA) ?? null, unsaved);
      const response: SaveResponse = { commit, message, written, deleted };
      this.emit('saved', response, changes);
      return response;
    });
  }

  /** *(graphs by default)* The unsaved graph changes of which git still sees something: not what was committed in a terminal. */
  private async uncommittedChanges(git: Git): Promise<ChangeRecord[]> {
    const unsaved = this.graphChanges.unsaved();
    if (!unsaved.length) return [];
    const files = await git.uncommitted([GRAPHS_DIR]);
    const graphs = new Set([...files].map((f) => entityNameFromRelPath(f.slice(GRAPHS_DIR.length + 1))));
    return unsaved.filter(({ change }) => change.changes.some((c) => graphs.has(c.graph)));
  }

  /**
   * *(M7)* Run `fn` under the save lock: saves, `PUT` / `DELETE` of graphs and node types and the asset cleanup
   * wait until it ended (gitRoutes.ts: a pull's merge, spec §13.8).
   */
  withSaveLock<T>(fn: () => Promise<T>): Promise<T> {
    return this.saveLock.run(fn);
  }

  /**
   * *(agent compiles, spec §5.6 step 3)* Hold attachment `files` (`assets/…` paths) for compile `compileId`'s snapshot:
   * the clean-up treats them as used until the returned release is called (idempotent).
   */
  holdAssets(files: readonly string[], compileId: string): () => void {
    const keys = [...new Set(files.map(looseAssetKey))];
    for (const key of keys) this.heldAssets.set(key, [...(this.heldAssets.get(key) ?? []), compileId]);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const key of keys) {
        const holders = this.heldAssets.get(key) ?? [];
        const i = holders.indexOf(compileId);
        if (i >= 0) holders.splice(i, 1);
        if (holders.length) this.heldAssets.set(key, holders);
        else this.heldAssets.delete(key);
      }
    };
  }

  /** *(agent compiles)* The compile a held file is being copied into (the oldest hold), or undefined. */
  private heldBy(file: string): string | undefined {
    return this.heldAssets.get(looseAssetKey(file))?.[0];
  }

  /** GET /api/assets: every file in `assets/` and where the graphs on disk reference it. */
  async assetList(): Promise<AssetListResponse> {
    const { assets, refs } = await this.assetReferences();
    return { assets: assets.map((a) => ({ ...a, referencedBy: refs.get(a.file) ?? [] })) };
  }

  /**
   * POST /api/assets/cleanup: delete unreferenced files from `assets/` — `files` (project-relative
   * `assets/…` paths) or, when omitted, every file no graph on disk references. A listed file that a graph
   * references → 409 (hint: where), an unknown one → 404, a malformed one → 400; nothing is deleted then.
   * The removal of files git tracks is committed on its own (`Git.commitPaths`, message `Clean up unused
   * attachments: <names>`) and emits `'saved'`; untracked ones need no commit (a commit that fails because the
   * disk is full → 507, any other failure → 500; the files stay removed). Runs under the save lock.
   */
  cleanupAssets(files: string[] | undefined, git: Git): Promise<AssetCleanupResponse> {
    return this.saveLock.run(async () => {
      const hint = 'Pass {"files": ["assets/<hash>-<name>", …]} or {} for every unused file (list them with GET /api/assets).';
      if (files !== undefined && (!Array.isArray(files) || files.some((f) => typeof f !== 'string'))) throw new StoreError(400, '"files" must be a list of asset paths', hint);
      for (const f of files ?? []) if (!isAssetPath(f)) throw new StoreError(400, `${JSON.stringify(f)} is not an attachment file`, hint);
      const { assets, refs, mentioned, unreferenced } = await this.assetReferences();
      const known = new Set(assets.map((a) => a.file));
      // *(agent compiles)* a file a compile snapshot is copying is used: skipped without a list (409 below with one)
      const targets = files === undefined ? unreferenced.filter((f) => this.heldBy(f) === undefined) : [...new Set(files)];
      for (const f of targets) {
        if (!known.has(f)) throw new StoreError(404, `${f} does not exist`, 'List the files with GET /api/assets — it may have been removed already.');
        const where = refs.get(f);
        if (where?.length) {
          const uses = where.slice(0, 5).map((r) => `graph "${r.graph}", node "${r.node}" (attachment "${r.name}")`);
          throw new StoreError(409, `${f} is still used`, `It is attached in ${uses.join('; ')}${where.length > 5 ? ` and ${where.length - 5} more` : ''}. Remove those attachments and save first, or leave the file out.`);
        }
        const files = mentioned.get(f);
        if (files?.length) {
          throw new StoreError(
            409,
            `${f} may still be used`,
            `${listNames(files)} ${files.length > 1 ? 'mention' : 'mentions'} it, but ${files.length > 1 ? 'these graph files cannot be read' : 'that graph file cannot be read'} (YAML errors, or an ignored file name) — fix ${files.length > 1 ? 'them' : 'it'} first (see the Problems panel), or leave the file out.`,
          );
        }
        const copying = this.heldBy(f);
        if (copying !== undefined) throw new StoreError(409, `${f} is being copied into compile ${copying}`, 'Try again in a moment.');
      }
      if (!targets.length) return { removed: [], commit: null };
      const tracked = await git.tracked(targets);
      const removed = await this.assets.remove(targets);
      const committed = removed.filter((f) => tracked.has(f));
      let commit: string | null = null;
      if (committed.length) {
        const message = `Clean up unused attachments: ${listNames(committed.map((f) => path.posix.basename(f).replace(/^[0-9a-f]{16}-/, '')))}`;
        try {
          commit = await git.commitPaths(message, committed);
        } catch (err) {
          // *(M7)* the clean-up is what a user runs when the disk is full: that is a 507 too (spec §5.3)
          if (isDiskFullError(err)) throw new StoreError(507, 'the files were removed, but the git commit failed: the disk is full', DISK_FULL_HINT);
          throw new StoreError(500, `the files were removed, but the git commit failed: ${(err as Error).message}`, 'Check the project with "git status" in a terminal; the next save commits the removal.');
        }
        if (commit) this.emit('saved', { commit, message, written: [], deleted: removed } satisfies SaveResponse, [] satisfies FileChange[]);
      }
      return { removed, commit };
    });
  }

  /**
   * The asset listing, where graphs on disk reference each file, and the unreferenced files (sorted).
   * "Used" errs on the side of keeping a file (spec §12; AGENTS.md rule 30): a reference in another
   * Unicode form or case counts (`refs` is keyed by the listed file, matched with `looseAssetKey`;
   * `unreferenced` comes from the shared `unusedAssets`), because a normalization- / case-insensitive
   * file system (macOS, Windows) opens the file through it. `mentioned`: files named (by their `<hash16>-` prefix) in graph files whose attachments cannot be
   * read reliably — YAML errors, or ignored files (invalid name, duplicate `.yaml`) — by file. They are
   * never counted as unreferenced: cleaning up (or leaving untracked) an upload such a graph attaches
   * would lose it once the YAML is fixed.
   */
  private async assetReferences(): Promise<{
    assets: Awaited<ReturnType<AssetIndex['list']>>;
    refs: ReturnType<typeof referencedAssets>;
    mentioned: Map<string, string[]>;
    unreferenced: string[];
  }> {
    const [assets, graphs, files] = await Promise.all([this.assets.list(), this.loadKind('graph'), walkFiles(path.join(this.root, GRAPHS_DIR)).catch(() => [] as string[])]);
    const docs: Record<string, GraphDoc> = {};
    for (const g of graphs.loaded) docs[g.name] = g.value as GraphDoc;
    const byKey = new Map<string, { graph: string; node: string; name: string }[]>();
    for (const [file, where] of referencedAssets(docs)) {
      const key = looseAssetKey(file);
      byKey.set(key, [...(byKey.get(key) ?? []), ...where]);
    }
    const refs: ReturnType<typeof referencedAssets> = new Map();
    for (const a of assets) {
      const where = byKey.get(looseAssetKey(a.file));
      if (where) refs.set(a.file, where);
    }
    const clean = new Set(graphs.loaded.filter((g) => !g.diagnostics.some((d) => d.severity === 'error')).map((g) => g.file));
    const texts = new Map(graphs.loaded.filter((g) => !clean.has(g.file)).map((g) => [g.file, g.text] as const));
    for (const rel of files) {
      const file = `${GRAPHS_DIR}/${rel}`;
      if (entityNameFromRelPath(rel) === null || clean.has(file) || texts.has(file)) continue;
      const text = await readTextIfExists(path.join(this.root, file)).catch(() => null);
      if (text !== null) texts.set(file, text);
    }
    const mentioned = new Map<string, string[]>();
    for (const a of assets) {
      const prefix = path.posix.basename(a.file).slice(0, 17); // "<hash16>-"
      const where = [...texts].filter(([, text]) => text.includes(prefix)).map(([file]) => file);
      if (where.length) mentioned.set(a.file, where.sort(compareStrings));
    }
    const unused = unusedAssets(docs, Object.fromEntries(assets.map((a) => [a.file, a])));
    return { assets, refs, mentioned, unreferenced: unused.filter((f) => !refs.has(f) && !mentioned.has(f)) };
  }

  /** The StoreError for a graph that does not exist, with the existing graphs as hint. */
  async unknownGraph(name: string, status: 400 | 404): Promise<StoreError> {
    const known = (await this.listGraphs()).map((g) => g.name);
    const hint = known.length ? `Existing graphs: ${known.slice(0, 20).join(', ')}${known.length > 20 ? ', …' : ''}` : 'The project has no graphs yet.';
    return new StoreError(status, `unknown graph "${name}"`, hint);
  }

  // -------------------------------------------------------------------------
  // internals
  // -------------------------------------------------------------------------

  private planSave(req: SaveRequest): SavePlan {
    if (!isPlainObject(req)) throw new StoreError(400, 'save request must be a JSON object');
    const docs = (kind: EntityKind, value: unknown): [string, string][] => {
      if (value === undefined) return [];
      const field = kind === 'graph' ? 'graphs' : 'nodes';
      if (!isPlainObject(value)) throw new StoreError(400, `"${field}" must be an object keyed by name`);
      return Object.entries(value).map(([name, doc]) => {
        assertEntityName(kind, name);
        if (!isPlainObject(doc)) throw new StoreError(400, `${field}["${name}"] must be an object`);
        return [name, kind === 'graph' ? serializeGraphYaml(doc as unknown as GraphDoc) : serializeNodeTypeYaml(doc as unknown as NodeTypeDef)];
      });
    };
    const graphs = docs('graph', req.graphs);
    const nodes = docs('node', req.nodes);
    for (const [name] of graphs) this.writableFile('graph', name);
    for (const [name] of nodes) this.writableFile('node', name);
    if (req.deleted !== undefined && !isPlainObject(req.deleted)) throw new StoreError(400, '"deleted" must be an object { graphs?, nodes? }');
    const deletions = (kind: EntityKind, value: unknown, keep: [string, string][]): string[] => {
      if (value === undefined) return [];
      if (!Array.isArray(value)) throw new StoreError(400, `"deleted.${kind === 'graph' ? 'graphs' : 'nodes'}" must be a list of names`);
      const written = new Set(keep.map(([n]) => n));
      for (const name of value) {
        if (typeof name !== 'string') throw new StoreError(400, 'deleted names must be strings');
        assertEntityName(kind, name);
      }
      return [...new Set(value as string[])].filter((n) => !written.has(n));
    };
    const deleteGraphs = deletions('graph', req.deleted?.graphs, graphs);
    const deleteNodes = deletions('node', req.deleted?.nodes, nodes);
    if (req.hlg !== undefined && req.hlg !== null && !isPlainObject(req.hlg)) throw new StoreError(400, '"hlg" must be an object');
    return { graphs, nodes, deleteGraphs, deleteNodes, hlg: (req.hlg ?? null) as Partial<HlgFile> | null, base: this.saveBase(req.base) };
  }

  /** The checked `base` of a save (null counts as absent). */
  private saveBase(base: unknown): SaveBase {
    if (base === undefined || base === null) return {};
    const hint = 'Send "base": {"graphs": {"<name>": "<the file text you loaded>" or null when there was no file}, "nodes": {…}, "hlg": {"<field>": <former value>}}, or leave it out.';
    if (!isPlainObject(base)) throw new StoreError(400, '"base" must be an object { graphs?, nodes?, hlg? }', hint);
    for (const field of ['graphs', 'nodes', 'hlg'] as const) {
      const value = base[field];
      if (value === undefined || value === null) continue;
      if (!isPlainObject(value)) throw new StoreError(400, `"base.${field}" must be an object`, hint);
      if (field === 'hlg') continue;
      for (const [name, text] of Object.entries(value)) {
        if (text !== null && typeof text !== 'string') throw new StoreError(400, `base.${field}[${JSON.stringify(name)}] must be the file's text or null`, hint);
      }
    }
    return { graphs: base.graphs ?? undefined, nodes: base.nodes ?? undefined, hlg: base.hlg ?? undefined } as SaveBase;
  }

  /** StaleSaveError when a file named in the plan's base changed since. Runs under the save lock. */
  private async assertNotStale(plan: SavePlan): Promise<void> {
    const changed = async (kind: EntityKind, base: Record<string, string | null> | undefined, writes: [string, string][], deletes: string[]): Promise<string[]> => {
      const out: string[] = [];
      for (const [name, next] of [...writes, ...deletes.map((n): [string, null] => [n, null])]) {
        const was = getOwn<string | null>(base, name);
        if (was === undefined) continue;
        const file = entityFile(this.root, kind, name);
        const now = file.exists ? await readTextIfExists(file.abs) : null;
        if (now !== was && now !== next) out.push(name);
      }
      return out.sort(compareStrings);
    };
    const stale: StaleFiles = {};
    const graphs = await changed('graph', plan.base.graphs, plan.graphs, plan.deleteGraphs);
    const nodes = await changed('node', plan.base.nodes, plan.nodes, plan.deleteNodes);
    if (graphs.length) stale.graphs = graphs;
    if (nodes.length) stale.nodes = nodes;
    if (plan.hlg && plan.base.hlg) {
      const now = (await this.loadHlgTolerant()).hlg as unknown as Record<string, unknown>;
      const next = coerceHlgFile(await this.mergeHlg(plan.hlg)) as unknown as Record<string, unknown>;
      const base = plan.base.hlg as Record<string, unknown>;
      // a field sent without a former value had none
      const fields = Object.entries(plan.hlg).flatMap(([key, value]) => {
        const was = (Object.hasOwn(base, key) ? base[key] : undefined) ?? undefined;
        return value === undefined || deepEqual(now[key], was) || deepEqual(now[key], next[key]) ? [] : [key];
      });
      if (fields.length) stale.hlg = fields.sort(compareStrings);
    }
    if (Object.keys(stale).length) throw new StaleSaveError(stale);
  }

  /** `.hlg` fields given in a save (undefined = not given) over the current file (or its defaults). */
  private async mergeHlg(given: Partial<HlgFile>): Promise<HlgFile> {
    const current = (await this.loadHlgTolerant()).hlg;
    const merged: Record<string, unknown> = { ...current };
    for (const [key, value] of Object.entries(given)) if (value !== undefined) merged[key] = value;
    return merged as unknown as HlgFile;
  }

  /**
   * Portability of names about to be created (existing entities are left alone):
   *  - 400 when Windows cannot store the name (a reserved device name like `con` / `aux` / `com1`, or a
   *    folder ending in a dot — nonPortableNameProblem), on every platform;
   *  - 409 when it differs only in case from an existing entity (or folder) of the same kind — or from
   *    another name in the same request. `deleted` names do not count (renaming `Main` → `main` in one save
   *    is fine: deletions happen first).
   */
  private async assertNoCaseCollisions(kind: EntityKind, names: string[], deleted: string[] = []): Promise<void> {
    if (!names.length) return;
    const gone = new Set(deleted);
    const known = new Set((await this.scan(kind)).entries.map((e) => e.name).filter((n) => !gone.has(n)));
    for (const name of names) {
      if (known.has(name)) continue;
      const problem = isValidEntityName(name) ? nonPortableNameProblem(name) : null; // (invalid names: 400 from the write)
      if (problem) {
        const label = entityLabel(kind);
        throw new StoreError(
          400,
          `${label} name "${name}" cannot be used: ${problem}`,
          'Such names break the project on Windows (the file cannot be created or committed there). Choose a different name, e.g. add a word: "console", "aux-bus".',
        );
      }
      const clash = caseCollision(name, known);
      if (clash) {
        const label = entityLabel(kind);
        const dir = entityDir(kind);
        const message =
          clash.kind === 'name'
            ? `${label} "${name}" differs only in upper/lower case from the existing ${label} "${clash.existing}"`
            : `${label} "${name}": its folder "${clash.given}" differs only in upper/lower case from the existing folder "${clash.existing}" (${dir}/${clash.existing}/)`;
        throw new StoreError(
          409,
          message,
          `Such names collide on macOS and Windows, where they are the same file. Use "${clash.existing}"${clash.kind === 'folder' ? ` as the folder (${name.replace(clash.given, clash.existing)})` : ''}, or choose a different name. To change only the case, delete the old spelling in the same save.`,
        );
      }
      known.add(name);
    }
  }

  /** Validate input for writeGraph / writeNode and turn it into the text to write. */
  private prepare(kind: EntityKind, name: string, input: unknown): string {
    assertEntityName(kind, name);
    if (typeof input === 'string') {
      const parsed: ParseResult<unknown> = kind === 'graph' ? parseGraphYaml(input, name) : parseNodeTypeYaml(input, name);
      const error = parsed.diagnostics.find((d) => d.severity === 'error');
      if (error) {
        const where = error.line !== undefined ? ` (line ${error.line}${error.column !== undefined ? `, column ${error.column}` : ''})` : '';
        throw new StoreError(
          400,
          `${entityLabel(kind)} "${name}" YAML has errors: ${error.code}: ${error.message}${where}`,
          kind === 'graph' ? 'Fix the YAML — the format is in docs/spec.md §3.2 — or send a parsed "graph" object instead.' : 'Fix the YAML — the format is in docs/spec.md §3.3 — or send a parsed "nodeType" object instead.',
        );
      }
      return input;
    }
    if (!isPlainObject(input)) {
      throw new StoreError(400, `expected a ${entityLabel(kind)} object or YAML text`, 'Send {"graph": {...}} / {"nodeType": {...}} or {"text": "<yaml>"}.');
    }
    return kind === 'graph' ? serializeGraphYaml(input as unknown as GraphDoc) : serializeNodeTypeYaml(input as unknown as NodeTypeDef);
  }

  /** The file an entity is written to; StoreError 409 when a folder occupies that path. */
  private writableFile(kind: EntityKind, name: string): EntityFile {
    const target = entityFile(this.root, kind, name);
    if (!target.exists && fs.statSync(target.abs, { throwIfNoEntry: false })?.isDirectory()) {
      throw new StoreError(409, `cannot write ${entityLabel(kind)} "${name}": ${target.rel} is a folder`, `Rename or remove the folder ${target.rel}/ — the ${entityLabel(kind)} "${name}" is stored in a file with that path.`);
    }
    return target;
  }

  private async writeEntity(kind: EntityKind, name: string, text: string): Promise<WriteResult> {
    const target = this.writableFile(kind, name);
    const before = target.exists ? await readTextIfExists(target.abs) : null;
    if (before === text) return { name, file: target.rel, text, created: false, changed: false };
    await this.ownWrite(target.abs, text, () => atomicWrite(target.abs, text));
    return { name, file: target.rel, text, created: before === null, changed: true };
  }

  private async writeHlgQuiet(hlg: HlgFile): Promise<{ file: string; text: string; changed: boolean }> {
    if (!isPlainObject(hlg)) throw new StoreError(400, '"hlg" must be an object');
    const file = path.join(this.root, HLG_FILE);
    const text = serializeHlgYaml(hlg);
    if ((await readTextIfExists(file)) === text) return { file: HLG_FILE, text, changed: false };
    await this.ownWrite(file, text, () => atomicWrite(file, text));
    return { file: HLG_FILE, text, changed: true };
  }

  /** writeGraph / writeNode: case check + write under the save lock, then `'files'`. */
  private writeDirect(kind: EntityKind, name: string, text: string): Promise<WriteResult> {
    return this.saveLock.run(async () => {
      await this.assertNoCaseCollisions(kind, [name]);
      const res = await this.writeEntity(kind, name, text);
      if (res.changed) this.emit('files', [{ kind, name: res.name, event: res.created ? 'add' : 'change' }] satisfies FileChange[]);
      return res;
    });
  }

  /** deleteGraph / deleteNode under the save lock, then `'files'`. */
  private deleteDirect(kind: EntityKind, name: string): Promise<string[]> {
    return this.saveLock.run(async () => {
      const files = await this.deleteEntity(kind, name);
      if (files.length) this.emit('files', [{ kind, name, event: 'unlink' }] satisfies FileChange[]);
      return files;
    });
  }

  private deleteEntity(kind: EntityKind, name: string): Promise<string[]> {
    return this.deleteFiles(kind, existingEntityFiles(this.root, kind, name));
  }

  private async deleteFiles(kind: EntityKind, files: readonly string[]): Promise<string[]> {
    const deleted: string[] = [];
    for (const abs of files) {
      try {
        await this.ownWrite(abs, null, () => retryTransient(() => fsp.rm(abs))); // (Windows: a reader may hold it for a moment)
        deleted.push(relPath(this.root, abs));
        this.removedSinceCommit.add(relPath(this.root, abs));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    }
    if (files.length) await this.pruneEmptyDirs(path.dirname(files[0]), safeJoin(this.root, entityDir(kind)));
    return deleted;
  }

  /** rmdir `dir` and its parents while they are empty, stopping at (and keeping) `stop`. */
  private async pruneEmptyDirs(dir: string, stop: string): Promise<void> {
    let current = dir;
    // strictly below `stop` (compared by the platform's rules: case-insensitive on Windows)
    while (isInside(current, stop) && !isInside(stop, current)) {
      try {
        await fsp.rmdir(current);
      } catch {
        return; // not empty (or already gone)
      }
      current = path.dirname(current);
    }
  }

  private async readEntity(kind: EntityKind, name: string): Promise<LoadedEntity<GraphDoc | NodeTypeDef> | null> {
    const target = entityFile(this.root, kind, name);
    if (!target.exists) return null;
    const text = await readTextIfExists(target.abs);
    if (text === null) return null;
    return this.parseEntity(kind, name, target.rel, text);
  }

  private parseEntity(kind: EntityKind, name: string, file: string, text: string): LoadedEntity<GraphDoc | NodeTypeDef> {
    const parsed: ParseResult<GraphDoc | NodeTypeDef> = kind === 'graph' ? parseGraphYaml(text, name, file) : parseNodeTypeYaml(text, name, file);
    return { name, file, text, value: parsed.value, diagnostics: parsed.diagnostics };
  }

  /** Scan graphs/ or nodes/: valid names → preferred file; problems → server diagnostics. */
  private async scan(kind: EntityKind): Promise<ScanResult> {
    const dir = entityDir(kind);
    const exts = entityExtensions(kind);
    const files = await walkFiles(path.join(this.root, dir));
    const byName = new Map<string, string[]>();
    const diagnostics: Diagnostic[] = [];
    for (const rel of files) {
      const name = entityNameFromRelPath(rel);
      if (name === null) continue; // not a .yml / .yaml file
      const file = `${dir}/${rel}`;
      if (!isValidEntityName(name)) {
        diagnostics.push(
          serverDiagnostic('invalid-file-name', 'warning', file, `${file} is ignored: ${entityLabel(kind)} names may only use letters, digits, "_", "." and "-" in each folder / file name — rename the file`),
        );
        continue;
      }
      const list = byName.get(name) ?? [];
      list.push(file);
      byName.set(name, list);
    }
    const entries: EntryInfo[] = [];
    for (const [name, list] of byName) {
      list.sort((a, b) => exts.findIndex((e) => a.endsWith(e)) - exts.findIndex((e) => b.endsWith(e)));
      entries.push({ name, file: list[0] });
      for (const other of list.slice(1)) {
        diagnostics.push(
          serverDiagnostic('duplicate-file', 'warning', other, `${other} is ignored because ${list[0]} defines the same ${entityLabel(kind)} "${name}" — delete or rename one of them`, { kind, name }),
        );
      }
    }
    entries.sort((a, b) => compareStrings(a.name, b.name));
    return { entries, diagnostics };
  }

  private async loadKind(kind: EntityKind): Promise<{ loaded: LoadedEntity<GraphDoc | NodeTypeDef>[]; diagnostics: Diagnostic[] }> {
    const { entries, diagnostics } = await this.scan(kind);
    const loaded: LoadedEntity<GraphDoc | NodeTypeDef>[] = [];
    await Promise.all(
      entries.map(async (e) => {
        try {
          const text = await fsp.readFile(path.join(this.root, e.file), 'utf8');
          loaded.push(this.parseEntity(kind, e.name, e.file, text));
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') return; // deleted while loading
          diagnostics.push(serverDiagnostic('read-error', 'error', e.file, `${e.file} could not be read: ${(err as Error).message}`, { kind, name: e.name }));
        }
      }),
    );
    loaded.sort((a, b) => compareStrings(a.name, b.name));
    return { loaded, diagnostics };
  }

  private async loadHlgTolerant(): Promise<{ hlg: HlgFile; text: string; exists: boolean; diagnostics: Diagnostic[] }> {
    try {
      const res = await this.readHlgFile();
      return { hlg: res.hlg, text: res.text, exists: true, diagnostics: res.diagnostics };
    } catch {
      return {
        hlg: { halugraph: HALUGRAPH_VERSION, name: path.basename(this.root), description: '', main: 'main' },
        text: '',
        exists: false,
        diagnostics: [serverDiagnostic('missing-hlg', 'error', HLG_FILE, 'The project has no .hlg file — run "halugraph init" in the project folder')],
      };
    }
  }
}
