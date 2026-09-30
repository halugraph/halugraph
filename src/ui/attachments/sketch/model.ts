/**
 * The sketch pad's document model (spec §12 "Sketch…") — pure data and geometry, no React, no DOM.
 *
 * A sketch is a paper of `width × height` pixels with an optional background image to trace over and a
 * list of strokes, drawn in order (the last one on top). Strokes are immutable: every edit returns new
 * arrays / objects and keeps untouched strokes shared, so the undo stack stays cheap and per-stroke
 * caches (bounds) can live in WeakMaps.
 *
 * Stored as JSON (`serializeSketch` / `parseSketch`) inside the PNG's iTXt chunk `vibegraph-sketch`:
 *
 * ```json
 * { "format": "vibegraph-sketch", "version": 1, "width": 1280, "height": 800, "paper": "white",
 *   "background": { "src": "data:image/jpeg;base64,…", "x": 0, "y": 0, "width": 1280, "height": 800, "opacity": 0.5 },
 *   "strokes": [
 *     { "id": "s1", "kind": "pen", "color": "#1d1d1f", "width": 4, "points": [[10, 20, 0.5], [12, 24, 0.61]] },
 *     { "id": "s2", "kind": "rect", "color": "#0090ff", "width": 4, "from": [100, 100], "to": [300, 200], "fill": true },
 *     { "id": "s3", "kind": "text", "color": "#e5484d", "size": 32, "at": [120, 240], "text": "Play button" } ] }
 * ```
 */

export const SKETCH_FORMAT = 'vibegraph-sketch';
export const SKETCH_VERSION = 1;

/** Paper sizes are clamped to this range (pixels). */
export const MIN_SKETCH_SIZE = 16;
export const MAX_SKETCH_SIZE = 4096;
/** Parsing limits — a sketch is guidance for the agent, not a painting. */
export const MAX_STROKES = 20000;
export const MAX_POINTS = 20000;
export const MAX_TEXT_LENGTH = 10000;

export type Paper = 'white' | 'dark' | 'transparent';
export const PAPERS: readonly Paper[] = ['white', 'dark', 'transparent'];
/** The colour of each opaque paper (transparent paper is shown as a checkerboard and saved with alpha). */
export const PAPER_COLORS = { white: '#ffffff', dark: '#1c1c21' } as const;

export type Vec = readonly [number, number];
/** x, y, pressure (0…1; 0.5 for mouse and touch). */
export type SketchPoint = readonly [number, number, number];

export type Tool = 'select' | 'pen' | 'marker' | 'eraser' | 'line' | 'arrow' | 'rect' | 'ellipse' | 'text';
export type FreehandKind = 'pen' | 'marker';
export type ShapeKind = 'line' | 'arrow' | 'rect' | 'ellipse';

interface StrokeBase {
  id: string;
  /** `#rgb`, `#rrggbb` or `#rrggbbaa`. */
  color: string;
}

export interface FreehandStroke extends StrokeBase {
  kind: FreehandKind;
  /** Line width at pressure 0.5 (pen) / the constant width (marker). */
  width: number;
  points: readonly SketchPoint[];
}

export interface ShapeStroke extends StrokeBase {
  kind: ShapeKind;
  width: number;
  from: Vec;
  to: Vec;
  /** rect / ellipse: a soft tint of the colour inside the outline. */
  fill?: boolean;
}

export interface TextStroke extends StrokeBase {
  kind: 'text';
  /** Font size in pixels. */
  size: number;
  /** Top-left corner of the first line. */
  at: Vec;
  /** May contain newlines. */
  text: string;
}

export type Stroke = FreehandStroke | ShapeStroke | TextStroke;

export interface SketchBackground {
  /** A `data:image/(png|jpeg|webp|gif);base64,…` URL — the sketch stays self-contained. */
  src: string;
  x: number;
  y: number;
  width: number;
  height: number;
  /** 0.05 … 1 */
  opacity: number;
}

