import type { Command } from '../commands/registry';
import { CANVAS_GROUP, CANVAS_KEYS, MOUSE_GESTURES, MOUSE_GROUP, TERMINAL_GROUP, buildShortcuts, filterShortcuts, gestureTokens, keyTokens, terminalKeys, type ShortcutGroup } from './shortcuts';

const cmd = (patch: Partial<Command> & Pick<Command, 'id' | 'title' | 'category'>): Command => ({ run: () => {}, ...patch });

const COMMANDS: Command[] = [
  cmd({ id: 'file.save', title: 'Save', category: 'File', keys: 'Ctrl+S' }),
  cmd({ id: 'file.saveWithMessage', title: 'Save with message…', category: 'File', keys: 'Ctrl+Shift+S' }),
  cmd({ id: 'run.compile', title: 'Compile', category: 'Run', keys: ['F5', 'Ctrl+Enter'] }),
  cmd({ id: 'edit.undo', title: 'Undo', category: 'Edit', keys: 'Ctrl+Z', keyScope: 'canvas' }),
  cmd({ id: 'view.agent', title: 'Agent', category: 'View', keys: 'Ctrl+Shift+Y' }),
  cmd({ id: 'view.terminal', title: 'Terminal', category: 'View', keys: 'Ctrl+`' }),
  cmd({ id: 'terminal.new', title: 'New terminal', category: 'View', keys: 'Ctrl+Shift+`' }),
  cmd({ id: 'help.stopTutorial', title: 'Stop tutorial', category: 'Help', keys: 'Escape', hidden: true }),
  cmd({ id: 'graph.tidy', title: 'Tidy up', category: 'Graph', keys: 'Alt+T', keyScope: 'canvas' }),
  cmd({ id: 'nokeys', title: 'No keys', category: 'X' }),
  cmd({ id: 'broken', title: 'Broken', category: 'X', keys: 'Ctrl+' }),
];

const titles = (groups: ShortcutGroup[]) => groups.flatMap((g) => g.entries.map((e) => `${g.title}: ${e.title}`));
const text = (combo: { text: string }[]) => combo.map((t) => t.text).join('+');

describe('keyTokens', () => {
  it('splits a binding into display keys (Linux / Windows)', () => {
    expect(keyTokens('Ctrl+Shift+P', false).map((t) => t.text)).toEqual(['Ctrl', 'Shift', 'P']);
    expect(keyTokens('F5', false).map((t) => t.text)).toEqual(['F5']);
    expect(keyTokens('Ctrl+`', false).map((t) => t.text)).toEqual(['Ctrl', '`']);
    expect(keyTokens('Alt+Up', false).map((t) => t.text)).toEqual(['Alt', '↑']);
    expect(keyTokens('Space', false).map((t) => t.text)).toEqual(['Space']);
    expect(keyTokens('Escape', false).map((t) => t.text)).toEqual(['Esc']);
    expect(keyTokens('Ctrl+Z', false).every((t) => t.kind === 'key')).toBe(true);
  });

  it('uses macOS symbols in macOS order (⌥⇧⌘)', () => {
    expect(keyTokens('Ctrl+Shift+Z', true).map((t) => t.text)).toEqual(['⇧', '⌘', 'Z']);
    expect(keyTokens('Ctrl+Enter', true).map((t) => t.text)).toEqual(['⌘', '↩']);
    expect(keyTokens('Alt+Ctrl+X', true).map((t) => t.text)).toEqual(['⌥', '⌘', 'X']);
  });

  it('keeps malformed bindings as one token', () => {
    expect(keyTokens('Ctrl+', false).map((t) => t.text)).toEqual(['Ctrl+']);
  });
});

describe('gestureTokens', () => {
  it('mixes keys and mouse actions', () => {
    const t = gestureTokens(['Shift', 'm:Drag a port'], false);
    expect(t).toEqual([
      { text: 'Shift', kind: 'key' },
      { text: 'Drag a port', kind: 'mouse' },
    ]);
    expect(gestureTokens(['Ctrl', 'm:Click'], true)[0].text).toBe('⌘');
  });
});

