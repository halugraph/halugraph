import { cpuMs, makeRng } from '../../../shared/testHelpers';
import { FILL_ALPHA, MARKER_ALPHA, PAPER_COLORS, emptySketch, pressureWidth, type Sketch, type SketchPoint, type Stroke } from './model';
import { damage, drawBrushOutline, drawPaper, drawSelectionFrame, drawStroke, isAppend, renderRegion, renderSketch, sketchFont, type Ctx } from './render';

type Call = [string, ...unknown[]];

/** A Canvas 2D double that records calls and the style at each stroke / fill. */
function recorder() {
  const calls: Call[] = [];
  const state = {
    strokeStyle: '' as string | CanvasGradient | CanvasPattern,
    fillStyle: '' as string | CanvasGradient | CanvasPattern,
    lineWidth: 1,
    lineCap: 'butt' as CanvasLineCap,
    lineJoin: 'miter' as CanvasLineJoin,
    globalAlpha: 1,
    font: '',
    textBaseline: 'alphabetic' as CanvasTextBaseline,
  };
  const stack: (typeof state)[] = [];
  const rec = (name: string) => (...args: unknown[]) => {
    calls.push([name, ...args]);
  };
  const ctx: Ctx = Object.assign(state, {
    save: () => {
      stack.push({ ...state });
      calls.push(['save']);
    },
    restore: () => {
      Object.assign(state, stack.pop());
      calls.push(['restore']);
    },
    beginPath: rec('beginPath'),
    moveTo: rec('moveTo'),
    lineTo: rec('lineTo'),
    quadraticCurveTo: rec('quadraticCurveTo'),
    closePath: rec('closePath'),
    stroke: () => calls.push(['stroke', { color: state.strokeStyle, width: state.lineWidth, alpha: state.globalAlpha }]),
    fill: () => calls.push(['fill', { color: state.fillStyle, alpha: state.globalAlpha }]),
    arc: rec('arc'),
    ellipse: rec('ellipse'),
    rect: rec('rect'),
    fillRect: (...a: unknown[]) => calls.push(['fillRect', state.fillStyle, ...a]),
    clearRect: rec('clearRect'),
    strokeRect: rec('strokeRect'),
    fillText: (...a: unknown[]) => calls.push(['fillText', ...a, { font: state.font, color: state.fillStyle, baseline: state.textBaseline }]),
    drawImage: (...a: unknown[]) => calls.push(['drawImage', ...a.slice(1), { alpha: state.globalAlpha }]),
    setLineDash: rec('setLineDash'),
    clip: rec('clip'),
  });
  const named = (n: string) => calls.filter((c) => c[0] === n);
  return { ctx, calls, named, state };
}

const pts = (...p: [number, number, number][]): SketchPoint[] => p;

describe('drawPaper', () => {
  it('fills white / dark and only clears transparent paper', () => {
    for (const paper of ['white', 'dark'] as const) {
      const r = recorder();
      drawPaper(r.ctx, paper, 100, 50);
      expect(r.named('clearRect')).toEqual([['clearRect', 0, 0, 100, 50]]);
      expect(r.named('fillRect')).toEqual([['fillRect', PAPER_COLORS[paper], 0, 0, 100, 50]]);
    }
    const t = recorder();
    drawPaper(t.ctx, 'transparent', 10, 10);
    expect(t.named('fillRect')).toEqual([]);
  });
});

