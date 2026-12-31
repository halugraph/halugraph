/**
 * The canvas of the drawing: pan and zoom as in a graph (xyflow), and in it the boxes of the layout that are in or near the window
 * (mounted.ts). It has no nodes of xyflow's own, because places come from layout.ts and nothing is dragged or measured.
 */
import { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTheme } from '@mui/material/styles';
import { Background, BackgroundVariant, Controls, ReactFlow, ViewportPortal, useReactFlow, type Viewport } from '@xyflow/react';
import { Box } from './boxes';
import type { Layout, Placed } from './layout';
import { mountedItems, touches, type Area } from './mounted';
import { Wires } from './Wires';

export const MIN_ZOOM = 0.1;
export const MAX_ZOOM = 2.5;
/** Below this the texts are bars. */
export const FAR_ZOOM = 0.45;
/** Zooming in on a closed function opens it from here on, and zooming out closes it below the other. */
export const OPEN_ZOOM = 1.5;
export const CLOSE_ZOOM = 1.2;
/** The first sight can be read; what is wider goes on at the right. **Fit** goes down to the second one. */
const FIRST_ZOOM = 0.8;
const FIT_ZOOM = 0.55;
/** What is brought in sight can still be read. */
const REVEAL_ZOOM = 0.7;
const MARGIN = 24;

export interface CanvasHandle {
  /** The whole width of the drawing, from its top. */
  fit(): void;
  /** Pans so that an item is in sight, and with it as many of `also` as there is room for; `wide`: also zooms out a little if it is wider than the window. */
  reveal(id: string, wide?: boolean, also?: readonly string[]): void;
  /** Pans so that the card with the details does not lie on an item. */
  uncover(id: string): void;
  pan(dx: number, dy: number): void;
  zoom(): number;
}

export interface CanvasProps {
  layout: Layout;
  camera: { x: number; y: number; zoom: number } | null;
  onCamera(camera: { x: number; y: number; zoom: number }): void;
  /** What stays where it is on the screen when the drawing changes. */
  anchor: string | null;
  selected: string | null;
  lit: { scope: string; ref: string } | null;
  causes: [number, number][][];
  phone: boolean;
  /** Zoomed in across OPEN_ZOOM (or while above it) over this spot, or out below CLOSE_ZOOM. */
  onZoomOpen(at: { x: number; y: number }): void;
  onZoomClose(): void;
  onFar(far: boolean): void;
  onPane(): void;
  /** A conversion on a wire was clicked. */
  onBead(id: string): void;
}

const calm = () => typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const NO_SIZE = { w: 1000, h: 800 };

