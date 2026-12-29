/**
 * Inspector for several selected nodes: count, types summary, the nodes (click → select one),
 * align left / top, "Extract to subgraph" and Delete.
 */
import { useMemo, useState } from 'react';
import { Box, Button, ButtonBase, Chip, Tooltip, Typography } from '@mui/material';
import AccountTreeOutlined from '@mui/icons-material/AccountTreeOutlined';
import AlignHorizontalLeftIcon from '@mui/icons-material/AlignHorizontalLeft';
import AlignVerticalTopIcon from '@mui/icons-material/AlignVerticalTop';
import DeleteOutlined from '@mui/icons-material/DeleteOutlined';
import { moveNodes, removeNodes } from '../../../shared';
import { getCommand, isCommandEnabled, runCommand } from '../../commands/registry';
import { NodeTypeIcon } from '../../components/NodeTypeIcon';
import { nodeTypeColor } from '../../editors/graph/colors';
import { extractSelectionToSubgraph } from '../../editors/graph/actions';
import { graphIsMap, typeDefIn } from '../../state/mapRules';
import { useStore } from '../../state/store';
import { notify } from '../../state/ui';
import { monoFont } from '../../theme';
import { focusAfterDelete, focusInspectorRoot } from './focus';
import { alignPositions, selectionKey, typeSummary } from './model';
import { Section } from './Section';

/**
 * Command ids the graph editor may register for Ctrl+G (extract the selection to a subgraph), in
 * order of preference. The graph editor registers its commands while at least one editor is mounted.
 */
export const EXTRACT_COMMAND_IDS = ['graph.extract', 'graph.extractSubgraph'] as const;

/** A long selection lists this many nodes until "Show all" (the counts above stay exact). */
export const MAX_LISTED = 50;

/** A selected node as the view shows it. */
interface Shown {
  id: string;
  type: string;
  label: string | null;
  placed: boolean;
}

