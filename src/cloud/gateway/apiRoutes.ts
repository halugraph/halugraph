/**
 * The gateway's own JSON API for the dashboard and the hosted UI (spec §13.2, `src/shared/cloudApi.ts`
 * `CLOUD_ROUTES`), except logout / sessions (identity, `src/cloud/auth/routes.ts`) and admin (`adminRoutes.ts`):
 *
 *   GET  /_/api/me                              CloudMeResponse (never starts the workspace; lists projectTemplates)
 *   POST /_/api/projects                        202 operation (create, import with fromRepoId, or from a template)
 *   POST /_/api/projects/<slug>/rename          {to}
 *   POST /_/api/projects/<slug>/trash           {confirm: slug}
 *   POST /_/api/projects/<slug>/stop
 *   POST /_/api/projects/<slug>/preview/rotate  new preview id; the project server restarts
 *   PUT  /_/api/projects/<slug>/target          {repoId | null}: a repository from /_/api/github/repos
 *   POST /_/api/trash/empty
 *   POST /_/api/workspace/stop | restart        (restart: 202 operation)
 *   GET  /_/api/operations/<id>                 the owner's operation
 *   GET  /_/api/github/repos                    409 auth-required without a token
 *   POST /_/api/preview-handoff                 {id, h, r} → {url}: the Preview panel's completion of a hand-off
 *
 * The completion (spec §13.7 Preview access): the UI page finishes the hand-off its Preview frame could not, with the
 * `id`, `h` and `r` it read from the frame's `/_/preview-handoff` URL — the same decision as the hand-off's
 * (previewHost.ts `PreviewService.handoff`, the gateway's own service, found through the deps): 400 for a bad `id`, `h`
 * or `r` (an `r` that `safePreviewPath` would change), 429 `cloud-rate-limited` (the `preview-handoff` bucket of the
 * session, shared with the hand-off), 404 `not-found` for an id that is not the user's own (admins included; a
 * `request-refused` line `preview-not-owner`), else 200 `{url}`: the callback on the gateway record's preview origin,
 * with a token bound to `h` — the hash of a state cookie only that frame holds.
 *
 * With `auth: password` (spec §13.3 Password sign-in) there is no GitHub App: `GET /_/api/github/repos`,
 * `PUT …/target` and an import (`fromRepoId`) answer 409 `not-available` ("GitHub is not connected on this server")
 * before anything is read, audited or asked of GitHub; `/_/api/me` says `auth: 'password'` and shows no install link,
 * no push targets and never `githubAuthorized`.
 *
 * Publishing (spec §13.13, when the site has a publish domain): `GET /_/api/me` carries `publish` (`CloudPublishInfo`,
 * siteViews.ts) and each project its `site`; while a project publishes, renaming it or moving it to the trash answers
 * 409 `busy`; a trash unpublishes its site (reason `trash`, audited `site-unpublished`; a failed audit write goes to
 * the journal, the takedown goes ahead) and aborts the user's running publish. The publishing routes themselves are
 * publishRoutes.ts. *(featured, spec §13.16)* With Featured works: `publish.artist` and each site's `featured` chip
 * (from the featured view), also in the answers of rename, stop, preview rotation and push target (the dashboard
 * replaces the project with them); a rename invalidates the featured view (a featured work's address follows at once);
 * a trash also removes the project's pin in the same store write and writes `featured-unpin` reason `trashed`
 * (`auditFeaturedUnpins`). The Featured works routes are featuredRoutes.ts.
 *
 * Identity comes from the session only (`c.user`, `c.session`). A dashboard action that needs the workspace starts
 * it and waits (bounded); long ones answer 202 with an operation. Everything the supervisor answers is untrusted.
 * A synchronous mutation is audited before it happens: a failed audit write refuses it (spec §13.10). A long one
 * (create, import) writes its start (reason `started`) before it begins — a failed write refuses it (503) — and its
 * result when it ends (a failed write goes to the journal); a stop of the user's workspace, or a revocation, cancels
 * it (`operationScope`, code `cancelled`).
 *
 * New project from a template (spec §13.8): `template` names a cloud.yaml `project_templates` id (400
 * `unknown-template` otherwise; not together with `fromRepoId`); one at a time per user (409 `busy`). The operation
 * (kind `create`, carrying `template`) asks the supervisor for a clone (`createFromTemplate`, 7 min) outside the user's
 * project lock — only the reconciliation afterwards takes it, so rename, trash and listing never wait for a download;
 * the name it is made into is taken meanwhile (a create, an import or a rename to it → 409 `exists` at once; the
 * supervisor refuses them too).
 * A failure is told in the gateway's own words naming the template's title (`templateFailure`); the supervisor's
 * message is untrusted and goes to the journal only. Audit: `project-created` with the reasons `started (template
 * <id>)`, `done (template <id>)`, `<code> (template <id>)`, `cancelled (template <id>)`.
 *
 * *(M7, zip)* New project from a `.zip` (spec §13.15 New project from a .zip): `upload: {file, bytes}` (its shape 400;
 * over `max_zip_upload_mb` 413 `zip-too-large`, in MiB; never with `template` or `fromRepoId`, 400), then the checks of
 * every new project, one **slow create** per user — a template or a `.zip` (409 `busy`; the name being made → 409
 * `exists`) —, the `upload` bucket (429) and the start line `started (upload)`. The operation (kind `create`, `source:
 * 'upload'`) starts the workspace, probes `zipProbe` (none → `outdated`, before `uploadUrl`), sets `uploadUrl`, registers
 * its `UploadWaiter` (operations.ts `servicesState().uploads`, taken by the `PUT` of zipRoutes.ts) and waits 20 minutes on
 * the gateway's clock (`upload-missing`); the body goes to `saveUpload`, then `createFromZip` unpacks it, and the projects
 * are reconciled as for a template. `zipFailure` words every failure by `code` + `rule` (src/shared/zipText.ts; audit
 * `<code> (upload, <rule>)`, never a path or the file name), `warnings` are the gateway's sentences. `GET /_/api/me` adds
 * the two site-wide limits (`zipLimits`) to the user's limits; `NO_BACKUPS_NOTICE` is the owner's sentence.
 *
 * *(halugraph AI, spec §13.17)* `GET /_/api/me` carries `ai` (`CloudAiInfo`) when the gateway has the broker's client
 * (`deps.ai`, cloud.yaml `ai:`) and it answers for this user with the ACL decision (a budget above 0): today's use, the
 * budget, the reset, the problem and the last refusal that stopped OpenCode — `problem: off` when the broker does not
 * answer (aiClient.ts; asked with a 1 s timeout, cached 5 s). Never anything else of halugraph AI, and a failure costs
 * `/me` nothing but its `ai`.
 *
 * *(spec §13.3 Sign-up with a CD-Key)* `passwordChange: true` for a user whose password is the one of their account, not
 * acl.yaml's: the dashboard then shows the Password card.
 */
import type { CloudMeResponse, CloudOperation, CloudPreviewHandoffResponse, CloudProject, CloudProjectCreateRequest, CloudSite, CloudUser, CloudZipUpload, GithubReposResponse } from '../../shared/cloudApi';
import { isValidBranchName, slugProblem } from '../../shared/cloudNames';
import { escapeSitePath } from '../../shared/sitePaths';
import { asZipWarnings, ZIP_RULES, ZIP_STREAM_LIMITS, ZIP_WARNING_RULES, type ZipRefusalCode } from '../../shared/zipRules';
import { sayZip, zipErrorText, zipRefusalText, zipWarningsText } from '../../shared/zipText';
import { zipLimits } from '../auth/acl';
import { zipUploadMaxBytes } from '../config';
import {
  WorkspaceUnavailable,
  ZipWorkspaceError,
  type FeaturedOut,
  type FeaturedRemoved,
  type GatewayDeps,
  type GatewayModule,
  type GatewayRoute,
  type FeaturedView,
  type ProjectRecord,
  type ProjectTemplateConfig,
  type RouteContext,
  type SupervisorClient,
  type UserProfile,
} from '../contracts';
import { markZipStreamsChanged, servicesState, type UploadWaiter } from './operations';
import { safePreviewPath } from './previewAccess';
import { cloudSiteOf, currentFeatured, featuredTargetOf, publishInfoOf, publishingOn, siteSlug, userSitesOf } from './siteViews';
import { previewServiceFor } from './previewHost';
import { githubNotAvailable, HttpError, sendJson } from './respond';
import { fullError, hostLowError, toCloudUsage, usageGate } from './usage';
import {
  failureOf,
  newPreviewId,
  operationScopeOf,
  previewBaseUrlFor,
  projectUrlFor,
  recordBySlug,
  signInPath,
  workspacesExt,
  type ListedProject,
  type WorkspaceManagerExt,
} from './workspaces';
import { siteBrand } from '../siteBrand';

