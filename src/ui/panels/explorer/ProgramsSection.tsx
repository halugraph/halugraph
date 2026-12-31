/**
 * The Explorer's **Programs** (docs/spec.md §15.4): the atto files of the project as a tree, there only while the project has some. Read-only:
 * Enter or a double-click opens, the menu has Open and Copy path. Keys, folders and type-ahead as in the other two trees.
 */
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';
import { Box, ButtonBase } from '@mui/material';
import { alpha } from '@mui/material/styles';
import AccountTreeOutlined from '@mui/icons-material/AccountTreeOutlined';
import ChevronRight from '@mui/icons-material/ChevronRight';
import ContentCopyOutlined from '@mui/icons-material/ContentCopyOutlined';
import FolderOpenOutlined from '@mui/icons-material/FolderOpenOutlined';
import FolderOutlined from '@mui/icons-material/FolderOutlined';
import OpenInNewOutlined from '@mui/icons-material/OpenInNewOutlined';
import type { AttoFileInfo } from '../../../shared/atto/contract';
import { useStore } from '../../state/store';
import { notify } from '../../state/ui';
import { workbench } from '../../state/workbench';
import { copyToClipboard } from './clipboard';
import { ContextMenu, type MenuEntry } from './ContextMenu';
import { ROW_HEIGHT } from './ExplorerRow';
import { SECTION_HEADER_HEIGHT } from './ExplorerSection';
import { buildTree, flattenTree, rowId, treeNav, typeAhead, type Row } from './tree';

const TYPE_AHEAD_RESET_MS = 700;

const REFUSED: Record<NonNullable<AttoFileInfo['refused']>, string> = { large: 'too large to show', 'not-text': 'not a text file', unreadable: 'cannot be read' };

export interface ProgramsSectionProps {
  expanded: readonly string[];
  onExpandedChange(update: (prev: string[]) => string[]): void;
  collapsed: boolean;
  onCollapsedChange(collapsed: boolean): void;
}

export function ProgramsSection(props: ProgramsSectionProps) {
  const list = useStore((s) => s.atto);
  if (!list || (list.files.length === 0 && list.left === 0)) return null;
  return <Section {...props} files={list.files} left={list.left} />;
}

