/**
 * Node colors on the canvas. A type with a definition gets exactly the color the Library, Explorer and
 * Inspector show (the shared `nodeTypeColor` of components/NodeTypeIcon.tsx: definition color › category
 * color › neutral). The canvas adds two cases of its own: special types whose definition file is missing
 * keep their usual color, and nodes of unknown types are grey so they stand out as broken.
 */
import { getLuminance } from '@mui/material/styles';
import { COMMENT_TYPE, FREEFORM_TYPE, GRAPH_INPUT_TYPE, GRAPH_OUTPUT_TYPE, OUTPUT_TYPE, SUBGRAPH_TYPE, type NodeTypeDef } from '../../../shared';
import { resolveCssColor } from '../../components/cssColor';
import { nodeTypeColor as sharedNodeTypeColor } from '../../components/NodeTypeIcon';

/** Colors of the special types when their definition file is missing (as seeded in templates/project/nodes). */
const SPECIAL_COLORS: Record<string, string> = {
  [OUTPUT_TYPE]: '#f9a825',
  [COMMENT_TYPE]: '#fff176',
  [SUBGRAPH_TYPE]: '#5c6bc0',
  [GRAPH_INPUT_TYPE]: '#78909c',
  [GRAPH_OUTPUT_TYPE]: '#78909c',
  [FREEFORM_TYPE]: '#90a4ae',
};

/** Nodes whose type has no definition. */
export const UNKNOWN_TYPE_COLOR = '#8b949e';

/**
 * Header color of a node of `type`. `known` says whether the type exists (defaults to "def given");
 * unknown types are grey so they stand out as broken.
 */
export function nodeTypeColor(type: string, def: NodeTypeDef | undefined, known: boolean = def !== undefined): string {
  if (def) return sharedNodeTypeColor(type, def);
  if (Object.prototype.hasOwnProperty.call(SPECIAL_COLORS, type)) return SPECIAL_COLORS[type];
  if (!known) return UNKNOWN_TYPE_COLOR;
  return sharedNodeTypeColor(type);
}

/**
 * Dark or light text for a solid background of `color` (WCAG relative luminance; color keywords such
 * as "gold" are read through their hex value; light text when unparsable).
 */
export function readableTextColor(color: string): string {
  try {
    // throws for colors MUI cannot parse
    return getLuminance(resolveCssColor(color)) > 0.4 ? '#1f1f1f' : '#ffffff';
  } catch {
    return '#ffffff';
  }
}

/**
 * `color` at `opacity` (0..1) for backgrounds / strokes. Uses CSS color-mix so any accepted color
 * format works (MUI's alpha() cannot parse every hsl() spelling).
 */
export function withAlpha(color: string, opacity: number): string {
  const pct = Math.round(Math.max(0, Math.min(1, opacity)) * 1000) / 10;
  return `color-mix(in srgb, ${color} ${pct}%, transparent)`;
}