describe('drawStroke', () => {
  it('a mouse pen stroke is one smooth path with the base width', () => {
    const r = recorder();
    drawStroke(r.ctx, { id: 'a', kind: 'pen', color: '#123456', width: 4, points: pts([0, 0, 0.5], [10, 0, 0.5], [20, 5, 0.5], [30, 5, 0.5]) });
    expect(r.named('stroke')).toEqual([['stroke', { color: '#123456', width: 4, alpha: 1 }]]);
    expect(r.named('quadraticCurveTo')).toHaveLength(2);
    expect(r.named('lineTo')).toEqual([['lineTo', 30, 5]]);
    expect(r.state.lineWidth).toBe(1); // restored
  });

  it('a pressure pen stroke is one filled outline whose width follows the pressure', () => {
    const r = recorder();
    drawStroke(r.ctx, { id: 'a', kind: 'pen', color: '#000', width: 10, points: pts([0, 0, 0.1], [10, 0, 0.2], [20, 0, 0.9], [30, 0, 1]) });
    expect(r.named('stroke')).toEqual([]);
    expect(r.named('fill')).toEqual([['fill', { color: '#000', alpha: 1 }]]);
    // left edge (y = +half width, the normal of a rightward stroke points down in screen coordinates)
    const edge = [r.named('moveTo')[0], ...r.named('lineTo').slice(0, 3)].map((c) => c[2] as number);
    expect(edge[0]).toBeCloseTo(pressureWidth(10, 0.1) / 2);
    expect(edge[3]).toBeCloseTo(pressureWidth(10, 1) / 2);
    // round caps at both ends, then the path is closed
    expect(r.named('arc').map((c) => [c[1], c[2], c[3]])).toEqual([
      [30, 0, pressureWidth(10, 1) / 2],
      [0, 0, pressureWidth(10, 0.1) / 2],
    ]);
    expect(r.named('closePath')).toHaveLength(1);
  });

  it('the outline of a stroke with repeated points has no NaN', () => {
    const r = recorder();
    drawStroke(r.ctx, { id: 'a', kind: 'pen', color: '#000', width: 4, points: pts([5, 5, 0.2], [5, 5, 0.9]) });
    for (const c of [...r.named('moveTo'), ...r.named('lineTo'), ...r.named('arc')]) for (const v of c.slice(1)) expect(Number.isNaN(v)).toBe(false);
  });

  it('a marker is one translucent path, even with varying pressure', () => {
    const r = recorder();
    drawStroke(r.ctx, { id: 'm', kind: 'marker', color: '#ffc53d', width: 24, points: pts([0, 0, 0.1], [10, 0, 1], [20, 0, 0.3]) });
    expect(r.named('stroke')).toEqual([['stroke', { color: '#ffc53d', width: 24, alpha: MARKER_ALPHA }]]);
  });

  it('a single point is a dot', () => {
    const r = recorder();
    drawStroke(r.ctx, { id: 'd', kind: 'pen', color: '#000', width: 4, points: pts([5, 6, 0.5]) });
    expect(r.named('arc')).toEqual([['arc', 5, 6, 2, 0, Math.PI * 2]]);
    expect(r.named('fill')).toHaveLength(1);
    const e = recorder();
    drawStroke(e.ctx, { id: 'e', kind: 'pen', color: '#000', width: 4, points: [] });
    expect(e.named('stroke')).toEqual([]);
  });

  it('shapes: line, arrow (head), rect, ellipse (soft fill under the outline)', () => {
    const line = recorder();
    drawStroke(line.ctx, { id: 'l', kind: 'line', color: '#f00', width: 3, from: [0, 0], to: [10, 10] });
    expect(line.named('lineTo')).toEqual([['lineTo', 10, 10]]);
    const arrow = recorder();
    drawStroke(arrow.ctx, { id: 'a', kind: 'arrow', color: '#f00', width: 3, from: [0, 0], to: [100, 0] });
    expect(arrow.named('lineTo')).toHaveLength(3);
    const rect = recorder();
    drawStroke(rect.ctx, { id: 'r', kind: 'rect', color: '#0f0', width: 2, from: [10, 20], to: [0, 0], fill: true });
    expect(rect.named('rect')).toEqual([['rect', 0, 0, 10, 20]]);
    expect(rect.calls.findIndex((c) => c[0] === 'fill')).toBeLessThan(rect.calls.findIndex((c) => c[0] === 'stroke'));
    expect(rect.named('fill')[0][1]).toEqual({ color: '#0f0', alpha: FILL_ALPHA });
    expect(rect.named('stroke')[0][1]).toMatchObject({ alpha: 1 });
    const ell = recorder();
    drawStroke(ell.ctx, { id: 'e', kind: 'ellipse', color: '#00f', width: 2, from: [0, 0], to: [20, 10] });
    expect(ell.named('ellipse')).toEqual([['ellipse', 10, 5, 10, 5, 0, 0, Math.PI * 2]]);
    expect(ell.named('fill')).toEqual([]);
  });

  it('text: one fillText per line, top baseline, the sketch font', () => {
    const r = recorder();
    drawStroke(r.ctx, { id: 't', kind: 'text', color: '#e5484d', size: 20, at: [5, 10], text: 'Hi ✨\nsecond' });
    expect(r.named('fillText')).toEqual([
      ['fillText', 'Hi ✨', 5, 10, { font: sketchFont(20), color: '#e5484d', baseline: 'top' }],
      ['fillText', 'second', 5, 35, { font: sketchFont(20), color: '#e5484d', baseline: 'top' }],
    ]);
  });
});

