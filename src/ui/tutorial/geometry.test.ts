import { CARD_GAP, VIEWPORT_MARGIN, intersectRect, intersects, padRect, placeCard, rectFromDom, sameRects, unionRect, type Rect } from './geometry';

const vp = { width: 1600, height: 1000 };
const card = { width: 340, height: 220 };

describe('padRect', () => {
  it('grows the rect by the padding on every side', () => {
    expect(padRect({ x: 100, y: 100, width: 50, height: 20 }, 6, vp)).toEqual({ x: 94, y: 94, width: 62, height: 32 });
  });

  it('is clamped to the viewport (targets touching the edges)', () => {
    expect(padRect({ x: 0, y: 0, width: 1600, height: 24 }, 8, vp)).toEqual({ x: 0, y: 0, width: 1600, height: 32 });
    expect(padRect({ x: 1590, y: 990, width: 30, height: 30 }, 4, vp)).toEqual({ x: 1586, y: 986, width: 14, height: 14 });
  });

  it('treats a negative padding as 0', () => {
    expect(padRect({ x: 10, y: 10, width: 5, height: 5 }, -3, vp)).toEqual({ x: 10, y: 10, width: 5, height: 5 });
  });
});

describe('unionRect / sameRects / rectFromDom', () => {
  it('unions rects and returns null for none', () => {
    expect(unionRect([])).toBeNull();
    expect(
      unionRect([
        { x: 10, y: 20, width: 10, height: 10 },
        { x: 0, y: 25, width: 5, height: 20 },
      ]),
    ).toEqual({ x: 0, y: 20, width: 20, height: 25 });
  });

  it('compares rect lists with a tolerance', () => {
    const a: Rect[] = [{ x: 1, y: 2, width: 3, height: 4 }];
    expect(sameRects(a, [{ x: 1.2, y: 2, width: 3, height: 4 }])).toBe(true);
    expect(sameRects(a, [{ x: 2, y: 2, width: 3, height: 4 }])).toBe(false);
    expect(sameRects(a, [])).toBe(false);
    expect(sameRects([], [])).toBe(true);
  });

  it('converts DOMRect-like objects', () => {
    expect(rectFromDom({ left: 5, top: 6, width: 7, height: 8 })).toEqual({ x: 5, y: 6, width: 7, height: 8 });
  });
});

