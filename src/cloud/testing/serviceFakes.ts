/**
 * Test-only fakes for the gateway services (spec §13.11 "Pure code"): an in-memory wsd, a scripted supervisor
 * client, a user store, an ACL, an audit log, a token vault, a GitHub user API, a session store, a test
 * `CloudConfig`, a manual clock, and `invokeRoute` (calls a `GatewayRoute` the way the gateway core's router does,
 * with a recording response). Never imported by production code.
 */
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { GitPullResult, GitRemoteInfo } from '../../shared/api';
import type { AdminAuditResponse, AuditEntry, CloudLimits, GithubReposResponse } from '../../shared/cloudApi';
import type {
  AclDecision,
  AclLoad,
  AclSource,
  AuditLog,
  Clock,
  CloudConfig,
  EnsureWorkspaceRequest,
  GatewayDeps,
  GatewayRoute,
  GithubIdentity,
  GithubUserApi,
  JobOutcome,
  JobRequest,
  ProjectRecord,
  SessionEndReason,
  SessionRecord,
  SessionStore,
  SupervisorActivity,
  SupervisorClient,
  SupervisorProject,
  SupervisorStartOptions,
  UserProfile,
  UserStore,
  UserTokenVault,
  VolumeUsage,
  WorkspaceEndpoint,
  WsdApi,
  WsdStatusRow,
} from '../contracts';
import { HttpError, sendHttpError } from '../gateway/respond';

const GIB = 1024 ** 3;

export interface ManualClock extends Clock {
  advance(ms: number): void;
  set(ms: number): void;
}

export function manualClock(start = Date.parse('2026-10-01T10:00:00.000Z')): ManualClock {
  let t = start;
  return {
    now: () => t,
    advance: (ms) => {
      t += ms;
    },
    set: (ms) => {
      t = ms;
    },
  };
}

export function testConfig(over: Partial<CloudConfig> = {}): CloudConfig {
  const base: CloudConfig = {
    publicUrl: 'https://halugraph.test',
    previewDomain: 'preview.test',
    previewSameSite: false,
    previewPort: null,
    listen: { kind: 'tcp', host: '127.0.0.1', port: 0 },
    dataDir: '/nonexistent/halugraph-data',
    aclPath: '/nonexistent/acl.yaml',
    insecureDev: true,
    auth: 'github',
    github: {
      appId: 1,
      appSlug: 'halugraph',
      clientId: 'Iv1.test',
      apiUrl: 'http://127.0.0.1:1',
      webUrl: 'https://github.test',
      gitUrl: 'https://github.test',
    },
    backend: 'process',
    docker: {
      runtime: 'runc',
      subnetPool: '10.213.0.0/16',
      dns: ['1.1.1.1'],
      slice: 'halugraph-ws.slice',
      uidBase: 2000000,
      codexSandbox: 'none',
      wsdSocket: '/nonexistent/wsd.sock',
    },
    store: { images: '/nonexistent/images', mounts: '/nonexistent/mnt', preallocate: true, budgetGb: 600, overcommit: 2, hostMinFreeGb: 100 },
    firewall: { extraBlocked: [] },
    limits: { quotaGb: 50, cpus: 4, memoryGb: 6, pids: 2048, tmpGb: 2, maxProjects: 20, maxRunningProjects: 4, maxAttachmentMb: 50 },
    limitsMax: { quotaGb: 200, cpus: 8, memoryGb: 12, pids: 8192, maxProjects: 100, maxRunningProjects: 8 },
    capacity: { maxRunningWorkspaces: 6, maxCommittedMemoryGb: 36, minMemAvailableGb: 3, maxConcurrentJobs: 2 },
    idle: { stopAfterMin: 30, unattendedMaxH: 8 },
    sessions: { idleHours: 72, absoluteDays: 14, perUser: 20 },
    version: '0.7.0',
  };
  return { ...base, ...over };
}