describe('renderSketch', () => {
  const bgSketch = (): Sketch => ({
    ...emptySketch({ width: 200, height: 100 }),
    background: { src: 'data:image/png;base64,', x: 10, y: 0, width: 180, height: 100, opacity: 0.3 },
    strokes: [
      { id: 'a', kind: 'line', color: '#000', width: 2, from: [0, 0], to: [1, 1] },
      { id: 'b', kind: 'line', color: '#111', width: 2, from: [0, 0], to: [1, 1] },
    ],
  });
  const img = {} as CanvasImageSource; // opaque token; the recorder never reads it

  it('paper, then background at its opacity, then strokes in order', () => {
    const r = recorder();
    renderSketch(r.ctx, bgSketch(), { background: img });
    const order = r.calls.map((c) => c[0]).filter((n) => n === 'fillRect' || n === 'drawImage' || n === 'stroke');
    expect(order).toEqual(['fillRect', 'drawImage', 'stroke', 'stroke']);
    expect(r.named('drawImage')[0]).toEqual(['drawImage', 10, 0, 180, 100, { alpha: 0.3 }]);
    expect(r.named('stroke').map((c) => (c[1] as { color: string }).color)).toEqual(['#000', '#111']);
  });

  it('skips strokes, the background when not decoded yet, and the paper on request', () => {
    const r = recorder();
    renderSketch(r.ctx, bgSketch(), { skip: new Set(['a']), paper: false });
    expect(r.named('drawImage')).toEqual([]);
    expect(r.named('fillRect')).toEqual([]);
    expect(r.named('stroke')).toHaveLength(1);
  });

  it('save / restore stay balanced', () => {
    const r = recorder();
    renderSketch(r.ctx, bgSketch(), { background: img });
    drawSelectionFrame(r.ctx, { x: 0, y: 0, width: 10, height: 10 }, '#09f', 2);
    drawBrushOutline(r.ctx, 0, 0, 5, 1, true);
    expect(r.named('save').length).toBe(r.named('restore').length);
    expect(r.named('setLineDash')).toEqual([['setLineDash', [12, 8]]]);
  });

  it('2000 pen strokes render in a small CPU budget (draw calls only)', () => {
    const rng = makeRng(7);
    const strokes: Stroke[] = Array.from({ length: 2000 }, (_, i) => ({
      id: `s${i}`,
      kind: 'pen',
      color: '#000',
      width: 4,
      points: Array.from({ length: 40 }, (_, k) => [rng.next() * 1000 + k, rng.next() * 800, 0.5] as SketchPoint),
    }));
    const sketch: Sketch = { ...emptySketch(), strokes };
    const noop = () => {};
    const fast: Ctx = Object.assign(
      { strokeStyle: '', fillStyle: '', lineWidth: 1, lineCap: 'butt' as CanvasLineCap, lineJoin: 'miter' as CanvasLineJoin, globalAlpha: 1, font: '', textBaseline: 'top' as CanvasTextBaseline },
      { save: noop, restore: noop, beginPath: noop, moveTo: noop, lineTo: noop, quadraticCurveTo: noop, closePath: noop, stroke: noop, fill: noop, arc: noop, ellipse: noop, rect: noop, fillRect: noop, clearRect: noop, strokeRect: noop, fillText: noop, drawImage: noop, setLineDash: noop, clip: noop },
    );
    const { ms } = cpuMs(() => renderSketch(fast, sketch), { runs: 3 });
    expect(ms).toBeLessThan(40);
  });
});

