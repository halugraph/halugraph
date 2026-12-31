/**
 * Which boxes are in the page (docs/spec.md §15.5, Size): those in or near the window, and never more than ATTO_LIMITS.mounted. If
 * more would be, the deepest frames are drawn folded, the ones around the selected thing last. Places never change for it.
 */
import { ATTO_LIMITS } from '../../../../shared/atto/contract';
import type { Layout, Placed } from './layout';

export interface Area {
  x: number;
  y: number;
  w: number;
  h: number;
}
export interface Mounted {
  items: Placed[];
  /** Containers drawn as one block, with the number of lines in them. */
  folds: Map<string, number>;
  /** Functions of the outline drawn as one block, when even the cards are too many. */
  groups: { id: string; x: number; y: number; w: number; h: number; n: number }[];
}

export const touches = (a: Area, b: Area): boolean => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

export function mountedItems(layout: Layout, area: Area, selected: string | null, limit: number = ATTO_LIMITS.mounted): Mounted {
  const near = layout.items.filter((i) => touches(i, area));
  const folds = new Map<string, number>();
  if (near.length <= limit) return { items: near, folds, groups: [] };

  const keep = new Set<string>();
  for (let id = selected; id !== null; id = layout.byId.get(id)?.parent ?? null) {
    if (keep.has(id)) break;
    keep.add(id);
  }
  const kids = new Map<string, Placed[]>();
  for (const i of near) {
    if (i.parent === null) continue;
    const all = kids.get(i.parent);
    if (all) all.push(i);
    else kids.set(i.parent, [i]);
  }
  const gone = new Set<string>();
  let left = near.length;
  const drop = (id: string): number => {
    let lines = 0;
    for (const k of kids.get(id) ?? []) {
      if (!gone.has(k.id)) {
        gone.add(k.id);
        left--;
      }
      if (k.kind === 'text') lines++;
      lines += folds.get(k.id) ?? 0;
      if (folds.has(k.id)) folds.delete(k.id);
      else lines += drop(k.id);
    }
    return lines;
  };
  const containers = near.filter((i) => kids.has(i.id)).sort((a, b) => Number(keep.has(a.id)) - Number(keep.has(b.id)) || b.depth - a.depth || b.y - a.y);
  for (const c of containers) {
    if (left <= limit) break;
    if (gone.has(c.id)) continue;
    folds.set(c.id, drop(c.id));
  }
  const items = near.filter((i) => !gone.has(i.id));
  if (items.length <= limit) return { items, folds, groups: [] };

  // only cards are left, and still too many: runs of them become one block
  const cards = items.filter((i) => i.parent === null && !keep.has(i.id));
  const kept = items.filter((i) => keep.has(i.id));
  const size = Math.ceil(cards.length / Math.max(1, limit - kept.length));
  const groups: Mounted['groups'] = [];
  for (let i = 0; i < cards.length; i += size) {
    const run = cards.slice(i, i + size);
    const last = run[run.length - 1];
    // a kept card may stand inside a run: then the run ends before it
    groups.push({ id: `${run[0].id}\u0007`, x: run[0].x, y: run[0].y, w: Math.max(...run.map((r) => r.w)), h: last.y + last.h - run[0].y, n: run.length });
  }
  return { items: kept, folds: new Map(), groups };
}
