import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Writable } from 'node:stream';
import type { GitOperation } from '../../shared/api';
import type { ProjectRecord } from '../contracts';
import { FakeHttpFailure, fakeDeps, fakeSupervisor, invokeRoute, profile, session, type FakeSupervisor } from '../testing/serviceFakes';
import { checkPullResult, checkRemoteInfo, gitRoutes, limitBytes } from './gitRoutes';
import { createOperationStore } from './operations';
import { createWorkspaceManager } from './workspaces';

const GIB = 1024 ** 3;
const skipWin = process.platform === 'win32';
const SHA_A = 'a'.repeat(40);
const SHA_C = 'c'.repeat(40);

const TARGET = { installationId: 5, repoId: 50, fullName: 'alice/synth' };
const rec = (id: string, slug: string, extra: Partial<ProjectRecord> = {}): ProjectRecord => ({ id, slug, previewId: 'abcdefghijklmnop', createdAt: '2026-09-01T00:00:00.000Z', ...extra });

function setup(o: { target?: boolean; token?: boolean; supervisor?: FakeSupervisor } = {}) {
  const projects = [rec('aaaaaaaaaaaa', 'synth', o.target === false ? {} : { target: TARGET }), rec('bbbbbbbbbbbb', 'other', { target: { ...TARGET, repoId: 51, fullName: 'alice/other' } })];
  const base = fakeDeps({ users: [profile(1, 'alice', 1, projects), profile(2, 'bob')] });
  const supervisor = o.supervisor ?? fakeSupervisor({ synth: {}, other: {} });
  const operations = createOperationStore(base.clock);
  const workspaces = createWorkspaceManager({
    config: base.config,
    clock: base.clock,
    wsd: base.wsd,
    users: base.users,
    audit: base.audit,
    log: base.log,
    acl: base.acl,
    operations,
    supervisorClient: () => supervisor,
    hostProbe: { memAvailableBytes: async () => 20 * GIB, diskFreeBytes: async () => 500 * GIB, loadAvg: () => [0, 0, 0] },
    pollIntervalMs: 0,
    readyTimeoutMs: 200,
    readyPollMs: 10,
  });
  const deps = { ...base, workspaces, operations };
  if (o.token !== false) deps.tokens.set(session(1).publicId, 'gho_user', 0);
  const routes = gitRoutes(deps);
  const user = async (id = 1) => (await base.users.get(id))!;
  const call = async (method: 'GET' | 'POST', path: string, body?: unknown, slug = 'synth') => {
    const u = await user();
    const project = Object.values(u.projects).find((p) => p.slug === slug)!;
    return invokeRoute(routes, { method, path, scope: 'project', user: u, project, body });
  };
  const running = async () => {
    workspaces.start(await user());
    await vi.waitFor(() => expect(workspaces.status(1).status).toBe('running'));
  };
  const opDone = async (id: string) => {
    await vi.waitFor(() => expect(operations.get(id, 1)?.state).not.toBe('running'), { timeout: 3000 });
    return operations.get(id, 1) as GitOperation;
  };
  return { deps, routes, supervisor, workspaces, operations, call, user, running, opDone };
}

/** The audit line with the result of a push / pull (each also has a start line, reason "started"). */
function resultLine(t: ReturnType<typeof setup>, event: 'push' | 'pull') {
  return t.deps.audit.entries.filter((a) => a.event === event && a.reason !== 'started').at(-1);
}

