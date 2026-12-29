/**
 * Library panel (spec §7.5): the palette of node types. Search (fuzzy over name, category, summary
 * and function, with highlighted matches), collapsible category sections with counts, a "Recent"
 * section (last 8 used types), rich hover cards. Double-click / Enter / "+" add the type to the
 * active graph (or the main graph, opened first); drag onto a graph canvas (dataTransfer
 * `application/x-halugraph-node-type` = type name, plus text/plain) with a custom drag image.
 *
 * Keyboard: the search box drives the list (↑/↓/PageUp/PageDown move, Enter adds, Esc clears);
 * the list itself is a tree (arrows, Home/End, ←/→ collapse/expand, Enter adds / toggles, typing
 * jumps back into the search box). Right-click / Shift+F10 on an entry: Add, Open definition, Copy name.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState, type DragEvent, type KeyboardEvent, type MouseEvent } from 'react';
import { Box, Button, IconButton, InputBase, Tooltip, Typography } from '@mui/material';
import AddCircleOutlineOutlined from '@mui/icons-material/AddCircleOutlineOutlined';
import CloseRounded from '@mui/icons-material/CloseRounded';
import ContentCopyOutlined from '@mui/icons-material/ContentCopyOutlined';
import OpenInNewOutlined from '@mui/icons-material/OpenInNewOutlined';
import SearchRounded from '@mui/icons-material/SearchRounded';
import { useTheme } from '@mui/material/styles';
import { runCommand } from '../commands/registry';
import { nodeTypeColor, readableTint } from '../components/NodeTypeIcon';
import { useStore } from '../state/store';
import { notify } from '../state/ui';
import { workbench } from '../state/workbench';
import { copyToClipboard } from './explorer/clipboard';
import { ContextMenu, type MenuEntry } from './explorer/ContextMenu';
import { addNodeToGraph, targetGraph } from './library/addNode';
import { NODE_TYPE_MIME } from '../state/dnd';
import { createDragImage } from './library/dragImage';
import { EntryRow, HEADER_HEIGHT, HeaderRow } from './library/LibraryRows';
import { categoryColor, groupByCategory, libraryEntries, searchLibrary, type LibraryEntry, type SearchHit } from './library/model';
import { loadLibraryCollapsed, saveLibraryCollapsed } from './library/prefs';
import { recordRecentType, useRecentTypes } from './library/recent';

const RECENT = 'recent';
const PAGE = 8;

type Item =
  | { kind: 'header'; key: string; section: string; label: string; count: number; expanded: boolean; color?: string }
  | { kind: 'entry'; key: string; section: string; entry: LibraryEntry; hit?: SearchHit };

function safeDomId(base: string, key: string): string {
  return `${base}-${key.replace(/[^A-Za-z0-9_-]/g, (c) => `_${(c.codePointAt(0) ?? 0).toString(16)}_`)}`;
}

/** Section key of a category. The prefix keeps categories apart from the Recent section (a category may be called "Recent"). */
const categoryKey = (category: string) => `cat:${category.toLowerCase()}`;

