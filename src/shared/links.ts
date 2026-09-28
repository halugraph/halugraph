/**
 * Link strings connect ports: `<nodeId>.<portName>`, or `<nodeId>.#<index>` when the target port is unnamed.
 * The node id never contains a dot, so a link is split at the FIRST dot; the remainder is the port reference.
 */
import type { Port } from './types';
import { isValidNodeId } from './names';

export type PortSelector = { kind: 'name'; name: string } | { kind: 'index'; index: number };

export interface ParsedLink {
  node: string;
  port: PortSelector;
}

const INDEX_RE = /^#(\d+)$/;

/** Parse "#<digits>" into a safe integer index, else null. */
function indexFromHash(text: string): number | null {
  const m = INDEX_RE.exec(text);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) ? n : null;
}

/**
 * Parse a link string. Whitespace around the link is trimmed. Returns null when malformed
 * (no dot, empty node id, invalid node id, empty port part).
 * "#<digits>" parses as an index selector; anything else (including "#abc") is a name.
 */
export function parseLink(link: string): ParsedLink | null {
  if (typeof link !== 'string') return null;
  const text = link.trim();
  const dot = text.indexOf('.');
  if (dot <= 0) return null;
  const node = text.slice(0, dot);
  const portPart = text.slice(dot + 1);
  if (!isValidNodeId(node) || portPart === '') return null;
  const index = indexFromHash(portPart);
  return index === null ? { node, port: { kind: 'name', name: portPart } } : { node, port: { kind: 'index', index } };
}

/**
 * True when a link naming this port would parse and resolve back to exactly `index`: the name is
 * non-empty, has no surrounding whitespace, is not "#<digits>" and is the first port with that name.
 */
function isLinkableName(ports: Port[], index: number): boolean {
  const name = ports[index]?.name;
  if (typeof name !== 'string' || name === '' || name !== name.trim() || indexFromHash(name) !== null) return false;
  return ports.findIndex((p) => p.name === name) === index;
}

/**
 * Format a link to port `index` of `node` whose port list is `ports`: uses the port name when non-empty, else `#index`.
 * Names that would not resolve back to the same port (later duplicates, "#<digits>", surrounding whitespace)
 * also use `#index`, so every formatted link round-trips through parseLink + resolvePortIndex.
 */
export function formatLink(node: string, ports: Port[], index: number): string {
  return isLinkableName(ports, index) ? `${node}.${ports[index].name}` : `${node}.#${index}`;
}

/**
 * Resolve a selector against a port list. Name selectors match the first port with exactly that name;
 * if none matches and the name looks like "#<n>", falls back to index n. Returns -1 when not found.
 */
export function resolvePortIndex(ports: Port[], selector: PortSelector): number {
  if (selector.kind === 'index') {
    const i = selector.index;
    return Number.isInteger(i) && i >= 0 && i < ports.length ? i : -1;
  }
  if (selector.name !== '') {
    const byName = ports.findIndex((p) => p.name === selector.name);
    if (byName >= 0) return byName;
  }
  const index = indexFromHash(selector.name);
  return index !== null && index < ports.length ? index : -1;
}
