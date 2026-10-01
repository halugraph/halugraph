/**
 * Zoomable, pannable image (the viewer's lightbox): starts fitted; wheel / pinch zooms around the
 * pointer, drag pans, double-click toggles fit ↔ 100 %, and the parent drives zoom in / out / fit / 100 %
 * through `command` (toolbar buttons and the + - 0 1 keys).
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type PointerEvent, type WheelEvent } from 'react';
import { Box } from '@mui/material';
import { fitTransform, stepZoom, zoomAround } from './model';

export type ZoomCommand = { kind: 'in' | 'out' | 'fit' | 'actual'; seq: number };

export interface ImageStageProps {
  src: string;
  alt: string;
  /** Draw on white (sketches). */
  paper?: boolean;
  command: ZoomCommand | null;
  /** Current zoom (for the toolbar): the scale, and whether the view is "fit". */
  onZoom?(scale: number, fit: boolean): void;
  onError?(): void;
}

interface View {
  scale: number;
  tx: number;
  ty: number;
  fit: boolean;
}

const MIN_SCALE = 0.05;
const MAX_SCALE = 16;
const clamp = (s: number) => Math.min(MAX_SCALE, Math.max(MIN_SCALE, s));

/** The image stage. */
export function ImageStage({ src, alt, paper = false, command, onZoom, onError }: ImageStageProps) {
  const box = useRef<HTMLDivElement | null>(null);
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null);
  const [view, setView] = useState<View>({ scale: 1, tx: 0, ty: 0, fit: true });
  const drag = useRef<{ id: number; x: number; y: number; tx: number; ty: number } | null>(null);

  const size = () => {
    const r = box.current?.getBoundingClientRect();
    return { w: r?.width ?? 0, h: r?.height ?? 0 };
  };

  const fitNow = useCallback(() => {
    if (!natural) return;
    const { w, h } = size();
    const f = fitTransform(natural.w, natural.h, w, h);
    setView({ ...f, fit: true });
  }, [natural]);

  const viewRef = useRef(view);
  viewRef.current = view;

  // Fit on load and whenever the box resizes while fitted.
  useLayoutEffect(() => {
    fitNow();
  }, [fitNow]);
  useEffect(() => {
    const el = box.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      if (viewRef.current.fit) fitNow();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [fitNow]);

  useEffect(() => {
    onZoom?.(view.scale, view.fit);
  }, [view.scale, view.fit, onZoom]);

  const zoomTo = useCallback((next: number, at?: { x: number; y: number }) => {
    const { w, h } = size();
    const p = at ?? { x: w / 2, y: h / 2 };
    setView((v) => {
      const s = clamp(next);
      return { scale: s, ...zoomAround(v.scale, v.tx, v.ty, s, p), fit: false };
    });
  }, []);

  // Toolbar / keyboard commands.
  useEffect(() => {
    if (!command) return;
    if (command.kind === 'fit') fitNow();
    else if (command.kind === 'actual') zoomTo(1);
    else zoomTo(stepZoom(viewRef.current.scale, command.kind === 'in' ? 1 : -1));
  }, [command, fitNow, zoomTo]);

  const local = (clientX: number, clientY: number) => {
    const r = box.current?.getBoundingClientRect();
    return { x: clientX - (r?.left ?? 0), y: clientY - (r?.top ?? 0) };
  };

  const onWheel = (e: WheelEvent<HTMLDivElement>) => {
    // trackpads send small deltas (pinch = ctrl+wheel): zoom smoothly either way
    const factor = Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015));
    zoomTo(viewRef.current.scale * factor, local(e.clientX, e.clientY));
  };

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY, tx: viewRef.current.tx, ty: viewRef.current.ty };
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    setView((v) => ({ ...v, tx: d.tx + e.clientX - d.x, ty: d.ty + e.clientY - d.y, fit: false }));
  };
  const onPointerUp = (e: PointerEvent<HTMLDivElement>) => {
    if (drag.current?.id === e.pointerId) drag.current = null;
  };

  return (
    <Box
      ref={box}
      data-testid="image-stage"
      data-zoom={Math.round(view.scale * 100)}
      onWheel={onWheel}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onDoubleClick={(e) => {
        if (viewRef.current.fit) zoomTo(1, local(e.clientX, e.clientY));
        else fitNow();
      }}
      sx={(t) => ({
        position: 'absolute',
        inset: 0,
        overflow: 'hidden',
        cursor: drag.current ? 'grabbing' : 'grab',
        touchAction: 'none',
        userSelect: 'none',
        // a quiet checkerboard shows transparency
        backgroundColor: t.palette.hlg.editor,
        backgroundImage: `linear-gradient(45deg, ${t.palette.hlg.hover} 25%, transparent 25%), linear-gradient(-45deg, ${t.palette.hlg.hover} 25%, transparent 25%), linear-gradient(45deg, transparent 75%, ${t.palette.hlg.hover} 75%), linear-gradient(-45deg, transparent 75%, ${t.palette.hlg.hover} 75%)`,
        backgroundSize: '20px 20px',
        backgroundPosition: '0 0, 0 10px, 10px -10px, -10px 0',
      })}
    >
      <Box
        component="img"
        src={src}
        alt={alt}
        draggable={false}
        onLoad={(e) => {
          const img = e.currentTarget;
          setNatural({ w: img.naturalWidth || 1, h: img.naturalHeight || 1 });
        }}
        onError={() => onError?.()}
        sx={{
          position: 'absolute',
          left: 0,
          top: 0,
          transformOrigin: '0 0',
          transform: `translate(${view.tx}px, ${view.ty}px) scale(${view.scale})`,
          maxWidth: 'none',
          visibility: natural ? 'visible' : 'hidden',
          imageRendering: view.scale >= 3 ? 'pixelated' : 'auto',
          bgcolor: paper ? '#fff' : 'transparent',
          boxShadow: paper ? '0 2px 12px rgba(0,0,0,0.25)' : 'none',
        }}
      />
    </Box>
  );
}
