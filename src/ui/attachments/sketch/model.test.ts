import { cpuMs, makeRng } from '../../../shared/testHelpers';
import {
  CHALK,
  INK,
  MAX_SKETCH_SIZE,
  MAX_STROKES,
  PALETTE,
  SIZE_PRESETS,
  SKETCH_FORMAT,
  SKETCH_VERSION,
  SketchFormatError,
  WIDTHS,
  addStroke,
  arrowHead,
  bringToFront,
  createIdSource,
  defaultColorFor,
  densify,
  distToSegment,
  ellipsePolyline,
  emptySketch,
  erasePartial,
  eraseStrokes,
  fitRect,
  halfWidth,
  isSketchColor,
  moveStrokes,
  parseSketch,
  presetOf,
  pressureWidth,
  rectFromPoints,
  removeStrokes,
  replaceStroke,
  resizeSketch,
  segmentDistance,
  serializeSketch,
  strokeAt,
  strokeBounds,
  strokeTouches,
  strokesInRect,
  textBox,
  translateStroke,
  unionBounds,
  type FreehandStroke,
  type ShapeStroke,
  type Sketch,
  type SketchPoint,
  type Stroke,
  type TextStroke,
  type Vec,
} from './model';

const pen = (id: string, pts: [number, number][], width = 4, pressure = 0.5): FreehandStroke => ({
  id,
  kind: 'pen',
  color: INK,
  width,
  points: pts.map(([x, y]) => [x, y, pressure] as SketchPoint),
});
const shape = (id: string, kind: ShapeStroke['kind'], from: Vec, to: Vec, extra: Partial<ShapeStroke> = {}): ShapeStroke => ({
  id,
  kind,
  color: '#0090ff',
  width: 4,
  from,
  to,
  ...extra,
});
const text = (id: string, at: Vec, t: string, size = 20): TextStroke => ({ id, kind: 'text', color: '#e5484d', size, at, text: t });
const sketchOf = (strokes: Stroke[], patch: Partial<Sketch> = {}): Sketch => ({ ...emptySketch(), strokes, ...patch });

describe('presets and palette', () => {
  it('has 8 distinct valid colours with ink first and chalk last', () => {
    expect(PALETTE).toHaveLength(8);
    expect(new Set(PALETTE.map((c) => c.value.toLowerCase())).size).toBe(8);
    expect(PALETTE.every((c) => isSketchColor(c.value))).toBe(true);
    expect(PALETTE[0].value).toBe(INK);
    expect(PALETTE[7].value).toBe(CHALK);
  });

  it('defaults to chalk on dark paper and ink otherwise', () => {
    expect(defaultColorFor('dark')).toBe(CHALK);
    expect(defaultColorFor('white')).toBe(INK);
    expect(defaultColorFor('transparent')).toBe(INK);
  });

  it('has landscape, portrait and square presets; presetOf finds them', () => {
    expect(presetOf(1280, 800)?.id).toBe('landscape');
    expect(presetOf(800, 1280)?.id).toBe('portrait');
    expect(presetOf(1024, 1024)?.id).toBe('square');
    expect(presetOf(1, 2)).toBeUndefined();
    expect(new Set(SIZE_PRESETS.map((p) => p.id)).size).toBe(SIZE_PRESETS.length);
  });

  it('widths ascend', () => {
    expect(WIDTHS.map((w) => w.value)).toEqual([...WIDTHS.map((w) => w.value)].sort((a, b) => a - b));
  });

  it('isSketchColor accepts hex only', () => {
    for (const ok of ['#fff', '#FFFFFF', '#12345678']) expect(isSketchColor(ok)).toBe(true);
    for (const bad of ['red', '#ff', '#fffff', 'url(x)', '', 3, null, '#ggg', '#fff;background:url(x)']) expect(isSketchColor(bad)).toBe(false);
  });
});

