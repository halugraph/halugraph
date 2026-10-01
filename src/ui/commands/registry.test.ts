import { act, renderHook } from '@testing-library/react';
import {
  __resetCommandsForTests,
  formatKeybinding,
  getCommand,
  getCommands,
  isCommandEnabled,
  isCommandVisible,
  isMacPlatform,
  matchKeybinding,
  parseKeybinding,
  registerCommand,
  runCommand,
  unregisterCommand,
  useCommands,
  type KeyEventLike,
} from './registry';
import { resetUiForTests, useUi } from '../state/ui';

const ev =(key: string, mods: Partial<KeyEventLike> = {}): KeyEventLike => ({
  key,
  code: '',
  ctrlKey: false,
  metaKey: false,
  shiftKey: false,
  altKey: false,
  ...mods,
});

beforeEach(() => __resetCommandsForTests());

describe('parseKeybinding', () => {
  it('parses modifiers and key (case-insensitive, any order)', () => {
    expect(parseKeybinding('Ctrl+Shift+P')).toEqual({ mod: true, shift: true, alt: false, key: 'p' });
    expect(parseKeybinding('shift+ctrl+p')).toEqual({ mod: true, shift: true, alt: false, key: 'p' });
    expect(parseKeybinding('Alt+F4')).toEqual({ mod: false, shift: false, alt: true, key: 'f4' });
  });

  it('normalizes Ctrl / Cmd / Meta / Mod / Command / Control to the primary modifier', () => {
    for (const m of ['Ctrl', 'Cmd', 'Meta', 'Mod', 'Command', 'Control', '⌘']) {
      expect(parseKeybinding(`${m}+S`)).toEqual({ mod: true, shift: false, alt: false, key: 's' });
    }
  });

  it('parses special keys', () => {
    expect(parseKeybinding('F5')!.key).toBe('f5');
    expect(parseKeybinding('Ctrl+`')!.key).toBe('`');
    expect(parseKeybinding('Ctrl+/')!.key).toBe('/');
    expect(parseKeybinding('Ctrl+Enter')!.key).toBe('enter');
    expect(parseKeybinding('Esc')!.key).toBe('escape');
    expect(parseKeybinding('Space')!.key).toBe(' ');
    expect(parseKeybinding('Del')!.key).toBe('delete');
    expect(parseKeybinding('Ctrl+Plus')!.key).toBe('+');
    expect(parseKeybinding('Ctrl++')!.key).toBe('+');
  });

  it('tolerates whitespace', () => {
    expect(parseKeybinding(' Ctrl + S ')).toEqual({ mod: true, shift: false, alt: false, key: 's' });
  });

  it('returns null for malformed bindings', () => {
    expect(parseKeybinding('')).toBeNull();
    expect(parseKeybinding('Ctrl+')).toBeNull();
    expect(parseKeybinding('Ctrl+Shift')).toBeNull();
    expect(parseKeybinding('Ctrl+A+B')).toBeNull();
    expect(parseKeybinding('Hyper+X')).toBeNull();
  });
});

