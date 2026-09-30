/**
 * Minimal git wrapper for a project folder (spec §5.5). Every call is `execFile('git', …)` with
 * `cwd = root` — never a shell — so messages and paths are passed verbatim.
 *
 * Scope: `git add` always uses the pathspec `.` (the project folder). For a project nested inside a
 * larger repository, `commit` and `log` use it too, so vibegraph never commits (or shows) anything
 * outside the project and leaves whatever the user staged elsewhere untouched. For a project that is
 * its own repository they run without a pathspec — identical content, but a commit then also works
 * while a merge is in progress (git refuses partial commits during a merge) and `log` shows the full
 * history.
 *
 * Commits are serialized per root (across Git instances) and retried while a foreign `index.lock`
 * exists (e.g. the agent running git at the same moment).
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CommitInfo } from '../shared/types';
import { Mutex } from './fsutil';

export const FALLBACK_NAME = 'vibegraph';
export const FALLBACK_EMAIL = 'vibegraph@localhost';
/** Used when commitAll is given an empty / blank message. */
export const DEFAULT_COMMIT_MESSAGE = 'vibegraph: save';

/** Environment variables that would redirect git away from `cwd` (set e.g. inside git hooks). */
const REDIRECTING_ENV = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE'];
const LOCK_RETRIES = 40;
const LOCK_RETRY_MS = 100;

/** A failed git invocation. `code` is the exit code, or a spawn error code such as 'ENOENT'. */
export class GitError extends Error {
  readonly code: number | string | null;
  readonly stderr: string;
  readonly args: string[];

  constructor(message: string, code: number | string | null, stderr: string, args: string[]) {
    super(message);
    this.name = 'GitError';
    this.code = code;
    this.stderr = stderr;
    this.args = args;
  }
}

export interface GitOptions {
  /** git executable (default "git", resolved via PATH). */
  binary?: string;
  /** Base environment (default process.env). Redirecting variables like GIT_DIR are always removed. */
  env?: NodeJS.ProcessEnv;
  /** Per-invocation timeout (default 60 s). */
  timeoutMs?: number;
}

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

const commitLocks = new Map<string, Mutex>();

function lockFor(root: string): Mutex {
  let m = commitLocks.get(root);
  if (!m) {
    m = new Mutex();
    commitLocks.set(root, m);
  }
  return m;
}

function realpathOr(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/** args without `-c key=value` pairs (for readable error messages). */
function withoutConfigArgs(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-c') i++;
    else out.push(args[i]);
  }
  return out;
}

