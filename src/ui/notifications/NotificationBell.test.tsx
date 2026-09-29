import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import { useStore } from '../state/store';
import { notify, resetUiForTests, useUi } from '../state/ui';
import { T0, makeServerState } from '../test/fixtures';
import { createAppTheme } from '../theme';
import { NotificationBell } from './NotificationBell';

const renderBell = () =>
  render(
    <ThemeProvider theme={createAppTheme('dark')}>
      <NotificationBell />
    </ThemeProvider>,
  );

beforeEach(() => {
  resetUiForTests();
  useStore.setState({ server: null });
});

describe('NotificationBell', () => {
  it('shows the unread count', () => {
    renderBell();
    act(() => {
      notify('one');
      notify('two');
    });
    expect(screen.getByLabelText(/notifications/i)).toHaveTextContent('2');
  });

  // The bell sits at the top edge of the menu bar: a badge centred on the icon's top-right corner touched
  // the window's top edge (cut off). It is nudged down/in so it stays fully inside the bar.
  it('keeps the unread badge inside the menu bar (offset down from the icon corner)', () => {
    renderBell();
    act(() => notify('one'));
    const badge = screen.getByText('1');
    expect(badge).toHaveClass('MuiBadge-badge');
    expect(parseFloat(getComputedStyle(badge).height)).toBeLessThanOrEqual(16);
    expect(parseFloat(getComputedStyle(badge).top)).toBeGreaterThanOrEqual(3);
  });

  it('opens the history (newest first, incl. older server notifications) and marks read', async () => {
    const user = userEvent.setup();
    useStore.setState({
      server: makeServerState({
        notifications: [
          { id: 'old', level: 'info', message: 'from before load', source: 'server', createdAt: '2026-09-28T10:00:00Z' },
          { id: 'n2', level: 'success', message: 'already local', source: 'agent', createdAt: T0 },
        ],
      }),
    });
    renderBell();
    act(() => {
      notify('first local');
      notify('already local', 'success', { id: 'n2', source: 'agent' });
    });
    await user.click(screen.getByLabelText(/notifications/i));
    const menu = screen.getByRole('menu');
    const items = within(menu).getAllByRole('menuitem');
    expect(items.map((i) => i.textContent)).toEqual([
      expect.stringContaining('already local'),
      expect.stringContaining('first local'),
      expect.stringContaining('from before load'),
    ]);
    expect(useUi.getState().unread).toBe(0);
  });

  it('shows an empty state and supports clearing', async () => {
    const user = userEvent.setup();
    renderBell();
    await user.click(screen.getByLabelText(/notifications/i));
    expect(screen.getByText(/no notifications/i)).toBeInTheDocument();
    await user.keyboard('{Escape}');
    act(() => void notify('x'));
    await user.click(screen.getByLabelText(/notifications/i));
    await user.click(screen.getByRole('button', { name: /clear all/i }));
    expect(useUi.getState().notifications).toHaveLength(0);
  });
});
