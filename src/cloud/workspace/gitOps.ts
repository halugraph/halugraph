/**
 * The supervisor's git operations for push, pull and import jobs (spec §13.8), run inside the workspace as the
 * user: `git bundle create - refs/heads/<branch>` (streamed), cloning an imported bundle (every object checked by
 * `git fsck --strict` and every symbolic link of the fetched tree checked by `checkTreeLinks` — the one rule of
 * `src/shared/treeLinks.ts`, shared with the project server's pull — before anything is checked out — D7: no link
 * may be absolute or leave the project —, origin removed, `refs/remotes/github/<branch>` set, refused without a
 * `.hlg` at its root), and the remote-tracking ref after a push. Every branch passes `isValidBranchName` and every
 * sha `isSha` before it reaches git's argv. *(M7, zip; D31)* An import whose agent files differ from halugraph's own
 * leaves the agent-files record in the clone (`recordImportedAgentFiles`, agentFiles.ts).
 */
import fsp from 'node:fs/promises';
import type { Readable } from 'node:stream';
import { isValidBranchName } from '../../shared/cloudNames';
import { BlobBatchReader, LsTreeLinkReader, bytesToText, checkTreeLinks, type TreeLink } from '../../shared/treeLinks';
import { rmrf } from '../../server/fsutil';
import { agentFilesCheck, writeAgentFilesRecord, type AgentFilesCheck } from './agentFiles';
import { gitErrorLine, gitObjectProblem, killGit, runGit, spawnGit, type GitRunResult } from './gitExec';
import { ProjectError } from './projects';
import { isSha } from './protocol';
import path from 'node:path';

