/**
 * Live preview of how a node of this type looks on the canvas: colored header with icon and name,
 * the description, and the default ports (inputs left, outputs right).
 */
import { Box, Typography } from '@mui/material';
import { alpha } from '@mui/material/styles';
import { lastSegment } from '../../../shared';
import type { NodeTypeDef } from '../../../shared/types';
import { monoFont } from '../../theme';
import { readableTextColor } from '../graph/colors';
import { NodeIcon } from './nodeIcons';

export interface NodePreviewProps {
  name: string;
  def: NodeTypeDef;
  /** Header color (the type's color or a fallback). */
  color: string;
}

function PortRow({ name, side }: { name: string; side: 'in' | 'out' }) {
  return (
    <Box
      sx={{
        position: 'relative',
        display: 'flex',
        justifyContent: side === 'in' ? 'flex-start' : 'flex-end',
        px: 1.25,
        height: 20,
        alignItems: 'center',
        fontFamily: monoFont,
        fontSize: 11,
        color: 'text.secondary',
        whiteSpace: 'nowrap',
        // no overflow clipping here: the dot sits half outside the card edge, like a canvas handle
      }}
    >
      <Box
        aria-hidden
        sx={(t) => ({
          position: 'absolute',
          [side === 'in' ? 'left' : 'right']: -5,
          width: 9,
          height: 9,
          borderRadius: '50%',
          bgcolor: t.palette.hlg.editor,
          border: `1.5px solid ${alpha(t.palette.text.primary, 0.55)}`,
        })}
      />
      <Box component="span" sx={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>
        {name || '·'}
      </Box>
    </Box>
  );
}

/** A miniature canvas node. */
export function NodePreview({ name, def, color }: NodePreviewProps) {
  const inputs = def.inputs ?? [];
  const outputs = def.outputs ?? [];
  const rows = Math.max(inputs.length, outputs.length);
  const fg = readableTextColor(color); // the canvas node header's rule, so the preview matches the canvas
  return (
    <Box
      role="img"
      aria-label={`Preview of a ${name} node`}
      data-testid="node-preview"
      sx={(t) => ({
        width: 228,
        borderRadius: 1.5,
        bgcolor: t.palette.hlg.widget,
        border: `1px solid ${t.palette.hlg.widgetBorder}`,
        boxShadow: t.palette.mode === 'dark' ? '0 6px 18px rgba(0,0,0,0.45)' : '0 6px 18px rgba(0,0,0,0.10)',
        overflow: 'visible',
        userSelect: 'none',
      })}
    >
      <Box
        sx={{
          display: 'flex',
          alignItems: 'center',
          gap: 0.75,
          px: 1,
          height: 30,
          bgcolor: color,
          color: fg,
          borderTopLeftRadius: 5,
          borderTopRightRadius: 5,
        }}
      >
        <NodeIcon type={name} def={def} sx={{ fontSize: 16 }} />
        <Typography sx={{ fontSize: 12.5, fontWeight: 600, flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'inherit' }}>
          {lastSegment(name) || name}
        </Typography>
        <Typography sx={{ fontSize: 10.5, opacity: 0.75, fontFamily: monoFont, color: 'inherit', whiteSpace: 'nowrap' }}>{name}</Typography>
      </Box>
      <Typography
        sx={{
          px: 1.25,
          pt: 0.75,
          pb: rows ? 0.5 : 1,
          fontSize: 11.5,
          color: def.description ? 'text.primary' : 'text.disabled',
          fontStyle: def.description ? 'normal' : 'italic',
          display: '-webkit-box',
          WebkitLineClamp: 2,
          WebkitBoxOrient: 'vertical',
          overflow: 'hidden',
        }}
      >
        {def.description || 'Describe what this node should do…'}
      </Typography>
      {rows > 0 && (
        <Box sx={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)', pb: 0.75 }}>
          <Box>
            {inputs.map((p, i) => (
              <PortRow key={i} name={p.name} side="in" />
            ))}
          </Box>
          <Box>
            {outputs.map((p, i) => (
              <PortRow key={i} name={p.name} side="out" />
            ))}
          </Box>
        </Box>
      )}
    </Box>
  );
}
