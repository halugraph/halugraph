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
 *
 * *(plugins, spec §2, §5 Git)* Claude Code's personal files for one project (`PERSONAL_FILES`:
 * `.claude/settings.local.json`, `CLAUDE.local.md`, relative to the project): a save never commits their content, added
 * or changed, but does commit their removal from the index. One rule for both kinds of project: after `git add -A -- .`
 * (no pathspec of the add names them, so an ignored file, a linked or a submodule `.claude` never make git refuse —
 * reading and writing their index entries does not either), each one's index entry is set back to what it was: HEAD's
 * entry when the index had one before the save (a change — staged by `add -A`, by the user or an agent — or a
 * deletion from disk stays out), none otherwise (a new file, also one the user staged with `git add -f`, stays
 * untracked; a `git rm --cached <file>` stays staged and is committed — how a user stops tracking one). A nested
 * project commits exactly the index's part under root (`git commit` through a temporary index: HEAD with root's
 * entries replaced by the real index's), never `commit -- .`, which takes the working tree's version and would drop
 * a staged removal; during a merge it fails as before (git refuses partial commits). That commit (and `commitPaths`'
 * temporary-index commit) holds the real index's lock from `read-tree` until it returns (`withIndexLock`), so no other
 * commit can land in between and be reverted; no lock is ever removed automatically (as git): a save that waited in
 * vain names the file and who left it (`INDEX_LOCK_MARKER`). `ensurePersonalExcludes()` (server.ts, once at start) adds both, anchored at the repository's top level
 * (`git rev-parse --show-prefix`), to its `info/exclude` (`git rev-parse --git-path info/exclude`: a linked worktree
 * shares its repository's), so an older project without the `.gitignore` lines shows no change for them; it only
 * appends what is missing, in the file's own line endings (a prefix with a line break gets no line: gitignore cannot
 * hold one). Pathspec variables of the environment (`GIT_LITERAL_PATHSPECS` …) are removed: halugraph's pathspecs say
 * what they mean.
 */
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CommitInfo } from '../shared/types';
import { Mutex } from './fsutil';
import { StoreError, sameFolder } from './paths';
import { say } from './siteWords';

export const FALLBACK_NAME = 'halugraph';
export const FALLBACK_EMAIL = 'halugraph@localhost';
/** Used when commitAll is given an empty / blank message. */
export const DEFAULT_COMMIT_MESSAGE = 'halugraph: save';

/** Environment variables that would redirect git away from `cwd` (set e.g. inside git hooks). */
export const REDIRECTING_ENV: readonly string[] = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE'];
/** Environment variables that change what every pathspec means (halugraph's pathspecs say it themselves). */
export const PATHSPEC_ENV: readonly string[] = ['GIT_LITERAL_PATHSPECS', 'GIT_GLOB_PATHSPECS', 'GIT_NOGLOB_PATHSPECS', 'GIT_ICASE_PATHSPECS'];
/** *(plugins, spec §2)* Claude Code's personal files for one project, relative to it: never saved (see the module header). */
export const PERSONAL_FILES: readonly string[] = ['.claude/settings.local.json', 'CLAUDE.local.md'];
/**
 * The first words of the real index's lock while halugraph holds it (`withIndexLock`): git writes index data there
 * (`DIRC…`), never this. Only for the error a waiting save gives (`lockHolder`): no lock is ever removed
 * automatically — ours neither — as git never removes one (a halugraph or a git that died leaves it; a lock read as
 * stale can change hands before it is removed, and removing a live one of git's lets git write our text as the index).
 */
export const INDEX_LOCK_MARKER = 'halugraph commit lock';
/** A file's index (or tree) entry: `<mode> <sha>` (stage 0), or null. */
type Entry = string | null;
/** Refs of an operation in progress: git refuses partial commits while one exists. */
const IN_PROGRESS_REFS: readonly string[] = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD'];
/** The comment above the lines `ensurePersonalExcludes` adds. */
const PERSONAL_EXCLUDE_COMMENT = "# halugraph: Claude Code's personal files of a project (its local settings, your notes) — never saved";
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

