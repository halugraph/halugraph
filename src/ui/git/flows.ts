/**
 * *(M7, spec §13.8)* Push and pull — what happens when the user presses Push (toolbar, File menu, palette
 * `git.push`, the status bar `↑N`) or runs `git.pull`:
 *
 * - one operation at a time; git missing, no repository or no commit → say why, send nothing;
 * - in the cloud: no GitHub target → the dashboard's target picker (new tab); no usable GitHub authorization →
 *   a link to authorize; locally: no remote → ask for its address (`POST /api/git/remote`), then push;
 * - *(auth: password)* in the cloud without a GitHub App (`pushInWorkspace()`): the local flows, Push run inside the
 *   workspace with the user's own credentials — the address dialog says how to set up a sign-in in a terminal tab
 *   ({@link REMOTE_SIGN_IN_TEXT}); `no-target` / `auth-required` never open the picker or an authorization link;
 * - unsaved edits → "Save and push" / "Push saved commits"; uncommitted files on disk are named; a project nested
 *   in a bigger repository warns once that the whole repository is pushed;
 * - *(tracked prompts)* a project whose files, or the commits a push sends, hold the conversation asks once per destination (spec §13.8),
 *   first of all;
 * - a progress toast follows the operation (`waitForOperation`), then becomes the result; a rejected push offers
 *   **Pull and merge** and **Push as a new branch**; never a force push.
 *
 * The info is read again right before Push / Pull decides (`currentInfo`), so a target bound or an authorization
 * given in the dashboard tab counts without a reload. The dashboard's target picker is built from the page
 * (`dashboardHref({ target: true })`, spec §13.6 item 2), never from a URL the server sends; the GitHub
 * authorization link (gateway-made) and a pushed branch's page are opened only when http(s).
 */
import type { GitOperation, GitPullResult, GitPushResult, GitRemoteInfo } from '../../shared/api';
import { ApiRequestError } from '../api/client';
import { dashboardHref, pushInWorkspace } from '../cloud/hosted';
import { refuseAfterSessionEnd } from '../cloud/session';
import { runCommand } from '../commands/registry';
import { mdInlineCode } from '../state/mdText';
import { safeHttpUrl } from '../state/safeUrl';
import { scopedKey } from '../state/storageScope';
import { useStore } from '../state/store';
import { notify, showDialog, updateToast, useUi, type ToastAction } from '../state/ui';
import { nestedNote, parseGitOperation, pullResultText, pushBlocker, pushResultText, pushTarget, remoteUrlProblem, uncommittedNote } from './model';
import { gitDeps, refreshGitInfo, useGit, waitForOperation } from './state';
import { say } from '../brand';

/** Whether the nested-project warning was confirmed on this page load. */
let nestedConfirmed = false;

/** The destination confirmed for pushing the stored conversation (spec §13.8). */
export const PUSH_CONVERSATION_KEY = 'halugraph.push.conversation';

const KIND_WORD: Record<GitOperation['kind'], string> = { push: 'push', pull: 'pull', import: 'import' };

const lines = (...parts: (string | null | undefined)[]) => parts.filter((p): p is string => !!p).join('\n');

/**
 * The info to act on: always read again right before Push / Pull decides — a target bound or a GitHub authorization
 * given in the dashboard tab since the page loaded counts at once. A network failure keeps the last good info.
 */
async function currentInfo(): Promise<GitRemoteInfo | null> {
  return (await refreshGitInfo()) ?? useGit.getState().info;
}

/** Busy or blocked: say so and resolve true (the caller stops). */
function refuseIfBusyOrBlocked(title: string): boolean {
  const running = useGit.getState().running;
  if (running) {
    notify(`A ${KIND_WORD[running.kind]} is still running — wait for it to finish.`, 'info', { title });
    return true;
  }
  const { info, error } = useGit.getState();
  const blocker = pushBlocker(info, error);
  if (blocker) {
    notify(blocker, 'warning', { title });
    return true;
  }
  return false;
}