export interface Sketch {
  width: number;
  height: number;
  paper: Paper;
  background?: SketchBackground;
  strokes: readonly Stroke[];
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

// ---------------------------------------------------------------------------
// Presets
// ---------------------------------------------------------------------------

export interface SizePreset {
  id: string;
  label: string;
  width: number;
  height: number;
}

export const SIZE_PRESETS: readonly SizePreset[] = [
  { id: 'landscape', label: 'Landscape', width: 1280, height: 800 },
  { id: 'portrait', label: 'Portrait', width: 800, height: 1280 },
  { id: 'square', label: 'Square', width: 1024, height: 1024 },
  { id: 'wide', label: 'Wide 16:9', width: 1600, height: 900 },
  { id: 'phone', label: 'Phone', width: 780, height: 1688 },
];

/** The preset matching a size, if any. */
export function presetOf(width: number, height: number): SizePreset | undefined {
  return SIZE_PRESETS.find((p) => p.width === width && p.height === height);
}

export interface PaletteColor {
  name: string;
  value: string;
}

/** Eight artist colours; "Ink" and "Chalk" swap when the paper goes dark / light. */
export const PALETTE: readonly PaletteColor[] = [
  { name: 'Ink', value: '#1d1d1f' },
  { name: 'Tomato', value: '#e5484d' },
  { name: 'Tangerine', value: '#f76b15' },
  { name: 'Sunflower', value: '#ffc53d' },
  { name: 'Leaf', value: '#30a46c' },
  { name: 'Sky', value: '#0090ff' },
  { name: 'Violet', value: '#8e4ec6' },
  { name: 'Chalk', value: '#ffffff' },
];
export const INK = PALETTE[0].value;
export const CHALK = PALETTE[PALETTE.length - 1].value;

/** The default drawing colour for a paper (chalk on dark paper, ink otherwise). */
export function defaultColorFor(paper: Paper): string {
  return paper === 'dark' ? CHALK : INK;
}

export interface WidthPreset {
  label: string;
  /** Pen / shape line width. */
  value: number;
}

export const WIDTHS: readonly WidthPreset[] = [
  { label: 'Fine', value: 2 },
  { label: 'Medium', value: 4 },
  { label: 'Bold', value: 8 },
  { label: 'Heavy', value: 16 },
];

/** Marker strokes are this much wider than the pen at the same setting. */
export const MARKER_FACTOR = 3;
/** Marker opacity. */
export const MARKER_ALPHA = 0.4;
/** Soft fill opacity of rect / ellipse. */
export const FILL_ALPHA = 0.18;
/** Text size per width preset: 2 → 20 px … 16 → 72 px. */
export function textSizeFor(width: number): number {
  return Math.round(14 + width * 3.6);
}
/** Eraser radius per width preset. */
export function eraserRadiusFor(width: number): number {
  return Math.max(6, width * 2.5);
}

const HEX_COLOR = /^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

/** Whether a colour is a hex colour the sketch format accepts. */
export function isSketchColor(value: unknown): value is string {
  return typeof value === 'string' && HEX_COLOR.test(value);
}

// ---------------------------------------------------------------------------
// Construction
// ---------------------------------------------------------------------------

/** A blank sketch (landscape, white paper by default). */
export function emptySketch(opts: { width?: number; height?: number; paper?: Paper } = {}): Sketch {
  return {
    width: clampSize(opts.width ?? SIZE_PRESETS[0].width),
    height: clampSize(opts.height ?? SIZE_PRESETS[0].height),
    paper: opts.paper ?? 'white',
    strokes: [],
  };
}

function clampSize(v: number): number {
  return Math.min(MAX_SKETCH_SIZE, Math.max(MIN_SKETCH_SIZE, Math.round(v)));
}

/**
 * Stroke ids `s1`, `s2`, …: a generator continuing after the highest numeric id in `strokes`, never
 * returning an id that is already used. Only ids up to 9 digits count as "numeric" — a crafted
 * `s100000000000000000000` would otherwise stall the counter (1e20 + 1 === 1e20) and repeat ids.
 */
export function createIdSource(strokes: readonly Stroke[] = []): () => string {
  const used = new Set<string>();
  let n = 0;
  for (const s of strokes) {
    used.add(s.id);
    const m = /^s(\d{1,9})$/.exec(s.id);
    if (m) n = Math.max(n, Number(m[1]));
  }
  return () => {
    let id = `s${++n}`;
    while (used.has(id)) id = `s${++n}`;
    used.add(id);
    return id;
  };
}

/** Pen line width for a pressure (0.5 → the base width). */
export function pressureWidth(width: number, pressure: number): number {
  const p = Number.isFinite(pressure) ? Math.min(1, Math.max(0, pressure)) : 0.5;
  return width * (0.35 + 1.3 * p);
}

// ---------------------------------------------------------------------------
// Geometry
// ---------------------------------------------------------------------------

/** Pen or marker (TS cannot narrow a union discriminant like `kind: 'pen' | 'marker'` with `===`). */
export function isFreehand(s: Stroke): s is FreehandStroke {
  return s.kind === 'pen' || s.kind === 'marker';
}

/** Rect spanned by two corners (any order). */
export function rectFromPoints(a: Vec, b: Vec): Rect {
  return { x: Math.min(a[0], b[0]), y: Math.min(a[1], b[1]), width: Math.abs(b[0] - a[0]), height: Math.abs(b[1] - a[1]) };
}

export function expandRect(r: Rect, by: number): Rect {
  return { x: r.x - by, y: r.y - by, width: r.width + 2 * by, height: r.height + 2 * by };
}

export function rectsIntersect(a: Rect, b: Rect): boolean {
  return a.x <= b.x + b.width && b.x <= a.x + a.width && a.y <= b.y + b.height && b.y <= a.y + a.height;
}

export function rectContainsPoint(r: Rect, p: Vec): boolean {
  return p[0] >= r.x && p[0] <= r.x + r.width && p[1] >= r.y && p[1] <= r.y + r.height;
}

/** Distance from p to the segment a–b. */
export function distToSegment(p: Vec, a: Vec, b: Vec): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  let t = len2 === 0 ? 0 : ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
}