describe('construction', () => {
  it('emptySketch clamps sizes', () => {
    expect(emptySketch()).toEqual({ width: 1280, height: 800, paper: 'white', strokes: [] });
    expect(emptySketch({ width: 99999, height: 0.2, paper: 'dark' })).toMatchObject({ width: MAX_SKETCH_SIZE, height: 16, paper: 'dark' });
  });

  it('createIdSource continues after the highest sN id', () => {
    const next = createIdSource([pen('s7', [[0, 0]]), pen('custom', [[0, 0]]), pen('s12', [[0, 0]])]);
    expect([next(), next()]).toEqual(['s13', 's14']);
    expect(createIdSource()()).toBe('s1');
  });

  it('createIdSource never repeats an id — not even after huge crafted numeric ids (M3 review)', () => {
    // 1e20 + 1 === 1e20 in floating point: a plain counter would hand out the same id again and again
    const huge = 's100000000000000000000';
    const next = createIdSource([pen(huge, [[0, 0]]), pen('s9007199254740993', [[0, 0]]), pen('s2', [[0, 0]])]);
    const ids = [next(), next(), next()];
    expect(new Set(ids).size).toBe(3);
    for (const id of ids) expect([huge, 's9007199254740993', 's2']).not.toContain(id);
  });

  it('parseSketch renumbers duplicate huge ids and terminates (a crafted file must not hang the pad)', () => {
    const huge = 's100000000000000000000';
    const line = (id: string) => ({ id, kind: 'line', color: '#000000', width: 2, from: [0, 0], to: [5, 5] });
    const { sketch } = parseSketch({ format: SKETCH_FORMAT, version: 1, width: 100, height: 100, strokes: [line(huge), line(huge), line(huge)] });
    expect(new Set(sketch.strokes.map((s) => s.id)).size).toBe(3);
  });

  it('pressureWidth: 0.5 is the base width; clamps and tolerates NaN', () => {
    expect(pressureWidth(10, 0.5)).toBeCloseTo(10);
    expect(pressureWidth(10, 0)).toBeCloseTo(3.5);
    expect(pressureWidth(10, 1)).toBeCloseTo(16.5);
    expect(pressureWidth(10, 7)).toBeCloseTo(16.5);
    expect(pressureWidth(10, Number.NaN)).toBeCloseTo(10);
  });
});

describe('geometry', () => {
  it('distToSegment', () => {
    expect(distToSegment([0, 5], [-10, 0], [10, 0])).toBe(5);
    expect(distToSegment([13, 4], [-10, 0], [10, 0])).toBe(5);
    expect(distToSegment([3, 4], [0, 0], [0, 0])).toBe(5);
  });

  it('segmentDistance: crossing = 0, parallel, touching ends', () => {
    expect(segmentDistance([0, 0], [10, 10], [0, 10], [10, 0])).toBe(0);
    expect(segmentDistance([0, 0], [10, 0], [0, 3], [10, 3])).toBe(3);
    expect(segmentDistance([0, 0], [10, 0], [10, 0], [20, 0])).toBe(0);
    expect(segmentDistance([0, 0], [0, 0], [5, 0], [5, 0])).toBe(5);
  });

  it('rectFromPoints normalizes corners', () => {
    expect(rectFromPoints([10, 20], [0, 5])).toEqual({ x: 0, y: 5, width: 10, height: 15 });
  });

  it('arrowHead barbs sit behind the tip, symmetric', () => {
    const [l, r] = arrowHead([0, 0], [100, 0], 4);
    expect(l[0]).toBeLessThan(100);
    expect(r[0]).toBeCloseTo(l[0]);
    expect(l[1]).toBeCloseTo(-r[1]);
  });

  it('ellipsePolyline is closed and on the ellipse', () => {
    const pts = ellipsePolyline([0, 0], [200, 100], 32);
    expect(pts).toHaveLength(33);
    expect(pts[0][0]).toBeCloseTo(pts[32][0]);
    for (const [x, y] of pts) expect(((x - 100) / 100) ** 2 + ((y - 50) / 50) ** 2).toBeCloseTo(1);
  });

  it('textBox grows with lines and the longest line (unicode code points)', () => {
    const one = textBox(text('t', [10, 10], 'abc'));
    const two = textBox(text('t', [10, 10], 'abc\nabcdef'));
    expect(two.height).toBeCloseTo(one.height * 2);
    expect(two.width).toBeCloseTo(one.width * 2);
    expect(textBox(text('t', [0, 0], '🎨🎨')).width).toBeCloseTo(textBox(text('t', [0, 0], 'ab')).width);
  });

  it('strokeBounds include the line width, cache per object, and handle every kind', () => {
    const p = pen('a', [[10, 10], [20, 30]], 4);
    const b = strokeBounds(p);
    expect(b).toEqual({ x: 8, y: 8, width: 14, height: 24 });
    expect(strokeBounds(p)).toBe(b);
    expect(strokeBounds(shape('r', 'rect', [50, 50], [0, 0]))).toEqual({ x: -2, y: -2, width: 54, height: 54 });
    const arrow = strokeBounds(shape('a', 'arrow', [0, 0], [100, 0]));
    expect(arrow.y).toBeLessThan(-2); // the head is wider than the shaft
    expect(strokeBounds(text('t', [5, 5], 'hi'))).toEqual(textBox(text('t', [5, 5], 'hi')));
    expect(strokeBounds({ ...pen('e', []), points: [] })).toEqual({ x: -2, y: -2, width: 4, height: 4 });
  });

  it('halfWidth of a pen uses its strongest pressure', () => {
    const p: FreehandStroke = { ...pen('a', []), width: 10, points: [[0, 0, 0.1], [1, 1, 1]] };
    expect(halfWidth(p)).toBeCloseTo(pressureWidth(10, 1) / 2);
    expect(halfWidth(text('t', [0, 0], 'x'))).toBe(0);
  });

  it('unionBounds', () => {
    expect(unionBounds([])).toBeNull();
    expect(unionBounds([shape('a', 'line', [0, 0], [10, 0]), shape('b', 'line', [20, 20], [30, 20])])).toEqual({ x: -2, y: -2, width: 34, height: 24 });
  });
});

