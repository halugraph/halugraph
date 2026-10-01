/**
 * Command registry (spec §7.7): every user-invokable action (menus, palette, keyboard shortcuts)
 * is a registered command. Keybindings use a portable syntax — "Ctrl+Shift+P", "F5", "Ctrl+`" —
 * where Ctrl means the platform's primary modifier (Cmd on macOS).
 */
import { useSyncExternalStore } from 'react';
import { notify } from '../state/ui';

export interface Command {
  /** Unique id, e.g. "file.save". */
  id: string;
  /** Human title, e.g. "Save". */
  title: string;
  /** Group shown in the palette / menus, e.g. "File". */
  category: string;
  /** One or more keybindings (portable syntax). The first one is displayed in menus. */
  keys?: string | string[];
  /**
   * Where the keys are handled: 'global' (default) → by the global listener (commands/keybindings.ts);
   * 'canvas' → only displayed; the focused graph canvas handles them itself.
   */
  keyScope?: 'global' | 'canvas';
  run: () => unknown;
  /** Enablement predicate; a disabled command is greyed out in menus and not run. */
  when?: () => boolean;
  /**
   * *(M7)* Whether the command exists in this mode at all (e.g. cloud-only: File → Dashboard). An invisible command
   * is left out of menus and the palette, its keys do nothing and it is not run. Default: visible.
   */
  visible?: () => boolean;
  /** Hide from the command palette (still runnable). */
  hidden?: boolean;
  /** Optional longer description for the palette. */
  description?: string;
}

export interface Keybinding {
  /** Primary modifier: Ctrl on Linux/Windows, Cmd on macOS. */
  mod: boolean;
  shift: boolean;
  alt: boolean;
  /** Lower-cased key value, e.g. "p", "f5", "enter", "`", " ". */
  key: string;
}

/** The subset of KeyboardEvent the matcher needs. */
export interface KeyEventLike {
  key: string;
  code: string;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}

// ---------------------------------------------------------------------------
// Keybinding parsing / matching / formatting
// ---------------------------------------------------------------------------

const MOD_NAMES = new Set(['ctrl', 'control', 'cmd', 'command', 'meta', 'mod', '⌘', 'super']);
const KEY_ALIASES: Record<string, string> = {
  esc: 'escape',
  escape: 'escape',
  space: ' ',
  spacebar: ' ',
  del: 'delete',
  delete: 'delete',
  plus: '+',
  return: 'enter',
  enter: 'enter',
  up: 'arrowup',
  down: 'arrowdown',
  left: 'arrowleft',
  right: 'arrowright',
  backquote: '`',
  slash: '/',
};

/** Parse "Ctrl+Shift+P" style bindings. Returns null when malformed. */
export function parseKeybinding(binding: string): Keybinding | null {
  const raw = binding.trim();
  if (raw === '') return null;
  // Split on "+" but keep a trailing "+" key ("Ctrl++").
  let parts = raw.split('+').map((p) => p.trim());
  if (raw.endsWith('++')) parts = [...parts.slice(0, -2), '+'];
  const result: Keybinding = { mod: false, shift: false, alt: false, key: '' };
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i].toLowerCase();
    const isLast = i === parts.length - 1;
    if (!isLast) {
      if (MOD_NAMES.has(p)) result.mod = true;
      else if (p === 'shift' || p === '⇧') result.shift = true;
      else if (p === 'alt' || p === 'option' || p === '⌥') result.alt = true;
      else return null;
      continue;
    }
    if (p === '' || MOD_NAMES.has(p) || p === 'shift' || p === 'alt' || p === 'option') return null;
    result.key = KEY_ALIASES[p] ?? p;
  }
  return result.key ? result : null;
}

const CODE_KEYS: Record<string, string> = {
  Backquote: '`',
  Slash: '/',
  Backslash: '\\',
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Semicolon: ';',
  Quote: "'",
  Comma: ',',
  Period: '.',
  Space: ' ',
  Enter: 'enter',
  NumpadEnter: 'enter',
};

/** Layout-independent key from KeyboardEvent.code ("KeyP" → "p", "Digit1" → "1", "Backquote" → "`"). */
function keyFromCode(code: string): string | null {
  if (/^Key[A-Z]$/.test(code)) return code.slice(3).toLowerCase();
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  return CODE_KEYS[code] ?? null;
}

/**
 * True when the event matches the binding. Modifiers must match exactly. The primary modifier is
 * ctrlKey on Linux/Windows; on macOS metaKey (Cmd) — ctrlKey is accepted there too.
 *
 * Keys match by `event.key` first. The physical `event.code` is only a fallback when `event.key` is
 * not an ASCII letter (non-Latin layouts, dead keys, macOS Option characters, AZERTY digits): for
 * letters the label wins, so Ctrl+Z on a German keyboard (code "KeyY") never triggers Ctrl+Y.
 */
export function matchKeybinding(b: Keybinding, e: KeyEventLike, isMac: boolean): boolean {
  const modDown = isMac ? e.metaKey || e.ctrlKey : e.ctrlKey;
  const strayMeta = !isMac && e.metaKey;
  if (b.mod !== modDown || strayMeta) return false;
  if (b.shift !== e.shiftKey || b.alt !== e.altKey) return false;
  const key = (e.key ?? '').toLowerCase();
  if (key === b.key) return true;
  if (/^[a-z]$/.test(key)) return false;
  const fromCode = keyFromCode(e.code ?? '');
  return fromCode !== null && fromCode === b.key;
}