function cross(o: Vec, a: Vec, b: Vec): number {
  return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
}

/** Shortest distance between segments a–b and c–d (0 when they cross). */
export function segmentDistance(a: Vec, b: Vec, c: Vec, d: Vec): number {
  const d1 = cross(c, d, a);
  const d2 = cross(c, d, b);
  const d3 = cross(a, b, c);
  const d4 = cross(a, b, d);
  if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) return 0;
  return Math.min(distToSegment(a, c, d), distToSegment(b, c, d), distToSegment(c, a, b), distToSegment(d, a, b));
}

/** The arrow head's two barbs for a shaft from → to. */
export function arrowHead(from: Vec, to: Vec, width: number): [Vec, Vec] {
  const size = Math.max(12, width * 3.5);
  const angle = Math.atan2(to[1] - from[1], to[0] - from[0]);
  const spread = Math.PI / 7;
  return [
    [to[0] - size * Math.cos(angle - spread), to[1] - size * Math.sin(angle - spread)],
    [to[0] - size * Math.cos(angle + spread), to[1] - size * Math.sin(angle + spread)],
  ];
}

/** Ellipse inscribed in the rect of from/to as a closed polyline of `n` segments. */
export function ellipsePolyline(from: Vec, to: Vec, n = 64): Vec[] {
  const r = rectFromPoints(from, to);
  const cx = r.x + r.width / 2;
  const cy = r.y + r.height / 2;
  const out: Vec[] = [];
  for (let i = 0; i <= n; i++) {
    const t = (i / n) * Math.PI * 2;
    out.push([cx + (r.width / 2) * Math.cos(t), cy + (r.height / 2) * Math.sin(t)]);
  }
  return out;
}

/** Line height factor of text strokes. */
export const TEXT_LINE_HEIGHT = 1.25;
/** Average glyph width relative to the font size (used where no canvas can measure). */
export const TEXT_ADVANCE = 0.56;

/** Approximate box of a text stroke (no font metrics in the model). */
export function textBox(s: Pick<TextStroke, 'at' | 'size' | 'text'>): Rect {
  const lines = s.text.split('\n');
  const longest = lines.reduce((m, l) => Math.max(m, [...l].length), 0);
  return { x: s.at[0], y: s.at[1], width: Math.max(s.size * 0.5, longest * s.size * TEXT_ADVANCE), height: lines.length * s.size * TEXT_LINE_HEIGHT };
}

