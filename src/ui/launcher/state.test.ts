import { act, renderHook } from '@testing-library/react';
import { TERMINAL_TOKEN_HEADER, TERMINAL_TOKEN_META } from '../../shared/api';
import type { AgentCli, AgentCliInfo, TerminalInfo } from '../../shared/types';
import { onUiEvent } from '../state/events';
import { useStore } from '../state/store';
import { resetUiForTests, useUi } from '../state/ui';
import { resetWorkbenchForTests, workbench } from '../state/workbench';
import { flushPromises, makeCloudMe, makeHosted, makeProject, makeServerState } from '../test/fixtures';
import { HALUGRAPH_AI_CHOOSE_FIRST, HALUGRAPH_AI_NOT_OFFERED, LAUNCHER_KEY, launchPhase, loadAiChoice, loadChoice, saveAiChoice, saveChoice } from './model';
import { resetCloudMeForTests, useCloudMe } from '../cloud/usage';
import { resetTerminalsForTests, setTerminalDepsForTests, useTerminalUi } from '../terminal/terminals';
import { ApiRequestError } from '../api/client';
import type { AgentLaunchRequest, AgentLaunchResponse } from '../../shared/api';
import {
  AGENTS_FRESH_MS,
  dismissLaunch,
  fetchAgentsAvailable,
  openAgentTerminal,
  quickStartAgent,
  refreshAgents,
  resetLauncherForTests,
  setLauncherFetchForTests,
  startAgent,
  terminalToken,
  useAgentsAvailable,
  useLauncher,
  useLauncherChoice,
} from './state';

const initial = useStore.getState();
const cli = (id: AgentCli, patch: Partial<AgentCliInfo> = {}): AgentCliInfo => ({ id, found: true, version: '1.0.0', ...patch });
const term = (id: string, patch: Partial<TerminalInfo> = {}): TerminalInfo => ({
  id,
  title: id,
  kind: 'agent',
  agent: 'claude',
  shell: 'default',
  cols: 80,
  rows: 24,
  running: true,
  createdAt: '2026-09-30T12:00:00.000Z',
  ...patch,
});
const ok = (body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } }));

function withTerminals(patch: Parameters<typeof makeServerState>[0] = {}) {
  useStore.setState({ server: makeServerState({ project: makeProject({ root: '/home/ada/synth', terminal: { available: true } }), ...patch }) });
}

/** The terminal feature's launch request (`POST /api/agents/launch`), faked: resolves the next terminal or fails. */
function fakeLaunch(answer: (req: AgentLaunchRequest) => Promise<AgentLaunchResponse> = (req) => Promise.resolve({ terminal: term('t-new', { agent: req.agent }) })) {
  const launchAgent = vi.fn(answer);
  setTerminalDepsForTests({ api: { launchAgent, createTerminal: vi.fn(), deleteTerminal: vi.fn() } });
  return launchAgent;
}

beforeEach(() => {
  resetTerminalsForTests();
  fakeLaunch();
  resetUiForTests();
  resetWorkbenchForTests();
  resetLauncherForTests();
  localStorage.clear();
  useStore.setState(initial, true);
  withTerminals();
  document.head.querySelector(`meta[name="${TERMINAL_TOKEN_META}"]`)?.remove();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  setLauncherFetchForTests(null);
  resetTerminalsForTests();
});

describe('fetchAgentsAvailable', () => {
  it('GETs /api/agents/available with the terminal token from the page', async () => {
    const meta = document.createElement('meta');
    meta.name = TERMINAL_TOKEN_META;
    meta.content = 's3cr3t';
    document.head.append(meta);
    const f = vi.fn((_url: string, _init?: RequestInit) => ok({ agents: [cli('claude')] }));
    expect(terminalToken()).toBe('s3cr3t');
    await expect(fetchAgentsAvailable(f)).resolves.toEqual([cli('claude')]);
    expect(f.mock.calls[0][0]).toBe('/api/agents/available');
    expect((f.mock.calls[0][1]?.headers as Record<string, string>)[TERMINAL_TOKEN_HEADER]).toBe('s3cr3t');
  });
  it('refresh: asks the server to look again (?refresh=1 bypasses its ~10 s cache), still with the token', async () => {
    const meta = document.createElement('meta');
    meta.name = TERMINAL_TOKEN_META;
    meta.content = 'tok';
    document.head.append(meta);
    const f = vi.fn((_url: string, _init?: RequestInit) => ok({ agents: [cli('codex')] }));
    await expect(fetchAgentsAvailable(f, { refresh: true })).resolves.toEqual([cli('codex')]);
    expect(f.mock.calls[0][0]).toBe('/api/agents/available?refresh=1');
    expect((f.mock.calls[0][1]?.headers as Record<string, string>)[TERMINAL_TOKEN_HEADER]).toBe('tok');
  });
  it('without a token meta: no token header', async () => {
    const f = vi.fn((_url: string, _init?: RequestInit) => ok({ agents: [] }));
    expect(terminalToken()).toBeNull();
    await fetchAgentsAvailable(f);
    expect(f.mock.calls[0][1]?.headers as Record<string, string>).not.toHaveProperty(TERMINAL_TOKEN_HEADER);
  });
  it('an HTTP error throws the server error and hint', async () => {
    const f = () => Promise.resolve(new Response(JSON.stringify({ error: 'terminals are off', hint: 'restart without --no-terminal' }), { status: 503 }));
    await expect(fetchAgentsAvailable(f)).rejects.toThrow('terminals are off — restart without --no-terminal');
  });
  it('an HTTP error without a JSON body says the status', async () => {
    await expect(fetchAgentsAvailable(() => Promise.resolve(new Response('nope', { status: 500, statusText: 'Internal' })))).rejects.toThrow('HTTP 500');
  });
  it('a malformed body throws', async () => {
    await expect(fetchAgentsAvailable(() => ok({ nope: 1 }))).rejects.toThrow(/malformed/);
  });
});

