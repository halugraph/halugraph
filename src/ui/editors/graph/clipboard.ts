/**
 * Clipboard of the graph canvas (spec §7.3): copied nodes live in an in-memory clipboard AND on the
 * system clipboard as YAML text (a graph document marked `halugraphClipboard: 1`), so they can be
 * pasted into another tab / project or read and edited as text.
 *
 * Paste accepts that YAML, the JSON form of ClipboardData, or any graph YAML with nodes (e.g. copied
 * from a .yml file). The text is untrusted: it is parsed without throwing and coerced by pasteNodes.
 */
import {
  isClipboardData,
  parseGraphYaml,
  serializeGraphYaml,
  type ClipboardData,
  type GraphNode,
  type Position,
} from '../../../shared';

/** Largest clipboard text we try to parse (bigger pastes are ignored). */
export const MAX_CLIPBOARD_TEXT = 5_000_000;

const HEADER = '# halugraph nodes — paste into a halugraph graph (Ctrl+V on the canvas)\n';

/** YAML text for the system clipboard. */
export function clipboardToText(data: ClipboardData): string {
  return HEADER + serializeGraphYaml({ description: '', nodes: data.nodes, extra: { halugraphClipboard: 1 } });
}

function isNodeLike(v: unknown): boolean {
  return typeof v === 'object' && v !== null && 'id' in v && typeof v.id === 'string' && v.id !== '';
}

/**
 * Parse clipboard text into ClipboardData, or null when it is not halugraph nodes. Never throws.
 * JSON must be ClipboardData; YAML must be a graph document without errors that has ≥ 1 node.
 */
export function parseClipboardText(text: unknown): ClipboardData | null {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (trimmed === '' || trimmed.length > MAX_CLIPBOARD_TEXT) return null;
  if (trimmed.startsWith('{')) {
    try {
      const value: unknown = JSON.parse(trimmed);
      if (isClipboardData(value) && value.nodes.some(isNodeLike)) return { halugraphClipboard: 1, nodes: value.nodes };
    } catch {
      // not JSON — maybe YAML flow style; fall through
    }
  }
  const parsed = parseGraphYaml(trimmed);
  if (parsed.diagnostics.some((d) => d.severity === 'error')) return null;
  // A clipboard of another (future) format version: don't guess.
  const marker = parsed.value.extra?.halugraphClipboard;
  if (marker !== undefined && marker !== 1) return null;
  const nodes = parsed.value.nodes.filter((n: GraphNode) => n.id !== '' && n.type !== '');
  if (nodes.length === 0) return null;
  return { halugraphClipboard: 1, nodes };
}

/** Top-left of the clipboard's nodes (missing positions count as 0,0). */
export function clipboardOrigin(data: ClipboardData): Position {
  const ps = data.nodes.map((n) => n.position).filter((p): p is Position => !!p && Number.isFinite(p.x) && Number.isFinite(p.y));
  if (ps.length === 0) return { x: 0, y: 0 };
  return { x: Math.min(...ps.map((p) => p.x)), y: Math.min(...ps.map((p) => p.y)) };
}

/** Offset that moves the clipboard's top-left to `at`. */
export function offsetTo(data: ClipboardData, at: Position): Position {
  const o = clipboardOrigin(data);
  return { x: Math.round(at.x - o.x), y: Math.round(at.y - o.y) };
}

let internal: ClipboardData | null = null;

/** The in-memory clipboard (last copy in this tab). */
export function getInternalClipboard(): ClipboardData | null {
  return internal;
}

/** Replace the in-memory clipboard. */
export function setInternalClipboard(data: ClipboardData | null): void {
  internal = data;
}
