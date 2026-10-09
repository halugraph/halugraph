/**
 * The site store (spec §13.13 Storage): `data_dir/sites/`, the gateway's copy of every published snapshot. It never
 * reads a name a workspace sent as a file name: snapshot files are `f/<n>` (n = arrival order), versions and staging
 * folders are random hex made here.
 *
 *   sites/                     halugraph 0700 (made at start when publishing is on; the host CLI never creates it)
 *     index.json               0600 (an empty one written at start when it is missing and v/ holds nothing, so that a
 *                              missing index is always a lost one): {schema:1, users: {<id>: {login, default?, epoch,
 *                              sites: {<project id>: {version, compile, slug, publishedAt, bytes, files, skipped,
 *                              sha256, orphaned?}}, previousLogin?, previousLoginAt?}}, retired: [{version, since,
 *                              bytes}], quarantined: [{version, userId, projectId, slug, by, at, reason, until, compile,
 *                              publishedAt, bytes, files}]}
 *     blocks.json              0600: {schema:1, users: {<id>: {by, at, reason}}} — apart, so rebuilding the index never lifts one
 *     featured.json            *(featured, spec §13.16)* 0600: the pins of the Featured page in page order (the format:
 *                              `featuredFile.ts`); missing = no pins, written at the first pin; never touched by
 *                              `rebuildSiteIndex`
 *     .lock                    `withFileLock`, shared with the host CLI; the files are written atomically under it
 *     .staging/<24 hex>/       a publish in progress: f/<n>, then manifest.json (same file system as v/)
 *     v/<24 hex>/              one snapshot: manifest.json ({schema:1, userId, projectId, slug, compile, publishedAt,
 *                              skipped, files: [[path, size, sha256 first 32 hex, n], …]} in code-point order of path),
 *                              f/<n>, and quarantine.json ({by, at, reason, until}) when an admin or the CLI took it down,
 *                              retired.json ({at}) when the store retired it (replaced, unpublished, trashed, a retired
 *                              user) — both written under the lock before the index, best effort, and removed again
 *                              when the index write fails; `rebuildSiteIndex` never makes a marked version live
 *
 * * **The switch** (`SiteStaging.commit`, step 3 of §13.13): under `withFileLock(sites/.lock)` (which also serializes
 *   this process) both files are re-read from disk; the user's epoch must equal the one the publish started with
 *   (`cancelled`), no block may stand (`publish-blocked`), `max_sites` (orphans count; a republish is not one more:
 *   `too-many-sites`), and `stillValid()` (the project exists with the archived slug: `project-gone`). Then the staging
 *   folder is renamed to `v/<version>`, `v/` fsynced, the index written (the old version → `retired`) and `sites/`
 *   fsynced. A failure before the index is written removes `v/<version>` and the staging folder.
 * * **Epochs** only grow: every unpublish (also of nothing: a trash during a first publish) and every block sets
 *   `max(previous + 1, clock ms)`, so a rebuilt index never lowers one.
 * * **Freshness**: both files are kept in memory and re-read when their `(ino, size, mtime, ctime)` changed — checked
 *   every `refreshMs` (default 1 s; the gateway) by an unref'd timer, so a host-CLI change is seen within 1 s. This
 *   process's own writes update the memory at once.
 * * **Damaged storage** (`state()`, diagnostic `cloud-sites-damaged`): `index.json` or `blocks.json` exists but is not a
 *   regular file ≤ 64 MiB (opened `O_NOFOLLOW|O_NONBLOCK`: a link or a FIFO is never followed or waited on), not JSON or
 *   not of the schema; or `index.json` is missing while `v/` holds a snapshot. Then every change and every publish is
 *   refused (`sites-unavailable`) and the sweep deletes nothing. A damage message names the file and the rule, never
 *   the file's content. `inspectSiteStorage` makes the same checks read-only, without the lock (the doctor).
 * * **Every write is checked first**: the new `index.json` / `blocks.json` text must pass the store's own read check
 *   (`checkedIndexText`), so a bug fails its one write instead of leaving a file every later read calls damaged.
 * * **The sweep** (`sweep(profiles)`; the gateway runs it in the background, `startSiteSweeps`): retired versions 5 min
 *   after they were retired, quarantined ones at their `until`, unnamed `v/*` and unowned `.staging/*` older than 1 h
 *   (never a folder holding `quarantine.json`, never a name this store does not make); orphans (a site whose project
 *   is gone from the profile: reported once, `orphaned` kept in the index) are re-attached to a project of the same
 *   user with the same slug and no site of its own (the default follows); a login change is a host change (the old
 *   login kept as `previousLogin`). Users missing from `profiles` (a profile that cannot be read) are left alone. When
 *   the index write fails (a full disk) the expired versions and leftovers are deleted anyway (nothing serves them, and
 *   the space is needed then) and the sweep then throws; their index entries go at a later sweep.
 * * **Manifests** are loaded on demand, single-flight per version, into a compact form (an NFC path → index map, sizes
 *   in a `Float64Array`, the ETags as one string, a sorted path list for folder tests) kept in an LRU of
 *   `MANIFEST_CACHE_BYTES` counted as path bytes + 100 per file. A manifest that fails its schema, or a file whose
 *   `fstat` size differs from it, throws `sites-unavailable` (503, logged as damaged storage).
 * * The host CLI (`sitesCli.ts`, `users retire`) opens the same store with `create: false, refreshMs: 0`; it marks
 *   (retired / quarantined), the gateway's sweep deletes.
 * * *(featured, spec §13.16 Pins)* `featured.json` is read like the other two files (the same freshness, the same
 *   `O_NOFOLLOW|O_NONBLOCK` regular file of at most 64 MiB) and checked by `featuredTextProblem`; every change runs
 *   under the lock on a fresh read and writes `featured.json` **first**, then `index.json` and `blocks.json`, then fsyncs
 *   `sites/` — so a crash between them leaves a pin removed and a site still up, never the reverse.
 *   * **Damage is contained**: a damaged `featured.json` (`cloud-featured-damaged`, logged once) makes `featured()`
 *     answer `{state: 'damaged', pins: [], problem}` and `pin` / `unpin` / `markHidden` refuse (`featured-unavailable`);
 *     `state()` stays `ok`, sites are served, and takedowns go on without touching the file.
 *   * `pin` (pin, approve, move; `FeaturedPinResult`): under the lock it re-reads the files, refuses a request whose
 *     `expectPinned` no longer holds (`pins-changed`: a move or an approval of a work unpinned meanwhile never becomes
 *     a new pin), a new pin or an approval without a live site (`not-published`), calls the caller's `check`, then
 *     `build-changed`, `bad-position`, `too-many-pins` (new pins only). A new pin takes the live build; `approve` takes
 *     it and renews `approvedAt` / `approvedBy`, also when it is the build already approved; `at` alone moves and never
 *     approves; nothing to do is `unchanged` and writes nothing.
 *   * `unpin` and `markHidden` compare on `pinnedAt` when given (a pin unpinned and pinned again meanwhile is left
 *     alone).
 *   * **Takedowns** (`unpublish`, `unpublishAll`, `block`) remove the work's (the user's) pins in their own locked write
 *     — also when no site is left — and push them to `out.unpinned` (`FEATURED_TAKEDOWN_REASON`; `block` → `blocked`).
 *     A failed `featured.json` write never fails a takedown: it is logged, the removals are kept in memory as
 *     **pending** (`pending: true` in `out`; `featured()` leaves them out at once) and written at the next locked write
 *     of this process (a publish, a pin, the sweep …); a failed retry stays pending.
 *   * The sweep **re-keys** the pin of a re-attached orphan to the new project id in the same write
 *     (`SiteSweepEvents.repinned`; the approval kept — the snapshot is the same bytes), unless that id is pinned too.
 *
 * Library code: the injected clock, never `Date.now`; no `localeCompare`.
 */