describe('buildShortcuts', () => {
  it('lists every global command with keys, grouped by category in menu order', () => {
    const groups = buildShortcuts(COMMANDS, false);
    const names = groups.map((g) => g.title);
    expect(names.indexOf('File')).toBeLessThan(names.indexOf('Run'));
    expect(names.indexOf('Run')).toBeLessThan(names.indexOf('Help'));
    const all = titles(groups);
    expect(all).toContain('File: Save');
    expect(all).toContain('Run: Compile');
    expect(all).toContain('View: Agent');
    expect(all).toContain('Help: Stop tutorial'); // hidden from the palette but still a shortcut
    expect(all.some((t) => t.includes('No keys'))).toBe(false);
    const compile = groups.find((g) => g.title === 'Run')!.entries.find((e) => e.title === 'Compile')!;
    expect(compile.combos.map(text)).toEqual(['F5', 'Ctrl+Enter']);
  });

  it('orders unknown categories after the menu ones, by plain code-unit order (no locale)', () => {
    const extra = (category: string): Command => ({ id: `x.${category}`, title: `T ${category}`, category, keys: 'Ctrl+Alt+K', run: () => {} });
    const names = buildShortcuts([...COMMANDS, extra('Zeta'), extra('alpha'), extra('Beta'), extra('Graph')], false).map((g) => g.title);
    const tail = names.slice(names.indexOf('Help') + 1, names.indexOf(CANVAS_GROUP));
    expect(tail).toEqual(['Beta', 'Graph', 'Zeta', 'alpha']);
  });

  it('lists selecting with a click (Shift adds) among the mouse gestures, as the docs do', () => {
    const mouse = buildShortcuts(COMMANDS, false).find((g) => g.title === MOUSE_GROUP)!;
    const select = mouse.entries.find((e) => e.title === 'Select');
    expect(select?.combos.map(text)).toEqual(['Click a node or wire', 'Shift+Click to add or remove']);
    expect(titles(filterShortcuts([mouse], 'shift+click'))).toEqual([`${MOUSE_GROUP}: Select`]);
    expect(titles(filterShortcuts([mouse], 'click select'))).toEqual([`${MOUSE_GROUP}: Select`]);
  });

  it('puts canvas-scoped commands under Graph canvas and drops the static duplicates', () => {
    const groups = buildShortcuts(COMMANDS, false);
    const canvas = groups.find((g) => g.title === 'Graph canvas')!;
    const undo = canvas.entries.filter((e) => e.combos.some((c) => text(c) === 'Ctrl+Z'));
    expect(undo).toHaveLength(1);
    expect(undo[0].commandId).toBe('edit.undo');
    expect(canvas.entries.some((e) => e.title === 'Tidy up')).toBe(true);
    // the command sits where its static twin was (after "Delete the selection"), extra commands go last
    expect(canvas.entries[0].title).toBe('Delete the selection');
    expect(canvas.entries[1].commandId).toBe('edit.undo');
    expect(canvas.entries.at(-1)?.title).toBe('Tidy up');
    expect(titles(groups)).not.toContain('Edit: Undo');
  });

  it('always includes the canvas keys and mouse gestures of spec §7.3', () => {
    const groups = buildShortcuts([], false);
    const all = titles(groups);
    for (const k of CANVAS_KEYS) expect(all).toContain(`Graph canvas: ${k.title}`);
    for (const g of MOUSE_GESTURES) expect(all).toContain(`Mouse: ${g.title}`);
    const mouse = groups.find((g) => g.title === 'Mouse')!;
    const bulk = mouse.entries.find((e) => /all (its )?wires/i.test(e.title))!;
    expect(bulk.combos.map(text)).toEqual(['Shift+Drag a port', 'Right-drag a port']);
    const pan = mouse.entries.find((e) => e.title === 'Pan')!;
    expect(pan.combos.map(text)).toEqual(['Middle-drag', 'Right-drag']);
  });

  it('formats for macOS', () => {
    const groups = buildShortcuts(COMMANDS, true);
    const save = groups.find((g) => g.title === 'File')!.entries.find((e) => e.title === 'Save')!;
    expect(save.combos.map(text)).toEqual(['⌘+S']);
  });

  it('does not list a command twice when registered with duplicate keys', () => {
    const groups = buildShortcuts([cmd({ id: 'a', title: 'A', category: 'File', keys: ['Ctrl+K', 'Ctrl+K'] })], false);
    const a = groups.find((g) => g.title === 'File')!.entries[0];
    expect(a.combos).toHaveLength(1);
  });
});