describe('hit testing', () => {
  it('pen: near the line, not far away; a single dot', () => {
    const p = pen('a', [[0, 0], [100, 0]]);
    expect(strokeTouches(p, [50, 3], [50, 3], 2)).toBe(true);
    expect(strokeTouches(p, [50, 10], [50, 10], 2)).toBe(false);
    const dot = pen('d', [[10, 10]]);
    expect(strokeTouches(dot, [12, 10], [12, 10], 1)).toBe(true);
    expect(strokeTouches(dot, [30, 10], [30, 10], 1)).toBe(false);
  });

  it('a brush moving across a line hits it even with no sample near it', () => {
    const p = pen('a', [[0, 0], [100, 0]]);
    expect(strokeTouches(p, [50, -50], [50, 50], 1)).toBe(true);
  });

  it('rect: outline only unless filled', () => {
    const r = shape('r', 'rect', [0, 0], [100, 100]);
    expect(strokeTouches(r, [50, 1], [50, 1], 1)).toBe(true);
    expect(strokeTouches(r, [50, 50], [50, 50], 1)).toBe(false);
    expect(strokeTouches({ ...r, fill: true }, [50, 50], [50, 50], 1)).toBe(true);
  });

  it('ellipse: outline, filled inside, not the rect corners', () => {
    const e = shape('e', 'ellipse', [0, 0], [200, 100]);
    expect(strokeTouches(e, [100, 1], [100, 1], 1)).toBe(true);
    expect(strokeTouches(e, [100, 50], [100, 50], 1)).toBe(false);
    expect(strokeTouches({ ...e, fill: true }, [100, 50], [100, 50], 1)).toBe(true);
    expect(strokeTouches({ ...e, fill: true }, [3, 3], [3, 3], 1)).toBe(false);
  });

  it('arrow: the head counts', () => {
    const a = shape('a', 'arrow', [0, 0], [100, 0]);
    const [l] = arrowHead([0, 0], [100, 0], 4);
    expect(strokeTouches(a, l, l, 1)).toBe(true);
  });

  it('text: inside the box', () => {
    const t = text('t', [10, 10], 'Hello');
    expect(strokeTouches(t, [15, 15], [15, 15], 0)).toBe(true);
    expect(strokeTouches(t, [500, 15], [500, 15], 0)).toBe(false);
    expect(strokeTouches(t, [0, 0], [200, 200], 0)).toBe(true); // brush sweeps through it
  });

  it('strokeAt returns the topmost', () => {
    const a = shape('a', 'rect', [0, 0], [100, 100], { fill: true });
    const b = shape('b', 'rect', [50, 50], [150, 150], { fill: true });
    expect(strokeAt([a, b], [75, 75], 0)?.id).toBe('b');
    expect(strokeAt([a, b], [10, 10], 0)?.id).toBe('a');
    expect(strokeAt([a, b], [500, 500], 0)).toBeNull();
  });

  it('strokesInRect keeps drawing order', () => {
    const s = [pen('a', [[0, 0], [10, 10]]), pen('b', [[500, 500], [510, 510]]), text('c', [5, 5], 'x')];
    expect(strokesInRect(s, { x: 0, y: 0, width: 50, height: 50 })).toEqual(['a', 'c']);
  });
});

