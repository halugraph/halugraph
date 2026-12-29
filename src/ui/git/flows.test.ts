import type { GitOperation, GitRemoteInfo } from '../../shared/api';
import type { ConversationState } from '../../shared/types';
import { ApiRequestError } from '../api/client';
import { reportSessionEnd, resetCloudSessionForTests } from '../cloud/session';
import { useCloudMe } from '../cloud/usage';
import { __resetCommandsForTests, registerCommand } from '../commands/registry';
import { useStore } from '../state/store';
import { resetUiForTests, useUi, type ToastEntry } from '../state/ui';
import { makeCloudMe, makeFakeApi, makeGitOperation, makeGitRemoteInfo, makeGraph, makeHosted, makeProject, makeServerState } from '../test/fixtures';
import { pullFlow, PUSH_CONVERSATION_KEY, pushFlow, REMOTE_SIGN_IN_TEXT, resetNestedWarningForTests } from './flows';
import { resetGitForTests, setGitDepsForTests, useGit } from './state';

const initial = useStore.getState();

const pushed = (patch: Partial<GitOperation> = {}) =>
  makeGitOperation({ state: 'done', result: { pushed: true, remote: 'origin', branch: 'main', from: 'aaaaaaa1', to: 'bbbbbbb2' }, ...patch });

/** Fake API: `gitPush` starts an operation, `gitOperation` answers the queued states. */
function setup(opts: { info?: GitRemoteInfo; push?: () => Promise<unknown>; pull?: () => Promise<unknown>; polls?: GitOperation[]; setRemote?: (b: { url: string }) => Promise<unknown> } = {}) {
  const info = opts.info ?? makeGitRemoteInfo();
  const polls = [...(opts.polls ?? [pushed()])];
  const api = makeFakeApi({
    gitRemote: async () => info,
    gitPush: opts.push ?? (async () => makeGitOperation()),
    gitPull: opts.pull ?? (async () => makeGitOperation({ kind: 'pull' })),
    gitOperation: async () => (polls.length > 1 ? polls.shift() : polls[0]),
    setGitRemote: opts.setRemote ?? (async (b: { url: string }) => makeGitRemoteInfo({ url: b.url })),
  });
  const openUrl = vi.fn();
  setGitDepsForTests({ api, sleep: async () => {}, openUrl });
  useGit.setState({ info });
  return { api, openUrl };
}

const toasts = (): ToastEntry[] => useUi.getState().toasts;
const lastToast = () => toasts()[toasts().length - 1];

async function dialog() {
  await vi.waitFor(() => expect(useUi.getState().localDialogs.length).toBeGreaterThan(0));
  return useUi.getState().localDialogs[0];
}
async function answer(action: string, text?: string) {
  const d = await dialog();
  useUi.getState().resolveLocalDialog(d.id, text === undefined ? { action } : { action, text });
  return d;
}

function makeDirty() {
  const g = makeGraph();
  useStore.setState({ graphs: { main: { name: 'main', doc: g, base: g, dirty: true, diagnostics: [], conflict: false, onDisk: true, past: [], future: [], lastEdit: null } } });
}

beforeEach(() => {
  useStore.setState(initial, true);
  resetUiForTests();
  resetGitForTests();
  resetCloudSessionForTests();
  resetNestedWarningForTests();
  __resetCommandsForTests();
});