import { createHash, randomBytes } from 'node:crypto';
import { constants as FS, type Stats } from 'node:fs';
import fsp, { type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { isValidSlug } from '../../shared/cloudNames';
import { isCompileIdText } from '../../shared/compileIds';
import { MAX_SITE_PATH_BYTES, MAX_SITE_PATH_TOTAL_BYTES, siteManifestProblem, sitePathProblem, siteUtf8Bytes, type SiteRefusal } from '../../shared/sitePaths';
import { ensurePrivateDir, errCode, withFileLock, writeFileAtomic, type Owner } from '../auth/files';
import type { FeaturedUnpinReason } from '../../shared/cloudApi';
import { FEATURED_REFUSAL_TEXT } from '../../shared/featured';
import type {
  AuditLog,
  Clock,
  FeaturedFileState,
  FeaturedHiddenUpdate,
  FeaturedOut,
  FeaturedPin,
  FeaturedPinRequest,
  FeaturedPinResult,
  FeaturedRemoved,
  FeaturedStoreErrorCode,
  PublishConfig,
  QuarantinedSnapshot,
  SiteManifest,
  SiteRecord,
  SiteStaging,
  SiteStore,
  SiteSweepEvents,
  SiteUnpublishReason,
  UserProfile,
  UserSites,
} from '../contracts';
import { approvePin, checkedFeaturedText, FEATURED_FILE, FEATURED_TAKEDOWN_REASON, featuredTextProblem, findPin, insertPin, movePin, parseFeatured, removePins, setHidden } from './featuredFile';

export const SITE_INDEX_SCHEMA = 1;
/** A retired snapshot is deleted this long after it was retired (a request that looked it up just before can finish). */
export const RETIRED_KEEP_MS = 5 * 60_000;
/** An admin or CLI takedown keeps the snapshot this long as evidence. */
export const QUARANTINE_MS = 30 * 24 * 3600_000;
/** Unnamed `v/*` and unowned `.staging/*` older than this are crash leftovers. */
export const LEFTOVER_AGE_MS = 3600_000;
/** The manifest LRU (path bytes + `MANIFEST_FILE_COST` per file). */
export const MANIFEST_CACHE_BYTES = 64 * 1024 * 1024;
export const MANIFEST_FILE_COST = 100;
/** `index.json` / `blocks.json` larger than this are damaged (the doctor's limit too). */
export const MAX_SITES_FILE_BYTES = 64 * 1024 * 1024;
/** A manifest larger than this is damaged (20 000 files with 2 MiB of paths take ~3.5 MiB). */
export const MAX_MANIFEST_BYTES = 16 * 1024 * 1024;
/** The hard cap of `max_site_files` (spec §13.13 Configuration). */
export const MAX_SITE_FILES_CAP = 20_000;
/** The spec's defaults, for a store opened without a publishing configuration (the host CLI). */
export const DEFAULT_SITE_LIMITS: Pick<PublishConfig, 'maxSites' | 'maxSiteBytes' | 'maxSiteFiles'> = { maxSites: 10, maxSiteBytes: 100 * 1024 * 1024, maxSiteFiles: 5000 };

/** `v/<version>/retired.json`: the store retired this version (replaced, unpublished, trashed, retired user). */
export const RETIRED_MARK = 'retired.json';
/** `v/<version>/quarantine.json`: an admin or the CLI took it down (evidence). */
export const QUARANTINE_MARK = 'quarantine.json';

const HEX24 = /^[0-9a-f]{24}$/;
const HEX12 = /^[0-9a-f]{12}$/;
const HEX32 = /^[0-9a-f]{32}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const USER_KEY = /^[1-9][0-9]{0,15}$/;

export type SiteStoreErrorCode =
  | 'sites-unavailable'
  | 'cancelled'
  | 'too-many-sites'
  | 'publish-blocked'
  | 'project-gone'
  | 'not-published'
  | 'refused-content'
  | 'too-large'
  // *(featured, spec §13.16)* SiteStore.pin's refusals (`FeaturedStoreErrorCode`)
  | 'not-served'
  | 'build-changed'
  | 'feature-opt-out'
  | 'too-many-pins'
  | 'bad-position'
  | 'pins-changed'
  | 'featured-unavailable';

/** A refusal of the store: `code` is the API / operation code (spec §13.13 API); `refusal` the structured reason. */
export class SiteStoreError extends Error {
  constructor(
    readonly code: SiteStoreErrorCode,
    message: string,
    readonly refusal?: SiteRefusal,
  ) {
    super(message);
    this.name = 'SiteStoreError';
  }
}

/** Test hooks (fault injection): throw to fail that step. */
export interface SiteStoreFaults {
  /** Before staged file `n` is created. */
  write?(n: number): void | Promise<void>;
  /** Before the switch renames the staging folder into `v/`. */
  rename?(): void | Promise<void>;
  /** Before `index.json` is written. */
  indexWrite?(): void | Promise<void>;
  /** Each time a manifest is read from disk. */
  manifestRead?(version: string): void;
  /** A refresh read changed files and is about to put them in memory. */
  refreshRead?(): void | Promise<void>;
  /** *(featured)* Before `featured.json` is written (a takedown goes on and keeps its removals pending). */
  featuredWrite?(): void | Promise<void>;
}

export interface SiteStoreOptions {
  dataDir: string;
  clock: Clock;
  /** The limits of staging and the switch (default `DEFAULT_SITE_LIMITS`). */
  publish?: Pick<PublishConfig, 'maxSites' | 'maxSiteBytes' | 'maxSiteFiles'> | null;
  log?: (line: string) => void;
  /** Owner of files a root process creates (the host CLI after its privilege drop: the data folder's). */
  owner?: Owner | null;
  /** Make `sites/` (the gateway, at start). false: open an existing one only (the host CLI). Default true. */
  create?: boolean;
  /** Re-check both files every this many ms (default 1000; 0: no timer — the host CLI). */
  refreshMs?: number;
  /** The manifest LRU's budget (default `MANIFEST_CACHE_BYTES`). */
  manifestCacheBytes?: number;
  faults?: SiteStoreFaults;
}

/** A quarantined snapshot (spec §13.13 Access and takedown), as the admin page lists it (the contract's type). */
export type { QuarantinedSnapshot };

/** `UserSites` as this store keeps them (the contract's `previousLogin` included). */
export type LocalUserSites = UserSites;

export interface LocalSiteStore extends SiteStore {
  readonly dir: string;
  ofUser(userId: number): LocalUserSites;
  all(): LocalUserSites[];
  /** Every quarantined snapshot. */
  quarantined(): QuarantinedSnapshot[];
  /** Why the storage is damaged, or null. */
  damage(): string | null;
  /** Re-read the files now when they changed (what the timer does; `featured.json` too). */
  refresh(): Promise<void>;
  unpublish(userId: number, projectId: string, reason: SiteUnpublishReason, quarantine?: { by: string; reason: string; purge?: boolean }, out?: FeaturedOut): Promise<SiteRecord | null>;
  featured(): FeaturedFileState;
  pin(r: FeaturedPinRequest): Promise<FeaturedPinResult>;
  unpin(userId: number, projectId: string | null, reason: FeaturedUnpinReason, o?: { pinnedAt?: string }): Promise<FeaturedRemoved[]>;
  markHidden(updates: readonly FeaturedHiddenUpdate[]): Promise<void>;
}

// ---------------------------------------------------------------------------------------------- the files

interface IndexSite {
  version: string;
  compile: string;
  slug: string;
  publishedAt: string;
  bytes: number;
  files: number;
  skipped: number;
  sha256: string;
  orphaned?: true;
}
interface IndexUser {
  login: string;
  default?: string;
  epoch: number;
  sites: Record<string, IndexSite>;
  previousLogin?: string;
  previousLoginAt?: string;
}
interface IndexRetired {
  version: string;
  since: string;
  bytes: number;
}
interface SitesIndex {
  schema: 1;
  users: Record<string, IndexUser>;
  retired: IndexRetired[];
  quarantined: QuarantinedSnapshot[];
}
interface Block {
  by: string;
  at: string;
  reason: string;
}
interface BlocksFile {
  schema: 1;
  users: Record<string, Block>;
}

/** *(featured)* `featured.json` as a locked step read it. */
interface FeaturedNow {
  /** `(ino, size, mtime, ctime)` when it was read. */
  key: string;
  /** As on disk (empty while damaged). */
  raw: FeaturedPin[];
  /** Without the pending removals: what every change starts from. */
  pins: FeaturedPin[];
  damage: string | null;
}
/** *(featured)* What a locked step writes to `featured.json`. */
interface FeaturedChange {
  pins: FeaturedPin[];
  /** A takedown's removals: a failed write never fails it (they stay pending); they go to `out` either way. */
  takedown?: { removed: FeaturedRemoved[]; out?: FeaturedOut };
}

const emptyIndex = (): SitesIndex => ({ schema: 1, users: {}, retired: [], quarantined: [] });
const emptyBlocks = (): BlocksFile => ({ schema: 1, users: {} });

class Damaged extends Error {}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isText = (v: unknown, max = 4096): v is string => typeof v === 'string' && v.length <= max;
const isTime = (v: unknown): v is string => typeof v === 'string' && v.length <= 64 && Number.isFinite(Date.parse(v));
const userIdOf = (k: string): number | null => (USER_KEY.test(k) && Number.isSafeInteger(Number(k)) ? Number(k) : null);

function need(ok: boolean, what: string): void {
  if (!ok) throw new Damaged(what);
}

/** Check a parsed `index.json` (throws `Damaged` naming the first problem). */
function parseIndex(raw: unknown): SitesIndex {
  need(isObj(raw), 'index.json is not a JSON object');
  const r = raw as Record<string, unknown>;
  need(r.schema === SITE_INDEX_SCHEMA, typeof r.schema === 'number' && Number.isSafeInteger(r.schema) ? `index.json has schema ${r.schema}, not ${SITE_INDEX_SCHEMA}` : 'index.json has no schema number');
  need(isObj(r.users) && Array.isArray(r.retired) && Array.isArray(r.quarantined), 'index.json lacks users, retired or quarantined');
  const users: Record<string, IndexUser> = {};
  for (const [k, v] of Object.entries(r.users as Record<string, unknown>)) {
    need(userIdOf(k) !== null && isObj(v), 'index.json: a user entry is malformed');
    const u = v as Record<string, unknown>;
    need(isText(u.login, 256) && isCount(u.epoch) && isObj(u.sites), `index.json: user ${k}`);
    need(u.default === undefined || (typeof u.default === 'string' && HEX12.test(u.default)), `index.json: user ${k}: default`);
    need(u.previousLogin === undefined || (isText(u.previousLogin, 256) && isTime(u.previousLoginAt)), `index.json: user ${k}: previousLogin`);
    const sites: Record<string, IndexSite> = {};
    for (const [pid, sv] of Object.entries(u.sites as Record<string, unknown>)) {
      need(HEX12.test(pid) && isObj(sv), `index.json: user ${k}: a site entry is malformed`);
      const s = sv as Record<string, unknown>;
      need(
        typeof s.version === 'string' &&
          HEX24.test(s.version) &&
          isCompileIdText(s.compile) &&
          isText(s.slug, 64) &&
          isTime(s.publishedAt) &&
          isCount(s.bytes) &&
          isCount(s.files) &&
          isCount(s.skipped) &&
          typeof s.sha256 === 'string' &&
          HEX64.test(s.sha256) &&
          (s.orphaned === undefined || s.orphaned === true),
        `index.json: user ${k}: site ${pid}`,
      );
      sites[pid] = s as unknown as IndexSite;
    }
    users[k] = { ...(u as unknown as IndexUser), sites };
  }
  for (const x of r.retired as unknown[]) {
    need(isObj(x) && typeof x.version === 'string' && HEX24.test(x.version) && isTime(x.since) && isCount(x.bytes), 'index.json: retired');
  }
  for (const x of r.quarantined as unknown[]) {
    need(
      isObj(x) &&
        typeof x.version === 'string' &&
        HEX24.test(x.version) &&
        isCount(x.userId) &&
        typeof x.projectId === 'string' &&
        HEX12.test(x.projectId) &&
        isText(x.slug, 64) &&
        isText(x.by, 256) &&
        isTime(x.at) &&
        isText(x.reason, 1024) &&
        isTime(x.until) &&
        isCompileIdText(x.compile) &&
        isText(x.publishedAt, 64) &&
        isCount(x.bytes) &&
        isCount(x.files),
      'index.json: quarantined',
    );
  }
  return { schema: 1, users, retired: r.retired as IndexRetired[], quarantined: r.quarantined as QuarantinedSnapshot[] };
}

/**
 * The text of `index` to write, after the store's own read check of exactly that text: a bug (text a check refuses,
 * e.g. an overlong field) fails the one write instead of leaving a file every later read calls damaged.
 */
function checkedIndexText(index: SitesIndex): string {
  const text = `${JSON.stringify(index)}\n`;
  try {
    parseIndex(JSON.parse(text));
  } catch (e) {
    throw new Error(`index.json was not written: the store could not read it again (${e instanceof Damaged ? e.message : (e as Error).message})`);
  }
  return text;
}

/** The same for `blocks.json`. */
function checkedBlocksText(blocks: BlocksFile): string {
  const text = `${JSON.stringify(blocks)}\n`;
  try {
    parseBlocks(JSON.parse(text));
  } catch (e) {
    throw new Error(`blocks.json was not written: the store could not read it again (${e instanceof Damaged ? e.message : (e as Error).message})`);
  }
  return text;
}

/** Check a parsed `blocks.json`. */
function parseBlocks(raw: unknown): BlocksFile {
  need(isObj(raw) && (raw as Record<string, unknown>).schema === 1 && isObj((raw as Record<string, unknown>).users), 'blocks.json is not {schema: 1, users: {…}}');
  const users: Record<string, Block> = {};
  for (const [k, v] of Object.entries((raw as { users: Record<string, unknown> }).users)) {
    need(userIdOf(k) !== null && isObj(v) && isText(v.by, 256) && isTime(v.at) && isText(v.reason, 1024), 'blocks.json: a block entry is malformed');
    const e = v as Record<string, unknown>;
    users[k] = { by: e.by as string, at: e.at as string, reason: e.reason as string };
  }
  return { schema: 1, users };
}

/**
 * Why the text of `index.json` is not an index this store accepts — the store's own check, so the doctor calls damaged
 * exactly what the gateway does (`cloud-sites-damaged`) — or null. The reason names no content of the file beyond ids
 * the check has already validated.
 */
export function siteIndexTextProblem(text: string): string | null {
  try {
    parseIndex(parseJson(Buffer.from(text, 'utf8'), 'index.json'));
    return null;
  } catch (e) {
    return e instanceof Damaged ? e.message : 'index.json cannot be checked';
  }
}

/** The same for `blocks.json`. */
export function siteBlocksTextProblem(text: string): string | null {
  try {
    parseBlocks(parseJson(Buffer.from(text, 'utf8'), 'blocks.json'));
    return null;
  } catch (e) {
    return e instanceof Damaged ? e.message : 'blocks.json cannot be checked';
  }
}

/** `(ino, size, mtime, ctime)` of a path (not followed), or "missing". */
async function statKey(file: string): Promise<string> {
  try {
    const st = await fsp.lstat(file);
    return `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}:${st.mode}`;
  } catch (e) {
    if (errCode(e) === 'ENOENT') return 'missing';
    return `error:${errCode(e) ?? 'unknown'}`;
  }
}

/**
 * Read a private file of `sites/` the safe way: `O_RDONLY|O_NOFOLLOW|O_NONBLOCK`, `fstat` a regular file of at most
 * `max` bytes. → its bytes, or null when it does not exist; throws `Damaged` otherwise.
 */
async function readPrivate(file: string, max: number): Promise<Buffer | null> {
  let fh: FileHandle;
  try {
    fh = await fsp.open(file, FS.O_RDONLY | FS.O_NOFOLLOW | FS.O_NONBLOCK);
  } catch (e) {
    if (errCode(e) === 'ENOENT') return null;
    throw new Damaged(`${path.basename(file)} cannot be opened (${errCode(e) ?? (e as Error).message})`);
  }
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw new Damaged(`${path.basename(file)} is not a regular file`);
    if (st.size > max) throw new Damaged(`${path.basename(file)} is larger than ${max} bytes`);
    return await fh.readFile();
  } catch (e) {
    if (e instanceof Damaged) throw e;
    throw new Damaged(`${path.basename(file)} cannot be read (${errCode(e) ?? (e as Error).message})`);
  } finally {
    await fh.close();
  }
}