function Section({ files, left, expanded, onExpandedChange, collapsed, onCollapsedChange }: ProgramsSectionProps & { files: AttoFileInfo[]; left: number }) {
  const byName = useMemo(() => new Map(files.map((f) => [f.name, f])), [files]);
  const rows = useMemo(() => flattenTree(buildTree([...byName.keys()]), new Set(expanded)), [byName, expanded]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [focused, setFocused] = useState(false);
  const [menu, setMenu] = useState<{ anchor: { top: number; left: number }; row: Row } | null>(null);
  const typed = useRef({ text: '', at: 0 });
  const base = useId();
  const active = rows.findIndex((r) => r.id === activeId);
  const activeRow = rows.at(active === -1 ? rows.length : active);
  const domId = (i: number) => `${base}-row-${i}`;

  const activeDom = active === -1 ? null : domId(active);
  useEffect(() => {
    if (activeDom !== null) document.getElementById(activeDom)?.scrollIntoView({ block: 'nearest' });
  }, [activeDom]);

  const expand = (path: string) => onExpandedChange((prev) => (prev.includes(path) ? prev : [...prev, path]));
  const collapse = (path: string) => {
    onExpandedChange((prev) => prev.filter((p) => p !== path));
    if (activeRow?.path.startsWith(`${path}/`)) setActiveId(rowId('folder', path));
  };
  const open = (row: Row) => {
    if (row.kind === 'leaf') workbench.openAtto(row.path);
    else if (row.expanded) collapse(row.path);
    else expand(row.path);
  };
  const copy = async (row: Row) => {
    const text = byName.get(row.path)?.file ?? `atto/${row.path}`;
    const ok = await copyToClipboard(text);
    notify(ok ? `Copied “${text}”` : 'Could not copy to the clipboard', ok ? 'info' : 'warning');
  };

  const entries = (row: Row): MenuEntry[] => [
    { id: 'open', label: row.kind === 'leaf' ? 'Open' : row.expanded ? 'Collapse' : 'Expand', icon: <OpenInNewOutlined />, hint: 'Enter', run: () => open(row) },
    { id: 'copy', label: 'Copy path', icon: <ContentCopyOutlined />, run: () => void copy(row) },
  ];

  const rowAt = (e: { target: EventTarget }): Row | undefined => {
    const id = e.target instanceof Element ? e.target.closest('[data-row-id]')?.getAttribute('data-row-id') : null;
    return rows.find((r) => r.id === id);
  };
  const onClick = (e: MouseEvent) => {
    const row = rowAt(e);
    if (!row) return;
    setActiveId(row.id);
    if (row.kind === 'folder' && e.detail <= 1) open(row);
  };
  const onDoubleClick = (e: MouseEvent) => {
    const row = rowAt(e);
    if (row?.kind === 'leaf') open(row);
  };
  const onContextMenu = (e: MouseEvent) => {
    e.preventDefault();
    const row = rowAt(e);
    if (!row) return;
    setActiveId(row.id);
    setMenu({ anchor: { top: e.clientY, left: e.clientX }, row });
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.defaultPrevented) return;
    const plain = !e.ctrlKey && !e.metaKey && !e.altKey;
    const nav = plain ? treeNav(rows, active, e.key) : null;
    if (nav) {
      e.preventDefault();
      if (nav.active !== undefined) setActiveId(rows[nav.active].id);
      if (nav.expand) expand(nav.expand);
      if (nav.collapse) collapse(nav.collapse);
    } else if (activeRow && ((e.key === 'F10' && e.shiftKey) || e.key === 'ContextMenu')) {
      e.preventDefault();
      const r = document.getElementById(domId(active))?.getBoundingClientRect();
      setMenu({ anchor: { top: Math.round(r?.bottom ?? 0), left: Math.round((r?.left ?? 0) + 24) }, row: activeRow });
    } else if (activeRow && plain && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault();
      open(activeRow);
    } else if (plain && e.key.length === 1) {
      const t = typed.current;
      t.text = Date.now() - t.at > TYPE_AHEAD_RESET_MS ? e.key : t.text + e.key;
      t.at = Date.now();
      const i = typeAhead(rows, active, t.text);
      if (i >= 0) setActiveId(rows[i].id);
    }
  };

  return (
    <Box data-section="atto" sx={{ display: 'flex', flexDirection: 'column' }}>
      <Box
        data-section-header
        sx={(t) => ({ position: 'sticky', top: 0, zIndex: 2, display: 'flex', alignItems: 'center', height: SECTION_HEADER_HEIGHT, bgcolor: t.palette.hlg.sidebar, borderTop: `1px solid ${t.palette.hlg.border}` })}
      >
        <ButtonBase
          aria-expanded={!collapsed}
          aria-controls={`${base}-tree`}
          onClick={() => onCollapsedChange(!collapsed)}
          sx={{
            flex: 1,
            minWidth: 0,
            height: '100%',
            justifyContent: 'flex-start',
            gap: 0.25,
            pl: 0.25,
            fontSize: 11,
            fontWeight: 700,
            letterSpacing: '0.05em',
            textTransform: 'uppercase',
            color: 'text.primary',
            '&.Mui-focusVisible': { outline: (t) => `1px solid ${t.palette.primary.main}`, outlineOffset: -1 },
          }}
        >
          <ChevronRight sx={{ fontSize: 18, color: 'text.secondary', transform: collapsed ? 'none' : 'rotate(90deg)', transition: 'transform 0.1s' }} />
          Programs
          <Box component="span" sx={{ ml: 0.75, fontWeight: 500, letterSpacing: 0, color: 'text.secondary' }}>
            {files.length + left}
          </Box>
        </ButtonBase>
      </Box>
      {!collapsed && (
        <Box
          id={`${base}-tree`}
          role="tree"
          aria-label="Programs"
          tabIndex={0}
          {...(activeDom !== null ? { 'aria-activedescendant': activeDom } : {})}
          onKeyDown={onKeyDown}
          onFocus={() => {
            setFocused(true);
            if (!activeRow && rows.length) setActiveId(rows[0].id);
          }}
          onBlur={() => setFocused(false)}
          onClick={onClick}
          onDoubleClick={onDoubleClick}
          onContextMenu={onContextMenu}
          sx={{ outline: 'none', pb: 1.5 }}
        >
          {rows.map((row, i) => (
            <ProgramRow key={row.id} id={domId(i)} row={row} active={i === active} focused={focused} refused={row.kind === 'leaf' ? byName.get(row.path)?.refused : undefined} />
          ))}
          {left > 0 && (
            <Box role="none" sx={{ px: 2.5, py: 0.5, fontSize: 12, color: 'text.secondary' }}>
              {left} more {left === 1 ? 'file is' : 'files are'} not listed.
            </Box>
          )}
        </Box>
      )}
      <ContextMenu anchor={menu?.anchor ?? null} entries={menu ? entries(menu.row) : []} onClose={() => setMenu(null)} label={menu ? `Actions for ${menu.row.path}` : 'Programs actions'} />
    </Box>
  );
}

