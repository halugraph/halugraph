import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import type { ReactElement } from 'react';
import { useStore } from '../state/store';
import { resetTerminalShellForTests, TERMINAL_SHELL_KEY } from '../state/terminalShell';
import { resetUiForTests, useUi } from '../state/ui';
import { resetWorkbenchForTests, workbench } from '../state/workbench';
import { makeProject, makeServerState } from '../test/fixtures';
import { createAppTheme } from '../theme';
import { AGENT_INSTRUCTION, AgentConnectCard } from './AgentConnectCard';

const initial = useStore.getState();
const wrap = (ui: ReactElement, mode: 'dark' | 'light' = 'dark') => render(<ThemeProvider theme={createAppTheme(mode)}>{ui}</ThemeProvider>);

const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
const execDescriptor = Object.getOwnPropertyDescriptor(document, 'execCommand');

beforeEach(() => {
  resetUiForTests();
  resetWorkbenchForTests();
  resetTerminalShellForTests();
  useStore.setState(initial, true);
  useStore.setState({ server: makeServerState({ project: makeProject({ root: '/home/ada/my synth' }) }) });
});
afterEach(() => {
  vi.restoreAllMocks();
  // tests below replace the clipboard / execCommand: put the originals back
  if (clipboardDescriptor) Object.defineProperty(navigator, 'clipboard', clipboardDescriptor);
  else Reflect.deleteProperty(navigator, 'clipboard');
  if (execDescriptor) Object.defineProperty(document, 'execCommand', execDescriptor);
  else Reflect.deleteProperty(document, 'execCommand');
});

