/**
 * Handle ids of the graph canvas (spec §7.3): `in:<index>` on the left (inputs) and `out:<index>` on
 * the right (outputs). xyflow puts them on the DOM as `data-handleid` next to `data-nodeid`.
 */
import type { PortRef, Side } from '../../../shared';

/** `in:<index>` / `out:<index>`. */
export function handleId(side: Side, index: number): string {
  return `${side === 'input' ? 'in' : 'out'}:${index}`;
}

const HANDLE_RE = /^(in|out):(\d+)$/;

/** Inverse of handleId; null for anything else. */
export function parseHandleId(id: string | null | undefined): { side: Side; index: number } | null {
  if (typeof id !== 'string') return null;
  const m = HANDLE_RE.exec(id);
  if (!m) return null;
  const index = Number(m[2]);
  if (!Number.isSafeInteger(index)) return null;
  return { side: m[1] === 'in' ? 'input' : 'output', index };
}

/** Port reference for a handle of a node (null when either part is missing / malformed). */
export function portRefFromHandle(nodeId: string | null | undefined, handle: string | null | undefined): PortRef | null {
  if (!nodeId) return null;
  const h = parseHandleId(handle);
  return h ? { node: nodeId, side: h.side, index: h.index } : null;
}

/** The `+` handle of a side (spec §7.3 custom ports): `in:+` / `out:+`. Never parsed as a port. */
export function plusHandleId(side: Side): string {
  return side === 'input' ? 'in:+' : 'out:+';
}

/** Side of a `+` handle id, else null. */
export function parsePlusHandleId(id: string | null | undefined): Side | null {
  return id === 'in:+' ? 'input' : id === 'out:+' ? 'output' : null;
}

/** Index a `+` target carries where a PortRef is expected (never a real port index). */
export const PLUS_INDEX = -1;

/** A `+` handle as a drop target: the node and side, `index` PLUS_INDEX, `plus: true`. */
export interface PlusRef extends PortRef {
  plus: true;
}

/** The `+` handle of a node as a drop target (null for anything else). */
export function plusRefFromHandle(nodeId: string | null | undefined, handle: string | null | undefined): PlusRef | null {
  const side = parsePlusHandleId(handle);
  return nodeId && side ? { node: nodeId, side, index: PLUS_INDEX, plus: true } : null;
}

/** An xyflow connection (new wire or re-assigned end) as far as handles go. */
export interface HandleConnection {
  source: string;
  sourceHandle?: string | null;
  target: string;
  targetHandle?: string | null;
}

/**
 * A connection that ends on a `+` handle: the node and side that get the new port, and the port at the
 * other end (a real port on the opposite side). Null when no `+` is involved, both ends are `+`, or the
 * other end is not a port of the opposite side.
 */
export function plusDrop(c: HandleConnection): { node: string; side: Side; peer: { node: string; index: number } } | null {
  const plusIn = parsePlusHandleId(c.targetHandle) === 'input';
  const plusOut = parsePlusHandleId(c.sourceHandle) === 'output';
  if (plusIn === plusOut) return null;
  const other = parseHandleId(plusIn ? c.sourceHandle : c.targetHandle);
  if (!other || other.side !== (plusIn ? 'output' : 'input')) return null;
  return plusIn ? { node: c.target, side: 'input', peer: { node: c.source, index: other.index } } : { node: c.source, side: 'output', peer: { node: c.target, index: other.index } };
}

/**
 * The port handle a press at `point` is meant for: the target's own handle, or — when the press lands
 * on a wire drawn over a port (the wires of a selected node are raised above the other nodes) — the
 * handle under that wire, so the port can still be dragged from. A wire-end anchor
 * (`.react-flow__edgeupdater`) keeps its job of re-assigning its wire. Null when no handle is meant.
 */
export function handleUnder(target: Element, point: { x: number; y: number }, root: Element): Element | null {
  const own = target.closest('.react-flow__handle');
  if (own) return own;
  if (!target.closest('.react-flow__edge') || target.closest('.react-flow__edgeupdater')) return null;
  if (typeof document.elementsFromPoint !== 'function') return null;
  return document.elementsFromPoint(point.x, point.y).find((el) => el.classList.contains('react-flow__handle') && root.contains(el)) ?? null;
}