describe('matchKeybinding', () => {
  it('Ctrl on Linux/Windows = ctrlKey, not metaKey', () => {
    const b = parseKeybinding('Ctrl+S')!;
    expect(matchKeybinding(b, ev('s', { ctrlKey: true }), false)).toBe(true);
    expect(matchKeybinding(b, ev('s', { metaKey: true }), false)).toBe(false);
    expect(matchKeybinding(b, ev('s'), false)).toBe(false);
  });

  it('Ctrl on macOS = Cmd (metaKey); plain ctrlKey is also accepted', () => {
    const b = parseKeybinding('Ctrl+S')!;
    expect(matchKeybinding(b, ev('s', { metaKey: true }), true)).toBe(true);
    expect(matchKeybinding(b, ev('s', { ctrlKey: true }), true)).toBe(true);
    expect(matchKeybinding(b, ev('s'), true)).toBe(false);
  });

  it('requires exact shift/alt state', () => {
    const b = parseKeybinding('Ctrl+S')!;
    expect(matchKeybinding(b, ev('S', { ctrlKey: true, shiftKey: true }), false)).toBe(false);
    expect(matchKeybinding(b, ev('s', { ctrlKey: true, altKey: true }), false)).toBe(false);
    const bs = parseKeybinding('Ctrl+Shift+S')!;
    expect(matchKeybinding(bs, ev('S', { ctrlKey: true, shiftKey: true }), false)).toBe(true);
  });

  it('keys without modifiers do not match when a modifier is held', () => {
    const b = parseKeybinding('F5')!;
    expect(matchKeybinding(b, ev('F5'), false)).toBe(true);
    expect(matchKeybinding(b, ev('F5', { ctrlKey: true }), false)).toBe(false);
    expect(matchKeybinding(b, ev('F5', { metaKey: true }), true)).toBe(false);
  });

  it('falls back to event.code for layout-dependent keys', () => {
    expect(matchKeybinding(parseKeybinding('Ctrl+`')!, ev('Dead', { code: 'Backquote', ctrlKey: true }), false)).toBe(true);
    expect(matchKeybinding(parseKeybinding('Ctrl+/')!, ev('7', { code: 'Slash', ctrlKey: true }), false)).toBe(true);
    expect(matchKeybinding(parseKeybinding('Ctrl+P')!, ev('π', { code: 'KeyP', ctrlKey: true }), false)).toBe(true);
    expect(matchKeybinding(parseKeybinding('Ctrl+1')!, ev('&', { code: 'Digit1', ctrlKey: true }), false)).toBe(true);
  });

  it('trusts event.key for letters, so QWERTZ / AZERTY users never trigger the neighbouring binding', () => {
    // German QWERTZ: the key labelled "Z" sits where US "Y" is (code KeyY).
    const z = ev('z', { code: 'KeyY', ctrlKey: true });
    expect(matchKeybinding(parseKeybinding('Ctrl+Z')!, z, false)).toBe(true);
    expect(matchKeybinding(parseKeybinding('Ctrl+Y')!, z, false)).toBe(false);
    // French AZERTY: "A" is at code KeyQ, "M" at code Semicolon.
    const a = ev('a', { code: 'KeyQ', ctrlKey: true });
    expect(matchKeybinding(parseKeybinding('Ctrl+A')!, a, false)).toBe(true);
    expect(matchKeybinding(parseKeybinding('Ctrl+Q')!, a, false)).toBe(false);
    expect(matchKeybinding(parseKeybinding('Ctrl+Shift+M')!, ev('M', { code: 'Semicolon', ctrlKey: true, shiftKey: true }), false)).toBe(true);
    // Non-Latin layouts (no ASCII letter in event.key) still work through the physical key.
    expect(matchKeybinding(parseKeybinding('Ctrl+S')!, ev('ы', { code: 'KeyS', ctrlKey: true }), false)).toBe(true);
    expect(matchKeybinding(parseKeybinding('Ctrl+Shift+P')!, ev('Π', { code: 'KeyP', ctrlKey: true, shiftKey: true }), false)).toBe(true);
  });

  it('tolerates events without key / code (synthetic events)', () => {
    const bare = { ctrlKey: true, metaKey: false, shiftKey: false, altKey: false } as unknown as KeyEventLike; // missing key/code on purpose
    expect(matchKeybinding(parseKeybinding('Ctrl+S')!, bare, false)).toBe(false);
  });

  it('matches Enter and Escape by key name', () => {
    expect(matchKeybinding(parseKeybinding('Ctrl+Enter')!, ev('Enter', { ctrlKey: true }), false)).toBe(true);
    expect(matchKeybinding(parseKeybinding('Esc')!, ev('Escape'), false)).toBe(true);
  });
});

describe('formatKeybinding', () => {
  it('formats for Linux/Windows', () => {
    expect(formatKeybinding('Ctrl+Shift+P', false)).toBe('Ctrl+Shift+P');
    expect(formatKeybinding('F5', false)).toBe('F5');
    expect(formatKeybinding('Ctrl+`', false)).toBe('Ctrl+`');
    expect(formatKeybinding('Ctrl+Enter', false)).toBe('Ctrl+Enter');
  });
  it('formats for macOS with symbols', () => {
    expect(formatKeybinding('Ctrl+Shift+P', true)).toBe('⇧⌘P');
    expect(formatKeybinding('Alt+X', true)).toBe('⌥X');
    expect(formatKeybinding('Ctrl+Enter', true)).toBe('⌘↩');
  });
  it('returns the input for malformed bindings', () => {
    expect(formatKeybinding('Ctrl+', false)).toBe('Ctrl+');
  });
});

describe('isMacPlatform', () => {
  it('detects mac-like platforms', () => {
    expect(isMacPlatform('MacIntel')).toBe(true);
    expect(isMacPlatform('iPhone')).toBe(true);
    expect(isMacPlatform('Linux x86_64')).toBe(false);
    expect(isMacPlatform('Win32')).toBe(false);
    expect(isMacPlatform('')).toBe(false);
  });
});