const DISPLAY_KEYS: Record<string, string> = {
  enter: 'Enter',
  escape: 'Esc',
  ' ': 'Space',
  delete: 'Delete',
  backspace: 'Backspace',
  tab: 'Tab',
  arrowup: '↑',
  arrowdown: '↓',
  arrowleft: '←',
  arrowright: '→',
};
const MAC_DISPLAY_KEYS: Record<string, string> = { ...DISPLAY_KEYS, enter: '↩', escape: '⎋', delete: '⌦', backspace: '⌫', tab: '⇥' };

function displayKey(key: string, isMac: boolean): string {
  const table = isMac ? MAC_DISPLAY_KEYS : DISPLAY_KEYS;
  if (table[key]) return table[key];
  return key.length === 1 ? key.toUpperCase() : key.charAt(0).toUpperCase() + key.slice(1);
}

/** Human form of a binding: "Ctrl+Shift+P" on Linux/Windows, "⇧⌘P" on macOS. */
export function formatKeybinding(binding: string, isMac: boolean = IS_MAC): string {
  const b = parseKeybinding(binding);
  if (!b) return binding;
  const key = displayKey(b.key, isMac);
  if (isMac) return `${b.alt ? '⌥' : ''}${b.shift ? '⇧' : ''}${b.mod ? '⌘' : ''}${key}`;
  return [b.mod && 'Ctrl', b.shift && 'Shift', b.alt && 'Alt', key].filter(Boolean).join('+');
}

/** True for macOS / iOS platform strings. */
export function isMacPlatform(platform: string): boolean {
  return /mac|iphone|ipad|ipod/i.test(platform);
}

function detectPlatform(): string {
  if (typeof navigator === 'undefined') return '';
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  return nav.userAgentData?.platform || nav.platform || nav.userAgent || '';
}

export const IS_MAC: boolean = isMacPlatform(detectPlatform());

/** All keybindings of a command as an array. */
export function commandKeys(cmd: Pick<Command, 'keys'>): string[] {
  if (!cmd.keys) return [];
  return Array.isArray(cmd.keys) ? cmd.keys : [cmd.keys];
}

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

const commands = new Map<string, Command>();
const listeners = new Set<() => void>();
let snapshot: Command[] = [];

function emit() {
  snapshot = [...commands.values()].sort((a, b) => a.category.localeCompare(b.category) || a.title.localeCompare(b.title));
  for (const l of [...listeners]) l();
}

/** Register (or replace) a command. Returns a function that unregisters exactly this registration. */
export function registerCommand(cmd: Command): () => void {
  commands.set(cmd.id, cmd);
  emit();
  return () => {
    if (commands.get(cmd.id) === cmd) {
      commands.delete(cmd.id);
      emit();
    }
  };
}

export function unregisterCommand(id: string): void {
  if (commands.delete(id)) emit();
}

export function getCommand(id: string): Command | undefined {
  return commands.get(id);
}

/** All commands sorted by category, then title. */
export function getCommands(): Command[] {
  return snapshot;
}

/** *(M7)* Evaluate a command's `visible` predicate safely (a throwing predicate means invisible). */
export function isCommandVisible(cmd: Command): boolean {
  if (!cmd.visible) return true;
  try {
    return cmd.visible();
  } catch {
    return false;
  }
}

/** Evaluate a command's `when` predicate safely (a throwing predicate means disabled); invisible = disabled. */
export function isCommandEnabled(cmd: Command): boolean {
  if (!isCommandVisible(cmd)) return false;
  if (!cmd.when) return true;
  try {
    return cmd.when();
  } catch {
    return false;
  }
}

export interface RunOptions {
  /** Error sink; default shows an error toast. */
  onError?: (error: Error, cmd: Command) => void;
}

/**
 * Error toast titled `title`; an ApiRequestError's `hint` (how to fix it) goes on a second line.
 * The same report `runCommand` gives a failing command — for UI actions that run outside it.
 */
export function reportError(error: unknown, title: string): void {
  const err = error instanceof Error ? error : new Error(String(error));
  const hint: unknown = (err as Error & { hint?: unknown }).hint;
  const message = err.message || `${title} failed`;
  notify(typeof hint === 'string' && hint ? `${message}\n${hint}` : message, 'error', { title });
}

function defaultOnError(error: Error, cmd: Command) {
  reportError(error, cmd.title);
}

/**
 * Run a command by id. Resolves true when it ran successfully, false when it is unknown, disabled,
 * or failed (errors are reported, never thrown).
 */
export async function runCommand(id: string, opts: RunOptions = {}): Promise<boolean> {
  const cmd = commands.get(id);
  if (!cmd || !isCommandEnabled(cmd)) return false;
  try {
    await cmd.run();
    return true;
  } catch (e) {
    const err = e instanceof Error ? e : new Error(String(e));
    (opts.onError ?? defaultOnError)(err, cmd);
    return false;
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** React hook: the current command list (re-renders when commands are (un)registered). */
export function useCommands(): Command[] {
  return useSyncExternalStore(subscribe, getCommands, getCommands);
}

/** Subscribe to registry changes outside React. */
export function onCommandsChanged(listener: () => void): () => void {
  return subscribe(listener);
}

/** Test helper: remove every command. */
export function __resetCommandsForTests(): void {
  commands.clear();
  emit();
}
