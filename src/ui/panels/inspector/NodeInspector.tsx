/**
 * Inspector for one selected node: header, id / label, the action editor (the main thing artists
 * write), its attachments (sketches, screenshots, sounds — Ctrl+V anywhere in here attaches pasted
 * images / files), type-specific fields (the status and links of an idea, freeform definition, subgraph target, graph port name), the ports
 * editors, the node type summary and "Ask the agent".
 *
 * Local state (drafts, the question for the agent, focus requests) belongs to one node: it is reset
 * when another node is selected, but kept when the node is renamed here (the id field keeps focus).
 * The action editor's Write / Preview mode is kept across nodes.
 */
import { Fragment, useMemo, useRef, useState } from 'react';
import { Box } from '@mui/material';
import {
  COMMENT_TYPE,
  FREEFORM_TYPE,
  GRAPH_INPUT_TYPE,
  GRAPH_OUTPUT_TYPE,
  OUTPUT_TYPE,
  SUBGRAPH_TYPE,
  isMapNode,
  removeNodes,
  renameNode,
  updateNode,
  type GraphDoc,
  type GraphNode,
  type NodeTypeDef,
} from '../../../shared';
import { nodeColor } from '../../editors/graph/colors';
import { typeDefIn } from '../../state/mapRules';
import { useStore } from '../../state/store';
import { ActionEditor } from './ActionEditor';
import { AttachmentsSection, useAttachmentPaste } from './AttachmentsSection';
import { AskAgent } from './AskAgent';
import { CommitField, LiveField } from './fields';
import { focusAfterDelete, focusInput, useFieldFocus } from './focus';
import { FreeformFields } from './FreeformFields';
import { GraphPortField } from './GraphPortField';
import { IdeaFields } from './IdeaFields';
import { actionPlaceholder, checkNodeId, sameIgnoringLayout, structureKey } from './model';
import { NodeHeader } from './NodeHeader';
import { PortsEditor } from './PortsEditor';
import { useScopedProblems } from './problems';
import { SubgraphFields } from './SubgraphFields';
import { TypeSummary } from './TypeSummary';

const ACTION_HINTS: Record<string, string> = {
  [OUTPUT_TYPE]: 'The App node’s action describes the whole app — what it is for, how it looks and feels.',
  [FREEFORM_TYPE]: 'What this instance does. The definition below says what kind of node it is.',
  [SUBGRAPH_TYPE]: 'Anything specific about this instance, beyond what its graph does.',
  [GRAPH_INPUT_TYPE]: 'What this input means for users of the graph (becomes the port’s description).',
  [GRAPH_OUTPUT_TYPE]: 'What this output delivers to users of the graph (becomes the port’s description).',
};
const IDEA_HINT = 'An idea, a question or a decision, and why. Nothing here is compiled.';
const IDEA_PLACEHOLDER = 'e.g. “The echo should sound like tape, because the synth is already clean.”';
const DEFAULT_HINT = 'What should this node do? Plain words — the agent turns them into code.';

function graphDoc(graphs: Record<string, { doc: GraphDoc }>, name: string): GraphDoc | undefined {
  return Object.hasOwn(graphs, name) ? graphs[name].doc : undefined;
}

/**
 * The node, stable across layout-only changes: dragging nodes on the canvas edits the graph on every
 * pointer move, and the Inspector should not re-render (and re-measure its text areas) for that.
 */
function useInspectedNode(graph: string, nodeId: string): GraphNode | undefined {
  const last = useRef<GraphNode | undefined>(undefined);
  const node = useStore((s) => {
    const next = graphDoc(s.graphs, graph)?.nodes.find((n) => n.id === nodeId);
    const prev = last.current;
    return next && prev && prev.id === next.id && sameIgnoringLayout(prev, next) ? prev : next;
  });
  last.current = node;
  return node;
}

/** The Subgraph section shows the port mismatch with its fix, so the header does not repeat it. */
const HEADER_SKIPS = ['subgraph-port-mismatch'];

/**
 * A number that changes when another node is shown, but not when the shown node was renamed by the
 * Inspector itself (`renamed` records that rename) — the key of the per-node local state.
 */
function useNodeSession(nodeId: string, renamed: { current: { from: string; to: string } | null }): number {
  const [session, setSession] = useState({ id: nodeId, n: 0 });
  if (session.id === nodeId) return session.n;
  const r = renamed.current;
  const n = r !== null && r.from === session.id && r.to === nodeId ? session.n : session.n + 1;
  setSession({ id: nodeId, n });
  return n;
}

