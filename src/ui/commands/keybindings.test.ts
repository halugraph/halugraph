import { __resetCommandsForTests, registerCommand } from './registry';
import { findCommandForEvent, installGlobalKeybindings, isTextInputTarget } from './keybindings';

function press(target: EventTarget, key: string, mods: KeyboardEventInit = {}) {
  const ev = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...mods });
  target.dispatchEvent(ev);
  return ev;
}

const flush = () => new Promise((r) => setTimeout(r, 0));

let uninstall: () => void;
const runs: Record<string, number> = {};
const cmd = (id: string, keys: string | string[], extra: Partial<Parameters<typeof registerCommand>[0]> = {}) =>
  registerCommand({ id, title: id, category: 'Test', keys, run: () => void (runs[id] = (runs[id] ?? 0) + 1), ...extra });

beforeEach(() => {
  __resetCommandsForTests();
  for (const k of Object.keys(runs)) delete runs[k];
  document.body.innerHTML = '';
  cmd('save', 'Ctrl+S');
  cmd('saveAs', 'Ctrl+Shift+S');
  cmd('compile', ['F5', 'Ctrl+Enter']);
  cmd('palette', ['Ctrl+Shift+P', 'F1']);
  cmd('quick', 'Ctrl+P');
  cmd('terminal', 'Ctrl+`'); // M5: Ctrl+` toggles the terminal (the Agent panel moved to Ctrl+Shift+Y)
  cmd('undo', 'Ctrl+Z', { keyScope: 'canvas' });
  cmd('disabled', 'Ctrl+J', { when: () => false });
  uninstall = installGlobalKeybindings(window, { isMac: false });
});
afterEach(() => uninstall());

describe('global keybindings', () => {
  it('runs the matching command and prevents the browser default', async () => {
    const ev = press(document.body, 's', { ctrlKey: true });
    await flush();
    expect(runs.save).toBe(1);
    expect(ev.defaultPrevented).toBe(true);
  });

  it('supports multiple bindings per command', async () => {
    press(document.body, 'F5');
    press(document.body, 'Enter', { ctrlKey: true });
    await flush();
    expect(runs.compile).toBe(2);
  });

  it('matches layout-independent keys via event.code', async () => {
    press(document.body, 'Dead', { code: 'Backquote', ctrlKey: true });
    await flush();
    expect(runs.terminal).toBe(1);
  });

  it('leaves every key to a modal key scope (data-keyscope="modal"), even input-safe ones', async () => {
    document.body.innerHTML = '<div data-keyscope="modal"><button id="inner">x</button><input id="field" /></div>';
    const inner = document.getElementById('inner')!;
    const field = document.getElementById('field')!;
    const s = press(inner, 's', { ctrlKey: true });
    press(inner, 'F5');
    press(field, 'P', { ctrlKey: true, shiftKey: true });
    await flush();
    expect(runs.save).toBeUndefined();
    expect(runs.compile).toBeUndefined();
    expect(runs.palette).toBeUndefined();
    // The modal editor itself decides what to do with the key (the sketch pad saves on Ctrl+S and blocks
    // the browser defaults of the other global keys), so the global listener leaves it untouched.
    expect(s.defaultPrevented).toBe(false);
    press(document.body, 's', { ctrlKey: true });
    await flush();
    expect(runs.save).toBe(1);
  });

  it('does not handle canvas-scoped keys', async () => {
    const ev = press(document.body, 'z', { ctrlKey: true });
    await flush();
    expect(runs.undo).toBeUndefined();
    expect(ev.defaultPrevented).toBe(false);
  });

  it('ignores disabled commands (default not prevented)', async () => {
    const ev = press(document.body, 'j', { ctrlKey: true });
    await flush();
    expect(runs.disabled).toBeUndefined();
    expect(ev.defaultPrevented).toBe(false);
  });

  it('ignores key repeats but still prevents the default', async () => {
    const ev = press(document.body, 's', { ctrlKey: true, repeat: true });
    await flush();
    expect(runs.save).toBeUndefined();
    expect(ev.defaultPrevented).toBe(true);
  });

  it('ignores IME composition and already-handled events', async () => {
    press(document.body, 's', { ctrlKey: true, isComposing: true });
    const ev = new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true });
    ev.preventDefault();
    document.body.dispatchEvent(ev);
    await flush();
    expect(runs.save).toBeUndefined();
  });

  it.each([
    ['input', () => Object.assign(document.createElement('input'), { type: 'text' })],
    ['textarea', () => document.createElement('textarea')],
    ['select', () => document.createElement('select')],
    [
      'contenteditable',
      () => {
        const d = document.createElement('div');
        d.setAttribute('contenteditable', 'true');
        return d;
      },
    ],
    [
      'codemirror',
      () => {
        const wrap = document.createElement('div');
        wrap.className = 'cm-editor';
        const content = document.createElement('div');
        wrap.appendChild(content);
        return wrap;
      },
    ],
  ])('inside %s only Ctrl+S / Ctrl+Shift+S / F5 / Ctrl+Shift+P / F1 work', async (_name, make) => {
    const el = make();
    document.body.appendChild(el);
    const target = el.firstElementChild ?? el;
    press(target, 's', { ctrlKey: true });
    press(target, 'S', { ctrlKey: true, shiftKey: true });
    press(target, 'F5');
    press(target, 'P', { ctrlKey: true, shiftKey: true });
    press(target, 'F1');
    const quick = press(target, 'p', { ctrlKey: true });
    press(target, 'Enter', { ctrlKey: true });
    press(target, 'Dead', { code: 'Backquote', ctrlKey: true });
    await flush();
    expect(runs).toEqual({ save: 1, saveAs: 1, compile: 1, palette: 2 });
    expect(quick.defaultPrevented).toBe(false);
  });

  it('checkbox / button inputs are not text inputs', () => {
    expect(isTextInputTarget(Object.assign(document.createElement('input'), { type: 'checkbox' }))).toBe(false);
    expect(isTextInputTarget(document.createElement('button'))).toBe(false);
    expect(isTextInputTarget(null)).toBe(false);
    expect(isTextInputTarget(Object.assign(document.createElement('input'), { type: 'number' }))).toBe(true);
  });

  it('uninstall removes the listener', async () => {
    uninstall();
    press(document.body, 's', { ctrlKey: true });
    await flush();
    expect(runs.save).toBeUndefined();
    uninstall = () => {};
  });
});

describe('findCommandForEvent', () => {
  it('prefers an enabled command when several share a binding', async () => {
    cmd('disabledFirst', 'Ctrl+K', { when: () => false, category: 'A' });
    cmd('enabledSecond', 'Ctrl+K');
    press(document.body, 'k', { ctrlKey: true });
    await flush();
    expect(runs.enabledSecond).toBe(1);
    expect(runs.disabledFirst).toBeUndefined();
  });

  it('treats Cmd as Ctrl on macOS', () => {
    const ev = { key: 's', code: 'KeyS', ctrlKey: false, metaKey: true, shiftKey: false, altKey: false };
    expect(findCommandForEvent(ev, { isMac: true, inTextInput: false })?.id).toBe('save');
    expect(findCommandForEvent(ev, { isMac: false, inTextInput: false })).toBeNull();
  });
});
