import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import { createAppTheme } from '../../theme';
import { ContextMenu, type MenuEntry } from './ContextMenu';

const theme = createAppTheme('dark');
const at = { top: 10, left: 10 };

function entries(run = vi.fn()): MenuEntry[] {
  return [
    { id: 'open', label: 'Open', hint: 'Enter', run },
    { id: 'rename', label: 'Rename…', disabled: true, detail: '(built-in)', dividerBefore: true, run },
  ];
}

describe('ContextMenu', () => {
  it('renders entries with hints, details and disabled state', () => {
    render(
      <ThemeProvider theme={theme}>
        <ContextMenu anchor={at} entries={entries()} onClose={() => {}} label="Actions" header="Used in 2 graphs" />
      </ThemeProvider>,
    );
    expect(screen.getByRole('menu', { name: 'Actions' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Open Enter' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: /Rename… \(built-in\)/ })).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByText('Used in 2 graphs')).toBeInTheDocument();
  });

  it('runs the picked entry after closing', async () => {
    const order: string[] = [];
    const run = vi.fn(() => void order.push('run'));
    const onClose = vi.fn(() => void order.push('close'));
    render(
      <ThemeProvider theme={theme}>
        <ContextMenu anchor={at} entries={entries(run)} onClose={onClose} label="Actions" />
      </ThemeProvider>,
    );
    await userEvent.click(screen.getByRole('menuitem', { name: 'Open Enter' }));
    await waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    expect(order).toEqual(['close', 'run']);
  });

  it('keeps showing its entries while it closes (no empty flash during the exit animation)', () => {
    const { rerender } = render(
      <ThemeProvider theme={theme}>
        <ContextMenu anchor={at} entries={entries()} onClose={() => {}} label="Actions" header="Header" />
      </ThemeProvider>,
    );
    rerender(
      <ThemeProvider theme={theme}>
        <ContextMenu anchor={null} entries={[]} onClose={() => {}} label="Actions" />
      </ThemeProvider>,
    );
    expect(screen.queryAllByRole('menuitem', { hidden: true }).map((m) => m.getAttribute('data-entry'))).toEqual(['open', 'rename']);
    expect(screen.queryByText('Header')).not.toBeNull();
  });
});
