/**
 * The generic canvas node (spec §7.3) and its special looks that share the same anatomy:
 * `output` (gold, "App"), `subgraph` (target graph + open button, double-click opens it, mismatch
 * warning) and `freeform` (dashed border).
 */
import { memo, useEffect, useRef, type MouseEvent } from 'react';
import { IconButton, Tooltip } from '@mui/material';
import OpenInNew from '@mui/icons-material/OpenInNew';
import SyncOutlined from '@mui/icons-material/SyncOutlined';
import { useUpdateNodeInternals, type NodeProps } from '@xyflow/react';
import { acceptsCustomPorts, type GraphNode } from '../../../../shared';
import { openNodeTarget, syncSubgraph, type SubgraphStatus } from '../actions';
import { nodeTypeColor } from '../colors';
import type { HlgFlowNode } from '../convert';
import { useEditorUi, useGraphEditor } from '../editorContext';
import { useConnectedHandles, useCustomPorts, useGraphNode, useNodeProblems, useNodeTypeDef, useSubgraphStatus, useTypeKnown } from './hooks';
import { AttachmentBadge, NodeAttachments } from './Attachments';
import { ActionPreview, InlineActionEditor, NodeHeader, PortRows, colorVars } from './parts';

export type NodeVariant = 'standard' | 'output' | 'subgraph' | 'freeform';

/** Re-measure handles when the port list changes (xyflow caches handle bounds). */
function usePortLayoutSync(id: string, node: GraphNode | undefined) {
  const update = useUpdateNodeInternals();
  const sig = node ? `${node.inputs.map((p) => p.name).join('\u0001')}\u0000${node.outputs.map((p) => p.name).join('\u0001')}` : '';
  const prev = useRef(sig);
  useEffect(() => {
    if (prev.current === sig) return;
    prev.current = sig;
    update(id);
  }, [id, sig, update]);
}

const SUBGRAPH_MESSAGES: Record<Exclude<SubgraphStatus, 'ok'>, string> = {
  none: 'No graph chosen — pick one in the Inspector',
  missing: 'Graph not found',
  self: 'A graph cannot call itself',
  mismatch: 'Ports differ from the graph’s inputs/outputs',
};

function SubgraphTarget({ graph, node }: { graph: string; node: GraphNode }) {
  const status = useSubgraphStatus(graph, node);
  const target = node.graph?.trim() ?? '';
  const open = (e: MouseEvent) => {
    e.stopPropagation();
    openNodeTarget(graph, node.id);
  };
  return (
    <>
      <div className="hlg-subgraph">
        <span className="hlg-subgraph__arrow" aria-hidden>
          ↳
        </span>
        <span className={`hlg-subgraph__name${target ? '' : ' hlg-subgraph__name--none'}`}>{target || 'no graph'}</span>
        <Tooltip title={target ? `Open ${target}` : 'No graph to open'}>
          <span>
            <IconButton size="small" className="nodrag nopan hlg-subgraph__open" aria-label={`Open graph ${target}`} disabled={status === 'none' || status === 'missing'} onClick={open} onDoubleClick={(e) => e.stopPropagation()}>
              <OpenInNew sx={{ fontSize: 14 }} />
            </IconButton>
          </span>
        </Tooltip>
      </div>
      {status !== 'ok' && (
        <div className="hlg-subgraph__warning" role="note">
          <span>{SUBGRAPH_MESSAGES[status]}</span>
          {status === 'mismatch' && (
            <button
              type="button"
              className="hlg-link nodrag nopan"
              onClick={(e) => {
                e.stopPropagation();
                syncSubgraph(graph, node.id);
              }}
              onDoubleClick={(e) => e.stopPropagation()}
            >
              <SyncOutlined sx={{ fontSize: 13 }} /> Sync ports
            </button>
          )}
        </div>
      )}
    </>
  );
}

