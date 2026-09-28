/**
 * Command palette (Ctrl+Shift+P / F1): fuzzy search over every enabled, visible command, recently
 * used first, with keybindings shown.
 */
import { useEffect, useMemo, useState } from 'react';
import { useUi } from '../state/ui';
import { Picker, type PickerItem } from '../components/Picker';
import { fuzzyFilter } from './fuzzy';
import { commandKeys, isCommandEnabled, runCommand, useCommands, type Command } from './registry';

const MRU_LIMIT = 8;
let mru: string[] = [];

/** Remember a command as recently used (shown first for an empty query). */
export function recordRecentCommand(id: string): void {
  mru = [id, ...mru.filter((x) => x !== id)].slice(0, MRU_LIMIT);
}

/** Test helper. */
export function resetRecentCommands(): void {
  mru = [];
}

const label = (c: Command) => `${c.category}: ${c.title}`;

/** Palette entries for a query: enabled, non-hidden commands, fuzzy-ranked (MRU first when empty). */
export function paletteItems(commands: Command[], query: string): PickerItem[] {
  const visible = commands.filter((c) => !c.hidden && isCommandEnabled(c));
  const ordered = query.trim()
    ? visible
    : [...visible].sort((a, b) => {
        const ia = mru.indexOf(a.id);
        const ib = mru.indexOf(b.id);
        return (ia === -1 ? MRU_LIMIT : ia) - (ib === -1 ? MRU_LIMIT : ib);
      });
  return fuzzyFilter(ordered, query, label).map(({ item: c, indices }) => ({
    id: c.id,
    text: label(c),
    mutedPrefix: c.category.length + 2,
    indices,
    keys: commandKeys(c).slice(0, 1),
    ...(query.trim() === '' && mru.includes(c.id) ? { detail: 'recently used' } : c.description ? { detail: c.description } : {}),
  }));
}

export function CommandPalette() {
  const open = useUi((s) => s.overlay === 'palette');
  const initialQuery = useUi((s) => s.overlayQuery);
  const close = useUi((s) => s.closeOverlay);
  const commands = useCommands();
  const [query, setQuery] = useState('');

  useEffect(() => {
    if (open) setQuery(initialQuery);
  }, [open, initialQuery]);

  // Recomputed when the palette opens (when() predicates read live state).
  const items = useMemo(() => (open ? paletteItems(commands, query) : []), [open, commands, query]);

  return (
    <Picker
      open={open}
      label="Command palette"
      placeholder="Type a command…"
      query={query}
      onQueryChange={setQuery}
      items={items}
      emptyText="No matching commands"
      onClose={close}
      onPick={(item) => {
        recordRecentCommand(item.id);
        void runCommand(item.id);
      }}
    />
  );
}
