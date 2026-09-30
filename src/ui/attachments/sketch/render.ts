/**
 * Draw a sketch with the Canvas 2D API — the same code paints the on-screen layers and the exported
 * PNG. Only a subset of CanvasRenderingContext2D is used (`Ctx`), so tests can record the calls.
 */
import {
  FILL_ALPHA,
  MARKER_ALPHA,
  PAPER_COLORS,
  TEXT_LINE_HEIGHT,
  arrowHead,
  isFreehand,
  pressureWidth,
  rectFromPoints,
  rectsIntersect,
  strokeBounds,
  type FreehandStroke,
  type Paper,
  type Rect,
  type ShapeStroke,
  type Sketch,
  type Stroke,
  type TextStroke,
} from './model';

export type Ctx = Pick<
  CanvasRenderingContext2D,
  | 'save'
  | 'restore'
  | 'beginPath'
  | 'moveTo'
  | 'lineTo'
  | 'quadraticCurveTo'
  | 'closePath'
  | 'stroke'
  | 'fill'
  | 'arc'
  | 'ellipse'
  | 'rect'
  | 'fillRect'
  | 'clearRect'
  | 'strokeRect'
  | 'fillText'
  | 'drawImage'
  | 'setLineDash'
  | 'clip'
  | 'strokeStyle'
  | 'fillStyle'
  | 'lineWidth'
  | 'lineCap'
  | 'lineJoin'
  | 'globalAlpha'
  | 'font'
  | 'textBaseline'
>;

/** Font of text strokes: a friendly, legible sans (the agent must be able to read it). */
export const SKETCH_FONT_STACK = '"Segoe UI", system-ui, -apple-system, Roboto, "Helvetica Neue", Arial, sans-serif';

export function sketchFont(size: number): string {
  return `600 ${size}px ${SKETCH_FONT_STACK}`;
}

/** Fill the paper colour (transparent paper is cleared). */
export function drawPaper(ctx: Ctx, paper: Paper, width: number, height: number): void {
  ctx.clearRect(0, 0, width, height);
  if (paper === 'transparent') return;
  ctx.save();
  ctx.fillStyle = PAPER_COLORS[paper];
  ctx.fillRect(0, 0, width, height);
  ctx.restore();
}

function freehandPath(ctx: Ctx, s: FreehandStroke): void {
  const pts = s.points;
  ctx.beginPath();
  ctx.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length - 1; i++) {
    const mx = (pts[i][0] + pts[i + 1][0]) / 2;
    const my = (pts[i][1] + pts[i + 1][1]) / 2;
    ctx.quadraticCurveTo(pts[i][0], pts[i][1], mx, my);
  }
  const last = pts[pts.length - 1];
  ctx.lineTo(last[0], last[1]);
}

function samePressure(s: FreehandStroke): boolean {
  const p0 = s.points[0][2];
  for (const p of s.points) if (Math.abs(p[2] - p0) > 0.02) return false;
  return true;
}

function drawFreehand(ctx: Ctx, s: FreehandStroke): void {
  const pts = s.points;
  if (pts.length === 0) return;
  const marker = s.kind === 'marker';
  ctx.globalAlpha = marker ? MARKER_ALPHA : 1;
  ctx.strokeStyle = s.color;
  ctx.fillStyle = s.color;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  if (pts.length === 1) {
    const w = marker ? s.width : pressureWidth(s.width, pts[0][2]);
    ctx.beginPath();
    ctx.arc(pts[0][0], pts[0][1], w / 2, 0, Math.PI * 2);
    ctx.fill();
    return;
  }
  // Markers are one stroked path (overlapping translucent pieces would darken); so is a pen at
  // constant pressure (mouse, touch), smoothed through the midpoints.
  if (marker || samePressure(s)) {
    ctx.lineWidth = marker ? s.width : pressureWidth(s.width, pts[0][2]);
    freehandPath(ctx, s);
    ctx.stroke();
    return;
  }
  // A pressure pen is ONE filled outline (left edge forward, round cap, right edge back, round cap):
  // one fill per stroke keeps a full redraw of thousands of strokes fast.
  freehandOutline(ctx, s);
  ctx.fill();
}