/** The centre lines of a non-text stroke (rect / ellipse closed, arrow = shaft + head). */
export function strokePolylines(s: FreehandStroke | ShapeStroke): Vec[][] {
  switch (s.kind) {
    case 'pen':
    case 'marker':
      return [s.points.map((p) => [p[0], p[1]] as Vec)];
    case 'line':
      return [[s.from, s.to]];
    case 'arrow': {
      const [l, r] = arrowHead(s.from, s.to, s.width);
      return [[s.from, s.to], [l, s.to, r]];
    }
    case 'rect': {
      const { x, y, width, height } = rectFromPoints(s.from, s.to);
      return [[[x, y], [x + width, y], [x + width, y + height], [x, y + height], [x, y]]];
    }
    case 'ellipse':
      return [ellipsePolyline(s.from, s.to)];
  }
}

/** Half the drawn line width (the widest point for pens). */
export function halfWidth(s: Stroke): number {
  switch (s.kind) {
    case 'pen': {
      let max = 0;
      for (const p of s.points) max = Math.max(max, p[2]);
      return pressureWidth(s.width, s.points.length ? max : 0.5) / 2;
    }
    case 'text':
      return 0;
    default:
      return s.width / 2;
  }
}

const boundsCache = new WeakMap<Stroke, Rect>();

/** Bounding box of what a stroke paints (line width included). Cached per stroke object. */
export function strokeBounds(s: Stroke): Rect {
  const cached = boundsCache.get(s);
  if (cached) return cached;
  let r: Rect;
  if (s.kind === 'text') {
    r = textBox(s);
  } else {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const line of strokePolylines(s)) {
      for (const p of line) {
        if (p[0] < minX) minX = p[0];
        if (p[1] < minY) minY = p[1];
        if (p[0] > maxX) maxX = p[0];
        if (p[1] > maxY) maxY = p[1];
      }
    }
    if (minX === Infinity) {
      minX = minY = maxX = maxY = 0;
    }
    r = expandRect({ x: minX, y: minY, width: maxX - minX, height: maxY - minY }, halfWidth(s));
  }
  boundsCache.set(s, r);
  return r;
}

/** Union of the bounds of several strokes (null for none). */
export function unionBounds(strokes: readonly Stroke[]): Rect | null {
  let out: Rect | null = null;
  for (const s of strokes) {
    const b = strokeBounds(s);
    if (!out) out = b;
    else {
      const x = Math.min(out.x, b.x);
      const y = Math.min(out.y, b.y);
      out = { x, y, width: Math.max(out.x + out.width, b.x + b.width) - x, height: Math.max(out.y + out.height, b.y + b.height) - y };
    }
  }
  return out;
}

function pointInEllipse(p: Vec, from: Vec, to: Vec): boolean {
  const r = rectFromPoints(from, to);
  if (r.width === 0 || r.height === 0) return false;
  const nx = (p[0] - (r.x + r.width / 2)) / (r.width / 2);
  const ny = (p[1] - (r.y + r.height / 2)) / (r.height / 2);
  return nx * nx + ny * ny <= 1;
}

function segmentTouchesRect(a: Vec, b: Vec, r: Rect): boolean {
  if (rectContainsPoint(r, a) || rectContainsPoint(r, b)) return true;
  const c: Vec[] = [
    [r.x, r.y],
    [r.x + r.width, r.y],
    [r.x + r.width, r.y + r.height],
    [r.x, r.y + r.height],
  ];
  for (let i = 0; i < 4; i++) if (segmentDistance(a, b, c[i], c[(i + 1) % 4]) === 0) return true;
  return false;
}

/**
 * Whether a round brush of `radius` moved along a → b touches what the stroke paints.
 * `strokeTouches(s, p, p, r)` is a point hit test.
 */
