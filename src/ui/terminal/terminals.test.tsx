import { act, render, screen, waitFor } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import type { DockviewApi } from 'dockview-react';
import type { AgentCli, ServerState, TerminalInfo } from '../../shared/types';
import { ApiRequestError } from '../api/client';
import { Workbench } from '../layout/Workbench';
import { terminalPanelOptions, terminalPosition } from '../layout/placement';
import { emitUiEvent } from '../state/events';
import { useStore } from '../state/store';
import { resetViewForTests, useView } from '../state/view';
import { resetUiForTests, useUi } from '../state/ui';
import { getDockApi, resetWorkbenchForTests, workbench } from '../state/workbench';
import { makeProject, makeServerState } from '../test/fixtures';
import { createAppTheme } from '../theme';
import { FakeFitAddon, FakeTerminal, resetFakeXterm } from './fakeXterm';
import { sessionLabel } from './TerminalView';
import { reportSessionEnd, resetCloudSessionForTests, setSessionDialogHidden, useCloudSession } from '../cloud/session';
import {
  closeTerminal,
  displayTitle,
  launchAgentTerminal,
  launchQuietly,
  newSessionSize,
  newTerminal,
  noteTerminalSize,
  NO_TOKEN_HINT,
  resetTerminalsForTests,
  restartTerminal,
  setTerminalDepsForTests,
  showTerminal,
  terminalInfo,
  toggleTerminal,
  useTerminalUi,
  type TerminalDeps,
} from './terminals';

vi.mock('./loadXterm', async () => {
  const m = await import('./fakeXterm');
  return { loadXterm: () => Promise.resolve(m.fakeXtermModule) };
});
vi.mock('./connection', async (importOriginal) => {
  const orig = await importOriginal<typeof import('./connection')>();
  const m = await import('./fakeXterm');
  const fake = m.makeFakeConnect();
  return { ...orig, connectTerminal: fake.connect };
});

const initial = useStore.getState();
let seq = 0;

function info(id: string, patch: Partial<TerminalInfo> = {}): TerminalInfo {
  return { id, title: 'bash', kind: 'shell', shell: 'bash', cols: 80, rows: 24, running: true, createdAt: '2026-09-30T12:00:00Z', ...patch };
}

function state(terminals: TerminalInfo[], patch: { pid?: number; available?: boolean; reason?: string } = {}): ServerState {
  return makeServerState({
    project: makeProject({ pid: patch.pid ?? 100, terminal: { available: patch.available ?? true, ...(patch.reason ? { reason: patch.reason } : {}) } }),
    terminals,
  });
}

function setState(terminals: TerminalInfo[], patch: { pid?: number; available?: boolean; reason?: string } = {}) {
  act(() => useStore.setState({ server: state(terminals, patch) }));
}

interface FakeApi {
  createTerminal: ReturnType<typeof vi.fn>;
  deleteTerminal: ReturnType<typeof vi.fn>;
  launchAgent: ReturnType<typeof vi.fn>;
}
let fakeApi: FakeApi;
let confirmAnswer: string;
let confirms: string[];

function dock(): DockviewApi {
  const api = getDockApi();
  if (!api) throw new Error('not ready');
  return api;
}
const tabIds = () =>
  dock()
    .panels.map((p) => p.id)
    .filter((id) => id.startsWith('terminal'));

async function renderWorkbench() {
  render(
    <ThemeProvider theme={createAppTheme('dark')}>
      <Workbench />
    </ThemeProvider>,
  );
  await waitFor(() => expect(getDockApi()).not.toBeNull());
}

beforeEach(() => {
  // jsdom lays nothing out: give terminal hosts a size so their tabs count as visible (focus needs it);
  // the dock itself stays 0×0, so new sessions start at the default size
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) {
    return this.hasAttribute('data-terminal-id') ? 800 : 0;
  });
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.hasAttribute('data-terminal-id') ? 300 : 0;
  });
  localStorage.clear();
  resetWorkbenchForTests();
  resetTerminalsForTests();
  resetUiForTests();
  resetFakeXterm();
  FakeFitAddon.dims = undefined; // mounted views report no size: new sessions start at the default size
  useStore.setState(initial, true);
  seq = 0;
  confirmAnswer = 'Close terminal';
  confirms = [];
  fakeApi = {
    createTerminal: vi.fn(async (body: { cols: number; rows: number; shell?: string }) => ({ terminal: info(`n${++seq}`, { cols: body.cols, rows: body.rows, shell: (body.shell as TerminalInfo['shell']) ?? 'bash' }) })),
    deleteTerminal: vi.fn(async (id: string) => ({ deleted: id })),
    launchAgent: vi.fn(async (body: { agent: AgentCli; cols: number; rows: number }) => ({ terminal: info(`a${++seq}`, { kind: 'agent', agent: body.agent, title: body.agent }) })),
  };
  const deps: Partial<TerminalDeps> = {
    api: fakeApi as unknown as TerminalDeps['api'],
    confirm: async (o) => {
      confirms.push(o.title);
      return confirmAnswer;
    },
  };
  setTerminalDepsForTests(deps);
});