describe('untrusted git answers', () => {
  const good = { branch: 'main', head: SHA_A, repoRoot: '/home/artist/projects/synth', nested: false, remote: 'evil', url: 'https://x@evil', upstream: 'github/main', ahead: 2, behind: 1, uncommitted: 0 };
  it('keeps only the checked fields and the gateway’s own tracking ref', () => {
    expect(checkRemoteInfo(good)).toEqual({ branch: 'main', head: SHA_A, repoRoot: '/home/artist/projects/synth', nested: false, upstream: 'github/main', ahead: 2, behind: 1, uncommitted: 0 });
    for (const conversation of [true, false]) expect(checkRemoteInfo({ ...good, conversation })).toMatchObject({ conversation });
    expect(checkRemoteInfo({ ...good, conversation: 'yes' })).not.toHaveProperty('conversation');
    expect(checkRemoteInfo({ ...good, upstream: 'origin/main' })).toMatchObject({ upstream: null, ahead: null, behind: null });
  });
  it.each([
    null,
    [],
    { ...good, head: 'zz' },
    { ...good, nested: 'no' },
    { ...good, ahead: -1 },
    { ...good, uncommitted: 1.5 },
    { ...good, branch: 7 },
    { ...good, repoRoot: 'x'.repeat(5000) },
  ])('refuses %j', (v) => {
    expect(checkRemoteInfo(v)).toBeNull();
  });
  it('checks pull results', () => {
    expect(checkPullResult({ merged: true, fastForward: false, head: SHA_A, extra: 1 })).toEqual({ merged: true, fastForward: false, head: SHA_A });
    expect(checkPullResult({ merged: true, fastForward: false, head: 'HEAD' })).toBeNull();
    expect(checkPullResult('x')).toBeNull();
  });
  it('cuts a bundle stream beyond the limit', async () => {
    const sink = new Writable({ write: (_c, _e, cb) => cb() });
    await expect(pipeline(Readable.from([Buffer.alloc(6), Buffer.alloc(6)]), limitBytes(10), sink)).rejects.toThrow('larger than 10 bytes');
    const ok = new Writable({ write: (_c, _e, cb) => cb() });
    await expect(pipeline(Readable.from([Buffer.alloc(5), Buffer.alloc(5)]), limitBytes(10), ok)).resolves.toBeUndefined();
  });
});

describe.skipIf(skipWin)('GET /api/git/remote in the cloud — cloud mode is Linux-only (spec §13)', () => {
  it('serves the project-scope git routes', () => {
    const { routes } = setup();
    expect(routes.map((r) => `${r.method} ${r.path} ${r.scope} ${r.auth}`)).toEqual([
      'GET /api/git/remote project user',
      'POST /api/git/remote project user',
      'POST /api/git/push project user',
      'POST /api/git/pull project user',
      'GET /api/git/operations/:id project user',
    ]);
  });

  it('starts the workspace first (503 starting)', async () => {
    const t = setup();
    const r = await t.call('GET', '/api/git/remote');
    expect(r.status).toBe(503);
    expect(r.headers['retry-after']).toBe('2');
  });

  it('answers the supervisor’s info with the GitHub block, never the workspace’s remote or URL', async () => {
    const t = setup();
    await t.running();
    t.supervisor.hooks.git = async () => ({
      branch: 'main',
      head: SHA_A,
      repoRoot: '/home/artist/projects/synth',
      nested: false,
      remote: 'evil',
      url: 'https://token@evil.test/x',
      upstream: 'github/main',
      ahead: 3,
      behind: 0,
      uncommitted: 2,
      lastPush: { pushed: true, remote: 'x', branch: 'main', from: null, to: SHA_A, at: '2026-01-01T00:00:00.000Z' },
    });
    const r = await t.call('GET', '/api/git/remote');
    expect(r.status).toBe(200);
    expect(r.json).toEqual({
      branch: 'main',
      head: SHA_A,
      repoRoot: '/home/artist/projects/synth',
      nested: false,
      remote: 'github',
      url: 'https://github.test/alice/synth',
      upstream: 'github/main',
      ahead: 3,
      behind: 0,
      uncommitted: 2,
      github: { target: { owner: 'alice', repo: 'synth', htmlUrl: 'https://github.test/alice/synth' }, authorized: true, targetUrl: 'https://halugraph.test/alice/?target=synth' },
    });
  });

  it('offers the re-authorization and the dashboard without token or target', async () => {
    const t = setup({ token: false, target: false });
    await t.running();
    const r = await t.call('GET', '/api/git/remote');
    expect(r.json).toMatchObject({
      remote: null,
      url: null,
      github: { target: null, authorized: false, authorizeUrl: '/_/auth/login?return=%2Falice%2Fsynth%2F', targetUrl: 'https://halugraph.test/alice/?target=synth' },
    });
  });

  it('answers 502 for a malformed workspace answer', async () => {
    const t = setup();
    await t.running();
    t.supervisor.hooks.git = async () => ({ branch: 'main', head: 'not a sha' });
    expect((await t.call('GET', '/api/git/remote')).status).toBe(502);
    t.supervisor.hooks.git = async () => {
      throw new Error('ECONNRESET');
    };
    expect((await t.call('GET', '/api/git/remote')).json.error).toBe('the workspace sent an invalid answer');
  });

  it('refuses adding a remote in the cloud (no-target)', async () => {
    const t = setup();
    const r = await t.call('POST', '/api/git/remote', { url: 'https://example.test/x.git' });
    expect(r.status).toBe(409);
    expect(r.json.code).toBe('no-target');
  });
});

