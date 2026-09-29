import { TOAST_AVOID_ATTR, collectToastAvoidRects, toastAvoidProps } from './toastAvoidDom';

type Box = { left: number; top: number; width: number; height: number };
function place(el: Element, b: Box) {
  (el as HTMLElement).getBoundingClientRect = () =>
    ({ ...b, x: b.left, y: b.top, right: b.left + b.width, bottom: b.top + b.height, toJSON: () => b }) as DOMRect;
}
const VP = { width: 1000, height: 800 };

afterEach(() => {
  document.body.innerHTML = '';
});

describe('collectToastAvoidRects', () => {
  it('toastAvoidProps marks an element', () => {
    const el = document.createElement('div');
    for (const [k, v] of Object.entries(toastAvoidProps)) el.setAttribute(k, v);
    expect(el.hasAttribute(TOAST_AVOID_ATTR)).toBe(true);
  });

  it('nothing marked → no rects', () => {
    document.body.innerHTML = '<div><button>x</button></div>';
    expect(collectToastAvoidRects(document, VP)).toEqual([]);
  });

  it('returns the rect of each visible marked element', () => {
    document.body.innerHTML = `<div ${TOAST_AVOID_ATTR}></div><span ${TOAST_AVOID_ATTR}></span>`;
    const [a, b] = Array.from(document.querySelectorAll(`[${TOAST_AVOID_ATTR}]`));
    place(a, { left: 10, top: 20, width: 30, height: 40 });
    place(b, { left: 900, top: 700, width: 60, height: 30 });
    expect(collectToastAvoidRects(document, VP)).toEqual([
      { x: 10, y: 20, width: 30, height: 40 },
      { x: 900, y: 700, width: 60, height: 30 },
    ]);
  });

  it('hidden elements (no size: an inactive tab, display none) are skipped', () => {
    document.body.innerHTML = `<div ${TOAST_AVOID_ATTR}></div>`;
    place(document.querySelector('div')!, { left: 0, top: 0, width: 0, height: 0 });
    expect(collectToastAvoidRects(document, VP)).toEqual([]);
  });

  it('clips to scrolling / clipping ancestors: rows scrolled out of a list do not count', () => {
    document.body.innerHTML = `<div id="scroller" style="overflow: auto"><div id="inner"><i ${TOAST_AVOID_ATTR}></i><b ${TOAST_AVOID_ATTR}></b></div></div>`;
    place(document.getElementById('scroller')!, { left: 100, top: 500, width: 500, height: 200 });
    place(document.getElementById('inner')!, { left: 100, top: 400, width: 500, height: 600 });
    place(document.querySelector('i')!, { left: 550, top: 480, width: 40, height: 30 }); // half above the list
    place(document.querySelector('b')!, { left: 550, top: 900, width: 40, height: 30 }); // below the list
    expect(collectToastAvoidRects(document, VP)).toEqual([{ x: 550, y: 500, width: 40, height: 10 }]);
  });

  it('overflow: visible ancestors do not clip; the viewport does', () => {
    document.body.innerHTML = `<div id="p" style="overflow: visible"><i ${TOAST_AVOID_ATTR}></i></div>`;
    place(document.getElementById('p')!, { left: 0, top: 0, width: 10, height: 10 });
    place(document.querySelector('i')!, { left: 980, top: 790, width: 40, height: 40 });
    expect(collectToastAvoidRects(document, VP)).toEqual([{ x: 980, y: 790, width: 20, height: 10 }]);
  });

  it('many marked rows share their ancestors (each clip is computed once)', () => {
    const rows = Array.from({ length: 200 }, (_, i) => `<i ${TOAST_AVOID_ATTR} data-i="${i}"></i>`).join('');
    document.body.innerHTML = `<div id="s" style="overflow: hidden">${rows}</div>`;
    const scroller = document.getElementById('s')!;
    place(scroller, { left: 0, top: 0, width: 1000, height: 300 });
    for (const el of document.querySelectorAll('i')) place(el, { left: 900, top: Number(el.getAttribute('data-i')) * 30, width: 50, height: 30 });
    const spy = vi.spyOn(window, 'getComputedStyle');
    const rects = collectToastAvoidRects(document, VP);
    expect(rects).toHaveLength(10);
    expect(spy.mock.calls.length).toBeLessThan(20);
    spy.mockRestore();
  });
});