function parseJson(buf: Buffer, name: string): unknown {
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    throw new Damaged(`${name} is not valid JSON`);
  }
}

/** Whether `p` exists (not followed). */
const exists = async (p: string) =>
  fsp.lstat(p).then(
    () => true,
    () => false,
  );

async function fsyncDir(dir: string): Promise<void> {
  const fh = await fsp.open(dir, FS.O_RDONLY | FS.O_DIRECTORY);
  try {
    await fh.sync();
  } finally {
    await fh.close();
  }
}

/** Code-point order (not UTF-16 code-unit order) — the manifest's file order. */
export function compareCodePoints(a: string, b: string): number {
  const ia = a[Symbol.iterator]();
  const ib = b[Symbol.iterator]();
  for (;;) {
    const x = ia.next();
    const y = ib.next();
    if (x.done || y.done) return x.done && y.done ? 0 : x.done ? -1 : 1;
    const cx = x.value.codePointAt(0)!;
    const cy = y.value.codePointAt(0)!;
    if (cx !== cy) return cx - cy;
  }
}

// ---------------------------------------------------------------------------------------------- manifests

/** A loaded manifest in compact form (see the module header). */
export interface CompactSiteManifest extends SiteManifest {
  userId: number;
  projectId: string;
  slug: string;
  publishedAt: string;
  skipped: number;
  /** The snapshot file of entry `i`: `f/<n>`. */
  fileNumber(i: number): number;
  /** Paths in manifest order (code-point order). */
  path(i: number): string;
  readonly files: number;
  readonly bytes: number;
  /** The LRU cost: path bytes + `MANIFEST_FILE_COST` per file. */
  readonly cost: number;
}

/**
 * Parse a snapshot's `manifest.json` (see the module header for the shape). Throws `SiteStoreError('sites-unavailable')`
 * when it is not one the store writes: the schema, the ids, every entry `[path (1…1024 characters, unique in NFC),
 * size, 32 hex, n]` with the `n` a permutation of 0…N−1, at most 20 000 files and 2 MiB of paths, `index.html` among
 * them.
 */
export function parseSiteManifest(bytes: Buffer, version: string): CompactSiteManifest {
  const bad = (why: string) => new SiteStoreError('sites-unavailable', `the manifest of ${version} is damaged: ${why}`);
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw bad('not valid JSON');
  }
  if (!isObj(raw)) throw bad('not a JSON object');
  const r = raw;
  if (r.schema !== 1) throw bad(`schema ${JSON.stringify(r.schema)}`);
  if (!(typeof r.userId === 'number' && Number.isSafeInteger(r.userId) && r.userId > 0)) throw bad('userId');
  if (!(typeof r.projectId === 'string' && HEX12.test(r.projectId))) throw bad('projectId');
  if (!isText(r.slug, 64) || !isCompileIdText(r.compile) || !isTime(r.publishedAt)) throw bad('slug, compile or publishedAt');
  const skipped = r.skipped === undefined ? 0 : r.skipped;
  if (!isCount(skipped)) throw bad('skipped');
  const list = r.files;
  if (!Array.isArray(list) || list.length === 0 || list.length > MAX_SITE_FILES_CAP) throw bad('files');
  const count = list.length;
  const byPath = new Map<string, number>();
  const paths: string[] = new Array(count);
  const sizes = new Float64Array(count);
  const numbers = new Uint32Array(count);
  const seenN = new Uint8Array(count);
  const etags: string[] = new Array(count);
  let pathBytes = 0;
  let total = 0;
  const tops = new Set<string>();
  for (let i = 0; i < count; i++) {
    const e = list[i];
    if (!Array.isArray(e) || e.length !== 4) throw bad(`entry ${i}`);
    const [p, size, sha, n] = e as unknown[];
    if (typeof p !== 'string' || p === '') throw bad(`entry ${i}: path`);
    const pb = siteUtf8Bytes(p);
    if (pb > MAX_SITE_PATH_BYTES) throw bad(`entry ${i}: path`);
    if (!isCount(size) || typeof sha !== 'string' || !HEX32.test(sha) || !isCount(n) || n >= count || seenN[n]) throw bad(`entry ${i}`);
    seenN[n] = 1;
    const nfc = p.normalize('NFC');
    if (byPath.has(nfc)) throw bad(`entry ${i}: a path twice`);
    byPath.set(nfc, i);
    paths[i] = nfc;
    sizes[i] = size;
    numbers[i] = n;
    etags[i] = sha;
    pathBytes += pb;
    total += size;
    const slash = nfc.indexOf('/');
    tops.add(slash < 0 ? nfc : nfc.slice(0, slash));
  }
  if (pathBytes > MAX_SITE_PATH_TOTAL_BYTES) throw bad('more than 2 MiB of paths');
  if (!byPath.has('index.html')) throw bad('no index.html');
  const etagText = etags.join('');
  const sorted = [...paths].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const topNames = [...tops].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const orig = list as unknown[][];
  return {
    version,
    compile: r.compile as string,
    userId: r.userId as number,
    projectId: r.projectId as string,
    slug: r.slug as string,
    publishedAt: r.publishedAt as string,
    skipped,
    files: count,
    bytes: total,
    cost: pathBytes + MANIFEST_FILE_COST * count,
    topNames,
    size: (i) => sizes[i],
    etag: (i) => `"${etagText.slice(i * 32, i * 32 + 32)}"`,
    fileNumber: (i) => numbers[i],
    path: (i) => orig[i][0] as string,
    lookup: (p) => byPath.get(p) ?? -1,
    isFolder(p) {
      const prefix = `${p}/`;
      let lo = 0;
      let hi = sorted.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (sorted[mid] < prefix) lo = mid + 1;
        else hi = mid;
      }
      return lo < sorted.length && sorted[lo].startsWith(prefix);
    },
  };
}

// ---------------------------------------------------------------------------------------------- the store

const iso = (ms: number) => new Date(ms).toISOString();

