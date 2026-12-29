/**
 * Graph editor toolbar (spec §7.3): the graph's name after the graphs that call it (Breadcrumb) + dirty dot, Undo / Redo, Fit, Add node, Tidy up,
 * Snap / MiniMap / attachment thumbnails *(M3)* / Source toggles, problem counts and "Compile this graph" (enabled when the graph
 * has an `output` node; not on a map, which is never compiled; runs through the command so unsaved-conflict prompts apply).
 */
import type { MouseEvent, ReactNode } from 'react';
import { Box, Button, Divider, IconButton, Tooltip } from '@mui/material';
import { alpha } from '@mui/material/styles';
import AddCircleOutline from '@mui/icons-material/AddCircleOutlineOutlined';
import CodeOutlined from '@mui/icons-material/CodeOutlined';
import ErrorOutlined from '@mui/icons-material/ErrorOutlined';
import FitScreenOutlined from '@mui/icons-material/FitScreenOutlined';
import GridOnOutlined from '@mui/icons-material/GridOnOutlined';
import MapOutlined from '@mui/icons-material/MapOutlined';
import PhotoLibraryOutlined from '@mui/icons-material/PhotoLibraryOutlined';
import PlayArrowRounded from '@mui/icons-material/PlayArrowRounded';
import RedoOutlined from '@mui/icons-material/RedoOutlined';
import UndoOutlined from '@mui/icons-material/UndoOutlined';
import ViewQuiltOutlined from '@mui/icons-material/ViewQuiltOutlined';
import WarningAmberOutlined from '@mui/icons-material/WarningAmberOutlined';
import AccountTreeOutlined from '@mui/icons-material/AccountTreeOutlined';
import { OUTPUT_TYPE } from '../../../shared';
import { formatKeybinding } from '../../commands/registry';
import { graphIsMap } from '../../state/mapRules';
import { useStore } from '../../state/store';
import { workbench } from '../../state/workbench';
import { Breadcrumb } from './Breadcrumb';
import { graphProblems } from './problems';
import { useGraphPrefs } from './prefs';

export interface ToolbarProps {
  graph: string;
  sourceOpen: boolean;
  onToggleSource(): void;
  onFit(): void;
  onAddNode(): void;
  onTidy(): void;
  onCompile(): void;
  /** Give the keyboard back to the canvas (after a mouse click on a canvas tool). */
  onFocusCanvas?(): void;
}

function Tool({
  title,
  keys,
  onClick,
  disabled,
  active,
  children,
  label,
  refocus,
}: {
  title: string;
  keys?: string;
  onClick(): void;
  disabled?: boolean;
  active?: boolean;
  children: ReactNode;
  label?: string;
  /** Called after a MOUSE click (keyboard activation keeps the focus on the toolbar). */
  refocus?: () => void;
}) {
  const tip = keys ? `${title} (${formatKeybinding(keys)})` : title;
  const button = (
    <IconButton
      aria-label={label ?? title}
      aria-pressed={active === undefined ? undefined : active}
      onClick={(e: MouseEvent) => {
        onClick();
        // detail = click count: 0 for Enter / Space on the button
        if (refocus && e.detail > 0) requestAnimationFrame(refocus);
      }}
      disabled={disabled}
      sx={(t) => ({
        width: 26,
        height: 26,
        color: active ? 'primary.main' : 'text.secondary',
        bgcolor: active ? alpha(t.palette.primary.main, t.palette.mode === 'dark' ? 0.22 : 0.12) : 'transparent',
        '&:hover': { color: 'text.primary' },
        '& svg': { fontSize: 17 },
      })}
    >
      {children}
    </IconButton>
  );
  return (
    <Tooltip title={tip}>
      <span>{button}</span>
    </Tooltip>
  );
}

