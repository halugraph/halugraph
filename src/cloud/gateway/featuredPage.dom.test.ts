/**
 * Spec §13.16 The Featured page: `FEATURED_SCRIPT` in jsdom on a rendered page — a fresh window per test, the script
 * run after its stubs (`matchMedia`, `IntersectionObserver`, `visibilityState`, `readyState` and `load`,
 * `navigator.connection`, element fullscreen) with a deterministic clock inside the window. Covers the hero's start
 * conditions, the frame's exact attributes, the address check, one live work, ■ Stop, ⛶ and the full-window mode,
 * ⓘ's class fallback (jsdom has no Popover API: the declarative popover is tested in Chromium,
 * e2e/featured-page.spec.ts), "Starting…", the focus return, a failed picture, and the JSON-LD never read.
 */
import { createRequire } from 'node:module';
import { FIXTURE_WORKS, fixtureView, type FixtureSite } from '../../../e2e/featuredDemo';
import type { FeaturedView } from '../contracts';
import { FEATURED_PAGE_TEXT, FEATURED_SCRIPT, featuredPage } from './featuredPage';

/** jsdom ships no type declarations here: its constructor, typed by hand. */
const { JSDOM } = createRequire(import.meta.url)('jsdom') as { JSDOM: new (html: string, o?: { url?: string; runScripts?: 'outside-only' }) => { window: Window & typeof globalThis } };

const SITE: FixtureSite = { publicUrl: 'http://hlg.localhost:4321', domain: 'hlgpub.localhost', port: 4321 };
const CTX = { publicUrl: SITE.publicUrl, domain: SITE.domain, apex: 'http://hlgpub.localhost:4321' };
const SANDBOX = 'allow-scripts allow-same-origin allow-pointer-lock allow-popups allow-popups-to-escape-sandbox allow-orientation-lock';
/** Works with pictures (the hero's included), as the page shows them. */
const WORKS = FIXTURE_WORKS.filter((w) => w.picture).slice(0, 4);

interface Opts {
  view?: FeaturedView;
  reducedMotion?: boolean;
  saveData?: boolean;
  /** A mouse (`(hover: hover) and (pointer: fine)`). */
  hover?: boolean;
  visible?: boolean;
  /** Element fullscreen: available (resolves), refused (rejects), or none. */
  fullscreen?: 'ok' | 'refuse' | 'none';
  /** Run something on the window before the script (e.g. change the HTML). */
  before?: (w: Window & typeof globalThis) => void;
}

interface Page {
  win: Window & typeof globalThis;
  doc: Document;
  /** Advance the window's clock, running due timers in order. */
  advance(ms: number): void;
  /** The page's `load` (held until now). */
  load(): void;
  setVisible(v: boolean): void;
  /** The hero's media box enters (ratio) or leaves the viewport. */
  intersect(ratio: number): void;
  frames(): HTMLIFrameElement[];
  items(): HTMLElement[];
  click(el: Element, init?: MouseEventInit): MouseEvent;
  fullscreenCalls: Element[];
  opened: unknown[];
  listeners: string[];
}