describe('AgentConnectCard', () => {
  it('shows the three steps with the quoted project folder', () => {
    wrap(<AgentConnectCard />);
    expect(screen.getByText("cd '/home/ada/my synth'")).toBeInTheDocument();
    expect(screen.getByText('claude')).toBeInTheDocument();
    expect(screen.getByText(AGENT_INSTRUCTION)).toBeInTheDocument();
    expect(AGENT_INSTRUCTION).toBe('Read AGENTS.md and strictly follow it.');
    expect(screen.getByText(/Connect the compiler agent/)).toBeInTheDocument();
  });

  it('copies each step', async () => {
    const user = userEvent.setup();
    wrap(<AgentConnectCard />);
    await user.click(screen.getByRole('button', { name: 'Copy the cd command' }));
    await expect(navigator.clipboard.readText()).resolves.toBe("cd '/home/ada/my synth'");
    await user.click(screen.getByRole('button', { name: 'Copy the claude command' }));
    await expect(navigator.clipboard.readText()).resolves.toBe('claude');
    await user.click(screen.getByRole('button', { name: 'Copy the instruction' }));
    await expect(navigator.clipboard.readText()).resolves.toBe(AGENT_INSTRUCTION);
  });

  it('copies both terminal commands in one go', async () => {
    const user = userEvent.setup();
    wrap(<AgentConnectCard />);
    await user.click(screen.getByRole('button', { name: 'Copy both terminal commands' }));
    await expect(navigator.clipboard.readText()).resolves.toBe("cd '/home/ada/my synth' && claude");
  });

  it('uses the root prop over the store', () => {
    wrap(<AgentConnectCard root="/srv/x" />);
    expect(screen.getByText('cd /srv/x')).toBeInTheDocument();
  });

  it('falls back to a placeholder while the project is unknown', () => {
    useStore.setState({ server: null });
    wrap(<AgentConnectCard />);
    expect(screen.getByText('cd <your project folder>')).toBeInTheDocument();
  });

  it('links to the agent documentation', async () => {
    const user = userEvent.setup();
    const openDocs = vi.spyOn(workbench, 'openDocs').mockImplementation(() => {});
    wrap(<AgentConnectCard />);
    await user.click(screen.getByRole('button', { name: /How the agent works/ }));
    expect(openDocs).toHaveBeenCalledWith('agent');
  });

  it('compact variant drops the long explanation but keeps the commands', () => {
    wrap(<AgentConnectCard variant="compact" />);
    expect(screen.queryByText(/waits for work/)).toBeNull();
    expect(screen.getByText('claude')).toBeInTheDocument();
    expect(screen.getByText(AGENT_INSTRUCTION)).toBeInTheDocument();
  });

  it('renders in the light theme', () => {
    wrap(<AgentConnectCard />, 'light');
    expect(screen.getByTestId('agent-connect-card')).toBeInTheDocument();
  });

  it('has a labelled region', () => {
    wrap(<AgentConnectCard />);
    expect(screen.getByRole('region', { name: /Connect the compiler agent/ })).toBeInTheDocument();
  });

  it('*(M5)* says how to use Codex instead', () => {
    wrap(<AgentConnectCard />);
    expect(screen.getByTestId('agent-connect-codex')).toHaveTextContent('Using Codex? Run codex instead.');
  });

  it('(OpenCode) says how to use OpenCode instead, after the Codex line', () => {
    wrap(<AgentConnectCard />);
    const opencode = screen.getByTestId('agent-connect-opencode');
    // (review) by hand nothing holds the first prompt back (the launcher does, spec §11.6): set up a model first
    expect(opencode).toHaveTextContent(/^Using OpenCode\? Run opencode instead\. It needs a model first: type \/connect in it \(or run opencode auth login\) before you tell it the sentence\.$/);
    expect(within(opencode).getByText('opencode').tagName).toBe('CODE');
    expect(within(opencode).getByText('/connect').tagName).toBe('CODE');
    expect(within(opencode).getByText('opencode auth login').tagName).toBe('CODE');
    expect(screen.getByTestId('agent-connect-codex').compareDocumentPosition(opencode) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('*(M5)* embedded (inside the launcher): no frame, no title, the steps stay', async () => {
    const user = userEvent.setup();
    wrap(<AgentConnectCard embedded />);
    const card = screen.getByTestId('agent-connect-card');
    expect(card).toHaveAttribute('data-embedded', 'true');
    expect(screen.queryByText(/Connect the compiler agent/)).toBeNull();
    expect(screen.getByRole('region', { name: 'Manual instructions' })).toBe(card);
    expect(screen.getByText("cd '/home/ada/my synth'")).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Copy the claude command' }));
    await expect(navigator.clipboard.readText()).resolves.toBe('claude');
    // Copy both lives in the footer
    await user.click(screen.getByRole('button', { name: 'Copy both terminal commands' }));
    await expect(navigator.clipboard.readText()).resolves.toBe("cd '/home/ada/my synth' && claude");
  });

  it('shows no shell chooser for a POSIX server', () => {
    wrap(<AgentConnectCard />);
    expect(screen.queryByRole('group', { name: 'Terminal shell' })).toBeNull();
    expect(screen.getByTestId('agent-connect-cd')).toHaveTextContent('$');
  });
});

describe('AgentConnectCard on a Windows server', () => {
  const root = 'C:\\Users\\Ada\\my synth & 100%';
  beforeEach(() => {
    useStore.setState({ server: makeServerState({ project: makeProject({ root, platform: 'win32' }) }) });
  });

  it('offers PowerShell (default), Command Prompt and Git Bash, each correctly quoted', async () => {
    const user = userEvent.setup();
    wrap(<AgentConnectCard />);
    const group = screen.getByRole('group', { name: 'Terminal shell' });
    expect(group).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'PowerShell' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText("Set-Location -LiteralPath 'C:\\Users\\Ada\\my synth & 100%'")).toBeInTheDocument();
    expect(screen.getByTestId('agent-connect-cd')).toHaveTextContent('PS>');
    expect(screen.getByText(/running scripts is disabled/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Copy both terminal commands' }));
    await expect(navigator.clipboard.readText()).resolves.toBe("Set-Location -LiteralPath 'C:\\Users\\Ada\\my synth & 100%'; claude");

    await user.click(screen.getByRole('button', { name: 'Command Prompt (cmd)' }));
    expect(screen.getByText('cd /d "C:\\Users\\Ada\\my synth & 100"^%""')).toBeInTheDocument();
    expect(screen.getByTestId('agent-connect-cd')).toHaveTextContent('>');
    expect(screen.queryByText(/running scripts is disabled/)).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Copy both terminal commands' }));
    await expect(navigator.clipboard.readText()).resolves.toBe('cd /d "C:\\Users\\Ada\\my synth & 100"^%"" && claude');

    await user.click(screen.getByRole('button', { name: 'Git Bash' }));
    expect(screen.getByText("cd '/c/Users/Ada/my synth & 100%'")).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Copy the cd command' }));
    await expect(navigator.clipboard.readText()).resolves.toBe("cd '/c/Users/Ada/my synth & 100%'");
  });

  it('remembers the choice across cards and reloads', async () => {
    const user = userEvent.setup();
    const { unmount } = wrap(<AgentConnectCard />);
    await user.click(screen.getByRole('button', { name: 'Git Bash' }));
    expect(JSON.parse(localStorage.getItem(TERMINAL_SHELL_KEY)!)).toEqual({ windows: 'gitbash' });
    unmount();
    resetTerminalShellForTests(); // a reload reads storage again
    wrap(<AgentConnectCard variant="compact" />);
    expect(screen.getByRole('button', { name: 'Git Bash' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('each shell button’s accessible name contains its visible label (WCAG 2.5.3: “click cmd” works by voice)', () => {
    wrap(<AgentConnectCard />);
    const buttons = within(screen.getByRole('group', { name: 'Terminal shell' })).getAllByRole('button');
    expect(buttons.map((b) => b.textContent)).toEqual(['PowerShell', 'cmd', 'Git Bash']);
    for (const b of buttons) expect(b.getAttribute('aria-label')).toContain(b.textContent);
    expect(screen.getByRole('button', { name: 'Command Prompt (cmd)' })).toBeInTheDocument();
  });

  it('keeps a shell selected when the active one is clicked again', async () => {
    const user = userEvent.setup();
    wrap(<AgentConnectCard />);
    await user.click(screen.getByRole('button', { name: 'PowerShell' }));
    expect(screen.getByRole('button', { name: 'PowerShell' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('placeholders use the shell’s own cd while the folder is unknown', async () => {
    const user = userEvent.setup();
    wrap(<AgentConnectCard root="" />);
    expect(screen.getByText('Set-Location <your project folder>')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Command Prompt (cmd)' }));
    expect(screen.getByText('cd /d <your project folder>')).toBeInTheDocument();
  });
});

describe('AgentConnectCard — in the cloud (M7, spec §13.6 item 3)', () => {
  const hostedServer = async () => {
    const { makeHosted } = await import('../test/fixtures');
    useStore.setState({ server: makeServerState({ project: makeProject({ root: '/home/artist/projects/my-synth', platform: 'linux', hosted: makeHosted() }) }) });
  };

  it('says to run the POSIX line in a terminal tab', async () => {
    await hostedServer();
    wrap(<AgentConnectCard />);
    expect(screen.getByText('Run this in a terminal tab (Ctrl+Shift+`)')).toBeInTheDocument();
    expect(screen.getByText('cd /home/artist/projects/my-synth && claude')).toBeInTheDocument();
    expect(screen.queryByText('Open a terminal in the project folder')).toBeNull();
    expect(screen.getByText(AGENT_INSTRUCTION)).toBeInTheDocument();
  });

  it('(finding 45) Codex by hand: the line names --sandbox danger-full-access, as the launcher types it', async () => {
    await hostedServer();
    wrap(<AgentConnectCard />);
    const codex = screen.getByTestId('agent-connect-codex');
    expect(codex).toHaveTextContent('Using Codex? Run codex --sandbox danger-full-access instead of claude.');
    expect(within(codex).getByText('codex --sandbox danger-full-access').tagName).toBe('CODE');
  });

  it('(OpenCode) by hand in the cloud: plain `opencode` (it has no sandbox flag; the container is the sandbox)', async () => {
    await hostedServer();
    wrap(<AgentConnectCard />);
    const opencode = screen.getByTestId('agent-connect-opencode');
    // (review) the sign-in first (a browser sign-in cannot call back from a workspace: the device code of auth login)
    expect(opencode).toHaveTextContent(/^Using OpenCode\? Run opencode instead of claude\. It needs a model first: run opencode auth login in a terminal tab before you tell it the sentence\.$/);
    expect(within(opencode).getByText('opencode').tagName).toBe('CODE');
    expect(within(opencode).getByText('opencode auth login').tagName).toBe('CODE');
  });

  it('opens a terminal tab from the card', async () => {
    await hostedServer();
    const { onUiEvent } = await import('../state/events');
    const seen = vi.fn();
    const off = onUiEvent('openTerminal', seen);
    wrap(<AgentConnectCard embedded />, 'light');
    await userEvent.setup().click(screen.getByRole('button', { name: 'Open a terminal tab' }));
    expect(seen).toHaveBeenCalledWith({});
    off();
  });

  it('copies the one line', async () => {
    await hostedServer();
    const user = userEvent.setup();
    wrap(<AgentConnectCard />);
    await user.click(screen.getByRole('button', { name: 'Copy both terminal commands' }));
    await expect(navigator.clipboard.readText()).resolves.toBe('cd /home/artist/projects/my-synth && claude');
  });
});