export function limitsOf(config: CloudConfig): CloudLimits {
  return {
    quotaBytes: config.limits.quotaGb * GIB,
    cpus: config.limits.cpus,
    memoryBytes: config.limits.memoryGb * GIB,
    pids: config.limits.pids,
    maxProjects: config.limits.maxProjects,
    maxRunningProjects: config.limits.maxRunningProjects,
    maxAttachmentBytes: config.limits.maxAttachmentMb * 1024 * 1024,
    ...(config.limits.netDownMbit !== undefined ? { netDownMbit: config.limits.netDownMbit } : {}),
    ...(config.limits.netUpMbit !== undefined ? { netUpMbit: config.limits.netUpMbit } : {}),
  };
}

// ---------------------------------------------------------------------------
// users, ACL, audit, tokens, sessions, GitHub
// ---------------------------------------------------------------------------

export function profile(id: number, login: string, seq = id, projects: ProjectRecord[] = []): UserProfile {
  return {
    schema: 1,
    id,
    login,
    seq,
    createdAt: '2026-09-01T00:00:00.000Z',
    lastLoginAt: '2026-10-01T09:00:00.000Z',
    projects: Object.fromEntries(projects.map((p) => [p.id, p])),
  };
}

/** How often each lookup of `memoryUserStore` was called (preview access: no store call without a valid cookie). */
export interface UserStoreCalls {
  get: number;
  byLogin: number;
  byPreviewId: number;
  ownPreview: number;
}

export function memoryUserStore(initial: UserProfile[] = []): UserStore & { profiles: Map<number, UserProfile>; writes: number; calls: UserStoreCalls } {
  const profiles = new Map(initial.map((p) => [p.id, structuredClone(p)]));
  const store = {
    profiles,
    writes: 0,
    calls: { get: 0, byLogin: 0, byPreviewId: 0, ownPreview: 0 } as UserStoreCalls,
    async get(id: number) {
      store.calls.get++;
      const p = profiles.get(id);
      return p ? structuredClone(p) : null;
    },
    async byLogin(login: string) {
      store.calls.byLogin++;
      for (const p of profiles.values()) if (p.login === login.toLowerCase()) return structuredClone(p);
      return null;
    },
    async byPreviewId(previewId: string) {
      store.calls.byPreviewId++;
      for (const p of profiles.values())
        for (const r of Object.values(p.projects)) if (r.previewId === previewId) return { user: structuredClone(p), project: structuredClone(r) };
      return null;
    },
    /** Spec §13.7 Preview access: no clone, like the real store's warm path. */
    async ownPreview(userId: number, previewId: string) {
      store.calls.ownPreview++;
      const p = profiles.get(userId);
      if (!p) return null;
      for (const r of Object.values(p.projects)) if (r.previewId === previewId) return { slug: r.slug, login: p.login };
      return null;
    },
    async upsertOnLogin(identity: GithubIdentity) {
      const existing = profiles.get(identity.id);
      if (existing) return { ok: true as const, profile: structuredClone(existing), created: false };
      const p = profile(identity.id, identity.login.toLowerCase(), profiles.size + 1);
      profiles.set(p.id, p);
      return { ok: true as const, profile: structuredClone(p), created: true };
    },
    async update(id: number, fn: (p: UserProfile) => UserProfile) {
      const p = profiles.get(id);
      if (!p) throw new Error(`no user ${id}`);
      const next = fn(structuredClone(p));
      profiles.set(id, structuredClone(next));
      store.writes++;
      return structuredClone(next);
    },
    async list() {
      return [...profiles.values()].map((p) => structuredClone(p));
    },
  };
  return store;
}

export function fakeAcl(
  config: CloudConfig,
  o: { admins?: number[]; denied?: number[]; overrides?: Record<number, Partial<CloudLimits>> } = {},
): AclSource & { denied: Set<number>; current(): AclLoad } {
  const denied = new Set(o.denied ?? []);
  const load: AclLoad = { ok: true, acl: { version: 1, users: [] }, sha256: 'a'.repeat(64), loadedAt: Date.parse('2026-10-01T09:00:00.000Z') };
  return {
    denied,
    async reload() {
      return load;
    },
    current: () => load,
    lastValid: () => load as AclLoad & { ok: true },
    decide(identity: GithubIdentity): AclDecision {
      if (denied.has(identity.id)) return { allowed: false, code: 'cloud-acl-denied', reason: 'not in the ACL' };
      return {
        allowed: true,
        role: (o.admins ?? []).includes(identity.id) ? 'admin' : 'user',
        limits: { ...limitsOf(config), ...(o.overrides?.[identity.id] ?? {}) },
      };
    },
    onChange: () => () => {},
    close() {},
  };
}

