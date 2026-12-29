/**
 * Publishing's user routes (spec §13.13 API; `PUBLISH_ROUTE_KEYS` of src/shared/cloudApi.ts), `auth: 'user'`, scope
 * `gateway`. The admin site routes are `admin*` keys in adminRoutes.ts. While the site has no publish domain none of
 * these routes exists (the module serves nothing: a plain 404).
 *
 *   POST /_/api/projects/<slug>/publish {compile, makeDefault?}  202 operation (kind publish)
 *   POST /_/api/sites/<id>/unpublish {}                          200 CloudSitesResponse
 *   POST /_/api/sites/default {projectId | null}                 200 CloudSitesResponse
 *
 * **Owner-only by construction**: a slug is looked up in the caller's profile, a project id only among the caller's own
 * sites (`sites.ofUser(<caller>)`, orphans included) — never across users.
 *
 * **Publish** — synchronous checks, in this order (none of them costs anything): the body (400 `bad-request`); the
 * project (404); the store (503 `sites-unavailable` when damaged or absent); who may publish (`publishProblem`: 409
 * `login-not-publishable`, 403 `publish-not-allowed` / `publish-blocked`, each with its sentence as the hint);
 * `max_sites` for a project not yet published (409 `too-many-sites`); the slots and the cooldown (409 `busy`: one
 * publish per user, `MAX_CONCURRENT_PUBLISHES` in all, 5 minutes after a publish that ended `timeout` or
 * `refused-content`, or that failed any other way the workspace can cause — `interrupted`, `changed`, a stopped
 * workspace … — after holding its slot `PUBLISH_LONG_HOLD_MS` (1 min) past the archive request; never after an
 * unpublish, trash or block of the gateway's own); the disk gate (507 `sites-full`: `statfs(data_dir)` keeps
 * `store.host_min_free_gb` free after a largest-allowed snapshot, the publishes in progress at their maximum and the
 * store's pending bytes — retired versions and staging leftovers —, and `2 × max_site_files + 10 000` free inodes).
 * Then the per-user `publish` bucket (429 `cloud-rate-limited` with Retry-After), the slot, the audit's start line
 * (`auditOrRefuse`: 503 `audit-failed`, the slot freed), and 202 with the operation.
 *
 * The operation (never `ensureProject`: no project server is started or stopped) — `workspaces.ready(user)` (≤ 3 min;
 * the publish is the user's own action and starts a stopped workspace; user activity noted), the archive
 * (`SupervisorClient.siteArchive`, the dialog's compile id or `latest`) into a fresh staging through the hostile receiver
 * (siteReceive.ts; the user's current preview ids for the preview-address scan; its deadlines count from the archive
 * request), `seal`, then the **result line before the switch** (`ok` with the version and the manifest's SHA-256, and
 * `, made the default` when `makeDefault` makes it the default; a failed write discards the staging: `audit-failed`, nothing changed), then
 * `commit` with the epoch recorded at the start (an unpublish, a block or a trash meanwhile: `cancelled`) and the
 * project re-read from the profile (renamed or gone meanwhile: `cancelled`); a switch failing after the `ok` line
 * writes a second line `failed, <code> after the ok line`; a switch that made the site the default writes
 * `site-default-set <login>/<slug>` (reason `publish`, `auditLater`). A stop of the workspace (or a revocation)
 * cancels it (`operationScopeOf`); so does an unpublish in the gateway (the slot's abort). Every sentence is the
 * gateway's: the supervisor's free text goes to the journal only.
 *
 * **Unpublish** always wins: it aborts the user's running publish, is audited `site-unpublished` (reason `user`; a
 * failed write goes to the journal, the unpublish goes ahead) and gone at once. **Default** (`site-default-set`,
 * `auditOrRefuse`): one of the caller's served sites, or null.
 *
 * *(featured, spec §13.16)* An unpublish removes the work's pin in the same store write (the `out` collector) and writes
 * `featured-unpin` reason `unpublished` after it (`auditEndingAccess`), also when the store fails after `featured.json`
 * was written (its index write); a republish of a pinned work adds `; featured:
 * waits for approval` to its `ok` line (the pin stays, `changed`, until an administrator approves the build). The
 * answers carry the featured view's chips and the artist (`publishInfoOf`), and the operation's `site` too.
 */
