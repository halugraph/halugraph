/**
 * The single global keydown listener for command keybindings (spec §7.7).
 *
 * - Canvas-scoped keys (commands with keyScope 'canvas', e.g. Undo) are NOT handled here — the focused
 *   graph canvas handles them.
 * - While typing in a text field / textarea / contenteditable / CodeMirror only a few bindings work
 *   (save, save-as, compile via F5, command palette), so typing is never hijacked.
 * - Inside a modal key scope (an element with `data-keyscope="modal"`, e.g. the sketch pad) NO global
 *   binding runs: a full-screen editor owns its keyboard (its own Ctrl+Z, no project save or compile
 *   behind its back).
 */
import {
  IS_MAC,
  commandKeys,
  getCommands,
  isCommandEnabled,
  matchKeybinding,
  parseKeybinding,
  runCommand,
  type Command,
  type KeyEventLike,
  type Keybinding,
} from './registry';

/** Bindings that stay active while focus is in a text input. */
export const INPUT_SAFE_BINDINGS = ['Ctrl+S', 'Ctrl+Shift+S', 'F5', 'Ctrl+Shift+P', 'F1'];
const INPUT_SAFE: Keybinding[] = INPUT_SAFE_BINDINGS.map((b) => parseKeybinding(b)!);

const NON_TEXT_INPUT_TYPES = new Set(['checkbox', 'radio', 'button', 'submit', 'reset', 'range', 'color', 'file', 'image', 'hidden']);

/** Attribute value that makes an element (and its descendants) a modal key scope. */
export const MODAL_KEYSCOPE_SELECTOR = '[data-keyscope="modal"]';

/** Spread onto a modal editor's root element (JSX or MUI slotProps) to make it a modal key scope. */
export const MODAL_KEYSCOPE_PROPS = { 'data-keyscope': 'modal' } as const;

/** True when the event target sits inside a modal key scope. */
export function isInModalKeyScope(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(MODAL_KEYSCOPE_SELECTOR) !== null;
}

/** True when the event target is somewhere the user types text. */
export function isTextInputTarget(target: EventTarget | null): boolean {
  if (!target || !(target instanceof Element)) return false;
  if (target instanceof HTMLInputElement) return !NON_TEXT_INPUT_TYPES.has(target.type);
  if (target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) return true;
  if (target instanceof HTMLElement && target.isContentEditable) return true;
  const editable = target.closest('[contenteditable]');
  if (editable && editable.getAttribute('contenteditable') !== 'false') return true;
  return target.closest('.cm-editor') !== null;
}

const sameBinding = (a: Keybinding, b: Keybinding) => a.mod === b.mod && a.shift === b.shift && a.alt === b.alt && a.key === b.key;

/**
 * The global command bound to this event: the first enabled match, else the first match (so callers
 * can tell "bound but disabled" from "unbound"). Null when nothing is bound.
 */
export function findCommandForEvent(e: KeyEventLike, opts: { isMac: boolean; inTextInput: boolean }): Command | null {
  let firstMatch: Command | null = null;
  for (const cmd of getCommands()) {
    if (cmd.keyScope === 'canvas') continue;
    const hit = commandKeys(cmd).some((k) => {
      const b = parseKeybinding(k);
      if (!b || !matchKeybinding(b, e, opts.isMac)) return false;
      return !opts.inTextInput || INPUT_SAFE.some((s) => sameBinding(s, b));
    });
    if (!hit) continue;
    if (isCommandEnabled(cmd)) return cmd;
    firstMatch ??= cmd;
  }
  return firstMatch;
}

export interface KeybindingOptions {
  isMac?: boolean;
}

/** Install the global listener (capture phase). Returns an uninstall function. */
export function installGlobalKeybindings(target: Window | HTMLElement = window, opts: KeybindingOptions = {}): () => void {
  const isMac = opts.isMac ?? IS_MAC;
  const onKeyDown = (event: Event) => {
    const e = event as KeyboardEvent; // registered for 'keydown' only
    if (e.defaultPrevented || e.isComposing || isInModalKeyScope(e.target)) return;
    const cmd = findCommandForEvent(e, { isMac, inTextInput: isTextInputTarget(e.target) });
    if (!cmd || !isCommandEnabled(cmd)) return;
    e.preventDefault();
    if (e.repeat) return;
    void runCommand(cmd.id);
  };
  target.addEventListener('keydown', onKeyDown, true);
  return () => target.removeEventListener('keydown', onKeyDown, true);
}
