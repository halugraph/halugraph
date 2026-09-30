import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import type { ReactElement } from 'react';
import { useStore } from '../state/store';
import { resetUiForTests, useUi } from '../state/ui';
import { resetWorkbenchForTests, workbench } from '../state/workbench';
import { makeProject, makeServerState } from '../test/fixtures';
import { createAppTheme } from '../theme';
import { CopyButton, copyText, shellQuote } from './CopyButton';
import { quotePosix } from '../../shared/shellCommands';

const initial = useStore.getState();
const wrap = (ui: ReactElement, mode: 'dark' | 'light' = 'dark') => render(<ThemeProvider theme={createAppTheme(mode)}>{ui}</ThemeProvider>);

const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
const execDescriptor = Object.getOwnPropertyDescriptor(document, 'execCommand');

beforeEach(() => {
  resetUiForTests();
  resetWorkbenchForTests();
  useStore.setState(initial, true);
  useStore.setState({ server: makeServerState({ project: makeProject({ root: '/home/ada/my synth' }) }) });
});
afterEach(() => {
  vi.restoreAllMocks();
  // tests below replace the clipboard / execCommand: put the originals back
  if (clipboardDescriptor) Object.defineProperty(navigator, 'clipboard', clipboardDescriptor);
  else Reflect.deleteProperty(navigator, 'clipboard');
  if (execDescriptor) Object.defineProperty(document, 'execCommand', execDescriptor);
  else Reflect.deleteProperty(document, 'execCommand');
});

describe('shellQuote', () => {
  it.each([
    ['/home/ada/project', '/home/ada/project'],
    ['/tmp/a-b_c.d/e+f=g,h@i%j:k', '/tmp/a-b_c.d/e+f=g,h@i%j:k'],
    ['/home/ada/my synth', "'/home/ada/my synth'"],
    ["/home/ada/it's mine", "'/home/ada/it'\\''s mine'"],
    ['/tmp/e2e project ✨', "'/tmp/e2e project ✨'"],
    ['/tmp/$HOME/`x`', "'/tmp/$HOME/`x`'"],
    ['', "''"],
  ])('%j → %j', (input, expected) => {
    expect(shellQuote(input)).toBe(expected);
  });

  it('is POSIX quoting only: Windows shells get their own (shellCommands.ts)', () => {
    // double quotes would expand $ and ` in bash / PowerShell and % in cmd
    expect(shellQuote('C:\\Users\\Ada\\my synth')).toBe("'C:\\Users\\Ada\\my synth'");
    expect(shellQuote).toBe(quotePosix);
  });
});

describe('copyText', () => {
  it('writes to the async clipboard', async () => {
    userEvent.setup(); // installs a clipboard stub on navigator
    await expect(copyText('hello ✨')).resolves.toBe(true);
    await expect(navigator.clipboard.readText()).resolves.toBe('hello ✨');
  });

  it('falls back to execCommand when the clipboard API rejects', async () => {
    const writeText = vi.fn(async () => {
      throw new Error('denied');
    });
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const exec = vi.fn(() => true);
    Object.defineProperty(document, 'execCommand', { value: exec, configurable: true });
    await expect(copyText('x')).resolves.toBe(true);
    expect(exec).toHaveBeenCalledWith('copy');
    expect(document.querySelector('textarea')).toBeNull(); // helper element removed again
  });

  it('resolves false when nothing works', async () => {
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
    Object.defineProperty(document, 'execCommand', { value: () => false, configurable: true });
    await expect(copyText('x')).resolves.toBe(false);
  });
});

describe('CopyButton', () => {
  it('copies, confirms with "Copied" and resets after a moment', async () => {
    const user = userEvent.setup();
    wrap(<CopyButton text="claude" label="command" />);
    const btn = screen.getByRole('button', { name: 'Copy command' });
    await user.click(btn);
    await expect(navigator.clipboard.readText()).resolves.toBe('claude');
    expect(screen.getByRole('button', { name: 'Copied command' })).toBeInTheDocument();
  });

  it('returns to the idle label after the confirmation delay', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      wrap(<CopyButton text="claude" label="command" />);
      await user.click(screen.getByRole('button', { name: 'Copy command' }));
      expect(await screen.findByRole('button', { name: 'Copied command' })).toBeInTheDocument();
      await act(async () => {
        vi.advanceTimersByTime(2000);
      });
      expect(screen.getByRole('button', { name: 'Copy command' })).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows an error toast when copying fails', async () => {
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
    Object.defineProperty(document, 'execCommand', { value: () => false, configurable: true });
    wrap(<CopyButton text="x" label="path" />);
    await act(async () => {
      screen.getByRole('button', { name: 'Copy path' }).click();
    });
    expect(useUi.getState().toasts.at(-1)).toMatchObject({ level: 'error' });
    expect(useUi.getState().toasts.at(-1)?.message).toMatch(/Could not copy/);
  });
});