export function memoryAudit(): AuditLog & {
  entries: Omit<AuditEntry, 'prev' | 'ts'>[];
  /** Every write fails. */
  fail: boolean;
  /** Only the writes this picks fail (e.g. the result line of a push, not its start). */
  failIf: ((entry: Omit<AuditEntry, 'prev' | 'ts'>) => boolean) | null;
} {
  const a = {
    entries: [] as Omit<AuditEntry, 'prev' | 'ts'>[],
    fail: false,
    failIf: null as ((entry: Omit<AuditEntry, 'prev' | 'ts'>) => boolean) | null,
    async write(entry: Omit<AuditEntry, 'prev' | 'ts'>) {
      if (a.fail || a.failIf?.(entry)) throw new Error('audit log not writable');
      a.entries.push(structuredClone(entry));
    },
    async read(): Promise<AdminAuditResponse> {
      return { entries: a.entries.map((e) => ({ ...e, ts: '2026-10-01T10:00:00.000Z', prev: '0' })) };
    },
    async verify() {
      return { ok: true as const, lines: a.entries.length };
    },
  };
  return a;
}

export function memoryTokens(): UserTokenVault & { tokens: Map<string, string> } {
  const tokens = new Map<string, string>();
  return {
    tokens,
    set: (id, token) => void tokens.set(id, token),
    get: (id) => tokens.get(id) ?? null,
    delete: (id) => void tokens.delete(id),
  };
}

export function fakeGithubApi(repos: Record<string, GithubReposResponse['repos']> = {}): GithubUserApi & { calls: string[]; fail?: Error } {
  const api: GithubUserApi & { calls: string[]; fail?: Error } = {
    calls: [],
    authorizeUrl: () => 'https://github.test/login/oauth/authorize',
    async exchangeCode() {
      return { accessToken: 'x', expiresInSec: 28800 };
    },
    async user() {
      return { id: 1, login: 'x' };
    },
    async pushableRepos(token: string) {
      api.calls.push(token);
      if (api.fail) throw api.fail;
      return structuredClone(repos[token] ?? []);
    },
  };
  return api;
}

export function session(userId: number, publicId = `s-${userId}`): SessionRecord {
  return { publicId, userId, createdAt: 0, lastUsedAt: 0, expiresAt: Number.MAX_SAFE_INTEGER };
}

export function fakeSessions(): SessionStore & { ended: { userId: number; reason: SessionEndReason }[] } {
  const s = {
    ended: [] as { userId: number; reason: SessionEndReason }[],
    async create(userId: number) {
      return { cookieValue: 'c', record: session(userId) };
    },
    async get() {
      return null;
    },
    async end() {},
    async endAllFor(userId: number, reason: SessionEndReason) {
      s.ended.push({ userId, reason });
      return 1;
    },
    async list(userId: number) {
      return [session(userId)];
    },
    async peek(publicId: string) {
      const m = /^s-(\d+)$/.exec(publicId);
      return m ? session(Number(m[1]), publicId) : null;
    },
    onEnded: () => () => {},
  };
  return s;
}

// ---------------------------------------------------------------------------
// supervisor
// ---------------------------------------------------------------------------

/** An error shaped like the supervisor client's (HTTP status + machine code). */
export class FakeHttpFailure extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

export function token43(seed: string): string {
  return (seed.replace(/[^A-Za-z0-9_-]/g, '') + 'T'.repeat(43)).slice(0, 43);
}

interface FakeProject {
  name?: string;
  running: boolean;
  token: string;
}

