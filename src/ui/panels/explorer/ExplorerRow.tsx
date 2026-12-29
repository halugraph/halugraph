/**
 * One Explorer tree row (presentational; events are delegated to the tree container via
 * `data-row-id`). Folder rows: chevron + folder icon + name + item count. Leaf rows: type icon, name,
 * problem count, conflict marker, ★ for the main graph, dirty dot.
 */
import { memo, type ReactNode } from 'react';
import { Box, Tooltip } from '@mui/material';
import { alpha } from '@mui/material/styles';
import ChevronRight from '@mui/icons-material/ChevronRight';
import FolderOutlined from '@mui/icons-material/FolderOutlined';
import FolderOpenOutlined from '@mui/icons-material/FolderOpenOutlined';
import HubOutlined from '@mui/icons-material/HubOutlined';
import MapOutlined from '@mui/icons-material/MapOutlined';
import WebOutlined from '@mui/icons-material/WebOutlined';
import StarRounded from '@mui/icons-material/StarRounded';
import SyncProblemOutlined from '@mui/icons-material/SyncProblemOutlined';
import type { NodeTypeDef } from '../../../shared/types';
import { NodeTypeIcon } from '../../components/NodeTypeIcon';
import type { EntityKind } from './actions';
import type { Row } from './tree';

export const ROW_HEIGHT = 22;
const INDENT = 12;
const BASE = 6;

export interface ExplorerRowProps {
  kind: EntityKind;
  row: Row;
  domId: string;
  active: boolean;
  treeFocused: boolean;
  dirty: boolean;
  conflict: boolean;
  isMain: boolean;
  errors: number;
  warnings: number;
  /** Node type definition (node-type leaves). */
  def?: NodeTypeDef;
  /** Graph leaves: the graph has an App (`output`) node, i.e. it compiles to an app. */
  isApp?: boolean;
  /** *(maps)* Graph leaves: the graph is a map. */
  isMap?: boolean;
  dropTarget: boolean;
  /** Inline rename field replacing the name. */
  editor?: ReactNode;
}