/** Open (and, with `create`, make) `data_dir/sites/` (see the module header). */
export async function openSiteStore(o: SiteStoreOptions): Promise<LocalSiteStore> {
  const dir = path.join(o.dataDir, 'sites');
  const indexFile = path.join(dir, 'index.json');
  const blocksFile = path.join(dir, 'blocks.json');
  const featuredFile = path.join(dir, FEATURED_FILE);
  const lockFile = path.join(dir, '.lock');
  const vRoot = path.join(dir, 'v');
  const stagingRoot = path.join(dir, '.staging');
  const limits = o.publish ?? DEFAULT_SITE_LIMITS;
  const log = o.log ?? (() => undefined);
  const owner = o.owner ?? null;
  const faults = o.faults ?? {};
  const cacheBudget = o.manifestCacheBytes ?? MANIFEST_CACHE_BYTES;
  const now = () => o.clock.now();

  if (o.create !== false) {
    await ensurePrivateDir(dir, owner);
    const fh = await fsp.open(dir, FS.O_RDONLY | FS.O_DIRECTORY | FS.O_NOFOLLOW);
    try {
      // made by an older run with another mode: the snapshots are private to the gateway
      if (((await fh.stat()).mode & 0o777) !== 0o700) await fh.chmod(0o700);
    } finally {
      await fh.close();
    }
    // an empty index from the start: from then on a missing index.json is always a lost one, and a crash inside the
    // first switch leaves an unnamed v/* (a leftover the sweep deletes after 1 h), not damaged storage. Never over a
    // lost index (v/ holds snapshots) or a damaged one (the file exists).
    await withFileLock(
      lockFile,
      async () => {
        if ((await statKey(indexFile)) !== 'missing' || (await hasSnapshots())) return;
        await writeFileAtomic(indexFile, checkedIndexText(emptyIndex()), { owner });
        await fsyncDir(dir);
      },
      { owner },
    );
  }

  // ---------------------------------------------------------------- memory
  let index = emptyIndex();
  let blocks = emptyBlocks();
  let indexKey: string | null = null;
  let blocksKey: string | null = null;
  let indexDamage: string | null = null;
  let blocksDamage: string | null = null;
  let reportedDamage: string | null = null;
  let closed = false;
  /** Staging folders of publishes in progress in this process → their bytes so far. */
  const inProgress = new Map<string, { bytes: number }>();
  /** *(featured)* `featured.json` as last read or written (empty while damaged), its stat key and its damage. */
  let featuredPins: FeaturedPin[] = [];
  let featuredKey: string | null = null;
  let featuredDamage: string | null = null;
  let reportedFeaturedDamage: string | null = null;
  /** A takedown's removals whose `featured.json` write failed: hidden from `featured()`, written at the next locked write. */
  let pending: FeaturedRemoved[] = [];

  const damage = () => indexDamage ?? blocksDamage;
  const noteDamage = () => {
    const d = damage();
    if (d !== null && d !== reportedDamage) log(`gateway: cloud-sites-damaged: ${d} — nothing is served or deleted until it is repaired (restore index.json, or halugraph-cloud sites rebuild-index)`);
    reportedDamage = d;
    const f = featuredDamage;
    if (f !== null && f !== reportedFeaturedDamage) log(`gateway: cloud-featured-damaged: ${f} — the Featured page shows nothing and pins cannot change until it is repaired (restore featured.json, or delete it: every pin is lost); sites are served as usual`);
    reportedFeaturedDamage = f;
  };
  /** The pins without the pending removals (what `featured()` shows and every change starts from). */
  const effective = (pins: readonly FeaturedPin[]): FeaturedPin[] =>
    pending.length === 0 ? [...pins] : pins.filter((p) => !pending.some((r) => r.pin.userId === p.userId && r.pin.projectId === p.projectId && r.pin.pinnedAt === p.pinnedAt));

  /** `featured.json` from disk (no cache); never throws: damage is reported, not raised. */
  async function readFeatured(): Promise<FeaturedNow> {
    const key = await statKey(featuredFile);
    try {
      const buf = await readPrivate(featuredFile, MAX_SITES_FILE_BYTES);
      if (buf === null) return { key, raw: [], pins: [], damage: null };
      const text = buf.toString('utf8');
      const problem = featuredTextProblem(text);
      if (problem !== null) return { key, raw: [], pins: [], damage: problem };
      const raw = parseFeatured(text);
      return { key, raw, pins: effective(raw), damage: null };
    } catch (e) {
      return { key, raw: [], pins: [], damage: e instanceof Damaged ? e.message : `featured.json cannot be read (${errCode(e) ?? (e as Error).message})` };
    }
  }

  /** Whether `v/` holds a snapshot (a missing index is then damaged, not empty). */
  async function hasSnapshots(): Promise<boolean> {
    try {
      return (await fsp.readdir(vRoot)).some((n) => HEX24.test(n));
    } catch (e) {
      if (errCode(e) === 'ENOENT') return false;
      throw e;
    }
  }

  /** Both files from disk (no cache); throws `Damaged`. */
  async function readBoth(): Promise<{ index: SitesIndex; blocks: BlocksFile }> {
    const ib = await readPrivate(indexFile, MAX_SITES_FILE_BYTES);
    let idx: SitesIndex;
    if (ib === null) {
      if (await hasSnapshots()) throw new Damaged('index.json is missing while v/ holds snapshots (a lost index is not an empty one)');
      idx = emptyIndex();
    } else idx = parseIndex(parseJson(ib, 'index.json'));
    const bb = await readPrivate(blocksFile, MAX_SITES_FILE_BYTES);
    return { index: idx, blocks: bb === null ? emptyBlocks() : parseBlocks(parseJson(bb, 'blocks.json')) };
  }

  let refreshing: Promise<void> | null = null;
  /** Bumped by every write of this process: a refresh that read before it must not put older files in memory. */
  let generation = 0;
  async function doRefresh(): Promise<void> {
    const gen = generation;
    const [ik, bk, fk] = await Promise.all([statKey(indexFile), statKey(blocksFile), statKey(featuredFile)]);
    // a missing index is re-checked every time: snapshots may appear or go
    let nextIndex: { index: SitesIndex; damage: string | null } | null = null;
    let nextBlocks: { blocks: BlocksFile; damage: string | null } | null = null;
    if (ik !== indexKey || ik === 'missing') {
      try {
        const ib = await readPrivate(indexFile, MAX_SITES_FILE_BYTES);
        if (ib === null) {
          if (await hasSnapshots()) throw new Damaged('index.json is missing while v/ holds snapshots (a lost index is not an empty one)');
          nextIndex = { index: emptyIndex(), damage: null };
        } else nextIndex = { index: parseIndex(parseJson(ib, 'index.json')), damage: null };
      } catch (e) {
        nextIndex = { index, damage: e instanceof Damaged ? e.message : `index.json: ${(e as Error).message}` };
      }
    }
    if (bk !== blocksKey) {
      try {
        const bb = await readPrivate(blocksFile, MAX_SITES_FILE_BYTES);
        nextBlocks = { blocks: bb === null ? emptyBlocks() : parseBlocks(parseJson(bb, 'blocks.json')), damage: null };
      } catch (e) {
        nextBlocks = { blocks, damage: e instanceof Damaged ? e.message : `blocks.json: ${(e as Error).message}` };
      }
    }
    const nextFeatured = fk !== featuredKey ? await readFeatured() : null;
    if (nextIndex || nextBlocks || nextFeatured) await faults.refreshRead?.();
    // a write of this process meanwhile has newer files in memory; the next refresh compares again
    if (gen !== generation) return;
    if (nextIndex) {
      index = nextIndex.index;
      indexDamage = nextIndex.damage;
      indexKey = ik;
    }
    if (nextBlocks) {
      blocks = nextBlocks.blocks;
      blocksDamage = nextBlocks.damage;
      blocksKey = bk;
    }
    if (nextFeatured) {
      featuredPins = nextFeatured.raw;
      featuredDamage = nextFeatured.damage;
      featuredKey = nextFeatured.key;
    }
    noteDamage();
  }
  const refresh = () => (refreshing ??= doRefresh().finally(() => (refreshing = null)));

  await refresh();
  const refreshMs = o.refreshMs ?? 1000;
  const timer = refreshMs > 0 ? setInterval(() => void refresh().catch((e: Error) => log(`gateway: sites: refresh failed: ${e.message}`)), refreshMs) : null;
  timer?.unref();

  /**
   * A change under the lock: the files fresh from disk (a damaged index or blocks file → `sites-unavailable`; a
   * damaged `featured.json` is passed on in `cur.featured.damage`), `fn` returns the new files to write (atomically:
   * `featured.json` first, then the index and the blocks; `sites/` fsynced after), and the memory follows. Pending
   * removals are written with any `featured.json` change, or alone (best effort) when `fn` changes none.
   * `ctx.indexWritten` tells a caller that must undo work whether the new index reached the disk.
   */
  async function locked<T>(
    fn: (cur: { index: SitesIndex; blocks: BlocksFile; featured: FeaturedNow }) => Promise<{ result: T; index?: SitesIndex; blocks?: BlocksFile; featured?: FeaturedChange }>,
    ctx: { indexWritten?: boolean } = {},
  ): Promise<T> {
    if (closed) throw new Error('the site store is closed');
    if (o.create === false) {
      try {
        await fsp.lstat(dir);
      } catch {
        throw new SiteStoreError('sites-unavailable', `${dir} does not exist (publishing was never on here)`);
      }
    }
    return withFileLock(
      lockFile,
      async () => {
        let cur: { index: SitesIndex; blocks: BlocksFile; featured: FeaturedNow };
        try {
          cur = { ...(await readBoth()), featured: await readFeatured() };
        } catch (e) {
          if (e instanceof Damaged) {
            await refresh();
            throw new SiteStoreError('sites-unavailable', `published sites are unavailable: ${e.message}`);
          }
          throw e;
        }
        // the memory follows what was just read under the lock, so that `fn` and a caller's `check` (`pin`) see the
        // store as it is on disk, not as the last refresh saw it
        generation++;
        index = cur.index;
        blocks = cur.blocks;
        indexDamage = null;
        blocksDamage = null;
        featuredPins = cur.featured.raw;
        featuredDamage = cur.featured.damage;
        featuredKey = cur.featured.key;
        const out = await fn(cur);
        // checked before anything is written: a file this store could not read again is never written
        const indexText = out.index ? checkedIndexText(out.index) : null;
        const blocksText = out.blocks ? checkedBlocksText(out.blocks) : null;
        if (out.index || out.blocks) generation++;
        // featured.json first: removing a pin is the safe direction when a crash comes between the files
        const featuredWritten = await writeFeatured(cur.featured, out.featured);
        if (indexText !== null) {
          await faults.indexWrite?.();
          await writeFileAtomic(indexFile, indexText, { owner });
          ctx.indexWritten = true;
        }
        if (blocksText !== null) await writeFileAtomic(blocksFile, blocksText, { owner });
        generation++;
        index = out.index ?? cur.index;
        blocks = out.blocks ?? cur.blocks;
        indexDamage = null;
        blocksDamage = null;
        [indexKey, blocksKey] = await Promise.all([statKey(indexFile), statKey(blocksFile)]);
        noteDamage();
        if (out.index || out.blocks || featuredWritten) await fsyncDir(dir);
        return out.result;
      },
      { owner },
    );
  }

  /**
   * *(featured)* The `featured.json` part of a locked step, before the other files: a damaged file is never written;
   * `change` (or, without one, the pending removals) is written atomically after `checkedFeaturedText`. A failure
   * throws — except for a takedown's removals and the pending ones, which are logged and stay pending. → whether the
   * file was written.
   */
  async function writeFeatured(now: FeaturedNow, change: FeaturedChange | undefined): Promise<boolean> {
    if (now.damage !== null) return false;
    // pending removals that are no longer on disk (another process removed them) are done
    if (pending.length > 0 && now.pins.length === now.raw.length) pending = [];
    if (!change && pending.length === 0) return false;
    const next = change?.pins ?? now.pins;
    const soft = !change || change.takedown !== undefined;
    let failed: Error | null = null;
    try {
      const text = checkedFeaturedText(next);
      await faults.featuredWrite?.();
      generation++;
      await writeFileAtomic(featuredFile, text, { owner });
      generation++;
      featuredPins = next;
      pending = [];
      featuredKey = await statKey(featuredFile);
    } catch (e) {
      if (!soft) throw e;
      failed = e as Error;
      const n = (change?.takedown?.removed.length ?? 0) + pending.length;
      log(`gateway: sites: featured.json could not be written (${failed.message}): ${n} removed pin(s) stay hidden and are written at the next change or sweep`);
    }
    const t = change?.takedown;
    if (t) {
      const removed = t.removed.map((r): FeaturedRemoved => (failed ? { ...r, pending: true } : r));
      if (failed) pending.push(...removed.map((r) => structuredClone(r)));
      if (t.out) (t.out.unpinned ??= []).push(...removed.map((r) => structuredClone(r)));
    }
    return failed === null;
  }

  /** *(featured)* A takedown's pins (spec §13.16): removed in the takedown's write; nothing while the file is damaged. */
  function takedownPins(now: FeaturedNow, userId: number, projectId: string | null, reason: FeaturedUnpinReason, out: FeaturedOut | undefined): FeaturedChange | undefined {
    if (now.damage !== null) return undefined;
    const r = removePins(now.pins, userId, projectId);
    if (r.removed.length === 0) return undefined;
    return { pins: r.pins, takedown: { removed: r.removed.map((x) => ({ pin: x.pin, position: x.position, reason })), out } };
  }

  const clone = <T>(v: T): T => structuredClone(v);
  const nextEpoch = (prev: number) => Math.max(prev + 1, now());

  /**
   * Mark `version` taken down on disk, next to its files (`retired.json` / `quarantine.json`), so that
   * `sites rebuild-index` never makes it live again even when the index is lost. Written before the index under the
   * lock, best effort (a failure is logged: a readable index still names it); removed again when the index write
   * fails (the version is still live then). → whether it was written.
   */
  async function mark(version: string, name: typeof RETIRED_MARK | typeof QUARANTINE_MARK, body: Record<string, unknown>): Promise<boolean> {
    try {
      await writeFileAtomic(path.join(vRoot, version, name), `${JSON.stringify(body)}\n`, { owner });
      return true;
    } catch (e) {
      log(`gateway: sites: ${name} of ${version} could not be written: ${(e as Error).message}`);
      return false;
    }
  }
  /** Undo the marks of a change whose index was not written. */
  async function unmark(marks: readonly [string, string][]): Promise<void> {
    for (const [version, name] of marks) await fsp.rm(path.join(vRoot, version, name), { force: true }).catch(() => undefined);
  }
  const userOf = (idx: SitesIndex, userId: number): IndexUser => (idx.users[String(userId)] ??= { login: '', epoch: 0, sites: {} });
  const recordOf = (userId: number, projectId: string, s: IndexSite): SiteRecord => ({
    userId,
    projectId,
    slug: s.slug,
    version: s.version,
    compile: s.compile,
    publishedAt: s.publishedAt,
    bytes: s.bytes,
    files: s.files,
    skipped: s.skipped,
    sha256: s.sha256,
  });

  function userSitesOf(userId: number, idx: SitesIndex, blk: BlocksFile): LocalUserSites {
    const u = idx.users[String(userId)];
    const sites = u ? Object.entries(u.sites).map(([pid, s]) => recordOf(userId, pid, s)) : [];
    sites.sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : a.projectId < b.projectId ? -1 : 1));
    const block = blk.users[String(userId)];
    const out: LocalUserSites = {
      userId,
      login: u?.login ?? '',
      defaultProjectId: u?.default !== undefined && u.sites[u.default] ? u.default : null,
      epoch: u?.epoch ?? 0,
      sites,
      block: block ? { ...block } : null,
    };
    if (u?.previousLogin !== undefined && u.previousLoginAt !== undefined) out.previousLogin = { login: u.previousLogin, at: u.previousLoginAt };
    return out;
  }

  // ---------------------------------------------------------------- manifests
  const cache = new Map<string, CompactSiteManifest>();
  let cacheCost = 0;
  const loading = new Map<string, Promise<CompactSiteManifest | null>>();
  const evict = (version: string) => {
    const m = cache.get(version);
    if (m) {
      cache.delete(version);
      cacheCost -= m.cost;
    }
  };
  const isQuarantined = (version: string) => index.quarantined.some((q) => q.version === version);

  async function loadManifest(version: string): Promise<CompactSiteManifest | null> {
    faults.manifestRead?.(version);
    let buf: Buffer | null;
    try {
      buf = await readPrivate(path.join(vRoot, version, 'manifest.json'), MAX_MANIFEST_BYTES);
    } catch (e) {
      throw new SiteStoreError('sites-unavailable', `the manifest of ${version} cannot be read: ${(e as Error).message}`);
    }
    if (buf === null) return null;
    const m = parseSiteManifest(buf, version);
    if (m.cost <= cacheBudget) {
      cache.set(version, m);
      cacheCost += m.cost;
      for (const k of cache.keys()) {
        if (cacheCost <= cacheBudget) break;
        if (k !== version) evict(k);
      }
    }
    return m;
  }

  async function manifestOf(version: string): Promise<CompactSiteManifest | null> {
    if (!HEX24.test(version) || isQuarantined(version)) return null;
    const hit = cache.get(version);
    if (hit) {
      // most recently used: to the end of the map's order
      cache.delete(version);
      cache.set(version, hit);
      return hit;
    }
    let p = loading.get(version);
    if (!p) {
      p = loadManifest(version).finally(() => loading.delete(version));
      loading.set(version, p);
    }
    try {
      return await p;
    } catch (e) {
      if (e instanceof SiteStoreError) log(`gateway: cloud-sites-damaged: ${e.message}`);
      throw e;
    }
  }

  // ---------------------------------------------------------------- staging

  async function stage(userId: number, projectId: string): Promise<SiteStaging> {
    if (!(Number.isSafeInteger(userId) && userId > 0) || !HEX12.test(projectId)) throw new Error('stage: a user id and a 12-hex project id');
    if (damage() !== null) throw new SiteStoreError('sites-unavailable', `published sites are unavailable: ${damage()}`);
    const id = randomBytes(12).toString('hex');
    const sdir = path.join(stagingRoot, id);
    const fdir = path.join(sdir, 'f');
    await ensurePrivateDir(fdir, owner);
    const progress = { bytes: 0 };
    inProgress.set(id, progress);
    const entries: [string, number, string, number][] = [];
    let state: 'open' | 'busy' | 'sealed' | 'done' = 'open';
    let sealed: { version: string; sha256: string; slug: string; compile: string; skipped: number; publishedAt: string; bytes: number; files: number } | null = null;

    const refuse = (r: SiteRefusal, msg: string) => new SiteStoreError(r.code === 'too-large' ? 'too-large' : 'refused-content', msg, r);

    async function removeStaging(): Promise<void> {
      inProgress.delete(id);
      await fsp.rm(sdir, { recursive: true, force: true }).catch((e: Error) => log(`gateway: sites: the staging folder ${id} could not be removed: ${e.message}`));
    }

    return {
      async add(p, size, body) {
        if (state !== 'open') throw new Error(`add: this publish is ${state === 'busy' ? 'writing another file' : 'sealed'}`);
        const rule = sitePathProblem(p);
        if (rule) throw refuse({ code: 'refused-content', rule, path: p }, `refused path (${rule})`);
        if (!isCount(size)) throw new Error('add: size must be a whole number ≥ 0');
        if (entries.length + 1 > limits.maxSiteFiles) throw refuse({ code: 'too-large', rule: 'files', count: entries.length + 1, limit: limits.maxSiteFiles }, 'too many files');
        if (progress.bytes + size > limits.maxSiteBytes) throw refuse({ code: 'too-large', rule: 'bytes', bytes: progress.bytes + size, limit: limits.maxSiteBytes }, 'too many bytes');
        state = 'busy';
        const n = entries.length;
        const file = path.join(fdir, String(n));
        let fh: FileHandle | null = null;
        try {
          await faults.write?.(n);
          fh = await fsp.open(file, FS.O_CREAT | FS.O_EXCL | FS.O_WRONLY | FS.O_NOFOLLOW, 0o600);
          const hash = createHash('sha256');
          let written = 0;
          for await (const chunk of body) {
            const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
            if (written + b.length > size) throw refuse({ code: 'refused-content', rule: 'declared', path: p }, `more bytes than declared for a file`);
            let off = 0;
            while (off < b.length) off += (await fh.write(b, off, b.length - off)).bytesWritten;
            hash.update(b);
            written += b.length;
            progress.bytes += b.length;
          }
          if (written !== size) throw refuse({ code: 'refused-content', rule: 'declared', path: p }, `fewer bytes than declared for a file`);
          await fh.datasync();
          await fh.close();
          fh = null;
          entries.push([p, size, hash.digest('hex').slice(0, 32), n]);
          state = 'open';
        } catch (e) {
          await fh?.close().catch(() => undefined);
          await fsp.rm(file, { force: true }).catch(() => undefined);
          progress.bytes = entries.reduce((t, x) => t + x[1], 0);
          state = 'open';
          throw e;
        }
      },

      async seal(s) {
        if (state !== 'open') throw new Error('seal: this publish is not open');
        if (!isValidSlug(s.slug) || !isCompileIdText(s.compile) || !isCount(s.skipped)) throw new Error('seal: a slug, a compile id and a count of skipped names');
        const problem = siteManifestProblem(
          entries.map((e) => e[0]),
          limits.maxSiteFiles,
        );
        if (problem) throw refuse(problem, `the build was refused (${problem.rule})`);
        await fsyncDir(fdir);
        const publishedAt = iso(now());
        const files = [...entries].sort((a, b) => compareCodePoints(a[0], b[0]));
        const manifest = { schema: 1, userId, projectId, slug: s.slug, compile: s.compile, publishedAt, skipped: s.skipped, files };
        const text = `${JSON.stringify(manifest)}\n`;
        await writeFileAtomic(path.join(sdir, 'manifest.json'), text, { owner });
        await fsyncDir(sdir);
        const sha256 = createHash('sha256').update(text).digest('hex');
        const version = randomBytes(12).toString('hex');
        sealed = { version, sha256, slug: s.slug, compile: s.compile, skipped: s.skipped, publishedAt, bytes: progress.bytes, files: entries.length };
        state = 'sealed';
        return { sha256, version };
      },

      async commit(c) {
        if (state !== 'sealed' || !sealed) throw new Error('commit: seal first');
        const z = sealed;
        state = 'done';
        const target = path.join(vRoot, z.version);
        let renamed = false;
        const ctx: { indexWritten?: boolean } = {};
        const marks: [string, string][] = [];
        try {
          return await locked(async (cur) => {
            const u = cur.index.users[String(userId)];
            if ((u?.epoch ?? 0) !== c.epoch) throw new SiteStoreError('cancelled', 'the publish was cancelled: the site was unpublished meanwhile');
            if (cur.blocks.users[String(userId)]) throw new SiteStoreError('publish-blocked', 'publishing is blocked for this user');
            const others = Object.keys(u?.sites ?? {}).filter((pid) => pid !== projectId).length;
            if (others >= limits.maxSites) throw new SiteStoreError('too-many-sites', `you have published ${others} projects (the most is ${limits.maxSites}) — unpublish one first`);
            if (!(await c.stillValid())) throw new SiteStoreError('project-gone', 'the project was renamed or removed during the publish');
            await faults.rename?.();
            await ensurePrivateDir(vRoot, owner);
            await fsp.rename(sdir, target);
            renamed = true;
            inProgress.delete(id);
            await fsyncDir(vRoot);
            const next = clone(cur.index);
            const nu = userOf(next, userId);
            const old = nu.sites[projectId];
            const site: IndexSite = { version: z.version, compile: z.compile, slug: z.slug, publishedAt: z.publishedAt, bytes: z.bytes, files: z.files, skipped: z.skipped, sha256: z.sha256 };
            nu.sites[projectId] = site;
            if (c.makeDefault) nu.default = projectId;
            if (old) {
              const since = iso(now());
              next.retired.push({ version: old.version, since, bytes: old.bytes });
              if (await mark(old.version, RETIRED_MARK, { at: since })) marks.push([old.version, RETIRED_MARK]);
            }
            return { result: recordOf(userId, projectId, site), index: next };
          }, ctx);
        } catch (e) {
          if (renamed && !ctx.indexWritten) await fsp.rm(target, { recursive: true, force: true }).catch(() => undefined);
          if (!ctx.indexWritten) await unmark(marks);
          throw e;
        } finally {
          if (!renamed) await removeStaging();
          inProgress.delete(id);
        }
      },

      async discard() {
        state = 'done';
        await removeStaging();
      },
    };
  }

  // ---------------------------------------------------------------- takedowns, defaults, blocks

  async function unpublish(userId: number, projectId: string, reason: SiteUnpublishReason, quarantine?: { by: string; reason: string; purge?: boolean }, out?: FeaturedOut): Promise<SiteRecord | null> {
    const ctx: { indexWritten?: boolean } = {};
    const marks: [string, string][] = [];
    return locked(async (cur) => {
      const next = clone(cur.index);
      const u = userOf(next, userId);
      u.epoch = nextEpoch(u.epoch);
      // the work's pin goes in the same write, also when no site is left
      const featured = takedownPins(cur.featured, userId, projectId, FEATURED_TAKEDOWN_REASON[reason], out);
      const site = Object.prototype.hasOwnProperty.call(u.sites, projectId) ? u.sites[projectId] : undefined;
      if (!site) return { result: null, index: next, featured };
      delete u.sites[projectId];
      if (u.default === projectId) delete u.default;
      const at = iso(now());
      if (quarantine) {
        const until = iso(quarantine.purge ? now() : now() + QUARANTINE_MS);
        next.quarantined.push({
          version: site.version,
          userId,
          projectId,
          slug: site.slug,
          by: quarantine.by,
          at,
          reason: quarantine.reason,
          until,
          compile: site.compile,
          publishedAt: site.publishedAt,
          bytes: site.bytes,
          files: site.files,
        });
        // the index is the record that counts; the file is evidence next to the snapshot (best effort)
        if (await mark(site.version, QUARANTINE_MARK, { by: quarantine.by, at, reason: quarantine.reason, until })) marks.push([site.version, QUARANTINE_MARK]);
        evict(site.version);
      } else {
        next.retired.push({ version: site.version, since: at, bytes: site.bytes });
        if (await mark(site.version, RETIRED_MARK, { at })) marks.push([site.version, RETIRED_MARK]);
      }
      return { result: recordOf(userId, projectId, site), index: next, featured };
    }, ctx).catch(async (e: unknown) => {
      if (!ctx.indexWritten) await unmark(marks);
      throw e;
    });
  }

  async function unpublishAll(userId: number, reason: SiteUnpublishReason, out?: FeaturedOut): Promise<SiteRecord[]> {
    const ctx: { indexWritten?: boolean } = {};
    const marks: [string, string][] = [];
    return locked(async (cur) => {
      const next = clone(cur.index);
      const u = userOf(next, userId);
      u.epoch = nextEpoch(u.epoch);
      const featured = takedownPins(cur.featured, userId, null, FEATURED_TAKEDOWN_REASON[reason], out);
      const at = iso(now());
      const gone: SiteRecord[] = [];
      for (const [pid, s] of Object.entries(u.sites)) {
        next.retired.push({ version: s.version, since: at, bytes: s.bytes });
        if (await mark(s.version, RETIRED_MARK, { at })) marks.push([s.version, RETIRED_MARK]);
        gone.push(recordOf(userId, pid, s));
      }
      u.sites = {};
      delete u.default;
      return { result: gone, index: next, featured };
    }, ctx).catch(async (e: unknown) => {
      if (!ctx.indexWritten) await unmark(marks);
      throw e;
    });
  }

  async function setDefault(userId: number, projectId: string | null): Promise<UserSites> {
    return locked(async (cur) => {
      const next = clone(cur.index);
      const u = next.users[String(userId)];
      if (projectId !== null && !(u && Object.prototype.hasOwnProperty.call(u.sites, projectId))) throw new SiteStoreError('not-published', 'that project has no published site');
      if (!u) return { result: userSitesOf(userId, next, cur.blocks) };
      if (projectId === null) delete u.default;
      else u.default = projectId;
      return { result: userSitesOf(userId, next, cur.blocks), index: next };
    });
  }

  async function block(userId: number, by: string, reason: string, out?: FeaturedOut): Promise<void> {
    await locked(async (cur) => {
      const next = clone(cur.index);
      const u = userOf(next, userId);
      u.epoch = nextEpoch(u.epoch);
      const nb = clone(cur.blocks);
      nb.users[String(userId)] = { by, at: iso(now()), reason };
      return { result: undefined, index: next, blocks: nb, featured: takedownPins(cur.featured, userId, null, 'blocked', out) };
    });
  }

  async function unblock(userId: number): Promise<void> {
    await locked(async (cur) => {
      if (!cur.blocks.users[String(userId)]) return { result: undefined };
      const nb = clone(cur.blocks);
      delete nb.users[String(userId)];
      return { result: undefined, blocks: nb };
    });
  }

  // ---------------------------------------------------------------- the pins (spec §13.16)

  const usableFeatured = (now: FeaturedNow) => {
    if (now.damage !== null) throw new SiteStoreError('featured-unavailable', `the Featured page's pins are unavailable: ${now.damage}`);
  };

  /** The sentence of a refusal of `pin` (the API's hints, `FEATURED_REFUSAL_TEXT`, where the store knows enough). */
  function pinRefusal(code: FeaturedStoreErrorCode, who: { login: string; slug: string }, o: { count?: number; max?: number; positions?: number } = {}): SiteStoreError {
    const text: Record<FeaturedStoreErrorCode, () => string> = {
      'not-published': () => `${who.login} has no published site of that project`,
      'not-served': () => `${who.login}/${who.slug} can't be shown on the Featured page now`,
      'build-changed': () => FEATURED_REFUSAL_TEXT.buildChanged(who.login, who.slug),
      'feature-opt-out': () => FEATURED_REFUSAL_TEXT.optedOut(who.login),
      'too-many-pins': () => (o.max === 0 ? FEATURED_REFUSAL_TEXT.turnedOff : FEATURED_REFUSAL_TEXT.tooMany(o.count ?? 0, o.max ?? 0)),
      'bad-position': () => `the position must be a whole number from 1 to ${o.positions ?? 1}`,
      'pins-changed': () => FEATURED_REFUSAL_TEXT.pinsChanged(who.login, who.slug),
      'featured-unavailable': () => "the Featured page's pins are unavailable",
    };
    return new SiteStoreError(code, (text[code] ?? (() => code))());
  }

  async function pin(r: FeaturedPinRequest): Promise<FeaturedPinResult> {
    if (!(Number.isSafeInteger(r.userId) && r.userId > 0) || !HEX12.test(r.projectId)) throw new Error('pin: a user id and a 12-hex project id');
    // a limit that is not a whole number ≥ 0 admits no new pin
    const max = Number.isSafeInteger(r.max) && r.max > 0 ? r.max : 0;
    return locked<FeaturedPinResult>(async (cur) => {
      usableFeatured(cur.featured);
      const u = cur.index.users[String(r.userId)];
      const live = u && Object.prototype.hasOwnProperty.call(u.sites, r.projectId) ? u.sites[r.projectId] : undefined;
      const who = { login: u?.login || `user ${r.userId}`, slug: live?.slug ?? r.projectId };
      const pins = cur.featured.pins;
      const i = findPin(pins, r.userId, r.projectId);
      // the caller decided on a pin that is gone (a move, an approval) or there now (a new pin): never turn one into the other
      if (r.expectPinned !== undefined && r.expectPinned !== i >= 0) throw pinRefusal('pins-changed', who);
      // a new pin and an approval take the live build; a move needs none (allowed in any state)
      if (!live && (i < 0 || r.approve === true || r.build !== undefined)) throw pinRefusal('not-published', who);
      if (r.check) {
        const refused = await r.check();
        if (refused !== null) throw pinRefusal(refused, who, { count: pins.length, max });
      }
      if (live && r.build !== undefined && r.build !== live.compile) throw pinRefusal('build-changed', who);
      const n = pins.length;
      const last = i < 0 ? n + 1 : n;
      if (r.at !== undefined && !(Number.isInteger(r.at) && r.at >= 1 && r.at <= last)) throw pinRefusal('bad-position', who, { positions: last });
      const at = iso(now());
      if (i < 0) {
        if (n >= max) throw pinRefusal('too-many-pins', who, { count: n, max });
        const added = insertPin(pins, { userId: r.userId, projectId: r.projectId, version: live!.version, compile: live!.compile, pinnedAt: at, pinnedBy: r.by }, r.at);
        if (!added) throw pinRefusal('bad-position', who, { positions: last });
        return { result: { action: 'pinned', position: added.position, pin: { ...added.pins[added.position - 1] } }, featured: { pins: added.pins } };
      }
      // an approval takes the live build and renews approvedAt / approvedBy, also of the build the pin holds already
      const approving = r.approve === true;
      let next = approving ? approvePin(pins, i, { version: live!.version, compile: live!.compile }, r.by, at) : pins;
      let position = i + 1;
      if (r.at !== undefined && r.at !== position) {
        next = movePin(next, i, r.at)!.pins;
        position = r.at;
      }
      if (!approving && position === i + 1) return { result: { action: 'unchanged', position, pin: { ...pins[i] } } };
      return { result: { action: approving ? 'approved' : 'moved', from: i + 1, position, pin: { ...next[position - 1] } }, featured: { pins: next } };
    });
  }

  async function unpin(userId: number, projectId: string | null, reason: FeaturedUnpinReason, o: { pinnedAt?: string } = {}): Promise<FeaturedRemoved[]> {
    return locked(async (cur) => {
      usableFeatured(cur.featured);
      const r = removePins(cur.featured.pins, userId, projectId, o.pinnedAt);
      if (r.removed.length === 0) return { result: [] };
      return { result: r.removed.map((x) => ({ pin: { ...x.pin }, position: x.position, reason })), featured: { pins: r.pins } };
    });
  }

  async function markHidden(updates: readonly FeaturedHiddenUpdate[]): Promise<void> {
    await locked(async (cur) => {
      usableFeatured(cur.featured);
      const r = setHidden(cur.featured.pins, updates);
      return r.changed ? { result: undefined, featured: { pins: r.pins } } : { result: undefined };
    });
  }

  // ---------------------------------------------------------------- the sweep

  async function oldNames(root: string, re: RegExp): Promise<{ name: string; mtimeMs: number }[]> {
    let names: string[];
    try {
      names = await fsp.readdir(root);
    } catch (e) {
      if (errCode(e) === 'ENOENT') return [];
      throw e;
    }
    const out: { name: string; mtimeMs: number }[] = [];
    for (const name of names) {
      if (!re.test(name)) continue;
      let st: Stats;
      try {
        st = await fsp.lstat(path.join(root, name));
      } catch {
        continue;
      }
      if (st.isDirectory()) out.push({ name, mtimeMs: st.mtimeMs });
    }
    return out;
  }

  async function sweep(profiles: readonly UserProfile[]): Promise<SiteSweepEvents> {
    const events: SiteSweepEvents = { orphaned: [], reattached: [], hostChanged: [], deleted: [], stagingRemoved: 0 };
    const repinned: NonNullable<SiteSweepEvents['repinned']> = [];
    await refresh();
    if (damage() !== null || closed) return events;
    const removeStagings: string[] = [];
    /** Set once everything is decided (only the index write is left). */
    let decided = false;
    let indexError: unknown = null;
    try {
      await locked(async (cur) => {
        const t = now();
        const next = clone(cur.index);
        let changed = false;
        /** *(featured)* The pins, re-keyed when an orphan is re-attached (null: unchanged, or the file is damaged). */
        let pins: FeaturedPin[] | null = null;
        // retired and quarantined snapshots whose time is up
        const keepRetired: IndexRetired[] = [];
        for (const r of next.retired) {
          if (Date.parse(r.since) + RETIRED_KEEP_MS <= t) events.deleted.push({ version: r.version, why: 'retired' });
          else keepRetired.push(r);
        }
        const keepQuarantined: QuarantinedSnapshot[] = [];
        for (const q of next.quarantined) {
          if (Date.parse(q.until) <= t) events.deleted.push({ version: q.version, why: 'quarantine' });
          else keepQuarantined.push(q);
        }
        if (keepRetired.length !== next.retired.length || keepQuarantined.length !== next.quarantined.length) changed = true;
        next.retired = keepRetired;
        next.quarantined = keepQuarantined;
        // orphans, re-attachment and host changes, for the users the listing has
        const byId = new Map(profiles.map((p) => [p.id, p]));
        for (const [key, u] of Object.entries(next.users)) {
          const userId = Number(key);
          const p = byId.get(userId);
          if (!p) continue;
          if (u.login !== p.login) {
            if (u.login !== '') {
              events.hostChanged.push({ userId, from: u.login, to: p.login });
              u.previousLogin = u.login;
              u.previousLoginAt = iso(t);
            }
            u.login = p.login;
            changed = true;
          }
          for (const pid of Object.keys(u.sites)) {
            const s = u.sites[pid];
            const own = Object.prototype.hasOwnProperty.call(p.projects, pid) && p.projects[pid].id === pid;
            if (own) {
              if (s.orphaned) {
                delete s.orphaned;
                changed = true;
              }
              continue;
            }
            const twin = Object.values(p.projects).find((r) => r.slug === s.slug && !Object.prototype.hasOwnProperty.call(u.sites, r.id));
            if (twin) {
              const moved: IndexSite = { ...s };
              delete moved.orphaned;
              delete u.sites[pid];
              u.sites[twin.id] = moved;
              if (u.default === pid) u.default = twin.id;
              events.reattached.push({ userId, login: p.login, slug: s.slug, fromProjectId: pid, projectId: twin.id });
              changed = true;
              // the pin follows, approval and all (the same snapshot); never onto a project pinned already
              if (cur.featured.damage === null) {
                const list: FeaturedPin[] = pins ?? cur.featured.pins;
                const k = findPin(list, userId, pid);
                if (k >= 0 && findPin(list, userId, twin.id) < 0) {
                  pins = list.map((x, j) => (j === k ? { ...x, projectId: twin.id } : x));
                  repinned.push({ userId, fromProjectId: pid, projectId: twin.id });
                }
              }
            } else if (!s.orphaned) {
              s.orphaned = true;
              events.orphaned.push({ userId, login: p.login, projectId: pid, slug: s.slug });
              changed = true;
            }
          }
        }
        // leftovers: unnamed snapshots and unowned staging folders older than 1 h
        const named = new Set<string>([...next.retired.map((r) => r.version), ...next.quarantined.map((q) => q.version)]);
        for (const u of Object.values(next.users)) for (const s of Object.values(u.sites)) named.add(s.version);
        const toDelete = new Set(events.deleted.map((d) => d.version));
        for (const { name, mtimeMs } of await oldNames(vRoot, HEX24)) {
          if (named.has(name) || toDelete.has(name) || t - mtimeMs < LEFTOVER_AGE_MS) continue;
          // never evidence, whatever the index says
          if (await exists(path.join(vRoot, name, QUARANTINE_MARK))) continue;
          events.deleted.push({ version: name, why: 'leftover' });
        }
        for (const { name, mtimeMs } of await oldNames(stagingRoot, HEX24)) {
          if (inProgress.has(name) || t - mtimeMs < LEFTOVER_AGE_MS) continue;
          removeStagings.push(name);
        }
        decided = true;
        const featured = pins ? { pins } : undefined;
        return changed ? { result: undefined, index: next, featured } : { result: undefined, featured };
      });
      if (repinned.length > 0) events.repinned = repinned;
    } catch (e) {
      if (e instanceof SiteStoreError && e.code === 'sites-unavailable') return { orphaned: [], reattached: [], hostChanged: [], deleted: [], stagingRemoved: 0 };
      if (!decided) throw e;
      // the index could not be written (a full disk): what is expired or left over is deleted anyway — nothing serves a
      // retired, quarantined or unnamed version, and the space is needed now. The index entries stay and go at a later
      // sweep (deleting a missing folder is a no-op); orphans and host changes were not recorded, so not reported.
      indexError = e;
      events.orphaned = [];
      events.reattached = [];
      events.hostChanged = [];
    }
    // outside the lock: nothing names them any more (a failed removal is a leftover for a later sweep)
    for (const d of events.deleted) {
      evict(d.version);
      await fsp.rm(path.join(vRoot, d.version), { recursive: true, force: true }).catch((e: Error) => log(`gateway: sites: ${d.version} could not be deleted: ${e.message}`));
    }
    for (const name of removeStagings) {
      await fsp.rm(path.join(stagingRoot, name), { recursive: true, force: true }).then(
        () => void events.stagingRemoved++,
        (e: Error) => log(`gateway: sites: the staging folder ${name} could not be removed: ${e.message}`),
      );
    }
    if (indexError !== null) throw indexError;
    return events;
  }

  // ---------------------------------------------------------------- the store

  const allUserIds = () => {
    const ids = new Set<number>();
    for (const k of Object.keys(index.users)) ids.add(Number(k));
    for (const k of Object.keys(blocks.users)) ids.add(Number(k));
    return [...ids].sort((a, b) => a - b);
  };

  return {
    dir,
    state: () => (damage() === null ? 'ok' : 'damaged'),
    damage,
    refresh,
    ofUser: (userId) => userSitesOf(userId, index, blocks),
    all: () => allUserIds().map((id) => userSitesOf(id, index, blocks)),
    quarantined: () => index.quarantined.map((q) => ({ ...q })),
    manifest: manifestOf,
    async open(version, i) {
      const m = await manifestOf(version);
      if (!m || !(Number.isSafeInteger(i) && i >= 0 && i < m.files)) throw new SiteStoreError('sites-unavailable', `no file ${i} in ${version}`);
      const fh = await fsp.open(path.join(vRoot, version, 'f', String(m.fileNumber(i))), FS.O_RDONLY | FS.O_NOFOLLOW);
      try {
        const st = await fh.stat();
        if (!st.isFile() || st.size !== m.size(i)) throw new SiteStoreError('sites-unavailable', `file ${i} of ${version} is not the size its manifest says`);
      } catch (e) {
        await fh.close();
        if (e instanceof SiteStoreError) log(`gateway: cloud-sites-damaged: ${e.message}`);
        throw e;
      }
      return fh;
    },
    stage,
    unpublish,
    unpublishAll,
    setDefault,
    block,
    unblock,
    sweep,
    featured: () => (featuredDamage !== null ? { state: 'damaged', pins: [], problem: featuredDamage } : { state: 'ok', pins: effective(featuredPins).map((p) => ({ ...p })) }),
    pin,
    unpin,
    markHidden,
    totals() {
      let users = 0;
      let sites = 0;
      let bytes = 0;
      for (const u of Object.values(index.users)) {
        const list = Object.values(u.sites);
        if (list.length > 0) users++;
        sites += list.length;
        for (const s of list) bytes += s.bytes;
      }
      let pending = 0;
      for (const r of index.retired) pending += r.bytes;
      for (const p of inProgress.values()) pending += p.bytes;
      return { users, sites, bytes, quarantinedBytes: index.quarantined.reduce((t, q) => t + q.bytes, 0), pendingBytes: pending };
    },
    async close() {
      closed = true;
      if (timer) clearInterval(timer);
      await refreshing?.catch(() => undefined);
    },
  };
}