export interface FakeSupervisor extends SupervisorClient {
  projectsBySlug: Map<string, FakeProject>;
  calls: { method: string; args: unknown[] }[];
  starts: { slug: string; o: SupervisorStartOptions }[];
  /** Overrides (untrusted answers, failures). */
  hooks: {
    projects?: () => Promise<unknown>;
    project?: (slug: string) => Promise<unknown>;
    /** Runs before the project is created (a slow or failing creation). */
    create?: (slug: string) => Promise<void>;
    /**
     * Runs before a project from a template is created (a slow clone, or a refusal: throw a `FakeHttpFailure` with the
     * supervisor's status and code, spec §13.8).
     */
    createFromTemplate?: (r: Parameters<SupervisorClient['createFromTemplate']>[0]) => Promise<void>;
    start?: (slug: string, o: SupervisorStartOptions) => Promise<unknown>;
    activity?: () => Promise<unknown>;
    git?: (slug: string) => Promise<unknown>;
    bundle?: (slug: string, branch: string) => Promise<Readable>;
    pull?: (slug: string, branch: string, bundle: Buffer) => Promise<unknown>;
    importBundle?: (slug: string, branch: string, bundle: Buffer) => Promise<unknown>;
    usage?: () => Promise<unknown>;
  };
  pulled: { slug: string; branch: string; bytes: Buffer }[];
  imported: { slug: string; branch: string; bytes: Buffer }[];
  tracking: { slug: string; branch: string; sha: string }[];
  emptied: number;
}

async function drain(r: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of r) chunks.push(Buffer.from(c as Buffer));
  return Buffer.concat(chunks);
}