/** How long a dashboard action waits for the workspace to start before answering 503 "starting". */
const READY_WAIT_MS = 30_000;
/** Supervisor calls made only for display (names, sizes) give up after this long. */
const DISPLAY_TIMEOUT_MS = 5_000;
/** Long operations (create, import) wait this long for the workspace. */
const OPERATION_READY_MS = 10 * 60_000;

/** The owner's sentence (spec §13.9 Backups; *(M7, zip)* "or Download .zip"). */
export const NO_BACKUPS_NOTICE = 'halugraph.com keeps no backups — Push or Download .zip is your backup';

// ---------------------------------------------------------------------------
// shared helpers (also used by gitRoutes / adminRoutes)
// ---------------------------------------------------------------------------

/** WorkspaceUnavailable → the HTTP answer of an API call (spec §13.4 lifecycle, §13.6). */
export function unavailableError(e: WorkspaceUnavailable, say: (text: string) => string = (t) => t): HttpError {
  const retry = e.retryAfterSec !== undefined ? { 'retry-after': String(e.retryAfterSec) } : undefined;
  switch (e.reason) {
    case 'starting':
      return new HttpError(503, 'your workspace is starting', undefined, 'starting', { 'retry-after': String(e.retryAfterSec ?? 2) });
    case 'busy':
      return new HttpError(503, e.message || say('halugraph is busy'), 'It retries by itself; try again in a moment.', 'busy', { 'retry-after': String(e.retryAfterSec ?? 15) });
    case 'store-full':
    case 'full':
      return new HttpError(507, e.message, undefined, 'full', retry);
    case 'volume-check-failed':
      return new HttpError(503, e.message || 'Your workspace needs a check by the administrator', undefined, 'volume-check-failed', retry);
    case 'too-many-projects':
      return new HttpError(
        409,
        e.message,
        e.running && e.running.length > 0 ? `Running: ${e.running.join(', ')} — stop one in the dashboard.` : undefined,
        'too-many-projects',
      );
    case 'running-elsewhere':
      return new HttpError(409, e.message, undefined, 'running-elsewhere');
    default:
      return new HttpError(503, e.message || 'your workspace could not be started', undefined, 'workspace-failed', retry);
  }
}

/** Run `fn`, turning a WorkspaceUnavailable into its HTTP answer. */
export async function orUnavailable<T>(fn: () => Promise<T>, say?: (text: string) => string): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof WorkspaceUnavailable) throw unavailableError(e, say);
    throw e;
  }
}

export function requireUser(c: RouteContext): { user: UserProfile; sessionId: string } {
  if (!c.user || !c.session || c.session.userId !== c.user.id) throw new HttpError(401, 'signed out', 'Sign in again.');
  return { user: c.user, sessionId: c.session.publicId };
}

export function objectBody(c: RouteContext): Record<string, unknown> {
  const b = c.body;
  if (b === undefined) return {};
  if (typeof b !== 'object' || b === null || Array.isArray(b)) throw new HttpError(400, 'the request body must be a JSON object');
  return b as Record<string, unknown>;
}

function optionalText(b: Record<string, unknown>, key: string, max: number): string | undefined {
  const v = b[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string' || v.length > max) throw new HttpError(400, `${key} must be a text of at most ${max} characters`);
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(v)) throw new HttpError(400, `${key} contains control characters`);
  return v;
}

export function auditOrRefuse(deps: GatewayDeps, c: RouteContext, entry: { event: string; target?: string; result?: 'ok' | 'refused' | 'failed'; reason?: string }): Promise<void> {
  const user = c.user;
  return deps.audit
    .write({
      event: entry.event,
      actor: user ? { id: user.id, login: user.login } : null,
      ip: c.clientIp,
      requestId: c.requestId,
      target: entry.target,
      result: entry.result ?? 'ok',
      ...(entry.reason !== undefined ? { reason: entry.reason } : {}),
    })
    .catch((e: unknown) => {
      deps.log(`gateway: the audit log could not be written (${entry.event}): ${(e as Error).message}`);
      throw new HttpError(503, siteBrand(deps.config).say('halugraph cannot record this action right now — try again later'), undefined, 'audit-failed');
    });
}

/**
 * Audit an action that ends access (an admin ending sessions or stopping a workspace): written first, but a failed
 * write never stops it — it goes to the journal (spec §13.10).
 */
export async function auditEndingAccess(deps: GatewayDeps, c: RouteContext, entry: { event: string; target?: string; reason?: string }): Promise<void> {
  const user = c.user;
  try {
    await deps.audit.write({
      event: entry.event,
      actor: user ? { id: user.id, login: user.login } : null,
      ip: c.clientIp,
      requestId: c.requestId,
      target: entry.target,
      result: 'ok',
      ...(entry.reason !== undefined ? { reason: entry.reason } : {}),
    });
  } catch (e) {
    deps.log(`gateway: the audit log could not be written (${entry.event}); the action went ahead: ${(e as Error).message}`);
  }
}

/**
 * *(featured, spec §13.16 What unpins a work)* A `featured-unpin` line for each pin a takedown (or an opt-out) removed,
 * by whoever acted; like the takedown, it never waits on the audit log (`auditEndingAccess`). A removal the store could
 * not write yet (`pending`) is noted in the journal: the store writes it at its next write or sweep.
 */
export async function auditFeaturedUnpins(deps: GatewayDeps, c: RouteContext, removed: readonly FeaturedRemoved[] | undefined, targetOf: (projectId: string) => string): Promise<void> {
  for (const r of removed ?? []) {
    const target = targetOf(r.pin.projectId);
    if (r.pending) deps.log(`gateway: featured: the pin of ${target} was removed, but featured.json could not be written yet; the store writes it at its next write or sweep`);
    await auditEndingAccess(deps, c, { event: 'featured-unpin', target, reason: r.reason });
  }
}

/** Audit without refusing (the action already happened; the failure is logged). */
export function auditLater(deps: GatewayDeps, actor: UserProfile, c: Pick<RouteContext, 'clientIp' | 'requestId'>, entry: { event: string; target?: string; result: 'ok' | 'refused' | 'failed'; reason?: string }): void {
  void deps.audit
    .write({ event: entry.event, actor: { id: actor.id, login: actor.login }, ip: c.clientIp, requestId: c.requestId, target: entry.target, result: entry.result, ...(entry.reason !== undefined ? { reason: entry.reason } : {}) })
    .catch((e: unknown) => deps.log(`gateway: the audit log could not be written (${entry.event}): ${(e as Error).message}`));
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    p.catch(() => null),
    new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:_[A-Za-z0-9]{1,30})?$/;
const REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;

/** "owner/repo" → its parts, or null when it is not a GitHub repository name. */
export function splitFullName(fullName: string): { owner: string; repo: string } | null {
  const parts = fullName.split('/');
  if (parts.length !== 2 || !OWNER_RE.test(parts[0]) || !REPO_RE.test(parts[1]) || parts[1] === '.' || parts[1] === '..') return null;
  return { owner: parts[0], repo: parts[1] };
}

export function targetView(deps: GatewayDeps, r: ProjectRecord): CloudProject['target'] | undefined {
  // auth: password: no GitHub — a target left from auth: github is kept in the record but never shown or used
  if (!r.target || deps.config.auth === 'password') return undefined;
  const parts = splitFullName(r.target.fullName);
  if (!parts) return undefined;
  return { owner: parts.owner, repo: parts.repo, htmlUrl: `${deps.config.github.webUrl.replace(/\/+$/, '')}/${parts.owner}/${parts.repo}` };
}

/**
 * The project as the dashboard and the UI see it. `site` (spec §13.13): the published site of the project — given (the
 * `me` answer's, with `shadowed`), `null` for none, or by default the site store's record (without `shadowed`); absent
 * while publishing is off or the project has no site.
 */
