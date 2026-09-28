/**
 * Link strings connect ports: `<nodeId>.<portName>`, or `<nodeId>.#<index>` when the target port is unnamed.
 * The node id never contains a dot, so a link is split at the FIRST dot; the remainder is the port reference.
 */
import type { Port } from './types';
import { notImplemented } from './notImplemented';

export type PortSelector = { kind: 'name'; name: string } | { kind: 'index'; index: number };

export interface ParsedLink {
  node: string;
  port: PortSelector;
}

/**
 * Parse a link string. Whitespace around the link is trimmed. Returns null when malformed
 * (no dot, empty node id, invalid node id, empty port part).
 * "#<digits>" parses as an index selector; anything else (including "#abc") is a name.
 */
export function parseLink(link: string): ParsedLink | null {
  return notImplemented('parseLink', link);
}

/** Format a link to port `index` of `node` whose port list is `ports`: uses the port name when non-empty, else `#index`. */
export function formatLink(node: string, ports: Port[], index: number): string {
  return notImplemented('formatLink', node, ports, index);
}

/**
 * Resolve a selector against a port list. Name selectors match the first port with exactly that name;
 * if none matches and the name looks like "#<n>", falls back to index n. Returns -1 when not found.
 */
export function resolvePortIndex(ports: Port[], selector: PortSelector): number {
  return notImplemented('resolvePortIndex', ports, selector);
}