describe('Push — the stored conversation (tracked prompts, spec §13.8)', () => {
  const holds = (files: number, root = '/p', patch: Partial<ConversationState> = {}) => useStore.setState({ server: makeServerState({ project: makeProject({ root }), conversation: { choice: 'off', files, ...patch } }) });
  const asks = () => useUi.getState().localDialogs.length > 0;
  beforeEach(() => localStorage.clear());

  it('asks once per destination, also with nothing unsaved; Cancel pushes nothing', async () => {
    const { api } = setup();
    holds(2);
    let flow = pushFlow();
    const d = await answer('Cancel');
    expect(d).toMatchObject({
      title: 'Push the conversation too?',
      markdown: 'This repository holds your conversation with the agent (`agents/conversation/`). Everyone who can read `origin/main` can read it.',
      actions: ['Cancel', 'Push'],
    });
    await flow;
    expect(api.gitPush).not.toHaveBeenCalled();
    flow = pushFlow();
    await answer('Push');
    await flow;
    await pushFlow();
    expect(api.gitPush).toHaveBeenCalledTimes(2);
    expect(localStorage.getItem(PUSH_CONVERSATION_KEY)).toContain('origin/main');
  });

  it.each([
    ['another remote-tracking branch', { upstream: 'backup/main' }, '/p'],
    ['another repository under the same remote name', { url: 'https://example.com/public.git' }, '/p'],
    ['another project on the same browser origin', {}, '/other'],
  ])('asks again for %s', async (_name, patch, root) => {
    setup();
    holds(1);
    const first = pushFlow();
    await answer('Push');
    await first;
    const { api } = setup({ info: makeGitRemoteInfo(patch) });
    holds(1, root);
    const flow = pushFlow();
    expect((await answer('Cancel')).title).toBe('Push the conversation too?');
    await flow;
    expect(api.gitPush).not.toHaveBeenCalled();
  });

  it('comes before the unsaved-changes question', async () => {
    const { api } = setup();
    holds(1);
    makeDirty();
    const flow = pushFlow();
    expect((await answer('Push')).title).toBe('Push the conversation too?');
    await vi.waitFor(() => expect(useUi.getState().localDialogs[0]?.title).toBe('Push'));
    await answer('Push saved commits');
    await flow;
    expect(api.gitPush).toHaveBeenCalledTimes(1);
  });

  it('asks too when only earlier commits hold it, in words for that; confirmed apart from the files', async () => {
    const { api } = setup();
    holds(2);
    let flow = pushFlow();
    await answer('Push');
    await flow;
    // deleted since: that answer was about the files, this question is about the history
    holds(0, '/p', { committed: true });
    api.gitRemote.mockResolvedValue(makeGitRemoteInfo({ conversation: true }));
    flow = pushFlow();
    expect(await answer('Cancel')).toMatchObject({
      title: 'Push the conversation too?',
      markdown: 'Earlier commits of this branch hold your conversation with the agent (`agents/conversation/`). Everyone who can read `origin/main` can read it.',
      actions: ['Cancel', 'Push'],
    });
    await flow;
    expect(api.gitPush).toHaveBeenCalledTimes(1);
    flow = pushFlow();
    await answer('Push');
    await flow;
    await pushFlow();
    expect(api.gitPush).toHaveBeenCalledTimes(3);
    holds(1, '/p', { committed: true });
    flow = pushFlow();
    expect((await answer('Cancel')).markdown).toContain('This repository holds');
    await flow;
  });

  it('asks about the commits this push sends: not about undone ones; when git could not say, it says so', async () => {
    const { api } = setup({ info: makeGitRemoteInfo({ conversation: false }) });
    holds(0, '/p', { committed: true });
    await pushFlow();
    expect(asks()).toBe(false);
    expect(api.gitPush).toHaveBeenCalledTimes(1);
    api.gitRemote.mockResolvedValue(makeGitRemoteInfo());
    const flow = pushFlow();
    expect((await answer('Cancel')).markdown).toBe(
      'Commits in this copy hold your conversation with the agent (`agents/conversation/`). If this branch contains them, everyone who can read `origin/main` can read it.',
    );
    await flow;
    // the server's state is not there yet: the branch's commits are enough
    holds(0);
    api.gitRemote.mockResolvedValue(makeGitRemoteInfo({ conversation: true }));
    const again = pushFlow();
    expect((await answer('Cancel')).markdown).toContain('Earlier commits of this branch hold');
    await again;
    expect(api.gitPush).toHaveBeenCalledTimes(1);
  });

  it('never when git has none of it (no files, only ignored ones), or with an older server', async () => {
    const { api } = setup();
    holds(0, '/p', { ignored: 3 });
    await pushFlow();
    useStore.setState({ server: makeServerState() });
    await pushFlow();
    expect(asks()).toBe(false);
    expect(api.gitPush).toHaveBeenCalledTimes(2);
  });
});

