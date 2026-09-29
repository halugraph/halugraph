/** Building blocks: Section, CommitField / LiveField, focus requests. */
import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { useStore } from '../../state/store';
import { CommitField, LiveField } from './fields';
import { FOCUS_REQUEST_TTL_MS, focusInput, requestFieldFocus, resetFieldFocusForTests, takeFieldFocus, useFieldFocus } from './focus';
import { SECTIONS_STORAGE_KEY, Section } from './Section';
import { renderWithTheme } from './testUtils';

beforeEach(() => resetFieldFocusForTests());
afterEach(() => vi.restoreAllMocks());

describe('Section', () => {
  it('toggles, remembers the state per id and keeps actions outside the toggle', async () => {
    const user = userEvent.setup();
    const onAdd = vi.fn();
    const { unmount } = renderWithTheme(
      <Section id="s1" title="Inputs" count={3} actions={<button onClick={onAdd}>add</button>}>
        <p>body</p>
      </Section>,
    );
    const toggle = screen.getByRole('button', { name: /Inputs/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('body')).toBeInTheDocument();
    expect(screen.getByLabelText('3')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'add' }));
    expect(onAdd).toHaveBeenCalled();
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(JSON.parse(localStorage.getItem(SECTIONS_STORAGE_KEY)!)).toEqual({ s1: false });
    unmount();
    renderWithTheme(
      <Section id="s1" title="Inputs">
        <p>body</p>
      </Section>,
    );
    expect(screen.getByRole('button', { name: /Inputs/ })).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('body')).toBeNull();
  });

  it('an action used while collapsed opens the section (what it adds must be visible)', async () => {
    const user = userEvent.setup();
    const onAdd = vi.fn();
    renderWithTheme(
      <Section id="s3" title="Outputs" defaultOpen={false} actions={<button onClick={onAdd}>add</button>}>
        <p>body</p>
      </Section>,
    );
    const toggle = screen.getByRole('button', { name: /Outputs/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await user.click(screen.getByRole('button', { name: 'add' }));
    expect(onAdd).toHaveBeenCalledTimes(1);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('body')).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem(SECTIONS_STORAGE_KEY)!)).toEqual({ s3: true });
  });

  it('honours defaultOpen and survives garbage in storage', () => {
    localStorage.setItem(SECTIONS_STORAGE_KEY, '[1,2');
    renderWithTheme(
      <Section id="s2" title="Summary" defaultOpen={false}>
        <p>hidden</p>
      </Section>,
    );
    expect(screen.getByRole('button', { name: /Summary/ })).toHaveAttribute('aria-expanded', 'false');
  });

  it('works when storage throws', async () => {
    const user = userEvent.setup();
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('denied');
    });
    renderWithTheme(
      <Section id="s3" title="X">
        <p>x</p>
      </Section>,
    );
    await user.click(screen.getByRole('button', { name: /X/ }));
    expect(screen.getByRole('button', { name: /X/ })).toHaveAttribute('aria-expanded', 'false');
  });
});

function CommitHarness({ onCommit, validate }: { onCommit: (t: string) => void; validate?: (t: string) => string | null }) {
  const [value, setValue] = useState('start');
  return (
    <CommitField
      label="Name"
      value={value}
      validate={validate}
      helper={(t) => (t.length > 8 ? 'long!' : null)}
      onCommit={(t) => {
        onCommit(t);
        setValue(t);
      }}
    />
  );
}