/** Inspector body for a single node. */
export function NodeInspector({ graph, nodeId }: { graph: string; nodeId: string }) {
  const node = useInspectedNode(graph, nodeId);
  const renamed = useRef<{ from: string; to: string } | null>(null);
  const session = useNodeSession(nodeId, renamed);
  // The rest of the graph matters only through its structure (wire peers, interface names).
  const structure = useStore((s) => {
    const d = graphDoc(s.graphs, graph);
    return d ? structureKey(d) : '';
  });
  // Re-read the doc when the structure or the node changes (`structure` / `node` are the triggers).
  const doc = useMemo(() => graphDoc(useStore.getState().graphs, graph), [graph, structure, node]);
  const type = node?.type ?? '';
  const def = useStore((s): NodeTypeDef | undefined => typeDefIn(s, graphDoc(s.graphs, graph), type));
  const problems = useScopedProblems(graph, nodeId, HEADER_SKIPS);
  const idRef = useRef<HTMLInputElement | null>(null);
  const labelRef = useRef<HTMLInputElement | HTMLTextAreaElement | null>(null);
  useFieldFocus('id', () => focusInput(idRef.current, 'select'), node !== undefined);
  useFieldFocus('label', () => focusInput(labelRef.current, 'select'), node !== undefined);
  const onPaste = useAttachmentPaste(graph, nodeId);

  if (!doc || !node) return null;

  const update = (patch: Parameters<typeof updateNode>[2], coalesce: string) =>
    useStore.getState().updateGraph(graph, (g) => updateNode(g, node.id, patch), { coalesce });

  const checkId = (text: string) => checkNodeId(text, graphDoc(useStore.getState().graphs, graph) ?? doc, node.id);
  const validateId = (text: string) => {
    const check = checkId(text);
    return check.ok ? null : check.message;
  };
  const suggestId = (text: string) => {
    const check = checkId(text);
    return check.ok ? null : (check.suggestion ?? null);
  };
  const rename = (text: string) => {
    const store = useStore.getState();
    const current = graphDoc(store.graphs, graph);
    if (!current) return;
    const check = checkNodeId(text, current, node.id);
    if (!check.ok || check.id === node.id) return;
    renamed.current = { from: node.id, to: check.id };
    store.updateGraph(graph, (g) => renameNode(g, node.id, check.id));
    const sel = useStore.getState().selection;
    if (sel.graph === graph) useStore.getState().setSelection({ nodes: sel.nodes.map((n) => (n === node.id ? check.id : n)) });
  };
  const remove = () => {
    useStore.getState().updateGraph(graph, (g) => removeNodes(g, [node.id]));
    useStore.getState().setSelection({ nodes: [], edges: [] });
    focusAfterDelete(graph);
  };

  const isComment = node.type === COMMENT_TYPE;
  const isGraphPort = node.type === GRAPH_INPUT_TYPE || node.type === GRAPH_OUTPUT_TYPE;
  const isIdea = isMapNode(doc, node);
  const color = nodeColor(doc, node, def);

  return (
    <Box data-testid="node-inspector" data-node={node.id} onPaste={onPaste}>
      <NodeHeader graph={graph} node={node} def={def} problems={problems} onDelete={remove} />
      <Box sx={{ px: 1.5, pb: 0.5 }}>
        <CommitField
          key={session}
          label="Id"
          value={node.id}
          mono
          field="id"
          inputRef={idRef}
          validate={validateId}
          suggest={suggestId}
          onCommit={rename}
        />
        <LiveField
          label="Label"
          value={node.label ?? ''}
          placeholder={node.id}
          field="label"
          inputRef={labelRef}
          onChange={(text) => update({ label: text === '' ? undefined : text }, `label:${node.id}`)}
        />
      </Box>
      <ActionEditor
        label={isComment ? 'Note' : isIdea ? 'Thought' : 'Action'}
        hint={isComment ? 'A sticky note on the canvas — the compiler ignores it.' : isIdea ? IDEA_HINT : Object.hasOwn(ACTION_HINTS, node.type) ? ACTION_HINTS[node.type] : DEFAULT_HINT}
        placeholder={isIdea ? IDEA_PLACEHOLDER : actionPlaceholder(node.type)}
        value={node.action}
        onChange={(text) => update({ action: text }, `action:${node.id}`)}
      />
      <Fragment key={session}>
        <AttachmentsSection graph={graph} node={node} def={def} />
        {isIdea && <IdeaFields graph={graph} node={node} />}
        {node.type === FREEFORM_TYPE && <FreeformFields graph={graph} node={node} />}
        {node.type === SUBGRAPH_TYPE && <SubgraphFields graph={graph} node={node} />}
        {isGraphPort && <GraphPortField graph={graph} doc={doc} node={node} />}
        {!isComment && !isGraphPort && (
          <>
            <PortsEditor
              graph={graph}
              doc={doc}
              node={node}
              side="input"
              specs={def?.inputs}
              color={color}
              editable={node.type !== SUBGRAPH_TYPE && !isIdea}
              note={node.type === SUBGRAPH_TYPE ? 'Mirrors the graph’s graph-input nodes — edit them there.' : undefined}
            />
            <PortsEditor
              graph={graph}
              doc={doc}
              node={node}
              side="output"
              specs={def?.outputs}
              color={color}
              editable={node.type !== SUBGRAPH_TYPE && !isIdea}
              note={node.type === SUBGRAPH_TYPE ? 'Mirrors the graph’s graph-output nodes — edit them there.' : undefined}
            />
          </>
        )}
        {!isComment && !isIdea && <TypeSummary type={node.type} def={def} />}
        {!isComment && <AskAgent graph={graph} nodeId={node.id} />}
      </Fragment>
    </Box>
  );
}
