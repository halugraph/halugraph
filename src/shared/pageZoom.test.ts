import { ALLOW_ZOOM_KEY, changesAllowZoom, lockZoom, readAllowZoom, storeAllowZoom, type ZoomDocument } from './pageZoom';

const blocked = (): never => {
  throw new Error('blocked');
};

it('the choice: off without an entry, one per browser, and no crash where storage is blocked', () => {
  const map = new Map<string, string>();
  const storage = () => ({ getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v), removeItem: (k: string) => void map.delete(k) });
  expect(readAllowZoom(storage)).toBe(false);
  expect(storeAllowZoom(true, storage)).toBe(true);
  expect(map.get(ALLOW_ZOOM_KEY)).toBe('1');
  expect(readAllowZoom(storage)).toBe(true);
  storeAllowZoom(false, storage);
  expect(map.size).toBe(0);
  expect([readAllowZoom(blocked), storeAllowZoom(true, blocked), storeAllowZoom(true, () => null)]).toEqual([false, false, false]);
  expect([null, ALLOW_ZOOM_KEY, 'halugraph.theme'].map((key) => changesAllowZoom({ key }))).toEqual([true, true, false]);
});

describe('lockZoom', () => {
  function page() {
    const heard = new Map<string, Parameters<ZoomDocument['addEventListener']>[1]>();
    const attrs = { content: 'width=device-width, viewport-fit=cover' };
    const style = { touchAction: '' };
    const doc: ZoomDocument = {
      documentElement: { style },
      querySelector: () => ({ getAttribute: () => attrs.content, setAttribute: (_, v) => void (attrs.content = v) }),
      addEventListener: (type, l) => void heard.set(type, l),
      removeEventListener: (type) => void heard.delete(type),
    };
    /** Whether the event was cancelled. */
    const send = (type: string, touches?: number, cancelable = true) => {
      let cancelled = false;
      heard.get(type)?.({ cancelable, ...(touches === undefined ? {} : { touches: { length: touches } }), preventDefault: () => void (cancelled = true) });
      return cancelled;
    };
    return { doc, heard, attrs, style, send };
  }

  it('cancels two fingers and Safari’s pinch, never one finger or what the browser already scrolls', () => {
    const p = page();
    lockZoom(p.doc);
    expect([p.send('touchmove', 2), p.send('gesturestart'), p.send('gesturechange')]).toEqual([true, true, true]);
    expect([p.send('touchmove', 1), p.send('touchmove', 2, false)]).toEqual([false, false]);
    expect(p.style.touchAction).toBe('pan-x pan-y');
    expect(p.attrs.content).toBe('width=device-width, viewport-fit=cover, maximum-scale=1, user-scalable=no');
  });

  it('undone: the page is as before', () => {
    const p = page();
    lockZoom(p.doc)();
    expect([p.heard.size, p.style.touchAction, p.attrs.content]).toEqual([0, '', 'width=device-width, viewport-fit=cover']);
  });

  it('undone in any order: what something else added to the tag stays', () => {
    const p = page();
    const undo = lockZoom(p.doc);
    p.attrs.content += ', interactive-widget=resizes-content';
    undo();
    expect(p.attrs.content).toBe('width=device-width, viewport-fit=cover, interactive-widget=resizes-content');
  });
});
