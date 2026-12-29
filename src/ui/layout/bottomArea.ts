/**
 * The bottom area of the workbench as a pure function of dockview's serialized grid (`api.toJSON().grid`): the
 * group (or row of groups side by side) under the editor area that holds Problems, Compiles, History or
 * terminals (older layouts keep the Agent panel there, maybe alone). Auto-collapse (`bottomPanel.ts`) collapses exactly this area to its tab strip, and a collapsed
 * area is saved at its expanded height ({@link withAreaHeight}), so a reload never restores the strip.
 *
 * Grid format (dockview 8): a branch's children are laid out along the branch's orientation (the root's is
 * `grid.orientation`, each level below alternates) and each child's `size` is measured along it — so in a
 * VERTICAL branch a child's `size` is its height. A leaf's `data` is the group: `{ id, views: panel ids }`.
 */
import { PANEL_META, isEditorAreaId, isPanelId, isTerminalPanelId } from './panelIds';

/** A node of dockview's serialized grid (structural: only what this module reads). */
export interface GridNode {
  type: string;
  data: unknown;
  size?: number;
  visible?: boolean;
}

/** dockview's serialized grid (`SerializedDockview.grid`). */
export interface SerializedGrid {
  root: GridNode;
  orientation: string;
  width?: number;
  height?: number;
}

/** The bottom area found in a grid. */
export interface BottomArea {
  /** Child indexes from the root to the area's node. */
  path: number[];
  /** Its groups (dockview group ids), left to right. */
  groupIds: string[];
  /** Its height (px) in that grid; 0 when the grid gave none. */
  height: number;
}

type Orientation = 'HORIZONTAL' | 'VERTICAL';
type Kind = 'editor' | 'bottom' | 'other';

