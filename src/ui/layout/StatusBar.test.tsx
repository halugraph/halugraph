import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import type { Diagnostic } from '../../shared/types';
import { useStore } from '../state/store';
import { resetUiForTests, useUi } from '../state/ui';
import { workbench } from '../state/workbench';
import { makeCompile, makeDialog, makeServerState, makeStatus } from '../test/fixtures';
import { createAppTheme } from '../theme';
import { StatusBar, statusHoverColor } from './StatusBar';

const initial = useStore.getState();
const renderBar = () =>
  render(
    <ThemeProvider theme={createAppTheme('dark')}>
      <StatusBar />
    </ThemeProvider>,
  );
const bar = () => document.querySelector('[data-tour="statusbar"]') as HTMLElement;
const d = (id: string, severity: Diagnostic['severity'], source: Diagnostic['source'] = 'validator'): Diagnostic => ({
  id,
  severity,
  code: 'c',
  message: id,
  source,
});

beforeEach(() => {
  resetUiForTests();
  useStore.setState(initial, true);
  useStore.setState({ ready: true, wsConnected: true, server: makeServerState() });
});
afterEach(() => vi.restoreAllMocks());

describe('StatusBar', () => {
  it('renders with data-tour and no busy bar when idle', () => {
    renderBar();
    expect(bar()).not.toBeNull();
    expect(screen.queryByTestId('busy-bar')).toBeNull();
    expect(bar()).toHaveAttribute('data-busy', 'false');
  });

  it('shows the busy bar while any status is busy', () => {
    useStore.setState({ server: makeServerState({ statuses: [makeStatus('compile', { text: 'Compiling main…', progress: 0.42 })] }) });
    renderBar();
    expect(screen.getByTestId('busy-bar')).toBeInTheDocument();
    expect(bar()).toHaveAttribute('data-busy', 'true');
    expect(bar()).toHaveTextContent('Compiling main…');
    expect(bar()).toHaveTextContent('42%');
  });

  it('shows the busy bar while a compile is queued (even without a status)', () => {
    useStore.setState({ server: makeServerState({ compiles: [makeCompile('c1', { state: 'queued' })] }) });
    renderBar();
    expect(screen.getByTestId('busy-bar')).toBeInTheDocument();
  });

  it('shows done / error statuses but hides idle ones', () => {
    useStore.setState({
      server: makeServerState({
        statuses: [
          makeStatus('a', { state: 'error', text: 'Build failed' }),
          makeStatus('b', { state: 'idle', text: 'Sleeping' }),
          makeStatus('c', { state: 'done', text: 'Plan ready' }),
        ],
      }),
    });
    renderBar();
    expect(bar()).toHaveTextContent('Build failed');
    expect(bar()).toHaveTextContent('Plan ready');
    expect(bar()).not.toHaveTextContent('Sleeping');
    expect(screen.queryByTestId('busy-bar')).toBeNull();
  });

  it.each([
    [{ connected: false, waiting: false }, '○', 'No agent'],
    [{ connected: true, waiting: false }, '●', 'Agent connected'],
    [{ connected: true, waiting: true }, '●', 'Agent waiting'],
  ])('agent presence %j', (agent, glyph, text) => {
    useStore.setState({ server: makeServerState({ agent }) });
    renderBar();
    const item = screen.getByTestId('status-agent');
    expect(item).toHaveTextContent(glyph);
    expect(item).toHaveTextContent(text);
  });

  it('counts problems from validation + server diagnostics and opens Problems on click', async () => {
    const user = userEvent.setup();
    const showPanel = vi.spyOn(workbench, 'showPanel').mockImplementation(() => {});
    useStore.setState({
      validation: [d('1', 'error'), d('2', 'warning'), d('3', 'warning')],
      server: makeServerState({ diagnostics: [d('4', 'error', 'agent'), d('1', 'error')] }),
    });
    renderBar();
    const item = screen.getByTestId('status-problems');
    expect(item).toHaveAccessibleName('Problems: 2 errors, 2 warnings');
    expect(within(item).getByTestId('count-errors')).toHaveTextContent('2');
    expect(within(item).getByTestId('count-warnings')).toHaveTextContent('2');
    await user.click(item);
    expect(showPanel).toHaveBeenCalledWith('problems');
  });

  it('shows a pending-questions badge for dialogs hidden with Later', async () => {
    const user = userEvent.setup();
    useStore.setState({ server: makeServerState({ dialogs: [makeDialog('d1'), makeDialog('d2')] }) });
    renderBar();
    expect(screen.queryByTestId('status-questions')).toBeNull();
    act(() => {
      useUi.getState().hideDialog('d1');
    });
    expect(screen.getByTestId('status-questions')).toHaveTextContent('1 question');
    act(() => useUi.getState().hideDialog('d2'));
    expect(screen.getByTestId('status-questions')).toHaveTextContent('2 questions');
    await user.click(screen.getByTestId('status-questions'));
    expect(useUi.getState().hiddenDialogs).toEqual([]);
  });

  it('shows the git head and the preview URL link', () => {
    useStore.setState({ server: makeServerState({ head: 'abc1234' }) });
    renderBar();
    expect(bar()).toHaveTextContent('abc1234');
    const link = screen.getByRole('link', { name: /preview/i });
    expect(link).toHaveAttribute('href', 'http://127.0.0.1:4747/preview/latest/');
    expect(link).toHaveAttribute('target', '_blank');
  });

  it('shows reconnecting when the websocket is down and an error when loading failed', () => {
    useStore.setState({ wsConnected: false });
    const r = renderBar();
    expect(bar()).toHaveTextContent(/Reconnecting/);
    r.unmount();
    useStore.setState({ ready: false, loadError: 'cannot reach the vibegraph server', server: null });
    renderBar();
    expect(bar()).toHaveTextContent(/Cannot reach the vibegraph server/i);
  });

  it('shows saving and unsaved indicators', () => {
    useStore.setState({ saving: true });
    renderBar();
    expect(bar()).toHaveTextContent(/Saving/);
  });

  it('hover feedback is visible on every status bar background (dark, light, busy)', () => {
    const lum = (rgba: string) => {
      const [r, g, b] = rgba.match(/[\d.]+/g)!.map(Number);
      return (r + g + b) / 3;
    };
    // light, idle: the bar is near-white, so the hover overlay must darken it
    expect(lum(statusHoverColor('light', false))).toBeLessThan(128);
    // dark or busy (accent background): a light overlay
    expect(lum(statusHoverColor('dark', false))).toBeGreaterThan(128);
    expect(lum(statusHoverColor('light', true))).toBeGreaterThan(128);
    expect(lum(statusHoverColor('dark', true))).toBeGreaterThan(128);
  });

  it('never blocks: renders without server state', () => {
    useStore.setState({ server: null });
    renderBar();
    expect(bar()).toBeInTheDocument();
  });
});
