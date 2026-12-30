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
 *  - *(M7, auth: password)* Hosted with `HostedInfo.push = 'workspace'` (no GitHub App: the gateway passes
 *    `/api/git/*` through) is local mode in all of the above: remotes are added, push / pull use them with the
 *    user's own credentials in the workspace, there is no `github` pseudo remote and no `no-target`; only the
 *    sign-in hints differ (`classifyGitFailure(…, 'workspace')`: set one up in a terminal tab). The bundle pull of
 *    the supervisor (below) stays as in hosted mode.
 *  - `POST /api/git/push {asNewBranch?}` → 202 `GitOperation`: `git push --porcelain --progress [-u] <remote>
 *    HEAD:refs/heads/<branch>` (`-u` only without an upstream, never with `asNewBranch`; never `+` or
 *    `--force`). `asNewBranch` pushes to `newBranchName(clock)` (`halugraph/<yyyymmdd-hhmm>`). A `!` line →
 *    `rejected` (hint: pull and merge, or push as a new branch); `=` → `pushed: false`.
 *  - `POST /api/git/pull {}` → 202, only with a clean tree (tracked changes; untracked files do not count) — checked
 *    before the 202 (409 `dirty`) and again under the lock. *(M7)* Three steps:
 *      1. `git fetch <remote> refs/heads/<branch>` (the commit = FETCH_HEAD) OUTSIDE the store's save lock, so a
 *         save never waits for the network;
 *      2. *(D7)* the fetched commit's symlinks (`git ls-tree -r` + `cat-file --batch`, `listTreeSymlinks`): one
 *         that is absolute or leaves the project folder (`escapingLinks` = `checkTreeLinks` of
 *         src/shared/treeLinks.ts, the rule the cloud's import uses too) → `failed` naming the links (as text), a
 *         tree too big or tangled to check → `failed`; nothing checked out;
 *      3. under the save lock: `git merge --no-edit -m "Merge branch '<b>' of <url>" <commit>`. A conflict (a
 *         MERGE_HEAD; never git's words alone) → `git merge --abort`, `merge-conflict`, the tree as it was. Any other
 *         run that did not succeed with HEAD unchanged (a full disk, the timeout, shutdown mid-checkout, git's
 *         refusal) is undone (`restore`, round 5: always — no message decides that) — only what it wrote (round 4:
 *         files may change after the clean check): a path whose content is the fetched blob, or a beginning of it
 *         (a write cut short), or that was tracked and is now missing — never a path git itself named when it
 *         refused (`mergeRefusal`: git's own words at the start of its stderr; those paths hold someone's
 *         changes). The index lock it left and its new files (and the empty folders it made) are removed first —
 *         room on a full disk —, then `git reset` and `git checkout` from HEAD; the user's untracked files and
 *         everyone's edits stay. git's refusal with nothing undone → `dirty`; otherwise the hint says whether the
 *         tree is clean again. *(round 6)* The log says so by the same rule: nothing when nothing was undone and
 *         the tree is clean, "was undone" only when something was, an error line when the tree is not clean.
 *    Hosted mode, loopback TCP peer only (`isLoopbackPeer`; else 403): `{bundle, branch}` — an absolute path to a
 *    regular file and `isValidBranchName` (400) — step 1 is `refs/heads/<b>` of the bundle into
 *    `refs/remotes/github/<b>` with every object checked (`fetchBundle`: through a quarantine repository, because
 *    git ≤ 2.47 does not fsck a fetch from a bundle file); steps 2 and 3 as above (message "Merge remote-tracking
 *    branch 'github/<b>'"). Outside hosted mode a bundle → 400.
 *  - Synchronous refusals are StoreError 409 with `code` (`no-git`, `no-remote`, `no-target`, `detached-head`,
 *    `nothing-to-push`, `busy`, `dirty`); failures end the operation with `{code, message, hint}` (`rejected`,
 *    `auth-failed`, `merge-conflict`, `dirty`, `full`, `timeout`, `failed`). Messages never carry credentials.
 *  - One git operation per project at a time (`busy`); the slot is taken before the first await. Operations live
 *    in memory, kept `OPERATION_KEEP_MS` (1 h) after they end; ids are random. `close()` kills a running git's
 *    process tree (the operation fails) — server.ts calls it on shutdown.
 *  - git runs with `remoteGitEnv` (no prompts, no askpass program, BatchMode ssh unless the user chose an ssh
 *    command) and `NO_ASKPASS_CONFIG`, a 10 min timeout per run (`timeout`, the tree killed) and the identity
 *    fallback of `Git.identityArgs` for merge commits. `runGit` (option) wraps the runner in tests.
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import express, { type Request } from 'express';
import type { GitErrorCode, GitOperation, GitPullResult, GitPushResult, GitRemoteInfo } from '../shared/api';
import { isValidBranchName, newBranchName } from '../shared/cloudNames';
import { CONVERSATION_DIR } from '../shared/conversation';
import { BlobBatchReader, bytesToText } from '../shared/treeLinks';
import type { HostedInfo } from '../shared/types';
import { Git, PORTABLE_CONFIG, REDIRECTING_ENV, type GitOptions } from './git';
import {
  GIT_REMOTE_TIMEOUT_MS,
  NO_ASKPASS_CONFIG,
  checkRemoteUrl,
  chooseRemote,
  classifyGitFailure,
  countStatusEntries,
  escapingLinks,
  isValidRemoteName,
  listTreeSymlinks,
  mergeRefusal,
  parseAheadBehind,
  parsePushPorcelain,
  redactCredentials,
  remoteGitEnv,
  runGit,
  stripCredentials,
  type GitRun,
  type GitRunOptions,
  type GitRunResult,
} from './gitRemote';
import { rmrf } from './fsutil';
import { StoreError, sameFolder } from './paths';
import { isLoopbackHost, isTcpRequest } from './security';
import type { ProjectStore } from './store';
import { say } from './siteWords';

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
  /**
   * Hosted mode (spec §13.1): the `github` tracking ref, bundle pulls, no `POST /api/git/remote` — *(M7, auth:
   * password)* unless `push` is `workspace`: then push / pull / remotes are local mode's (bundle pulls stay).
   */
  hosted?: HostedInfo;
  /** Clock for operation times, their expiry and `asNewBranch` (default Date.now). */
  now?: () => number;
  /** Push / pull timeout (default 10 min). */
  timeoutMs?: number;
  /** Operations remembered at most (default `MAX_OPERATIONS`; tests). */
  maxOperations?: number;
  /** After a push or pull changed refs or HEAD (server.ts: refresh the HEAD tracker). */
  onChange?: () => void;
  /** *(auto start, spec §13.15 Agent files)* A pull changed these files (paths in the project), before its operation is done. */
  pulled?: (paths: readonly string[]) => Promise<void>;
  /** A line for the server log (server.ts: the bridge's log). */
  log?: (text: string, level?: 'info' | 'warning' | 'error') => void;
  platform?: NodeJS.Platform;
  /** The runner of push / fetch / merge (default `runGit`; tests wrap it: a merge that dies mid-checkout). */
  runGit?: (args: readonly string[], opts: GitRunOptions) => GitRun;
}

/** A path the merge may change: `git diff --raw` of HEAD and the fetched commit (spec §13.8). */
interface PlanEntry {
  path: string;
  /** In HEAD, with this blob (null: added by the fetched commit). */
  headOid: string | null;
  /** In the fetched commit: mode and object (null: deleted there). */
  theirsMode: string | null;
  theirsOid: string | null;
}

/** What a merge may change, recorded before it runs: enough to undo what it wrote when it dies (spec §13.8). */
interface RestorePlan {
  /** Repository top (paths below are relative to it). */
  top: string;
  entries: PlanEntry[];
  /** Paths added by the fetched commit, and their folders, that were already there before the merge (`true`: as a
   *  folder) — never removed. */
  existed: Map<string, boolean>;
  /** The index lock file, and whether it was there before the merge. */
  lock: string;
  lockExisted: boolean;
}

/** File modes whose content a checkout writes (a regular file, an executable, a symlink). */
const BLOB_MODES = new Set(['100644', '100755', '120000']);

/** Pathspecs per git call (a Windows command line holds 32 767 characters). */
function chunks(paths: string[], maxChars = 8000): string[][] {
  const out: string[][] = [];
  let cur: string[] = [];
  let size = 0;
  for (const p of paths) {
    if (cur.length && size + p.length + 3 > maxChars) {
      out.push(cur);
      cur = [];
      size = 0;
    }
    cur.push(p);
    size += p.length + 3;
  }
  if (cur.length) out.push(cur);
  return out;
}

/** git's object id of a blob with these bytes (`sha1`, or `sha256` for a 64-character object format). */
function blobId(bytes: Buffer, oidLength: number): string {
  return crypto
    .createHash(oidLength === 64 ? 'sha256' : 'sha1')
    .update(`blob ${bytes.length}\0`)
    .update(bytes)
    .digest('hex');
}

/** `git cat-file --batch` of `oids` into `reader` (streamed); rejects when git fails. */
function streamBatch(binary: string, cwd: string, env: NodeJS.ProcessEnv, oids: string[], reader: BlobBatchReader): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, [...PORTABLE_CONFIG, 'cat-file', '--batch'], { cwd, env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    let failure: Error | null = null;
    const timer = setTimeout(() => {
      failure ??= new Error('git cat-file took too long');
      child.kill('SIGKILL');
    }, QUERY_TIMEOUT_MS);
    timer.unref();
    child.stdout!.on('data', (d: Buffer) => {
      if (failure) return;
      try {
        reader.push(d);
      } catch (err) {
        failure = err as Error;
        child.kill('SIGKILL');
      }
    });
    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (failure) return reject(failure);
      if (code !== 0) return reject(new Error(`git cat-file exit ${code}`));
      try {
        reader.end();
      } catch (err) {
        return reject(err);
      }
      resolve();
    });
    child.stdin!.on('error', () => undefined);
    child.stdin!.end(`${oids.join('\n')}\n`);
  });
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
  /** *(tracked prompts)* Whether the commits of `head` hold the conversation; the walk through the history is done once. */
  private talk: { head: string; held: boolean } | null = null;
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

  /** Hosted with the gateway pushing (`auth: github`): the `github` pseudo remote, no remotes of our own (`no-target`). */
  private get gatewayPushes(): boolean {
    return !!this.opts.hosted && this.opts.hosted.push !== 'workspace';
  }

  /** *(M7, auth: password)* Where a sign-in hint sends the user: a terminal tab of the cloud workspace, or a terminal. */
  private get hintPlace(): 'local' | 'workspace' {
    return this.opts.hosted?.push === 'workspace' ? 'workspace' : 'local';
  }

  // ---- reading ----------------------------------------------------------------

  /** A local git call in the project (exit code, stdout); never rejects. */
  private async query(args: string[], cwd = this.opts.root): Promise<GitRunResult> {
    return runGit(args, { cwd, env: { ...this.baseEnv, GIT_OPTIONAL_LOCKS: '0' }, binary: this.binary, timeoutMs: QUERY_TIMEOUT_MS });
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
    if (!remote && this.gatewayPushes && branch && (await this.refExists(`refs/remotes/${GITHUB_REMOTE}/${branch}`))) {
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
    if (s.head) {
      const held = await this.conversationIn(s.head);
      if (held !== null) info.conversation = held;
    }
    if (this.lastPush) info.lastPush = { ...this.lastPush };
    return info;
  }

  /** *(tracked prompts, spec §13.8)* Do the commits a push of `head` sends hold the stored conversation? null: git cannot say. */
  private async conversationIn(head: string): Promise<boolean | null> {
    if (this.talk?.head === head) return this.talk.held;
    const held = await this.git.committedIn([CONVERSATION_DIR], head);
    if (held !== null) this.talk = { head, held };
    return held;
  }

  // ---- POST /api/git/remote ---------------------------------------------------------

  /** `POST /api/git/remote {url, name?}` (local mode only). */
  async addRemote(body: unknown): Promise<GitRemoteInfo> {
    const b = bodyObject(body, '{"url": "https://github.com/<you>/<repo>.git"}');
    if (this.gatewayPushes) {
      throw refusal(409, 'no-target', 'remotes are added in local mode only', `In the cloud, Push goes to the GitHub repository bound to this project — bind one on your dashboard: ${this.opts.hosted!.dashboardUrl}`);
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
    if (this.closed) throw new StoreError(503, 'the server is shutting down', say('Start halugraph again, then try once more.'));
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
        if (op.state === 'running') this.finish(op, { error: { code: 'failed', message: `the ${op.kind} ended without a result`, hint: say('This is a halugraph bug — the server log has details.') } });
      } catch (err) {
        if (op.state === 'running') this.finish(op, { error: { code: 'failed', message: (err as Error).message ?? String(err), hint: say('This may be a halugraph bug — the server log has details.') } });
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
    const run = (this.opts.runGit ?? runGit)(args, {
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
    if (r.killed) return { code: 'failed', message: say`the ${what} was stopped: halugraph is shutting down`, hint: say('Start halugraph again and repeat it.') };
    if (r.timedOut) {
      const minutes = Math.round((this.opts.timeoutMs ?? GIT_REMOTE_TIMEOUT_MS) / 60_000);
      return { code: 'timeout', message: `the ${what} took longer than ${minutes > 0 ? `${minutes} minutes` : 'allowed'} and was stopped`, hint: 'Check the network connection (a very large first push can take long), then try again.' };
    }
    if (r.error) return { code: 'failed', message: `git could not be started: ${r.error}`, hint: say('Check that git is installed and on the PATH of halugraph.') };
    return null;
  }

  private failure(r: GitRunResult, what: string, remote: string): NonNullable<GitOperation['error']> {
    const c = classifyGitFailure(r.stderr, remote, this.hintPlace);
    const text = redactCredentials(r.stderr.trim()).split(/\r?\n/).filter((l) => l.trim() !== '').slice(-6).join('\n');
    return { code: c.code, message: `the ${what} failed${text ? `: ${text}` : ` (git exit ${r.code})`}`, hint: c.hint };
  }

  private noGit(): StoreError {
    return refusal(409, 'no-git', 'this project is not in a git repository', say('halugraph commits every save with git: run "git init" in the project folder (or start halugraph again, which sets it up).'));
  }

  private detached(): StoreError {
    return refusal(409, 'detached-head', 'HEAD is detached (no branch is checked out)', 'Check out a branch in a terminal (git switch <branch>), then try again.');
  }

  private noRemote(what: 'push' | 'pull'): StoreError {
    return refusal(409, 'no-remote', `this project has no git remote to ${what} ${what === 'push' ? 'to' : 'from'}`, 'Add one: POST /api/git/remote {"url": "https://github.com/<you>/<repo>.git"} — the Push button asks for the URL.');
  }

  private noTarget(): StoreError {
    return refusal(409, 'no-target', say('push and pull go through the halugraph page in the cloud'), `Use Push in the project's page (it pushes to the GitHub repository bound on your dashboard: ${this.opts.hosted?.dashboardUrl ?? 'the dashboard'}).`);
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
      const r = await this.remote(op, [...NO_ASKPASS_CONFIG, 'push', '--porcelain', '--progress', ...(setUpstream ? ['-u'] : []), remote, `HEAD:refs/heads/${target}`], env);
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
      if (!peer.loopback) throw new StoreError(403, 'a bundle pull is accepted from this machine only', say('Pull from the halugraph page instead.'));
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
    const top = s.repoRoot;
    op.progress = bundle ? 'Reading the changes from GitHub…' : `Pulling from ${remote}…`;
    this.background(op, async () => {
      const env = await this.remoteEnv();
      // 1. fetch — outside the save lock: a save never waits for the network (spec §13.8)
      let theirs: string | null;
      let message: string;
      if (bundle) {
        const fetch = await this.fetchBundle(op, bundle, env);
        const abnormal = this.abnormal(fetch, 'pull');
        if (abnormal) return this.finish(op, { error: abnormal });
        if (fetch.code !== 0) {
          const text = redactCredentials(fetch.stderr.trim()).split(/\r?\n/).slice(-4).join('\n');
          return this.finish(op, { error: { code: 'failed', message: `the changes from GitHub could not be read: ${text || `git exit ${fetch.code}`}`, hint: 'Try the pull again; if it keeps failing, the repository on GitHub may contain damaged objects.' } });
        }
        theirs = await this.resolveRef(`refs/remotes/${GITHUB_REMOTE}/${bundle.branch}`);
        message = `Merge remote-tracking branch '${GITHUB_REMOTE}/${bundle.branch}'`;
      } else {
        const fetch = await this.remote(op, [...NO_ASKPASS_CONFIG, 'fetch', '--progress', remote, `refs/heads/${branch}`], env);
        const abnormal = this.abnormal(fetch, 'pull');
        if (abnormal) return this.finish(op, { error: abnormal });
        if (fetch.code !== 0) return this.finish(op, { error: this.failure(fetch, 'pull', remote) });
        theirs = await this.resolveRef('FETCH_HEAD');
        const url = (await this.out(['remote', 'get-url', remote]))?.trim();
        message = `Merge branch '${branch}' of ${url ? stripCredentials(url) : remote}`;
      }
      if (!theirs) return this.finish(op, { error: { code: 'failed', message: `the fetched commit of ${remote}/${branch} could not be read`, hint: 'Try the pull again.' } });
      // 2. (D7) no symlink of the fetched commit may lead out of the project — checked before anything is checked out
      const links = await this.linkProblem(theirs, remote);
      if (links) return this.finish(op, { error: links });
      // 3. the merge — under the save lock, with a clean tree; a merge that dies is undone
      op.progress = `Merging the changes from ${remote}…`;
      await this.opts.store.withSaveLock(async () => {
        if (this.closed) return this.finish(op, { error: { code: 'failed', message: say('the pull was stopped: halugraph is shutting down'), hint: say('Start halugraph again and repeat it.') } });
        if ((await this.uncommitted(false)) > 0) {
          const e = this.dirty();
          return this.finish(op, { error: { code: 'dirty', message: e.message, hint: e.hint! } });
        }
        const before = await this.resolveRef('HEAD');
        const plan = before && top ? await this.restorePlan(top, before, theirs) : null;
        const identity = await this.git.identityArgs();
        // (close() may have come while this waited: no merge starts then — remote() checks synchronously too)
        if (this.closed) return this.finish(op, { error: { code: 'failed', message: say('the pull was stopped: halugraph is shutting down'), hint: say('Start halugraph again and repeat it.') } });
        const r = await this.remote(op, [...identity, ...NO_ASKPASS_CONFIG, 'merge', '--no-edit', '-m', message, theirs], env);
        const merging = (await this.query(['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).code === 0;
        // (round 5) git's refusal is read from its own words only (never from a fetched file's name), and a run that
        // was killed, timed out or did not start is none
        const refusal = mergeRefusal(r);
        let restored: { clean: boolean; undid: number } | null = null;
        if (merging) await this.query(['merge', '--abort']);
        else if ((r.code !== 0 || r.timedOut || r.killed || r.error) && plan && (await this.resolveRef('HEAD')) === before) {
          // (round 5) always — no message decides it: the restore undoes only what holds the fetched content, and
          // never a path git said it refused to overwrite (someone's work)
          restored = await this.restore(plan, before!, refusal ?? new Set());
        }
        // (nothing to undo and a clean tree — git stopped before writing, e.g. unrelated histories: nothing to say)
        const undone = restored === null || (restored.undid === 0 && restored.clean) ? '' : restored.clean ? ' The project was put back as it was before the pull.' : ' What the pull wrote was undone where it could be, but the project is not as it was (files changed while the pull ran, or could not be put back): check it with "git status" in a terminal.';
        const abnormal = this.abnormal(r, 'pull');
        if (abnormal) return this.finish(op, { error: { ...abnormal, hint: `${abnormal.hint}${undone}` } });
        if (r.code !== 0) {
          if (merging) {
            return this.finish(op, {
              error: {
                code: 'merge-conflict',
                message: `the changes from ${remote} conflict with this project's changes; nothing was merged`,
                hint: 'Merge in a terminal (git pull, resolve the conflicts, commit), or push as a new branch instead.',
              },
            });
          }
          if (refusal && (restored?.undid ?? 0) === 0) {
            return this.finish(op, { error: { code: 'dirty', message: 'files in the project would be overwritten by the pull; nothing was merged', hint: 'Save (or move away) the files git names, then pull again.' } });
          }
          const failure = this.failure(r, 'pull', remote);
          return this.finish(op, { error: { ...failure, hint: `${failure.hint}${undone}` } });
        }
        const after = (await this.resolveRef('HEAD')) ?? '';
        const merged = after !== '' && after !== before;
        const result: GitPullResult = { merged, fastForward: merged && after === theirs, head: after };
        if (merged) await this.notePulled(before, after);
        this.finish(op, { result });
        this.opts.log?.(merged ? `Pulled ${branch} from ${remote}${result.fastForward ? '' : ' (merged)'} → ${after.slice(0, 7)}` : `Nothing new on ${remote}/${branch}`);
      });
    });
    return structuredClone(op);
  }

  /** Tells `pulled` what changed between the two commits. The pull itself is done: a failure is only logged. */
  private async notePulled(before: string | null, after: string): Promise<void> {
    if (!this.opts.pulled) return;
    try {
      const args = before ? ['diff', '--name-only', '--no-renames', '--relative', '-z', before, after] : ['ls-tree', '-r', '-z', '--name-only', after];
      const list = await this.out(args);
      if (list === null) throw new Error('git could not list them');
      await this.opts.pulled(list.split('\0').filter(Boolean));
    } catch (err) {
      this.opts.log?.(`The files of the pull could not be checked for agent files: ${err instanceof Error ? err.message : String(err)}`, 'warning');
    }
  }

  /** The full sha of a ref's commit, or null. */
  private async resolveRef(ref: string): Promise<string | null> {
    const out = (await this.out(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]))?.trim();
    return out && /^[0-9a-f]{40,64}$/.test(out) ? out : null;
  }

  /**
   * *(D7, spec §13.8)* A symlink of the fetched commit whose target is absolute or leaves the project folder → the
   * operation's error (naming the links), else null. Read with `git ls-tree -r` before anything is checked out.
   */
  private async linkProblem(sha: string, remote: string): Promise<NonNullable<GitOperation['error']> | null> {
    const listed = await listTreeSymlinks(sha, { cwd: this.opts.root, env: this.baseEnv, binary: this.binary, timeoutMs: QUERY_TIMEOUT_MS });
    if ('error' in listed) return { code: 'failed', message: `the changes from ${remote} could not be checked: ${redactCredentials(listed.error)}`, hint: 'Try the pull again.' };
    const hint = say('halugraph does not check out a link whose target is an absolute path or outside the project folder. Remove the link (or make it point inside the project), push that, then pull again.');
    const tooBig = (why: string): NonNullable<GitOperation['error']> => ({ code: 'failed', message: `the changes from ${remote} cannot be checked: ${why}; nothing was merged`, hint: `${hint} A project needs only a few links.` });
    if (listed.refused) return tooBig(listed.refused);
    if (!listed.links.length) return null;
    // (the links are byte strings; so is the prefix then)
    const prefix = Buffer.from((await this.out(['rev-parse', '--show-prefix']))?.replace(/\r?\n$/, '') ?? '', 'utf8').toString('latin1');
    const check = escapingLinks(listed.links, prefix);
    if (check.refused) return tooBig(check.refused);
    const bad = check.problems;
    if (!bad.length) return null;
    const show = (s: string): string => bytesToText(s).slice(0, 200);
    const named = bad.slice(0, 5).map((p) => `"${show(p.path)}" → "${show(p.target)}" (${p.reason})`);
    return {
      code: 'failed',
      message: `the changes from ${remote} contain ${bad.length === 1 ? 'a symbolic link' : `${bad.length} symbolic links`} leading out of the project: ${named.join(', ')}${bad.length > 5 ? ` and ${bad.length - 5} more` : ''}; nothing was merged`,
      hint,
    };
  }

  /** What the merge of `theirs` into `before` may change (see `RestorePlan`). */
  private async restorePlan(top: string, before: string, theirs: string): Promise<RestorePlan | null> {
    const gitDir = (await this.out(['rev-parse', '--absolute-git-dir']))?.trim();
    const diff = await this.out(['diff', '--raw', '-z', '--no-renames', '--no-abbrev', before, theirs]);
    if (!gitDir || diff === null) return null;
    // ":<mode before> <mode theirs> <oid before> <oid theirs> <status>\0<path>\0" per path
    const tokens = diff.split('\0');
    const entries: PlanEntry[] = [];
    for (let i = 0; i + 1 < tokens.length; i += 2) {
      const m = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) [A-Z]/.exec(tokens[i]);
      if (!m) continue;
      const absent = (mode: string): boolean => /^0+$/.test(mode);
      entries.push({ path: tokens[i + 1], headOid: absent(m[1]) ? null : m[3], theirsMode: absent(m[2]) ? null : m[2], theirsOid: absent(m[2]) ? null : m[4] });
    }
    const existed = new Map<string, boolean>();
    for (const e of entries) {
      if (e.headOid !== null) continue;
      const parts = e.path.split('/');
      for (let n = 1; n <= parts.length; n++) {
        const rel = parts.slice(0, n).join('/');
        if (existed.has(rel)) continue;
        const st = fs.lstatSync(path.join(top, ...parts.slice(0, n)), { throwIfNoEntry: false });
        if (st) existed.set(rel, st.isDirectory());
      }
    }
    const lock = path.join(gitDir, 'index.lock');
    return { top, entries, existed, lock, lockExisted: fs.existsSync(lock) };
  }

  /**
   * *(spec §13.8, round 4)* Undo what a merge wrote before it died with HEAD unchanged (a full disk, the timeout, a
   * kill mid-checkout) — and nothing else: the tree may have changed since the clean check (an agent writing files,
   * a terminal). A path the merge touches is put back only when its content is the fetched commit's (`git
   * hash-object` = the blob of `git diff --raw`; a symlink's target hashed here) or a beginning of it (a write cut
   * short, an empty file — compared with `git cat-file --batch` as it streams), or when it was tracked and is now
   * missing; *(round 5)* never a path of `keep` (the ones git named when it refused: someone's changes, an empty
   * file of an agent included). In that order, so a full disk has room first: the index lock this run left, the
   * merge's new files that were not there before and the empty folders it made (removed), then `git reset` (index
   * only) and `git checkout` from HEAD for the rest. `clean`: the tracked tree is clean again; `undid`: how many
   * paths were put back or removed. *(round 6)* The log follows the hint's rule: "was undone" (warning) only when
   * something was undone, an error line whenever the tree is not clean, nothing when neither.
   */
  private async restore(plan: RestorePlan, before: string, keep: ReadonlySet<string>): Promise<{ clean: boolean; undid: number }> {
    if (!plan.lockExisted && fs.existsSync(plan.lock)) await fsp.rm(plan.lock, { force: true }).catch(() => undefined);
    const abs = (rel: string): string => path.join(plan.top, ...rel.split('/'));
    const entries = plan.entries.filter((e) => !keep.has(e.path));
    const written = await this.writtenByMerge(entries, plan.top, abs);
    // tracked files the merge wrote, or removed (put back from HEAD in step 3)
    const back = entries.filter((e) => e.headOid !== null && (written.has(e.path) || !fs.lstatSync(abs(e.path), { throwIfNoEntry: false })));
    let undid = back.length;
    // 1. the merge's new files (the user's untracked files are kept) and the folders it made, while empty
    const folders = new Set<string>();
    for (const e of entries) {
      if (e.headOid !== null || !written.has(e.path) || plan.existed.has(e.path)) continue;
      undid++;
      await fsp.rm(abs(e.path), { force: true }).catch(() => undefined);
      const parts = e.path.split('/');
      for (let n = parts.length - 1; n >= 1; n--) {
        const rel = parts.slice(0, n).join('/');
        if (plan.existed.get(rel) === true) break;
        folders.add(rel);
      }
    }
    for (const rel of [...folders].sort((a, b) => b.split('/').length - a.split('/').length)) await fsp.rmdir(abs(rel)).catch(() => undefined);
    // 2. the index back to HEAD for every path the merge could touch (the work tree is not touched by this)
    for (const chunk of chunks(entries.map((e) => e.path))) await this.query(['--literal-pathspecs', 'reset', '--quiet', before, '--', ...chunk], plan.top);
    // 3. tracked files the merge wrote, or removed, back from HEAD
    for (const chunk of chunks(back.map((e) => e.path))) await this.query(['--literal-pathspecs', 'checkout', before, '--', ...chunk], plan.top);
    const clean = (await this.uncommitted(false)) === 0;
    // (round 6) the same rule as the hint: quiet when nothing was undone and the tree is clean (git's refusal,
    // unrelated histories — the op says "nothing was merged"); an undo is logged only when there was one
    if (undid > 0 && clean) this.opts.log?.('A pull that did not finish was undone: the project is as it was before.', 'warning');
    else if (undid > 0) this.opts.log?.('A pull that did not finish was undone where it could be; the project still has changes — check it with "git status".', 'error');
    else if (!clean) this.opts.log?.('A pull that did not finish left nothing to undo, but the project has changes — check them with "git status".', 'error');
    return { clean, undid };
  }

  /**
   * The paths of the plan whose current content the merge wrote: the fetched commit's blob, or a beginning of it.
   * Regular files are hashed by git (`hash-object`, the path's filters — CRLF and the like — applied) in chunks; the
   * ones that differ and are not longer than the blob are compared byte by byte as `cat-file --batch` streams it.
   */
  private async writtenByMerge(entries: readonly PlanEntry[], top: string, abs: (rel: string) => string): Promise<Set<string>> {
    const written = new Set<string>();
    const files: { e: PlanEntry; size: number }[] = [];
    for (const e of entries) {
      if (e.theirsOid === null || e.theirsMode === null || !BLOB_MODES.has(e.theirsMode)) continue;
      const st = fs.lstatSync(abs(e.path), { throwIfNoEntry: false });
      if (!st) continue;
      if (e.theirsMode === '120000' && st.isSymbolicLink()) {
        try {
          const target = fs.readlinkSync(abs(e.path), { encoding: 'buffer' });
          // (git for Windows writes a link's "/" as "\")
          const forms = process.platform === 'win32' ? [target, Buffer.from(target.toString('utf8').replace(/\\/g, '/'), 'utf8')] : [target];
          if (forms.some((t) => blobId(t, e.theirsOid!.length) === e.theirsOid)) written.add(e.path);
        } catch {
          // unreadable: not shown to be the merge's
        }
      } else if (st.isFile()) {
        // (a link checked out without symlink support — core.symlinks=false — is a file holding its target)
        files.push({ e, size: st.size });
      }
    }
    // equal to the fetched blob (as git would store the file)
    const rest: { e: PlanEntry; size: number }[] = [];
    for (const chunk of chunks(files.map((f) => f.e.path))) {
      const r = await this.query(['--literal-pathspecs', 'hash-object', '--', ...chunk], top);
      const oids = r.code === 0 ? r.stdout.split(/\r?\n/).filter((l) => l !== '') : [];
      const set = new Set(chunk);
      const these = files.filter((f) => set.has(f.e.path));
      these.forEach((f, i) => {
        if (oids.length === these.length && oids[i] === f.e.theirsOid) written.add(f.e.path);
        else if (oids.length !== these.length || oids[i] !== f.e.headOid) rest.push(f);
      });
    }
    if (!rest.length) return written;
    // a beginning of the fetched blob (a write cut short): streamed, never held
    const byOid = new Map<string, { e: PlanEntry; size: number; fd: number; same: boolean }[]>();
    for (const f of rest) {
      let fd: number;
      try {
        fd = fs.openSync(abs(f.e.path), 'r');
      } catch {
        continue;
      }
      const list = byOid.get(f.e.theirsOid!) ?? [];
      list.push({ ...f, fd, same: true });
      byOid.set(f.e.theirsOid!, list);
    }
    if (!byOid.size) return written;
    try {
      let cur: { e: PlanEntry; size: number; fd: number; same: boolean }[] = [];
      let offset = 0;
      const scratch = Buffer.alloc(64 * 1024);
      const reader = new BlobBatchReader(0, {
        start: (oid, size) => {
          cur = byOid.get(oid) ?? [];
          offset = 0;
          for (const c of cur) c.same = c.size <= size;
        },
        data: (piece) => {
          for (const c of cur) {
            if (!c.same || offset >= c.size) continue;
            for (let at = 0, n = Math.min(piece.length, c.size - offset); at < n && c.same; ) {
              const len = Math.min(scratch.length, n - at);
              const got = fs.readSync(c.fd, scratch, 0, len, offset + at);
              if (got !== len || Buffer.compare(scratch.subarray(0, len), piece.subarray(at, at + len)) !== 0) c.same = false;
              at += len;
            }
          }
          offset += piece.length;
        },
        end: () => {
          for (const c of cur) if (c.same && offset >= c.size) written.add(c.e.path);
          cur = [];
        },
      });
      await streamBatch(this.binary, top, { ...this.baseEnv, GIT_OPTIONAL_LOCKS: '0' }, [...byOid.keys()], reader);
    } catch {
      // unreadable: what was not shown to be the merge's stays
    } finally {
      for (const list of byOid.values()) for (const c of list) fs.closeSync(c.fd);
    }
    return written;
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
    if (!isValidBranchName(b.branch)) throw new StoreError(400, say`"${b.branch.slice(0, 200)}" is not a branch name halugraph pulls`, hint);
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
