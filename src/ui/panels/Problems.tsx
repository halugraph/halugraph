/**
 * Problems panel — the errors window (spec §7.5). The union of the UI's validation and the
 * agent/server diagnostics, grouped by file with counts; severity toggles, source filter and search;
 * click / Enter navigates (reveal node, open graph / node type); agent entries can be dismissed; "Ask
 * agent to fix" sends the visible list to the agent. A keyboard-navigable tree (aria-activedescendant).
 */
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import {
  Box,
  Button,
  Checkbox,
  IconButton,
  InputBase,
  ListItemIcon,
  ListItemText,
  Menu,
  MenuItem,
  Tooltip,
  Typography,
} from '@mui/material';
import { alpha } from '@mui/material/styles';
import { useShallow } from 'zustand/react/shallow';
import AutoFixHighOutlined from '@mui/icons-material/AutoFixHighOutlined';
import CheckCircleOutlined from '@mui/icons-material/CheckCircleOutlined';
import ClearAll from '@mui/icons-material/ClearAll';
import Close from '@mui/icons-material/Close';
import FilterListOutlined from '@mui/icons-material/FilterListOutlined';
import SearchOutlined from '@mui/icons-material/SearchOutlined';
import UnfoldLessOutlined from '@mui/icons-material/UnfoldLessOutlined';
import UnfoldMoreOutlined from '@mui/icons-material/UnfoldMoreOutlined';
import type { Diagnostic, DiagnosticSource, GraphDoc, Severity } from '../../shared/types';
import { LevelIcon } from '../notifications/LevelIcon';
import { allProblems, problemCounts } from '../state/selectors';
import { sendToAgent } from '../commands/builtin';
import { useStore } from '../state/store';
import { notify } from '../state/ui';
import { showConnect } from '../launcher/connect';
import { workbench } from '../state/workbench';
import {
  DEFAULT_FILTERS,
  SEVERITIES,
  SOURCES,
  SOURCE_DESCRIPTION,
  filterProblems,
  fixRequestContext,
  fixRequestMessage,
  groupProblems,
  isDismissible,
  isFiltered,
  loadFilters,
  problemLocation,
  problemTarget,
  saveFilters,
  type ProblemFilters,
  type ProblemGroup,
} from './problems/model';
import { showCompile } from './compiles/focus';
import { GroupRow, ProblemRow } from './problems/rows';
import { say } from '../brand';

/** name → project-relative file (value may be undefined for docs not saved yet). */
function fileMap(docs: Record<string, { file?: string }>): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [name, d] of Object.entries(docs)) out[name] = d.file;
  return out;
}

/**
 * The in-memory graph of a problem that names a port only by index (to show the port's name). Read on
 * demand: validation re-renders the panel after every edit anyway.
 */
function portGraph(d: Diagnostic): GraphDoc | null {
  if (!d.graph || !d.port || d.port.name) return null;
  return useStore.getState().graphs[d.graph]?.doc ?? null;
}

type Row = { kind: 'group'; key: string; group: ProblemGroup } | { kind: 'problem'; key: string; d: Diagnostic; group: ProblemGroup };

const SEVERITY_LABEL: Record<Severity, string> = { error: 'Errors', warning: 'Warnings', info: 'Infos' };

function errorText(e: unknown): string {
  const err = e as Error & { hint?: unknown };
  const msg = err?.message || String(e);
  return typeof err?.hint === 'string' && err.hint ? `${msg}\n${err.hint}` : msg;
}

function SeverityToggle({ severity, count, on, onToggle }: { severity: Severity; count: number; on: boolean; onToggle: () => void }) {
  return (
    <Tooltip title={`${on ? 'Hide' : 'Show'} ${SEVERITY_LABEL[severity].toLowerCase()}`}>
      <Button
        aria-pressed={on}
        aria-label={`${SEVERITY_LABEL[severity]} (${count})`}
        onClick={onToggle}
        sx={(t) => ({
          minWidth: 0,
          minHeight: 22,
          px: 0.75,
          py: 0,
          gap: 0.5,
          fontSize: 12,
          fontVariantNumeric: 'tabular-nums',
          color: on ? 'text.primary' : 'text.disabled',
          bgcolor: on ? alpha(t.palette.text.primary, t.palette.mode === 'dark' ? 0.08 : 0.05) : 'transparent',
          border: `1px solid ${on ? t.palette.hlg.border : 'transparent'}`,
          '& svg': { opacity: on ? 1 : 0.45 },
          '&:hover': { bgcolor: t.palette.hlg.hover },
        })}
      >
        <LevelIcon level={severity} sx={{ fontSize: 14 }} />
        {count}
      </Button>
    </Tooltip>
  );
}

