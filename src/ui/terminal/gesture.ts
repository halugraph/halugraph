/**
 * What fingers on a terminal mean (spec §11.1 *By touch*). Pure: positions and times in, actions out.
 *
 * One finger moving up is the Up key, moving down the Down key, so the menus of a program can be used without a
 * keyboard. A flick is one key, however long it is: only what the finger moves after {@link FLICK_MS} counts for more, one
 * key per step. Nothing is sent after the finger lifts. Two fingers scroll, and so does one while the `Scroll` switch is on.
 */

export interface Pt {
  readonly x: number;
  readonly y: number;
}
export type GestureAction =
  | { readonly type: 'key'; readonly key: 'up' | 'down' }
  /** Pixels the fingers moved down (negative: up). */
  | { readonly type: 'scroll'; readonly by: number }
  | { readonly type: 'tap'; readonly at: Pt };

/** A finger that moved less than this (px) rests; then its direction is decided, once. */
export const SLOP = 10;
/** Until then (ms after the touch) a movement is one swipe, not a drag. */
export const FLICK_MS = 300;
/** A finger that rests this long holds. */
export const HOLD_MS = 450;
/** Between two keys of a drag, at least (px). */
const MIN_STEP = 24;

/** The way from one key to the next for rows of this height: one and a half of them. */
export const stepFor = (rowHeight: number): number => Math.max(MIN_STEP, rowHeight * 1.5);

const middle = (points: readonly Pt[]): number => points.reduce((sum, p) => sum + p.y, 0) / points.length;

export class TerminalGesture {
  /** `spent`: until every finger is up nothing more comes of this touch. */
  private phase: 'idle' | 'resting' | 'keys' | 'scroll' | 'spent' = 'idle';
  private from: Pt = { x: 0, y: 0 };
  private since = 0;
  /** Where the last key, or the last scrolling, was. */
  private at = 0;

  constructor(private readonly o: { step(): number; /** The `Scroll` switch. */ scrolls(): boolean }) {}

  /** A finger came down; `points`: all that are down now. */
  start(points: readonly Pt[], t: number): void {
    if (points.length === 1) {
      this.phase = 'resting';
      this.from = points[0];
      this.since = t;
    } else if (this.phase !== 'spent') {
      this.phase = 'scroll';
      this.at = middle(points);
    }
  }

  move(points: readonly Pt[], t: number): GestureAction[] {
    const y = middle(points);
    if (this.phase === 'resting') {
      const [dx, dy] = [points[0].x - this.from.x, y - this.from.y];
      if (Math.hypot(dx, dy) < SLOP) return [];
      if (Math.abs(dx) > Math.abs(dy)) {
        this.phase = 'spent';
        return [];
      }
      if (this.o.scrolls()) {
        this.phase = 'scroll';
        this.at = this.from.y;
      } else {
        this.phase = 'keys';
        this.at = y;
        return [{ type: 'key', key: dy < 0 ? 'up' : 'down' }];
      }
    }
    if (this.phase === 'scroll') {
      const by = y - this.at;
      this.at = y;
      return by === 0 ? [] : [{ type: 'scroll', by }];
    }
    if (this.phase !== 'keys') return [];
    if (t - this.since < FLICK_MS) {
      this.at = y;
      return [];
    }
    const step = this.o.step();
    const count = Math.trunc((y - this.at) / step);
    this.at += count * step;
    return Array.from({ length: Math.abs(count) }, () => ({ type: 'key', key: count < 0 ? 'up' : 'down' }) as const);
  }

  /** A finger was lifted; `left`: how many are still down. */
  end(left: number): GestureAction | null {
    const tapped = left === 0 && this.phase === 'resting';
    this.phase = left === 0 ? 'idle' : 'spent';
    return tapped ? { type: 'tap', at: this.from } : null;
  }

  /** The finger has been down for {@link HOLD_MS}: where, if it rested all the time. */
  hold(): Pt | null {
    if (this.phase !== 'resting') return null;
    this.phase = 'spent';
    return this.from;
  }

  cancel(): void {
    this.phase = 'idle';
  }
}
