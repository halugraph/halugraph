/**
 * The workspace manager (spec §13.4, §13.5, §13.6): which users' workspaces run, starting them on demand through
 * `wsd` (admission first), the supervisor client of each, the project records (reconciled with the supervisor's
 * list), the project servers (the running-projects limit and its least-recently-used choice), the idle loop, usage
 * polling and the host's disk check, and re-attaching to running workspaces after a gateway restart.
 *
 * Everything a supervisor answers is untrusted (spec §13 invariant 1): slugs are checked with `isValidSlug`, the
 * terminal token with `^[A-Za-z0-9_-]{43}$`, times are clamped, lists are bounded. A workspace's lies can only
 * affect its own user.
 *
 * `close()` never stops workspaces: they are not the gateway's children (spec §13.4 lifecycle). With the process
 * backend the local wsd ends its children with the gateway — that is the local wsd's business.
 *
 * Audit events (spec §13.10): workspace-started (duration), workspace-stopped (reason), workspace-refused (capacity,
 * store: admission, at most one per user per minute; firewall, store, capacity: wsd's refusals), workspace-failed,
 * volume-created / volume-grown (reported by wsd with the start: `{volume: {created?, grownToGb?}}`),
 * volume-check-failed (e2fsck could not repair the image), usage-threshold. Never refused for a failed write (the
 * failure goes to the journal).
 *
 * A stop — the user's, the idle loop's, an admin's, a revocation's — first cancels the user's running long operations
 * (`operationScope`: create, import, push, pull), so nothing of theirs outlives it (spec §13.3 revocation); so does a
 * workspace that went away (stopped from the host CLI, crashed: reason `gone`). A stop wsd could not do leaves the
 * workspace `failed` with reason `stop-failed`; the next stop (the revocation sweep retries) asks wsd again and audits
 * `workspace-stopped` once wsd confirmed it.
 *
 * A project server started by this gateway remembers the login it was started for: after a GitHub rename the next
 * request restarts it, so its hosted info (`HostedInfo.basePath`, `publicUrl`) names the new login.
 *
 * *(Publishing, spec §13.13)* `HostedInfo.publishUrl` (`publishUrlFor`: the slug path on the user's host) is set when
 * the user may publish at the time the project server starts — `mayPublish` with the ACL decision, `publishing.access`
 * and the block (`publishBlocked`, the site store's) — and the login can be a host name. A running project server
 * keeps the value it started with.
 *
 * Timers: the idle / reconcile loop (`pollIntervalMs`, 60 s) also polls usage; `usageIntervalMs` gives usage (and the
 * host's memory and disk) its own interval (development and e2e: a fast idle test).
 *
 * *(agent compiles, spec §13.5)* The agent's compile requests reach the project server inside the workspace, never
 * through the gateway, so the gateway hands each running workspace its view of the disk (`SupervisorClient.disk`,
 * `PUT /control/disk {level, usedBytes, quotaBytes, hostLow, measuredAt}`; the volume part all null before the first
 * measurement): after every usage poll, right after a start (after its first poll), and whenever `hostLowOnDisk()`
 * flips. One push at a time per workspace; a push asked for while one waits is merged into it (it sends the state of
 * the moment it begins). A supervisor without the route (404, `outdated`: an older image) is skipped — logged once —
 * until the workspace restarts; any other failure is logged and the next poll pushes again.
 *
 * *(halugraph AI, spec §13.17)* Each project start carries `SupervisorStartOptions.ai` whenever cloud.yaml has `ai:`
 * (`aiStartOptionsFor`: the model, thinking, the limits and today's price on the manager's clock) — the capability, the
 * same for every user: who may use it is `/me`'s and the broker's business. `runningEndpoints()` lists the
 * running workspaces with their number (`seq`: the profile's at a start, wsd's at a re-attach) and per-start key for
 * the broker's sync (aiClient.ts, which sends only `aiKeyOf(key)`); it is never part of an API answer.
 *
 * *(assistants, spec §13.19)* `ensureProject` with `evict: false` makes no room for itself, and `before` has the last word right
 * before each start. Whoever joins a start made with these options and sees it fail begins one of their own. `onBeforeStop`: the
 * assistants write down how a project was doing while it still answers.
 */
import { randomBytes } from 'node:crypto';
import { isValidSlug, publishLoginProblem, siteOriginOf } from '../../shared/cloudNames';
import type { CloudLimits, CloudOperation, CloudWorkspace, WorkspaceStatus } from '../../shared/cloudApi';
import type { CloudUsage, HostedInfo } from '../../shared/types';
import {
  WorkspaceUnavailable,
  type AclSource,
  type AuditLog,
  type Clock,
  type CloudConfig,
  type EnsureProjectOptions,
  type OperationStore,
  type ProjectRecord,
  type ProjectTarget,
  type AiStartOptions,
  type SupervisorClient,
  type SupervisorDiskState,
  type SupervisorStartOptions,
  type UserProfile,
  type UserStore,
  type WorkspaceEndpoint,
  type WorkspaceManager,
  type WsdApi,
  type WsdStatusRow,
} from '../contracts';
import { siteAi, siteOffer } from '../brandAgents';
import { mayPublish } from '../publishAccess';
import { aiStartOptionsFor } from './aiClient';
import { createSupervisorClient } from '../workspace/client';
import { BUSY_RETRY_SEC, decideAdmission } from './admission';
import { chooseProjectToStop, idleDecision, projectActivityFromSupervisor, untrustedTime, workspaceActivityAt, type ProjectActivity } from './idle';
import { createOperationStore } from './operations';
import { createHostProbe, toCloudUsage, type HostProbe } from './usage';
import { siteBrand } from '../siteBrand';

const GIB = 1024 ** 3;
const MIB = 1024 * 1024;

/** The project server's terminal token as the gateway accepts it (spec §13.6). */
export const TERMINAL_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
/** Most projects of one supervisor list the gateway looks at. */
const MAX_LISTED_PROJECTS = 1000;
/** A cached project server is re-checked with the supervisor after this long. */
const PROJECT_VERIFY_MS = 5_000;
/** A failed volume check is not retried for this long (e2fsck is expensive). */
const VOLUME_CHECK_RETRY_MS = 5 * 60_000;
/** *(assistants)* How long a stop waits for the `onBeforeStop` listeners. */
export const BEFORE_STOP_MS = 2_000;
/** A refused start is audited at most once per user per minute. */
const REFUSAL_AUDIT_MS = 60_000;

// ---------------------------------------------------------------------------
// pure helpers
// ---------------------------------------------------------------------------

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

