/**
 * The keyboard shortcuts model behind the shortcuts dialog: every command with keybindings from the
 * registry (grouped by category; canvas-scoped ones under "Graph canvas") plus the static canvas keys
 * and mouse gestures of spec §7.3, formatted per platform (⌘ on macOS) and searchable.
 */
import { commandKeys, formatKeybinding, parseKeybinding, type Command, type Keybinding } from '../commands/registry';

export interface KeyToken {
  text: string;
  kind: 'key' | 'mouse';
}

/** One way to trigger a shortcut: keys and/or mouse actions pressed together. */
export type Combo = KeyToken[];

export interface ShortcutEntry {
  id: string;
  title: string;
  /** Alternatives ("F5" or "Ctrl+Enter"). */
  combos: Combo[];
  /** Lower-cased search text (title, group, keys in every spelling). */
  search: string;
  /** The combinations, parsed (mouse gestures: the action is the "key"), for exact key search. */
  bindings: Keybinding[];
  /** Registry command behind the entry, if any. */
  commandId?: string;
  /** Indices of `title` characters matched by the current search. */
  highlight?: number[];
}

export interface ShortcutGroup {
  title: string;
  entries: ShortcutEntry[];
}

/** A static keyboard shortcut (registry keybinding syntax). */
export interface StaticKeys {
  title: string;
  keys: string[];
}

/** A static gesture: each alternative is a list of parts; `m:` marks a mouse action ("m:Right-drag"). */
export interface StaticGesture {
  title: string;
  gestures: string[][];
}

export const CANVAS_GROUP = 'Graph canvas';
export const MOUSE_GROUP = 'Mouse';
export const LISTS_GROUP = 'Lists, dialogs & chat';
/** *(M5)* Keys inside a focused terminal (terminal/keys.ts). */
export const TERMINAL_GROUP = 'Terminal';

/** Keys in the drawing of an atto program (editors/atto/view/keys.ts). */
export const PROGRAM_GROUP = 'Programs';

/** Menu order of the command categories; others follow alphabetically. */
const CATEGORY_ORDER = ['File', 'Edit', 'View', 'Run', 'Agent', 'Help'];

/** Canvas keys (spec §7.3, graph canvas focused). Registry commands with the same keys replace them. */
export const CANVAS_KEYS: StaticKeys[] = [
  { title: 'Delete the selection', keys: ['Delete', 'Backspace'] },
  { title: 'Undo', keys: ['Ctrl+Z'] },
  { title: 'Redo', keys: ['Ctrl+Shift+Z', 'Ctrl+Y'] },
  { title: 'Copy', keys: ['Ctrl+C'] },
  { title: 'Cut', keys: ['Ctrl+X'] },
  { title: 'Paste (a screenshot too)', keys: ['Ctrl+V'] },
  { title: 'Duplicate', keys: ['Ctrl+D'] },
  { title: 'Select all', keys: ['Ctrl+A'] },
  { title: 'Quick-add a node', keys: ['Space', 'Tab'] },
  { title: 'Rename the node id (or the port a drop on + just made)', keys: ['F2'] },
  { title: 'Write the action in the Inspector', keys: ['Enter'] },
  { title: 'Extract the selection to a subgraph', keys: ['Ctrl+G'] },
  { title: 'Fit the view', keys: ['F', 'Ctrl+0'] },
  { title: 'Nudge the selection 10 px (nothing selected: pan)', keys: ['Arrows'] },
  { title: 'Nudge the selection 50 px', keys: ['Shift+Arrows'] },
  { title: 'Select the nearest node in that direction', keys: ['Alt+Arrows'] },
  { title: 'Menu of the selected node (Add input / Add output …)', keys: ['Menu', 'Shift+F10'] },
  { title: 'Clear the selection / cancel', keys: ['Escape'] },
];

/** Keys in the drawing of an atto program (spec §15.7). Nothing there changes the file. */
export const PROGRAM_KEYS: StaticKeys[] = [
  { title: 'The row before / after', keys: ['Up', 'Down'] },
  { title: 'Open, then go in / close, then go out', keys: ['Right', 'Left'] },
  { title: 'First / last row', keys: ['Home', 'End'] },
  { title: 'Open or close in place', keys: ['Enter'] },
  { title: 'The function in its own tab', keys: ['Ctrl+Down'] },
  { title: 'One step up', keys: ['Ctrl+Up'] },
  { title: 'The expression of a line as a tree', keys: ['Space'] },
  { title: 'Next / former error', keys: ['E', 'Shift+E'] },
  { title: 'Next / former changed type', keys: ['C', 'Shift+C'] },
  { title: 'Walk through what a parameter needs', keys: ['N'] },
  { title: 'Choose for which use the types are shown', keys: ['U'] },
  { title: 'Show or hide the text', keys: ['T'] },
  { title: 'Fit the drawing into the window', keys: ['F', 'Ctrl+0'] },
  { title: 'Pan', keys: ['Alt+Arrows'] },
  { title: 'Clear the selection', keys: ['Escape'] },
];

