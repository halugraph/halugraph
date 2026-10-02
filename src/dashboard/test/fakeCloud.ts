/**
 * An in-memory gateway for the dashboard's jsdom tests: every `CloudApi` method is a `vi.fn` over a small model
 * (projects, sessions, repositories, operations, the admin overview and audit log). `failNext(method, error)`
 * makes the next call of a method reject. Operations finish after `opPolls` polls.
 */
import type {
  AdminOverviewResponse,
  AuditEntry,
  CloudMeResponse,
  CloudOperation,
  CloudProject,
  CloudSessionInfo,
  GithubReposResponse,
} from '../../shared/cloudApi';
import type { Mock } from 'vitest';
import type { CloudUsage } from '../../shared/types';
import { usageLevel } from '../../shared/cloudNames';
import { CloudApiError, type CloudApi } from '../api';
import type { DashEnv } from '../env';

const GB = 1024 ** 3;

export function makeUsage(ratio: number, quotaGb = 50): CloudUsage {
  return { usedBytes: Math.round(ratio * quotaGb * GB), quotaBytes: quotaGb * GB, ratio, level: usageLevel(ratio), measuredAt: '2026-10-01T11:59:00Z' };
}

export function makeProject(slug: string, extra: Partial<CloudProject> = {}): CloudProject {
  return {
    id: `id-${slug}`,
    slug,
    name: slug,
    createdAt: '2026-09-01T10:00:00Z',
    url: `https://halugraph.com/alice/${slug}/`,
    previewBaseUrl: `https://${'abcdefghijklmnop'}.halugraph-preview.com/preview/`,
    running: false,
    sizeBytes: 120 * 1024 ** 2,
    compilesBytes: 30 * 1024 ** 2,
    ...extra,
  };
}

export function makeMe(extra: Partial<CloudMeResponse> = {}): CloudMeResponse {
  return {
    user: {
      id: 1001,
      login: 'alice',
      name: 'Alice',
      role: 'user',
      limits: { quotaBytes: 50 * GB, cpus: 4, memoryBytes: 6 * GB, pids: 2048, maxProjects: 20, maxRunningProjects: 4, maxAttachmentBytes: 50 * 1024 ** 2 },
    },
    workspace: { status: 'running', since: '2026-10-01T11:00:00Z', version: '0.1.0' },
    usage: makeUsage(0.25),
    projects: [makeProject('my-synth', { running: true, target: { owner: 'alice', repo: 'my-synth', htmlUrl: 'https://github.com/alice/my-synth' } }), makeProject('ideas')],
    trashBytes: 200 * 1024 ** 2,
    githubAuthorized: true,
    githubInstallUrl: 'https://github.com/apps/halugraph/installations/new',
    notices: [],
    ...extra,
  };
}

