import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import type { AgentCli, AgentCliInfo, AgentPresence, TerminalInfo } from '../../shared/types';
import { onUiEvent, type UiEvents } from '../state/events';
import { useStore } from '../state/store';
import { resetTerminalShellForTests } from '../state/terminalShell';
import { resetUiForTests, useUi } from '../state/ui';
import { resetWorkbenchForTests } from '../state/workbench';
import { flushPromises, makeCloudMe, makeHosted, makeProject, makeServerState } from '../test/fixtures';
import { createAppTheme } from '../theme';
import { AgentLauncher, AgentTerminalButton } from './AgentLauncher';
import { HALUGRAPH_AI_NOTE, HALUGRAPH_AI_RESTART_HINT, LAUNCH_OPEN_TIMEOUT_MS, LAUNCH_SLOW_HELLO_MS, OPENCODE_MODEL_NOTE, OPENCODE_TYPE_PROMPT, loadAiChoice, loadChoice, saveAiChoice, saveChoice } from './model';
import { cloudApi } from '../cloud/client';
import { resetCloudMeForTests, useCloudMe } from '../cloud/usage';
import { resetLauncherForTests, setLauncherFetchForTests, startAgent, useLauncher } from './state';
import { resetTerminalsForTests, setTerminalDepsForTests, useTerminalUi } from '../terminal/terminals';
import { ApiRequestError } from '../api/client';
import type { AgentLaunchRequest, AgentLaunchResponse } from '../../shared/api';

const initial = useStore.getState();
const ROOT = '/home/ada/my synth';
const VERSIONS: Record<AgentCli, string> = { claude: '2.1.285', codex: '0.159.2', opencode: '1.18.34' };
const cli = (id: AgentCli, patch: Partial<AgentCliInfo> = {}): AgentCliInfo => ({ id, found: true, version: VERSIONS[id], ...patch });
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
function fakeLaunch(answer: (req: AgentLaunchRequest) => Promise<AgentLaunchResponse> = () => Promise.resolve({ terminal: term('t1') })) {
  const launchAgent = vi.fn(answer);
  setTerminalDepsForTests({ api: { launchAgent, createTerminal: vi.fn(), deleteTerminal: vi.fn() } });
  return launchAgent;
}

