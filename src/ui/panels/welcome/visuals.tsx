/**
 * Welcome page visuals (inline SVG / CSS, no images): the "How halugraph works" three steps and the
 * tiny graph thumbnails of the examples gallery. Colors come from the theme so both modes look right.
 */
import { useMemo } from 'react';
import { Box, Typography } from '@mui/material';
import { alpha, useTheme } from '@mui/material/styles';
import type { GraphDoc, NodeTypeDef } from '../../../shared/types';
import { thumbnail } from './model';

/** The colours of the drawings: halugraph's, or the brand's. */
const useArt = () => {
  const { a, b, c, good, note } = useTheme().palette.hlg.art;
  return { BLUE: a, VIOLET: b, PINK: c, GREEN: good, GOLD: note };
};

/** alpha() that tolerates colors MUI cannot parse (node types may use CSS names like "tomato"). */
function safeAlpha(color: string, value: number, fallback: string): string {
  try {
    return alpha(color, value);
  } catch {
    return alpha(fallback, value);
  }
}

function PatchArt() {
  const { BLUE, VIOLET, GOLD } = useArt();
  const t = useTheme();
  const stroke = alpha(t.palette.text.primary, 0.35);
  return (
    <svg viewBox="0 0 120 64" width="100%" height="64" aria-hidden="true">
      <rect x="4" y="8" width="34" height="20" rx="4" fill={alpha(BLUE, 0.2)} stroke={BLUE} />
      <rect x="4" y="38" width="34" height="20" rx="4" fill={alpha(VIOLET, 0.2)} stroke={VIOLET} />
      <rect x="80" y="22" width="36" height="24" rx="4" fill={alpha(GOLD, 0.18)} stroke={GOLD} />
      <path d="M38 18 C 60 18, 58 30, 80 30" fill="none" stroke={BLUE} strokeWidth="1.6" />
      <path d="M38 48 C 60 48, 58 38, 80 38" fill="none" stroke={VIOLET} strokeWidth="1.6" />
      <line x1="10" y1="15" x2="30" y2="15" stroke={stroke} strokeWidth="2" strokeLinecap="round" />
      <line x1="10" y1="21" x2="24" y2="21" stroke={stroke} strokeWidth="2" strokeLinecap="round" />
      <line x1="10" y1="45" x2="28" y2="45" stroke={stroke} strokeWidth="2" strokeLinecap="round" />
      <line x1="86" y1="30" x2="108" y2="30" stroke={stroke} strokeWidth="2" strokeLinecap="round" />
      <line x1="86" y1="37" x2="100" y2="37" stroke={stroke} strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

function SaveArt() {
  const t = useTheme();
  const line = alpha(t.palette.text.primary, 0.3);
  const dots = [14, 40, 66, 92];
  return (
    <svg viewBox="0 0 120 64" width="100%" height="64" aria-hidden="true">
      <line x1="14" y1="32" x2="106" y2="32" stroke={line} strokeWidth="2" />
      {dots.map((x, i) => (
        <circle key={x} cx={x} cy="32" r={i === dots.length - 1 ? 7 : 5} fill={i === dots.length - 1 ? t.palette.success.main : t.palette.hlg.editor} stroke={i === dots.length - 1 ? t.palette.success.main : line} strokeWidth="2" />
      ))}
      <path d="M88.5 32 l2.5 2.5 l5 -5" fill="none" stroke={t.palette.hlg.onSuccess} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
      <text x="92" y="54" textAnchor="middle" fontSize="8" fill={alpha(t.palette.text.primary, 0.55)} fontFamily="monospace">
        a1b2c3d
      </text>
    </svg>
  );
}

function CompileArt() {
  const { BLUE, VIOLET, PINK, GOLD } = useArt();
  const t = useTheme();
  const frame = alpha(t.palette.text.primary, 0.35);
  return (
    <svg viewBox="0 0 120 64" width="100%" height="64" aria-hidden="true">
      <circle cx="18" cy="32" r="12" fill={alpha(BLUE, 0.18)} stroke={BLUE} />
      <path d="M15 26 L23 32 L15 38 Z" fill={BLUE} />
      <path d="M34 32 H 48" stroke={frame} strokeWidth="1.6" strokeDasharray="3 3" />
      <rect x="52" y="8" width="64" height="48" rx="5" fill="none" stroke={frame} strokeWidth="1.4" />
      <line x1="52" y1="17" x2="116" y2="17" stroke={frame} strokeWidth="1.2" />
      <circle cx="57" cy="12.5" r="1.6" fill={frame} />
      <circle cx="62" cy="12.5" r="1.6" fill={frame} />
      <rect x="60" y="24" width="26" height="12" rx="3" fill={alpha(PINK, 0.35)} stroke={PINK} />
      <rect x="60" y="40" width="48" height="4" rx="2" fill={alpha(VIOLET, 0.5)} />
      <rect x="60" y="47" width="34" height="4" rx="2" fill={alpha(VIOLET, 0.3)} />
      <circle cx="102" cy="30" r="6" fill={alpha(GOLD, 0.3)} stroke={GOLD} />
    </svg>
  );
}

const STEPS = [
  { title: 'Patch', text: 'Wire nodes together and say what each one should do — in plain words.', Art: PatchArt, color: 'a' },
  { title: 'Save', text: 'Ctrl+S. Every save is a git commit, so you can always go back.', Art: SaveArt, color: 'good' },
  { title: 'Compile', text: 'F5. Your AI agent turns the graph into a real web app, previewed live.', Art: CompileArt, color: 'c' },
] as const;

/** The three-step explainer. */
export function HowItWorks() {
  return (
    <Box sx={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 1.25 }}>
      {STEPS.map(({ title, text, Art, color }, i) => (
        <Box
          key={title}
          sx={(t) => ({
            position: 'relative',
            p: 1.5,
            pt: 1.25,
            borderRadius: 2,
            border: `1px solid ${t.palette.hlg.border}`,
            bgcolor: t.palette.mode === 'dark' ? alpha(t.palette.common.white, 0.02) : t.palette.hlg.sidebar,
            overflow: 'hidden',
          })}
        >
          <Box sx={{ position: 'absolute', top: 0, left: 0, right: 0, height: 2, bgcolor: `hlg.art.${color}`, opacity: 0.8 }} />
          <Art />
          <Box sx={{ display: 'flex', alignItems: 'baseline', gap: 0.75, mt: 0.75 }}>
            <Box component="span" sx={{ fontSize: 11, fontWeight: 700, color: `hlg.art.${color}`, fontVariantNumeric: 'tabular-nums' }}>
              {i + 1}
            </Box>
            <Typography variant="subtitle1" component="h3">
              {title}
            </Typography>
          </Box>
          <Typography variant="body2" sx={{ color: 'text.secondary', mt: 0.25, lineHeight: 1.5 }}>
            {text}
          </Typography>
        </Box>
      ))}
    </Box>
  );
}

/** Mini rendering of a graph (node boxes + wires) for an example card. */
export function GraphThumbnail({ graph, nodeTypes, width = 240, height = 92 }: { graph: GraphDoc; nodeTypes: Record<string, NodeTypeDef>; width?: number; height?: number }) {
  const t = useTheme();
  const { BLUE, VIOLET, GOLD } = useArt();
  const { nodes, wires } = useMemo(() => thumbnail(graph, nodeTypes, { width, height }), [graph, nodeTypes, width, height]);
  const wireColor = alpha(t.palette.text.primary, 0.35);
  return (
    <svg viewBox={`0 0 ${width} ${height}`} width="100%" height={height} preserveAspectRatio="xMidYMid meet" aria-hidden="true">
      {wires.map((w, i) => {
        const dx = Math.max(12, Math.abs(w.x2 - w.x1) / 2);
        return <path key={i} d={`M${w.x1} ${w.y1} C ${w.x1 + dx} ${w.y1}, ${w.x2 - dx} ${w.y2}, ${w.x2} ${w.y2}`} fill="none" stroke={wireColor} strokeWidth="1.2" />;
      })}
      {nodes.map((n) => {
        const c = n.kind === 'output' ? GOLD : n.color ?? (n.kind === 'io' ? VIOLET : BLUE);
        return (
          <g key={n.id}>
            <rect x={n.x} y={n.y} width={n.w} height={n.h} rx={Math.min(3, n.h / 4)} fill={safeAlpha(c, t.palette.mode === 'dark' ? 0.2 : 0.14, BLUE)} stroke={safeAlpha(c, 0.85, BLUE)} strokeWidth="1" />
            <rect x={n.x} y={n.y} width={n.w} height={Math.min(n.h, Math.max(2, n.h * 0.28))} rx={Math.min(3, n.h / 4)} fill={safeAlpha(c, 0.75, BLUE)} />
          </g>
        );
      })}
    </svg>
  );
}