describe('Push — local mode', () => {
  it('pushes the saved commits, shows progress, then the result, and reads the info again', async () => {
    const { api } = setup({ polls: [makeGitOperation({ progress: 'Uploading 1.2 MB…' }), pushed()] });
    await pushFlow();
    expect(api.gitPush).toHaveBeenCalledWith({});
    const t = lastToast();
    expect(t).toMatchObject({ level: 'success', title: 'Push', message: 'Pushed main to origin (aaaaaaa → bbbbbbb).' });
    expect(t.progress).toBeFalsy();
    expect(api.gitRemote).toHaveBeenCalled();
    expect(useGit.getState().running).toBeNull();
  });

  it('names uncommitted files in the result', async () => {
    setup({ info: makeGitRemoteInfo({ uncommitted: 3 }) });
    await pushFlow();
    expect(lastToast().message).toBe('Pushed main to origin (aaaaaaa → bbbbbbb).\n3 changed files are not committed and are not pushed.');
  });

  it('with unsaved edits asks: Cancel does nothing', async () => {
    const { api } = setup({ info: makeGitRemoteInfo({ uncommitted: 2 }) });
    makeDirty();
    const p = pushFlow();
    const d = await answer('Cancel');
    await p;
    expect(d.title).toBe('Push');
    expect(d.actions).toEqual(['Cancel', 'Push saved commits', 'Save and push']);
    expect(d.markdown).toContain('You have unsaved changes');
    expect(d.markdown).toContain('2 changed files are not committed and are not pushed.');
    expect(api.gitPush).not.toHaveBeenCalled();
  });

  it('"Push saved commits" pushes without saving', async () => {
    const { api } = setup();
    makeDirty();
    const save = vi.fn();
    registerCommand({ id: 'file.save', title: 'Save', category: 'File', run: save });
    const p = pushFlow();
    await answer('Push saved commits');
    await p;
    expect(save).not.toHaveBeenCalled();
    expect(api.gitPush).toHaveBeenCalled();
  });

  it('"Save and push" saves first (the Save command, with its own checks)', async () => {
    const { api } = setup();
    makeDirty();
    const save = vi.fn(async () => useStore.setState({ graphs: {} }));
    registerCommand({ id: 'file.save', title: 'Save', category: 'File', run: save });
    const p = pushFlow();
    await answer('Save and push');
    await p;
    expect(save).toHaveBeenCalled();
    expect(api.gitPush).toHaveBeenCalled();
  });

  it('a save that did not happen (cancelled overwrite, failure) stops the push', async () => {
    const { api } = setup();
    makeDirty();
    registerCommand({ id: 'file.save', title: 'Save', category: 'File', run: async () => {} });
    const p = pushFlow();
    await answer('Save and push');
    await p;
    expect(api.gitPush).not.toHaveBeenCalled();
  });

  it('a nested project warns once that the whole enclosing repository is pushed', async () => {
    const { api } = setup({ info: makeGitRemoteInfo({ nested: true, repoRoot: '/home/ada/studio' }) });
    let p = pushFlow();
    const d = await answer('Push');
    await p;
    expect(d.markdown).toContain('inside a bigger git repository (`/home/ada/studio`)');
    expect(api.gitPush).toHaveBeenCalledTimes(1);
    await pushFlow();
    expect(useUi.getState().localDialogs).toHaveLength(0);
    expect(api.gitPush).toHaveBeenCalledTimes(2);
    resetNestedWarningForTests();
    p = pushFlow();
    await answer('Cancel');
    await p;
    expect(api.gitPush).toHaveBeenCalledTimes(2);
  });

  it('without a remote asks for its address, adds it and pushes', async () => {
    const { api } = setup({ info: makeGitRemoteInfo({ remote: null, url: null, upstream: null, ahead: null }) });
    const p = pushFlow();
    const d = await answer('Add and push', '  git@github.com:you/x.git  ');
    await p;
    expect(d.title).toBe('Where should Push send this project?');
    expect(d.input).toMatchObject({ placeholder: 'https://github.com/you/my-project.git' });
    expect(api.setGitRemote).toHaveBeenCalledWith({ url: 'git@github.com:you/x.git' });
    expect(api.gitPush).toHaveBeenCalled();
  });

  it('a remote address the server would refuse is refused here, with nothing sent', async () => {
    const { api } = setup({ info: makeGitRemoteInfo({ remote: null, url: null, upstream: null, ahead: null }) });
    const p = pushFlow();
    await answer('Add and push', 'ext::sh -c x');
    await p;
    expect(api.setGitRemote).not.toHaveBeenCalled();
    expect(lastToast()).toMatchObject({ level: 'error', title: 'Push' });
  });

  it('an http:// remote works with a warning', async () => {
    setup({ info: makeGitRemoteInfo({ remote: null, url: null, upstream: null, ahead: null }) });
    const p = pushFlow();
    await answer('Add and push', 'http://git.local/x.git');
    await p;
    expect(toasts().some((t) => t.level === 'warning' && /unencrypted/.test(t.message))).toBe(true);
  });

  it('a refused remote address shows the server reason', async () => {
    const { api } = setup({
      info: makeGitRemoteInfo({ remote: null, url: null, upstream: null, ahead: null }),
      setRemote: async () => {
        throw new ApiRequestError(400, { error: 'this URL is not accepted', hint: 'use https://' });
      },
    });
    const p = pushFlow();
    await answer('Add and push', 'https://x/y.git');
    await p;
    expect(api.gitPush).not.toHaveBeenCalled();
    expect(lastToast().message).toBe('this URL is not accepted\nuse https://');
  });

  it('a 409 no-remote from the server (stale info) asks for the address too', async () => {
    let first = true;
    const { api } = setup({
      push: async () => {
        if (first) {
          first = false;
          throw new ApiRequestError(409, { error: 'no remote', code: 'no-remote' });
        }
        return makeGitOperation();
      },
    });
    const p = pushFlow();
    await answer('Add and push', 'https://x/y.git');
    await p;
    expect(api.setGitRemote).toHaveBeenCalled();
    expect(api.gitPush).toHaveBeenCalledTimes(2);
  });

  it('a rejected push offers Pull and merge and Push as a new branch', async () => {
    const { api } = setup({ polls: [makeGitOperation({ state: 'failed', error: { code: 'rejected', message: 'the remote has commits you do not have', hint: 'pull first' } })] });
    await pushFlow();
    const t = lastToast();
    expect(t.title).toBe('Push rejected');
    expect(t.actions?.map((a) => a.label)).toEqual(['Pull and merge', 'Push as a new branch']);
    useGit.setState({ running: null });
    t.actions![1].run();
    await vi.waitFor(() => expect(api.gitPush).toHaveBeenCalledWith({ asNewBranch: true }));
  });

  it('Pull and merge from a rejected push pulls, then offers to push again', async () => {
    const { api } = setup({
      polls: [makeGitOperation({ state: 'failed', error: { code: 'rejected', message: 'rejected' } })],
    });
    await pushFlow();
    setGitDepsForTests({
      api: { ...api, gitOperation: vi.fn(async () => makeGitOperation({ kind: 'pull', state: 'done', result: { merged: true, fastForward: false, head: 'cccccccc' } })) },
    });
    lastToast().actions![0].run();
    await vi.waitFor(() => expect(lastToast().title).toBe('Pull'));
    await vi.waitFor(() => expect(lastToast().progress).toBeFalsy());
    expect(lastToast().message).toBe('Pulled and merged (merge commit ccccccc).\nPush again to send it.');
    expect(lastToast().actions?.map((a) => a.label)).toEqual(['Push']);
  });

  it('a credential failure says so with the server hint', async () => {
    setup({ polls: [makeGitOperation({ state: 'failed', error: { code: 'auth-failed', message: 'git could not sign in to github.com', hint: 'Check your credential manager or SSH key.' } })] });
    await pushFlow();
    expect(lastToast()).toMatchObject({ level: 'error', title: 'Push failed', message: 'git could not sign in to github.com\nCheck your credential manager or SSH key.' });
  });

  it('nothing to push is a friendly note, not an error', async () => {
    setup({
      push: async () => {
        throw new ApiRequestError(409, { error: 'nothing to push', code: 'nothing-to-push' });
      },
    });
    await pushFlow();
    expect(lastToast()).toMatchObject({ level: 'info', message: 'Nothing to push: origin/main already has your saved commits.' });
  });

  it('one operation at a time', async () => {
    const { api } = setup();
    useGit.setState({ running: makeGitOperation({ kind: 'pull' }) });
    await pushFlow();
    expect(api.gitPush).not.toHaveBeenCalled();
    expect(lastToast().message).toBe('A pull is still running — wait for it to finish.');
  });

  it('git missing: says why and sends nothing', async () => {
    const { api } = setup();
    useGit.setState({ info: null, error: { code: 'no-git', status: 409, message: 'git is not installed on this computer' } });
    api.gitRemote.mockImplementation(async () => {
      throw new ApiRequestError(409, { error: 'git is not installed on this computer', code: 'no-git' });
    });
    await pushFlow();
    expect(api.gitPush).not.toHaveBeenCalled();
    expect(lastToast()).toMatchObject({ level: 'warning', message: 'git is not installed on this computer' });
  });

  it('a session that ends while pushing closes the progress quietly', async () => {
    let n = 0;
    setup({ polls: [makeGitOperation()] });
    setGitDepsForTests({
      sleep: async () => {
        if (++n === 2) reportSessionEnd('signed-out');
      },
    });
    await pushFlow();
    expect(toasts().some((t) => t.progress)).toBe(false);
  });
});