describe('refreshAgents', () => {
  it('loads into the store and marks the time', async () => {
    setLauncherFetchForTests(() => ok({ agents: [cli('claude'), cli('codex', { found: false })] }));
    const p = refreshAgents();
    expect(useLauncher.getState().loading).toBe(true);
    await p;
    const s = useLauncher.getState();
    expect(s.loading).toBe(false);
    expect(s.agents?.map((a) => a.id)).toEqual(['claude', 'codex']);
    expect(s.error).toBeNull();
    expect(s.fetchedAt).not.toBeNull();
  });
  it('(OpenCode) keeps the three CLIs in launcher order', async () => {
    setLauncherFetchForTests(() => ok({ agents: [cli('opencode', { firstPrompt: false }), cli('codex'), cli('claude')] }));
    await refreshAgents();
    expect(useLauncher.getState().agents?.map((a) => a.id)).toEqual(['claude', 'codex', 'opencode']);
    expect(useLauncher.getState().agents?.[2].firstPrompt).toBe(false);
  });
  it('concurrent refreshes share one request', async () => {
    const f = vi.fn(() => ok({ agents: [] }));
    setLauncherFetchForTests(f);
    await Promise.all([refreshAgents(), refreshAgents(), refreshAgents({ force: true })]);
    expect(f).toHaveBeenCalledTimes(1);
  });
  it('a fresh result is reused; force or age refetch', async () => {
    const t0 = 1_000_000;
    const now = vi.spyOn(Date, 'now').mockReturnValue(t0);
    const f = vi.fn(() => ok({ agents: [] }));
    setLauncherFetchForTests(f);
    await refreshAgents();
    await refreshAgents();
    expect(f).toHaveBeenCalledTimes(1);
    await refreshAgents({ force: true });
    expect(f).toHaveBeenCalledTimes(2);
    now.mockReturnValue(t0 + AGENTS_FRESH_MS + 1);
    await refreshAgents();
    expect(f).toHaveBeenCalledTimes(3);
  });
  it('"Check again" (force) bypasses the server cache too; the automatic checks use it', async () => {
    const urls: string[] = [];
    setLauncherFetchForTests((url) => {
      urls.push(url);
      return ok({ agents: [] });
    });
    await refreshAgents();
    await refreshAgents({ force: true });
    expect(urls).toEqual(['/api/agents/available', '/api/agents/available?refresh=1']);
  });
  it('an error keeps the last good list and reports the message', async () => {
    setLauncherFetchForTests(() => ok({ agents: [cli('claude')] }));
    await refreshAgents();
    setLauncherFetchForTests(() => Promise.reject(new TypeError('Failed to fetch')));
    await refreshAgents({ force: true });
    const s = useLauncher.getState();
    expect(s.agents).toEqual([cli('claude')]);
    expect(s.error).toMatch(/Failed to fetch/);
    expect(s.loading).toBe(false);
  });
  it('never fetches when terminals are unavailable (the route would answer 503)', async () => {
    useStore.setState({ server: makeServerState({ project: makeProject({ terminal: { available: false, reason: 'off' } }) }) });
    const f = vi.fn(() => ok({ agents: [] }));
    setLauncherFetchForTests(f);
    await refreshAgents({ force: true });
    expect(f).not.toHaveBeenCalled();
  });
  it('a check that never answers times out instead of spinning forever', async () => {
    vi.useFakeTimers();
    setLauncherFetchForTests((_u, init) => new Promise((_r, reject) => init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))));
    const p = refreshAgents();
    await vi.advanceTimersByTimeAsync(20_000);
    await p;
    expect(useLauncher.getState().loading).toBe(false);
    expect(useLauncher.getState().error).toBe('Checking for the agents took too long.');
  });
});

