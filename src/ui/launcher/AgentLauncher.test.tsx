import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import type { AgentCliInfo, AgentPresence, TerminalInfo } from '../../shared/types';
import { onUiEvent, type UiEvents } from '../state/events';
import { useStore } from '../state/store';
import { resetTerminalShellForTests } from '../state/terminalShell';
import { resetUiForTests } from '../state/ui';
import { resetWorkbenchForTests } from '../state/workbench';
import { flushPromises, makeProject, makeServerState } from '../test/fixtures';
import { createAppTheme } from '../theme';
import { AgentLauncher, AgentTerminalButton } from './AgentLauncher';
import { LAUNCH_OPEN_TIMEOUT_MS, LAUNCH_SLOW_HELLO_MS, loadChoice, saveChoice } from './model';
import { resetLauncherForTests, setLauncherFetchForTests, startAgent, useLauncher } from './state';
import { resetTerminalsForTests, setTerminalDepsForTests, useTerminalUi } from '../terminal/terminals';
import { ApiRequestError } from '../api/client';
import type { AgentLaunchRequest } from '../../shared/api';

const initial = useStore.getState();
const ROOT = '/home/ada/my synth';
const cli = (id: 'claude' | 'codex', patch: Partial<AgentCliInfo> = {}): AgentCliInfo => ({ id, found: true, version: id === 'claude' ? '2.1.285' : '0.159.2', ...patch });
const term = (id: string, patch: Partial<TerminalInfo> = {}): TerminalInfo => ({
  id,
  title: 'claude',
  kind: 'agent',
  agent: 'claude',
  shell: 'default',
  cols: 80,
  rows: 24,
  running: true,
  createdAt: '2026-09-30T12:00:00.000Z',
  ...patch,
});
const ok = (body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));

function serve(agents: AgentCliInfo[] | (() => Promise<Response>)) {
  const f = vi.fn(typeof agents === 'function' ? agents : () => ok({ agents }));
  setLauncherFetchForTests(f);
  return f;
}
function setServer(patch: { agent?: AgentPresence; terminals?: TerminalInfo[]; terminal?: { available: boolean; reason?: string }; platform?: string } = {}) {
  const { terminal = { available: true }, platform, ...rest } = patch;
  useStore.setState({ server: makeServerState({ project: makeProject({ root: ROOT, terminal, ...(platform ? { platform } : {}) }), ...rest }) });
}
const renderLauncher = (mode: 'dark' | 'light' = 'dark') =>
  render(
    <ThemeProvider theme={createAppTheme(mode)}>
      <AgentLauncher />
    </ThemeProvider>,
  );
const launcher = () => screen.getByTestId('agent-launcher');
const option = (name: RegExp | string) => within(screen.getByRole('radiogroup', { name: 'Agent' })).getByRole('radio', { name });
function captureOpenTerminal() {
  const seen: UiEvents['openTerminal'][] = [];
  const off = onUiEvent('openTerminal', (p) => seen.push(p));
  return { seen, off };
}

/** The terminal feature's launch request, faked (resolves `terminal`, or fails with `error`). */
function fakeLaunch(answer: (req: AgentLaunchRequest) => Promise<{ terminal: TerminalInfo }> = () => Promise.resolve({ terminal: term('t1') })) {
  const launchAgent = vi.fn(answer);
  setTerminalDepsForTests({ api: { launchAgent, createTerminal: vi.fn(), deleteTerminal: vi.fn() } });
  return launchAgent;
}

let offs: (() => void)[] = [];
beforeEach(() => {
  resetTerminalsForTests();
  fakeLaunch();
  resetUiForTests();
  resetWorkbenchForTests();
  resetTerminalShellForTests();
  resetLauncherForTests();
  localStorage.clear();
  useStore.setState(initial, true);
  setServer();
});
afterEach(() => {
  offs.forEach((f) => f());
  offs = [];
  vi.useRealTimers();
  vi.restoreAllMocks();
  setLauncherFetchForTests(null);
});

