/**
 * Subgraph node settings: the target graph (all graphs of the same kind, map or not, except the current one, grouped by folder,
 * plus "New graph…"), a port mismatch warning with "Sync ports", and "Open graph".
 */
import { useId } from 'react';
import { Alert, Box, Button, ListSubheader, MenuItem, Select, Typography } from '@mui/material';
import AddIcon from '@mui/icons-material/Add';
import OpenInNewIcon from '@mui/icons-material/OpenInNew';
import SyncIcon from '@mui/icons-material/Sync';
import { useShallow } from 'zustand/react/shallow';
import { graphInterface, isMap, isValidEntityName, sanitizeNodeIdBase, syncSubgraphPorts, updateNode, type GraphDoc, type GraphNode } from '../../../shared';
import { normalizeEntityInput, suggestName } from '../../commands/builtin';
import { newNameProblem } from '../../state/newName';
import { graphIsMap } from '../../state/mapRules';
import { useStore } from '../../state/store';
import { notify, showDialog } from '../../state/ui';
import { workbench } from '../../state/workbench';
import { monoFont } from '../../theme';
import { openNodeTarget } from '../../editors/graph/actions';
import { FieldRow } from './fields';
import { graphFolder, graphOptions, newSubgraphDoc, subgraphMismatch } from './model';
import { Section } from './Section';

/** Sentinel value of the "New graph…" option (not a valid graph name). */
export const NEW_GRAPH_OPTION = '\u0000new';

function docOf(graphs: Record<string, { doc: GraphDoc }>, name: string | undefined): GraphDoc | undefined {
  return name !== undefined && Object.hasOwn(graphs, name) ? graphs[name].doc : undefined;
}

/** Point a subgraph node at `target` and mirror its interface (one undo step). */
export function setSubgraphTarget(graph: string, nodeId: string, target: string): void {
  const targetDoc = docOf(useStore.getState().graphs, target);
  useStore.getState().updateGraph(graph, (g) => {
    const pointed = updateNode(g, nodeId, { graph: target });
    return targetDoc ? syncSubgraphPorts(pointed, nodeId, graphInterface(targetDoc)) : pointed;
  });
}

/** Why `name` can't be the new graph (null when it can). */
function newGraphProblem(name: string): string | null {
  if (Object.hasOwn(useStore.getState().graphs, name)) return `A graph named “${name}” already exists — pick it from the list instead.`;
  const taken = newNameProblem('graph', name); // also names / folders that differ only in letter case
  if (taken) return taken;
  if (!isValidEntityName(name)) return `“${name}” is not a valid graph name. Use letters, digits, _, - and . (and / for folders).`;
  return null;
}

/**
 * "New graph…": ask for a name (again, saying why, until it is usable or cancelled), create a graph
 * with one graph-input and one graph-output node, point the node at it and open it. Resolves with the
 * new graph's name (null when cancelled / failed).
 */
export async function createGraphForSubgraph(graph: string, node: GraphNode): Promise<string | null> {
  const inMap = graphIsMap(useStore.getState(), graph);
  const folder = graphFolder(graph);
  const base = `${folder ? `${folder}/` : ''}${sanitizeNodeIdBase(node.label?.trim() || node.id)}`;
  let suggestion = suggestName(base, Object.keys(useStore.getState().graphs));
  let problem: string | null = null;
  for (;;) {
    const res = await showDialog({
      title: 'New graph',
      markdown:
        (inMap
          ? `Create a map for subgraph node \`${node.id}\`. It starts empty. `
          : `Create a graph for subgraph node \`${node.id}\`. It starts with one **graph input** and one **graph output** — add more to give it more ports. `) +
        'Letters, digits, `_`, `-` and `.`; use `/` for folders.' +
        (problem ? `\n\n**${problem}**` : ''),
      actions: ['Cancel', 'Create'],
      input: { default: suggestion, placeholder: suggestion },
    });
    if (res.action !== 'Create') return null;
    const name = normalizeEntityInput(res.text ?? '');
    if (name === '') return null;
    problem = newGraphProblem(name);
    suggestion = name;
    if (problem === null) break;
  }
  const name = suggestion;
  if (!useStore.getState().createGraph(name, newSubgraphDoc(inMap))) {
    notify(`Could not create the graph “${name}”.`, 'error', { title: 'New graph' });
    return null;
  }
  setSubgraphTarget(graph, node.id, name);
  workbench.openGraph(name);
  return name;
}

/**
 * A folder header of the target list. MUI's Select turns every child into an option (role, click and
 * key handlers are injected by cloning): this wrapper drops them, so the header is shown but can't be
 * chosen or focused, and assistive tech does not announce it as an option.
 */
function FolderHeader({ folder }: { folder: string }) {
  return (
    <ListSubheader role="presentation" sx={{ lineHeight: '26px', fontSize: 11, bgcolor: 'hlg.widget' }}>
      {folder}/
    </ListSubheader>
  );
}

