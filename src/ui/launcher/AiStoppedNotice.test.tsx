/**
 * *(halugraph AI, spec §13.17 The launcher)* "OpenCode stopped": while OpenCode runs with halugraph AI, a refusal
 * that stops it (`me.ai.lastError` newer than the terminal's start, or `me.ai.problem`) shows a toast and a notice in the
 * Agent panel with Open terminal, Cancel compile (while a compile is queued or running) and Use your own AI.
 */
import { act, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import type { CloudAiInfo } from '../../shared/cloudApi';
import type { AgentLaunchRequest, AgentLaunchResponse } from '../../shared/api';
import type { CompileRecord, TerminalInfo } from '../../shared/types';
import { registerCommand } from '../commands/registry';
import { resetCloudMeForTests, useCloudMe } from '../cloud/usage';
import { onUiEvent, type UiEvents } from '../state/events';
import { useStore } from '../state/store';
import { resetUiForTests, useUi } from '../state/ui';
import { resetWorkbenchForTests } from '../state/workbench';
import { makeCloudMe, makeCompile, makeHosted, makeProject, makeServerState } from '../test/fixtures';
import { resetTerminalsForTests, setTerminalDepsForTests } from '../terminal/terminals';
import { createAppTheme } from '../theme';
import { AiStoppedNotice, resetAiStoppedForTests, useAiStoppedWatch } from './AiStoppedNotice';
import { AI_STOPPED_TITLE, AI_SWITCHED_TEXT, loadAiChoice } from './model';
import { resetLauncherForTests, setLauncherFetchForTests, useLauncher } from './state';

const initial = useStore.getState();
const ROOT = '/home/artist/projects/my-synth';
const START = '2026-10-11T10:00:00.000Z';
const AI: CloudAiInfo = { model: 'gemini-3.8-flash', usedMicroUsd: 4_100_000, budgetMicroUsd: 5_000_000, resetsAt: '2026-10-12T00:00:00.000Z' };
const REQUEST_TEXT = 'This step needs more of your halugraph AI budget than you have left today. Start a new session (/new) to send less, or use your own AI.';
const USED_TEXT = 'Your halugraph AI budget for today is used up; it resets at 00:00 UTC. You can still use your own AI.';

const aiTerm = (patch: Partial<TerminalInfo> = {}): TerminalInfo => ({
  id: 't1',
  title: 'OpenCode · halugraph AI',
  kind: 'agent',
  agent: 'opencode',
  ai: 'halugraph',
  shell: 'bash',
  cols: 80,
  rows: 24,
  running: true,
  createdAt: START,
  ...patch,
});

function server(o: { terminals?: TerminalInfo[]; compiles?: CompileRecord[] } = {}) {
  useStore.setState({ server: makeServerState({ project: makeProject({ root: ROOT, terminal: { available: true }, hosted: makeHosted() }), terminals: o.terminals ?? [aiTerm()], compiles: o.compiles ?? [] }) });
}
const me = (ai: Partial<CloudAiInfo> = {}) => useCloudMe.setState({ me: makeCloudMe({ ai: { ...AI, ...ai } }) });
const lastError = (at: string, text = REQUEST_TEXT, code = 'budget-request') => ({ lastError: { code, text, at } });

const renderNotice = () =>
  render(
    <ThemeProvider theme={createAppTheme('dark')}>
      <AiStoppedNotice />
    </ThemeProvider>,
  );
const stoppedToasts = () => useUi.getState().toasts.filter((t) => t.title === AI_STOPPED_TITLE);
function captureOpenTerminal() {
  const seen: UiEvents['openTerminal'][] = [];
  offs.push(onUiEvent('openTerminal', (p) => seen.push(p)));
  return seen;
}

let offs: (() => void)[] = [];
let launchAgent: ReturnType<typeof vi.fn>;
let deleteTerminal: ReturnType<typeof vi.fn>;
beforeEach(() => {
  resetUiForTests();
  resetWorkbenchForTests();
  resetTerminalsForTests();
  resetLauncherForTests();
  resetCloudMeForTests();
  resetAiStoppedForTests();
  localStorage.clear();
  useStore.setState(initial, true);
  launchAgent = vi.fn(async (req: AgentLaunchRequest): Promise<AgentLaunchResponse> => ({
    terminal: aiTerm({ id: 't-own', ai: undefined, title: 'OpenCode', createdAt: '2026-10-11T10:10:00.000Z' }),
    ...(req.ai ? { ai: req.ai } : {}),
  }));
  deleteTerminal = vi.fn(async (id: string) => ({ deleted: id }));
  setTerminalDepsForTests({ api: { launchAgent, createTerminal: vi.fn(), deleteTerminal } as unknown as Parameters<typeof setTerminalDepsForTests>[0]['api'] });
  setLauncherFetchForTests(() =>
    Promise.resolve(new Response(JSON.stringify({ agents: [{ id: 'opencode', found: true, version: '1.18.34', halugraphAi: { model: 'gemini-3.8-flash' } }] }))),
  );
});
afterEach(() => {
  offs.forEach((f) => f());
  offs = [];
  setLauncherFetchForTests(null);
  vi.restoreAllMocks();
});

describe('the toast (useAiStoppedWatch)', () => {
  it('a lastError newer than the terminal → one toast with its text, Open terminal and Use your own AI (no Cancel compile while nothing compiles)', async () => {
    server();
    me();
    renderHook(() => useAiStoppedWatch());
    expect(stoppedToasts()).toEqual([]);
    act(() => me(lastError('2026-10-11T10:05:00.000Z')));
    await waitFor(() => expect(stoppedToasts()).toHaveLength(1));
    const toast = stoppedToasts()[0];
    expect(toast.message).toBe(REQUEST_TEXT);
    expect(toast.level).toBe('warning');
    expect(toast.actions?.map((a) => a.label)).toEqual(['Open terminal', 'Use your own AI']);
    // the same error again (the next poll) → no second toast
    act(() => me({ ...lastError('2026-10-11T10:05:00.000Z'), usedMicroUsd: 4_200_000 }));
    expect(stoppedToasts()).toHaveLength(1);
    const seen = captureOpenTerminal();
    act(() => toast.actions![0].run());
    expect(seen).toEqual([{ id: 't1' }]);
  });

  it('with a compile queued or running the toast also offers Cancel compile', async () => {
    server({ compiles: [makeCompile('c1', { state: 'running' })] });
    me(lastError('2026-10-11T10:05:00.000Z'));
    renderHook(() => useAiStoppedWatch());
    await waitFor(() => expect(stoppedToasts()).toHaveLength(1));
    expect(stoppedToasts()[0].actions?.map((a) => a.label)).toEqual(['Open terminal', 'Cancel compile', 'Use your own AI']);
  });

  it('an error older than the terminal, or without a halugraph AI terminal running → nothing', async () => {
    server();
    me(lastError('2026-10-11T09:00:00.000Z'));
    renderHook(() => useAiStoppedWatch());
    act(() => server({ terminals: [aiTerm({ ai: undefined, title: 'OpenCode' })] }));
    act(() => me(lastError('2026-10-11T10:05:00.000Z')));
    act(() => server({ terminals: [aiTerm({ running: false, exitCode: 0 })] }));
    await new Promise((r) => setTimeout(r, 0));
    expect(stoppedToasts()).toEqual([]);
  });

  it('a problem appearing → the same toast', async () => {
    server();
    me();
    renderHook(() => useAiStoppedWatch());
    act(() => me({ problem: { code: 'budget-user', text: USED_TEXT } }));
    await waitFor(() => expect(stoppedToasts().map((t) => t.message)).toEqual([USED_TEXT]));
  });
});

describe('the notice in the Agent panel (AiStoppedNotice)', () => {
  it('says "OpenCode stopped: <text>" with Open terminal and Use your own AI; Cancel compile only while a compile is queued or running', async () => {
    const user = userEvent.setup();
    server();
    me(lastError('2026-10-11T10:05:00.000Z'));
    renderNotice();
    const notice = screen.getByTestId('ai-stopped');
    expect(notice).toHaveTextContent(`OpenCode stopped: ${REQUEST_TEXT}`);
    expect(within(notice).queryByRole('button', { name: 'Cancel compile' })).toBeNull();
    const seen = captureOpenTerminal();
    await user.click(within(notice).getByRole('button', { name: 'Open terminal' }));
    expect(seen).toEqual([{ id: 't1' }]);
    // a compile is queued → Cancel compile (the existing action, Run › Cancel compile)
    const ran: string[] = [];
    offs.push(registerCommand({ id: 'run.cancelCompile', title: 'Cancel compile', category: 'Run', run: () => void ran.push('cancel') }));
    act(() => server({ compiles: [makeCompile('c1', { state: 'queued' })] }));
    await user.click(within(screen.getByTestId('ai-stopped')).getByRole('button', { name: 'Cancel compile' }));
    expect(ran).toEqual(['cancel']);
  });

  it('a dismissed notice does not come back for the same error or problem; a newer error does', async () => {
    const user = userEvent.setup();
    server();
    me({ ...lastError('2026-10-11T10:05:00.000Z', USED_TEXT, 'budget-user'), problem: { code: 'budget-user', text: USED_TEXT } });
    renderNotice();
    renderHook(() => useAiStoppedWatch());
    await user.click(within(screen.getByTestId('ai-stopped')).getByRole('button', { name: 'Hide' }));
    expect(screen.queryByTestId('ai-stopped')).toBeNull();
    // the next poll: the same problem and error → still hidden, no new toast
    act(() => me({ ...lastError('2026-10-11T10:05:00.000Z', USED_TEXT, 'budget-user'), problem: { code: 'budget-user', text: USED_TEXT }, usedMicroUsd: 5_000_000 }));
    expect(screen.queryByTestId('ai-stopped')).toBeNull();
    const toasts = stoppedToasts().length;
    // the problem goes (a new day) and an error comes later → shown again
    act(() => me(lastError('2026-10-11T10:30:00.000Z')));
    expect(screen.getByTestId('ai-stopped')).toHaveTextContent(REQUEST_TEXT);
    await waitFor(() => expect(stoppedToasts().length).toBe(toasts + 1));
  });

  it('Hide and Use your own AI in the notice also take the toast away, and its history entry keeps no actions (they would act on a closed terminal)', async () => {
    const user = userEvent.setup();
    server();
    me(lastError('2026-10-11T10:05:00.000Z'));
    renderNotice();
    renderHook(() => useAiStoppedWatch());
    await waitFor(() => expect(stoppedToasts()).toHaveLength(1));
    const id = stoppedToasts()[0].id;
    await user.click(within(screen.getByTestId('ai-stopped')).getByRole('button', { name: 'Hide' }));
    expect(stoppedToasts()).toEqual([]);
    expect(useUi.getState().notifications.find((n) => n.id === id)).not.toHaveProperty('actions');
    // a newer error: a new toast; Use your own AI in the notice takes it away too
    act(() => me(lastError('2026-10-11T10:30:00.000Z')));
    await waitFor(() => expect(stoppedToasts()).toHaveLength(1));
    const second = stoppedToasts()[0].id;
    expect(second).not.toBe(id);
    await user.click(within(screen.getByTestId('ai-stopped')).getByRole('button', { name: 'Use your own AI' }));
    await waitFor(() => expect(launchAgent).toHaveBeenCalledTimes(1));
    expect(stoppedToasts()).toEqual([]);
    expect(useUi.getState().notifications.find((n) => n.id === second)).not.toHaveProperty('actions');
  });

  it('nothing without a halugraph AI terminal running, and nothing for an error from before its start', () => {
    server({ terminals: [] });
    me(lastError('2026-10-11T10:05:00.000Z'));
    const r = renderNotice();
    expect(screen.queryByTestId('ai-stopped')).toBeNull();
    r.unmount();
    server({ terminals: [aiTerm({ createdAt: '2026-10-11T10:06:00.000Z' })] });
    renderNotice();
    expect(screen.queryByTestId('ai-stopped')).toBeNull();
  });

  it('Use your own AI: closes the halugraph AI terminal (no question), then starts OpenCode with its own AI; the notice says to compile again once it is connected', async () => {
    const user = userEvent.setup();
    server({ compiles: [makeCompile('c1', { state: 'running' })] });
    me(lastError('2026-10-11T10:05:00.000Z'));
    renderNotice();
    await user.click(within(screen.getByTestId('ai-stopped')).getByRole('button', { name: 'Use your own AI' }));
    await waitFor(() => expect(launchAgent).toHaveBeenCalledTimes(1));
    expect(deleteTerminal).toHaveBeenCalledWith('t1');
    expect(deleteTerminal.mock.invocationCallOrder[0]).toBeLessThan(launchAgent.mock.invocationCallOrder[0]);
    expect(launchAgent.mock.calls[0][0]).toEqual({ agent: 'opencode', cols: expect.any(Number), rows: expect.any(Number) });
    expect(useLauncher.getState().pending).toMatchObject({ agent: 'opencode' });
    expect(useLauncher.getState().pending).not.toHaveProperty('ai');
    // the halugraph AI terminal is gone from the server's list; the notice stays with what to do next
    act(() => server({ terminals: [aiTerm({ id: 't-own', ai: undefined, title: 'OpenCode', createdAt: '2026-10-11T10:10:00.000Z' })], compiles: [makeCompile('c1', { state: 'running' })] }));
    const notice = screen.getByTestId('ai-stopped');
    expect(notice).toHaveTextContent(AI_SWITCHED_TEXT);
    expect(within(notice).queryByRole('button', { name: 'Use your own AI' })).toBeNull();
    expect(within(notice).getByRole('button', { name: 'Cancel compile' })).toBeInTheDocument();
    // the own-AI choice is remembered (one-click starts start it from now on)
    expect(loadAiChoice(ROOT)).toBe('own');
    await user.click(within(notice).getByRole('button', { name: 'Hide' }));
    expect(screen.queryByTestId('ai-stopped')).toBeNull();
  });
});
