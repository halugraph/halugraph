/**
 * Test double of the xterm bundle (xtermBundle.ts) for jsdom unit tests — never imported by app code.
 *
 * `FakeTerminal` parses asynchronously like xterm: `write` queues, `parse()` processes the queue (call it
 * from tests, or `autoParse`), runs the write callbacks and — like xterm — answers terminal queries it
 * finds in the output through `onData`: `ESC[6n` (cursor position) → `ESC[1;1R`, `ESC[c` (device
 * attributes) → `ESC[?1;2c`. OSC sequences in the output (`ESC ] <id> ; <data> BEL / ST`) go to the
 * handlers registered with `parser.registerOscHandler`. With `modes.mouseTrackingMode === 'any'` a mouse
 * move without a button over the terminal is reported to the program (`mouseReports`) and — like xterm,
 * which counts a report as user input — clears the selection.
 */
import type { IDisposable } from '@xterm/xterm';
import type { connectTerminal, TerminalLinkState, TerminalSocket, TerminalSocketHandlers, TerminalSocketOptions } from './connection';

type Listener<T> = (v: T) => void;

class Emitter<T> {
  private list = new Set<Listener<T>>();
  on = (fn: Listener<T>): IDisposable => {
    this.list.add(fn);
    return { dispose: () => void this.list.delete(fn) };
  };
  fire(v: T) {
    for (const fn of [...this.list]) fn(v);
  }
  get size() {
    return this.list.size;
  }
}

export interface FakeLinkProvider {
  provideLinks(y: number, cb: (links: Array<{ text: string; range: { start: { x: number; y: number }; end: { x: number; y: number } }; activate(e: unknown, t: string): void }> | undefined) => void): void;
}

export class FakeTerminal {
  static instances: FakeTerminal[] = [];
  options: Record<string, unknown>;
  cols = 80;
  rows = 24;
  unicode = { activeVersion: '6' };
  element: HTMLElement | null = null;
  textarea: HTMLTextAreaElement | null = null;
  addons: unknown[] = [];
  keyHandler: ((e: KeyboardEvent) => boolean) | null = null;
  linkProviders: FakeLinkProvider[] = [];
  /** Everything parsed so far (as text). */
  screen = '';
  pending: Array<{ data: string | Uint8Array; cb?: () => void }> = [];
  resets = 0;
  disposed = false;
  selection = '';
  /** Lines scrolled (negative: to older output). */
  scrolled = 0;
  autoParse = false;
  lines: string[] = [];
  private data = new Emitter<string>();
  private binary = new Emitter<string>();
  onData = this.data.on;
  onBinary = this.binary.on;
  modes = { mouseTrackingMode: 'none' as 'none' | 'x10' | 'vt200' | 'drag' | 'any', applicationCursorKeysMode: false };
  /** Mouse moves reported to the program (any-event tracking). */
  mouseReports = 0;
  oscHandlers = new Map<number, Array<(data: string) => boolean | Promise<boolean>>>();
  parser = {
    registerOscHandler: (ident: number, callback: (data: string) => boolean | Promise<boolean>): IDisposable => {
      const list = this.oscHandlers.get(ident) ?? [];
      list.push(callback);
      this.oscHandlers.set(ident, list);
      return { dispose: () => void this.oscHandlers.set(ident, (this.oscHandlers.get(ident) ?? []).filter((c) => c !== callback)) };
    },
  };

  constructor(options: Record<string, unknown> = {}) {
    this.options = { ...options };
    FakeTerminal.instances.push(this);
  }
  loadAddon(addon: { activate?: (t: FakeTerminal) => void }) {
    this.addons.push(addon);
    addon.activate?.(this);
  }
  open(el: HTMLElement) {
    this.element = document.createElement('div');
    this.element.className = 'xterm';
    const screen = document.createElement('div');
    screen.className = 'xterm-screen';
    this.element.appendChild(screen);
    this.textarea = document.createElement('textarea');
    this.textarea.setAttribute('aria-label', 'Terminal input');
    this.element.appendChild(this.textarea);
    el.appendChild(this.element);
    this.element.addEventListener('mousemove', (e) => {
      if (this.modes.mouseTrackingMode !== 'any' || e.buttons) return;
      this.mouseReports += 1;
      this.selection = ''; // xterm: a report is user input, which clears the selection
    });
    this.textarea.addEventListener('keydown', (e) => {
      if (this.keyHandler && !this.keyHandler(e)) return;
      // like xterm: printable keys and control combos become data and the event is cancelled
      if (e.key.length === 1 && !e.metaKey) {
        const ch = e.ctrlKey ? String.fromCharCode(e.key.toUpperCase().charCodeAt(0) & 0x1f) : e.key;
        this.data.fire(ch);
        e.preventDefault();
      } else if (e.key === 'Enter') {
        this.data.fire('\r');
        e.preventDefault();
      } else if (e.key === 'F5') {
        this.data.fire('\x1b[15~');
        e.preventDefault();
      }
    });
  }
  attachCustomKeyEventHandler(fn: (e: KeyboardEvent) => boolean) {
    this.keyHandler = fn;
  }
  registerLinkProvider(p: FakeLinkProvider): IDisposable {
    this.linkProviders.push(p);
    return { dispose: () => void (this.linkProviders = this.linkProviders.filter((x) => x !== p)) };
  }
  get buffer() {
    const lines = this.lines;
    return {
      active: {
        type: 'normal',
        viewportY: 0,
        getLine: (y: number) => {
          const text = lines[y];
          if (text === undefined) return undefined;
          const chars = [...text];
          return {
            length: chars.length,
            isWrapped: false,
            translateToString: () => text,
            getCell: (x: number) => (x < chars.length ? { getChars: () => chars[x], getWidth: () => 1 } : undefined),
          };
        },
      },
    };
  }
  write(data: string | Uint8Array, cb?: () => void) {
    this.pending.push({ data, cb });
    if (this.autoParse) this.parse();
  }
  /** Process queued writes (xterm does this asynchronously). */
  parse() {
    const q = this.pending;
    this.pending = [];
    for (const { data, cb } of q) {
      const text = typeof data === 'string' ? data : new TextDecoder().decode(data);
      this.screen += text;
      for (const m of text.matchAll(/\x1b\](\d+);([^\x07\x1b]*)(?:\x07|\x1b\\)/g)) {
        for (const handler of [...(this.oscHandlers.get(Number(m[1])) ?? [])].reverse()) if (handler(m[2]) === true) break;
      }
      if (text.includes('\x1b[6n')) this.data.fire('\x1b[1;1R');
      if (text.includes('\x1b[c')) this.data.fire('\x1b[?1;2c');
      cb?.();
    }
  }
  reset() {
    this.resets += 1;
    this.screen = '';
  }
  clear() {
    this.screen = '';
  }
  resize(cols: number, rows: number) {
    this.cols = cols;
    this.rows = rows;
  }
  focus() {
    this.textarea?.focus();
  }
  hasSelection() {
    return this.selection !== '';
  }
  getSelection() {
    return this.selection;
  }
  clearSelection() {
    this.selection = '';
  }
  selectAll() {
    this.selection = this.screen;
  }
  select(column: number, row: number, length: number) {
    this.selection = (this.lines[row] ?? '').slice(column, column + length);
  }
  scrollLines(amount: number) {
    this.scrolled += amount;
  }
  input(text: string) {
    this.data.fire(text);
  }
  paste(text: string) {
    this.data.fire(text);
  }
  /** Simulate the user typing (xterm's onData). */
  type(text: string) {
    this.data.fire(text);
  }
  dispose() {
    this.disposed = true;
    this.element?.remove();
  }
}