function boot(o: Opts = {}): Page {
  const html = featuredPage(o.view ?? fixtureView(WORKS, SITE), CTX).body.replace(`<script>${FEATURED_SCRIPT}</script>`, '');
  const dom = new JSDOM(html, { url: `${CTX.apex}/`, runScripts: 'outside-only' });
  const win = dom.window as unknown as Window & typeof globalThis;
  const doc = win.document;
  // the clock
  let now = 1_700_000_000_000;
  let seq = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  (win as unknown as { setTimeout: unknown }).setTimeout = (fn: () => void, ms = 0) => {
    timers.set(++seq, { at: now + Math.max(0, Number(ms) || 0), fn });
    return seq;
  };
  (win as unknown as { clearTimeout: unknown }).clearTimeout = (id: number) => timers.delete(id);
  win.Date.now = () => now;
  const advance = (ms: number) => {
    const end = now + ms;
    for (;;) {
      let next: [number, { at: number; fn: () => void }] | null = null;
      for (const e of timers) if (e[1].at <= end && (!next || e[1].at < next[1].at)) next = e;
      if (!next) break;
      timers.delete(next[0]);
      now = next[1].at;
      next[1].fn();
    }
    now = end;
  };
  // the environment
  const st = { visible: o.visible ?? true, ready: 'loading' as DocumentReadyState, loadAllowed: false };
  Object.defineProperty(doc, 'visibilityState', { get: () => (st.visible ? 'visible' : 'hidden'), configurable: true });
  Object.defineProperty(doc, 'readyState', { get: () => st.ready, configurable: true });
  win.addEventListener('load', (e) => !st.loadAllowed && e.stopImmediatePropagation(), true);
  win.matchMedia = ((q: string) => ({ matches: q.includes('reduced-motion') ? !!o.reducedMotion : q.includes('hover') ? !!o.hover : false, media: q })) as typeof win.matchMedia;
  Object.defineProperty(win.navigator, 'connection', { value: o.saveData ? { saveData: true } : { saveData: false }, configurable: true });
  const observers: { cb: IntersectionObserverCallback; el?: Element }[] = [];
  (win as unknown as { IntersectionObserver: unknown }).IntersectionObserver = class {
    private readonly rec: { cb: IntersectionObserverCallback; el?: Element };
    constructor(cb: IntersectionObserverCallback) {
      this.rec = { cb };
      observers.push(this.rec);
    }
    observe(el: Element) {
      this.rec.el = el;
    }
    disconnect() {}
  };
  const fullscreenCalls: Element[] = [];
  const fs = o.fullscreen ?? 'none';
  Object.defineProperty(doc, 'fullscreenEnabled', { value: fs !== 'none', configurable: true });
  (win.HTMLIFrameElement.prototype as unknown as { requestFullscreen?: unknown }).requestFullscreen =
    fs === 'none'
      ? undefined
      : function (this: Element) {
          fullscreenCalls.push(this);
          return fs === 'ok' ? Promise.resolve() : Promise.reject(new Error('refused'));
        };
  const opened: unknown[] = [];
  win.open = ((...a: unknown[]) => {
    opened.push(a);
    return null;
  }) as typeof win.open;
  const listeners: string[] = [];
  for (const target of [win, doc] as EventTarget[]) {
    const add = target.addEventListener.bind(target);
    target.addEventListener = (type: string, ...rest: unknown[]) => {
      listeners.push(type);
      return (add as (...a: unknown[]) => void)(type, ...rest);
    };
  }
  o.before?.(win);
  win.eval(FEATURED_SCRIPT);
  const heroMedia = doc.querySelector('article.hero .media');
  return {
    win,
    doc,
    advance,
    load() {
      st.ready = 'complete';
      st.loadAllowed = true;
      win.dispatchEvent(new win.Event('load'));
    },
    setVisible(v) {
      st.visible = v;
      doc.dispatchEvent(new win.Event('visibilitychange'));
    },
    intersect(ratio) {
      for (const ob of observers) if (ob.el === heroMedia) ob.cb([{ isIntersecting: ratio > 0, intersectionRatio: ratio, target: heroMedia } as unknown as IntersectionObserverEntry], {} as IntersectionObserver);
    },
    frames: () => [...doc.querySelectorAll('iframe')],
    items: () => [...doc.querySelectorAll<HTMLElement>('article.item')],
    click(el, init = {}) {
      const e = new win.MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ...init });
      el.dispatchEvent(e);
      return e;
    },
    fullscreenCalls,
    opened,
    listeners,
  };
}

/** Every attribute of a frame, as [name, value] in order. */
const attrs = (f: Element) => [...f.attributes].map((a) => [a.name, a.value]);