afterEach(() => vi.restoreAllMocks());

describe('displayTitle', () => {
  const t = (title: string, patch: Partial<TerminalInfo> = {}) => displayTitle({ title, kind: 'shell', ...patch });
  it.each([
    ['MINGW64:/tmp/hlg-e2e-x/e2e project ✨', 'e2e project ✨'],
    ['MINGW64:/c/Users/me/proj', 'proj'],
    ['UCRT64:/c/x/', 'x'],
    ['C:\\Program Files\\Git\\bin\\bash.exe', 'bash.exe'],
    ['C:\\WINDOWS\\system32\\cmd.exe', 'cmd.exe'],
    ['/usr/bin/zsh', 'zsh'],
    ['skmp@flora: ~/proj', 'skmp@flora: ~/proj'],
    ['vim notes.md', 'vim notes.md'],
    ['Git Bash', 'Git Bash'],
    ['  ', 'Terminal'],
    ['/', '/'],
  ])('%s → %s', (raw, shown) => {
    expect(t(raw)).toBe(shown);
  });

  it('names agents until they set a title of their own', () => {
    expect(t('claude', { kind: 'agent', agent: 'claude' })).toBe('Claude Code');
    expect(t('', { kind: 'agent', agent: 'codex' })).toBe('Codex');
    expect(t('✳ Fixing the synth', { kind: 'agent', agent: 'claude' })).toBe('✳ Fixing the synth');
    expect(t('opencode', { kind: 'agent', agent: 'opencode' })).toBe('OpenCode');
    expect(t('', { kind: 'agent', agent: 'opencode' })).toBe('OpenCode');
    expect(t('OC | Build the synth', { kind: 'agent', agent: 'opencode' })).toBe('OC | Build the synth');
  });

  it('an agent this UI does not know (a newer server): a plain agent terminal with a generic title, never a crash', () => {
    const unknown = (title: string) => displayTitle({ title, kind: 'agent', agent: 'gemini' as AgentCli });
    expect(unknown('')).toBe('Agent');
    expect(unknown('gemini')).toBe('gemini');
    expect(unknown('Working on it')).toBe('Working on it');
    // names of Object.prototype are not agents
    expect(displayTitle({ title: '', kind: 'agent', agent: 'constructor' as AgentCli })).toBe('Agent');
    expect(displayTitle({ title: 'toString', kind: 'agent', agent: 'toString' as AgentCli })).toBe('toString');
    // the view's status strip label too
    expect(sessionLabel(info('t1', { kind: 'agent', agent: 'gemini' as AgentCli, shell: 'bash' }))).toBe('Agent · bash');
    expect(sessionLabel(info('t1', { kind: 'agent', agent: 'opencode', shell: 'bash' }))).toBe('OpenCode · bash');
  });
});

