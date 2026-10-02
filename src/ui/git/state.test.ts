import { ApiRequestError } from '../api/client';
import { reportSessionEnd, resetCloudSessionForTests } from '../cloud/session';
import { emitUiEvent } from '../state/events';
import { useStore } from '../state/store';
import { useCloudMe } from '../cloud/usage';
import { makeCloudMe, makeFakeApi, makeGitOperation, makeGitRemoteInfo, makeHosted, makeProject, makeServerState } from '../test/fixtures';
import { installGitTracking, refreshGitInfo, resetGitForTests, setGitDepsForTests, useGit, waitForOperation } from './state';

const initial = useStore.getState();

beforeEach(() => {
  useStore.setState(initial, true);
  resetGitForTests();
  resetCloudSessionForTests();
});

describe('refreshGitInfo', () => {
  it('stores the remote info', async () => {
    const info = makeGitRemoteInfo();
    setGitDepsForTests({ api: makeFakeApi({ gitRemote: async () => info }) });
    await expect(refreshGitInfo()).resolves.toBe(info);
    expect(useGit.getState()).toMatchObject({ info, error: null });
  });

  it('records a refusal with its code (no git) and forgets the old info', async () => {
    useGit.setState({ info: makeGitRemoteInfo() });
    setGitDepsForTests({
      api: makeFakeApi({
        gitRemote: async () => {
          throw new ApiRequestError(409, { error: 'git is not installed', code: 'no-git' });
        },
      }),
    });
    await refreshGitInfo();
    expect(useGit.getState().info).toBeNull();
    expect(useGit.getState().error).toEqual({ code: 'no-git', status: 409, message: 'git is not installed' });
  });

  it('keeps the last info over a network hiccup', async () => {
    const info = makeGitRemoteInfo();
    useGit.setState({ info });
    setGitDepsForTests({
      api: makeFakeApi({
        gitRemote: async () => {
          throw new ApiRequestError(0, { error: 'cannot reach' });
        },
      }),
    });
    await refreshGitInfo();
    expect(useGit.getState().info).toBe(info);
    expect(useGit.getState().error?.status).toBe(0);
  });

  it('(auth: password) Push in the workspace: a `github` part of the answer is dropped (the workspace answers; there is no GitHub App)', async () => {
    const github = { target: null, authorized: false, authorizeUrl: 'https://evil.example/login', targetUrl: 'https://evil.example/' };
    const answer = () => makeGitRemoteInfo({ github });
    setGitDepsForTests({ api: makeFakeApi({ gitRemote: async () => answer() }) });
    // hosted.push 'workspace'
    useStore.setState({ server: makeServerState({ project: makeProject({ hosted: makeHosted({ push: 'workspace' }) }) }) });
    const info = await refreshGitInfo();
    expect(info).toEqual(makeGitRemoteInfo());
    expect(useGit.getState().info?.github).toBeUndefined();
    // the gateway's auth: password, though the workspace leaves push out
    useStore.setState({ server: makeServerState({ project: makeProject({ hosted: makeHosted() }) }) });
    useCloudMe.setState({ me: makeCloudMe({ auth: 'password' }) });
    expect((await refreshGitInfo())?.github).toBeUndefined();
    // GitHub mode keeps it (the gateway answers there)
    useCloudMe.setState({ me: makeCloudMe() });
    expect((await refreshGitInfo())?.github).toEqual(github);
    useCloudMe.setState({ me: null, error: null });
  });

  it('refuses a malformed answer', async () => {
    setGitDepsForTests({ api: makeFakeApi({ gitRemote: async () => ({ branch: 3 }) }) });
    await expect(refreshGitInfo()).resolves.toBeNull();
    expect(useGit.getState().info).toBeNull();
    expect(useGit.getState().error?.message).toMatch(/unexpected/);
  });

  it('an older answer never overwrites a newer one (overlapping refreshes)', async () => {
    let release: (v: unknown) => void = () => {};
    const slow = new Promise((r) => (release = r));
    const fresh = makeGitRemoteInfo({ ahead: 5 });
    let n = 0;
    setGitDepsForTests({ api: makeFakeApi({ gitRemote: async () => (++n === 1 ? slow : fresh) }) });
    const first = refreshGitInfo();
    await refreshGitInfo();
    release(makeGitRemoteInfo({ ahead: 1 }));
    await first;
    expect(useGit.getState().info?.ahead).toBe(5);
  });

  it('does nothing once the cloud session ended', async () => {
    const api = makeFakeApi({ gitRemote: async () => makeGitRemoteInfo() });
    setGitDepsForTests({ api });
    reportSessionEnd('signed-out');
    await refreshGitInfo();
    expect(api.gitRemote).not.toHaveBeenCalled();
  });
});