describe('useAgentsAvailable', () => {
  it('checks on mount when enabled, not when disabled', async () => {
    const f = vi.fn(() => ok({ agents: [cli('codex')] }));
    setLauncherFetchForTests(f);
    renderHook(() => useAgentsAvailable(false));
    await act(flushPromises);
    expect(f).not.toHaveBeenCalled();
    const { result } = renderHook(() => useAgentsAvailable(true));
    await act(flushPromises);
    expect(f).toHaveBeenCalledTimes(1);
    expect(result.current.agents).toEqual([cli('codex')]);
  });
  it('checks again when the window gets the focus back and the result is stale (the user installed it meanwhile)', async () => {
    const t0 = 5_000_000;
    const now = vi.spyOn(Date, 'now').mockReturnValue(t0);
    const f = vi.fn(() => ok({ agents: [] }));
    setLauncherFetchForTests(f);
    renderHook(() => useAgentsAvailable(true));
    await act(flushPromises);
    act(() => void window.dispatchEvent(new Event('focus')));
    await act(flushPromises);
    expect(f).toHaveBeenCalledTimes(1);
    now.mockReturnValue(t0 + AGENTS_FRESH_MS + 1);
    act(() => void window.dispatchEvent(new Event('focus')));
    await act(flushPromises);
    expect(f).toHaveBeenCalledTimes(2);
  });
});

describe('useLauncherChoice', () => {
  it('reads the remembered choice of this project and remembers a new pick', () => {
    saveChoice('/home/ada/synth', 'codex');
    const { result } = renderHook(() => useLauncherChoice());
    expect(result.current.remembered).toBe('codex');
    act(() => result.current.setChoice('manual'));
    expect(result.current.remembered).toBe('manual');
    expect(loadChoice('/home/ada/synth')).toBe('manual');
  });
  it('one pick shows in every placement (shared)', () => {
    const a = renderHook(() => useLauncherChoice());
    const b = renderHook(() => useLauncherChoice());
    act(() => a.result.current.setChoice('codex'));
    expect(b.result.current.remembered).toBe('codex');
  });
  it('another project has its own choice', () => {
    saveChoice('/home/ada/synth', 'codex');
    const { result, rerender } = renderHook(() => useLauncherChoice());
    act(() => withTerminals({ project: makeProject({ root: '/home/ada/other', terminal: { available: true } }) }));
    rerender();
    expect(result.current.remembered).toBeNull();
  });
  it('choice falls back to the automatic one', async () => {
    setLauncherFetchForTests(() => ok({ agents: [cli('claude', { found: false }), cli('codex')] }));
    await refreshAgents();
    const { result } = renderHook(() => useLauncherChoice());
    expect(result.current.choice).toBe('codex');
  });
  it('terminals unavailable → manual, even when a CLI was remembered', () => {
    saveChoice('/tmp/my project', 'codex');
    useStore.setState({ server: makeServerState({ project: makeProject({ terminal: { available: false, reason: 'off' } }) }) });
    const { result } = renderHook(() => useLauncherChoice());
    expect(result.current.choice).toBe('manual');
  });
});

