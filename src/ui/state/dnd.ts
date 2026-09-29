/**
 * Drag-and-drop dataTransfer types shared by the Library, the Explorer and the graph canvas
 * (spec §7.5). Defined once here so the producers and the drop target can never drift apart.
 *
 * * `NODE_TYPE_MIME` — a node type name (Library rows, Explorer node-type rows) → a node on drop.
 * * `GRAPH_MIME` — a graph name (Explorer graph rows) → a subgraph node on drop.
 * * `explorerMime(kind)` — moving rows inside one Explorer section (the section kind is part of the
 *   type so it is visible during `dragover`, where the data itself cannot be read).
 *
 * Drags also carry `text/plain` with the name, so dropping into a text field pastes it.
 */
/** dataTransfer type carrying a node type name. */
export const NODE_TYPE_MIME = 'application/x-vibegraph-node-type';
/** dataTransfer type carrying a graph name (dropped on a canvas it becomes a subgraph node). */
export const GRAPH_MIME = 'application/x-vibegraph-graph';
/** dataTransfer type for moving rows inside one Explorer section. */
export const explorerMime = (kind: 'graph' | 'node'): string => `application/x-vibegraph-explorer-${kind}`;