import fsp from 'node:fs/promises';
import type { CloudDefaultSiteRequest, CloudOperation, CloudPublishRequest, CloudSitesResponse } from '../../shared/cloudApi';
import { PUBLISH_PROBLEM_TEXT } from '../../shared/cloudApi';
import { isCompileIdText } from '../../shared/compileIds';
import { asSiteRefusal, escapeSitePath, siteRefusalText, type SiteRefusal } from '../../shared/sitePaths';
import { publishProblem } from '../publishAccess';
import { SiteArchiveError, WorkspaceUnavailable, type FeaturedOut, type GatewayModule, type GatewayRoute, type ProjectRecord, type RouteContext, type SiteStaging, type SiteStore, type UserProfile } from '../contracts';
import { SiteArchiveFailure } from '../workspace/client';
import { auditEndingAccess, auditFeaturedUnpins, auditLater, auditOrRefuse, cloudProjectOf, objectBody, requireUser } from './apiRoutes';
import { MAX_CONCURRENT_PUBLISHES, servicesState } from './operations';
import { HttpError, sendJson } from './respond';
import { receiveSite, type SiteReceiveTiming } from './siteReceive';
import { cloudSiteOf, currentFeatured, featuredTargetOf, publishInfoOf, publishingOn, siteSlug, userSitesOf, type PublishingConfig } from './siteViews';
import { failureOf, operationScopeOf, recordBySlug, workspacesExt } from './workspaces';
import { siteBrand } from '../siteBrand';

const GIB = 1024 ** 3;
const MIB = 1024 * 1024;
/** A publish waits this long for the user's workspace (spec §13.13 The snapshot copy, step 2). */
export const PUBLISH_READY_MS = 3 * 60_000;
/** Free inodes the disk gate keeps beyond `2 × max_site_files`. */
export const SITES_SPARE_INODES = 10_000;
/**
 * A publish that held its slot this long after the archive request and then failed starts the cooldown, whatever the
 * failure (spec §13.13 Concurrency): a workspace could otherwise hold a slot for minutes and end with a reset or the
 * abort frame, again and again.
 */
export const PUBLISH_LONG_HOLD_MS = 60_000;
/** Failures the workspace has no part in: never a cooldown, however long the slot was held. */
const GATEWAY_FAILURES: ReadonlySet<string> = new Set(['audit-failed', 'sites-unavailable', 'sites-full', 'too-many-sites', 'publish-blocked']);
const PROJECT_ID_RE = /^[0-9a-f]{12}$/;

/** What the disk gate reads of `data_dir` (`fs.statfs`; tests inject). */
export type StatFs = (path: string) => Promise<{ bavail: number | bigint; bsize: number | bigint; ffree: number | bigint }>;

export interface PublishRouteOptions {
  statfs?: StatFs;
  /** The receiver's time rules (tests lower them). */
  timing?: Partial<SiteReceiveTiming>;
  /** How long a publish waits for the workspace (default 3 min). */
  readyMs?: number;
  /** Most often the copy's progress line changes (default 500 ms). */
  progressEveryMs?: number;
}

/** The free space and inodes of `data_dir` (null when unknown). */
export async function diskFreeOf(statfs: StatFs, dir: string): Promise<{ bytes: number; inodes: number } | null> {
  try {
    const st = await statfs(dir);
    return { bytes: Number(st.bavail) * Number(st.bsize), inodes: Number(st.ffree) };
  } catch {
    return null;
  }
}

/** One operation failure: the code, the gateway's message and hint, and the audit line's result and reason. */
interface Failure {
  code: string;
  message: string;
  hint?: string;
  result: 'refused' | 'failed';
  reason: string;
  /** A publish that ended like this makes the user wait 5 minutes (spec §13.13 Concurrency). */
  cooldown?: boolean;
}

const CANCELLED = 'the publish was cancelled: the site was unpublished, or your workspace was stopped';
const SITES_FULL = "halugraph's disk for published sites is full — try again later";
const TOO_LARGE_HINT = 'Leave large media out of the build, or ask the administrator for a higher limit.';

