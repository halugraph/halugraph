/**
 * YAML (de)serialization of project files. Parsers NEVER throw: malformed input yields a best-effort
 * document plus diagnostics (source "yaml", with line/column when known).
 *
 * Normalization rules (graphs):
 *  - `connection` may be missing, "" , a string, or a list of strings → always string[] (trimmed, empties dropped, de-duplicated, order kept).
 *  - `inputs` / `outputs` may be missing → []. A port given as a bare string "freq" means {name:"freq", connection:[]}.
 *  - `name` may be missing/null → "". Non-string scalars are stringified.
 *  - `action` missing/null → "". Multi-line strings preserved exactly.
 *  - Unknown keys are preserved in `extra` (node / graph level) and re-emitted after the known keys.
 *  - Node keys are matched case-insensitively for the known fields (e.g. "Action", "Inputs").
 * Node type files: `function|approach|deliverables|preconditions` matched case-insensitively
 *  (e.g. "Function:"), missing → "".
 *
 * Serialization is deterministic (stable key order) and round-trips: parse(serialize(x)) deep-equals x.
 * Graph key order: description, nodes; node key order: id, type, label, graph, action, function, approach,
 * deliverables, preconditions, position, size, inputs, outputs, ...extra. Ports: name, connection, description.
 * `name` and `connection` are ALWAYS written for every port (connection: "" when empty, a plain string
 * when exactly one link, a list when several). Optional node fields are omitted when undefined.
 * Multi-line strings are written as block scalars (|). Positions are rounded to integers.
 * Node type key order: description, category, color, icon, function, approach, deliverables, preconditions, inputs, outputs, ...extra
 * (the four core fields are always written, even when empty).
 */
import type { Diagnostic, GraphDoc, NodeTypeDef, VgFile } from './types';
import { notImplemented } from './notImplemented';

export interface ParseResult<T> {
  value: T;
  diagnostics: Diagnostic[];
}

/** Parse a graph file. `name` (graph name) and `file` (project-relative path) are used for diagnostics. */
export function parseGraphYaml(text: string, name?: string, file?: string): ParseResult<GraphDoc> {
  return notImplemented('parseGraphYaml', text, name, file);
}

export function serializeGraphYaml(graph: GraphDoc): string {
  return notImplemented('serializeGraphYaml', graph);
}

/** Parse a node type file; `name` is the type name (e.g. "audio/dac"). */
export function parseNodeTypeYaml(text: string, name?: string, file?: string): ParseResult<NodeTypeDef> {
  return notImplemented('parseNodeTypeYaml', text, name, file);
}

export function serializeNodeTypeYaml(def: NodeTypeDef): string {
  return notImplemented('serializeNodeTypeYaml', def);
}

/** Parse `.vg`. Missing fields get defaults (vibegraph: "0.0.0", name: "", description: "", main: "main"). */
export function parseVgYaml(text: string): ParseResult<VgFile> {
  return notImplemented('parseVgYaml', text);
}

/** Serialize `.vg` with a leading comment line "# vibegraph project marker — https://github.com/…/vibegraph". */
export function serializeVgYaml(vg: VgFile): string {
  return notImplemented('serializeVgYaml', vg);
}

/** Convenience: an empty graph. */
export function emptyGraph(description = ''): GraphDoc {
  return { description, nodes: [] };
}

/** Convenience: an empty node type. */
export function emptyNodeType(): NodeTypeDef {
  return { function: '', approach: '', deliverables: '', preconditions: '' };
}
