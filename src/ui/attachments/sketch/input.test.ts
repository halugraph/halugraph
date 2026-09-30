import { makeRng } from '../../../shared/testHelpers';
import { FreehandBuilder, acceptPointer, constrainShape, fitScale, inputPressure, isTinyShape, toPaper } from './input';

describe('inputPressure', () => {
  it('uses pen pressure, 0.5 for everything else', () => {
    expect(inputPressure({ pointerType: 'pen', pressure: 0.8 })).toBe(0.8);
    expect(inputPressure({ pointerType: 'pen', pressure: 0 })).toBe(0.5);
    expect(inputPressure({ pointerType: 'pen', pressure: 3 })).toBe(1);
    expect(inputPressure({ pointerType: 'pen', pressure: Number.NaN })).toBe(0.5);
    expect(inputPressure({ pointerType: 'mouse', pressure: 0.5 })).toBe(0.5);
    expect(inputPressure({ pointerType: 'touch', pressure: 1 })).toBe(0.5);
  });
});

describe('acceptPointer (palm rejection)', () => {
  it('ignores touch after a pen was seen, never mouse', () => {
    expect(acceptPointer('touch', false)).toEqual({ accept: true, penSeen: false });
    expect(acceptPointer('pen', false)).toEqual({ accept: true, penSeen: true });
    expect(acceptPointer('touch', true)).toEqual({ accept: false, penSeen: true });
    expect(acceptPointer('mouse', true)).toEqual({ accept: true, penSeen: true });
  });
});

describe('FreehandBuilder', () => {
  it('starts at the first point and ends at the last raw point', () => {
    const b = new FreehandBuilder({ streamline: 0.5 });
    b.add(0, 0, 0.5);
    b.add(10, 0, 0.5);
    b.add(20, 0, 0.5);
    const pts = b.finish();
    expect(pts[0]).toEqual([0, 0, 0.5]);
    expect(pts[pts.length - 1][0]).toBe(20);
  });

  it('drops near-duplicate points', () => {
    const b = new FreehandBuilder({ streamline: 0, minDistance: 2 });
    b.add(0, 0, 0.5);
    expect(b.add(1, 0, 0.5)).toBe(false);
    expect(b.add(5, 0, 0.5)).toBe(true);
    expect(b.points).toHaveLength(2);
  });

  it('smooths jitter: a noisy line has less vertical wobble than its input', () => {
    const seed = 99;
    const rng = makeRng(seed);
    const b = new FreehandBuilder({ streamline: 0.6, minDistance: 0 });
    let rawWobble = 0;
    for (let i = 0; i < 200; i++) {
      const y = (rng.next() - 0.5) * 6;
      rawWobble += Math.abs(y);
      b.add(i * 3, y, 0.5);
    }
    const smoothWobble = b.finish().reduce((s, p) => s + Math.abs(p[1]), 0);
    expect(smoothWobble, `seed ${seed}`).toBeLessThan(rawWobble * 0.6);
  });

  it('eases pressure and rounds coordinates', () => {
    const b = new FreehandBuilder({ streamline: 0, minDistance: 0 });
    b.add(0.123456, 0, 0);
    b.add(10, 0, 1);
    expect(b.points[0][0]).toBe(0.12);
    expect(b.points[1][2]).toBe(0.5);
  });

  it('a single tap is one point (a dot)', () => {
    const b = new FreehandBuilder();
    b.add(5, 5, 0.5);
    expect(b.finish()).toEqual([[5, 5, 0.5]]);
  });
});

describe('constrainShape', () => {
  it('free by default', () => {
    expect(constrainShape('rect', [0, 0], [10, 20])).toEqual({ from: [0, 0], to: [10, 20] });
  });

  it('shift: squares, circles (any direction) and 15° lines', () => {
    expect(constrainShape('rect', [0, 0], [10, -30], { shift: true }).to).toEqual([30, -30]);
    expect(constrainShape('ellipse', [0, 0], [-5, 2], { shift: true }).to).toEqual([-5, 5]);
    const { to } = constrainShape('arrow', [0, 0], [100, 3], { shift: true });
    expect(to[1]).toBeCloseTo(0);
    expect(to[0]).toBeCloseTo(Math.hypot(100, 3));
    const diag = constrainShape('line', [0, 0], [50, 47], { shift: true }).to;
    expect(diag[0]).toBeCloseTo(diag[1]);
  });

  it('alt grows from the centre', () => {
    expect(constrainShape('rect', [50, 50], [60, 70], { alt: true })).toEqual({ from: [40, 30], to: [60, 70] });
    expect(constrainShape('line', [0, 0], [5, 5], { alt: true })).toEqual({ from: [0, 0], to: [5, 5] });
  });

  it('isTinyShape', () => {
    expect(isTinyShape([0, 0], [1, 1])).toBe(true);
    expect(isTinyShape([0, 0], [10, 0])).toBe(false);
  });
});

describe('toPaper', () => {
  it('maps client coordinates into paper pixels', () => {
    const rect = { left: 100, top: 50, width: 640, height: 400 };
    expect(toPaper(100, 50, rect, { width: 1280, height: 800 })).toEqual([0, 0]);
    expect(toPaper(420, 250, rect, { width: 1280, height: 800 })).toEqual([640, 400]);
    expect(toPaper(0, 0, { left: 0, top: 0, width: 0, height: 0 }, { width: 10, height: 10 })).toEqual([0, 0]);
  });
});

describe('fitScale', () => {
  it('contains the paper with a margin, capped, with a fallback for unmeasured areas', () => {
    expect(fitScale({ width: 1328, height: 848 }, { width: 1280, height: 800 })).toBe(1);
    expect(fitScale({ width: 688, height: 2000 }, { width: 1280, height: 800 })).toBe(0.5);
    expect(fitScale({ width: 5000, height: 5000 }, { width: 100, height: 100 })).toBe(1.5);
    expect(fitScale({ width: 0, height: 0 }, { width: 100, height: 100 })).toBe(0.5);
    expect(fitScale({ width: 30, height: 30 }, { width: 4000, height: 4000 })).toBe(0.5);
  });
});
