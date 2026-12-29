/**
 * Quick-add model (spec §7.3): the node types offered by the popup, fuzzy search over name,
 * description and category, category filter, and what fits a dangling wire. *(maps)* In a map only what a map holds.
 */
import { fuzzyMatch } from '../../commands/fuzzy';
import {
  COMMENT_TYPE,
  FREEFORM_TYPE,
  GRAPH_INPUT_TYPE,
  GRAPH_OUTPUT_TYPE,
  IDEA_DEF,
  IDEA_TYPE,
  MAP_TYPES,
  OUTPUT_TYPE,
  SPECIAL_TYPES,
  SUBGRAPH_TYPE,
  defaultCategory,
  type NodeTypeDef,
  type Side,
} from '../../../shared';
import { nodeTypeColor } from './colors';

export interface QuickAddItem {
  /** Node type name, e.g. "ui/slider". */
  type: string;
  description: string;
  category: string;
  color: string;
  icon?: string;
  def: NodeTypeDef | undefined;
  inputs: number;
  outputs: number;
}

const SPECIAL_DESCRIPTIONS: Record<string, string> = {
  [OUTPUT_TYPE]: 'The application itself — everything wired into content becomes the page',
  [FREEFORM_TYPE]: 'A one-off node: describe function, approach and deliverables inline',
  [GRAPH_INPUT_TYPE]: 'An input of this graph when it is used as a subgraph',
  [GRAPH_OUTPUT_TYPE]: 'An output of this graph when it is used as a subgraph',
  [SUBGRAPH_TYPE]: 'Use another graph as a node',
  [COMMENT_TYPE]: 'A sticky note for humans — ignored by the compiler',
};

/** Ports a new node of this type gets on each side (mirrors shared createNode). */
function portCounts(type: string, def: NodeTypeDef | undefined): { inputs: number; outputs: number } {
  const inputs = def?.inputs?.length ?? 0;
  const outputs = def?.outputs?.length ?? 0;
  switch (type) {
    case GRAPH_INPUT_TYPE:
      return { inputs: 0, outputs: Math.max(1, outputs) };
    case GRAPH_OUTPUT_TYPE:
      return { inputs: Math.max(1, inputs), outputs: 0 };
    case COMMENT_TYPE:
      return { inputs: 0, outputs: 0 };
    default:
      return { inputs, outputs };
  }
}

/**
 * Items for every node type in the project, plus the special types even when their file is missing
 * (the canvas can always create them). Sorted by category, then type name. `inMap`: what a map holds instead, the
 * idea with halugraph's own definition.
 */
export function buildQuickAddItems(nodeTypes: Record<string, { doc: NodeTypeDef }>, inMap = false): QuickAddItem[] {
  const names = new Set<string>(inMap ? MAP_TYPES : [...Object.keys(nodeTypes), ...SPECIAL_TYPES]);
  const items: QuickAddItem[] = [];
  for (const type of names) {
    const own = Object.prototype.hasOwnProperty.call(nodeTypes, type) ? nodeTypes[type].doc : undefined;
    const def = inMap && type === IDEA_TYPE ? IDEA_DEF : own;
    const category = def?.category?.trim() || defaultCategory(type);
    const description = def?.description?.trim() || SPECIAL_DESCRIPTIONS[type] || firstLine(def?.function ?? '');
    items.push({
      type,
      description,
      category,
      color: nodeTypeColor(type, def, true),
      ...(def?.icon ? { icon: def.icon } : {}),
      def,
      ...portCounts(type, def),
    });
  }
  return items.sort((a, b) => cmp(a.category, b.category) || cmp(a.type, b.type));
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function firstLine(text: string): string {
  const line = text.trim().split(/\r?\n/, 1)[0] ?? '';
  return line.length > 120 ? `${line.slice(0, 117)}…` : line;
}

/** Categories in display order (as they appear in the sorted items). */
export function quickAddCategories(items: readonly QuickAddItem[]): string[] {
  const out: string[] = [];
  for (const it of items) if (!out.includes(it.category)) out.push(it.category);
  return out;
}

/**
 * True when a new node of this type can take a wire dropped from a port on `wireSide` (the side of
 * the port the wire comes FROM): an output needs a node with an input and vice versa. Subgraph
 * ports depend on the graph picked later, so it always fits.
 */
export function fitsWire(item: QuickAddItem, wireSide: Side): boolean {
  if (item.type === SUBGRAPH_TYPE) return true;
  return wireSide === 'output' ? item.inputs > 0 : item.outputs > 0;
}

export interface QuickAddResult {
  item: QuickAddItem;
  score: number;
  /** Indices into `item.type` to highlight. */
  indices: number[];
}

/**
 * Filter + rank items: fuzzy on the type name (best), then the category, then every query word in
 * the description. Empty query keeps the given order. `category` restricts to one category.
 */
export function filterQuickAdd(
  items: readonly QuickAddItem[],
  query: string,
  opts: { category?: string | null; wireSide?: Side | null } = {},
): QuickAddResult[] {
  const q = query.trim();
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const out: Array<QuickAddResult & { order: number }> = [];
  items.forEach((item, order) => {
    if (opts.category && item.category !== opts.category) return;
    if (opts.wireSide && !fitsWire(item, opts.wireSide)) return;
    if (q === '') {
      out.push({ item, score: 0, indices: [], order });
      return;
    }
    const byName = fuzzyMatch(q, item.type);
    if (byName) {
      out.push({ item, score: byName.score + 100, indices: byName.indices, order });
      return;
    }
    const byCategory = fuzzyMatch(q, item.category);
    if (byCategory) {
      out.push({ item, score: byCategory.score + 50, indices: [], order });
      return;
    }
    const text = item.description.toLowerCase();
    if (words.every((w) => text.includes(w))) out.push({ item, score: 10 - Math.min(9, text.indexOf(words[0]) / 20), indices: [], order });
  });
  if (q !== '') out.sort((a, b) => b.score - a.score || a.order - b.order);
  return out.map(({ order: _order, ...r }) => r);
}
