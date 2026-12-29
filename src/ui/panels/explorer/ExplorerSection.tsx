/**
 * One collapsible Explorer section ("Graphs" or "Node types"): a header with actions and a
 * keyboard-navigable tree (WAI-ARIA tree with aria-activedescendant) built from slash names.
 *
 * Mouse: click selects (folders toggle), double-click opens, right-click → context menu, drag a row
 * onto a folder (or the empty area = root) to move it. Keys: arrows / Home / End / PageUp / PageDown,
 * Right/Left expand/collapse, Enter/Space open, F2 rename, Delete delete, Shift+F10 / ContextMenu
 * menu, letters jump (type-ahead). Events are delegated to the tree container.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState, type DragEvent, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { Box, Button, ButtonBase, IconButton, Tooltip, Typography } from '@mui/material';
import { alpha } from '@mui/material/styles';
import { useShallow } from 'zustand/react/shallow';
import AddToQueueOutlined from '@mui/icons-material/AddToQueueOutlined';
import ChevronRight from '@mui/icons-material/ChevronRight';
import ContentCopyOutlined from '@mui/icons-material/ContentCopyOutlined';
import CreateNewFolderOutlined from '@mui/icons-material/CreateNewFolderOutlined';
import DashboardCustomizeOutlined from '@mui/icons-material/DashboardCustomizeOutlined';
import DeleteOutlineOutlined from '@mui/icons-material/DeleteOutlineOutlined';
import DriveFileRenameOutlineOutlined from '@mui/icons-material/DriveFileRenameOutlineOutlined';
import FileCopyOutlined from '@mui/icons-material/FileCopyOutlined';
import FolderOutlined from '@mui/icons-material/FolderOutlined';
import HubOutlined from '@mui/icons-material/HubOutlined';
import ManageSearchOutlined from '@mui/icons-material/ManageSearchOutlined';
import NoteAddOutlined from '@mui/icons-material/NoteAddOutlined';
import OpenInNewOutlined from '@mui/icons-material/OpenInNewOutlined';
import AddCircleOutlineOutlined from '@mui/icons-material/AddCircleOutlineOutlined';
import StarRounded from '@mui/icons-material/StarRounded';
import UnfoldLessOutlined from '@mui/icons-material/UnfoldLessOutlined';
import UnfoldMoreOutlined from '@mui/icons-material/UnfoldMoreOutlined';
import WebOutlined from '@mui/icons-material/WebOutlined';
import { isMap } from '../../../shared/maps';
import { lastSegment } from '../../../shared/names';
import { OUTPUT_TYPE, type Diagnostic } from '../../../shared/types';
import { IS_MAC } from '../../commands/registry';
import { NodeTypeIcon } from '../../components/NodeTypeIcon';
import { onUiEvent } from '../../state/events';
import { useStore } from '../../state/store';
import { notify } from '../../state/ui';
import { workbench } from '../../state/workbench';
import { addNodeToGraph, targetGraph } from '../library/addNode';
import { explorerMime, GRAPH_MIME, NODE_TYPE_MIME } from '../../state/dnd';
import {
  ENTITY_WHAT,
  applyRenames,
  createEntity,
  deleteWithConfirm,
  duplicateEntity,
  entityNames,
  lockedReason,
  openEntity,
  renameEntity,
  setMainGraph,
  usagesOfGraph,
  usagesOfType,
  type EntityKind,
  type Usage,
} from './actions';
import { copyToClipboard } from './clipboard';
import { ContextMenu, type MenuEntry } from './ContextMenu';
import { ExplorerRow, ROW_HEIGHT } from './ExplorerRow';
import { InlineNameInput } from './InlineNameInput';
import {
  ancestorsOf,
  buildTree,
  checkName,
  flattenTree,
  joinPath,
  normalizeNameInput,
  planFolderRename,
  planMove,
  rowId,
  treeNav,
  typeAhead,
  uniqueChildName,
  type Row,
} from './tree';

/** dataTransfer types (spec §7.5) — defined once in state/dnd.ts; re-exported for existing importers. */
export { explorerMime, GRAPH_MIME } from '../../state/dnd';

export const SECTION_TITLES: Record<EntityKind, string> = { graph: 'Graphs', node: 'Node types' };
/** Height of the sticky section header (the Explorer pads its scrolling by it, so rows scrolled to stay below it). */
export const SECTION_HEADER_HEIGHT = 26;

export type CreateVariant = 'graph' | 'app' | 'node' | 'folder';

type Edit = { mode: 'create'; variant: CreateVariant; folder: string } | { mode: 'rename'; rowId: string };

type MenuState = { anchor: { top: number; left: number }; row: Row | null } | null;
type UsagesState = { anchor: { top: number; left: number }; name: string; usages: Usage[] } | null;

const TYPE_AHEAD_RESET_MS = 700;
const AUTO_EXPAND_MS = 650;