describe('sync with ServerState.terminals', () => {
  it('opens a tab per session next to Problems, without stealing focus, titled from the session', async () => {
    await renderWorkbench();
    setState([info('t1'), info('t2', { kind: 'agent', agent: 'claude', title: 'claude' })]);
    expect(tabIds()).toEqual(['terminal:t1', 'terminal:t2']);
    expect(dock().getPanel('terminal:t1')!.group.id).toBe(dock().getPanel('problems')!.group.id);
    expect(dock().activePanel?.id).toBe('welcome');
    expect(dock().getPanel('terminal:t2')!.title).toBe('Claude Code');
    setState([info('t1', { title: 'vim notes.md' }), info('t2', { kind: 'agent', agent: 'claude', title: 'claude' })]);
    expect(dock().getPanel('terminal:t1')!.title).toBe('vim notes.md');
  });

  it('keeps an exited session tab (Restart lives there)', async () => {
    await renderWorkbench();
    setState([info('t1')]);
    setState([info('t1', { running: false, exitCode: 1 })]);
    expect(tabIds()).toEqual(['terminal:t1']);
  });

  it('closes a tab whose session was closed elsewhere (same server)', async () => {
    await renderWorkbench();
    setState([info('t1'), info('t2')]);
    setState([info('t2')]);
    expect(tabIds()).toEqual(['terminal:t2']);
    expect(confirms).toEqual([]);
    expect(fakeApi.deleteTerminal).not.toHaveBeenCalled();
  });

  it('after a server restart (new pid) the tabs stay, marked ended', async () => {
    await renderWorkbench();
    setState([info('t1')], { pid: 100 });
    setState([], { pid: 200 });
    expect(tabIds()).toEqual(['terminal:t1']);
    expect(useTerminalUi.getState().ended).toEqual({ t1: 'server-restarted' });
    // closing an ended tab asks nothing and sends no DELETE
    await act(async () => void (await closeTerminal('t1')));
    expect(tabIds()).toEqual([]);
    expect(confirms).toEqual([]);
    expect(fakeApi.deleteTerminal).not.toHaveBeenCalled();
    expect(useTerminalUi.getState().ended).toEqual({});
  });

  it('stale tabs of a restored layout close silently on the first state', async () => {
    await renderWorkbench();
    act(() => void dock().addPanel({ ...terminalPanelOptions('old', 'bash'), inactive: true }));
    expect(tabIds()).toEqual(['terminal:old']);
    setState([info('t9')]);
    expect(tabIds()).toEqual(['terminal:t9']);
    expect(confirms).toEqual([]);
  });

  it('no state yet: nothing happens', async () => {
    await renderWorkbench();
    expect(tabIds()).toEqual([]);
  });
});

describe('new / show / toggle', () => {
  it('newTerminal POSTs a size, opens the tab active and closes the placeholder', async () => {
    await renderWorkbench();
    setState([], { available: false, reason: 'turned off with --no-terminal' });
    await act(async () => void (await newTerminal()));
    expect(fakeApi.createTerminal).not.toHaveBeenCalled();
    expect(tabIds()).toEqual(['terminal']);
    expect(screen.getByTestId('terminal-unavailable-reason')).toHaveTextContent('turned off with --no-terminal');
    expect(document.querySelector('[data-tour="terminal"] [data-testid="agent-connect-card"]')).not.toBeNull();
    setState([], { available: true });
    await act(async () => void (await newTerminal()));
    expect(fakeApi.createTerminal).toHaveBeenCalledWith({ cols: 80, rows: 24 });
    expect(tabIds()).toEqual(['terminal:n1']);
    expect(dock().activePanel?.id).toBe('terminal:n1');
  });

  it('a new session takes the size of an open terminal', async () => {
    await renderWorkbench();
    setState([]);
    noteTerminalSize('x', { cols: 132, rows: 41 });
    expect(newSessionSize()).toEqual({ cols: 132, rows: 41 });
    noteTerminalSize('x', null);
    expect(newSessionSize()).toEqual({ cols: 80, rows: 24 });
  });

  it('estimates a new session size from the group the tab opens in (tiny / hidden groups → the default)', () => {
    const fakeDock = (width: number, height: number) =>
      ({ panels: [{ id: 'terminal:t1' }], getPanel: () => ({ group: { api: { width, height } } }) }) as unknown as DockviewApi;
    expect(newSessionSize(fakeDock(800, 300))).toEqual({ cols: 100, rows: 14 });
    expect(newSessionSize(fakeDock(100, 300))).toEqual({ cols: 80, rows: 24 });
    expect(newSessionSize(fakeDock(800, 60))).toEqual({ cols: 80, rows: 24 });
    expect(newSessionSize(fakeDock(0, 0))).toEqual({ cols: 80, rows: 24 });
    expect(newSessionSize(fakeDock(100_000, 100_000))).toEqual({ cols: 500, rows: 200 });
  });

  it('ignores a second create while one runs; reports failures with the hint', async () => {
    await renderWorkbench();
    setState([]);
    let release!: () => void;
    fakeApi.createTerminal.mockImplementationOnce(() => new Promise((r) => (release = () => r({ terminal: info('slow') }))));
    const a = newTerminal();
    const b = newTerminal();
    expect(await b).toBeNull();
    release();
    await act(async () => void (await a));
    expect(fakeApi.createTerminal).toHaveBeenCalledTimes(1);
    fakeApi.createTerminal.mockRejectedValueOnce(new ApiRequestError(503, { error: 'terminals are unavailable', hint: 'no PTY backend' }));
    await act(async () => void (await newTerminal()));
    const toast = useUi.getState().toasts.at(-1)!;
    expect(toast.level).toBe('error');
    expect(toast.message).toContain('no PTY backend');
  });

  it('a 403 on a page without the terminal token explains where to open halugraph', async () => {
    await renderWorkbench();
    setState([]);
    fakeApi.createTerminal.mockRejectedValueOnce(new ApiRequestError(403, { error: 'terminal token missing or wrong' }));
    await act(async () => void (await newTerminal()));
    const toast = useUi.getState().toasts.at(-1)!;
    expect(toast.message).toContain('terminal token missing or wrong');
    expect(toast.message).toContain(NO_TOKEN_HINT);
  });

  it('toggle: opens one when none exists, then focuses the last terminal; from a terminal it goes back', async () => {
    await renderWorkbench();
    setState([]);
    await act(async () => void (await toggleTerminal()));
    expect(tabIds()).toEqual(['terminal:n1']);
    setState([info('n1')]);
    await waitFor(() => expect(FakeTerminal.instances.length).toBe(1));
    const term = FakeTerminal.instances[0];
    await waitFor(() => expect(term.textarea).toHaveFocus()); // a new terminal gets the keyboard
    // back to the editor area
    act(() => void workbench.showPanel('explorer'));
    act(() => void dock().getPanel('welcome')!.api.setActive());
    act(() => term.focus());
    await act(async () => void (await toggleTerminal()));
    expect(dock().activePanel?.id).toBe('welcome');
    expect(term.textarea).not.toHaveFocus();
    // and into the terminal again
    await act(async () => void (await toggleTerminal()));
    expect(dock().activePanel?.id).toBe('terminal:n1');
    expect(term.textarea).toHaveFocus();
    expect(fakeApi.createTerminal).toHaveBeenCalledTimes(1);
  });

  it('toggle with terminals unavailable shows the placeholder', async () => {
    await renderWorkbench();
    setState([], { available: false, reason: 'no PTY backend could be loaded' });
    await act(async () => void (await toggleTerminal()));
    expect(tabIds()).toEqual(['terminal']);
    expect(dock().activePanel?.id).toBe('terminal');
  });

  it('a server without terminal support counts as unavailable', async () => {
    await renderWorkbench();
    act(() => useStore.setState({ server: makeServerState() }));
    await act(async () => void (await newTerminal()));
    expect(screen.getByTestId('terminal-unavailable-reason')).toHaveTextContent('no terminal support');
  });

  it('showTerminal activates an existing tab, adds a missing one, false for unknown ids', async () => {
    await renderWorkbench();
    setState([info('t1')]);
    expect(showTerminal('t1')).toBe(true);
    expect(dock().activePanel?.id).toBe('terminal:t1');
    expect(showTerminal('zz')).toBe(false);
  });
});

