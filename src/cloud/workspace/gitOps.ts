/**
 * The supervisor's git operations for push, pull and import jobs (spec §13.8), run inside the workspace as the
 * user: `git bundle create - refs/heads/<branch>` (streamed), cloning an imported bundle (origin removed,
 * `refs/remotes/github/<branch>` set, refused without a `.hlg` at its root), and the remote-tracking ref after a
 * push. Every branch passes `isValidBranchName` and every sha `isSha` before it reaches git's argv.
 */
import fsp from 'node:fs/promises';
import type { Readable } from 'node:stream';
import { isValidBranchName } from '../../shared/cloudNames';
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

/**
 * Clone `bundle` (branch `branch`) into `dest` (which must not exist), check it is a project, remove `origin`
 * and point `refs/remotes/github/<branch>` at its head. On any failure `dest` is removed.
 */
export async function cloneBundle(o: { bundle: string; branch: string; dest: string; env?: NodeJS.ProcessEnv; timeoutMs?: number }): Promise<string> {
  if (!isValidBranchName(o.branch)) throw new ProjectError(400, 'invalid branch name', 'bad-request');
  const cwd = path.dirname(o.dest);
  try {
    const clone = await runGit(['-c', 'transfer.fsckObjects=true', '-c', 'core.hooksPath=/dev/null', 'clone', '--quiet', '--single-branch', '--branch', o.branch, '--', o.bundle, o.dest], {
      cwd,
      env: o.env,
      timeoutMs: o.timeoutMs ?? 10 * 60_000,
    });
    if (clone.code !== 0) throw new ProjectError(400, `the bundle cannot be imported: ${gitErrorLine(clone.stderr)}`, 'bad-request');
    const hlg = await fsp.lstat(path.join(o.dest, '.hlg')).catch(() => null);
    if (!hlg?.isFile()) throw new ProjectError(409, 'this repository is not a halugraph project (no .hlg file at its root)', 'not-a-project', 'Import a repository that a halugraph project was pushed to.');
    const remove = await runGit(['remote', 'remove', 'origin'], { cwd: o.dest, env: o.env });
    if (remove.code !== 0) throw new ProjectError(500, `git remote remove failed: ${gitErrorLine(remove.stderr)}`);
    const head = await runGit(['rev-parse', '--verify', 'HEAD^{commit}'], { cwd: o.dest, env: o.env });
    const sha = head.stdout.trim();
    if (head.code !== 0 || !isSha(sha)) throw new ProjectError(400, 'the imported branch has no commit', 'bad-request');
    await setTracking(o.dest, o.branch, sha, o.env);
    return sha;
  } catch (err) {
    await rmrf(o.dest).catch(() => undefined);
    throw err;
  }
}

/** `git update-ref refs/remotes/github/<branch> <sha>` (after a push, spec §13.8 step 8). */
export async function setTracking(root: string, branch: string, sha: string, env?: NodeJS.ProcessEnv): Promise<void> {
  if (!isValidBranchName(branch)) throw new ProjectError(400, 'invalid branch name', 'bad-request');
  if (!isSha(sha)) throw new ProjectError(400, 'invalid commit sha', 'bad-request');
  const r = await runGit(['update-ref', `refs/remotes/github/${branch}`, sha], { cwd: root, env });
  if (r.code !== 0) throw new ProjectError(409, `git update-ref failed: ${gitErrorLine(r.stderr)}`, undefined);
}