describe('startAgent', () => {
  it('asks the terminal feature for a terminal running the agent, remembers the choice and tracks the launch', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(42_000);
    withTerminals({ terminals: [term('t1', { kind: 'shell', agent: undefined })] });
    const launch = fakeLaunch();
    const done = startAgent('codex');
    expect(launch).toHaveBeenCalledWith(expect.objectContaining({ agent: 'codex' }));
    expect(loadChoice('/home/ada/synth')).toBe('codex');
    expect(useLauncher.getState().pending).toEqual({ agent: 'codex', startedAt: 42_000, knownIds: ['t1'], wasConnected: false });
    await done;
    // the explicit result: the session the server created for THIS launch
    expect(useLauncher.getState().pending).toEqual({ agent: 'codex', startedAt: 42_000, knownIds: ['t1'], wasConnected: false, terminalId: 't-new', requestEndedAt: 42_000 });
  });
  it('follows its own terminal, not another agent terminal that appeared meanwhile (another browser tab)', async () => {
    fakeLaunch(() => Promise.resolve({ terminal: term('t-mine') }));
    await startAgent('claude');
    act(() => withTerminals({ terminals: [term('t-mine'), term('t-other')] }));
    const { pending } = useLauncher.getState();
    const phase = launchPhase(pending, useStore.getState().server?.terminals, useStore.getState().server?.agent, Date.now());
    expect(phase.phase === 'starting' && phase.terminal.id).toBe('t-mine');
  });
  it('(OpenCode) a launch without the first prompt (no model set up) is recorded, so the progress says what to type', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(50_000);
    setLauncherFetchForTests(() => ok({ agents: [cli('claude'), cli('opencode', { firstPrompt: false })] }));
    await refreshAgents();
    fakeLaunch((req) => Promise.resolve({ terminal: term('t-new', { agent: req.agent }), firstPrompt: false as const }));
    await startAgent('opencode');
    expect(useLauncher.getState().pending).toMatchObject({ agent: 'opencode', firstPrompt: false, terminalId: 't-new' });
  });
  it('(OpenCode) with a model set up, nothing is recorded (the launch line has the prompt)', async () => {
    setLauncherFetchForTests(() => ok({ agents: [cli('opencode')] }));
    await refreshAgents();
    await startAgent('opencode');
    expect(useLauncher.getState().pending).not.toHaveProperty('firstPrompt');
  });
  it('(OpenCode) a model set up just before Start (the server checks again at launch): the re-check after the launch drops the "type the prompt"', async () => {
    let model = false;
    const urls: string[] = [];
    setLauncherFetchForTests((url) => {
      urls.push(url);
      return ok({ agents: [cli('opencode', model ? {} : { firstPrompt: false })] });
    });
    await refreshAgents();
    fakeLaunch((req) => {
      model = true; // e.g. `opencode auth login` finished a moment ago: the server passed --prompt
      return Promise.resolve({ terminal: term('t-new', { agent: req.agent }) });
    });
    await startAgent('opencode');
    await vi.waitFor(() => expect(useLauncher.getState().pending).not.toHaveProperty('firstPrompt'));
    expect(urls).toEqual(['/api/agents/available', '/api/agents/available?refresh=1']);
    expect(useLauncher.getState().pending).toMatchObject({ agent: 'opencode', terminalId: 't-new' });
  });
  it('(OpenCode) a model removed just before Start: the launch answer says the line had no first prompt — the progress says what to type at once', async () => {
    setLauncherFetchForTests(() => ok({ agents: [cli('opencode')] })); // the last check still saw a model
    await refreshAgents();
    fakeLaunch((req) => Promise.resolve({ terminal: term('t-new', { agent: req.agent }), firstPrompt: false as const }));
    await startAgent('opencode');
    expect(useLauncher.getState().pending).toMatchObject({ agent: 'opencode', firstPrompt: false, terminalId: 't-new' });
  });
  it('(OpenCode) a model set up just before Start: the launch answer (no `firstPrompt`) drops the "type the prompt" at once', async () => {
    setLauncherFetchForTests(() => ok({ agents: [cli('opencode', { firstPrompt: false })] }));
    await refreshAgents();
    fakeLaunch((req) => Promise.resolve({ terminal: term('t-new', { agent: req.agent }) }));
    await startAgent('opencode');
    expect(useLauncher.getState().pending).toMatchObject({ agent: 'opencode', terminalId: 't-new' });
    expect(useLauncher.getState().pending).not.toHaveProperty('firstPrompt');
  });
  it('(OpenCode) still no model after the launch: the "type the prompt" stays (a later check never takes it away)', async () => {
    setLauncherFetchForTests(() => ok({ agents: [cli('opencode', { firstPrompt: false })] }));
    await refreshAgents();
    fakeLaunch((req) => Promise.resolve({ terminal: term('t-new', { agent: req.agent }), firstPrompt: false as const }));
    await startAgent('opencode');
    await vi.waitFor(() => expect(useLauncher.getState().loading).toBe(false));
    expect(useLauncher.getState().pending?.firstPrompt).toBe(false);
    // later the artist sets a model up in OpenCode (/connect): the next check finds it, but they still have to type the prompt
    setLauncherFetchForTests(() => ok({ agents: [cli('opencode')] }));
    await refreshAgents({ force: true });
    expect(useLauncher.getState().pending?.firstPrompt).toBe(false);
  });
  it('records that an agent was already connected', () => {
    withTerminals({ agent: { connected: true, waiting: true, name: 'claude' } });
    void startAgent('claude');
    expect(useLauncher.getState().pending?.wasConnected).toBe(true);
  });
  it('(M7) refuses once the cloud session ended (nothing requested); the session dialog says why', async () => {
    const session = await import('../cloud/session');
    try {
      session.reportSessionEnd('signed-out');
      session.setSessionDialogHidden(true);
      const launch = fakeLaunch();
      const fetch = vi.fn(() => ok({ agents: [cli('claude'), cli('codex')] }));
      setLauncherFetchForTests(fetch);
      await startAgent('claude');
      await expect(quickStartAgent({ explain: true })).resolves.toBe('panel');
      expect(launch).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
      expect(useLauncher.getState().pending).toBeNull();
      expect(session.useCloudSession.getState().dialogHidden).toBe(false);
      expect(useUi.getState().toasts).toEqual([]); // no "how to start it" note on top of the session dialog
    } finally {
      session.resetCloudSessionForTests();
    }
  });

  it('refuses while terminals are unavailable (nothing requested)', async () => {
    useStore.setState({ server: makeServerState({ project: makeProject({ terminal: { available: false } }) }) });
    const launch = fakeLaunch();
    await startAgent('claude');
    expect(launch).not.toHaveBeenCalled();
    expect(useLauncher.getState().pending).toBeNull();
  });
  it('a refused launch fails at once (the reason is reported) and re-checks the CLIs without the server cache', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(7000);
    fakeLaunch(() => Promise.reject(new ApiRequestError(409, { error: 'Claude Code (`claude`) was not found on the PATH of the halugraph server', hint: 'Install it' })));
    const urls: string[] = [];
    setLauncherFetchForTests((url) => {
      urls.push(url);
      return ok({ agents: [cli('claude', { found: false })] });
    });
    await startAgent('claude');
    await vi.waitFor(() => expect(useLauncher.getState().loading).toBe(false));
    const { pending } = useLauncher.getState();
    expect(pending).toMatchObject({ failure: 'error', requestEndedAt: 7000 });
    expect(launchPhase(pending, [], null, 7000).phase).toBe('failed');
    expect(urls).toEqual(['/api/agents/available?refresh=1']);
    expect(useLauncher.getState().agents?.[0].found).toBe(false);
    expect(useUi.getState().notifications.at(-1)?.message).toMatch(/not found on the PATH/);
  });
  it('another terminal still opening: fails at once as "busy" (the terminal feature ignores the request silently)', async () => {
    const launch = fakeLaunch();
    useTerminalUi.setState({ creating: true });
    await startAgent('claude');
    expect(launch).not.toHaveBeenCalled();
    expect(useLauncher.getState().pending?.failure).toBe('busy');
  });
  it('an answer that arrives after Hide (or a newer launch) is ignored', async () => {
    let answer!: (v: { terminal: TerminalInfo }) => void;
    fakeLaunch(() => new Promise((r) => (answer = r)));
    const done = startAgent('claude');
    dismissLaunch();
    answer({ terminal: term('late') });
    await done;
    expect(useLauncher.getState().pending).toBeNull();
  });
  it('dismissLaunch forgets the launch', () => {
    void startAgent('claude');
    dismissLaunch();
    expect(useLauncher.getState().pending).toBeNull();
  });
  it('the launch is forgotten a moment after the agent said hello', async () => {
    vi.useFakeTimers();
    await startAgent('claude');
    act(() => withTerminals({ agent: { connected: true, waiting: true }, terminals: [term('t-new')] }));
    expect(useLauncher.getState().pending).not.toBeNull();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(useLauncher.getState().pending).toBeNull();
  });
});