/** Subgraph section of the Inspector. */
export function SubgraphFields({ graph, node }: { graph: string; node: GraphNode }) {
  const inMap = useStore((s) => graphIsMap(s, graph));
  // (maps) a map contains maps, any other graph contains graphs that are not maps
  const names = useStore(useShallow((s) => Object.keys(s.graphs).filter((g) => isMap(s.graphs[g].doc) === inMap)));
  const target = node.graph;
  const targetDoc = useStore((s) => docOf(s.graphs, target));
  const selectId = useId();
  const groups = graphOptions(names, graph);
  const otherKind = targetDoc !== undefined && target !== graph && isMap(targetDoc) !== inMap;
  const known = !otherKind && target !== undefined && target !== '' && targetDoc !== undefined && target !== graph;
  const mismatch = known && targetDoc ? subgraphMismatch(node, graphInterface(targetDoc)) : null;
  const iface = targetDoc ? graphInterface(targetDoc) : null;

  const onSelect = (value: string) => {
    if (value === NEW_GRAPH_OPTION) void createGraphForSubgraph(graph, node);
    else if (value !== target) setSubgraphTarget(graph, node.id, value);
  };
  const sync = () => {
    if (!targetDoc) return;
    useStore.getState().updateGraph(graph, (g) => syncSubgraphPorts(g, node.id, graphInterface(targetDoc)));
  };

  const items = groups.flatMap((grp) => [
    ...(grp.folder ? [<FolderHeader key={`h:${grp.folder}`} folder={grp.folder} />] : []),
    ...grp.graphs.map((g) => (
      // named with the full graph name: the short text relies on the folder header above it
      <MenuItem key={g} value={g} aria-label={g} sx={{ fontFamily: monoFont, fontSize: 12.5, pl: grp.folder ? 2.5 : 1.25 }}>
        {grp.folder ? g.slice(grp.folder.length + 1) : g}
      </MenuItem>
    )),
  ]);

  return (
    <Section id="subgraph" title="Subgraph">
      <FieldRow label="Graph" htmlFor={selectId}>
        <Select
          id={selectId}
          fullWidth
          size="small"
          value={target ?? ''}
          displayEmpty
          onChange={(e) => onSelect(String(e.target.value))}
          inputProps={{ 'aria-label': 'Target graph' }}
          renderValue={(v) =>
            v === '' ? (
              <Box component="span" sx={{ color: 'text.secondary', fontStyle: 'italic' }}>
                Choose a graph…
              </Box>
            ) : (
              <Box component="span" sx={{ fontFamily: monoFont, fontSize: 12.5 }}>
                {v}
              </Box>
            )
          }
          sx={{ '& .MuiSelect-select': { py: '4px' } }}
          MenuProps={{ slotProps: { paper: { sx: { maxHeight: 360 } } } }}
        >
          {target !== undefined && target !== '' && !groups.some((g) => g.graphs.includes(target)) && (
            <MenuItem value={target} sx={{ fontFamily: monoFont, fontSize: 12.5, color: 'error.main' }}>
              {target} {target === graph ? '(this graph)' : otherKind ? (inMap ? '(not a map)' : '(a map)') : '(missing)'}
            </MenuItem>
          )}
          {items}
          {items.length === 0 && (
            <MenuItem disabled sx={{ fontSize: 12.5 }}>
              No other graphs yet
            </MenuItem>
          )}
          <MenuItem value={NEW_GRAPH_OPTION} sx={{ borderTop: 1, borderColor: 'hlg.border', mt: 0.5, fontSize: 12.5, gap: 0.75 }}>
            <AddIcon sx={{ fontSize: 16 }} />
            New graph…
          </MenuItem>
        </Select>
      </FieldRow>

      {target === graph && (
        <Alert severity="error" sx={{ mt: 0.5, py: 0 }}>
          A graph can’t contain itself — pick another graph.
        </Alert>
      )}
      {otherKind && (
        <Alert severity="error" sx={{ mt: 0.5, py: 0 }}>
          {inMap ? 'A map can only contain other maps.' : 'A map is never compiled, so it cannot be part of this graph.'}
        </Alert>
      )}
      {target !== undefined && target !== '' && target !== graph && !targetDoc && (
        <Alert severity="error" sx={{ mt: 0.5, py: 0 }}>
          There is no graph named <code>{target}</code>.
        </Alert>
      )}
      {(target === undefined || target === '') && (
        <Typography variant="caption" component="div" sx={{ color: 'text.secondary', mt: 0.25 }}>
          Pick the graph this node runs. Its graph-input / graph-output nodes become this node’s ports.
        </Typography>
      )}
      {known && iface && (
        <Typography variant="caption" component="div" sx={{ color: 'text.secondary', mt: 0.25, lineHeight: 1.45 }} data-testid="subgraph-interface">
          In: {iface.inputs.map((p) => p.name).join(', ') || '—'} · Out: {iface.outputs.map((p) => p.name).join(', ') || '—'}
        </Typography>
      )}
      {mismatch && (
        <Alert severity="warning" sx={{ mt: 1, py: 0.25 }} data-testid="subgraph-mismatch">
          Ports don’t match <code>{target}</code>
          {mismatch.reordered
            ? ' (different order).'
            : `${mismatch.missing.length ? ` — missing ${mismatch.missing.map((n) => n || '·').join(', ')}` : ''}${
                mismatch.extra.length ? `${mismatch.missing.length ? ';' : ' —'} extra ${mismatch.extra.map((n) => n || '·').join(', ')}` : ''
              }.`}
          <Box sx={{ mt: 0.75 }}>
            <Button size="small" variant="outlined" color="inherit" startIcon={<SyncIcon />} onClick={sync}>
              Sync ports
            </Button>
          </Box>
        </Alert>
      )}
      <Box sx={{ display: 'flex', gap: 1, mt: 1 }}>
        <Button variant="outlined" size="small" startIcon={<OpenInNewIcon />} disabled={!known} onClick={() => openNodeTarget(graph, node.id)}>
          Open graph
        </Button>
      </Box>
    </Section>
  );
}