describe('(M7) after the cloud session ended', () => {
  afterEach(() => resetCloudSessionForTests());

  it('no terminal or agent is requested (it would fail): the session dialog shows again instead of an error', async () => {
    await renderWorkbench();
    setState([], { available: true });
    reportSessionEnd('signed-out');
    setSessionDialogHidden(true);
    await act(async () => {
      expect(await newTerminal()).toBeNull();
      expect(await launchAgentTerminal('claude')).toBeNull();
      await toggleTerminal();
    });
    expect(fakeApi.createTerminal).not.toHaveBeenCalled();
    expect(fakeApi.launchAgent).not.toHaveBeenCalled();
    expect(useCloudSession.getState().dialogHidden).toBe(false);
    expect(useUi.getState().toasts).toEqual([]);
  });

  it("the placeholder's New terminal button is off", async () => {
    await renderWorkbench();
    setState([], { available: true });
    await act(async () => void (await toggleTerminal()));
    act(() => dock().getPanel('terminal:n1')!.api.close());
    act(() => void dock().addPanel({ id: 'terminal', component: 'terminal', title: 'Terminal' }));
    expect(screen.getByRole('button', { name: 'New terminal' })).toBeEnabled();
    act(() => reportSessionEnd('workspace-stopped'));
    expect(screen.getByRole('button', { name: 'New terminal' })).toBeDisabled();
  });
});

describe('leaving the page', () => {
  it('asks before the page unloads while a terminal has the keyboard (Ctrl+W cannot be captured), not otherwise', async () => {
    await renderWorkbench();
    setState([info('t1')]);
    act(() => void showTerminal('t1'));
    await waitFor(() => expect(FakeTerminal.instances.length).toBe(1));
    const unload = () => {
      const ev = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(ev);
      return ev.defaultPrevented;
    };
    await waitFor(() => expect(FakeTerminal.instances[0].textarea).toHaveFocus());
    expect(unload()).toBe(true);
    act(() => FakeTerminal.instances[0].textarea!.blur());
    expect(unload()).toBe(false);
  });
});