describe('AgentLauncher — availability', () => {
  it('loading: the CLIs say "Checking…" and Start waits', async () => {
    serve(() => new Promise(() => {}));
    renderLauncher();
    expect(option(/Claude Code/)).toHaveTextContent('Checking…');
    expect(option(/Codex/)).toHaveTextContent('Checking…');
    expect(launcher()).toHaveAttribute('data-choice', 'claude');
    expect(screen.getByRole('button', { name: /Start Claude Code/ })).toBeDisabled();
  });

  it('both found: versions, Claude Code preselected, Start enabled', async () => {
    serve([cli('claude'), cli('codex')]);
    renderLauncher();
    await waitFor(() => expect(option(/Claude Code/)).toHaveTextContent('Ready · 2.1.285'));
    expect(option(/Codex/)).toHaveTextContent('Ready · 0.159.2');
    expect(option(/Claude Code/)).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('button', { name: 'Start Claude Code' })).toBeEnabled();
  });

  it('none found: install hints with the npm command, Check again, and a terminal to type it in', async () => {
    const user = userEvent.setup();
    const f = serve([cli('claude', { found: false }), cli('codex', { found: false })]);
    renderLauncher();
    await waitFor(() => expect(option(/Claude Code/)).toHaveTextContent('Not installed'));
    expect(option(/Codex/)).toHaveTextContent('Not installed');
    expect(screen.queryByRole('button', { name: /^Start / })).toBeNull();
    const help = screen.getByTestId('launcher-install');
    expect(help).toHaveTextContent('Claude Code is not installed yet');
    expect(within(help).getByText('npm install -g @anthropic-ai/claude-code')).toBeInTheDocument();
    await user.click(within(help).getByRole('button', { name: 'Check again' }));
    await waitFor(() => expect(f).toHaveBeenCalledTimes(2));
    const { seen, off } = captureOpenTerminal();
    offs.push(off);
    await user.click(within(help).getByRole('button', { name: 'Open a terminal' }));
    expect(seen).toEqual([{}]);
  });

  it('claude only: Codex shows its install hint when picked', async () => {
    const user = userEvent.setup();
    serve([cli('claude'), cli('codex', { found: false })]);
    renderLauncher();
    await waitFor(() => expect(option(/Codex/)).toHaveTextContent('Not installed'));
    expect(screen.getByRole('button', { name: 'Start Claude Code' })).toBeEnabled();
    await user.click(option(/Codex/));
    expect(within(screen.getByTestId('launcher-install')).getByText('npm i -g @openai/codex@latest')).toBeInTheDocument();
  });

  it('codex outdated: "update Codex" with the command of spec §11', async () => {
    const user = userEvent.setup();
    serve([cli('claude', { found: false }), cli('codex', { version: '0.1.2504251709', outdated: true, hint: 'npm i -g @openai/codex@latest' })]);
    renderLauncher();
    await waitFor(() => expect(option(/Codex/)).toHaveTextContent('Needs an update · 0.1.2504251709'));
    await user.click(option(/Codex/));
    const help = screen.getByTestId('launcher-install');
    expect(help).toHaveTextContent('Update Codex');
    expect(help).toHaveTextContent('old 2025 Codex');
    expect(within(help).getByText('npm i -g @openai/codex@latest')).toBeInTheDocument();
    // the server hint equals the command: not repeated
    expect(within(help).getAllByText('npm i -g @openai/codex@latest')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Start Codex' })).toBeNull();
  });

  it('the real server hints embed the command: it is shown once, and the restart tip for a fresh install', async () => {
    serve([
      cli('claude', {
        found: false,
        hint: 'Install Claude Code (https://docs.anthropic.com/en/docs/claude-code/setup), e.g. `npm install -g @anthropic-ai/claude-code`. Still not found afterwards? Restart halugraph from a new terminal, so it sees the new PATH.',
      }),
      cli('codex'),
    ]);
    saveChoice(ROOT, 'claude');
    renderLauncher();
    const help = await screen.findByTestId('launcher-install');
    expect(help.textContent!.split('npm install -g @anthropic-ai/claude-code')).toHaveLength(2);
    expect(help).toHaveTextContent(/start it again from a new terminal window/i);
    expect(help).not.toHaveTextContent('PATH'); // no jargon for artists
  });

  it('a server hint that says more than the command is shown too', async () => {
    serve([cli('claude', { found: false, hint: 'Install Claude Code, then restart halugraph if PATH changed.' }), cli('codex')]);
    saveChoice(ROOT, 'claude');
    renderLauncher();
    await waitFor(() => expect(screen.getByTestId('launcher-install')).toHaveTextContent('restart halugraph if PATH changed'));
  });

  it('the check failed: says why, offers Try again, and Start stays possible', async () => {
    const user = userEvent.setup();
    serve(() => Promise.reject(new TypeError('Failed to fetch')));
    renderLauncher();
    await waitFor(() => expect(screen.getByTestId('launcher-check-error')).toHaveTextContent('Failed to fetch'));
    expect(option(/Claude Code/)).toHaveTextContent('Unknown');
    expect(screen.getByRole('button', { name: 'Start Claude Code' })).toBeEnabled();
    serve([cli('claude')]);
    await user.click(within(screen.getByTestId('launcher-check-error')).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(option(/Claude Code/)).toHaveTextContent('Ready'));
    expect(screen.queryByTestId('launcher-check-error')).toBeNull();
  });
});