describe('waitForOperation', () => {
  it('polls until the operation ends, reporting progress lines', async () => {
    const ops = [makeGitOperation({ progress: 'Counting objects…' }), makeGitOperation({ progress: 'Uploading 3.1 MB…' }), makeGitOperation({ state: 'done', result: { pushed: true, remote: 'origin', branch: 'main', from: null, to: 'abc' } })];
    const api = makeFakeApi({ gitOperation: async () => ops.shift() });
    const sleep = vi.fn(async () => {});
    setGitDepsForTests({ api, sleep });
    const progress: string[] = [];
    const done = await waitForOperation(makeGitOperation(), (p) => progress.push(p));
    expect(done?.state).toBe('done');
    expect(progress).toEqual(['Counting objects…', 'Uploading 3.1 MB…']);
    expect(api.gitOperation).toHaveBeenCalledWith('op1');
    expect(useGit.getState().running).toBeNull();
  });

  it('marks the operation as running meanwhile (one at a time)', async () => {
    let seen: unknown = null;
    setGitDepsForTests({
      api: makeFakeApi({
        gitOperation: async () => {
          seen = useGit.getState().running;
          return makeGitOperation({ state: 'done' });
        },
      }),
      sleep: async () => {},
    });
    await waitForOperation(makeGitOperation({ kind: 'pull' }));
    expect(seen).toMatchObject({ kind: 'pull' });
  });

  it('an operation that is already over is returned at once', async () => {
    const api = makeFakeApi();
    setGitDepsForTests({ api, sleep: async () => {} });
    const failed = makeGitOperation({ state: 'failed', error: { code: 'rejected', message: 'rejected' } });
    await expect(waitForOperation(failed)).resolves.toBe(failed);
    expect(api.gitOperation).not.toHaveBeenCalled();
  });

  it('a lost operation (404, the server restarted) fails', async () => {
    setGitDepsForTests({
      api: makeFakeApi({
        gitOperation: async () => {
          throw new ApiRequestError(404, { error: 'no such operation' });
        },
      }),
      sleep: async () => {},
    });
    const op = await waitForOperation(makeGitOperation());
    expect(op).toMatchObject({ state: 'failed', error: { code: 'failed' } });
  });

  it('rides out a few network errors, gives up after many', async () => {
    let calls = 0;
    setGitDepsForTests({
      api: makeFakeApi({
        gitOperation: async () => {
          calls++;
          if (calls < 3) throw new ApiRequestError(0, { error: 'down' });
          return makeGitOperation({ state: 'done' });
        },
      }),
      sleep: async () => {},
    });
    await expect(waitForOperation(makeGitOperation())).resolves.toMatchObject({ state: 'done' });
    setGitDepsForTests({
      api: makeFakeApi({
        gitOperation: async () => {
          throw new ApiRequestError(0, { error: 'down' });
        },
      }),
    });
    await expect(waitForOperation(makeGitOperation())).resolves.toMatchObject({ state: 'failed', error: { code: 'timeout' } });
  });

  it('stops when the cloud session ends (null: nothing more to say)', async () => {
    let n = 0;
    setGitDepsForTests({
      api: makeFakeApi({ gitOperation: async () => makeGitOperation() }),
      sleep: async () => {
        if (++n === 2) reportSessionEnd('workspace-stopped');
      },
    });
    await expect(waitForOperation(makeGitOperation())).resolves.toBeNull();
    expect(useGit.getState().running).toBeNull();
  });

  it('a malformed poll answer is skipped, not trusted', async () => {
    const answers: unknown[] = [{ nope: 1 }, makeGitOperation({ state: 'done' })];
    setGitDepsForTests({ api: makeFakeApi({ gitOperation: async () => answers.shift() }), sleep: async () => {} });
    await expect(waitForOperation(makeGitOperation())).resolves.toMatchObject({ state: 'done' });
  });
});