describe('edits', () => {
  it('addStroke / replaceStroke / removeStrokes are pure and no-ops keep identity', () => {
    const base = sketchOf([pen('a', [[0, 0]])]);
    const added = addStroke(base, pen('b', [[1, 1]]));
    expect(base.strokes).toHaveLength(1);
    expect(added.strokes.map((s) => s.id)).toEqual(['a', 'b']);
    expect(replaceStroke(added, pen('zz', [[0, 0]]))).toBe(added);
    expect(replaceStroke(added, added.strokes[0])).toBe(added);
    const replaced = replaceStroke(added, { ...pen('a', [[9, 9]]) });
    expect(replaced.strokes[1]).toBe(added.strokes[1]);
    expect(removeStrokes(added, [])).toBe(added);
    expect(removeStrokes(added, ['nope'])).toBe(added);
    expect(removeStrokes(added, new Set(['a'])).strokes.map((s) => s.id)).toEqual(['b']);
  });

  it('translateStroke moves every kind; 0,0 is identity', () => {
    const p = pen('a', [[1, 2]]);
    expect(translateStroke(p, 0, 0)).toBe(p);
    expect(translateStroke(p, 10, 20).points[0]).toEqual([11, 22, 0.5]);
    expect(translateStroke(shape('r', 'rect', [0, 0], [5, 5]), 1, 1)).toMatchObject({ from: [1, 1], to: [6, 6] });
    expect(translateStroke(text('t', [3, 3], 'x'), -3, -3).at).toEqual([0, 0]);
  });

  it('moveStrokes only moves selected strokes and shares the rest', () => {
    const s = sketchOf([pen('a', [[0, 0]]), pen('b', [[0, 0]])]);
    const moved = moveStrokes(s, new Set(['b']), 5, 5);
    expect(moved.strokes[0]).toBe(s.strokes[0]);
    expect((moved.strokes[1] as FreehandStroke).points[0]).toEqual([5, 5, 0.5]);
    expect(moveStrokes(s, new Set(['b']), 0, 0)).toBe(s);
    expect(moveStrokes(s, new Set(['zz']), 1, 1)).toBe(s);
  });

  it('bringToFront', () => {
    const s = sketchOf([pen('a', [[0, 0]]), pen('b', [[0, 0]]), pen('c', [[0, 0]])]);
    expect(bringToFront(s, new Set(['a'])).strokes.map((x) => x.id)).toEqual(['b', 'c', 'a']);
    expect(bringToFront(s, new Set(['c']))).toBe(s);
    expect(bringToFront(s, new Set())).toBe(s);
  });

  it('eraseStrokes removes whole touched strokes; nothing touched → same array', () => {
    const strokes = [pen('a', [[0, 0], [100, 0]]), pen('b', [[0, 100], [100, 100]])];
    expect(eraseStrokes(strokes, [50, -20], [50, 20], 3).map((s) => s.id)).toEqual(['b']);
    expect(eraseStrokes(strokes, [50, 50], [60, 50], 3)).toBe(strokes);
  });

  it('densify caps the spacing and keeps the original points', () => {
    const out = densify([[0, 0, 0], [10, 0, 1]], 2);
    expect(out[0]).toEqual([0, 0, 0]);
    expect(out[out.length - 1]).toEqual([10, 0, 1]);
    for (let i = 1; i < out.length; i++) expect(out[i][0] - out[i - 1][0]).toBeLessThanOrEqual(2 + 1e-9);
    expect(out[2][2]).toBeCloseTo(0.4);
    expect(densify([], 1)).toEqual([]);
  });

  describe('erasePartial', () => {
    it('cuts a pen stroke in two; the first piece keeps the id', () => {
      const next = createIdSource([pen('s1', [])]);
      const out = erasePartial([pen('s1', [[0, 0], [100, 0]])], [50, -20], [50, 20], 5, next);
      expect(out).toHaveLength(2);
      expect(out.map((s) => s.id)).toEqual(['s1', 's2']);
      const [left, right] = out as FreehandStroke[];
      expect(Math.max(...left.points.map((p) => p[0]))).toBeLessThan(45.1);
      expect(Math.min(...right.points.map((p) => p[0]))).toBeGreaterThan(54.9);
      expect(left.points[0]).toEqual([0, 0, 0.5]);
    });

    it('erasing the end shortens without a new stroke; erasing all removes it', () => {
      const next = createIdSource();
      const out = erasePartial([pen('a', [[0, 0], [100, 0]])], [100, -20], [100, 20], 5, next) as FreehandStroke[];
      expect(out).toHaveLength(1);
      expect(out[0].id).toBe('a');
      expect(erasePartial([pen('a', [[0, 0], [4, 0]])], [2, -20], [2, 20], 10, next)).toEqual([]);
    });

    it('turns a touched rect into pen pieces (same colour/width, no fill)', () => {
      const r = shape('r', 'rect', [0, 0], [100, 100], { fill: true });
      const out = erasePartial([r], [50, -10], [50, 10], 5, createIdSource([r])) as FreehandStroke[];
      expect(out.length).toBeGreaterThanOrEqual(1);
      expect(out.every((s) => s.kind === 'pen' && s.color === r.color && s.width === r.width)).toBe(true);
      expect(out.some((s) => s.points.some((p) => Math.abs(p[0] - 50) < 4 && p[1] === 0))).toBe(false);
    });

    it('removes touched text whole, keeps markers markers, and returns the same array when nothing changed', () => {
      const t = text('t', [0, 0], 'hello');
      expect(erasePartial([t], [5, 5], [5, 5], 3, createIdSource())).toEqual([]);
      const m: FreehandStroke = { ...pen('m', [[0, 0], [100, 0]]), kind: 'marker', width: 12 };
      const out = erasePartial([m], [50, -30], [50, 30], 4, createIdSource());
      expect(out.every((s) => s.kind === 'marker')).toBe(true);
      const untouched = [pen('a', [[0, 0], [10, 0]])];
      expect(erasePartial(untouched, [500, 500], [500, 500], 3, createIdSource())).toBe(untouched);
    });

    it('a brush grazing a thick stroke without covering its centre line changes nothing', () => {
      const thick = [pen('a', [[0, 0], [100, 0]], 16)];
      expect(erasePartial(thick, [50, 12], [50, 12], 3, createIdSource())).toBe(thick);
    });
  });

  it('fitRect contains and centres', () => {
    expect(fitRect(200, 100, 100, 100)).toEqual({ x: 0, y: 25, width: 100, height: 50 });
    expect(fitRect(0, 100, 100, 50)).toEqual({ x: 0, y: 0, width: 100, height: 50 });
  });

  it('resizeSketch re-fits the background and keeps strokes', () => {
    const s = sketchOf([pen('a', [[0, 0]])], { background: { src: 'data:image/png;base64,', x: 0, y: 0, width: 1280, height: 800, opacity: 0.5 } });
    const r = resizeSketch(s, 800, 1280);
    expect(r.strokes).toBe(s.strokes);
    expect(r.background).toMatchObject({ x: 0, width: 800, height: 500, opacity: 0.5 });
    expect(r.background!.y).toBeCloseTo(390);
    expect(resizeSketch(s, 1280, 800)).toBe(s);
    expect(resizeSketch(emptySketch(), 1e9, 1e9)).toMatchObject({ width: MAX_SKETCH_SIZE, height: MAX_SKETCH_SIZE });
  });
});