/** Mouse gestures on the canvas (spec §7.3). */
export const MOUSE_GESTURES: StaticGesture[] = [
  { title: 'Select', gestures: [['m:Click a node or wire'], ['Shift', 'm:Click to add or remove']] },
  { title: 'Move nodes', gestures: [['m:Drag a node']] },
  { title: 'Box select (Shift adds)', gestures: [['m:Drag empty canvas']] },
  { title: 'Pan', gestures: [['m:Middle-drag'], ['m:Right-drag']] },
  { title: 'Zoom', gestures: [['m:Wheel']] },
  { title: 'Context menu (right-click again to move it)', gestures: [['m:Right-click']] },
  { title: 'New wire', gestures: [['m:Drag from a port to a port']] },
  { title: 'Quick-add a wired node', gestures: [['m:Drop a wire on empty canvas']] },
  { title: 'Move one wire end (drop on the canvas to delete)', gestures: [['m:Drag a wire end']] },
  { title: 'Move all wires of a port', gestures: [['Shift', 'm:Drag a port'], ['m:Right-drag a port']] },
  { title: 'Add a port and name it', gestures: [['m:Click the + after the last port']] },
  { title: 'Add a port, named, described and wired', gestures: [['m:Drop a wire on +']] },
  { title: 'Edit a custom port’s name and description', gestures: [['m:Double-click its name']] },
  { title: 'Quick-add at the pointer', gestures: [['m:Double-click empty canvas']] },
  { title: 'Add a node from the Library', gestures: [['m:Drag it onto the canvas'], ['m:Double-click it']] },
  { title: 'Edit the action on the node', gestures: [['m:Double-click the action']] },
  { title: 'Open a subgraph', gestures: [['m:Double-click the subgraph node']] },
  { title: 'Attach files to a node', gestures: [['m:Drop files on a node']] },
  { title: 'A new node for each file', gestures: [['m:Drop files on empty canvas']] },
  { title: 'Open an attachment in the viewer', gestures: [['m:Click the paperclip'], ['m:Double-click a thumbnail']] },
  { title: 'Play / pause an attached sound', gestures: [['m:Click ▶ on the node']] },
];

/** Keys in pickers, dialogs and the agent chat. */
export const LIST_KEYS: StaticKeys[] = [
  { title: 'Pick the highlighted item (quick-add, palette)', keys: ['Enter'] },
  { title: 'Move through a list', keys: ['Up', 'Down'] },
  { title: 'Close a popup / answer an agent question later', keys: ['Escape'] },
  { title: 'Send a message to the agent', keys: ['Enter'] },
  { title: 'New line in a message', keys: ['Shift+Enter'] },
];

/**
 * *(M5)* Keys inside a focused terminal (spec §11, terminal/keys.ts). Everything else goes to the shell —
 * the global shortcuts do not run there. "Ctrl" is Cmd on macOS, so the macOS list differs.
 */
export function terminalKeys(isMac: boolean): StaticKeys[] {
  if (isMac) {
    return [
      { title: 'Copy the selection', keys: ['Ctrl+C'] },
      { title: 'Paste', keys: ['Ctrl+V'] },
      { title: 'Select all', keys: ['Ctrl+A'] },
      { title: 'Find in the terminal (Enter / Shift+Enter: next / previous)', keys: ['Ctrl+F'] },
      { title: 'Back to the editor', keys: ['Ctrl+`'] },
      { title: 'New terminal', keys: ['Ctrl+Shift+`'] },
    ];
  }
  return [
    { title: 'Copy the selection (Windows server: also Ctrl+C with a selection)', keys: ['Ctrl+Shift+C'] },
    { title: 'Paste (Windows server: also Ctrl+V)', keys: ['Ctrl+Shift+V', 'Shift+Insert'] },
    { title: 'Find in the terminal (Enter / Shift+Enter: next / previous)', keys: ['Ctrl+Shift+F'] },
    { title: 'Back to the editor', keys: ['Ctrl+`'] },
    { title: 'New terminal', keys: ['Ctrl+Shift+`'] },
  ];
}

