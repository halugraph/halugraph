/**
 * Test-only: an in-memory `SiteStore` (spec §13.13 Storage) for the publishing routes' and the receiver's tests. The
 * real store, with its files, locks, sweep and manifests on disk, is `sites.ts` (another package); this one keeps the
 * same rules a route can see — epochs that only grow (`max(previous + 1, clock ms)`), the switch's checks in the
 * order of the contract (`cancelled` when the epoch moved, `publish-blocked`, `too-many-sites`, `project-gone` from
 * `stillValid`), a replaced snapshot retired, the default cleared with its site, blocks apart from sites — plus fault
 * injection (`faults`) and records of what happened (`calls`, `stagings`). Never imported by production code.
 *
 * *(featured, spec §13.16)* `featured.json` in memory (`pins`, as on disk; `putFeatured(text)` reads a text by
 * `featuredFile.ts`, a damaged one sets `featuredDamage`) with the contract's `featured` / `pin` / `unpin` / `markHidden`
 * on `featuredFile.ts`'s list operations, every write checked by `checkedFeaturedText` and recorded as
 * `featured-write <pins>` in `calls`:
 * * `pin`: `sites-unavailable` (`damaged`), `featured-unavailable`, `pins-changed` (`expectPinned` no longer holds),
 *   `not-published` (a new pin, an approval or a given `build` without a live site; a move needs none, as `sites.ts`),
 *   then the caller's `check` (called once, also for a move), then the site read again, `build-changed`,
 *   `bad-position` (new: 1…n+1; pinned: 1…n), `too-many-pins` (a new pin when `max` are pinned; `max` 0 always);
 *   refusals are `SiteStoreError`s with the API sentences (`FEATURED_REFUSAL_TEXT`) and write nothing. A pinned work:
 *   `approve` takes the live build and renews `approvedAt` / `approvedBy` (also of the build already approved), `at`
 *   moves; nothing to do → `unchanged`, nothing written.
 * * Takedowns (`unpublish`, `unpublishAll`, `block`) remove the pins first (`featured-write` before the takedown's own
 *   record), also when no site is left, and push them to `out.unpinned` (`FEATURED_TAKEDOWN_REASON`; block →
 *   `blocked`); a damaged file is left alone. A failing write (`faults.featuredWrite`) never fails a takedown: the
 *   removals are `pending` (hidden from `featured()` at once, kept in `pending`) and written at the next featured write
 *   or `sweep`; `pin` / `unpin` / `markHidden` throw the fault and change nothing.
 * * Every featured operation and takedown runs one at a time (a promise chain standing in for `sites/.lock`), so a
 *   takedown that arrives while `pin` awaits its `check` runs after the pin.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { FeaturedUnpinReason } from '../../shared/cloudApi';
import { FEATURED_REFUSAL_TEXT } from '../../shared/featured';
import { siteManifestProblem } from '../../shared/sitePaths';
import type {
  Clock,
  FeaturedFileState,
  FeaturedHiddenUpdate,
  FeaturedOut,
  FeaturedPin,
  FeaturedPinRequest,
  FeaturedPinResult,
  FeaturedRemoved,
  FeaturedStoreErrorCode,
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
import { approvePin, checkedFeaturedText, FEATURED_TAKEDOWN_REASON, featuredTextProblem, findPin, insertPin, movePin, parseFeatured, removePins, setHidden } from './featuredFile';
import { SiteStoreError } from './sites';

/** A staged publish as the fake keeps it. */
export interface FakeStaging {
  userId: number;
  projectId: string;
  files: Map<string, Buffer>;
  order: string[];
  state: 'open' | 'sealed' | 'committed' | 'discarded';
  version?: string;
  sha256?: string;
}

export interface FakeSiteFaults {
  /** An error for `add` of the n-th file (0-based), e.g. ENOSPC; checked before the body is read. */
  add?: (path: string, n: number) => Error | null;
  /** An error for `seal`. */
  seal?: () => Error | null;
  /** Runs at the start of `commit` (hold a publish at the switch; change the store meanwhile). */
  beforeCommit?: () => Promise<void>;
  /** An error for `commit` after its checks passed (a failing rename or index write). */
  commit?: () => Error | null;
  /**
   * *(featured)* An error for a `featured.json` write: `pin` / `unpin` / `markHidden` throw it and change nothing; a
   * takedown goes on and its removals stay `pending`.
   */
  featuredWrite?: () => Error | null;
}