describe('openAgentTerminal', () => {
  it('shows the terminal tab by id', () => {
    const h = vi.fn();
    const off = onUiEvent('openTerminal', h);
    openAgentTerminal('t7');
    off();
    expect(h).toHaveBeenCalledWith({ id: 't7' });
  });
});

describe('quickStartAgent (status bar, tutorial "Do it for me")', () => {
  it('starts the remembered agent when it is ready', async () => {
    saveChoice('/home/ada/synth', 'codex');
    setLauncherFetchForTests(() => ok({ agents: [cli('claude'), cli('codex')] }));
    const launch = fakeLaunch();
    await expect(quickStartAgent()).resolves.toBe('started');
    expect(launch).toHaveBeenCalledWith(expect.objectContaining({ agent: 'codex' }));
  });
  it('(OpenCode) starts OpenCode when it is the only one ready', async () => {
    setLauncherFetchForTests(() => ok({ agents: [cli('claude', { found: false }), cli('codex', { found: false }), cli('opencode', { firstPrompt: false })] }));
    const launch = fakeLaunch();
    await expect(quickStartAgent()).resolves.toBe('started');
    expect(launch).toHaveBeenCalledWith(expect.objectContaining({ agent: 'opencode' }));
  });
  it('(OpenCode) a remembered OpenCode on an older server (not in its list) starts the first ready one instead', async () => {
    saveChoice('/home/ada/synth', 'opencode');
    setLauncherFetchForTests(() => ok({ agents: [cli('claude', { found: false }), cli('codex')] }));
    const launch = fakeLaunch();
    await expect(quickStartAgent()).resolves.toBe('started');
    expect(launch).toHaveBeenCalledWith(expect.objectContaining({ agent: 'codex' }));
  });
  it('starts the first ready agent when nothing is remembered', async () => {
    setLauncherFetchForTests(() => ok({ agents: [cli('claude', { found: false }), cli('codex')] }));
    const launch = fakeLaunch();
    await expect(quickStartAgent()).resolves.toBe('started');
    expect(launch).toHaveBeenCalledWith(expect.objectContaining({ agent: 'codex' }));
  });
  it.each([
    ['the remembered choice is Manual', 'manual' as const, [cli('claude')]],
    ['the remembered CLI is missing', 'claude' as const, [cli('claude', { found: false }), cli('codex')]],
    ['the remembered CLI is outdated', 'codex' as const, [cli('codex', { outdated: true })]],
    ['(OpenCode) the remembered OpenCode is outdated', 'opencode' as const, [cli('claude'), cli('opencode', { outdated: true, version: '0.0.55' })]],
  ])('shows the Agent panel instead when %s', async (_why, remembered, agents) => {
    saveChoice('/home/ada/synth', remembered);
    setLauncherFetchForTests(() => ok({ agents }));
    const show = vi.spyOn(workbench, 'showPanel');
    const launch = fakeLaunch();
    await expect(quickStartAgent()).resolves.toBe('panel');
    expect(launch).not.toHaveBeenCalled();
    expect(show).toHaveBeenCalledWith('agent');
  });
  it('shows the Agent panel when the check fails', async () => {
    setLauncherFetchForTests(() => Promise.reject(new Error('down')));
    const show = vi.spyOn(workbench, 'showPanel');
    await expect(quickStartAgent()).resolves.toBe('panel');
    expect(show).toHaveBeenCalledWith('agent');
  });
  it('shows the Agent panel (manual instructions) when terminals are unavailable', async () => {
    useStore.setState({ server: makeServerState({ project: makeProject({ terminal: { available: false } }) }) });
    const show = vi.spyOn(workbench, 'showPanel');
    await expect(quickStartAgent()).resolves.toBe('panel');
    expect(show).toHaveBeenCalledWith('agent');
  });
  it('an agent already connected: just shows it', async () => {
    withTerminals({ agent: { connected: true, waiting: true } });
    const f = vi.fn(() => ok({ agents: [cli('claude')] }));
    setLauncherFetchForTests(f);
    const show = vi.spyOn(workbench, 'showPanel');
    await expect(quickStartAgent()).resolves.toBe('connected');
    expect(show).toHaveBeenCalledWith('agent');
  });
  it('the agent already running in a terminal tab (e.g. after a reload, still at its trust question): shows that tab', async () => {
    setLauncherFetchForTests(() => ok({ agents: [cli('claude')] }));
    withTerminals({ terminals: [term('t8')] });
    const launch = fakeLaunch();
    const h = vi.fn();
    const off = onUiEvent('openTerminal', h);
    await expect(quickStartAgent()).resolves.toBe('pending');
    off();
    expect(launch).not.toHaveBeenCalled();
    expect(h).toHaveBeenCalledWith({ id: 't8' });
  });
  it('a launch already running: shows its terminal instead of starting a second one', async () => {
    setLauncherFetchForTests(() => ok({ agents: [cli('claude')] }));
    fakeLaunch(() => Promise.resolve({ terminal: term('t5') }));
    await startAgent('claude');
    act(() => withTerminals({ terminals: [term('t5')] }));
    const h = vi.fn();
    const off = onUiEvent('openTerminal', h);
    await expect(quickStartAgent()).resolves.toBe('pending');
    off();
    expect(h).toHaveBeenCalledWith({ id: 't5' });
  });
});

