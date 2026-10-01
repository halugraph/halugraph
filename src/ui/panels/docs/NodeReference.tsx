/**
 * The generated "Node reference" page: every node type of the project (from the store, so it
 * includes the artist's own types and unsaved edits), grouped by category, with description, ports
 * and function. Names open the node type editor.
 */
import { memo, useMemo } from 'react';
import { Box, Chip, Link, Typography } from '@mui/material';
import { alpha } from '@mui/material/styles';
import { Markdown } from '../../components/Markdown';
import { NodeTypeIcon, nodeTypeColor } from '../../components/NodeTypeIcon';
import type { NodeTypeDef, PortSpec } from '../../../shared/types';
import { monoFont } from '../../theme';
import { docSx } from './DocMarkdown';
import { NODE_REFERENCE_TITLE, groupColor, groupNodeTypes, nodeAnchor } from './nodeReferenceModel';

export interface NodeReferenceProps {
  nodeTypes: Record<string, NodeTypeDef>;
  onOpenType(name: string): void;
  onAnchor(anchor: string): void;
}

function Ports({ label, ports }: { label: string; ports: PortSpec[] | undefined }) {
  const list = ports ?? [];
  return (
    <Box sx={{ display: 'flex', alignItems: 'baseline', gap: 0.75, flexWrap: 'wrap', minWidth: 0 }}>
      <Typography component="span" sx={{ fontSize: 10.5, fontWeight: 700, letterSpacing: '0.06em', color: 'text.secondary', width: 30, flexShrink: 0 }}>
        {label}
      </Typography>
      {list.length === 0 ? (
        <Typography component="span" sx={{ fontSize: 12, color: 'text.disabled' }}>
          —
        </Typography>
      ) : (
        list.map((p, i) => (
          <Box
            key={i}
            component="span"
            title={p.description}
            sx={(t) => ({
              fontFamily: monoFont,
              fontSize: 11.5,
              px: 0.6,
              borderRadius: 0.75,
              bgcolor: alpha(t.palette.text.primary, 0.07),
              cursor: p.description ? 'help' : 'default',
            })}
          >
            {p.name || '·'}
          </Box>
        ))
      )}
    </Box>
  );
}

/** The node reference page. */
export const NodeReference = memo(function NodeReference({ nodeTypes, onOpenType, onAnchor }: NodeReferenceProps) {
  const groups = useMemo(() => groupNodeTypes(nodeTypes), [nodeTypes]);
  const count = Object.keys(nodeTypes).length;

  return (
    <Box className="hlg-doc" sx={docSx}>
      <h1 id="node-reference">{NODE_REFERENCE_TITLE}</h1>
      <p>
        Every node type in this project — the standard library and your own — generated from <code>nodes/</code>
        {count ? ` (${count} types in ${groups.length} categories)` : ''}. Click a name to open its definition in the node type editor.
      </p>
      {count === 0 ? (
        <p>
          <em>No node types are loaded.</em>
        </p>
      ) : (
        <Box component="nav" aria-label="Categories" sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.75, my: 2 }}>
          {groups.map((g) => (
            <Chip
              key={g.category}
              clickable
              onClick={() => onAnchor(g.anchor)}
              label={`${g.category} · ${g.types.length}`}
              icon={<Box component="span" sx={{ width: 8, height: 8, borderRadius: '50%', bgcolor: groupColor(g), ml: '8px !important' }} />}
              variant="outlined"
            />
          ))}
        </Box>
      )}
      {groups.map((g) => (
        <Box component="section" key={g.category} aria-label={g.category}>
          <h2 id={g.anchor}>{g.category}</h2>
          <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.25 }}>
            {g.types.map(({ name, def }) => (
              <Box
                key={name}
                id={nodeAnchor(name)}
                data-node-type={name}
                sx={(t) => ({
                  scrollMarginTop: 16,
                  border: `1px solid ${t.palette.hlg.border}`,
                  borderLeft: `3px solid ${nodeTypeColor(name, def)}`,
                  borderRadius: 1.5,
                  px: 1.75,
                  py: 1.25,
                  bgcolor: alpha(t.palette.text.primary, t.palette.mode === 'dark' ? 0.02 : 0.015),
                  '&:target': { outline: `2px solid ${t.palette.primary.main}` },
                })}
              >
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                  <NodeTypeIcon type={name} def={def} size={18} />
                  <Link
                    component="button"
                    type="button"
                    underline="hover"
                    onClick={() => onOpenType(name)}
                    aria-label={`Open node type ${name}`}
                    sx={{ fontFamily: monoFont, fontSize: 13.5, fontWeight: 600 }}
                  >
                    {name}
                  </Link>
                </Box>
                {def.description && (
                  <Typography sx={{ fontSize: 13, mt: 0.5, color: 'text.primary' }}>{def.description}</Typography>
                )}
                <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.5, mt: 1 }}>
                  <Ports label="IN" ports={def.inputs} />
                  <Ports label="OUT" ports={def.outputs} />
                </Box>
                {def.function.trim() && (
                  <Box sx={{ mt: 1, color: 'text.secondary', '& .hlg-markdown': { fontSize: 12.5, color: 'text.secondary' } }}>
                    <Markdown>{def.function}</Markdown>
                  </Box>
                )}
              </Box>
            ))}
          </Box>
        </Box>
      ))}
    </Box>
  );
});
