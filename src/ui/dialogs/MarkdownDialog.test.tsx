import { render, screen } from '@testing-library/react';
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

  it('keeps the placeholder the agent gave', () => {
    render(
      <ThemeProvider theme={createAppTheme('dark')}>
        <MarkdownDialog title="Name?" markdown="" actions={['OK']} input={{ placeholder: 'e.g. Neon synth' }} onAnswer={noop} />
      </ThemeProvider>,
    );
    expect(screen.getByRole('textbox', { name: 'Your answer' })).toHaveAttribute('placeholder', 'e.g. Neon synth');
  });
});
