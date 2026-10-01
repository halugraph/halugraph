/**
 * The drawing surface of the sketch pad: the paper (two stacked canvases at the paper's pixel size,
 * shown scaled to fit) and the pointer gestures of every tool.
 *
 * Performance: the **base** canvas caches paper + background + committed strokes and is only fully
 * redrawn when the document changes in a way other than "one stroke added" (then just that stroke is
 * drawn on top). The **overlay** canvas shows what is in progress (the stroke being drawn, a shape, the
 * selection frame, the eraser ring) and is redrawn at most once per animation frame. Gestures live in a
 * ref, never in React state; a finished gesture dispatches ONE `commit` (= one undo step).
 *
 * Gestures belong to the whole stage, not only the paper: a line may start in the grey margin and run
 * onto the paper (the canvas clips it), a selection box may start beside the paper, and a drag there
 * never selects the pad's text. Text is only placed on the paper.
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type DragEvent as ReactDragEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { Box, Typography } from '@mui/material';
import { useTheme } from '@mui/material/styles';
import { toolCursor } from './cursors';
import { currentWidth, type EditorAction, type EditorState } from './editorState';
import { FreehandBuilder, acceptPointer, constrainShape, fitScale, inputPressure, isTinyShape, toPaper } from './input';
import {
  MARKER_FACTOR,
  PAPER_COLORS,
  addStroke,
  createIdSource,
  erasePartial,
  eraseStrokes,
  eraserRadiusFor,
  moveStrokes,
  rectFromPoints,
  strokeAt,
  strokesInRect,
  textSizeFor,
  unionBounds,
  type FreehandKind,
  type Rect,
  type ShapeKind,
  type Sketch,
  type Stroke,
  type TextStroke,
  type Vec,
} from './model';
import { damage, drawBrushOutline, drawSelectionFrame, drawStroke, isAppend, renderRegion, renderSketch, sketchFont } from './render';

type Gesture =
  | { kind: 'freehand'; pointerId: number; builder: FreehandBuilder; stroke: FreehandKind; color: string; width: number }
  | { kind: 'shape'; pointerId: number; shape: ShapeKind; start: Vec; current: Vec; shift: boolean; alt: boolean }
  | { kind: 'erase'; pointerId: number; last: Vec; working: readonly Stroke[]; nextId: () => string }
  | { kind: 'move'; pointerId: number; start: Vec; delta: Vec; ids: ReadonlySet<string>; layer: HTMLCanvasElement | null; box: Rect | null }
  | { kind: 'marquee'; pointerId: number; start: Vec; current: Vec; base: readonly string[] };

export interface SketchStageProps {
  state: EditorState;
  dispatch: Dispatch<EditorAction>;
  /** Decoded background image (null while loading / none). */
  background: CanvasImageSource | null;
  /** Image files dropped on the paper (→ background). */
  onDropImages: (files: File[]) => void;
  /** Set while a pointer gesture is in progress (the pad ignores undo / tool keys meanwhile). */
  busyRef?: { current: boolean };
}

const EMPTY: ReadonlySet<string> = new Set();

/** Where a stroke starts to type into (text tool): the click is the middle of the first line. */
function textAnchor(p: Vec, size: number): Vec {
  return [Math.round(p[0]), Math.round(p[1] - size * 0.6)];
}