// ---------------------------------------------------------------------------------------------- the doctor's view

/** `data_dir/sites/` as the doctor sees it (spec §13.13 Doctor `sites-dir`): never a content, only states and counts. */
export type SiteStorageInspection =
  | { state: 'absent' }
  | { state: 'damaged'; damage: string }
  | { state: 'ok'; users: number; sites: number; bytes: number; quarantinedBytes: number; blocks: number };

/**
 * Read-only, without the lock: the damage rules of the store (see the module header) over `data_dir/sites/`, with
 * totals when it is sound. Files are opened `O_RDONLY|O_NOFOLLOW|O_NONBLOCK` and checked with `fstat` (a regular file
 * ≤ 64 MiB) before they are read; nothing is printed from them.
 */
export async function inspectSiteStorage(dataDir: string): Promise<SiteStorageInspection> {
  const dir = path.join(dataDir, 'sites');
  try {
    await fsp.lstat(dir);
  } catch (e) {
    if (errCode(e) === 'ENOENT') return { state: 'absent' };
    return { state: 'damaged', damage: `${dir} cannot be read (${errCode(e) ?? 'error'})` };
  }
  try {
    const ib = await readPrivate(path.join(dir, 'index.json'), MAX_SITES_FILE_BYTES);
    let index = emptyIndex();
    if (ib === null) {
      const v = await fsp.readdir(path.join(dir, 'v')).catch((e: unknown) => {
        if (errCode(e) === 'ENOENT') return [] as string[];
        throw e;
      });
      if (v.some((n) => HEX24.test(n))) throw new Damaged('index.json is missing while v/ holds snapshots (a lost index is not an empty one)');
    } else index = parseIndex(parseJson(ib, 'index.json'));
    const bb = await readPrivate(path.join(dir, 'blocks.json'), MAX_SITES_FILE_BYTES);
    const blocks = bb === null ? emptyBlocks() : parseBlocks(parseJson(bb, 'blocks.json'));
    let users = 0;
    let sites = 0;
    let bytes = 0;
    for (const u of Object.values(index.users)) {
      const list = Object.values(u.sites);
      if (list.length > 0) users++;
      sites += list.length;
      for (const x of list) bytes += x.bytes;
    }
    return { state: 'ok', users, sites, bytes, quarantinedBytes: index.quarantined.reduce((t, q) => t + q.bytes, 0), blocks: Object.keys(blocks.users).length };
  } catch (e) {
    if (e instanceof Damaged) return { state: 'damaged', damage: e.message };
    return { state: 'damaged', damage: `${errCode(e) ?? 'an error'} while reading ${dir}` };
  }
}

