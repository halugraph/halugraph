/**
 * `graph-input` / `graph-output` nodes (spec §7.3): pill shaped, showing the port name that becomes
 * the graph's input / output when it is used as a subgraph. Double-click edits the name in place.
 * Hand-edited nodes with extra ports fall back to the standard node look.
 */
import { memo, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import LoginIcon from '@mui/icons-material/Login';
import LogoutIcon from '@mui/icons-material/Logout';
import type { NodeProps } from '@xyflow/react';
import { useBeforeSave } from '../../../state/useBeforeSave';
import { renamePortOf } from '../actions';
import { nodeTypeColor } from '../colors';
import type { HlgFlowNode } from '../convert';
import { useEditorUi, useGraphEditor } from '../editorContext';
import { handleId } from '../handles';
import { useConnectedHandles, useGraphNode, useNodeProblems, useNodeTypeDef } from './hooks';
import { AttachmentBadge } from './Attachments';
import { PortHandle, ProblemsBadge, colorVars } from './parts';
import { NodeBody, sameNodeProps } from './HlgNode';

function PortNameEditor({ initial, onCommit, onCancel }: { initial: string; onCommit: (name: string) => void; onCancel: () => void }) {
  const [value, setValue] = useState(initial);
  const ref = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  useLayoutEffect(() => {
    ref.current?.focus({ preventScroll: true });
    ref.current?.select();
  }, []);
  const commit = () => {
    if (done.current) return;
    done.current = true;
    onCommit(value);
  };
  useBeforeSave(commit); // Save / Compile while typing: the typed name counts
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    e.stopPropagation();
    if (e.key === 'Enter') {
      e.preventDefault();
      commit();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      done.current = true;
      onCancel();
    }
  };
  return (
    <input
      ref={ref}
      className="hlg-io__input nodrag nopan"
      value={value}
      size={Math.max(4, value.length + 1)}
      aria-label="Port name"
      onChange={(e) => setValue(e.target.value)}
      onKeyDown={onKeyDown}
      onBlur={commit}
      onPointerDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
    />
  );
}

function IoBody({ graph, id, selected, side }: { graph: string; id: string; selected: boolean; side: 'input' | 'output' }) {
  const node = useGraphNode(graph, id);
  const def = useNodeTypeDef(graph, node?.type ?? '');
  const problems = useNodeProblems(graph, id);
  const connected = useConnectedHandles(graph, id);
  const editing = useEditorUi((s) => s.editingPort === id);
  const pulse = useEditorUi((s) => s.pulse === id);
  const fileDrop = useEditorUi((s) => s.fileDrop === id);
  const { ui, focusCanvas } = useGraphEditor();
  if (!node) return null;
  // graph-input has one OUTPUT port (feeds the graph), graph-output one INPUT port.
  const portSide = side === 'input' ? 'output' : 'input';
  const ports = portSide === 'output' ? node.outputs : node.inputs;
  const otherSide = portSide === 'output' ? node.inputs : node.outputs;
  if (ports.length !== 1 || otherSide.length !== 0) return <NodeBody graph={graph} id={id} selected={selected} variant="standard" />;
  const port = ports[0];
  const color = nodeTypeColor(node.type, def, true);
  const stop = () => {
    ui.setState((s) => (s.editingPort === id ? { editingPort: null } : s));
    focusCanvas();
  };
  const Icon = side === 'input' ? LoginIcon : LogoutIcon;
  const wired = connected.has(handleId(portSide, 0));
  return (
    <div
      className={`hlg-io hlg-io--${side}${selected ? ' hlg-io--selected' : ''}${pulse ? ' hlg-pulse' : ''}${fileDrop ? ' hlg-file-drop' : ''}`}
      style={colorVars(color)}
      data-node-id={id}
      title={side === 'input' ? 'Graph input — double-click to rename' : 'Graph output — double-click to rename'}
      onDoubleClick={(e) => {
        if (e.target instanceof Element && e.target.closest('.react-flow__handle')) return;
        e.stopPropagation();
        ui.setState({ editingPort: id });
      }}
    >
      {portSide === 'input' && <PortHandle side="input" index={0} connected={wired} name={port.name} />}
      <Icon className="hlg-io__icon" />
      {editing ? (
        <PortNameEditor
          initial={port.name}
          onCommit={(name) => {
            if (name.trim() !== port.name) renamePortOf(graph, { node: id, side: portSide, index: 0 }, name);
            stop();
          }}
          onCancel={stop}
        />
      ) : (
        <span className={`hlg-io__name${port.name.trim() ? '' : ' hlg-io__name--empty'}`}>{port.name.trim() || node.label?.trim() || node.id}</span>
      )}
      <AttachmentBadge graph={graph} nodeId={id} attachments={node.attachments} />
      <ProblemsBadge problems={problems} />
      {portSide === 'output' && <PortHandle side="output" index={0} connected={wired} name={port.name} />}
    </div>
  );
}

/** xyflow node component of `graph-input` nodes. */
export const GraphInputNode = memo(function GraphInputNode({ data, selected }: NodeProps<HlgFlowNode>) {
  return <IoBody graph={data.graph} id={data.nodeId} selected={!!selected} side="input" />;
}, sameNodeProps);

/** xyflow node component of `graph-output` nodes. */
export const GraphOutputNode = memo(function GraphOutputNode({ data, selected }: NodeProps<HlgFlowNode>) {
  return <IoBody graph={data.graph} id={data.nodeId} selected={!!selected} side="output" />;
}, sameNodeProps);
