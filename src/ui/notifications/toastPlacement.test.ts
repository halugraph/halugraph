import { makeRng } from '../../shared/testHelpers';
import { TOAST_MARGIN, stackRect, toastCorner, type ToastCorner } from './toastPlacement';

const VP = { width: 1400, height: 900 };
const STACK = { width: 380, height: 150 };

describe('toastCorner', () => {
  it('bottom-right when nothing is in the way', () => {
    expect(toastCorner(STACK, VP, [])).toBe('bottom-right');
  });

  it('moves away from a tutorial card / spotlight at the bottom right', () => {
    const card = { x: 1000, y: 560, width: 380, height: 300 };
    expect(toastCorner(STACK, VP, [card])).toBe('bottom-left');
  });

  it('goes to the top when both bottom corners are taken', () => {
    const left = { x: 0, y: 700, width: 420, height: 200 };
    const right = { x: 1000, y: 700, width: 400, height: 200 };
    expect(toastCorner(STACK, VP, [left, right])).toBe('top-right');
    expect(toastCorner(STACK, VP, [left, right, { x: 1000, y: 0, width: 400, height: 300 }])).toBe('top-left');
  });

  it('with no free corner, takes the one with the least overlap', () => {
    const all: ToastCorner[] = ['bottom-right', 'bottom-left', 'top-right', 'top-left'];
    const avoid = all.map((c) => stackRect(c, STACK, VP));
    // make bottom-left only slightly covered
    avoid[1] = { ...avoid[1], width: 20 };
    expect(toastCorner(STACK, VP, avoid)).toBe('bottom-left');
  });

  it('stackRect keeps the margins (above the status bar, below the menu bar)', () => {
    expect(stackRect('bottom-right', STACK, VP)).toEqual({ x: VP.width - TOAST_MARGIN.side - STACK.width, y: VP.height - TOAST_MARGIN.bottom - STACK.height, ...STACK });
    expect(stackRect('top-left', STACK, VP)).toEqual({ x: TOAST_MARGIN.side, y: TOAST_MARGIN.top, ...STACK });
  });

  it('the chosen corner never overlaps an obstacle when a free corner exists (seeded random layouts)', () => {
    const seed = 42;
    const rng = makeRng(seed);
    for (let i = 0; i < 300; i++) {
      const avoid = Array.from({ length: rng.int(4) }, () => ({ x: rng.int(1200), y: rng.int(800), width: 50 + rng.int(400), height: 50 + rng.int(400) }));
      const free = (['bottom-right', 'bottom-left', 'top-right', 'top-left'] as const).filter((c) => {
        const r = stackRect(c, STACK, VP);
        return !avoid.some((a) => a.x < r.x + r.width && r.x < a.x + a.width && a.y < r.y + r.height && r.y < a.y + a.height);
      });
      const got = toastCorner(STACK, VP, avoid);
      if (free.length) expect(free, `seed ${seed} #${i}`).toContain(got);
    }
  });

  it('soft obstacles (row actions) move the stack only to a corner free of hard ones (tutorial)', () => {
    const actions = { x: 1100, y: 600, width: 120, height: 260 }; // a column of row buttons at the bottom right
    expect(toastCorner(STACK, VP, [], [actions])).toBe('bottom-left');
    const card = { x: 0, y: 600, width: 420, height: 300 }; // the tutorial card at the bottom left
    expect(toastCorner(STACK, VP, [card], [actions])).toBe('top-right');
    // every corner hard-covered but the soft one → the soft one (a tutorial card matters more than buttons)
    const all: ToastCorner[] = ['bottom-right', 'bottom-left', 'top-right', 'top-left'];
    const hard = all.slice(1).map((c) => stackRect(c, STACK, VP));
    expect(toastCorner(STACK, VP, hard, [actions])).toBe('bottom-right');
  });

  it('never picks a hard-covered corner when a corner free of hard obstacles exists (seeded random layouts)', () => {
    const seed = 7;
    const rng = makeRng(seed);
    const box = () => ({ x: rng.int(1200), y: rng.int(800), width: 30 + rng.int(400), height: 30 + rng.int(400) });
    const hits = (c: ToastCorner, list: { x: number; y: number; width: number; height: number }[]) => {
      const r = stackRect(c, STACK, VP);
      return list.some((a) => a.x < r.x + r.width && r.x < a.x + a.width && a.y < r.y + r.height && r.y < a.y + a.height);
    };
    for (let i = 0; i < 400; i++) {
      const hard = Array.from({ length: rng.int(4) }, box);
      const soft = Array.from({ length: rng.int(6) }, box);
      const got = toastCorner(STACK, VP, hard, soft);
      const corners = ['bottom-right', 'bottom-left', 'top-right', 'top-left'] as const;
      const hardFree = corners.filter((c) => !hits(c, hard));
      const allFree = hardFree.filter((c) => !hits(c, soft));
      if (hardFree.length) expect(hardFree, `seed ${seed} #${i}`).toContain(got);
      if (allFree.length) expect(got, `seed ${seed} #${i}`).toBe(allFree[0]);
    }
  });
});