const MAC_MODS = { mod: '⌘', shift: '⇧', alt: '⌥' };
const PC_MODS = { mod: 'Ctrl', shift: 'Shift', alt: 'Alt' };

/**
 * Lower-case per UTF-16 unit keeping the length (as in commands/fuzzy.ts), so highlight indices point
 * into the original text ("İ" lower-cases to two units otherwise).
 */
function lower(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) out += text[i].toLowerCase()[0] ?? text[i];
  return out;
}

/** Display tokens of a keybinding: ["Ctrl", "Shift", "P"] or macOS ["⇧", "⌘", "P"]. Malformed → one token. */
export function keyTokens(binding: string, isMac: boolean): Combo {
  const b = parseKeybinding(binding);
  if (!b) return [{ text: binding, kind: 'key' }];
  // formatKeybinding of the key alone gives the platform's name for it ("Esc", "↩", "↑", "F5").
  const keyName = formatKeybinding(b.key === ' ' ? 'Space' : b.key === '+' ? 'plus' : b.key, isMac);
  const m = isMac ? MAC_MODS : PC_MODS;
  const mods = isMac ? [b.alt && m.alt, b.shift && m.shift, b.mod && m.mod] : [b.mod && m.mod, b.shift && m.shift, b.alt && m.alt];
  return [...mods.filter((x): x is string => typeof x === 'string'), keyName].map((text) => ({ text, kind: 'key' as const }));
}

/** Tokens of a static gesture: modifier names are formatted per platform, `m:` parts are mouse actions. */
export function gestureTokens(parts: string[], isMac: boolean): Combo {
  const m = isMac ? MAC_MODS : PC_MODS;
  return parts.map((p) => {
    if (p.startsWith('m:')) return { text: p.slice(2), kind: 'mouse' as const };
    const key = p.toLowerCase();
    const text = key === 'ctrl' ? m.mod : key === 'shift' ? m.shift : key === 'alt' ? m.alt : p;
    return { text, kind: 'key' as const };
  });
}

/** Identity of a binding for de-duplication ("Ctrl+Z" === "ctrl+z" === "Cmd+Z"). */
function bindingKey(binding: string): string {
  const b = parseKeybinding(binding);
  return b ? `${b.mod ? 'm' : ''}${b.shift ? 's' : ''}${b.alt ? 'a' : ''}:${b.key}` : binding.toLowerCase();
}

/** Every spelling of a binding for search: "ctrl+s", "cmd+s", "⌘s", "ctrl+shift+p", "⇧⌘p"… */
function bindingSearchText(binding: string): string {
  const b = parseKeybinding(binding);
  if (!b) return binding;
  const key = b.key === ' ' ? 'space' : b.key;
  const parts = (mod: string) => [b.mod && mod, b.shift && 'shift', b.alt && 'alt', key].filter(Boolean).join('+');
  const aliases = [b.mod ? 'ctrl cmd command ⌘' : '', b.shift ? 'shift ⇧' : '', b.alt ? 'alt option ⌥' : ''].join(' ');
  return [parts('ctrl'), parts('cmd'), formatKeybinding(binding, false), formatKeybinding(binding, true), aliases].join(' ');
}

function comboText(combos: Combo[]): string {
  return combos.map((c) => c.map((t) => t.text).join('+')).join(' ');
}

function entry(
  id: string,
  group: string,
  title: string,
  combos: Combo[],
  bindings: Keybinding[],
  extraSearch: string,
  commandId?: string,
): ShortcutEntry {
  return {
    id,
    title,
    combos,
    search: lower(`${group} ${title} ${comboText(combos)} ${extraSearch}`),
    bindings,
    ...(commandId ? { commandId } : {}),
  };
}

function parsedBindings(keys: readonly string[]): Keybinding[] {
  return keys.map((k) => parseKeybinding(k)).filter((b): b is Keybinding => b !== null);
}

/** A gesture as a binding: its modifiers, and the mouse action as the key ("drag a port"). */
function gestureBinding(parts: readonly string[]): Keybinding {
  const b: Keybinding = { mod: false, shift: false, alt: false, key: '' };
  for (const p of parts) {
    if (p.startsWith('m:')) b.key = lower(p.slice(2));
    else {
      const m = MODIFIER_WORDS[lower(p)];
      if (m) b[m] = true;
    }
  }
  return b;
}