export function cloudProjectOf(deps: GatewayDeps, user: UserProfile, r: ProjectRecord, listed?: ListedProject | null, size?: { bytes: number; compilesBytes: number }, site?: CloudSite | null): CloudProject {
  const p: CloudProject = {
    id: r.id,
    slug: r.slug,
    createdAt: r.createdAt,
    url: projectUrlFor(deps.config, user.login, r.slug),
    previewBaseUrl: previewBaseUrlFor(deps.config, r.previewId),
    running: listed?.running === true,
  };
  if (listed?.name !== undefined) p.name = listed.name;
  if (size) {
    p.sizeBytes = size.bytes;
    p.compilesBytes = size.compilesBytes;
  }
  const t = targetView(deps, r);
  if (t) p.target = t;
  const shown = site === undefined ? siteOfProject(deps, user, r) : site;
  if (shown) p.site = shown;
  return p;
}

/** The project's published site from the store (no `shadowed`), or null (spec §13.13); *(featured)* with its chip from `featured`. */
function siteOfProject(deps: GatewayDeps, user: UserProfile, r: ProjectRecord, featured?: FeaturedView | null): CloudSite | null {
  const config = deps.config;
  if (!publishingOn(config) || !deps.sites) return null;
  const us = userSitesOf(deps.sites, user.id);
  const rec = us.sites.find((s) => s.projectId === r.id);
  if (!rec) return null;
  return cloudSiteOf(config, user, deps.acl.decide({ id: user.id, login: user.login, name: user.name, avatarUrl: user.avatarUrl }), us, rec, featured);
}

/** *(featured)* `cloudProjectOf` with the site's chip from the featured view now (the answers that replace a project). */
export async function cloudProjectNow(deps: GatewayDeps, user: UserProfile, r: ProjectRecord, listed?: ListedProject | null): Promise<CloudProject> {
  return cloudProjectOf(deps, user, r, listed, undefined, siteOfProject(deps, user, r, await currentFeatured(deps.featured)));
}

/** The session's GitHub user token, or 409 auth-required with the one-click re-authorization. */
export function userTokenOr409(deps: GatewayDeps, c: RouteContext, returnPath: string): string {
  const token = c.session ? deps.tokens.get(c.session.publicId) : null;
  if (!token) {
    throw new HttpError(409, siteBrand(deps.config).say('halugraph needs your GitHub authorization again'), `Authorize: ${signInPath(returnPath)}`, 'auth-required');
  }
  return token;
}

/** The repositories the user can push to (GitHub); a rejected token is dropped and answers auth-required. */
export async function pushableRepos(deps: GatewayDeps, c: RouteContext, token: string, returnPath: string): Promise<GithubReposResponse['repos']> {
  try {
    const repos = await deps.github.pushableRepos(token);
    return Array.isArray(repos) ? repos : [];
  } catch (e) {
    const f = failureOf(e);
    if (f.status === 401 || f.code === 'auth-required') {
      if (c.session) deps.tokens.delete(c.session.publicId);
      throw new HttpError(409, siteBrand(deps.config).say('halugraph needs your GitHub authorization again'), `Authorize: ${signInPath(returnPath)}`, 'auth-required');
    }
    deps.log(`gateway: GitHub repositories could not be listed: ${f.message}`);
    throw new HttpError(502, 'GitHub did not answer — try again in a moment');
  }
}

function sizesOf(answer: unknown): { bySlug: Map<string, { bytes: number; compilesBytes: number }>; trashBytes?: number } {
  const bySlug = new Map<string, { bytes: number; compilesBytes: number }>();
  if (typeof answer !== 'object' || answer === null) return { bySlug };
  const a = answer as { projects?: unknown; trashBytes?: unknown };
  const count = (v: unknown) => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null);
  if (Array.isArray(a.projects)) {
    for (const p of a.projects.slice(0, 1000)) {
      if (typeof p !== 'object' || p === null) continue;
      const x = p as { slug?: unknown; bytes?: unknown; compilesBytes?: unknown };
      const bytes = count(x.bytes);
      const compiles = count(x.compilesBytes);
      if (typeof x.slug === 'string' && bytes !== null && compiles !== null) bySlug.set(x.slug, { bytes, compilesBytes: compiles });
    }
  }
  const trash = count(a.trashBytes);
  return trash === null ? { bySlug } : { bySlug, trashBytes: trash };
}

function bySlugOrder(a: { slug: string }, b: { slug: string }): number {
  return a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0;
}

/** The hint of a template refused for what it holds (spec §13.8): only the administrator can fix it. */
const TEMPLATE_HINT_FIX = 'Nothing was created. Tell the administrator.';

/**
 * A failed create from a template → the operation's error, in the gateway's own words naming the template's title
 * (spec §13.8): the supervisor's status and code decide, its message never shows. `journal`: worth a line for the
 * operator (everything but a taken name).
 */
export function templateFailure(e: unknown, title: string, slug: string, say: (text: string) => string = (t) => t): { code: string; message: string; hint?: string; result: 'refused' | 'failed'; journal: boolean } {
  const t = `“${title}”`;
  if (e instanceof WorkspaceUnavailable) return { code: e.reason, message: e.message, result: 'failed', journal: true };
  if (e instanceof HttpError) return { code: e.code ?? 'failed', message: e.message, ...(e.hint !== undefined ? { hint: e.hint } : {}), result: 'failed', journal: true };
  const f = failureOf(e);
  switch (f.code) {
    case 'exists':
      return { code: 'exists', message: `a project named ${slug} already exists`, result: 'failed', journal: false };
    case 'not-a-project':
      return { code: 'not-a-project', message: `the template ${t} ${say('is not a halugraph project (it has no usable .hlg file at its root)')}`, hint: TEMPLATE_HINT_FIX, result: 'refused', journal: true };
    case 'template-unavailable':
      return {
        code: 'template-unavailable',
        message: `the template ${t} could not be downloaded`,
        hint: 'Try again in a minute. If it keeps failing, tell the administrator — its repository may have moved or become private.',
        result: 'failed',
        journal: true,
      };
    case 'template-too-large':
      return { code: 'template-too-large', message: `the template ${t} ${say('is larger than halugraph accepts for a template')}`, hint: TEMPLATE_HINT_FIX, result: 'refused', journal: true };
    case 'template-invalid':
      return { code: 'template-invalid', message: `the template ${t} ${say("did not pass halugraph's checks")}`, hint: TEMPLATE_HINT_FIX, result: 'refused', journal: true };
  }
  if (f.status === 409 && f.code === undefined) return { code: 'exists', message: `a project named ${slug} already exists`, result: 'failed', journal: false };
  if (f.code === 'timeout' || f.status === 504) return { code: 'timeout', message: `downloading the template ${t} took too long`, hint: 'Try again later.', result: 'failed', journal: true };
  if (f.status === 507 || f.code === 'full') return { code: 'full', message: 'your workspace is full', result: 'failed', journal: true };
  // a supervisor without the route: its GET /control/projects/<slug> matches the path (405), or nothing does (404)
  if ((f.status === 404 || f.status === 405) && f.code === undefined) {
    return { code: 'outdated', message: say('your workspace runs an older halugraph that cannot use templates'), hint: 'Restart your workspace in the dashboard, then try again.', result: 'refused', journal: true };
  }
  return { code: 'failed', message: 'the project could not be created', result: 'failed', journal: true };
}

/** An untrusted message for the journal: one line, no control characters, at most 300 characters. */
function journalText(message: string): string {
  // eslint-disable-next-line no-control-regex
  return message.replace(/[\u0000-\u001f\u007f]+/g, (m) => (/[\n\r\t]/.test(m) ? ' ' : '')).slice(0, 300);
}

/** *(M7, zip)* Why the create from a `.zip` failed in the gateway itself (no upload in time, a broken body). */
export class UploadFailure extends Error {
  constructor(readonly code: 'upload-missing' | 'upload-failed' | 'outdated' | 'cancelled') {
    super(code);
    this.name = 'UploadFailure';
  }
}

/** The codes the template routes share with project archives (spec §13.15 "as for a template"). */
const SHARED_ZIP_CODES: ReadonlySet<string> = new Set(['exists', 'full', 'busy', 'cancelled', 'timeout', 'outdated', 'upload-failed', 'upload-missing']);

/**
 * *(M7, zip; spec §13.15 What the user reads)* A failed create from a `.zip` → the operation's error in the gateway's
 * words, chosen by `code` + `rule` only (zipText.ts), and the audit reason (`<code> (upload, <rule>)`, a rule of the
 * fixed list — never a path or the file name). `journal`: worth a line for the operator.
 */
