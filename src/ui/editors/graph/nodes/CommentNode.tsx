/**
 * `comment` nodes (spec §7.3): a resizable sticky note; the action is the note text (markdown),
 * no ports. Double-click edits the text in place.
 *
 * *(M3, spec §12)* A comment with an image or sketch attachment is "a sticky with a screenshot": the
 * image fills the note (fitted, the note stays resizable) and the text becomes its caption.
 */
import { memo } from 'react';
import { NodeResizer, type NodeProps } from '@xyflow/react';
import { Markdown } from '../../../components/Markdown';
import { COMMENT_MIN_SIZE, type VgFlowNode } from '../convert';
import { useEditorUi, useGraphEditor } from '../editorContext';
import { useGraphNode, useNodeProblems } from './hooks';
import { canvasAttachmentView } from '../attachmentsView';
import { AttachmentBadge, AttachmentImage, AudioRow } from './Attachments';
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
  const fileDrop = useEditorUi((s) => s.fileDrop === id);
  const { ui } = useGraphEditor();
  if (!node) return null;
  const text = node.action;
  const stopEdit = () => ui.setState((s) => (s.editing === id ? { editing: null } : s));
  const view = canvasAttachmentView(node.attachments);
  const image = view.visual;
  const classes = ['vg-comment', selected ? 'vg-comment--selected' : '', pulse ? 'vg-pulse' : '', image ? 'vg-comment--image' : '', fileDrop ? 'vg-file-drop' : ''].filter(Boolean).join(' ');
  return (
    <>
      <NodeResizer isVisible={!!selected && !editing} minWidth={COMMENT_MIN_SIZE.width} minHeight={COMMENT_MIN_SIZE.height} lineClassName="vg-resize-line" handleClassName="vg-resize-handle" />
      <div
        className={classes}
        data-node-id={id}
        onDoubleClick={(e) => {
          e.stopPropagation();
          ui.setState({ editing: id });
        }}
      >
        <span className="vg-comment__badge">
          <AttachmentBadge graph={graph} nodeId={id} attachments={node.attachments} />
          <ProblemsBadge problems={problems} />
        </span>
        {image && <AttachmentImage graph={graph} nodeId={id} attachment={image} variant="sticky" />}
        {editing ? (
          <InlineActionEditor nodeId={id} initial={text} onDone={stopEdit} className="vg-comment__editor" placeholder="Write a note (markdown)…" />
        ) : text.trim() === '' ? (
          image ? null : <div className="vg-comment__text vg-comment__text--empty">{COMMENT_PLACEHOLDER}</div>
        ) : (
          <div className={image ? 'vg-comment__text vg-comment__caption' : 'vg-comment__text'}>
            <Markdown sx={{ fontSize: 12.5, lineHeight: 1.5, color: 'inherit' }}>{text}</Markdown>
          </div>
        )}
        {view.audios.length > 0 && !editing && (
          <div className="vg-comment__audio">
            {view.audios.map((a, i) => (
              <AudioRow key={`${i}:${a.name}`} graph={graph} nodeId={id} attachment={a} />
            ))}
          </div>
        )}
      </div>
    </>
  );
}, sameNodeProps);
