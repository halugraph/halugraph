/**
 * Push, pull and the remote info in the cloud (spec §13.8 "Cloud mode"): the gateway serves
 * `/<login>/<slug>/api/git/*` itself, so the GitHub token never enters a workspace. Same shapes as local mode
 * (`src/server/gitRoutes.ts`): `GitRemoteInfo`, 202 with a bare `GitOperation`, synchronous refusals 409 with a
 * `GitErrorCode`.
 *
 *   GET  /api/git/remote          the supervisor's answer (untrusted, checked) + the GitHub target block
 *   POST /api/git/remote          409 no-target (remotes are bound in the dashboard)
 *   POST /api/git/push            202: branch (isValidBranchName) → supervisor bundle → wsd job push → tracking ref
 *   POST /api/git/pull            202: wsd job pull → its bundle → supervisor pull (the project server merges)
 *   GET  /api/git/operations/:id  this project's operation, owner only
 *
 * Limits: one git operation per project (`busy`), one job per user and `capacity.max_concurrent_jobs` overall
 * (shared with imports, `servicesState`), bundles ≤ 2 GiB, 10 minutes per operation (`timeout`). A target whose
 * installation or push permission is gone (`repo-missing`) is unbound.
 *
 * Audit (spec §13.10): a push / pull writes its start (reason `started`) before it begins — a failed write refuses
 * it (503) — and its result when it ends (a failed write goes to the journal). A stop of the user's workspace, or a
 * revocation, cancels a running push / pull (`operationScope`): the job is aborted, the operation fails.
 */
import { Transform, type Readable, type TransformCallback } from 'node:stream';
import type { GitErrorCode, GitOperation, GitPullResult, GitPushResult, GitRemoteInfo } from '../../shared/api';
import { isValidBranchName, newBranchName } from '../../shared/cloudNames';
import type { GatewayModule, GatewayRoute, JobOutcome, JobRequest, ProjectRecord, RouteContext, SupervisorClient, UserProfile } from '../contracts';
import { auditLater, auditOrRefuse, objectBody, orUnavailable, requireUser, targetView, userTokenOr409 } from './apiRoutes';
import { servicesState } from './operations';
import { HttpError, sendJson } from './respond';
import { usageGate } from './usage';
import { failureOf, operationScopeOf, signInPath, type OperationScope } from './workspaces';
import { siteBrand } from '../siteBrand';

/** Bundles are at most 2 GiB (spec §13.8). */
export const MAX_BUNDLE_BYTES = 2 * 1024 * 1024 * 1024;
/** A push or pull ends after 10 minutes (spec §13.8). */
export const GIT_OPERATION_TIMEOUT_MS = 10 * 60_000;

const GIT_ERROR_CODES: readonly GitErrorCode[] = [
  'no-git',
  'no-remote',
  'no-target',
  'detached-head',
  'nothing-to-push',
  'busy',
  'rejected',
  'auth-required',
  'auth-failed',
  'dirty',
  'merge-conflict',
  'repo-missing',
  'not-a-project',
  'full',
  'timeout',
  'failed',
];

export function asGitErrorCode(v: unknown): GitErrorCode | null {
  return GIT_ERROR_CODES.includes(v as GitErrorCode) ? (v as GitErrorCode) : null;
}

const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export function isSha(v: unknown): v is string {
  return typeof v === 'string' && SHA_RE.test(v);
}

function isCount(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}

/**
 * The supervisor's `GitRemoteInfo` (untrusted) → the fields the gateway passes on, or null when malformed.
 * remote / url / lastPush / github are the gateway's own and are not taken from the answer.
 */
export function checkRemoteInfo(v: unknown): Pick<GitRemoteInfo, 'branch' | 'head' | 'repoRoot' | 'nested' | 'upstream' | 'ahead' | 'behind' | 'uncommitted' | 'conversation'> | null {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  if (o.branch !== null && typeof o.branch !== 'string') return null;
  if (typeof o.branch === 'string' && o.branch.length > 1024) return null;
  if (o.head !== null && !isSha(o.head)) return null;
  if (o.repoRoot !== null && (typeof o.repoRoot !== 'string' || o.repoRoot.length > 4096)) return null;
  if (typeof o.nested !== 'boolean') return null;
  if (o.upstream !== null && o.upstream !== undefined && (typeof o.upstream !== 'string' || o.upstream.length > 1024)) return null;
  if (o.ahead !== null && !isCount(o.ahead)) return null;
  if (o.behind !== null && !isCount(o.behind)) return null;
  if (!isCount(o.uncommitted)) return null;
  // only the gateway's own tracking ref counts: github/<branch>
  const branch = o.branch as string | null;
  const upstream = typeof o.upstream === 'string' && branch !== null && o.upstream === `github/${branch}` ? o.upstream : null;
  return {
    branch,
    head: o.head as string | null,
    repoRoot: o.repoRoot as string | null,
    nested: o.nested,
    upstream,
    ahead: upstream ? (o.ahead as number | null) : null,
    behind: upstream ? (o.behind as number | null) : null,
    uncommitted: o.uncommitted,
    ...(typeof o.conversation === 'boolean' ? { conversation: o.conversation } : {}),
  };
}