/** Trace the variable-width outline of a pressure pen stroke (≥ 2 points) as a closed path. */
export function freehandOutline(ctx: Ctx, s: FreehandStroke): void {
  const pts = s.points;
  const n = pts.length;
  const nx: number[] = new Array(n);
  const ny: number[] = new Array(n);
  const r: number[] = new Array(n);
  for (let i = 0; i < n; i++) {
    const a = pts[Math.max(0, i - 1)];
    const b = pts[Math.min(n - 1, i + 1)];
    let tx = b[0] - a[0];
    let ty = b[1] - a[1];
    const len = Math.hypot(tx, ty);
    if (len === 0) {
      tx = 1;
      ty = 0;
    } else {
      tx /= len;
      ty /= len;
    }
    nx[i] = -ty;
    ny[i] = tx;
    r[i] = pressureWidth(s.width, pts[i][2]) / 2;
  }
  ctx.beginPath();
  ctx.moveTo(pts[0][0] + nx[0] * r[0], pts[0][1] + ny[0] * r[0]);
  for (let i = 1; i < n; i++) ctx.lineTo(pts[i][0] + nx[i] * r[i], pts[i][1] + ny[i] * r[i]);
  const endAngle = Math.atan2(ny[n - 1], nx[n - 1]);
  ctx.arc(pts[n - 1][0], pts[n - 1][1], r[n - 1], endAngle, endAngle - Math.PI, true);
  for (let i = n - 1; i >= 0; i--) ctx.lineTo(pts[i][0] - nx[i] * r[i], pts[i][1] - ny[i] * r[i]);
  const startAngle = Math.atan2(ny[0], nx[0]);
  ctx.arc(pts[0][0], pts[0][1], r[0], startAngle + Math.PI, startAngle, true);
  ctx.closePath();
}

function drawShape(ctx: Ctx, s: ShapeStroke): void {
  ctx.globalAlpha = 1;
  ctx.strokeStyle = s.color;
  ctx.fillStyle = s.color;
  ctx.lineWidth = s.width;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.beginPath();
  switch (s.kind) {
    case 'line':
    case 'arrow':
      ctx.moveTo(s.from[0], s.from[1]);
      ctx.lineTo(s.to[0], s.to[1]);
      if (s.kind === 'arrow') {
        const [l, r] = arrowHead(s.from, s.to, s.width);
        ctx.moveTo(l[0], l[1]);
        ctx.lineTo(s.to[0], s.to[1]);
        ctx.lineTo(r[0], r[1]);
      }
      break;
    case 'rect': {
      const r = rectFromPoints(s.from, s.to);
      ctx.rect(r.x, r.y, r.width, r.height);
      break;
    }
    case 'ellipse': {
      const r = rectFromPoints(s.from, s.to);
      ctx.ellipse(r.x + r.width / 2, r.y + r.height / 2, r.width / 2, r.height / 2, 0, 0, Math.PI * 2);
      break;
    }
  }
  if (s.fill && (s.kind === 'rect' || s.kind === 'ellipse')) {
    ctx.globalAlpha = FILL_ALPHA;
    ctx.fill();
    ctx.globalAlpha = 1;
  }
  ctx.stroke();
}

function drawText(ctx: Ctx, s: TextStroke): void {
  ctx.globalAlpha = 1;
  ctx.fillStyle = s.color;
  ctx.font = sketchFont(s.size);
  ctx.textBaseline = 'top';
  const lines = s.text.split('\n');
  for (let i = 0; i < lines.length; i++) ctx.fillText(lines[i], s.at[0], s.at[1] + i * s.size * TEXT_LINE_HEIGHT);
}

/** Draw one stroke (state is saved and restored around it). */
export function drawStroke(ctx: Ctx, s: Stroke): void {
  ctx.save();
  if (isFreehand(s)) drawFreehand(ctx, s);
  else if (s.kind === 'text') drawText(ctx, s);
  else drawShape(ctx, s);
  ctx.restore();
}

export interface RenderOptions {
  /** The decoded background image (skipped when null / not loaded yet). */
  background?: CanvasImageSource | null;
  /** Strokes not to draw (e.g. the ones being dragged, drawn on the overlay instead). */
  skip?: ReadonlySet<string>;
  /** Paint the paper colour first (default true). */
  paper?: boolean;
}

/** Paper, background image (at its opacity) and every stroke, bottom to top. */
export function renderSketch(ctx: Ctx, sketch: Sketch, opts: RenderOptions = {}): void {
  if (opts.paper !== false) drawPaper(ctx, sketch.paper, sketch.width, sketch.height);
  const bg = sketch.background;
  if (bg && opts.background) {
    ctx.save();
    ctx.globalAlpha = bg.opacity;
    ctx.drawImage(opts.background, bg.x, bg.y, bg.width, bg.height);
    ctx.restore();
  }
  for (const s of sketch.strokes) if (!opts.skip?.has(s.id)) drawStroke(ctx, s);
}

/** Dashed selection frame (on the overlay), `scale` = paper px per screen px so the dash stays crisp. */
export function drawSelectionFrame(ctx: Ctx, r: Rect, color: string, scale: number): void {
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.5 * scale;
  ctx.setLineDash([6 * scale, 4 * scale]);
  const pad = 4 * scale;
  ctx.strokeRect(r.x - pad, r.y - pad, r.width + 2 * pad, r.height + 2 * pad);
  ctx.restore();
}