/** The toolbar on top of a graph editor. */
export function GraphToolbar({ graph, sourceOpen, onToggleSource, onFit, onAddNode, onTidy, onCompile, onFocusCanvas }: ToolbarProps) {
  const dirty = useStore((s) => s.graphs[graph]?.dirty ?? false);
  const canUndo = useStore((s) => (s.graphs[graph]?.past.length ?? 0) > 0);
  const canRedo = useStore((s) => (s.graphs[graph]?.future.length ?? 0) > 0);
  const hasOutput = useStore((s) => s.graphs[graph]?.doc.nodes.some((n) => n.type === OUTPUT_TYPE) ?? false);
  const map = useStore((s) => graphIsMap(s, graph));
  const isMain = useStore((s) => s.hlg?.main === graph);
  const problems = useStore((s) => graphProblems(s.validation, s.server, graph));
  const minimap = useGraphPrefs((s) => s.minimap);
  const snap = useGraphPrefs((s) => s.snap);
  const thumbnails = useGraphPrefs((s) => s.thumbnails);
  const errors = problems.filter((p) => p.severity === 'error').length;
  const warnings = problems.filter((p) => p.severity === 'warning').length;

  return (
    <Box
      role="toolbar"
      aria-label={`Graph ${graph}`}
      sx={(t) => ({
        display: 'flex',
        alignItems: 'center',
        gap: 0.25,
        height: 34,
        px: 1,
        flex: 'none',
        borderBottom: `1px solid ${t.palette.hlg.border}`,
        bgcolor: t.palette.hlg.editor,
        minWidth: 0,
        overflow: 'hidden',
        // a narrow editor area first shortens the Compile button, then drops the view toggles: Compile is never cut off
        containerType: 'inline-size',
        '@container (max-width: 559.98px)': { '& .graph-toolbar-extra': { display: 'none' } },
        '@container (max-width: 439.98px)': { '& .MuiDivider-root, & > .MuiSvgIcon-root': { display: 'none' } },
        // a finger's size on a tablet; the bar below the canvas has the first four too
        '@media (pointer: coarse)': {
          height: 48,
          '& .MuiIconButton-root': { width: 44, height: 44 },
          '& .MuiButton-root': { height: 44, minWidth: 44 },
          '@container (max-width: 859.98px)': { '& .graph-toolbar-extra': { display: 'none' } },
          '@container (max-width: 639.98px)': { '& .graph-toolbar-first': { display: 'none' } },
          '@container (max-width: 339.98px)': { '& .graph-toolbar-last': { display: 'none' } },
        },
      })}
    >
      {map ? (
        <MapOutlined sx={{ fontSize: 16, color: 'text.secondary', mr: 0.5, flex: 'none' }} />
      ) : (
        <AccountTreeOutlined sx={{ fontSize: 16, color: 'text.secondary', mr: 0.5, flex: 'none' }} />
      )}
      <Breadcrumb graph={graph} />
      {map && (
        <Tooltip title="Ideas, questions and decisions. A map is never compiled.">
          <Box component="span" className="graph-toolbar-extra" sx={{ ml: 0.5, fontSize: 10, fontWeight: 700, letterSpacing: '.06em', color: 'text.secondary', border: 1, borderColor: 'divider', px: 0.5, borderRadius: 0.5, flex: 'none' }}>
            MAP
          </Box>
        </Tooltip>
      )}
      {isMain && (
        <Tooltip title="Main graph (compiled by F5)">
          <Box component="span" className="graph-toolbar-extra" sx={{ ml: 0.5, fontSize: 10, fontWeight: 700, letterSpacing: '.06em', color: 'text.secondary', border: 1, borderColor: 'divider', px: 0.5, borderRadius: 0.5, flex: 'none' }}>
            MAIN
          </Box>
        </Tooltip>
      )}
      <Tooltip title={dirty ? 'Unsaved changes (Ctrl+S saves)' : 'Saved'}>
        <Box
          component="span"
          role="status"
          aria-label={dirty ? 'Unsaved changes' : 'Saved'}
          data-testid="graph-dirty"
          data-dirty={dirty ? 'true' : 'false'}
          sx={{ width: 8, height: 8, borderRadius: '50%', ml: 0.75, mr: 1, flex: 'none', bgcolor: dirty ? 'text.primary' : 'transparent', border: 1, borderColor: dirty ? 'text.primary' : 'divider' }}
        />
      </Tooltip>
      <Divider orientation="vertical" flexItem sx={{ my: 0.75, mx: 0.5 }} />
      <Box component="span" className="graph-toolbar-first" sx={{ display: 'contents' }}>
        <Tool title="Undo" keys="Ctrl+Z" onClick={() => useStore.getState().undo(graph)} disabled={!canUndo} refocus={onFocusCanvas}>
          <UndoOutlined />
        </Tool>
        <Tool title="Redo" keys="Ctrl+Shift+Z" onClick={() => useStore.getState().redo(graph)} disabled={!canRedo} refocus={onFocusCanvas}>
          <RedoOutlined />
        </Tool>
        <Divider orientation="vertical" flexItem sx={{ my: 0.75, mx: 0.5 }} />
        <Tool title="Add node" keys="Space" onClick={onAddNode} disabled={sourceOpen}>
          <AddCircleOutline />
        </Tool>
        <Tool title="Fit view" keys="F" onClick={onFit} disabled={sourceOpen} refocus={onFocusCanvas}>
          <FitScreenOutlined />
        </Tool>
      </Box>
      <Box component="span" className="graph-toolbar-last" sx={{ display: 'contents' }}>
        <Tool title="Tidy up (selection or whole graph)" label="Tidy up" onClick={onTidy} disabled={sourceOpen} refocus={onFocusCanvas}>
          <ViewQuiltOutlined />
        </Tool>
      </Box>
      <Divider orientation="vertical" flexItem sx={{ my: 0.75, mx: 0.5 }} />
      <Box component="span" className="graph-toolbar-extra" sx={{ display: 'inline-flex', gap: 0.25 }}>
        <Tool title="Snap to grid" onClick={() => useGraphPrefs.getState().setSnap(!snap)} active={snap} refocus={sourceOpen ? undefined : onFocusCanvas}>
          <GridOnOutlined />
        </Tool>
        <Tool title="MiniMap" onClick={() => useGraphPrefs.getState().setMinimap(!minimap)} active={minimap} refocus={sourceOpen ? undefined : onFocusCanvas}>
          <MapOutlined />
        </Tool>
        <Tool
          title="Show attachment thumbnails"
          onClick={() => useGraphPrefs.getState().setThumbnails(!thumbnails)}
          active={thumbnails}
          refocus={sourceOpen ? undefined : onFocusCanvas}
        >
          <PhotoLibraryOutlined />
        </Tool>
      </Box>
      <Box component="span" className="graph-toolbar-last" sx={{ display: 'contents' }}>
        <Tool title="Source (YAML)" onClick={onToggleSource} active={sourceOpen}>
          <CodeOutlined />
        </Tool>
      </Box>
      <Box sx={{ flex: 1, minWidth: 8 }} />
      {(errors > 0 || warnings > 0) && (
        <Tooltip title="Show problems">
          <Button
            size="small"
            onClick={() => workbench.showPanel('problems')}
            aria-label={`${errors} errors, ${warnings} warnings in this graph`}
            sx={{ minWidth: 0, px: 0.75, color: 'text.secondary', gap: 0.5, flex: 'none' }}
          >
            {errors > 0 && (
              <Box component="span" sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.25, color: 'error.main' }}>
                <ErrorOutlined sx={{ fontSize: 15 }} />
                {errors}
              </Box>
            )}
            {warnings > 0 && (
              <Box component="span" sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.25, color: 'warning.main' }}>
                <WarningAmberOutlined sx={{ fontSize: 15 }} />
                {warnings}
              </Box>
            )}
          </Button>
        </Tooltip>
      )}
      {!map && (
        <Tooltip title={hasOutput ? 'Save and compile this graph' : 'Add an App (output) node to compile this graph'}>
          <span>
            <Button
              variant="outlined"
              size="small"
              startIcon={<PlayArrowRounded />}
              disabled={!hasOutput}
              onClick={onCompile}
              data-testid="compile-graph"
              aria-label="Compile this graph"
              sx={{ ml: 0.5, height: 24, flex: 'none', whiteSpace: 'nowrap' }}
            >
              Compile
              <Box component="span" sx={{ whiteSpace: 'pre', '@container (max-width: 639.98px)': { display: 'none' } }}>
                {' this graph'}
              </Box>
            </Button>
          </span>
        </Tooltip>
      )}
    </Box>
  );
}
