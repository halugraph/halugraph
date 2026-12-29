import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import type { TerminalInfo } from '../../shared/types';
import { installGlobalKeybindings } from '../commands/keybindings';
import { __resetCommandsForTests, registerCommand } from '../commands/registry';
import { useStore } from '../state/store';
import { resetUiForTests, useUi } from '../state/ui';
import { workbench } from '../state/workbench';
import { makeGraph, makeProject, makeServerState } from '../test/fixtures';
import { createAppTheme } from '../theme';
import { FakeFitAddon, FakeSearchAddon, FakeTerminal, FakeWebLinksAddon, makeFakeConnect, resetFakeXterm } from './fakeXterm';
import { useLauncher } from '../launcher/state';
import { SCREEN_READER_KEY, closeTerminal, newTerminal, readScreenReaderSetting, restartTerminal, resetTerminalsForTests, setTerminalScreenReader, toggleTerminal, useTerminalUi } from './terminals';
import { TerminalView, sessionLabel, statusText } from './TerminalView';
import { ANSI_LIGHT } from './theme';

vi.mock('./loadXterm', async () => {
  const m = await import('./fakeXterm');
  return { loadXterm: () => Promise.resolve(m.fakeXtermModule) };
});
vi.mock('./terminals', async (importOriginal) => {
  const orig = await importOriginal<typeof import('./terminals')>();
  return { ...orig, toggleTerminal: vi.fn(), newTerminal: vi.fn(), restartTerminal: vi.fn(), closeTerminal: vi.fn() };
});

const initial = useStore.getState();

function info(patch: Partial<TerminalInfo> = {}): TerminalInfo {
  return { id: 't1', title: 'bash', kind: 'shell', shell: 'bash', cols: 80, rows: 24, running: true, createdAt: '2026-09-30T12:00:00Z', ...patch };
}

function setServer(terminals: TerminalInfo[], platform = 'linux') {
  useStore.setState({ server: makeServerState({ project: makeProject({ platform, terminal: { available: true, backend: '@lydell/node-pty' } }), terminals }) });
}

function renderView(mode: 'dark' | 'light' = 'dark', id = 't1') {
  const fake = makeFakeConnect();
  const utils = render(
    <ThemeProvider theme={createAppTheme(mode)}>
      <TerminalView id={id} connect={fake.connect} />
    </ThemeProvider>,
  );
  const rerenderMode = (m: 'dark' | 'light') =>
    utils.rerender(
      <ThemeProvider theme={createAppTheme(m)}>
        <TerminalView id={id} connect={fake.connect} />
      </ThemeProvider>,
    );
  return { ...utils, fake, rerenderMode };
}

async function ready() {
  await waitFor(() => expect(FakeTerminal.instances.length).toBeGreaterThan(0));
  return FakeTerminal.instances[FakeTerminal.instances.length - 1];
}

let size = { w: 800, h: 300 };
let roCallbacks: Array<() => void> = [];

beforeEach(() => {
  resetFakeXterm();
  resetTerminalsForTests();
  resetUiForTests();
  __resetCommandsForTests();
  useStore.setState(initial, true);
  setServer([info()]);
  size = { w: 800, h: 300 };
  roCallbacks = [];
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => size.w);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(() => size.h);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(cb: () => void) {
        roCallbacks.push(cb);
      }
      observe() {}
      disconnect() {}
      unobserve() {}
    },
  );
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    cb(0);
    return 0; // ran synchronously: nothing pending
  });
  vi.mocked(toggleTerminal).mockClear();
  vi.mocked(newTerminal).mockClear();
  vi.mocked(restartTerminal).mockClear();
  vi.mocked(closeTerminal).mockClear();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('TerminalView — xterm setup', () => {
  it('lazy-loads xterm, opens it in the tab with the MUI theme, unicode 11 and all addons', async () => {
    renderView('dark');
    const term = await ready();
    expect(term.element?.isConnected).toBe(true);
    expect(term.options.theme).toMatchObject({ background: createAppTheme('dark').palette.hlg.sidebar });
    expect(term.options.allowProposedApi).toBe(true);
    expect(term.options.minimumContrastRatio).toBe(4.5);
    expect(term.options.macOptionClickForcesSelection).toBe(true); // Option+drag selects in a program that takes the mouse
    expect(term.unicode.activeVersion).toBe('11');
    expect(term.addons).toHaveLength(4);
    expect(term.options.windowsPty).toBeUndefined();
  });

  it('uses ConPTY mode for a Windows server', async () => {
    setServer([info()], 'win32');
    renderView();
    const term = await ready();
    expect(term.options.windowsPty).toEqual({ backend: 'conpty' });
  });

  it('follows a theme switch live (no remount)', async () => {
    const { rerenderMode } = renderView('dark');
    const term = await ready();
    rerenderMode('light');
    expect(FakeTerminal.instances).toHaveLength(1);
    expect(term.options.theme).toMatchObject({ background: createAppTheme('light').palette.hlg.sidebar, yellow: ANSI_LIGHT.yellow });
  });

  it('is a modal key scope and names the session', async () => {
    const { container } = renderView();
    await ready();
    const root = container.querySelector('[data-tour="terminal:t1"]')!;
    expect(root.getAttribute('data-keyscope')).toBe('modal');
    expect(container.querySelector('[data-terminal-id="t1"]')).not.toBeNull();
  });

  it('unmount disposes xterm and closes the socket; a load finishing after unmount creates nothing', async () => {
    const { unmount, fake } = renderView();
    const term = await ready();
    unmount();
    expect(term.disposed).toBe(true);
    expect(fake.sockets[0].closed).toBe(true);
    const r2 = renderView();
    r2.unmount(); // before the (resolved) import's then-callback ran
    await act(async () => {});
    expect(FakeTerminal.instances).toHaveLength(1);
  });
});