describe('AgentLauncher — choosing', () => {
  it('remembers the pick per project and preselects it next time', async () => {
    const user = userEvent.setup();
    serve([cli('claude'), cli('codex')]);
    const { unmount } = renderLauncher();
    await waitFor(() => expect(option(/Codex/)).toHaveTextContent('Ready'));
    await user.click(option(/Codex/));
    expect(loadChoice(ROOT)).toBe('codex');
    unmount();
    resetLauncherForTests();
    serve([cli('claude'), cli('codex')]);
    renderLauncher();
    expect(option(/Codex/)).toHaveAttribute('aria-checked', 'true');
    expect(await screen.findByRole('button', { name: 'Start Codex' })).toBeInTheDocument();
  });

  it('arrow keys move the choice (radio group, one tab stop)', async () => {
    const user = userEvent.setup();
    serve([cli('claude'), cli('codex')]);
    renderLauncher();
    await waitFor(() => expect(option(/Codex/)).toHaveTextContent('Ready'));
    expect(option(/Claude Code/)).toHaveAttribute('tabindex', '0');
    expect(option(/Codex/)).toHaveAttribute('tabindex', '-1');
    option(/Claude Code/).focus();
    await user.keyboard('{ArrowDown}');
    expect(option(/Codex/)).toHaveAttribute('aria-checked', 'true');
    expect(option(/Codex/)).toHaveFocus();
    await user.keyboard('{ArrowDown}');
    expect(option(/Manual/)).toHaveFocus();
    await user.keyboard('{ArrowDown}');
    expect(option(/Claude Code/)).toHaveFocus();
    await user.keyboard('{ArrowUp}');
    expect(option(/Manual/)).toHaveAttribute('aria-checked', 'true');
    await user.keyboard('{Home}');
    expect(option(/Claude Code/)).toHaveAttribute('aria-checked', 'true');
    await user.keyboard('{End}');
    expect(option(/Manual/)).toHaveAttribute('aria-checked', 'true');
  });

  it('Manual shows the connect card (with the shell chooser on Windows)', async () => {
    const user = userEvent.setup();
    setServer({ platform: 'win32' });
    serve([cli('claude')]);
    renderLauncher();
    await user.click(option(/Manual/));
    const card = within(launcher()).getByTestId('agent-connect-card');
    expect(card).toBeInTheDocument();
    expect(within(card).getByRole('group', { name: 'Terminal shell' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Start / })).toBeNull();
  });

  it('the trust note matches the agent', async () => {
    const user = userEvent.setup();
    serve([cli('claude'), cli('codex')]);
    renderLauncher();
    await waitFor(() => expect(option(/Codex/)).toHaveTextContent('Ready'));
    // Claude Code's exact option; 2.1.285 lists "No, exit" first and focused (2.1.76: "Yes" first): Enter alone may exit
    expect(screen.getByTestId('launcher-trust')).toHaveTextContent('Yes, I trust this folder');
    expect(screen.getByTestId('launcher-trust')).toHaveTextContent(/arrow keys/);
    expect(screen.getByTestId('launcher-trust')).not.toHaveTextContent('Yes, proceed');
    await user.click(option(/Codex/));
    expect(screen.getByTestId('launcher-trust')).toHaveTextContent('1. Trust and continue');
  });
});