// ---------------------------------------------------------------------------------------------- sites rebuild-index

/** What `rebuildSiteIndex` found (and, with `apply`, wrote). */
export interface SiteIndexRebuild {
  /** The state of `index.json` before. */
  indexWas: 'valid' | 'damaged' | 'missing';
  /** The live snapshots of the new index: the newest `publishedAt` per user and project. */
  sites: SiteRecord[];
  /**
   * Snapshots taken down by an admin or the CLI (`quarantine.json`, or the previous index's `quarantined` list): kept
   * quarantined, never made live.
   */
  quarantined: QuarantinedSnapshot[];
  /**
   * Snapshots the store retired — replaced by a republish, unpublished by the owner, trashed, of a retired user
   * (`retired.json`, or the previous index's `retired` list) — in code-point order: never made live again ("unpublish
   * always wins"); retired again, so the gateway deletes them 5 min after the rebuild.
   */
  retired: string[];
  /** Older snapshots of a project left unnamed (the gateway's sweep deletes them after 1 h). */
  older: string[];
  /** Snapshots whose manifest cannot be read: left alone, named in no list. */
  skipped: { version: string; why: string }[];
  written: boolean;
  /** Where the replaced `index.json` was kept. */
  backup?: string;
}

/**
 * `halugraph-cloud sites rebuild-index [--apply] [--force]` (spec §13.13 Access and takedown): rebuild `index.json`
 * from the snapshots' manifests, under `sites/.lock`. Refuses while `index.json` is valid unless `force`. Each user's
 * login comes from `logins` (else ""), every epoch is `max(previous + 1, clock ms)` (the previous one only from a
 * valid index), defaults are not recoverable, `blocks.json` is never touched. With `apply` the replaced file is kept
 * next to it as `index.json.bak-<time>`. **Unpublish always wins**: a version holding `quarantine.json` or
 * `retired.json`, or named in a valid previous index's `quarantined` / `retired` list, is never made live (a marker
 * on a version that valid index still serves is a crash's leftover and does not count); quarantined ones stay
 * quarantined, retired ones are retired again. The new index passes the store's read check before it is written.
 */