describe('placeCard', () => {
  it('centers the card without an anchor or with placement center', () => {
    const p = placeCard(null, card, vp);
    expect(p.side).toBe('center');
    expect(p.left).toBe((1600 - 340) / 2);
    expect(p.top).toBeGreaterThanOrEqual(VIEWPORT_MARGIN);
    expect(p.top + card.height).toBeLessThanOrEqual(vp.height);
    expect(placeCard({ x: 0, y: 0, width: 10, height: 10 }, card, vp, 'center').side).toBe('center');
  });

  it('slides along the side when the centered spot would leave the screen or cover something', () => {
    const tall = { x: 0, y: 60, width: 260, height: 900 };
    const node = { x: 290, y: 380, width: 200, height: 150 }; // right of the sidebar's middle
    const p = placeCard(tall, card, vp, 'right', { keepClear: [node] });
    expect(p).toEqual({ left: 260 + CARD_GAP, top: 60, side: 'right' });
  });

  it('puts the card right of a left sidebar, vertically centered on it', () => {
    const library = { x: 0, y: 60, width: 260, height: 900 };
    const p = placeCard(library, card, vp);
    expect(p.side).toBe('right');
    expect(p.left).toBe(260 + CARD_GAP);
    expect(p.top).toBe(60 + 450 - 110);
  });

  it('falls back to the left when the right side has no room (right sidebar)', () => {
    const inspector = { x: 1270, y: 60, width: 330, height: 500 };
    const p = placeCard(inspector, card, vp);
    expect(p.side).toBe('left');
    expect(p.left).toBe(1270 - CARD_GAP - 340);
  });

  it('honours a preferred side when it fits', () => {
    const btn = { x: 900, y: 4, width: 80, height: 24 };
    const p = placeCard(btn, card, vp, 'bottom');
    expect(p.side).toBe('bottom');
    expect(p.top).toBe(4 + 24 + CARD_GAP);
    expect(p.left).toBe(900 + 40 - 170);
  });

  it('goes above a target at the bottom of the screen (status bar)', () => {
    const status = { x: 0, y: 976, width: 1600, height: 24 };
    const p = placeCard(status, card, vp, 'top');
    expect(p.side).toBe('top');
    expect(p.top).toBe(976 - CARD_GAP - 220);
    // wider than the card: centered, clamped into the viewport
    expect(p.left).toBe((1600 - 340) / 2);
  });

  it('places the card inside a target that fills the screen (graph canvas)', () => {
    const canvas = { x: 260, y: 60, width: 1010, height: 700 };
    const big = { width: 1600, height: 820 };
    const p = placeCard(canvas, card, big);
    expect(['right', 'left', 'bottom', 'top', 'inside', 'corner']).toContain(p.side);
    const huge = { x: 0, y: 0, width: 1600, height: 1000 };
    const q = placeCard(huge, card, vp);
    expect(q.side).toBe('inside');
    expect(q.left + card.width).toBeLessThanOrEqual(vp.width - VIEWPORT_MARGIN);
    expect(q.top + card.height).toBeLessThanOrEqual(vp.height - VIEWPORT_MARGIN);
  });

  it('never leaves the viewport', () => {
    for (const anchor of [
      { x: -500, y: -500, width: 10, height: 10 },
      { x: 5000, y: 5000, width: 10, height: 10 },
      { x: 1590, y: 500, width: 10, height: 10 },
      { x: 0, y: 995, width: 10, height: 5 },
    ]) {
      const p = placeCard(anchor, card, vp);
      expect(p.left).toBeGreaterThanOrEqual(VIEWPORT_MARGIN);
      expect(p.top).toBeGreaterThanOrEqual(VIEWPORT_MARGIN);
      expect(p.left + card.width).toBeLessThanOrEqual(vp.width - VIEWPORT_MARGIN);
      expect(p.top + card.height).toBeLessThanOrEqual(vp.height - VIEWPORT_MARGIN);
    }
  });

  it('pins to the margin when the viewport is smaller than the card', () => {
    const tiny = { width: 200, height: 100 };
    const p = placeCard({ x: 10, y: 10, width: 20, height: 20 }, card, tiny);
    expect(p.left).toBe(VIEWPORT_MARGIN);
    expect(p.top).toBe(VIEWPORT_MARGIN);
    expect(placeCard(null, card, tiny)).toMatchObject({ left: VIEWPORT_MARGIN, top: VIEWPORT_MARGIN });
  });

  it('does not cover the anchor when a side fits', () => {
    const anchors = [
      { x: 0, y: 60, width: 260, height: 900 },
      { x: 1270, y: 60, width: 330, height: 500 },
      { x: 900, y: 4, width: 80, height: 24 },
      { x: 0, y: 976, width: 1600, height: 24 },
    ];
    for (const a of anchors) {
      const p = placeCard(a, card, vp);
      const overlapX = p.left < a.x + a.width && p.left + card.width > a.x;
      const overlapY = p.top < a.y + a.height && p.top + card.height > a.y;
      expect(overlapX && overlapY).toBe(false);
    }
  });
});

