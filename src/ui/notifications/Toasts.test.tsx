import { act, fireEvent, render, screen } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { MAX_VISIBLE_TOASTS, notify, resetUiForTests, useUi } from '../state/ui';
import { createAppTheme } from '../theme';
import { TOAST_AUTO_HIDE_MS, Toasts } from './Toasts';

const renderToasts = () =>
  render(
    <ThemeProvider theme={createAppTheme('dark')}>
      <Toasts />
    </ThemeProvider>,
  );

beforeEach(() => {
  resetUiForTests();
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

describe('Toasts', () => {
  it('renders toasts with title and message', () => {
    renderToasts();
    act(() => void notify('Build 1 ready', 'success', { title: 'Compile' }));
    expect(screen.getByText('Build 1 ready')).toBeInTheDocument();
    expect(screen.getByText('Compile')).toBeInTheDocument();
  });

  it('auto-hides non-error toasts after 6 s', () => {
    renderToasts();
    act(() => void notify('hello', 'info'));
    act(() => void vi.advanceTimersByTime(TOAST_AUTO_HIDE_MS - 10));
    expect(screen.getByText('hello')).toBeInTheDocument();
    act(() => void vi.advanceTimersByTime(20));
    expect(useUi.getState().toasts).toHaveLength(0);
    expect(TOAST_AUTO_HIDE_MS).toBe(6000);
  });

  it('keeps errors until dismissed', () => {
    renderToasts();
    act(() => void notify('boom', 'error'));
    act(() => void vi.advanceTimersByTime(60_000));
    expect(screen.getByText('boom')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /dismiss/i }));
    expect(useUi.getState().toasts).toHaveLength(0);
  });

  it('pauses auto-hide while hovered', () => {
    renderToasts();
    act(() => void notify('hover me', 'warning'));
    const el = screen.getByText('hover me').closest('[role="status"]')!;
    fireEvent.mouseEnter(el);
    act(() => void vi.advanceTimersByTime(TOAST_AUTO_HIDE_MS * 2));
    expect(screen.getByText('hover me')).toBeInTheDocument();
    fireEvent.mouseLeave(el);
    act(() => void vi.advanceTimersByTime(TOAST_AUTO_HIDE_MS + 10));
    expect(useUi.getState().toasts).toHaveLength(0);
  });

  it('runs toast actions and dismisses the toast', () => {
    const run = vi.fn();
    renderToasts();
    act(() => void notify('graph main changed on disk', 'warning', { actions: [{ label: 'Reload', run }] }));
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
    expect(run).toHaveBeenCalled();
    expect(useUi.getState().toasts).toHaveLength(0);
  });

  it('announces errors assertively (role alert) and other levels politely (role status)', () => {
    renderToasts();
    act(() => {
      notify('fyi', 'info');
      notify('careful', 'warning');
      notify('bad', 'error');
    });
    expect(screen.getByText('fyi').closest('[role]')).toHaveAttribute('role', 'status');
    expect(screen.getByText('careful').closest('[role]')).toHaveAttribute('role', 'status');
    expect(screen.getByText('bad').closest('[role]')).toHaveAttribute('role', 'alert');
    expect(screen.getAllByRole('alert')).toHaveLength(1);
  });

  it(`shows at most ${MAX_VISIBLE_TOASTS}`, () => {
    renderToasts();
    act(() => {
      for (let i = 0; i < 8; i++) notify(`t${i}`, 'error');
    });
    expect(screen.getAllByRole('alert')).toHaveLength(MAX_VISIBLE_TOASTS);
    expect(screen.queryByText('t0')).toBeNull();
    expect(screen.getByText('t7')).toBeInTheDocument();
  });
});
