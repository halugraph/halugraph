/**
 * Push and pull (M7, spec §5.4, §13.8): `GitRemoteService` runs them for one project, `gitRouter(service)` serves
 * `/api/git/*` (mounted by http.ts). The pure rules (URLs, credentials, parsing, failures, the environment, the
 * runner with its tree kill) are in gitRemote.ts.
 *
 *  - `GET /api/git/remote` → `GitRemoteInfo`: branch, head, the repository's top folder (`nested` when it encloses
 *    the project, spec §2.2), the remote (the branch's upstream remote, else `origin`), its URL without
 *    credentials, the remote-tracking ref (the configured upstream, else `<remote>/<branch>`), ahead / behind
 *    against it (`rev-list --left-right --count`, no fetch), uncommitted files (`status --porcelain -z`, untracked
 *    files included), the last push of this server. Hosted mode: with no remote but `refs/remotes/github/<branch>`,
 *    the remote is `github` and the upstream `github/<branch>` (the gateway pushes; the URL stays null).
 *  - `POST /api/git/remote {url, name?}` (local mode only; hosted → 409 `no-target`): `checkRemoteUrl` (400),
 *    a valid name (default `origin`; 400), an existing name → 409, then `git remote add`.
 *  - `POST /api/git/push {asNewBranch?}` → 202 `GitOperation`: `git push --porcelain --progress [-u] <remote>
 *    HEAD:refs/heads/<branch>` (`-u` only without an upstream, never with `asNewBranch`; never `+` or
 *    `--force`). `asNewBranch` pushes to `newBranchName(clock)` (`halugraph/<yyyymmdd-hhmm>`). A `!` line →
 *    `rejected` (hint: pull and merge, or push as a new branch); `=` → `pushed: false`.
 *  - `POST /api/git/pull {}` → 202: under the store's save lock and only with a clean tree (tracked changes;
 *    untracked files do not count) — checked before the 202 (409 `dirty`) and again under the lock:
 *    `git pull --no-rebase --no-edit <remote> refs/heads/<branch>`. A conflict → `git merge --abort`,
 *    `merge-conflict`, the tree as it was; "would be overwritten" → `dirty`.
 *    Hosted mode, loopback TCP peer only (`isLoopbackPeer`; else 403): `{bundle, branch}` — an absolute path to a
 *    regular file and `isValidBranchName` (400) — `refs/heads/<b>` of the bundle into `refs/remotes/github/<b>` with
 *    every object checked (`fetchBundle`: through a quarantine repository, because git ≤ 2.47 does not fsck a fetch
 *    from a bundle file), then `git merge --no-edit refs/remotes/github/<b>` with the same rules. Outside hosted
 *    mode a bundle → 400.
 *  - Synchronous refusals are StoreError 409 with `code` (`no-git`, `no-remote`, `no-target`, `detached-head`,
 *    `nothing-to-push`, `busy`, `dirty`); failures end the operation with `{code, message, hint}` (`rejected`,
 *    `auth-failed`, `merge-conflict`, `dirty`, `full`, `timeout`, `failed`). Messages never carry credentials.
 *  - One git operation per project at a time (`busy`); the slot is taken before the first await. Operations live
 *    in memory, kept `OPERATION_KEEP_MS` (1 h) after they end; ids are random. `close()` kills a running git's
 *    process tree (the operation fails) — server.ts calls it on shutdown.
 *  - git runs with `remoteGitEnv` (no prompts, BatchMode ssh unless the user chose an ssh command), a 10 min
 *    timeout (`timeout`, the tree killed) and the identity fallback of `Git.identityArgs` for merge commits.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import express, { type Request } from 'express';
import type { GitErrorCode, GitOperation, GitPullResult, GitPushResult, GitRemoteInfo } from '../shared/api';
import { isValidBranchName, newBranchName } from '../shared/cloudNames';
import type { HostedInfo } from '../shared/types';
import { Git, REDIRECTING_ENV, type GitOptions } from './git';
import {
  GIT_REMOTE_TIMEOUT_MS,
  checkRemoteUrl,
  chooseRemote,
  classifyGitFailure,
  countStatusEntries,
  isValidRemoteName,
  parseAheadBehind,
  parsePushPorcelain,
  redactCredentials,
  remoteGitEnv,
  runGit,
  stripCredentials,
  type GitRun,
  type GitRunResult,
} from './gitRemote';
import { rmrf } from './fsutil';
import { StoreError, sameFolder } from './paths';
import { isLoopbackHost, isTcpRequest } from './security';
import type { ProjectStore } from './store';

/** How long a finished operation stays readable (spec §13.8). */
export const OPERATION_KEEP_MS = 60 * 60 * 1000;
/** Local read-only git calls (status, rev-list …) may take this long. */
const QUERY_TIMEOUT_MS = 60_000;
const OPERATION_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
/** At most this many operations are remembered (the oldest finished ones are dropped first). */
export const MAX_OPERATIONS = 200;
/** The pseudo remote of hosted mode (the gateway's GitHub target). */
const GITHUB_REMOTE = 'github';

