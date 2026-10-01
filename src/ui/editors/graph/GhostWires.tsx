/**
 * Bulk rewire overlay: while the wires of a port are being carried, draw a ghost wire from every
 * peer port to the pointer (coordinates relative to the canvas root, in px).
 */
import type { Side } from '../../../shared';
import type { Point } from './bulkRewire';

/**
 * SVG path of a ghost wire. `side` is the side of the PICKED-UP port: an input's wires come from
 * output peers (leaving them to the right); an output's wires go to input peers (entering from the left).
 */
export function ghostPath(peer: Point, pointer: Point, side: Side): string {
  const [a, b] = side === 'input' ? [peer, pointer] : [pointer, peer];
  const d = Math.max(40, Math.abs(b.x - a.x) * 0.5);
  const f = (n: number) => Math.round(n * 10) / 10;
  return `M ${f(a.x)} ${f(a.y)} C ${f(a.x + d)} ${f(a.y)}, ${f(b.x - d)} ${f(b.y)}, ${f(b.x)} ${f(b.y)}`;
}

/** Overlay SVG with one ghost wire per carried wire, a pointer dot and a count. */
export function GhostWires({ peers, pointer, side, valid }: { peers: readonly Point[]; pointer: Point; side: Side; valid: boolean }) {
  return (
    <svg className={`hlg-ghosts${valid ? ' hlg-ghosts--valid' : ''}`} aria-hidden data-testid="ghost-wires">
      {peers.map((p, i) => (
        <path key={i} d={ghostPath(p, pointer, side)} />
      ))}
      <circle cx={pointer.x} cy={pointer.y} r={valid ? 6 : 4} />
      {peers.length > 1 && (
        // on the free side of the target port: inputs sit on a node's left edge, outputs on its right
        <text x={side === 'input' ? pointer.x - 12 : pointer.x + 12} y={pointer.y - 10} textAnchor={side === 'input' ? 'end' : 'start'}>
          {peers.length} wires
        </text>
      )}
    </svg>
  );
}
