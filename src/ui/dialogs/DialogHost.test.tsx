import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import { ApiRequestError } from '../api/client';
import { useStore } from '../state/store';
import { DIALOG_DISMISSED, resetUiForTests, showDialog, useUi } from '../state/ui';
import { makeDialog, makeServerState } from '../test/fixtures';
import { createAppTheme } from '../theme';
import { DialogHost } from './DialogHost';

const answerDialog = vi.fn(async (_id: string, _action: string, _text?: string) => {});

function setServerDialogs(dialogs = [makeDialog('d1')]) {
  useStore.setState({ server: makeServerState({ dialogs }), answerDialog });
}

const renderHost = () =>
  render(
    <ThemeProvider theme={createAppTheme('dark')}>
      <DialogHost />
    </ThemeProvider>,
  );

beforeEach(() => {
  resetUiForTests();
  answerDialog.mockReset();
  answerDialog.mockImplementation(async (id: string) => {
    const s = useStore.getState().server!;
    useStore.setState({ server: { ...s, dialogs: s.dialogs.filter((d) => d.id !== id) } });
  });
  useStore.setState({ server: null, answerDialog });
});

describe('DialogHost — server dialogs', () => {
  it('renders nothing without dialogs', () => {
    renderHost();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('shows the oldest open dialog with markdown body and action buttons (last is primary)', () => {
    setServerDialogs([
      makeDialog('new', { title: 'Newer', createdAt: '2026-09-28T13:00:00Z' }),
      makeDialog('old', { title: 'Older question', markdown: 'Use **bold** colors?', createdAt: '2026-09-28T12:00:00Z' }),
      makeDialog('gone', { title: 'Answered', state: 'answered', createdAt: '2026-09-28T11:00:00Z' }),
    ]);
    renderHost();
    const dlg = screen.getByRole('dialog');
    expect(dlg).toHaveTextContent('Older question');
    expect(screen.getByText('bold').tagName).toBe('STRONG');
    const yes = screen.getByRole('button', { name: 'Yes' });
    const no = screen.getByRole('button', { name: 'No' });
    expect(yes.className).toMatch(/contained/i);
    expect(no.className).not.toMatch(/contained/i);
    expect(dlg).toHaveTextContent(/1 of 2/);
  });

  it('(Agent says) the chip follows the dialog\'s kind; a dialog without one (an older server) is a question', () => {
    setServerDialogs([
      makeDialog('said', { title: 'What I changed', actions: ['OK'], kind: 'say', createdAt: '2026-09-28T12:00:00Z' }),
      makeDialog('asked', { title: 'Pick', createdAt: '2026-09-28T12:01:00Z' }),
    ]);
    renderHost();
    expect(screen.getByRole('dialog', { name: /What I changed/ })).toHaveTextContent('Agent says');
    act(() => useUi.getState().hideDialog('said'));
    expect(screen.getByRole('dialog', { name: /Pick/ })).toHaveTextContent('Agent asks');
  });

  it('answering calls store.answerDialog and shows the next dialog', async () => {
    const user = userEvent.setup();
    setServerDialogs([
      makeDialog('a', { title: 'First', createdAt: '2026-09-28T12:00:00Z' }),
      makeDialog('b', { title: 'Second', createdAt: '2026-09-28T12:01:00Z' }),
    ]);
    renderHost();
    await user.click(screen.getByRole('button', { name: 'Yes' }));
    expect(answerDialog).toHaveBeenCalledWith('a', 'Yes', undefined);
    await waitFor(() => expect(screen.getByRole('dialog')).toHaveTextContent('Second'));
  });

  it('sends the text input with the answer; Enter submits single-line input with the primary action', async () => {
    const user = userEvent.setup();
    setServerDialogs([makeDialog('q', { actions: ['Skip', 'Submit'], input: { placeholder: 'Your answer', default: 'pre' } })]);
    renderHost();
    const input = screen.getByPlaceholderText('Your answer');
    expect(input).toHaveValue('pre');
    await user.clear(input);
    await user.type(input, 'blue ✨{Enter}');
    expect(answerDialog).toHaveBeenCalledWith('q', 'Submit', 'blue ✨');
  });

  it('multiline input: Enter adds a newline, Ctrl+Enter submits', async () => {
    const user = userEvent.setup();
    setServerDialogs([makeDialog('m', { actions: ['Send'], input: { multiline: true } })]);
    renderHost();
    const box = screen.getByRole('textbox');
    await user.type(box, 'line1{Enter}line2');
    expect(answerDialog).not.toHaveBeenCalled();
    await user.keyboard('{Control>}{Enter}{/Control}');
    expect(answerDialog).toHaveBeenCalledWith('m', 'Send', 'line1\nline2');
  });

  it('"Later" hides the dialog into the hidden list (status bar badge)', async () => {
    const user = userEvent.setup();
    setServerDialogs([makeDialog('d1')]);
    renderHost();
    await user.click(screen.getByRole('button', { name: /later/i }));
    expect(useUi.getState().hiddenDialogs).toEqual(['d1']);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    act(() => useUi.getState().unhideDialogs());
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
  });

  it('Escape postpones a server dialog (never answers it)', async () => {
    const user = userEvent.setup();
    setServerDialogs([makeDialog('d1')]);
    renderHost();
    await user.keyboard('{Escape}');
    expect(useUi.getState().hiddenDialogs).toEqual(['d1']);
    expect(answerDialog).not.toHaveBeenCalled();
  });

  it('shows an error and keeps the dialog when answering fails', async () => {
    const user = userEvent.setup();
    answerDialog.mockImplementation(async () => {
      throw new ApiRequestError(409, { error: 'dialog is not open' });
    });
    setServerDialogs([makeDialog('d1')]);
    renderHost();
    await user.click(screen.getByRole('button', { name: 'Yes' }));
    expect(await screen.findByText(/dialog is not open/)).toBeInTheDocument();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });
});

describe('DialogHost — local dialogs', () => {
  it('shows local dialogs (before server ones) and resolves showDialog', async () => {
    const user = userEvent.setup();
    setServerDialogs([makeDialog('srv', { title: 'Agent question' })]);
    renderHost();
    let p!: Promise<{ action: string; text?: string }>;
    act(() => {
      p = showDialog({ title: 'New graph', markdown: 'Name?', actions: ['Cancel', 'Create'], input: { placeholder: 'name' } });
    });
    expect(await screen.findByText('New graph')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /later/i })).toBeNull();
    await user.type(screen.getByPlaceholderText('name'), 'synth/voice');
    await user.click(screen.getByRole('button', { name: 'Create' }));
    await expect(p).resolves.toEqual({ action: 'Create', text: 'synth/voice' });
    expect(await screen.findByText('Agent question')).toBeInTheDocument();
  });

  it('Escape dismisses a local dialog', async () => {
    const user = userEvent.setup();
    renderHost();
    let p!: Promise<{ action: string; text?: string }>;
    act(() => {
      p = showDialog({ title: 'Sure?', markdown: '', actions: ['OK'] });
    });
    await screen.findByText('Sure?');
    await user.keyboard('{Escape}');
    await expect(p).resolves.toEqual({ action: DIALOG_DISMISSED });
  });
});