describe('the hero starts by itself (spec §13.16 The hero starts by itself)', () => {
  it('only once the page is visible, the hero half in view, and after load — without moving focus', () => {
    const p = boot();
    expect(p.frames()).toHaveLength(0);
    p.advance(2000); // 1.5 s passed, but not in view
    expect(p.frames()).toHaveLength(0);
    p.intersect(0.3);
    expect(p.frames()).toHaveLength(0);
    const before = p.doc.activeElement;
    p.intersect(0.6);
    expect(p.frames()).toHaveLength(1);
    const hero = p.items()[0];
    expect(p.frames()[0].closest('article')).toBe(hero);
    expect(p.doc.activeElement).toBe(before);
  });

  it('its frame has exactly the specified attributes, and no autoplay delegation', () => {
    const p = boot();
    p.intersect(1);
    p.load();
    const hero = p.items()[0];
    expect(attrs(p.frames()[0])).toEqual([
      ['title', hero.getAttribute('data-name')],
      ['allow', 'fullscreen; gamepad'],
      ['allowfullscreen', ''],
      ['sandbox', SANDBOX],
      ['referrerpolicy', 'strict-origin-when-cross-origin'],
      ['src', hero.getAttribute('data-src')],
    ]);
  });

  it('waits for load, or 1.5 s after the script ran (whichever comes first)', () => {
    const a = boot();
    a.intersect(1);
    a.advance(1499);
    expect(a.frames()).toHaveLength(0);
    a.advance(1);
    expect(a.frames()).toHaveLength(1);
    const b = boot();
    b.intersect(1);
    b.advance(200);
    expect(b.frames()).toHaveLength(0);
    b.load();
    expect(b.frames()).toHaveLength(1);
  });

  it('a background tab waits until it is visible', () => {
    const p = boot({ visible: false });
    p.intersect(1);
    p.load();
    p.advance(5000);
    expect(p.frames()).toHaveLength(0);
    p.setVisible(true);
    expect(p.frames()).toHaveLength(1);
  });

  it.each([
    ['reduced motion', { reducedMotion: true }],
    ['data saving', { saveData: true }],
  ])('never with %s: the hero shows its poster and start control', (_, o) => {
    const p = boot(o);
    p.intersect(1);
    p.load();
    p.advance(20_000);
    expect(p.frames()).toHaveLength(0);
    const hero = p.items()[0];
    expect(hero.querySelector('img.poster')).not.toBeNull();
    // it starts like any card when clicked
    p.click(hero.querySelector('a.start')!);
    expect(p.frames()).toHaveLength(1);
    expect(p.frames()[0].getAttribute('allow')).toBe('autoplay; fullscreen; gamepad');
  });

  it('not once the visitor started (or stopped) an item first', () => {
    const p = boot();
    const card = p.items()[1];
    p.click(card.querySelector('a.start')!);
    p.click(card.querySelector('button.stop')!);
    p.intersect(1);
    p.load();
    p.advance(5000);
    expect(p.frames()).toHaveLength(0);
  });

  it('a page without a hero (or without IntersectionObserver) never breaks', () => {
    const p = boot({ before: (w) => delete (w as unknown as { IntersectionObserver?: unknown }).IntersectionObserver });
    p.load();
    expect(p.frames()).toHaveLength(1);
  });
});

describe('the address check (spec §13.16 The frame)', () => {
  const BAD = [
    ['another host', 'http://bob.evil.test:4321/x/'],
    ['the apex itself', 'http://hlgpub.localhost:4321/x/'],
    ['two labels', 'http://a.b.hlgpub.localhost:4321/x/'],
    ['another scheme', 'https://bob.hlgpub.localhost:4321/x/'],
    ['another port', 'http://bob.hlgpub.localhost:4322/x/'],
    ['a query', 'http://bob.hlgpub.localhost:4321/x/?q=1'],
    ['an empty query', 'http://bob.hlgpub.localhost:4321/x/?'],
    ['a fragment', 'http://bob.hlgpub.localhost:4321/x/#top'],
    ['a deeper path', 'http://bob.hlgpub.localhost:4321/x/y/'],
    ['no trailing slash', 'http://bob.hlgpub.localhost:4321/x'],
    ['a user name', 'http://u@bob.hlgpub.localhost:4321/x/'],
    ['a password', 'http://u:p@bob.hlgpub.localhost:4321/x/'],
    ['upper case', 'http://BOB.hlgpub.localhost:4321/x/'],
    ['an upper-case slug', 'http://bob.hlgpub.localhost:4321/X/'],
    ['an escaped slug', 'http://bob.hlgpub.localhost:4321/%78/'],
    ['a dot segment', 'http://bob.hlgpub.localhost:4321/x/../y/'],
    ['javascript:', 'javascript:alert(1)//'],
    ['data:', 'data:text/html,<p>x</p>'],
    ['a label of 64', `http://${'a'.repeat(64)}.hlgpub.localhost:4321/x/`],
    ['a slug of 41', `http://bob.hlgpub.localhost:4321/${'a'.repeat(41)}/`],
    ['nothing', ''],
  ];

  it.each(BAD)('refuses %s: nothing is started, by a click or by itself', (_, src) => {
    const p = boot({ before: (w) => w.document.querySelectorAll('article.item').forEach((a) => a.setAttribute('data-src', src)) });
    p.intersect(1);
    p.load();
    p.advance(5000);
    p.click(p.items()[1].querySelector('a.start')!);
    p.click(p.items()[2].querySelector('a.full')!);
    expect(p.frames()).toHaveLength(0);
  });

  it('accepts exactly <label>.<page host>/<slug>/ with the page\'s scheme', () => {
    const ok = 'http://a-1.hlgpub.localhost:4321/a-b-1/';
    const p = boot({ before: (w) => w.document.querySelectorAll('article.item').forEach((a) => a.setAttribute('data-src', ok)) });
    p.click(p.items()[1].querySelector('a.start')!);
    expect(p.frames().map((f) => f.getAttribute('src'))).toEqual([ok]);
  });
});