describe('TerminalView — I/O', () => {
  it('connects to its session with the server size and writes output', async () => {
    const { fake } = renderView();
    const term = await ready();
    expect(fake.sockets[0].options).toMatchObject({ id: 't1', size: { cols: 80, rows: 24 } });
    act(() => fake.sockets[0].output('hello ✨\r\n'));
    term.parse();
    expect(term.screen).toBe('hello ✨\r\n');
  });

  it('sends typed input and binary input (mouse reports) to the shell', async () => {
    const { fake } = renderView();
    const term = await ready();
    term.type('echo hi\r');
    expect(fake.sockets[0].input).toEqual(['echo hi\r']);
  });

  it('drops xterm answers to queries found in the replay — until the replay is parsed — and passes live ones', async () => {
    const { fake } = renderView();
    const term = await ready();
    const s = fake.sockets[0];
    act(() => {
      s.setState('open');
      s.handlers.onReplay!('start');
      s.output('old prompt $ \x1b[6n\x1b[c');
      s.handlers.onReplay!('end');
    });
    // xterm has not parsed yet: the end frame alone must not open the gate
    term.parse();
    expect(s.input).toEqual([]);
    term.type('ls\r');
    expect(s.input).toEqual(['ls\r']);
    s.output('\x1b[6n'); // a live query (e.g. a TUI asking for the cursor) is answered
    term.parse();
    expect(s.input).toEqual(['ls\r', '\x1b[1;1R']);
  });

  it('input typed while the replay is still being parsed is dropped too (documented)', async () => {
    const { fake } = renderView();
    const term = await ready();
    const s = fake.sockets[0];
    act(() => {
      s.handlers.onReplay!('start');
      s.output('x');
      s.handlers.onReplay!('end');
    });
    term.type('early');
    term.parse();
    term.type('late');
    expect(s.input).toEqual(['late']);
  });

  it('a reconnect replay clears the screen first (the server replays its whole buffer)', async () => {
    const { fake } = renderView();
    const term = await ready();
    const s = fake.sockets[0];
    act(() => {
      s.handlers.onReplay!('start');
      s.output('A');
      s.handlers.onReplay!('end');
    });
    term.parse();
    expect(term.resets).toBe(0); // the first replay on a fresh terminal needs no reset
    act(() => {
      s.setState('reconnecting');
      s.setState('open');
      s.handlers.onReplay!('start');
      s.output('A');
      s.handlers.onReplay!('end');
    });
    term.parse();
    expect(term.resets).toBe(1);
    expect(term.screen).toBe('A');
  });

  it('a dropped connection mid-replay does not leave input blocked', async () => {
    const { fake } = renderView();
    const term = await ready();
    const s = fake.sockets[0];
    act(() => {
      s.handlers.onReplay!('start');
      s.setState('reconnecting');
      s.setState('open');
    });
    term.type('x');
    expect(s.input).toEqual(['x']);
  });
});

