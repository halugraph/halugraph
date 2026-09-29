/**
 * `comment` nodes (spec §7.3): a resizable sticky note; the action is the note text (markdown),
 * no ports. Double-click edits the text in place.
 */
import { memo } from 'react';
import { NodeResizer, type NodeProps } from '@xyflow/react';
import { Markdown } from '../../../components/Markdown';
import { COMMENT_MIN_SIZE, type VgFlowNode } from '../convert';
import { useEditorUi, useGraphEditor } from '../editorContext';
import { useGraphNode, useNodeProblems } from './hooks';
import { InlineActionEditor, ProblemsBadge } from './parts';
import { sameNodeProps } from './VgNode';

export const COMMENT_PLACEHOLDER = 'Double-click to write a note…';

/** xyflow node component of `comment` nodes. */
export const CommentNode = memo(function CommentNode({ data, selected }: NodeProps<VgFlowNode>) {
  const { graph, nodeId: id } = data;
  const node = useGraphNode(graph, id);
  const problems = useNodeProblems(graph, id);
  const editing = useEditorUi((s) => s.editing === id);
  const pulse = useEditorUi((s) => s.pulse === id);
  const { ui } = useGraphEditor();
  if (!node) return null;
  const text = node.action;
  const stopEdit = () => ui.setState((s) => (s.editing === id ? { editing: null } : s));
  return (
    <>
      <NodeResizer isVisible={!!selected && !editing} minWidth={COMMENT_MIN_SIZE.width} minHeight={COMMENT_MIN_SIZE.height} lineClassName="vg-resize-line" handleClassName="vg-resize-handle" />
      <div
        className={`vg-comment${selected ? ' vg-comment--selected' : ''}${pulse ? ' vg-pulse' : ''}`}
        data-node-id={id}
        onDoubleClick={(e) => {
          e.stopPropagation();
          ui.setState({ editing: id });
        }}
      >
        <span className="vg-comment__badge">
          <ProblemsBadge problems={problems} />
        </span>
        {editing ? (
          <InlineActionEditor nodeId={id} initial={text} onDone={stopEdit} className="vg-comment__editor" placeholder="Write a note (markdown)…" />
        ) : text.trim() === '' ? (
          <div className="vg-comment__text vg-comment__text--empty">{COMMENT_PLACEHOLDER}</div>
        ) : (
          <div className="vg-comment__text">
            <Markdown sx={{ fontSize: 12.5, lineHeight: 1.5, color: 'inherit' }}>{text}</Markdown>
          </div>
        )}
      </div>
    </>
  );
}, sameNodeProps);
