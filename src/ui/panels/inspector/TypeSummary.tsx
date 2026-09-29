/**
 * "What this node type does": the node type's function / approach / deliverables / preconditions
 * rendered as markdown, collapsed by default (the artist writes the action; this is reference).
 */
import { Box, Link, Typography } from '@mui/material';
import OpenInNewIcon from '@mui/icons-material/OpenInNew';
import type { NodeTypeDef } from '../../../shared';
import { Markdown } from '../../components/Markdown';
import { workbench } from '../../state/workbench';
import { Section } from './Section';

const PARTS: Array<{ key: 'function' | 'approach' | 'deliverables' | 'preconditions'; title: string }> = [
  { key: 'function', title: 'Function' },
  { key: 'approach', title: 'Approach' },
  { key: 'deliverables', title: 'Deliverables' },
  { key: 'preconditions', title: 'Preconditions' },
];

/** Collapsible summary of a node type definition. */
export function TypeSummary({ type, def }: { type: string; def: NodeTypeDef | undefined }) {
  const parts = def ? PARTS.filter((p) => typeof def[p.key] === 'string' && def[p.key].trim() !== '') : [];
  return (
    <Section id="type-summary" title="What this node type does" defaultOpen={false}>
      {!def ? (
        <Typography variant="body2" sx={{ color: 'text.secondary' }}>
          There is no definition for <code>{type || '(no type)'}</code> in <code>nodes/</code>.
        </Typography>
      ) : (
        <>
          {parts.length === 0 && (
            <Typography variant="body2" sx={{ color: 'text.secondary' }}>
              This node type has no description yet.
            </Typography>
          )}
          {parts.map((p) => (
            <Box key={p.key} sx={{ mb: 1.25 }}>
              <Typography variant="subtitle2" component="h3" sx={{ fontSize: 11.5, textTransform: 'uppercase', letterSpacing: '0.05em', color: 'text.secondary', mb: 0.25 }}>
                {p.title}
              </Typography>
              <Markdown sx={{ fontSize: 12.5, lineHeight: 1.55 }}>{def[p.key]}</Markdown>
            </Box>
          ))}
          <Link component="button" type="button" underline="hover" onClick={() => workbench.openNodeType(type)} sx={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 0.5 }}>
            Open the definition of {type}
            <OpenInNewIcon sx={{ fontSize: 13 }} />
          </Link>
        </>
      )}
    </Section>
  );
}