export function SketchStage({ state, dispatch, background, onDropImages, busyRef }: SketchStageProps) {
  const theme = useTheme();
  const sketch = state.history.present;
  const wrapRef = useRef<HTMLDivElement>(null);
  const paperRef = useRef<HTMLDivElement>(null);
  const baseRef = useRef<HTMLCanvasElement>(null);
  const overlayRef = useRef<HTMLCanvasElement>(null);
  const [area, setArea] = useState({ width: 0, height: 0 });
  const [dropping, setDropping] = useState(false);
  /** Strokes hidden on the base layer while they are dragged (drawn moved on the overlay). */
  const [dragHidden, setDragHidden] = useState<ReadonlySet<string>>(EMPTY);

  const gestureRef = useRef<Gesture | null>(null);
  // Every write goes through here so the pad knows when a gesture is running.
  const gesture = useMemo(
    () => ({
      get current() {
        return gestureRef.current;
      },
      set current(g: Gesture | null) {
        gestureRef.current = g;
        if (busyRef) busyRef.current = g !== null;
      },
    }),
    [busyRef],
  );
  const hover = useRef<Vec | null>(null);
  const penSeen = useRef(false);
  const frame = useRef(0);
  const stateRef = useRef(state);
  stateRef.current = state;

  useLayoutEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const measure = () => setArea({ width: el.clientWidth, height: el.clientHeight });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const scale = fitScale(area, sketch);
  const scaleRef = useRef(scale);
  scaleRef.current = scale;
  const dark = sketch.paper === 'dark';
  const accent = theme.palette.primary.main;

  // ---- base layer (cached strokes) -------------------------------------------------------------
  const textId = state.text?.id ?? null;
  const skip = useMemo(() => {
    if (!textId && dragHidden.size === 0) return EMPTY;
    const s = new Set(dragHidden);
    if (textId) s.add(textId);
    return s;
  }, [textId, dragHidden]);
  const drawn = useRef<{ sketch: Sketch; background: CanvasImageSource | null; skip: ReadonlySet<string> } | null>(null);

  const drawBase = useCallback((doc: Sketch, bg: CanvasImageSource | null, hidden: ReadonlySet<string>, force = false) => {
    const canvas = baseRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    const prev = drawn.current;
    if (!force && prev && prev.background === bg && prev.skip === hidden && isAppend(prev.sketch, doc)) {
      drawStroke(ctx, doc.strokes[doc.strokes.length - 1]);
    } else {
      // Repaint only what changed (an erased stroke, an undo, a move) unless the whole paper did.
      const d = !force && prev && prev.background === bg ? damage(prev.sketch, prev.skip, doc, hidden) : ({ kind: 'full' } as const);
      if (d.kind === 'full') renderSketch(ctx, doc, { background: bg, skip: hidden });
      else if (d.kind === 'region') renderRegion(ctx, doc, d.rect, { background: bg, skip: hidden });
    }
    drawn.current = { sketch: doc, background: bg, skip: hidden };
  }, []);

  useLayoutEffect(() => {
    // Canvas size changes clear the bitmap: always a full redraw then.
    const canvas = baseRef.current;
    const resized = !!canvas && (canvas.width !== sketch.width || canvas.height !== sketch.height);
    if (canvas && resized) {
      canvas.width = sketch.width;
      canvas.height = sketch.height;
    }
    const overlay = overlayRef.current;
    if (overlay && (overlay.width !== sketch.width || overlay.height !== sketch.height)) {
      overlay.width = sketch.width;
      overlay.height = sketch.height;
    }
    drawBase(sketch, background, skip, resized);
  }, [sketch, background, skip, drawBase]);

  // ---- overlay (what is in progress) ------------------------------------------------------------
  const drawOverlay = useCallback(() => {
    frame.current = 0;
    const canvas = overlayRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    const st = stateRef.current;
    const doc = st.history.present;
    const px = 1 / scaleRef.current; // paper px per screen px
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    const g = gesture.current;
    if (g?.kind === 'freehand' && g.builder.points.length > 0) {
      drawStroke(ctx, { id: '~', kind: g.stroke, color: g.color, width: g.width, points: g.builder.points });
    } else if (g?.kind === 'shape') {
      const { from, to } = constrainShape(g.shape, g.start, g.current, { shift: g.shift, alt: g.alt });
      drawStroke(ctx, { id: '~', kind: g.shape, color: st.color, width: currentWidth(st), from, to, ...(st.fill ? { fill: true } : {}) });
    } else if (g?.kind === 'move' && g.layer) {
      // The dragged strokes were drawn once into their own bitmap; a frame is one drawImage.
      ctx.drawImage(g.layer, g.delta[0], g.delta[1]);
      if (g.box) drawSelectionFrame(ctx, { ...g.box, x: g.box.x + g.delta[0], y: g.box.y + g.delta[1] }, accent, px);
    } else if (g?.kind === 'marquee') {
      const r = rectFromPoints(g.start, g.current);
      ctx.save();
      ctx.fillStyle = 'rgba(0, 144, 255, 0.08)';
      ctx.fillRect(r.x, r.y, r.width, r.height);
      ctx.restore();
      drawSelectionFrame(ctx, { x: r.x + 4 * px, y: r.y + 4 * px, width: Math.max(0, r.width - 8 * px), height: Math.max(0, r.height - 8 * px) }, accent, px);
    }
    if (!(g?.kind === 'move' && g.layer) && st.selection.length > 0) {
      const sel = new Set(st.selection);
      const box = unionBounds(doc.strokes.filter((s) => sel.has(s.id)));
      if (box) drawSelectionFrame(ctx, box, accent, px);
    }
    if (st.tool === 'eraser' && hover.current) {
      drawBrushOutline(ctx, hover.current[0], hover.current[1], eraserRadiusFor(currentWidth(st)), px, doc.paper === 'dark');
    }
  }, [accent]);

  const scheduleOverlay = useCallback(() => {
    if (frame.current) return;
    frame.current = requestAnimationFrame(drawOverlay);
  }, [drawOverlay]);

  useEffect(() => {
    scheduleOverlay();
  }, [state.selection, state.tool, state.widthIndex, sketch, scale, scheduleOverlay]);

  useEffect(
    () => () => {
      if (frame.current) cancelAnimationFrame(frame.current);
    },
    [],
  );

  // An eraser drag redraws the base layer with its working copy, at most once per frame.
  const eraseFrame = useRef(0);
  const scheduleEraseRedraw = useCallback(() => {
    if (eraseFrame.current) return;
    eraseFrame.current = requestAnimationFrame(() => {
      eraseFrame.current = 0;
      const g = gesture.current;
      if (g?.kind !== 'erase') return;
      const doc = stateRef.current.history.present;
      drawBase({ ...doc, strokes: g.working }, background, EMPTY);
    });
  }, [background, drawBase]);

  // ---- pointer gestures -----------------------------------------------------------------------
  const pos = (e: { clientX: number; clientY: number }): Vec => {
    const el = overlayRef.current;
    if (!el) return [0, 0];
    return toPaper(e.clientX, e.clientY, el.getBoundingClientRect(), stateRef.current.history.present);
  };

  const startText = (p: Vec) => {
    const st = stateRef.current;
    const doc = st.history.present;
    const texts = doc.strokes.filter((s): s is TextStroke => s.kind === 'text');
    const hit = strokeAt(texts, p, 4 / scaleRef.current) as TextStroke | null;
    if (hit) {
      dispatch({ type: 'textStart', draft: { id: hit.id, at: hit.at, text: hit.text, color: hit.color, size: hit.size } });
      return;
    }
    const size = textSizeFor(currentWidth(st));
    dispatch({ type: 'textStart', draft: { id: null, at: textAnchor(p, size), text: '', color: st.color, size } });
  };

  const onPaper = (p: Vec) => {
    const doc = stateRef.current.history.present;
    return p[0] >= 0 && p[1] >= 0 && p[0] <= doc.width && p[1] <= doc.height;
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const verdict = acceptPointer(e.pointerType, penSeen.current);
    penSeen.current = verdict.penSeen;
    if (!verdict.accept || gesture.current) return;
    e.preventDefault();
    // preventDefault keeps the focus where it was (e.g. the name field); the pad's keys need it here.
    if (document.activeElement !== wrapRef.current) wrapRef.current?.focus({ preventScroll: true });
    const st = stateRef.current;
    const doc = st.history.present;
    const p = pos(e);
    hover.current = p;
    const width = currentWidth(st);
    if (st.text) {
      // A click outside the text box finishes the text (and does nothing else).
      dispatch({ type: 'textCommit' });
      if (st.tool === 'text') return;
    }
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // synthetic events in tests have no active pointer
    }
    switch (st.tool) {
      case 'pen':
      case 'marker': {
        const builder = new FreehandBuilder({ streamline: st.tool === 'pen' ? 0.45 : 0.3 });
        builder.add(p[0], p[1], inputPressure(e));
        gesture.current = { kind: 'freehand', pointerId: e.pointerId, builder, stroke: st.tool, color: st.color, width: st.tool === 'marker' ? width * MARKER_FACTOR : width };
        break;
      }
      case 'line':
      case 'arrow':
      case 'rect':
      case 'ellipse':
        gesture.current = { kind: 'shape', pointerId: e.pointerId, shape: st.tool, start: p, current: p, shift: e.shiftKey, alt: e.altKey };
        break;
      case 'eraser': {
        const nextId = createIdSource(doc.strokes);
        const radius = eraserRadiusFor(width);
        const working = st.eraserMode === 'partial' ? erasePartial(doc.strokes, p, p, radius, nextId) : eraseStrokes(doc.strokes, p, p, radius);
        gesture.current = { kind: 'erase', pointerId: e.pointerId, last: p, working, nextId };
        if (working !== doc.strokes) scheduleEraseRedraw();
        break;
      }
      case 'text':
        if (onPaper(p)) startText(p);
        return;
      case 'select': {
        const hit = strokeAt(doc.strokes, p, 6 / scaleRef.current);
        if (hit) {
          if (e.shiftKey) {
            const has = st.selection.includes(hit.id);
            dispatch({ type: 'select', ids: has ? st.selection.filter((id) => id !== hit.id) : [...st.selection, hit.id] });
            return;
          }
          const ids = st.selection.includes(hit.id) ? st.selection : [hit.id];
          if (ids !== st.selection) dispatch({ type: 'select', ids });
          gesture.current = { kind: 'move', pointerId: e.pointerId, start: p, delta: [0, 0], ids: new Set(ids), layer: null, box: null };
        } else {
          if (!e.shiftKey && st.selection.length > 0) dispatch({ type: 'select', ids: [] });
          gesture.current = { kind: 'marquee', pointerId: e.pointerId, start: p, current: p, base: e.shiftKey ? st.selection : [] };
        }
        break;
      }
    }
    scheduleOverlay();
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLElement>) => {
    const p = pos(e);
    hover.current = p;
    const g = gesture.current;
    const st = stateRef.current;
    if (!g) {
      if (st.tool === 'eraser') scheduleOverlay();
      else if (st.tool === 'select') {
        const hit = strokeAt(st.history.present.strokes, p, 6 / scaleRef.current);
        if (overlayRef.current) overlayRef.current.style.cursor = hit ? 'move' : 'default';
      }
      return;
    }
    if (e.pointerId !== g.pointerId) return;
    switch (g.kind) {
      case 'freehand': {
        const native = e.nativeEvent as PointerEvent;
        const events = typeof native.getCoalescedEvents === 'function' ? native.getCoalescedEvents() : [];
        for (const ev of events.length > 0 ? events : [native]) {
          const q = pos(ev);
          g.builder.add(q[0], q[1], inputPressure(ev));
        }
        break;
      }
      case 'shape':
        g.current = p;
        g.shift = e.shiftKey;
        g.alt = e.altKey;
        break;
      case 'erase': {
        const radius = eraserRadiusFor(currentWidth(st));
        const next = st.eraserMode === 'partial' ? erasePartial(g.working, g.last, p, radius, g.nextId) : eraseStrokes(g.working, g.last, p, radius);
        g.last = p;
        if (next !== g.working) {
          g.working = next;
          scheduleEraseRedraw();
        }
        break;
      }
      case 'move':
        if (!g.layer && (p[0] !== g.start[0] || p[1] !== g.start[1])) {
          const doc = st.history.present;
          const moving = doc.strokes.filter((s) => g.ids.has(s.id));
          g.layer = selectionLayer(moving, doc.width, doc.height);
          g.box = unionBounds(moving);
          setDragHidden(g.ids);
        }
        g.delta = [p[0] - g.start[0], p[1] - g.start[1]];
        break;
      case 'marquee':
        g.current = p;
        break;
    }
    scheduleOverlay();
  };

  const finish = (e: ReactPointerEvent<HTMLElement>, cancelled: boolean) => {
    const g = gesture.current;
    if (!g || e.pointerId !== g.pointerId) return;
    gesture.current = null;
    const st = stateRef.current;
    const doc = st.history.present;
    const nextId = () => createIdSource(doc.strokes)();
    if (cancelled) {
      if (g.kind === 'erase') drawBase(doc, background, skip, true);
      if (g.kind === 'move') setDragHidden(EMPTY);
      scheduleOverlay();
      return;
    }
    switch (g.kind) {
      case 'freehand': {
        const points = g.builder.finish();
        if (points.length > 0) dispatch({ type: 'commit', sketch: addStroke(doc, { id: nextId(), kind: g.stroke, color: g.color, width: g.width, points }) });
        break;
      }
      case 'shape': {
        const { from, to } = constrainShape(g.shape, g.start, g.current, { shift: g.shift, alt: g.alt });
        if (!isTinyShape(from, to)) {
          const fill = st.fill && (g.shape === 'rect' || g.shape === 'ellipse');
          dispatch({ type: 'commit', sketch: addStroke(doc, { id: nextId(), kind: g.shape, color: st.color, width: currentWidth(st), from, to, ...(fill ? { fill: true } : {}) }) });
        }
        break;
      }
      case 'erase':
        if (g.working !== doc.strokes) dispatch({ type: 'commit', sketch: { ...doc, strokes: g.working } });
        break;
      case 'move':
        setDragHidden(EMPTY);
        if (g.delta[0] !== 0 || g.delta[1] !== 0) dispatch({ type: 'commit', sketch: moveStrokes(doc, g.ids, g.delta[0], g.delta[1]) });
        break;
      case 'marquee': {
        const r = rectFromPoints(g.start, g.current);
        if (r.width < 2 && r.height < 2) break;
        const ids = strokesInRect(doc.strokes, r);
        dispatch({ type: 'select', ids: [...new Set([...g.base, ...ids])] });
        break;
      }
    }
    scheduleOverlay();
  };

  const onDoubleClick = (e: ReactMouseEvent<HTMLElement>) => {
    const st = stateRef.current;
    if (st.tool !== 'select') return;
    const p = pos(e);
    const texts = st.history.present.strokes.filter((s): s is TextStroke => s.kind === 'text');
    const hit = strokeAt(texts, p, 4 / scaleRef.current) as TextStroke | null;
    if (hit) dispatch({ type: 'textStart', draft: { id: hit.id, at: hit.at, text: hit.text, color: hit.color, size: hit.size } });
  };

  const onPointerLeave = () => {
    hover.current = null;
    if (stateRef.current.tool === 'eraser') scheduleOverlay();
  };

  // ---- drop images to trace ------------------------------------------------------------------
  const hasFiles = (dt: DataTransfer | null) => !!dt && Array.from(dt.types ?? []).includes('Files');
  const onDragOver = (e: ReactDragEvent) => {
    if (!hasFiles(e.dataTransfer)) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'copy';
    if (!dropping) setDropping(true);
  };
  const onDrop = (e: ReactDragEvent) => {
    if (!hasFiles(e.dataTransfer)) return;
    e.preventDefault();
    e.stopPropagation();
    setDropping(false);
    const images = Array.from(e.dataTransfer.files).filter((f) => f.type.startsWith('image/'));
    if (images.length > 0) onDropImages(images);
  };

  // ---- render ---------------------------------------------------------------------------------
  const width = currentWidth(state);
  const tip = (state.tool === 'marker' ? width * MARKER_FACTOR : width) * scale;
  const cursor = toolCursor(state.tool, tip);
  const empty = sketch.strokes.length === 0 && !sketch.background && !state.text;
  const paperColor = sketch.paper === 'transparent' ? 'transparent' : PAPER_COLORS[sketch.paper];
  const hintColor = dark ? 'rgba(255,255,255,0.42)' : 'rgba(0,0,0,0.38)';
  const selectionCount = state.selection.length;

  return (
    <Box
      ref={wrapRef}
      data-testid="sketch-stage"
      tabIndex={-1}
      aria-label="Drawing area"
      onDragOver={onDragOver}
      onDragLeave={() => setDropping(false)}
      onDrop={onDrop}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={(e) => finish(e, false)}
      onPointerCancel={(e) => finish(e, true)}
      onLostPointerCapture={(e) => finish(e, false)}
      onPointerLeave={onPointerLeave}
      // With the pointer captured by the stage, clicks land on the stage too.
      onDoubleClick={onDoubleClick}
      // The eraser's ring is drawn on the paper only; beside it, a crosshair shows where the pointer is.
      style={{ cursor: state.tool === 'eraser' ? 'crosshair' : cursor, touchAction: 'none' }}
      sx={{
        position: 'relative',
        outline: 'none',
        userSelect: 'none',
        WebkitUserSelect: 'none',
        flex: 1,
        minWidth: 0,
        minHeight: 0,
        overflow: 'hidden',
        bgcolor: 'hlg.editor',
        backgroundImage: `radial-gradient(${theme.palette.mode === 'dark' ? 'rgba(255,255,255,0.07)' : 'rgba(0,0,0,0.07)'} 1px, transparent 1px)`,
        backgroundSize: '18px 18px',
      }}
    >
      <Box
        ref={paperRef}
        data-testid="sketch-paper"
        data-paper={sketch.paper}
        sx={{
          position: 'absolute',
          left: '50%',
          top: '50%',
          width: sketch.width * scale,
          height: sketch.height * scale,
          transform: 'translate(-50%, -50%)',
          borderRadius: '3px',
          overflow: 'hidden',
          bgcolor: paperColor,
          boxShadow: theme.palette.mode === 'dark' ? '0 10px 40px rgba(0,0,0,0.55), 0 0 0 1px rgba(255,255,255,0.06)' : '0 10px 34px rgba(0,0,0,0.16), 0 0 0 1px rgba(0,0,0,0.06)',
          ...(sketch.paper === 'transparent'
            ? {
                backgroundImage: 'conic-gradient(#d9d9d9 25%, #ffffff 0 50%, #d9d9d9 0 75%, #ffffff 0)',
                backgroundSize: '20px 20px',
              }
            : {}),
          outline: dropping ? `3px dashed ${accent}` : 'none',
          outlineOffset: 4,
          transition: 'outline-color 120ms',
        }}
      >
        <canvas ref={baseRef} width={sketch.width} height={sketch.height} aria-hidden style={{ position: 'absolute', inset: 0, width: '100%', height: '100%' }} />
        <canvas
          ref={overlayRef}
          width={sketch.width}
          height={sketch.height}
          role="img"
          aria-label={`Sketch paper, ${sketch.width} × ${sketch.height}, ${sketch.strokes.length} ${sketch.strokes.length === 1 ? 'stroke' : 'strokes'}${selectionCount ? `, ${selectionCount} selected` : ''}`}
          data-testid="sketch-canvas"
          data-tool={state.tool}
          data-strokes={sketch.strokes.length}
          onContextMenu={(e) => e.preventDefault()}
          style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', cursor, touchAction: 'none' }}
        />
        {empty && (
          <Box sx={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', pointerEvents: 'none', textAlign: 'center', px: 4, color: hintColor }}>
            <Typography sx={{ fontSize: Math.max(16, 30 * scale), fontWeight: 600, letterSpacing: '-0.01em', color: 'inherit' }}>Draw anything ✏️</Typography>
            <Typography sx={{ fontSize: Math.max(12, 17 * scale), mt: 1, maxWidth: 520, color: 'inherit' }}>
              A layout, a mood, an arrow saying “this moves”… Paste a screenshot (Ctrl+V) or drop a picture to trace over it.
            </Typography>
          </Box>
        )}
        {state.text && (
          <TextBox
            key={state.text.id ?? `new:${state.text.at.join(',')}`}
            draft={state.text}
            scale={scale}
            onChange={(text) => dispatch({ type: 'textChange', text })}
            onCommit={(fromKey) => {
              dispatch({ type: 'textCommit' });
              if (fromKey) wrapRef.current?.focus({ preventScroll: true });
            }}
            dark={dark}
          />
        )}
      </Box>
    </Box>
  );
}