export interface GitRemoteServiceOptions {
  root: string;
  store: Pick<ProjectStore, 'withSaveLock'>;
  /** git binary and environment (as for `Git`). */
  git?: GitOptions;
  /** Hosted mode (spec §13.1): the `github` tracking ref, bundle pulls, no `POST /api/git/remote`. */
  hosted?: HostedInfo;
  /** Clock for operation times, their expiry and `asNewBranch` (default Date.now). */
  now?: () => number;
  /** Push / pull timeout (default 10 min). */
  timeoutMs?: number;
  /** Operations remembered at most (default `MAX_OPERATIONS`; tests). */
  maxOperations?: number;
  /** After a push or pull changed refs or HEAD (server.ts: refresh the HEAD tracker). */
  onChange?: () => void;
  /** A line for the server log (server.ts: the bridge's log). */
  log?: (text: string, level?: 'info' | 'warning' | 'error') => void;
  platform?: NodeJS.Platform;
}

interface RepoState {
  repoRoot: string | null;
  branch: string | null;
  head: string | null;
  remotes: string[];
  /** The remote a push / pull uses (null: none; `github` in hosted mode may be the pseudo remote). */
  remote: string | null;
  /** `remote` is hosted mode's pseudo remote (no git remote of that name). */
  pseudo: boolean;
  /** Full name of the remote-tracking ref, e.g. refs/remotes/origin/main. */
  trackingRef: string | null;
  /** The branch has an upstream configured (git push -u not needed). */
  hasUpstream: boolean;
}

function refusal(status: number, code: GitErrorCode | 'bad-request', message: string, hint: string): StoreError {
  return new StoreError(status, message, hint, code === 'bad-request' ? undefined : code);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The JSON body as an object (`{}` when empty); anything else → 400. */
function bodyObject(value: unknown, example: string): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (!isPlainObject(value)) throw new StoreError(400, 'the request body must be a JSON object', `Send ${example}.`);
  return value;
}

/**
 * A request from a loopback TCP peer (the supervisor next to a hosted project server). Fails closed: the agent
 * socket / a pipe, an unknown or non-IP address are not.
 */
export function isLoopbackPeer(req: Pick<Request, 'socket'>): boolean {
  if (!isTcpRequest(req)) return false;
  const addr = req.socket?.remoteAddress;
  return typeof addr === 'string' && net.isIP(addr) !== 0 && isLoopbackHost(addr);
}

