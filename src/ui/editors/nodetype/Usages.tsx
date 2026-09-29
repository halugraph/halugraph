/**
 * Where a node type is used: graphs and the nodes of this type in them. Clicking a node reveals it
 * in its graph (workbench.revealNode); clicking a graph opens it.
 */
import { useMemo } from 'react';
import { Box, Chip, Link, Typography } from '@mui/material';
import HubOutlined from '@mui/icons-material/HubOutlined';
import { useStore } from '../../state/store';
import { workbench } from '../../state/workbench';
import { monoFont } from '../../theme';
import { nodeTypeUsages } from './model';

/** Number of nodes using `type` across all graphs (a primitive — cheap stable selector). */
export function useUsageCount(type: string): number {
  return useStore((s) => {
    let n = 0;
    for (const g of Object.values(s.graphs)) for (const node of g.doc.nodes) if (node.type === type) n++;
    return n;
  });
}

/** The usages list. */
export function Usages({ type, empty }: { type: string; empty?: React.ReactNode }) {
  const graphs = useStore((s) => s.graphs);
  const usages = useMemo(() => nodeTypeUsages(graphs, type), [graphs, type]);
  if (usages.length === 0) {
    return (
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, flexWrap: 'wrap' }}>
        <Typography variant="body2" color="text.secondary" sx={{ fontStyle: 'italic' }}>
          Not used in any graph yet.
        </Typography>
        {empty}
      </Box>
    );
  }
  return (
    <Box component="ul" aria-label="Usages" sx={{ listStyle: 'none', m: 0, p: 0, display: 'flex', flexDirection: 'column', gap: 1 }}>
      {usages.map((u) => (
        <Box component="li" key={u.graph} sx={{ display: 'flex', alignItems: 'flex-start', gap: 1.5, flexWrap: 'wrap' }}>
          <Link
            component="button"
            type="button"
            underline="hover"
            onClick={() => workbench.openGraph(u.graph)}
            aria-label={`Open graph ${u.graph}`}
            sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.5, fontSize: 12.5, color: 'text.primary', minWidth: 160, py: 0.25 }}
          >
            <HubOutlined sx={{ fontSize: 15, color: 'primary.main' }} />
            <Box component="span" sx={{ fontFamily: monoFont, fontSize: 12 }}>
              {u.graph}
            </Box>
          </Link>
          <Box sx={{ display: 'flex', gap: 0.5, flexWrap: 'wrap', flex: 1, minWidth: 0 }}>
            {u.nodes.map((n) => (
              <Chip
                key={n.id}
                label={n.label ? `${n.label} · ${n.id}` : n.id}
                onClick={() => workbench.revealNode(u.graph, n.id)}
                aria-label={`Reveal node ${n.id} in ${u.graph}`}
                variant="outlined"
                sx={{ fontFamily: monoFont, fontSize: 11.5, cursor: 'pointer' }}
              />
            ))}
          </Box>
        </Box>
      ))}
    </Box>
  );
}