export function fakeSupervisor(initial: Record<string, Partial<FakeProject>> = {}): FakeSupervisor {
  const projectsBySlug = new Map<string, FakeProject>(
    Object.entries(initial).map(([slug, p]) => [slug, { running: false, token: token43(slug), ...p }]),
  );
  const sp = (slug: string): SupervisorProject => {
    const p = projectsBySlug.get(slug)!;
    const out: SupervisorProject = { slug, running: p.running };
    if (p.name !== undefined) out.name = p.name;
    if (p.running) {
      out.terminalToken = p.token;
      out.port = 40000;
      out.previewPort = 40001;
    }
    return out;
  };
  const s: FakeSupervisor = {
    projectsBySlug,
    calls: [],
    starts: [],
    hooks: {},
    pulled: [],
    imported: [],
    tracking: [],
    emptied: 0,
    async projects() {
      s.calls.push({ method: 'projects', args: [] });
      if (s.hooks.projects) return (await s.hooks.projects()) as SupervisorProject[];
      return [...projectsBySlug.keys()].map(sp);
    },
    async project(slug) {
      s.calls.push({ method: 'project', args: [slug] });
      if (s.hooks.project) return (await s.hooks.project(slug)) as SupervisorProject;
      return projectsBySlug.has(slug) ? sp(slug) : null;
    },
    async create(r) {
      s.calls.push({ method: 'create', args: [r] });
      if (s.hooks.create) await s.hooks.create(r.slug);
      if (projectsBySlug.has(r.slug)) throw new FakeHttpFailure(409, 'exists');
      projectsBySlug.set(r.slug, { name: r.name, running: false, token: token43(r.slug) });
      return sp(r.slug);
    },
    async createFromTemplate(r) {
      s.calls.push({ method: 'createFromTemplate', args: [structuredClone(r)] });
      if (s.hooks.createFromTemplate) await s.hooks.createFromTemplate(r);
      if (projectsBySlug.has(r.slug)) throw new FakeHttpFailure(409, 'exists', 'exists');
      projectsBySlug.set(r.slug, { name: r.name?.trim() || r.slug, running: false, token: token43(r.slug) });
      return sp(r.slug);
    },
    async importBundle(r, bundle) {
      s.calls.push({ method: 'importBundle', args: [r] });
      const bytes = await drain(bundle);
      s.imported.push({ slug: r.slug, branch: r.branch, bytes });
      if (s.hooks.importBundle) return (await s.hooks.importBundle(r.slug, r.branch, bytes)) as SupervisorProject;
      projectsBySlug.set(r.slug, { running: false, token: token43(r.slug) });
      return sp(r.slug);
    },
    async rename(slug, to) {
      s.calls.push({ method: 'rename', args: [slug, to] });
      const p = projectsBySlug.get(slug);
      if (!p) throw new FakeHttpFailure(404, 'no such project');
      if (projectsBySlug.has(to)) throw new FakeHttpFailure(409, 'exists');
      projectsBySlug.delete(slug);
      projectsBySlug.set(to, { ...p, running: false });
      return sp(to);
    },
    async trash(slug) {
      s.calls.push({ method: 'trash', args: [slug] });
      if (!projectsBySlug.delete(slug)) throw new FakeHttpFailure(404, 'no such project');
      return { trashedAs: `${slug}-20261001T100000Z` };
    },
    async start(slug, o) {
      s.calls.push({ method: 'start', args: [slug, o] });
      s.starts.push({ slug, o });
      if (s.hooks.start) return (await s.hooks.start(slug, o)) as SupervisorProject;
      const p = projectsBySlug.get(slug);
      if (!p) throw new FakeHttpFailure(404, 'no such project');
      p.running = true;
      return sp(slug);
    },
    async stop(slug) {
      s.calls.push({ method: 'stop', args: [slug] });
      const p = projectsBySlug.get(slug);
      if (p) {
        p.running = false;
        p.token = token43(`${slug}x${s.calls.length}`);
      }
    },
    async git(slug) {
      s.calls.push({ method: 'git', args: [slug] });
      if (s.hooks.git) return (await s.hooks.git(slug)) as GitRemoteInfo;
      return {
        branch: 'main',
        head: 'a'.repeat(40),
        repoRoot: `/home/artist/projects/${slug}`,
        nested: false,
        remote: null,
        url: null,
        upstream: 'github/main',
        ahead: 1,
        behind: 0,
        uncommitted: 0,
      };
    },
    async bundle(slug, branch) {
      s.calls.push({ method: 'bundle', args: [slug, branch] });
      if (s.hooks.bundle) return s.hooks.bundle(slug, branch);
      return Readable.from([Buffer.from(`bundle of ${slug} ${branch}`)]);
    },
    async pull(slug, branch, bundle) {
      s.calls.push({ method: 'pull', args: [slug, branch] });
      const bytes = await drain(bundle);
      s.pulled.push({ slug, branch, bytes });
      if (s.hooks.pull) return (await s.hooks.pull(slug, branch, bytes)) as GitPullResult;
      return { merged: true, fastForward: true, head: 'b'.repeat(40) };
    },
    async setTracking(slug, branch, sha) {
      s.calls.push({ method: 'setTracking', args: [slug, branch, sha] });
      s.tracking.push({ slug, branch, sha });
    },
    async activity() {
      s.calls.push({ method: 'activity', args: [] });
      if (s.hooks.activity) return (await s.hooks.activity()) as SupervisorActivity;
      return { lastActivityAt: null, projects: [] };
    },
    async usage() {
      s.calls.push({ method: 'usage', args: [] });
      if (s.hooks.usage) return (await s.hooks.usage()) as Awaited<ReturnType<SupervisorClient['usage']>>;
      return { projects: [...projectsBySlug.keys()].map((slug) => ({ slug, bytes: 1000, compilesBytes: 10 })), trashBytes: 5, measuredAt: '2026-10-01T10:00:00.000Z' };
    },
    async emptyTrash() {
      s.calls.push({ method: 'emptyTrash', args: [] });
      s.emptied++;
    },
    async shutdown() {
      s.calls.push({ method: 'shutdown', args: [] });
    },
  };
  return s;
}

// ---------------------------------------------------------------------------
// wsd
// ---------------------------------------------------------------------------