export function Library() {
  const nodeTypes = useStore((s) => s.nodeTypes);
  const pending = useStore((s) => s.pendingDeletes.nodes);
  const target = useStore((s) => targetGraph(s));
  const theme = useTheme();
  const recent = useRecentTypes((s) => s.recent);
  const [query, setQuery] = useState('');
  const [collapsed, setCollapsed] = useState<string[]>(loadLibraryCollapsed);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  /**
   * Hover cards are off after the list scrolled (wheel, keyboard, tutorial reveal …) until the pointer
   * moves: a card stays open under a pointer that did not move while its row scrolled away.
   */
  const [scrolled, setScrolled] = useState(false);
  const [listFocused, setListFocused] = useState(false);
  const [menu, setMenu] = useState<{ anchor: { top: number; left: number }; name: string } | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  /** A press is what focuses the list: the row under the pointer must stay there (no jump to the first row). */
  const pressing = useRef(false);
  const baseId = useId();
  const listId = `${baseId}-list`;
  const domId = useCallback((key: string) => safeDomId(baseId, key), [baseId]);

  useEffect(() => saveLibraryCollapsed(collapsed), [collapsed]);

  const entries = useMemo(() => libraryEntries(nodeTypes, pending), [nodeTypes, pending]);
  const searching = query.trim() !== '';
  const hits = useMemo(() => searchLibrary(entries, query), [entries, query]);
  const groups = useMemo(() => groupByCategory(entries), [entries]);
  const recentEntries = useMemo(() => {
    const byName = new Map(entries.map((e) => [e.name, e]));
    return recent.flatMap((n) => byName.get(n) ?? []);
  }, [recent, entries]);

  const items = useMemo<Item[]>(() => {
    if (searching) return hits.map((h) => ({ kind: 'entry', key: `e:search:${h.entry.name}`, section: 'search', entry: h.entry, hit: h }));
    const out: Item[] = [];
    const collapsedSet = new Set(collapsed);
    const section = (key: string, label: string, list: LibraryEntry[], color?: string) => {
      const expanded = !collapsedSet.has(key);
      out.push({ kind: 'header', key: `h:${key}`, section: key, label, count: list.length, expanded, ...(color ? { color } : {}) });
      if (expanded) for (const e of list) out.push({ kind: 'entry', key: `e:${key}:${e.name}`, section: key, entry: e });
    };
    if (recentEntries.length) section(RECENT, 'Recent', recentEntries);
    for (const g of groups) section(categoryKey(g.category), g.category, g.entries, categoryColor(g.category, g.entries));
    return out;
  }, [searching, hits, collapsed, recentEntries, groups]);

  const activeIndex = activeKey ? items.findIndex((i) => i.key === activeKey) : -1;
  const active = activeIndex >= 0 ? items[activeIndex] : undefined;

  // A new query selects the best hit (only when the query changes, not when the store updates hits).
  const hitsRef = useRef(hits);
  hitsRef.current = hits;
  useEffect(() => {
    const best = hitsRef.current[0];
    setActiveKey(query.trim() && best ? `e:search:${best.entry.name}` : null);
  }, [query]);

  useEffect(() => {
    if (activeKey) document.getElementById(domId(activeKey))?.scrollIntoView({ block: 'nearest' });
  }, [activeKey, domId]);

  const add = useCallback((name: string) => {
    addNodeToGraph(name);
  }, []);

  const toggleSection = (section: string) => setCollapsed((prev) => (prev.includes(section) ? prev.filter((c) => c !== section) : [...prev, section]));
  const setSection = (section: string, expanded: boolean) =>
    setCollapsed((prev) => (expanded ? prev.filter((c) => c !== section) : prev.includes(section) ? prev : [...prev, section]));

  const activate = (item: Item | undefined) => {
    if (!item) return;
    if (item.kind === 'entry') add(item.entry.name);
    else toggleSection(item.section);
  };

  const move = (to: number) => {
    if (!items.length) return;
    const i = Math.max(0, Math.min(items.length - 1, to));
    setActiveKey(items[i].key);
  };

  const openMenuAt = (name: string, anchor: { top: number; left: number }) => setMenu({ anchor, name });
  /** Keyboard (Shift+F10 / ContextMenu key): the menu of the active entry, under it. */
  const openMenuForActive = () => {
    if (active?.kind !== 'entry') return;
    const r = document.getElementById(domId(active.key))?.getBoundingClientRect();
    openMenuAt(active.entry.name, r ? { top: Math.round(r.bottom), left: Math.round(r.left + 24) } : { top: 0, left: 0 });
  };
  const isMenuKey = (e: KeyboardEvent) => (e.key === 'F10' && e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) || e.key === 'ContextMenu';

  const menuEntries = (name: string): MenuEntry[] => [
    {
      id: 'add',
      label: target ? `Add to “${target}”` : 'Add to graph',
      icon: <AddCircleOutlineOutlined />,
      hint: 'Enter',
      disabled: !target,
      run: () => add(name),
    },
    { id: 'open', label: 'Open definition', icon: <OpenInNewOutlined />, run: () => workbench.openNodeType(name) },
    {
      id: 'copy',
      label: 'Copy name',
      icon: <ContentCopyOutlined />,
      run: () =>
        void copyToClipboard(name).then((ok) => notify(ok ? `Copied “${name}”` : 'Could not copy to the clipboard', ok ? 'info' : 'warning')),
    },
  ];

  /** Keys shared by the search box and the list; returns true when handled. */
  const navKey = (e: KeyboardEvent, inList: boolean): boolean => {
    const cur = activeIndex;
    switch (e.key) {
      case 'ArrowDown':
        move(cur < 0 ? 0 : cur + 1);
        return true;
      case 'ArrowUp':
        move(cur < 0 ? 0 : cur - 1);
        return true;
      case 'PageDown':
        move(Math.max(cur, 0) + PAGE);
        return true;
      case 'PageUp':
        move(Math.max(cur, 0) - PAGE);
        return true;
      case 'Enter':
        activate(active);
        return true;
    }
    if (!inList) return false;
    switch (e.key) {
      case 'Home':
        move(0);
        return true;
      case 'End':
        move(items.length - 1);
        return true;
      case ' ':
        activate(active);
        return true;
      case 'ArrowRight':
        if (active?.kind === 'header') {
          if (!active.expanded) setSection(active.section, true);
          else move(activeIndex + 1);
        }
        return true;
      case 'ArrowLeft':
        if (active?.kind === 'header') {
          if (active.expanded) setSection(active.section, false);
        } else if (active && !searching) {
          setActiveKey(`h:${active.section}`);
        }
        return true;
    }
    return false;
  };

  const onInputKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    // Keys that end an IME composition belong to the IME (keyCode 229: Safari).
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (isMenuKey(e)) {
      e.preventDefault();
      openMenuForActive();
      return;
    }
    if (e.key === 'Escape') {
      if (query) {
        e.preventDefault();
        e.stopPropagation();
        setQuery('');
      }
      return;
    }
    if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
    if (navKey(e, false)) e.preventDefault();
  };

  const onListKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (isMenuKey(e) && !e.defaultPrevented) {
      e.preventDefault();
      openMenuForActive();
      return;
    }
    if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
    if (navKey(e, true)) {
      e.preventDefault();
      return;
    }
    if (e.key.length === 1 && e.key !== ' ') {
      // Type to search: jump into the search box with the typed character.
      e.preventDefault();
      setQuery((q) => q + e.key);
      inputRef.current?.focus();
    }
  };

  const itemFromEvent = (e: { target: EventTarget }): Item | undefined => {
    const el = e.target instanceof Element ? e.target.closest('[data-item]') : null;
    const key = el?.getAttribute('data-item');
    return key ? items.find((i) => i.key === key) : undefined;
  };

  const onClick = (e: MouseEvent) => {
    const item = itemFromEvent(e);
    if (!item) return;
    setActiveKey(item.key);
    if (item.kind === 'header') toggleSection(item.section);
  };
  const onContextMenu = (e: MouseEvent) => {
    e.preventDefault();
    const item = itemFromEvent(e);
    if (item?.kind !== 'entry') return;
    setActiveKey(item.key);
    openMenuAt(item.entry.name, { top: e.clientY, left: e.clientX });
  };
  const onDoubleClick = (e: MouseEvent) => {
    const item = itemFromEvent(e);
    if (item?.kind === 'entry') add(item.entry.name);
  };
  const onDragStart = (e: DragEvent) => {
    const item = itemFromEvent(e);
    if (item?.kind !== 'entry') {
      e.preventDefault();
      return;
    }
    const { entry } = item;
    const dt = e.dataTransfer;
    dt.effectAllowed = 'copyMove';
    dt.setData(NODE_TYPE_MIME, entry.name);
    dt.setData('text/plain', entry.name);
    if (typeof dt.setDragImage === 'function') {
      const rowEl = e.target instanceof Element ? e.target.closest('[data-item]') : null;
      const img = createDragImage({
        title: entry.title,
        folder: entry.folder,
        color: readableTint(nodeTypeColor(entry.name, entry.def), theme.palette.mode),
        icon: rowEl?.querySelector('.hlg-type-badge svg'),
      });
      dt.setDragImage(img, 14, 14);
      setTimeout(() => img.remove(), 0);
    }
    setActiveKey(item.key);
    setDragging(true);
  };
  const onDragEnd = (e: DragEvent) => {
    setDragging(false);
    const item = itemFromEvent(e);
    if (item?.kind === 'entry' && e.dataTransfer.dropEffect !== 'none') recordRecentType(item.entry.name);
  };

  const targetName = (
    <Box component="span" sx={{ color: 'text.primary', fontWeight: 600 }}>
      {target}
    </Box>
  );
  const hint = target ? (
    <>
      <Box component="span" sx={{ '@media (hover: none)': { display: 'none' } }}>
        Double-click, Enter or drag to add to {targetName}
      </Box>
      <Box component="span" sx={{ display: 'none', '@media (hover: none)': { display: 'inline' } }}>
        Tap + to add to {targetName}
      </Box>
    </>
  ) : (
    'Create a graph to add nodes to it'
  );

  return (
    <Box data-tour="library" sx={{ height: '100%', display: 'flex', flexDirection: 'column', bgcolor: 'hlg.sidebar', minHeight: 0 }}>
      <Box sx={{ px: 1, pt: 1, pb: 0.75, flexShrink: 0 }}>
        <InputBase
          inputRef={inputRef}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={onInputKeyDown}
          placeholder="Search node types…"
          fullWidth
          startAdornment={<SearchRounded sx={{ fontSize: 16, color: 'text.secondary', mr: 0.75 }} />}
          endAdornment={
            query ? (
              <Tooltip title="Clear (Esc)">
                <IconButton aria-label="Clear search" onClick={() => setQuery('')} sx={{ p: 0.25, mr: -0.5 }}>
                  <CloseRounded sx={{ fontSize: 15 }} />
                </IconButton>
              </Tooltip>
            ) : null
          }
          slotProps={{
            input: {
              'aria-label': 'Search node types',
              role: 'combobox',
              'aria-expanded': true,
              'aria-controls': listId,
              'aria-autocomplete': 'list',
              spellCheck: false,
              autoComplete: 'off',
              ...(active ? { 'aria-activedescendant': domId(active.key) } : {}),
            },
          }}
          sx={(t) => ({
            height: 28,
            px: 1,
            fontSize: 13,
            borderRadius: 1,
            bgcolor: t.palette.hlg.input,
            border: `1px solid ${t.palette.hlg.inputBorder}`,
            '&.Mui-focused': { borderColor: t.palette.primary.main },
          })}
        />
        <Typography sx={{ mt: 0.625, px: 0.25, fontSize: 11, color: 'text.secondary', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
          {searching ? `${hits.length} result${hits.length === 1 ? '' : 's'}` : hint}
        </Typography>
      </Box>
      <Box
        ref={listRef}
        id={listId}
        role="tree"
        aria-label="Node library"
        tabIndex={0}
        {...(active ? { 'aria-activedescendant': domId(active.key) } : {})}
        onKeyDown={onListKeyDown}
        onFocus={(e) => {
          if (e.target !== e.currentTarget) return;
          setListFocused(true);
          if (!active && items.length && !pressing.current) setActiveKey(items[0].key);
        }}
        onBlur={(e) => {
          if (e.target === e.currentTarget) setListFocused(false);
        }}
        // focusing is mousedown's default action, for a tap too (its pointerup comes before): this press is over by the timeout
        onMouseDown={() => {
          pressing.current = true;
          setTimeout(() => {
            pressing.current = false;
          }, 0);
        }}
        onClick={onClick}
        onDoubleClick={onDoubleClick}
        onContextMenu={onContextMenu}
        onDragStart={onDragStart}
        onDragEnd={onDragEnd}
        onScroll={() => setScrolled(true)}
        onPointerMove={() => setScrolled(false)}
        // Category headers are sticky: keep scrolled-to entries (keyboard) below them, not under them.
        sx={{ flex: 1, minHeight: 0, overflowY: 'auto', overflowX: 'hidden', outline: 'none', pb: 1, scrollPaddingTop: searching ? 0 : `${HEADER_HEIGHT}px` }}
      >
        {items.map((item) =>
          item.kind === 'header' ? (
            <HeaderRow
              key={item.key}
              itemKey={item.key}
              domId={domId(item.key)}
              label={item.label}
              count={item.count}
              expanded={item.expanded}
              active={item.key === activeKey}
              listFocused={listFocused}
              color={item.color}
              recent={item.section === RECENT}
            />
          ) : (
            <EntryRow
              key={item.key}
              itemKey={item.key}
              domId={domId(item.key)}
              entry={item.entry}
              hit={item.hit}
              level={searching ? 1 : 2}
              active={item.key === activeKey}
              listFocused={listFocused}
              target={target}
              cardDisabled={dragging || scrolled}
              onAdd={add}
            />
          ),
        )}
        {searching && hits.length === 0 && (
          <Box role="none" sx={{ px: 2, py: 2.5, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 1.25, textAlign: 'center' }}>
            <SearchRounded sx={{ fontSize: 28, color: 'text.disabled' }} />
            <Typography variant="body2" sx={{ color: 'text.secondary' }}>
              No node types match “{query.trim()}”.
            </Typography>
            <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap', justifyContent: 'center' }}>
              <Button size="small" onClick={() => setQuery('')}>
                Show all node types
              </Button>
              <Button size="small" variant="outlined" onClick={() => void runCommand('file.newNodeType')}>
                New node type…
              </Button>
            </Box>
          </Box>
        )}
        {!searching && entries.length === 0 && (
          <Typography variant="body2" role="none" sx={{ px: 2, py: 2, color: 'text.secondary' }}>
            No node types in this project yet.
          </Typography>
        )}
      </Box>
      <ContextMenu
        anchor={menu?.anchor ?? null}
        entries={menu ? menuEntries(menu.name) : []}
        onClose={() => setMenu(null)}
        label={menu ? `Actions for ${menu.name}` : 'Node type actions'}
      />
    </Box>
  );
}