function plural(n: number, word: string) {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

/** Accessible name of a row: its name plus the state the decorations show. */
export function rowLabel(p: Pick<ExplorerRowProps, 'kind' | 'row' | 'dirty' | 'conflict' | 'isMain' | 'isMap' | 'errors' | 'warnings'>): string {
  const parts = [p.row.name];
  if (p.row.kind === 'folder') parts.push(`folder, ${plural(p.row.leafCount, p.kind === 'graph' ? 'graph' : 'node type')}`);
  if (p.isMap) parts.push('map');
  if (p.isMain) parts.push('main graph');
  if (p.dirty) parts.push('unsaved changes');
  if (p.conflict) parts.push('changed on disk');
  if (p.errors) parts.push(plural(p.errors, 'error'));
  if (p.warnings) parts.push(plural(p.warnings, 'warning'));
  return parts.join(', ');
}

function IndentGuides({ depth }: { depth: number }) {
  if (depth === 0) return null;
  return (
    <>
      {Array.from({ length: depth }, (_, d) => (
        <Box
          key={d}
          aria-hidden
          sx={(t) => ({
            position: 'absolute',
            top: 0,
            bottom: 0,
            left: BASE + d * INDENT + 7,
            width: '1px',
            bgcolor: alpha(t.palette.text.secondary, 0.18),
          })}
        />
      ))}
    </>
  );
}

function ExplorerRowImpl(props: ExplorerRowProps) {
  const { kind, row, domId, active, treeFocused, dirty, conflict, isMain, errors, warnings, def, isApp, isMap, dropTarget, editor } = props;
  const folder = row.kind === 'folder';
  const FolderIcon = row.expanded ? FolderOpenOutlined : FolderOutlined;
  const nameColor = errors ? 'error.main' : warnings ? 'warning.main' : conflict ? 'warning.main' : 'text.primary';
  return (
    <Box
      id={domId}
      role="treeitem"
      aria-level={row.depth + 1}
      aria-selected={active}
      {...(folder ? { 'aria-expanded': row.expanded } : {})}
      aria-label={rowLabel(props)}
      data-row-id={row.id}
      data-kind={row.kind}
      data-path={row.path}
      data-active={active || undefined}
      data-dirty={dirty || undefined}
      data-drop-target={dropTarget || undefined}
      draggable={!editor}
      title={folder ? undefined : isMap ? `${row.path} — map (ideas and decisions, never compiled)` : isApp ? `${row.path} — app (has an App node)` : row.path}
      sx={(t) => {
        const dark = t.palette.mode === 'dark';
        return {
          position: 'relative',
          display: 'flex',
          alignItems: 'center',
          gap: 0.5,
          height: ROW_HEIGHT,
          pl: `${BASE + row.depth * INDENT}px`,
          pr: 1,
          fontSize: 13,
          cursor: 'pointer',
          userSelect: 'none',
          whiteSpace: 'nowrap',
          outlineOffset: -1,
          bgcolor: dropTarget
            ? alpha(t.palette.primary.main, dark ? 0.25 : 0.14)
            : active
              ? treeFocused
                ? alpha(t.palette.primary.main, dark ? 0.32 : 0.16)
                : alpha(t.palette.text.primary, dark ? 0.1 : 0.07)
              : 'transparent',
          outline: dropTarget ? `1px dashed ${t.palette.primary.main}` : active && treeFocused ? `1px solid ${t.palette.primary.main}` : 'none',
          '&:hover': active || dropTarget ? {} : { bgcolor: t.palette.hlg.hover },
        };
      }}
    >
      <IndentGuides depth={row.depth} />
      <Box sx={{ width: 16, height: 16, display: 'grid', placeItems: 'center', flexShrink: 0, color: 'text.secondary' }}>
        {folder && (
          <ChevronRight
            aria-hidden
            sx={{ fontSize: 16, transform: row.expanded ? 'rotate(90deg)' : 'none', transition: 'transform 0.1s' }}
          />
        )}
      </Box>
      {folder ? (
        <FolderIcon aria-hidden sx={{ fontSize: 16, flexShrink: 0, color: (t) => (t.palette.mode === 'dark' ? '#c5a15a' : '#b0852f') }} />
      ) : kind === 'graph' ? (
        isMap ? (
          <MapOutlined aria-hidden data-testid="map-graph-icon" sx={{ fontSize: 16, flexShrink: 0, color: 'text.secondary' }} />
        ) : isApp ? (
          <WebOutlined aria-hidden data-testid="app-graph-icon" sx={{ fontSize: 16, flexShrink: 0, color: 'primary.main' }} />
        ) : (
          <HubOutlined aria-hidden sx={{ fontSize: 16, flexShrink: 0, color: 'primary.main' }} />
        )
      ) : (
        <NodeTypeIcon type={row.path} def={def} size={16} />
      )}
      {editor ?? (
        <Box component="span" sx={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', color: nameColor }}>
          {row.name}
        </Box>
      )}
      {isMain && !editor && (
        <Tooltip title="Main graph — what Compile builds">
          <StarRounded aria-hidden data-testid="main-star" sx={{ fontSize: 14, flexShrink: 0, color: 'warning.main' }} />
        </Tooltip>
      )}
      <Box sx={{ flex: 1 }} />
      {folder && !editor && (
        <Box component="span" sx={{ fontSize: 11, color: 'text.secondary', opacity: 0.8 }}>
          {row.leafCount}
        </Box>
      )}
      {(errors > 0 || warnings > 0) && !editor && (
        <Box component="span" sx={{ fontSize: 11, fontWeight: 600, color: errors ? 'error.main' : 'warning.main' }}>
          {errors || warnings}
        </Box>
      )}
      {conflict && !editor && (
        <Tooltip title="Changed on disk while you have unsaved edits">
          <SyncProblemOutlined aria-hidden data-testid="conflict-marker" sx={{ fontSize: 14, flexShrink: 0, color: 'warning.main' }} />
        </Tooltip>
      )}
      {dirty && !editor && (
        <Box
          aria-hidden
          data-testid="dirty-dot"
          sx={{ width: folder ? 6 : 8, height: folder ? 6 : 8, borderRadius: '50%', flexShrink: 0, bgcolor: conflict ? 'warning.main' : 'text.primary', opacity: folder ? 0.6 : 0.9 }}
        />
      )}
    </Box>
  );
}

export const ExplorerRow = memo(ExplorerRowImpl);