describe.skipIf(skipWin)('POST /api/git/push in the cloud — cloud mode is Linux-only (spec §13)', () => {
  it('needs the user token (auth-required) and a target (no-target)', async () => {
    const noToken = setup({ token: false });
    let r = await noToken.call('POST', '/api/git/push', {});
    expect(r.status).toBe(409);
    expect(r.json).toMatchObject({ code: 'auth-required' });
    expect(r.json.hint).toContain('/_/auth/login?return=%2Falice%2Fsynth%2F');
    const noTarget = setup({ target: false });
    r = await noTarget.call('POST', '/api/git/push', {});
    expect(r.json.code).toBe('no-target');
    // the dashboard deep link that opens this project's target picker (spec §13.8)
    expect(r.json.hint).toContain('https://halugraph.test/alice/?target=synth');
  });

  it.each(['x:main', '+main', '-f', 'a..b', 'refs/../x', 'a b', 'HEAD', 'x'.repeat(201)])('refuses the branch %j from the workspace', async (branch) => {
    const t = setup();
    await t.running();
    t.supervisor.hooks.git = async () => ({ branch, head: SHA_A, repoRoot: '/r', nested: false, remote: null, url: null, upstream: null, ahead: null, behind: null, uncommitted: 0 });
    const r = await t.call('POST', '/api/git/push', {});
    expect(r.status).toBe(409);
    expect(r.json.code).toBe('failed');
    expect(t.deps.wsd.jobs).toHaveLength(0);
    expect(t.supervisor.calls.some((c) => c.method === 'bundle')).toBe(false);
  });

  it('refuses a detached HEAD and an empty repository', async () => {
    const t = setup();
    await t.running();
    t.supervisor.hooks.git = async () => ({ branch: null, head: SHA_A, repoRoot: '/r', nested: false, remote: null, url: null, upstream: null, ahead: null, behind: null, uncommitted: 0 });
    expect((await t.call('POST', '/api/git/push', {})).json.code).toBe('detached-head');
    t.supervisor.hooks.git = async () => ({ branch: 'main', head: null, repoRoot: '/r', nested: false, remote: null, url: null, upstream: null, ahead: null, behind: null, uncommitted: 0 });
    expect((await t.call('POST', '/api/git/push', {})).json.code).toBe('nothing-to-push');
    expect((await t.call('POST', '/api/git/push', { asNewBranch: 'yes' })).status).toBe(400);
  });

  it('pushes the bundle through a wsd job with the session token, then sets the tracking ref', async () => {
    const t = setup();
    await t.running();
    const r = await t.call('POST', '/api/git/push', {});
    expect(r.status).toBe(202);
    expect(r.json).toMatchObject({ kind: 'push', state: 'running' });
    const op = await t.opDone(r.json.id);
    expect(op).toMatchObject({
      state: 'done',
      result: { pushed: true, remote: 'github', branch: 'main', from: null, to: SHA_C, url: 'https://github.test/alice/synth/tree/main' },
    });
    expect(t.deps.wsd.jobs).toEqual([
      { r: { user: 1, seq: 1, kind: 'push', installationId: 5, repoId: 50, fullName: 'alice/synth', branch: 'main', userToken: 'gho_user' }, input: Buffer.from('bundle of synth main') },
    ]);
    expect(t.supervisor.tracking).toEqual([{ slug: 'synth', branch: 'main', sha: SHA_C }]);
    expect(resultLine(t, 'push')).toMatchObject({ result: 'ok', target: 'alice/synth#main', reason: `(new) → ${SHA_C}` });
    // the gateway's own last push shows in the remote info, and the operation is readable from this project only
    expect((await t.call('GET', '/api/git/remote')).json.lastPush).toMatchObject({ pushed: true, to: SHA_C, at: '2026-10-01T10:00:00.000Z' });
    expect((await t.call('GET', `/api/git/operations/${r.json.id}`)).json.state).toBe('done');
    expect((await t.call('GET', `/api/git/operations/${r.json.id}`, undefined, 'other')).status).toBe(404);
    // and the token never appears in what the browser or the audit log gets
    expect(JSON.stringify(op)).not.toContain('gho_user');
    expect(JSON.stringify(t.deps.audit.entries)).not.toContain('gho_user');
  });

  it('pushes as a new branch halugraph/<yyyymmdd-hhmm>', async () => {
    const t = setup();
    await t.running();
    const r = await t.call('POST', '/api/git/push', { asNewBranch: true });
    const op = await t.opDone(r.json.id);
    expect(op.result).toMatchObject({ branch: 'halugraph/20261001-1000', url: 'https://github.test/alice/synth/tree/halugraph/20261001-1000' });
    // the bundle is the current branch; the job pushes it under the new name
    expect(t.deps.wsd.jobs[0].r).toMatchObject({ branch: 'halugraph/20261001-1000', sourceBranch: 'main' });
    expect(t.supervisor.calls.find((c) => c.method === 'bundle')?.args).toEqual(['synth', 'main']);
    expect(t.supervisor.tracking).toEqual([{ slug: 'synth', branch: 'halugraph/20261001-1000', sha: SHA_C }]);
  });

  it('reports up to date when the remote already had the commit', async () => {
    const t = setup();
    await t.running();
    t.deps.wsd.hooks.job = async () => ({ outcome: { ok: true, old: SHA_C, new: SHA_C } });
    const op = await t.opDone((await t.call('POST', '/api/git/push', {})).json.id);
    expect(op.result).toMatchObject({ pushed: false, from: SHA_C, to: SHA_C });
  });

  it('turns a rejected push into rejected (offering pull and merge or a new branch)', async () => {
    const t = setup();
    await t.running();
    t.deps.wsd.hooks.job = async () => ({ outcome: { ok: false, rejected: true, old: SHA_A } });
    const op = await t.opDone((await t.call('POST', '/api/git/push', {})).json.id);
    expect(op).toMatchObject({ state: 'failed', error: { code: 'rejected', hint: 'Pull and merge, or push as a new branch.' } });
    expect(t.supervisor.tracking).toHaveLength(0);
    expect(resultLine(t, 'push')).toMatchObject({ result: 'refused', reason: 'rejected' });
  });

  it('unbinds a target whose repository is gone, and drops a token wsd found expired', async () => {
    const t = setup();
    await t.running();
    t.deps.wsd.hooks.job = async () => ({ outcome: { ok: false, code: 'repo-missing' } });
    expect(await t.opDone((await t.call('POST', '/api/git/push', {})).json.id)).toMatchObject({ error: { code: 'repo-missing' } });
    expect((await t.user()).projects.aaaaaaaaaaaa.target).toBeUndefined();
    expect(t.deps.audit.entries.some((a) => a.event === 'target-unbound' && a.reason === 'repo-missing')).toBe(true);
    const u = setup();
    await u.running();
    u.deps.wsd.hooks.job = async () => ({ outcome: { ok: false, code: 'auth-failed' } });
    expect(await u.opDone((await u.call('POST', '/api/git/push', {})).json.id)).toMatchObject({ error: { code: 'auth-required' } });
    expect(u.deps.tokens.get(session(1).publicId)).toBeNull();
  });

  it('refuses a malformed job result and never sets a tracking ref from it', async () => {
    const t = setup();
    await t.running();
    t.deps.wsd.hooks.job = async () => ({ outcome: { ok: true, old: null, new: 'refs/heads/x' } });
    expect(await t.opDone((await t.call('POST', '/api/git/push', {})).json.id)).toMatchObject({ state: 'failed', error: { code: 'failed' } });
    expect(t.supervisor.tracking).toHaveLength(0);
  });

  it('runs one git operation per project and one transfer per user', async () => {
    const t = setup();
    await t.running();
    let release!: () => void;
    t.deps.wsd.hooks.job = () =>
      new Promise((resolve) => {
        release = () => resolve({ outcome: { ok: true, old: null, new: SHA_C } });
      });
    const first = await t.call('POST', '/api/git/push', {});
    expect(first.status).toBe(202);
    const again = await t.call('POST', '/api/git/push', {});
    expect(again.json).toMatchObject({ code: 'busy', error: 'another push or pull of this project is running' });
    const pullToo = await t.call('POST', '/api/git/pull', {});
    expect(pullToo.json).toMatchObject({ code: 'busy', error: 'another push or pull of this project is running' });
    const other = await t.call('POST', '/api/git/push', {}, 'other');
    expect(other.json).toMatchObject({ code: 'busy', error: 'another push, pull or import of yours is running' });
    await vi.waitFor(() => expect(t.deps.wsd.jobs).toHaveLength(1));
    release();
    await t.opDone(first.json.id);
    expect((await t.call('POST', '/api/git/push', {}, 'other')).status).toBe(202);
  });

  it('fails with timeout after 10 minutes and frees the project', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const t = setup();
      t.workspaces.start(await t.user());
      await vi.advanceTimersByTimeAsync(50);
      expect(t.workspaces.status(1).status).toBe('running');
      t.deps.wsd.hooks.job = (_r, _input, signal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('aborted')));
        });
      const r = await t.call('POST', '/api/git/push', {});
      await vi.advanceTimersByTimeAsync(10 * 60_000 - 1);
      expect(t.operations.get(r.json.id, 1)?.state).toBe('running');
      await vi.advanceTimersByTimeAsync(1);
      expect(t.operations.get(r.json.id, 1)).toMatchObject({ state: 'failed', error: { code: 'timeout' } });
      // the project is free again
      t.deps.wsd.hooks.job = undefined;
      expect((await t.call('POST', '/api/git/push', {})).status).toBe(202);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe.skipIf(skipWin)('push and pull: audit and cancellation (spec §13.10, §13.3) — cloud mode is Linux-only (spec §13)', () => {
  it('writes the start of a push or pull before it begins, and refuses it (503) when that line cannot be written', async () => {
    const t = setup();
    await t.running();
    t.deps.audit.failIf = (e) => e.reason === 'started';
    for (const kind of ['push', 'pull'] as const) {
      const r = await t.call('POST', `/api/git/${kind}`, {});
      expect(r.status, kind).toBe(503);
      expect(r.json.error).toMatch(/cannot record/);
    }
    expect(t.deps.wsd.jobs).toHaveLength(0);
    expect(t.supervisor.calls.some((c) => c.method === 'bundle')).toBe(false);
    // nothing is left held: the next push goes ahead, its start written before the job
    t.deps.audit.failIf = null;
    let startSeenByJob = false;
    t.deps.wsd.hooks.job = async () => {
      startSeenByJob = t.deps.audit.entries.some((a) => a.event === 'push' && a.reason === 'started');
      return { outcome: { ok: true, old: null, new: SHA_C } };
    };
    const ok = await t.call('POST', '/api/git/push', {});
    expect(ok.status).toBe(202);
    await t.opDone(ok.json.id);
    expect(startSeenByJob).toBe(true);
    expect(t.deps.audit.entries.filter((a) => a.event === 'push').map((a) => [a.result, a.reason])).toEqual([
      ['ok', 'started'],
      ['ok', `(new) → ${SHA_C}`],
    ]);
  });

  it('a result line that cannot be written goes to the journal; the push itself is done', async () => {
    const t = setup();
    await t.running();
    t.deps.audit.failIf = (e) => e.event === 'push' && e.reason !== 'started';
    const op = await t.opDone((await t.call('POST', '/api/git/push', {})).json.id);
    expect(op.state).toBe('done');
    await vi.waitFor(() => expect(t.deps.logs.some((l) => /audit log could not be written \(push\)/.test(l))).toBe(true));
  });

  it.each(['push', 'pull'] as const)('stopping the workspace (or a revocation) cancels a running %s', async (kind) => {
    const t = setup();
    await t.running();
    let aborted = false;
    t.deps.wsd.hooks.job = (_r, _input, signal) =>
      new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => {
          aborted = true;
          reject(new Error('aborted'));
        });
      });
    const r = await t.call('POST', `/api/git/${kind}`, {});
    expect(r.status).toBe(202);
    await vi.waitFor(() => expect(t.deps.wsd.jobs).toHaveLength(1));
    await t.workspaces.stop(1, 'acl');
    expect(t.operations.get(r.json.id, 1)).toMatchObject({ state: 'failed', error: { code: 'failed', message: expect.stringMatching(/cancelled/) } });
    await vi.waitFor(() => expect(aborted).toBe(true));
    await vi.waitFor(() => expect(resultLine(t, kind)).toMatchObject({ result: 'failed', reason: 'cancelled' }));
    // the project and the user's job slot are free again
    t.deps.wsd.hooks.job = undefined;
    t.deps.clock.advance(20_000);
    await t.running();
    await vi.waitFor(async () => expect((await t.call('POST', `/api/git/${kind}`, {})).status).toBe(202));
  });
});