describe('CommitField', () => {
  it('commits on Enter and on blur, not while typing; unchanged drafts are not committed', async () => {
    const user = userEvent.setup();
    const onCommit = vi.fn();
    renderWithTheme(<CommitHarness onCommit={onCommit} />);
    const input = screen.getByLabelText('Name');
    await user.clear(input);
    await user.type(input, 'abc');
    expect(onCommit).not.toHaveBeenCalled();
    await user.keyboard('{Enter}');
    expect(onCommit).toHaveBeenLastCalledWith('abc');
    await user.type(input, 'd');
    fireEvent.blur(input);
    expect(onCommit).toHaveBeenLastCalledWith('abcd');
    await user.click(input);
    await user.keyboard('{Enter}');
    fireEvent.blur(input);
    expect(onCommit).toHaveBeenCalledTimes(2);
  });

  it('a Save / Compile commits a valid draft first (store flush) and keeps an invalid one as a draft', async () => {
    const user = userEvent.setup();
    const onCommit = vi.fn();
    renderWithTheme(<CommitHarness onCommit={onCommit} validate={(t) => (t.includes('!') ? 'no bangs' : null)} />);
    const input = screen.getByLabelText('Name');
    await user.clear(input);
    await user.type(input, 'typed');
    act(() => useStore.getState().flushPendingEdits());
    expect(onCommit).toHaveBeenLastCalledWith('typed');
    expect(input).toHaveFocus(); // saving does not take the caret away
    await user.type(input, '!');
    act(() => useStore.getState().flushPendingEdits());
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(input).toHaveValue('typed!');
  });

  it('shows helper text for a valid draft and errors for an invalid one', async () => {
    const user = userEvent.setup();
    const onCommit = vi.fn();
    renderWithTheme(<CommitHarness onCommit={onCommit} validate={(t) => (t.includes('!') ? 'no bangs' : null)} />);
    const input = screen.getByLabelText('Name');
    await user.type(input, 'xyzw');
    expect(screen.getByText('long!')).toBeInTheDocument();
    await user.type(input, '!');
    expect(screen.getByText('no bangs')).toBeInTheDocument();
    expect(screen.queryByText('long!')).toBeNull();
    await user.keyboard('{Enter}');
    expect(onCommit).not.toHaveBeenCalled();
    fireEvent.blur(input);
    expect(input).toHaveValue('start');
    expect(screen.queryByText('no bangs')).toBeNull();
  });

  it('Escape reverts and stops propagation only when there is a draft', async () => {
    const user = userEvent.setup();
    const outer = vi.fn();
    render(
      <div onKeyDown={(e) => e.key === 'Escape' && outer()}>
        <CommitHarness onCommit={vi.fn()} />
      </div>,
    );
    const input = screen.getByLabelText('Name');
    await user.type(input, 'zz{Escape}');
    expect(input).toHaveValue('start');
    expect(outer).not.toHaveBeenCalled();
    await user.keyboard('{Escape}');
    expect(outer).toHaveBeenCalledTimes(1);
  });

  it('ignores Enter while an IME composition is running', () => {
    const onCommit = vi.fn();
    renderWithTheme(<CommitHarness onCommit={onCommit} />);
    const input = screen.getByLabelText('Name');
    fireEvent.change(input, { target: { value: 'にほん' } });
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    expect(onCommit).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onCommit).toHaveBeenCalledWith('にほん');
  });

  it('marks its input for native undo', () => {
    renderWithTheme(<CommitHarness onCommit={vi.fn()} />);
    expect(screen.getByLabelText('Name')).toHaveAttribute('data-native-undo', 'true');
  });
});

describe('LiveField', () => {
  it('reports every change; stacked variant shows the label and hint', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    renderWithTheme(<LiveField stacked multiline label="Function" hint="What is it?" value="" onChange={onChange} />);
    expect(screen.getByText('What is it?')).toBeInTheDocument();
    await user.type(screen.getByLabelText('Function'), 'ab');
    expect(onChange.mock.calls.map((c) => c[0])).toEqual(['a', 'b']);
  });
});

describe('focus requests', () => {
  it('a pending request is taken once, only by its field, and expires', () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    requestFieldFocus('id');
    expect(takeFieldFocus('action')).toBe(false);
    expect(takeFieldFocus('id')).toBe(true);
    expect(takeFieldFocus('id')).toBe(false);
    requestFieldFocus('label');
    clock.mockReturnValue(now + FOCUS_REQUEST_TTL_MS + 1);
    expect(takeFieldFocus('label')).toBe(false);
  });

  it('useFieldFocus runs for live requests and on mount; disabled hooks leave the request', () => {
    const focus = vi.fn();
    function Probe({ enabled }: { enabled: boolean }) {
      useFieldFocus('label', focus, enabled);
      return null;
    }
    const { rerender } = render(<Probe enabled={false} />);
    act(() => requestFieldFocus('label'));
    expect(focus).not.toHaveBeenCalled();
    rerender(<Probe enabled />);
    expect(focus).toHaveBeenCalledTimes(1);
    act(() => requestFieldFocus('id'));
    expect(focus).toHaveBeenCalledTimes(1);
    act(() => requestFieldFocus('label'));
    expect(focus).toHaveBeenCalledTimes(2);
  });

  it('focusInput selects or moves the caret to the end; null is ignored', () => {
    render(<input aria-label="x" defaultValue="hello" />);
    const input = screen.getByLabelText('x') as HTMLInputElement;
    focusInput(input, 'select');
    expect(input).toHaveFocus();
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, 5]);
    focusInput(input, 'end');
    expect([input.selectionStart, input.selectionEnd]).toEqual([5, 5]);
    expect(() => focusInput(null, 'end')).not.toThrow();
  });
});