it('storage key is namespaced and versioned', () => {
  expect(LAUNCHER_KEY).toBe('halugraph.launcher.v1');
  expect(useUi.getState()).toBeDefined();
});

// *(M7, zip; spec §11.6 Imported agent files)*
describe('imported agent files (hosted servers)', () => {
  const FILES = { changed: ['.claude/settings.json'], count: 1, source: 'upload' };

  it('a check keeps the answer’s agentFiles (shape-checked); a failed check keeps the last good one; a later answer without it clears it', async () => {
    const answers = [ok({ agents: [cli('claude')], agentFiles: FILES }), Promise.resolve(new Response('x', { status: 500 })), ok({ agents: [cli('claude')] }), ok({ agents: [cli('claude')], agentFiles: { changed: 'x' } })];
    setLauncherFetchForTests(() => answers.shift()!);
    await refreshAgents({ force: true });
    expect(useLauncher.getState().agentFiles).toEqual(FILES);
    await refreshAgents({ force: true });
    expect(useLauncher.getState().error).not.toBeNull();
    expect(useLauncher.getState().agentFiles).toEqual(FILES);
    await refreshAgents({ force: true });
    expect(useLauncher.getState().agentFiles).toBeNull();
    await refreshAgents({ force: true });
    expect(useLauncher.getState().agentFiles).toBeNull();
  });

  it('dismissAgentFiles posts {} with the terminal token, clears the note and checks again with ?refresh=1', async () => {
    const meta = document.createElement('meta');
    meta.setAttribute('name', TERMINAL_TOKEN_META);
    meta.setAttribute('content', 'tok-1');
    document.head.appendChild(meta);
    const seen: { url: string; method: string; token: string | null; body: unknown }[] = [];
    setLauncherFetchForTests(async (url, init) => {
      seen.push({ url, method: init?.method ?? 'GET', token: new Headers(init?.headers).get(TERMINAL_TOKEN_HEADER), body: init?.body });
      return url.includes('/dismiss') ? ok({ ok: true }) : ok({ agents: [cli('claude')] });
    });
    useLauncher.setState({ agentFiles: { changed: ['x'], count: 1 } });
    const { dismissAgentFiles } = await import('./state');
    await dismissAgentFiles();
    expect(seen[0]).toMatchObject({ url: '/api/agents/agent-files/dismiss', method: 'POST', token: 'tok-1', body: '{}' });
    expect(seen[1].url).toBe('/api/agents/available?refresh=1');
    expect(useLauncher.getState()).toMatchObject({ agentFiles: null, dismissing: false });
    meta.remove();
  });

  it('dismissAgentFiles does nothing after the cloud session ended', async () => {
    const session = await import('../cloud/session');
    const f = vi.fn(() => ok({ ok: true }));
    setLauncherFetchForTests(f);
    useLauncher.setState({ agentFiles: { changed: ['x'], count: 1 } });
    session.reportSessionEnd('signed-out');
    try {
      const { dismissAgentFiles } = await import('./state');
      await dismissAgentFiles();
      expect(f).not.toHaveBeenCalled();
      expect(useLauncher.getState().agentFiles).not.toBeNull();
    } finally {
      session.resetCloudSessionForTests();
    }
  });
});