export function makeSessions(): CloudSessionInfo[] {
  return [
    { id: 's-this', createdAt: '2026-10-01T09:00:00Z', lastUsedAt: '2026-10-01T11:59:30Z', expiresAt: '2026-10-04T11:59:30Z', ip: '203.0.113.7', country: 'GR', userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/140.0', current: true },
    { id: 's-phone', createdAt: '2026-09-28T09:00:00Z', lastUsedAt: '2026-09-30T20:00:00Z', expiresAt: '2026-10-03T20:00:00Z', ip: '198.51.100.4', country: 'DE', userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) Safari/604.1', current: false },
  ];
}

export function makeRepos(): GithubReposResponse['repos'] {
  return [
    { id: 501, installationId: 77, owner: 'alice', repo: 'my-synth', private: true, htmlUrl: 'https://github.com/alice/my-synth' },
    { id: 502, installationId: 77, owner: 'alice', repo: 'Drum_Machine', private: false, htmlUrl: 'https://github.com/alice/Drum_Machine' },
  ];
}

export function makeOverview(): AdminOverviewResponse {
  return {
    users: [
      { id: 1001, login: 'alice', role: 'admin', inAcl: true, workspace: { status: 'running', since: '2026-10-01T11:00:00Z', version: '0.1.0' }, usage: makeUsage(0.25), projects: 2, lastLoginAt: '2026-10-01T09:00:00Z' },
      { id: 1002, login: 'bob', role: 'user', inAcl: true, workspace: { status: 'stopped', since: '2026-09-30T11:00:00Z', reason: 'idle' }, usage: makeUsage(0.9), projects: 7, lastLoginAt: '2026-09-29T09:00:00Z' },
      { id: 1003, login: 'carol', role: 'user', inAcl: false, workspace: { status: 'stopped', since: '2026-09-20T11:00:00Z', reason: 'acl' }, usage: null, projects: 0 },
    ],
    acl: { ok: true, path: '/etc/halugraph/acl.yaml', loadedAt: '2026-10-01T08:00:00Z', sha256: 'ab'.repeat(32), users: 2 },
    host: { diskFreeBytes: 820 * GB, memAvailableBytes: 18 * GB, loadAvg: [1.25, 0.8, 0.5], runningWorkspaces: 1, allocatedBytes: 100 * GB, budgetBytes: 600 * GB },
  };
}

export function makeAudit(n: number): AuditEntry[] {
  const out: AuditEntry[] = [];
  for (let i = 0; i < n; i++) {
    out.push({
      ts: new Date(Date.parse('2026-10-01T12:00:00Z') - i * 60_000).toISOString(),
      event: i % 2 === 0 ? 'login.succeeded' : 'workspace.started',
      actor: { id: 1001, login: 'alice' },
      ip: '203.0.113.7',
      target: i % 2 === 0 ? undefined : 'alice',
      result: 'ok',
      prev: 'f'.repeat(64),
    });
  }
  return out;
}

type Methods = keyof CloudApi;

export interface FakeCloud {
  api: { [K in Methods]: Mock<CloudApi[K]> };
  state: {
    me: CloudMeResponse;
    sessions: CloudSessionInfo[];
    repos: GithubReposResponse['repos'];
    overview: AdminOverviewResponse;
    audit: AuditEntry[];
    auditPageSize: number;
    /** *(auth: password)* login → password of `passwordSignIn`. */
    passwords: Record<string, string>;
  };
  failNext(method: Methods, error: Error): void;
  /** Polls before an operation is done. */
  opPolls: number;
}

let previewCounter = 0;

export function makeFakeCloud(init: { me?: CloudMeResponse; sessions?: CloudSessionInfo[]; repos?: GithubReposResponse['repos'] } = {}): FakeCloud {
  const state: FakeCloud['state'] = {
    me: init.me ?? makeMe(),
    sessions: init.sessions ?? makeSessions(),
    repos: init.repos ?? makeRepos(),
    overview: makeOverview(),
    audit: makeAudit(7),
    auditPageSize: 3,
    passwords: { alice: 'alice-demo', bob: 'bob-demo' },
  };
  const failures = new Map<Methods, Error>();
  const ops = new Map<string, { op: CloudOperation; polls: number; finish: () => CloudOperation }>();
  let opCounter = 0;
  const fake = { opPolls: 1 } as FakeCloud;
  const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
  const findProject = (slug: string) => {
    const p = state.me.projects.find((x) => x.slug === slug);
    if (!p) throw new CloudApiError(404, `no project ${slug}`);
    return p;
  };
  const startOp = (kind: CloudOperation['kind'], finish: () => Partial<CloudOperation>): CloudOperation => {
    const op: CloudOperation = { id: `op${++opCounter}`, kind, state: 'running', startedAt: '2026-10-01T12:00:00Z', progress: 'Starting…' };
    ops.set(op.id, { op, polls: 0, finish: () => ({ ...op, state: 'done', endedAt: '2026-10-01T12:00:05Z', progress: undefined, ...finish() }) });
    return clone(op);
  };

  const impl: CloudApi = {
    passwordSignIn: async (r) => {
      const login = r.login.toLowerCase();
      if (Object.hasOwn(state.passwords, login) && state.passwords[login] === r.password) return { redirect: r.return ?? `/${login}/` };
      throw new CloudApiError(401, 'Wrong login or password', undefined, 'cloud-password-wrong');
    },
    me: async () => clone(state.me),
    logout: async () => {},
    sessions: async () => ({ sessions: clone(state.sessions) }),
    endSession: async (id) => {
      state.sessions = state.sessions.filter((s) => s.id !== id);
    },
    endAllSessions: async () => {
      state.sessions = [];
    },
    createProject: async (r) => {
      if (state.me.projects.some((p) => p.slug === r.slug)) throw new CloudApiError(409, `a project named ${r.slug} exists`);
      return startOp(r.fromRepoId !== undefined ? 'import' : 'create', () => {
        const repo = state.repos.find((x) => x.id === r.fromRepoId);
        const project = makeProject(r.slug, { name: r.name ?? r.slug, running: false, ...(repo ? { target: { owner: repo.owner, repo: repo.repo, htmlUrl: repo.htmlUrl } } : {}) });
        state.me.projects.push(project);
        return { project };
      });
    },
    renameProject: async (slug, to) => {
      const p = findProject(slug);
      p.slug = to;
      p.url = `https://halugraph.com/alice/${to}/`;
      return clone(p);
    },
    trashProject: async (slug, confirm) => {
      if (confirm !== slug) throw new CloudApiError(400, 'type the project name to confirm');
      findProject(slug);
      state.me.projects = state.me.projects.filter((p) => p.slug !== slug);
    },
    stopProject: async (slug) => {
      findProject(slug).running = false;
    },
    rotatePreview: async (slug) => {
      const p = findProject(slug);
      p.previewBaseUrl = `https://rotated${String(++previewCounter).padStart(9, 'a').replace(/\d/g, 'q')}.halugraph-preview.com/preview/`;
      return clone(p);
    },
    setTarget: async (slug, repoId) => {
      const p = findProject(slug);
      if (repoId === null) delete p.target;
      else {
        const repo = state.repos.find((r) => r.id === repoId);
        if (!repo) throw new CloudApiError(404, 'no such repository');
        p.target = { owner: repo.owner, repo: repo.repo, htmlUrl: repo.htmlUrl };
      }
      return clone(p);
    },
    emptyTrash: async () => {
      state.me.trashBytes = 0;
    },
    stopWorkspace: async () => {
      state.me.workspace = { status: 'stopped', since: '2026-10-01T12:00:00Z', reason: 'user' };
    },
    restartWorkspace: async () =>
      startOp('restart', () => {
        state.me.workspace = { status: 'running', since: '2026-10-01T12:00:05Z', version: '0.2.0' };
        return {};
      }),
    operation: async (id) => {
      const entry = ops.get(id);
      if (!entry) throw new CloudApiError(404, 'no such operation');
      entry.polls++;
      if (entry.polls < fake.opPolls) return clone({ ...entry.op, progress: `Working (${entry.polls})…` });
      const done = entry.finish();
      entry.finish = () => done;
      return clone(done);
    },
    githubRepos: async () => {
      if (!state.me.githubAuthorized) throw new CloudApiError(409, 'GitHub needs your permission again', undefined, 'auth-required');
      return clone(state.repos);
    },
    adminOverview: async () => clone(state.overview),
    adminAudit: async (before) => {
      const start = before === undefined ? 0 : Number(before);
      const entries = state.audit.slice(start, start + state.auditPageSize);
      const nextStart = start + state.auditPageSize;
      return { entries: clone(entries), ...(nextStart < state.audit.length ? { next: String(nextStart) } : {}) };
    },
    adminStopWorkspace: async (id) => {
      const u = state.overview.users.find((x) => x.id === id);
      if (u) u.workspace = { status: 'stopped', since: '2026-10-01T12:00:00Z', reason: 'admin' };
    },
    adminEndSessions: async () => {},
  };

  const api: Record<string, unknown> = {};
  for (const name of Object.keys(impl) as Methods[]) {
    const real = impl[name] as (...a: unknown[]) => Promise<unknown>;
    api[name] = vi.fn(async (...args: unknown[]) => {
      const err = failures.get(name);
      if (err) {
        failures.delete(name);
        throw err;
      }
      return real(...args);
    });
  }
  fake.api = api as FakeCloud['api'];
  fake.state = state;
  fake.failNext = (method, error) => failures.set(method, error);
  return fake;
}

/** A test environment around a fake gateway: navigation and copies are recorded. */
export function makeTestEnv(fake: FakeCloud, extra: Partial<DashEnv> = {}): DashEnv & { navigated: string[]; replaced: string[]; copied: string[] } {
  const navigated: string[] = [];
  const replaced: string[] = [];
  const copied: string[] = [];
  return {
    api: fake.api,
    navigate: (url) => void navigated.push(url),
    replace: (url) => void replaced.push(url),
    location: { pathname: '/alice/', search: '', host: 'halugraph.com' },
    now: () => Date.parse('2026-10-01T12:00:00Z'),
    copy: async (text) => {
      copied.push(text);
      return true;
    },
    pollIntervalMs: 1,
    refreshIntervalMs: 0,
    navigated,
    replaced,
    copied,
    ...extra,
  };
}