describe('after the cloud session ended (M7)', () => {
  it('Push and Pull send nothing (they would fail): the session dialog shows again', async () => {
    const { api } = setup();
    reportSessionEnd('access-removed');
    const { setSessionDialogHidden, useCloudSession } = await import('../cloud/session');
    setSessionDialogHidden(true);
    await pushFlow();
    await pushFlow({ asNewBranch: true });
    await pullFlow();
    expect(api.gitPush).not.toHaveBeenCalled();
    expect(api.gitPull).not.toHaveBeenCalled();
    expect(useUi.getState().localDialogs).toEqual([]);
    expect(toasts()).toEqual([]);
    expect(useCloudSession.getState().dialogHidden).toBe(false);
  });
});

describe('Push — cloud mode', () => {
  const cloudInfo = (github: Partial<NonNullable<GitRemoteInfo['github']>> = {}) =>
    makeGitRemoteInfo({
      remote: 'github',
      url: 'https://github.com/skmp/my-synth',
      upstream: 'github/main',
      github: {
        target: { owner: 'skmp', repo: 'my-synth', htmlUrl: 'https://github.com/skmp/my-synth' },
        authorized: true,
        authorizeUrl: 'https://github.com/login/oauth/authorize?client_id=Iv23x',
        targetUrl: `${window.location.origin}/skmp/#target-my-synth`,
        ...github,
      },
    });

  beforeEach(() => {
    // the page as the gateway serves it: /<login>/<slug>/
    window.history.replaceState(null, '', '/skmp/my-synth/');
    useStore.setState({ server: makeServerState({ project: makeProject({ hosted: makeHosted({ dashboardUrl: `${window.location.origin}/elsewhere/` }) }) }) });
  });
  afterEach(() => window.history.replaceState(null, '', '/'));

  it('pushes to the GitHub target', async () => {
    const { api } = setup({ info: cloudInfo(), polls: [makeGitOperation({ state: 'done', result: { pushed: true, remote: 'github', branch: 'main', from: 'a1', to: 'b2' } })] });
    await pushFlow();
    expect(api.gitPush).toHaveBeenCalled();
    expect(lastToast().message).toBe('Pushed main to skmp/my-synth (a1 → b2).');
  });

  it('offers the pushed branch on GitHub — only for an http(s) page', async () => {
    const done = (url: string) => makeGitOperation({ state: 'done', result: { pushed: true, remote: 'github', branch: 'main', from: 'a1', to: 'b2', url } });
    const { openUrl } = setup({ info: cloudInfo(), polls: [done('https://github.com/skmp/my-synth/tree/main')] });
    await pushFlow();
    expect(lastToast().actions?.map((a) => a.label)).toEqual(['Open on GitHub']);
    lastToast().actions![0].run();
    expect(openUrl).toHaveBeenCalledWith('https://github.com/skmp/my-synth/tree/main');
    setup({ info: cloudInfo(), polls: [done('javascript:alert(document.cookie)')] });
    await pushFlow();
    expect(lastToast().actions ?? []).toEqual([]);
  });

  it('without a target opens the dashboard’s target picker (/<login>/?target=<slug>, built from the page)', async () => {
    const { api, openUrl } = setup({ info: cloudInfo({ target: null }) });
    await pushFlow();
    expect(openUrl).toHaveBeenCalledWith(`${window.location.origin}/skmp/?target=my-synth`);
    expect(api.gitPush).not.toHaveBeenCalled();
    expect(lastToast().actions?.map((a) => a.label)).toEqual(['Open the dashboard']);
  });

  it.each(['javascript:alert(1)', `/skmp/my-synth/api/assets/0123456789abcdef-x.html`])('(finding 16) the picker link never follows a URL from the server (%s)', async (targetUrl) => {
    const { openUrl } = setup({ info: cloudInfo({ target: null, targetUrl: targetUrl.startsWith('/') ? `${window.location.origin}${targetUrl}` : targetUrl }) });
    await pushFlow();
    expect(openUrl).toHaveBeenCalledTimes(1);
    expect(openUrl.mock.calls[0][0]).toBe(`${window.location.origin}/skmp/?target=my-synth`);
  });

  it('(e2e finding) a target bound in the dashboard tab after the page loaded: Push reads the info again and pushes', async () => {
    const { api, openUrl } = setup({ info: cloudInfo(), polls: [makeGitOperation({ state: 'done', result: { pushed: true, remote: 'github', branch: 'main', from: null, to: 'b2' } })] });
    useGit.setState({ info: cloudInfo({ target: null }) }); // what the page read at load
    await pushFlow();
    expect(openUrl).not.toHaveBeenCalled();
    expect(api.gitPush).toHaveBeenCalled();
    expect(lastToast().message).toBe('Pushed the new branch main to skmp/my-synth.');
  });

  it('(e2e finding) re-authorized in another tab: Push reads the info again and pushes', async () => {
    const { api } = setup({ info: cloudInfo() });
    useGit.setState({ info: cloudInfo({ authorized: false }) });
    await pushFlow();
    expect(api.gitPush).toHaveBeenCalled();
  });

  it('(e2e finding) the same for Pull: a target bound and authorized meanwhile', async () => {
    const { api, openUrl } = setup({ info: cloudInfo(), polls: [makeGitOperation({ kind: 'pull', state: 'done', result: { merged: false, fastForward: false, head: 'a1' } })] });
    useGit.setState({ info: cloudInfo({ target: null, authorized: false }) });
    await pullFlow();
    expect(openUrl).not.toHaveBeenCalled();
    expect(api.gitPull).toHaveBeenCalled();
  });

  it('a target removed meanwhile is noticed before anything is sent', async () => {
    const { api, openUrl } = setup({ info: cloudInfo({ target: null }) });
    useGit.setState({ info: cloudInfo() });
    await pushFlow();
    expect(api.gitPush).not.toHaveBeenCalled();
    expect(openUrl).toHaveBeenCalledWith(`${window.location.origin}/skmp/?target=my-synth`);
  });

  it('when the info cannot be read again (network), the last one is used', async () => {
    const { api } = setup({ info: cloudInfo() });
    api.gitRemote.mockImplementation(async () => {
      throw new ApiRequestError(0, { error: 'cannot reach' });
    });
    await pushFlow();
    expect(api.gitPush).toHaveBeenCalled();
  });

  it('without a usable GitHub authorization links the authorization page', async () => {
    const { api, openUrl } = setup({ info: cloudInfo({ authorized: false }) });
    await pushFlow();
    expect(api.gitPush).not.toHaveBeenCalled();
    const t = lastToast();
    expect(t.title).toBe('Push');
    expect(t.actions?.map((a) => a.label)).toEqual(['Authorize on GitHub']);
    t.actions![0].run();
    expect(openUrl).toHaveBeenCalledWith('https://github.com/login/oauth/authorize?client_id=Iv23x');
  });

  it('auth-required from the server (the token expired meanwhile) links the authorization page too', async () => {
    const { openUrl } = setup({ info: cloudInfo(), polls: [makeGitOperation({ state: 'failed', error: { code: 'auth-required', message: 'authorize halugraph on GitHub again' } })] });
    await pushFlow();
    lastToast().actions![0].run();
    expect(openUrl).toHaveBeenCalledWith('https://github.com/login/oauth/authorize?client_id=Iv23x');
  });

  it('a non-http authorization URL is not offered', async () => {
    const { openUrl } = setup({ info: cloudInfo({ authorized: false, authorizeUrl: 'javascript:alert(1)' }) });
    await pushFlow();
    expect(lastToast().actions ?? []).toEqual([]);
    expect(openUrl).not.toHaveBeenCalled();
  });
});

