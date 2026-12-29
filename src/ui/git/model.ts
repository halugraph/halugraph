/**
 * *(M7, spec §13.8)* Push and pull — the pure part: checks of what the server sends (`GitRemoteInfo`,
 * `GitOperation`), why the Push button is disabled, and every sentence the push / pull flows show. The same in both
 * modes: locally the remote is the user's own (`origin/main`), in the cloud the project's GitHub target
 * (`owner/repo`, `GitRemoteInfo.github`).
 */
import type { GitOperation, GitPullResult, GitPushResult, GitRemoteInfo } from '../../shared/api';
import { mdInlineCode } from '../state/mdText';
import { say } from '../brand';

const OP_STATES = new Set(['running', 'done', 'failed']);
const OP_KINDS = new Set(['push', 'pull', 'import']);

/** A git operation from the server (`{operation}` or the operation itself), or null when malformed. */
export function parseGitOperation(value: unknown): GitOperation | null {
  const v = typeof value === 'object' && value !== null && 'operation' in value ? (value as { operation: unknown }).operation : value;
  if (typeof v !== 'object' || v === null) return null;
  const op = v as Partial<GitOperation>;
  if (typeof op.id !== 'string' || !OP_STATES.has(String(op.state)) || !OP_KINDS.has(String(op.kind))) return null;
  return v as GitOperation;
}

const strOrNull = (v: unknown) => v === null || typeof v === 'string';
const numOrNull = (v: unknown) => v === null || (typeof v === 'number' && Number.isFinite(v));

/** Whether `v` has the shape of `GET /api/git/remote` (the fields the UI relies on). */
export function isGitRemoteInfo(v: unknown): v is GitRemoteInfo {
  if (typeof v !== 'object' || v === null) return false;
  const i = v as Record<string, unknown>;
  return (
    strOrNull(i.branch) &&
    strOrNull(i.head) &&
    strOrNull(i.repoRoot) &&
    typeof i.nested === 'boolean' &&
    strOrNull(i.remote) &&
    strOrNull(i.url) &&
    strOrNull(i.upstream) &&
    numOrNull(i.ahead) &&
    numOrNull(i.behind) &&
    typeof i.uncommitted === 'number' &&
    (i.github === undefined || (typeof i.github === 'object' && i.github !== null))
  );
}

/** Why the remote info could not be read: the server's `code` (`no-git` …), the HTTP status, its message. */
export interface GitInfoError {
  code?: string;
  status?: number;
  message: string;
}

/**
 * Why Push (and Pull) cannot work here at all, or null. Only what a click could not fix: no git, no repository,
 * no commit yet, a server without the routes. A missing remote, a detached HEAD or a cloud project without a
 * target are not blockers — the click explains or asks.
 */
export function pushBlocker(info: GitRemoteInfo | null, error: GitInfoError | null): string | null {
  if (error?.code === 'no-git') return error.message || 'git is not installed.';
  if (error?.status === 404) return say('This halugraph server cannot push.');
  if (!info) return null;
  if (info.repoRoot === null) return 'This project is not a git repository.';
  if (info.head === null) return 'Nothing to push yet — save first.';
  return null;
}

/** Where a push goes, for sentences: `origin/main` locally, `owner/repo` in the cloud; null when nowhere yet. */
export function pushTarget(info: GitRemoteInfo | null): string | null {
  if (!info) return null;
  if (info.github) return info.github.target ? `${info.github.target.owner}/${info.github.target.repo}` : null;
  if (!info.remote) return null;
  return info.upstream ?? (info.branch ? `${info.remote}/${info.branch}` : info.remote);
}

/** "3 changed files are not committed and are not pushed." (spec §13.8), or null. */
export function uncommittedNote(n: number): string | null {
  if (!Number.isFinite(n) || n <= 0) return null;
  return n === 1 ? '1 changed file is not committed and is not pushed.' : `${n} changed files are not committed and are not pushed.`;
}

/** The nested-project warning (spec §2.2, §13.8), or null. Markdown: the server's path is one code span, never markup. */
export function nestedNote(info: GitRemoteInfo | null): string | null {
  if (!info?.nested) return null;
  return `This project is inside a bigger git repository (${mdInlineCode(info.repoRoot ?? '?')}): Push sends that whole repository’s branch, not only this project.`;
}

/** The status bar's `↑N` (commits ahead of the remote-tracking ref), or null. */
export function aheadItem(info: GitRemoteInfo | null): { text: string; tooltip: string } | null {
  const n = info?.ahead;
  if (typeof n !== 'number' || n <= 0) return null;
  const where = pushTarget(info) ?? 'the remote';
  return { text: `↑${n}`, tooltip: `${n} saved commit${n === 1 ? ' is' : 's are'} not pushed to ${where} yet — click to push` };
}

const short = (sha: string | null) => (sha ? sha.slice(0, 7) : '');

/** The result of a push in words. */
export function pushResultText(r: GitPushResult, info: GitRemoteInfo | null): string {
  const where = info?.github?.target ? `${info.github.target.owner}/${info.github.target.repo}` : r.remote;
  if (!r.pushed) return `Already up to date: ${info?.github ? where : `${r.remote}/${r.branch}`} has your saved commits.`;
  if (r.from === null) return `Pushed the new branch ${r.branch} to ${where}.`;
  return `Pushed ${r.branch} to ${where} (${short(r.from)} → ${short(r.to)}).`;
}

/** The result of a pull in words. */
export function pullResultText(r: GitPullResult): string {
  if (!r.merged) return 'Already up to date — nothing new to pull.';
  return r.fastForward ? `Pulled the new commits (now at ${short(r.head)}).` : `Pulled and merged (merge commit ${short(r.head)}).`;
}

/**
 * Why a remote URL the user typed cannot be used, or null — the server's own rules (spec §13.8: no
 * `<transport>::`, no leading `-`, no control characters) checked before anything is sent; the server checks
 * again.
 */
export function remoteUrlProblem(raw: string): string | null {
  const url = raw.trim();
  if (url === '') return 'Paste the address of the repository.';
  if (/[\u0000-\u001f\u007f]/.test(url)) return 'The address contains control characters.';
  if (url.startsWith('-')) return 'The address cannot start with "-".';
  if (/^[A-Za-z][A-Za-z0-9+.-]*::/.test(url)) return 'This kind of address (`<transport>::…`) is not supported — use https://, ssh:// or user@host:path.';
  return null;
}
