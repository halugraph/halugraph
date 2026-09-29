import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import { createAppTheme } from '../../theme';
import { InlineNameInput } from './InlineNameInput';

const validate = (t: string) => (t.includes(' ') ? 'No spaces.' : t === '' ? 'Enter a name.' : null);

function setup(initial = 'untitled', v = validate) {
  const onCommit = vi.fn();
  const onCancel = vi.fn();
  render(
    <ThemeProvider theme={createAppTheme('dark')}>
      <InlineNameInput initial={initial} label="Name" validate={v} onCommit={onCommit} onCancel={onCancel} />
      <button type="button">elsewhere</button>
    </ThemeProvider>,
  );
  return { onCommit, onCancel, input: screen.getByRole('textbox', { name: 'Name' }) };
}

describe('InlineNameInput', () => {
  it('focuses and selects the initial text', () => {
    const { input } = setup();
    expect(input).toHaveFocus();
    expect((input as HTMLInputElement).selectionStart).toBe(0);
    expect((input as HTMLInputElement).selectionEnd).toBe('untitled'.length);
  });

  it('Enter commits once (the blur that follows is ignored)', async () => {
    const { onCommit, onCancel } = setup();
    await userEvent.keyboard('x{Enter}');
    await userEvent.click(screen.getByRole('button', { name: 'elsewhere' }));
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith('x', 'key');
    expect(onCancel).not.toHaveBeenCalled();
  });

  it('ignores Enter / Escape while an IME composition is running', () => {
    const { input, onCommit, onCancel } = setup();
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 });
    fireEvent.keyDown(input, { key: 'Escape', isComposing: true });
    expect(onCommit).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();
    expect(input).toHaveFocus();
  });

  it('Escape cancels', async () => {
    const { onCommit, onCancel } = setup();
    await userEvent.keyboard('{Escape}');
    expect(onCancel).toHaveBeenCalledWith('key');
    expect(onCommit).not.toHaveBeenCalled();
  });

  it('shows the error only after typing, and Enter does not commit while invalid', async () => {
    const { input, onCommit } = setup();
    expect(screen.queryByRole('alert')).toBeNull();
    await userEvent.type(input, 'a b');
    expect(screen.getByRole('alert')).toHaveTextContent('No spaces.');
    expect(input).toHaveAttribute('aria-describedby', screen.getByRole('alert').id);
    await userEvent.keyboard('{Enter}');
    expect(onCommit).not.toHaveBeenCalled();
    expect(input).toHaveFocus();
  });

  it('an invalid prefill shows its error once Enter is pressed', async () => {
    const { onCommit } = setup('a b');
    expect(screen.queryByRole('alert')).toBeNull();
    await userEvent.keyboard('{Enter}');
    expect(screen.getByRole('alert')).toHaveTextContent('No spaces.');
    expect(onCommit).not.toHaveBeenCalled();
  });

  it('blur commits a valid change and cancels an unchanged or invalid one', async () => {
    let r = setup();
    await userEvent.keyboard('z');
    await userEvent.click(screen.getByRole('button', { name: 'elsewhere' }));
    expect(r.onCommit).toHaveBeenCalledWith('z', 'blur');
    document.body.innerHTML = '';
    r = setup();
    await userEvent.click(screen.getByRole('button', { name: 'elsewhere' }));
    expect(r.onCancel).toHaveBeenCalledWith('blur');
    document.body.innerHTML = '';
    r = setup();
    await userEvent.type(r.input, ' ');
    await userEvent.click(screen.getByRole('button', { name: 'elsewhere' }));
    expect(r.onCancel).toHaveBeenCalledWith('blur');
    expect(r.onCommit).not.toHaveBeenCalled();
  });

  it('keeps keys from reaching the tree', async () => {
    const onKeyDown = vi.fn();
    render(
      <ThemeProvider theme={createAppTheme('light')}>
        <div onKeyDown={onKeyDown}>
          <InlineNameInput initial="a" label="Name" validate={() => null} onCommit={() => {}} onCancel={() => {}} />
        </div>
      </ThemeProvider>,
    );
    await userEvent.keyboard('{ArrowDown}{Delete}b');
    expect(onKeyDown).not.toHaveBeenCalled();
  });
});