/** Header, (subgraph target,) ports and action of a node — shared by every boxed node look. */
export function NodeBody({ graph, id, selected, variant }: { graph: string; id: string; selected: boolean; variant: NodeVariant }) {
  const node = useGraphNode(graph, id);
  const def = useNodeTypeDef(node?.type ?? '');
  const known = useTypeKnown(node?.type ?? '');
  const problems = useNodeProblems(graph, id);
  const connected = useConnectedHandles(graph, id);
  const custom = useCustomPorts(graph, id);
  const editing = useEditorUi((s) => s.editing === id);
  const pulse = useEditorUi((s) => s.pulse === id);
  const fileDrop = useEditorUi((s) => s.fileDrop === id);
  const { ui } = useGraphEditor();
  usePortLayoutSync(id, node);
  if (!node) return null;

  const color = nodeTypeColor(node.type, def, known);
  const startEdit = () => ui.setState({ editing: id });
  const stopEdit = () => ui.setState((s) => (s.editing === id ? { editing: null } : s));
  const label = node.label?.trim();
  const title = variant === 'output' ? label || 'App' : label || node.id;
  const subtitle = variant === 'output' ? (label ? `App · ${node.id}` : node.id) : label ? `${node.id} · ${node.type}` : node.type;

  const onDoubleClick = (e: MouseEvent) => {
    if (e.target instanceof Element && e.target.closest('.react-flow__handle, button, textarea')) return;
    e.stopPropagation();
    if (variant === 'subgraph') openNodeTarget(graph, id);
    else startEdit();
  };

  const classes = ['hlg-node', `hlg-node--${variant}`, known ? '' : 'hlg-node--unknown', selected ? 'hlg-node--selected' : '', pulse ? 'hlg-pulse' : '', fileDrop ? 'hlg-file-drop' : ''].filter(Boolean).join(' ');
  const chip = variant === 'output' ? <span className="hlg-chip hlg-chip--app">APP</span> : variant === 'freeform' ? <span className="hlg-chip">freeform</span> : null;

  return (
    <div className={classes} style={colorVars(color)} onDoubleClick={onDoubleClick} data-node-id={id}>
      <NodeHeader
        title={title}
        subtitle={known ? subtitle : `${node.type} · unknown type`}
        type={node.type}
        def={def}
        problems={problems}
        extra={
          chip || node.attachments?.length ? (
            <>
              {chip}
              <AttachmentBadge graph={graph} nodeId={id} attachments={node.attachments} />
            </>
          ) : undefined
        }
      />
      {variant === 'subgraph' && <SubgraphTarget graph={graph} node={node} />}
      <PortRows node={node} def={def} connected={connected} custom={custom} plus={acceptsCustomPorts(node.type)} />
      {editing ? (
        <InlineActionEditor nodeId={id} initial={node.action} onDone={stopEdit} />
      ) : (
        <ActionPreview
          text={node.action}
          placeholder={variant === 'output' ? 'Describe the whole app: what it is, its mood, layout, colours…' : undefined}
          onEdit={startEdit}
        />
      )}
      <NodeAttachments graph={graph} nodeId={id} attachments={node.attachments} />
    </div>
  );
}

/** Node props that matter for rendering (positions change every drag frame and are ignored). */
export function sameNodeProps(a: NodeProps<HlgFlowNode>, b: NodeProps<HlgFlowNode>): boolean {
  return a.id === b.id && a.data === b.data && a.selected === b.selected;
}

/** xyflow node component of ordinary nodes. */
export const HlgNode = memo(function HlgNode({ data, selected }: NodeProps<HlgFlowNode>) {
  return <NodeBody graph={data.graph} id={data.nodeId} selected={!!selected} variant="standard" />;
}, sameNodeProps);

/** xyflow node component of the `output` (App) node. */
export const OutputNode = memo(function OutputNode({ data, selected }: NodeProps<HlgFlowNode>) {
  return <NodeBody graph={data.graph} id={data.nodeId} selected={!!selected} variant="output" />;
}, sameNodeProps);

/** xyflow node component of `subgraph` nodes. */
export const SubgraphNode = memo(function SubgraphNode({ data, selected }: NodeProps<HlgFlowNode>) {
  return <NodeBody graph={data.graph} id={data.nodeId} selected={!!selected} variant="subgraph" />;
}, sameNodeProps);

/** xyflow node component of `freeform` nodes. */
export const FreeformNode = memo(function FreeformNode({ data, selected }: NodeProps<HlgFlowNode>) {
  return <NodeBody graph={data.graph} id={data.nodeId} selected={!!selected} variant="freeform" />;
}, sameNodeProps);