describe.skipIf(skipWin)('POST /api/git/pull in the cloud — cloud mode is Linux-only (spec §13)', () => {
  it('fetches through a wsd job and hands the bundle to the supervisor', async () => {
    const t = setup();
    await t.running();
    const r = await t.call('POST', '/api/git/pull', { bundle: '/etc/passwd', branch: 'x' });
    expect(r.status).toBe(202);
    const op = await t.opDone(r.json.id);
    expect(op).toMatchObject({ kind: 'pull', state: 'done', result: { merged: true, fastForward: true, head: 'b'.repeat(40) } });
    expect(t.deps.wsd.jobs).toEqual([{ r: { user: 1, seq: 1, kind: 'pull', installationId: 5, repoId: 50, fullName: 'alice/synth', branch: 'main', userToken: 'gho_user' }, input: null }]);
    // the browser's bundle / branch are ignored: the gateway's job and the current branch decide
    expect(t.supervisor.pulled).toEqual([{ slug: 'synth', branch: 'main', bytes: Buffer.from('remote bundle') }]);
    expect(resultLine(t, 'pull')).toMatchObject({ result: 'ok' });
  });

  it('leaves "dirty" to the project server (untracked files do not count, spec §5.4): uncommitted files are no refusal of the gateway', async () => {
    const t = setup();
    await t.running();
    // an untracked scratch file counts in GitRemoteInfo.uncommitted, but a local pull would merge
    t.supervisor.hooks.git = async () => ({ branch: 'main', head: SHA_A, repoRoot: '/r', nested: false, remote: null, url: null, upstream: null, ahead: null, behind: null, uncommitted: 1 });
    const r = await t.call('POST', '/api/git/pull', {});
    expect(r.status).toBe(202);
    expect(await t.opDone(r.json.id)).toMatchObject({ state: 'done', result: { merged: true } });
    expect(t.supervisor.pulled).toHaveLength(1);
    // tracked changes: the project server's own `dirty` comes back as the operation's failure
    t.supervisor.hooks.pull = async () => {
      throw new FakeHttpFailure(409, 'this project has uncommitted changes', 'dirty');
    };
    t.deps.clock.advance(20_000);
    const r2 = await t.call('POST', '/api/git/pull', {});
    expect(r2.status).toBe(202);
    expect(await t.opDone(r2.json.id)).toMatchObject({ state: 'failed', error: { code: 'dirty' } });
  });

  it('answers 507 when the workspace is full, before any job', async () => {
    const t = setup();
    await t.running();
    t.deps.wsd.usageOf.set(1, { bytesUsed: 99, bytesTotal: 100, inodesUsed: 0, inodesTotal: 0 });
    await t.workspaces.tick();
    const r = await t.call('POST', '/api/git/pull', {});
    expect(r.status).toBe(507);
    expect(t.deps.wsd.jobs).toHaveLength(0);
  });

  it('passes merge conflicts and malformed results on as failures', async () => {
    const t = setup();
    await t.running();
    t.supervisor.hooks.pull = async () => {
      throw new FakeHttpFailure(409, 'conflict', 'merge-conflict');
    };
    expect(await t.opDone((await t.call('POST', '/api/git/pull', {})).json.id)).toMatchObject({ state: 'failed', error: { code: 'merge-conflict' } });
    t.supervisor.hooks.pull = async () => ({ merged: 'yes' });
    expect(await t.opDone((await t.call('POST', '/api/git/pull', {})).json.id)).toMatchObject({ state: 'failed', error: { code: 'failed' } });
    t.deps.wsd.hooks.job = async () => ({ outcome: { ok: false, code: 'no-remote' } });
    expect(await t.opDone((await t.call('POST', '/api/git/pull', {})).json.id)).toMatchObject({ error: { code: 'no-remote', message: 'GitHub has no branch main yet' } });
  });
});