/** The audit reason of a refused build (spec §13.13 Audit): the rule and the escaped path, never free text. */
function refusalReason(r: SiteRefusal): string {
  if (r.code === 'preview-link') return 'cloud-site-preview-link';
  if (r.code === 'too-large') {
    const n = r.count ?? r.bytes;
    return `cloud-site-too-large: ${r.rule}${n !== undefined ? ` ${n}` : ''}${r.limit !== undefined ? ` of ${r.limit}` : ''}`;
  }
  return `cloud-site-refused: ${r.rule}${r.path !== undefined ? ` ${escapeSitePath(r.path)}` : ''}`;
}

/** A structured refusal → the operation's failure. */
function refusalFailure(r: SiteRefusal): Failure {
  const message = siteRefusalText(r);
  if (r.code === 'too-large') return { code: 'too-large', message, hint: TOO_LARGE_HINT, result: 'refused', reason: refusalReason(r) };
  if (r.code === 'preview-link') return { code: 'preview-link', message, result: 'refused', reason: refusalReason(r) };
  return { code: 'refused-content', message, result: 'refused', reason: refusalReason(r), cooldown: true };
}

const isDiskFull = (e: unknown): boolean => {
  const code = failureOf(e).code;
  return code === 'ENOSPC' || code === 'EDQUOT' || code === 'sites-full';
};