/** Inspector body for a multiple selection. */
export function MultiInspector({ graph, nodeIds }: { graph: string; nodeIds: string[] }) {
  // Only what the view shows (ids, types, labels, placed or not): dragging the selection on the
  // canvas edits positions on every pointer move and must not re-render this list.
  const key = useStore((s) => (Object.hasOwn(s.graphs, graph) ? selectionKey(s.graphs[graph].doc, nodeIds) : null));
  const nodeTypes = useStore((s) => s.nodeTypes);
  const inMap = useStore((s) => graphIsMap(s, graph));
  const activeGraph = useStore((s) => s.activeGraph);
  const nodes = useMemo((): Shown[] => {
    if (key === null) return [];
    const parsed: unknown = JSON.parse(key);
    return (parsed as Array<[string, string, string | null, boolean]>).map(([id, type, label, placed]) => ({ id, type, label, placed }));
  }, [key]);
  const summary = useMemo(() => typeSummary(nodes), [nodes]);
  const [showAll, setShowAll] = useState(false);
  if (key === null) return null;
  const listed = showAll ? nodes : nodes.slice(0, MAX_LISTED);

  const positioned = nodes.filter((n) => n.placed).length;
  const defOf = (type: string) => typeDefIn({ nodeTypes }, inMap ? { kind: 'map', description: '', nodes: [] } : undefined, type);
  const align = (edge: 'left' | 'top') => useStore.getState().updateGraph(graph, (g) => moveNodes(g, alignPositions(g, nodeIds, edge)));
  const remove = () => {
    useStore.getState().updateGraph(graph, (g) => removeNodes(g, nodeIds));
    useStore.getState().setSelection({ nodes: [], edges: [] });
    focusAfterDelete(graph);
  };
  const extract = async () => {
    // Same flow as Ctrl+G when the graph editor of this graph is the active one.
    const cmd = graph === activeGraph ? EXTRACT_COMMAND_IDS.map((id) => getCommand(id)).find((c) => c && isCommandEnabled(c)) : undefined;
    if (cmd) {
      await runCommand(cmd.id);
      return;
    }
    // Otherwise the graph editor's own flow for this graph (it works on the selection of `graph`).
    try {
      await extractSelectionToSubgraph(graph);
    } catch (e) {
      notify(e instanceof Error ? e.message : String(e), 'error', { title: 'Extract to subgraph' });
    }
  };

  return (
    <Box data-testid="multi-inspector">
      <Box sx={{ px: 1.5, pt: 1.25, pb: 1 }}>
        <Typography component="h2" sx={{ fontSize: 14, fontWeight: 600 }}>
          {nodes.length} nodes selected
        </Typography>
        <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.5, mt: 0.75 }} aria-label="Types in the selection">
          {summary.map(({ type, count }) => (
            <Chip
              key={type}
              size="small"
              variant="outlined"
              label={`${count} × ${type}`}
              sx={{ fontFamily: monoFont, fontSize: 11, '&::before': { content: '""', width: 8, height: 8, borderRadius: '2px', ml: 0.75, bgcolor: nodeTypeColor(type, defOf(type)) } }}
            />
          ))}
        </Box>
      </Box>
      <Section id="multi-actions" title="Actions">
        <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.75 }}>
          <Tooltip title={positioned < 2 ? 'Needs at least two placed nodes' : 'Line up the left edges'}>
            <span>
              <Button variant="outlined" size="small" startIcon={<AlignHorizontalLeftIcon />} disabled={positioned < 2} onClick={() => align('left')}>
                Align left
              </Button>
            </span>
          </Tooltip>
          <Tooltip title={positioned < 2 ? 'Needs at least two placed nodes' : 'Line up the top edges'}>
            <span>
              <Button variant="outlined" size="small" startIcon={<AlignVerticalTopIcon />} disabled={positioned < 2} onClick={() => align('top')}>
                Align top
              </Button>
            </span>
          </Tooltip>
          <Button variant="outlined" size="small" startIcon={<AccountTreeOutlined />} onClick={() => void extract()}>
            Extract to subgraph…
          </Button>
          <Button variant="outlined" size="small" color="error" startIcon={<DeleteOutlined />} onClick={remove}>
            Delete {nodes.length} nodes
          </Button>
        </Box>
      </Section>
      <Section id="multi-nodes" title="Selected nodes" count={nodes.length}>
        <Box component="ul" sx={{ listStyle: 'none', m: 0, p: 0 }}>
          {listed.map((n) => {
            const def = defOf(n.type);
            return (
              <li key={n.id}>
                <ButtonBase
                  onClick={() => {
                    useStore.getState().setSelection({ graph, nodes: [n.id], edges: [] });
                    // this list goes away with the multiple selection: keep the keyboard in the panel
                    focusInspectorRoot();
                  }}
                  aria-label={`Select only ${n.id}`}
                  sx={{
                    width: '100%',
                    justifyContent: 'flex-start',
                    gap: 1,
                    px: 0.75,
                    minHeight: 26,
                    borderRadius: 1,
                    '&:hover, &.Mui-focusVisible': { bgcolor: 'action.hover' },
                  }}
                >
                  <NodeTypeIcon type={n.type} def={def} size={16} />
                  <Box component="span" sx={{ fontSize: 12.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {n.label?.trim() || n.id}
                  </Box>
                  <Box component="span" sx={{ ml: 'auto', fontFamily: monoFont, fontSize: 11, color: 'text.secondary', whiteSpace: 'nowrap' }}>
                    {n.type}
                  </Box>
                </ButtonBase>
              </li>
            );
          })}
        </Box>
        {listed.length < nodes.length && (
          <Button size="small" onClick={() => setShowAll(true)} sx={{ mt: 0.5, fontSize: 12 }}>
            Show all {nodes.length} nodes
          </Button>
        )}
      </Section>
    </Box>
  );
}