describe('openTerminal event (the launcher)', () => {
  it('{} opens a shell, {agent} launches the agent, {id} shows that session', async () => {
    await renderWorkbench();
    setState([info('t1')]);
    await act(async () => emitUiEvent('openTerminal', {}));
    await waitFor(() => expect(fakeApi.createTerminal).toHaveBeenCalledTimes(1));
    await act(async () => emitUiEvent('openTerminal', { agent: 'codex' }));
    await waitFor(() => expect(fakeApi.launchAgent).toHaveBeenCalledWith({ agent: 'codex', cols: 80, rows: 24 }));
    await waitFor(() => expect(dock().activePanel?.id).toBe('terminal:a2'));
    expect(dock().getPanel('terminal:a2')!.title).toBe('Codex');
    act(() => emitUiEvent('openTerminal', { id: 't1' }));
    expect(dock().activePanel?.id).toBe('terminal:t1');
  });

  it('an unknown id tells the user; a launch failure shows the install hint', async () => {
    await renderWorkbench();
    setState([]);
    act(() => emitUiEvent('openTerminal', { id: 'gone' }));
    expect(useUi.getState().toasts.at(-1)!.message).toBe('That terminal has ended.');
    fakeApi.launchAgent.mockRejectedValueOnce(new ApiRequestError(409, { error: 'codex is outdated', hint: 'npm i -g @openai/codex@latest' }));
    await act(async () => emitUiEvent('openTerminal', { agent: 'codex' }));
    await waitFor(() => expect(useUi.getState().toasts.at(-1)!.title).toBe('Start Codex'));
    expect(useUi.getState().toasts.at(-1)!.message).toContain('npm i -g @openai/codex@latest');
  });

  it('(OpenCode) launches OpenCode: tab "OpenCode", a refusal toasts as "Start OpenCode"', async () => {
    await renderWorkbench();
    setState([]);
    await act(async () => emitUiEvent('openTerminal', { agent: 'opencode' }));
    await waitFor(() => expect(fakeApi.launchAgent).toHaveBeenCalledWith({ agent: 'opencode', cols: 80, rows: 24 }));
    await waitFor(() => expect(dock().getPanel('terminal:a1')?.title).toBe('OpenCode'));
    fakeApi.launchAgent.mockRejectedValueOnce(new ApiRequestError(409, { error: 'OpenCode 0.0.55 at /usr/bin/opencode is outdated', hint: 'npm i -g opencode-ai@latest' }));
    await act(async () => emitUiEvent('openTerminal', { agent: 'opencode' }));
    await waitFor(() => expect(useUi.getState().toasts.at(-1)!.title).toBe('Start OpenCode'));
    expect(useUi.getState().toasts.at(-1)!.message).toContain('npm i -g opencode-ai@latest');
  });

  it('(OpenCode) launchAgentTerminal hands the launch answer to the caller (whether the line had the first prompt)', async () => {
    await renderWorkbench();
    setState([]);
    fakeApi.launchAgent.mockResolvedValueOnce({ terminal: info('a7', { kind: 'agent', agent: 'opencode', title: 'OpenCode' }), firstPrompt: false });
    const answers: unknown[] = [];
    let opened: unknown;
    await act(async () => void (opened = await launchAgentTerminal('opencode', undefined, (r) => answers.push(r))));
    expect(opened).toMatchObject({ id: 'a7' });
    expect(answers).toEqual([{ terminal: expect.objectContaining({ id: 'a7' }), firstPrompt: false }]);
  });

  it('*(auto start)* launchQuietly: no tab in front, no focus, no word about a refusal', async () => {
    await renderWorkbench();
    setState([]);
    const before = dock().activePanel?.id;
    const auto = info('a8', { kind: 'agent', agent: 'opencode', ai: 'halugraph', auto: true, title: 'OpenCode · halugraph AI' });
    fakeApi.launchAgent.mockResolvedValueOnce({ terminal: auto, ai: 'halugraph' });
    await act(async () => expect(await launchQuietly()).toEqual(auto));
    expect(fakeApi.launchAgent).toHaveBeenLastCalledWith({ agent: 'opencode', ai: 'halugraph', auto: true, cols: expect.any(Number), rows: expect.any(Number) });
    // its tab is behind the ones of the bottom zone
    setState([auto]);
    expect([tabIds(), dock().getPanel('terminal:a8')?.api.isActive, dock().activePanel?.id]).toEqual([['terminal:a8'], false, before]);
    setState([]);
    // without a bottom zone it makes no room for itself
    for (let at = terminalPosition(dock()).position; at?.direction === 'within'; at = terminalPosition(dock()).position) {
      const id = (at as { referencePanel: string }).referencePanel;
      act(() => dock().getPanel(id)!.api.close());
    }
    setState([auto]);
    expect(tabIds()).toEqual([]);
    fakeApi.launchAgent.mockRejectedValueOnce(new ApiRequestError(409, { error: 'no' }));
    await act(async () => expect(await launchQuietly()).toBeNull());
    expect(useUi.getState().toasts).toEqual([]);
    act(() => void showTerminal('a8'));
    expect(dock().activePanel?.id).toBe('terminal:a8');
  });

  it('*(chat first)* outside the full editor OpenCode gets no tab, unless its first prompt has to be typed there', async () => {
    useView.setState({ view: 'simple' });
    try {
      await renderWorkbench();
      setState([]);
      const oc = (id: string) => info(id, { kind: 'agent', agent: 'opencode', title: 'OpenCode' });
      await act(async () => void (await launchAgentTerminal('opencode')));
      setState([oc('a1')]);
      expect(tabIds()).toEqual([]);
      fakeApi.launchAgent.mockResolvedValueOnce({ terminal: oc('a7'), firstPrompt: false });
      await act(async () => void (await launchAgentTerminal('opencode')));
      expect(tabIds()).toEqual(['terminal:a7']);
    } finally {
      resetViewForTests();
    }
  });

  it('a terminal of an agent this UI does not know (a newer server): its tab opens with a generic title; closing it asks without a name', async () => {
    await renderWorkbench();
    setState([info('t9', { kind: 'agent', agent: 'gemini' as AgentCli, title: '' })]);
    expect(dock().getPanel('terminal:t9')!.title).toBe('Agent');
    confirmAnswer = 'Cancel';
    await act(async () => expect(await closeTerminal('t9')).toBe(false));
    expect(confirms).toEqual(['Close terminal?']);
    expect(tabIds()).toEqual(['terminal:t9']);
  });

  it('restarting a terminal of an agent this UI does not know: the server knows it — the launch is asked for that agent, titled generically', async () => {
    await renderWorkbench();
    setState([info('t9', { kind: 'agent', agent: 'gemini' as AgentCli, title: 'gemini', running: false, exitCode: 0 })]);
    fakeApi.launchAgent.mockRejectedValueOnce(new ApiRequestError(400, { error: 'bad agent' }));
    await act(async () => void (await restartTerminal('t9')));
    expect(fakeApi.launchAgent).toHaveBeenCalledWith({ agent: 'gemini', cols: 80, rows: 24 });
    await waitFor(() => expect(useUi.getState().toasts.at(-1)!.title).toBe('Start the agent'));
  });
});