describe('placeCard with other targets to avoid', () => {
  const box = (p: { left: number; top: number }) => ({ x: p.left, y: p.top, width: card.width, height: card.height });

  it('intersects', () => {
    expect(intersects({ x: 0, y: 0, width: 10, height: 10 }, { x: 5, y: 5, width: 10, height: 10 })).toBe(true);
    expect(intersects({ x: 0, y: 0, width: 10, height: 10 }, { x: 10, y: 0, width: 10, height: 10 })).toBe(false);
  });

  it('skips a side that would cover another target', () => {
    const preview = { x: 1270, y: 520, width: 330, height: 456 };
    const problems = { x: 262, y: 760, width: 1008, height: 216 };
    const status = { x: 0, y: 976, width: 1600, height: 24 };
    const p = placeCard(preview, card, vp, 'auto', { avoid: [problems, status] });
    for (const r of [preview, problems, status]) expect(intersects(box(p), r)).toBe(false);
    // beside the Preview (slid up past the Problems panel) rather than on top of anything
    expect(p.side).toBe('left');
    expect(p.top).toBe(preview.y);
  });

  it('when every side is blocked (library + canvas) it takes a spot covering neither', () => {
    const library = { x: 0, y: 60, width: 260, height: 916 };
    const canvas = { x: 262, y: 60, width: 1008, height: 700 };
    const p = placeCard(library, card, { width: 1600, height: 1000 }, 'right', { avoid: [canvas] });
    expect(intersects(box(p), library)).toBe(false);
    expect(intersects(box(p), canvas)).toBe(false);
  });

  it('when every spot covers a target, it goes inside the largest one', () => {
    const left = { x: 0, y: 0, width: 800, height: 1000 };
    const right = { x: 800, y: 0, width: 800, height: 1000 };
    const p = placeCard(left, card, vp, 'auto', { avoid: [right] });
    expect(p.side).toBe('inside');
  });

  it('can anchor on another target when the first one has no free side', () => {
    const field = { x: 1282, y: 290, width: 306, height: 165 };
    const node = { x: 700, y: 300, width: 200, height: 90 };
    const p = placeCard(field, card, vp, 'auto', { avoid: [node] });
    for (const r of [field, node]) expect(intersects(box(p), r)).toBe(false);
  });
});

describe('intersectRect', () => {
  it('returns the overlap, or null when the rects only touch or are apart', () => {
    expect(intersectRect({ x: 0, y: 0, width: 10, height: 10 }, { x: 5, y: 2, width: 10, height: 4 })).toEqual({ x: 5, y: 2, width: 5, height: 4 });
    expect(intersectRect({ x: 0, y: 0, width: 10, height: 10 }, { x: 10, y: 0, width: 5, height: 5 })).toBeNull();
    expect(intersectRect({ x: 0, y: 0, width: 10, height: 10 }, { x: 50, y: 50, width: 5, height: 5 })).toBeNull();
    expect(intersectRect({ x: 2, y: 2, width: 3, height: 3 }, { x: 0, y: 0, width: 10, height: 10 })).toEqual({ x: 2, y: 2, width: 3, height: 3 });
  });
});