describe('isAppend', () => {
  const a: Stroke = { id: 'a', kind: 'line', color: '#000', width: 2, from: [0, 0], to: [1, 1] };
  const b: Stroke = { id: 'b', kind: 'line', color: '#000', width: 2, from: [0, 0], to: [1, 1] };
  const base: Sketch = { ...emptySketch(), strokes: [a] };
  it('only for exactly one new stroke on top of the same document', () => {
    expect(isAppend(base, { ...base, strokes: [a, b] })).toBe(true);
    expect(isAppend({ ...base, strokes: [] }, { ...base, strokes: [a] })).toBe(true);
    expect(isAppend(base, { ...base, strokes: [b, a] })).toBe(false);
    expect(isAppend(base, { ...base, strokes: [{ ...a }, b] })).toBe(false);
    expect(isAppend(base, { ...base, strokes: [a, b, b] })).toBe(false);
    expect(isAppend(base, { ...base, paper: 'dark', strokes: [a, b] })).toBe(false);
    expect(isAppend(base, { ...base, width: 10, strokes: [a, b] })).toBe(false);
    expect(isAppend(base, { ...base, background: { src: 'data:image/png;base64,', x: 0, y: 0, width: 1, height: 1, opacity: 1 }, strokes: [a, b] })).toBe(false);
  });
});

describe('damage / renderRegion', () => {
  const l = (id: string, x: number, y: number): Stroke => ({ id, kind: 'line', color: '#000', width: 2, from: [x, y], to: [x + 10, y + 10] });
  const a = l('a', 100, 100);
  const b = l('b', 500, 500);
  const base: Sketch = { ...emptySketch(), strokes: [a, b] };
  const none = new Set<string>();

  it('nothing changed', () => {
    expect(damage(base, none, { ...base }, none)).toEqual({ kind: 'none' });
  });

  it('a removed or added stroke damages its padded, pixel-aligned bounds', () => {
    expect(damage(base, none, { ...base, strokes: [b] }, none)).toEqual({ kind: 'region', rect: { x: 97, y: 97, width: 16, height: 16 } });
    const c = l('c', 0.5, 0.5);
    expect(damage(base, none, { ...base, strokes: [a, b, c] }, none)).toEqual({ kind: 'region', rect: { x: 0, y: 0, width: 14, height: 14 } });
  });

  it('a moved stroke damages old and new places; hiding / showing counts too', () => {
    const moved = { ...base, strokes: [a, l('b', 520, 520)] };
    expect(damage(base, none, moved, none)).toEqual({ kind: 'region', rect: { x: 497, y: 497, width: 36, height: 36 } });
    expect(damage(base, none, base, new Set(['a']))).toEqual({ kind: 'region', rect: { x: 97, y: 97, width: 16, height: 16 } });
  });

  it('a reorder damages the reordered strokes', () => {
    expect(damage(base, none, { ...base, strokes: [b, a] }, none).kind).toBe('region');
  });

  it('paper, size, background or a huge region → full', () => {
    expect(damage(base, none, { ...base, paper: 'dark' }, none)).toEqual({ kind: 'full' });
    expect(damage(base, none, { ...base, width: 100 }, none)).toEqual({ kind: 'full' });
    const big: Stroke = { id: 'big', kind: 'rect', color: '#000', width: 2, from: [0, 0], to: [1200, 780] };
    expect(damage(base, none, { ...base, strokes: [a, b, big] }, none)).toEqual({ kind: 'full' });
  });

  it('renderRegion clips, repaints the paper there and only draws strokes touching it', () => {
    const r = recorder();
    renderRegion(r.ctx, base, { x: 90, y: 90, width: 30, height: 30 });
    expect(r.named('clip')).toHaveLength(1);
    expect(r.named('clearRect')).toEqual([['clearRect', 90, 90, 30, 30]]);
    expect(r.named('fillRect')).toEqual([['fillRect', PAPER_COLORS.white, 90, 90, 30, 30]]);
    expect(r.named('stroke')).toHaveLength(1);
    expect(r.named('save').length).toBe(r.named('restore').length);
    const t = recorder();
    renderRegion(t.ctx, { ...base, paper: 'transparent' }, { x: 0, y: 0, width: 5, height: 5 });
    expect(t.named('fillRect')).toEqual([]);
    expect(t.named('stroke')).toEqual([]);
  });
});
