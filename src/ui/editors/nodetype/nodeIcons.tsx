/**
 * Icon helpers of the node type editor — a thin layer over the app-wide `components/NodeTypeIcon`
 * (same curated icon set and resolution as the Library and the canvas, so the editor's preview
 * matches what artists see elsewhere).
 */
import type { SxProps, Theme } from '@mui/material';
import type { NodeTypeDef } from '../../../shared/types';
import { NODE_ICONS, iconKey, nodeTypeColor, nodeTypeIcon } from '../../components/NodeTypeIcon';

/** Every icon name the picker offers (the curated set), sorted. */
export const ICON_NAMES: readonly string[] = [...NODE_ICONS.keys()].sort();

/** Canonical (snake_case) form of a typed icon name. */
export function canonicalIconName(name: string): string {
  return iconKey(name);
}

/** True when `name` resolves to a curated icon (empty = not an icon name). */
export function isKnownIcon(name: string | undefined): boolean {
  return !!name && name.trim() !== '' && NODE_ICONS.has(iconKey(name));
}

/** The header color of a type: its own color when it is a plain CSS color, else its category color. */
export function typeColor(name: string, def: NodeTypeDef): string {
  return nodeTypeColor(name, def);
}

export interface NodeIconProps {
  /** Node type name (for the special-type / category fallbacks). */
  type: string;
  def: NodeTypeDef;
  sx?: SxProps<Theme>;
  fontSize?: 'inherit' | 'small' | 'medium' | 'large';
}

/** A node type's icon (decorative — name the surrounding element). */
export function NodeIcon({ type, def, sx, fontSize = 'inherit' }: NodeIconProps) {
  const Icon = nodeTypeIcon(type, def);
  return <Icon aria-hidden fontSize={fontSize} sx={sx} data-icon={def.icon ? iconKey(def.icon) : ''} />;
}

/** Icon for a bare icon name (the picker's option list). */
export function IconByName({ name, sx }: { name: string; sx?: SxProps<Theme> }) {
  const Icon = NODE_ICONS.get(iconKey(name)) ?? nodeTypeIcon('', null);
  return <Icon aria-hidden fontSize="inherit" sx={sx} data-icon={NODE_ICONS.has(iconKey(name)) ? iconKey(name) : 'fallback'} />;
}