export function strokeTouches(s: Stroke, a: Vec, b: Vec, radius: number): boolean {
  const reach = rectFromPoints(a, b);
  if (!rectsIntersect(strokeBounds(s), expandRect(reach, radius))) return false;
  if (s.kind === 'text') return segmentTouchesRect(a, b, expandRect(textBox(s), radius));
  if ((s.kind === 'rect' || s.kind === 'ellipse') && s.fill) {
    const inside = (p: Vec) => (s.kind === 'rect' ? rectContainsPoint(rectFromPoints(s.from, s.to), p) : pointInEllipse(p, s.from, s.to));
    if (inside(a) || inside(b)) return true;
  }
  const limit = radius + halfWidth(s);
  for (const line of strokePolylines(s)) {
    if (line.length === 1) {
      if (distToSegment(line[0], a, b) <= limit) return true;
      continue;
    }
    for (let i = 1; i < line.length; i++) if (segmentDistance(a, b, line[i - 1], line[i]) <= limit) return true;
  }
  return false;
}

/** The topmost stroke at a point (within `tolerance`), or null. */
export function strokeAt(strokes: readonly Stroke[], p: Vec, tolerance: number): Stroke | null {
  for (let i = strokes.length - 1; i >= 0; i--) if (strokeTouches(strokes[i], p, p, tolerance)) return strokes[i];
  return null;
}

/** Ids of the strokes whose bounds intersect a (marquee) rect, in drawing order. */
export function strokesInRect(strokes: readonly Stroke[], r: Rect): string[] {
  return strokes.filter((s) => rectsIntersect(strokeBounds(s), r)).map((s) => s.id);
}

// ---------------------------------------------------------------------------
// Edits (pure; the same array comes back when nothing changed)
// ---------------------------------------------------------------------------

/** Append a stroke. */
export function addStroke(sketch: Sketch, stroke: Stroke): Sketch {
  return { ...sketch, strokes: [...sketch.strokes, stroke] };
}

/** Replace a stroke by id (e.g. edited text); no such id → the same sketch. */
export function replaceStroke(sketch: Sketch, stroke: Stroke): Sketch {
  const i = sketch.strokes.findIndex((s) => s.id === stroke.id);
  if (i < 0 || sketch.strokes[i] === stroke) return sketch;
  const strokes = sketch.strokes.slice();
  strokes[i] = stroke;
  return { ...sketch, strokes };
}

/** Remove strokes by id. */
export function removeStrokes(sketch: Sketch, ids: ReadonlySet<string> | readonly string[]): Sketch {
  const set = ids instanceof Set ? ids : new Set(ids);
  if (set.size === 0) return sketch;
  const strokes = sketch.strokes.filter((s) => !set.has(s.id));
  return strokes.length === sketch.strokes.length ? sketch : { ...sketch, strokes };
}

const shift = (v: Vec, dx: number, dy: number): Vec => [v[0] + dx, v[1] + dy];

/** A stroke moved by dx, dy. */
export function translateStroke<S extends Stroke>(s: S, dx: number, dy: number): S {
  if (dx === 0 && dy === 0) return s;
  switch (s.kind) {
    case 'pen':
    case 'marker':
      return { ...s, points: s.points.map((p) => [p[0] + dx, p[1] + dy, p[2]] as SketchPoint) };
    case 'text':
      return { ...s, at: shift(s.at, dx, dy) };
    default:
      return { ...s, from: shift(s.from, dx, dy), to: shift(s.to, dx, dy) };
  }
}

/** Move the strokes with these ids. */
export function moveStrokes(sketch: Sketch, ids: ReadonlySet<string>, dx: number, dy: number): Sketch {
  if ((dx === 0 && dy === 0) || ids.size === 0) return sketch;
  let changed = false;
  const strokes = sketch.strokes.map((s) => {
    if (!ids.has(s.id)) return s;
    changed = true;
    return translateStroke(s, dx, dy);
  });
  return changed ? { ...sketch, strokes } : sketch;
}

/** Move the strokes with these ids to the top (end of the list), keeping their order. */
export function bringToFront(sketch: Sketch, ids: ReadonlySet<string>): Sketch {
  const moving = sketch.strokes.filter((s) => ids.has(s.id));
  if (moving.length === 0) return sketch;
  const rest = sketch.strokes.filter((s) => !ids.has(s.id));
  const strokes = [...rest, ...moving];
  return strokes.every((s, i) => s === sketch.strokes[i]) ? sketch : { ...sketch, strokes };
}