/** The eraser's round brush outline (on the overlay). */
export function drawBrushOutline(ctx: Ctx, x: number, y: number, radius: number, scale: number, dark: boolean): void {
  ctx.save();
  ctx.lineWidth = 1.5 * scale;
  ctx.strokeStyle = dark ? 'rgba(255,255,255,0.9)' : 'rgba(0,0,0,0.75)';
  ctx.fillStyle = dark ? 'rgba(255,255,255,0.12)' : 'rgba(0,0,0,0.06)';
  ctx.beginPath();
  ctx.arc(x, y, radius, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
  ctx.restore();
}

/**
 * True when `next` is `prev` plus exactly one stroke on top (same paper, size, background and every
 * earlier stroke object) — then the cached layer only needs that stroke drawn.
 */
export function isAppend(prev: Sketch, next: Sketch): boolean {
  if (prev.width !== next.width || prev.height !== next.height || prev.paper !== next.paper || prev.background !== next.background) return false;
  if (next.strokes.length !== prev.strokes.length + 1) return false;
  for (let i = 0; i < prev.strokes.length; i++) if (prev.strokes[i] !== next.strokes[i]) return false;
  return true;
}

/** Region (paper px) that must be repainted between two renders of the same paper, or a verdict. */
export type Damage = { kind: 'none' } | { kind: 'full' } | { kind: 'region'; rect: Rect };

/** A region above this share of the paper is repainted whole (a clip would not save anything). */
export const MAX_REGION_SHARE = 0.5;

/**
 * What changed on screen from (prev, prevSkip) to (next, nextSkip): strokes that appeared or vanished
 * (by object identity) give a damaged region (their bounds, padded to whole pixels); a different
 * paper, size or background means a full repaint. Drawing order matters, so a pure reorder of the same
 * strokes also damages their area.
 */
export function damage(prev: Sketch, prevSkip: ReadonlySet<string>, next: Sketch, nextSkip: ReadonlySet<string>): Damage {
  if (prev.width !== next.width || prev.height !== next.height || prev.paper !== next.paper || prev.background !== next.background) return { kind: 'full' };
  const visible = (sk: Sketch, skip: ReadonlySet<string>) => sk.strokes.filter((s) => !skip.has(s.id));
  const a = visible(prev, prevSkip);
  const b = visible(next, nextSkip);
  const inA = new Set(a);
  const inB = new Set(b);
  const changed: Stroke[] = [];
  for (const s of a) if (!inB.has(s)) changed.push(s);
  for (const s of b) if (!inA.has(s)) changed.push(s);
  if (changed.length === 0) {
    // Same strokes: an order change (bring to front) repaints the strokes that moved in the order.
    let same = a.length === b.length;
    for (let i = 0; same && i < a.length; i++) same = a[i] === b[i];
    if (same) return { kind: 'none' };
    for (let i = 0; i < b.length; i++) if (a[i] !== b[i]) changed.push(b[i]);
  }
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const s of changed) {
    const r = strokeBounds(s);
    x0 = Math.min(x0, r.x);
    y0 = Math.min(y0, r.y);
    x1 = Math.max(x1, r.x + r.width);
    y1 = Math.max(y1, r.y + r.height);
  }
  // Anti-aliased edges reach ~1 px further; whole pixels avoid seams.
  x0 = Math.max(0, Math.floor(x0) - 2);
  y0 = Math.max(0, Math.floor(y0) - 2);
  x1 = Math.min(next.width, Math.ceil(x1) + 2);
  y1 = Math.min(next.height, Math.ceil(y1) + 2);
  if (x1 <= x0 || y1 <= y0) return { kind: 'none' };
  const rect = { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
  if (rect.width * rect.height > MAX_REGION_SHARE * next.width * next.height) return { kind: 'full' };
  return { kind: 'region', rect };
}

/** Repaint one region: paper, background and the strokes touching it, clipped to the region. */
export function renderRegion(ctx: Ctx, sketch: Sketch, rect: Rect, opts: RenderOptions = {}): void {
  ctx.save();
  ctx.beginPath();
  ctx.rect(rect.x, rect.y, rect.width, rect.height);
  ctx.clip();
  ctx.clearRect(rect.x, rect.y, rect.width, rect.height);
  if (sketch.paper !== 'transparent') {
    ctx.fillStyle = PAPER_COLORS[sketch.paper];
    ctx.fillRect(rect.x, rect.y, rect.width, rect.height);
  }
  const bg = sketch.background;
  if (bg && opts.background && rectsIntersect(rect, bg)) {
    ctx.save();
    ctx.globalAlpha = bg.opacity;
    ctx.drawImage(opts.background, bg.x, bg.y, bg.width, bg.height);
    ctx.restore();
  }
  for (const s of sketch.strokes) if (!opts.skip?.has(s.id) && rectsIntersect(strokeBounds(s), rect)) drawStroke(ctx, s);
  ctx.restore();
}
