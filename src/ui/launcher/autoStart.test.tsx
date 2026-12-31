/** *(auto start, spec §13.17)* When a page asks for halugraph AI by itself, that it does so once and quietly, and the way back. */
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import { OFFERED_META, type AgentLaunchResponse } from '../../shared/api';
import type { CloudAiInfo } from '../../shared/cloudApi';
import type { AgentCliInfo, ServerState, TerminalInfo } from '../../shared/types';
import { api } from '../api/client';
import { reportSessionEnd, resetCloudSessionForTests } from '../cloud/session';
import { resetCloudMeForTests, useCloudMe } from '../cloud/usage';
import { useStore } from '../state/store';
import { resetUiForTests, useUi } from '../state/ui';
import { resetViewForTests, useView } from '../state/view';
import { resetWorkbenchForTests } from '../state/workbench';
import { resetTerminalsForTests, setTerminalDepsForTests } from '../terminal/terminals';
import { flushPromises, makeCloudMe, makeHosted, makeProject, makeServerState } from '../test/fixtures';
import { createAppTheme } from '../theme';
import { AUTO_NOTICE_KEY, AUTO_STARTED_TEXT, AutoStartNotice, resetAutoNoticeForTests, STOP_IT, USE_MY_OWN_AI } from './AutoStartNotice';
import { resetAiStoppedForTests } from './AiStoppedNotice';
import { autoStartVerdict, resetAutoStartForTests, useAutoStartWatch, type AutoStartFacts } from './autoStart';
import { useAutoStart } from './autoStartState';
import { offerConnect, resetConnectForTests, useConnect } from './connect';
import { loadAiChoice, loadChoice, saveAiChoice, saveChoice } from './model';
import { chooseLauncherOption, resetLauncherForTests, setLauncherFetchForTests, startAgent, useLauncher } from './state';

const initial = useStore.getState();
const ROOT = '/home/ada/my synth';
const AI: CloudAiInfo = { model: 'gemini-3.8-flash', usedMicroUsd: 0, budgetMicroUsd: 5_000_000, resetsAt: '2026-12-31T00:00:00.000Z' };
const OPENCODE: AgentCliInfo = { id: 'opencode', found: true, version: '1.18.34', firstPrompt: false, halugraphAi: { model: AI.model } };
const AUTO: TerminalInfo = { id: 't1', title: 'OpenCode · halugraph AI', kind: 'agent', agent: 'opencode', ai: 'halugraph', auto: true, shell: 'bash', cols: 80, rows: 24, running: true, createdAt: '2026-12-30T10:00:00.000Z' };
const server = (patch: Partial<ServerState> = {}) => makeServerState({ project: makeProject({ root: ROOT, terminal: { available: true }, hosted: makeHosted() }), ...patch });

