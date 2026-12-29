/** The terminal by touch (spec §11.1): the key row in the view, and the fingers on it. The meaning of a gesture: gesture.test.ts. */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { useStore } from '../state/store';
import { resetUiForTests } from '../state/ui';
import { resetViewForTests, useView } from '../state/view';
import { makeProject, makeServerState } from '../test/fixtures';
import { createAppTheme } from '../theme';
import { FakeTerminal, makeFakeConnect, resetFakeXterm } from './fakeXterm';
import * as launchTerminal from './launchTerminal';
import * as terminals from './terminals';
import { TerminalView } from './TerminalView';
import { SWIPE_HINT_KEY, useSwipeHint } from './touchInput';

vi.mock('./loadXterm', async () => {
  const m = await import('./fakeXterm');
  return { loadXterm: () => Promise.resolve(m.fakeXtermModule) };
});

const HINT = 'Swipe up or down to move in menus.';
const COLS = 80;

/** Without `running` the terminal has ended. */
async function show(form: 'phone' | 'desk', running = true) {
  useView.setState({ form });
  useStore.setState({ server: makeServerState({ project: makeProject({ terminal: { available: true, backend: 'x' } }), terminals: [{ id: 't1', title: 'bash', kind: 'shell', shell: 'bash', cols: COLS, rows: 24, running, createdAt: '2026-09-30T12:00:00Z' }] }) });
  const { connect, sockets } = makeFakeConnect();
  const view = render(
    <ThemeProvider theme={createAppTheme('dark')}>
      <TerminalView id="t1" connect={connect} />
    </ThemeProvider>,
  );
  await waitFor(() => expect(sockets).toHaveLength(1));
  const term = FakeTerminal.instances.at(-1)!;
  // a cell is 10 × 20 px
  const box = { left: 0, top: 0, width: term.cols * 10, height: term.rows * 20 };
  vi.spyOn(term.element!.querySelector('.xterm-screen')!, 'getBoundingClientRect').mockReturnValue(box as DOMRect);
  return { ...view, term, socket: sockets[0], host: screen.getByTestId('terminal-host') };
}
/** The main pointer is a finger. Returns the way back. */
function withFinger(): () => void {
  const real = window.matchMedia;
  window.matchMedia = ((q: string) => ({ matches: q === '(pointer: coarse)', media: q, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
  return () => void (window.matchMedia = real);
}
const key = (name: string) => within(screen.getByRole('toolbar', { name: 'Terminal keys' })).getByRole('button', { name });
const at = (x: number, y: number) => [{ clientX: x, clientY: y }];
function swipe(host: HTMLElement, from: number, to: number) {
  fireEvent.touchStart(host, { touches: at(50, from) });
  fireEvent.touchMove(host, { touches: at(50, to) });
  fireEvent.touchEnd(host, { touches: [] });
}

beforeEach(() => {
  localStorage.clear();
  resetFakeXterm();
  terminals.resetTerminalsForTests();
  resetUiForTests();
  resetViewForTests();
  useSwipeHint.setState({ seen: false });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('the phone form with a mouse (a narrow window): closing Find gives the terminal the keyboard back', async () => {
  const { term } = await show('phone');
  fireEvent.keyDown(term.textarea!, { key: 'F', code: 'KeyF', ctrlKey: true, shiftKey: true });
  fireEvent.keyDown(await screen.findByRole('textbox', { name: 'Find in terminal' }), { key: 'Escape' });
  expect(term.textarea).toHaveFocus();
});

describe('the key row', () => {
  it('is there in the phone form while the program runs, and nowhere with a mouse', async () => {
    const { unmount } = await show('desk');
    expect(screen.queryByRole('toolbar')).toBeNull();
    unmount();
    const phone = await show('phone');
    expect(within(screen.getByRole('toolbar')).getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual(['Escape', 'Tab', 'Ctrl', 'Paste', 'Swipe scrolls', 'Left', 'Up', 'Down', 'Right', 'Enter']);
    phone.unmount();
    await show('phone', false);
    expect(screen.queryByRole('toolbar')).toBeNull();
  });

  it('sends keys in the mode the program asked for and leaves the focus', async () => {
    const { term, socket } = await show('phone');
    fireEvent.click(key('Up'));
    term.modes.applicationCursorKeysMode = true;
    fireEvent.click(key('Up'));
    fireEvent.click(key('Enter'));
    expect(socket.input).toEqual(['\x1b[A', '\x1bOA', '\r']);
    expect(fireEvent.mouseDown(key('Enter'))).toBe(false); // the press that would take the focus is cancelled
  });

  it('Ctrl holds for one key, of the row or of the keyboard; the answer to a query does not use it up', async () => {
    const { term, socket } = await show('phone');
    fireEvent.click(key('Ctrl'));
    act(() => term.type('\x1b[1;1R'));
    expect(key('Ctrl')).toHaveAttribute('aria-pressed', 'true');
    act(() => term.type('c'));
    expect(key('Ctrl')).toHaveAttribute('aria-pressed', 'false');
    act(() => term.type('c'));
    fireEvent.click(key('Ctrl'));
    fireEvent.click(key('Left'));
    fireEvent.click(key('Ctrl'));
    fireEvent.click(key('Ctrl')); // a second press lets go
    act(() => term.type('d'));
    expect(socket.input).toEqual(['\x1b[1;1R', '\x03', 'c', '\x1b[1;5D', 'd']);
  });

  it('Paste: what the browser gives, else a text field', async () => {
    onTestFinished(withFinger());
    const { term, socket } = await show('phone');
    const readText = vi.fn().mockResolvedValueOnce('code-1').mockRejectedValueOnce(new Error('no'));
    vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { clipboard: { readText } }));
    fireEvent.click(key('Paste'));
    await waitFor(() => expect(socket.input).toEqual(['code-1']));
    expect(term.textarea).not.toHaveFocus();
    fireEvent.click(key('Paste'));
    const dialog = await screen.findByRole('dialog', { name: 'Paste into the terminal' });
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Text to paste' }), { target: { value: 'code-2' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Paste' }));
    expect(socket.input).toEqual(['code-1', 'code-2']);
    vi.unstubAllGlobals();
  });
});

describe('fingers', () => {
  it('a key, a swipe and a paste count as typed: the terminal of a start stays', async () => {
    const typed = vi.spyOn(launchTerminal, 'noteTyped');
    const { host, socket } = await show('phone');
    fireEvent.click(key('Enter'));
    expect(typed.mock.calls).toEqual([['t1']]);
    swipe(host, 100, 80);
    expect(typed).toHaveBeenCalledTimes(2);
    vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { clipboard: { readText: () => Promise.resolve('x') } }));
    fireEvent.click(key('Ctrl'));
    fireEvent.click(key('Paste'));
    await waitFor(() => expect(socket.input.at(-1)).toBe('x')); // as it is, not with Ctrl
    expect(typed).toHaveBeenCalledTimes(3);
    vi.unstubAllGlobals();
  });

  it('a swipe is an arrow key, also outside the phone form; the hint goes with the first one', async () => {
    const { host, socket } = await show('phone');
    expect(screen.getByText(HINT)).toBeInTheDocument();
    fireEvent.touchStart(host, { touches: at(50, 100) });
    fireEvent.touchMove(host, { touches: at(50, 80) });
    expect(socket.input).toEqual(['\x1b[A']);
    expect(screen.getByText(HINT)).toBeInTheDocument(); // not while the finger is down: the terminal would change its size
    fireEvent.touchEnd(host, { touches: [] });
    expect(screen.queryByText(HINT)).toBeNull();
    expect(localStorage.getItem(SWIPE_HINT_KEY)).toBe('1');
    act(() => useView.setState({ form: 'desk' }));
    swipe(host, 80, 100);
    expect(socket.input).toEqual(['\x1b[A', '\x1b[B']);
  });

  it('two fingers scroll; so does one with the switch on, until a key', async () => {
    const { host, term, socket } = await show('phone');
    fireEvent.touchStart(host, { touches: [...at(50, 100), ...at(90, 100)] });
    fireEvent.touchMove(host, { touches: [...at(50, 170), ...at(90, 170)] });
    fireEvent.touchEnd(host, { touches: [] });
    expect(term.scrolled).toBeLessThan(0);
    expect(socket.input).toEqual([]);
    fireEvent.click(key('Swipe scrolls'));
    term.scrolled = 0;
    swipe(host, 200, 100);
    expect(term.scrolled).toBeGreaterThan(0);
    expect(socket.input).toEqual([]);
    fireEvent.click(key('Down'));
    expect(key('Swipe scrolls')).toHaveAttribute('aria-pressed', 'false');
    swipe(host, 200, 180);
    expect(socket.input).toEqual(['\x1b[B', '\x1b[A']);
  });

  it('a tap opens a link without the keyboard; elsewhere the browser goes on', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const { host, term } = await show('phone');
    term.lines = ['see https://example.com/x now'];
    const tap = (x: number) => {
      fireEvent.touchStart(host, { touches: at(x, 10) });
      return fireEvent.touchEnd(host, { touches: [] });
    };
    expect(tap(100)).toBe(false);
    expect(open).toHaveBeenCalledWith('https://example.com/x', '_blank', 'noopener,noreferrer');
    expect(tap(10)).toBe(true);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('a hold selects the word and opens the menu, on a link with its own entries', async () => {
    const { host, term } = await show('phone');
    term.lines = ['word https://example.com/x'];
    vi.useFakeTimers();
    const hold = (x: number) => {
      fireEvent.touchStart(host, { touches: at(x, 10) });
      act(() => void vi.advanceTimersByTime(500));
      fireEvent.touchEnd(host, { touches: [] });
      vi.useRealTimers();
    };
    hold(10);
    expect(term.selection).toBe('word');
    const menu = await screen.findByRole('menu', { name: 'Terminal' });
    expect(within(menu).queryByRole('menuitem', { name: 'Open link' })).toBeNull();
    expect(menu).not.toHaveTextContent('Ctrl');
    fireEvent.keyDown(menu, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    vi.useFakeTimers();
    hold(100);
    expect(await screen.findByRole('menuitem', { name: 'Open link' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Copy link' })).toBeInTheDocument();
  });
});

it('on a phone a terminal that is shown does not bring up the keyboard; elsewhere it gets it', async () => {
  const mouse = withFinger();
  try {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(300);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(300);
    vi.spyOn(terminals, 'takePendingTerminalFocus').mockReturnValue(true); // it was opened with the keyboard
    const phone = await show('phone');
    expect(phone.term.textarea).not.toHaveFocus();
    phone.unmount();
    const tablet = await show('desk');
    await waitFor(() => expect(tablet.term.textarea).toHaveFocus());
    expect(screen.getByRole('toolbar', { name: 'Terminal keys' })).toBeInTheDocument();
  } finally {
    mouse();
  }
});
