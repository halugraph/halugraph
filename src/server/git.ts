/**
 * Minimal git wrapper for a project folder (spec §5.5). Every call is `execFile('git', …)` with
 * `cwd = root` — never a shell — so messages and paths are passed verbatim.
 *
 * Scope: `git add` always uses the pathspec `.` (the project folder). For a project nested inside a
 * larger repository, `commit` and `log` use it too, so halugraph never commits (or shows) anything
 * outside the project and leaves whatever the user staged elsewhere untouched. For a project that is
 * its own repository they run without a pathspec — identical content, but a commit then also works
 * while a merge is in progress (git refuses partial commits during a merge) and `log` shows the full
 * history.
 *
 * Commits are serialized per root (across Git instances) and retried while a foreign `index.lock`
 * exists (e.g. the agent running git at the same moment).
 *
 * Portability (spec §10): every call passes `-c core.safecrlf=false` (a user's `core.autocrlf=true` +
 * `core.safecrlf=true`, common on Windows, would otherwise make `git add` of an LF file fatal: "LF would be
 * replaced by CRLF"), `-c core.longpaths=true` (Git for Windows: paths over 260 characters) and
 * `-c core.quotepath=false` (unicode names unquoted). The project's own `.gitattributes` (`* text=auto
 * eol=lf`, seeded by init) keeps line endings LF in the repository. Where git does not trust the file
 * system's executable bit (`core.fileMode=false`, the Windows default), paths given as `executable` are
 * committed as 100755 anyway (`git update-index --chmod=+x`), so a project made on Windows still has an
 * executable `tools/cmd/halugraph-client` when cloned on Linux / macOS.
 */
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CommitInfo } from '../shared/types';
import { Mutex } from './fsutil';
import { sameFolder } from './paths';

export const FALLBACK_NAME = 'halugraph';
export const FALLBACK_EMAIL = 'halugraph@localhost';
/** Used when commitAll is given an empty / blank message. */
export const DEFAULT_COMMIT_MESSAGE = 'halugraph: save';

/** Environment variables that would redirect git away from `cwd` (set e.g. inside git hooks). */
export const REDIRECTING_ENV: readonly string[] = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE'];
const LOCK_RETRIES = 40;
const LOCK_RETRY_MS = 100;
/** Config every invocation gets (see the module header). */
export const PORTABLE_CONFIG: readonly string[] = ['-c', 'core.safecrlf=false', '-c', 'core.longpaths=true', '-c', 'core.quotepath=false'];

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