export interface FakeSites extends SiteStore {
  users: Map<number, UserSites>;
  /** Live and retired snapshots: version → files. */
  versions: Map<string, { userId: number; projectId: string; slug: string; compile: string; files: Map<string, Buffer> }>;
  retired: string[];
  quarantine: QuarantinedSnapshot[];
  stagings: FakeStaging[];
  calls: string[];
  faults: FakeSiteFaults;
  damaged: boolean;
  maxSites: number;
  maxFiles: number;
  /** Set a user's sites directly (tests). */
  put(u: Partial<UserSites> & { userId: number }): void;
  /** *(featured)* `featured.json`'s pins as written (tests may set them; pending removals are still in it). */
  pins: FeaturedPin[];
  /** Removals a takedown could not write: hidden from `featured()`, written at the next featured write or sweep. */
  pending: FeaturedRemoved[];
  /**
   * Why `featured.json` is damaged (`featured()` reports it), or null. Tests may set it directly: `pins` stay as they
   * were and come back when it is null again (a file restored from a backup).
   */
  featuredDamage: string | null;
  /** Put a `featured.json` text: its pins, or the damage `featuredTextProblem` names. */
  putFeatured(text: string): void;
  featured(): FeaturedFileState;
  pin(r: FeaturedPinRequest): Promise<FeaturedPinResult>;
  unpin(userId: number, projectId: string | null, reason: FeaturedUnpinReason, o?: { pinnedAt?: string }): Promise<FeaturedRemoved[]>;
  markHidden(updates: readonly FeaturedHiddenUpdate[]): Promise<void>;
}

function codeError(code: string, message = code): Error {
  return Object.assign(new Error(message), { code });
}

function blank(userId: number): UserSites {
  return { userId, login: '', defaultProjectId: null, epoch: 0, sites: [], block: null };
}