function SourceMenu({ filters, counts, onToggle }: { filters: ProblemFilters; counts: Record<DiagnosticSource, number>; onToggle: (s: DiagnosticSource) => void }) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const hidden = SOURCES.filter((s) => !filters.sources[s]).length;
  return (
    <>
      <Tooltip title="Filter by source">
        <Button
          aria-haspopup="menu"
          aria-expanded={anchor ? 'true' : undefined}
          aria-label={hidden ? `Sources (${hidden} hidden)` : 'Sources'}
          onClick={(e) => setAnchor(e.currentTarget)}
          startIcon={<FilterListOutlined sx={{ fontSize: '15px !important' }} />}
          sx={{ minHeight: 22, py: 0, px: 0.75, fontSize: 12, color: hidden ? 'primary.main' : 'text.secondary', '& .MuiButton-startIcon': { mr: 0.5 } }}
        >
          <Box component="span" className="tb-label">
            Sources
          </Box>
          {hidden > 0 && (
            <Box component="span" sx={{ ml: 0.5, width: 6, height: 6, borderRadius: '50%', bgcolor: 'primary.main' }} />
          )}
        </Button>
      </Tooltip>
      <Menu anchorEl={anchor} open={!!anchor} onClose={() => setAnchor(null)}>
        {SOURCES.map((s) => (
          <MenuItem key={s} role="menuitemcheckbox" aria-checked={filters.sources[s]} onClick={() => onToggle(s)}>
            <ListItemIcon>
              <Checkbox size="small" checked={filters.sources[s]} tabIndex={-1} disableRipple sx={{ p: 0 }} slotProps={{ input: { 'aria-hidden': true } }} />
            </ListItemIcon>
            <ListItemText primary={s} secondary={SOURCE_DESCRIPTION[s]} slotProps={{ secondary: { sx: { fontSize: 11 } } }} />
            <Typography variant="body2" sx={{ ml: 2, color: 'text.secondary', fontVariantNumeric: 'tabular-nums' }}>
              {counts[s]}
            </Typography>
          </MenuItem>
        ))}
      </Menu>
    </>
  );
}

