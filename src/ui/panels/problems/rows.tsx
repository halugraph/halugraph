/**
 * Rows of the Problems tree: a group header (file) and a problem entry. Presentational only — the
 * panel owns selection, keyboard handling and actions.
 */
import type { MouseEvent } from 'react';
import { Box, ButtonBase, Chip, IconButton, Tooltip } from '@mui/material';
import { alpha, type Theme } from '@mui/material/styles';
import AccountTreeOutlined from '@mui/icons-material/AccountTreeOutlined';
import Close from '@mui/icons-material/Close';
import DescriptionOutlined from '@mui/icons-material/DescriptionOutlined';
import ExpandMore from '@mui/icons-material/ExpandMore';
import ExtensionOutlined from '@mui/icons-material/ExtensionOutlined';
import SettingsSuggestOutlined from '@mui/icons-material/SettingsSuggestOutlined';
import AttachFileIcon from '@mui/icons-material/AttachFile';
import CleaningServicesOutlined from '@mui/icons-material/CleaningServicesOutlined';
import type { Diagnostic, DiagnosticSource } from '../../../shared/types';
import { runCommand } from '../../commands/registry';
import { LevelIcon } from '../../notifications/LevelIcon';
import { emitUiEvent } from '../../state/events';
import { useStore } from '../../state/store';
import { monoFont } from '../../theme';
import { ATTACHMENT_CODES, SOURCE_DESCRIPTION, SOURCE_LABEL, isDismissible, problemAttachment, type GroupKind, type ProblemGroup } from './model';

export const ROW_HEIGHT = 22;
/** Width of the dismiss button, and of the empty slot in rows without one (keeps the chips aligned). */
const DISMISS_SLOT = 20;

const GROUP_ICONS: Record<GroupKind, typeof AccountTreeOutlined> = {
  project: SettingsSuggestOutlined,
  graph: AccountTreeOutlined,
  nodeType: ExtensionOutlined,
  file: DescriptionOutlined,
};

const GROUP_KIND_LABEL: Record<GroupKind, string> = {
  project: 'Project',
  graph: 'Graph',
  nodeType: 'Node type',
  file: 'File',
};

function rowSx(t: Theme, activeRow: boolean, treeFocused: boolean) {
  return {
    display: 'flex',
    alignItems: 'center',
    gap: 0.75,
    height: ROW_HEIGHT,
    pr: 1,
    cursor: 'pointer',
    userSelect: 'none' as const,
    fontSize: 12.5,
    whiteSpace: 'nowrap' as const,
    bgcolor: activeRow ? (treeFocused ? t.palette.hlg.selection : alpha(t.palette.text.primary, 0.06)) : 'transparent',
    outline: activeRow && treeFocused ? `1px solid ${alpha(t.palette.primary.main, 0.9)}` : 'none',
    outlineOffset: -1,
    '&:hover': { bgcolor: activeRow ? undefined : t.palette.hlg.hover },
    '& .row-hover': { opacity: activeRow ? 1 : 0 },
    '&:hover .row-hover': { opacity: 1 },
  };
}

function CountPill({ n, color, label }: { n: number; color: 'error' | 'warning' | 'info'; label: string }) {
  if (n === 0) return null;
  return (
    <Box
      component="span"
      aria-label={`${n} ${label}${n === 1 ? '' : 's'}`}
      sx={(t) => ({
        minWidth: 18,
        height: 16,
        px: 0.625,
        borderRadius: 8,
        fontSize: 10.5,
        fontWeight: 700,
        lineHeight: '16px',
        textAlign: 'center',
        fontVariantNumeric: 'tabular-nums',
        color: t.palette[color].main,
        bgcolor: alpha(t.palette[color].main, t.palette.mode === 'dark' ? 0.16 : 0.1),
      })}
    >
      {n}
    </Box>
  );
}

export interface GroupRowProps {
  id: string;
  group: ProblemGroup;
  expanded: boolean;
  active: boolean;
  treeFocused: boolean;
  onClick: () => void;
}