describe('TerminalView — fit / resize', () => {
  it('fits to the tab on start and asks the socket for that size', async () => {
    FakeFitAddon.dims = { cols: 120, rows: 33 };
    const { fake } = renderView();
    const term = await ready();
    expect([term.cols, term.rows]).toEqual([120, 33]);
    expect(fake.sockets[0].resizes).toEqual([[120, 33]]);
  });

  it('refits when the dock resizes (ResizeObserver) — the socket debounces', async () => {
    const { fake } = renderView();
    await ready();
    FakeFitAddon.dims = { cols: 90, rows: 20 };
    act(() => roCallbacks.forEach((cb) => cb()));
    FakeFitAddon.dims = { cols: 91, rows: 20 };
    act(() => roCallbacks.forEach((cb) => cb()));
    expect(fake.sockets[0].resizes.slice(-2)).toEqual([
      [90, 20],
      [91, 20],
    ]);
  });

  it('never fits a hidden (0×0) tab, nor to a nonsense proposal', async () => {
    size = { w: 0, h: 0 };
    const { fake } = renderView();
    const term = await ready();
    expect(fake.sockets[0].resizes).toEqual([]);
    expect([term.cols, term.rows]).toEqual([80, 24]);
    size = { w: 500, h: 200 };
    FakeFitAddon.dims = undefined;
    act(() => roCallbacks.forEach((cb) => cb()));
    FakeFitAddon.dims = { cols: Number.NaN, rows: 5 };
    act(() => roCallbacks.forEach((cb) => cb()));
    expect(fake.sockets[0].resizes).toEqual([]);
  });

  it('reports the size another client set to the socket (no echo resize)', async () => {
    const { fake } = renderView();
    await ready();
    act(() => setServer([info({ cols: 132, rows: 40 })]));
    expect(fake.sockets[0].serverSizes).toContainEqual([132, 40]);
  });
});

describe('TerminalView — keys', () => {
  const keydown = (el: Element, init: KeyboardEventInit) => {
    const ev = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
    act(() => {
      el.dispatchEvent(ev);
    });
    return ev;
  };

  it('global bindings never run inside; their browser defaults are blocked; the shell gets the keys', async () => {
    const runs: string[] = [];
    registerCommand({ id: 'compile', title: 'Compile', category: 'Run', keys: 'F5', run: () => void runs.push('compile') });
    registerCommand({ id: 'save', title: 'Save', category: 'File', keys: 'Ctrl+S', run: () => void runs.push('save') });
    registerCommand({ id: 'palette', title: 'Palette', category: 'Edit', keys: 'F1', run: () => void runs.push('palette') });
    const off = installGlobalKeybindings(window, { isMac: false });
    const { fake } = renderView();
    const term = await ready();
    const f5 = keydown(term.textarea!, { key: 'F5', code: 'F5' });
    const s = keydown(term.textarea!, { key: 's', code: 'KeyS', ctrlKey: true });
    const m = keydown(term.textarea!, { key: 'F1', code: 'F1' }); // a key the (fake) xterm leaves alone
    await act(async () => {});
    expect(runs).toEqual([]);
    expect(f5.defaultPrevented).toBe(true); // F5 cannot reload the page
    expect(s.defaultPrevented).toBe(true);
    expect(m.defaultPrevented).toBe(true);
    expect(fake.sockets[0].input).toEqual(['\x1b[15~', '\x13']);
    off();
  });

  it('Ctrl+Shift+F opens Find; typing searches; Enter / Shift+Enter walk; Esc closes and refocuses', async () => {
    renderView();
    const term = await ready();
    const ev = keydown(term.textarea!, { key: 'F', code: 'KeyF', ctrlKey: true, shiftKey: true });
    expect(ev.defaultPrevented).toBe(true);
    const box = await screen.findByRole('textbox', { name: 'Find in terminal' });
    await waitFor(() => expect(box).toHaveFocus());
    fireEvent.change(box, { target: { value: 'err' } });
    expect(FakeSearchAddon.last!.calls).toContain('next:err');
    await screen.findByText('1 of 3');
    fireEvent.keyDown(box, { key: 'Enter', shiftKey: true });
    expect(FakeSearchAddon.last!.calls[FakeSearchAddon.last!.calls.length - 1]).toBe('prev:err');
    await screen.findByText('3 of 3');
    fireEvent.keyDown(box, { key: 'Escape' });
    expect(screen.queryByRole('textbox', { name: 'Find in terminal' })).toBeNull();
    expect(term.textarea).toHaveFocus();
    expect(FakeSearchAddon.last!.calls).toContain('clear');
  });

  it('Ctrl+Shift+C copies the selection; Ctrl+Shift+V leaves the paste to the browser', async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText, readText: vi.fn() } });
    const { fake } = renderView();
    const term = await ready();
    term.selection = 'copied text';
    const c = keydown(term.textarea!, { key: 'C', code: 'KeyC', ctrlKey: true, shiftKey: true });
    expect(c.defaultPrevented).toBe(true);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('copied text'));
    const v = keydown(term.textarea!, { key: 'V', code: 'KeyV', ctrlKey: true, shiftKey: true });
    expect(v.defaultPrevented).toBe(false); // the browser's paste event reaches xterm
    expect(fake.sockets[0].input).toEqual([]);
  });

  it('Ctrl+` leaves the terminal and Ctrl+Shift+` opens another one — handled by the terminal itself', async () => {
    renderView();
    const term = await ready();
    const t = keydown(term.textarea!, { key: '`', code: 'Backquote', ctrlKey: true });
    const n = keydown(term.textarea!, { key: '~', code: 'Backquote', ctrlKey: true, shiftKey: true });
    expect(t.defaultPrevented && n.defaultPrevented).toBe(true);
    expect(toggleTerminal).toHaveBeenCalledTimes(1);
    expect(newTerminal).toHaveBeenCalledTimes(1);
  });

  it('on a Windows server Ctrl+C copies only with a selection', async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText, readText: vi.fn() } });
    setServer([info()], 'win32');
    const { fake } = renderView();
    const term = await ready();
    keydown(term.textarea!, { key: 'c', code: 'KeyC', ctrlKey: true });
    expect(fake.sockets[0].input).toEqual(['\x03']);
    term.selection = 'sel';
    keydown(term.textarea!, { key: 'c', code: 'KeyC', ctrlKey: true });
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('sel'));
    expect(fake.sockets[0].input).toEqual(['\x03']);
  });
});