describe('JSON', () => {
  const full = (): Sketch => ({
    width: 800,
    height: 1280,
    paper: 'dark',
    background: { src: 'data:image/jpeg;base64,AAAA', x: 0, y: 10.123, width: 800, height: 500, opacity: 0.35 },
    strokes: [
      { id: 's1', kind: 'pen', color: CHALK, width: 4, points: [[1.234, 2.345, 0.51234], [3, 4, 1]] },
      { id: 's2', kind: 'marker', color: '#ffc53d80', width: 24, points: [[0, 0, 0.5]] },
      shape('s3', 'line', [0, 0], [10, 10]),
      shape('s4', 'arrow', [0, 0], [10, 10]),
      shape('s5', 'rect', [0, 0], [10, 10], { fill: true }),
      shape('s6', 'ellipse', [0, 0], [10, 10]),
      text('s7', [5, 5], 'Play ▶\nzweite Zeile — «ok» 🎨'),
    ],
  });

  it('round-trips every kind (coordinates rounded to 0.01, pressure to 0.001)', () => {
    const json = serializeSketch(full());
    const { sketch, warnings } = parseSketch(json);
    expect(warnings).toEqual([]);
    expect(sketch.strokes).toHaveLength(7);
    expect((sketch.strokes[0] as FreehandStroke).points[0]).toEqual([1.23, 2.35, 0.512]);
    expect(sketch.background?.y).toBe(10.12);
    expect(sketch.strokes[6]).toEqual(full().strokes[6]);
    expect(serializeSketch(sketch)).toBe(json);
  });

  it('writes format and version first and omits empty optionals', () => {
    const json = serializeSketch(emptySketch());
    expect(json.startsWith(`{"format":"${SKETCH_FORMAT}","version":${SKETCH_VERSION},`)).toBe(true);
    expect(json).not.toContain('background');
    expect(json).not.toContain('fill');
    expect(serializeSketch({ ...emptySketch(), strokes: [shape('a', 'line', [-0.001, 0], [1, 1])] })).toContain('"from":[0,0]');
  });

  it('accepts an already parsed object', () => {
    expect(parseSketch(JSON.parse(serializeSketch(full()))).sketch.strokes).toHaveLength(7);
  });

  const fatal: [string, unknown][] = [
    ['broken JSON', '{"format":'],
    ['an array', '[]'],
    ['null', null],
    ['a number', 3],
    ['another format', { format: 'excalidraw', width: 1, height: 1 }],
    ['no size', { format: SKETCH_FORMAT, version: 1 }],
    ['a zero size', { format: SKETCH_FORMAT, version: 1, width: 0, height: 10 }],
    ['an infinite size', { format: SKETCH_FORMAT, version: 1, width: 1e400, height: 10 }],
  ];
  it.each(fatal)('rejects %s', (_label, value) => {
    expect(() => parseSketch(value)).toThrow(SketchFormatError);
  });

  it('repairs what it can and says so', () => {
    const { sketch, warnings } = parseSketch({
      format: SKETCH_FORMAT,
      version: 99,
      width: 99999,
      height: 800,
      paper: 'purple',
      background: { src: 'https://evil.example/x.png', opacity: 1 },
      strokes: [
        { id: 'a', kind: 'pen', color: INK, width: 4, points: [[0, 0, 7], [1, 1]] },
        { id: 'a', kind: 'pen', color: INK, width: 4, points: [[0, 0]] },
        { kind: 'rect', color: INK, width: 4, from: [0, 0], to: [1, 1], fill: true },
        { id: 'x', kind: 'line', color: INK, width: 4, from: [0, 0], to: [1, 1], fill: true },
        { id: 'bad-color', kind: 'pen', color: 'red', width: 4, points: [[0, 0]] },
        { id: 'bad-points', kind: 'pen', color: INK, width: 4, points: [[0, 'x']] },
        { id: 'no-points', kind: 'pen', color: INK, width: 4, points: [] },
        { id: 'zero-width', kind: 'rect', color: INK, width: 0, from: [0, 0], to: [1, 1] },
        { id: 'blank', kind: 'text', color: INK, size: 20, at: [0, 0], text: '   ' },
        { id: 'huge-font', kind: 'text', color: INK, size: 5000, at: [0, 0], text: 'x' },
        { id: 'unknown', kind: 'spray', color: INK },
        'nonsense',
      ],
    });
    expect(sketch.width).toBe(MAX_SKETCH_SIZE);
    expect(sketch.paper).toBe('white');
    expect(sketch.background).toBeUndefined();
    expect(sketch.strokes.map((s) => s.id)).toEqual(['a', 's1', 's2', 'x']);
    expect((sketch.strokes[0] as FreehandStroke).points).toEqual([[0, 0, 1], [1, 1, 0.5]]);
    expect(sketch.strokes[3]).not.toHaveProperty('fill');
    expect(sketch.strokes[2]).toHaveProperty('fill', true);
    expect(warnings.join('\n')).toMatch(/newer vibegraph/);
    expect(warnings.join('\n')).toMatch(/limited to 4096 × 800/);
    expect(warnings.join('\n')).toMatch(/Unknown paper/);
    expect(warnings.join('\n')).toMatch(/background image was unreadable/);
    expect(warnings.join('\n')).toMatch(/8 strokes were unreadable/);
  });

  it('only accepts data: image URLs as backgrounds (no remote fetches, no script)', () => {
    const bg = (src: string) =>
      parseSketch({ format: SKETCH_FORMAT, version: 1, width: 100, height: 100, background: { src } }).sketch.background;
    expect(bg('data:image/png;base64,iVBORw0KGgo=')).toMatchObject({ x: 0, y: 0, width: 100, height: 100, opacity: 0.5 });
    expect(bg('data:image/svg+xml;base64,PHN2Zz4=')).toBeUndefined();
    expect(bg('javascript:alert(1)')).toBeUndefined();
    expect(bg('data:text/html;base64,PGh0bWw+')).toBeUndefined();
    expect(bg('data:image/png;base64,abc"onerror=')).toBeUndefined();
  });

  it('caps the stroke count', () => {
    const strokes = Array.from({ length: MAX_STROKES + 5 }, (_, i) => ({ id: `s${i + 1}`, kind: 'line', color: INK, width: 1, from: [0, 0], to: [1, 1] }));
    const { sketch, warnings } = parseSketch({ format: SKETCH_FORMAT, version: 1, width: 10, height: 10, strokes });
    expect(sketch.strokes).toHaveLength(MAX_STROKES);
    expect(warnings.join()).toMatch(/Only the first/);
  });

  it('property: random sketches survive serialize → parse → serialize unchanged', () => {
    const seed = 1234567;
    const rng = makeRng(seed);
    const kinds = ['pen', 'marker', 'line', 'arrow', 'rect', 'ellipse', 'text'] as const;
    for (let round = 0; round < 60; round++) {
      const strokes: Stroke[] = [];
      const n = rng.int(30);
      const coord = () => Math.round((rng.next() * 2000 - 200) * 100) / 100;
      for (let i = 0; i < n; i++) {
        const kind = rng.pick(kinds);
        const color = rng.pick(PALETTE).value;
        const id = `s${i + 1}`;
        if (kind === 'pen' || kind === 'marker') {
          const pts: SketchPoint[] = Array.from({ length: 1 + rng.int(20) }, () => [coord(), coord(), Math.round(rng.next() * 1000) / 1000]);
          strokes.push({ id, kind, color, width: 1 + rng.int(40), points: pts });
        } else if (kind === 'text') {
          strokes.push({ id, kind, color, size: 8 + rng.int(80), at: [coord(), coord()], text: rng.pick(['a', 'Ünïcödé ✨', 'two\nlines', '"quoted"']) });
        } else {
          strokes.push({ id, kind, color, width: 1 + rng.int(20), from: [coord(), coord()], to: [coord(), coord()], ...((kind === 'rect' || kind === 'ellipse') && rng.chance(0.5) ? { fill: true } : {}) });
        }
      }
      const s: Sketch = { width: 16 + rng.int(3000), height: 16 + rng.int(3000), paper: rng.pick(['white', 'dark', 'transparent'] as const), strokes };
      const json = serializeSketch(s);
      const parsed = parseSketch(json);
      expect(parsed.warnings, `seed ${seed} round ${round}`).toEqual([]);
      expect(serializeSketch(parsed.sketch), `seed ${seed} round ${round}`).toBe(json);
      expect(parsed.sketch, `seed ${seed} round ${round}`).toEqual(s);
    }
  });
});