/**
 * *(M7, auth: password, spec §13.8)* No GitHub App: Push runs in the workspace with the user's own credentials, the
 * project server answers `/api/git/*` (the gateway passes it through) — the flows are the local ones, worded for the
 * workspace; no dashboard target picker, no GitHub authorization (whatever the workspace's answer says).
 */
describe('Push — cloud with password sign-in (Push in the workspace)', () => {
  const noRemote = () => makeGitRemoteInfo({ remote: null, url: null, upstream: null, ahead: null });
  /** A `github` part the workspace has no business sending (no GitHub App here): never followed. */
  const forged = { target: null, authorized: false, authorizeUrl: 'https://evil.example/oauth', targetUrl: 'https://evil.example/target' };

  beforeEach(() => {
    window.history.replaceState(null, '', '/skmp/my-synth/');
    useStore.setState({ server: makeServerState({ project: makeProject({ hosted: makeHosted({ push: 'workspace' }) }) }) });
  });
  afterEach(() => {
    window.history.replaceState(null, '', '/');
    useCloudMe.setState({ me: null, error: null });
  });

  it('pushes to the remote as locally', async () => {
    const { api, openUrl } = setup();
    await pushFlow();
    expect(api.gitPush).toHaveBeenCalledWith({});
    expect(lastToast()).toMatchObject({ level: 'success', title: 'Push' });
    expect(openUrl).not.toHaveBeenCalled();
  });

  it('without a remote asks for its address — worded for the workspace (a sign-in set up in a terminal tab)', async () => {
    const { api } = setup({ info: noRemote() });
    const p = pushFlow();
    const d = await answer('Add and push', 'https://github.com/skmp/my-synth.git');
    await p;
    expect(d.title).toBe('Where should Push send this project?');
    expect(d.actions).toEqual(['Cancel', 'Add and push']);
    expect(d.markdown).toContain(REMOTE_SIGN_IN_TEXT.workspace);
    expect(d.markdown).not.toContain(REMOTE_SIGN_IN_TEXT.local);
    expect(REMOTE_SIGN_IN_TEXT.workspace).toContain('git config --global credential.helper store');
    expect(REMOTE_SIGN_IN_TEXT.workspace).toContain('ssh -T git@github.com');
    expect(api.setGitRemote).toHaveBeenCalledWith({ url: 'https://github.com/skmp/my-synth.git' });
    expect(api.gitPush).toHaveBeenCalled();
  });

  it('locally the dialog keeps its words', async () => {
    useStore.setState({ server: makeServerState() });
    setup({ info: noRemote() });
    const p = pushFlow();
    const d = await answer('Cancel');
    await p;
    expect(d.markdown).toContain(REMOTE_SIGN_IN_TEXT.local);
    expect(REMOTE_SIGN_IN_TEXT.local).toBe('Push uses your own git sign-in (credential manager or SSH key).');
  });

  it('a `github` part in the answer (no target, no authorization) is ignored: no picker, no authorization — it asks for a remote', async () => {
    const { api, openUrl } = setup({ info: { ...noRemote(), github: forged } });
    const p = pushFlow();
    const d = await answer('Cancel');
    await p;
    expect(d.title).toBe('Where should Push send this project?');
    expect(openUrl).not.toHaveBeenCalled();
    expect(api.gitPush).not.toHaveBeenCalled();
    expect(toasts().some((t) => t.actions?.some((a) => a.label === 'Authorize on GitHub'))).toBe(false);
  });

  it('the same when only the gateway says auth: password (the workspace left push out)', async () => {
    useStore.setState({ server: makeServerState({ project: makeProject({ hosted: makeHosted() }) }) });
    useCloudMe.setState({ me: makeCloudMe({ auth: 'password' }) });
    const { api, openUrl } = setup({ info: { ...makeGitRemoteInfo(), github: forged } });
    await pushFlow();
    expect(openUrl).not.toHaveBeenCalled();
    expect(api.gitPush).toHaveBeenCalled();
  });

  it.each(['no-target', 'auth-required'])('a %s refusal (an older workspace) says the server words; no picker, no authorization link', async (code) => {
    const { openUrl } = setup({
      push: async () => {
        throw new ApiRequestError(409, { error: 'push goes elsewhere', hint: 'the hint', code });
      },
    });
    await pushFlow();
    expect(openUrl).not.toHaveBeenCalled();
    expect(lastToast()).toMatchObject({ level: 'error', title: 'Push failed', message: 'push goes elsewhere\nthe hint' });
    expect(lastToast().actions ?? []).toEqual([]);
  });

  it.each(['no-target', 'auth-required'])('Pull: a %s failure says the server words; no picker, no authorization link', async (code) => {
    const { openUrl } = setup({ polls: [makeGitOperation({ kind: 'pull', state: 'failed', error: { code: code as 'no-target', message: 'pull goes elsewhere', hint: 'the hint' } })] });
    await pullFlow();
    expect(openUrl).not.toHaveBeenCalled();
    expect(lastToast()).toMatchObject({ level: 'error', title: 'Pull failed', message: 'pull goes elsewhere\nthe hint' });
  });

  it("a credential failure shows the server's hint (set up a sign-in in a terminal tab)", async () => {
    const hint = 'Set up your git sign-in once in a terminal tab of this workspace — git config --global credential.helper store';
    setup({ polls: [makeGitOperation({ state: 'failed', error: { code: 'auth-failed', message: 'the push failed: Authentication failed', hint } })] });
    await pushFlow();
    expect(lastToast()).toMatchObject({ level: 'error', title: 'Push failed', message: `the push failed: Authentication failed\n${hint}` });
  });
});