/** The strokes being dragged, rendered once into a bitmap of the paper's size. */
function selectionLayer(strokes: readonly Stroke[], width: number, height: number): HTMLCanvasElement | null {
  const layer = document.createElement('canvas');
  layer.width = width;
  layer.height = height;
  const ctx = layer.getContext('2d');
  if (!ctx) return null;
  for (const s of strokes) drawStroke(ctx, s);
  return layer;
}

/** The text being typed, over the paper at the text's position and scale. */
function TextBox(props: { draft: NonNullable<EditorState['text']>; scale: number; dark: boolean; onChange: (text: string) => void; onCommit: (fromKey: boolean) => void }) {
  const { draft, scale, dark, onChange, onCommit } = props;
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);
  const lines = draft.text.split('\n');
  const longest = lines.reduce((m, l) => Math.max(m, [...l].length), 0);
  const fontSize = draft.size * scale;
  return (
    <textarea
      ref={ref}
      aria-label="Sketch text (Enter to finish, Shift+Enter for a new line)"
      data-native-undo
      data-testid="sketch-text"
      value={draft.text}
      rows={lines.length}
      spellCheck={false}
      onChange={(e) => onChange(e.target.value)}
      onBlur={() => onCommit(false)}
      onPointerDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key === 'Escape' || (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing)) {
          e.preventDefault();
          e.stopPropagation();
          onCommit(true);
        }
      }}
      placeholder="Type…"
      style={{
        position: 'absolute',
        left: draft.at[0] * scale - 3,
        top: draft.at[1] * scale - 3,
        width: `calc(${Math.max(4, longest + 2) * 0.62}em + 8px)`,
        minWidth: 60,
        font: sketchFont(fontSize),
        lineHeight: 1.25,
        color: draft.color,
        caretColor: draft.color,
        background: dark ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.035)',
        border: `1.5px dashed ${dark ? 'rgba(255,255,255,0.5)' : 'rgba(0,0,0,0.35)'}`,
        borderRadius: 4,
        padding: 2,
        margin: 0,
        outline: 'none',
        resize: 'none',
        overflow: 'hidden',
        whiteSpace: 'pre',
        zIndex: 2,
      }}
    />
  );
}