export function checkPullResult(v: unknown): GitPullResult | null {
  if (typeof v !== 'object' || v === null) return null;
  const o = v as Record<string, unknown>;
  if (typeof o.merged !== 'boolean' || typeof o.fastForward !== 'boolean' || !isSha(o.head)) return null;
  return { merged: o.merged, fastForward: o.fastForward, head: o.head };
}

/** Passes at most `max` bytes, then fails the stream (a hostile workspace cannot send an endless bundle). */
export function limitBytes(max: number): Transform {
  let seen = 0;
  return new Transform({
    transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback) {
      seen += chunk.length;
      if (seen > max) cb(new Error(`the bundle is larger than ${max} bytes`));
      else cb(null, chunk);
    },
  });
}

function limited(stream: Readable, max: number): Readable {
  const t = limitBytes(max);
  stream.on('error', (e) => t.destroy(e));
  t.on('close', () => {
    if (!stream.destroyed) stream.destroy();
  });
  return stream.pipe(t);
}

function branchUrl(webUrl: string, fullName: string, branch: string): string {
  return `${webUrl.replace(/\/+$/, '')}/${fullName}/tree/${branch.split('/').map(encodeURIComponent).join('/')}`;
}

interface Failure {
  code: GitErrorCode;
  message: string;
  hint?: string;
}

/** The dashboard deep link that opens a project's target picker (spec §13.8 `GitRemoteInfo.github.targetUrl`). */
export function targetPickerUrl(publicUrl: string, login: string, slug: string): string {
  return `${publicUrl.replace(/\/+$/, '')}/${login}/?target=${encodeURIComponent(slug)}`;
}