// ---------------------------------------------------------------------------
// *(halugraph AI, spec §13.17 The launcher)*
// ---------------------------------------------------------------------------

describe('(halugraph AI) starting OpenCode with halugraph AI, and the one-click starts', () => {
  const ROOT = '/home/ada/synth';
  const AI_INFO = { model: 'gemini-3.8-flash', usedMicroUsd: 0, budgetMicroUsd: 5_000_000, resetsAt: '2026-10-12T00:00:00.000Z' };
  const CAPABLE = [cli('claude'), cli('codex'), cli('opencode', { firstPrompt: false, halugraphAi: { model: 'gemini-3.8-flash' } })];

  /** A hosted page (the project says so) with `me.ai` from the gateway, and the server's list. */
  async function hostedWith(o: { agents?: AgentCliInfo[]; ai?: Partial<typeof AI_INFO> & { problem?: { code: 'budget-user' | 'budget-total' | 'off'; text: string } } | null } = {}) {
    useStore.setState({ server: makeServerState({ project: makeProject({ root: ROOT, terminal: { available: true }, hosted: makeHosted() }) }) });
    useCloudMe.setState({ me: makeCloudMe(o.ai === null ? {} : { ai: { ...AI_INFO, ...o.ai } }) });
    setLauncherFetchForTests(() => ok({ agents: o.agents ?? CAPABLE }));
    await refreshAgents({ force: true });
  }
  afterEach(() => resetCloudMeForTests());

  it("startAgent('opencode', 'halugraph'): the launch carries ai, the pending launch too (never firstPrompt false), and the sub-choice is remembered", async () => {
    await hostedWith();
    const launch = fakeLaunch((req) => Promise.resolve({ terminal: term('t-new', { agent: req.agent, ai: 'halugraph' }), ai: 'halugraph' as const }));
    const done = startAgent('opencode', 'halugraph');
    // before the answer too: OpenCode has no model of its own here, but the launcher brings one
    expect(useLauncher.getState().pending).toMatchObject({ agent: 'opencode', ai: 'halugraph' });
    expect(useLauncher.getState().pending).not.toHaveProperty('firstPrompt');
    await done;
    expect(launch).toHaveBeenCalledWith({ agent: 'opencode', ai: 'halugraph', cols: expect.any(Number), rows: expect.any(Number) });
    expect(useLauncher.getState().pending).toMatchObject({ agent: 'opencode', ai: 'halugraph', terminalId: 't-new' });
    expect(useLauncher.getState().pending).not.toHaveProperty('firstPrompt');
    expect(loadAiChoice(ROOT)).toBe('halugraph');
    expect(loadChoice(ROOT)).toBe('opencode');
  });

  it("startAgent('opencode') (own AI) while halugraph AI is offered remembers 'own'; without the offer nothing is remembered for it", async () => {
    await hostedWith();
    const launch = fakeLaunch();
    await startAgent('opencode');
    expect(launch).toHaveBeenCalledWith({ agent: 'opencode', cols: expect.any(Number), rows: expect.any(Number) });
    expect(loadAiChoice(ROOT)).toBe('own');
    // local mode: never a halugraph AI key in storage
    localStorage.clear();
    resetCloudMeForTests();
    withTerminals();
    setLauncherFetchForTests(() => ok({ agents: [cli('opencode')] }));
    await refreshAgents({ force: true });
    await startAgent('opencode');
    expect(Object.keys(localStorage).some((k) => k.includes('launcher.ai'))).toBe(false);
  });

  it('useLauncherChoice: hosted, halugraph AI offered and nothing remembered → OpenCode; a remembered agent stays', async () => {
    await hostedWith();
    const { result, rerender } = renderHook(() => useLauncherChoice());
    expect(result.current.choice).toBe('opencode');
    act(() => result.current.setChoice('claude'));
    rerender();
    expect(result.current.choice).toBe('claude');
  });

  it('quickStartAgent: nothing remembered → blocked: the Agent panel, OpenCode chosen in it, the "choose first" toast; nothing launched', async () => {
    await hostedWith();
    const launch = fakeLaunch();
    const show = vi.spyOn(workbench, 'showPanel');
    await expect(quickStartAgent({ explain: true })).resolves.toBe('panel');
    expect(launch).not.toHaveBeenCalled();
    expect(show).toHaveBeenCalledWith('agent');
    expect(loadChoice(ROOT)).toBe('opencode');
    expect(useUi.getState().toasts.map((t) => t.message)).toContain(HALUGRAPH_AI_CHOOSE_FIRST);
  });

  it('quickStartAgent: remembered halugraph AI and offered → starts it; remembered own → own AI', async () => {
    await hostedWith();
    saveChoice(ROOT, 'opencode');
    saveAiChoice(ROOT, 'halugraph');
    let launch = fakeLaunch();
    await expect(quickStartAgent()).resolves.toBe('started');
    expect(launch).toHaveBeenCalledWith(expect.objectContaining({ agent: 'opencode', ai: 'halugraph' }));
    dismissLaunch();
    saveAiChoice(ROOT, 'own');
    launch = fakeLaunch();
    await expect(quickStartAgent()).resolves.toBe('started');
    expect(launch.mock.calls[0][0]).not.toHaveProperty('ai');
  });

  it('quickStartAgent: remembered halugraph AI with a problem → blocked with its text; not offered now → "not available right now"', async () => {
    const used = 'Your halugraph AI budget for today is used up; it resets at 00:00 UTC. You can still use your own AI.';
    await hostedWith({ ai: { problem: { code: 'budget-user', text: used } } });
    saveChoice(ROOT, 'opencode');
    saveAiChoice(ROOT, 'halugraph');
    const launch = fakeLaunch();
    await expect(quickStartAgent({ explain: true })).resolves.toBe('panel');
    expect(useUi.getState().toasts.map((t) => t.message)).toContain(used);
    // the capability is gone (a project started before ai:) → not offered
    await hostedWith({ agents: [cli('claude'), cli('opencode')] });
    await expect(quickStartAgent({ explain: true })).resolves.toBe('panel');
    expect(useUi.getState().toasts.map((t) => t.message)).toContain(HALUGRAPH_AI_NOT_OFFERED);
    expect(launch).not.toHaveBeenCalled();
  });

  it('quickStartAgent: a remembered Claude Code is not affected; locally OpenCode starts with its own AI as before', async () => {
    await hostedWith();
    saveChoice(ROOT, 'claude');
    let launch = fakeLaunch();
    await expect(quickStartAgent()).resolves.toBe('started');
    expect(launch).toHaveBeenCalledWith(expect.objectContaining({ agent: 'claude' }));
    resetLauncherForTests();
    localStorage.clear();
    resetCloudMeForTests();
    withTerminals();
    setLauncherFetchForTests(() => ok({ agents: [cli('claude', { found: false }), cli('codex', { found: false }), cli('opencode', { firstPrompt: false })] }));
    await refreshAgents({ force: true });
    launch = fakeLaunch();
    await expect(quickStartAgent()).resolves.toBe('started');
    expect(launch.mock.calls[0][0]).toEqual({ agent: 'opencode', cols: expect.any(Number), rows: expect.any(Number) });
  });
});