describe('one live work; ■ Stop; modifier clicks (spec §13.16 One live work, ■ Stop)', () => {
  it('starting an item removes the running one; its poster comes back', () => {
    const p = boot();
    const [hero, a, b] = p.items();
    p.intersect(1);
    p.load();
    expect(p.frames()[0].closest('article')).toBe(hero);
    p.frames()[0].dispatchEvent(new p.win.Event('load'));
    expect(hero.classList.contains('live')).toBe(true);
    p.click(a.querySelector('a.start')!);
    expect(p.frames()).toHaveLength(1);
    expect(p.frames()[0].closest('article')).toBe(a);
    expect(hero.classList.contains('live')).toBe(false);
    expect((hero.querySelector('button.stop') as HTMLButtonElement).hidden).toBe(true);
    expect(hero.querySelector('.pill')!.textContent).toBe(FEATURED_PAGE_TEXT.startPill);
    p.click(b.querySelector('a.start')!);
    expect(p.frames()).toHaveLength(1);
    expect(p.frames()[0].closest('article')).toBe(b);
    expect(p.frames()[0].getAttribute('allow')).toBe('autoplay; fullscreen; gamepad');
    // the hero is no exception: it starts again
    p.click(hero.querySelector('a.start')!);
    expect(p.frames()).toHaveLength(1);
    expect(p.frames()[0].closest('article')).toBe(hero);
  });

  it('■ Stop removes the frame, shows the poster and focuses the start control', () => {
    const p = boot();
    const a = p.items()[1];
    p.click(a.querySelector('a.start')!);
    const stop = a.querySelector('button.stop') as HTMLButtonElement;
    expect(stop.hidden).toBe(false);
    p.click(stop);
    expect(p.frames()).toHaveLength(0);
    expect(stop.hidden).toBe(true);
    expect(a.classList.contains('live') || a.classList.contains('starting')).toBe(false);
    expect(p.doc.activeElement).toBe(a.querySelector('a.start'));
  });

  it.each([
    ['Ctrl', { ctrlKey: true }],
    ['Cmd', { metaKey: true }],
    ['Shift', { shiftKey: true }],
    ['Alt', { altKey: true }],
    ['a middle click', { button: 1 }],
  ])('%s-clicks on a start control are the browser\'s', (_, init) => {
    const p = boot();
    const e = p.click(p.items()[1].querySelector('a.start')!, init);
    expect(e.defaultPrevented).toBe(false);
    expect(p.frames()).toHaveLength(0);
  });

  it('a plain click is the page\'s (the link is not followed)', () => {
    const p = boot();
    expect(p.click(p.items()[1].querySelector('a.start')!).defaultPrevented).toBe(true);
  });
});