describe('TerminalView — clipboard: a failed copy, OSC 52, the kept selection', () => {
  const keydown = (el: Element, init: KeyboardEventInit) => {
    const ev = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
    el.dispatchEvent(ev);
    return ev;
  };
  const osc52 = (text: string) => `\x1b]52;c;${btoa(String.fromCharCode(...new TextEncoder().encode(text)))}\x07`;
  const flush = () => act(async () => {});
  const mousemove = (el: Element, buttons = 0) => el.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, cancelable: true, buttons, clientX: 20, clientY: 20 }));

  function stubClipboard(writeText: (t: string) => Promise<void>) {
    const readText = vi.fn(async () => 'never read');
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText: vi.fn(writeText), readText } });
    return { writeText: navigator.clipboard.writeText as ReturnType<typeof vi.fn>, readText };
  }

  it('Ctrl+Shift+C: when the browser refuses the clipboard (both ways), it says so — a copy never fails silently', async () => {
    stubClipboard(async () => {
      throw new DOMException('Write permission denied.', 'NotAllowedError');
    });
    // (jsdom has no document.execCommand: the legacy way fails too)
    renderView();
    const term = await ready();
    term.selection = 'kept';
    keydown(term.textarea!, { key: 'C', code: 'KeyC', ctrlKey: true, shiftKey: true });
    await waitFor(() => expect(useUi.getState().toasts.at(-1)?.title).toBe('Copy'));
    expect(useUi.getState().toasts.at(-1)!.message).toMatch(/browser did not allow/);
    expect(term.selection).toBe('kept'); // nothing copied: the selection stays for another try
  });

  it('OSC 52 from the program (copy on select: Claude Code, OpenCode) writes the clipboard while the terminal has the keyboard', async () => {
    const { writeText, readText } = stubClipboard(async () => {});
    const { fake } = renderView();
    const term = await ready();
    act(() => fake.sockets[0].setState('open'));
    term.focus();
    fake.sockets[0].output(osc52('copied by the program ✨'));
    act(() => term.parse());
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('copied by the program ✨'));
    // a query is never answered and never reads the clipboard; a clear never empties it
    fake.sockets[0].output('\x1b]52;c;?\x07\x1b]52;c;\x07\x1b]52;c;!!\x1b\\');
    act(() => term.parse());
    await flush();
    expect(readText).not.toHaveBeenCalled();
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(fake.sockets[0].input).toEqual([]);
  });

  it('OSC 52 is ignored while the terminal does not have the keyboard (a background program, another tab)', async () => {
    const { writeText } = stubClipboard(async () => {});
    const { fake } = renderView();
    const term = await ready();
    act(() => fake.sockets[0].setState('open'));
    const elsewhere = document.createElement('button');
    document.body.appendChild(elsewhere);
    elsewhere.focus();
    fake.sockets[0].output(osc52('sneaky'));
    act(() => term.parse());
    await flush();
    expect(writeText).not.toHaveBeenCalled();
    elsewhere.remove();
  });

  it('OSC 52 is ignored while the browser window is in the background, even with the terminal focused inside it', async () => {
    const { writeText } = stubClipboard(async () => {});
    const { fake } = renderView();
    const term = await ready();
    act(() => fake.sockets[0].setState('open'));
    term.focus();
    const hasFocus = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    try {
      fake.sockets[0].output(osc52('while away'));
      act(() => term.parse());
      await flush();
      expect(writeText).not.toHaveBeenCalled();
    } finally {
      hasFocus.mockRestore();
    }
    fake.sockets[0].output(osc52('back'));
    act(() => term.parse());
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('back'));
  });

  it('OSC 52 in the replayed output (reload, reconnect) never copies again — even with the keyboard in the terminal', async () => {
    const { writeText } = stubClipboard(async () => {});
    const { fake } = renderView();
    const term = await ready();
    term.focus();
    act(() => fake.sockets[0].setState('open'));
    act(() => fake.sockets[0].handlers.onReplay!('start'));
    fake.sockets[0].output(osc52('old copy'));
    act(() => fake.sockets[0].handlers.onReplay!('end'));
    act(() => term.parse()); // the replay and the drain are parsed
    await flush();
    expect(writeText).not.toHaveBeenCalled();
    fake.sockets[0].output(osc52('new copy'));
    act(() => term.parse());
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('new copy'));
    expect(writeText).toHaveBeenCalledTimes(1);
  });

  it('a refused OSC 52 copy says how to copy instead', async () => {
    stubClipboard(async () => {
      throw new DOMException('Document is not focused.', 'NotAllowedError');
    });
    const { fake } = renderView();
    const term = await ready();
    act(() => fake.sockets[0].setState('open'));
    term.focus();
    fake.sockets[0].output(osc52('x'));
    act(() => term.parse());
    await waitFor(() => expect(useUi.getState().toasts.at(-1)?.message).toMatch(/Shift/));
  });

  it('a selection made with Shift in a program that tracks every mouse move survives the moves (they are not reported while it stands)', async () => {
    renderView();
    const term = await ready();
    term.modes.mouseTrackingMode = 'any';
    // nothing selected: moves are reported to the program
    mousemove(term.element!);
    expect(term.mouseReports).toBe(1);
    // a selection (Shift+drag): the hand moves on, the selection stays — Ctrl+Shift+C still has it
    term.selection = 'pick-me';
    mousemove(term.element!);
    mousemove(term.element!);
    expect(term.selection).toBe('pick-me');
    expect(term.mouseReports).toBe(1);
    // gone (copied, a click, a key): reported again
    term.clearSelection();
    mousemove(term.element!);
    expect(term.mouseReports).toBe(2);
  });

  it('the kept selection never blocks moves in other mouse modes (links still hover in a plain shell)', async () => {
    renderView();
    const term = await ready();
    const seen = vi.fn();
    term.element!.addEventListener('mousemove', seen);
    term.selection = 'sel';
    for (const mode of ['none', 'x10', 'vt200', 'drag'] as const) {
      term.modes.mouseTrackingMode = mode;
      mousemove(term.element!);
    }
    term.modes.mouseTrackingMode = 'any';
    mousemove(term.element!, 1); // a drag (a button held) is xterm's own business
    expect(seen).toHaveBeenCalledTimes(5);
    expect(term.selection).toBe('sel');
  });
});