function ProgramRow({ id, row, active, focused, refused }: { id: string; row: Row; active: boolean; focused: boolean; refused?: AttoFileInfo['refused'] }) {
  const folder = row.kind === 'folder';
  const FolderIcon = row.expanded ? FolderOpenOutlined : FolderOutlined;
  const why = refused && REFUSED[refused];
  return (
    <Box
      id={id}
      role="treeitem"
      aria-level={row.depth + 1}
      aria-selected={active}
      {...(folder ? { 'aria-expanded': row.expanded } : {})}
      aria-label={[row.name, ...(folder ? [`folder, ${row.leafCount} program${row.leafCount === 1 ? '' : 's'}`] : []), ...(why ? [why] : [])].join(', ')}
      data-row-id={row.id}
      data-path={row.path}
      title={folder ? undefined : why ? `${row.path}: ${why}` : row.path}
      sx={(t) => {
        const dark = t.palette.mode === 'dark';
        return {
          display: 'flex',
          alignItems: 'center',
          gap: 0.5,
          height: ROW_HEIGHT,
          pl: `${6 + row.depth * 12}px`,
          pr: 1,
          fontSize: 13,
          cursor: 'pointer',
          userSelect: 'none',
          whiteSpace: 'nowrap',
          outlineOffset: -1,
          outline: active && focused ? `1px solid ${t.palette.primary.main}` : 'none',
          bgcolor: active ? (focused ? alpha(t.palette.primary.main, dark ? 0.32 : 0.16) : alpha(t.palette.text.primary, dark ? 0.1 : 0.07)) : 'transparent',
          '&:hover': active ? {} : { bgcolor: t.palette.hlg.hover },
        };
      }}
    >
      <Box sx={{ width: 16, height: 16, flexShrink: 0, color: 'text.secondary' }}>{folder && <ChevronRight aria-hidden sx={{ fontSize: 16, transform: row.expanded ? 'rotate(90deg)' : 'none', transition: 'transform 0.1s' }} />}</Box>
      {folder ? (
        <FolderIcon aria-hidden sx={{ fontSize: 16, flexShrink: 0, color: (t) => (t.palette.mode === 'dark' ? '#c5a15a' : '#b0852f') }} />
      ) : (
        <AccountTreeOutlined aria-hidden sx={{ fontSize: 16, flexShrink: 0, color: why ? 'text.disabled' : 'primary.main' }} />
      )}
      <Box component="span" sx={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', color: why ? 'text.secondary' : 'text.primary' }}>
        {row.name}
      </Box>
      <Box sx={{ flex: 1 }} />
      {(folder || why) && (
        <Box component="span" sx={{ fontSize: 11, color: 'text.secondary', flexShrink: 0 }}>
          {why ?? row.leafCount}
        </Box>
      )}
    </Box>
  );
}