export interface ExplorerSectionProps {
  kind: EntityKind;
  expanded: readonly string[];
  onExpandedChange(update: (prev: string[]) => string[]): void;
  collapsed: boolean;
  onCollapsedChange(collapsed: boolean): void;
}

function safeDomId(base: string, id: string): string {
  return `${base}-${id.replace(/[^A-Za-z0-9_-]/g, (c) => `_${(c.codePointAt(0) ?? 0).toString(16)}_`)}`;
}

function rowFromEvent(e: { target: EventTarget }, byId: Map<string, Row>): Row | undefined {
  const el = e.target instanceof Element ? e.target.closest('[data-row-id]') : null;
  const id = el?.getAttribute('data-row-id');
  return id ? byId.get(id) : undefined;
}

function problemKey(kind: EntityKind, d: Diagnostic): string | undefined {
  return kind === 'graph' ? d.graph : d.nodeType;
}

/** Row ids (leaf + all ancestor folders) of the given names. */
function withAncestors(names: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const n of names) {
    out.add(rowId('leaf', n));
    for (const a of ancestorsOf(n)) out.add(rowId('folder', a));
  }
  return out;
}

const VARIANT_LABEL: Record<CreateVariant, string> = {
  graph: 'New graph name',
  app: 'New app graph name',
  node: 'New node type name',
  folder: 'New folder name',
};

function HeaderAction({ title, label, onClick, children }: { title: string; label?: string; onClick(): void; children: ReactNode }) {
  return (
    <Tooltip title={title}>
      <IconButton
        aria-label={label ?? title}
        onClick={(e) => {
          e.stopPropagation();
          onClick();
        }}
        sx={{ p: 0.375, color: 'text.secondary', '&:hover': { color: 'text.primary' }, '& svg': { fontSize: 16 } }}
      >
        {children}
      </IconButton>
    </Tooltip>
  );
}