describe('autoStartVerdict', () => {
  const ready: AutoStartFacts = {
    hosted: true,
    ended: false,
    visible: true,
    viewDecided: true,
    server: server(),
    listed: true,
    launching: false,
    choice: null,
    aiChoice: null,
    me: makeCloudMe({ ai: AI }),
    meFailed: false,
    agents: [OPENCODE],
    agentsFailed: false,
    agentFiles: false,
    offered: true,
    aiModel: AI.model,
    aiLocal: false,
    accepted: true,
  };
  it.each<[string, Partial<AutoStartFacts>, 'start' | 'no' | 'wait']>([
    ['everything is there', {}, 'start'],
    ['halugraph AI was chosen here before', { choice: 'opencode', aiChoice: 'halugraph' }, 'start'],
    ['OpenCode was, which has no model of its own', { choice: 'opencode' }, 'start'],
    ['OpenCode was, which has one', { choice: 'opencode', agents: [{ ...OPENCODE, firstPrompt: undefined }] }, 'no'],
    ['a model of its own alone is no choice', { agents: [{ ...OPENCODE, firstPrompt: undefined }] }, 'start'],
    ['Claude Code was chosen', { choice: 'claude' }, 'no'],
    ['Codex was chosen', { choice: 'codex' }, 'no'],
    ['connecting by hand was chosen', { choice: 'manual' }, 'no'],
    ['the own AI was chosen', { choice: 'opencode', aiChoice: 'own' }, 'no'],
    ['the local model was chosen', { choice: 'opencode', aiChoice: 'halugraph', aiLocal: true }, 'no'],
    ['a local page', { hosted: false }, 'no'],
    ['the session ended', { ended: true }, 'no'],
    ['the brand does not list it', { listed: false }, 'no'],
    ['no terminals', { server: server({ project: makeProject({ root: ROOT, terminal: { available: false }, hosted: makeHosted() }) }) }, 'no'],
    ['the user is starting one', { launching: true }, 'no'],
    ['an agent is connected', { server: server({ agent: { connected: true, waiting: true } }) }, 'no'],
    ['an agent was heard', { server: server({ agent: { connected: false, waiting: false, lastSeen: '2026-12-30T10:00:00.000Z' } }) }, 'no'],
    ['an agent\'s terminal runs', { server: server({ terminals: [{ ...AUTO, agent: 'claude' }] }) }, 'no'],
    ['no budget', { me: makeCloudMe() }, 'no'],
    ['a problem', { me: makeCloudMe({ ai: { ...AI, problem: { code: 'budget-user', text: 'Used up.' } } }) }, 'no'],
    ['the gateway does not answer', { me: null, meFailed: true }, 'no'],
    ['the check of the CLIs failed', { agents: null, agentsFailed: true }, 'no'],
    ['agent files of somebody else', { agentFiles: true }, 'no'],
    ['the workspace must be restarted', { offered: false }, 'no'],
    ['none of the site’s models may start here', { aiModel: null }, 'no'],
    ['the server says no, or is older', { accepted: false }, 'no'],
    ['OpenCode is outdated', { agents: [{ ...OPENCODE, outdated: true }] }, 'no'],
    ['no state yet', { server: null }, 'wait'],
    ['in the background', { visible: false }, 'wait'],
    ['the view is not decided', { viewDecided: false }, 'wait'],
    ['the gateway is asked', { me: null }, 'wait'],
    ['the CLIs are looked for', { agents: null }, 'wait'],
    ['in the background, but never', { visible: false, choice: 'claude' }, 'no'],
  ])('%s', (_name, over, want) => {
    expect(autoStartVerdict({ ...ready, ...over })).toBe(want);
  });
});

let launchAgent: ReturnType<typeof vi.fn>;
let deleteTerminal: ReturnType<typeof vi.fn>;
let setAutoStart: ReturnType<typeof vi.spyOn>;
let visible = true;

function world(o: { autoStart?: boolean; me?: boolean; server?: Partial<ServerState>; offer?: string } = {}) {
  if (o.offer) {
    const meta = document.createElement('meta');
    meta.name = OFFERED_META;
    meta.content = o.offer;
    document.head.append(meta);
  }
  setLauncherFetchForTests(async () => new Response(JSON.stringify({ agents: [OPENCODE], ...(o.autoStart === false ? {} : { autoStart: true }) })));
  useStore.setState({ server: server(o.server) });
  if (o.me !== false) useCloudMe.setState({ me: makeCloudMe({ ai: AI }) });
}
const Watch = () => (useAutoStartWatch(), null);
const settled = () => act(async () => void (await flushPromises()));
async function watch() {
  render(<Watch />);
  await settled();
}
const auto = () => launchAgent.mock.calls.filter(([r]) => r.auto === true).length;

beforeEach(() => {
  resetTerminalsForTests();
  resetUiForTests();
  resetWorkbenchForTests();
  resetLauncherForTests();
  resetCloudMeForTests();
  resetCloudSessionForTests();
  resetAiStoppedForTests();
  resetConnectForTests();
  resetAutoStartForTests();
  resetAutoNoticeForTests();
  resetViewForTests();
  localStorage.clear();
  useStore.setState(initial, true);
  useView.setState({ view: 'simple' });
  visible = true;
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => (visible ? 'visible' : 'hidden'));
  launchAgent = vi.fn(async (): Promise<AgentLaunchResponse> => ({ terminal: AUTO, ai: 'halugraph' }));
  deleteTerminal = vi.fn(async () => ({ deleted: 't1' }));
  setTerminalDepsForTests({ api: { launchAgent, deleteTerminal, createTerminal: vi.fn() } as never });
  setAutoStart = vi.spyOn(api, 'setAutoStart').mockResolvedValue({ allowed: false });
});
afterEach(() => {
  document.querySelectorAll(`meta[name="${OFFERED_META}"]`).forEach((m) => m.remove());
  setLauncherFetchForTests(null);
  resetCloudMeForTests();
  resetCloudSessionForTests();
  resetAutoStartForTests();
  resetViewForTests();
  vi.restoreAllMocks();
});