export async function rebuildSiteIndex(o: { dataDir: string; clock: Clock; owner?: Owner | null; logins: ReadonlyMap<number, string>; apply: boolean; force: boolean }): Promise<SiteIndexRebuild> {
  const dir = path.join(o.dataDir, 'sites');
  const vRoot = path.join(dir, 'v');
  const indexFile = path.join(dir, 'index.json');
  try {
    await fsp.lstat(dir);
  } catch {
    throw new Error(`${dir} does not exist (publishing was never on here)`);
  }
  return withFileLock(
    path.join(dir, '.lock'),
    async () => {
      let indexWas: SiteIndexRebuild['indexWas'] = 'missing';
      let previous: SitesIndex | null = null;
      let raw: Buffer | null = null;
      try {
        raw = await readPrivate(indexFile, MAX_SITES_FILE_BYTES);
        if (raw !== null) {
          previous = parseIndex(parseJson(raw, 'index.json'));
          indexWas = 'valid';
        }
      } catch (e) {
        if (!(e instanceof Damaged)) throw e;
        indexWas = 'damaged';
      }
      if (indexWas === 'valid' && !o.force) throw new Error(`${indexFile} is valid; sites rebuild-index replaces a valid index only with --force`);
      const now = o.clock.now();
      const quarantined: QuarantinedSnapshot[] = [];
      const skipped: { version: string; why: string }[] = [];
      const newest = new Map<string, { m: CompactSiteManifest; sha256: string }>();
      const older: string[] = [];
      const retired: { version: string; bytes: number; since: string }[] = [];
      // what a readable previous index says (--force): its own takedowns count even where a marker could not be
      // written, and a version it still serves is live whatever a marker left by a crash says
      const wasLive = new Set<string>();
      const wasRetired = new Map<string, IndexRetired>();
      const wasQuarantined = new Map<string, QuarantinedSnapshot>();
      if (previous) {
        for (const u of Object.values(previous.users)) for (const x of Object.values(u.sites)) wasLive.add(x.version);
        for (const r of previous.retired) wasRetired.set(r.version, r);
        for (const q of previous.quarantined) wasQuarantined.set(q.version, q);
      }
      let names: string[] = [];
      try {
        names = (await fsp.readdir(vRoot)).filter((n) => HEX24.test(n)).sort();
      } catch (e) {
        if (errCode(e) !== 'ENOENT') throw e;
      }
      for (const version of names) {
        const known = wasQuarantined.get(version);
        if (known) {
          // the previous index's entry is the complete record: kept as evidence even when quarantine.json is missing
          // (a full disk) or the manifest cannot be read
          quarantined.push({ ...known });
          continue;
        }
        let m: CompactSiteManifest;
        let sha256: string;
        try {
          const buf = await readPrivate(path.join(vRoot, version, 'manifest.json'), MAX_MANIFEST_BYTES);
          if (buf === null) throw new Error('no manifest.json');
          m = parseSiteManifest(buf, version);
          sha256 = createHash('sha256').update(buf).digest('hex');
        } catch (e) {
          skipped.push({ version, why: `the manifest cannot be read: ${(e as Error).message}` });
          continue;
        }
        const qPath = path.join(vRoot, version, QUARANTINE_MARK);
        let q: Record<string, unknown> | null = null;
        try {
          const qb = await readPrivate(qPath, 65536);
          if (qb !== null) {
            const parsed = parseJson(qb, QUARANTINE_MARK);
            q = isObj(parsed) ? parsed : {};
          }
        } catch {
          // present but unreadable: still evidence
          q = {};
        }
        if (q !== null) {
          quarantined.push({
            version,
            userId: m.userId,
            projectId: m.projectId,
            slug: m.slug,
            by: isText(q.by, 256) ? q.by : 'unknown',
            at: isTime(q.at) ? q.at : iso(now),
            reason: isText(q.reason, 1024) ? q.reason : '',
            until: isTime(q.until) ? q.until : iso(now + QUARANTINE_MS),
            compile: m.compile,
            publishedAt: m.publishedAt,
            bytes: m.bytes,
            files: m.files,
          });
          continue;
        }
        if (!wasLive.has(version) && (wasRetired.has(version) || (await exists(path.join(vRoot, version, RETIRED_MARK))))) {
          retired.push({ version, bytes: m.bytes, since: wasRetired.get(version)?.since ?? iso(now) });
          continue;
        }
        const key = `${m.userId}/${m.projectId}`;
        const cur = newest.get(key);
        const newer = !cur || m.publishedAt > cur.m.publishedAt || (m.publishedAt === cur.m.publishedAt && version > cur.m.version);
        if (newer) {
          if (cur) older.push(cur.m.version);
          newest.set(key, { m, sha256 });
        } else older.push(version);
      }
      const index = emptyIndex();
      const sites: SiteRecord[] = [];
      for (const { m, sha256 } of newest.values()) {
        const key = String(m.userId);
        const u = (index.users[key] ??= { login: o.logins.get(m.userId) ?? '', epoch: Math.max((previous?.users[key]?.epoch ?? -1) + 1, now), sites: {} });
        u.sites[m.projectId] = { version: m.version, compile: m.compile, slug: m.slug, publishedAt: m.publishedAt, bytes: m.bytes, files: m.files, skipped: m.skipped, sha256 };
        sites.push({ userId: m.userId, projectId: m.projectId, slug: m.slug, version: m.version, compile: m.compile, publishedAt: m.publishedAt, bytes: m.bytes, files: m.files, skipped: m.skipped, sha256 });
      }
      // users the old index knew but who have no snapshot now keep a grown epoch (a publish in flight is cancelled)
      if (previous) for (const [key, u] of Object.entries(previous.users)) index.users[key] ??= { login: u.login, epoch: Math.max(u.epoch + 1, now), sites: {} };
      index.quarantined = quarantined;
      retired.sort((a, b) => (a.version < b.version ? -1 : a.version > b.version ? 1 : 0));
      index.retired = retired.map((r) => ({ version: r.version, since: r.since, bytes: r.bytes }));
      const out: SiteIndexRebuild = { indexWas, sites, quarantined, retired: retired.map((r) => r.version), older: older.sort(), skipped, written: false };
      // the store's own read check before anything is written (also in a dry run: it would refuse to write it)
      const text = checkedIndexText(index);
      if (!o.apply) return out;
      if (raw !== null) {
        const backup = path.join(dir, `index.json.bak-${iso(now).replace(/[-:.]/g, '')}`);
        await writeFileAtomic(backup, raw, { owner: o.owner });
        out.backup = backup;
      }
      await writeFileAtomic(indexFile, text, { owner: o.owner });
      await fsyncDir(dir);
      out.written = true;
      return out;
    },
    { owner: o.owner },
  );
}