describe('registry', () => {
  it('registers, lists (sorted by category then title), gets and unregisters', () => {
    const off = registerCommand({ id: 'b', title: 'Beta', category: 'Z', run: () => {} });
    registerCommand({ id: 'a', title: 'Alpha', category: 'A', run: () => {} });
    registerCommand({ id: 'c', title: 'Aardvark', category: 'Z', run: () => {} });
    expect(getCommands().map((c) => c.id)).toEqual(['a', 'c', 'b']);
    expect(getCommand('b')!.title).toBe('Beta');
    off();
    expect(getCommand('b')).toBeUndefined();
    unregisterCommand('a');
    expect(getCommands().map((c) => c.id)).toEqual(['c']);
  });

  it('re-registering an id replaces the command; a stale unregister does not remove the new one', () => {
    const off1 = registerCommand({ id: 'x', title: 'One', category: 'C', run: () => {} });
    registerCommand({ id: 'x', title: 'Two', category: 'C', run: () => {} });
    off1();
    expect(getCommand('x')!.title).toBe('Two');
  });

  it('runCommand runs, respects when(), reports missing ids', async () => {
    const run = vi.fn();
    let enabled = false;
    registerCommand({ id: 'r', title: 'R', category: 'C', run, when: () => enabled });
    expect(await runCommand('r')).toBe(false);
    enabled = true;
    expect(await runCommand('r')).toBe(true);
    expect(run).toHaveBeenCalledTimes(1);
    expect(await runCommand('missing')).toBe(false);
  });

  it('runCommand awaits async commands and routes errors to the error handler', async () => {
    const onError = vi.fn();
    registerCommand({
      id: 'boom',
      title: 'Boom',
      category: 'C',
      run: async () => {
        throw new Error('kaput');
      },
    });
    expect(await runCommand('boom', { onError })).toBe(false);
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'kaput' }), expect.objectContaining({ id: 'boom' }));
  });

  it('the default error handler shows an error toast that includes the ApiError hint', async () => {
    resetUiForTests();
    const err = Object.assign(new Error('cannot reach the halugraph server'), { hint: 'Start it again with: halugraph <folder>' });
    registerCommand({
      id: 'net',
      title: 'Save',
      category: 'File',
      run: async () => {
        throw err;
      },
    });
    expect(await runCommand('net')).toBe(false);
    const toast = useUi.getState().toasts.at(-1)!;
    expect(toast).toMatchObject({ level: 'error', title: 'Save' });
    expect(toast.message).toContain('cannot reach the halugraph server');
    expect(toast.message).toContain('Start it again with: halugraph <folder>');
    // non-Error throwables and empty messages still produce a readable toast
    registerCommand({ id: 'str', title: 'Weird', category: 'C', run: () => Promise.reject('plain string') });
    await runCommand('str');
    expect(useUi.getState().toasts.at(-1)!.message).toBe('plain string');
    registerCommand({ id: 'empty', title: 'Empty', category: 'C', run: () => Promise.reject(new Error('')) });
    await runCommand('empty');
    expect(useUi.getState().toasts.at(-1)!.message).toBe('Empty failed');
  });

  it('runCommand treats a throwing when() as disabled', async () => {
    const run = vi.fn();
    registerCommand({
      id: 'w',
      title: 'W',
      category: 'C',
      run,
      when: () => {
        throw new Error('bad predicate');
      },
    });
    expect(await runCommand('w')).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });

  it('useCommands re-renders on registry changes', () => {
    const { result } = renderHook(() => useCommands());
    expect(result.current).toHaveLength(0);
    act(() => {
      registerCommand({ id: 'n', title: 'N', category: 'C', run: () => {} });
    });
    expect(result.current.map((c) => c.id)).toEqual(['n']);
    act(() => unregisterCommand('n'));
    expect(result.current).toHaveLength(0);
  });
});

describe('visible (M7: commands of one mode only)', () => {
  beforeEach(() => __resetCommandsForTests());
  it('an invisible command is disabled and never runs; a throwing predicate means invisible', async () => {
    const run = vi.fn();
    let shown = false;
    registerCommand({ id: 'v', title: 'V', category: 'C', run, visible: () => shown });
    expect(isCommandVisible(getCommand('v')!)).toBe(false);
    expect(isCommandEnabled(getCommand('v')!)).toBe(false);
    expect(await runCommand('v')).toBe(false);
    shown = true;
    expect(await runCommand('v')).toBe(true);
    registerCommand({
      id: 'w',
      title: 'W',
      category: 'C',
      run,
      visible: () => {
        throw new Error('x');
      },
    });
    expect(isCommandVisible(getCommand('w')!)).toBe(false);
  });
});