export function GroupRow({ id, group, expanded, active, treeFocused, onClick }: GroupRowProps) {
  const Icon = GROUP_ICONS[group.kind];
  const showFile = group.file && group.kind !== 'file';
  return (
    <Box
      id={id}
      role="treeitem"
      aria-level={1}
      aria-expanded={expanded}
      aria-selected={active}
      aria-label={`${GROUP_KIND_LABEL[group.kind]} ${group.name}, ${group.problems.length} problem${group.problems.length === 1 ? '' : 's'}`}
      data-testid={`problem-group-${group.key}`}
      onClick={onClick}
      sx={(t) => ({ ...rowSx(t, active, treeFocused), pl: 0.5, fontWeight: 600 })}
    >
      <ExpandMore sx={{ fontSize: 16, color: 'text.secondary', transform: expanded ? 'none' : 'rotate(-90deg)', transition: 'transform 120ms' }} />
      <Icon sx={{ fontSize: 15, color: group.kind === 'graph' ? 'info.main' : group.kind === 'nodeType' ? 'secondary.main' : 'text.secondary' }} />
      <Box component="span" sx={{ overflow: 'hidden', textOverflow: 'ellipsis', flexShrink: 1, minWidth: 24 }}>
        {group.name}
      </Box>
      {showFile && (
        <Box component="span" sx={{ color: 'text.secondary', fontWeight: 400, fontSize: 11.5, overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0, flexShrink: 2 }}>
          {group.file}
        </Box>
      )}
      <Box sx={{ display: 'inline-flex', gap: 0.5, ml: 0.5, flexShrink: 0 }}>
        <CountPill n={group.counts.errors} color="error" label="error" />
        <CountPill n={group.counts.warnings} color="warning" label="warning" />
        <CountPill n={group.counts.infos} color="info" label="info" />
      </Box>
    </Box>
  );
}

const SOURCE_COLORS: Record<DiagnosticSource, 'default' | 'warning' | 'secondary' | 'info'> = {
  validator: 'default',
  yaml: 'warning',
  agent: 'secondary',
  server: 'info',
};

export interface ProblemRowProps {
  id: string;
  problem: Diagnostic;
  location: string;
  active: boolean;
  treeFocused: boolean;
  navigable: boolean;
  onClick: () => void;
  onDismiss: () => void;
  onShowCompile: (id: string) => void;
}

export function ProblemRow({ id, problem: d, location, active, treeFocused, navigable, onClick, onDismiss, onShowCompile }: ProblemRowProps) {
  const firstLine = d.message.split(/\r?\n/)[0];
  const stop = (fn: () => void) => (e: MouseEvent) => {
    e.stopPropagation();
    fn();
  };
  // the row's buttons never take the focus: it stays in the tree (the dismissed row's button goes away)
  const keepFocus = (e: MouseEvent) => e.preventDefault();
  return (
    <Box
      id={id}
      role="treeitem"
      aria-level={2}
      aria-selected={active}
      data-problem-id={d.id}
      onClick={onClick}
      title={d.message.length > firstLine.length || d.message.length > 80 ? d.message : undefined}
      sx={(t) => ({ ...rowSx(t, active, treeFocused), pl: 3.5, cursor: navigable ? 'pointer' : 'default' })}
    >
      <LevelIcon level={d.severity} sx={{ fontSize: 15, flexShrink: 0 }} />
      <Box component="span" sx={{ overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 40, flexShrink: 1, color: 'text.primary' }}>
        {firstLine}
      </Box>
      {location && (
        // the location is short and it is what a click goes to: the message gives way first
        <Box component="span" sx={{ color: 'text.secondary', fontSize: 11.5, overflow: 'hidden', textOverflow: 'ellipsis', flexShrink: 0, maxWidth: '40%' }}>
          {location}
        </Box>
      )}
      <Box sx={{ flex: 1, minWidth: 4 }} />
      {d.compileId && (
        <Tooltip title={`Reported during compile ${d.compileId} — show compiles`}>
          <ButtonBase
            tabIndex={-1}
            aria-label={`Show compile ${d.compileId}`}
            onMouseDown={keepFocus}
            onClick={stop(() => onShowCompile(d.compileId!))}
            sx={(t) => ({
              flexShrink: 0,
              px: 0.625,
              height: 16,
              borderRadius: 0.5,
              fontFamily: monoFont,
              fontSize: 10.5,
              color: 'text.secondary',
              border: `1px solid ${t.palette.hlg.border}`,
              '&:hover': { color: 'text.primary', borderColor: t.palette.hlg.widgetBorder },
            })}
          >
            {d.compileId}
          </ButtonBase>
        </Tooltip>
      )}
      <AttachmentAction d={d} keepFocus={keepFocus} />
      <Tooltip describeChild title={`${SOURCE_DESCRIPTION[d.source]}${d.code ? ` · ${d.code}` : ''}`}>
        <Chip
          label={SOURCE_LABEL[d.source]}
          size="small"
          variant="outlined"
          color={SOURCE_COLORS[d.source]}
          sx={{ flexShrink: 0, height: 16, fontSize: 10.5, '& .MuiChip-label': { px: 0.625 } }}
        />
      </Tooltip>
      {isDismissible(d) ? (
        <IconButton
          className="row-hover"
          tabIndex={-1}
          aria-label="Dismiss problem"
          onMouseDown={keepFocus}
          onClick={stop(onDismiss)}
          sx={{ p: 0, width: DISMISS_SLOT, height: 18, flexShrink: 0, color: 'text.secondary' }}
        >
          <Close sx={{ fontSize: 14 }} />
        </IconButton>
      ) : (
        <Box sx={{ width: DISMISS_SLOT, flexShrink: 0 }} />
      )}
    </Box>
  );
}