/** Stroke eraser: remove every stroke the brush touched along a → b. */
export function eraseStrokes(strokes: readonly Stroke[], a: Vec, b: Vec, radius: number): readonly Stroke[] {
  const out = strokes.filter((s) => !strokeTouches(s, a, b, radius));
  return out.length === strokes.length ? strokes : out;
}

/** Points inserted so that consecutive points are at most `step` apart (pressure interpolated). */
export function densify(points: readonly SketchPoint[], step: number): SketchPoint[] {
  const out: SketchPoint[] = [];
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    if (i > 0) {
      const q = points[i - 1];
      const d = Math.hypot(p[0] - q[0], p[1] - q[1]);
      const n = Math.floor(d / step);
      for (let k = 1; k < n + 1 && k * step < d; k++) {
        const t = (k * step) / d;
        out.push([q[0] + (p[0] - q[0]) * t, q[1] + (p[1] - q[1]) * t, q[2] + (p[2] - q[2]) * t]);
      }
    }
    out.push(p);
  }
  return out;
}

function asFreehandPieces(s: ShapeStroke, step: number): SketchPoint[][] {
  return strokePolylines(s).map((line) => densify(line.map((v) => [v[0], v[1], 0.5] as SketchPoint), step));
}

/**
 * Partial ("pixel-ish") eraser along a → b: pen and marker strokes lose the points under the brush and
 * split into pieces; shapes the brush touches become pen strokes (same colour and width, no fill) and
 * are cut the same way; text is removed whole. Pieces shorter than 2 points disappear. The first piece
 * keeps the stroke id, the others get ids from `nextId`.
 */
export function erasePartial(strokes: readonly Stroke[], a: Vec, b: Vec, radius: number, nextId: () => string): readonly Stroke[] {
  let changed = false;
  const out: Stroke[] = [];
  const step = Math.max(0.75, radius / 3);
  for (const s of strokes) {
    if (!strokeTouches(s, a, b, radius)) {
      out.push(s);
      continue;
    }
    if (s.kind === 'text') {
      changed = true;
      continue;
    }
    const kind: FreehandKind = s.kind === 'marker' ? 'marker' : 'pen';
    const sources = isFreehand(s) ? [densify(s.points, step)] : asFreehandPieces(s, step);
    const pieces: SketchPoint[][] = [];
    let removedAny = false;
    for (const pts of sources) {
      let run: SketchPoint[] = [];
      for (const p of pts) {
        if (distToSegment([p[0], p[1]], a, b) <= radius) {
          removedAny = true;
          if (run.length) pieces.push(run);
          run = [];
        } else run.push(p);
      }
      if (run.length) pieces.push(run);
    }
    if (!removedAny) {
      out.push(s);
      continue;
    }
    changed = true;
    let first = true;
    for (const piece of pieces) {
      if (piece.length < 2) continue;
      out.push({ id: first ? s.id : nextId(), kind, color: s.color, width: s.width, points: piece });
      first = false;
    }
  }
  return changed ? out : strokes;
}

/** Background rect that fits an image of w × h into the paper (contain, centred). */
export function fitRect(w: number, h: number, paperW: number, paperH: number): Rect {
  if (!(w > 0) || !(h > 0)) return { x: 0, y: 0, width: paperW, height: paperH };
  const scale = Math.min(paperW / w, paperH / h);
  const width = w * scale;
  const height = h * scale;
  return { x: (paperW - width) / 2, y: (paperH - height) / 2, width, height };
}

/** New paper size; a background is re-fitted into it (its natural aspect ratio kept). */
export function resizeSketch(sketch: Sketch, width: number, height: number): Sketch {
  const w = clampSize(width);
  const h = clampSize(height);
  if (w === sketch.width && h === sketch.height) return sketch;
  const bg = sketch.background;
  return {
    ...sketch,
    width: w,
    height: h,
    ...(bg ? { background: { ...bg, ...fitRect(bg.width, bg.height, w, h) } } : {}),
  };
}