/** A GitHub page of `branch` for a github.com remote URL, else undefined. */
export function githubBranchUrl(remoteUrl: string | null, branch: string): string | undefined {
  if (!remoteUrl) return undefined;
  const m = /^(?:https:\/\/(?:[^@/]*@)?github\.com\/|ssh:\/\/(?:[^@/]*@)?github\.com(?::\d+)?\/|git@github\.com:)([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(remoteUrl);
  if (!m) return undefined;
  return `https://github.com/${m[1]}/${m[2]}/tree/${branch.split('/').map(encodeURIComponent).join('/')}`;
}

export class GitRemoteService {
  private readonly opts: GitRemoteServiceOptions;
  private readonly binary: string;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly git: Git;
  private readonly now: () => number;
  private readonly ops = new Map<string, GitOperation>();
  /** The running operation's id (the slot is taken before the first await). */
  private active: string | null = null;
  private running: GitRun | null = null;
  private lastPush: (GitPushResult & { at: string }) | undefined;
  private closed = false;
  /** Every claimed operation until its work ended (`close()` waits for all of them). */
  private readonly lifetimes = new Map<string, { done: Promise<void>; release: () => void }>();

  constructor(opts: GitRemoteServiceOptions) {
    this.opts = opts;
    this.binary = opts.git?.binary ?? 'git';
    const env: NodeJS.ProcessEnv = { ...(opts.git?.env ?? process.env), GIT_TERMINAL_PROMPT: '0' };
    for (const key of REDIRECTING_ENV) delete env[key];
    this.baseEnv = env;
    this.git = new Git(opts.root, opts.git);
    this.now = opts.now ?? Date.now;
  }

  // ---- reading ----------------------------------------------------------------

  /** A read-only git call in the project (exit code, stdout); never rejects. */
  private async query(args: string[]): Promise<GitRunResult> {
    return runGit(args, { cwd: this.opts.root, env: { ...this.baseEnv, GIT_OPTIONAL_LOCKS: '0' }, binary: this.binary, timeoutMs: QUERY_TIMEOUT_MS });
  }

  private async out(args: string[]): Promise<string | null> {
    const r = await this.query(args);
    return r.code === 0 ? r.stdout : null;
  }

  private async refExists(ref: string): Promise<boolean> {
    return (await this.query(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])).code === 0;
  }

  private async state(): Promise<RepoState> {
    const none: RepoState = { repoRoot: null, branch: null, head: null, remotes: [], remote: null, pseudo: false, trackingRef: null, hasUpstream: false };
    if (!fs.existsSync(this.opts.root)) return none;
    const top = (await this.out(['rev-parse', '--show-toplevel']))?.trim();
    if (!top) return none;
    const symbolic = (await this.out(['symbolic-ref', '--quiet', 'HEAD']))?.trim() ?? '';
    const branch = symbolic.startsWith('refs/heads/') ? symbolic.slice('refs/heads/'.length) : null;
    const head = (await this.out(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']))?.trim() || null;
    const remotes = ((await this.out(['remote'])) ?? '').split(/\r?\n/).filter((r) => r !== '');
    let upstreamRemote: string | null = null;
    let upstreamRef: string | null = null;
    if (branch) {
      const line = (await this.out(['for-each-ref', '--format=%(upstream:remotename)%09%(upstream)', `refs/heads/${branch}`])) ?? '';
      const first = line.split(/\r?\n/).find((l) => l.includes('\t')) ?? '';
      const [rn, ref] = first.split('\t');
      upstreamRemote = rn || null;
      upstreamRef = ref || null;
    }
    let remote = chooseRemote(upstreamRemote, remotes);
    let pseudo = false;
    let trackingRef: string | null = null;
    const hasUpstream = upstreamRef !== null && upstreamRemote === remote && remote !== null;
    if (branch && remote) {
      if (hasUpstream && upstreamRef!.startsWith('refs/remotes/') && (await this.refExists(upstreamRef!))) trackingRef = upstreamRef;
      else if (await this.refExists(`refs/remotes/${remote}/${branch}`)) trackingRef = `refs/remotes/${remote}/${branch}`;
    }
    if (!remote && this.opts.hosted && branch && (await this.refExists(`refs/remotes/${GITHUB_REMOTE}/${branch}`))) {
      remote = GITHUB_REMOTE;
      pseudo = true;
      trackingRef = `refs/remotes/${GITHUB_REMOTE}/${branch}`;
    }
    return { repoRoot: top, branch, head, remotes, remote, pseudo, trackingRef, hasUpstream };
  }

  private async uncommitted(untracked: boolean): Promise<number> {
    const r = await this.out(['status', '--porcelain=v1', '-z', `--untracked-files=${untracked ? 'all' : 'no'}`]);
    return r === null ? 0 : countStatusEntries(r);
  }

  /** `GET /api/git/remote`. */
  async info(): Promise<GitRemoteInfo> {
    const s = await this.state();
    const info: GitRemoteInfo = {
      branch: s.branch,
      head: s.head,
      repoRoot: s.repoRoot === null ? null : s.repoRoot.replace(/\\/g, '/'),
      nested: s.repoRoot !== null && !sameFolder(s.repoRoot, this.opts.root),
      remote: s.remote,
      url: null,
      upstream: s.trackingRef ? s.trackingRef.replace(/^refs\/remotes\//, '') : null,
      ahead: null,
      behind: null,
      uncommitted: s.repoRoot === null ? 0 : await this.uncommitted(true),
    };
    if (s.remote && !s.pseudo) {
      const url = (await this.out(['remote', 'get-url', s.remote]))?.trim();
      if (url) info.url = stripCredentials(url);
    }
    if (s.head && s.trackingRef) {
      const counts = parseAheadBehind((await this.out(['rev-list', '--left-right', '--count', `HEAD...${s.trackingRef}`])) ?? '');
      if (counts) {
        info.ahead = counts.ahead;
        info.behind = counts.behind;
      }
    }
    if (this.lastPush) info.lastPush = { ...this.lastPush };
    return info;
  }

  // ---- POST /api/git/remote ---------------------------------------------------------

  /** `POST /api/git/remote {url, name?}` (local mode only). */
  async addRemote(body: unknown): Promise<GitRemoteInfo> {
    const b = bodyObject(body, '{"url": "https://github.com/<you>/<repo>.git"}');
    if (this.opts.hosted) {
      throw refusal(409, 'no-target', 'remotes are added in local mode only', `In the cloud, Push goes to the GitHub repository bound to this project — bind one on your dashboard: ${this.opts.hosted.dashboardUrl}`);
    }
    if (typeof b.url !== 'string') throw new StoreError(400, '"url" must be a string', 'Send {"url": "https://github.com/<you>/<repo>.git"} (or an ssh / git@host:path URL).');
    const check = checkRemoteUrl(b.url, this.opts.platform);
    if (!check.ok) throw new StoreError(400, `this remote URL is not accepted: ${check.problem}`, 'Use an https:// URL (e.g. https://github.com/<you>/<repo>.git), ssh://, git@host:path, file:// or an absolute folder path.');
    const name = b.name === undefined || b.name === null ? 'origin' : b.name;
    if (typeof name !== 'string' || !isValidRemoteName(name)) throw new StoreError(400, `"name" must be a valid remote name (got ${JSON.stringify(name)})`, 'Use letters, digits and hyphens, e.g. "origin" — or leave "name" out.');
    const s = await this.state();
    if (!s.repoRoot) throw this.noGit();
    if (s.remotes.includes(name)) {
      throw new StoreError(409, `a remote named "${name}" already exists`, `Change it in a terminal (git remote set-url ${name} <url>) or pick another name.`);
    }
    const r = await this.query(['remote', 'add', name, check.url]);
    if (r.code !== 0) throw new StoreError(500, `git remote add failed: ${redactCredentials(r.stderr.trim() || r.error || 'unknown error')}`, 'Run "git remote -v" in a terminal of the project to see its remotes.');
    if (check.warning) this.opts.log?.(check.warning, 'warning');
    return this.info();
  }

  // ---- operations --------------------------------------------------------------------

  private prune(): void {
    const now = this.now();
    for (const [id, op] of this.ops) {
      if (op.state !== 'running' && op.endedAt !== undefined && now - Date.parse(op.endedAt) > OPERATION_KEEP_MS) this.ops.delete(id);
    }
    // bounded memory however fast operations fail: the oldest finished ones go first (Map keeps insertion order)
    for (const [id, op] of this.ops) {
      if (this.ops.size <= (this.opts.maxOperations ?? MAX_OPERATIONS)) break;
      if (op.state !== 'running') this.ops.delete(id);
    }
  }

  /** `GET /api/git/operations/<id>` (a copy); unknown / expired → 404. */
  operation(id: string): GitOperation {
    this.prune();
    const op = OPERATION_ID_RE.test(id) ? this.ops.get(id) : undefined;
    if (!op) throw new StoreError(404, `unknown git operation "${id.slice(0, 80)}"`, 'Operations are kept for 1 hour after they end — start the push or pull again.');
    return structuredClone(op);
  }

  /** Take the one slot (busy → 409) and create the operation. */
  private claim(kind: GitOperation['kind']): GitOperation {
    if (this.closed) throw new StoreError(503, 'the server is shutting down', 'Start halugraph again, then try once more.');
    if (this.active !== null) {
      const running = this.ops.get(this.active);
      throw refusal(409, 'busy', `a ${running?.kind ?? 'git operation'} is already running`, 'Wait until it has finished, then try again.');
    }
    this.prune();
    const op: GitOperation = { id: crypto.randomBytes(12).toString('base64url'), kind, state: 'running', startedAt: new Date(this.now()).toISOString() };
    this.ops.set(op.id, op);
    this.active = op.id;
    let release!: () => void;
    const done = new Promise<void>((r) => (release = r));
    this.lifetimes.set(op.id, { done, release });
    return op;
  }

  /** The operation's work ended (finished, refused or failed): `close()` no longer waits for it. */
  private ended(op: GitOperation): void {
    this.lifetimes.get(op.id)?.release();
    this.lifetimes.delete(op.id);
  }

  /** Give the slot back (a refusal after the claim: the operation never existed). */
  private unclaim(op: GitOperation): void {
    this.ops.delete(op.id);
    if (this.active === op.id) this.active = null;
    this.ended(op);
  }

  private finish(op: GitOperation, outcome: { result: GitPushResult | GitPullResult } | { error: NonNullable<GitOperation['error']> }): void {
    op.endedAt = new Date(this.now()).toISOString();
    if ('result' in outcome) {
      op.state = 'done';
      op.result = outcome.result;
    } else {
      op.state = 'failed';
      op.error = { ...outcome.error, message: redactCredentials(outcome.error.message) };
    }
    delete op.progress;
    if (this.active === op.id) this.active = null;
  }

  /** Run `task` for `op` in the background; any throw ends it as `failed`. */
  private background(op: GitOperation, task: () => Promise<void>): void {
    void (async () => {
      try {
        await task();
        if (op.state === 'running') this.finish(op, { error: { code: 'failed', message: `the ${op.kind} ended without a result`, hint: 'This is a halugraph bug — the server log has details.' } });
      } catch (err) {
        if (op.state === 'running') this.finish(op, { error: { code: 'failed', message: (err as Error).message ?? String(err), hint: 'This may be a halugraph bug — the server log has details.' } });
      } finally {
        if (this.active === op.id) this.active = null;
        this.ended(op);
        try {
          this.opts.onChange?.();
        } catch {
          // a listener's bug must not break the operation
        }
      }
    })();
  }

  private async remoteEnv(): Promise<NodeJS.ProcessEnv> {
    const configured = (await this.query(['config', '--get', 'core.sshCommand'])).code === 0;
    return remoteGitEnv(this.baseEnv, { sshCommandConfigured: configured, platform: this.opts.platform });
  }

  /** A push / pull / fetch / merge with progress into `op`; the run is killable by close(). */
  private async remote(op: GitOperation, args: string[], env: NodeJS.ProcessEnv, cwd = this.opts.root): Promise<GitRunResult> {
    // close() ran while this operation was between two git runs: start nothing new
    if (this.closed) return { code: null, stdout: '', stderr: '', timedOut: false, killed: true };
    const run = runGit(args, {
      cwd,
      env,
      binary: this.binary,
      timeoutMs: this.opts.timeoutMs ?? GIT_REMOTE_TIMEOUT_MS,
      onProgress: (line) => {
        if (op.state === 'running') op.progress = line;
      },
    });
    this.running = run;
    try {
      return await run;
    } finally {
      if (this.running === run) this.running = null;
    }
  }

  /** The operation's error for a run that did not end by itself, or null. */
  private abnormal(r: GitRunResult, what: string): NonNullable<GitOperation['error']> | null {
    if (r.killed) return { code: 'failed', message: `the ${what} was stopped: halugraph is shutting down`, hint: 'Start halugraph again and repeat it.' };
    if (r.timedOut) {
      const minutes = Math.round((this.opts.timeoutMs ?? GIT_REMOTE_TIMEOUT_MS) / 60_000);
      return { code: 'timeout', message: `the ${what} took longer than ${minutes > 0 ? `${minutes} minutes` : 'allowed'} and was stopped`, hint: 'Check the network connection (a very large first push can take long), then try again.' };
    }
    if (r.error) return { code: 'failed', message: `git could not be started: ${r.error}`, hint: 'Check that git is installed and on the PATH of halugraph.' };
    return null;
  }

  private failure(r: GitRunResult, what: string, remote: string): NonNullable<GitOperation['error']> {
    const c = classifyGitFailure(r.stderr, remote);
    const text = redactCredentials(r.stderr.trim()).split(/\r?\n/).filter((l) => l.trim() !== '').slice(-6).join('\n');
    return { code: c.code, message: `the ${what} failed${text ? `: ${text}` : ` (git exit ${r.code})`}`, hint: c.hint };
  }

  private noGit(): StoreError {
    return refusal(409, 'no-git', 'this project is not in a git repository', 'halugraph commits every save with git: run "git init" in the project folder (or start halugraph again, which sets it up).');
  }

  private detached(): StoreError {
    return refusal(409, 'detached-head', 'HEAD is detached (no branch is checked out)', 'Check out a branch in a terminal (git switch <branch>), then try again.');
  }

  private noRemote(what: 'push' | 'pull'): StoreError {
    return refusal(409, 'no-remote', `this project has no git remote to ${what} ${what === 'push' ? 'to' : 'from'}`, 'Add one: POST /api/git/remote {"url": "https://github.com/<you>/<repo>.git"} — the Push button asks for the URL.');
  }

  private noTarget(): StoreError {
    return refusal(409, 'no-target', 'push and pull go through the halugraph page in the cloud', `Use Push in the project's page (it pushes to the GitHub repository bound on your dashboard: ${this.opts.hosted?.dashboardUrl ?? 'the dashboard'}).`);
  }

  // ---- push --------------------------------------------------------------------------

  /** `POST /api/git/push {asNewBranch?}` → the running operation (refusals: StoreError 409 with `code`). */
  async push(body: unknown): Promise<GitOperation> {
    const b = bodyObject(body, '{} or {"asNewBranch": true}');
    if (b.asNewBranch !== undefined && b.asNewBranch !== null && typeof b.asNewBranch !== 'boolean') throw new StoreError(400, '"asNewBranch" must be true or false', 'Send {} or {"asNewBranch": true}.');
    const asNewBranch = b.asNewBranch === true;
    const op = this.claim('push');
    let s: RepoState;
    try {
      s = await this.state();
      if (!s.repoRoot) throw this.noGit();
      if (!s.branch) throw this.detached();
      if (!s.head) throw refusal(409, 'nothing-to-push', 'this repository has no commits yet', 'Save the project once (it commits), then push.');
      if (s.pseudo) throw this.noTarget();
      if (!s.remote) throw this.noRemote('push');
    } catch (err) {
      this.unclaim(op);
      throw err;
    }
    const remote = s.remote;
    const target = asNewBranch ? newBranchName(new Date(this.now())) : s.branch;
    const setUpstream = !asNewBranch && !s.hasUpstream;
    op.progress = `Pushing to ${remote}…`;
    this.background(op, async () => {
      const env = await this.remoteEnv();
      const r = await this.remote(op, ['push', '--porcelain', '--progress', ...(setUpstream ? ['-u'] : []), remote, `HEAD:refs/heads/${target}`], env);
      const abnormal = this.abnormal(r, 'push');
      if (abnormal) return this.finish(op, { error: abnormal });
      const line = parsePushPorcelain(r.stdout).find((l) => l.to === `refs/heads/${target}`);
      if (line?.flag === '!') {
        const remoteSide = line.summary.includes('remote rejected');
        return this.finish(op, {
          error: {
            code: 'rejected',
            message: remoteSide ? `${remote} refused the push${line.reason ? ` (${line.reason})` : ''}` : `${remote} has commits this project does not have yet${line.reason ? ` (${line.reason})` : ''}`,
            hint: remoteSide ? 'Check the rules of the remote repository (protected branch, hooks), or push as a new branch.' : 'Pull and merge first, or push as a new branch.',
          },
        });
      }
      if (r.code !== 0 || !line) return this.finish(op, { error: this.failure(r, 'push', remote) });
      const to = (await this.resolve(line.new)) ?? s.head!;
      let from: string | null;
      if (line.flag === '*') from = null;
      else if (line.flag === '=') from = to;
      else from = (await this.resolve(line.old)) ?? line.old ?? null;
      const url = (await this.out(['remote', 'get-url', remote]))?.trim() ?? null;
      const result: GitPushResult = { pushed: line.flag !== '=', remote, branch: target, from, to };
      const page = githubBranchUrl(url, target);
      if (page) result.url = page;
      this.lastPush = { ...result, at: new Date(this.now()).toISOString() };
      this.finish(op, { result });
      this.opts.log?.(result.pushed ? `Pushed ${target} to ${remote} (${to.slice(0, 7)})` : `${remote}/${target} is already up to date`);
    });
    return structuredClone(op);
  }

  /** The full sha of an (abbreviated) commit, or null. */
  private async resolve(sha: string | undefined): Promise<string | null> {
    if (!sha || !/^[0-9a-f]{4,64}$/.test(sha)) return null;
    const out = (await this.out(['rev-parse', '--verify', '--quiet', `${sha}^{commit}`]))?.trim();
    return out && /^[0-9a-f]{40,64}$/.test(out) ? out : null;
  }

  // ---- pull --------------------------------------------------------------------------

  /** `POST /api/git/pull {}` / hosted `{bundle, branch}` → the running operation. */
  async pull(body: unknown, peer: { loopback: boolean }): Promise<GitOperation> {
    const b = bodyObject(body, '{}');
    let bundle: { file: string; branch: string } | null = null;
    if ((b.bundle !== undefined && b.bundle !== null) || (b.branch !== undefined && b.branch !== null)) {
      if (!this.opts.hosted) throw new StoreError(400, '"bundle" is accepted only by a project server in the cloud', 'Send {} — the pull goes to the project\'s git remote.');
      if (!peer.loopback) throw new StoreError(403, 'a bundle pull is accepted from this machine only', 'Pull from the halugraph page instead.');
      bundle = this.bundleArgs(b);
    }
    const op = this.claim('pull');
    let s: RepoState;
    try {
      s = await this.state();
      if (!s.repoRoot) throw this.noGit();
      if (!s.branch) throw this.detached();
      if (!bundle) {
        if (s.pseudo) throw this.noTarget();
        if (!s.remote) throw this.noRemote('pull');
      }
      if ((await this.uncommitted(false)) > 0) throw this.dirty();
    } catch (err) {
      this.unclaim(op);
      throw err;
    }
    const remote = bundle ? GITHUB_REMOTE : s.remote!;
    const branch = bundle ? bundle.branch : s.branch;
    op.progress = bundle ? 'Merging the changes from GitHub…' : `Pulling from ${remote}…`;
    this.background(op, () =>
      this.opts.store.withSaveLock(async () => {
        if (this.closed) return this.finish(op, { error: { code: 'failed', message: 'the pull was stopped: halugraph is shutting down', hint: 'Start halugraph again and repeat it.' } });
        if ((await this.uncommitted(false)) > 0) {
          const e = this.dirty();
          return this.finish(op, { error: { code: 'dirty', message: e.message, hint: e.hint! } });
        }
        const before = (await this.out(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']))?.trim() ?? null;
        const identity = await this.git.identityArgs();
        const env = await this.remoteEnv();
        let r: GitRunResult;
        let fetched: string;
        if (bundle) {
          const fetch = await this.fetchBundle(op, bundle, env);
          const abnormal = this.abnormal(fetch, 'pull');
          if (abnormal) return this.finish(op, { error: abnormal });
          if (fetch.code !== 0) {
            const text = redactCredentials(fetch.stderr.trim()).split(/\r?\n/).slice(-4).join('\n');
            return this.finish(op, { error: { code: 'failed', message: `the changes from GitHub could not be read: ${text || `git exit ${fetch.code}`}`, hint: 'Try the pull again; if it keeps failing, the repository on GitHub may contain damaged objects.' } });
          }
          fetched = `refs/remotes/${GITHUB_REMOTE}/${bundle.branch}`;
          r = await this.remote(op, [...identity, 'merge', '--no-edit', fetched], env);
        } else {
          fetched = 'FETCH_HEAD';
          r = await this.remote(op, [...identity, 'pull', '--no-rebase', '--no-edit', remote, `refs/heads/${branch}`], env);
        }
        const merging = (await this.query(['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).code === 0;
        if (merging) await this.query(['merge', '--abort']);
        const abnormal = this.abnormal(r, 'pull');
        if (abnormal) return this.finish(op, { error: abnormal });
        if (r.code !== 0) {
          const text = `${r.stdout}\n${r.stderr}`;
          if (merging || /CONFLICT|Automatic merge failed/.test(text)) {
            return this.finish(op, {
              error: {
                code: 'merge-conflict',
                message: `the changes from ${remote} conflict with this project's changes; nothing was merged`,
                hint: 'Merge in a terminal (git pull, resolve the conflicts, commit), or push as a new branch instead.',
              },
            });
          }
          if (/would be overwritten by merge|untracked working tree files would be/i.test(text)) {
            return this.finish(op, { error: { code: 'dirty', message: 'files in the project would be overwritten by the pull; nothing was merged', hint: 'Save (or move away) the files git names, then pull again.' } });
          }
          return this.finish(op, { error: this.failure(r, 'pull', remote) });
        }
        const after = (await this.out(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']))?.trim() ?? '';
        const theirs = (await this.out(['rev-parse', '--verify', '--quiet', `${fetched}^{commit}`]))?.trim() ?? null;
        const merged = after !== '' && after !== before;
        const result: GitPullResult = { merged, fastForward: merged && after === theirs, head: after };
        this.finish(op, { result });
        this.opts.log?.(merged ? `Pulled ${branch} from ${remote}${result.fastForward ? '' : ' (merged)'} → ${after.slice(0, 7)}` : `Nothing new on ${remote}/${branch}`);
      }),
    );
    return structuredClone(op);
  }

  /**
   * `refs/heads/<b>` of the bundle → `refs/remotes/github/<b>`, every object checked by fsck. git (≤ 2.47) ignores
   * `fetch.fsckObjects` when it fetches from a bundle file (its unbundle runs index-pack without `--strict`), so the
   * bundle goes into a quarantine repository first (`<git dir>/halugraph-bundle-<random>.git`, on the project's
   * disk, removed afterwards) and the project fetches from there with `fetch.fsckObjects` / `transfer.fsckObjects`
   * — a real pack transfer, which index-pack checks strictly. A failed check leaves the project unchanged.
   */
  private async fetchBundle(op: GitOperation, bundle: { file: string; branch: string }, env: NodeJS.ProcessEnv): Promise<GitRunResult> {
    const gitDir = (await this.out(['rev-parse', '--absolute-git-dir']))?.trim();
    if (!gitDir) return { code: 128, stdout: '', stderr: 'the project has no git folder', timedOut: false, killed: false };
    const quarantine = path.join(gitDir, `halugraph-bundle-${crypto.randomBytes(6).toString('hex')}.git`);
    try {
      const init = await runGit(['init', '--quiet', '--bare', quarantine], { cwd: this.opts.root, env: this.baseEnv, binary: this.binary, timeoutMs: QUERY_TIMEOUT_MS });
      if (init.code !== 0) return init;
      const ref = `refs/heads/${bundle.branch}`;
      const unbundled = await this.remote(op, ['fetch', '--quiet', '--no-tags', bundle.file, `${ref}:${ref}`], env, quarantine);
      if (unbundled.code !== 0 || unbundled.timedOut || unbundled.killed || unbundled.error) return unbundled;
      return await this.remote(
        op,
        ['-c', 'fetch.fsckObjects=true', '-c', 'transfer.fsckObjects=true', '-c', 'protocol.file.allow=always', 'fetch', '--no-tags', quarantine, `${ref}:refs/remotes/${GITHUB_REMOTE}/${bundle.branch}`],
        env,
      );
    } finally {
      await rmrf(quarantine).catch(() => undefined);
    }
  }

  private dirty(): StoreError {
    return refusal(409, 'dirty', 'the project has changes that are not committed', 'Save first (it commits), or commit / discard the changes in a terminal, then pull.');
  }

  private bundleArgs(b: Record<string, unknown>): { file: string; branch: string } {
    const hint = 'Send {"bundle": "/tmp/<file>.bundle", "branch": "main"}.';
    if (typeof b.bundle !== 'string' || typeof b.branch !== 'string') throw new StoreError(400, '"bundle" and "branch" must both be strings', hint);
    if (!isValidBranchName(b.branch)) throw new StoreError(400, `"${b.branch.slice(0, 200)}" is not a branch name halugraph pulls`, hint);
    const file = b.bundle;
    // eslint-disable-next-line no-control-regex
    if (!path.isAbsolute(file) || /[\u0000-\u001f]/.test(file) || file.startsWith('-')) throw new StoreError(400, '"bundle" must be an absolute path', hint);
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!st || !st.isFile()) throw new StoreError(400, `${file} is not a regular file`, hint);
    return { file, branch: b.branch };
  }

  // ---- shutdown ----------------------------------------------------------------------

  /** Kill a running git (its tree); the operation fails. Idempotent; resolves once background work ended. */
  async close(): Promise<void> {
    this.closed = true;
    this.running?.kill();
    // also operations that were accepted but had not started git yet (their next run refuses to start)
    await Promise.all([...this.lifetimes.values()].map((l) => l.done));
  }
}

/** `/api/git/*` (mounted at `/api/git` by http.ts). */
export function gitRouter(service: GitRemoteService): express.Router {
  const router = express.Router();
  router.get('/remote', async (_req, res) => {
    res.set('Cache-Control', 'no-store').json(await service.info());
  });
  router.post('/remote', async (req, res) => {
    res.json(await service.addRemote(req.body));
  });
  router.post('/push', async (req, res) => {
    res.status(202).json(await service.push(req.body));
  });
  router.post('/pull', async (req, res) => {
    res.status(202).json(await service.pull(req.body, { loopback: isLoopbackPeer(req) }));
  });
  router.get('/operations/:id', (req, res) => {
    res.set('Cache-Control', 'no-store').json(service.operation(String(req.params.id)));
  });
  return router;
}