export function fakeSites(clock: Clock, o: { maxSites?: number; maxFiles?: number } = {}): FakeSites {
  const iso = () => new Date(clock.now()).toISOString();
  const raise = (u: UserSites) => {
    u.epoch = Math.max(u.epoch + 1, clock.now());
  };
  const userOf = (id: number): UserSites => {
    let u = s.users.get(id);
    if (!u) {
      u = blank(id);
      s.users.set(id, u);
    }
    return u;
  };
  const drop = (u: UserSites, projectId: string, reason: SiteUnpublishReason, quarantine?: { by: string; reason: string }): SiteRecord | null => {
    const at = u.sites.findIndex((x) => x.projectId === projectId);
    if (at < 0) return null;
    const [rec] = u.sites.splice(at, 1);
    if (u.defaultProjectId === projectId) u.defaultProjectId = null;
    if (quarantine) {
      s.quarantine.push({ version: rec.version, userId: u.userId, projectId, slug: rec.slug, by: quarantine.by, at: iso(), reason: quarantine.reason, until: new Date(clock.now() + 30 * 86_400_000).toISOString(), bytes: rec.bytes, files: rec.files, compile: rec.compile, publishedAt: rec.publishedAt });
    } else s.retired.push(rec.version);
    s.calls.push(`unpublish ${u.userId} ${projectId} ${reason}`);
    return structuredClone(rec);
  };

  // ---------------------------------------------------------------- featured.json (spec §13.16)

  /** One at a time, like `sites/.lock`: a failure never blocks the next. */
  let chain: Promise<unknown> = Promise.resolve();
  const locked = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = chain.then(fn, fn);
    chain = run.catch(() => undefined);
    return run;
  };
  const refuse = (code: FeaturedStoreErrorCode | 'sites-unavailable', message: string = code): never => {
    throw new SiteStoreError(code, message);
  };
  const samePin = (a: FeaturedPin, b: FeaturedPin) => a.userId === b.userId && a.projectId === b.projectId && a.pinnedAt === b.pinnedAt;
  /** The pins as `featured()` shows them: the file without the pending removals. */
  const effective = (): FeaturedPin[] => s.pins.filter((p) => !s.pending.some((r) => samePin(r.pin, p)));
  /** Write `next` as featured.json (checked); throws the fault or the check's error, changing nothing. */
  const writeFeatured = (next: readonly FeaturedPin[]) => {
    const fault = s.faults.featuredWrite?.();
    if (fault) throw fault;
    s.pins = parseFeatured(checkedFeaturedText(next));
    s.pending = [];
    s.calls.push(`featured-write ${s.pins.length}`);
  };
  /** Retry the pending removals (a takedown's failed write); a failure keeps them pending. */
  const flushPending = () => {
    if (s.pending.length === 0 || s.featuredDamage !== null) return;
    try {
      writeFeatured(effective());
    } catch {
      // still pending: the next write or sweep tries again
    }
  };
  /** The featured part of a takedown: first, never failing it; nothing when the file is damaged. */
  const takedownPins = (userId: number, projectId: string | null, reason: FeaturedUnpinReason, out?: FeaturedOut) => {
    if (s.featuredDamage !== null) return;
    const r = removePins(effective(), userId, projectId);
    if (r.removed.length === 0) return;
    let pending = false;
    try {
      writeFeatured(r.pins);
    } catch {
      pending = true;
    }
    const removed: FeaturedRemoved[] = r.removed.map((x) => ({ pin: x.pin, position: x.position, reason, ...(pending ? { pending: true as const } : {}) }));
    if (pending) s.pending.push(...structuredClone(removed));
    if (out) (out.unpinned ??= []).push(...structuredClone(removed));
  };
  const usable = () => {
    if (s.damaged) refuse('sites-unavailable', 'the site storage is damaged');
    if (s.featuredDamage !== null) refuse('featured-unavailable', `featured.json cannot be used: ${s.featuredDamage}`);
  };
  const liveOf = (userId: number, projectId: string) => s.users.get(userId)?.sites.find((x) => x.projectId === projectId) ?? null;
  const loginOf = (userId: number) => s.users.get(userId)?.login || String(userId);

  async function pin(r: FeaturedPinRequest): Promise<FeaturedPinResult> {
    usable();
    flushPending();
    // the caller decided on a pin that is gone (a move, an approval) or there now (a new pin), as sites.ts
    if (r.expectPinned !== undefined && r.expectPinned !== findPin(effective(), r.userId, r.projectId) >= 0) {
      refuse('pins-changed', FEATURED_REFUSAL_TEXT.pinsChanged(loginOf(r.userId), liveOf(r.userId, r.projectId)?.slug ?? r.projectId));
    }
    // a new pin, an approval and a given build need the live site; a move does not (allowed in any state, as sites.ts)
    const needsSite = () => findPin(effective(), r.userId, r.projectId) < 0 || r.approve === true || r.build !== undefined;
    if (!liveOf(r.userId, r.projectId) && needsSite()) refuse('not-published', 'that user has no site with that project id');
    const checked = r.check ? await r.check() : null;
    if (checked) refuse(checked, checked === 'feature-opt-out' ? FEATURED_REFUSAL_TEXT.optedOut(loginOf(r.userId)) : checked);
    const live = liveOf(r.userId, r.projectId);
    if (!live && needsSite()) refuse('not-published', 'that user has no site with that project id');
    if (live && r.build !== undefined && r.build !== live.compile) refuse('build-changed', FEATURED_REFUSAL_TEXT.buildChanged(loginOf(r.userId), live.slug));
    const pins = effective();
    const i = findPin(pins, r.userId, r.projectId);
    const n = pins.length;
    if (r.at !== undefined && !(Number.isInteger(r.at) && r.at >= 1 && r.at <= (i < 0 ? n + 1 : n))) refuse('bad-position', `position ${r.at} is not between 1 and ${i < 0 ? n + 1 : n}`);
    if (i < 0) {
      if (n >= r.max) refuse('too-many-pins', r.max === 0 ? FEATURED_REFUSAL_TEXT.turnedOff : FEATURED_REFUSAL_TEXT.tooMany(n, r.max));
      const added = insertPin(pins, { userId: r.userId, projectId: r.projectId, version: live!.version, compile: live!.compile, pinnedAt: iso(), pinnedBy: r.by }, r.at)!;
      writeFeatured(added.pins);
      s.calls.push(`pin ${r.userId} ${r.projectId} pinned ${added.position}`);
      return { action: 'pinned', position: added.position, pin: structuredClone(added.pins[added.position - 1]) };
    }
    // an approval takes the live build and renews approvedAt / approvedBy, also of the build already approved
    const approve = r.approve === true && live !== null;
    let next = approve ? approvePin(pins, i, { version: live!.version, compile: live!.compile }, r.by, iso()) : pins;
    let position = i + 1;
    if (r.at !== undefined && r.at !== position) {
      next = movePin(next, i, r.at)!.pins;
      position = r.at;
    }
    if (!approve && position === i + 1) return { action: 'unchanged', position, pin: structuredClone(pins[i]) };
    writeFeatured(next);
    s.calls.push(`pin ${r.userId} ${r.projectId} ${approve ? 'approved' : 'moved'} ${position}`);
    return { action: approve ? 'approved' : 'moved', from: i + 1, position, pin: structuredClone(next[position - 1]) };
  }

  async function unpin(userId: number, projectId: string | null, reason: FeaturedUnpinReason, o: { pinnedAt?: string } = {}): Promise<FeaturedRemoved[]> {
    usable();
    flushPending();
    const r = removePins(effective(), userId, projectId, o.pinnedAt);
    if (r.removed.length === 0) return [];
    writeFeatured(r.pins);
    s.calls.push(`unpin ${userId} ${projectId ?? '*'} ${reason}`);
    return structuredClone(r.removed.map((x) => ({ pin: x.pin, position: x.position, reason })));
  }

  async function markHidden(updates: readonly FeaturedHiddenUpdate[]): Promise<void> {
    usable();
    flushPending();
    const r = setHidden(effective(), updates);
    if (r.changed) writeFeatured(r.pins);
  }

  const s: FakeSites = {
    users: new Map(),
    versions: new Map(),
    retired: [],
    quarantine: [],
    stagings: [],
    calls: [],
    faults: {},
    damaged: false,
    maxSites: o.maxSites ?? 10,
    maxFiles: o.maxFiles ?? 20_000,
    put(u) {
      s.users.set(u.userId, { ...blank(u.userId), ...structuredClone(u) });
    },
    pins: [],
    pending: [],
    featuredDamage: null,
    putFeatured(text) {
      s.featuredDamage = featuredTextProblem(text);
      s.pins = s.featuredDamage === null ? parseFeatured(text) : [];
    },
    featured: () => (s.featuredDamage !== null ? { state: 'damaged', pins: [], problem: s.featuredDamage } : { state: 'ok', pins: structuredClone(effective()) }),
    pin: (r) => locked(() => pin(r)),
    unpin: (userId, projectId, reason, o) => locked(() => unpin(userId, projectId, reason, o)),
    markHidden: (updates) => locked(() => markHidden(updates)),
    state: () => (s.damaged ? 'damaged' : 'ok'),
    ofUser: (userId) => structuredClone(s.users.get(userId) ?? blank(userId)),
    all: () => [...s.users.values()].filter((u) => u.sites.length > 0 || u.block !== null).map((u) => structuredClone(u)),
    async manifest(version): Promise<SiteManifest | null> {
      const v = s.versions.get(version);
      if (!v) return null;
      const paths = [...v.files.keys()];
      const index = new Map(paths.map((p, i) => [p, i]));
      const top = [...new Set(paths.map((p) => p.split('/')[0]))].sort();
      return {
        version,
        compile: v.compile,
        size: (i) => v.files.get(paths[i])!.length,
        etag: (i) => `"${createHash('sha256').update(v.files.get(paths[i])!).digest('hex').slice(0, 32)}"`,
        lookup: (p) => index.get(p) ?? -1,
        isFolder: (p) => paths.some((x) => x.startsWith(`${p}/`)),
        topNames: top,
      };
    },
    async open() {
      throw new Error('fakeSites keeps no files on disk');
    },
    async stage(userId, projectId): Promise<SiteStaging> {
      if (s.damaged) throw codeError('sites-unavailable');
      const st: FakeStaging = { userId, projectId, files: new Map(), order: [], state: 'open' };
      s.stagings.push(st);
      s.calls.push(`stage ${userId} ${projectId}`);
      return {
        async add(path, size, body) {
          if (st.state !== 'open') throw new Error('the staging is not open');
          const fault = s.faults.add?.(path, st.order.length);
          if (fault) throw fault;
          const chunks: Buffer[] = [];
          let n = 0;
          for await (const c of body) {
            n += c.length;
            if (n > size) throw new Error('more bytes than the size');
            chunks.push(Buffer.from(c));
          }
          if (n !== size) throw new Error('fewer bytes than the size');
          st.files.set(path, Buffer.concat(chunks));
          st.order.push(path);
        },
        async seal({ slug, compile, skipped }) {
          const fault = s.faults.seal?.();
          if (fault) throw fault;
          const problem = siteManifestProblem(st.order, s.maxFiles);
          if (problem) throw codeError(problem.code, problem.rule);
          const manifest = JSON.stringify({ schema: 1, userId, projectId, slug, compile, skipped, files: [...st.order].sort().map((p) => [p, st.files.get(p)!.length]) });
          st.sha256 = createHash('sha256').update(manifest).digest('hex');
          st.version = randomBytes(12).toString('hex');
          st.state = 'sealed';
          s.versions.set(st.version, { userId, projectId, slug, compile, files: st.files });
          (st as FakeStaging & { meta?: unknown }).meta = { slug, compile, skipped };
          return { sha256: st.sha256, version: st.version };
        },
        async commit({ epoch, makeDefault, stillValid }) {
          if (st.state !== 'sealed' || !st.version) throw new Error('the staging is not sealed');
          await s.faults.beforeCommit?.();
          const u = userOf(userId);
          const fail = (code: string): never => {
            s.versions.delete(st.version!);
            st.state = 'discarded';
            throw codeError(code);
          };
          if (u.epoch !== epoch) fail('cancelled');
          if (u.block) fail('publish-blocked');
          const old = u.sites.find((x) => x.projectId === projectId);
          if (!old && u.sites.length >= s.maxSites) fail('too-many-sites');
          if (!(await stillValid())) fail('project-gone');
          const fault = s.faults.commit?.();
          if (fault) {
            s.versions.delete(st.version);
            st.state = 'discarded';
            throw fault;
          }
          const meta = (st as FakeStaging & { meta: { slug: string; compile: string; skipped: number } }).meta;
          const bytes = [...st.files.values()].reduce((a, b) => a + b.length, 0);
          const rec: SiteRecord = { userId, projectId, slug: meta.slug, version: st.version, compile: meta.compile, publishedAt: iso(), bytes, files: st.files.size, skipped: meta.skipped, sha256: st.sha256! };
          if (old) {
            s.retired.push(old.version);
            u.sites[u.sites.indexOf(old)] = rec;
          } else u.sites.push(rec);
          if (makeDefault) u.defaultProjectId = projectId;
          st.state = 'committed';
          s.calls.push(`commit ${userId} ${projectId} ${rec.version}`);
          return structuredClone(rec);
        },
        async discard() {
          if (st.state === 'sealed' && st.version) s.versions.delete(st.version);
          if (st.state !== 'committed') st.state = 'discarded';
        },
      };
    },
    unpublish: (userId, projectId, reason, quarantine, out) =>
      locked(async () => {
        takedownPins(userId, projectId, FEATURED_TAKEDOWN_REASON[reason], out);
        const u = userOf(userId);
        raise(u);
        return drop(u, projectId, reason, quarantine);
      }),
    unpublishAll: (userId, reason, out) =>
      locked(async () => {
        takedownPins(userId, null, FEATURED_TAKEDOWN_REASON[reason], out);
        const u = userOf(userId);
        raise(u);
        return [...u.sites].map((x) => drop(u, x.projectId, reason)!).filter(Boolean);
      }),
    async setDefault(userId, projectId) {
      const u = userOf(userId);
      if (projectId !== null && !u.sites.some((x) => x.projectId === projectId)) throw codeError('not-published');
      u.defaultProjectId = projectId;
      s.calls.push(`default ${userId} ${projectId}`);
      return structuredClone(u);
    },
    block: (userId, by, reason, out) =>
      locked(async () => {
        takedownPins(userId, null, 'blocked', out);
        const u = userOf(userId);
        raise(u);
        u.block = { by, at: iso(), reason };
        s.calls.push(`block ${userId}`);
      }),
    async unblock(userId) {
      const u = userOf(userId);
      u.block = null;
      s.calls.push(`unblock ${userId}`);
    },
    async sweep(_profiles: readonly UserProfile[]): Promise<SiteSweepEvents> {
      await locked(async () => flushPending());
      return { orphaned: [], reattached: [], hostChanged: [], deleted: [], stagingRemoved: 0 };
    },
    totals() {
      let sites = 0;
      let bytes = 0;
      for (const u of s.users.values()) for (const x of u.sites) {
        sites++;
        bytes += x.bytes;
      }
      return { users: [...s.users.values()].filter((u) => u.sites.length > 0).length, sites, bytes, quarantinedBytes: s.quarantine.reduce((a, q) => a + q.bytes, 0), pendingBytes: 0 };
    },
    quarantined: () => structuredClone(s.quarantine),
    async close() {},
  };
  return s;
}
