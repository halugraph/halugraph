import { terminalKeyAction, type TerminalKeyOptions } from './keys';

type Ev = { key: string; code?: string; ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean; altKey?: boolean };
const ev = (e: Ev) => ({ code: '', ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...e });
const linux: TerminalKeyOptions = { isMac: false, windowsShell: false, hasSelection: false };
const win: TerminalKeyOptions = { isMac: false, windowsShell: true, hasSelection: false };
const mac: TerminalKeyOptions = { isMac: true, windowsShell: false, hasSelection: false };

describe('terminalKeyAction — Linux / Windows browser', () => {
  it.each([
    [{ key: 'C', code: 'KeyC', ctrlKey: true, shiftKey: true }, 'copy'],
    [{ key: 'V', code: 'KeyV', ctrlKey: true, shiftKey: true }, 'paste'],
    [{ key: 'Insert', code: 'Insert', shiftKey: true }, 'paste'],
    [{ key: 'F', code: 'KeyF', ctrlKey: true, shiftKey: true }, 'find'],
    [{ key: '`', code: 'Backquote', ctrlKey: true }, 'toggle'],
    [{ key: '~', code: 'Backquote', ctrlKey: true, shiftKey: true }, 'new'],
    [{ key: 'Dead', code: 'Backquote', ctrlKey: true }, 'toggle'],
  ] as Array<[Ev, string]>)('%o → %s', (e, action) => {
    expect(terminalKeyAction(ev(e), linux)).toBe(action);
  });

  it.each([
    { key: 'c', code: 'KeyC', ctrlKey: true }, // ^C interrupts
    { key: 'v', code: 'KeyV', ctrlKey: true }, // ^V literal next (bash)
    { key: 's', code: 'KeyS', ctrlKey: true }, // global Save is NOT run: ^S goes to the shell
    { key: 'p', code: 'KeyP', ctrlKey: true },
    { key: 'w', code: 'KeyW', ctrlKey: true },
    { key: 'F5', code: 'F5' },
    { key: 'Enter', code: 'Enter', ctrlKey: true },
    { key: 'P', code: 'KeyP', ctrlKey: true, shiftKey: true },
    { key: 'a', code: 'KeyA' },
    { key: 'Escape', code: 'Escape' },
    { key: 'c', code: 'KeyC', ctrlKey: true, altKey: true },
    { key: 'c', code: 'KeyC', metaKey: true },
  ])('%o goes to the shell', (e) => {
    expect(terminalKeyAction(ev(e), linux)).toBe('shell');
  });

  it('uses the physical key on non-Latin layouts (Ctrl+Shift+С on a Russian layout copies)', () => {
    expect(terminalKeyAction(ev({ key: 'С', code: 'KeyC', ctrlKey: true, shiftKey: true }), linux)).toBe('copy');
  });

  it('the typed letter wins over the physical key (AZERTY / QWERTZ)', () => {
    // QWERTZ: the key labelled Y sits where QWERTY has Z; Ctrl+Shift+Y is not a terminal key
    expect(terminalKeyAction(ev({ key: 'Y', code: 'KeyZ', ctrlKey: true, shiftKey: true }), linux)).toBe('shell');
  });
});

describe('terminalKeyAction — Windows server', () => {
  it('Ctrl+V pastes', () => {
    expect(terminalKeyAction(ev({ key: 'v', code: 'KeyV', ctrlKey: true }), win)).toBe('paste');
  });

  it('Ctrl+C copies only with a selection, else it is ^C', () => {
    expect(terminalKeyAction(ev({ key: 'c', code: 'KeyC', ctrlKey: true }), win)).toBe('shell');
    expect(terminalKeyAction(ev({ key: 'c', code: 'KeyC', ctrlKey: true }), { ...win, hasSelection: true })).toBe('copy');
  });

  it('a Linux server keeps ^C / ^V for the shell even with a selection', () => {
    expect(terminalKeyAction(ev({ key: 'c', code: 'KeyC', ctrlKey: true }), { ...linux, hasSelection: true })).toBe('shell');
  });
});

describe('terminalKeyAction — macOS', () => {
  it.each([
    [{ key: 'c', code: 'KeyC', metaKey: true }, 'copy'],
    [{ key: 'v', code: 'KeyV', metaKey: true }, 'paste'],
    [{ key: 'f', code: 'KeyF', metaKey: true }, 'find'],
    [{ key: 'a', code: 'KeyA', metaKey: true }, 'selectAll'],
    [{ key: '`', code: 'Backquote', metaKey: true }, 'toggle'],
    [{ key: '`', code: 'Backquote', ctrlKey: true }, 'toggle'],
    [{ key: '~', code: 'Backquote', metaKey: true, shiftKey: true }, 'new'],
    [{ key: 'c', code: 'KeyC', ctrlKey: true }, 'shell'], // ^C interrupts on a Mac too
    [{ key: 'v', code: 'KeyV', ctrlKey: true }, 'shell'],
    [{ key: 's', code: 'KeyS', metaKey: true }, 'shell'],
    [{ key: 'c', code: 'KeyC', metaKey: true, ctrlKey: true }, 'shell'],
  ] as Array<[Ev, string]>)('%o → %s', (e, action) => {
    expect(terminalKeyAction(ev(e), mac)).toBe(action);
  });
});