/** The commit of `refs/heads/<branch>`, or null (no such branch, not a repository, invalid name). */
export async function branchCommit(root: string, branch: string, env?: NodeJS.ProcessEnv): Promise<string | null> {
  if (!isValidBranchName(branch)) return null;
  const r = await runGit(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`], { cwd: root, env }).catch(() => null);
  const sha = r?.stdout.trim();
  return r && r.code === 0 && isSha(sha) ? sha : null;
}

export interface BundleStream {
  stream: Readable;
  /** Settles when git exited. */
  done: Promise<{ code: number | null; stderr: string }>;
  kill(): void;
}

/** `git bundle create - refs/heads/<branch>` in `root` (the caller checked the branch with `branchCommit`). */
export function openBundle(root: string, branch: string, env?: NodeJS.ProcessEnv): BundleStream {
  if (!isValidBranchName(branch)) throw new ProjectError(400, 'invalid branch name', 'bad-request');
  const child = spawnGit(['bundle', 'create', '--quiet', '-', `refs/heads/${branch}`], { cwd: root, env });
  let stderr = '';
  child.stderr!.setEncoding('utf8');
  child.stderr!.on('data', (d: string) => {
    if (stderr.length < 64 * 1024) stderr += d;
  });
  const done = new Promise<{ code: number | null; stderr: string }>((resolve) => {
    child.on('error', () => resolve({ code: null, stderr: stderr || 'git cannot start' }));
    child.on('close', (code) => resolve({ code, stderr }));
  });
  return {
    stream: child.stdout!,
    done,
    kill: () => killGit(child),
  };
}

/** The hint of a refused link (import). */
const LINK_FIX = 'Links in a project must point to files inside it. Remove or change the link on GitHub, then import again.';

/** What `verifyAndCheckout` checks a fresh clone with, and how it words a refusal (import: 400; template: 422). */
export interface VerifyOptions {
  /** The fresh repository (cloned with `--no-checkout`; it holds nothing but what was fetched). */
  dest: string;
  env?: NodeJS.ProcessEnv;
  /** Each git's limit (a function: asked before each step — what is left of a budget). */
  timeoutMs: number | (() => number);
  /** `-c` pairs before every git (at least `core.hooksPath=/dev/null`). */
  config: readonly string[];
  /** "the bundle" / "the template": the subject of the messages. */
  what: string;
  /** The message when HEAD names no commit. */
  noCommit: string;
  /** The error of a failed check (import: 400 bad-request; template: 422 template-invalid). */
  invalid: (message: string, hint?: string) => ProjectError;
  /** The refusal when the checkout has no regular `.hlg` at its root (409 not-a-project). */
  notAProject: () => ProjectError;
  /** The hint of a refused link. */
  linkFix: string;
  /** Stops every git it runs (killGit). */
  signal?: AbortSignal;
  /** A git that timed out or was stopped → this error instead of the step's own (template: 504 / 503). */
  stopped?: (r: { timedOut: boolean; aborted: boolean }) => ProjectError | null;
  /** After the commit is known, before its links are checked (template: the tree's size limits). */
  beforeCheckout?: (sha: string) => Promise<void>;
  /**
   * Runs the checkout: `checkout(signal)` is `git reset --hard`, stopped by that signal (template: a watchdog over what
   * it writes — the repository's own `.gitattributes` decide how large its files become). Default: run it as is.
   */
  watchCheckout?: (checkout: (signal: AbortSignal) => Promise<GitRunResult>) => Promise<GitRunResult>;
}

/**
 * The checks every fetched repository passes before anything of it is written to the working tree (spec §13.8 —
 * shared by the import and a new project from a template): `git fsck --no-progress --no-dangling --strict` (every
 * object the fresh clone holds), the fetched commit (`HEAD^{commit}`), `beforeCheckout`, its symbolic links
 * (`treeLinks` + `checkTreeLinks`), only then `git reset --hard <sha>` (through `watchCheckout`), and a regular `.hlg`
 * at the root. → the sha.
 * The caller removes `dest` on a failure.
 */
export async function verifyAndCheckout(o: VerifyOptions): Promise<string> {
  const limit = (): number => (typeof o.timeoutMs === 'function' ? Math.max(1, o.timeoutMs()) : o.timeoutMs);
  const run = async (args: readonly string[], signal = o.signal) => {
    const r = await runGit([...o.config, ...args], { cwd: o.dest, env: o.env, timeoutMs: limit(), signal });
    const stop = r.timedOut || r.aborted ? (o.stopped?.(r) ?? null) : null;
    if (stop) throw stop;
    return r;
  };
  const fsck = await run(['fsck', '--no-progress', '--no-dangling', '--strict']);
  if (fsck.code !== 0) throw o.invalid(`${o.what} is not valid: ${gitErrorLine(fsck.stderr) || `git fsck exit ${fsck.code}`}`);
  const fetched = await run(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  const fetchedSha = fetched.stdout.trim();
  if (fetched.code !== 0 || !isSha(fetchedSha)) throw o.invalid(o.noCommit);
  await o.beforeCheckout?.(fetchedSha);
  // D7: no symbolic link of the fetched commit may point outside the project (a planted preview build reading
  // ~/.claude/.credentials.json) — checked on the tree, before anything is checked out
  let links: TreeLink[];
  try {
    links = await treeLinks(o.dest, fetchedSha, o.env, limit(), o.signal);
  } catch (err) {
    // the listing's own refusals (400 bad-request) are this caller's kind of refusal
    if (err instanceof ProjectError && err.status === 400 && err.code === 'bad-request') throw o.invalid(err.message, err.hint === `${LINK_FIX} A project needs only a few links.` ? `${o.linkFix} A project needs only a few links.` : err.hint);
    throw err;
  }
  const check = checkTreeLinks(links);
  if (check.refused) throw o.invalid(`the repository's symbolic links cannot be checked: ${check.refused}`, `${o.linkFix} A project needs only a few links.`);
  const bad = check.problems[0];
  if (bad) {
    const show = (s: string): string => bytesToText(s).slice(0, 200);
    const more = check.problems.length > 1 ? ` (and ${check.problems.length - 1} more)` : '';
    throw o.invalid(`the repository has a symbolic link that halugraph does not import: ${show(bad.path)} → ${show(bad.target)} (${bad.reason})${more}`, o.linkFix);
  }
  const reset = ['reset', '--hard', '--quiet', fetchedSha];
  const checkout = o.watchCheckout ? await o.watchCheckout((signal) => run(reset, signal)) : await run(reset);
  if (checkout.code !== 0) throw o.invalid(`${o.what} cannot be checked out: ${gitErrorLine(checkout.stderr)}`);
  const hlg = await fsp.lstat(path.join(o.dest, '.hlg')).catch(() => null);
  if (!hlg?.isFile()) throw o.notAProject();
  return fetchedSha;
}

/**
 * Clone `bundle` (branch `branch`) into `dest` (which must not exist), check it is a project, remove `origin`
 * and point `refs/remotes/github/<branch>` at its head. On any failure `dest` is removed.
 *
 * git ≤ 2.47 ignores `transfer.fsckObjects` when it clones a bundle (measured on 2.43, Ubuntu 24.04's git), so the
 * clone is made without a checkout and `verifyAndCheckout` does the rest: `git fsck --no-dangling --strict` checks
 * every object it brought (the fresh repository holds nothing else), the fetched commit's symbolic links are checked
 * (`treeLinks`: `git ls-tree -r` + `git cat-file --batch`, then `checkTreeLinks`: a link that is absolute or leaves the
 * project, or *(round 5)* whose name or target has a part over 255 bytes → 400 naming it; a tree with too many links,
 * or too tangled to check in bounded time → 400), and only then is the commit checked out (`git reset --hard <sha>`).
 * A git that checks a bundle's objects while it clones it (2.53) refuses the clone instead; `gitObjectProblem` finds
 * the failed check in its stderr, so both refuse with "the bundle is not valid: <the check>".
 */
export async function cloneBundle(o: { bundle: string; branch: string; dest: string; env?: NodeJS.ProcessEnv; timeoutMs?: number }): Promise<string> {
  if (!isValidBranchName(o.branch)) throw new ProjectError(400, 'invalid branch name', 'bad-request');
  const cwd = path.dirname(o.dest);
  const timeoutMs = o.timeoutMs ?? 10 * 60_000;
  const noHooks = ['-c', 'core.hooksPath=/dev/null'];
  try {
    const clone = await runGit(['-c', 'transfer.fsckObjects=true', ...noHooks, 'clone', '--quiet', '--no-checkout', '--single-branch', '--branch', o.branch, '--', o.bundle, o.dest], {
      cwd,
      env: o.env,
      timeoutMs,
    });
    if (clone.code !== 0) {
      // a git that checks a bundle's objects itself (2.53) refuses it here, in the same words as the fsck below (2.43)
      const problem = gitObjectProblem(clone.stderr);
      throw new ProjectError(400, problem ? `the bundle is not valid: ${problem}` : `the bundle cannot be imported: ${gitErrorLine(clone.stderr)}`, 'bad-request');
    }
    const fetchedSha = await verifyAndCheckout({
      dest: o.dest,
      env: o.env,
      timeoutMs,
      config: noHooks,
      what: 'the bundle',
      noCommit: 'the imported branch has no commit',
      invalid: (message, hint) => new ProjectError(400, message, 'bad-request', hint),
      notAProject: () => new ProjectError(409, 'this repository is not a halugraph project (no .hlg file at its root)', 'not-a-project', 'Import a repository that a halugraph project was pushed to.'),
      linkFix: LINK_FIX,
    });
    const remove = await runGit(['remote', 'remove', 'origin'], { cwd: o.dest, env: o.env });
    if (remove.code !== 0) throw new ProjectError(500, `git remote remove failed: ${gitErrorLine(remove.stderr)}`);
    await setTracking(o.dest, o.branch, fetchedSha, o.env);
    // *(M7, zip; D31)* agent files that differ from halugraph's own → the record (the hosted launcher's note); the
    // import is not refused for it. In the clone, before the caller renames it into place.
    await recordImportedAgentFiles(o.dest, 'github', o.env);
    return fetchedSha;
  } catch (err) {
    await rmrf(o.dest).catch(() => undefined);
    throw err;
  }
}

/**
 * Every symbolic link of `rev`'s tree (`git ls-tree -r -z`, mode 120000) with its target (`git cat-file --batch`), as
 * byte strings (latin1: a path that is not UTF-8 keeps its identity). Linear and bounded whatever the tree
 * (`LsTreeLinkReader` / `BlobBatchReader`): a listing past its limits (more than 20 000 links, a link name over
 * 32 KiB, 16 MiB of names) → 400, the tree refused; at most 4096 bytes of a target are kept (a longer one is
 * refused as too long).
 */
export async function treeLinks(repo: string, rev: string, env?: NodeJS.ProcessEnv, timeoutMs = 10 * 60_000, signal?: AbortSignal): Promise<TreeLink[]> {
  const unreadable = (err: unknown): ProjectError => new ProjectError(400, `the repository cannot be read: ${(err as Error).message}`, 'bad-request');
  const tree = new LsTreeLinkReader();
  await streamGit(['ls-tree', '-r', '-z', '--full-tree', rev], { cwd: repo, env, timeoutMs, signal }, null, (chunk) => tree.push(chunk));
  if (tree.refused !== null) throw new ProjectError(400, `the repository's symbolic links cannot be checked: ${tree.refused}`, 'bad-request', `${LINK_FIX} A project needs only a few links.`);
  try {
    tree.end();
  } catch (err) {
    throw unreadable(err);
  }
  if (tree.links.length === 0) return [];
  const blobs = new BlobBatchReader();
  await streamGit(['cat-file', '--batch'], { cwd: repo, env, timeoutMs, signal }, `${[...new Set(tree.links.map((l) => l.oid))].join('\n')}\n`, (chunk) => blobs.push(chunk));
  try {
    blobs.end();
  } catch (err) {
    throw unreadable(err);
  }
  return tree.links.map((l) => {
    const target = blobs.blobs.get(l.oid);
    if (target === undefined) throw new ProjectError(400, 'a symbolic link of the repository cannot be read', 'bad-request');
    return { path: l.path, target };
  });
}

/**
 * Run git, feed `input` to its stdin and hand each stdout chunk to `onData` (returning false: enough read — git is
 * stopped, which is no failure); rejects on a failure (a reader's error → 400; `onData` may throw its own
 * ProjectError). An abort of `signal` stops git: 503 "stopped".
 */
export function streamGit(
  args: readonly string[],
  o: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal },
  input: string | null,
  onData: (chunk: Buffer) => boolean | void,
): Promise<void> {
  if (o.signal?.aborted) return Promise.reject(new ProjectError(503, 'stopped: the workspace is shutting down'));
  return new Promise((resolve, reject) => {
    const child = spawnGit(args, { cwd: o.cwd, env: o.env, stdin: input !== null });
    let failure: Error | null = null;
    let stopped = false;
    let stderr = '';
    const timer = setTimeout(() => {
      failure ??= new ProjectError(400, 'reading the repository took too long', 'bad-request');
      killGit(child);
    }, o.timeoutMs);
    timer.unref();
    const onAbort = (): void => {
      failure ??= new ProjectError(503, 'stopped: the workspace is shutting down');
      killGit(child);
    };
    o.signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout!.on('data', (d: Buffer) => {
      if (failure || stopped) return;
      try {
        if (onData(d) === false) {
          stopped = true;
          killGit(child);
        }
      } catch (err) {
        failure = err instanceof ProjectError ? err : new ProjectError(400, `the repository cannot be read: ${(err as Error).message}`, 'bad-request');
        killGit(child);
      }
    });
    child.stderr!.setEncoding('utf8');
    child.stderr!.on('data', (d: string) => {
      if (stderr.length < 64 * 1024) stderr += d;
    });
    if (input !== null) {
      child.stdin!.on('error', () => undefined);
      child.stdin!.end(input);
    }
    child.on('error', (err) => {
      clearTimeout(timer);
      o.signal?.removeEventListener('abort', onAbort);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      o.signal?.removeEventListener('abort', onAbort);
      if (failure) return reject(failure);
      if (code !== 0 && !stopped) return reject(new ProjectError(400, `the repository cannot be read: ${gitErrorLine(stderr)}`, 'bad-request'));
      resolve();
    });
  });
}