describe('installGitTracking', () => {
  it('refreshes once the project is loaded, after saves and when HEAD moves', async () => {
    const api = makeFakeApi({ gitRemote: async () => makeGitRemoteInfo() });
    setGitDepsForTests({ api });
    vi.useFakeTimers();
    try {
      const undo = installGitTracking();
      expect(api.gitRemote).not.toHaveBeenCalled();
      useStore.setState({ ready: true, server: makeServerState({ head: 'aaa' }) });
      await vi.advanceTimersByTimeAsync(500);
      expect(api.gitRemote).toHaveBeenCalledTimes(1);
      emitUiEvent('saved', { commit: 'bbb', message: 'Save' });
      await vi.advanceTimersByTimeAsync(500);
      expect(api.gitRemote).toHaveBeenCalledTimes(2);
      useStore.setState({ server: makeServerState({ head: 'ccc' }) });
      await vi.advanceTimersByTimeAsync(500);
      expect(api.gitRemote).toHaveBeenCalledTimes(3);
      useStore.setState({ server: makeServerState({ head: 'ccc', pendingEvents: 3 }) });
      await vi.advanceTimersByTimeAsync(500);
      expect(api.gitRemote).toHaveBeenCalledTimes(3);
      undo();
      emitUiEvent('saved', { commit: 'ddd', message: 'Save' });
      await vi.advanceTimersByTimeAsync(500);
      expect(api.gitRemote).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('(e2e finding) reads the info again when the tab regains focus (a target bound in the dashboard tab)', async () => {
    const api = makeFakeApi({ gitRemote: async () => makeGitRemoteInfo() });
    setGitDepsForTests({ api });
    vi.useFakeTimers();
    const visibility = vi.spyOn(document, 'visibilityState', 'get');
    try {
      const undo = installGitTracking();
      // not before the project is loaded
      window.dispatchEvent(new Event('focus'));
      await vi.advanceTimersByTimeAsync(500);
      expect(api.gitRemote).not.toHaveBeenCalled();
      useStore.setState({ ready: true, server: makeServerState({ head: 'aaa' }) });
      await vi.advanceTimersByTimeAsync(500);
      expect(api.gitRemote).toHaveBeenCalledTimes(1);
      // focus and visibilitychange come together: one read
      visibility.mockReturnValue('visible');
      window.dispatchEvent(new Event('focus'));
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(500);
      expect(api.gitRemote).toHaveBeenCalledTimes(2);
      // hidden: nothing
      visibility.mockReturnValue('hidden');
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(500);
      expect(api.gitRemote).toHaveBeenCalledTimes(2);
      visibility.mockReturnValue('visible');
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(500);
      expect(api.gitRemote).toHaveBeenCalledTimes(3);
      undo();
      window.dispatchEvent(new Event('focus'));
      await vi.advanceTimersByTimeAsync(500);
      expect(api.gitRemote).toHaveBeenCalledTimes(3);
    } finally {
      visibility.mockRestore();
      vi.useRealTimers();
    }
  });
});