export const gitRoutes: GatewayModule = (deps) => {
  const { say } = siteBrand(deps.config);
  const state = servicesState(deps);
  const webUrl = deps.config.github.webUrl.replace(/\/+$/, '');
  const pickerUrl = (user: UserProfile, project: ProjectRecord) => targetPickerUrl(deps.config.publicUrl, user.login, project.slug);

  function projectOf(c: RouteContext): { user: UserProfile; project: ProjectRecord; returnPath: string } {
    const { user } = requireUser(c);
    if (!c.project) throw new HttpError(404, 'no such project');
    // the record as stored now (a target bound a moment ago counts)
    const project = user.projects[c.project.id] ?? c.project;
    return { user, project, returnPath: `/${user.login}/${project.slug}/` };
  }

  async function supervisorFor(user: UserProfile, project: ProjectRecord): Promise<SupervisorClient> {
    await orUnavailable(() => deps.workspaces.ensureProject(user, project), say);
    const sup = deps.workspaces.supervisor(user.id);
    if (!sup) throw new HttpError(503, 'your workspace is starting', undefined, 'starting', { 'retry-after': '2' });
    return sup;
  }

  async function remoteInfo(sup: SupervisorClient, slug: string) {
    let raw: unknown;
    try {
      raw = await sup.git(slug);
    } catch (e) {
      deps.log(`gateway: git info of ${slug} failed in the workspace: ${failureOf(e).message}`);
      throw new HttpError(502, 'the workspace sent an invalid answer');
    }
    const info = checkRemoteInfo(raw);
    if (!info) throw new HttpError(502, 'the workspace sent an invalid answer');
    return info;
  }

  function refuse(code: GitErrorCode, message: string, hint?: string): HttpError {
    return new HttpError(409, message, hint, code);
  }

  async function unbindTarget(user: UserProfile, project: ProjectRecord, c: RouteContext) {
    try {
      await deps.users.update(user.id, (p) => {
        const r = p.projects[project.id];
        if (r) delete r.target;
        return p;
      });
      auditLater(deps, user, c, { event: 'target-unbound', target: `${project.slug} (${project.target?.fullName ?? ''})`, result: 'ok', reason: 'repo-missing' });
    } catch (e) {
      deps.log(`gateway: unbinding the target of ${user.login}/${project.slug} failed: ${(e as Error).message}`);
    }
  }

  function outcomeFailure(kind: 'push' | 'pull', o: JobOutcome, branch: string, returnPath: string): Failure {
    if (o.rejected) return { code: 'rejected', message: `GitHub has commits on ${branch} that this project does not have`, hint: 'Pull and merge, or push as a new branch.' };
    const code = asGitErrorCode(o.code) ?? 'failed';
    switch (code) {
      case 'repo-missing':
        return { code, message: 'the repository is no longer available — reconnect it', hint: say('Install the halugraph app on it again and pick it in the dashboard.') };
      case 'auth-required':
      case 'auth-failed':
        return { code: 'auth-required', message: say('halugraph needs your GitHub authorization again'), hint: `Authorize: ${signInPath(returnPath)}` };
      case 'timeout':
        return { code, message: `the ${kind} took longer than 10 minutes` };
      case 'no-remote':
        return { code, message: `GitHub has no branch ${branch} yet`, hint: 'Push first.' };
      default:
        return { code, message: `the ${kind} failed` };
    }
  }

  /** Common checks of push and pull (synchronous refusals, 409 with a GitErrorCode). */
  async function prepare(c: RouteContext, kind: 'push' | 'pull') {
    const { user, project, returnPath } = projectOf(c);
    // a push or pull is the user's own action (spec §13.4 idle: user activity)
    deps.workspaces.noteUserActivity(user.id);
    const token = userTokenOr409(deps, c, returnPath);
    const target = project.target;
    if (!target) throw refuse('no-target', 'no GitHub repository is bound to this project', `Choose one in the dashboard: ${pickerUrl(user, project)}`);
    if (state.gitBusy.has(project.id)) throw refuse('busy', 'another push or pull of this project is running');
    const sup = await supervisorFor(user, project);
    const info = await remoteInfo(sup, project.slug);
    if (info.branch === null) throw refuse('detached-head', `there is no current branch to ${kind} (detached HEAD)`, 'Check out a branch in a terminal.');
    if (!isValidBranchName(info.branch)) throw refuse('failed', say('the current branch has a name halugraph does not push or pull'), 'Rename the branch in a terminal (git branch -m <name>).');
    return { user, project, returnPath, token, target, sup, info };
  }

  function takeSlots(user: UserProfile, project: ProjectRecord): () => void {
    if (state.gitBusy.has(project.id)) throw refuse('busy', 'another push or pull of this project is running');
    const slot = state.jobs.acquire(user.id);
    if (!slot.ok) {
      throw refuse('busy', slot.reason === 'user' ? 'another push, pull or import of yours is running' : say('halugraph is busy with other transfers — try again in a minute'));
    }
    state.gitBusy.add(project.id);
    return () => {
      slot.release();
      state.gitBusy.delete(project.id);
    };
  }

  /**
   * The start line in the audit log (spec §13.10: written before the operation begins; a failed write refuses it with
   * 503 and frees the slots), then the operation, cancelled when the user's workspace is stopped or the user revoked
   * (spec §13.3) while it runs.
   */
  async function startOperation(c: RouteContext, user: UserProfile, project: ProjectRecord, kind: 'push' | 'pull', auditTarget: string, release: () => void) {
    try {
      await auditOrRefuse(deps, c, { event: kind, target: auditTarget, reason: 'started' });
    } catch (e) {
      release();
      throw e;
    }
    const op = deps.operations.create<GitOperation>({ kind, progress: kind === 'push' ? 'Preparing the push…' : 'Fetching from GitHub…' }, user.id);
    state.gitOps.set(op.id, project.id);
    const run: { cancelled: boolean; scope: OperationScope } = {
      cancelled: false,
      scope: operationScopeOf(deps.workspaces, user.id, () => {
        run.cancelled = true;
        fail(op.id, { code: 'failed', message: `the ${kind} was cancelled: your workspace was stopped`, hint: 'Open the project again to start it.' });
      }),
    };
    return { op, run };
  }

  function fail(opId: string, f: Failure) {
    deps.operations.update(opId, { state: 'failed', error: f.hint !== undefined ? { code: f.code, message: f.message, hint: f.hint } : { code: f.code, message: f.message } });
  }

  function errorFailure(e: unknown, kind: 'push' | 'pull', timedOut: boolean): Failure {
    if (timedOut) return { code: 'timeout', message: `the ${kind} took longer than 10 minutes` };
    if (e instanceof HttpError) return { code: asGitErrorCode(e.code) ?? 'failed', message: e.message, ...(e.hint ? { hint: e.hint } : {}) };
    const f = failureOf(e);
    const code = asGitErrorCode(f.code);
    if (code === 'dirty') return { code, message: 'this project has uncommitted changes', hint: 'Save (commit) or discard them, then pull again.' };
    if (code === 'merge-conflict') return { code, message: 'the changes on GitHub conflict with this project — nothing was changed', hint: 'Push as a new branch and merge on GitHub, or resolve it in a terminal.' };
    if (code === 'full' || f.status === 507) return { code: 'full', message: 'your workspace is full' };
    if (code && code !== 'failed') return { code, message: `the ${kind} failed (${code})` };
    deps.log(`gateway: a ${kind} failed: ${f.message}`);
    return { code: 'failed', message: `the ${kind} failed` };
  }

  async function getRemote(c: RouteContext) {
    const { user, project, returnPath } = projectOf(c);
    const sup = await supervisorFor(user, project);
    const info = await remoteInfo(sup, project.slug);
    const target = targetView(deps, project) ?? null;
    const authorized = c.session !== null && deps.tokens.get(c.session.publicId) !== null;
    const body: GitRemoteInfo = {
      ...info,
      remote: target ? 'github' : null,
      url: target ? target.htmlUrl : null,
      github: {
        target,
        authorized,
        ...(authorized ? {} : { authorizeUrl: signInPath(returnPath) }),
        targetUrl: pickerUrl(user, project),
      },
    };
    const last = state.lastPush.get(project.id);
    if (last) body.lastPush = last;
    sendJson(c.res, 200, body);
  }

  async function push(c: RouteContext) {
    const b = objectBody(c);
    if (b.asNewBranch !== undefined && typeof b.asNewBranch !== 'boolean') throw new HttpError(400, 'asNewBranch must be true or false');
    const p = await prepare(c, 'push');
    const { user, project, token, target, sup, info } = p;
    if (info.head === null) throw refuse('nothing-to-push', 'this project has no commits to push', 'Save first.');
    // the bundle carries the current branch; "as a new branch" pushes it under another name on GitHub
    const sourceBranch = info.branch!;
    const branch = b.asNewBranch === true ? newBranchName(new Date(deps.clock.now())) : sourceBranch;
    const release = takeSlots(user, project);
    const auditTarget = `${target.fullName}#${branch}`;
    const { op, run } = await startOperation(c, user, project, 'push', auditTarget, release);
    sendJson(c.res, 202, op);

    void (async () => {
      const abort = new AbortController();
      const onCancel = () => abort.abort();
      run.scope.signal.addEventListener('abort', onCancel);
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        abort.abort();
      }, GIT_OPERATION_TIMEOUT_MS);
      try {
        const bundle = limited(await sup.bundle(project.slug, sourceBranch, abort.signal), MAX_BUNDLE_BYTES);
        deps.operations.update(op.id, { progress: `Pushing ${branch} to ${target.fullName}…` });
        const job: JobRequest = {
          user: user.id,
          seq: user.seq,
          kind: 'push',
          installationId: target.installationId,
          repoId: target.repoId,
          fullName: target.fullName,
          branch,
          userToken: token,
          // the branch inside the bundle when it differs ("Push as a new branch")
          ...(branch !== sourceBranch ? { sourceBranch } : {}),
        };
        const { outcome } = await deps.wsd.job(job, bundle, abort.signal);
        if (!outcome.ok || !isSha(outcome.new) || (outcome.old !== undefined && outcome.old !== null && !isSha(outcome.old))) {
          const f = outcome.ok ? { code: 'failed' as const, message: 'the push failed' } : outcomeFailure('push', outcome, branch, p.returnPath);
          if (f.code === 'repo-missing') await unbindTarget(user, project, c);
          if (f.code === 'auth-required' && c.session) deps.tokens.delete(c.session.publicId);
          fail(op.id, f);
          auditLater(deps, user, c, { event: 'push', target: auditTarget, result: f.code === 'rejected' ? 'refused' : 'failed', reason: run.cancelled ? 'cancelled' : f.code });
          return;
        }
        const from = outcome.old ?? null;
        const result: GitPushResult = { pushed: from !== outcome.new, remote: 'github', branch, from, to: outcome.new, url: branchUrl(webUrl, target.fullName, branch) };
        await sup.setTracking(project.slug, branch, outcome.new).catch((e: unknown) => deps.log(`gateway: setting the tracking ref of ${user.login}/${project.slug} failed: ${failureOf(e).message}`));
        state.lastPush.set(project.id, { ...result, at: new Date(deps.clock.now()).toISOString() });
        deps.operations.update(op.id, { state: 'done', progress: result.pushed ? `Pushed ${branch}` : `${branch} is up to date`, result });
        auditLater(deps, user, c, { event: 'push', target: auditTarget, result: 'ok', reason: `${from ?? '(new)'} → ${outcome.new}` });
      } catch (e) {
        const f = errorFailure(e, 'push', timedOut);
        fail(op.id, f);
        auditLater(deps, user, c, { event: 'push', target: auditTarget, result: 'failed', reason: run.cancelled ? 'cancelled' : f.code });
      } finally {
        clearTimeout(timer);
        run.scope.signal.removeEventListener('abort', onCancel);
        run.scope.done();
        release();
      }
    })();
  }

  async function pull(c: RouteContext) {
    objectBody(c); // the browser never chooses a bundle or a branch (spec §13.8)
    const gate = usageGate(deps.workspaces.usage(c.user?.id ?? -1), deps.workspaces.hostLowOnDisk(), say);
    if (gate) throw gate;
    const p = await prepare(c, 'pull');
    const { user, project, token, target, sup, info } = p;
    // no "dirty" refusal here: `uncommitted` counts untracked files, which a pull ignores (spec §5.4) — the project
    // server's merge decides, and its `dirty` comes back as the operation's failure
    const branch = info.branch!;
    const release = takeSlots(user, project);
    const auditTarget = `${target.fullName}#${branch}`;
    const { op, run } = await startOperation(c, user, project, 'pull', auditTarget, release);
    sendJson(c.res, 202, op);

    void (async () => {
      const abort = new AbortController();
      const onCancel = () => abort.abort();
      run.scope.signal.addEventListener('abort', onCancel);
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        abort.abort();
      }, GIT_OPERATION_TIMEOUT_MS);
      try {
        const { outcome, bundle } = await deps.wsd.job(
          { user: user.id, seq: user.seq, kind: 'pull', installationId: target.installationId, repoId: target.repoId, fullName: target.fullName, branch, userToken: token },
          null,
          abort.signal,
        );
        if (!outcome.ok || !bundle) {
          bundle?.destroy();
          const f = outcome.ok ? { code: 'failed' as const, message: 'the pull failed' } : outcomeFailure('pull', outcome, branch, p.returnPath);
          if (f.code === 'repo-missing') await unbindTarget(user, project, c);
          if (f.code === 'auth-required' && c.session) deps.tokens.delete(c.session.publicId);
          fail(op.id, f);
          auditLater(deps, user, c, { event: 'pull', target: auditTarget, result: 'failed', reason: run.cancelled ? 'cancelled' : f.code });
          return;
        }
        deps.operations.update(op.id, { progress: 'Merging…' });
        const result = checkPullResult(await sup.pull(project.slug, branch, limited(bundle, MAX_BUNDLE_BYTES), abort.signal));
        if (!result) throw new Error('the workspace sent an invalid pull result');
        deps.operations.update(op.id, { state: 'done', progress: result.merged ? 'Merged' : 'Already up to date', result });
        auditLater(deps, user, c, { event: 'pull', target: auditTarget, result: 'ok', reason: `→ ${result.head}` });
      } catch (e) {
        const f = errorFailure(e, 'pull', timedOut);
        fail(op.id, f);
        auditLater(deps, user, c, {
          event: 'pull',
          target: auditTarget,
          result: !run.cancelled && (f.code === 'dirty' || f.code === 'merge-conflict') ? 'refused' : 'failed',
          reason: run.cancelled ? 'cancelled' : f.code,
        });
      } finally {
        clearTimeout(timer);
        run.scope.signal.removeEventListener('abort', onCancel);
        run.scope.done();
        release();
      }
    })();
  }

  async function setRemote(c: RouteContext) {
    const { user, project } = projectOf(c);
    throw refuse('no-target', 'in the cloud a project pushes to the GitHub repository bound in the dashboard', `Choose one in the dashboard: ${pickerUrl(user, project)}`);
  }

  async function operation(c: RouteContext) {
    const { user, project } = projectOf(c);
    const id = c.params.id;
    const op = deps.operations.get(id, user.id);
    if (!op || state.gitOps.get(id) !== project.id) throw new HttpError(404, 'no such operation');
    sendJson(c.res, 200, op);
  }

  const route = (method: GatewayRoute['method'], path: string, handle: (c: RouteContext) => Promise<void>): GatewayRoute => ({
    method,
    path,
    scope: 'project',
    auth: 'user',
    body: method === 'GET' ? 'none' : 'json',
    handle,
  });

  return [
    route('GET', '/api/git/remote', getRemote),
    route('POST', '/api/git/remote', setRemote),
    route('POST', '/api/git/push', push),
    route('POST', '/api/git/pull', pull),
    route('GET', '/api/git/operations/:id', operation),
  ];
};