describe('placeCard keeps the nodes the user works on clear', () => {
  const box = (p: { left: number; top: number }) => ({ x: p.left, y: p.top, width: card.width, height: card.height });
  const canvas = { x: 262, y: 60, width: 1008, height: 700 };

  it('leaves a huge target (the canvas) for a free corner of the screen when there is one', () => {
    const vp2 = { width: 1600, height: 1000 };
    const p = placeCard(canvas, card, vp2, 'auto');
    expect(p.side).toBe('corner');
    expect(intersects(box(p), canvas)).toBe(false);
  });

  it('covers as little of the canvas as possible when no corner is free, and never a node', () => {
    const vp2 = { width: 1280, height: 800 };
    const nodes = [{ x: 1000, y: 560, width: 240, height: 120 }]; // bottom-right of the canvas
    const p = placeCard(canvas, card, vp2, 'auto', { keepClear: nodes });
    for (const n of nodes) expect(intersects(box(p), n)).toBe(false);
    const covered = intersectRect(box(p), canvas);
    expect(covered!.width * covered!.height).toBeLessThan(card.width * card.height / 2);
  });

  it('never covers the small target the user is typing in, even when no side fits', () => {
    const vp2 = { width: 1280, height: 760 };
    const field = { x: 945, y: 108, width: 333, height: 275 }; // the Inspector's action field
    const tall = { width: 340, height: 370 };
    const nodes = [
      { x: 445, y: 215, width: 320, height: 185 },
      { x: 655, y: 408, width: 295, height: 110 },
    ];
    const p = placeCard(field, tall, vp2, 'auto', { keepClear: nodes });
    const r = { x: p.left, y: p.top, width: tall.width, height: tall.height };
    expect(intersects(r, field)).toBe(false);
    for (const n of nodes) expect(intersects(r, n)).toBe(false);
  });

  it('rather covers more empty canvas than the edge of a node (where its ports are)', () => {
    const vp2 = { width: 1024, height: 768 };
    const canvasHole = { x: 256, y: 54, width: 768, height: 714 };
    const nodes = [
      { x: 322, y: 70, width: 200, height: 150 }, // the top-left corner would clip its left edge
      { x: 322, y: 560, width: 200, height: 150 }, // the bottom-left corner too
    ];
    const p = placeCard(canvasHole, card, vp2, 'auto', { keepClear: nodes });
    for (const n of nodes) expect(intersects(box(p), n)).toBe(false);
  });

  it('ignores empty (zero-area) rects instead of choking on them', () => {
    // same busy area as below plus degenerate rects: 0/0 must not turn every cost into NaN
    const target = { x: 1100, y: 100, width: 300, height: 200 };
    const busy = { x: 700, y: 0, width: 900, height: 1000 };
    const empty = [{ x: 20, y: 20, width: 0, height: 0 }, { x: 30, y: 900, width: 0, height: 50 }];
    const p = placeCard(target, card, vp, 'auto', { keepClear: [busy, ...empty], avoid: [{ x: 5, y: 5, width: 0, height: 0 }] });
    expect(p).toEqual({ left: VIEWPORT_MARGIN, top: VIEWPORT_MARGIN, side: 'corner' });
  });

  it('among equally good spots takes the one nearest to the target', () => {
    // a small target at the top right inside a busy area: only the two left corners of the screen are free
    const target = { x: 1100, y: 100, width: 300, height: 200 };
    const busy = { x: 700, y: 0, width: 900, height: 1000 };
    const p = placeCard(target, card, vp, 'auto', { keepClear: [busy] });
    expect(p).toEqual({ left: VIEWPORT_MARGIN, top: VIEWPORT_MARGIN, side: 'corner' }); // top-left is nearer than bottom-left
  });

  it('may leave the canvas (a corner of the screen) when every corner of it covers a node', () => {
    const small = { x: 255, y: 60, width: 700, height: 460 };
    const vp2 = { width: 1280, height: 760 };
    const nodes = [
      { x: 300, y: 100, width: 240, height: 120 },
      { x: 660, y: 100, width: 240, height: 120 },
      { x: 300, y: 380, width: 240, height: 120 },
      { x: 660, y: 380, width: 240, height: 120 },
    ];
    const p = placeCard(small, card, vp2, 'auto', { keepClear: nodes });
    for (const n of nodes) expect(intersects(box(p), n)).toBe(false);
    expect(p.side).toBe('corner');
    expect(p.left).toBeGreaterThanOrEqual(VIEWPORT_MARGIN);
    expect(p.top + card.height).toBeLessThanOrEqual(vp2.height - VIEWPORT_MARGIN);
  });

  it('covers as little of the nodes as possible when nothing is free', () => {
    const vp2 = { width: 800, height: 600 };
    const all = { x: 0, y: 0, width: 800, height: 600 };
    const nodes = [
      { x: 0, y: 0, width: 800, height: 300 }, // the whole top half
      { x: 0, y: 300, width: 300, height: 300 }, // bottom-left quarter-ish
    ];
    const p = placeCard(all, card, vp2, 'auto', { keepClear: nodes });
    // the bottom-right corner overlaps only the smallest part of the nodes
    expect(p.left + card.width).toBeGreaterThan(700);
    expect(p.top + card.height).toBeGreaterThan(500);
  });

  it('does not use a side that would cover a node', () => {
    const library = { x: 0, y: 60, width: 260, height: 900 };
    const node = { x: 280, y: 400, width: 200, height: 100 }; // right next to the library
    const p = placeCard(library, card, vp, 'right', { keepClear: [node] });
    expect(intersects(box(p), node)).toBe(false);
    expect(intersects(box(p), library)).toBe(false);
  });

  it('never leaves the viewport, whatever it has to keep clear', () => {
    const vp2 = { width: 1024, height: 640 };
    const nodes = Array.from({ length: 30 }, (_, i) => ({ x: (i % 6) * 170, y: Math.floor(i / 6) * 128, width: 150, height: 100 }));
    const p = placeCard({ x: 0, y: 0, width: 1024, height: 640 }, card, vp2, 'auto', { keepClear: nodes });
    expect(p.left).toBeGreaterThanOrEqual(VIEWPORT_MARGIN);
    expect(p.top).toBeGreaterThanOrEqual(VIEWPORT_MARGIN);
    expect(p.left + card.width).toBeLessThanOrEqual(vp2.width - VIEWPORT_MARGIN);
    expect(p.top + card.height).toBeLessThanOrEqual(vp2.height - VIEWPORT_MARGIN);
  });
});