export function Problems() {
  const validation = useStore((s) => s.validation);
  const server = useStore((s) => s.server);
  const programs = useStore((s) => (s.atto?.files.length ?? 0) > 0);
  // name → file of every loaded doc (shallow-compared: graph edits that keep the set of docs don't re-render)
  const graphFiles = useStore(useShallow((s) => fileMap(s.graphs)));
  const nodeTypeFiles = useStore(useShallow((s) => fileMap(s.nodeTypes)));
  const main = useStore((s) => s.hlg?.main);
  const agentConnected = !!server?.agent.connected;

  const [filters, setFiltersState] = useState<ProblemFilters>(loadFilters);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [treeFocused, setTreeFocused] = useState(false);
  const [sending, setSending] = useState(false);
  const treeRef = useRef<HTMLDivElement | null>(null);
  const baseId = useId();

  const setFilters = (next: ProblemFilters) => {
    setFiltersState(next);
    saveFilters(next);
  };

  const all = useMemo(() => allProblems(validation, server), [validation, server]);
  const counts = useMemo(() => problemCounts(all), [all]);
  const sourceCounts = useMemo(() => {
    const c: Record<DiagnosticSource, number> = { validator: 0, yaml: 0, agent: 0, server: 0 };
    for (const d of all) c[d.source] = (c[d.source] ?? 0) + 1;
    return c;
  }, [all]);
  const visible = useMemo(() => filterProblems(all, filters), [all, filters]);
  const groups = useMemo(
    () =>
      groupProblems(visible, {
        main,
        files: { graphs: graphFiles, nodeTypes: nodeTypeFiles },
      }),
    [visible, main, graphFiles, nodeTypeFiles],
  );
  const known = useMemo(() => ({ graphs: new Set(Object.keys(graphFiles)), nodeTypes: new Set(Object.keys(nodeTypeFiles)) }), [graphFiles, nodeTypeFiles]);
  const rows = useMemo(() => {
    const out: Row[] = [];
    for (const g of groups) {
      out.push({ kind: 'group', key: `g:${g.key}`, group: g });
      if (collapsed.has(g.key)) continue;
      for (const d of g.problems) out.push({ kind: 'problem', key: `p:${d.id}`, d, group: g });
    }
    return out;
  }, [groups, collapsed]);
  const activeIndex = rows.findIndex((r) => r.key === activeKey);
  const rowId = (i: number) => `${baseId}-row-${i}`;
  const agentProblems = all.some((d) => d.source === 'agent');
  const allCollapsed = groups.length > 0 && groups.every((g) => collapsed.has(g.key));

  // Where the active row was: when it goes away (dismissed, fixed, filtered out) the row that took its
  // place becomes active, so keyboard users keep their position (Delete, Delete, … works down a list).
  const lastActiveIndex = useRef(-1);
  useEffect(() => {
    if (activeIndex >= 0) {
      lastActiveIndex.current = activeIndex;
      return;
    }
    if (activeKey === null || lastActiveIndex.current < 0 || rows.length === 0) return;
    setActiveKey(rows[Math.min(lastActiveIndex.current, rows.length - 1)].key);
  }, [activeIndex, activeKey, rows]);

  useEffect(() => {
    if (activeIndex < 0) return;
    document.getElementById(`${baseId}-row-${activeIndex}`)?.scrollIntoView?.({ block: 'nearest' });
  }, [activeIndex, baseId]);

  const toggleGroup = (key: string, open?: boolean) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      const isOpen = !next.has(key);
      if ((open ?? !isOpen) === true) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const navigate = (d: Diagnostic) => {
    const target = problemTarget(d, known);
    if (!target) return;
    switch (target.kind) {
      case 'node':
        workbench.revealNode(target.graph, target.node);
        break;
      case 'graph':
        workbench.openGraph(target.graph);
        break;
      case 'nodeType':
        workbench.openNodeType(target.name);
        break;
      case 'project':
        workbench.showPanel('welcome');
        break;
    }
  };

  const dismiss = async (d: Diagnostic) => {
    if (!isDismissible(d)) return;
    try {
      await useStore.getState().dismissDiagnostic(d.id);
    } catch (e) {
      notify(errorText(e), 'error', { title: 'Could not dismiss the problem' });
    }
  };

  const clearAgent = async () => {
    try {
      await useStore.getState().clearAgentDiagnostics();
    } catch (e) {
      notify(errorText(e), 'error', { title: 'Could not clear the agent problems' });
    }
  };

  const askAgent = async () => {
    if (visible.length === 0 || sending) return;
    setSending(true);
    try {
      // saves unsaved edits first (the agent reads the files); false = the user cancelled. *(agent compiles)* The text is
      // generated (`origin: 'problems'`): the agent never requests a compile for it (spec §5.6, §7.2)
      if (!(await sendToAgent(fixRequestMessage(visible), fixRequestContext(visible), 'problems'))) return;
      const n = `${visible.length} problem${visible.length === 1 ? '' : 's'}`;
      if (useStore.getState().server?.agent.connected) notify(`Asked the agent to fix ${n}`, 'success');
      else
        notify(`The request (${n}) waits in the queue until you start the agent.`, 'warning', {
          title: 'No agent connected',
          actions: [{ label: 'How to connect', run: showConnect }],
        });
    } catch (e) {
      notify(errorText(e), 'error', { title: 'Could not send to the agent' });
    } finally {
      setSending(false);
    }
  };

  const activate = (i: number) => {
    const r = rows[Math.max(0, Math.min(rows.length - 1, i))];
    if (r) setActiveKey(r.key);
  };

  const onRowClick = (r: Row) => {
    setActiveKey(r.key);
    if (r.kind === 'group') toggleGroup(r.group.key);
    else navigate(r.d);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (rows.length === 0) return;
    const cur = activeIndex >= 0 ? rows[activeIndex] : null;
    switch (e.key) {
      case 'ArrowDown':
        activate(activeIndex + 1);
        break;
      case 'ArrowUp':
        activate(activeIndex < 0 ? 0 : activeIndex - 1);
        break;
      case 'Home':
        activate(0);
        break;
      case 'End':
        activate(rows.length - 1);
        break;
      case 'PageDown':
        activate(activeIndex + 10);
        break;
      case 'PageUp':
        activate(activeIndex - 10);
        break;
      case 'ArrowRight':
        if (cur?.kind === 'group') {
          if (collapsed.has(cur.group.key)) toggleGroup(cur.group.key, true);
          else activate(activeIndex + 1);
        }
        break;
      case 'ArrowLeft':
        if (cur?.kind === 'problem') setActiveKey(`g:${cur.group.key}`);
        else if (cur?.kind === 'group' && !collapsed.has(cur.group.key)) toggleGroup(cur.group.key, false);
        break;
      case 'Enter':
      case ' ':
        if (!cur) return;
        if (cur.kind === 'group') toggleGroup(cur.group.key);
        else navigate(cur.d);
        break;
      case 'Delete':
      case 'Backspace':
        if (cur?.kind === 'problem' && isDismissible(cur.d)) void dismiss(cur.d);
        else return;
        break;
      default:
        return;
    }
    e.preventDefault();
    e.stopPropagation();
  };

  const filtered = isFiltered(filters);

  return (
    <Box
      data-tour="problems"
      sx={{
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        minHeight: 0,
        containerType: 'inline-size',
        '@container (max-width: 640px)': { '& .tb-label': { display: 'none' } },
        // very narrow (e.g. docked in a side column): the search gets its own row
        '@container (max-width: 440px)': { '& .tb-search': { flexBasis: '100%', maxWidth: 'none' }, '& .tb-bar': { flexWrap: 'wrap', py: 0.5 } },
      }}
    >
      {/* toolbar */}
      <Box
        className="tb-bar"
        sx={(t) => ({
          display: 'flex',
          alignItems: 'center',
          gap: 0.5,
          px: 0.75,
          minHeight: 32,
          flexShrink: 0,
          borderBottom: `1px solid ${t.palette.hlg.border}`,
        })}
      >
        <Box
          className="tb-search"
          sx={(t) => ({
            display: 'flex',
            alignItems: 'center',
            gap: 0.5,
            flex: '1 1 160px',
            minWidth: 120,
            maxWidth: 320,
            height: 24,
            pl: 0.75,
            pr: 0.25,
            borderRadius: 1,
            bgcolor: t.palette.hlg.input,
            border: `1px solid ${t.palette.hlg.inputBorder}`,
            '&:focus-within': { borderColor: t.palette.primary.main },
          })}
        >
          <SearchOutlined sx={{ fontSize: 15, color: 'text.secondary' }} />
          <InputBase
            value={filters.query}
            placeholder="Filter — text, graph, node, code"
            onChange={(e) => setFilters({ ...filters, query: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && filters.query) {
                e.stopPropagation();
                setFilters({ ...filters, query: '' });
              } else if (e.key === 'ArrowDown') {
                e.preventDefault();
                treeRef.current?.focus();
                if (activeIndex < 0) activate(0);
              }
            }}
            inputProps={{ 'aria-label': 'Filter problems', spellCheck: false }}
            sx={{ flex: 1, minWidth: 0, fontSize: 12.5, '& input': { p: 0 } }}
          />
          {filters.query && (
            <IconButton aria-label="Clear search" onClick={() => setFilters({ ...filters, query: '' })} sx={{ p: 0.25 }}>
              <Close sx={{ fontSize: 13 }} />
            </IconButton>
          )}
        </Box>
        <Box sx={{ display: 'flex', gap: 0.5, flexShrink: 0 }} role="group" aria-label="Severities">
          {SEVERITIES.map((s) => (
            <SeverityToggle
              key={s}
              severity={s}
              count={s === 'error' ? counts.errors : s === 'warning' ? counts.warnings : counts.infos}
              on={filters.severities[s]}
              onToggle={() => setFilters({ ...filters, severities: { ...filters.severities, [s]: !filters.severities[s] } })}
            />
          ))}
        </Box>
        <SourceMenu filters={filters} counts={sourceCounts} onToggle={(s) => setFilters({ ...filters, sources: { ...filters.sources, [s]: !filters.sources[s] } })} />
        {filtered && (
          <Typography data-testid="problems-shown" variant="caption" sx={{ color: 'text.secondary', whiteSpace: 'nowrap', flexShrink: 0 }}>
            {visible.length} of {all.length}
          </Typography>
        )}
        <Box sx={{ flex: 1 }} />
        <Tooltip
          title={
            visible.length === 0
              ? 'No problems to send'
              : agentConnected
                ? `Send the ${visible.length} visible problem${visible.length === 1 ? '' : 's'} to the agent`
                : 'No agent connected — the request waits in the queue until you start one'
          }
        >
          <span>
            <Button
              aria-label="Ask agent to fix"
              disabled={visible.length === 0 || sending}
              onClick={() => void askAgent()}
              startIcon={<AutoFixHighOutlined sx={{ fontSize: '15px !important' }} />}
              sx={{ minHeight: 22, py: 0, px: 0.75, fontSize: 12, whiteSpace: 'nowrap', '& .MuiButton-startIcon': { mr: 0.5 } }}
            >
              <Box component="span" className="tb-label">
                Ask agent to fix
              </Box>
            </Button>
          </span>
        </Tooltip>
        <Tooltip title="Clear agent problems">
          <span>
            <IconButton aria-label="Clear agent problems" disabled={!agentProblems} onClick={() => void clearAgent()}>
              <ClearAll sx={{ fontSize: 17 }} />
            </IconButton>
          </span>
        </Tooltip>
        <Tooltip title={allCollapsed ? 'Expand all' : 'Collapse all'}>
          <span>
            <IconButton
              aria-label={allCollapsed ? 'Expand all' : 'Collapse all'}
              disabled={groups.length === 0}
              onClick={() => setCollapsed(allCollapsed ? new Set() : new Set(groups.map((g) => g.key)))}
            >
              {allCollapsed ? <UnfoldMoreOutlined sx={{ fontSize: 16 }} /> : <UnfoldLessOutlined sx={{ fontSize: 16 }} />}
            </IconButton>
          </span>
        </Tooltip>
      </Box>

      {/* list */}
      {all.length === 0 ? (
        <Box sx={{ flex: 1, display: 'grid', placeItems: 'center', p: 2 }}>
          <Box sx={{ textAlign: 'center' }}>
            <CheckCircleOutlined sx={{ fontSize: 30, color: 'success.main', opacity: 0.85 }} />
            <Typography variant="subtitle1" sx={{ mt: 0.5 }}>
              No problems — nice patching!
            </Typography>
            <Typography variant="body2" sx={{ color: 'text.secondary', mt: 0.25 }}>
              {say('halugraph checks your graphs as you patch; the agent\'s findings show up here too.')}
            </Typography>
            {programs && (
              <Typography variant="body2" sx={{ color: 'text.secondary', mt: 0.25 }}>
                The errors of an atto program are shown in its own drawing.
              </Typography>
            )}
          </Box>
        </Box>
      ) : visible.length === 0 ? (
        <Box sx={{ flex: 1, display: 'grid', placeItems: 'center', p: 2 }}>
          <Box sx={{ textAlign: 'center' }}>
            <Typography variant="body2" sx={{ color: 'text.secondary' }}>
              No problems match your filters
            </Typography>
            <Button sx={{ mt: 1 }} onClick={() => setFilters(DEFAULT_FILTERS)}>
              Clear filters
            </Button>
          </Box>
        </Box>
      ) : (
        <Box
          ref={treeRef}
          role="tree"
          aria-label="Problems"
          tabIndex={0}
          aria-activedescendant={activeIndex >= 0 ? rowId(activeIndex) : undefined}
          onKeyDown={onKeyDown}
          onFocus={(e) => {
            setTreeFocused(true);
            // WAI-ARIA tree: focusing a tree with no active item focuses the first one (Tab shows where you are)
            if (e.target === e.currentTarget && activeIndex < 0 && rows.length > 0) setActiveKey(rows[0].key);
          }}
          onBlur={(e) => {
            if (!(e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget))) setTreeFocused(false);
          }}
          sx={{ flex: 1, minHeight: 0, overflow: 'auto', py: 0.25, outline: 'none' }}
        >
          {rows.map((r, i) =>
            r.kind === 'group' ? (
              <GroupRow
                key={r.key}
                id={rowId(i)}
                group={r.group}
                expanded={!collapsed.has(r.group.key)}
                active={i === activeIndex}
                treeFocused={treeFocused}
                onClick={() => onRowClick(r)}
              />
            ) : (
              <ProblemRow
                key={r.key}
                id={rowId(i)}
                problem={r.d}
                location={problemLocation(r.d, { inGroup: true, graph: portGraph(r.d) })}
                active={i === activeIndex}
                treeFocused={treeFocused}
                navigable={problemTarget(r.d, known) !== null}
                onClick={() => onRowClick(r)}
                onDismiss={() => void dismiss(r.d)}
                onShowCompile={showCompile}
              />
            ),
          )}
        </Box>
      )}
    </Box>
  );
}