describe('Pull', () => {
  it('asks to save unsaved edits first (pull needs a clean tree)', async () => {
    const { api } = setup();
    makeDirty();
    const p = pullFlow();
    const d = await answer('Cancel');
    await p;
    expect(d.actions).toEqual(['Cancel', 'Save and pull']);
    expect(api.gitPull).not.toHaveBeenCalled();
  });

  it('pulls and reports, then refreshes the history', async () => {
    const refreshHistory = vi.fn(async () => {});
    useStore.setState({ refreshHistory });
    const { api } = setup({ polls: [makeGitOperation({ kind: 'pull', state: 'done', result: { merged: true, fastForward: true, head: 'ddddddddd' } })] });
    await pullFlow();
    expect(api.gitPull).toHaveBeenCalledWith({});
    expect(lastToast()).toMatchObject({ level: 'success', title: 'Pull', message: 'Pulled the new commits (now at ddddddd).' });
    expect(refreshHistory).toHaveBeenCalled();
  });

  it('a merge conflict says the files were left as they were', async () => {
    setup({ polls: [makeGitOperation({ kind: 'pull', state: 'failed', error: { code: 'merge-conflict', message: 'the merge has conflicts in graphs/main.yml', hint: 'Resolve it in a terminal' } })] });
    await pullFlow();
    expect(lastToast()).toMatchObject({
      level: 'error',
      title: 'Pull stopped',
      message: 'the merge has conflicts in graphs/main.yml\nThe merge was undone — your files are as they were.\nResolve it in a terminal',
    });
  });

  it('dirty on disk (files changed outside halugraph) shows the server words', async () => {
    setup({
      pull: async () => {
        throw new ApiRequestError(409, { error: 'the working tree has uncommitted changes', hint: 'commit or discard them first', code: 'dirty' });
      },
    });
    await pullFlow();
    expect(lastToast()).toMatchObject({ level: 'error', message: 'the working tree has uncommitted changes\ncommit or discard them first' });
  });
});