const actionSx = (t: Theme) => ({
  flexShrink: 0,
  gap: 0.375,
  px: 0.625,
  height: 16,
  borderRadius: 0.5,
  fontSize: 10.5,
  color: 'text.secondary',
  border: `1px solid ${t.palette.hlg.border}`,
  '&:hover': { color: 'text.primary', borderColor: t.palette.hlg.widgetBorder },
});

/**
 * *(M3, spec §12)* Attachment problems: "Open" shows the attachment in the viewer (a click on the row
 * still reveals the node); `unused-asset` gets "Clean up…" ("Clean up unused attachments…").
 */
function AttachmentAction({ d, keepFocus }: { d: Diagnostic; keepFocus: (e: MouseEvent) => void }) {
  const isAttachment = ATTACHMENT_CODES.includes(d.code ?? '');
  // a primitive (the name) keeps the selector stable; non-attachment rows select a constant
  const name = useStore((s) => (isAttachment ? (problemAttachment(d, docsOf(s.graphs, d.graph))?.name ?? null) : null));
  if (d.code === 'unused-asset') {
    return (
      <Tooltip title="Remove the files no node uses (one commit)">
        <ButtonBase
          tabIndex={-1}
          aria-label="Clean up unused attachments…"
          onMouseDown={keepFocus}
          onClick={(e) => {
            e.stopPropagation();
            void runCommand('attachments.cleanup');
          }}
          sx={actionSx}
        >
          <CleaningServicesOutlined sx={{ fontSize: 12 }} />
          Clean up…
        </ButtonBase>
      </Tooltip>
    );
  }
  if (!isAttachment || name === null || !d.graph || !d.node) return null;
  const { graph, node } = d;
  return (
    <Tooltip title={`Open “${name}” in the viewer`}>
      <ButtonBase
        tabIndex={-1}
        aria-label={`Open attachment ${name}`}
        onMouseDown={keepFocus}
        onClick={(e) => {
          e.stopPropagation();
          emitUiEvent('openAttachment', { graph, nodeId: node, name });
        }}
        sx={actionSx}
      >
        <AttachFileIcon sx={{ fontSize: 12, transform: 'rotate(45deg)' }} />
        Open
      </ButtonBase>
    </Tooltip>
  );
}

/** Just the one graph's doc (problemAttachment only looks at `graph`). */
function docsOf(graphs: ReturnType<typeof useStore.getState>['graphs'], graph: string | undefined) {
  return graph && Object.hasOwn(graphs, graph) ? { [graph]: graphs[graph].doc } : {};
}