describe('closing', () => {
  it('asks while the process runs; Cancel keeps it; Close deletes and the tab never comes back', async () => {
    await renderWorkbench();
    setState([info('t1')]);
    confirmAnswer = 'Cancel';
    await act(async () => expect(await closeTerminal('t1')).toBe(false));
    expect(tabIds()).toEqual(['terminal:t1']);
    confirmAnswer = 'Close terminal';
    await act(async () => expect(await closeTerminal('t1')).toBe(true));
    expect(confirms).toEqual(['Close terminal?', 'Close terminal?']);
    expect(fakeApi.deleteTerminal).toHaveBeenCalledWith('t1');
    expect(tabIds()).toEqual([]);
    setState([info('t1')]); // a state sent before the server removed it
    expect(tabIds()).toEqual([]);
    setState([]);
    expect(tabIds()).toEqual([]);
  });

  it('a closed session is forgotten once the server dropped it (no growth over many terminals)', async () => {
    await renderWorkbench();
    for (let i = 0; i < 20; i++) {
      setState([info(`c${i}`, { running: false })]);
      await act(async () => void (await closeTerminal(`c${i}`)));
      setState([]);
      expect(terminalInfo(`c${i}`)).toBeUndefined();
    }
    // an ended tab (server restarted) closed by the user is forgotten at once
    setState([info('e1')], { pid: 100 });
    setState([], { pid: 200 });
    expect(terminalInfo('e1')).toBeDefined(); // Restart still knows its shell
    await act(async () => void (await closeTerminal('e1')));
    expect(terminalInfo('e1')).toBeUndefined();
  });

  it('an exited session closes without asking', async () => {
    await renderWorkbench();
    setState([info('t1', { running: false, exitCode: 0 })]);
    await act(async () => void (await closeTerminal('t1')));
    expect(confirms).toEqual([]);
    expect(fakeApi.deleteTerminal).toHaveBeenCalledWith('t1');
  });

  it('a 404 on DELETE is fine; another failure reports and brings the tab back', async () => {
    await renderWorkbench();
    setState([info('t1', { running: false }), info('t2', { running: false })]);
    fakeApi.deleteTerminal.mockRejectedValueOnce(new ApiRequestError(404, { error: 'no such terminal' }));
    await act(async () => void (await closeTerminal('t1')));
    expect(useUi.getState().toasts).toHaveLength(0);
    fakeApi.deleteTerminal.mockRejectedValueOnce(new ApiRequestError(500, { error: 'kill failed' }));
    await act(async () => void (await closeTerminal('t2')));
    expect(useUi.getState().toasts.at(-1)!.message).toContain('kill failed');
    expect(tabIds()).toContain('terminal:t2');
  });

  it('a tab dockview closes by itself (Close all) is asked about afterwards — Keep running puts it back', async () => {
    await renderWorkbench();
    setState([info('t1')]);
    confirmAnswer = 'Cancel';
    await act(async () => {
      dock().getPanel('terminal:t1')!.api.close();
      await Promise.resolve();
    });
    await waitFor(() => expect(tabIds()).toEqual(['terminal:t1']));
    expect(confirms).toEqual(['Close terminal?']);
    expect(fakeApi.deleteTerminal).not.toHaveBeenCalled();
    confirmAnswer = 'Close terminal';
    await act(async () => {
      dock().getPanel('terminal:t1')!.api.close();
      await Promise.resolve();
    });
    await waitFor(() => expect(fakeApi.deleteTerminal).toHaveBeenCalledWith('t1'));
    expect(tabIds()).toEqual([]);
  });

  it('dockview closing an exited tab just ends the session', async () => {
    await renderWorkbench();
    setState([info('t1', { running: false })]);
    await act(async () => {
      dock().getPanel('terminal:t1')!.api.close();
      await Promise.resolve();
    });
    await waitFor(() => expect(fakeApi.deleteTerminal).toHaveBeenCalledWith('t1'));
    expect(confirms).toEqual([]);
  });

  it('Reset layout keeps the terminals (no question)', async () => {
    await renderWorkbench();
    setState([info('t1'), info('t2')]);
    await act(async () => {
      workbench.resetLayout();
      await Promise.resolve();
    });
    expect(tabIds().sort()).toEqual(['terminal:t1', 'terminal:t2']);
    expect(confirms).toEqual([]);
    expect(fakeApi.deleteTerminal).not.toHaveBeenCalled();
  });
});

