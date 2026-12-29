/**
 * *(M7, spec §13.8)* Push and pull — the state: the project's `GitRemoteInfo` (branch, remote, ahead, uncommitted,
 * last push; in the cloud the GitHub target) and the operation running now. `installGitTracking()` (bootstrap)
 * reads the info when the project is loaded, after every save, when HEAD moves and when the tab regains focus (the
 * push / pull flows read it again right before they decide, too); `waitForOperation` polls
 * `GET <base>/api/git/operations/<id>` (the UI never long-polls: every request answers at once — spec §13.6).
 * Every loop stops when the cloud session ends. *(auth: password)* When Push runs in the workspace
 * (`pushInWorkspace()`: no GitHub App), the workspace answers `GET /api/git/remote` and a `github` part of it is dropped.
 */
import { create } from 'zustand';
import type { GitOperation, GitRemoteInfo } from '../../shared/api';
import { api as defaultApi, ApiRequestError, type ApiClient } from '../api/client';
import { pushInWorkspace } from '../cloud/hosted';
import { sessionEnded } from '../cloud/session';
import { onUiEvent } from '../state/events';
import { useStore } from '../state/store';
import { isGitRemoteInfo, parseGitOperation, type GitInfoError } from './model';
import { say } from '../brand';

/** Between two polls of a running operation (ms). */
export const GIT_POLL_MS = 1000;
/** Consecutive failed polls before the operation counts as lost. */
const MAX_POLL_ERRORS = 20;
/** HEAD changes and saves come in bursts: one refresh after this quiet time (ms). */
const REFRESH_DEBOUNCE_MS = 250;

export interface GitDeps {
  api: Pick<ApiClient, 'gitRemote' | 'setGitRemote' | 'gitPush' | 'gitPull' | 'gitOperation'>;
  sleep: (ms: number) => Promise<void>;
  /** Open a page in a new tab (GitHub authorization, the dashboard's target picker, a pushed branch). */
  openUrl: (url: string) => void;
}

const defaultDeps = (): GitDeps => ({
  api: defaultApi,
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  openUrl: (url) => void window.open(url, '_blank', 'noopener'),
});

let deps: GitDeps = defaultDeps();

/** The dependencies of the git flows (tests replace them). */
export function gitDeps(): GitDeps {
  return deps;
}

export interface GitState {
  /** The last good `GET /api/git/remote`; null before it or when it was refused. */
  info: GitRemoteInfo | null;
  /** Why the last read failed (a refusal clears `info`; a network failure keeps it). */
  error: GitInfoError | null;
  /** The push / pull running now (one at a time per project). */
  running: GitOperation | null;
}

const initialGitState = (): GitState => ({ info: null, error: null, running: null });

export const useGit = create<GitState>()(initialGitState);

let refreshSeq = 0;

function infoError(e: unknown): GitInfoError {
  if (e instanceof ApiRequestError) return { ...(e.code ? { code: e.code } : {}), status: e.status, message: e.message };
  return { message: e instanceof Error ? e.message : String(e) };
}

/** Read `GET /api/git/remote` again; resolves the info (null on failure). Overlapping calls: the newest wins. */
export async function refreshGitInfo(): Promise<GitRemoteInfo | null> {
  if (sessionEnded()) return useGit.getState().info;
  const seq = ++refreshSeq;
  try {
    const answer: unknown = await deps.api.gitRemote();
    if (!isGitRemoteInfo(answer)) throw new Error('unexpected answer from GET /api/git/remote');
    let v: GitRemoteInfo = answer;
    // (auth: password) no GitHub App: the workspace answered — a target or an authorization link of it is no one's
    if (v.github !== undefined && pushInWorkspace()) {
      const { github: _ignored, ...local } = v;
      v = local;
    }
    if (seq === refreshSeq) useGit.setState({ info: v, error: null });
    return v;
  } catch (e) {
    if (seq !== refreshSeq) return useGit.getState().info;
    const err = infoError(e);
    // a refusal (no git, no repository …) replaces what we knew; a network hiccup does not
    if (err.status === 0) useGit.setState({ error: err });
    else useGit.setState({ info: null, error: err });
    return null;
  }
}

const failedOp = (op: GitOperation, code: 'failed' | 'timeout', message: string, hint?: string): GitOperation => ({
  ...op,
  state: 'failed',
  error: { code, message, ...(hint ? { hint } : {}) },
});

/**
 * Poll `op` until it is no longer running; `onProgress` gets each new progress line. Resolves the finished
 * operation (a lost one as `failed`), or null when the cloud session ended meanwhile. Marks it as running.
 */
export async function waitForOperation(op: GitOperation, onProgress?: (line: string) => void): Promise<GitOperation | null> {
  let cur = op;
  let errors = 0;
  let lastProgress = op.progress ?? '';
  useGit.setState({ running: cur });
  try {
    while (cur.state === 'running') {
      await deps.sleep(GIT_POLL_MS);
      if (sessionEnded()) return null;
      let next: GitOperation | null;
      try {
        next = parseGitOperation(await deps.api.gitOperation(op.id));
        errors = 0;
      } catch (e) {
        if (e instanceof ApiRequestError && e.status === 404) return failedOp(cur, 'failed', 'The operation was lost (the server restarted?).', 'Check the History panel, then try again.');
        if (sessionEnded()) return null;
        if (++errors >= MAX_POLL_ERRORS) return failedOp(cur, 'timeout', say('halugraph stopped answering while git worked.'), 'Check the History panel, then try again.');
        continue;
      }
      if (!next) continue;
      cur = next;
      useGit.setState({ running: cur });
      if (cur.progress && cur.progress !== lastProgress) {
        lastProgress = cur.progress;
        onProgress?.(cur.progress);
      }
    }
    return cur;
  } finally {
    useGit.setState({ running: null });
  }
}

/**
 * Keep the info current: once the project is loaded, after every save (`saved`), whenever the server's HEAD
 * moves (commits from a terminal, a pull) and *(M7)* when the tab regains focus (a push target bound or a GitHub
 * authorization given in the dashboard tab). Returns the undo.
 */
export function installGitTracking(): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const schedule = () => {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void refreshGitInfo();
    }, REFRESH_DEBOUNCE_MS);
  };
  let loaded = false;
  let head: string | null | undefined;
  const onStore = () => {
    const s = useStore.getState();
    if (!s.ready) return;
    const h = s.server?.head ?? null;
    if (!loaded || h !== head) {
      loaded = true;
      head = h;
      schedule();
    }
  };
  onStore();
  const offStore = useStore.subscribe(onStore);
  const offSaved = onUiEvent('saved', schedule);
  // back in this tab (from the dashboard's target picker or GitHub): read again (focus and visibilitychange come
  // together — the debounce makes them one read)
  const onFocus = () => {
    if (!loaded || (typeof document !== 'undefined' && document.visibilityState === 'hidden')) return;
    schedule();
  };
  const hasWindow = typeof window !== 'undefined';
  if (hasWindow) {
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);
  }
  return () => {
    offStore();
    offSaved();
    if (hasWindow) {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onFocus);
    }
    if (timer !== null) clearTimeout(timer);
  };
}

/** Test helper: replace dependencies (the rest keep their defaults). */
export function setGitDepsForTests(patch: Partial<GitDeps>): void {
  deps = { ...deps, ...patch };
}

/** Test helper. */
export function resetGitForTests(): void {
  deps = defaultDeps();
  refreshSeq = 0;
  useGit.setState(initialGitState(), true);
}