// ---------------------------------------------------------------------------
// JSON
// ---------------------------------------------------------------------------

/** The sketch JSON is not usable at all (not an object, wrong format, bad size). */
export class SketchFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SketchFormatError';
  }
}

const round = (v: number, digits: number) => {
  const f = 10 ** digits;
  const r = Math.round(v * f) / f;
  return Object.is(r, -0) ? 0 : r;
};
const rv = (v: Vec): [number, number] => [round(v[0], 2), round(v[1], 2)];

function strokeJson(s: Stroke): Record<string, unknown> {
  switch (s.kind) {
    case 'pen':
    case 'marker':
      return { id: s.id, kind: s.kind, color: s.color, width: round(s.width, 2), points: s.points.map((p) => [round(p[0], 2), round(p[1], 2), round(p[2], 3)]) };
    case 'text':
      return { id: s.id, kind: s.kind, color: s.color, size: round(s.size, 2), at: rv(s.at), text: s.text };
    default:
      return { id: s.id, kind: s.kind, color: s.color, width: round(s.width, 2), from: rv(s.from), to: rv(s.to), ...(s.fill ? { fill: true } : {}) };
  }
}

/** Compact JSON with `format` and `version` first; coordinates rounded to 0.01 px, pressure to 0.001. */
export function serializeSketch(sketch: Sketch): string {
  const bg = sketch.background;
  return JSON.stringify({
    format: SKETCH_FORMAT,
    version: SKETCH_VERSION,
    width: sketch.width,
    height: sketch.height,
    paper: sketch.paper,
    ...(bg
      ? { background: { src: bg.src, x: round(bg.x, 2), y: round(bg.y, 2), width: round(bg.width, 2), height: round(bg.height, 2), opacity: round(bg.opacity, 3) } }
      : {}),
    strokes: sketch.strokes.map(strokeJson),
  });
}

export interface ParsedSketch {
  sketch: Sketch;
  /** What was dropped or repaired (e.g. "2 strokes were unreadable and were left out"). */
  warnings: string[];
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) < 1e7;
const vecOf = (v: unknown): Vec | null => (Array.isArray(v) && v.length >= 2 && isNum(v[0]) && isNum(v[1]) ? [v[0], v[1]] : null);
const DATA_URL = /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=\s]*$/;
const FREEHAND = new Set<string>(['pen', 'marker']);
const SHAPES = new Set<string>(['line', 'arrow', 'rect', 'ellipse']);

function parseStroke(v: unknown): Stroke | null {
  if (!isRecord(v) || typeof v.kind !== 'string' || !isSketchColor(v.color)) return null;
  const id = typeof v.id === 'string' && v.id.length > 0 && v.id.length <= 64 ? v.id : '';
  const color = v.color;
  if (FREEHAND.has(v.kind)) {
    if (!isNum(v.width) || v.width <= 0 || v.width > 512 || !Array.isArray(v.points) || v.points.length === 0 || v.points.length > MAX_POINTS) return null;
    const points: SketchPoint[] = [];
    for (const p of v.points) {
      const xy = vecOf(p);
      if (!xy) return null;
      const pr = Array.isArray(p) && isNum(p[2]) ? Math.min(1, Math.max(0, p[2])) : 0.5;
      points.push([xy[0], xy[1], pr]);
    }
    return { id, kind: v.kind === 'marker' ? 'marker' : 'pen', color, width: v.width, points };
  }
  if (SHAPES.has(v.kind)) {
    const from = vecOf(v.from);
    const to = vecOf(v.to);
    if (!from || !to || !isNum(v.width) || v.width <= 0 || v.width > 512) return null;
    const kind = v.kind as ShapeKind; // checked against SHAPES above
    const fill = v.fill === true && (kind === 'rect' || kind === 'ellipse');
    return { id, kind, color, width: v.width, from, to, ...(fill ? { fill: true } : {}) };
  }
  if (v.kind === 'text') {
    const at = vecOf(v.at);
    if (!at || !isNum(v.size) || v.size < 4 || v.size > 1000 || typeof v.text !== 'string' || v.text.length > MAX_TEXT_LENGTH) return null;
    if (v.text.trim() === '') return null;
    return { id, kind: 'text', color, size: v.size, at, text: v.text };
  }
  return null;
}