export function zipFailure(e: unknown, file: string, slug: string, say: (text: string) => string = (t) => t): { code: string; message: string; hint?: string; result: 'refused' | 'failed'; reason: string; journal: boolean } {
  const o = { file, slug };
  const out = (code: string, result: 'refused' | 'failed', rule?: string, journal = true) => {
    const t = zipErrorText(code, o);
    // the slug in it is the user's
    return { code, message: code === 'exists' ? t.message : sayZip(say, t.message), ...(t.hint !== undefined ? { hint: t.hint } : {}), result, reason: `${code} (upload${rule ? `, ${rule}` : ''})`, journal };
  };
  if (e instanceof UploadFailure) return out(e.code, e.code === 'outdated' ? 'refused' : 'failed', undefined, false);
  if (e instanceof WorkspaceUnavailable) return { code: e.reason, message: e.message, result: 'failed', reason: `${e.reason} (upload)`, journal: true };
  if (e instanceof HttpError) return { code: e.code ?? 'failed', message: e.message, ...(e.hint !== undefined ? { hint: e.hint } : {}), result: 'failed', reason: `${e.code ?? 'failed'} (upload)`, journal: true };
  if (e instanceof ZipWorkspaceError) {
    const r = e.refusal;
    if (r) {
      const t = zipRefusalText(r, o);
      return { code: r.code, message: sayZip(say, t.message), ...(t.hint !== undefined ? { hint: sayZip(say, t.hint) } : {}), result: 'refused', reason: `${r.code} (upload, ${r.rule})`, journal: true };
    }
    if (Object.prototype.hasOwnProperty.call(ZIP_RULES, e.code) && e.code !== 'history-unavailable') {
      // a structured code whose rule halugraph does not know: the generic sentence
      const t = zipRefusalText({ code: e.code as ZipRefusalCode, rule: '' as never }, o);
      return { code: e.code, message: sayZip(say, t.message), result: 'refused', reason: `${e.code} (upload)`, journal: true };
    }
    if (e.code === 'outdated') return out('outdated', 'refused');
    if (e.code === 'exists' || e.status === 409) return out('exists', 'failed', undefined, false);
    if (e.code === 'full' || e.status === 507) return out('full', 'failed');
    if (e.code === 'timeout' || e.status === 504) return out('timeout', 'failed');
    if (SHARED_ZIP_CODES.has(e.code)) return out(e.code, 'failed');
    return out('failed', 'failed');
  }
  const f = failureOf(e);
  if (f.code === 'outdated' || ((f.status === 404 || f.status === 405) && f.code === undefined)) return out('outdated', 'refused');
  if (f.code === 'exists' || f.status === 409) return out('exists', 'failed', undefined, false);
  if (f.code === 'full' || f.status === 507) return out('full', 'failed');
  if (f.code === 'timeout' || f.status === 504) return out('timeout', 'failed');
  return out('failed', 'failed');
}

/** How many of a workspace's warnings are well-formed (the operation says "and N more" past 20). */
function validWarningCount(v: unknown): number {
  if (!Array.isArray(v)) return 0;
  const known: readonly string[] = ZIP_WARNING_RULES;
  let n = 0;
  for (const w of v.slice(0, 100_000)) if (typeof w === 'object' && w !== null && typeof (w as { rule?: unknown }).rule === 'string' && known.includes((w as { rule: string }).rule)) n++;
  return n;
}

const ZIP_FILE_RE = /^[^/\\\u0000-\u001f\u007f]{1,251}\.zip$/i;

/** `CloudProjectCreateRequest.upload` checked (400 for its shape). */
function uploadOf(v: unknown): CloudZipUpload {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new HttpError(400, 'upload must be {file, bytes}');
  const u = v as Record<string, unknown>;
  for (const k of Object.keys(u)) if (k !== 'file' && k !== 'bytes') throw new HttpError(400, 'upload must be {file, bytes}');
  if (typeof u.file !== 'string' || u.file.length > 255 || !ZIP_FILE_RE.test(u.file)) {
    throw new HttpError(400, 'upload.file must be a .zip file name of 1 to 255 characters (no / or \\ or control characters)');
  }
  if (typeof u.bytes !== 'number' || !Number.isSafeInteger(u.bytes) || u.bytes < 1) throw new HttpError(400, 'upload.bytes must be a whole number of bytes, at least 1');
  return { file: u.file, bytes: u.bytes };
}

export interface ApiRouteOptions {
  /** *(M7, zip)* The real-time period of the upload's deadline check (default 1 s); the deadline is on `deps.clock`. */
  zipTickMs?: number;
}

// ---------------------------------------------------------------------------
// the module
// ---------------------------------------------------------------------------

export function apiRoutesWith(opts: ApiRouteOptions = {}): GatewayModule {
  return (deps) => apiRoutesOf(deps, opts);
}

export const apiRoutes: GatewayModule = apiRoutesWith();