export interface FakeWsd extends WsdApi {
  ensures: EnsureWorkspaceRequest[];
  stops: { user: number; reason: string }[];
  running: Map<number, WsdStatusRow>;
  jobs: { r: JobRequest; input: Buffer | null }[];
  usageOf: Map<number, VolumeUsage | null>;
  hooks: {
    ensure?: (r: EnsureWorkspaceRequest, signal?: AbortSignal) => Promise<WorkspaceEndpoint>;
    job?: (r: JobRequest, input: Buffer | null, signal?: AbortSignal) => Promise<{ outcome: JobOutcome; bundle?: Buffer }>;
    stop?: (user: number) => Promise<void>;
    status?: () => Promise<WsdStatusRow[]>;
  };
}

export function fakeWsd(version = '0.7.0'): FakeWsd {
  const w: FakeWsd = {
    ensures: [],
    stops: [],
    running: new Map(),
    jobs: [],
    usageOf: new Map(),
    hooks: {},
    async ping() {
      return { version };
    },
    async ensureWorkspace(r, signal) {
      w.ensures.push(structuredClone(r));
      const endpoint = w.hooks.ensure
        ? await w.hooks.ensure(r, signal)
        : { host: '127.0.0.1', port: 17000 + r.seq, key: `key-${r.user}-${w.ensures.length}`, startedAt: '2026-10-01T10:00:00.000Z', version };
      w.running.set(r.user, { user: r.user, seq: r.seq, endpoint, memoryBytes: 1, cpuPercent: 0 });
      return endpoint;
    },
    async stopWorkspace(user, reason) {
      w.stops.push({ user, reason });
      if (w.hooks.stop) await w.hooks.stop(user);
      w.running.delete(user);
    },
    async stopAll(reason) {
      for (const user of [...w.running.keys()]) await w.stopWorkspace(user, reason);
    },
    async status() {
      if (w.hooks.status) return w.hooks.status();
      return [...w.running.values()].map((r) => structuredClone(r));
    },
    async usage(user) {
      return w.usageOf.has(user) ? structuredClone(w.usageOf.get(user)!) : null;
    },
    async grow() {},
    async job(r, input, signal) {
      const bytes = input ? await drain(input) : null;
      w.jobs.push({ r: structuredClone(r), input: bytes });
      // like the real job: pull / import report the branch they fetched (import with '' → the default branch, here main)
      const res = w.hooks.job
        ? await w.hooks.job(r, bytes, signal)
        : r.kind === 'push'
          ? { outcome: { ok: true, old: null, new: 'c'.repeat(40) } }
          : { outcome: { ok: true, new: 'c'.repeat(40), branch: r.branch || 'main' }, bundle: Buffer.from('remote bundle') };
      return { outcome: res.outcome, bundle: res.bundle ? Readable.from([res.bundle]) : undefined };
    },
    async firewallCheck() {
      return { ok: true, missing: [] };
    },
    close() {},
  };
  return w;
}

// ---------------------------------------------------------------------------
// routes
// ---------------------------------------------------------------------------

export interface RouteAnswer {
  status: number;
  headers: Record<string, string>;
  body: string;
  json: any;
}

function recordingResponse(): { res: ServerResponse; done: Promise<RouteAnswer> } {
  let resolve!: (a: RouteAnswer) => void;
  const done = new Promise<RouteAnswer>((r) => (resolve = r));
  const headers: Record<string, string> = {};
  let status = 200;
  const chunks: Buffer[] = [];
  const res = {
    headersSent: false,
    statusCode: 200,
    setHeader(k: string, v: string) {
      headers[k.toLowerCase()] = String(v);
    },
    writeHead(s: number, h: Record<string, string> = {}) {
      status = s;
      res.statusCode = s;
      for (const [k, v] of Object.entries(h)) headers[k.toLowerCase()] = String(v);
      res.headersSent = true;
      return res;
    },
    write(c: string | Buffer) {
      chunks.push(Buffer.from(c));
      return true;
    },
    end(c?: string | Buffer) {
      if (c !== undefined) chunks.push(Buffer.from(c));
      const body = Buffer.concat(chunks).toString('utf8');
      let json: unknown;
      try {
        json = body === '' ? undefined : JSON.parse(body);
      } catch {
        json = undefined;
      }
      resolve({ status: res.statusCode === 200 ? status : res.statusCode, headers, body, json });
      return res;
    },
  };
  return { res: res as unknown as ServerResponse, done };
}