describe('placeCard stays put while it can (no jumping while the user drags nodes or types)', () => {
  const box = (p: { left: number; top: number }) => ({ x: p.left, y: p.top, width: card.width, height: card.height });
  const library = { x: 0, y: 60, width: 260, height: 900 };

  it('keeps the previous spot beside the target while it is still free', () => {
    const before = placeCard(library, card, vp); // right of the library, centered
    const moved = { ...library, height: 700 }; // the preferred (centered) spot is now elsewhere
    const p = placeCard(moved, card, vp, 'auto', { keep: before });
    expect(p).toEqual(before);
    expect(placeCard(moved, card, vp).top).not.toBe(before.top);
  });

  it('follows the target when it moved away (the old spot is free but no longer beside it)', () => {
    const before = placeCard(library, card, vp); // right of a left sidebar
    const inspector = { x: 1270, y: 60, width: 330, height: 500 }; // the panel was moved to the right
    const p = placeCard(inspector, card, vp, 'auto', { keep: before });
    expect(p).toEqual(placeCard(inspector, card, vp));
    const lower = { ...library, y: 700, height: 260 }; // shrank far below the card: not beside it either
    expect(placeCard(lower, card, vp, 'auto', { keep: before })).toEqual(placeCard(lower, card, vp));
  });

  it('leaves the previous spot once it covers something, or leaves the screen', () => {
    const before = placeCard(library, card, vp);
    const node = { x: before.left + 20, y: before.top + 20, width: 100, height: 60 }; // dragged under the card
    const p = placeCard(library, card, vp, 'auto', { keep: before, keepClear: [node] });
    expect(intersects(box(p), node)).toBe(false);
    const small = { width: 800, height: 400 };
    const q = placeCard({ x: 0, y: 60, width: 260, height: 300 }, card, small, 'auto', { keep: { left: 700, top: 300, side: 'right' } });
    expect(q.left + card.width).toBeLessThanOrEqual(small.width);
  });

  it('keeps the previous corner while no other corner is better', () => {
    // a small target inside a busy area: the two left corners of the screen are equally free;
    // the nearer top-left one wins a fresh placement, the card already bottom-left stays there
    const target = { x: 1100, y: 100, width: 300, height: 200 };
    const busy = { x: 700, y: 0, width: 900, height: 1000 };
    const bottomLeft = { left: VIEWPORT_MARGIN, top: vp.height - card.height - VIEWPORT_MARGIN, side: 'corner' as const };
    expect(placeCard(target, card, vp, 'auto', { keepClear: [busy] })).toEqual({ left: VIEWPORT_MARGIN, top: VIEWPORT_MARGIN, side: 'corner' });
    expect(placeCard(target, card, vp, 'auto', { keepClear: [busy], keep: bottomLeft })).toEqual(bottomLeft);
    // …but moves when the old corner now hides a node
    const onIt = { x: 40, y: bottomLeft.top + 20, width: 150, height: 80 };
    const moved = placeCard(target, card, vp, 'auto', { keepClear: [busy, onIt], keep: bottomLeft });
    expect(moved).toEqual({ left: VIEWPORT_MARGIN, top: VIEWPORT_MARGIN, side: 'corner' });
    // a corner that is not a candidate any more (the viewport shrank) is not kept
    const odd = placeCard(target, card, vp, 'auto', { keepClear: [busy], keep: { left: 13, top: 700, side: 'corner' } });
    expect(odd).toEqual({ left: VIEWPORT_MARGIN, top: VIEWPORT_MARGIN, side: 'corner' });
  });

  it('ignores a previous centered placement and a different anchor side for centered steps', () => {
    const p = placeCard(null, card, vp, 'auto', { keep: { left: 5, top: 5, side: 'right' } });
    expect(p.side).toBe('center');
  });
});
