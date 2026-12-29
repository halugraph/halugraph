/**
 * Top of the single-node Inspector: type color + icon, the node's title, the type as a link that
 * opens its definition, a badge for special kinds, quick actions (reveal, delete) and the node's
 * problems.
 */
import { Box, IconButton, Link, Tooltip, Typography } from '@mui/material';
import { alpha, useTheme } from '@mui/material/styles';
import CenterFocusStrongOutlined from '@mui/icons-material/CenterFocusStrongOutlined';
import DeleteOutlined from '@mui/icons-material/DeleteOutlined';
import { isMapNode, type Diagnostic, type GraphNode, type NodeTypeDef } from '../../../shared';
import { LevelIcon } from '../../notifications/LevelIcon';
import { graphIsMap } from '../../state/mapRules';
import { useStore } from '../../state/store';
import { workbench } from '../../state/workbench';
import { monoFont } from '../../theme';
import { nodeTypeIcon } from '../../components/NodeTypeIcon';
import { nodeColor, withAlpha } from '../../editors/graph/colors';
import { inkOf } from './ink';
import { specialKind } from './model';

export interface NodeHeaderProps {
  graph: string;
  node: GraphNode;
  def: NodeTypeDef | undefined;
  problems: Diagnostic[];
  onDelete(): void;
}

/** The header stays compact: the first problems (errors first), the rest are in the Problems panel. */
const MAX_PROBLEMS = 3;

const MAP_DOC = { kind: 'map' } as const;

/** Header card of a node. */
export function NodeHeader({ graph, node, def, problems, onDelete }: NodeHeaderProps) {
  const theme = useTheme();
  // The app-wide type look (same color and icon as the canvas, Library and Explorer).
  // (maps) an idea is built in and has no definition file to open
  const doc = useStore((s) => (graphIsMap(s, graph) ? MAP_DOC : undefined));
  const idea = isMapNode(doc, node);
  const color = nodeColor(doc, node, def);
  const ink = inkOf(color, theme.palette.mode, theme.palette.hlg.sidebar);
  const Icon = nodeTypeIcon(node.type, def);
  const kind = idea ? 'Idea' : specialKind(node.type);
  const title = node.label?.trim() ? node.label : node.id;
  // Special types are built in: known even when their YAML file is missing.
  const unknown = def === undefined && kind === null;
  return (
    <Box sx={{ px: 1.5, pt: 1.25, pb: 1 }}>
      <Box sx={{ display: 'flex', alignItems: 'flex-start', gap: 1 }}>
        <Box
          aria-hidden
          data-testid="type-color"
          data-color={color}
          sx={{
            flex: 'none',
            width: 32,
            height: 32,
            borderRadius: 1,
            display: 'grid',
            placeItems: 'center',
            bgcolor: withAlpha(color, 0.18),
            color: ink,
            boxShadow: `inset 0 0 0 1px ${withAlpha(color, 0.45)}`,
          }}
        >
          <Icon sx={{ fontSize: 19 }} />
        </Box>
        <Box sx={{ flex: 1, minWidth: 0 }}>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, minWidth: 0 }}>
            <Typography
              component="h2"
              title={title}
              sx={{ fontSize: 14, fontWeight: 600, lineHeight: 1.3, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
            >
              {title}
            </Typography>
            {kind && (
              <Box
                component="span"
                data-testid="special-badge"
                sx={{
                  flex: 'none',
                  px: 0.75,
                  borderRadius: 1,
                  fontSize: 10.5,
                  fontWeight: 600,
                  lineHeight: '17px',
                  letterSpacing: '0.02em',
                  color: ink,
                  bgcolor: withAlpha(color, 0.14),
                  border: `1px solid ${withAlpha(color, 0.4)}`,
                }}
              >
                {kind}
              </Box>
            )}
          </Box>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, minWidth: 0 }}>
            {def !== undefined && !idea ? (
              <Tooltip title="Open the node type definition">
                <Link
                  component="button"
                  type="button"
                  onClick={() => workbench.openNodeType(node.type)}
                  underline="hover"
                  aria-label={`Open node type ${node.type}`}
                  sx={{ fontFamily: monoFont, fontSize: 12, color: 'text.secondary', textAlign: 'left', overflowWrap: 'anywhere', minWidth: 0, '&:hover': { color: 'primary.main' } }}
                >
                  {node.type}
                </Link>
              </Tooltip>
            ) : (
              <Typography
                component="span"
                sx={{ fontFamily: monoFont, fontSize: 12, color: unknown ? 'error.main' : 'text.secondary', overflowWrap: 'anywhere', minWidth: 0 }}
                title={unknown ? 'There is no node type with this name in nodes/' : undefined}
              >
                {node.type || '(no type)'}
                {unknown && ' · unknown type'}
              </Typography>
            )}
          </Box>
          {def?.description?.trim() && (
            <Typography variant="body2" sx={{ color: 'text.secondary', mt: 0.25, lineHeight: 1.4 }}>
              {def.description}
            </Typography>
          )}
        </Box>
        <Box sx={{ display: 'flex', flex: 'none', mt: -0.25 }}>
          <Tooltip title="Show in graph">
            <IconButton aria-label="Show in graph" onClick={() => workbench.revealNode(graph, node.id)}>
              <CenterFocusStrongOutlined sx={{ fontSize: 17 }} />
            </IconButton>
          </Tooltip>
          <Tooltip title="Delete node">
            <IconButton aria-label="Delete node" onClick={onDelete} sx={{ '&:hover': { color: 'error.main' } }}>
              <DeleteOutlined sx={{ fontSize: 17 }} />
            </IconButton>
          </Tooltip>
        </Box>
      </Box>
      {problems.length > 0 && (
        <Box component="ul" aria-label="Problems of this node" sx={{ listStyle: 'none', m: 0, mt: 1, p: 0, display: 'grid', gap: 0.25 }}>
          {problems.slice(0, MAX_PROBLEMS).map((p) => (
            <Box
              component="li"
              key={p.id}
              title={p.message}
              sx={{
                display: 'flex',
                gap: 0.75,
                alignItems: 'flex-start',
                px: 0.75,
                py: 0.5,
                borderRadius: 1,
                fontSize: 12,
                lineHeight: 1.4,
                bgcolor: (t) => alpha(t.palette[p.severity === 'info' ? 'info' : p.severity].main, 0.08),
              }}
            >
              <LevelIcon level={p.severity} sx={{ fontSize: 15, mt: '1px' }} />
              <Box
                component="span"
                sx={{ minWidth: 0, overflowWrap: 'anywhere', display: '-webkit-box', WebkitLineClamp: 3, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}
              >
                {p.message}
              </Box>
            </Box>
          ))}
          {problems.length > MAX_PROBLEMS && (
            <li>
              <Link component="button" type="button" underline="hover" onClick={() => workbench.showPanel('problems')} sx={{ fontSize: 12, textAlign: 'left', px: 0.75 }}>
                {problems.length - MAX_PROBLEMS} more in Problems
              </Link>
            </li>
          )}
        </Box>
      )}
    </Box>
  );
}