function parseBackground(v: unknown, width: number, height: number): SketchBackground | null {
  if (!isRecord(v) || typeof v.src !== 'string' || !DATA_URL.test(v.src)) return null;
  const fit = { x: 0, y: 0, width, height };
  const x = isNum(v.x) ? v.x : fit.x;
  const y = isNum(v.y) ? v.y : fit.y;
  const w = isNum(v.width) && v.width > 0 ? v.width : fit.width;
  const h = isNum(v.height) && v.height > 0 ? v.height : fit.height;
  const opacity = isNum(v.opacity) ? Math.min(1, Math.max(0.05, v.opacity)) : 0.5;
  return { src: v.src, x, y, width: w, height: h, opacity };
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * Read sketch JSON (a string or an already parsed value). Throws SketchFormatError when it is not a
 * sketch at all; otherwise repairs what it can (unreadable strokes dropped, duplicate / missing ids
 * renumbered, unknown paper → white, sizes clamped, a non-data-URL background dropped) and lists it in
 * `warnings`. A newer `version` is read best-effort with a warning.
 */
export function parseSketch(input: unknown): ParsedSketch {
  let value = input;
  if (typeof input === 'string') {
    try {
      value = JSON.parse(input);
    } catch {
      throw new SketchFormatError('the sketch data is not valid JSON');
    }
  }
  if (!isRecord(value)) throw new SketchFormatError('the sketch data is not an object');
  if (value.format !== SKETCH_FORMAT) throw new SketchFormatError('this is not vibegraph sketch data');
  if (!isNum(value.width) || !isNum(value.height) || value.width <= 0 || value.height <= 0) {
    throw new SketchFormatError('the sketch has no valid size');
  }
  const warnings: string[] = [];
  if (!isNum(value.version) || value.version > SKETCH_VERSION) {
    warnings.push('This sketch was made by a newer vibegraph; some parts may be missing.');
  }
  const width = clampSize(value.width);
  const height = clampSize(value.height);
  if (width !== Math.round(value.width) || height !== Math.round(value.height)) warnings.push(`The paper size was limited to ${width} × ${height}.`);
  let paper: Paper = 'white';
  if (typeof value.paper === 'string' && (PAPERS as readonly string[]).includes(value.paper)) paper = value.paper as Paper; // checked against PAPERS
  else if (value.paper !== undefined) warnings.push('Unknown paper; using white.');

  const rawStrokes = Array.isArray(value.strokes) ? value.strokes : [];
  if (value.strokes !== undefined && !Array.isArray(value.strokes)) warnings.push('The strokes were unreadable.');
  let dropped = 0;
  const strokes: Stroke[] = [];
  for (const raw of rawStrokes.slice(0, MAX_STROKES)) {
    const s = parseStroke(raw);
    if (s) strokes.push(s);
    else dropped++;
  }
  if (rawStrokes.length > MAX_STROKES) warnings.push(`Only the first ${MAX_STROKES} strokes were loaded.`);
  if (dropped > 0) warnings.push(`${plural(dropped, 'stroke was', 'strokes were')} unreadable and left out.`);

  // Ids: keep the first of each unique non-empty id; renumber the rest after the highest `sN`.
  const seen = new Set<string>();
  const nextId = createIdSource(strokes);
  const fixed = strokes.map((s) => {
    if (s.id && !seen.has(s.id)) {
      seen.add(s.id);
      return s;
    }
    let id = nextId();
    while (seen.has(id)) id = nextId();
    seen.add(id);
    return { ...s, id };
  });

  let background: SketchBackground | undefined;
  if (value.background !== undefined && value.background !== null) {
    background = parseBackground(value.background, width, height) ?? undefined;
    if (!background) warnings.push('The background image was unreadable and was left out.');
  }
  return { sketch: { width, height, paper, ...(background ? { background } : {}), strokes: fixed }, warnings };
}
