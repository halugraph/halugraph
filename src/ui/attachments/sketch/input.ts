/**
 * Pointer input → stroke data (pure, no DOM): pressure, smoothing of freehand strokes, shape
 * constraints (Shift = 15° angles / squares / circles, Alt = from the centre) and palm rejection.
 */
import type { ShapeKind, SketchPoint, Vec } from './model';

/** The pointer fields the pad reads (a PointerEvent, or a test double). */
export interface PointerLike {
  pointerType: string;
  pressure: number;
}

/** Pressure 0…1: a pen's own pressure; mouse and touch (and a pen reporting 0) draw at 0.5. */
export function inputPressure(e: PointerLike): number {
  if (e.pointerType === 'pen' && Number.isFinite(e.pressure) && e.pressure > 0) return Math.min(1, e.pressure);
  return 0.5;
}

/**
 * Palm rejection: once a pen has touched the pad, touch pointers no longer draw (a hand resting on a
 * tablet). Returns whether this pointer may draw and the updated "pen seen" flag.
 */
export function acceptPointer(pointerType: string, penSeen: boolean): { accept: boolean; penSeen: boolean } {
  if (pointerType === 'pen') return { accept: true, penSeen: true };
  if (pointerType === 'touch' && penSeen) return { accept: false, penSeen };
  return { accept: true, penSeen };
}

export interface FreehandOptions {
  /** 0 = raw input, 0.9 = very smooth (the drawn point trails the pointer). */
  streamline?: number;
  /** Points closer than this to the previous one are merged (px). */
  minDistance?: number;
}

const r2 = (v: number) => Math.round(v * 100) / 100;
const r3 = (v: number) => Math.round(v * 1000) / 1000;

/**
 * Builds the points of one pen / marker stroke while the pointer moves. Each raw point is pulled
 * towards the previous smoothed point (`streamline`), pressure is eased, near-duplicates are dropped,
 * and `finish()` adds the pointer's last position so the line ends where the pen lifted.
 */
export class FreehandBuilder {
  readonly points: SketchPoint[] = [];
  private last: SketchPoint | null = null;
  private lastRaw: SketchPoint | null = null;
  private readonly streamline: number;
  private readonly minDistance: number;

  constructor(opts: FreehandOptions = {}) {
    this.streamline = Math.min(0.95, Math.max(0, opts.streamline ?? 0.45));
    this.minDistance = Math.max(0, opts.minDistance ?? 1);
  }

  /** Add a raw point; returns true when the stroke changed. */
  add(x: number, y: number, pressure: number): boolean {
    const raw: SketchPoint = [x, y, pressure];
    this.lastRaw = raw;
    const prev = this.last;
    if (!prev) {
      const first: SketchPoint = [r2(x), r2(y), r3(pressure)];
      this.points.push(first);
      this.last = first;
      return true;
    }
    const k = 1 - this.streamline;
    const sx = prev[0] + (x - prev[0]) * k;
    const sy = prev[1] + (y - prev[1]) * k;
    const sp = prev[2] + (pressure - prev[2]) * 0.5;
    if (Math.hypot(sx - prev[0], sy - prev[1]) < this.minDistance) return false;
    const p: SketchPoint = [r2(sx), r2(sy), r3(sp)];
    this.points.push(p);
    this.last = p;
    return true;
  }

  /** The finished points (the last raw position appended when it differs from the last point). */
  finish(): SketchPoint[] {
    const raw = this.lastRaw;
    const last = this.last;
    if (raw && last && Math.hypot(raw[0] - last[0], raw[1] - last[1]) >= 0.5) {
      this.points.push([r2(raw[0]), r2(raw[1]), r3(last[2] + (raw[2] - last[2]) * 0.5)]);
    }
    return this.points;
  }
}

/** Snap an angle to 15° steps, keeping the length. */
function snapAngle(from: Vec, to: Vec): Vec {
  const dx = to[0] - from[0];
  const dy = to[1] - from[1];
  const len = Math.hypot(dx, dy);
  if (len === 0) return to;
  const step = Math.PI / 12;
  const a = Math.round(Math.atan2(dy, dx) / step) * step;
  return [from[0] + Math.cos(a) * len, from[1] + Math.sin(a) * len];
}

/**
 * The from/to of a shape being dragged from `start` to `current`. `shift`: lines / arrows snap to 15°,
 * rects / ellipses become squares / circles. `alt`: rects / ellipses grow from the centre.
 */
export function constrainShape(kind: ShapeKind, start: Vec, current: Vec, mods: { shift?: boolean; alt?: boolean } = {}): { from: Vec; to: Vec } {
  if (kind === 'line' || kind === 'arrow') {
    return { from: start, to: mods.shift ? snapAngle(start, current) : current };
  }
  let dx = current[0] - start[0];
  let dy = current[1] - start[1];
  if (mods.shift) {
    const side = Math.max(Math.abs(dx), Math.abs(dy));
    dx = side * (dx < 0 ? -1 : 1);
    dy = side * (dy < 0 ? -1 : 1);
  }
  if (mods.alt) return { from: [start[0] - dx, start[1] - dy], to: [start[0] + dx, start[1] + dy] };
  return { from: start, to: [start[0] + dx, start[1] + dy] };
}

/** A shape dragged less than this (px) is treated as a click and not added. */
export const MIN_SHAPE_SIZE = 3;

export function isTinyShape(from: Vec, to: Vec): boolean {
  return Math.hypot(to[0] - from[0], to[1] - from[1]) < MIN_SHAPE_SIZE;
}

/**
 * Screen → paper coordinates: the paper is drawn scaled into `rect` (its bounding client rect).
 */
export function toPaper(clientX: number, clientY: number, rect: { left: number; top: number; width: number; height: number }, paper: { width: number; height: number }): Vec {
  const sx = rect.width > 0 ? paper.width / rect.width : 1;
  const sy = rect.height > 0 ? paper.height / rect.height : 1;
  return [(clientX - rect.left) * sx, (clientY - rect.top) * sy];
}

/**
 * Screen scale of the paper inside the stage area (contain, with a margin; at most `max`, so small
 * papers are not blown up). An unmeasured area (jsdom, first frame) gives a usable 0.5.
 */
export function fitScale(area: { width: number; height: number }, paper: { width: number; height: number }, margin = 24, max = 1.5): number {
  const w = area.width - 2 * margin;
  const h = area.height - 2 * margin;
  if (!(w > 0) || !(h > 0) || !(paper.width > 0) || !(paper.height > 0)) return 0.5;
  return Math.max(0.05, Math.min(max, w / paper.width, h / paper.height));
}
