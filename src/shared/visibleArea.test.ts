import { reachEdges, takesText, watchVisibleArea, type AreaWindow } from './visibleArea';

/** A phone's window of 390 x 800 whose keyboard takes `by` px; animation frames run at once. */
function phone({ mouse = false } = {}) {
  const heard = new Set<() => void>();
  const target = { addEventListener: (_: string, l: () => void) => void heard.add(l), removeEventListener: (_: string, l: () => void) => void heard.delete(l) };
  const vars = new Map<string, string>();
  const vv = { ...target, width: 390, height: 800, offsetTop: 0, scale: 1 };
  const doc = { ...target, activeElement: null as object | null, documentElement: { style: { setProperty: (k: string, v: string) => void vars.set(k, v), removeProperty: (k: string) => vars.delete(k) } } };
  const win: AreaWindow = { matchMedia: (q) => ({ matches: q === '(pointer: coarse)' && !mouse }), visualViewport: vv, document: doc, requestAnimationFrame: (run) => (run(), 0), cancelAnimationFrame: () => {} };
  const change = (next: Partial<Pick<typeof vv, 'width' | 'height' | 'offsetTop' | 'scale'>>, active: object | null = doc.activeElement) => {
    Object.assign(vv, next);
    doc.activeElement = active;
    for (const l of [...heard]) l();
  };
  return { win, vars, change, heard };
}
const field = { tagName: 'TEXTAREA' };

describe('watchVisibleArea', () => {
  it('keeps the visible part in two variables and says when the keyboard opens and closes', () => {
    const p = phone();
    const said: boolean[] = [];
    const stop = watchVisibleArea(p.win, (open) => said.push(open));
    expect(said).toEqual([false]);
    p.change({ height: 460, offsetTop: 30 }, field);
    expect(said).toEqual([false, true]);
    expect(Object.fromEntries(p.vars)).toEqual({ '--hlg-vh': '460px', '--hlg-top': '30px' });
    p.change({ height: 800, offsetTop: 0 });
    expect(said).toEqual([false, true, false]);
    stop();
    expect(p.vars.size + p.heard.size).toBe(0);
  });

  it('an address bar, a smaller page without a field in use, a turned phone and a zoomed page are no keyboard', () => {
    const p = phone();
    const said: boolean[] = [];
    watchVisibleArea(p.win, (open) => said.push(open));
    p.change({ height: 740 }, field);
    p.change({ height: 400 }, { tagName: 'BUTTON' });
    p.change({ width: 800, height: 360 }, field);
    p.change({ width: 390, height: 800 });
    p.change({ height: 300, scale: 2 });
    expect(said).toEqual([false]);
    expect(p.vars.get('--hlg-vh')).toBe('800px');
  });

  it('turned while the keyboard is open: it stays open until it closes or the field is left', () => {
    const p = phone();
    const said: boolean[] = [];
    watchVisibleArea(p.win, (open) => said.push(open));
    p.change({ height: 460 }, field);
    p.change({ width: 800, height: 170 });
    expect(said).toEqual([false, true]);
    p.change({ height: 160 }); // a line of suggestions
    expect(said).toEqual([false, true]);
    p.change({ height: 360 });
    expect(said).toEqual([false, true, false]);
    p.change({ height: 170 });
    expect(said).toEqual([false, true, false, true]);
    p.change({ width: 390, height: 460 }); // back: the full height of that side is known
    expect(said).toHaveLength(4);
    p.change({ width: 700, height: 170 });
    p.change({}, null);
    expect(said).toEqual([false, true, false, true, false]);
  });

  it('a phone turned to portrait with the keyboard closed meanwhile has none', () => {
    const p = phone();
    const said: boolean[] = [];
    watchVisibleArea(p.win, (open) => said.push(open));
    p.change({ height: 460 }, field);
    p.change({ width: 800, height: 170 });
    p.change({ width: 390, height: 800 });
    expect(said).toEqual([false, true, false]);
  });

  it('with a mouse a window that gets shorter while a field is in use has no keyboard', () => {
    const p = phone({ mouse: true });
    const said: boolean[] = [];
    watchVisibleArea(p.win, (open) => said.push(open));
    p.change({ height: 500 }, field);
    expect(said).toEqual([false]);
    expect(p.vars.get('--hlg-vh')).toBe('500px');
  });

  it('without visualViewport: nothing', () => {
    const p = phone();
    const said: boolean[] = [];
    watchVisibleArea({ ...p.win, visualViewport: null }, (open) => said.push(open))();
    expect(said).toEqual([]);
  });
});

it('reachEdges adds its part to the viewport tag and takes only that back', () => {
  let content = 'width=device-width';
  const undo = reachEdges({ querySelector: () => ({ getAttribute: () => content, setAttribute: (_, v) => void (content = v) }) });
  expect(content).toBe('width=device-width, viewport-fit=cover, interactive-widget=resizes-content');
  content += ', user-scalable=no';
  undo();
  expect(content).toBe('width=device-width, user-scalable=no');
  reachEdges({ querySelector: () => null })();
});

it('takesText: what brings up the keyboard', () => {
  const input = (type: string, more = {}) => ({ tagName: 'INPUT', type, ...more });
  expect([input('text'), input('password'), field, { tagName: 'DIV', isContentEditable: true }].map(takesText)).toEqual([true, true, true, true]);
  expect([input('radio'), input('text', { readOnly: true }), { ...field, readOnly: true }, { tagName: 'DIV' }, null].map(takesText)).toEqual([false, false, false, false, false]);
});