describe('TerminalView — links', () => {
  it('a project path in the output opens its graph / node type; URLs open in a new tab', async () => {
    const openGraph = vi.spyOn(workbench, 'openGraph').mockImplementation(() => {});
    const openNodeType = vi.spyOn(workbench, 'openNodeType').mockImplementation(() => {});
    useStore.getState().createGraph('main', makeGraph());
    useStore.setState((s) => ({ nodeTypes: { ...s.nodeTypes, 'ui/button': { ...(s.nodeTypes['ui/button'] ?? {}), name: 'ui/button' } as never } }));
    renderView();
    const term = await ready();
    term.lines = ['M graphs/main.yml nodes/ui/button.yaml graphs/nope.yml'];
    let links: Array<{ text: string; range: { start: { x: number }; end: { x: number } }; activate(e: unknown, t: string): void }> | undefined;
    term.linkProviders[0].provideLinks(1, (l) => (links = l));
    expect(links!.map((l) => [l.text, l.range.start.x, l.range.end.x])).toEqual([
      ['graphs/main.yml', 3, 17],
      ['nodes/ui/button.yaml', 19, 38],
    ]);
    links![0].activate(null, links![0].text);
    links![1].activate(null, links![1].text);
    expect(openGraph).toHaveBeenCalledWith('main');
    expect(openNodeType).toHaveBeenCalledWith('ui/button');
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    const ev = new MouseEvent('click', { cancelable: true });
    FakeWebLinksAddon.last!.handler!(ev, 'https://example.com/x');
    expect(open).toHaveBeenCalledWith('https://example.com/x', '_blank', 'noopener,noreferrer');
  });

  it('lines without project paths give no links', async () => {
    renderView();
    const term = await ready();
    term.lines = ['nothing here'];
    let links: unknown = 'unset';
    term.linkProviders[0].provideLinks(1, (l) => (links = l));
    expect(links).toBeUndefined();
    term.linkProviders[0].provideLinks(5, (l) => (links = l));
    expect(links).toBeUndefined();
  });
});