/** `git update-ref refs/remotes/github/<branch> <sha>` (after a push, spec §13.8 step 8). */
export async function setTracking(root: string, branch: string, sha: string, env?: NodeJS.ProcessEnv): Promise<void> {
  if (!isValidBranchName(branch)) throw new ProjectError(400, 'invalid branch name', 'bad-request');
  if (!isSha(sha)) throw new ProjectError(400, 'invalid commit sha', 'bad-request');
  const r = await runGit(['update-ref', `refs/remotes/github/${branch}`, sha], { cwd: root, env });
  if (r.code !== 0) throw new ProjectError(409, `git update-ref failed: ${gitErrorLine(r.stderr)}`, undefined);
}

/**
 * *(M7, zip; spec §13.8, §13.15 Agent files; D31)* `agentFilesCheck` over the paths of the imported commit (`git ls-tree
 * -r -z --name-only HEAD`, the files of the fresh checkout) and, when `count > 0`, the agent-files record with `source`.
 * Called on the staging folder before it is renamed into place; never refuses the import.
 */
export async function recordImportedAgentFiles(root: string, source: 'upload' | 'github', env?: NodeJS.ProcessEnv): Promise<AgentFilesCheck> {
  const paths: string[] = [];
  let pending = '';
  await streamGit(['-c', 'core.hooksPath=/dev/null', '-c', 'core.quotePath=false', 'ls-tree', '-r', '-z', '--name-only', '--full-tree', 'HEAD'], { cwd: root, env, timeoutMs: 120_000 }, null, (chunk) => {
    const parts = (pending + chunk.toString('utf8')).split('\0');
    pending = parts.pop() ?? '';
    for (const p of parts) if (p !== '') paths.push(p);
  });
  if (pending !== '') paths.push(pending);
  const check = await agentFilesCheck(root, { paths });
  if (check.count > 0) await writeAgentFilesRecord(root, check, source);
  return check;
}