describe('the page', () => {
  it('asks once, says nothing, and is no launch of the user', async () => {
    world();
    await watch();
    expect(launchAgent).toHaveBeenCalledExactlyOnceWith({ agent: 'opencode', ai: 'halugraph', auto: true, cols: expect.any(Number), rows: expect.any(Number) });
    expect(useAutoStart.getState()).toEqual({ phase: 'done', coming: 't1' });
    expect(useLauncher.getState().pending).toBeNull();
    expect(useUi.getState().toasts).toEqual([]);
    expect([loadChoice(ROOT), loadAiChoice(ROOT)]).toEqual([null, null]);
    // it is stopped, and everything else changes: never again in this page
    act(() => useStore.setState({ server: server({ terminals: [AUTO] }) }));
    expect(useAutoStart.getState().coming).toBeNull();
    act(() => useStore.setState({ server: server({ terminals: [] }) }));
    await settled();
    expect(auto()).toBe(1);
  });

  it('a refusal is silent and is not asked again', async () => {
    launchAgent.mockRejectedValue(new Error('409'));
    world();
    await watch();
    act(() => useCloudMe.setState({ me: makeCloudMe({ ai: AI }) }));
    await settled();
    expect(auto()).toBe(1);
    expect(useAutoStart.getState()).toEqual({ phase: 'done', coming: null });
    expect(useUi.getState().toasts).toEqual([]);
  });

  it('in the background it waits until it is looked at', async () => {
    visible = false;
    world();
    await watch();
    expect(launchAgent).not.toHaveBeenCalled();
    visible = true;
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    await settled();
    expect(auto()).toBe(1);
  });

  it('a server that does not say it would is never asked', async () => {
    world({ autoStart: false });
    await watch();
    expect(launchAgent).not.toHaveBeenCalled();
  });

  it('not once the session ended', async () => {
    world({ me: false });
    await watch();
    act(() => reportSessionEnd('workspace-stopped'));
    act(() => useCloudMe.setState({ me: makeCloudMe({ ai: AI }) }));
    await settled();
    expect(launchAgent).not.toHaveBeenCalled();
  });

  it('a click while the server is asked does not start a second one', async () => {
    let answer = (_: AgentLaunchResponse): void => undefined;
    launchAgent.mockImplementation(() => new Promise<AgentLaunchResponse>((r) => (answer = r)));
    world();
    await watch();
    await act(() => startAgent('claude'));
    expect(useLauncher.getState().pending?.failure).toBe('busy');
    expect(launchAgent).toHaveBeenCalledTimes(1);
    await act(async () => answer({ terminal: AUTO }));
  });

  it('a message sent meanwhile brings the launcher only if nothing starts', async () => {
    world({ me: false });
    await watch();
    act(() => offerConnect());
    expect(useConnect.getState().request).toBeNull();
    act(() => useCloudMe.setState({ me: makeCloudMe({ ai: AI }) }));
    await settled();
    expect([auto(), useConnect.getState().request]).toEqual([1, null]);
  });
  it('once the one that started has ended, a message brings the launcher in this page too', async () => {
    world();
    await watch();
    act(() => offerConnect()); // the state does not have its terminal yet
    act(() => useStore.setState({ server: server({ terminals: [AUTO] }) }));
    act(() => offerConnect());
    expect(useConnect.getState().request).toBeNull();
    act(() => useStore.setState({ server: server({ terminals: [{ ...AUTO, running: false }] }) }));
    act(() => offerConnect());
    expect(useConnect.getState().request).toEqual({ focus: false });
  });
  it('… and it does when nothing does', async () => {
    world({ me: false });
    await watch();
    act(() => offerConnect());
    act(() => useCloudMe.setState({ me: makeCloudMe() }));
    expect(useConnect.getState().request).toEqual({ focus: false });
  });

  it('connecting by hand is told to the server: no launch will', () => {
    world();
    act(() => chooseLauncherOption('claude'));
    expect(setAutoStart).not.toHaveBeenCalled();
    act(() => chooseLauncherOption('manual'));
    expect(setAutoStart).toHaveBeenCalledExactlyOnceWith({ allowed: false });
  });
});