describe('"Starting…" (spec §13.16 Starting)', () => {
  it('the poster stays on top with "Starting…", aria-busy and the polite status until the frame\'s load; then the frame gets focus', () => {
    const p = boot();
    const a = p.items()[1];
    const start = a.querySelector('a.start') as HTMLElement;
    start.focus();
    p.click(start);
    const media = a.querySelector('.media')!;
    expect(a.classList.contains('starting')).toBe(true);
    expect(media.getAttribute('aria-busy')).toBe('true');
    expect(a.querySelector('.pill')!.textContent).toBe(FEATURED_PAGE_TEXT.starting);
    expect(p.doc.getElementById('status')!.textContent).toBe(FEATURED_PAGE_TEXT.starting);
    p.advance(9999);
    expect(a.classList.contains('live')).toBe(false);
    p.frames()[0].dispatchEvent(new p.win.Event('load'));
    expect(a.classList.contains('live')).toBe(true);
    expect(a.classList.contains('starting')).toBe(false);
    expect(media.hasAttribute('aria-busy')).toBe(false);
    expect(p.doc.getElementById('status')!.textContent).toBe('');
    expect(p.doc.activeElement).toBe(p.frames()[0]);
  });

  it('at most 10 s; a click on the poster shows the frame at once', () => {
    const p = boot();
    const a = p.items()[1];
    p.click(a.querySelector('a.start')!);
    p.advance(10_000);
    expect(a.classList.contains('live')).toBe(true);
    const b = p.items()[2];
    p.click(b.querySelector('a.start')!);
    expect(b.classList.contains('starting')).toBe(true);
    const frame = p.frames()[0];
    p.click(b.querySelector('a.start')!);
    expect(b.classList.contains('live')).toBe(true);
    expect(p.frames()).toEqual([frame]);
  });

  it('a click-started frame does not take focus the visitor moved elsewhere meanwhile', () => {
    const p = boot();
    const a = p.items()[1];
    p.click(a.querySelector('a.start')!);
    (p.doc.querySelector('a.make') as HTMLElement).focus();
    p.frames()[0].dispatchEvent(new p.win.Event('load'));
    expect(p.doc.activeElement).toBe(p.doc.querySelector('a.make'));
  });
});