/** `list` in slices of `size` (keeps command lines short). */
function chunks<T>(list: readonly T[], size = 200): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class Git {
  readonly root: string;
  private readonly binary: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly timeoutMs: number;

  constructor(root: string, opts: GitOptions = {}) {
    this.root = path.resolve(root);
    this.binary = opts.binary ?? 'git';
    this.timeoutMs = opts.timeoutMs ?? 60_000;
    const env: NodeJS.ProcessEnv = { ...(opts.env ?? process.env), GIT_TERMINAL_PROMPT: '0' };
    for (const key of REDIRECTING_ENV) delete env[key];
    this.env = env;
  }

  /** true when the git executable can be run. */
  async isAvailable(): Promise<boolean> {
    try {
      const r = await this.run(['--version'], { cwd: os.tmpdir() });
      return r.code === 0 && r.stdout.startsWith('git version');
    } catch {
      return false;
    }
  }

  /** true when root is inside a git work tree (its own repository or a parent's). */
  async isRepo(): Promise<boolean> {
    if (!this.rootExists()) return false;
    try {
      const r = await this.run(['rev-parse', '--is-inside-work-tree'], { allow: [128], readOnly: true });
      return r.code === 0 && r.stdout.trim() === 'true';
    } catch {
      return false;
    }
  }

  /** Absolute top-level folder of the work tree containing root (symlinks resolved), or null. */
  async toplevel(): Promise<string | null> {
    if (!this.rootExists()) return null;
    try {
      const r = await this.run(['rev-parse', '--show-toplevel'], { allow: [128], readOnly: true });
      const top = r.stdout.trim();
      return r.code === 0 && top ? path.resolve(top) : null;
    } catch {
      return null;
    }
  }

  /**
   * true when root lies inside a work tree whose ignore rules exclude it (e.g. a `$HOME` dotfiles
   * repository ignoring `*`): `git add` refuses such paths, so saves could never be committed there.
   * Not a repository / missing folder → false.
   */
  async isIgnored(): Promise<boolean> {
    if (!this.rootExists()) return false;
    try {
      const r = await this.run(['check-ignore', '--quiet', '--', '.'], { allow: [1, 128], readOnly: true });
      return r.code === 0;
    } catch {
      return false;
    }
  }

  /**
   * `git init` in root (created if missing). The initial branch is "main" unless the user configured
   * init.defaultBranch. Re-running on an existing repository is harmless.
   */
  async init(): Promise<void> {
    await fs.promises.mkdir(this.root, { recursive: true });
    const configured = await this.run(['config', '--get', 'init.defaultBranch'], { allow: [1] });
    const args = ['init', '--quiet'];
    if (configured.code !== 0) args.push('--initial-branch=main');
    const r = await this.run(args, { allow: [129] });
    if (r.code !== 0) await this.run(['init', '--quiet']); // git < 2.28 has no --initial-branch
  }

  /** Full sha of HEAD, or null (no commits yet / not a repository). */
  async head(): Promise<string | null> {
    if (!this.rootExists()) return null;
    const r = await this.run(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { allow: [1, 128], readOnly: true });
    const sha = r.stdout.trim();
    return r.code === 0 && /^[0-9a-f]{40,64}$/.test(sha) ? sha : null;
  }

  /**
   * `git add -A -- .` then, only if something is staged under root, `git commit -m <message>` (scoped to
   * root with `-- .` when root is nested inside a larger repository, see the module header).
   * Uses `-c user.name=vibegraph -c user.email=vibegraph@localhost` only for the parts of the identity
   * that are not configured. Returns the new commit's full sha, or null when there was nothing to commit.
   * Concurrent calls (also from other Git instances for the same root) run one after another.
   *
   * `removed`: paths (relative to root, taken literally) the caller deleted. They are dropped from the
   * index first (`git rm --cached --ignore-unmatch`), so a case-only rename (Foo.yml deleted, foo.yml
   * written) is committed as such where git runs with core.ignorecase (macOS / Windows): `git add -A`
   * alone would stage the deletion but skip foo.yml as "already tracked" (or keep the old spelling).
   * A removed path that exists again is simply re-added by `git add -A`.
   *
   * `leaveUntracked`: paths (relative to root, literal) that stay out of the commit when git does not
   * track them yet — uploaded attachments no saved graph references (spec §12: "uploaded bytes are only
   * committed when referenced at save"). They are staged by `git add -A` like everything else and then
   * dropped from the index again (`git rm --cached`); a path git already tracked (committed earlier, or
   * staged by the user) is left alone. Missing paths are fine.
   */
  commitAll(message: string, opts: { removed?: readonly string[]; leaveUntracked?: readonly string[] } = {}): Promise<string | null> {
    const text = typeof message === 'string' && message.trim() ? message : DEFAULT_COMMIT_MESSAGE;
    const removed = [...new Set(opts.removed ?? [])].filter((p) => typeof p === 'string' && p !== '');
    const untracked = [...new Set(opts.leaveUntracked ?? [])].filter((p) => typeof p === 'string' && p !== '');
    return lockFor(this.root).run(async () => {
      for (const chunk of chunks(removed)) {
        await this.withLockRetry(['--literal-pathspecs', 'rm', '--cached', '--quiet', '--ignore-unmatch', '--', ...chunk]);
      }
      const known = untracked.length ? await this.trackedUnlocked(untracked) : new Set<string>();
      await this.withLockRetry(['add', '-A', '--', '.']);
      const holdBack = untracked.filter((p) => !known.has(p));
      for (const chunk of chunks(holdBack)) {
        await this.withLockRetry(['--literal-pathspecs', 'rm', '--cached', '--quiet', '--ignore-unmatch', '--', ...chunk]);
      }
      const staged = await this.run(['diff', '--cached', '--quiet', '--', '.'], { allow: [1] });
      if (staged.code === 0) return null;
      const identity = await this.identityArgs();
      await this.withLockRetry([...identity, 'commit', '--quiet', '-m', text, ...(await this.scope())]);
      const sha = await this.head();
      if (!sha) throw new GitError('git commit succeeded but HEAD is missing', null, '', ['rev-parse', 'HEAD']);
      return sha;
    });
  }

  /**
   * Commit only `paths` (relative to root, taken literally): `git add -A` of those paths, then
   * `git commit --only -- <paths>` — whatever else the user has pending (unstaged edits, untracked files,
   * even staged changes) stays exactly as it was. Paths the repository ignores are skipped. Returns the
   * new commit's sha, or null when none of the paths has anything to commit — or when a merge,
   * cherry-pick or revert is in progress (nothing is touched then). Used by `vibegraph init`
   * in an existing repository (it commits the files it created, never the user's work).
   */
  commitPaths(message: string, paths: readonly string[]): Promise<string | null> {
    const text = typeof message === 'string' && message.trim() ? message : DEFAULT_COMMIT_MESSAGE;
    const wanted = [...new Set(paths)].filter((p) => typeof p === 'string' && p !== '');
    return lockFor(this.root).run(async () => {
      // git refuses partial commits while a merge / cherry-pick / revert is in progress: leave the files
      // and the index alone — they go into the user's own commit (or the next save) instead
      for (const ref of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD']) {
        const r = await this.run(['rev-parse', '-q', '--verify', ref], { allow: [1, 128], readOnly: true });
        if (r.code === 0) return null;
      }
      const ignored = new Set<string>();
      for (const chunk of chunks(wanted)) {
        // untracked files the ignore rules exclude (`git add` refuses those); -z: NUL-separated, never quoted
        const r = await this.run(['--literal-pathspecs', 'ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--', ...chunk], { readOnly: true });
        for (const file of r.stdout.split('\0')) if (file) ignored.add(file);
      }
      const list = wanted.filter((p) => !ignored.has(p));
      if (!list.length) return null;
      for (const chunk of chunks(list)) await this.withLockRetry(['--literal-pathspecs', 'add', '-A', '--', ...chunk]);
      const staged = await this.run(['--literal-pathspecs', 'diff', '--cached', '--quiet', '--', ...list], { allow: [1] });
      if (staged.code === 0) return null;
      const identity = await this.identityArgs();
      await this.withLockRetry([...identity, '--literal-pathspecs', 'commit', '--quiet', '-m', text, '--only', '--', ...list]);
      const sha = await this.head();
      if (!sha) throw new GitError('git commit succeeded but HEAD is missing', null, '', ['rev-parse', 'HEAD']);
      return sha;
    });
  }

  /**
   * Which of `paths` (relative to root, literal) git tracks — in the index, i.e. committed or staged.
   * Not a repository / missing folder → an empty set.
   */
  async tracked(paths: readonly string[]): Promise<Set<string>> {
    const wanted = [...new Set(paths)].filter((p) => typeof p === 'string' && p !== '');
    if (!wanted.length || !this.rootExists()) return new Set();
    try {
      return await this.trackedUnlocked(wanted);
    } catch {
      return new Set();
    }
  }

  /** `git ls-files -z --cached` of `paths` (chunked); paths come back relative to root. */
  private async trackedUnlocked(paths: readonly string[]): Promise<Set<string>> {
    const out = new Set<string>();
    const wanted = new Set(paths);
    for (const chunk of chunks(paths)) {
      const r = await this.run(['--literal-pathspecs', 'ls-files', '-z', '--cached', '--', ...chunk], { readOnly: true });
      for (const file of r.stdout.split('\0')) if (file && wanted.has(file)) out.add(file);
    }
    return out;
  }

  /**
   * The last `limit` commits, newest first: the whole history when root is the repository's top level,
   * only commits touching root when it is nested in a larger repository. Not a repository / no commits → [].
   */
  async log(limit = 50): Promise<CommitInfo[]> {
    const n = Math.floor(Number(limit));
    if (!Number.isFinite(n) || n <= 0 || !this.rootExists()) return [];
    const format = ['%H', '%h', '%an', '%aI', '%B'].join('%x1f');
    const r = await this.run(
      ['-c', 'log.showSignature=false', '-c', 'i18n.logOutputEncoding=UTF-8', 'log', '-z', `-n${Math.min(n, 100_000)}`, `--format=${format}`, ...(await this.scope())],
      { allow: [128], readOnly: true },
    );
    if (r.code !== 0) return [];
    const commits: CommitInfo[] = [];
    for (const record of r.stdout.split('\0')) {
      if (!record.trim()) continue;
      const parts = record.split('\u001f');
      if (parts.length < 5) continue;
      const [sha, short, author, date] = parts;
      const message = parts.slice(4).join('\u001f').replace(/\n+$/, '');
      commits.push({ sha: sha.trim(), short, author, date, message });
    }
    return commits;
  }

  // -------------------------------------------------------------------------

  private rootExists(): boolean {
    try {
      return fs.statSync(this.root).isDirectory();
    } catch {
      return false;
    }
  }

  /** Pathspec for commit / log: `-- .` when root is nested inside a larger repository, else none. */
  private async scope(): Promise<string[]> {
    const top = await this.toplevel();
    return top !== null && realpathOr(top) !== realpathOr(this.root) ? ['--', '.'] : [];
  }

  /**
   * `-c user.name=…` / `-c user.email=…` for the parts of the identity git cannot find in its config
   * (an `EMAIL` environment variable also counts as a configured address, as it does for git itself).
   */
  private async identityArgs(): Promise<string[]> {
    const args: string[] = [];
    const name = await this.run(['config', '--get', 'user.name'], { allow: [1] });
    if (name.code !== 0 || !name.stdout.trim()) args.push('-c', `user.name=${FALLBACK_NAME}`);
    const email = await this.run(['config', '--get', 'user.email'], { allow: [1] });
    const envEmail = this.env.EMAIL?.trim();
    if ((email.code !== 0 || !email.stdout.trim()) && !envEmail) args.push('-c', `user.email=${FALLBACK_EMAIL}`);
    return args;
  }

  /** Run a mutating command, retrying while another process holds `.git/index.lock`. */
  private async withLockRetry(args: string[]): Promise<RunResult> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.run(args);
      } catch (err) {
        const lockBusy = err instanceof GitError && /index\.lock|Unable to create .*\.lock/i.test(err.stderr);
        if (!lockBusy || attempt >= LOCK_RETRIES) throw err;
        await sleep(LOCK_RETRY_MS);
      }
    }
  }

  /**
   * execFile git. Resolves with the exit code when it is 0 or listed in `allow`; otherwise rejects
   * with GitError (also for spawn failures and timeouts).
   */
  private run(args: string[], opts: { allow?: number[]; cwd?: string; readOnly?: boolean } = {}): Promise<RunResult> {
    const env = opts.readOnly ? { ...this.env, GIT_OPTIONAL_LOCKS: '0' } : this.env;
    return new Promise((resolve, reject) => {
      const child = execFile(
        this.binary,
        args,
        { cwd: opts.cwd ?? this.root, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: this.timeoutMs, windowsHide: true },
        (error, stdout, stderr) => {
          if (!error) {
            resolve({ code: 0, stdout, stderr });
            return;
          }
          const e = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null };
          const cmd = `git ${withoutConfigArgs(args).join(' ')}`.slice(0, 200);
          if (e.killed || (e.signal && typeof e.code !== 'number')) {
            reject(new GitError(`${cmd} timed out after ${this.timeoutMs} ms`, null, stderr, args));
            return;
          }
          if (typeof e.code === 'number') {
            if (opts.allow?.includes(e.code)) resolve({ code: e.code, stdout, stderr });
            else reject(new GitError(`${cmd} failed (exit ${e.code}): ${stderr.trim() || stdout.trim()}`, e.code, stderr, args));
            return;
          }
          const cwd = opts.cwd ?? this.root;
          const reason = e.code !== 'ENOENT' ? e.message : fs.existsSync(cwd) ? 'git is not installed (or not on PATH)' : `folder ${cwd} does not exist`;
          reject(new GitError(`${cmd}: ${reason}`, e.code ?? null, stderr ?? '', args));
        },
      );
      child.stdin?.end();
    });
  }
}