function matchPath(pattern: string, path: string): Record<string, string> | null {
  const p = pattern.split('/');
  const a = path.split('/');
  if (p.length !== a.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < p.length; i++) {
    if (p[i].startsWith(':')) {
      if (a[i] === '') return null;
      params[p[i].slice(1)] = decodeURIComponent(a[i]);
    } else if (p[i] !== a[i]) return null;
  }
  return params;
}

export interface InvokeOptions {
  method: GatewayRoute['method'];
  /** Gateway scope: the path after `/_` (with query); project scope: after `/<login>/<slug>`. */
  path: string;
  scope?: 'gateway' | 'project';
  user?: UserProfile | null;
  session?: SessionRecord | null;
  body?: unknown;
  project?: ProjectRecord;
  clientIp?: string;
}

/** Find the route like the core's router (method + path pattern + scope) and run it; HttpError → ApiError answer. */
export async function invokeRoute(routes: GatewayRoute[], o: InvokeOptions): Promise<RouteAnswer> {
  const scope = o.scope ?? 'gateway';
  const url = new URL(`http://halugraph.test${o.path}`);
  let route: GatewayRoute | undefined;
  let params: Record<string, string> = {};
  for (const r of routes) {
    if (r.scope !== scope || r.method !== o.method) continue;
    const m = matchPath(r.path, url.pathname);
    if (m) {
      route = r;
      params = m;
      break;
    }
  }
  const { res, done } = recordingResponse();
  if (!route) {
    sendHttpError(res, new HttpError(404, 'not found'));
    return done;
  }
  const req = Readable.from([]) as unknown as IncomingMessage;
  (req as { method?: string }).method = o.method;
  (req as { headers?: Record<string, string> }).headers = {};
  try {
    await route.handle({
      req,
      res,
      url,
      requestId: 'req-1',
      clientIp: o.clientIp ?? '203.0.113.9',
      session: o.session ?? (o.user ? session(o.user.id) : null),
      user: o.user ?? null,
      body: o.body,
      params,
      project: o.project,
    });
  } catch (e) {
    if (e instanceof HttpError) sendHttpError(res, e);
    else sendHttpError(res, new HttpError(500, `unexpected: ${(e as Error).message}`));
  }
  return done;
}

/** Routes of a module as "METHOD scope path" strings (for table tests). */
export function routeKeys(routes: GatewayRoute[]): string[] {
  return routes.map((r) => `${r.method} ${r.scope} ${r.path} ${r.auth}`);
}

export interface FakeDepsOptions {
  config?: CloudConfig;
  clock?: ManualClock;
  users?: UserProfile[];
  admins?: number[];
}

export type FakeDeps = GatewayDeps & {
  config: CloudConfig;
  clock: ManualClock;
  users: ReturnType<typeof memoryUserStore>;
  audit: ReturnType<typeof memoryAudit>;
  tokens: ReturnType<typeof memoryTokens>;
  github: ReturnType<typeof fakeGithubApi>;
  sessions: ReturnType<typeof fakeSessions>;
  wsd: FakeWsd;
  logs: string[];
};

/** Deps without `workspaces` / `operations` (the caller adds the real or a fake manager and store). */
export function fakeDeps(o: FakeDepsOptions = {}): Omit<FakeDeps, 'workspaces' | 'operations'> {
  const config = o.config ?? testConfig();
  const logs: string[] = [];
  return {
    config,
    secrets: { githubClientSecret: 'secret', sessionKey: new Uint8Array(32) },
    clock: o.clock ?? manualClock(),
    acl: fakeAcl(config, { admins: o.admins }),
    users: memoryUserStore(o.users ?? []),
    sessions: fakeSessions(),
    tokens: memoryTokens(),
    github: fakeGithubApi(),
    audit: memoryAudit(),
    rate: { take: () => ({ ok: true }) },
    wsd: fakeWsd(config.version),
    log: (line: string) => logs.push(line),
    logs,
  };
}
