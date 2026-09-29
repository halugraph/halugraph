/**
 * Canvas wire: a smooth bezier colored like its source node (reduced opacity), highlighted on hover
 * and when selected (styles in graphStyles.ts). Selected wires are deleted with Delete / the menu.
 */
import { memo, type CSSProperties } from 'react';
import { BaseEdge, getBezierPath, type EdgeProps, type EdgeTypes } from '@xyflow/react';
import type { VgFlowEdge } from '../convert';

/** The `vg` edge type. */
export const VgEdge = memo(function VgEdge(props: EdgeProps<VgFlowEdge>) {
  const { sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, data } = props;
  const [path] = getBezierPath({ sourceX, sourceY, sourcePosition, targetX, targetY, targetPosition, curvature: 0.3 });
  // a CSS custom property (not part of React's CSSProperties type)
  const style = { '--wire': data?.color ?? 'var(--vg-wire-default)' } as CSSProperties;
  return <BaseEdge path={path} interactionWidth={18} className="vg-wire" style={style} />;
});

export const EDGE_TYPES: EdgeTypes = { vg: VgEdge };