export class FakeFitAddon {
  static dims: { cols: number; rows: number } | undefined = { cols: 100, rows: 30 };
  activate() {}
  dispose() {}
  fit() {}
  proposeDimensions() {
    return FakeFitAddon.dims;
  }
}

export class FakeSearchAddon {
  static last: FakeSearchAddon | null = null;
  calls: string[] = [];
  private results = new Emitter<{ resultIndex: number; resultCount: number }>();
  onDidChangeResults = this.results.on;
  constructor() {
    FakeSearchAddon.last = this;
  }
  activate() {}
  dispose() {}
  findNext(q: string) {
    this.calls.push(`next:${q}`);
    this.results.fire({ resultIndex: 0, resultCount: q ? 3 : 0 });
    return true;
  }
  findPrevious(q: string) {
    this.calls.push(`prev:${q}`);
    this.results.fire({ resultIndex: 2, resultCount: 3 });
    return true;
  }
  clearDecorations() {
    this.calls.push('clear');
  }
}

export class FakeUnicode11Addon {
  activate() {}
  dispose() {}
}

export class FakeWebLinksAddon {
  static last: FakeWebLinksAddon | null = null;
  constructor(readonly handler?: (e: MouseEvent, uri: string) => void) {
    FakeWebLinksAddon.last = this;
  }
  activate() {}
  dispose() {}
}

/** The fake module, shaped like xtermBundle.ts. */
export const fakeXtermModule = {
  Terminal: FakeTerminal,
  FitAddon: FakeFitAddon,
  SearchAddon: FakeSearchAddon,
  Unicode11Addon: FakeUnicode11Addon,
  WebLinksAddon: FakeWebLinksAddon,
};

/** Reset the fakes' static state. */
export function resetFakeXterm(): void {
  FakeTerminal.instances = [];
  FakeFitAddon.dims = { cols: 100, rows: 30 };
  FakeSearchAddon.last = null;
  FakeWebLinksAddon.last = null;
}

// ---------------------------------------------------------------------------
// socket double (connection.ts)
// ---------------------------------------------------------------------------


export interface FakeTerminalSocket extends TerminalSocket {
  options: TerminalSocketOptions;
  handlers: TerminalSocketHandlers;
  /** Input sent, decoded. */
  input: string[];
  resizes: Array<[number, number]>;
  serverSizes: Array<[number, number]>;
  closed: boolean;
  /** Drive the link state (fires onState). */
  setState(s: TerminalLinkState): void;
  /** Deliver output. */
  output(text: string): void;
}

/** A `connectTerminal` stand-in that records sockets and lets tests drive them. */
export function makeFakeConnect(): { connect: typeof connectTerminal; sockets: FakeTerminalSocket[] } {
  const sockets: FakeTerminalSocket[] = [];
  const connect = ((options: TerminalSocketOptions, handlers: TerminalSocketHandlers = {}) => {
    let state: TerminalLinkState = 'connecting';
    const s: FakeTerminalSocket = {
      options,
      handlers,
      input: [],
      resizes: [],
      serverSizes: [],
      closed: false,
      get state() {
        return state;
      },
      send(data) {
        if (!s.closed) s.input.push(typeof data === 'string' ? data : new TextDecoder().decode(data));
      },
      resize(cols, rows) {
        s.resizes.push([cols, rows]);
      },
      noteServerSize(cols, rows) {
        s.serverSizes.push([cols, rows]);
      },
      close() {
        s.closed = true;
        state = 'closed';
      },
      setState(next) {
        state = next;
        handlers.onState?.(next);
      },
      output(text) {
        handlers.onData?.(new TextEncoder().encode(text));
      },
    };
    sockets.push(s);
    handlers.onState?.('connecting');
    return s;
  }) as typeof connectTerminal;
  return { connect, sockets };
}