describe('the notice', () => {
  const show = (mode: 'dark' | 'light' = 'dark') => render(<ThemeProvider theme={createAppTheme(mode)}><AutoStartNotice /></ThemeProvider>);
  const notice = () => screen.queryByTestId('ai-auto-started');

  it('says that it started and where messages go, only for one that started by itself and runs', () => {
    world({ server: { terminals: [AUTO] } });
    show();
    expect(notice()).toHaveTextContent(AUTO_STARTED_TEXT);
    expect(screen.getByTestId('ai-auto-started-note')).toHaveTextContent(/Google's Gemini API.*goes through .* to Google/);
    for (const t of [{ ...AUTO, auto: undefined }, { ...AUTO, running: false }]) {
      act(() => useStore.setState({ server: server({ terminals: [t] }) }));
      expect(notice()).toBeNull();
    }
  });

  it('in the panel, which scrolls, its buttons come before the long note', () => {
    world({ server: { terminals: [AUTO] } });
    render(<ThemeProvider theme={createAppTheme('dark')}><AutoStartNotice inPanel /></ThemeProvider>);
    const note = screen.getByTestId('ai-auto-started-note');
    expect(screen.getByRole('button', { name: USE_MY_OWN_AI }).compareDocumentPosition(note)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it('a problem has its own notice', () => {
    world({ server: { terminals: [AUTO] } });
    useCloudMe.setState({ me: makeCloudMe({ ai: { ...AI, problem: { code: 'budget-user', text: 'Used up.' } } }) });
    show();
    expect(notice()).toBeNull();
  });

  it('Hide accepts it: gone, also after a reload; the next one has no note', async () => {
    world({ server: { terminals: [AUTO] } });
    const page = show();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Hide' }));
    expect(notice()).toBeNull();
    expect([loadChoice(ROOT), loadAiChoice(ROOT), localStorage.getItem(AUTO_NOTICE_KEY)]).toEqual(['opencode', 'halugraph', 't1']);
    page.unmount();
    resetAutoNoticeForTests();
    show();
    expect(notice()).toBeNull();
    act(() => useStore.setState({ server: server({ terminals: [{ ...AUTO, id: 't2' }] }) }));
    expect(notice()).toHaveTextContent(AUTO_STARTED_TEXT);
    expect(screen.queryByTestId('ai-auto-started-note')).toBeNull();
  });

  it('Use my own AI: kept here and on the server, the terminal ended, the launcher opened', async () => {
    world({ server: { terminals: [AUTO], pendingEvents: 1 } });
    show();
    await userEvent.setup().click(screen.getByRole('button', { name: USE_MY_OWN_AI }));
    await waitFor(() => expect(useConnect.getState().request).toEqual({ focus: true }));
    expect(setAutoStart).toHaveBeenCalledWith({ allowed: false });
    expect(deleteTerminal).toHaveBeenCalledWith('t1');
    expect(loadAiChoice(ROOT)).toBe('own');
  });

  it('works when the server cannot keep it', async () => {
    setAutoStart.mockRejectedValue(new Error('no git'));
    world({ server: { terminals: [AUTO] } });
    show('light');
    await userEvent.setup().click(screen.getByRole('button', { name: USE_MY_OWN_AI }));
    await waitFor(() => expect(deleteTerminal).toHaveBeenCalled());
  });

  it('*(brands)* nothing else is offered: it can only be stopped', async () => {
    world({ server: { terminals: [AUTO] }, offer: 'site' });
    show();
    await userEvent.setup().click(screen.getByRole('button', { name: STOP_IT }));
    await waitFor(() => expect(deleteTerminal).toHaveBeenCalledWith('t1'));
    expect([useConnect.getState().request, loadAiChoice(ROOT)]).toEqual([null, null]);
    expect(setAutoStart).toHaveBeenCalledWith({ allowed: false });
  });
});

it('what is remembered of another project does not count', async () => {
  saveChoice('/elsewhere', 'claude');
  saveAiChoice('/elsewhere', 'own');
  world();
  await watch();
  expect(auto()).toBe(1);
});