describe('performance', () => {
  function bigSketch(count: number): Stroke[] {
    const rng = makeRng(42);
    return Array.from({ length: count }, (_, i): Stroke => {
      const x = rng.next() * 1200;
      const y = rng.next() * 760;
      const pts: SketchPoint[] = Array.from({ length: 40 }, (_, k) => [x + k * 2, y + Math.sin(k / 3) * 10, 0.5]);
      return { id: `s${i + 1}`, kind: 'pen', color: INK, width: 4, points: pts };
    });
  }

  it('hit testing and erasing over 2000 strokes stays well within a frame', () => {
    const strokes = bigSketch(2000);
    // warm bounds cache as drawing would
    strokes.forEach(strokeBounds);
    const { ms } = cpuMs(() => {
      strokeAt(strokes, [600, 400], 4);
      eraseStrokes(strokes, [600, 400], [610, 405], 10);
      erasePartial(strokes, [600, 400], [610, 405], 10, createIdSource(strokes));
    });
    expect(ms).toBeLessThan(16);
  });

  it('serializing and parsing 2000 strokes takes < 250 ms', () => {
    const s: Sketch = { ...emptySketch(), strokes: bigSketch(2000) };
    const { ms } = cpuMs(() => parseSketch(serializeSketch(s)), { runs: 3 });
    expect(ms).toBeLessThan(250);
  });
});