/** The distinct non-empty string paths of `paths`. */
function uniquePaths(paths: readonly string[] | undefined): string[] {
  return [...new Set(paths ?? [])].filter((p) => typeof p === 'string' && p !== '');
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
   * Uses `-c user.name=halugraph -c user.email=halugraph@localhost` only for the parts of the identity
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
  commitAll(message: string, opts: { removed?: readonly string[]; leaveUntracked?: readonly string[]; executable?: readonly string[] } = {}): Promise<string | null> {
    const text = typeof message === 'string' && message.trim() ? message : DEFAULT_COMMIT_MESSAGE;
    const removed = uniquePaths(opts.removed);
    const untracked = uniquePaths(opts.leaveUntracked);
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
      await this.markExecutable(uniquePaths(opts.executable));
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
   * cherry-pick or revert is in progress (nothing is touched then). Used by `halugraph init`
   * in an existing repository (it commits the files it created, never the user's work).
   *
   * `executable`: paths among `paths` committed as 100755 whatever the file system says (see the module
   * header). `git commit --only` re-reads modes from the file system, so with such paths the commit is
   * built in a temporary index instead (HEAD + exactly these paths), then the real index gets the same
   * entries — the user's own staged changes stay out of the commit and in the index, as with `--only`.
   */
  commitPaths(message: string, paths: readonly string[], opts: { executable?: readonly string[] } = {}): Promise<string | null> {
    const text = typeof message === 'string' && message.trim() ? message : DEFAULT_COMMIT_MESSAGE;
    const wanted = uniquePaths(paths);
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
      const listed = new Set(list);
      const executable = await this.markExecutable(uniquePaths(opts.executable).filter((p) => listed.has(p)));
      const staged = await this.run(['--literal-pathspecs', 'diff', '--cached', '--quiet', '--', ...list], { allow: [1] });
      if (staged.code === 0) return null;
      const identity = await this.identityArgs();
      if (executable.length) await this.commitInTempIndex(identity, text, list, executable);
      else await this.withLockRetry([...identity, '--literal-pathspecs', 'commit', '--quiet', '-m', text, '--only', '--', ...list]);
      const sha = await this.head();
      if (!sha) throw new GitError('git commit succeeded but HEAD is missing', null, '', ['rev-parse', 'HEAD']);
      return sha;
    });
  }

  /**
   * `git update-index --chmod=+x` for those of `paths` that are in the index (see the module header);
   * returns them. Where the file system's executable bit is trusted and set, this changes nothing.
   */
  private async markExecutable(paths: readonly string[], env?: NodeJS.ProcessEnv): Promise<string[]> {
    if (!paths.length) return [];
    const inIndex = await this.trackedUnlocked(paths, env);
    const list = paths.filter((p) => inIndex.has(p));
    for (const chunk of chunks(list)) await this.withLockRetry(['update-index', '--chmod=+x', '--', ...chunk], { env });
    return list;
  }

  /**
   * Commit HEAD + exactly `list` (as in the working tree, `executable` as 100755) through a temporary
   * index (`GIT_INDEX_FILE` in the git dir, removed afterwards). The caller staged `list` in the real
   * index already, so both indexes agree on those paths afterwards.
   */
  private async commitInTempIndex(identity: string[], text: string, list: string[], executable: string[]): Promise<void> {
    const gitDir = (await this.run(['rev-parse', '--absolute-git-dir'], { readOnly: true })).stdout.trim();
    const index = path.join(gitDir, `halugraph-index-${process.pid}-${randomBytes(6).toString('hex')}`);
    const env = { ...this.env, GIT_INDEX_FILE: index };
    try {
      if (await this.head()) await this.run(['read-tree', 'HEAD'], { env });
      for (const chunk of chunks(list)) await this.run(['--literal-pathspecs', 'add', '-A', '--', ...chunk], { env });
      await this.markExecutable(executable, env);
      await this.withLockRetry([...identity, 'commit', '--quiet', '-m', text], { env });
    } finally {
      await Promise.all([index, `${index}.lock`].map((f) => fs.promises.rm(f, { force: true }).catch(() => undefined)));
    }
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

  /** `git ls-files -z --cached` of `paths` (chunked; of the index `env` names, default the real one); paths come back relative to root. */
  private async trackedUnlocked(paths: readonly string[], env?: NodeJS.ProcessEnv): Promise<Set<string>> {
    const out = new Set<string>();
    const wanted = new Set(paths);
    for (const chunk of chunks(paths)) {
      const r = await this.run(['--literal-pathspecs', 'ls-files', '-z', '--cached', '--', ...chunk], { readOnly: true, env });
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
    return top !== null && !sameFolder(top, this.root) ? ['--', '.'] : [];
  }

  /**
   * `-c user.name=…` / `-c user.email=…` for the parts of the identity git cannot find in its config
   * (an `EMAIL` environment variable also counts as a configured address, as it does for git itself).
   * *(M7)* Also used by the pull's merge commit (gitRoutes.ts).
   */
  async identityArgs(): Promise<string[]> {
    // one git process for both (a process start costs ~10× more on Windows); the last value wins, as in git
    const r = await this.run(['config', '-z', '--get-regexp', '^user\\.(name|email)$'], { allow: [1] });
    const values = new Map<string, string>();
    for (const record of r.stdout.split('\0')) {
      const nl = record.indexOf('\n');
      if (nl > 0) values.set(record.slice(0, nl).toLowerCase(), record.slice(nl + 1));
    }
    const args: string[] = [];
    if (!values.get('user.name')?.trim()) args.push('-c', `user.name=${FALLBACK_NAME}`);
    const envEmail = this.env.EMAIL?.trim();
    if (!values.get('user.email')?.trim() && !envEmail) args.push('-c', `user.email=${FALLBACK_EMAIL}`);
    return args;
  }

  /** Run a mutating command, retrying while another process holds `.git/index.lock`. */
  private async withLockRetry(args: string[], opts: { env?: NodeJS.ProcessEnv } = {}): Promise<RunResult> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.run(args, opts);
      } catch (err) {
        const lockBusy = err instanceof GitError && /index\.lock|Unable to create .*\.lock/i.test(err.stderr);
        if (!lockBusy || attempt >= LOCK_RETRIES) throw err;
        await sleep(LOCK_RETRY_MS);
      }
    }
  }

  /**
   * execFile git (with PORTABLE_CONFIG). Resolves with the exit code when it is 0 or listed in `allow`;
   * otherwise rejects with GitError (also for spawn failures and timeouts). `env` replaces the environment.
   */
  private run(args: string[], opts: { allow?: number[]; cwd?: string; readOnly?: boolean; env?: NodeJS.ProcessEnv } = {}): Promise<RunResult> {
    const base = opts.env ?? this.env;
    const env = opts.readOnly ? { ...base, GIT_OPTIONAL_LOCKS: '0' } : base;
    return new Promise((resolve, reject) => {
      const child = execFile(
        this.binary,
        [...PORTABLE_CONFIG, ...args],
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