/** Does process `pid` run (on this computer)? EPERM: it runs, as someone else. */
function processRuns(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Who holds `lock`, for the error of a save that waited in vain (it only reads the file — never removes it): a halugraph
 * that stopped (`INDEX_LOCK_MARKER`, this computer, a pid that no longer runs) — then it may be deleted when nothing
 * runs in the repository —, one that runs, one on another computer, or git's usual meaning for any other lock.
 */
async function lockHolder(lock: string): Promise<string> {
  const usual = 'Another git process seems to be running in this repository; if none is, remove the file.';
  let text = '';
  try {
    const fh = await fs.promises.open(lock, 'r');
    try {
      const buf = Buffer.alloc(256);
      const { bytesRead } = await fh.read(buf, 0, 256, 0);
      text = buf.subarray(0, bytesRead).toString('utf8');
    } finally {
      await fh.close();
    }
  } catch {
    return usual;
  }
  const m = new RegExp(`^${INDEX_LOCK_MARKER} pid=(\\d+) host=(\\S+) token=\\S+\\n$`).exec(text);
  if (!m) return usual;
  const pid = Number(m[1]);
  if (m[2] !== os.hostname()) return say`halugraph on ${m[2]} (pid ${pid}) holds it; if it no longer runs, delete the file when no git command and no halugraph runs in this repository.`;
  if (processRuns(pid)) return say`halugraph (pid ${pid}) is saving in this repository; try again when it is done.`;
  return say`It was left by a halugraph that stopped (pid ${pid}): delete it when no git command and no halugraph runs in this repository.`;
}

/**
 * *(plugins)* The `info/exclude` line for `file` (project-relative) of a project at `prefix` below the repository's top
 * level (`git rev-parse --show-prefix`: forward slashes, a trailing slash, '' at the top): anchored with a leading `/`
 * (so never a comment or a negation), `\`, `*`, `?` and `[` escaped — the line matches exactly that path. null for a
 * path with a line break (CR or LF): a gitignore line cannot hold one.
 */
export function excludeLine(prefix: string, file: string): string | null {
  const p = prefix + file;
  if (/[\r\n]/.test(p)) return null;
  return `/${p.replace(/[\\*?[]/g, (c) => `\\${c}`)}`;
}

/**
 * *(plugins)* The file `git rev-parse --git-path <x>` names, run in `root`: git answers relative to that folder or
 * absolute (Git for Windows: `C:/…`). Empty → null.
 */
export function gitPathFile(root: string, output: string, platform: NodeJS.Platform = process.platform): string | null {
  const answer = output.replace(/[\r\n]+$/, '');
  if (!answer) return null;
  return (platform === 'win32' ? path.win32 : path.posix).resolve(root, answer);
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
    for (const key of [...REDIRECTING_ENV, ...PATHSPEC_ENV]) delete env[key];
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
   * `git add -A -- .` then, only if something is staged under root, `git commit -m <message>` (a nested root:
   * through a temporary index holding HEAD plus the index's part under root, see the module header). *(plugins)*
   * Claude Code's personal files: their content never, their removal from the index yes (module header).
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
      const before = await this.indexEntries(PERSONAL_FILES);
      await this.withLockRetry(['add', '-A', '--', '.']);
      await this.keepPersonalOut(PERSONAL_FILES, before);
      const holdBack = untracked.filter((p) => !known.has(p));
      for (const chunk of chunks(holdBack)) {
        await this.withLockRetry(['--literal-pathspecs', 'rm', '--cached', '--quiet', '--ignore-unmatch', '--', ...chunk]);
      }
      await this.markExecutable(uniquePaths(opts.executable));
      const staged = await this.run(['diff', '--cached', '--quiet', '--', '.'], { allow: [1] });
      if (staged.code === 0) return null;
      const identity = await this.identityArgs();
      const scope = await this.scope();
      if (!scope.length) await this.withLockRetry([...identity, 'commit', '--quiet', '-m', text]);
      // nested, during a merge / cherry-pick / revert: git refuses the partial commit (as before)
      else if (await this.operationInProgress()) await this.withLockRetry([...identity, 'commit', '--quiet', '-m', text, ...scope]);
      else await this.commitIndexUnderRoot(identity, text);
      const sha = await this.head();
      if (!sha) throw new GitError('git commit succeeded but HEAD is missing', null, '', ['rev-parse', 'HEAD']);
      return sha;
    });
  }

  /**
   * *(plugins, spec §5 Git)* Add `PERSONAL_FILES` to the repository's `info/exclude` (see the module header): the
   * lines it appended (`excludeLine`), [] when both were there already, root is no work tree or a missing folder.
   * Never creates a repository; other lines and the file's line endings stay as they are. Rejects on a git or file
   * error (the server logs it and starts anyway).
   */
  async ensurePersonalExcludes(): Promise<string[]> {
    if (!(await this.isRepo())) return [];
    const prefix = (await this.run(['rev-parse', '--show-prefix'], { readOnly: true })).stdout.replace(/[\r\n]+$/, '');
    const file = gitPathFile(this.root, (await this.run(['rev-parse', '--git-path', 'info/exclude'], { readOnly: true })).stdout);
    if (!file) return [];
    let text = '';
    try {
      text = await fs.promises.readFile(file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    const have = new Set(text.split('\n').map((l) => l.replace(/\r$/, '')));
    const missing = PERSONAL_FILES.map((f) => excludeLine(prefix, f)).filter((l): l is string => l !== null && !have.has(l));
    if (!missing.length) return [];
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    const lines = have.has(PERSONAL_EXCLUDE_COMMENT) ? missing : [PERSONAL_EXCLUDE_COMMENT, ...missing];
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    await fs.promises.appendFile(file, `${text && !text.endsWith('\n') ? eol : ''}${lines.join(eol)}${eol}`, 'utf8');
    return missing;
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
      if (await this.operationInProgress()) return null;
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

  /** A merge, cherry-pick or revert is in progress (`IN_PROGRESS_REFS`). */
  private async operationInProgress(): Promise<boolean> {
    for (const ref of IN_PROGRESS_REFS) {
      const r = await this.run(['rev-parse', '-q', '--verify', ref], { allow: [1, 128], readOnly: true });
      if (r.code === 0) return true;
    }
    return false;
  }

  /** The stage-0 index entries (`<mode> <sha>`) of `paths` (relative to root); a conflicted path counts as changed. */
  private async indexEntries(paths: readonly string[], env?: NodeJS.ProcessEnv): Promise<Map<string, Entry>> {
    const out = new Map<string, Entry>(paths.map((p) => [p, null]));
    if (!paths.length) return out;
    // outside a work tree: no entries (the `git add` after it names the problem)
    const r = await this.run(['--literal-pathspecs', 'ls-files', '-s', '-z', '--', ...paths], { readOnly: true, env, allow: [128] });
    for (const record of r.stdout.split('\0')) {
      const m = /^(\d+) ([0-9a-f]+) (\d)\t(.*)$/s.exec(record);
      if (!m || !out.has(m[4])) continue;
      out.set(m[4], m[3] === '0' ? `${m[1]} ${m[2]}` : 'conflict');
    }
    return out;
  }

  /** HEAD's entries (`<mode> <sha>`) of `paths` (relative to root); none on an unborn branch. */
  private async headEntries(paths: readonly string[]): Promise<Map<string, Entry>> {
    const out = new Map<string, Entry>(paths.map((p) => [p, null]));
    if (!paths.length || !(await this.head())) return out;
    const r = await this.run(['--literal-pathspecs', 'ls-tree', '-z', 'HEAD', '--', ...paths], { readOnly: true });
    for (const record of r.stdout.split('\0')) {
      const m = /^(\d+) blob ([0-9a-f]+)\t(.*)$/s.exec(record);
      if (m && out.has(m[3])) out.set(m[3], `${m[1]} ${m[2]}`);
    }
    return out;
  }

  /**
   * *(plugins)* After `git add -A`: each personal file's index entry as the rule wants it (module header) — HEAD's
   * entry when the index had one before (`before`), none otherwise. Only paths whose entry differs are touched.
   */
  private async keepPersonalOut(paths: readonly string[], before: Map<string, Entry>): Promise<void> {
    if (!paths.length) return;
    const head = await this.headEntries(paths);
    const now = await this.indexEntries(paths);
    let prefix: string | null = null; // --index-info takes paths from the top level
    for (const p of paths) {
      const want = before.get(p) !== null ? (head.get(p) ?? null) : null;
      const have = now.get(p) ?? null;
      if (want === have) continue;
      if (have !== null) await this.withLockRetry(['--literal-pathspecs', 'update-index', '--force-remove', '--', p]);
      if (want === null) continue;
      prefix ??= (await this.run(['rev-parse', '--show-prefix'], { readOnly: true })).stdout.replace(/[\r\n]+$/, '');
      await this.withLockRetry(['update-index', '-z', '--index-info'], { input: `${want} 0\t${prefix}${p}\0` });
    }
  }

  /**
   * Commit the index's part under a nested root and nothing else: a temporary index (`GIT_INDEX_FILE` in the git dir,
   * removed afterwards) = HEAD with every entry under root replaced by the real index's (`ls-files -s --full-name`),
   * then `git commit` with it — hooks and signing as for any commit. The real index already holds that part, so
   * afterwards it agrees with the new HEAD under root and keeps whatever the user staged elsewhere.
   */
  private async commitIndexUnderRoot(identity: string[], text: string): Promise<void> {
    await this.withIndexLock(async () => {
      const gitDir = (await this.run(['rev-parse', '--absolute-git-dir'], { readOnly: true })).stdout.trim();
      const index = path.join(gitDir, `halugraph-index-${process.pid}-${randomBytes(6).toString('hex')}`);
      const env = { ...this.env, GIT_INDEX_FILE: index };
      try {
        if (await this.head()) await this.run(['read-tree', 'HEAD'], { env });
        await this.run(['rm', '-r', '--cached', '--quiet', '--ignore-unmatch', '--', '.'], { env });
        const ours = await this.run(['ls-files', '-s', '-z', '--full-name', '--', '.'], { readOnly: true });
        if (ours.stdout) await this.run(['update-index', '-z', '--index-info'], { env, input: ours.stdout });
        await this.withLockRetry([...identity, 'commit', '--quiet', '-m', text], { env });
      } finally {
        await Promise.all([index, `${index}.lock`].map((f) => fs.promises.rm(f, { force: true }).catch(() => undefined)));
      }
    });
  }

  /**
   * Run `fn` holding the real index's lock (`<git dir>/index.lock`, `git rev-parse --git-path index` + `.lock`) —
   * what every git command that writes the index or HEAD takes —, so no commit can land between a temporary index read
   * from HEAD and the commit made from it (it would be reverted): another git command meanwhile fails with git's own
   * "index.lock … File exists", another save of this repository waits. Taken like git takes it (an exclusive create),
   * retried like `withLockRetry` (`LOCK_RETRIES` × `LOCK_RETRY_MS`), then a GitError naming the file. Released in a
   * `finally` (an error, a failing hook) — only while it is still this call's (its token). No lock is ever removed
   * automatically, as git never does: a waiting save that gives up names the file and who holds it (`lockHolder`: a
   * halugraph that stopped — delete it when nothing runs —, a running one, git's usual meaning).
   */
  private async withIndexLock<T>(fn: () => Promise<T>): Promise<T> {
    const lock = `${gitPathFile(this.root, (await this.run(['rev-parse', '--git-path', 'index'], { readOnly: true })).stdout)}.lock`;
    const mine = `${INDEX_LOCK_MARKER} pid=${process.pid} host=${os.hostname()} token=${randomBytes(8).toString('hex')}\n`;
    for (let attempt = 0; ; attempt++) {
      try {
        await fs.promises.writeFile(lock, mine, { flag: 'wx' });
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        if (attempt >= LOCK_RETRIES) {
          throw new GitError(`Unable to create '${lock}': File exists. ${await lockHolder(lock)}`, null, `fatal: Unable to create '${lock}': File exists.`, ['index.lock']);
        }
        await sleep(LOCK_RETRY_MS);
      }
    }
    try {
      return await fn();
    } finally {
      const now = await fs.promises.readFile(lock, 'utf8').catch(() => null);
      if (now === mine) await fs.promises.rm(lock, { force: true }).catch(() => undefined);
    }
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
    // *(plugins)* under the real index's lock, like a nested save: no commit lands between read-tree and the commit
    await this.withIndexLock(async () => {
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
    });
  }

  /**
   * *(tracked prompts, spec §6.7)* The git config key of this project's choice: `halugraph.conversation`, for a project
   * nested in a bigger repository `halugraph.<prefix>.conversation`. null: no repository, or a prefix with a line break
   * (git config cannot hold one). Rejects when git cannot run.
   */
  conversationKey(): Promise<string | null> {
    return this.projectKey('conversation');
  }

  /** The git config key `halugraph.<name>` of this project, as `conversationKey` says. */
  private async projectKey(name: string): Promise<string | null> {
    if (!this.rootExists()) return null;
    const r = await this.run(['rev-parse', '--is-inside-work-tree', '--show-prefix'], { allow: [128], readOnly: true });
    if (r.code !== 0 || !r.stdout.startsWith('true')) return null;
    const prefix = r.stdout.replace(/^true\r?\n/, '').replace(/\r?\n$/, '');
    if (/[\r\n]/.test(prefix)) return null;
    return prefix ? `halugraph.${prefix}.${name}` : `halugraph.${name}`;
  }

  /** *(tracked prompts)* The user's choice for this clone, from its own git config only; null: none, or another value. */
  async conversationChoice(): Promise<'on' | 'off' | null> {
    const key = await this.conversationKey();
    if (key === null) return null;
    const value = (await this.run(['config', '--local', '--get', key], { allow: [1], readOnly: true })).stdout.replace(/\r?\n$/, '');
    return value === 'on' || value === 'off' ? value : null;
  }

  /** *(tracked prompts)* Writes the choice into this clone's git config; no key (`conversationKey`) → StoreError 409. */
  async setConversationChoice(choice: 'on' | 'off'): Promise<void> {
    const key = await this.conversationKey();
    if (key === null) {
      throw new StoreError(409, 'the conversation cannot be stored: this project has no usable git repository', 'Run "git init" in the project folder (its path inside the repository must not contain a line break), then try again.');
    }
    await this.run(['config', '--local', '--replace-all', key, choice]);
  }

  /**
   * *(auto start, spec §13.17)* May halugraph AI start by itself in this clone (`halugraph.autoStart`)? Yes unless it says `off`.
   * Rejects when git cannot run.
   */
  async autoStartAllowed(): Promise<boolean> {
    const key = await this.projectKey('autoStart');
    if (key === null) return true;
    return (await this.run(['config', '--local', '--get', key], { allow: [1], readOnly: true })).stdout.trim() !== 'off';
  }

  /** *(auto start)* Writes that choice when it changes something; without a usable repository there is nothing to write to. */
  async setAutoStartAllowed(allowed: boolean): Promise<void> {
    const key = await this.projectKey('autoStart');
    if (key === null || (await this.autoStartAllowed()) === allowed) return;
    await this.run(['config', '--local', '--replace-all', key, allowed ? 'on' : 'off']);
  }

  /**
   * *(tracked prompts)* `committedIn`, and true when git cannot say: "no commit holds it" is only said when it is known.
   */
  async everCommitted(paths: readonly string[]): Promise<boolean> {
    return (await this.committedIn(paths)) ?? true;
  }

  /**
   * *(tracked prompts)* Has a commit of this repository changed one of `paths` (files or folders, relative to root,
   * literal)? Every commit a ref, HEAD or a reflog reaches counts: `--reflog` finds undone and amended commits, those of a
   * deleted branch and older stashes; `--full-history` one on a side branch whose merge dropped the file. `from`:
   * only what this commit reaches, which a push of it sends. null: git cannot say.
   */
  async committedIn(paths: readonly string[], from?: string): Promise<boolean | null> {
    const wanted = uniquePaths(paths);
    if (!wanted.length || !this.rootExists()) return false;
    try {
      if ((await this.conversationKey()) === null && !(await this.isRepo())) return false;
      for (const chunk of chunks(wanted)) {
        const r = await this.run(['--literal-pathspecs', '-c', 'log.showSignature=false', 'log', ...(from === undefined ? ['--all', '--reflog'] : [from]), '--full-history', '-1', '--format=%H', '--', ...chunk], { readOnly: true });
        if (r.stdout.trim()) return true;
      }
      return false;
    } catch {
      return null;
    }
  }

  /**
   * *(tracked prompts)* A text that changes whenever a commit appears or goes: every ref and HEAD's reflog (its size and
   * time). Cheap beside a walk through the history. null: no repository, or git cannot say.
   */
  async historyMark(): Promise<string | null> {
    if (!this.rootExists()) return null;
    try {
      const r = await this.run(['rev-parse', '--git-path', 'logs/HEAD', '--all'], { allow: [128], readOnly: true });
      if (r.code !== 0) return null;
      const nl = r.stdout.indexOf('\n');
      const log = gitPathFile(this.root, r.stdout.slice(0, nl));
      const st = log === null ? null : await fs.promises.stat(log).catch(() => null);
      return `${st ? `${st.size} ${st.mtimeMs}` : '-'}\n${r.stdout.slice(nl + 1)}`;
    } catch {
      return null;
    }
  }

  /**
   * *(tracked prompts)* Which of `paths` (relative to root) the ignore rules keep out of a save: ignored and not tracked.
   * Not a repository → an empty set; null: git cannot say.
   */
  async ignored(paths: readonly string[]): Promise<Set<string> | null> {
    const wanted = uniquePaths(paths);
    if (!wanted.length || !this.rootExists()) return new Set();
    try {
      const r = await this.run(['check-ignore', '-z', '--stdin'], { allow: [1, 128], readOnly: true, input: `${wanted.join('\0')}\0` });
      if (r.code === 128 && !/not a git repository/i.test(r.stderr)) return null; // e.g. a broken config, an owner git distrusts
      return new Set(r.code === 0 ? r.stdout.split('\0').filter(Boolean) : []);
    } catch {
      return null;
    }
  }

  /**
   * *(graphs by default, spec §5.5)* The files below `paths` (relative to root) that no commit has as they are: changed,
   * new, deleted. No repository, or git cannot say → an empty set.
   */
  async uncommitted(paths: readonly string[]): Promise<Set<string>> {
    const out = new Set<string>();
    if (!this.rootExists()) return out;
    try {
      const prefix = (await this.run(['rev-parse', '--show-prefix'], { readOnly: true })).stdout.replace(/[\r\n]+$/, '');
      const r = await this.run(['--literal-pathspecs', 'status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all', '--', ...paths], { readOnly: true });
      for (const entry of r.stdout.split('\0')) if (entry.slice(3).startsWith(prefix)) out.add(entry.slice(3 + prefix.length));
      out.delete('');
    } catch {
      out.clear();
    }
    return out;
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
  private async withLockRetry(args: string[], opts: { env?: NodeJS.ProcessEnv; input?: string } = {}): Promise<RunResult> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.run(args, opts);
      } catch (err) {
        const lockBusy = err instanceof GitError && /index\.lock|Unable to create .*\.lock/i.test(err.stderr);
        if (!lockBusy) throw err;
        if (attempt >= LOCK_RETRIES) {
          // halugraph's own lock (`INDEX_LOCK_MARKER`): say who left it — git's text cannot (never removed, as git)
          const named = /Unable to create '([^'\n]*index\.lock)'/.exec((err as GitError).stderr)?.[1];
          const holder = named ? await lockHolder(path.resolve(this.root, named)) : '';
          if (!holder || holder.startsWith('Another git process')) throw err;
          const e = err as GitError;
          throw new GitError(`${e.message} ${holder}`, e.code, e.stderr, e.args);
        }
        await sleep(LOCK_RETRY_MS);
      }
    }
  }

  /**
   * execFile git (with PORTABLE_CONFIG). Resolves with the exit code when it is 0 or listed in `allow`;
   * otherwise rejects with GitError (also for spawn failures and timeouts). `env` replaces the environment.
   */
  private run(args: string[], opts: { allow?: number[]; cwd?: string; readOnly?: boolean; env?: NodeJS.ProcessEnv; input?: string } = {}): Promise<RunResult> {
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
      child.stdin?.on('error', () => undefined); // a git that exits early: its error is the result
      child.stdin?.end(opts.input ?? '');
    });
  }
}
