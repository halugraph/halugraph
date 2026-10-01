import { fireEvent, render, screen } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import type { IDockviewPanelHeaderProps } from 'dockview-react';
import type { TerminalInfo } from '../../shared/types';
import { useStore } from '../state/store';
import { makeProject, makeServerState } from '../test/fixtures';
import { createAppTheme } from '../theme';
import { closeTerminal, newTerminal, resetTerminalsForTests, useTerminalUi } from './terminals';
import { TerminalPlaceholder, TerminalTab } from './TerminalPanel';

vi.mock('./terminals', async (importOriginal) => {
  const orig = await importOriginal<typeof import('./terminals')>();
  return { ...orig, closeTerminal: vi.fn(), newTerminal: vi.fn() };
});

const initial = useStore.getState();
const withTheme = (ui: React.ReactNode) => render(<ThemeProvider theme={createAppTheme('light')}>{ui}</ThemeProvider>);

function info(patch: Partial<TerminalInfo> = {}): TerminalInfo {
  return { id: 't1', title: 'MINGW64:/c/x/proj', kind: 'shell', shell: 'gitbash', cols: 80, rows: 24, running: true, createdAt: '2026-09-30T12:00:00Z', ...patch };
}

function tabApi(id: string, title: string) {
  const close = vi.fn();
  const api = { id, title, close, onDidTitleChange: () => ({ dispose() {} }) } as unknown as IDockviewPanelHeaderProps['api'];
  return { api, close };
}

beforeEach(() => {
  resetTerminalsForTests();
  useStore.setState(initial, true);
  vi.mocked(closeTerminal).mockClear();
  vi.mocked(newTerminal).mockClear();
});

describe('TerminalTab', () => {
  it('shows the title; ✕ and middle-click close through closeTerminal (which asks while running)', () => {
    useStore.setState({ server: makeServerState({ terminals: [info()] }) });
    const { api, close } = tabApi('terminal:t1', 'proj');
    withTheme(<TerminalTab api={api} containerApi={{} as IDockviewPanelHeaderProps['containerApi']} params={{}} tabLocation="header" />);
    expect(screen.getByText('proj')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Close proj' }));
    expect(closeTerminal).toHaveBeenCalledWith('t1');
    fireEvent.mouseUp(screen.getByText('proj'), { button: 1 });
    expect(closeTerminal).toHaveBeenCalledTimes(2);
    expect(close).not.toHaveBeenCalled();
  });

  it('marks an exited or ended session', () => {
    useStore.setState({ server: makeServerState({ terminals: [info({ running: false, exitCode: 2 })] }) });
    const { container } = withTheme(<TerminalTab api={tabApi('terminal:t1', 'proj').api} containerApi={{} as IDockviewPanelHeaderProps['containerApi']} params={{}} tabLocation="header" />);
    expect(container.querySelector('[data-exited="true"]')).not.toBeNull();
  });

  it('an ended tab (session gone after a server restart) is marked too', () => {
    useStore.setState({ server: makeServerState({ terminals: [] }) });
    useTerminalUi.setState({ ended: { t9: 'server-restarted' } });
    const { container } = withTheme(<TerminalTab api={tabApi('terminal:t9', 'x').api} containerApi={{} as IDockviewPanelHeaderProps['containerApi']} params={{}} tabLocation="header" />);
    expect(container.querySelector('[data-exited="true"]')).not.toBeNull();
  });

  it('the placeholder tab closes like any tab', () => {
    const { api, close } = tabApi('terminal', 'Terminal');
    withTheme(<TerminalTab api={api} containerApi={{} as IDockviewPanelHeaderProps['containerApi']} params={{}} tabLocation="header" />);
    fireEvent.click(screen.getByRole('button', { name: 'Close Terminal' }));
    expect(close).toHaveBeenCalled();
    expect(closeTerminal).not.toHaveBeenCalled();
  });
});

describe('TerminalPlaceholder', () => {
  it('unavailable: the reason and the manual instructions', () => {
    useStore.setState({ server: makeServerState({ project: makeProject({ terminal: { available: false, reason: 'the server was started with --no-terminal' } }) }) });
    withTheme(<TerminalPlaceholder />);
    expect(screen.getByRole('heading', { name: 'The terminal is not available' })).toBeInTheDocument();
    expect(screen.getByTestId('terminal-unavailable-reason')).toHaveTextContent('--no-terminal');
    expect(screen.getByTestId('agent-connect-card')).toBeInTheDocument();
  });

  it('available: a New terminal button (disabled while one is being created)', () => {
    useStore.setState({ server: makeServerState({ project: makeProject({ terminal: { available: true } }) }) });
    const { rerender } = withTheme(<TerminalPlaceholder />);
    fireEvent.click(screen.getByRole('button', { name: 'New terminal' }));
    expect(newTerminal).toHaveBeenCalled();
    useTerminalUi.setState({ creating: true });
    rerender(
      <ThemeProvider theme={createAppTheme('light')}>
        <TerminalPlaceholder />
      </ThemeProvider>,
    );
    expect(screen.getByRole('button', { name: 'New terminal' })).toBeDisabled();
  });

  it('not connected yet: says so', () => {
    withTheme(<TerminalPlaceholder />);
    expect(screen.getByTestId('terminal-unavailable-reason')).toHaveTextContent('Not connected');
  });
});