function apiRoutesOf(deps: GatewayDeps, opts: ApiRouteOptions): GatewayRoute[] {
  const { say } = siteBrand(deps.config);
  const { config } = deps;
  const ext = (): WorkspaceManagerExt => workspacesExt(deps.workspaces);
  const dashboardPath = (u: UserProfile) => `/${u.login}/`;
  const passwordMode = config.auth === 'password';
  /**
   * Users with a slow create running — from a template (spec §13.8) or *(M7, zip)* from a `.zip` (spec §13.15) — → the
   * name it is made into (one at a time each). The clone or the upload runs outside the project lock, so the name is
   * taken here: a create, an import or a rename to it answers 409 at once.
   */
  const slowCreates = new Map<number, { slug: string; kind: 'template' | 'upload' }>();
  /** 409 when `slug` is the name a slow create of `user` is being made into. */
  const refuseMaking = (user: UserProfile, slug: string): void => {
    const m = slowCreates.get(user.id);
    if (m?.slug === slug) throw new HttpError(409, `a project named ${slug} is being made from ${m.kind === 'upload' ? 'a .zip' : 'a template'} — choose another name`, undefined, 'exists');
  };
  /** auth: password — the GitHub-only routes answer 409 not-available before anything else. */
  const needGithub = (): void => {
    if (passwordMode) throw githubNotAvailable(say);
  };

  function projectOr404(user: UserProfile, slug: string): ProjectRecord {
    const r = recordBySlug(user, slug);
    if (!r) throw new HttpError(404, 'no such project');
    return r;
  }

  async function readySupervisor(user: UserProfile): Promise<SupervisorClient> {
    const sup = await orUnavailable(() => ext().ready(user, READY_WAIT_MS), say);
    // a dashboard action on the workspace is the user's own (spec §13.4 idle: user activity)
    deps.workspaces.noteUserActivity(user.id);
    return sup;
  }

  /** A supervisor failure → an HTTP error (its message is untrusted: only known codes pass). */
  function supervisorError(e: unknown, what: string): HttpError {
    if (e instanceof HttpError) return e;
    if (e instanceof WorkspaceUnavailable) return unavailableError(e, say);
    const f = failureOf(e);
    if (f.status === 404) return new HttpError(404, 'no such project');
    if (f.status === 409) return new HttpError(409, f.code === 'running-elsewhere' ? 'the project is running from a terminal — stop it there first' : `${what}: a project with that name already exists`, undefined, f.code);
    if (f.status === 507) return new HttpError(507, 'your workspace is full', undefined, 'full');
    deps.log(`gateway: ${what} failed in the workspace: ${f.message}`);
    return new HttpError(502, 'the workspace sent an invalid answer');
  }

  async function me(c: RouteContext) {
    const { user: u0, sessionId } = requireUser(c);
    const d = deps.acl.decide({ id: u0.id, login: u0.login, name: u0.name, avatarUrl: u0.avatarUrl });
    if (!d.allowed) throw new HttpError(403, 'your access was removed', undefined, 'access-removed');
    const workspace = deps.workspaces.status(u0.id);
    let user = u0;
    let listed: ListedProject[] | null = null;
    let sizes: ReturnType<typeof sizesOf> = { bySlug: new Map() };
    if (workspace.status === 'running') {
      const view = await withTimeout(ext().refreshProjects(u0), DISPLAY_TIMEOUT_MS);
      if (view) {
        user = view.profile;
        listed = view.listed;
      }
      const sup = deps.workspaces.supervisor(u0.id);
      if (sup) sizes = sizesOf(await withTimeout(sup.usage(), DISPLAY_TIMEOUT_MS));
    }
    let usage = deps.workspaces.usage(u0.id);
    if (usage === null) {
      const v = await withTimeout(deps.wsd.usage(u0.id), DISPLAY_TIMEOUT_MS);
      if (v) usage = toCloudUsage(v, d.limits.quotaBytes, deps.clock.now());
    }
    const listedBySlug = new Map((listed ?? []).map((p) => [p.slug, p]));
    // spec §13.13: publishing's facts (only while the site has a publish domain), each project with its site
    const publish = publishingOn(config) ? await publishInfoOf(config, deps.sites, user, d, await currentFeatured(deps.featured)) : undefined;
    const siteOf = (r: ProjectRecord): CloudSite | null => publish?.sites.find((s) => s.projectId === r.id) ?? null;
    const projects = Object.values(user.projects)
      .map((r) => cloudProjectOf(deps, user, r, listedBySlug.get(r.slug), sizes.bySlug.get(r.slug), siteOf(r)))
      .sort(bySlugOrder);
    // (M7, zip) the site-wide limits of project archives, never part of the ACL decision (wsd takes exactly its keys)
    const cloudUser: CloudUser = { id: user.id, login: user.login, role: d.role, limits: { ...d.limits, ...zipLimits(config) } };
    if (user.name !== undefined) cloudUser.name = user.name;
    if (user.avatarUrl !== undefined) cloudUser.avatarUrl = user.avatarUrl;
    const notices = [say(NO_BACKUPS_NOTICE)];
    if (deps.workspaces.hostLowOnDisk()) notices.push(hostLowError(say).message);
    if (workspace.outdated) notices.push(say('halugraph was updated — restart your workspace to use the new version'));
    const body: CloudMeResponse = {
      user: cloudUser,
      workspace,
      usage,
      projects,
      githubAuthorized: !passwordMode && deps.tokens.get(sessionId) !== null,
      auth: config.auth,
      githubInstallUrl: passwordMode ? '' : `${config.github.webUrl.replace(/\/+$/, '')}/apps/${encodeURIComponent(config.github.appSlug)}/installations/new`,
      notices,
      // spec §13.8: what New project → Start from offers (never the repositories)
      projectTemplates: (config.projectTemplates ?? []).map(({ id, title, description }) => ({ id, title, description })),
    };
    if (sizes.trashBytes !== undefined) body.trashBytes = sizes.trashBytes;
    if (publish) body.publish = publish;
    // (spec §13.3 Sign-up with a CD-Key) whether POST /_/api/account/password (auth/accountRoutes.ts) is for this user
    const entry = passwordMode ? deps.acl.lastValid()?.acl.users.find((u) => u.login !== undefined && u.login.toLowerCase() === user.login.toLowerCase()) : undefined;
    if (entry?.source === 'signup') body.passwordChange = true;
    // (assistants, spec §13.19) the dashboard asks for the list only where there is one
    if (deps.assistants?.enabled) body.assistants = true;
    // (halugraph AI, spec §13.17) this user's halugraph AI today; the client never rejects — a failure is no `ai`
    if (deps.ai) {
      const ai = await deps.ai.infoFor(user, d).catch((e: unknown) => {
        deps.log(`gateway: halugraph AI's /me part failed: ${(e as Error)?.message ?? String(e)}`);
        return undefined;
      });
      if (ai) body.ai = ai;
    }
    sendJson(c.res, 200, body);
  }

  /** 409 while this project publishes (spec §13.13 Concurrency: renames and trash wait). */
  function refusePublishing(user: UserProfile, r: ProjectRecord): void {
    if (servicesState(deps).publishing.busyProject(user.id, r.id)) {
      throw new HttpError(409, 'a publish of this project is running — wait for it to finish', undefined, 'busy');
    }
  }

  /** A trash takes the project's site down (spec §13.13 Access and takedown: reason trash); never refused. */
  async function unpublishTrashed(c: RouteContext, user: UserProfile, r: ProjectRecord): Promise<void> {
    const store = deps.sites;
    if (!publishingOn(config) || !store) return;
    const rec = userSitesOf(store, user.id).sites.find((s) => s.projectId === r.id);
    // an unpublish always wins: a running publish of the user stops (its epoch moves anyway)
    if (rec) servicesState(deps).publishing.abort(user.id);
    if (rec) await auditEndingAccess(deps, c, { event: 'site-unpublished', target: `${user.login}/${siteSlug(user, rec)}`, reason: 'trash' });
    // (featured) the project's pin goes in the same write — also when no site is left — and gets its line
    const out: FeaturedOut = {};
    try {
      await store.unpublish(user.id, r.id, 'trash', undefined, out);
    } catch (e) {
      deps.log(`gateway: the site of ${user.login}/${r.slug} could not be taken down after its trash: ${(e as Error).message}`);
    }
    deps.featured?.invalidate();
    await auditFeaturedUnpins(deps, c, out.unpinned, (pid) => featuredTargetOf(user.login, null, [{ projectId: r.id, slug: r.slug }], pid));
  }

  async function createProject(c: RouteContext) {
    const { user } = requireUser(c);
    const b = objectBody(c) as Partial<Record<keyof CloudProjectCreateRequest, unknown>> & Record<string, unknown>;
    if (typeof b.slug !== 'string') throw new HttpError(400, 'a project name is required');
    const problem = slugProblem(b.slug);
    if (problem) throw new HttpError(400, `invalid project name: ${problem}`);
    const slug = b.slug;
    const name = optionalText(b, 'name', 200);
    const description = optionalText(b, 'description', 2000);
    // spec §13.8: a configured template (the Empty project is "no template")
    let template: ProjectTemplateConfig | undefined;
    if (b.template !== undefined && b.template !== null) {
      if (typeof b.template !== 'string') throw new HttpError(400, 'template must be a template id');
      if (b.fromRepoId !== undefined && b.fromRepoId !== null) throw new HttpError(400, 'choose a template or a repository to import, not both');
      template = (config.projectTemplates ?? []).find((t) => t.id === b.template);
      if (!template) throw new HttpError(400, 'that template is not offered here', 'Reload the page and choose another one.', 'unknown-template');
    }
    // (M7, zip; spec §13.15) a .zip the browser sends afterwards: its shape (400), its size (413), alone (400)
    let upload: CloudZipUpload | undefined;
    if (b.upload !== undefined && b.upload !== null) {
      upload = uploadOf(b.upload);
      const max = zipUploadMaxBytes(config.limits);
      if (upload.bytes > max) {
        const t = zipRefusalText({ code: 'zip-too-large', rule: 'upload-bytes', count: upload.bytes, limit: max }, { file: upload.file, slug });
        throw new HttpError(413, t.message, t.hint, 'zip-too-large');
      }
      if ((b.template !== undefined && b.template !== null) || (b.fromRepoId !== undefined && b.fromRepoId !== null)) throw new HttpError(400, 'choose one of a template, a repository to import or a .zip');
    }
    let fromRepoId: number | undefined;
    if (b.fromRepoId !== undefined && b.fromRepoId !== null) {
      if (typeof b.fromRepoId !== 'number' || !Number.isSafeInteger(b.fromRepoId) || b.fromRepoId <= 0) throw new HttpError(400, 'fromRepoId must be a repository id');
      needGithub();
      fromRepoId = b.fromRepoId;
    }
    const gate = usageGate(deps.workspaces.usage(user.id), deps.workspaces.hostLowOnDisk(), say);
    if (gate) throw gate;
    const limits = ext().limitsFor(user);
    if (Object.keys(user.projects).length >= limits.maxProjects) {
      throw new HttpError(409, `you have reached your limit of ${limits.maxProjects} projects`, 'Move a project to the trash in the dashboard, then empty the trash.', 'max-projects');
    }
    if (recordBySlug(user, slug)) throw new HttpError(409, `a project named ${slug} already exists`, undefined, 'exists');
    refuseMaking(user, slug);
    if ((template || upload) && slowCreates.has(user.id)) throw new HttpError(409, 'another new project from a template or a .zip is still being made — wait for it to finish', undefined, 'busy');
    if (upload) {
      const rate = deps.rate.take('upload', String(user.id));
      if (!rate.ok) {
        const minutes = Math.max(1, Math.ceil(rate.retryAfterSec / 60));
        throw new HttpError(429, `you uploaded several .zip files in a row — try again in ${minutes} minute${minutes === 1 ? '' : 's'}`, undefined, 'cloud-rate-limited', { 'retry-after': String(rate.retryAfterSec) });
      }
    }

    let repo: GithubReposResponse['repos'][number] | undefined;
    // import: the job finds the default branch (branch '' → JobOutcome.branch); the listing's is only a fallback
    let listedBranch: string | null = null;
    let token = '';
    let release: (() => void) | null = null;
    if (template || upload) {
      slowCreates.set(user.id, { slug, kind: upload ? 'upload' : 'template' });
      release = () => slowCreates.delete(user.id);
    }
    if (fromRepoId !== undefined) {
      token = userTokenOr409(deps, c, dashboardPath(user));
      const repos = await pushableRepos(deps, c, token, dashboardPath(user));
      repo = repos.find((r) => r.id === fromRepoId);
      if (!repo || !splitFullName(`${repo.owner}/${repo.repo}`)) {
        throw new HttpError(404, 'that repository is not available', say('Install the halugraph app on it and make sure you can push to it.'), 'repo-missing');
      }
      const def = (repo as { defaultBranch?: unknown }).defaultBranch;
      if (typeof def === 'string' && isValidBranchName(def)) listedBranch = def;
      const slot = servicesState(deps).jobs.acquire(user.id);
      if (!slot.ok) {
        throw new HttpError(409, slot.reason === 'user' ? 'another push, pull or import of yours is running' : say('halugraph is busy with other transfers — try again in a minute'), undefined, 'busy');
      }
      release = slot.release;
    }

    // spec §13.10: the start is written before the operation begins (a failed write refuses it), the result when it ends
    const kind: 'create' | 'import' = repo !== undefined ? 'import' : 'create';
    const auditEvent = kind === 'import' ? 'import' : 'project-created';
    const fullName = repo !== undefined ? `${repo.owner}/${repo.repo}` : null;
    // spec §13.10: a create from a template says which one in every reason; (M7, zip) from a .zip: " (upload)"
    const why = template ? ` (template ${template.id})` : upload ? ' (upload)' : '';
    try {
      await auditOrRefuse(deps, c, { event: auditEvent, target: fullName ?? slug, reason: `started${why}` });
    } catch (e) {
      release?.();
      throw e;
    }
    const op = deps.operations.create<CloudOperation>({ kind, progress: 'Starting your workspace…', ...(template ? { template: template.id } : {}), ...(upload ? { source: 'upload' as const } : {}) }, user.id);
    // a stop of the workspace (or a revocation, spec §13.3) cancels it
    let cancelled = false;
    const scope = operationScopeOf(deps.workspaces, user.id, () => {
      cancelled = true;
      deps.operations.update(op.id, { state: 'failed', error: { code: 'cancelled', message: `the ${kind === 'import' ? 'import' : 'new project'} was cancelled: your workspace was stopped` } });
    });
    sendJson(c.res, 202, { operation: op });

    void (async () => {
      let resultTarget = fullName ?? slug;
      /** `full`: the reason as it is (a refusal of a .zip names its rule: `<code> (upload, <rule>)`). */
      const ended = (result: 'ok' | 'refused' | 'failed', reason: string, full = false) =>
        auditLater(deps, user, c, { event: auditEvent, target: resultTarget, result, reason: cancelled && result !== 'ok' ? `cancelled${why}` : full ? reason : `${reason}${why}` });
      const fail = (code: string, message: string, hint?: string, result: 'refused' | 'failed' = 'failed') => {
        deps.operations.update(op.id, { state: 'failed', error: hint !== undefined ? { code, message, hint } : { code, message } });
        ended(result, code);
      };
      try {
        const sup = await ext().ready(user, OPERATION_READY_MS);
        if (scope.signal.aborted) throw new Error('cancelled');
        let project: CloudProject;
        let warnings: string[] = [];
        if (upload) {
          const made = await createFromUpload(sup, upload);
          project = made.project;
          warnings = made.warnings;
          ended('ok', 'done');
        } else if (template) {
          // spec §13.8: the clone (minutes) runs outside the user's project lock; only the reconciliation takes it
          deps.operations.update(op.id, { progress: `Downloading the template “${template.title}”…` });
          const usage = deps.workspaces.usage(user.id);
          if (usage?.level === 'full') throw fullError(usage);
          await sup.createFromTemplate({
            slug,
            ...(name !== undefined ? { name } : {}),
            ...(description !== undefined ? { description } : {}),
            template: { id: template.id, url: template.repo, ...(template.branch !== undefined ? { branch: template.branch } : {}), ...(template.repo.startsWith('http:') ? { insecureHttp: true } : {}) },
          });
          const view = await ext().withProjects(user.id, (sync) => sync());
          const rec = view ? recordBySlug(view.profile, slug) : null;
          if (!view || !rec) throw new Error('the new project did not appear in the workspace');
          project = cloudProjectOf(deps, view.profile, rec, view.listed?.find((p) => p.slug === slug));
          ended('ok', 'done');
        } else if (repo === undefined || fullName === null) {
          deps.operations.update(op.id, { progress: 'Creating the project…' });
          const view = await ext().withProjects(user.id, async (sync) => {
            await sup.create({ slug, ...(name !== undefined ? { name } : {}), ...(description !== undefined ? { description } : {}) });
            return sync();
          });
          const rec = view ? recordBySlug(view.profile, slug) : null;
          if (!view || !rec) throw new Error('the new project did not appear in the workspace');
          project = cloudProjectOf(deps, view.profile, rec, view.listed?.find((p) => p.slug === slug));
          ended('ok', 'done');
        } else {
          deps.operations.update(op.id, { progress: `Fetching ${fullName}…` });
          const usage = deps.workspaces.usage(user.id);
          if (usage?.level === 'full') throw fullError(usage);
          const { outcome, bundle } = await deps.wsd.job(
            { user: user.id, seq: user.seq, kind: 'import', installationId: repo.installationId, repoId: repo.id, fullName, branch: '', userToken: token },
            null,
            scope.signal,
          );
          if (!outcome.ok || !bundle) {
            bundle?.destroy();
            const code = outcome.code ?? 'failed';
            if (code === 'repo-missing') return fail(code, 'the repository is no longer available — reconnect it', say('Install the halugraph app on it again.'));
            if (code === 'auth-required' || code === 'auth-failed') return fail('auth-required', say('halugraph needs your GitHub authorization again'));
            return fail(code, 'the repository could not be fetched');
          }
          // the branch the job fetched (untrusted like everything a job reports); the listing's default only as a fallback
          const branch = outcome.branch === undefined ? listedBranch : isValidBranchName(outcome.branch) ? outcome.branch : null;
          if (branch === null) {
            bundle.destroy();
            return fail('failed', say('the repository’s default branch has a name halugraph cannot use'));
          }
          resultTarget = `${fullName}#${branch}`;
          if (scope.signal.aborted) {
            bundle.destroy();
            throw new Error('cancelled');
          }
          deps.operations.update(op.id, { progress: 'Creating the project…' });
          const view = await ext().withProjects(user.id, async (sync) => {
            await sup.importBundle({ slug, branch }, bundle);
            const synced = await sync();
            if (!synced) return null;
            const rec = recordBySlug(synced.profile, slug);
            if (!rec) return synced;
            const profile = await deps.users.update(user.id, (p) => {
              const r = p.projects[rec.id];
              if (r) r.target = { installationId: repo.installationId, repoId: repo.id, fullName };
              return p;
            });
            return { profile, listed: synced.listed };
          });
          const rec = view ? recordBySlug(view.profile, slug) : null;
          if (!view || !rec) throw new Error('the imported project did not appear in the workspace');
          project = cloudProjectOf(deps, view.profile, rec, view.listed?.find((p) => p.slug === slug));
          ended('ok', `→ ${slug}`);
        }
        deps.operations.update(op.id, { state: 'done', progress: 'Done', project, ...(warnings.length > 0 ? { warnings } : {}) });
      } catch (e) {
        if (upload) {
          const f = zipFailure(e, upload.file, slug, say);
          if (f.journal && !cancelled) {
            const journal = (e as { journal?: unknown } | null)?.journal;
            deps.log(`gateway: ${user.login}/${slug} from an uploaded .zip failed (${f.reason}): ${journalText(typeof journal === 'string' ? journal : failureOf(e).message)}`);
          }
          deps.operations.update(op.id, { state: 'failed', error: f.hint !== undefined ? { code: f.code, message: f.message, hint: f.hint } : { code: f.code, message: f.message } });
          return ended(f.result, f.reason, true);
        }
        if (template) {
          const f = templateFailure(e, template.title, slug, say);
          if (f.journal && !cancelled) deps.log(`gateway: ${user.login}/${slug} from the template ${template.id} failed: ${journalText(failureOf(e).message)}`);
          return fail(f.code, f.message, f.hint, f.result);
        }
        if (e instanceof WorkspaceUnavailable) return fail(e.reason, e.message);
        if (e instanceof HttpError) return fail(e.code ?? 'failed', e.message, e.hint);
        const f = failureOf(e);
        if (f.code === 'not-a-project') return fail('not-a-project', say('that repository is not a halugraph project (it has no .hlg file at its root)'), undefined, 'refused');
        if (f.status === 409) return fail('exists', `a project named ${slug} already exists`);
        if (f.status === 507 || f.code === 'full') return fail('full', 'your workspace is full');
        if (!cancelled) deps.log(`gateway: creating ${user.login}/${slug} failed: ${f.message}`);
        fail('failed', 'the project could not be created');
      } finally {
        scope.done();
        servicesState(deps).uploads.delete(op.id);
        release?.();
      }
    })();

    /**
     * *(M7, zip; spec §13.15 API steps 2–4)* The workspace runs (`ready` above): probe it (`outdated` before any byte),
     * set `uploadUrl` and wait — at most `putWaitMs` (20 min, the gateway's clock) — for the `PUT` (zipRoutes.ts), which
     * hands the counted body to the waiter; the workspace saves it; then it unpacks the `.zip` and the projects are
     * reconciled as for a template. Its warnings become the gateway's sentences.
     */
    async function createFromUpload(sup: SupervisorClient, u: CloudZipUpload): Promise<{ project: CloudProject; warnings: string[] }> {
      if (typeof sup.zipProbe !== 'function' || typeof sup.saveUpload !== 'function' || typeof sup.createFromZip !== 'function') throw new UploadFailure('outdated');
      if (!(await sup.zipProbe())) throw new UploadFailure('outdated');
      // the browser's file name in a progress line: escaped like every name the gateway shows (spec §13.15)
      const shownFile = escapeSitePath(u.file);
      if (scope.signal.aborted) throw new UploadFailure('cancelled');
      const uploads = servicesState(deps).uploads;
      const saved = await new Promise<{ upload: string; bytes: number }>((resolve, reject) => {
        let started = false;
        const setAt = deps.clock.now();
        const stop = () => {
          clearInterval(timer);
          scope.signal.removeEventListener('abort', onAbort);
        };
        const onAbort = () => {
          uploads.delete(op.id);
          stop();
          reject(new UploadFailure('cancelled'));
        };
        const waiter: UploadWaiter = {
          userId: user.id,
          bytes: u.bytes,
          file: u.file,
          async deliver(body, signal) {
            started = true;
            stop();
            uploads.delete(op.id);
            deps.operations.update(op.id, { progress: `Uploading ${shownFile}…` });
            try {
              const r = await sup.saveUpload!(body, u.bytes, AbortSignal.any([signal, scope.signal]));
              const ok = typeof r === 'object' && r !== null && typeof r.upload === 'string' && /^upload-[A-Za-z0-9]{6}$/.test(r.upload) && r.bytes === u.bytes;
              if (!ok) throw new UploadFailure('upload-failed');
              deps.operations.update(op.id, { progress: `Unpacking and checking ${shownFile}…` });
              resolve({ upload: r.upload, bytes: r.bytes });
              return r;
            } catch (e) {
              reject(scope.signal.aborted ? new UploadFailure('cancelled') : e instanceof ZipWorkspaceError && (e.code === 'full' || e.status === 507) ? e : new UploadFailure('upload-failed'));
              throw e;
            }
          },
        };
        const timer = setInterval(() => {
          if (!started && deps.clock.now() - setAt >= ZIP_STREAM_LIMITS.putWaitMs) {
            uploads.delete(op.id);
            stop();
            reject(new UploadFailure('upload-missing'));
          }
        }, opts.zipTickMs ?? 1000);
        timer.unref?.();
        scope.signal.addEventListener('abort', onAbort, { once: true });
        uploads.set(op.id, waiter);
        deps.operations.update(op.id, { uploadUrl: `/_/api/operations/${op.id}/upload`, progress: 'Waiting for the upload…' });
      });
      if (scope.signal.aborted) throw new UploadFailure('cancelled');
      const usage = deps.workspaces.usage(user.id);
      if (usage?.level === 'full') throw fullError(usage);
      const answer = await sup.createFromZip({
        slug,
        ...(name !== undefined ? { name } : {}),
        ...(description !== undefined ? { description } : {}),
        upload: saved.upload,
        file: u.file,
      }, scope.signal);
      const raw = (answer as { warnings?: unknown } | null)?.warnings;
      // the workspace sends at most 20 and, when it had more, how many (`warningsTotal`): "and N more warnings."
      const sent = (answer as { warningsTotal?: unknown } | null)?.warningsTotal;
      const total = typeof sent === 'number' && Number.isSafeInteger(sent) && sent > 0 ? sent : 0;
      const warnings = zipWarningsText(asZipWarnings(raw), Math.max(validWarningCount(raw), total)).map((w) => sayZip(say, w));
      const view = await ext().withProjects(user.id, (sync) => sync());
      const rec = view ? recordBySlug(view.profile, slug) : null;
      if (!view || !rec) throw new Error('the new project did not appear in the workspace');
      return { project: cloudProjectOf(deps, view.profile, rec, view.listed?.find((p) => p.slug === slug)), warnings };
    }
  }

  async function rename(c: RouteContext) {
    const { user } = requireUser(c);
    const r = projectOr404(user, c.params.slug);
    const b = objectBody(c);
    if (typeof b.to !== 'string') throw new HttpError(400, 'the new name is required');
    const problem = slugProblem(b.to);
    if (problem) throw new HttpError(400, `invalid project name: ${problem}`);
    const to = b.to;
    if (to === r.slug) throw new HttpError(400, 'that is already its name');
    if (recordBySlug(user, to)) throw new HttpError(409, `a project named ${to} already exists`, undefined, 'exists');
    refuseMaking(user, to);
    refusePublishing(user, r);
    const sup = await readySupervisor(user);
    await auditOrRefuse(deps, c, { event: 'project-renamed', target: `${r.slug} → ${to}` });
    // (assistants, spec §13.19) the supervisor stops the project server for it
    if (deps.workspaces.peekProject(user.id, r.slug)) await ext().beforeStop(user.id, [r.slug]);
    const view = await ext()
      .withProjects(user.id, async (sync) => {
        const unmark = markZipStreamsChanged(deps, r.id); // the workspace cuts its downloads first (spec §13.15)
        await sup.rename(r.slug, to).catch((e: unknown) => {
          unmark(); // refused: the project did not change
          throw e;
        });
        await deps.users.update(user.id, (p) => {
          const rec = p.projects[r.id];
          if (rec) rec.slug = to;
          return p;
        });
        return sync();
      })
      .catch((e: unknown) => {
        throw supervisorError(e, 'rename');
      });
    // (featured) a featured work's address on the apex follows the slug at once
    deps.featured?.invalidate();
    const profile = view?.profile ?? (await deps.users.get(user.id)) ?? user;
    const rec = profile.projects[r.id] ?? recordBySlug(profile, to);
    if (!rec) throw new HttpError(502, 'the workspace sent an invalid answer');
    sendJson(c.res, 200, { project: await cloudProjectNow(deps, profile, rec, view?.listed?.find((p) => p.slug === rec.slug)) });
  }

  async function trash(c: RouteContext) {
    const { user } = requireUser(c);
    const r = projectOr404(user, c.params.slug);
    const b = objectBody(c);
    if (b.confirm !== r.slug) throw new HttpError(400, 'type the project name to confirm', undefined, 'confirm');
    refusePublishing(user, r);
    const sup = await readySupervisor(user);
    await auditOrRefuse(deps, c, { event: 'project-trashed', target: r.slug });
    await ext()
      .withProjects(user.id, async (sync) => {
        const unmark = markZipStreamsChanged(deps, r.id); // the workspace cuts its downloads first (spec §13.15)
        await sup.trash(r.slug).catch((e: unknown) => {
          unmark(); // refused: the project did not change
          throw e;
        });
        await deps.users.update(user.id, (p) => {
          delete p.projects[r.id];
          return p;
        });
        await sync().catch(() => null);
      })
      .catch((e: unknown) => {
        throw supervisorError(e, 'trash');
      });
    await unpublishTrashed(c, user, r);
    sendJson(c.res, 200, { trashed: r.slug });
  }

  async function stopProject(c: RouteContext) {
    const { user } = requireUser(c);
    const r = projectOr404(user, c.params.slug);
    await ext()
      .stopProject(user.id, r.slug)
      .catch((e: unknown) => {
        throw supervisorError(e, 'stop');
      });
    sendJson(c.res, 200, { project: await cloudProjectNow(deps, user, r, { slug: r.slug, running: false }) });
  }

  async function rotatePreview(c: RouteContext) {
    const { user } = requireUser(c);
    const r = projectOr404(user, c.params.slug);
    await auditOrRefuse(deps, c, { event: 'preview-rotated', target: r.slug });
    const previewId = newPreviewId();
    const profile = await ext().withProjects(user.id, () =>
      deps.users.update(user.id, (p) => {
        const rec = p.projects[r.id];
        if (rec) rec.previewId = previewId;
        return p;
      }),
    );
    const rec = profile.projects[r.id];
    if (!rec) throw new HttpError(404, 'no such project');
    // the project server learns the new URL only at its start: restart it when it runs
    await ext()
      .restartProject(profile, rec)
      .catch((e: unknown) => deps.log(`gateway: restarting ${user.login}/${rec.slug} after a preview rotation failed: ${failureOf(e).message}`));
    sendJson(c.res, 200, { project: await cloudProjectNow(deps, profile, rec, deps.workspaces.peekProject(user.id, rec.slug) ? { slug: rec.slug, running: true } : null) });
  }

  async function setTarget(c: RouteContext) {
    const { user } = requireUser(c);
    needGithub();
    const r = projectOr404(user, c.params.slug);
    const b = objectBody(c);
    if (!('repoId' in b)) throw new HttpError(400, 'repoId is required (null unbinds)');
    let target: ProjectRecord['target'] | undefined;
    if (b.repoId === null) {
      await auditOrRefuse(deps, c, { event: 'target-unbound', target: `${r.slug}${r.target ? ` (${r.target.fullName})` : ''}` });
    } else {
      if (typeof b.repoId !== 'number' || !Number.isSafeInteger(b.repoId) || b.repoId <= 0) throw new HttpError(400, 'repoId must be a repository id or null');
      const token = userTokenOr409(deps, c, dashboardPath(user));
      const repos = await pushableRepos(deps, c, token, dashboardPath(user));
      const repo = repos.find((x) => x.id === b.repoId);
      const fullName = repo ? `${repo.owner}/${repo.repo}` : '';
      if (!repo || !splitFullName(fullName) || !Number.isSafeInteger(repo.installationId) || repo.installationId <= 0) {
        throw new HttpError(404, 'that repository is not available', say('Install the halugraph app on it and make sure you can push to it.'), 'repo-missing');
      }
      target = { installationId: repo.installationId, repoId: repo.id, fullName };
      await auditOrRefuse(deps, c, { event: 'target-bound', target: `${r.slug} → ${fullName}` });
    }
    const profile = await ext().withProjects(user.id, () =>
      deps.users.update(user.id, (p) => {
        const rec = p.projects[r.id];
        if (rec) {
          if (target) rec.target = target;
          else delete rec.target;
        }
        return p;
      }),
    );
    const rec = profile.projects[r.id];
    if (!rec) throw new HttpError(404, 'no such project');
    sendJson(c.res, 200, { project: await cloudProjectNow(deps, profile, rec, deps.workspaces.peekProject(user.id, rec.slug) ? { slug: rec.slug, running: true } : null) });
  }

  async function emptyTrash(c: RouteContext) {
    const { user } = requireUser(c);
    const sup = await readySupervisor(user);
    await auditOrRefuse(deps, c, { event: 'trash-emptied', target: user.login });
    await sup.emptyTrash().catch((e: unknown) => {
      throw supervisorError(e, 'empty trash');
    });
    sendJson(c.res, 200, { ok: true });
  }

  async function stopWorkspace(c: RouteContext) {
    const { user } = requireUser(c);
    await deps.workspaces.stop(user.id, 'user');
    sendJson(c.res, 200, { workspace: deps.workspaces.status(user.id) });
  }

  async function restartWorkspace(c: RouteContext) {
    const { user } = requireUser(c);
    // the operation lives in deps.operations, where GET /_/api/operations/<id> finds it
    const op = deps.operations.create<CloudOperation>({ kind: 'restart', progress: 'Stopping your workspace…' }, user.id);
    sendJson(c.res, 202, { operation: op });
    ext()
      .restartNow(user, (line) => deps.operations.update(op.id, { progress: line }))
      .then(
        () => deps.operations.update(op.id, { state: 'done', progress: 'Your workspace is running' }),
        (e: unknown) =>
          deps.operations.update(op.id, {
            state: 'failed',
            error: e instanceof WorkspaceUnavailable ? { code: e.reason, message: e.message } : { code: 'failed', message: 'your workspace could not be restarted' },
          }),
      );
  }

  async function operation(c: RouteContext) {
    const { user } = requireUser(c);
    const op = deps.operations.get(c.params.id, user.id);
    if (!op) throw new HttpError(404, 'no such operation');
    sendJson(c.res, 200, { operation: op });
  }

  async function githubRepos(c: RouteContext) {
    const { user } = requireUser(c);
    needGithub();
    const token = userTokenOr409(deps, c, dashboardPath(user));
    const repos = await pushableRepos(deps, c, token, dashboardPath(user));
    const out: GithubReposResponse['repos'] = [];
    for (const r of repos) {
      if (!r || !Number.isSafeInteger(r.id) || !Number.isSafeInteger(r.installationId) || !splitFullName(`${r.owner}/${r.repo}`)) continue;
      out.push({ id: r.id, installationId: r.installationId, owner: r.owner, repo: r.repo, private: r.private === true, htmlUrl: `${config.github.webUrl.replace(/\/+$/, '')}/${r.owner}/${r.repo}` });
    }
    sendJson(c.res, 200, { repos: out } satisfies GithubReposResponse);
  }

  async function previewHandoff(c: RouteContext) {
    const { user } = requireUser(c);
    if (!c.session) throw new HttpError(401, 'signed out', 'Sign in again.');
    const b = objectBody(c);
    const preview = previewServiceFor(deps);
    const { id, h, r } = b;
    if (typeof id !== 'string' || typeof h !== 'string' || !preview.validParams(id, h)) throw new HttpError(400, 'id and h must be a preview id and a state hash');
    if (typeof r !== 'string' || safePreviewPath(r) !== r) throw new HttpError(400, 'r must be a path on the preview host');
    const out = preview.handoff({ user, session: c.session, id, h, r, ip: c.clientIp, requestId: c.requestId, target: '/_/api/preview-handoff' });
    if (out.kind === 'limited') throw new HttpError(429, 'too many preview sign-ins — wait a minute', undefined, 'cloud-rate-limited', { 'retry-after': String(out.retryAfterSec) });
    if (out.kind === 'not-owner') throw new HttpError(404, 'there is no such preview', 'Reload the page: the preview link may have changed.', 'not-found');
    sendJson(c.res, 200, { url: out.url } satisfies CloudPreviewHandoffResponse);
  }

  const route = (method: GatewayRoute['method'], path: string, handle: (c: RouteContext) => Promise<void>): GatewayRoute => ({
    method,
    path,
    scope: 'gateway',
    auth: 'user',
    body: method === 'GET' || method === 'HEAD' ? 'none' : 'json',
    handle,
  });

  return [
    route('GET', '/api/me', me),
    route('POST', '/api/projects', createProject),
    route('POST', '/api/projects/:slug/rename', rename),
    route('POST', '/api/projects/:slug/trash', trash),
    route('POST', '/api/projects/:slug/stop', stopProject),
    route('POST', '/api/projects/:slug/preview/rotate', rotatePreview),
    route('PUT', '/api/projects/:slug/target', setTarget),
    route('POST', '/api/trash/empty', emptyTrash),
    route('POST', '/api/workspace/stop', stopWorkspace),
    route('POST', '/api/workspace/restart', restartWorkspace),
    route('GET', '/api/operations/:id', operation),
    route('GET', '/api/github/repos', githubRepos),
    route('POST', '/api/preview-handoff', previewHandoff),
  ];
}