describe('⛶ full screen and the full window (spec §13.16 ⛶ full screen)', () => {
  it('with element fullscreen: starts the item and calls requestFullscreen on its frame within the click', () => {
    const p = boot({ fullscreen: 'ok' });
    const a = p.items()[1];
    p.click(a.querySelector('a.full')!);
    expect(p.frames()).toHaveLength(1);
    expect(p.fullscreenCalls).toEqual([p.frames()[0]]);
    expect(a.classList.contains('live')).toBe(true);
    expect(a.classList.contains('fw')).toBe(false);
    // on the running item: the same frame
    p.click(a.querySelector('a.full')!);
    expect(p.fullscreenCalls).toEqual([p.frames()[0], p.frames()[0]]);
    expect(p.opened).toEqual([]);
  });

  it.each([
    ['none', 'none'],
    ['refused', 'refuse'],
  ] as const)('fullscreen %s: the full window with the same frame (not reloaded); ✕ and Esc leave it', async (_, fs) => {
    const p = boot({ fullscreen: fs });
    const a = p.items()[1];
    p.click(a.querySelector('a.start')!);
    const frame = p.frames()[0];
    p.click(a.querySelector('a.full')!);
    await Promise.resolve();
    await Promise.resolve();
    expect(a.classList.contains('fw')).toBe(true);
    expect(p.doc.documentElement.classList.contains('fw-on')).toBe(true);
    expect(p.frames()).toEqual([frame]);
    const exit = a.querySelector('button.exit') as HTMLButtonElement;
    expect(exit.hidden).toBe(false);
    p.click(exit);
    expect(a.classList.contains('fw')).toBe(false);
    expect(p.doc.documentElement.classList.contains('fw-on')).toBe(false);
    expect(exit.hidden).toBe(true);
    expect(p.doc.activeElement).toBe(a.querySelector('a.full'));
    expect(p.frames()).toEqual([frame]);
    // again, then Esc on the page
    p.click(a.querySelector('a.full')!);
    await Promise.resolve();
    await Promise.resolve();
    expect(a.classList.contains('fw')).toBe(true);
    p.doc.dispatchEvent(new p.win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(a.classList.contains('fw')).toBe(false);
    expect(p.opened).toEqual([]);
  });

  it('■ Stop (or starting another) leaves the full window', () => {
    const p = boot();
    const [, a, b] = p.items();
    p.click(a.querySelector('a.full')!);
    expect(a.classList.contains('fw')).toBe(true);
    p.click(b.querySelector('a.start')!);
    expect(a.classList.contains('fw')).toBe(false);
    expect(p.doc.documentElement.classList.contains('fw-on')).toBe(false);
  });
});

describe('ⓘ without the Popover API: the class fallback (spec §13.16 ⓘ)', () => {
  const parts = (p: Page, i = 1) => {
    const btn = p.items()[i].querySelector('button.about') as HTMLElement;
    return { btn, panel: p.doc.getElementById(btn.getAttribute('popovertarget')!)! };
  };

  it('a click toggles it (aria-expanded), placed fixed in the viewport; Esc closes it and focus returns to ⓘ', () => {
    const p = boot();
    const { btn, panel } = parts(p);
    expect(btn.getAttribute('aria-expanded')).toBe('false');
    btn.focus();
    p.click(btn);
    expect(panel.classList.contains('open')).toBe(true);
    expect(btn.getAttribute('aria-expanded')).toBe('true');
    expect((panel as HTMLElement).style.position).toBe('fixed');
    expect((panel as HTMLElement).style.left).toMatch(/^\d+px$/);
    p.click(btn);
    expect(panel.classList.contains('open')).toBe(false);
    p.click(btn);
    (panel.querySelector('a.open') as HTMLElement).focus();
    p.doc.dispatchEvent(new p.win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(panel.classList.contains('open')).toBe(false);
    expect(p.doc.activeElement).toBe(btn);
  });

  it('one at a time; a click outside closes it; the window losing focus (into a frame) closes it', () => {
    const p = boot();
    const one = parts(p, 1);
    const two = parts(p, 2);
    p.click(one.btn);
    p.click(two.btn);
    expect([one.panel.classList.contains('open'), two.panel.classList.contains('open')]).toEqual([false, true]);
    p.click(p.doc.querySelector('footer p')!);
    expect(two.panel.classList.contains('open')).toBe(false);
    p.click(two.btn);
    p.win.dispatchEvent(new p.win.Event('blur'));
    expect(two.panel.classList.contains('open')).toBe(false);
  });

  it('with a mouse: resting 400 ms on ⓘ opens it; it closes 300 ms after the pointer left ⓘ and the panel', () => {
    const p = boot({ hover: true });
    const { btn, panel } = parts(p);
    const pe = (type: string, el: Element) => el.dispatchEvent(new p.win.PointerEvent(type, { pointerType: 'mouse' }));
    pe('pointerenter', btn);
    p.advance(399);
    expect(panel.classList.contains('open')).toBe(false);
    p.advance(1);
    expect(panel.classList.contains('open')).toBe(true);
    pe('pointerleave', btn);
    p.advance(200);
    pe('pointerenter', panel);
    p.advance(1000);
    expect(panel.classList.contains('open')).toBe(true);
    pe('pointerleave', panel);
    p.advance(299);
    expect(panel.classList.contains('open')).toBe(true);
    p.advance(1);
    expect(panel.classList.contains('open')).toBe(false);
    // a short pass does not open it
    pe('pointerenter', btn);
    p.advance(150);
    pe('pointerleave', btn);
    p.advance(1000);
    expect(panel.classList.contains('open')).toBe(false);
  });

  it('a hover-opened panel that is then clicked stays open (the click keeps it); a touch pointer never opens it by hovering', () => {
    const p = boot({ hover: true });
    const { btn, panel } = parts(p);
    btn.dispatchEvent(new p.win.PointerEvent('pointerenter', { pointerType: 'mouse' }));
    p.advance(400);
    p.click(btn);
    btn.dispatchEvent(new p.win.PointerEvent('pointerleave', { pointerType: 'mouse' }));
    p.advance(1000);
    expect(panel.classList.contains('open')).toBe(true);
    const q = boot({ hover: true });
    const t = parts(q);
    t.btn.dispatchEvent(new q.win.PointerEvent('pointerenter', { pointerType: 'touch' }));
    q.advance(1000);
    expect(t.panel.classList.contains('open')).toBe(false);
  });

  describe('a click within the 400 ms is a click: the pending hover open is cancelled', () => {
    const quick = () => {
      const p = boot({ hover: true });
      const { btn, panel } = parts(p);
      const pe = (type: string) => btn.dispatchEvent(new p.win.PointerEvent(type, { pointerType: 'mouse' }));
      pe('pointerenter');
      p.advance(100);
      p.click(btn);
      expect(panel.classList.contains('open')).toBe(true);
      return { p, btn, panel, pe };
    };

    it('the click-opened panel stays open after the 400 ms and after the pointer left ⓘ (it never becomes a hover panel)', () => {
      const { p, panel, pe } = quick();
      p.advance(700);
      expect(panel.classList.contains('open')).toBe(true);
      pe('pointerleave');
      p.advance(1000);
      expect(panel.classList.contains('open')).toBe(true);
    });

    it('closed by Esc within the 400 ms, it stays closed', () => {
      const { p, panel } = quick();
      p.advance(50);
      p.doc.dispatchEvent(new p.win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      expect(panel.classList.contains('open')).toBe(false);
      p.advance(1000);
      expect(panel.classList.contains('open')).toBe(false);
    });

    it('closed by a second click within the 400 ms, it stays closed', () => {
      const { p, btn, panel } = quick();
      p.advance(100);
      p.click(btn);
      expect(panel.classList.contains('open')).toBe(false);
      p.advance(1000);
      expect(panel.classList.contains('open')).toBe(false);
    });
  });

  it('focus returns to ⓘ without scrolling the page after a click outside; Esc (a key) returns it plainly', () => {
    const focused: [Element, unknown][] = [];
    const p = boot({
      before: (w) => {
        const focus = w.HTMLElement.prototype.focus;
        w.HTMLElement.prototype.focus = function (this: HTMLElement, o?: FocusOptions) {
          focused.push([this, o]);
          return focus.call(this, o);
        };
      },
    });
    const { btn, panel } = parts(p);
    p.click(btn);
    p.doc.body.dispatchEvent(new p.win.PointerEvent('pointerdown', { bubbles: true }));
    p.click(p.doc.querySelector('footer p')!);
    expect(panel.classList.contains('open')).toBe(false);
    expect(p.doc.activeElement).toBe(btn);
    expect(focused.filter(([el]) => el === btn)).toEqual([[btn, { preventScroll: true }]]);
    focused.length = 0;
    p.click(btn);
    p.doc.dispatchEvent(new p.win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(panel.classList.contains('open')).toBe(false);
    expect(focused.filter(([el]) => el === btn)).toEqual([[btn, { preventScroll: false }]]);
  });

  it('without a mouse, resting on ⓘ does nothing', () => {
    const p = boot({ hover: false });
    const { btn, panel } = parts(p);
    btn.dispatchEvent(new p.win.PointerEvent('pointerenter', { pointerType: 'mouse' }));
    p.advance(1000);
    expect(panel.classList.contains('open')).toBe(false);
  });

  it('"Open …" of the running work stops its copy in the page (and opens the tab itself: the link is not prevented)', () => {
    const p = boot();
    const a = p.items()[1];
    p.click(a.querySelector('a.start')!);
    const { btn, panel } = parts(p);
    p.click(btn);
    const e = p.click(panel.querySelector('a.open')!);
    expect(e.defaultPrevented).toBe(false);
    expect(p.frames()).toHaveLength(0);
    expect(p.opened).toEqual([]);
  });
});

describe('the focus return (spec §13.16 Focus)', () => {
  /** Starts the hero with focus on `focus` (or the body). */
  function heroWith(focus?: (doc: Document) => HTMLElement): Page {
    const p = boot();
    focus?.(p.doc).focus();
    p.intersect(1);
    p.load();
    expect(p.frames()).toHaveLength(1);
    return p;
  }
  const steal = (p: Page) => {
    p.frames()[0].focus();
    p.win.dispatchEvent(new p.win.Event('blur'));
    p.advance(0);
  };

  it('a focus the hero\'s frame takes within 5 s, with no page input, goes back where it was — once', () => {
    const p = heroWith((d) => d.querySelector('a.make') as HTMLElement);
    p.advance(1000);
    steal(p);
    expect(p.doc.activeElement).toBe(p.doc.querySelector('a.make'));
    steal(p);
    expect(p.doc.activeElement).toBe(p.frames()[0]);
  });

  it('from the body: the frame gives it back to the page', () => {
    const p = heroWith();
    steal(p);
    expect(p.doc.activeElement).not.toBe(p.frames()[0]);
  });

  it('not after 5 s, and not after a key or a pointer on the page', () => {
    const late = heroWith();
    late.advance(5001);
    steal(late);
    expect(late.doc.activeElement).toBe(late.frames()[0]);
    const keyed = heroWith();
    keyed.doc.dispatchEvent(new keyed.win.KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    steal(keyed);
    expect(keyed.doc.activeElement).toBe(keyed.frames()[0]);
    const pointed = heroWith();
    pointed.doc.body.dispatchEvent(new pointed.win.PointerEvent('pointerdown', { bubbles: true }));
    steal(pointed);
    expect(pointed.doc.activeElement).toBe(pointed.frames()[0]);
  });
});

describe('the skip link and More works (spec §13.16 Layout, Accessibility)', () => {
  it.each([
    ['the skip link', 'a.skip', false, 'smooth'],
    ['More works', 'article.hero a.more', false, 'smooth'],
    ['the skip link with reduced motion', 'a.skip', true, 'auto'],
  ] as const)('%s moves focus to #works and scrolls there (%s)', (_, sel, reducedMotion, behavior) => {
    const scrolls: unknown[] = [];
    const p = boot({ reducedMotion, before: (w) => (w.HTMLElement.prototype.scrollIntoView = function (this: Element, o?: unknown) { scrolls.push([this.id, o]); }) });
    const e = p.click(p.doc.querySelector(sel)!);
    expect(e.defaultPrevented).toBe(true);
    expect(p.doc.activeElement).toBe(p.doc.getElementById('works'));
    expect(scrolls).toEqual([['works', { behavior, block: 'start' }]]);
  });
  it('a modified click is the browser\'s (a new tab, a bookmark)', () => {
    const p = boot();
    expect(p.click(p.doc.querySelector('a.skip')!, { ctrlKey: true }).defaultPrevented).toBe(false);
  });
});

describe('pictures, data and listeners', () => {
  /** A card's poster and text card, and the times its `src` was set since. */
  const posterOf = (p: Page, i: number) => {
    const a = p.items()[i];
    const img = a.querySelector('img.poster') as HTMLImageElement;
    const mo = new p.win.MutationObserver(() => undefined);
    mo.observe(img, { attributes: true, attributeFilter: ['src'] });
    return { a, img, text: a.querySelector('.text') as HTMLElement, srcSets: () => mo.takeRecords().map(() => img.getAttribute('src')) };
  };

  it('a poster that fails to load swaps its item to the text card at once; asked once more 5 s later (eagerly), it comes back when it loads', () => {
    const p = boot();
    const { a, img, text, srcSets } = posterOf(p, 2);
    const src = img.getAttribute('src');
    expect(text.hidden).toBe(true);
    img.dispatchEvent(new p.win.Event('error'));
    expect(text.hidden).toBe(false);
    expect(img.hidden).toBe(true);
    expect(a.querySelector('img.poster')).toBe(img);
    p.advance(4999);
    expect(srcSets()).toEqual([]);
    expect(img.getAttribute('loading')).toBe('lazy');
    p.advance(1);
    // the same address again; no longer lazy (a hidden picture never comes into view)
    expect(srcSets()).toEqual([src]);
    expect(img.hasAttribute('loading')).toBe(false);
    img.dispatchEvent(new p.win.Event('load'));
    expect(img.hidden).toBe(false);
    expect(text.hidden).toBe(true);
    // the others keep theirs
    expect(p.items()[1].querySelector('img.poster')).not.toBeNull();
    expect((p.items()[1].querySelector('.text') as HTMLElement).hidden).toBe(true);
  });

  it('a poster that fails again is removed for good: the text card stays; a picture that loads normally changes nothing', () => {
    const p = boot();
    const { a, img, text, srcSets } = posterOf(p, 2);
    img.dispatchEvent(new p.win.Event('error'));
    p.advance(5000);
    expect(srcSets()).toHaveLength(1);
    img.dispatchEvent(new p.win.Event('error'));
    expect(a.querySelector('img.poster')).toBeNull();
    expect(text.hidden).toBe(false);
    p.advance(20_000);
    expect(srcSets()).toEqual([]);
    const other = posterOf(p, 1);
    other.img.dispatchEvent(new p.win.Event('load'));
    expect([other.img.hidden, other.text.hidden]).toEqual([false, true]);
  });

  it('the JSON-LD is never read: an unparseable block changes nothing', () => {
    const p = boot({ before: (w) => (w.document.querySelector('script[type="application/ld+json"]')!.textContent = '{not json') });
    p.click(p.items()[1].querySelector('a.start')!);
    expect(p.frames()).toHaveLength(1);
  });

  it('no message listener, no window.open, ever', () => {
    const p = boot({ hover: true, fullscreen: 'refuse' });
    p.intersect(1);
    p.load();
    for (const a of p.items()) {
      p.click(a.querySelector('a.start')!);
      p.click(a.querySelector('a.full')!);
      p.click(a.querySelector('button.about')!);
    }
    expect(p.listeners).not.toContain('message');
    expect(p.opened).toEqual([]);
  });
});