// ---------------------------------------------------------------------------------------------- the gateway's sweeps

/** One audit line of a sweep event (`auditLater`: a failed write goes to the journal). */
export function sweepAuditEntries(events: SiteSweepEvents, publishDomain: string): Parameters<AuditLog['write']>[0][] {
  const out: Parameters<AuditLog['write']>[0][] = [];
  for (const e of events.orphaned) out.push({ event: 'site-orphaned', actor: null, target: `${e.login}/${e.slug}`, result: 'ok', reason: `project ${e.projectId} is gone: not served` });
  for (const e of events.reattached)
    out.push({ event: 'site-reattached', actor: null, target: `${e.login}/${e.slug}`, result: 'ok', reason: `from project ${e.fromProjectId} to ${e.projectId} (same slug)` });
  for (const e of events.hostChanged) out.push({ event: 'site-host-changed', actor: null, target: `${e.from}.${publishDomain} → ${e.to}.${publishDomain}`, result: 'ok' });
  return out;
}

/**
 * The gateway's background sweep (spec §13.13 Cleanup): once now (after the gateway listens) and every `intervalMs`
 * (default 60 s), fed with `listProfiles()`; never two at once; its events are audited (`auditLater`). It never
 * delays a request: everything runs on timers. → stop.
 */
export function startSiteSweeps(o: {
  sites: SiteStore;
  listProfiles: () => Promise<UserProfile[]>;
  audit: Pick<AuditLog, 'write'>;
  publishDomain: string;
  log: (line: string) => void;
  intervalMs?: number;
}): { stop(): void; runs(): number } {
  let running = false;
  let stopped = false;
  let runs = 0;
  const run = async () => {
    if (running || stopped) return;
    running = true;
    try {
      const events = await o.sites.sweep(await o.listProfiles());
      for (const entry of sweepAuditEntries(events, o.publishDomain)) {
        await o.audit.write(entry).catch((e: Error) => o.log(`gateway: the audit log could not be written (${entry.event} ${entry.target}): ${e.message}`));
      }
    } catch (e) {
      o.log(`gateway: sites: the sweep failed: ${(e as Error).message}`);
    } finally {
      running = false;
      runs++;
    }
  };
  const first = setTimeout(() => void run(), 0);
  first.unref();
  const every = setInterval(() => void run(), o.intervalMs ?? 60_000);
  every.unref();
  return {
    stop() {
      stopped = true;
      clearTimeout(first);
      clearInterval(every);
    },
    runs: () => runs,
  };
}