/** What a panel id is for the bottom area: an editor (or Welcome), a bottom panel (bottom zone or terminal), other. */
export function bottomPanelKind(id: string): Kind {
  if (isEditorAreaId(id)) return 'editor';
  if (isTerminalPanelId(id) || (isPanelId(id) && PANEL_META[id].zone === 'bottom')) return 'bottom';
  return 'other';
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const orthogonal = (o: Orientation): Orientation => (o === 'HORIZONTAL' ? 'VERTICAL' : 'HORIZONTAL');

function asNode(v: unknown): GridNode | null {
  return isObject(v) && typeof v.type === 'string' ? (v as unknown as GridNode) : null;
}

/** A branch's children, or null when `node` is not a well-formed branch. */
function childrenOf(node: GridNode): GridNode[] | null {
  if (node.type !== 'branch' || !Array.isArray(node.data)) return null;
  const out: GridNode[] = [];
  for (const c of node.data) {
    const n = asNode(c);
    if (!n) return null;
    out.push(n);
  }
  return out;
}

/** A leaf's group: its id and panel ids, or null when `node` is not a well-formed leaf. */
function groupOf(node: GridNode): { id: string; views: string[] } | null {
  if (node.type !== 'leaf' || !isObject(node.data)) return null;
  const { id, views } = node.data;
  if (typeof id !== 'string' || !Array.isArray(views) || !views.every((v) => typeof v === 'string')) return null;
  return { id, views: views as string[] };
}

const visible = (node: GridNode) => node.visible !== false;

/**
 * Whether any visible leaf under `node` is the editor area: holds an editor, or is empty — the main area showing its
 * placeholder after its last tab closed (`mainArea.ts`: dockview keeps no other group empty).
 */
function hasEditor(node: GridNode): boolean {
  if (!visible(node)) return false;
  const g = groupOf(node);
  if (g) return g.views.length === 0 || g.views.some((v) => bottomPanelKind(v) === 'editor');
  return (childrenOf(node) ?? []).some(hasEditor);
}

/** The groups of `node` when it can be the bottom area (a leaf, or a row of leaves), else null. */
function areaGroups(node: GridNode, orientation: Orientation): string[] | null {
  if (!visible(node)) return null;
  const single = groupOf(node);
  let groups: Array<{ id: string; views: string[] }>;
  if (single) groups = [single];
  else {
    const kids = orientation === 'HORIZONTAL' ? childrenOf(node) : null;
    if (!kids || kids.length === 0) return null;
    groups = [];
    for (const k of kids) {
      const g = visible(k) ? groupOf(k) : null;
      if (!g) return null;
      groups.push(g);
    }
  }
  if (groups.some((g) => g.views.length === 0)) return null; // the empty main area is never part of it
  const views = groups.flatMap((g) => g.views);
  if (views.some((v) => bottomPanelKind(v) === 'editor')) return null;
  // the Agent panel lived here before the conversation got its own column; saved layouts keep it, maybe alone
  if (!views.some((v) => v === 'agent' || bottomPanelKind(v) === 'bottom')) return null;
  return groups.map((g) => g.id);
}

function search(node: GridNode, orientation: Orientation, path: number[]): BottomArea | null {
  const kids = childrenOf(node);
  if (!kids) return null;
  if (orientation === 'VERTICAL') {
    for (let i = 1; i < kids.length; i++) {
      if (!kids.slice(0, i).some(hasEditor)) continue;
      const groupIds = areaGroups(kids[i], orthogonal(orientation));
      if (groupIds) {
        const size = kids[i].size;
        return { path: [...path, i], groupIds, height: typeof size === 'number' && Number.isFinite(size) ? size : 0 };
      }
    }
  }
  for (let i = 0; i < kids.length; i++) {
    const found = search(kids[i], orthogonal(orientation), [...path, i]);
    if (found) return found;
  }
  return null;
}

/**
 * The bottom area of a serialized grid: the first node (depth first, outermost split first) that sits below an
 * editor (or the empty main area) in a vertical split and is a group or a row of groups side by side with at least
 * one bottom panel (or the Agent panel) and no editor. Null when there is none (no editor area above, the bottom panels moved elsewhere)
 * or the grid is malformed.
 */
export function findBottomArea(grid: unknown): BottomArea | null {
  if (!isObject(grid)) return null;
  const root = asNode(grid.root);
  const o = grid.orientation;
  if (!root || (o !== 'HORIZONTAL' && o !== 'VERTICAL')) return null;
  return search(root, o, []);
}

/**
 * The group whose tab strip shows the pin (keep the bottom panel open / auto-hide it): the far right of the area,
 * its rightmost group. Null without an area.
 */
export function pinGroupOf(area: BottomArea | null): string | null {
  return area && area.groupIds.length > 0 ? area.groupIds[area.groupIds.length - 1] : null;
}

/**
 * A copy of `layout` whose node at `path` (a child of a vertical split, below a sibling) is `height` px tall; the
 * sibling just above gives or takes the difference but keeps `minAbove` px, so the total stays the same. Returns
 * `layout` itself when the path does not lead to such a node or `height` is not a number.
 */
export function withAreaHeight<T extends { grid: { root: GridNode } }>(layout: T, path: readonly number[], height: number, minAbove = 100): T {
  if (path.length === 0 || !Number.isFinite(height)) return layout;
  const last = path[path.length - 1];
  if (last < 1) return layout;
  let parent: GridNode = layout.grid.root;
  for (const i of path.slice(0, -1)) {
    const kids = childrenOf(parent);
    if (!kids || !kids[i]) return layout;
    parent = kids[i];
  }
  const kids = childrenOf(parent);
  const area = kids?.[last];
  const above = kids?.[last - 1];
  if (!kids || !area || !above || typeof area.size !== 'number' || typeof above.size !== 'number') return layout;
  const total = area.size + above.size;
  const newArea = Math.round(Math.max(0, Math.min(height, total - minAbove)));
  const newAbove = total - newArea;
  // copy the nodes along the path; everything else is shared (never mutated)
  const rebuild = (node: GridNode, depth: number): GridNode => {
    if (depth === path.length - 1) {
      const data = (node.data as GridNode[]).map((c, i) => (i === last ? { ...c, size: newArea } : i === last - 1 ? { ...c, size: newAbove } : c));
      return { ...node, data };
    }
    const at = path[depth];
    return { ...node, data: (node.data as GridNode[]).map((c, i) => (i === at ? rebuild(c, depth + 1) : c)) };
  };
  return { ...layout, grid: { ...layout.grid, root: rebuild(layout.grid.root, 0) } };
}