/**
 * Save the unsaved edits with the Save command (its conflict check, its toast); true when nothing is left unsaved.
 * *(M7, zip)* Also Download project as .zip…'s *Save and download* (`cloud/zip/downloadFlow.ts`, spec §13.15).
 */
export async function saveFirst(): Promise<boolean> {
  const ok = await runCommand('file.save');
  return ok && !useStore.getState().isDirty();
}

/**
 * The last paragraph of *Where should Push send this project?*: whose git sign-in Push uses — locally the user's
 * own (credential manager, SSH key); *(auth: password)* in a cloud workspace one the user sets up there, in a
 * terminal tab (spec §13.8). docs/user/cloud.md quotes the workspace words.
 */
export const REMOTE_SIGN_IN_TEXT = {
  local: 'Push uses your own git sign-in (credential manager or SSH key).',
  workspace:
    'Push runs in your workspace with your own git sign-in. Set it up once in a terminal tab (Ctrl+Shift+`): ' +
    'a token — `git config --global credential.helper store`, then one `git push` there with a personal access token as the password — ' +
    'or an SSH key — `ssh-keygen -t ed25519`, add `~/.ssh/id_ed25519.pub` to your account, then `ssh -T git@github.com` once.',
} as const;

/** Ask for a remote's address and add it (local mode, and a cloud workspace without GitHub App). Resolves the new info, or null. */
async function askForRemote(): Promise<GitRemoteInfo | null> {
  const res = await showDialog({
    title: 'Where should Push send this project?',
    markdown:
      'This project has no git remote yet. Create an empty repository (on GitHub, GitLab, your own server …) and paste its address — ' +
      'for example `https://github.com/you/my-project.git` or `git@github.com:you/my-project.git`.\n\n' +
      (pushInWorkspace() ? REMOTE_SIGN_IN_TEXT.workspace : REMOTE_SIGN_IN_TEXT.local),
    actions: ['Cancel', 'Add and push'],
    input: { placeholder: 'https://github.com/you/my-project.git' },
  });
  if (res.action !== 'Add and push') return null;
  const url = (res.text ?? '').trim();
  const problem = remoteUrlProblem(url);
  if (problem) {
    notify(problem, 'error', { title: 'Push' });
    return null;
  }
  try {
    const info: unknown = await gitDeps().api.setGitRemote({ url });
    if (/^http:\/\//i.test(url)) notify('This remote uses http:// — your project is sent unencrypted. Prefer https:// or SSH.', 'warning', { title: 'Push' });
    useGit.setState({ info: null });
    return (await refreshGitInfo()) ?? (info as GitRemoteInfo);
  } catch (e) {
    errorToast(null, 'Push', e);
    return null;
  }
}

/** An error as a toast (or turning the progress toast into it): message, then the hint. */
function errorToast(toast: string | null, title: string, e: unknown, extra?: string, actions?: ToastAction[]): void {
  const err = e instanceof Error ? e : new Error(String(e));
  const hint = (err as Error & { hint?: unknown }).hint;
  const message = lines(err.message || `${title} failed`, extra, typeof hint === 'string' ? hint : null);
  if (toast) updateToast(toast, { level: 'error', title, message, progress: false, actions: actions ?? [] });
  else notify(message, 'error', { title, ...(actions ? { actions } : {}) });
}

/** A `GitOperation.error` / an ApiError as an Error carrying its hint and code. */
function opError(err: { code?: string; message: string; hint?: string }): Error & { hint?: string; code?: string } {
  return Object.assign(new Error(err.message), err.hint ? { hint: err.hint } : {}, err.code ? { code: err.code } : {});
}

function codeOf(e: unknown): string | undefined {
  if (e instanceof ApiRequestError) return e.code;
  const c = (e as { code?: unknown } | null)?.code;
  return typeof c === 'string' ? c : undefined;
}

/** "Authorize on GitHub" (cloud, spec §13.8 auth-required). */
function authorizeToast(toast: string | null, info: GitRemoteInfo | null, message?: string): void {
  const url = info?.github?.authorizeUrl ? safeHttpUrl(info.github.authorizeUrl) : null;
  const text = lines(message, say('Allow halugraph to push to GitHub for you first — it opens GitHub; then press Push again.'));
  const actions: ToastAction[] = url ? [{ label: 'Authorize on GitHub', run: () => gitDeps().openUrl(url) }] : [];
  if (toast) updateToast(toast, { level: 'warning', title: 'Push', message: text, progress: false, actions });
  else notify(text, 'warning', { title: 'Push', actions });
}

/** No GitHub target yet (cloud): open the dashboard's target picker (`/<login>/?target=<slug>`, built from the page). */
function openTargetPicker(): void {
  const url = dashboardHref({ target: true });
  gitDeps().openUrl(url);
  notify('Pick the GitHub repository this project pushes to — the dashboard opened in a new tab.', 'info', {
    title: 'Push',
    actions: [{ label: 'Open the dashboard', run: () => gitDeps().openUrl(url) }],
  });
}

/**
 * *(tracked prompts, spec §13.8)* Ask before the stored conversation goes to a destination this browser has not confirmed;
 * false: do not push. The destination is remembered with the project's folder and the remote's address: local projects can
 * share one browser origin, and "origin/main" alone would pass for another project or another repository. When only commits
 * hold the conversation (the user deleted the files), that is another question with an answer of its own. `info` says it of
 * the commits this push sends; without that, only what any commit of this copy holds is known, and the words say so.
 */
async function confirmConversation(info: GitRemoteInfo | null): Promise<boolean> {
  const server = useStore.getState().server;
  const files = server?.conversation?.files ?? 0;
  const sent = info?.conversation;
  if (files === 0 && !(sent ?? server?.conversation?.committed)) return true;
  const onlyCommits = files === 0;
  const target = pushTarget(info);
  const confirmed = JSON.stringify([target ?? info?.branch ?? '', info?.url ?? '', server?.project.root ?? '', ...(onlyCommits ? ['commits'] : [])]);
  try {
    if (localStorage.getItem(scopedKey(PUSH_CONVERSATION_KEY)) === confirmed) return true;
  } catch {
    // storage unavailable: ask every time
  }
  const holder = !onlyCommits ? 'This repository holds' : sent ? 'Earlier commits of this branch hold' : 'Commits in this copy hold';
  const readers = `veryone who can read ${target ? mdInlineCode(target) : 'the remote'} can read it.`;
  const res = await showDialog({
    title: 'Push the conversation too?',
    markdown: `${holder} your conversation with the agent (\`agents/conversation/\`). ${onlyCommits && !sent ? 'If this branch contains them, e' : 'E'}${readers}`,
    actions: ['Cancel', 'Push'],
  });
  if (res.action !== 'Push') return false;
  try {
    localStorage.setItem(scopedKey(PUSH_CONVERSATION_KEY), confirmed);
  } catch {
    // as above
  }
  return true;
}

/** Push (spec §13.8). Never throws: every outcome is a dialog or a toast. */
export async function pushFlow(opts: { asNewBranch?: boolean } = {}): Promise<void> {
  if (refuseAfterSessionEnd()) return; // (M7) the cloud session ended: the session dialog says what to do
  if (useGit.getState().running) {
    refuseIfBusyOrBlocked('Push');
    return;
  }
  let info = await currentInfo();
  if (refuseIfBusyOrBlocked('Push')) return;
  if (info?.github) {
    if (!info.github.target) {
      openTargetPicker();
      return;
    }
    if (!info.github.authorized) {
      authorizeToast(null, info);
      return;
    }
  } else if (info && !info.remote) {
    info = await askForRemote();
    if (!info) return;
  }
  if (!(await confirmConversation(info))) return;

  const store = useStore.getState();
  store.flushPendingEdits();
  const uncommitted = uncommittedNote(info?.uncommitted ?? 0);
  const nested = nestedNote(info);
  if (useStore.getState().isDirty()) {
    const res = await showDialog({
      title: 'Push',
      markdown: lines('You have unsaved changes. Push sends saved commits only.', uncommitted, nested && `\n${nested}`),
      actions: ['Cancel', 'Push saved commits', 'Save and push'],
    });
    if (res.action === 'Save and push') {
      if (!(await saveFirst())) return;
      if (nested) nestedConfirmed = true;
    } else if (res.action === 'Push saved commits') {
      if (nested) nestedConfirmed = true;
    } else return;
  } else if (nested && !nestedConfirmed) {
    const res = await showDialog({ title: 'Push the whole repository?', markdown: nested, actions: ['Cancel', 'Push'] });
    if (res.action !== 'Push') return;
    nestedConfirmed = true;
  }
  await startPush(opts, uncommitted, false);
}

async function startPush(opts: { asNewBranch?: boolean }, uncommitted: string | null, retried: boolean): Promise<void> {
  const api = gitDeps().api;
  let op: GitOperation | null;
  try {
    op = parseGitOperation(await api.gitPush(opts.asNewBranch ? { asNewBranch: true } : {}));
    if (!op) throw new Error('unexpected answer from the push');
  } catch (e) {
    await pushRefused(null, e, uncommitted, retried);
    return;
  }
  const where = pushTarget(useGit.getState().info);
  const toast = notify(opts.asNewBranch ? 'Pushing to a new branch…' : `Pushing${where ? ` to ${where}` : ''}…`, 'info', { title: 'Push', progress: true });
  const done = await waitForOperation(op, (line) => updateToast(toast, { message: line }));
  if (!done) {
    dismiss(toast);
    return;
  }
  void refreshGitInfo();
  if (done.state === 'done' && done.result && 'pushed' in done.result) {
    const result = done.result as GitPushResult;
    const pageUrl = result.url ? safeHttpUrl(result.url) : null;
    updateToast(toast, {
      level: result.pushed ? 'success' : 'info',
      progress: false,
      message: lines(pushResultText(result, useGit.getState().info), uncommitted),
      actions: pageUrl ? [{ label: 'Open on GitHub', run: () => gitDeps().openUrl(pageUrl) }] : [],
    });
    return;
  }
  await pushRefused(toast, opError(done.error ?? { message: 'The push failed.' }), uncommitted, retried);
}

/** End a progress toast without a result (the cloud session ended; the session dialog speaks). */
function dismiss(toast: string): void {
  updateToast(toast, { progress: false });
  useUi.getState().dismissToast(toast);
}

/** A push that was refused (409) or failed: the right words and the right next steps. */
async function pushRefused(toast: string | null, e: unknown, uncommitted: string | null, retried: boolean): Promise<void> {
  const code = codeOf(e);
  const info = useGit.getState().info;
  switch (code) {
    case 'no-remote': {
      if (toast) dismiss(toast);
      if (retried || info?.github) break;
      const next = await askForRemote();
      if (next && (await confirmConversation(next))) await startPush({}, uncommitted, true);
      return;
    }
    case 'no-target':
      if (pushInWorkspace()) break; // (auth: password) no target picker: the server words
      if (toast) dismiss(toast);
      openTargetPicker();
      return;
    case 'auth-required':
      if (pushInWorkspace()) break; // (auth: password) no GitHub authorization: the server words
      authorizeToast(toast, info, e instanceof Error ? e.message : undefined);
      return;
    case 'nothing-to-push': {
      const where = pushTarget(info) ?? 'the remote';
      const message = `Nothing to push: ${where} already has your saved commits.`;
      if (toast) updateToast(toast, { level: 'info', message, progress: false });
      else notify(message, 'info', { title: 'Push' });
      return;
    }
    case 'busy': {
      const message = 'Another push or pull is running — wait for it to finish.';
      if (toast) updateToast(toast, { level: 'info', message, progress: false });
      else notify(message, 'info', { title: 'Push' });
      return;
    }
    case 'rejected':
      // the server's message says why ("… has commits this project does not have yet") and its hint what to do
      errorToast(toast, 'Push rejected', e, undefined, [
        { label: 'Pull and merge', run: () => void pullFlow({ offerPush: true }) },
        { label: 'Push as a new branch', run: () => void pushFlow({ asNewBranch: true }) },
      ]);
      return;
  }
  errorToast(toast, 'Push failed', e);
}

/** Pull and merge (spec §13.8). Never throws. `offerPush`: after a rejected push, offer to push again. */
export async function pullFlow(opts: { offerPush?: boolean } = {}): Promise<void> {
  if (refuseAfterSessionEnd()) return; // (M7) the cloud session ended: the session dialog says what to do
  if (useGit.getState().running) {
    refuseIfBusyOrBlocked('Pull');
    return;
  }
  const info = await currentInfo();
  if (refuseIfBusyOrBlocked('Pull')) return;
  if (info?.github && !info.github.target) {
    openTargetPicker();
    return;
  }
  if (info?.github && !info.github.authorized) {
    authorizeToast(null, info);
    return;
  }
  useStore.getState().flushPendingEdits();
  if (useStore.getState().isDirty()) {
    const res = await showDialog({
      title: 'Pull',
      markdown: 'Pull merges the commits of the remote into this project. Save your changes first — a pull needs everything committed.',
      actions: ['Cancel', 'Save and pull'],
    });
    if (res.action !== 'Save and pull' || !(await saveFirst())) return;
  }
  let op: GitOperation | null;
  try {
    op = parseGitOperation(await gitDeps().api.gitPull({}));
    if (!op) throw new Error('unexpected answer from the pull');
  } catch (e) {
    pullFailed(null, e);
    return;
  }
  const where = pushTarget(info);
  const toast = notify(`Pulling${where ? ` from ${where}` : ''}…`, 'info', { title: 'Pull', progress: true });
  const done = await waitForOperation(op, (line) => updateToast(toast, { message: line }));
  if (!done) {
    dismiss(toast);
    return;
  }
  void refreshGitInfo();
  void useStore.getState().refreshHistory();
  if (done.state === 'done' && done.result && 'merged' in done.result) {
    const result = done.result as GitPullResult;
    const again = opts.offerPush && result.merged;
    updateToast(toast, {
      level: result.merged ? 'success' : 'info',
      progress: false,
      message: lines(pullResultText(result), again ? 'Push again to send it.' : null),
      actions: again ? [{ label: 'Push', run: () => void pushFlow() }] : [],
    });
    return;
  }
  pullFailed(toast, opError(done.error ?? { message: 'The pull failed.' }));
}

function pullFailed(toast: string | null, e: unknown): void {
  // (auth: password) Push in the workspace: no target picker, no GitHub authorization — the server words
  const code = pushInWorkspace() && (codeOf(e) === 'auth-required' || codeOf(e) === 'no-target') ? undefined : codeOf(e);
  if (code === 'auth-required') {
    authorizeToast(toast, useGit.getState().info, e instanceof Error ? e.message : undefined);
    return;
  }
  if (code === 'no-target') {
    if (toast) dismiss(toast);
    openTargetPicker();
    return;
  }
  if (code === 'merge-conflict') {
    errorToast(toast, 'Pull stopped', e, 'The merge was undone — your files are as they were.');
    return;
  }
  errorToast(toast, 'Pull failed', e);
}

/** Test helper: forget that the nested warning was confirmed. */
export function resetNestedWarningForTests(): void {
  nestedConfirmed = false;
}
