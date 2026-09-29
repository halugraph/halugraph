import { act, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { render } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { useStore } from '../../state/store';
import { createAppTheme } from '../../theme';
import { InlineEdit } from './InlineEdit';

function setup(onCommit = vi.fn(), required = false) {
  render(
    <ThemeProvider theme={createAppTheme('dark')}>
      <InlineEdit value="My app" onCommit={onCommit} label="Project name" required={required} />
    </ThemeProvider>,
  );
  return { onCommit, user: userEvent.setup() };
}

describe('InlineEdit', () => {
  it('a Save / Compile while editing commits the text first (store flush)', async () => {
    const { onCommit, user } = setup();
    await user.click(screen.getByRole('button', { name: 'Edit project name' }));
    const field = screen.getByRole('textbox', { name: 'Project name' });
    await user.clear(field);
    await user.type(field, 'Synth  ');
    act(() => useStore.getState().flushPendingEdits());
    expect(onCommit).toHaveBeenCalledWith('Synth');
  });

  it('does nothing on a flush while not editing', () => {
    const { onCommit } = setup();
    act(() => useStore.getState().flushPendingEdits());
    expect(onCommit).not.toHaveBeenCalled();
  });
});
