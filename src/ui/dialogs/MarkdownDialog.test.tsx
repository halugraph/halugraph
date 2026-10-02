import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import { createAppTheme } from '../theme';
import { MarkdownDialog } from './MarkdownDialog';

const noop = () => {};

describe('MarkdownDialog', () => {
  it('is labelled by its title and described by its markdown body', () => {
    render(
      <ThemeProvider theme={createAppTheme('dark')}>
        <MarkdownDialog title="Pick a colour" markdown="Warm or **cold**?" actions={['Warm', 'Cold']} input={null} onAnswer={noop} />
      </ThemeProvider>,
    );
    const dlg = screen.getByRole('dialog', { name: 'Pick a colour' });
    expect(dlg).toHaveAccessibleDescription('Warm or cold?');
  });

  it('two dialogs open at once keep distinct labels (no duplicate element ids)', () => {
    render(
      <ThemeProvider theme={createAppTheme('dark')}>
        <MarkdownDialog title="One" markdown="first" actions={['OK']} input={null} onAnswer={noop} />
        <MarkdownDialog title="Two" markdown="second" actions={['OK']} input={null} onAnswer={noop} />
      </ThemeProvider>,
    );
    // the lower modal is aria-hidden while the upper one is open
    expect(screen.getByRole('dialog', { name: 'One', hidden: true })).toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'Two', hidden: true })).toBeInTheDocument();
  });

  it('a dialog without a body has no description', () => {
    render(
      <ThemeProvider theme={createAppTheme('light')}>
        <MarkdownDialog title="Sure?" markdown="  " actions={['OK']} input={null} onAnswer={noop} />
      </ThemeProvider>,
    );
    expect(screen.getByRole('dialog', { name: 'Sure?' })).not.toHaveAttribute('aria-describedby');
  });

  it('an answer field without a placeholder still says what to type and has an accessible name', () => {
    render(
      <ThemeProvider theme={createAppTheme('dark')}>
        <MarkdownDialog title="Which slider?" markdown="What should it control?" actions={['Cutoff']} input={{}} onAnswer={noop} />
      </ThemeProvider>,
    );
    const field = screen.getByRole('textbox', { name: 'Your answer' });
    expect(field).toHaveAttribute('placeholder', 'Type your answer…');
  });

  // *(Agent says)* spec §7.6: the chip follows the dialog's kind
  it('an agent question shows "Agent asks"; a message to read shows "Agent says" with its own icon and "Read later"', async () => {
    const { unmount } = render(
      <ThemeProvider theme={createAppTheme('dark')}>
        <MarkdownDialog title="Which colour?" markdown="" actions={['Red', 'Blue']} input={null} source="agent" onAnswer={noop} onLater={noop} />
      </ThemeProvider>,
    );
    let dlg = screen.getByRole('dialog', { name: /Which colour\?/ });
    expect(within(dlg).getByTestId('dialog-chip')).toHaveTextContent('Agent asks');
    expect(within(dlg).getByTestId('dialog-chip')).toHaveAttribute('data-kind', 'ask');
    expect(within(dlg).getByTestId('SmartToyOutlinedIcon')).toBeInTheDocument();
    const user = userEvent.setup();
    await user.hover(within(dlg).getByRole('button', { name: 'Later' }));
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Answer later (keeps it in the status bar)');
    unmount();
    render(
      <ThemeProvider theme={createAppTheme('light')}>
        <MarkdownDialog title="What I changed" markdown="- the glow" actions={['OK']} input={null} source="agent" kind="say" onAnswer={noop} onLater={noop} />
      </ThemeProvider>,
    );
    dlg = screen.getByRole('dialog', { name: /What I changed/ });
    expect(within(dlg).getByTestId('dialog-chip')).toHaveTextContent('Agent says');
    expect(within(dlg).getByTestId('dialog-chip')).toHaveAttribute('data-kind', 'say');
    expect(within(dlg).getByTestId('ChatOutlinedIcon')).toBeInTheDocument();
    expect(within(dlg).queryByText('Agent asks')).toBeNull();
    await user.hover(within(dlg).getByRole('button', { name: 'Later' }));
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Read later (keeps it in the status bar)');
  });

  it('a local dialog has no chip; a server dialog says "halugraph" whatever its kind', () => {
    const { unmount } = render(
      <ThemeProvider theme={createAppTheme('dark')}>
        <MarkdownDialog title="Local" markdown="" actions={['OK']} input={null} kind="say" onAnswer={noop} />
      </ThemeProvider>,
    );
    expect(screen.queryByTestId('dialog-chip')).toBeNull();
    unmount();
    render(
      <ThemeProvider theme={createAppTheme('dark')}>
        <MarkdownDialog title="Server" markdown="" actions={['OK']} input={null} source="server" kind="say" onAnswer={noop} />
      </ThemeProvider>,
    );
    expect(screen.getByTestId('dialog-chip')).toHaveTextContent('halugraph');
  });

  it('keeps the placeholder the agent gave', () => {
    render(
      <ThemeProvider theme={createAppTheme('dark')}>
        <MarkdownDialog title="Name?" markdown="" actions={['OK']} input={{ placeholder: 'e.g. Neon synth' }} onAnswer={noop} />
      </ThemeProvider>,
    );
    expect(screen.getByRole('textbox', { name: 'Your answer' })).toHaveAttribute('placeholder', 'e.g. Neon synth');
  });
});