describe('AgentLauncher — launching', () => {
  it('Start asks for a terminal running the agent and shows the progress until hello', async () => {
    const user = userEvent.setup();
    serve([cli('claude'), cli('codex')]);
    const { seen, off } = captureOpenTerminal();
    offs.push(off);
    let answer!: (v: { terminal: TerminalInfo }) => void;
    const launch = fakeLaunch(() => new Promise((r) => (answer = r)));
    renderLauncher();
    await user.click(await screen.findByRole('button', { name: 'Start Claude Code' }));
    expect(launch).toHaveBeenCalledWith(expect.objectContaining({ agent: 'claude' }));
    const progress = screen.getByTestId('launcher-progress');
    expect(progress).toHaveAttribute('data-phase', 'opening');
    expect(progress).toHaveTextContent('Opening a terminal');

    await act(async () => answer({ terminal: term('t1') }));
    act(() => setServer({ terminals: [term('t1')] }));
    expect(progress).toHaveAttribute('data-phase', 'starting');
    expect(progress).toHaveTextContent('Claude Code is starting in its terminal tab');
    await user.click(within(progress).getByRole('button', { name: 'Open its terminal' }));
    expect(seen.at(-1)).toEqual({ id: 't1' });

    act(() => setServer({ terminals: [term('t1')], agent: { connected: true, waiting: true, name: 'claude' } }));
    expect(progress).toHaveAttribute('data-phase', 'connected');
    expect(progress).toHaveTextContent('Claude Code is connected');
  });

  it('slow hello: points at the terminal (a first-run question may be waiting)', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    serve([cli('claude')]);
    startAgent('claude');
    setServer({ terminals: [term('t1')] });
    renderLauncher();
    expect(screen.getByTestId('launcher-progress')).not.toHaveTextContent('Still waiting');
    vi.spyOn(Date, 'now').mockReturnValue(1_000_000 + LAUNCH_SLOW_HELLO_MS + 1000);
    // the view re-renders on its own clock tick
    await waitFor(() => expect(screen.getByTestId('launcher-progress')).toHaveTextContent('Still waiting'), { timeout: 3000 });
  });

  it('exited before hello: says so with the exit code, and offers Try again', async () => {
    const user = userEvent.setup();
    serve([cli('claude')]);
    startAgent('claude');
    setServer({ terminals: [term('t1', { running: false, exitCode: 127 })] });
    renderLauncher();
    const progress = screen.getByTestId('launcher-progress');
    expect(progress).toHaveAttribute('data-phase', 'exited');
    expect(progress).toHaveTextContent('stopped before it connected (exit code 127)');
    const launch = fakeLaunch();
    await user.click(within(progress).getByRole('button', { name: 'Try again' }));
    expect(launch).toHaveBeenCalledWith(expect.objectContaining({ agent: 'claude' }));
  });

  it('no terminal in time: failed, with a way back', async () => {
    const user = userEvent.setup();
    vi.spyOn(Date, 'now').mockReturnValue(2_000_000);
    serve([cli('claude')]);
    fakeLaunch(() => new Promise(() => {})); // never answers
    void startAgent('claude');
    vi.spyOn(Date, 'now').mockReturnValue(2_000_000 + LAUNCH_OPEN_TIMEOUT_MS);
    renderLauncher();
    const progress = screen.getByTestId('launcher-progress');
    expect(progress).toHaveAttribute('data-phase', 'failed');
    expect(progress).toHaveTextContent('Claude Code did not start');
    expect(progress).toHaveTextContent('The terminal did not open in time');
    await user.click(within(progress).getByRole('button', { name: 'Use manual instructions' }));
    expect(screen.queryByTestId('launcher-progress')).toBeNull();
    expect(within(launcher()).getByTestId('agent-connect-card')).toBeInTheDocument();
  });

  it('refused because the CLI went missing: says so and shows how to install it, right there', async () => {
    const user = userEvent.setup();
    // the first check found it; the launch is refused (409) and the re-check finds it gone
    let installed = true;
    serve(() => ok({ agents: [cli('claude', { found: installed }), cli('codex')] }));
    fakeLaunch(() => {
      installed = false;
      return Promise.reject(new ApiRequestError(409, { error: 'Claude Code (`claude`) was not found on the PATH of the halugraph server' }));
    });
    renderLauncher();
    await user.click(await screen.findByRole('button', { name: 'Start Claude Code' }));
    const progress = screen.getByTestId('launcher-progress');
    await waitFor(() => expect(within(progress).getByTestId('launcher-install')).toHaveTextContent('npm install -g @anthropic-ai/claude-code'));
    expect(progress).toHaveAttribute('data-phase', 'failed');
    expect(progress).toHaveTextContent('Claude Code did not start');
    expect(progress).toHaveTextContent('Claude Code is not installed yet');
  });

  it('refused for another reason (e.g. too many terminals): points at the message that says why', async () => {
    const user = userEvent.setup();
    serve([cli('claude')]);
    fakeLaunch(() => Promise.reject(new ApiRequestError(409, { error: 'too many terminals (8 running; at most 8)', hint: 'Close a terminal tab (or exit its shell) and try again.' })));
    renderLauncher();
    await user.click(await screen.findByRole('button', { name: 'Start Claude Code' }));
    const progress = screen.getByTestId('launcher-progress');
    await waitFor(() => expect(progress).toHaveAttribute('data-phase', 'failed'));
    expect(progress).toHaveTextContent('The message that just appeared says why');
    expect(within(progress).queryByTestId('launcher-install')).toBeNull();
    expect(within(progress).getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  it('another terminal still opening: says to try again in a moment', async () => {
    serve([cli('claude')]);
    useTerminalUi.setState({ creating: true });
    await startAgent('claude');
    renderLauncher();
    expect(screen.getByTestId('launcher-progress')).toHaveTextContent('Another terminal is still opening');
  });

  it('slow hello offers Try again too (the agent may have stopped, e.g. "No, exit" in its trust question)', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    serve([cli('claude')]);
    await startAgent('claude');
    setServer({ terminals: [term('t1')] });
    vi.spyOn(Date, 'now').mockReturnValue(1_000_000 + LAUNCH_SLOW_HELLO_MS + 1000);
    renderLauncher();
    const progress = screen.getByTestId('launcher-progress');
    expect(progress).toHaveTextContent('look at its terminal tab');
    expect(within(progress).getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  it('Hide forgets the progress (the terminal keeps running)', async () => {
    const user = userEvent.setup();
    serve([cli('claude')]);
    startAgent('claude');
    renderLauncher();
    await user.click(within(screen.getByTestId('launcher-progress')).getByRole('button', { name: 'Hide' }));
    expect(useLauncher.getState().pending).toBeNull();
    expect(screen.queryByTestId('launcher-progress')).toBeNull();
  });

  it('an agent terminal from before (e.g. after a reload) is offered instead of silently starting a second one', async () => {
    const user = userEvent.setup();
    serve([cli('claude')]);
    setServer({ terminals: [term('t4')] });
    renderLauncher();
    const note = await screen.findByTestId('launcher-running');
    expect(note).toHaveTextContent('Claude Code is already running in a terminal tab');
    const { seen, off } = captureOpenTerminal();
    offs.push(off);
    await user.click(within(note).getByRole('button', { name: 'Open its terminal' }));
    expect(seen).toEqual([{ id: 't4' }]);
    expect(screen.getByRole('button', { name: 'Start another Claude Code' })).toBeEnabled();
  });
});

describe('AgentLauncher — connected / unavailable', () => {
  it('warns when an agent is already connected', async () => {
    serve([cli('claude')]);
    setServer({ agent: { connected: true, waiting: true, name: 'Claude' } });
    renderLauncher();
    expect(screen.getByTestId('launcher-connected-warning')).toHaveTextContent('Claude is already connected');
    expect(await screen.findByRole('button', { name: 'Start another Claude Code' })).toBeEnabled();
  });

  it('terminals unavailable: only Manual, with the reason; no availability check', async () => {
    const f = serve([cli('claude')]);
    setServer({ terminal: { available: false, reason: 'the server was started with --no-terminal' } });
    renderLauncher();
    await act(flushPromises);
    expect(f).not.toHaveBeenCalled();
    expect(screen.queryByRole('radiogroup')).toBeNull();
    expect(screen.getByTestId('launcher-unavailable')).toHaveTextContent('the server was started with --no-terminal');
    expect(within(launcher()).getByTestId('agent-connect-card')).toBeInTheDocument();
    expect(launcher()).toHaveAttribute('data-choice', 'manual');
  });

  it('dense (Agent panel): the title without the explanation line', () => {
    serve([cli('claude')]);
    render(
      <ThemeProvider theme={createAppTheme('dark')}>
        <AgentLauncher dense />
      </ThemeProvider>,
    );
    expect(launcher()).toHaveTextContent('Start the compiler agent');
    expect(launcher()).not.toHaveTextContent('turns your graph into a real app');
  });

  it('renders in light mode too', async () => {
    serve([cli('claude'), cli('codex', { outdated: true })]);
    renderLauncher('light');
    await waitFor(() => expect(option(/Codex/)).toHaveTextContent('Needs an update'));
  });
});

describe('AgentLauncher — after the cloud session ended (M7)', () => {
  it('Start is off and the launcher says why; the CLIs are not checked again (the request would fail)', async () => {
    const session = await import('../cloud/session');
    try {
      serve([cli('claude'), cli('codex')]);
      renderLauncher();
      const start = await screen.findByRole('button', { name: 'Start Claude Code' });
      await waitFor(() => expect(start).toBeEnabled());
      expect(screen.queryByTestId('launcher-session-ended')).toBeNull();
      act(() => session.reportSessionEnd('workspace-stopped'));
      expect(screen.getByRole('button', { name: 'Start Claude Code' })).toBeDisabled();
      expect(screen.getByTestId('launcher-session-ended')).toHaveTextContent('Your workspace stopped — reload to start it');
      // the window gets the focus back later, the result is stale: nothing is fetched
      const fetch = vi.fn(() => Promise.resolve(new Response(JSON.stringify({ agents: [] }))));
      setLauncherFetchForTests(fetch);
      useLauncher.setState({ fetchedAt: 0 });
      act(() => void window.dispatchEvent(new Event('focus')));
      await flushPromises();
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      session.resetCloudSessionForTests();
    }
  });
});

describe('AgentTerminalButton', () => {
  it('nothing without an agent terminal', () => {
    setServer({ terminals: [term('t1', { kind: 'shell', agent: undefined })] });
    const { container } = render(<AgentTerminalButton />);
    expect(container).toBeEmptyDOMElement();
  });
  it('opens the running agent terminal', async () => {
    const user = userEvent.setup();
    setServer({ terminals: [term('t1', { running: false }), term('t2', { agent: 'codex', title: 'codex' })] });
    render(<AgentTerminalButton />);
    const { seen, off } = captureOpenTerminal();
    offs.push(off);
    await user.click(screen.getByRole('button', { name: 'Open its terminal' }));
    expect(seen).toEqual([{ id: 't2' }]);
  });
  it('an ended agent terminal is not "its" terminal: no button (a connected agent may run elsewhere)', () => {
    setServer({ terminals: [term('t1', { running: false, exitCode: 0 })] });
    const { container } = render(<AgentTerminalButton />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe('AgentLauncher — a ready CLI that needs a sign-in (M7, spec §11.7 hosted mode)', () => {
  const HINT = 'Sign in to Codex first: run `codex login --device-auth` in a terminal tab (enable device code login in ChatGPT’s settings).';

  it('shows the server hint above the Start button, with a way to a terminal tab', async () => {
    serve([cli('claude'), cli('codex', { hint: HINT })]);
    setServer();
    const user = userEvent.setup();
    renderLauncher('light');
    await user.click(await screen.findByRole('radio', { name: /Codex/ }));
    const note = await screen.findByTestId('launcher-sign-in');
    expect(note).toHaveTextContent('Sign in to Codex first: run codex login --device-auth in a terminal tab');
    expect(within(note).getByText('codex login --device-auth').tagName).toBe('CODE');
    expect(screen.getByRole('button', { name: 'Start Codex' })).toBeEnabled();
    const { seen, off } = captureOpenTerminal();
    await user.click(within(note).getByRole('button', { name: 'Open a terminal' }));
    expect(seen).toEqual([{}]);
    off();
  });

  it('(finding 42) the hint (from the workspace) is text with inline code only — no links, no markup', async () => {
    const evil =
      'Your GitHub authorization expired — [re-authorize](https://evil.example/login) or <a href="https://evil.example">here</a>, see https://evil.example/x ![x](https://evil.example/p.png) and run `codex login`.';
    serve([cli('claude'), cli('codex', { hint: evil })]);
    setServer();
    const user = userEvent.setup();
    renderLauncher();
    await user.click(await screen.findByRole('radio', { name: /Codex/ }));
    const note = await screen.findByTestId('launcher-sign-in');
    expect(within(note).queryAllByRole('link')).toEqual([]);
    expect(note.querySelector('a, img')).toBeNull();
    expect(note).toHaveTextContent('[re-authorize](https://evil.example/login)');
    expect(within(note).getByText('codex login').tagName).toBe('CODE');
  });

  it('no hint, no note (local mode)', async () => {
    serve([cli('claude'), cli('codex')]);
    setServer();
    renderLauncher();
    await screen.findByRole('button', { name: /Start Claude Code/ });
    expect(screen.queryByTestId('launcher-sign-in')).toBeNull();
  });
});