function staticKeyEntry(group: string, s: StaticKeys, i: number, isMac: boolean): ShortcutEntry {
  return entry(
    `${group}:${i}`,
    group,
    s.title,
    s.keys.map((k) => keyTokens(k, isMac)),
    parsedBindings(s.keys),
    s.keys.map(bindingSearchText).join(' '),
  );
}

/**
 * Static entries in their order, each replaced by the registry command that has one of its keys
 * (a command is listed once, where its first static twin was); commands without a twin go last.
 */
function mergeWithCommands(
  group: string,
  list: StaticKeys[],
  commands: Array<{ entry: ShortcutEntry; bindings: Set<string> }>,
  isMac: boolean,
): ShortcutEntry[] {
  const used = new Set<ShortcutEntry>();
  const out: ShortcutEntry[] = [];
  list.forEach((s, i) => {
    const twin = commands.find((c) => s.keys.some((k) => c.bindings.has(bindingKey(k))));
    if (!twin) out.push(staticKeyEntry(group, s, i, isMac));
    else if (!used.has(twin.entry)) {
      used.add(twin.entry);
      out.push(twin.entry);
    }
  });
  return [...out, ...commands.filter((c) => !used.has(c.entry)).map((c) => c.entry)];
}

function groupRank(title: string): number {
  const i = CATEGORY_ORDER.indexOf(title);
  return i === -1 ? CATEGORY_ORDER.length : i;
}

/**
 * All shortcuts, grouped: command categories (menu order, then alphabetical), then Graph canvas
 * (canvas-scoped commands + the static canvas keys they do not cover), Terminal (inside a focused
 * terminal), Programs (the drawing of an atto program), Mouse, and lists/dialogs/chat.
 */
export function buildShortcuts(commands: readonly Command[], isMac: boolean): ShortcutGroup[] {
  const byGroup = new Map<string, ShortcutEntry[]>();
  const canvasCommands: Array<{ entry: ShortcutEntry; bindings: Set<string> }> = [];
  for (const c of commands) {
    const keys = [...new Set(commandKeys(c))].filter((k) => parseKeybinding(k) !== null);
    if (keys.length === 0) continue;
    const canvas = c.keyScope === 'canvas';
    const group = canvas ? CANVAS_GROUP : c.category;
    const e = entry(
      c.id,
      group,
      c.title,
      keys.map((k) => keyTokens(k, isMac)),
      parsedBindings(keys),
      `${c.category} ${keys.map(bindingSearchText).join(' ')}`,
      c.id,
    );
    if (canvas) {
      canvasCommands.push({ entry: e, bindings: new Set(keys.map(bindingKey)) });
    } else {
      byGroup.set(group, [...(byGroup.get(group) ?? []), e]);
    }
  }
  const commandGroups = [...byGroup.entries()]
    // plain code-unit order: deterministic on every machine (no locale)
    .sort(([a], [b]) => groupRank(a) - groupRank(b) || (a < b ? -1 : a > b ? 1 : 0))
    .map(([title, entries]) => ({ title, entries }));
  const mouse = MOUSE_GESTURES.map((g, i) => {
    const combos = g.gestures.map((parts) => gestureTokens(parts, isMac));
    const aliases = g.gestures.flat().some((p) => p.toLowerCase() === 'ctrl') ? 'ctrl cmd ⌘' : '';
    return entry(`${MOUSE_GROUP}:${i}`, MOUSE_GROUP, g.title, combos, g.gestures.map(gestureBinding), aliases);
  });
  return [
    ...commandGroups,
    { title: CANVAS_GROUP, entries: mergeWithCommands(CANVAS_GROUP, CANVAS_KEYS, canvasCommands, isMac) },
    { title: TERMINAL_GROUP, entries: terminalKeys(isMac).map((k, i) => staticKeyEntry(TERMINAL_GROUP, k, i, isMac)) },
    { title: PROGRAM_GROUP, entries: PROGRAM_KEYS.map((k, i) => staticKeyEntry(PROGRAM_GROUP, k, i, isMac)) },
    { title: MOUSE_GROUP, entries: mouse },
    { title: LISTS_GROUP, entries: LIST_KEYS.map((k, i) => staticKeyEntry(LISTS_GROUP, k, i, isMac)) },
  ];
}

type Modifier = 'mod' | 'shift' | 'alt';