export function publishRoutesWith(opts: PublishRouteOptions = {}): GatewayModule {
  return (deps) => {
    const { say } = siteBrand(deps.config);
    const sitesFull = say(SITES_FULL);
    if (!publishingOn(deps.config)) return [];
    const config: PublishingConfig = deps.config;
    const pub = config.publish;
    const state = servicesState(deps);
    const statfs: StatFs = opts.statfs ?? ((p) => fsp.statfs(p));
    const ext = () => workspacesExt(deps.workspaces);

    const decisionOf = (u: UserProfile) => deps.acl.decide({ id: u.id, login: u.login, name: u.name, avatarUrl: u.avatarUrl });

    /** The store, or 503 sites-unavailable (absent or damaged storage). */
    function storeOr503(): SiteStore {
      const s = deps.sites;
      if (!s || s.state() !== 'ok') throw new HttpError(503, 'published sites are unavailable right now — try again later', undefined, 'sites-unavailable', { 'retry-after': '60' });
      return s;
    }

    function badRequest(message: string): HttpError {
      return new HttpError(400, message, undefined, 'bad-request');
    }

    function onlyKeys(b: Record<string, unknown>, keys: readonly string[]): void {
      for (const k of Object.keys(b)) if (!keys.includes(k)) throw badRequest(`unknown field ${JSON.stringify(k.slice(0, 40))}`);
    }

    async function sitesAnswer(c: RouteContext, user: UserProfile): Promise<void> {
      const profile = (await deps.users.get(user.id)) ?? user;
      const body: CloudSitesResponse = { publish: await publishInfoOf(config, deps.sites, profile, decisionOf(profile), await currentFeatured(deps.featured)) };
      sendJson(c.res, 200, body);
    }

    /** 507 when the disk of data_dir cannot take a largest-allowed snapshot more (see the module header). */
    async function diskGate(store: SiteStore): Promise<boolean> {
      const free = await diskFreeOf(statfs, config.dataDir);
      if (!free) {
        deps.log(`gateway: the free space of ${config.dataDir} cannot be read; publishing is refused (sites-full)`);
        return false;
      }
      const running = state.publishing.count();
      const pending = store.totals().pendingBytes;
      const need = config.store.hostMinFreeGb * GIB + pub.maxSiteBytes * (running + 1) + pending;
      return free.bytes >= need && free.inodes >= 2 * pub.maxSiteFiles + SITES_SPARE_INODES;
    }

    async function publish(c: RouteContext): Promise<void> {
      const { user } = requireUser(c);
      const b = objectBody(c) as Partial<Record<keyof CloudPublishRequest, unknown>> & Record<string, unknown>;
      onlyKeys(b, ['compile', 'makeDefault']);
      if (b.compile !== 'latest' && !isCompileIdText(b.compile)) throw badRequest('compile must be a compile id or "latest"');
      if (b.makeDefault !== undefined && typeof b.makeDefault !== 'boolean') throw badRequest('makeDefault must be true or false');
      const compile = b.compile as string;
      const makeDefault = b.makeDefault === true;
      const project = recordBySlug(user, c.params.slug);
      if (!project) throw new HttpError(404, 'no such project');
      const store = storeOr503();
      const target = `${user.login}/${project.slug} (${compile === 'latest' ? 'latest' : `compile ${compile}`})`;
      const decision = decisionOf(user);
      const us = store.ofUser(user.id);
      const problem = publishProblem(config, user.login, decision, us.block !== null);
      if (problem) {
        auditLater(deps, user, c, { event: 'publish', target, result: 'refused', reason: problem.code === 'login' ? 'cloud-login-not-publishable' : 'cloud-publish-not-allowed' });
        if (problem.code === 'login') throw new HttpError(409, "your login can't be a web address", problem.text, 'login-not-publishable');
        if (problem.code === 'blocked') throw new HttpError(403, 'publishing is turned off for your account', problem.text, 'publish-blocked');
        throw new HttpError(403, 'publishing is not turned on for your account', problem.text, 'publish-not-allowed');
      }
      if (!us.sites.some((s) => s.projectId === project.id) && us.sites.length >= pub.maxSites) {
        throw new HttpError(409, `you have published ${us.sites.length} projects (the most is ${pub.maxSites}) — unpublish one first`, undefined, 'too-many-sites');
      }
      if (state.publishing.get(user.id)) throw new HttpError(409, 'a publish of yours is running', undefined, 'busy');
      const wait = state.publishing.cooldownLeft(user.id, deps.clock.now());
      if (wait > 0) {
        const minutes = Math.ceil(wait / 60_000);
        throw new HttpError(409, `your last publish failed — try again in ${minutes} minute${minutes === 1 ? '' : 's'}`, undefined, 'busy');
      }
      if (state.publishing.count() >= MAX_CONCURRENT_PUBLISHES) throw new HttpError(409, say('halugraph is busy publishing other sites — try again in a minute'), undefined, 'busy');
      if (!(await diskGate(store))) {
        auditLater(deps, user, c, { event: 'publish', target, result: 'refused', reason: 'cloud-sites-full' });
        throw new HttpError(507, sitesFull, undefined, 'sites-full');
      }
      const rate = deps.rate.take('publish', String(user.id));
      if (!rate.ok) throw new HttpError(429, 'you published several times in a row — wait a few minutes', undefined, 'cloud-rate-limited', { 'retry-after': String(rate.retryAfterSec) });
      const abort = new AbortController();
      const run = { projectId: project.id, opId: '', abort };
      const slot = state.publishing.acquire(user.id, run);
      if (!slot.ok) throw new HttpError(409, slot.reason === 'user' ? 'a publish of yours is running' : say('halugraph is busy publishing other sites — try again in a minute'), undefined, 'busy');
      try {
        await auditOrRefuse(deps, c, { event: 'publish', target, reason: 'started' });
      } catch (e) {
        slot.release();
        throw e;
      }
      const epoch = us.epoch;
      const op = deps.operations.create<CloudOperation>({ kind: 'publish', progress: 'Starting your workspace…' }, user.id);
      run.opId = op.id;
      let resultWritten = false;
      const result = (r: 'ok' | 'refused' | 'failed', reason: string) => {
        if (resultWritten) return;
        resultWritten = true;
        auditLater(deps, user, c, { event: 'publish', target, result: r, reason });
      };
      /** When the archive was asked for (the gateway's clock; null before): a long hold that fails starts the cooldown. */
      let archiveAt: number | null = null;
      /** The workspace went away (a stop, or a revocation): a cancel the workspace can cause itself. */
      let workspaceStopped = false;
      let cooled = false;
      const fail = (f: Failure) => {
        deps.operations.update(op.id, { state: 'failed', error: f.hint !== undefined ? { code: f.code, message: f.message, hint: f.hint } : { code: f.code, message: f.message } });
        result(f.result, f.reason);
        // an unpublish, a trash or a block in the gateway is the user's (or an admin's) own doing, never the workspace's
        const byGateway = GATEWAY_FAILURES.has(f.code) || (f.code === 'cancelled' && f.reason === 'cancelled' && !workspaceStopped);
        const longHold = archiveAt !== null && deps.clock.now() - archiveAt >= PUBLISH_LONG_HOLD_MS && !byGateway;
        if ((f.cooldown || longHold) && !cooled) {
          cooled = true;
          state.publishing.startCooldown(user.id, deps.clock.now());
        }
      };
      /** Set once the switch began: from then on its own result decides (the live site needs no workspace). */
      let switching = false;
      // a stop of the workspace (or a revocation, spec §13.3) cancels it at once
      const scope = operationScopeOf(deps.workspaces, user.id, () => {
        workspaceStopped = true;
        abort.abort();
        if (!switching) fail({ code: 'cancelled', message: CANCELLED, result: 'failed', reason: 'cancelled' });
      });
      sendJson(c.res, 202, { operation: op });

      void (async () => {
        let staging: SiteStaging | null = null;
        let committed = false;
        try {
          const sup = await ext().ready(user, opts.readyMs ?? PUBLISH_READY_MS);
          deps.workspaces.noteUserActivity(user.id);
          if (abort.signal.aborted) return fail({ code: 'cancelled', message: CANCELLED, result: 'failed', reason: 'cancelled' });
          deps.operations.update(op.id, { progress: 'Finding the build…' });
          if (typeof sup.siteArchive !== 'function') {
            return fail({ code: 'outdated', message: say('your workspace runs an older halugraph'), hint: 'Restart the workspace to publish.', result: 'failed', reason: 'outdated' });
          }
          staging = await store.stage(user.id, project.id);
          archiveAt = deps.clock.now();
          // the receiver's whole-archive deadline counts from here (the answer's headers included)
          const asked = performance.now();
          const body = await sup.siteArchive(project.slug, { compile, maxFiles: pub.maxSiteFiles, maxBytes: pub.maxSiteBytes }, abort.signal);
          const fresh = (await deps.users.get(user.id)) ?? user;
          let shownAt = -Infinity;
          const received = await receiveSite({
            body,
            staging,
            requested: compile,
            maxFiles: pub.maxSiteFiles,
            maxBytes: pub.maxSiteBytes,
            previewDomain: config.previewDomain,
            previewIds: Object.values(fresh.projects).map((p) => p.previewId),
            signal: abort.signal,
            since: asked,
            ...(opts.timing ? { timing: opts.timing } : {}),
            onProgress: (p) => {
              const now = deps.clock.now();
              if (now - shownAt < (opts.progressEveryMs ?? 500) && p.files !== p.totalFiles) return;
              shownAt = now;
              deps.operations.update(op.id, { progress: `Copying files: ${p.files} of ${p.totalFiles} (${Math.round(p.bytes / MIB)} of ${Math.max(1, Math.round(p.totalBytes / MIB))} MB)…` });
            },
          });
          if (!received.ok) {
            switch (received.code) {
              case 'refused-content':
              case 'too-large':
              case 'preview-link':
                return fail(refusalFailure(received.refusal));
              case 'changed':
                return fail({ code: 'changed', message: 'the build changed while it was copied — publish again', result: 'failed', reason: 'changed' });
              case 'interrupted':
                return fail({ code: 'interrupted', message: 'the copy was cut off — publish again', result: 'failed', reason: 'interrupted' });
              case 'timeout':
                return fail({ code: 'timeout', message: 'the copy was too slow and was stopped', result: 'failed', reason: 'timeout', cooldown: true });
              case 'cancelled':
                return fail({ code: 'cancelled', message: CANCELLED, result: 'failed', reason: 'cancelled' });
              default:
                throw received.error;
            }
          }
          deps.operations.update(op.id, { progress: 'Switching to the new version…' });
          const header = received.header;
          const sealed = await staging.seal({ slug: project.slug, compile: header.compile, skipped: header.skipped });
          // a republish of the default (the dialog sends makeDefault: isDefault) changes nothing at the root URL
          const becomesDefault = makeDefault && store.ofUser(user.id).defaultProjectId !== project.id;
          // (featured) a pinned work leaves the apex until an administrator approves this build
          const pinned = store.featured?.().pins.some((p) => p.userId === user.id && p.projectId === project.id) === true;
          // spec §13.10: the result line comes before the switch; without it nothing is switched
          try {
            await deps.audit.write({
              event: 'publish',
              actor: { id: user.id, login: user.login },
              ip: c.clientIp,
              requestId: c.requestId,
              target,
              result: 'ok',
              reason: `${header.compile}, ${header.files} files, ${header.bytes} bytes, version ${sealed.version}, manifest sha256 ${sealed.sha256}${becomesDefault ? ', made the default' : ''}${pinned ? '; featured: waits for approval' : ''}`,
            });
          } catch (e) {
            deps.log(`gateway: the audit log could not be written (publish ${target}); nothing was published: ${(e as Error).message}`);
            resultWritten = true;
            return fail({ code: 'audit-failed', message: 'the publish could not be recorded, so nothing was published', result: 'failed', reason: 'audit-failed' });
          }
          resultWritten = true;
          if (abort.signal.aborted) {
            auditLater(deps, user, c, { event: 'publish', target, result: 'failed', reason: 'cancelled after the ok line' });
            return fail({ code: 'cancelled', message: CANCELLED, result: 'failed', reason: 'cancelled' });
          }
          switching = true;
          let rec;
          try {
            rec = await staging.commit({
              epoch,
              makeDefault,
              stillValid: async () => {
                const now = await deps.users.get(user.id);
                return now?.projects[project.id]?.slug === project.slug;
              },
            });
          } catch (e) {
            const code = failureOf(e).code;
            const f: Failure =
              code === 'cancelled'
                ? { code: 'cancelled', message: CANCELLED, result: 'failed', reason: 'cancelled' }
                : code === 'project-gone'
                  ? { code: 'cancelled', message: 'the publish was cancelled: the project was renamed or moved meanwhile — publish again', result: 'failed', reason: 'project-gone' }
                  : code === 'too-many-sites'
                    ? { code: 'too-many-sites', message: `you have published ${userSitesOf(store, user.id).sites.length} projects (the most is ${pub.maxSites}) — unpublish one first`, result: 'failed', reason: 'too-many-sites' }
                    : code === 'publish-blocked'
                      ? { code: 'publish-blocked', message: PUBLISH_PROBLEM_TEXT.blocked, result: 'failed', reason: 'publish-blocked' }
                      : isDiskFull(e)
                        ? { code: 'sites-full', message: sitesFull, result: 'failed', reason: 'sites-full' }
                        : { code: 'failed', message: 'the publish failed', result: 'failed', reason: 'failed' };
            if (f.code === 'failed') deps.log(`gateway: the switch of ${target} failed: ${failureOf(e).message}`);
            auditLater(deps, user, c, { event: 'publish', target, result: 'failed', reason: `${f.reason} after the ok line` });
            return fail(f);
          }
          committed = true;
          // the root URL now serves this project: the event an investigation of https://<login>.<d>/ looks for
          if (becomesDefault) auditLater(deps, user, c, { event: 'site-default-set', target: `${user.login}/${project.slug}`, result: 'ok', reason: 'publish' });
          deps.featured?.invalidate();
          const profile = (await deps.users.get(user.id)) ?? user;
          const decisionNow = decisionOf(profile);
          const us2 = store.ofUser(user.id);
          const record: ProjectRecord | undefined = profile.projects[project.id];
          const site = cloudSiteOf(config, profile, decisionNow, us2, rec, await currentFeatured(deps.featured));
          deps.operations.update(op.id, { state: 'done', progress: 'Done', site, ...(record ? { project: cloudProjectOf(deps, profile, record, undefined, undefined, site) } : {}) });
        } catch (e) {
          if (abort.signal.aborted && !switching) return fail({ code: 'cancelled', message: CANCELLED, result: 'failed', reason: 'cancelled' });
          if (e instanceof WorkspaceUnavailable) return fail({ code: e.reason, message: e.message, result: 'failed', reason: e.reason });
          if (e instanceof SiteArchiveError) {
            const journal = e instanceof SiteArchiveFailure ? e.journal : undefined;
            if (journal) deps.log(`gateway: the workspace of ${user.login} refused the site archive of ${project.slug}: ${journal.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').slice(0, 300)}`); // eslint-disable-line no-control-regex
            if (e.code === 'nothing-built') return fail({ code: 'nothing-built', message: 'there is no successful build to publish', hint: 'Compile first.', result: 'failed', reason: 'nothing-built' });
            if (e.code === 'no-such-build') {
              const message = compile === 'latest' ? 'the latest build could not be found — compile again' : `build ${compile} is not a successful build of this project`;
              return fail({ code: 'no-such-build', message, result: 'failed', reason: 'no-such-build' });
            }
            if (e.code === 'outdated') return fail({ code: 'outdated', message: say('your workspace runs an older halugraph'), hint: 'Restart the workspace to publish.', result: 'failed', reason: 'outdated' });
            if (e.refusal) return fail(refusalFailure(e.refusal));
          }
          // the store's own refusal of a file (its checks repeat the receiver's) and its damaged state
          const stored = asSiteRefusal((e as { refusal?: unknown } | null)?.refusal);
          if (stored) return fail(refusalFailure(stored));
          const f = failureOf(e);
          if (f.code === 'sites-unavailable') return fail({ code: 'sites-unavailable', message: 'published sites are unavailable right now — try again later', result: 'failed', reason: 'sites-unavailable' });
          if (isDiskFull(e)) return fail({ code: 'sites-full', message: sitesFull, result: 'failed', reason: 'sites-full' });
          if (f.code === 'timeout' || f.status === 504) return fail({ code: 'timeout', message: 'the copy was too slow and was stopped', result: 'failed', reason: 'timeout', cooldown: true });
          if (f.status === 404 && f.code === 'not-found') return fail({ code: 'failed', message: `the project ${project.slug} was not found in your workspace`, result: 'failed', reason: 'project-missing' });
          deps.log(`gateway: the publish of ${target} failed: ${f.message.replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, 300)}`); // eslint-disable-line no-control-regex
          fail({ code: 'failed', message: 'the publish failed', result: 'failed', reason: 'failed' });
        } finally {
          if (staging && !committed) await staging.discard().catch((e: unknown) => deps.log(`gateway: a publish staging could not be removed (the sweep retries): ${(e as Error).message}`));
          scope.done();
          slot.release();
        }
      })();
    }

    async function unpublish(c: RouteContext): Promise<void> {
      const { user } = requireUser(c);
      onlyKeys(objectBody(c), []);
      const id = c.params.id ?? '';
      const store = storeOr503();
      const rec = PROJECT_ID_RE.test(id) ? store.ofUser(user.id).sites.find((s) => s.projectId === id) : undefined;
      if (!rec) throw new HttpError(404, 'you have no published site with that id', undefined, 'not-published');
      // an unpublish always wins: a running publish of the user stops now (and its epoch check would cancel it anyway)
      state.publishing.abort(user.id);
      await auditEndingAccess(deps, c, { event: 'site-unpublished', target: `${user.login}/${siteSlug(user, rec)}`, reason: 'user' });
      // (featured) the work's pin goes in the same write; its line after it — also when the store fails after
      // featured.json was written (its index write): the pin is gone then, and a retry finds nothing to report
      const out: FeaturedOut = {};
      try {
        await store.unpublish(user.id, id, 'user', undefined, out);
      } finally {
        deps.featured?.invalidate();
        await auditFeaturedUnpins(deps, c, out.unpinned, (pid) => featuredTargetOf(user.login, user, [rec], pid));
      }
      await sitesAnswer(c, user);
    }

    async function setDefault(c: RouteContext): Promise<void> {
      const { user } = requireUser(c);
      const b = objectBody(c) as Partial<Record<keyof CloudDefaultSiteRequest, unknown>> & Record<string, unknown>;
      onlyKeys(b, ['projectId']);
      if (!('projectId' in b)) throw badRequest('projectId is required (null for none)');
      const id = b.projectId;
      if (id !== null && (typeof id !== 'string' || !PROJECT_ID_RE.test(id))) throw badRequest('projectId must be a project id or null');
      const store = storeOr503();
      const us = store.ofUser(user.id);
      let target = `${user.login}: none`;
      if (id !== null) {
        const rec = us.sites.find((s) => s.projectId === id);
        const view = rec ? cloudSiteOf(config, user, decisionOf(user), us, rec) : null;
        if (!rec || !view || view.url === undefined) throw new HttpError(404, 'you have no published site with that id', undefined, 'not-published');
        target = `${user.login}/${view.slug}`;
      }
      await auditOrRefuse(deps, c, { event: 'site-default-set', target });
      await store.setDefault(user.id, id as string | null);
      await sitesAnswer(c, user);
    }

    const route = (path: string, handle: (c: RouteContext) => Promise<void>): GatewayRoute => ({ method: 'POST', path, scope: 'gateway', auth: 'user', body: 'json', handle });
    return [route('/api/projects/:slug/publish', publish), route('/api/sites/:id/unpublish', unpublish), route('/api/sites/default', setDefault)];
  };
}

/** The module the gateway registers (both auth kinds; `routeModulesFor`). */
export const publishRoutes: GatewayModule = publishRoutesWith();