describe('restart', () => {
  it('an exited shell restarts with the same shell, in the same group; the old session is removed', async () => {
    await renderWorkbench();
    setState([info('t1', { shell: 'zsh', running: false, exitCode: 0 })]);
    const group = dock().getPanel('terminal:t1')!.group.id;
    await act(async () => void (await restartTerminal('t1')));
    expect(fakeApi.createTerminal).toHaveBeenCalledWith({ cols: 80, rows: 24, shell: 'zsh' });
    expect(tabIds()).toEqual(['terminal:n1']);
    expect(dock().getPanel('terminal:n1')!.group.id).toBe(group);
    expect(fakeApi.deleteTerminal).toHaveBeenCalledWith('t1');
    expect(confirms).toEqual([]);
  });

  it('an agent session restarts the agent; the default shell is not passed explicitly', async () => {
    await renderWorkbench();
    setState([info('t1', { kind: 'agent', agent: 'claude', running: false }), info('t2', { shell: 'default', running: false })]);
    await act(async () => void (await restartTerminal('t1')));
    expect(fakeApi.launchAgent).toHaveBeenCalledWith({ agent: 'claude', cols: 80, rows: 24 });
    await act(async () => void (await restartTerminal('t2')));
    expect(fakeApi.createTerminal).toHaveBeenCalledWith({ cols: 80, rows: 24 });
  });

  it('(halugraph AI) an OpenCode started with halugraph AI restarts with halugraph AI; an own-AI OpenCode without it', async () => {
    await renderWorkbench();
    setState([
      info('t1', { kind: 'agent', agent: 'opencode', ai: 'halugraph', title: 'OpenCode · halugraph AI', running: false, exitCode: 0 }),
      info('t2', { kind: 'agent', agent: 'opencode', title: 'OpenCode', running: false, exitCode: 0 }),
    ]);
    expect(dock().getPanel('terminal:t1')!.title).toBe('OpenCode · halugraph AI');
    await act(async () => void (await restartTerminal('t1')));
    expect(fakeApi.launchAgent).toHaveBeenLastCalledWith({ agent: 'opencode', ai: 'halugraph', cols: 80, rows: 24 });
    await act(async () => void (await restartTerminal('t2')));
    expect(fakeApi.launchAgent).toHaveBeenLastCalledWith({ agent: 'opencode', cols: 80, rows: 24 });
  });

  it('(halugraph AI) an ended tab (server restarted) restarts with halugraph AI from what it remembers', async () => {
    await renderWorkbench();
    setState([info('t1', { kind: 'agent', agent: 'opencode', ai: 'halugraph', title: 'OpenCode · halugraph AI' })], { pid: 1 });
    setState([], { pid: 2 });
    await act(async () => void (await restartTerminal('t1')));
    expect(fakeApi.launchAgent).toHaveBeenCalledWith({ agent: 'opencode', ai: 'halugraph', cols: 80, rows: 24 });
  });

  it('(halugraph AI) Restart keeps the Gemini model it was started with', async () => {
    await renderWorkbench();
    setState([info('t1', { kind: 'agent', agent: 'opencode', ai: 'halugraph', aiModel: 'gemini-4-carbon', running: false })]);
    await act(async () => void (await restartTerminal('t1')));
    expect(fakeApi.launchAgent).toHaveBeenCalledWith({ agent: 'opencode', ai: 'halugraph', aiModel: 'gemini-4-carbon', cols: 80, rows: 24 });
  });

  it('(the local model) Restart names it, also from an ended tab: without a name Gemini would start', async () => {
    await renderWorkbench();
    setState([info('t1', { kind: 'agent', agent: 'opencode', ai: 'halugraph', aiModel: 'local-test-35b', running: false }), info('t2', { kind: 'agent', agent: 'opencode', ai: 'halugraph', aiModel: 'local-test-35b' })], { pid: 1 });
    await act(async () => void (await restartTerminal('t1')));
    setState([], { pid: 2 });
    await act(async () => void (await restartTerminal('t2')));
    expect(fakeApi.launchAgent.mock.calls.map(([r]) => (r as { aiModel?: string }).aiModel)).toEqual(['local-test-35b', 'local-test-35b']);
  });

  it('(halugraph AI) launchAgentTerminal(agent, nextTo, onAnswer, ai) sends ai; without it the body is unchanged', async () => {
    await renderWorkbench();
    setState([]);
    await act(async () => void (await launchAgentTerminal('opencode', undefined, undefined, {})));
    expect(fakeApi.launchAgent).toHaveBeenLastCalledWith({ agent: 'opencode', ai: 'halugraph', cols: 80, rows: 24 });
    await act(async () => void (await launchAgentTerminal('opencode', undefined, undefined, { model: 'gemini-4-carbon' })));
    expect(fakeApi.launchAgent).toHaveBeenLastCalledWith({ agent: 'opencode', ai: 'halugraph', aiModel: 'gemini-4-carbon', cols: 80, rows: 24 });
    await act(async () => void (await launchAgentTerminal('opencode')));
    expect(fakeApi.launchAgent.mock.calls.at(-1)![0]).toEqual({ agent: 'opencode', cols: 80, rows: 24 });
  });

  it('an ended tab (server restarted) restarts from what it remembers', async () => {
    await renderWorkbench();
    setState([info('t1', { shell: 'bash' })], { pid: 1 });
    setState([], { pid: 2 });
    await act(async () => void (await restartTerminal('t1')));
    expect(fakeApi.createTerminal).toHaveBeenCalledWith({ cols: 80, rows: 24, shell: 'bash' });
    expect(fakeApi.deleteTerminal).not.toHaveBeenCalled();
    expect(tabIds()).toEqual(['terminal:n1']);
  });

  it('a failed restart keeps the old tab', async () => {
    await renderWorkbench();
    setState([info('t1', { running: false })]);
    fakeApi.createTerminal.mockRejectedValueOnce(new ApiRequestError(0, { error: 'cannot reach the halugraph server' }));
    await act(async () => void (await restartTerminal('t1')));
    expect(tabIds()).toEqual(['terminal:t1']);
  });
});