/** 16 characters of lower-case RFC 4648 base32 from 10 random bytes (80 bits; spec §13.7). */
export function newPreviewId(bytes: Uint8Array = randomBytes(10)): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const b of bytes) {
    value = ((value << 8) | b) & 0xffff;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

/** A stable project id: 12 lower-case hex characters. */
export function newProjectId(bytes: Uint8Array = randomBytes(6)): string {
  return Buffer.from(bytes).toString('hex');
}

/** cloud.yaml `limits` as `CloudLimits` (used when no ACL decision is available). */
export function limitsFromConfig(config: CloudConfig): CloudLimits {
  return {
    quotaBytes: config.limits.quotaGb * GIB,
    cpus: config.limits.cpus,
    memoryBytes: config.limits.memoryGb * GIB,
    pids: config.limits.pids,
    maxProjects: config.limits.maxProjects,
    maxRunningProjects: config.limits.maxRunningProjects,
    maxAttachmentBytes: config.limits.maxAttachmentMb * MIB,
    // the bandwidth caps (spec §13.4 Resources), only when cloud.yaml sets them: absent = no cap
    ...(config.limits.netDownMbit !== undefined ? { netDownMbit: config.limits.netDownMbit } : {}),
    ...(config.limits.netUpMbit !== undefined ? { netUpMbit: config.limits.netUpMbit } : {}),
  };
}

function trimSlash(u: string): string {
  return u.replace(/\/+$/, '');
}

/** The project's public preview base, `<scheme>://<previewId>.<previewDomain>[:previewPort]/preview/` (spec §13.7). */
export function previewBaseUrlFor(config: CloudConfig, previewId: string): string {
  const scheme = new URL(config.publicUrl).protocol;
  const port = config.previewPort ? `:${config.previewPort}` : '';
  return `${scheme}//${previewId}.${config.previewDomain}${port}/preview/`;
}

/** The project UI's public URL, "https://halugraph.com/<login>/<slug>/". */
export function projectUrlFor(config: CloudConfig, login: string, slug: string): string {
  return `${trimSlash(config.publicUrl)}/${login}/${slug}/`;
}

/** `/_/auth/login?return=<path>` for a path on the public host. */
export function signInPath(returnPath: string): string {
  return `/_/auth/login?return=${encodeURIComponent(returnPath)}`;
}

/**
 * The project's would-be public address on the publish domain, `<scheme>//<login>.<publish_domain>[:port]/<slug>/`
 * (spec §13.13 `HostedInfo.publishUrl`; always the slug path, also for the default site), or null when publishing is off
 * or the login cannot be a host name there (`publishLoginProblem`).
 */
export function publishUrlFor(config: CloudConfig, login: string, slug: string): string | null {
  const publish = config.publish;
  if (!publish || publishLoginProblem(login, publish.domain) !== null) return null;
  return `${siteOriginOf(config.publicUrl, publish.domain, config.previewPort, login)}/${slug}/`;
}

/**
 * The project server's hosted info. With `auth: password` (spec §13.8) `push: 'workspace'`: Push runs inside the
 * workspace as in local mode (the gateway passes `api/git/*` through); absent (the GitHub App, the gateway's jobs) else.
 * `canPublish` (the caller's `mayPublish` at the time the project server starts): `publishUrl` (spec §13.13) is set when
 * it is true and the login can publish.
 */
export function hostedInfoFor(config: CloudConfig, user: Pick<UserProfile, 'id' | 'login'>, project: Pick<ProjectRecord, 'id' | 'slug'>, version: string, canPublish = false): HostedInfo {
  const base = trimSlash(config.publicUrl);
  const basePath = `/${user.login}/${project.slug}`;
  const publishUrl = canPublish ? publishUrlFor(config, user.login, project.slug) : null;
  return {
    ...(config.auth === 'password' ? { push: 'workspace' as const } : {}),
    publicUrl: `${base}${basePath}/`,
    basePath,
    storageScope: `${user.id}.${project.id}`,
    login: user.login,
    project: project.slug,
    dashboardUrl: `${base}/${user.login}/`,
    signInUrl: `${base}${signInPath(`${basePath}/`)}`,
    version,
    ...(publishUrl !== null ? { publishUrl } : {}),
  };
}

/**
 * The project server's start options. *(halugraph AI)* `ai`: the caller's `aiStartOptionsFor(siteAi(config), now)` — set
 * whenever cloud.yaml has `ai:` and the brand does not leave it out, the same for every user; absent → no `ai`.
 */
export function startOptionsFor(
  config: CloudConfig,
  user: Pick<UserProfile, 'id' | 'login'>,
  project: Pick<ProjectRecord, 'id' | 'slug' | 'previewId'>,
  version: string,
  limits: CloudLimits,
  canPublish = false,
  ai?: AiStartOptions,
): SupervisorStartOptions & { maxRunningProjects: number } {
  const offer = siteOffer(config);
  return {
    hosted: hostedInfoFor(config, user, project, version, canPublish),
    previewBaseUrl: previewBaseUrlFor(config, project.previewId),
    publicOrigin: new URL(config.publicUrl).origin,
    maxAttachmentMb: Math.min(95, Math.max(1, Math.floor(limits.maxAttachmentBytes / MIB))),
    codexSandbox: config.docker.codexSandbox,
    // the supervisor enforces the same per-user limit (requested contract field, see README)
    maxRunningProjects: Math.min(64, Math.max(1, limits.maxRunningProjects)),
    // auth: password: Push in the workspace with the user's own credentials (spec §13.8); absent = the gateway's jobs
    ...(config.auth === 'password' ? { push: 'workspace' as const } : {}),
    // (halugraph AI, spec §13.17) the capability: the supervisor writes the OpenCode files at this start
    ...(ai ? { ai: structuredClone(ai) } : {}),
    // (brands, spec §13.18) only with a list: what the project server's launcher offers and starts
    ...(offer ? { agents: [...offer] } : {}),
  };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** A project of a supervisor answer, checked (untrusted), or null. */
export interface ListedProject {
  slug: string;
  name?: string;
  running: boolean;
  terminalToken?: string;
}

// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

export function parseListedProject(v: unknown): ListedProject | null {
  if (!isRecord(v) || typeof v.slug !== 'string' || !isValidSlug(v.slug)) return null;
  const out: ListedProject = { slug: v.slug, running: v.running === true };
  if (typeof v.name === 'string') {
    const name = v.name.replace(CONTROL_RE, ' ').trim().slice(0, 200);
    if (name !== '') out.name = name;
  }
  if (out.running && typeof v.terminalToken === 'string' && TERMINAL_TOKEN_RE.test(v.terminalToken)) out.terminalToken = v.terminalToken;
  return out;
}

/** A supervisor's project list (untrusted) → checked, unique, at most 1000; null when it is not a list. */
export function parseProjectList(v: unknown): ListedProject[] | null {
  if (!Array.isArray(v)) return null;
  const seen = new Set<string>();
  const out: ListedProject[] = [];
  for (const item of v.slice(0, MAX_LISTED_PROJECTS)) {
    const p = parseListedProject(item);
    if (!p || seen.has(p.slug)) continue;
    seen.add(p.slug);
    out.push(p);
  }
  return out;
}

/**
 * Records ↔ the supervisor's list: records whose folder is gone are dropped (with their push target — a new
 * project with the same name must not inherit it), new folders get a record (12-hex id, new preview id).
 * Returns the same object when nothing changed.
 */
export function reconcileRecords(p: UserProfile, slugs: readonly string[], now: number, ids = { project: newProjectId, preview: newPreviewId }): UserProfile {
  const wanted = new Set(slugs);
  const kept: Record<string, ProjectRecord> = {};
  const have = new Set<string>();
  let changed = false;
  for (const [id, r] of Object.entries(p.projects)) {
    if (wanted.has(r.slug) && !have.has(r.slug)) {
      kept[id] = r;
      have.add(r.slug);
    } else changed = true;
  }
  for (const slug of slugs) {
    if (have.has(slug)) continue;
    let id = ids.project();
    while (kept[id]) id = ids.project();
    kept[id] = { id, slug, previewId: ids.preview(), createdAt: new Date(now).toISOString() };
    have.add(slug);
    changed = true;
  }
  return changed ? { ...p, projects: kept } : p;
}

export function recordBySlug(p: UserProfile, slug: string): ProjectRecord | null {
  for (const r of Object.values(p.projects)) if (r.slug === slug) return r;
  return null;
}

/** HTTP status and machine code of an error from a client (supervisor / wsd), when it carries them. */
export function failureOf(e: unknown): { status?: number; code?: string; message: string; running?: string[] } {
  const o = (isRecord(e) ? e : {}) as { status?: unknown; statusCode?: unknown; code?: unknown; running?: unknown };
  const status = typeof o.status === 'number' ? o.status : typeof o.statusCode === 'number' ? o.statusCode : undefined;
  const code = typeof o.code === 'string' ? o.code : undefined;
  const message = e instanceof Error ? e.message : String(e);
  const running = Array.isArray(o.running) && o.running.length <= 64 && o.running.every((x) => typeof x === 'string' && isValidSlug(x)) ? (o.running as string[]) : undefined;
  return { status, code, message, ...(running ? { running } : {}) };
}

// ---------------------------------------------------------------------------
// the manager
// ---------------------------------------------------------------------------

export interface WorkspaceManagerOptions {
  config: CloudConfig;
  clock: Clock;
  wsd: WsdApi;
  users: UserStore;
  audit: AuditLog;
  log: (line: string) => void;
  /** Effective limits and access per user (the last valid ACL); default: cloud.yaml `limits` for everyone. */
  acl?: Pick<AclSource, 'decide'>;
  /** Where start / restart operations live (the gateway's `deps.operations`); default: a private store. */
  operations?: OperationStore;
  supervisorClient?: (endpoint: WorkspaceEndpoint) => SupervisorClient;
  hostProbe?: HostProbe;
  /** The idle / usage / reconcile loop (default 60 s; 0 = no timer, tests call `tick()`). */
  pollIntervalMs?: number;
  /** A separate usage (and host probe) poll, in addition to the loop's (default none: the loop's alone). */
  usageIntervalMs?: number;
  /** How long `ensureProject` waits for a project server to start before answering "starting" (default 20 s). */
  projectStartWaitMs?: number;
  /** How long a start waits for the supervisor to answer (default 60 s) and how often it asks (250 ms). */
  readyTimeoutMs?: number;
  readyPollMs?: number;
  /**
   * Whether an admin block of publishing stands for the user (spec §13.13; the site store's `ofUser(id).block`): a
   * blocked user's project servers start without `HostedInfo.publishUrl`. Default: no block.
   */
  publishBlocked?: (userId: number) => boolean;
}

/** What the services' routes use beyond the `WorkspaceManager` contract. */
export interface WorkspaceManagerExt extends WorkspaceManager {
  /** Start when needed and wait (bounded) until the workspace runs → its supervisor. Throws WorkspaceUnavailable. */
  ready(user: UserProfile, timeoutMs?: number): Promise<SupervisorClient>;
  /** Stop, then start again (spec §13.6 "Restart workspace") as an operation of the manager's store. */
  restart(user: UserProfile): CloudOperation;
  /** The same as a promise (the caller keeps the operation); WorkspaceUnavailable busy within 10 s of a start. */
  restartNow(user: UserProfile, onProgress?: (line: string) => void): Promise<void>;
  /** Stop the project server, if it runs, and start it again with fresh options (preview rotation). */
  restartProject(user: UserProfile, project: ProjectRecord): Promise<void>;
  /** Stop one project server. */
  stopProject(userId: number, slug: string): Promise<void>;
  /** *(assistants)* Tell the `onBeforeStop` listeners; never throws. For a stop the supervisor does by itself (a rename). */
  beforeStop(userId: number, slugs: string[]): Promise<void>;
  /**
   * Re-read the supervisor's project list and reconcile the records → the updated profile and the checked list
   * (the profile unchanged and `listed` null when the workspace is not running or does not answer).
   */
  refreshProjects(user: UserProfile): Promise<ProjectsView>;
  /**
   * Runs `fn` under the user's project lock (create / import / rename / trash vs reconciliation, so a project list
   * read before a rename is never applied after it). `sync` lists and reconciles inside the lock.
   */
  withProjects<T>(userId: number, fn: (sync: () => Promise<ProjectsView | null>) => Promise<T>): Promise<T>;
  /** The effective limits of a user (ACL). */
  limitsFor(user: UserProfile): CloudLimits;
  /** Host numbers for the admin page. */
  hostStats(): Promise<{ memAvailableBytes: number | null; diskFreeBytes: number | null; loadAvg: number[] }>;
  runningCount(): number;
  /** Status changes (the proxy closes WebSockets with 4503 when a workspace stops). */
  onStatus(cb: (userId: number, ws: CloudWorkspace) => void): () => void;
  /**
   * Register a long operation of the user (create, import, push, pull): `stop` — and a revocation, which goes through
   * it (spec §13.3) — calls `cancel(reason)` (the caller fails its operation) and aborts `signal`. `done()` when it ends.
   */
  operationScope(userId: number, cancel: (reason: string) => void): OperationScope;
  /** One round of the 60 s loop (tests). */
  tick(): Promise<void>;
}

export interface OperationScope {
  /** Aborted when the user's workspace is stopped (or the user revoked) while the operation runs. */
  signal: AbortSignal;
  done(): void;
}

/** `m.operationScope` when the manager has it (the default one does), else a scope nothing cancels. */
export function operationScopeOf(m: WorkspaceManager, userId: number, cancel: (reason: string) => void): OperationScope {
  const x = m as Partial<WorkspaceManagerExt>;
  if (typeof x.operationScope === 'function') return x.operationScope(userId, cancel);
  return { signal: new AbortController().signal, done: () => {} };
}

export interface ProjectsView {
  profile: UserProfile;
  listed: ListedProject[] | null;
}

/** The services' view of `deps.workspaces` (the default manager implements all of it). */
export function workspacesExt(m: WorkspaceManager): WorkspaceManagerExt {
  const x = m as Partial<WorkspaceManagerExt>;
  if (typeof x.ready !== 'function' || typeof x.withProjects !== 'function' || typeof x.limitsFor !== 'function') {
    throw new Error('the gateway was built with a workspace manager that lacks the services extension (createWorkspaceManager)');
  }
  return m as WorkspaceManagerExt;
}

interface ProjectRun {
  slug: string;
  terminalToken: string;
  lastUsedAt: number;
  verifiedAt: number;
  /** The login this gateway started it for (its hosted info names it); unknown for one found running. */
  login?: string;
}

interface WsState {
  userId: number;
  status: WorkspaceStatus;
  since: number;
  reason?: string;
  endpoint: WorkspaceEndpoint | null;
  /** *(halugraph AI)* The workspace's number while it runs (the broker's socket path, `runningEndpoints`). */
  seq: number | null;
  client: SupervisorClient | null;
  memoryBytes: number;
  startedAt: number;
  lastStartAt: number | null;
  lastUserActivityAt: number | null;
  lastWorkspaceActivityAt: number | null;
  running: Map<string, ProjectRun>;
  /** `own`: started with an assistant's options, so its failure is nobody else's. */
  projectStarts: Map<string, { run: Promise<ProjectRun>; own: boolean }>;
  activity: Map<string, ProjectActivity>;
  startPromise: Promise<void> | null;
  startOpId: string | null;
  abort: AbortController | null;
  stopPromise: Promise<void> | null;
  usage: CloudUsage | null;
  /** *(agent compiles)* The login this workspace runs for (the disk push's log line). */
  login: string | null;
  /** *(agent compiles)* The last disk push (the chain: one at a time), the one not begun yet, and the 404 `outdated` mark. */
  diskTail: Promise<void> | null;
  diskQueued: Promise<void> | null;
  diskOutdated: boolean;
  lastRefusalAuditAt: number;
  failCode?: string;
  failMessage?: string;
  webSockets: number;
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('aborted'));
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new Error('aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function validEndpoint(e: unknown): e is WorkspaceEndpoint {
  if (!isRecord(e)) return false;
  return (
    typeof e.host === 'string' &&
    e.host !== '' &&
    typeof e.port === 'number' &&
    Number.isInteger(e.port) &&
    e.port > 0 &&
    e.port < 65536 &&
    typeof e.key === 'string' &&
    e.key !== '' &&
    typeof e.version === 'string' &&
    typeof e.startedAt === 'string'
  );
}

/**
 * The volume events of an `ensure_workspace` answer (`{volume: {created?, grownToGb?}}`, spec §13.5, §13.10): what to
 * audit, checked (wsd is privileged, but the answer is still parsed defensively).
 */
export function volumeEventsOf(answer: unknown, quotaBytes: number): { event: 'volume-created' | 'volume-grown'; reason: string }[] {
  if (!isRecord(answer) || !isRecord(answer.volume)) return [];
  const v = answer.volume;
  const out: { event: 'volume-created' | 'volume-grown'; reason: string }[] = [];
  if (v.created === true) out.push({ event: 'volume-created', reason: `${Math.round(quotaBytes / GIB)} GiB` });
  if (typeof v.grownToGb === 'number' && Number.isFinite(v.grownToGb) && v.grownToGb > 0 && v.grownToGb <= 1_000_000) out.push({ event: 'volume-grown', reason: `→ ${v.grownToGb} GiB` });
  return out;
}

const REFUSAL_OF_CODE: Record<string, WorkspaceUnavailable['reason']> = {
  'cloud-volume-check-failed': 'volume-check-failed',
  'cloud-store-full': 'store-full',
  'cloud-capacity': 'busy',
  // wsd's `maintenance` on ensure_workspace: a host CLI volume verb holds the user's lock (spec §13.5)
  maintenance: 'busy',
  // wsd's `busy`: anything else that is only for now (no free workspace network, too many connections, a leftover
  // mount that would not go away) — the busy page, never "under maintenance"
  busy: 'busy',
};

/** wsd refusals that are audited as `workspace-refused` with these reasons (spec §13.10), not as failures. */
export const REFUSED_AUDIT_REASON: Readonly<Record<string, string>> = {
  'cloud-firewall-missing': 'firewall',
  'cloud-store-full': 'store',
  'cloud-capacity': 'capacity',
  maintenance: 'maintenance',
  busy: 'capacity: wsd is busy',
};

const MESSAGE_OF_CODE: Record<string, string> = {
  'cloud-volume-check-failed': 'Your workspace needs a check by the administrator',
  'cloud-store-full': 'halugraph.com is full — the administrator has been told',
  'cloud-firewall-missing': 'halugraph cannot start workspaces right now — the administrator has been told',
  'cloud-capacity': 'halugraph is busy',
  maintenance: 'Your workspace is under maintenance — try again in a few minutes',
  busy: 'halugraph is busy — try again in a moment',
};

/** The workspace status reason of a failed start's code. */
const STATUS_REASON_OF_CODE: Record<string, string> = {
  'cloud-volume-check-failed': 'volume-check-failed',
};

/**
 * wsd's answers to ensure_workspace that mean it started nothing (a refusal): no clean-up stop. Anything else — its
 * `failed`, an invalid or lost answer (wsd may have started the container before the answer was lost) — is cleaned
 * up with a stop.
 */
const NOTHING_STARTED = new Set(['bad-request', 'not-found', 'conflict', 'busy', 'maintenance', 'not-configured', 'cloud-store-full', 'cloud-volume-check-failed', 'cloud-firewall-missing', 'cloud-capacity']);

/** How long a page waits before it asks again while the workspace is under maintenance. */
const MAINTENANCE_RETRY_SEC = 60;

export function createWorkspaceManager(o: WorkspaceManagerOptions): WorkspaceManagerExt {
  const { say, names } = siteBrand(o.config);
  const { config, clock, wsd, users, audit } = o;
  const log = o.log;
  const operations = o.operations ?? createOperationStore(clock);
  const makeClient = o.supervisorClient ?? ((e: WorkspaceEndpoint) => createSupervisorClient({ host: e.host, port: e.port, key: e.key, names }));
  const probe = o.hostProbe ?? createHostProbe({ diskPaths: [config.store.images, config.dataDir] });
  const pollMs = o.pollIntervalMs ?? 60_000;
  const projectWaitMs = o.projectStartWaitMs ?? 20_000;
  const readyTimeoutMs = o.readyTimeoutMs ?? 60_000;
  const readyPollMs = o.readyPollMs ?? 250;

  const states = new Map<number, WsState>();
  const listeners = new Set<(userId: number, ws: CloudWorkspace) => void>();
  const stopListeners = new Set<(userId: number, slugs: string[]) => Promise<void>>();
  /** Running long operations per user (create, import, push, pull), cancelled by a stop. */
  const scopes = new Map<number, Set<{ abort: AbortController; cancel: (reason: string) => void }>>();
  const locks = new Map<number, Promise<unknown>>();
  let startsInFlight = 0;
  let probed: { memAvailableBytes: number | null; diskFreeBytes: number | null; at: number } = { memAvailableBytes: null, diskFreeBytes: null, at: -Infinity };
  let closed = false;
  let ticking: Promise<void> | null = null;

  const now = () => clock.now();
  const iso = (t: number) => new Date(t).toISOString();

  function state(userId: number): WsState {
    let s = states.get(userId);
    if (!s) {
      s = {
        userId,
        status: 'stopped',
        since: now(),
        endpoint: null,
        seq: null,
        client: null,
        memoryBytes: 0,
        startedAt: 0,
        lastStartAt: null,
        lastUserActivityAt: null,
        lastWorkspaceActivityAt: null,
        running: new Map(),
        projectStarts: new Map(),
        activity: new Map(),
        startPromise: null,
        startOpId: null,
        abort: null,
        stopPromise: null,
        usage: null,
        login: null,
        diskTail: null,
        diskQueued: null,
        diskOutdated: false,
        lastRefusalAuditAt: -Infinity,
        webSockets: 0,
      };
      states.set(userId, s);
    }
    return s;
  }

  function snapshot(s: WsState): CloudWorkspace {
    const ws: CloudWorkspace = { status: s.status, since: iso(s.since) };
    if (s.endpoint && (s.status === 'running' || s.status === 'stopping')) {
      ws.version = s.endpoint.version;
      if (s.endpoint.version !== config.version) ws.outdated = true;
    }
    if (s.reason !== undefined && s.status !== 'running' && s.status !== 'starting') ws.reason = s.reason;
    return ws;
  }

  function setStatus(s: WsState, status: WorkspaceStatus, reason?: string) {
    s.status = status;
    s.since = now();
    s.reason = reason;
    const snap = snapshot(s);
    for (const cb of listeners) {
      try {
        cb(s.userId, snap);
      } catch (e) {
        log(`workspaces: a status listener failed: ${(e as Error).message}`);
      }
    }
  }

  async function writeAudit(entry: Parameters<AuditLog['write']>[0]) {
    try {
      await audit.write(entry);
    } catch (e) {
      log(`workspaces: the audit log could not be written (${entry.event}): ${(e as Error).message}`);
    }
  }

  function actorOf(user: Pick<UserProfile, 'id' | 'login'>) {
    return { id: user.id, login: user.login };
  }

  function limitsFor(user: UserProfile): CloudLimits {
    if (!o.acl) return limitsFromConfig(config);
    const d = o.acl.decide({ id: user.id, login: user.login, name: user.name, avatarUrl: user.avatarUrl });
    if (!d.allowed) throw new WorkspaceUnavailable('failed', 'your access was removed');
    return d.limits;
  }

  /** The host is low on disk (sparse images only, spec §13.5): 507 for uploads, compiles and new projects of everyone. */
  function hostLow(): boolean {
    return !config.store.preallocate && probed.diskFreeBytes !== null && probed.diskFreeBytes < config.store.hostMinFreeGb * GIB;
  }

  async function refreshProbes(maxAgeMs: number) {
    if (now() - probed.at < maxAgeMs) return;
    const [mem, disk] = await Promise.all([probe.memAvailableBytes().catch(() => null), probe.diskFreeBytes().catch(() => null)]);
    const wasLow = hostLow();
    probed = { memAvailableBytes: mem, diskFreeBytes: disk, at: now() };
    // (agent compiles) every running workspace learns at once that the host rule changed
    if (hostLow() !== wasLow) for (const s of states.values()) if (s.status === 'running') void pushDisk(s);
  }

  /** *(agent compiles)* The disk state of a workspace as the gateway sees it now (`SupervisorDiskState`). */
  function diskStateOf(s: WsState): SupervisorDiskState {
    const u = s.usage;
    if (!u) return { level: null, usedBytes: null, quotaBytes: null, hostLow: hostLow(), measuredAt: null };
    return { level: u.level, usedBytes: u.usedBytes, quotaBytes: u.quotaBytes, hostLow: hostLow(), measuredAt: u.measuredAt };
  }

  /**
   * *(agent compiles, spec §13.5)* Push the disk state to the workspace's supervisor (module header): one at a time; a
   * push asked for while one waits is that one. Never throws.
   */
  function pushDisk(s: WsState): Promise<void> {
    if (s.diskQueued) return s.diskQueued;
    const run = (s.diskTail ?? Promise.resolve()).then(async () => {
      s.diskQueued = null;
      const client = s.client;
      if (closed || s.status !== 'running' || !client || typeof client.disk !== 'function' || s.diskOutdated) return;
      try {
        await client.disk(diskStateOf(s));
      } catch (e) {
        if (s.client !== client) return;
        const who = s.login ?? `user ${s.userId}`;
        if ((e as { code?: unknown } | null)?.code === 'outdated') {
          s.diskOutdated = true;
          log(`workspaces: the workspace of ${who} is older than PUT /control/disk: its agent compiles see the volume through statfs only, the host's low-disk rule not at all, until it restarts`);
        } else {
          log(`workspaces: the disk state of ${who} could not be pushed (PUT /control/disk): ${(e as Error)?.message ?? String(e)}`);
        }
      }
    });
    s.diskQueued = run;
    s.diskTail = run;
    return run;
  }

  /** A usage poll, then the disk push (in the background: a slow supervisor never holds up the loop). */
  async function pollAndPush(s: WsState, userId: number) {
    await pollUsage(s, userId);
    void pushDisk(s);
  }

  async function lock<T>(userId: number, fn: () => Promise<T>): Promise<T> {
    const prev = locks.get(userId) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    locks.set(userId, settled);
    try {
      return await run;
    } finally {
      if (locks.get(userId) === settled) locks.delete(userId);
    }
  }

  /** List and reconcile; the caller holds the user's project lock. Null when the workspace does not run. */
  async function syncLocked(userId: number): Promise<ProjectsView | null> {
    const s = states.get(userId);
    if (!s || s.status !== 'running' || !s.client) return null;
    const client = s.client;
    const list = parseProjectList(await client.projects());
    if (list === null) throw new Error('the workspace sent an invalid project list');
    if (s.client !== client) return null;
    const t = now();
    for (const p of list) {
      const run = s.running.get(p.slug);
      if (p.running && p.terminalToken) {
        if (run) {
          run.terminalToken = p.terminalToken;
          run.verifiedAt = t;
        } else s.running.set(p.slug, { slug: p.slug, terminalToken: p.terminalToken, lastUsedAt: t, verifiedAt: t });
      } else s.running.delete(p.slug);
    }
    const listedSlugs = new Set(list.map((p) => p.slug));
    for (const slug of [...s.running.keys()]) if (!listedSlugs.has(slug)) s.running.delete(slug);
    const current = await users.get(userId);
    if (!current) return null;
    const slugs = list.map((p) => p.slug);
    const profile = reconcileRecords(current, slugs, t) === current ? current : await users.update(userId, (p) => reconcileRecords(p, slugs, t));
    return { profile, listed: list };
  }

  /** Reconcile the records and the running map with the supervisor's list (under the project lock). */
  function syncProjects(s: WsState): Promise<ProjectsView | null> {
    return lock(s.userId, () => syncLocked(s.userId));
  }

  function withProjects<T>(userId: number, fn: (sync: () => Promise<ProjectsView | null>) => Promise<T>): Promise<T> {
    return lock(userId, () => fn(() => syncLocked(userId)));
  }

  function refusalFor(code: string | undefined, message: string): WorkspaceUnavailable {
    const reason = (code && REFUSAL_OF_CODE[code]) || 'failed';
    return new WorkspaceUnavailable(reason, (code && MESSAGE_OF_CODE[code] && say(MESSAGE_OF_CODE[code])) || message, code === 'maintenance' ? MAINTENANCE_RETRY_SEC : reason === 'busy' ? BUSY_RETRY_SEC : undefined);
  }

  type Begin = { ok: true; opId: string } | { ok: false; refusal: WorkspaceUnavailable; code: string };

  /** Admission + the start (synchronous part); the work continues in `s.startPromise`. */
  function beginStart(user: UserProfile, kind: CloudOperation['kind']): Begin {
    const s = state(user.id);
    if (s.status === 'starting' && s.startOpId) return { ok: true, opId: s.startOpId };
    let limits: CloudLimits;
    try {
      limits = limitsFor(user);
    } catch (e) {
      return { ok: false, refusal: e as WorkspaceUnavailable, code: 'cloud-acl-denied' };
    }
    const active = [...states.values()]
      .filter((w) => w.userId !== user.id && (w.status === 'running' || w.status === 'starting' || w.status === 'stopping'))
      .map((w) => ({ userId: w.userId, memoryBytes: w.memoryBytes }));
    const d = decideAdmission(
      {
        now: now(),
        active,
        startsInFlight,
        lastStartAt: s.lastStartAt,
        memoryBytes: limits.memoryBytes,
        memAvailableBytes: probed.memAvailableBytes,
        diskFreeBytes: probed.diskFreeBytes,
      },
      {
        maxRunningWorkspaces: config.capacity.maxRunningWorkspaces,
        maxCommittedMemoryGb: config.capacity.maxCommittedMemoryGb,
        minMemAvailableGb: config.capacity.minMemAvailableGb,
        hostMinFreeGb: config.store.hostMinFreeGb,
      },
    );
    if (!d.ok) {
      if (d.reason !== 'user-rate' && now() - s.lastRefusalAuditAt >= REFUSAL_AUDIT_MS) {
        s.lastRefusalAuditAt = now();
        void writeAudit({ event: 'workspace-refused', actor: actorOf(user), target: user.login, result: 'refused', reason: `${d.code === 'cloud-store-full' ? 'store' : 'capacity'}: ${d.reason}` });
      }
      const refusal =
        d.code === 'cloud-store-full'
          ? new WorkspaceUnavailable('store-full', say(d.message), d.retryAfterSec)
          : new WorkspaceUnavailable('busy', say(d.message), d.retryAfterSec);
      return { ok: false, refusal, code: d.code };
    }

    const op = operations.create<CloudOperation>({ kind, progress: 'Starting your workspace…' }, user.id);
    const t0 = now();
    startsInFlight++;
    s.lastStartAt = t0;
    s.memoryBytes = limits.memoryBytes;
    s.startOpId = op.id;
    s.abort = new AbortController();
    s.failCode = undefined;
    s.failMessage = undefined;
    setStatus(s, 'starting');
    const signal = s.abort.signal;
    s.startPromise = (async () => {
      let endpoint: WorkspaceEndpoint | null = null;
      try {
        const answer = await wsd.ensureWorkspace(
          {
            user: user.id,
            seq: user.seq,
            login: user.login,
            ...(user.name !== undefined ? { name: user.name } : {}),
            limits: { ...limits, tmpBytes: config.limits.tmpGb * GIB },
            version: config.version,
          },
          signal,
        );
        if (!validEndpoint(answer)) throw new Error('wsd sent an invalid workspace address');
        endpoint = answer;
        for (const v of volumeEventsOf(answer, limits.quotaBytes)) await writeAudit({ event: v.event, actor: actorOf(user), target: user.login, result: 'ok', reason: v.reason });
        const client = makeClient(endpoint);
        await waitReady(client, signal);
        if (signal.aborted) throw new Error('aborted');
        s.endpoint = endpoint;
        s.seq = user.seq;
        s.client = client;
        s.login = user.login;
        s.diskOutdated = false;
        s.startedAt = now();
        s.lastUserActivityAt = now();
        s.lastWorkspaceActivityAt = null;
        s.running.clear();
        s.activity.clear();
        setStatus(s, 'running');
        try {
          await syncProjects(s);
        } catch (e) {
          log(`workspaces: the project list of ${user.login} could not be read: ${(e as Error).message}`);
        }
        await writeAudit({ event: 'workspace-started', actor: actorOf(user), target: user.login, result: 'ok', reason: `${now() - t0} ms` });
        operations.update(op.id, { state: 'done', progress: 'Your workspace is running' });
        // the first measurement, and (agent compiles) the workspace's first disk state right after it
        void pollAndPush(s, user.id);
      } catch (e) {
        const f = failureOf(e);
        const aborted = signal.aborted;
        let cleanupFailed = false;
        if (!aborted && (endpoint || !(f.code && NOTHING_STARTED.has(f.code)))) {
          // the container may run without a usable supervisor (or wsd started it and its answer was lost): never
          // leave it behind — and when wsd cannot stop it either, say so (stop-failed), so the next stop (the
          // revocation sweep's too) asks wsd again
          try {
            await wsd.stopWorkspace(user.id, 'failed');
          } catch (stopError) {
            cleanupFailed = true;
            log(`workspaces: the failed start of ${user.login} could not be cleaned up: ${(stopError as Error).message}`);
          }
        }
        s.endpoint = null;
        s.seq = null;
        s.client = null;
        const code = f.code && (f.code.startsWith('cloud-') || f.code === 'busy' || f.code === 'maintenance') ? f.code : 'failed';
        s.failCode = code;
        s.failMessage = say(MESSAGE_OF_CODE[code] ?? 'your workspace could not be started');
        if (aborted) {
          if (s.status === 'starting') setStatus(s, 'stopped', 'stopped while starting');
          operations.update(op.id, { state: 'failed', error: { code: 'stopped', message: 'the workspace was stopped while it was starting' } });
        } else {
          log(`workspaces: the workspace of ${user.login} could not be started: ${f.message}`);
          const refused = REFUSED_AUDIT_REASON[code];
          await writeAudit(
            refused
              ? { event: 'workspace-refused', actor: actorOf(user), target: user.login, result: 'refused', reason: refused }
              : code === 'cloud-volume-check-failed'
                ? // its own event (spec §13.5): e2fsck -p could not repair the image; it stays unmounted
                  { event: 'volume-check-failed', actor: actorOf(user), target: user.login, result: 'failed', reason: 'e2fsck could not repair it (halugraph-cloud volume check)' }
                : { event: 'workspace-failed', actor: actorOf(user), target: user.login, result: 'failed', reason: code },
          );
          setStatus(s, 'failed', cleanupFailed ? 'stop-failed' : (STATUS_REASON_OF_CODE[code] ?? code));
          operations.update(op.id, { state: 'failed', error: { code, message: s.failMessage } });
        }
      } finally {
        startsInFlight--;
        s.startPromise = null;
        s.abort = null;
      }
    })();
    return { ok: true, opId: op.id };
  }

  async function waitReady(client: SupervisorClient, signal: AbortSignal) {
    const deadline = now() + readyTimeoutMs;
    let last: unknown;
    let tries = 0;
    for (;;) {
      if (signal.aborted) throw new Error('aborted');
      try {
        await client.projects();
        return;
      } catch (e) {
        last = e;
      }
      tries++;
      // the manual clock of a test may not move: bound the attempts as well
      if (now() >= deadline || tries * readyPollMs >= readyTimeoutMs) {
        throw new Error(`the workspace did not answer: ${failureOf(last).message}`);
      }
      await delay(readyPollMs, signal);
    }
  }

  function start(user: UserProfile): CloudOperation {
    const s = state(user.id);
    if (s.status === 'running') {
      const op = operations.create<CloudOperation>({ kind: 'start' }, user.id);
      operations.update(op.id, { state: 'done', progress: 'Your workspace is running' });
      return operations.get(op.id, user.id) as CloudOperation;
    }
    const b = beginStart(user, 'start');
    if (b.ok) return operations.get(b.opId, user.id) as CloudOperation;
    const op = operations.create<CloudOperation>({ kind: 'start' }, user.id);
    operations.update(op.id, { state: 'failed', error: { code: b.code, message: b.refusal.message } });
    return operations.get(op.id, user.id) as CloudOperation;
  }

  /** Throws the WorkspaceUnavailable a page / API call gets while the workspace is not running (starting it when allowed). */
  async function demandRunning(user: UserProfile, before?: EnsureProjectOptions['before']): Promise<never> {
    const s = state(user.id);
    if (s.status === 'starting' || s.status === 'stopping') {
      throw new WorkspaceUnavailable('starting', 'your workspace is starting', 2);
    }
    if (s.status === 'failed' && s.failCode === 'cloud-volume-check-failed' && now() - s.since < VOLUME_CHECK_RETRY_MS) {
      throw refusalFor(s.failCode, s.failMessage ?? '');
    }
    await refreshProbes(5_000);
    const running = ['running', 'starting', 'stopping'];
    if (before && !running.includes(state(user.id).status)) await before('workspace');
    const st = state(user.id);
    if (running.includes(st.status)) throw new WorkspaceUnavailable('starting', 'your workspace is starting', 2);
    const b = beginStart(user, 'start');
    if (!b.ok) {
      if (st.status === 'failed' && b.refusal.reason === 'busy' && st.failCode) {
        throw new WorkspaceUnavailable(REFUSAL_OF_CODE[st.failCode] ?? 'failed', st.failMessage ?? 'your workspace could not be started', b.refusal.retryAfterSec);
      }
      throw b.refusal;
    }
    throw new WorkspaceUnavailable('starting', 'your workspace is starting', 2);
  }

  function targetOf(s: WsState, run: ProjectRun): ProjectTarget {
    const e = s.endpoint!;
    return {
      host: e.host,
      port: e.port,
      key: e.key,
      pathPrefix: `/p/${run.slug}`,
      previewPathPrefix: `/pv/${run.slug}`,
      terminalToken: run.terminalToken,
      version: e.version,
    };
  }

  /** `mayPublish` now (spec §13.13 HostedInfo.publishUrl): the ACL decision, publishing.access and the block. */
  function canPublish(user: UserProfile): boolean {
    if (!config.publish) return false;
    const d = o.acl ? o.acl.decide({ id: user.id, login: user.login, name: user.name, avatarUrl: user.avatarUrl }) : { allowed: true as const, role: 'user' as const, limits: limitsFromConfig(config) };
    let blocked = false;
    try {
      blocked = o.publishBlocked?.(user.id) ?? false;
    } catch {
      blocked = true; // the site store cannot tell: no address (fail closed)
    }
    return mayPublish(config, d, blocked);
  }

  async function beforeStop(userId: number, slugs: string[]): Promise<void> {
    if (stopListeners.size === 0 || slugs.length === 0) return;
    let timer: NodeJS.Timeout | undefined;
    const told = Promise.allSettled([...stopListeners].map(async (cb) => cb(userId, slugs)));
    await Promise.race([told, new Promise<void>((resolve) => (timer = setTimeout(resolve, BEFORE_STOP_MS)))]);
    clearTimeout(timer);
  }

  async function startProjectServer(s: WsState, client: SupervisorClient, user: UserProfile, project: ProjectRecord, o2: EnsureProjectOptions): Promise<ProjectRun> {
    const limits = limitsFor(user);
    if (s.running.size >= limits.maxRunningProjects && !s.running.has(project.slug)) {
      let activity: Map<string, ProjectActivity> = s.activity;
      try {
        activity = projectActivityFromSupervisor(await client.activity(), now());
        s.activity = activity;
      } catch {
        // keep the last poll's numbers
      }
      const t = now();
      const victim =
        o2.evict === false
          ? null
          : chooseProjectToStop(
              [...s.running.values()]
                .filter((r) => r.slug !== project.slug)
                .map((r) => ({ slug: r.slug, lastUsedAt: r.lastUsedAt, ...(activity.get(r.slug) ?? { uiClients: 0, compileActive: false, lastIoAt: null }) })),
              t,
            );
      if (victim === null) {
        throw new WorkspaceUnavailable(
          'too-many-projects',
          `${limits.maxRunningProjects} projects are running — stop one to open ${project.slug}`,
          undefined,
          [...s.running.keys()].sort(),
        );
      }
      await beforeStop(s.userId, [victim]);
      await client.stop(victim);
      s.running.delete(victim);
    }
    await o2.before?.('project');
    let answer: unknown;
    try {
      answer = await client.start(project.slug, startOptionsFor(config, user, project, s.endpoint?.version ?? config.version, limits, canPublish(user), aiStartOptionsFor(siteAi(config), now())));
    } catch (e) {
      const f = failureOf(e);
      if (f.status === 409) {
        if (f.code === 'too-many-projects') {
          throw new WorkspaceUnavailable('too-many-projects', f.message.slice(0, 300), undefined, f.running ?? [...s.running.keys()].sort());
        }
        throw new WorkspaceUnavailable('running-elsewhere', f.message.slice(0, 300) || 'this project is already running from a terminal');
      }
      if (f.status === 404) throw new WorkspaceUnavailable('failed', `the project folder ~/projects/${project.slug} is missing`);
      throw new WorkspaceUnavailable('failed', 'your workspace did not start the project', 5);
    }
    const p = parseListedProject(answer);
    if (!p || p.slug !== project.slug || !p.running || !p.terminalToken) {
      throw new WorkspaceUnavailable('failed', 'the workspace sent an invalid answer', 5);
    }
    const run: ProjectRun = { slug: p.slug, terminalToken: p.terminalToken, lastUsedAt: now(), verifiedAt: now(), login: user.login };
    if (s.client === client) s.running.set(p.slug, run);
    return run;
  }

  async function ensureProject(user: UserProfile, project: ProjectRecord, o2: EnsureProjectOptions = {}): Promise<ProjectTarget> {
    if (closed) throw new WorkspaceUnavailable('failed', 'the site is restarting', 5);
    const s = state(user.id);
    if (s.status !== 'running' || !s.client || !s.endpoint) return demandRunning(user, o2.before);
    const client = s.client;
    const t = now();
    const found = s.running.get(project.slug);
    // started for an older login (a GitHub rename): restarted, so its hosted info names the new one
    // (an assistant's call restarts nothing: an agent may be at work in it)
    const renamed = o2.evict !== false && found !== undefined && found.login !== undefined && found.login !== user.login;
    const cached = renamed ? undefined : found;
    if (cached && t - cached.verifiedAt < PROJECT_VERIFY_MS) {
      cached.lastUsedAt = t;
      return targetOf(s, cached);
    }
    if (cached) {
      let answer: unknown;
      try {
        answer = await client.project(project.slug);
      } catch {
        void checkAlive(s);
        throw new WorkspaceUnavailable('failed', 'your workspace does not answer', 5);
      }
      const p = parseListedProject(answer);
      if (p && p.slug === project.slug && p.running && p.terminalToken) {
        cached.terminalToken = p.terminalToken;
        cached.verifiedAt = now();
        cached.lastUsedAt = now();
        return targetOf(s, cached);
      }
      s.running.delete(project.slug);
    }
    const begin = (): Promise<ProjectRun> => {
      const run = (async () => {
        if (renamed) {
          await beforeStop(user.id, [project.slug]);
          s.running.delete(project.slug);
          await client.stop(project.slug).catch((e: unknown) => log(`workspaces: stopping ${user.login}/${project.slug} after a rename failed: ${failureOf(e).message}`));
        }
        return startProjectServer(s, client, user, project, o2);
      })().finally(() => s.projectStarts.delete(project.slug));
      s.projectStarts.set(project.slug, { run, own: o2.evict === false || o2.before !== undefined });
      return run;
    };
    const joined = s.projectStarts.get(project.slug);
    const pending = !joined ? begin() : !joined.own ? joined.run : joined.run.catch(() => s.projectStarts.get(project.slug)?.run ?? begin());
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), projectWaitMs);
    });
    try {
      const r = await Promise.race([pending, timeout]);
      if (r === 'timeout') throw new WorkspaceUnavailable('starting', 'your project is starting', 2);
      if (s.status !== 'running' || s.client !== client) throw new WorkspaceUnavailable('starting', 'your workspace is starting', 2);
      r.lastUsedAt = now();
      return targetOf(s, r);
    } finally {
      clearTimeout(timer);
    }
  }

  function peekProject(userId: number, slug: string): ProjectTarget | null {
    const s = states.get(userId);
    if (!s || s.status !== 'running' || !s.endpoint) return null;
    const run = s.running.get(slug);
    return run ? targetOf(s, run) : null;
  }

  function operationScope(userId: number, cancel: (reason: string) => void): OperationScope {
    const entry = { abort: new AbortController(), cancel };
    let set = scopes.get(userId);
    if (!set) {
      set = new Set();
      scopes.set(userId, set);
    }
    set.add(entry);
    return {
      signal: entry.abort.signal,
      done: () => {
        const mine = scopes.get(userId);
        mine?.delete(entry);
        if (mine && mine.size === 0) scopes.delete(userId);
      },
    };
  }

  /** Fail and abort the user's running operations (spec §13.3 revocation: "their running operations are cancelled"). */
  function cancelOperations(userId: number, reason: string) {
    const set = scopes.get(userId);
    if (!set) return;
    scopes.delete(userId);
    for (const e of set) {
      try {
        e.cancel(reason);
      } catch (err) {
        log(`workspaces: cancelling an operation of user ${userId} failed: ${(err as Error).message}`);
      }
      e.abort.abort(new Error(`cancelled: the workspace was stopped (${reason})`));
    }
  }

  async function stop(userId: number, reason: string): Promise<void> {
    cancelOperations(userId, reason);
    const s = state(userId);
    if (s.stopPromise) return s.stopPromise;
    // a stop wsd could not do earlier (failed / stop-failed) still has a container: this one is its retry
    const wasRunning = s.status === 'running' || s.status === 'starting' || (s.status === 'failed' && s.reason === 'stop-failed');
    s.stopPromise = (async () => {
      try {
        if (s.abort) s.abort.abort();
        if (s.startPromise) await s.startPromise.catch(() => undefined);
        // somebody whose access ended is stopped without delay, and nothing about them is written down
        if (s.status === 'running' && reason !== 'acl') await beforeStop(userId, [...s.running.keys()]);
        setStatus(s, 'stopping', reason);
        try {
          await wsd.stopWorkspace(userId, reason);
        } catch (e) {
          log(`workspaces: stopping the workspace of user ${userId} failed: ${(e as Error).message}`);
          s.client = null;
          s.endpoint = null;
          s.seq = null;
          s.running.clear();
          setStatus(s, 'failed', 'stop-failed');
          return;
        }
        s.client = null;
        s.endpoint = null;
        s.seq = null;
        s.running.clear();
        s.activity.clear();
        s.webSockets = 0;
        if (wasRunning) {
          // recorded before anyone can see the new status
          const p = await users.get(userId).catch(() => null);
          await writeAudit({ event: 'workspace-stopped', actor: p ? actorOf(p) : null, target: p?.login ?? String(userId), result: 'ok', reason });
        }
        setStatus(s, 'stopped', reason);
      } finally {
        s.stopPromise = null;
      }
    })();
    return s.stopPromise;
  }

  /**
   * wsd no longer runs the workspace (stopped from the host CLI, crashed): stopped with reason `gone`, and the user's
   * running operations are cancelled — nothing of theirs may go on without the workspace (spec §13.3).
   */
  function markGone(s: WsState) {
    s.client = null;
    s.endpoint = null;
    s.seq = null;
    s.running.clear();
    cancelOperations(s.userId, 'gone');
    setStatus(s, 'stopped', 'gone');
  }

  /** The workspace looks dead (a proxied call failed): ask wsd and mark it stopped when wsd does not list it. */
  async function checkAlive(s: WsState) {
    try {
      const rows = await wsd.status();
      if (!rows.some((r) => r.user === s.userId) && s.status === 'running') markGone(s);
    } catch {
      // the next tick tries again
    }
  }

  async function pollUsage(s: WsState, userId: number) {
    try {
      const v = await wsd.usage(userId);
      if (v === null) return;
      const p = await users.get(userId);
      const quota = p ? (() => {
        try {
          return limitsFor(p).quotaBytes;
        } catch {
          return config.limits.quotaGb * GIB;
        }
      })() : config.limits.quotaGb * GIB;
      const u = toCloudUsage(v, quota, now());
      if (!u) return;
      const before = s.usage?.level ?? 'ok';
      s.usage = u;
      const rank = { ok: 0, warn: 1, critical: 2, full: 3 } as const;
      if (rank[u.level] > rank[before] && p) {
        void writeAudit({ event: 'usage-threshold', actor: actorOf(p), target: p.login, result: 'ok', reason: `${u.level} (${Math.round(u.ratio * 100)} %)` });
      }
    } catch (e) {
      log(`workspaces: usage of user ${userId} could not be read: ${(e as Error).message}`);
    }
  }

  async function attach(row: WsdStatusRow) {
    if (!isRecord(row) || typeof row.user !== 'number' || !validEndpoint(row.endpoint)) return;
    const s = state(row.user);
    if ((s.status === 'running' && s.endpoint?.key === row.endpoint.key) || s.status === 'starting' || s.status === 'stopping') return;
    const p = await users.get(row.user);
    if (!p) {
      log(`workspaces: wsd runs a workspace for unknown user ${row.user}; leaving it alone`);
      return;
    }
    let memory = config.limits.memoryGb * GIB;
    try {
      memory = limitsFor(p).memoryBytes;
    } catch {
      // revoked users are stopped by the revocation loop
    }
    const client = makeClient(row.endpoint);
    s.endpoint = row.endpoint;
    // (halugraph AI) wsd's number for the running workspace (the broker's socket path), else the profile's
    s.seq = typeof row.seq === 'number' && Number.isSafeInteger(row.seq) && row.seq > 0 ? row.seq : p.seq;
    s.client = client;
    s.login = p.login;
    s.diskOutdated = false;
    s.memoryBytes = memory;
    const started = untrustedTime(row.endpoint.startedAt, now());
    s.startedAt = started ?? now();
    // a restarted gateway does not know the last user activity: count from now (spec §13.4 idle)
    s.lastUserActivityAt = now();
    s.lastWorkspaceActivityAt = null;
    s.running.clear();
    setStatus(s, 'running');
    try {
      await syncProjects(s);
    } catch (e) {
      log(`workspaces: the project list of ${p.login} could not be read: ${(e as Error).message}`);
    }
  }

  async function reconcile(): Promise<void> {
    const rows = await wsd.status();
    const seen = new Set<number>();
    for (const row of Array.isArray(rows) ? rows : []) {
      if (isRecord(row) && typeof row.user === 'number') seen.add(row.user);
      try {
        await attach(row);
      } catch (e) {
        log(`workspaces: re-attaching a workspace failed: ${(e as Error).message}`);
      }
    }
    for (const s of states.values()) {
      if (s.status === 'running' && !seen.has(s.userId)) markGone(s);
    }
  }

  async function tickOnce() {
    await refreshProbes(0);
    try {
      await reconcile();
    } catch (e) {
      log(`workspaces: wsd status failed: ${(e as Error).message}`);
    }
    for (const s of [...states.values()]) {
      if (closed) return;
      if (s.status !== 'running' || !s.client) continue;
      const client = s.client;
      try {
        const answer = await client.activity();
        const t = now();
        const at = workspaceActivityAt(answer, t);
        if (at !== null && (s.lastWorkspaceActivityAt === null || at > s.lastWorkspaceActivityAt)) s.lastWorkspaceActivityAt = at;
        s.activity = projectActivityFromSupervisor(answer, t);
      } catch (e) {
        log(`workspaces: activity of user ${s.userId} could not be read: ${(e as Error).message}`);
      }
      try {
        await syncProjects(s);
      } catch {
        // keep the last list
      }
      await pollAndPush(s, s.userId);
      const decision = idleDecision({
        now: now(),
        startedAt: s.startedAt,
        lastUserActivityAt: s.lastUserActivityAt,
        lastWorkspaceActivityAt: s.lastWorkspaceActivityAt,
        stopAfterMin: config.idle.stopAfterMin,
        unattendedMaxH: config.idle.unattendedMaxH,
      });
      if (decision !== null && s.status === 'running') await stop(s.userId, decision);
    }
  }

  function tick(): Promise<void> {
    if (!ticking) {
      ticking = tickOnce()
        .catch((e) => log(`workspaces: the idle loop failed: ${(e as Error).message}`))
        .finally(() => {
          ticking = null;
        });
    }
    return ticking;
  }

  const timer = pollMs > 0 ? setInterval(() => void tick(), pollMs) : null;
  timer?.unref();
  void refreshProbes(0);

  let usageRunning = false;
  /** The separate usage poll (`usageIntervalMs`): the host's memory and disk, and every running workspace's volume. */
  async function usageRound() {
    if (usageRunning || closed) return;
    usageRunning = true;
    try {
      await refreshProbes(0);
      for (const s of [...states.values()]) if (s.status === 'running' && !closed) await pollAndPush(s, s.userId);
    } finally {
      usageRunning = false;
    }
  }
  const usageTimer = o.usageIntervalMs && o.usageIntervalMs > 0 ? setInterval(() => void usageRound(), o.usageIntervalMs) : null;
  usageTimer?.unref();

  async function ready(user: UserProfile, timeoutMs = 60_000): Promise<SupervisorClient> {
    const s = state(user.id);
    if (s.status === 'running' && s.client) return s.client;
    if (s.status !== 'starting') {
      if (s.stopPromise) await s.stopPromise;
      await refreshProbes(5_000);
      if (state(user.id).status !== 'starting' && state(user.id).status !== 'running') {
        const b = beginStart(user, 'start');
        if (!b.ok) throw b.refusal;
      }
    }
    const pending = state(user.id).startPromise;
    if (pending) {
      let timer2: NodeJS.Timeout | undefined;
      const timeout = new Promise<'timeout'>((resolve) => {
        timer2 = setTimeout(() => resolve('timeout'), timeoutMs);
      });
      try {
        if ((await Promise.race([pending.then(() => 'done' as const), timeout])) === 'timeout') {
          throw new WorkspaceUnavailable('starting', 'your workspace is starting', 2);
        }
      } finally {
        clearTimeout(timer2);
      }
    }
    const after = state(user.id);
    if (after.status === 'running' && after.client) return after.client;
    if (after.status === 'failed') throw refusalFor(after.failCode, after.failMessage ?? 'your workspace could not be started');
    throw new WorkspaceUnavailable('starting', 'your workspace is starting', 2);
  }

  /** Stop, then start and wait; `onProgress` gets the steps. Refused within 10 s of the last start (busy). */
  function restartNow(user: UserProfile, onProgress: (line: string) => void = () => {}): Promise<void> {
    const s = state(user.id);
    if (s.lastStartAt !== null && now() - s.lastStartAt < 10_000) {
      const wait = Math.max(1, Math.ceil((10_000 - (now() - s.lastStartAt)) / 1000));
      return Promise.reject(new WorkspaceUnavailable('busy', 'your workspace was started a moment ago — try again in a few seconds', wait));
    }
    return (async () => {
      onProgress('Stopping your workspace…');
      await stop(user.id, 'restart');
      onProgress('Starting your workspace…');
      await ready(user, 10 * 60_000);
    })();
  }

  function restart(user: UserProfile): CloudOperation {
    const op = operations.create<CloudOperation>({ kind: 'restart', progress: 'Stopping your workspace…' }, user.id);
    restartNow(user, (line) => operations.update(op.id, { progress: line })).then(
      () => operations.update(op.id, { state: 'done', progress: 'Your workspace is running' }),
      (e: unknown) =>
        operations.update(op.id, {
          state: 'failed',
          error: { code: e instanceof WorkspaceUnavailable ? e.reason : 'failed', message: e instanceof WorkspaceUnavailable ? e.message : 'your workspace could not be restarted' },
        }),
    );
    return operations.get(op.id, user.id) as CloudOperation;
  }

  async function stopProject(userId: number, slug: string) {
    const s = states.get(userId);
    if (!s || s.status !== 'running' || !s.client) return;
    const { client } = s;
    if (s.running.has(slug)) await beforeStop(userId, [slug]);
    await client.stop(slug);
    s.running.delete(slug);
  }

  async function restartProject(user: UserProfile, project: ProjectRecord) {
    const s = states.get(user.id);
    if (!s || s.status !== 'running' || !s.client) return;
    const wasRunning = s.running.has(project.slug);
    let reallyRunning = wasRunning;
    if (!wasRunning) {
      try {
        reallyRunning = parseListedProject(await s.client.project(project.slug))?.running === true;
      } catch {
        reallyRunning = false;
      }
    }
    if (!reallyRunning) return;
    await stopProject(user.id, project.slug);
    await ensureProject(user, project).catch((e) => {
      if (!(e instanceof WorkspaceUnavailable) || e.reason !== 'starting') throw e;
    });
  }

  async function refreshProjects(user: UserProfile): Promise<ProjectsView> {
    try {
      return (await withProjects(user.id, (sync) => sync())) ?? { profile: user, listed: null };
    } catch (e) {
      log(`workspaces: the project list of ${user.login} could not be read: ${(e as Error).message}`);
      return { profile: (await users.get(user.id)) ?? user, listed: null };
    }
  }


  return {
    status: (userId) => snapshot(state(userId)),
    start,
    ensureProject,
    peekProject,
    supervisor: (userId) => {
      const s = states.get(userId);
      return s && s.status === 'running' ? s.client : null;
    },
    noteUserActivity(userId) {
      const s = states.get(userId);
      if (s) s.lastUserActivityAt = now();
    },
    noteWebSocket(userId, delta) {
      const s = state(userId);
      s.webSockets = Math.max(0, s.webSockets + delta);
    },
    usage: (userId) => states.get(userId)?.usage ?? null,
    hostLowOnDisk: hostLow,
    stop,
    reconcile,
    async close() {
      closed = true;
      if (timer) clearInterval(timer);
      if (usageTimer) clearInterval(usageTimer);
      listeners.clear();
      stopListeners.clear();
    },
    ready,
    restart,
    restartNow,
    restartProject,
    stopProject,
    refreshProjects,
    withProjects,
    limitsFor,
    async hostStats() {
      await refreshProbes(5_000);
      return { memAvailableBytes: probed.memAvailableBytes, diskFreeBytes: probed.diskFreeBytes, loadAvg: probe.loadAvg() };
    },
    runningCount: () => [...states.values()].filter((s) => s.status === 'running').length,
    // (halugraph AI, spec §13.17) the broker's sync: running workspaces only (stopping ones get no listener)
    runningEndpoints: () =>
      [...states.values()]
        .filter((s) => s.status === 'running' && s.endpoint !== null && s.seq !== null)
        .map((s) => ({ userId: s.userId, seq: s.seq!, key: s.endpoint!.key })),
    onStatus(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    beforeStop,
    onBeforeStop(cb) {
      stopListeners.add(cb);
      return () => stopListeners.delete(cb);
    },
    operationScope,
    tick,
  };
}
