import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import type { ReactElement } from 'react';
import { useStore } from '../state/store';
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
});