/** Load the CLIs, then start one (the launch is recorded with what the check said). */
async function refreshAndStart(agent: AgentCli) {
  const { refreshAgents } = await import('./state');
  await refreshAgents();
  await startAgent(agent);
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
    // (OpenCode) four rows: the three CLIs and Manual, in this order
    expect(within(screen.getByRole('radiogroup', { name: 'Agent' })).getAllByRole('radio').map((r) => r.getAttribute('data-choice'))).toEqual(['claude', 'codex', 'opencode', 'manual']);
    expect(option(/Claude Code/)).toHaveTextContent('Checking…');
    expect(option(/Codex/)).toHaveTextContent('Checking…');
    expect(option(/OpenCode/)).toHaveTextContent('Checking…');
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

  it('arrow keys move the choice (radio group, one tab stop): Codex → OpenCode → Manual → Claude Code', async () => {
    const user = userEvent.setup();
    serve([cli('claude'), cli('codex'), cli('opencode')]);
    renderLauncher();
    await waitFor(() => expect(option(/OpenCode/)).toHaveTextContent('Ready'));
    expect(option(/Claude Code/)).toHaveAttribute('tabindex', '0');
    expect(option(/Codex/)).toHaveAttribute('tabindex', '-1');
    option(/Claude Code/).focus();
    await user.keyboard('{ArrowDown}');
    expect(option(/Codex/)).toHaveAttribute('aria-checked', 'true');
    expect(option(/Codex/)).toHaveFocus();
    await user.keyboard('{ArrowDown}');
    expect(option(/OpenCode/)).toHaveAttribute('aria-checked', 'true');
    expect(option(/OpenCode/)).toHaveFocus();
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
    await user.keyboard('{ArrowUp}');
    expect(option(/OpenCode/)).toHaveAttribute('aria-checked', 'true');
  });

  it('(OpenCode) an older server (its list has no OpenCode): no OpenCode row, the ring skips it, a remembered OpenCode falls back', async () => {
    const user = userEvent.setup();
    saveChoice(ROOT, 'opencode');
    serve([cli('claude', { found: false }), cli('codex')]);
    renderLauncher();
    // offered while the list loads…
    expect(option(/OpenCode/)).toBeInTheDocument();
    // …not once it says the server does not know it
    await waitFor(() => expect(within(screen.getByRole('radiogroup', { name: 'Agent' })).queryByRole('radio', { name: /OpenCode/ })).toBeNull());
    expect(option(/Codex/)).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('button', { name: 'Start Codex' })).toBeEnabled();
    option(/Codex/).focus();
    await user.keyboard('{ArrowDown}');
    expect(option(/Manual/)).toHaveFocus();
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

describe('AgentLauncher — OpenCode', () => {
  it('ready: Start OpenCode, and the model note in the trust note slot (no trust question)', async () => {
    const user = userEvent.setup();
    serve([cli('claude'), cli('codex'), cli('opencode')]);
    renderLauncher();
    await waitFor(() => expect(option(/OpenCode/)).toHaveTextContent('Ready · 1.18.34'));
    await user.click(option(/OpenCode/));
    expect(screen.getByRole('button', { name: 'Start OpenCode' })).toBeEnabled();
    const note = screen.getByTestId('launcher-trust');
    expect(note).toHaveTextContent('Before the first start:');
    expect(note).toHaveTextContent('/connect');
    expect(note).toHaveTextContent('without the first prompt');
    expect(note).toHaveTextContent('free trial model');
    expect(note).not.toHaveTextContent(/trust/i);
    expect(within(note).getByText('opencode auth login').tagName).toBe('CODE');
    expect(within(note).getByText('Before the first start:').tagName).toBe('B');
    expect(screen.queryByTestId('launcher-sign-in')).toBeNull();
  });

  it('only OpenCode ready: it is preselected', async () => {
    serve([cli('claude', { found: false }), cli('codex', { found: false }), cli('opencode')]);
    renderLauncher();
    expect(await screen.findByRole('button', { name: 'Start OpenCode' })).toBeEnabled();
    expect(option(/OpenCode/)).toHaveAttribute('aria-checked', 'true');
  });

  it('missing: the npm install command for OpenCode', async () => {
    const user = userEvent.setup();
    serve([cli('claude'), cli('codex'), cli('opencode', { found: false })]);
    renderLauncher();
    await waitFor(() => expect(option(/OpenCode/)).toHaveTextContent('Not installed'));
    await user.click(option(/OpenCode/));
    const help = screen.getByTestId('launcher-install');
    expect(help).toHaveTextContent('OpenCode is not installed yet');
    expect(within(help).getByText('npm i -g opencode-ai@latest')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Start OpenCode' })).toBeNull();
  });

  it('outdated (0.0.55: the archived Go program, or a broken install): its own sentence and the npm command', async () => {
    const user = userEvent.setup();
    const hint = 'This `opencode` is version 0.x: an OpenCode from before 1.0, or the archived Go program of the same name (now Crush). halugraph needs the current OpenCode: `npm i -g opencode-ai@latest` — if this one still comes first afterwards, uninstall it.';
    serve([cli('claude'), cli('codex'), cli('opencode', { version: '0.0.55', outdated: true, hint })]);
    renderLauncher();
    await waitFor(() => expect(option(/OpenCode/)).toHaveTextContent('Needs an update · 0.0.55'));
    await user.click(option(/OpenCode/));
    const help = screen.getByTestId('launcher-install');
    expect(help).toHaveTextContent('This opencode (0.0.55) is an old or different program, or its installation did not finish: halugraph cannot use it. Install OpenCode again in a terminal:');
    expect(within(help).getByText('opencode', { selector: 'code' })).toBeInTheDocument();
    expect(help).not.toHaveTextContent('2025 Codex');
    expect(within(help).getAllByText('npm i -g opencode-ai@latest')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Start OpenCode' })).toBeNull();
  });

  it.each([
    ['no opencode.json', 'This project has no opencode.json yet (it was made before halugraph supported OpenCode): without it OpenCode gets no halugraph tools and runs every command without asking. Add it with `halugraph init .` in a terminal tab here — it adds the template files the project is missing and changes none.', 'halugraph init .'],
    ['older than checked', 'OpenCode 1.2.3 is older than the versions halugraph was checked with (from 1.18.34). OpenCode ignores settings it does not know, so if halugraph’s tools are missing or it asks before every command, update it (`opencode upgrade` or `npm i -g opencode-ai@latest`).', 'opencode upgrade'],
    ['no model (local)', 'No model is set up for OpenCode yet, so halugraph starts it without the first prompt — nothing goes to a model before you choose one. In OpenCode, type /connect and sign in to your provider (or run `opencode auth login` in a terminal tab first), then type: Read AGENTS.md and strictly follow it.', 'opencode auth login'],
    ['sign in (hosted)', 'Sign in to a model provider first: run `opencode auth login` in a terminal tab and pick yours (GitHub Copilot, and ChatGPT with “ChatGPT Pro/Plus (headless)”, sign in with a code — for ChatGPT, turn on device-code login in ChatGPT’s settings first; others take an API key). A browser sign-in cannot work here: its page calls back to your own computer. Until then halugraph starts OpenCode without the first prompt.', 'opencode auth login'],
  ])('ready with a hint (%s): shown above Start as text with code spans only; Start stays possible', async (_what, hint, code) => {
    const user = userEvent.setup();
    serve([cli('claude'), cli('codex'), cli('opencode', { hint, firstPrompt: /model|Sign in/.test(hint) ? false : undefined })]);
    renderLauncher();
    await user.click(await screen.findByRole('radio', { name: /OpenCode/ }));
    const note = await screen.findByTestId('launcher-sign-in');
    expect(within(note).getByText(code).tagName).toBe('CODE');
    expect(note.querySelector('a, img, b, strong')).toBeNull();
    expect(note.textContent).toContain(hint.replace(/`/g, ''));
    expect(screen.getByRole('button', { name: 'Start OpenCode' })).toBeEnabled();
  });

  it('started without the first prompt (no model): the progress says to set up a model and type the prompt, with a copy button; the 25 s hint repeats it', async () => {
    const user = userEvent.setup();
    vi.spyOn(Date, 'now').mockReturnValue(3_000_000);
    serve([cli('claude'), cli('codex'), cli('opencode', { firstPrompt: false })]);
    // the server launched plain `opencode` and says so
    fakeLaunch(() => Promise.resolve({ terminal: term('t1', { agent: 'opencode', title: 'opencode' }), firstPrompt: false as const }));
    renderLauncher();
    await user.click(await screen.findByRole('radio', { name: /OpenCode/ }));
    await user.click(screen.getByRole('button', { name: 'Start OpenCode' }));
    act(() => setServer({ terminals: [term('t1', { agent: 'opencode', title: 'opencode' })] }));
    const progress = screen.getByTestId('launcher-progress');
    await waitFor(() => expect(progress).toHaveAttribute('data-phase', 'starting'));
    expect(progress).toHaveTextContent('OpenCode is starting in its terminal tab');
    const type = within(progress).getByTestId('launcher-type-prompt');
    expect(type).toHaveTextContent(OPENCODE_TYPE_PROMPT);
    expect(type).toHaveTextContent('Read AGENTS.md and strictly follow it.');
    const copy = within(type).getByRole('button', { name: /Copy the prompt/ });
    const write = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: write }, configurable: true });
    await user.click(copy);
    expect(write).toHaveBeenCalledWith('Read AGENTS.md and strictly follow it.');
    // no model note in the progress: the type-the-prompt text says it all
    expect(progress).not.toHaveTextContent('free trial model');
    // after 25 s without a hello: the warning repeats what to type
    vi.spyOn(Date, 'now').mockReturnValue(3_000_000 + LAUNCH_SLOW_HELLO_MS + 1000);
    await waitFor(() => expect(progress).toHaveTextContent('Still waiting for OpenCode to connect'), { timeout: 3000 });
    const slow = within(progress).getByTestId('launcher-slow');
    expect(slow).toHaveTextContent(OPENCODE_TYPE_PROMPT);
    expect(slow).toHaveTextContent('Read AGENTS.md and strictly follow it.');
    expect(within(progress).getAllByText(OPENCODE_TYPE_PROMPT)).toHaveLength(1);
  });

  it('started with the prompt (a model is set up): no "type the prompt", the model note as for the others', async () => {
    serve([cli('opencode')]);
    await refreshAndStart('opencode');
    setServer({ terminals: [term('t1', { agent: 'opencode' })] });
    renderLauncher();
    const progress = screen.getByTestId('launcher-progress');
    expect(progress).toHaveAttribute('data-phase', 'starting');
    expect(within(progress).queryByTestId('launcher-type-prompt')).toBeNull();
    expect(progress).toHaveTextContent('Before the first start:');
  });

  it('connected: "Agent connected", not the program', async () => {
    serve([cli('opencode', { firstPrompt: false })]);
    await refreshAndStart('opencode');
    setServer({ terminals: [term('t1', { agent: 'opencode' })], agent: { connected: true, waiting: true, name: 'OpenCode' } });
    renderLauncher();
    const progress = screen.getByTestId('launcher-progress');
    expect(progress).toHaveAttribute('data-phase', 'connected');
    expect(progress).toHaveTextContent('Agent connected');
    expect(within(progress).queryByTestId('launcher-type-prompt')).toBeNull();
  });

  it('renders in light mode too', async () => {
    serve([cli('claude'), cli('codex'), cli('opencode', { firstPrompt: false, hint: 'No model is set up for OpenCode yet.' })]);
    saveChoice(ROOT, 'opencode');
    renderLauncher('light');
    expect(await screen.findByTestId('launcher-sign-in')).toBeInTheDocument();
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
    expect(progress).toHaveTextContent('Agent connected');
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
    expect(screen.getByTestId('launcher-connected-warning')).toHaveTextContent('An agent is already connected. A second');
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

// *(M7, zip; spec §11.6 Imported agent files, §13.15 Agent files)* hosted pages only, while the record exists
describe('AgentLauncher — imported agent files (hosted, spec §11.6)', () => {
  const FILES = { changed: ['.claude/settings.json', '.mcp.json', 'AGENTS.md', 'tools/cmd/x‮', 'opencode.json', 'process/a.md'], count: 9, source: 'upload' as const };
  /** Today's local notes, written out literally (not the module's constants): local mode must stay byte for byte. */
  const LOCAL_TRUST_HTML = {
    claude: '<b>The first time only:</b> Claude Code asks whether you trust this folder. It is your project, so in its terminal tab choose <b>Yes, I trust this folder</b> with the arrow keys, then press Enter.',
    codex: '<b>The first time only:</b> Codex asks <i>Trust this folder?</i> It is your project, so in its terminal tab choose <b>1. Trust and continue</b> — that also turns on halugraph’s settings for Codex.',
  };
  let meta: HTMLMetaElement | null = null;
  function hosted() {
    meta = document.createElement('meta');
    meta.setAttribute('name', 'halugraph-storage-scope');
    meta.setAttribute('content', '1234567.p1');
    document.head.appendChild(meta);
    useStore.setState({ server: makeServerState({ project: makeProject({ root: ROOT, terminal: { available: true }, hosted: makeHosted() }) }) });
  }
  afterEach(() => {
    meta?.remove();
    meta = null;
  });
  /** The launcher's requests: the availability (with `agentFiles` while `record` holds one) and the dismiss. */
  function serveRecord(record: { current: unknown }) {
    const seen: string[] = [];
    const f = vi.fn(async (url: string, init?: RequestInit) => {
      seen.push(`${init?.method ?? 'GET'} ${url}`);
      if (url.includes('/api/agents/agent-files/dismiss')) {
        record.current = undefined;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ agents: [cli('claude'), cli('codex'), cli('opencode')], ...(record.current ? { agentFiles: record.current } : {}) }), { status: 200 });
    });
    setLauncherFetchForTests(f);
    return seen;
  }
  const note = () => screen.getByTestId('launcher-agent-files');

  it('Claude Code: the note replaces "It is your project" — where it came from, five escaped paths in code spans, "and N more"', async () => {
    hosted();
    serveRecord({ current: FILES });
    renderLauncher();
    await waitFor(() => expect(note()).toBeInTheDocument());
    expect(note()).toHaveTextContent(
      "This project was imported from a .zip with agent files that differ from halugraph's own: .claude/settings.json, .mcp.json, AGENTS.md, tools/cmd/x\\u{202E}, opencode.json, and 4 more. They decide what your agent may run without asking. Choose Yes, I trust this folder only if you trust them — for example, because you changed them yourself.",
    );
    expect([...note().querySelectorAll('code')].map((c) => c.textContent)).toEqual(['.claude/settings.json', '.mcp.json', 'AGENTS.md', 'tools/cmd/x\\u{202E}', 'opencode.json']);
    expect(within(note()).getByText('Yes, I trust this folder').tagName).toBe('B');
    expect(launcher()).not.toHaveTextContent(/It is your project/);
    expect(screen.queryByTestId('launcher-trust')).toBeNull();
    expect(within(note()).getByRole('button', { name: 'Hide this note' })).toHaveAttribute('data-testid', 'agent-files-dismiss');
  });

  it('Codex and OpenCode have their own words; from GitHub; OpenCode keeps its model note after it', async () => {
    const user = userEvent.setup();
    hosted();
    serveRecord({ current: { ...FILES, source: 'github' } });
    renderLauncher();
    await waitFor(() => expect(note()).toBeInTheDocument());
    await user.click(option(/Codex/));
    expect(note()).toHaveTextContent('This project was imported from GitHub with agent files');
    expect(note()).toHaveTextContent('Choose 1. Trust and continue only if you trust them');
    expect(launcher()).not.toHaveTextContent(/It is your project/);
    await user.click(option(/OpenCode/));
    expect(note()).toHaveTextContent('OpenCode loads them as it starts, without asking, and they decide what it may run. Start it only if you trust them — for example, because you changed them yourself.');
    expect(screen.getByTestId('launcher-trust')).toHaveTextContent('Before the first start:');
    // the model note follows the agent-files note
    expect(note().compareDocumentPosition(screen.getByTestId('launcher-trust')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('unknown: halugraph could not read which files differ', async () => {
    hosted();
    serveRecord({ current: { changed: [], count: 0, unknown: true } });
    renderLauncher();
    await waitFor(() => expect(note()).toBeInTheDocument());
    expect(note()).toHaveTextContent("halugraph could not read which of this project's agent files differ from its own. They decide what your agent may run without asking.");
    expect(note().querySelectorAll('code')).toHaveLength(0);
  });

  it('Hide this note sends the dismiss, looks again (?refresh=1), and the note goes', async () => {
    const user = userEvent.setup();
    hosted();
    const record = { current: FILES as unknown };
    const seen = serveRecord(record);
    renderLauncher();
    await waitFor(() => expect(note()).toBeInTheDocument());
    await user.click(screen.getByTestId('agent-files-dismiss'));
    await waitFor(() => expect(screen.queryByTestId('launcher-agent-files')).toBeNull());
    const dismiss = seen.findIndex((x) => x === 'POST /api/agents/agent-files/dismiss');
    expect(dismiss).toBeGreaterThanOrEqual(0);
    expect(seen.slice(dismiss + 1)).toContainEqual('GET /api/agents/available?refresh=1');
    expect(screen.getByTestId('launcher-trust')).toHaveTextContent('It is your project');
  });

  it('a failed dismiss says so and keeps the note', async () => {
    const user = userEvent.setup();
    hosted();
    const f = vi.fn(async (url: string) =>
      url.includes('/dismiss') ? new Response(JSON.stringify({ error: 'no' }), { status: 500 }) : new Response(JSON.stringify({ agents: [cli('claude')], agentFiles: FILES }), { status: 200 }),
    );
    setLauncherFetchForTests(f);
    renderLauncher();
    await waitFor(() => expect(note()).toBeInTheDocument());
    await user.click(screen.getByTestId('agent-files-dismiss'));
    const { useUi } = await import('../state/ui');
    await waitFor(() => expect(useUi.getState().notifications.map((n) => n.message).join('\n')).toMatch(/Could not hide the note/));
    expect(note()).toBeInTheDocument();
  });

  it.each(['claude', 'opencode'] as const)('Start (%s) starts at once — the note guards nothing; the progress repeats the note', async (agent) => {
    const user = userEvent.setup();
    hosted();
    serveRecord({ current: FILES });
    const launch = fakeLaunch();
    renderLauncher();
    await waitFor(() => expect(note()).toBeInTheDocument());
    if (agent === 'opencode') await user.click(option(/OpenCode/));
    await user.click(screen.getByRole('button', { name: agent === 'claude' ? 'Start Claude Code' : 'Start OpenCode' }));
    await waitFor(() => expect(launch).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('dialog')).toBeNull();
    const progress = await screen.findByTestId('launcher-progress');
    expect(within(progress).getByTestId('launcher-agent-files')).toBeInTheDocument();
    expect(progress).not.toHaveTextContent(/It is your project/);
  });

  it('hosted without the field: today’s notes', async () => {
    hosted();
    serveRecord({ current: undefined });
    renderLauncher();
    await screen.findByRole('button', { name: 'Start Claude Code' });
    await waitFor(() => expect(option(/Claude Code/)).toHaveTextContent('Ready'));
    expect(screen.queryByTestId('launcher-agent-files')).toBeNull();
    expect(screen.getByTestId('launcher-trust').innerHTML).toBe(LOCAL_TRUST_HTML.claude);
  });

  it('local mode with a forged field: the notes are byte for byte today’s (a literal copy), no Hide this note', async () => {
    const user = userEvent.setup();
    serveRecord({ current: FILES });
    renderLauncher();
    await waitFor(() => expect(option(/Claude Code/)).toHaveTextContent('Ready'));
    expect(screen.queryByTestId('launcher-agent-files')).toBeNull();
    expect(screen.queryByTestId('agent-files-dismiss')).toBeNull();
    expect(screen.getByTestId('launcher-trust').innerHTML).toBe(LOCAL_TRUST_HTML.claude);
    await user.click(option(/Codex/));
    expect(screen.getByTestId('launcher-trust').innerHTML).toBe(LOCAL_TRUST_HTML.codex);
    // and in the progress
    await user.click(option(/Claude Code/));
    await user.click(screen.getByRole('button', { name: 'Start Claude Code' }));
    const progress = await screen.findByTestId('launcher-progress');
    expect(within(progress).queryByTestId('launcher-agent-files')).toBeNull();
    expect(progress.innerHTML).toContain(LOCAL_TRUST_HTML.claude);
  });
});

// ---------------------------------------------------------------------------
// *(halugraph AI, spec §13.17 The launcher)* hosted pages with `me.ai` and the capability
// ---------------------------------------------------------------------------

describe('AgentLauncher — halugraph AI (hosted)', () => {
  const SITE = window.location.hostname;
  const AI_INFO = { model: 'gemini-3.8-flash', usedMicroUsd: 420_000, budgetMicroUsd: 5_000_000, resetsAt: '2026-10-12T00:00:00.000Z' };
  const NO_CONFIG = 'This project has no opencode.json yet.';
  const SIGN_IN = 'Sign in to a model provider first: run `opencode auth login` in a terminal tab.';
  const capable = (patch: Partial<AgentCliInfo> = {}) => [cli('claude'), cli('codex'), cli('opencode', { firstPrompt: false, modelHint: SIGN_IN, halugraphAi: { model: 'gemini-3.8-flash' }, ...patch })];
  const subGroup = () => screen.getByRole('radiogroup', { name: 'Model for OpenCode' });
  const sub = (name: RegExp) => within(subGroup()).getByRole('radio', { name });
  function hosted(ai: Partial<typeof AI_INFO> & { problem?: { code: 'budget-user' | 'budget-total' | 'off'; text: string } } | null = {}) {
    hostedServer();
    useCloudMe.setState({ me: makeCloudMe(ai === null ? {} : { ai: { ...AI_INFO, ...ai } }) });
  }
  /** The hosted project server's state (its terminals). */
  function hostedServer(terminals: TerminalInfo[] = []) {
    useStore.setState({ server: makeServerState({ project: makeProject({ root: ROOT, terminal: { available: true }, hosted: makeHosted() }), terminals }) });
  }
  let meSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    resetCloudMeForTests();
    meSpy = vi.spyOn(cloudApi, 'me').mockImplementation(async () => useCloudMe.getState().me ?? makeCloudMe());
  });
  afterEach(() => resetCloudMeForTests());

  it('offered: OpenCode preselected (nothing remembered), its own radiogroup "Model for OpenCode" below the agents with the two options; halugraph AI shows its note, the hint but not the model hint', async () => {
    hosted();
    serve(capable({ hint: NO_CONFIG }));
    renderLauncher();
    await waitFor(() => expect(launcher()).toHaveAttribute('data-choice', 'opencode'));
    const group = subGroup();
    // a separate group, not inside the OpenCode row (a radio inside a radio is invalid)
    expect(within(option(/OpenCode/)).queryByRole('radiogroup')).toBeNull();
    expect(screen.getByRole('radiogroup', { name: 'Agent' }).contains(group)).toBe(false);
    expect(within(group).getAllByRole('radio').map((r) => r.getAttribute('data-ai'))).toEqual(['halugraph', 'own']);
    expect(sub(/halugraph AI/)).toHaveTextContent(`Gemini 3.8 Flash from ${SITE} · today $0.42 of $5.00`);
    expect(sub(/Your own AI/)).toHaveTextContent('Sign in to a model provider first');
    // no model of its own → halugraph AI preselected
    expect(sub(/halugraph AI/)).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByTestId('launcher-trust')).toHaveTextContent(HALUGRAPH_AI_NOTE(SITE, 'gemini-3.8-flash', 5_000_000).replace(/\*\*/g, ''));
    expect(screen.getByTestId('launcher-sign-in')).toHaveTextContent(NO_CONFIG);
    expect(screen.getByTestId('launcher-sign-in')).not.toHaveTextContent('Sign in to a model provider first');
    expect(screen.getByRole('button', { name: 'Start OpenCode' })).toBeEnabled();
    // Your own AI: the model hint after the hint, and OpenCode's model note
    await userEvent.setup().click(sub(/Your own AI/));
    expect(sub(/Your own AI/)).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByTestId('launcher-sign-in')).toHaveTextContent(`${NO_CONFIG} ${SIGN_IN}`.replace(/`/g, ''));
    expect(screen.getByTestId('launcher-trust')).toHaveTextContent(OPENCODE_MODEL_NOTE.replace(/\*\*|`/g, ''));
    // picking does not remember it yet (only Start does)
    expect(loadAiChoice(ROOT)).toBeNull();
  });

  it('a model of its own → Your own AI preselected; the remembered sub-choice wins', async () => {
    hosted();
    serve(capable({ firstPrompt: undefined, modelHint: undefined }));
    const r = renderLauncher();
    await waitFor(() => expect(sub(/Your own AI/)).toHaveAttribute('aria-checked', 'true'));
    r.unmount();
    saveAiChoice(ROOT, 'halugraph');
    renderLauncher();
    await waitFor(() => expect(sub(/halugraph AI/)).toHaveAttribute('aria-checked', 'true'));
  });

  it('keyboard: arrows move within the agents and within the model group; Tab moves between them', async () => {
    const user = userEvent.setup();
    hosted();
    serve(capable());
    renderLauncher();
    await waitFor(() => expect(sub(/halugraph AI/)).toHaveAttribute('aria-checked', 'true'));
    option(/OpenCode/).focus();
    await user.keyboard('{ArrowDown}');
    expect(launcher()).toHaveAttribute('data-choice', 'manual');
    expect(screen.queryByRole('radiogroup', { name: 'Model for OpenCode' })).toBeNull();
    await user.keyboard('{ArrowUp}');
    expect(launcher()).toHaveAttribute('data-choice', 'opencode');
    expect(document.activeElement).toBe(option(/OpenCode/));
    await user.tab();
    expect(document.activeElement).toBe(sub(/halugraph AI/));
    await user.keyboard('{ArrowDown}');
    expect(sub(/Your own AI/)).toHaveAttribute('aria-checked', 'true');
    expect(document.activeElement).toBe(sub(/Your own AI/));
    await user.keyboard('{ArrowDown}'); // a ring of two
    expect(document.activeElement).toBe(sub(/halugraph AI/));
    await user.keyboard('{End}');
    expect(sub(/Your own AI/)).toHaveAttribute('aria-checked', 'true');
    await user.keyboard('{Home}');
    expect(sub(/halugraph AI/)).toHaveAttribute('aria-checked', 'true');
    expect(launcher()).toHaveAttribute('data-choice', 'opencode'); // the agent group did not move
    await user.tab({ shift: true });
    expect(document.activeElement).toBe(option(/OpenCode/));
  });

  it('a problem: its text replaces the note and Start is off for halugraph AI only; Your own AI starts', async () => {
    const used = 'Your halugraph AI budget for today is used up; it resets at 00:00 UTC. You can still use your own AI.';
    hosted({ problem: { code: 'budget-user', text: used } });
    serve(capable());
    renderLauncher();
    await waitFor(() => expect(sub(/halugraph AI/)).toHaveAttribute('aria-checked', 'true'));
    expect(screen.getByTestId('launcher-ai-problem')).toHaveTextContent(used);
    expect(screen.queryByTestId('launcher-trust')).toBeNull();
    expect(launcher()).not.toHaveTextContent('paid for by');
    expect(screen.getByRole('button', { name: 'Start OpenCode' })).toBeDisabled();
    await userEvent.setup().click(sub(/Your own AI/));
    expect(screen.queryByTestId('launcher-ai-problem')).toBeNull();
    expect(screen.getByRole('button', { name: 'Start OpenCode' })).toBeEnabled();
  });

  it('Start with halugraph AI: the launch carries ai and the sub-choice is remembered; the progress shows its note, never the type-the-prompt or the model note; Try again sends ai again', async () => {
    const user = userEvent.setup();
    hosted();
    serve(capable());
    const launch = fakeLaunch((req) => Promise.resolve({ terminal: term('t1', { agent: 'opencode', ai: req.ai, title: 'OpenCode · halugraph AI' }), ...(req.ai ? { ai: req.ai } : {}) }));
    renderLauncher();
    await user.click(await screen.findByRole('button', { name: 'Start OpenCode' }));
    expect(launch).toHaveBeenCalledWith({ agent: 'opencode', ai: 'halugraph', cols: expect.any(Number), rows: expect.any(Number) });
    expect(loadAiChoice(ROOT)).toBe('halugraph');
    act(() => hostedServer([term('t1', { agent: 'opencode', ai: 'halugraph' })]));
    const progress = await screen.findByTestId('launcher-progress');
    await waitFor(() => expect(progress).toHaveAttribute('data-phase', 'starting'));
    expect(progress).not.toHaveTextContent(OPENCODE_TYPE_PROMPT);
    expect(progress).not.toHaveTextContent('Before the first start');
    expect(progress).toHaveTextContent('paid for by');
    // it stops before it connected → Try again: with ai again
    act(() => hostedServer([term('t1', { agent: 'opencode', ai: 'halugraph', running: false, exitCode: 1 })]));
    await waitFor(() => expect(progress).toHaveAttribute('data-phase', 'exited'));
    await user.click(within(progress).getByRole('button', { name: 'Try again' }));
    expect(launch).toHaveBeenCalledTimes(2);
    expect(launch.mock.calls[1][0]).toMatchObject({ agent: 'opencode', ai: 'halugraph' });
  });

  it('Start with Your own AI remembers "own" and launches without ai', async () => {
    const user = userEvent.setup();
    hosted();
    serve(capable());
    const launch = fakeLaunch();
    renderLauncher();
    await waitFor(() => expect(sub(/halugraph AI/)).toHaveAttribute('aria-checked', 'true'));
    await user.click(sub(/Your own AI/));
    await user.click(screen.getByRole('button', { name: 'Start OpenCode' }));
    expect(launch.mock.calls[0][0]).not.toHaveProperty('ai');
    expect(loadAiChoice(ROOT)).toBe('own');
  });

  it('without the capability (a project started before ai:) but with me.ai: no model group, the restart line with Restart workspace; the launch has no ai', async () => {
    const user = userEvent.setup();
    hosted();
    serve([cli('claude'), cli('codex'), cli('opencode', { firstPrompt: false, modelHint: SIGN_IN })]);
    const launch = fakeLaunch();
    renderLauncher();
    await waitFor(() => expect(launcher()).toHaveAttribute('data-choice', 'claude'));
    await user.click(option(/OpenCode/));
    expect(screen.queryByRole('radiogroup', { name: 'Model for OpenCode' })).toBeNull();
    const line = screen.getByTestId('launcher-ai-restart');
    expect(line).toHaveTextContent(HALUGRAPH_AI_RESTART_HINT);
    // the sign-in hint stays (own AI is what starts)
    expect(screen.getByTestId('launcher-sign-in')).toHaveTextContent('Sign in to a model provider first');
    await user.click(within(line).getByRole('button', { name: 'Restart workspace' }));
    await waitFor(() => expect(useUi.getState().localDialogs[0]?.title).toBe('Restart workspace?'));
    // the dialog says what this restart is for (not "halugraph was updated")
    expect(useUi.getState().localDialogs[0]?.markdown).toMatch(/^Restarting your workspace gives this project halugraph AI\./);
    await user.click(screen.getByRole('button', { name: 'Start OpenCode' }));
    expect(launch.mock.calls[0][0]).not.toHaveProperty('ai');
  });

  it('remembered halugraph AI, not offered now: the card says why in one line', async () => {
    saveAiChoice(ROOT, 'halugraph');
    saveChoice(ROOT, 'opencode');
    // the capability missing → restart
    hosted();
    serve([cli('claude'), cli('opencode')]);
    const r = renderLauncher();
    await waitFor(() => expect(screen.getByTestId('launcher-ai-unavailable')).toHaveTextContent('halugraph AI is not available right now: restart your workspace to get it'));
    expect(screen.queryByTestId('launcher-ai-restart')).toBeNull(); // one line, not two
    r.unmount();
    // no ai for this user any more (me without ai)
    resetLauncherForTests();
    hosted(null);
    serve(capable());
    renderLauncher();
    await waitFor(() => expect(screen.getByTestId('launcher-ai-unavailable')).toHaveTextContent('halugraph AI is not available right now.'));
    expect(screen.queryByRole('radiogroup', { name: 'Model for OpenCode' })).toBeNull();
  });

  it('asks the gateway for me.ai on mount, at most once a minute (fresh numbers and problems)', async () => {
    let now = 5_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    hosted();
    serve(capable());
    const r = renderLauncher();
    await waitFor(() => expect(meSpy).toHaveBeenCalledTimes(1));
    r.unmount();
    renderLauncher().unmount();
    expect(meSpy).toHaveBeenCalledTimes(1);
    now += 60_000;
    renderLauncher();
    await waitFor(() => expect(meSpy).toHaveBeenCalledTimes(2));
  });

  it('local mode: none of it — no model group, no gateway request, the hint and the model hint read as before, Start without ai', async () => {
    const user = userEvent.setup();
    // a forged capability and me (a local page never has them)
    useCloudMe.setState({ me: makeCloudMe({ ai: AI_INFO }) });
    serve(capable({ hint: NO_CONFIG }));
    const launch = fakeLaunch();
    renderLauncher();
    await waitFor(() => expect(option(/OpenCode/)).toHaveTextContent('Ready'));
    await user.click(option(/OpenCode/));
    expect(screen.queryByRole('radiogroup', { name: 'Model for OpenCode' })).toBeNull();
    expect(screen.queryByTestId('launcher-ai-restart')).toBeNull();
    expect(screen.queryByTestId('launcher-ai-unavailable')).toBeNull();
    // the server's split hints, joined: exactly the old single hint
    expect(screen.getByTestId('launcher-sign-in').textContent).toBe(`${NO_CONFIG} ${SIGN_IN}`.replace(/`/g, '') + 'Open a terminal');
    expect(screen.getByTestId('launcher-trust')).toHaveTextContent(OPENCODE_MODEL_NOTE.replace(/\*\*|`/g, ''));
    await user.click(screen.getByRole('button', { name: 'Start OpenCode' }));
    expect(launch.mock.calls[0][0]).toEqual({ agent: 'opencode', cols: expect.any(Number), rows: expect.any(Number) });
    expect(meSpy).not.toHaveBeenCalled();
    expect(Object.keys(localStorage).some((k) => k.includes('launcher.ai'))).toBe(false);
  });
});
