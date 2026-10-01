/**
 * Internal: the known field names of the file formats, in serialization order. Shared by the YAML
 * reader/writer (yaml.ts) and the JSON coercion (coerce.ts); keys outside these lists live in `extra`.
 */

export const GRAPH_KEYS = ['description', 'nodes'] as const;

export const CORE_FIELDS = ['function', 'approach', 'deliverables', 'preconditions'] as const;

export const NODE_KEYS = [
  'id',
  'type',
  'label',
  'graph',
  'action',
  ...CORE_FIELDS,
  'position',
  'size',
  'inputs',
  'outputs',
  'attachments',
] as const;

/** Optional free-text node fields (omitted when undefined). */
export const OPTIONAL_NODE_TEXT = ['label', 'graph', ...CORE_FIELDS] as const;

export const PORT_KEYS = ['name', 'connection', 'description'] as const;

export const PORT_SPEC_KEYS = ['name', 'description'] as const;

/** Optional one-line node type fields (omitted when undefined). */
export const NODE_TYPE_HINTS = ['description', 'category', 'color', 'icon'] as const;

export const NODE_TYPE_KEYS = [...NODE_TYPE_HINTS, ...CORE_FIELDS, 'inputs', 'outputs', 'attachments'] as const;

/** Keys of one node attachment (graph files, `attachments` list items), in serialization order. */
export const ATTACHMENT_KEYS = ['file', 'name', 'role', 'mime', 'description'] as const;

/** Keys of a node type's attachment hint (`attachments` mapping), in serialization order. */
export const ATTACHMENT_HINT_KEYS = ['accepts', 'role', 'hint'] as const;

export const HLG_KEYS = ['halugraph', 'name', 'description', 'main', 'created'] as const;
