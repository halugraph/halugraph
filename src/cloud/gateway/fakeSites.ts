/**
 * Test-only: an in-memory `SiteStore` (spec §13.13 Storage) for the publishing routes' and the receiver's tests. The
 * real store, with its files, locks, sweep and manifests on disk, is `sites.ts` (another package); this one keeps the
 * same rules a route can see — epochs that only grow (`max(previous + 1, clock ms)`), the switch's checks in the
 * order of the contract (`cancelled` when the epoch moved, `publish-blocked`, `too-many-sites`, `project-gone` from
 * `stillValid`), a replaced snapshot retired, the default cleared with its site, blocks apart from sites — plus fault
 * injection (`faults`) and records of what happened (`calls`, `stagings`). Never imported by production code.
 */
import { createHash, randomBytes } from 'node:crypto';
import { siteManifestProblem } from '../../shared/sitePaths';
import type { Clock, QuarantinedSnapshot, SiteManifest, SiteRecord, SiteStaging, SiteStore, SiteSweepEvents, SiteUnpublishReason, UserProfile, UserSites } from '../contracts';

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
    async unpublish(userId, projectId, reason, quarantine) {
      const u = userOf(userId);
      raise(u);
      return drop(u, projectId, reason, quarantine);
    },
    async unpublishAll(userId, reason) {
      const u = userOf(userId);
      raise(u);
      return [...u.sites].map((x) => drop(u, x.projectId, reason)!).filter(Boolean);
    },
    async setDefault(userId, projectId) {
      const u = userOf(userId);
      if (projectId !== null && !u.sites.some((x) => x.projectId === projectId)) throw codeError('not-published');
      u.defaultProjectId = projectId;
      s.calls.push(`default ${userId} ${projectId}`);
      return structuredClone(u);
    },
    async block(userId, by, reason) {
      const u = userOf(userId);
      raise(u);
      u.block = { by, at: iso(), reason };
      s.calls.push(`block ${userId}`);
    },
    async unblock(userId) {
      const u = userOf(userId);
      u.block = null;
      s.calls.push(`unblock ${userId}`);
    },
    async sweep(_profiles: readonly UserProfile[]): Promise<SiteSweepEvents> {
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