describe('filterShortcuts', () => {
  const groups = buildShortcuts(COMMANDS, false);

  it('returns everything for an empty query', () => {
    expect(filterShortcuts(groups, '  ')).toEqual(groups);
  });

  it('matches titles, groups and keys; every word must match', () => {
    expect(titles(filterShortcuts(groups, 'save'))).toEqual(['File: Save', 'File: Save with message…']);
    expect(titles(filterShortcuts(groups, 'save message'))).toEqual(['File: Save with message…']);
    expect(titles(filterShortcuts(groups, 'ctrl+s'))).toEqual(['File: Save']);
    expect(titles(filterShortcuts(groups, 'f5'))).toEqual(['Run: Compile']);
    expect(titles(filterShortcuts(groups, 'PAN'))).toContain('Mouse: Pan');
    expect(titles(filterShortcuts(groups, 'run'))).toContain('Run: Compile');
  });

  it('finds Ctrl bindings by their macOS names too', () => {
    expect(titles(filterShortcuts(groups, 'cmd+s'))).toEqual(['File: Save']);
    expect(titles(filterShortcuts(groups, '⌘s'))).toEqual(['File: Save']);
    expect(titles(filterShortcuts(groups, '⇧⌘S'))).toEqual(['File: Save with message…']);
    expect(titles(filterShortcuts(groups, '⌘'))).toContain('File: Save');
  });

  it('a typed key combination matches exactly — Ctrl+S is not Ctrl+Shift+S, Ctrl+Z is not Ctrl+Shift+Z', () => {
    expect(titles(filterShortcuts(groups, 'ctrl+shift+s'))).toEqual(['File: Save with message…']);
    expect(titles(filterShortcuts(groups, 'Shift+Ctrl+S'))).toEqual(['File: Save with message…']);
    expect(titles(filterShortcuts(groups, 'control+z'))).toEqual(['Graph canvas: Undo']);
    expect(titles(filterShortcuts(groups, 'alt+t'))).toEqual(['Graph canvas: Tidy up']);
    expect(titles(filterShortcuts(groups, 'ctrl+esc'))).toEqual([]);
    expect(titles(filterShortcuts(groups, 'ctrl+`'))).toEqual(['View: Terminal', 'Terminal: Back to the editor']);
    expect(titles(filterShortcuts(groups, 'ctrl+shift+`'))).toEqual(['View: New terminal', 'Terminal: New terminal']);
    expect(titles(filterShortcuts(groups, 'ctrl+shift+y'))).toEqual(['View: Agent']);
  });

  it('keeps showing sensible results while a combination is being typed', () => {
    const all = (q: string) => titles(filterShortcuts(groups, q));
    // "ctrl+" / "ctrl+shift": everything with those modifiers
    expect(all('ctrl+')).toEqual(expect.arrayContaining(['File: Save', 'File: Save with message…', 'Graph canvas: Undo', 'Graph canvas: Redo']));
    expect(all('ctrl+')).not.toContain('Help: Stop tutorial'); // Esc has no Ctrl
    expect(all('ctrl+sh')).toEqual(expect.arrayContaining(['File: Save with message…', 'Graph canvas: Redo']));
    expect(all('ctrl+sh')).not.toContain('File: Save');
    expect(all('ctrl+shift')).toEqual(all('ctrl+sh'));
    // a key name being typed
    expect(all('ctrl+ent')).toEqual(['Run: Compile']);
  });

  it('finds mouse gestures by their modifier + action', () => {
    expect(titles(filterShortcuts(groups, 'shift+drag'))).toEqual(['Mouse: Move all wires of a port']);
    expect(titles(filterShortcuts(groups, 'right-drag'))).toEqual(expect.arrayContaining(['Mouse: Pan', 'Mouse: Move all wires of a port']));
  });

  it('treats words that only look like combinations as text', () => {
    expect(titles(filterShortcuts(groups, 'save+'))).toEqual([]);
    expect(titles(filterShortcuts(groups, 'esc'))).toEqual(expect.arrayContaining(['Help: Stop tutorial', 'Graph canvas: Clear the selection / cancel']));
  });

  it('drops empty groups and returns title highlight indices', () => {
    const res = filterShortcuts(groups, 'compile');
    expect(res.map((g) => g.title)).toEqual(['Run']);
    expect(res[0].entries[0].highlight).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(filterShortcuts(groups, 'zzzz-nothing')).toEqual([]);
  });

  it('is unicode-safe', () => {
    const g = buildShortcuts([cmd({ id: 'u', title: 'Größe ändern', category: 'View', keys: 'Ctrl+9' })], false);
    expect(titles(filterShortcuts(g, 'größe'))).toEqual(['View: Größe ändern']);
    expect(titles(filterShortcuts(g, 'ÄNDERN'))).toEqual(['View: Größe ändern']);
  });
});

describe('terminal keys (M5)', () => {
  it('lists the keys inside a focused terminal as their own group, after the canvas', () => {
    const groups = buildShortcuts(COMMANDS, false);
    const names = groups.map((g) => g.title);
    expect(names.indexOf(TERMINAL_GROUP)).toBe(names.indexOf(CANVAS_GROUP) + 1);
    const terminal = groups.find((g) => g.title === TERMINAL_GROUP)!;
    expect(terminal.entries.map((e) => e.combos.map(text).join(' / '))).toEqual(['Ctrl+Shift+C', 'Ctrl+Shift+V / Shift+Insert', 'Ctrl+Shift+F', 'Ctrl+`', 'Ctrl+Shift+`']);
  });

  it('macOS uses Cmd+C / Cmd+V / Cmd+F / Cmd+A', () => {
    const terminal = buildShortcuts(COMMANDS, true).find((g) => g.title === TERMINAL_GROUP)!;
    expect(terminal.entries.map((e) => e.combos.map(text).join(' / '))).toEqual(['⌘+C', '⌘+V', '⌘+A', '⌘+F', '⌘+`', '⇧+⌘+`']);
  });

  it('is searchable by key and by words', () => {
    const groups = buildShortcuts(COMMANDS, false);
    expect(titles(filterShortcuts(groups, 'ctrl+shift+c'))).toEqual(['Terminal: Copy the selection (Windows server: also Ctrl+C with a selection)']);
    expect(titles(filterShortcuts(groups, 'terminal paste'))).toEqual(['Terminal: Paste (Windows server: also Ctrl+V)']);
  });

  it('every terminal key parses', () => {
    for (const mac of [false, true]) for (const k of terminalKeys(mac)) for (const b of k.keys) expect(keyTokens(b, mac).length).toBeGreaterThan(0);
  });
});
