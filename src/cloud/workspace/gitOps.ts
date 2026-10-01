/**
 * The supervisor's git operations for push, pull and import jobs (spec §13.8), run inside the workspace as the
 * user: `git bundle create - refs/heads/<branch>` (streamed), cloning an imported bundle (every object checked by
 * `git fsck --strict` and every symbolic link of the fetched tree checked by `checkTreeLinks` — the one rule of
 * `src/shared/treeLinks.ts`, shared with the project server's pull — before anything is checked out — D7: no link
 * may be absolute or leave the project —, origin removed, `refs/remotes/github/<branch>` set, refused without a
 * `.hlg` at its root), and the remote-tracking ref after a push. Every branch passes `isValidBranchName` and every
 * sha `isSha` before it reaches git's argv.
 */
import fsp from 'node:fs/promises';
import type { Readable } from 'node:stream';
import { isValidBranchName } from '../../shared/cloudNames';
import { BlobBatchReader, LsTreeLinkReader, bytesToText, checkTreeLinks, type TreeLink } from '../../shared/treeLinks';
import { rmrf } from '../../server/fsutil';
import { gitErrorLine, killGit, runGit, spawnGit } from './gitExec';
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

/** The hint of a refused link. */
const LINK_FIX = 'Links in a project must point to files inside it. Remove or change the link on GitHub, then import again.';

/**
 * Clone `bundle` (branch `branch`) into `dest` (which must not exist), check it is a project, remove `origin`
 * and point `refs/remotes/github/<branch>` at its head. On any failure `dest` is removed.
 *
 * git ≤ 2.47 ignores `transfer.fsckObjects` when it clones a bundle (measured on 2.43, Ubuntu 24.04's git), so the
 * clone is made without a checkout, `git fsck --no-dangling --strict` checks every object it brought (the fresh
 * repository holds nothing else), the fetched commit's symbolic links are checked (`treeLinks`: `git ls-tree -r` +
 * `git cat-file --batch`, then `checkTreeLinks`: a link that is absolute or leaves the project, or *(round 5)* whose
 * name or target has a part over 255 bytes → 400 naming it; a tree with too many links, or too tangled to check in
 * bounded time → 400), and only then is the commit checked out (`git reset --hard <sha>`).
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
    if (clone.code !== 0) throw new ProjectError(400, `the bundle cannot be imported: ${gitErrorLine(clone.stderr)}`, 'bad-request');
    const fsck = await runGit([...noHooks, 'fsck', '--no-progress', '--no-dangling', '--strict'], { cwd: o.dest, env: o.env, timeoutMs });
    if (fsck.code !== 0) throw new ProjectError(400, `the bundle is not valid: ${gitErrorLine(fsck.stderr) || `git fsck exit ${fsck.code}`}`, 'bad-request');
    const fetched = await runGit(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { cwd: o.dest, env: o.env });
    const fetchedSha = fetched.stdout.trim();
    if (fetched.code !== 0 || !isSha(fetchedSha)) throw new ProjectError(400, 'the imported branch has no commit', 'bad-request');
    // D7: no symbolic link of the fetched commit may point outside the project (a planted preview build reading
    // ~/.claude/.credentials.json) — checked on the tree, before anything is checked out
    const check = checkTreeLinks(await treeLinks(o.dest, fetchedSha, o.env, timeoutMs));
    if (check.refused) throw new ProjectError(400, `the repository's symbolic links cannot be checked: ${check.refused}`, 'bad-request', `${LINK_FIX} A project needs only a few links.`);
    const bad = check.problems[0];
    if (bad) {
      const show = (s: string): string => bytesToText(s).slice(0, 200);
      const more = check.problems.length > 1 ? ` (and ${check.problems.length - 1} more)` : '';
      throw new ProjectError(400, `the repository has a symbolic link that halugraph does not import: ${show(bad.path)} → ${show(bad.target)} (${bad.reason})${more}`, 'bad-request', LINK_FIX);
    }
    const checkout = await runGit([...noHooks, 'reset', '--hard', '--quiet', fetchedSha], { cwd: o.dest, env: o.env, timeoutMs });
    if (checkout.code !== 0) throw new ProjectError(400, `the bundle cannot be checked out: ${gitErrorLine(checkout.stderr)}`, 'bad-request');
    const hlg = await fsp.lstat(path.join(o.dest, '.hlg')).catch(() => null);
    if (!hlg?.isFile()) throw new ProjectError(409, 'this repository is not a halugraph project (no .hlg file at its root)', 'not-a-project', 'Import a repository that a halugraph project was pushed to.');
    const remove = await runGit(['remote', 'remove', 'origin'], { cwd: o.dest, env: o.env });
    if (remove.code !== 0) throw new ProjectError(500, `git remote remove failed: ${gitErrorLine(remove.stderr)}`);
    await setTracking(o.dest, o.branch, fetchedSha, o.env);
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
export async function treeLinks(repo: string, rev: string, env?: NodeJS.ProcessEnv, timeoutMs = 10 * 60_000): Promise<TreeLink[]> {
  const unreadable = (err: unknown): ProjectError => new ProjectError(400, `the repository cannot be read: ${(err as Error).message}`, 'bad-request');
  const tree = new LsTreeLinkReader();
  await streamGit(['ls-tree', '-r', '-z', '--full-tree', rev], { cwd: repo, env, timeoutMs }, null, (chunk) => tree.push(chunk));
  if (tree.refused !== null) throw new ProjectError(400, `the repository's symbolic links cannot be checked: ${tree.refused}`, 'bad-request', `${LINK_FIX} A project needs only a few links.`);
  try {
    tree.end();
  } catch (err) {
    throw unreadable(err);
  }
  if (tree.links.length === 0) return [];
  const blobs = new BlobBatchReader();
  await streamGit(['cat-file', '--batch'], { cwd: repo, env, timeoutMs }, `${[...new Set(tree.links.map((l) => l.oid))].join('\n')}\n`, (chunk) => blobs.push(chunk));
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
 * stopped, which is no failure); rejects on a failure (a reader's error → 400).
 */
function streamGit(args: readonly string[], o: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs: number }, input: string | null, onData: (chunk: Buffer) => boolean | void): Promise<void> {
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
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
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
