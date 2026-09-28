/**
 * Naming rules for graphs, node types, node ids and files.
 * Graph / node-type names are slash-separated paths relative to graphs/ or nodes/ without extension.
 */
import { notImplemented } from './notImplemented';

/** Allowed chars per path segment of a graph / node type name: /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/ (no "..", no empty segments, no leading/trailing "/", no extension required). */
export const NAME_SEGMENT_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
/** Node instance ids: /^[A-Za-z_][A-Za-z0-9_-]*$/ (no dots — dots separate node and port in links). */
export const NODE_ID_RE = /^[A-Za-z_][A-Za-z0-9_-]*$/;

export const GRAPH_EXTENSIONS = ['.yml', '.yaml'] as const; // new graphs are written as .yml
export const NODE_EXTENSIONS = ['.yaml', '.yml'] as const; // new node types are written as .yaml

/** True when `name` is a valid graph / node type name (see NAME_SEGMENT_RE). Segments "." and ".." are invalid. */
export function isValidEntityName(name: string): boolean {
  return notImplemented('isValidEntityName', name);
}

/** True when `id` is a valid node id. */
export function isValidNodeId(id: string): boolean {
  return notImplemented('isValidNodeId', id);
}

/**
 * Suggest a fresh node id for a new instance of `type`: last path segment of the type,
 * sanitized to NODE_ID_RE (invalid chars → "_", leading digit → prefixed "n"), followed by the
 * smallest positive integer that makes it unique among `existingIds`.
 * e.g. ("ui/slider", ["slider1"]) → "slider2"; ("graph-input", []) → "graph-input1".
 */
export function suggestNodeId(type: string, existingIds: Iterable<string>): string {
  return notImplemented('suggestNodeId', type, existingIds);
}

/** Make `base` unique among `existing` by appending 2, 3, … (returns base itself if free). */
export function uniqueName(base: string, existing: Iterable<string>): string {
  return notImplemented('uniqueName', base, existing);
}

/** Entity name from a path relative to graphs/ or nodes/: strips .yml/.yaml and normalizes "\\" to "/". Returns null for other extensions. */
export function entityNameFromRelPath(relPath: string): string | null {
  return notImplemented('entityNameFromRelPath', relPath);
}

/** Display title of a type / graph name: last segment ("audio/dac" → "dac"). */
export function lastSegment(name: string): string {
  return notImplemented('lastSegment', name);
}

/** Default palette category for a node type name: first folder segment title-cased ("audio/dac" → "Audio", "ui/slider" → "UI"), "Core" for root-level types. Two-letter segments are upper-cased. */
export function defaultCategory(typeName: string): string {
  return notImplemented('defaultCategory', typeName);
}
