/**
 * The generated "Node reference" page: the project's node types grouped by category (pure data
 * + a search index; the React view is NodeReference.tsx).
 */
import type { NodeTypeDef } from '../../../shared/types';
import { NEUTRAL_TYPE_COLOR, nodeTypeColor } from '../../components/NodeTypeIcon';
import { effectiveCategory } from '../../editors/nodetype/model';
import { NODE_REFERENCE_PAGE, slugify } from './pages';
import { markdownToText, type SearchDoc } from './search';

export const NODE_REFERENCE_TITLE = 'Node reference';

/** Library categories in the order the reference shows them; others follow alphabetically. */
export const CATEGORY_ORDER: readonly string[] = ['Core', 'UI', 'Audio', 'Media', 'Graphics', 'Data', 'Math', 'Logic', 'Time', 'Text', 'MIDI', 'Input'];

export interface RefGroup {
  category: string;
  anchor: string;
  types: Array<{ name: string; def: NodeTypeDef }>;
}

/** Anchor id of a node type on the reference page. */
export function nodeAnchor(name: string): string {
  return `node-${name.toLowerCase().replace(/[^\p{L}\p{N}_-]+/gu, '-')}`;
}

/** Node types grouped by (effective) category. */
export function groupNodeTypes(nodeTypes: Record<string, NodeTypeDef>): RefGroup[] {
  const map = new Map<string, RefGroup['types']>();
  for (const name of Object.keys(nodeTypes).sort((a, b) => a.localeCompare(b))) {
    const def = nodeTypes[name];
    const cat = effectiveCategory(name, def);
    const list = map.get(cat) ?? [];
    list.push({ name, def });
    map.set(cat, list);
  }
  const rank = (c: string) => {
    const i = CATEGORY_ORDER.indexOf(c);
    return i === -1 ? CATEGORY_ORDER.length : i;
  };
  return [...map.entries()]
    .sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b))
    .map(([category, types]) => ({ category, anchor: `category-${slugify(category)}`, types }));
}

/** The color that stands for a group: the most common type color in it (ties: the first). */
export function groupColor(group: RefGroup): string {
  const counts = new Map<string, number>();
  let best = '';
  let bestCount = 0;
  for (const { name, def } of group.types) {
    const c = nodeTypeColor(name, def);
    const n = (counts.get(c) ?? 0) + 1;
    counts.set(c, n);
    if (n > bestCount) {
      best = c;
      bestCount = n;
    }
  }
  return best || NEUTRAL_TYPE_COLOR;
}

/** Search index of the reference: one section per node type. */
export function nodeReferenceIndex(nodeTypes: Record<string, NodeTypeDef>): SearchDoc {
  const sections = groupNodeTypes(nodeTypes).flatMap((g) =>
    g.types.map(({ name, def }) => {
      const ports = [
        (def.inputs ?? []).map((p) => p.name).join(' '),
        (def.outputs ?? []).map((p) => p.name).join(' '),
      ].join(' ');
      const text = [def.description ?? '', g.category, markdownToText(def.function ?? ''), ports].filter(Boolean).join(' · ');
      return { heading: name, anchor: nodeAnchor(name), text };
    }),
  );
  return { page: NODE_REFERENCE_PAGE, title: NODE_REFERENCE_TITLE, sections };
}