describe('TerminalView — status strip and menu', () => {
  it('shows the shell and Running once connected', async () => {
    const { fake } = renderView();
    await ready();
    expect(screen.getByTestId('terminal-status')).toHaveTextContent('bash');
    act(() => fake.sockets[0].setState('open'));
    expect(screen.getByTestId('terminal-state')).toHaveTextContent('Running');
    act(() => fake.sockets[0].setState('reconnecting'));
    expect(screen.getByTestId('terminal-state')).toHaveTextContent('Reconnecting…');
    expect(screen.getByRole('status')).toHaveTextContent('Reconnecting…');
  });

  it('an exit shows the code and offers Restart; Close asks through closeTerminal', async () => {
    const { fake } = renderView();
    await ready();
    expect(screen.queryByRole('button', { name: 'Restart' })).toBeNull();
    act(() => fake.sockets[0].handlers.onExit!(3, null));
    expect(screen.getByTestId('terminal-state')).toHaveTextContent('Exited with code 3');
    fireEvent.click(screen.getByRole('button', { name: 'Restart' }));
    expect(restartTerminal).toHaveBeenCalledWith('t1');
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(closeTerminal).toHaveBeenCalledWith('t1');
  });

  it('(brands, spec §13.18) an ended agent the site no longer offers has no Restart, only Close', async () => {
    setServer([info({ kind: 'agent', agent: 'codex' })]);
    useLauncher.setState({ offered: ['claude'] });
    try {
      const { fake } = renderView();
      await ready();
      act(() => fake.sockets[0].handlers.onExit!(0, null));
      expect(screen.queryByRole('button', { name: 'Restart' })).toBeNull();
      expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument();
      act(() => useLauncher.setState({ offered: ['codex'] }));
      expect(screen.getByRole('button', { name: 'Restart' })).toBeInTheDocument();
    } finally {
      act(() => useLauncher.setState({ offered: null }));
    }
  });

  it('an ended session (server restarted) stops the socket and says so', async () => {
    const { fake } = renderView();
    await ready();
    act(() => useTerminalUi.setState({ ended: { t1: 'server-restarted' } }));
    expect(fake.sockets[0].closed).toBe(true);
    expect(screen.getByTestId('terminal-state')).toHaveTextContent('Ended — the halugraph server restarted');
    expect(screen.getByRole('button', { name: 'Restart' })).toBeInTheDocument();
  });

  it('agent sessions name the agent', async () => {
    setServer([info({ kind: 'agent', agent: 'codex', title: 'codex' })]);
    renderView();
    await ready();
    expect(screen.getByTestId('terminal-status')).toHaveTextContent('Codex · bash');
  });

  it('right-click opens Copy / Paste / Select all / Clear / Find… / Close terminal', async () => {
    const readText = vi.fn(async () => 'pasted');
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText: vi.fn(async () => {}), readText } });
    const { fake } = renderView();
    const term = await ready();
    fireEvent.contextMenu(screen.getByTestId('terminal-host'), { clientX: 10, clientY: 10 });
    const menu = await screen.findByRole('menu', { name: 'Terminal' });
    expect([...menu.querySelectorAll('[role="menuitem"]')].map((m) => m.textContent?.replace(/Ctrl.*$/, ''))).toEqual(['Copy', 'Paste', 'Select all', 'Clear', 'Find…', 'Close terminal']);
    expect(menu.closest('[data-keyscope="modal"]')).not.toBeNull();
    fireEvent.click(screen.getByRole('menuitem', { name: /Paste/ }));
    await waitFor(() => expect(fake.sockets[0].input).toEqual(['pasted']));
    expect(term.textarea).toHaveFocus();
  });
});

