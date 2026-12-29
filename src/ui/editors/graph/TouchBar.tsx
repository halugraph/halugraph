/**
 * The actions of what is selected, below the canvas, when the graph is used by touch (spec §7.3 *By touch*): what a mouse
 * does by dragging from ports, with keys or a right-click. Buttons are at least 44 px.
 */
import type { MouseEvent, ReactNode } from 'react';
import { Box, ButtonBase } from '@mui/material';
import AddCircleOutline from '@mui/icons-material/AddCircleOutlineOutlined';
import CableOutlined from '@mui/icons-material/CableOutlined';
import DeleteOutline from '@mui/icons-material/DeleteOutlined';
import DeselectOutlined from '@mui/icons-material/DeselectOutlined';
import EditNoteOutlined from '@mui/icons-material/EditNoteOutlined';
import FitScreenOutlined from '@mui/icons-material/FitScreenOutlined';
import MoreHoriz from '@mui/icons-material/MoreHoriz';
import OpenInNew from '@mui/icons-material/OpenInNew';
import RedoOutlined from '@mui/icons-material/RedoOutlined';
import SmartToyOutlined from '@mui/icons-material/SmartToyOutlined';
import UndoOutlined from '@mui/icons-material/UndoOutlined';
import { SUBGRAPH_TYPE, acceptsCustomPorts, type GraphDoc } from '../../../shared';
import { useStore } from '../../state/store';
import { askAgentAboutNode, deleteSelection, hasPorts, openNodeTarget, select } from './actions';
import { portName } from './connectModel';
import { edgesOf, nodeIndex } from './convert';
import type { Point } from './bulkRewire';

export interface TouchBarProps {
  graph: string;
  onAdd(): void;
  onFit(): void;
  onEdit(): void;
  onConnect(nodeId: string): void;
  /** The node's context menu at a point (client px). */
  onMore(nodeId: string, at: Point): void;
}

function Action({ icon, label, name, onClick, disabled, danger }: { icon: ReactNode; label: string; name?: string; onClick(e: MouseEvent<HTMLElement>): void; disabled?: boolean; danger?: boolean }) {
  return (
    <ButtonBase
      onClick={onClick}
      disabled={disabled}
      aria-label={name}
      sx={{
        flex: '1 1 0',
        minWidth: 44,
        maxWidth: 128,
        height: 52,
        borderRadius: 1.5,
        flexDirection: 'column',
        gap: 0.25,
        fontFamily: (t) => t.typography.fontFamily,
        fontSize: 12,
        fontWeight: 500,
        whiteSpace: 'nowrap',
        color: danger ? 'error.main' : 'text.primary',
        '&.Mui-disabled': { opacity: 0.4 },
        '&:active': { bgcolor: 'hlg.hover' },
        '&.Mui-focusVisible': { outline: (t) => `2px solid ${t.palette.primary.main}`, outlineOffset: -2 },
        '& svg': { fontSize: 22 },
      }}
    >
      {icon}
      {label}
    </ButtonBase>
  );
}

function wireText(doc: GraphDoc, id: string): string {
  const e = edgesOf(doc).find((x) => x.id === id);
  if (!e) return 'Wire';
  const nodes = nodeIndex(doc);
  const from = nodes.get(e.source.node)?.outputs[e.source.index]?.name ?? '';
  const to = nodes.get(e.target.node)?.inputs[e.target.index]?.name ?? '';
  return `${e.source.node}.${portName(from, 'output', e.source.index)} → ${e.target.node}.${portName(to, 'input', e.target.index)}`;
}

export function TouchBar({ graph, onAdd, onFit, onEdit, onConnect, onMore }: TouchBarProps) {
  const doc = useStore((s) => s.graphs[graph]?.doc);
  const selection = useStore((s) => (s.selection.graph === graph ? s.selection : null));
  const canUndo = useStore((s) => (s.graphs[graph]?.past.length ?? 0) > 0);
  const canRedo = useStore((s) => (s.graphs[graph]?.future.length ?? 0) > 0);
  if (!doc) return null;
  const nodes = selection?.nodes ?? [];
  const wires = selection?.edges ?? [];
  const node = nodes.length === 1 && wires.length === 0 ? nodeIndex(doc).get(nodes[0]) : undefined;

  let title = '';
  let actions: ReactNode;
  if (node) {
    title = node.label?.trim() || node.id;
    actions = (
      <>
        <Action icon={<EditNoteOutlined />} label="Edit" onClick={onEdit} />
        {(hasPorts(node) || acceptsCustomPorts(node.type, doc)) && <Action icon={<CableOutlined />} label="Connect" onClick={() => onConnect(node.id)} />}
        <Action icon={<SmartToyOutlined />} label="Ask" name="Ask agent about this node" onClick={() => void askAgentAboutNode(graph, node.id)} />
        {node.type === SUBGRAPH_TYPE && <Action icon={<OpenInNew />} label="Open" name="Open subgraph" disabled={!node.graph} onClick={() => openNodeTarget(graph, node.id)} />}
        <Action
          icon={<MoreHoriz />}
          label="More"
          name={`More for ${node.id}`}
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            onMore(node.id, { x: r.left, y: r.top });
          }}
        />
      </>
    );
  } else if (nodes.length + wires.length > 0) {
    const wireOnly = nodes.length === 0 && wires.length === 1;
    title = wireOnly ? wireText(doc, wires[0]) : `${nodes.length + wires.length} selected`;
    actions = (
      <>
        <Action icon={<DeleteOutline />} label={wireOnly ? 'Delete wire' : 'Delete'} danger onClick={() => deleteSelection(graph)} />
        <Action icon={<DeselectOutlined />} label="Clear" name="Clear selection" onClick={() => select(graph, [])} />
      </>
    );
  } else {
    actions = (
      <>
        <Action icon={<AddCircleOutline />} label="Add" name="Add node" onClick={onAdd} />
        <Action icon={<UndoOutlined />} label="Undo" disabled={!canUndo} onClick={() => useStore.getState().undo(graph)} />
        <Action icon={<RedoOutlined />} label="Redo" disabled={!canRedo} onClick={() => useStore.getState().redo(graph)} />
        <Action icon={<FitScreenOutlined />} label="Fit" name="Fit view" onClick={onFit} />
      </>
    );
  }

  return (
    <Box
      role="toolbar"
      aria-label="Graph actions"
      data-testid="touch-bar"
      sx={{ flex: 'none', borderTop: (t) => `1px solid ${t.palette.hlg.border}`, bgcolor: 'hlg.sidebar', userSelect: 'none', WebkitTouchCallout: 'none', touchAction: 'manipulation' }}
    >
      {/* always there, so that a selection does not change the height of the canvas */}
      <Box sx={{ height: 22, pt: 0.5, px: 2, fontSize: 12, lineHeight: '18px', textAlign: 'center', color: 'text.secondary', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{title || graph}</Box>
      <Box sx={{ display: 'flex', justifyContent: 'center', px: 0.5, pb: 0.5 }}>{actions}</Box>
    </Box>
  );
}