export function ExplorerSection({ kind, expanded, onExpandedChange, collapsed, onCollapsedChange }: ExplorerSectionProps) {
  const what = ENTITY_WHAT[kind];
  const title = SECTION_TITLES[kind];
  const names = useStore(useShallow((s) => entityNames(s, kind)));
  const dirtyNames = useStore(useShallow((s) => Object.values(kind === 'graph' ? s.graphs : s.nodeTypes).filter((d) => d.dirty).map((d) => d.name)));
  const conflictNames = useStore(useShallow((s) => Object.values(kind === 'graph' ? s.graphs : s.nodeTypes).filter((d) => d.conflict).map((d) => d.name)));
  const main = useStore((s) => (kind === 'graph' ? (s.hlg?.main ?? null) : null));
  const appNames = useStore(
    useShallow((s) => (kind === 'graph' ? Object.values(s.graphs).filter((g) => g.doc.nodes.some((n) => n.type === OUTPUT_TYPE)).map((g) => g.name) : [])),
  );
  const mapNames = useStore(useShallow((s) => (kind === 'graph' ? Object.values(s.graphs).filter((g) => isMap(g.doc)).map((g) => g.name) : [])));
  const appSet = useMemo(() => new Set(appNames), [appNames]);
  const nodeTypes = useStore((s) => (kind === 'node' ? s.nodeTypes : null));
  const activeGraph = useStore((s) => (kind === 'graph' ? s.activeGraph : null));
  const validation = useStore((s) => s.validation);
  const serverDiagnostics = useStore((s) => s.server?.diagnostics);

  const expandedSet = useMemo(() => new Set(expanded), [expanded]);
  const tree = useMemo(() => buildTree(names), [names]);
  const rows = useMemo(() => flattenTree(tree, expandedSet), [tree, expandedSet]);
  const rowsById = useMemo(() => new Map(rows.map((r) => [r.id, r])), [rows]);
  const dirtyIds = useMemo(() => withAncestors(dirtyNames), [dirtyNames]);
  const conflictIds = useMemo(() => withAncestors(conflictNames), [conflictNames]);
  const problems = useMemo(() => {
    const m = new Map<string, { errors: number; warnings: number }>();
    const seen = new Set<string>();
    for (const d of [...validation, ...(serverDiagnostics ?? [])]) {
      if (seen.has(d.id)) continue;
      seen.add(d.id);
      const key = problemKey(kind, d);
      if (!key || (d.severity !== 'error' && d.severity !== 'warning')) continue;
      for (const id of withAncestors([key])) {
        const c = m.get(id) ?? { errors: 0, warnings: 0 };
        if (d.severity === 'error') c.errors++;
        else c.warnings++;
        m.set(id, c);
      }
    }
    return m;
  }, [validation, serverDiagnostics, kind]);

  const [activeId, setActiveId] = useState<string | null>(null);
  const [edit, setEdit] = useState<Edit | null>(null);
  const [menu, setMenu] = useState<MenuState>(null);
  const [usagesMenu, setUsagesMenu] = useState<UsagesState>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [focused, setFocused] = useState(false);
  const treeRef = useRef<HTMLDivElement>(null);
  const typeAheadRef = useRef({ text: '', at: 0 });
  const autoExpandRef = useRef<{ path: string; timer: ReturnType<typeof setTimeout> } | null>(null);
  const prevRowsRef = useRef<{ ids: Set<string>; index: number }>({ ids: new Set(), index: -1 });
  const baseId = useId();
  const treeId = `${baseId}-tree`;
  const domId = useCallback((id: string) => safeDomId(baseId, id), [baseId]);

  const activeIndex = activeId ? rows.findIndex((r) => r.id === activeId) : -1;
  const activeRow = activeIndex >= 0 ? rows[activeIndex] : undefined;

  // ---- expansion ---------------------------------------------------------------------------
  const expandPaths = useCallback(
    (paths: string[]) => {
      const wanted = paths.filter((p) => p !== '');
      if (!wanted.length) return;
      onExpandedChange((prev) => (wanted.every((p) => prev.includes(p)) ? prev : [...new Set([...prev, ...wanted])]));
    },
    [onExpandedChange],
  );
  const collapsePath = (path: string) => {
    onExpandedChange((prev) => prev.filter((p) => p !== path));
    if (activeRow && activeRow.path.startsWith(`${path}/`)) setActiveId(rowId('folder', path));
  };
  const toggleRow = (row: Row) => (row.expanded ? collapsePath(row.path) : expandPaths([row.path]));
  const collapseAll = () => {
    onExpandedChange(() => []);
    if (activeRow && activeRow.depth > 0) {
      const top = activeRow.path.split('/')[0];
      setActiveId(rowId('folder', top));
    }
  };
  const expandAll = () => {
    const all = new Set<string>();
    for (const n of names) for (const a of ancestorsOf(n)) all.add(a);
    onExpandedChange(() => [...all]);
  };
  /** A folder was renamed / moved: its (and its subfolders') expansion moves along; its new parents open. */
  const migrateExpanded = (from: string, to: string) =>
    onExpandedChange((prev) => [
      ...new Set([...prev.map((p) => (p === from || p.startsWith(`${from}/`) ? to + p.slice(from.length) : p)), ...ancestorsOf(to)]),
    ]);

  // ---- follow the active graph editor / renames ------------------------------------------
  useEffect(() => {
    if (!activeGraph) return;
    expandPaths(ancestorsOf(activeGraph));
    setActiveId(rowId('leaf', activeGraph));
  }, [activeGraph, expandPaths]);

  useEffect(
    () =>
      onUiEvent('docRenamed', ({ kind: k, from, to }) => {
        if (k !== kind) return;
        setActiveId((cur) => (cur === rowId('leaf', from) ? rowId('leaf', to) : cur));
      }),
    [kind],
  );

  // A row being renamed vanished (renamed / deleted elsewhere, folder collapsed): drop the edit.
  useEffect(() => {
    if (edit?.mode === 'rename' && !rowsById.has(edit.rowId)) setEdit(null);
  }, [edit, rowsById]);

  // The active row vanished (deleted / moved elsewhere): keep the cursor at the same position.
  useEffect(() => {
    const prev = prevRowsRef.current;
    if (activeId && activeIndex === -1 && prev.ids.has(activeId) && rows.length) {
      setActiveId(rows[Math.min(Math.max(prev.index, 0), rows.length - 1)].id);
    }
    prevRowsRef.current = { ids: new Set(rows.map((r) => r.id)), index: activeIndex };
  }, [rows, activeId, activeIndex]);

  // Scroll to the active row when it changes or appears (e.g. once its folders opened) — not whenever
  // other rows come and go, which would yank the list away from where the user scrolled.
  const activeShown = activeIndex >= 0;
  useEffect(() => {
    if (activeId && activeShown) document.getElementById(domId(activeId))?.scrollIntoView({ block: 'nearest' });
  }, [activeId, activeShown, domId]);

  useEffect(
    () => () => {
      if (autoExpandRef.current) clearTimeout(autoExpandRef.current.timer);
    },
    [],
  );

  const focusTree = () => treeRef.current?.focus();

  // ---- actions -----------------------------------------------------------------------------
  const folderFor = (row: Row | null | undefined) => (row ? (row.kind === 'folder' ? row.path : row.parentPath) : '');

  const startCreate = (variant: CreateVariant, folder: string) => {
    if (collapsed) onCollapsedChange(false);
    expandPaths([...ancestorsOf(folder), folder]);
    setEdit({ mode: 'create', variant, folder });
  };

  const locked = (row: Row) => (row.kind === 'leaf' ? lockedReason(kind, row.path) : null);
  const refuseIfLocked = (row: Row) => {
    const reason = locked(row);
    if (reason) notify(reason, 'info');
    return reason !== null;
  };

  const startRename = (row: Row) => {
    if (!refuseIfLocked(row)) setEdit({ mode: 'rename', rowId: row.id });
  };

  const remove = (row: Row) => {
    if (!refuseIfLocked(row)) void deleteWithConfirm(kind, { kind: row.kind, path: row.path });
  };

  const open = (row: Row) => {
    if (row.kind === 'folder') toggleRow(row);
    else openEntity(kind, row.path);
  };

  const copyName = async (text: string) => {
    const ok = await copyToClipboard(text);
    notify(ok ? `Copied “${text}”` : 'Could not copy to the clipboard', ok ? 'info' : 'warning');
  };

  const duplicate = (row: Row) => {
    const copy = duplicateEntity(kind, row.path);
    if (copy) setActiveId(rowId('leaf', copy));
  };

  const showUsages = (row: Row, anchor: { top: number; left: number }) => {
    const graphs = useStore.getState().graphs;
    const usages = kind === 'node' ? usagesOfType(graphs, row.path) : usagesOfGraph(graphs, row.path);
    if (usages.length === 0) {
      notify(kind === 'node' ? `No graph uses “${row.path}” yet.` : `No graph uses “${row.path}” as a subgraph.`, 'info');
      return;
    }
    setUsagesMenu({ anchor, name: row.path, usages });
  };

  const moveInto = (source: { kind: 'folder' | 'leaf'; path: string }, targetFolder: string) => {
    const reason = source.kind === 'leaf' ? lockedReason(kind, source.path) : null;
    if (reason) {
      notify(reason, 'info');
      return;
    }
    const plan = planMove(names, source, targetFolder, what);
    if ('error' in plan) {
      notify(plan.error, 'warning', { title: 'Can’t move' });
      return;
    }
    if (plan.pairs.length === 0) return;
    const err = applyRenames(kind, plan.pairs);
    if (err) notify(err, 'error');
    const moved = joinPath(targetFolder, lastSegment(source.path));
    expandPaths([...ancestorsOf(moved)]);
    if (source.kind === 'folder') migrateExpanded(source.path, moved);
    setActiveId(rowId(source.kind, moved));
  };

  // ---- inline editing ------------------------------------------------------------------------
  // Format problems are reported for what the user typed (so a suggested fix is relative to the
  // folder), collisions for the full name.
  const createValidate = (e: Extract<Edit, { mode: 'create' }>) => (text: string) => {
    const rel = normalizeNameInput(text);
    const format = checkName(rel, [], e.variant === 'folder' ? 'folder' : what);
    if (format || e.variant === 'folder') return format;
    return checkName(joinPath(e.folder, rel), names, what);
  };

  const commitCreate = (e: Extract<Edit, { mode: 'create' }>, text: string) => {
    setEdit(null);
    const rel = normalizeNameInput(text);
    const name = e.variant === 'folder' ? uniqueChildName(joinPath(e.folder, rel), 'untitled', names) : joinPath(e.folder, rel);
    const err = createEntity(kind, name, e.variant === 'app' ? 'app' : 'empty');
    if (err) {
      notify(err, 'error', { title: `Could not create the ${what}` });
      return;
    }
    expandPaths(ancestorsOf(name));
    setActiveId(rowId('leaf', name));
  };

  const renameValidate = (row: Row) => (text: string) => {
    const rel = normalizeNameInput(text);
    const format = checkName(rel, [], row.kind === 'folder' ? 'folder' : what);
    if (format) return format;
    const to = joinPath(row.parentPath, rel);
    if (row.kind === 'leaf') return checkName(to, names, what, { ignore: [row.path] });
    const plan = planFolderRename(names, row.path, to, what);
    return 'error' in plan ? plan.error : null;
  };

  const commitRename = (row: Row, text: string) => {
    setEdit(null);
    const to = joinPath(row.parentPath, normalizeNameInput(text));
    if (to === row.path) return;
    if (row.kind === 'leaf') {
      const err = renameEntity(kind, row.path, to);
      if (err) {
        notify(err, 'error', { title: 'Could not rename' });
        return;
      }
      expandPaths(ancestorsOf(to));
      setActiveId(rowId('leaf', to));
      return;
    }
    const plan = planFolderRename(names, row.path, to, what);
    if ('error' in plan) {
      notify(plan.error, 'error', { title: 'Could not rename' });
      return;
    }
    const err = applyRenames(kind, plan.pairs);
    if (err) notify(err, 'error', { title: 'Could not rename' });
    migrateExpanded(row.path, to);
    setActiveId(rowId('folder', to));
  };

  const endEdit = (how: 'key' | 'blur') => {
    setEdit(null);
    if (how === 'key') focusTree();
  };

  // ---- menus -----------------------------------------------------------------------------------
  const menuEntries = (row: Row | null, anchor: { top: number; left: number }): MenuEntry[] => {
    const folder = folderFor(row);
    const createEntries = (here: boolean): MenuEntry[] => {
      const suffix = here ? ' here…' : '…';
      return kind === 'graph'
        ? [
            { id: 'new-graph', label: `New graph${suffix}`, icon: <NoteAddOutlined />, run: () => startCreate('graph', folder) },
            { id: 'new-app', label: `New app graph${suffix}`, icon: <AddToQueueOutlined />, run: () => startCreate('app', folder) },
            { id: 'new-folder', label: `New folder${suffix}`, icon: <CreateNewFolderOutlined />, run: () => startCreate('folder', folder) },
          ]
        : [
            { id: 'new-node', label: `New node type${suffix}`, icon: <DashboardCustomizeOutlined />, run: () => startCreate('node', folder) },
            { id: 'new-folder', label: `New folder${suffix}`, icon: <CreateNewFolderOutlined />, run: () => startCreate('folder', folder) },
          ];
    };
    if (!row) {
      return [
        ...createEntries(false),
        { id: 'collapse-all', label: 'Collapse all folders', icon: <UnfoldLessOutlined />, dividerBefore: true, run: collapseAll },
        { id: 'expand-all', label: 'Expand all folders', icon: <UnfoldMoreOutlined />, run: expandAll },
      ];
    }
    const del = IS_MAC ? '⌘⌫' : 'Del';
    if (row.kind === 'folder') {
      const [first, ...rest] = createEntries(true);
      return [
        first,
        ...rest,
        { id: 'rename', label: 'Rename folder…', icon: <DriveFileRenameOutlineOutlined />, hint: 'F2', dividerBefore: true, run: () => startRename(row) },
        { id: 'delete', label: 'Delete folder…', icon: <DeleteOutlineOutlined />, hint: del, run: () => remove(row) },
        {
          id: 'toggle',
          label: row.expanded ? 'Collapse' : 'Expand',
          icon: row.expanded ? <UnfoldLessOutlined /> : <UnfoldMoreOutlined />,
          dividerBefore: true,
          run: () => toggleRow(row),
        },
        { id: 'copy', label: 'Copy path', icon: <ContentCopyOutlined />, run: () => void copyName(row.path) },
      ];
    }
    const graphForAdd = kind === 'node' ? targetGraph(useStore.getState()) : null;
    const builtin = locked(row) !== null;
    const [firstCreate, ...otherCreate] = createEntries(true);
    return [
      { id: 'open', label: kind === 'graph' ? 'Open' : 'Open definition', icon: <OpenInNewOutlined />, hint: 'Enter', run: () => openEntity(kind, row.path) },
      ...(kind === 'node'
        ? [
            {
              id: 'add',
              label: graphForAdd ? `Add to “${graphForAdd}”` : 'Add to graph',
              icon: <AddCircleOutlineOutlined />,
              disabled: !graphForAdd,
              run: () => void addNodeToGraph(row.path),
            },
          ]
        : []),
      { ...firstCreate, dividerBefore: true },
      ...otherCreate,
      {
        id: 'rename',
        label: 'Rename…',
        icon: <DriveFileRenameOutlineOutlined />,
        hint: 'F2',
        dividerBefore: true,
        disabled: builtin,
        ...(builtin ? { detail: '(built-in)' } : {}),
        run: () => startRename(row),
      },
      { id: 'duplicate', label: 'Duplicate', icon: <FileCopyOutlined />, run: () => duplicate(row) },
      { id: 'delete', label: 'Delete…', icon: <DeleteOutlineOutlined />, hint: del, disabled: builtin, ...(builtin ? { detail: '(built-in)' } : {}), run: () => remove(row) },
      ...(kind === 'graph'
        ? [
            {
              id: 'main',
              label: main === row.path ? 'Main graph' : 'Set as main graph',
              icon: <StarRounded />,
              // (a map is never compiled)
              disabled: main === row.path || mapNames.includes(row.path),
              dividerBefore: true,
              run: () => setMainGraph(row.path),
            },
          ]
        : []),
      {
        id: 'usages',
        label: kind === 'node' ? 'Reveal usages' : 'Reveal subgraph usages',
        icon: <ManageSearchOutlined />,
        dividerBefore: kind === 'node',
        run: () => showUsages(row, anchor),
      },
      { id: 'copy', label: 'Copy name', icon: <ContentCopyOutlined />, run: () => void copyName(row.path) },
    ];
  };

  const openMenuAtRow = (row: Row | undefined) => {
    const el = row ? document.getElementById(domId(row.id)) : treeRef.current;
    const r = el?.getBoundingClientRect();
    const anchor = r ? { top: Math.round(row ? r.bottom : r.top + 8), left: Math.round(r.left + 24) } : { top: 0, left: 0 };
    setMenu({ anchor, row: row ?? null });
  };

  // ---- keyboard --------------------------------------------------------------------------------
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    // Keys of the inline editor stay there; global shortcuts (Ctrl+Enter = compile …) were handled already.
    if (e.target !== e.currentTarget || e.defaultPrevented) return;
    const plain = !e.ctrlKey && !e.metaKey && !e.altKey;
    const nav = plain ? treeNav(rows, activeIndex, e.key) : null;
    if (nav) {
      e.preventDefault();
      if (nav.active !== undefined) setActiveId(rows[nav.active].id);
      if (nav.expand) expandPaths([nav.expand]);
      if (nav.collapse) collapsePath(nav.collapse);
      return;
    }
    if ((e.key === 'F10' && e.shiftKey) || e.key === 'ContextMenu') {
      e.preventDefault();
      openMenuAtRow(activeRow);
      return;
    }
    if (!activeRow) return;
    if ((e.key === 'Enter' || e.key === ' ') && plain) {
      e.preventDefault();
      open(activeRow);
    } else if (e.key === 'F2' && plain) {
      e.preventDefault();
      startRename(activeRow);
    } else if ((e.key === 'Delete' && plain) || (e.key === 'Backspace' && e.metaKey && IS_MAC)) {
      e.preventDefault();
      remove(activeRow);
    } else if (plain && e.key.length === 1 && e.key !== ' ') {
      const now = Date.now();
      const ta = typeAheadRef.current;
      ta.text = now - ta.at > TYPE_AHEAD_RESET_MS ? e.key : ta.text + e.key;
      ta.at = now;
      const i = typeAhead(rows, activeIndex, ta.text);
      if (i >= 0) setActiveId(rows[i].id);
    }
  };

  // ---- mouse -------------------------------------------------------------------------------------
  const onClick = (e: MouseEvent) => {
    const row = rowFromEvent(e, rowsById);
    if (!row) return;
    setActiveId(row.id);
    if (row.kind === 'folder' && e.detail <= 1) toggleRow(row);
  };
  const onDoubleClick = (e: MouseEvent) => {
    const row = rowFromEvent(e, rowsById);
    if (row?.kind === 'leaf') openEntity(kind, row.path);
  };
  const onContextMenu = (e: MouseEvent) => {
    e.preventDefault();
    const row = rowFromEvent(e, rowsById);
    if (row) setActiveId(row.id);
    setMenu({ anchor: { top: e.clientY, left: e.clientX }, row: row ?? null });
  };

  // ---- drag & drop ---------------------------------------------------------------------------------
  const mime = explorerMime(kind);
  const onDragStart = (e: DragEvent) => {
    const row = rowFromEvent(e, rowsById);
    if (!row || edit) {
      e.preventDefault();
      return;
    }
    setActiveId(row.id);
    const dt = e.dataTransfer;
    dt.effectAllowed = 'copyMove';
    dt.setData(mime, JSON.stringify({ kind: row.kind, path: row.path }));
    if (row.kind === 'leaf') {
      if (kind === 'node') dt.setData(NODE_TYPE_MIME, row.path);
      else dt.setData(GRAPH_MIME, row.path);
    }
    dt.setData('text/plain', row.path);
  };
  const dropFolderFor = (e: DragEvent): string | null => {
    if (!Array.from(e.dataTransfer.types).includes(mime)) return null;
    return folderFor(rowFromEvent(e, rowsById));
  };
  const scheduleAutoExpand = (row: Row | undefined) => {
    const path = row && row.kind === 'folder' && !row.expanded ? row.path : null;
    if (autoExpandRef.current?.path === path) return;
    if (autoExpandRef.current) clearTimeout(autoExpandRef.current.timer);
    autoExpandRef.current = path ? { path, timer: setTimeout(() => expandPaths([path]), AUTO_EXPAND_MS) } : null;
  };
  const onDragOver = (e: DragEvent) => {
    const target = dropFolderFor(e);
    if (target === null) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    if (dropTarget !== target) setDropTarget(target);
    scheduleAutoExpand(rowFromEvent(e, rowsById));
  };
  const endDrag = () => {
    setDropTarget(null);
    scheduleAutoExpand(undefined);
  };
  const onDragLeave = (e: DragEvent) => {
    const next = e.relatedTarget;
    if (!(next instanceof Node) || !e.currentTarget.contains(next)) endDrag();
  };
  const onDrop = (e: DragEvent) => {
    const target = dropFolderFor(e);
    endDrag();
    if (target === null) return;
    e.preventDefault();
    let source: unknown;
    try {
      source = JSON.parse(e.dataTransfer.getData(mime));
    } catch {
      return;
    }
    if (typeof source !== 'object' || source === null) return;
    const { kind: k, path } = source as { kind?: unknown; path?: unknown }; // shape checked right below
    if ((k !== 'leaf' && k !== 'folder') || typeof path !== 'string') return;
    moveInto({ kind: k, path }, target);
  };
  const onHeaderDragOver = (e: DragEvent) => {
    if (!Array.from(e.dataTransfer.types).includes(mime)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    if (dropTarget !== '') setDropTarget('');
  };

  // ---- render --------------------------------------------------------------------------------------
  const renderCreateRow = (e: Extract<Edit, { mode: 'create' }>, depth: number) => {
    const icon =
      e.variant === 'folder' ? (
        <FolderOutlined sx={{ fontSize: 16, color: (t) => (t.palette.mode === 'dark' ? '#c5a15a' : '#b0852f') }} />
      ) : e.variant === 'app' ? (
        <WebOutlined data-testid="app-graph-icon" sx={{ fontSize: 16, color: 'primary.main' }} />
      ) : kind === 'graph' ? (
        <HubOutlined sx={{ fontSize: 16, color: 'primary.main' }} />
      ) : (
        <NodeTypeIcon type={joinPath(e.folder, 'x')} size={16} />
      );
    const suggestion =
      e.variant === 'folder'
        ? lastSegment(uniqueChildName(e.folder, 'new-folder', names.flatMap((n) => ancestorsOf(n))))
        : lastSegment(uniqueChildName(e.folder, 'untitled', names));
    return (
      <Box
        key="__create"
        role="none"
        data-create={e.variant}
        sx={{ display: 'flex', alignItems: 'center', gap: 0.5, minHeight: ROW_HEIGHT, pl: `${6 + depth * 12 + 16 + 4}px`, pr: 1 }}
      >
        {icon}
        <InlineNameInput
          initial={suggestion}
          label={VARIANT_LABEL[e.variant]}
          validate={createValidate(e)}
          onCommit={(text) => commitCreate(e, text)}
          onCancel={(how) => endEdit(how)}
        />
      </Box>
    );
  };

  const renderRows = () => {
    const out: ReactNode[] = [];
    const create = edit?.mode === 'create' ? edit : null;
    const createFolderIndex = create && create.folder ? rows.findIndex((r) => r.kind === 'folder' && r.path === create.folder) : -1;
    if (create && createFolderIndex === -1) out.push(renderCreateRow(create, create.folder ? create.folder.split('/').length : 0));
    rows.forEach((row, i) => {
      const renaming = edit?.mode === 'rename' && edit.rowId === row.id;
      const counts = problems.get(row.id);
      out.push(
        <ExplorerRow
          key={row.id}
          kind={kind}
          row={row}
          domId={domId(row.id)}
          active={row.id === activeId}
          treeFocused={focused}
          dirty={dirtyIds.has(row.id)}
          conflict={conflictIds.has(row.id)}
          isMain={row.kind === 'leaf' && row.path === main}
          errors={counts?.errors ?? 0}
          warnings={counts?.warnings ?? 0}
          def={row.kind === 'leaf' ? nodeTypes?.[row.path]?.doc : undefined}
          isApp={row.kind === 'leaf' && appSet.has(row.path)}
          isMap={row.kind === 'leaf' && mapNames.includes(row.path)}
          dropTarget={dropTarget !== null && dropTarget !== '' && row.kind === 'folder' && row.path === dropTarget}
          editor={
            renaming ? (
              <InlineNameInput
                initial={row.name}
                label={`Rename ${row.kind === 'folder' ? 'folder' : what} ${row.path}`}
                validate={renameValidate(row)}
                onCommit={(text, how) => {
                  commitRename(row, text);
                  if (how === 'key') focusTree();
                }}
                onCancel={(how) => endEdit(how)}
              />
            ) : undefined
          }
        />,
      );
      if (create && i === createFolderIndex) out.push(renderCreateRow(create, row.depth + 1));
    });
    return out;
  };

  const headerActions =
    kind === 'graph' ? (
      <>
        <HeaderAction title="New graph" onClick={() => startCreate('graph', folderFor(activeRow))}>
          <NoteAddOutlined />
        </HeaderAction>
        <HeaderAction title="New app graph — starts with an App output node" label="New app graph" onClick={() => startCreate('app', folderFor(activeRow))}>
          <AddToQueueOutlined />
        </HeaderAction>
        <HeaderAction title="New folder" onClick={() => startCreate('folder', folderFor(activeRow))}>
          <CreateNewFolderOutlined />
        </HeaderAction>
        <HeaderAction title="Collapse all folders" onClick={collapseAll}>
          <UnfoldLessOutlined />
        </HeaderAction>
      </>
    ) : (
      <>
        <HeaderAction title="New node type" onClick={() => startCreate('node', folderFor(activeRow))}>
          <DashboardCustomizeOutlined />
        </HeaderAction>
        <HeaderAction title="New folder" onClick={() => startCreate('folder', folderFor(activeRow))}>
          <CreateNewFolderOutlined />
        </HeaderAction>
        <HeaderAction title="Collapse all folders" onClick={collapseAll}>
          <UnfoldLessOutlined />
        </HeaderAction>
      </>
    );

  const empty = names.length === 0 && !edit;
  const rootDrop = dropTarget === '';

  return (
    <Box data-section={kind} sx={{ display: 'flex', flexDirection: 'column' }}>
      <Box
        data-section-header
        onDragOver={onHeaderDragOver}
        onDragLeave={(e) => {
          const next = e.relatedTarget;
          if (!(next instanceof Node) || !e.currentTarget.contains(next)) endDrag();
        }}
        onDrop={onDrop}
        sx={(t) => ({
          position: 'sticky',
          top: 0,
          zIndex: 2,
          display: 'flex',
          alignItems: 'center',
          height: SECTION_HEADER_HEIGHT,
          pr: 0.5,
          bgcolor: t.palette.hlg.sidebar,
          borderTop: kind === 'node' ? `1px solid ${t.palette.hlg.border}` : 'none',
          '& .hlg-section-actions': { opacity: 0.85, transition: 'opacity 0.1s' },
          '&:hover .hlg-section-actions, &:focus-within .hlg-section-actions': { opacity: 1 },
        })}
      >
        <ButtonBase
          aria-expanded={!collapsed}
          aria-controls={treeId}
          onClick={() => {
            if (!collapsed) setEdit(null);
            onCollapsedChange(!collapsed);
          }}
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
          {title}
          <Box component="span" sx={{ ml: 0.75, fontWeight: 500, letterSpacing: 0, color: 'text.secondary' }}>
            {names.length}
          </Box>
        </ButtonBase>
        <Box className="hlg-section-actions" sx={{ display: 'flex', alignItems: 'center' }}>
          {headerActions}
        </Box>
      </Box>
      {!collapsed && (
        <Box
          ref={treeRef}
          id={treeId}
          role="tree"
          aria-label={title}
          tabIndex={0}
          {...(activeRow ? { 'aria-activedescendant': domId(activeRow.id) } : {})}
          onKeyDown={onKeyDown}
          onFocus={(e) => {
            if (e.target !== e.currentTarget) return;
            setFocused(true);
            if (!activeRow && rows.length) setActiveId(rows[0].id);
          }}
          onBlur={(e) => {
            if (e.target === e.currentTarget) setFocused(false);
          }}
          onClick={onClick}
          onDoubleClick={onDoubleClick}
          onContextMenu={onContextMenu}
          onDragStart={onDragStart}
          onDragOver={onDragOver}
          onDragLeave={onDragLeave}
          onDrop={onDrop}
          onDragEnd={endDrag}
          sx={(t) => ({
            outline: 'none',
            pb: 1.5,
            minHeight: 36,
            bgcolor: rootDrop ? alpha(t.palette.primary.main, t.palette.mode === 'dark' ? 0.12 : 0.07) : 'transparent',
            boxShadow: rootDrop ? `inset 0 0 0 1px ${t.palette.primary.main}` : 'none',
          })}
        >
          {empty ? (
            <Box role="none" sx={{ px: 2.5, py: 1.25, display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 1 }}>
              <Typography variant="body2" sx={{ color: 'text.secondary' }}>
                {kind === 'graph' ? 'No graphs yet. A graph is a patch: nodes wired together.' : 'No node types yet. Node types are the building blocks of graphs.'}
              </Typography>
              <Button
                variant="outlined"
                size="small"
                startIcon={kind === 'graph' ? <AddToQueueOutlined /> : <DashboardCustomizeOutlined />}
                onClick={() => startCreate(kind === 'graph' ? 'app' : 'node', '')}
              >
                {kind === 'graph' ? 'Create an app graph' : 'Create a node type'}
              </Button>
            </Box>
          ) : (
            renderRows()
          )}
        </Box>
      )}
      <ContextMenu
        anchor={menu?.anchor ?? null}
        entries={menu ? menuEntries(menu.row, menu.anchor) : []}
        onClose={() => setMenu(null)}
        label={menu?.row ? `Actions for ${menu.row.path}` : `${title} actions`}
      />
      <ContextMenu
        anchor={usagesMenu?.anchor ?? null}
        header={usagesMenu ? `Used in ${usagesMenu.usages.length} graph${usagesMenu.usages.length === 1 ? '' : 's'}` : undefined}
        entries={(usagesMenu?.usages ?? []).map((u) => ({
          id: u.graph,
          label: u.graph,
          detail: `${u.nodes.length} node${u.nodes.length === 1 ? '' : 's'}`,
          icon: <HubOutlined />,
          run: () => {
            workbench.revealNode(u.graph, u.nodes[0]);
            useStore.getState().setSelection({ graph: u.graph, nodes: u.nodes, edges: [] });
          },
        }))}
        onClose={() => setUsagesMenu(null)}
        label={usagesMenu ? `Usages of ${usagesMenu.name}` : 'Usages'}
      />
    </Box>
  );
}
