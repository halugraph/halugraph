/** The wires, rails and connectors of the drawing: one SVG between the frames and the boxes. */
import { memo, type CSSProperties } from 'react';
import type { Layout, Wire } from './layout';

/** Straight pieces with round corners. */
export function pathOf(points: readonly (readonly [number, number])[], radius = 7): string {
  const p = points.filter((a, i) => i === 0 || a[0] !== points[i - 1][0] || a[1] !== points[i - 1][1]);
  if (p.length === 0) return '';
  let d = `M${p[0][0]},${p[0][1]}`;
  for (let i = 1; i < p.length - 1; i++) {
    const [ax, ay] = p[i - 1];
    const [bx, by] = p[i];
    const [cx, cy] = p[i + 1];
    const before = Math.abs(bx - ax) + Math.abs(by - ay);
    const after = Math.abs(cx - bx) + Math.abs(cy - by);
    const r = Math.min(radius, before / 2, after / 2);
    d += ` L${bx - Math.sign(bx - ax) * r},${by - Math.sign(by - ay) * r} Q${bx},${by} ${bx + Math.sign(cx - bx) * r},${by + Math.sign(cy - by) * r}`;
  }
  const last = p[p.length - 1];
  return `${d} L${last[0]},${last[1]}`;
}

/** From afar only what can lose a value is drawn. */
function Bead({ wire, far, onSelect }: { wire: Wire; far: boolean; onSelect(id: string): void }) {
  const b = wire.bead;
  if (!b || (far && b.loses !== true)) return null;
  const r = far ? 9 : 5;
  return (
    <g className="atto-bead" data-bead={b.loses === undefined ? 'depends' : b.loses ? 'loses' : 'keeps'} onClick={(e) => (e.stopPropagation(), onSelect(b.id))}>
      <title>{`${b.text}: ${b.help}`}</title>
      <circle cx={b.x} cy={b.y} r={r} style={{ fill: b.loses === true ? 'var(--c)' : 'var(--xy-background-color)' }} />
      {b.loses === undefined && <path d={`M${b.x},${b.y - r} a${r},${r} 0 0 0 0,${2 * r} Z`} style={{ fill: 'var(--c)' }} />}
      {!far && (
        <text x={b.x + 9} y={b.y + 4}>
          {b.text}
        </text>
      )}
    </g>
  );
}

export interface WiresProps {
  layout: Layout;
  /** Ids of the containers that are drawn with what is in them; null is the canvas itself. */
  shown(parent: string | null): boolean;
  near(points: readonly [number, number][]): boolean;
  lit: { scope: string; ref: string } | null;
  causes: [number, number][][];
  far: boolean;
  /** A conversion on a wire was clicked: its path id. */
  onSelect(id: string): void;
}

export const Wires = memo(function Wires({ layout, shown, near, lit, causes, far, onSelect }: WiresProps) {
  const wires = layout.wires.filter((w) => shown(w.parent) && near(w.points));
  const isLit = (w: Wire) => lit !== null && w.ref === lit.ref && w.scope === lit.scope;
  const any = wires.some(isLit);
  // the lit ones last, so that they lie on top
  if (any) wires.sort((a, b) => Number(isLit(a)) - Number(isLit(b)));
  return (
    <svg className="atto-wires" aria-hidden>
      {layout.rails.map((r, i) =>
        shown(r.parent) && near([[r.x, r.from], [r.x, r.to]]) ? (
          <g key={i}>
            <line className="atto-rail" x1={r.x} x2={r.x} y1={r.from} y2={r.to} />
            {!far && r.dots.map((d) => (
              <g key={d.y}>
                <line className="atto-tick" x1={r.x} x2={d.to} y1={d.y} y2={d.y} />
                <text className="atto-number" x={r.x + 13} y={d.y + 3.5}>
                  {d.line}
                </text>
              </g>
            ))}
          </g>
        ) : null,
      )}
      {layout.connectors.map((c) => (shown(c.parent) && near(c.points) ? <path key={c.id} className="atto-connector" d={pathOf(c.points)} /> : null))}
      {wires.map((w) => {
        const [x, y] = w.points[w.points.length - 1];
        return (
          <g key={w.id} style={{ '--c': `var(--n${w.color % 8})` } as CSSProperties} data-wire={w.id}>
            <path className={`atto-wire${isLit(w) ? ' atto-wire--lit' : any ? ' atto-wire--dim' : ''}${w.wrong ? ' atto-wire--wrong' : ''}`} d={pathOf(w.points)} />
            <circle className="atto-socket" cx={x} cy={y} r={3} />
            <Bead wire={w} far={far} onSelect={onSelect} />
          </g>
        );
      })}
      {causes.map((c, i) => (
        <path key={i} className="atto-cause" d={pathOf(c)} />
      ))}
    </svg>
  );
});