/** Modifier names a user may type (lower case), with the macOS symbols. */
const MODIFIER_WORDS: Record<string, Modifier> = {
  ctrl: 'mod',
  control: 'mod',
  cmd: 'mod',
  command: 'mod',
  meta: 'mod',
  super: 'mod',
  '⌘': 'mod',
  '⌃': 'mod',
  shift: 'shift',
  '⇧': 'shift',
  alt: 'alt',
  opt: 'alt',
  option: 'alt',
  '⌥': 'alt',
};
const MAC_SYMBOLS = /^[⌃⌥⇧⌘]+/u;

/**
 * A search word that is a key combination: "ctrl+s", "Shift+Ctrl+S", "⇧⌘s", or one still being
 * typed — "ctrl+", "ctrl+sh" (→ any key with Ctrl+Shift), "ctrl+ent" (→ Ctrl+Enter).
 * `key: null` = any key with (at least) these modifiers; otherwise the modifiers must match exactly.
 */
interface KeyQuery {
  mod: boolean;
  shift: boolean;
  alt: boolean;
  key: string | null;
}

/** Parse a lower-cased search word as a key combination (null when it is plain text). */
export function parseKeyQuery(word: string): KeyQuery | null {
  let parts: string[];
  const symbols = MAC_SYMBOLS.exec(word);
  if (word.includes('+')) {
    parts = word.split('+');
    if (word.endsWith('++')) parts = [...parts.slice(0, -2), '+']; // "ctrl++" is the plus key
  } else if (symbols && symbols[0].length < word.length) parts = [...symbols[0], word.slice(symbols[0].length)];
  else return null;
  const q: KeyQuery = { mod: false, shift: false, alt: false, key: null };
  const last = parts.pop() ?? '';
  for (const p of parts) {
    const m = MODIFIER_WORDS[p];
    if (!m) return null;
    q[m] = true;
  }
  if (last === '') return q;
  const full = MODIFIER_WORDS[last];
  if (full) return { ...q, [full]: true };
  // a modifier name being typed ("sh" → shift); a single letter is always a key ("ctrl+s")
  const partial = last.length >= 2 ? Object.keys(MODIFIER_WORDS).find((w) => w.length > 1 && w.startsWith(last)) : undefined;
  if (partial) return { ...q, [MODIFIER_WORDS[partial]]: true };
  return { ...q, key: last };
}

function keyMatches(typed: string, key: string): boolean {
  if (typed === key || parseKeybinding(typed)?.key === key) return true; // "esc" → escape, "up" → arrowup
  return typed.length >= 2 && key.startsWith(typed); // "ent" while typing "enter"
}

function bindingMatches(q: KeyQuery, b: Keybinding): boolean {
  if (q.key === null) return (!q.mod || b.mod) && (!q.shift || b.shift) && (!q.alt || b.alt);
  return q.mod === b.mod && q.shift === b.shift && q.alt === b.alt && keyMatches(q.key, b.key);
}

/**
 * Keep entries matching every word of `query` (case-insensitive): a key combination ("ctrl+s",
 * "⇧⌘s", "shift+drag") matches the entries with exactly that combination; any other word matches
 * the title, group or key names as text. Matched title characters go into `highlight`. Empty groups
 * are dropped; an empty query returns `groups` itself.
 */
export function filterShortcuts(groups: ShortcutGroup[], query: string): ShortcutGroup[] {
  const words = lower(query.trim()).split(/\s+/).filter(Boolean);
  if (words.length === 0) return groups;
  const tests = words.map((w) => {
    const q = parseKeyQuery(w);
    return q ? (e: ShortcutEntry) => e.bindings.some((b) => bindingMatches(q, b)) : (e: ShortcutEntry) => e.search.includes(w);
  });
  const textWords = words.filter((w) => parseKeyQuery(w) === null);
  const out: ShortcutGroup[] = [];
  for (const g of groups) {
    const entries: ShortcutEntry[] = [];
    for (const e of g.entries) {
      if (!tests.every((t) => t(e))) continue;
      const title = lower(e.title);
      const hit = new Set<number>();
      for (const w of textWords) {
        const at = title.indexOf(w);
        if (at >= 0) for (let i = at; i < at + w.length; i++) hit.add(i);
      }
      entries.push({ ...e, highlight: [...hit].sort((a, b) => a - b) });
    }
    if (entries.length > 0) out.push({ title: g.title, entries });
  }
  return out;
}