describe('TerminalView — screen reader mode (a11y)', () => {
  // Without it xterm's rows are aria-hidden: a screen reader hears nothing of the output.
  it('is off by default; the right-click menu turns it on live, for every open terminal, and it is remembered', async () => {
    setServer([info(), info({ id: 't2' })]);
    renderView('dark', 't1');
    const first = await ready();
    renderView('dark', 't2');
    await waitFor(() => expect(FakeTerminal.instances).toHaveLength(2));
    const second = FakeTerminal.instances[1];
    expect(first.options.screenReaderMode).toBe(false);
    fireEvent.contextMenu(screen.getAllByTestId('terminal-host')[0], { clientX: 10, clientY: 10 });
    const item = await screen.findByRole('menuitemcheckbox', { name: 'Screen reader mode' });
    expect(item).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(item);
    expect(first.options.screenReaderMode).toBe(true);
    expect(second.options.screenReaderMode).toBe(true);
    expect(useTerminalUi.getState().screenReader).toBe(true);
    expect(JSON.parse(localStorage.getItem(SCREEN_READER_KEY)!)).toBe(true);
    // a terminal opened later starts with it
    setServer([info(), info({ id: 't2' }), info({ id: 't3' })]);
    renderView('dark', 't3');
    await waitFor(() => expect(FakeTerminal.instances).toHaveLength(3));
    expect(FakeTerminal.instances[2].options.screenReaderMode).toBe(true);
    fireEvent.contextMenu(screen.getAllByTestId('terminal-host')[0], { clientX: 10, clientY: 10 });
    expect(await screen.findByRole('menuitemcheckbox', { name: 'Screen reader mode' })).toHaveAttribute('aria-checked', 'true');
  });

  it('the stored choice is read at start; unreadable storage means off', () => {
    localStorage.setItem(SCREEN_READER_KEY, 'true');
    expect(readScreenReaderSetting()).toBe(true);
    localStorage.setItem(SCREEN_READER_KEY, '{nope');
    expect(readScreenReaderSetting()).toBe(false);
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    expect(readScreenReaderSetting()).toBe(false);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    expect(() => setTerminalScreenReader(true)).not.toThrow();
    expect(useTerminalUi.getState().screenReader).toBe(true);
  });
});

describe('labels', () => {
  it('sessionLabel', () => {
    expect(sessionLabel(undefined)).toBe('Terminal');
    expect(sessionLabel(info({ shell: 'gitbash' }))).toBe('Git Bash');
    expect(sessionLabel(info({ shell: 'powershell', kind: 'agent', agent: 'claude' }))).toBe('Claude Code · PowerShell');
  });

  it('statusText', () => {
    const base = { exit: null, running: true, link: 'open' as const, ended: undefined, loading: false, failed: null };
    expect(statusText(base)).toBe('Running');
    expect(statusText({ ...base, exit: { code: 0, signal: null } })).toBe('Exited with code 0');
    expect(statusText({ ...base, exit: { code: null, signal: 'SIGKILL' } })).toBe('Exited (SIGKILL)');
    expect(statusText({ ...base, running: false })).toBe('Exited');
    expect(statusText({ ...base, ended: 'gone' })).toBe('Ended');
    expect(statusText({ ...base, loading: true })).toBe('Starting…');
    expect(statusText({ ...base, link: 'connecting' })).toBe('Connecting…');
    // (M7) a link closed for good without an exit (the cloud session ended): never "Running"
    expect(statusText({ ...base, link: 'closed' })).toBe('Disconnected');
    expect(statusText({ ...base, failed: 'x' })).toBe('Could not load the terminal');
  });
});