export const Canvas = forwardRef<CanvasHandle, CanvasProps>(function Canvas(props, ref) {
  const { layout, camera, onCamera, anchor, selected, lit, causes, phone, onZoomOpen, onZoomClose, onFar, onPane, onBead } = props;
  const theme = useTheme();
  const flow = useReactFlow();
  const host = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState(NO_SIZE);
  const first = useRef<Viewport | null>(camera ? { ...camera } : null);
  const [view, setView] = useState<Viewport>(first.current ?? { x: MARGIN, y: MARGIN, zoom: 1 });
  const now = useRef(view);
  /** The place of the drawing is the page's own: nobody has moved it, so it follows the size of the window. */
  const auto = useRef<'first' | 'fit' | null>(camera === null ? 'first' : null);
  const pointer = useRef<{ x: number; y: number } | null>(null);

  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const read = () => {
      const { width, height } = el.getBoundingClientRect();
      if (width > 0 && height > 0) setSize((s) => (s.w === width && s.h === height ? s : { w: width, h: height }));
    };
    read();
    const o = new ResizeObserver(read);
    o.observe(el);
    return () => o.disconnect();
  }, []);

  const go = useCallback(
    (v: Viewport, slide = true) => {
      now.current = v;
      setView(v);
      void flow.setViewport(v, slide && !calm() ? { duration: 200 } : undefined);
    },
    [flow],
  );
  const fitted = useCallback((least: number): Viewport => {
    const { w } = size;
    const pad = phone ? 8 : MARGIN;
    const zoom = phone ? Math.min(1, (w - 2 * pad) / Math.max(1, layout.width)) : Math.max(least, Math.min(1, (w - 2 * pad) / Math.max(1, layout.width)));
    return { x: Math.max(pad, (w - layout.width * zoom) / 2), y: pad, zoom };
  }, [size, layout, phone]);

  // first sight, and again while the window finds its size: the text beside it comes with the first measure
  const framedAt = useRef(NO_SIZE);
  useLayoutEffect(() => {
    if (auto.current === null || size === NO_SIZE || framedAt.current === size) return;
    framedAt.current = size;
    const v = fitted(auto.current === 'first' ? FIRST_ZOOM : FIT_ZOOM);
    go(v, false);
    onCamera({ ...v });
  }, [size, fitted, go, onCamera]);

  // after a change the anchor keeps its place on the screen
  const before = useRef({ layout, anchor });
  useLayoutEffect(() => {
    const old = before.current;
    before.current = { layout, anchor };
    if (old.layout === layout) return;
    const v = now.current;
    const seen: Area = { x: -v.x / v.zoom, y: -v.y / v.zoom, w: size.w / v.zoom, h: size.h / v.zoom };
    const held = (id: string | null) => {
      const a = id === null ? undefined : old.layout.byId.get(id);
      const b = id === null ? undefined : layout.byId.get(id);
      return a && b && touches(a, seen) ? { a, b } : null;
    };
    let hold = held(anchor);
    if (!hold) {
      const top = old.layout.items.filter((i) => (i.kind === 'text' || i.kind === 'fn') && i.y >= seen.y && i.y < seen.y + seen.h && layout.byId.has(i.id)).sort((a, b) => a.y - b.y)[0];
      hold = top ? held(top.id) : null;
    }
    // on a phone the whole width stays in the window when something far in opens
    const zoom = phone && old.layout.width * v.zoom <= size.w ? Math.min(v.zoom, (size.w - 16) / layout.width) : v.zoom;
    const next = zoom === v.zoom ? { ...v } : { x: 8, y: v.y, zoom };
    if (hold) next.y = hold.a.y * v.zoom + v.y - hold.b.y * zoom;
    if (zoom !== v.zoom || Math.abs(next.y - v.y) > 0.5) go(next, false);
  }, [layout, anchor, size, go, phone]);

  /** How far to move up, or else to the left, so that the card is off an area on the screen. */
  const offCard = useCallback((at: Area): [number, number] => {
    const own = host.current?.getBoundingClientRect();
    const r = host.current?.parentElement?.querySelector('[data-testid="atto-details"]')?.getBoundingClientRect();
    if (!own || !r || r.width === 0) return [0, 0];
    const card = { x: r.left - own.left - 12, y: r.top - own.top - 12, w: r.width + 24, h: r.height + 24 };
    if (!touches(at, card)) return [0, 0];
    const up = card.y - (at.y + at.h);
    if (at.y + up >= 4) return [0, up];
    const left = card.x - (at.x + at.w);
    return at.x + left >= 4 ? [left, 0] : [0, Math.min(0, 4 - at.y)];
  }, []);

  useImperativeHandle(
    ref,
    () => ({
      fit: () => {
        auto.current = 'fit';
        const v = fitted(FIT_ZOOM);
        go(v);
        onCamera({ ...v });
      },
      uncover: (id) => {
        const item = layout.byId.get(id);
        const v = now.current;
        if (!item || phone) return;
        const [dx, dy] = offCard({ x: item.x * v.zoom + v.x, y: item.y * v.zoom + v.y, w: item.w * v.zoom, h: Math.min(item.h * v.zoom, size.h * 0.5) });
        if (dx === 0 && dy === 0) return;
        auto.current = null;
        const next = { ...v, x: v.x + dx, y: v.y + dy };
        go(next);
        onCamera({ ...next });
      },
      reveal: (id, wide, also = []) => {
        const item = layout.byId.get(id);
        if (!item) return;
        let v = now.current;
        const room = size.w - 2 * MARGIN;
        // the function around it stays in sight as a whole, if its text can still be read then
        let card = item;
        while (card.parent !== null && layout.byId.has(card.parent)) card = layout.byId.get(card.parent)!;
        if (wide && !phone && (card.w * v.zoom > room || card.x * v.zoom + v.x < 0)) {
          const zoom = Math.max(Math.min(v.zoom, REVEAL_ZOOM), Math.min(v.zoom, room / card.w));
          v = { x: MARGIN - card.x * zoom, y: v.y + item.y * (v.zoom - zoom), zoom };
        }
        // what belongs to it comes along, the nearest first, while all of it has room
        let { y: top } = item;
        let bottom = item.y + Math.min(item.h, (size.h * 0.6) / v.zoom);
        const others = also.flatMap((x) => layout.byId.get(x) ?? []).sort((a, b) => Math.abs(a.y - item.y) - Math.abs(b.y - item.y));
        for (const o of others) {
          const [a, b] = [Math.min(top, o.y), Math.max(bottom, o.y + o.h)];
          if ((b - a) * v.zoom > size.h - 2 * MARGIN) break;
          [top, bottom] = [a, b];
        }
        const shift = (at: number, length: number, from: number, all: number) => {
          const a = at * v.zoom + from;
          const b = a + length * v.zoom;
          if (length * v.zoom > all - 2 * MARGIN || a < 4) return a < 4 || a > all * 0.4 ? MARGIN - a : 0;
          return b > all - MARGIN ? all - MARGIN - b : 0;
        };
        const next = { x: phone ? v.x : v.x + shift(item.x, item.w, v.x, size.w), y: v.y + shift(top, bottom - top, v.y, size.h), zoom: v.zoom };
        // nothing stands above the first function
        next.y = Math.min(next.y, Math.max(MARGIN, now.current.y));
        if (!phone) {
          const at = { x: item.x * next.zoom + next.x, y: item.y * next.zoom + next.y, w: item.w * next.zoom, h: Math.min(item.h * next.zoom, size.h * 0.5) };
          const [dx, dy] = offCard(at);
          next.x += dx;
          next.y += dy;
          // moved up over the card, what belongs to the item would leave at the top: a little smaller, all of it has room
          const least = item.y + at.h / next.zoom;
          const floor = at.y + at.h + dy;
          const zoom = (floor - 8) / (least - top);
          if (dy < 0 && top < item.y && top * next.zoom + next.y < 4 && zoom >= REVEAL_ZOOM && zoom < next.zoom) {
            next.x += item.x * (next.zoom - zoom);
            next.y = floor - least * zoom;
            next.zoom = zoom;
          }
        }
        if (next.x === now.current.x && next.y === now.current.y && next.zoom === now.current.zoom) return;
        auto.current = null;
        go(next);
        onCamera({ ...next });
      },
      pan: (dx, dy) => {
        auto.current = null;
        const v = { ...now.current, x: now.current.x + dx, y: now.current.y + dy };
        go(v, false);
        onCamera({ ...v });
      },
      zoom: () => now.current.zoom,
    }),
    [fitted, go, layout, offCard, onCamera, phone, size],
  );

  // the window with a margin; only leaving it, or another zoom, changes what is mounted
  const area = useRef<{ zoom: number; w: number; h: number; box: Area } | null>(null);
  const seen: Area = { x: -view.x / view.zoom, y: -view.y / view.zoom, w: size.w / view.zoom, h: size.h / view.zoom };
  const a = area.current;
  const inside = a && a.zoom === view.zoom && a.w === size.w && a.h === size.h && seen.x >= a.box.x && seen.y >= a.box.y && seen.x + seen.w <= a.box.x + a.box.w && seen.y + seen.h <= a.box.y + a.box.h;
  if (!inside) {
    const mx = Math.min(seen.w * 0.35, 500);
    const my = Math.min(seen.h * 0.35, 500);
    area.current = { zoom: view.zoom, w: size.w, h: size.h, box: { x: seen.x - mx, y: seen.y - my, w: seen.w + 2 * mx, h: seen.h + 2 * my } };
  }
  const box = area.current!.box;
  const mounted = useMemo(() => mountedItems(layout, box, selected), [layout, box, selected]);
  const far = view.zoom < FAR_ZOOM;
  useEffect(() => onFar(far), [far, onFar]);

  const { back, front, shown } = useMemo(() => {
    const here = new Set(mounted.items.map((i) => i.id));
    const covered = mounted.folds;
    return {
      back: mounted.items.filter((i) => i.kind === 'fn' || i.kind === 'call' || i.kind === 'frame').sort((x, y) => x.depth - y.depth),
      front: mounted.items.filter((i): i is Placed => i.kind !== 'fn' && i.kind !== 'call' && i.kind !== 'frame'),
      shown: (parent: string | null) => parent === null || (here.has(parent) && !covered.has(parent)),
    };
  }, [mounted]);
  const near = useCallback(
    (points: readonly [number, number][]) => {
      const xs = points.map((p) => p[0]);
      const ys = points.map((p) => p[1]);
      const x = Math.min(...xs);
      const y = Math.min(...ys);
      return touches({ x, y, w: Math.max(...xs) - x + 1, h: Math.max(...ys) - y + 1 }, box);
    },
    [box],
  );

  const spot = (v: Viewport) => {
    const p = pointer.current ?? { x: size.w / 2, y: size.h / 3 };
    return { x: (p.x - v.x) / v.zoom, y: (p.y - v.y) / v.zoom };
  };
  return (
    <div
      ref={host}
      style={{ position: 'absolute', inset: 0 }}
      data-testid="atto-canvas"
      data-mounted={mounted.items.length + mounted.groups.length}
      onPointerMove={(e) => {
        const r = host.current?.getBoundingClientRect();
        if (r) pointer.current = { x: e.clientX - r.left, y: e.clientY - r.top };
      }}
      onContextMenu={(e) => e.preventDefault()}
    >
      <ReactFlow
        nodes={[]}
        edges={[]}
        defaultViewport={first.current ?? undefined}
        minZoom={MIN_ZOOM}
        maxZoom={MAX_ZOOM}
        panOnDrag={[0, 1, 2]}
        zoomOnDoubleClick={false}
        nodesFocusable={false}
        edgesFocusable={false}
        disableKeyboardA11y
        selectionKeyCode={null}
        panActivationKeyCode={null}
        zoomActivationKeyCode={null}
        deleteKeyCode={null}
        colorMode={theme.palette.mode}
        proOptions={{ hideAttribution: true }}
        onPaneClick={onPane}
        onMove={(event, v) => {
          const was = now.current.zoom;
          now.current = v;
          setView(v);
          // a program's own move is no wish to open something
          if (event) auto.current = null;
          if (!event || v.zoom === was) return;
          if (v.zoom > was && v.zoom >= OPEN_ZOOM) onZoomOpen(spot(v));
          else if (v.zoom < was && v.zoom < CLOSE_ZOOM) onZoomClose();
        }}
        onMoveEnd={(event, v) => event && onCamera({ ...v })}
      >
        <Background variant={BackgroundVariant.Dots} gap={24} size={1} color={theme.palette.hlg.canvasDots} />
        {!phone && <Controls position="bottom-left" showInteractive={false} showFitView={false} aria-label="Zoom controls" />}
        <ViewportPortal>
          <div className="atto-layer" aria-hidden>
            {back.map((i) => (
              <Box key={i.id} item={i} fold={mounted.folds.get(i.id)} />
            ))}
            <Wires layout={layout} shown={shown} near={near} lit={lit} causes={causes} far={far} onSelect={onBead} />
            {front.map((i) => (
              <Box key={i.id} item={i} fold={mounted.folds.get(i.id)} />
            ))}
            {mounted.groups.map((g) => (
              <div key={g.id} className="atto-at atto-fold" style={{ left: g.x, top: g.y, width: g.w, height: g.h, fontSize: 60 }}>
                {g.n} functions
              </div>
            ))}
          </div>
        </ViewportPortal>
      </ReactFlow>
    </div>
  );
});
