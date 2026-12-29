// @vitest-environment jsdom
/**
 * DOM-facing parts of hlg-runtime.ts (h, mount, containers, start overlay, error banner) and the
 * vite-app template's example app (the reference compile of graphs/examples/hello-button.yml),
 * exercised in jsdom.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, createGraph, h, svg } from './project/process/templates/vite-app/src/hlg-runtime.ts';

class FakeAudioContext {
  state = 'suspended';
  resume() {
    this.state = 'running';
    return Promise.resolve();
  }
  close() {
    this.state = 'closed';
    return Promise.resolve();
  }
}

const flush = () => new Promise<void>((r) => setTimeout(r, 0));

beforeEach(() => {
  document.head.innerHTML = '';
  document.body.innerHTML = '<div id="app"></div>';
  document.title = '';
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('h()', () => {
  it('creates elements with classes, styles, attributes, dataset and children', () => {
    const el = h(
      'div',
      { class: 'a b', style: { color: 'red', marginTop: '4px', '--accent': '#fff' }, id: 'x', dataset: { node: 'n1' }, 'aria-label': 'Box' },
      'text',
      [h('span', null, 'nested'), null, false, undefined, ['deep', 0]],
    );
    expect(el.tagName).toBe('DIV');
    expect(el.className).toBe('a b');
    expect(el.style.color).toBe('red');
    expect(el.style.marginTop).toBe('4px');
    expect(el.style.getPropertyValue('--accent')).toBe('#fff');
    expect(el.id).toBe('x');
    expect(el.dataset.node).toBe('n1');
    expect(el.getAttribute('aria-label')).toBe('Box');
    expect(el.textContent).toBe('textnesteddeep0');
  });

  it('wires on* handlers as event listeners and sets properties', () => {
    const onClick = vi.fn();
    const btn = h('button', { onclick: onClick, disabled: false, title: 'Go' }, 'Go');
    btn.click();
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(btn.hasAttribute('disabled')).toBe(false);
    const input = h('input', { type: 'range', min: 0, max: 10, value: 5, disabled: true, onInput: vi.fn() }) as HTMLInputElement;
    expect(input.value).toBe('5');
    expect(input.disabled).toBe(true);
    expect(input.getAttribute('min')).toBe('0');
  });

  it('accepts a style string and className alias', () => {
    const el = h('p', { style: 'color: blue', className: 'c' });
    expect(el.style.color).toBe('blue');
    expect(el.className).toBe('c');
  });

  it('appends existing nodes and unicode text', () => {
    const child = document.createElement('em');
    const el = h('div', {}, child, '音 ✨');
    expect(el.firstChild).toBe(child);
    expect(el.textContent).toBe('音 ✨');
  });
});

describe('app DOM services', () => {
  it('root resolves #app, a selector or an element, and falls back to body', () => {
    expect(createApp().root).toBe(document.getElementById('app'));
    const custom = document.createElement('main');
    custom.className = 'stage';
    document.body.append(custom);
    expect(createApp({ root: '.stage' }).root).toBe(custom);
    expect(createApp({ root: custom }).root).toBe(custom);
    document.body.innerHTML = '';
    expect(createApp().root).toBe(document.body);
  });

  it('mount() appends and returns an unmount function', () => {
    const app = createApp();
    const el = h('div', { class: 'thing' });
    const unmount = app.mount(el);
    expect(app.root.contains(el)).toBe(true);
    unmount();
    expect(app.root.contains(el)).toBe(false);
    expect(() => unmount()).not.toThrow();
  });

  it('container(name) creates a named region once', () => {
    const app = createApp();
    const a = app.container('overlay');
    const b = app.container('overlay');
    expect(a).toBe(b);
    expect(a.dataset.hlgContainer).toBe('overlay');
    expect(app.root.contains(a)).toBe(true);
  });

  it('ctx.listen removes listeners on dispose', () => {
    const g = createGraph({ app: createApp() });
    const spy = vi.fn();
    g.add('k', (ctx: { listen: (t: EventTarget, type: string, fn: () => void) => void }) => {
      ctx.listen(window, 'keydown', spy);
      return {};
    });
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }));
    g.dispose();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'b' }));
    expect(spy).toHaveBeenCalledTimes(1);
  });
});

describe('user gesture overlay', () => {
  it('shows one "click to start" overlay, resolves every waiter on click and unlocks audio', async () => {
    vi.stubGlobal('AudioContext', FakeAudioContext);
    const app = createApp({ name: 'Synth' });
    const ctx = app.audioContext() as unknown as FakeAudioContext;
    const p1 = app.requireUserGesture({ title: 'My synth', text: 'Click to start the sound' });
    const p2 = app.requireUserGesture();
    const overlays = document.querySelectorAll('.hlg-start-overlay');
    expect(overlays).toHaveLength(1);
    expect(overlays[0].textContent).toContain('My synth');
    expect(overlays[0].textContent).toContain('Click to start the sound');
    (overlays[0].querySelector('button') as HTMLButtonElement).click();
    await expect(p1).resolves.toBeUndefined();
    await expect(p2).resolves.toBeUndefined();
    await flush();
    expect(document.querySelector('.hlg-start-overlay')).toBeNull();
    expect(ctx.state).toBe('running');
    await app.requireUserGesture();
    expect(document.querySelector('.hlg-start-overlay')).toBeNull();
  });

  it('any pointerdown/keydown on the page counts as the gesture', async () => {
    const app = createApp();
    const fn = vi.fn();
    app.onUserGesture(fn);
    const p = app.requireUserGesture();
    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    await p;
    expect(fn).toHaveBeenCalledTimes(1);
    expect(document.querySelector('.hlg-start-overlay')).toBeNull();
  });

  it('the overlay button is keyboard accessible (focused, labelled)', () => {
    const app = createApp();
    void app.requireUserGesture();
    const button = document.querySelector('.hlg-start-overlay button') as HTMLButtonElement;
    expect(button).not.toBeNull();
    expect(button.textContent?.trim().length).toBeGreaterThan(0);
    expect(document.activeElement).toBe(button);
  });
});

describe('error banner', () => {
  it('shows runtime errors in the page and can be dismissed', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const app = createApp();
    app.reportError(new Error('Shader failed to compile'), { node: 'shader1' });
    app.reportError(new Error('second'), { node: 'x' });
    const banner = document.querySelector('.hlg-error') as HTMLElement;
    expect(banner).not.toBeNull();
    expect(banner.textContent).toContain('Shader failed to compile');
    expect(banner.textContent).toContain('shader1');
    expect(banner.textContent).toContain('second');
    (banner.querySelector('button') as HTMLButtonElement).click();
    expect(document.querySelector('.hlg-error')).toBeNull();
  });

  it('can be disabled', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const app = createApp({ errorOverlay: false });
    app.reportError(new Error('quiet'));
    expect(document.querySelector('.hlg-error')).toBeNull();
  });
});

describe('template example app (reference compile of examples/hello-button)', () => {
  it('renders the button and label and counts clicks', async () => {
    const { default: helloButton } = await import(
      './project/process/templates/vite-app/src/graphs/examples/hello-button.ts'
    );
    const app = createApp({ name: 'hello' });
    const graph = helloButton({ app });
    graph.start();
    const root = document.getElementById('app')!;
    const button = root.querySelector('button') as HTMLButtonElement;
    expect(button).not.toBeNull();
    expect(button.textContent).toMatch(/click/i);
    const label = root.querySelector('.hlg-label') as HTMLElement;
    expect(label).not.toBeNull();
    expect(label.textContent).toMatch(/0/);
    button.click();
    button.click();
    button.click();
    expect(label.textContent).toMatch(/3/);
    // Output node order: the button comes before the label (content wire order).
    expect(button.compareDocumentPosition(label) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(document.title.length).toBeGreaterThan(0);
    graph.dispose();
    expect(root.querySelector('button')).toBeNull();
  });
});

/** A synthetic pointer event with a pointerType (jsdom's PointerEvent support varies). */
function pointer(type: string, pointerType: string): Event {
  const e = new Event(type, { bubbles: true });
  Object.defineProperty(e, 'pointerType', { value: pointerType });
  return e;
}

describe('review fixes: user activation on touch devices', () => {
  it('a touch pointerdown is not a user activation; the following touchend is', async () => {
    vi.stubGlobal('AudioContext', FakeAudioContext);
    const app = createApp();
    const ctx = app.audioContext() as unknown as FakeAudioContext;
    const p = app.requireUserGesture();
    document.body.dispatchEvent(pointer('pointerdown', 'touch'));
    await flush();
    expect(app.hadUserGesture).toBe(false);
    expect(document.querySelector('.hlg-start-overlay')).not.toBeNull();
    document.body.dispatchEvent(new Event('touchend', { bubbles: true }));
    await p;
    expect(app.hadUserGesture).toBe(true);
    expect(ctx.state).toBe('running');
  });

  it('pointerup counts for touch/pen but not for the mouse; mouse pointerdown counts', () => {
    const a = createApp();
    document.body.dispatchEvent(pointer('pointerup', 'mouse'));
    expect(a.hadUserGesture).toBe(false);
    document.body.dispatchEvent(pointer('pointerup', 'pen'));
    expect(a.hadUserGesture).toBe(true);
    a.dispose();
    const b = createApp();
    document.body.dispatchEvent(pointer('pointerdown', 'mouse'));
    expect(b.hadUserGesture).toBe(true);
    b.dispose();
  });

  it('Escape is not a user activation, other keys are', () => {
    const app = createApp();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(app.hadUserGesture).toBe(false);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: ' ' }));
    expect(app.hadUserGesture).toBe(true);
    app.dispose();
  });

  it('navigator.userActivation, when the browser has it, decides', () => {
    const activation = { isActive: false };
    vi.stubGlobal('navigator', { ...navigator, userActivation: activation });
    const app = createApp();
    document.body.dispatchEvent(pointer('pointerdown', 'mouse'));
    expect(app.hadUserGesture).toBe(false);
    activation.isActive = true;
    document.body.dispatchEvent(new Event('click', { bubbles: true }));
    expect(app.hadUserGesture).toBe(true);
    app.dispose();
  });
});

describe('review fixes: error banner', () => {
  it('collapses repeated errors into one counted entry', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const app = createApp();
    for (let i = 0; i < 120; i++) app.reportError(new Error('frame failed'), { node: 'viz' });
    const items = document.querySelectorAll('.hlg-error li');
    expect(items).toHaveLength(1);
    expect(items[0].textContent).toContain('frame failed');
    expect(items[0].textContent).toContain('120');
  });

  it('caps the number of distinct entries and says how many more there are', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const app = createApp();
    for (let i = 0; i < 30; i++) app.reportError(new Error(`problem ${i}`));
    const banner = document.querySelector('.hlg-error') as HTMLElement;
    expect(banner.querySelectorAll('li').length).toBeLessThanOrEqual(11);
    expect(banner.textContent).toContain('problem 0');
    expect(banner.textContent).toMatch(/more/);
  });

  it('starts fresh after being dismissed', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const app = createApp();
    app.reportError(new Error('once'));
    (document.querySelector('.hlg-error button') as HTMLButtonElement).click();
    app.reportError(new Error('once'));
    const items = document.querySelectorAll('.hlg-error li');
    expect(items).toHaveLength(1);
    expect(items[0].textContent).not.toMatch(/×\s*2|2×/);
  });
});

describe('review fixes: SVG', () => {
  const SVG_NS = 'http://www.w3.org/2000/svg';

  it('svg() creates SVG elements with case-sensitive attributes and classes', () => {
    const circle = svg('circle', { cx: 50, cy: 50, r: 40, class: 'dot', 'stroke-width': 2 });
    const root = svg('svg', { viewBox: '0 0 100 100', class: 'hlg-knob__svg', 'aria-hidden': 'true' }, circle);
    expect(root.namespaceURI).toBe(SVG_NS);
    expect(circle.namespaceURI).toBe(SVG_NS);
    expect(root.getAttribute('viewBox')).toBe('0 0 100 100');
    expect(root.getAttribute('class')).toBe('hlg-knob__svg');
    expect(circle.getAttribute('class')).toBe('dot');
    expect(circle.getAttribute('r')).toBe('40');
    expect(root.firstChild).toBe(circle);
  });

  it("h('svg') creates the root in the SVG namespace", () => {
    const el = h('svg', { viewBox: '0 0 10 10', class: 'x' });
    expect(el.namespaceURI).toBe(SVG_NS);
    expect(el.getAttribute('class')).toBe('x');
  });

  it('svg() supports listeners, style objects and dataset like h()', () => {
    const onClick = vi.fn();
    const path = svg('path', { d: 'M0 0L10 10', onclick: onClick, style: { stroke: 'red' }, dataset: { port: 'x' } });
    path.dispatchEvent(new Event('click'));
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(path.style.stroke).toBe('red');
    expect(path.dataset.port).toBe('x');
  });
});

describe('review fixes: app.dispose() cleans up the page', () => {
  it('removes containers, the start overlay, the error banner and the gesture listeners', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const app = createApp();
    app.container('messages');
    void app.requireUserGesture();
    app.reportError(new Error('oops'));
    app.dispose();
    expect(document.querySelector('.hlg-container')).toBeNull();
    expect(document.querySelector('.hlg-start-overlay')).toBeNull();
    expect(document.querySelector('.hlg-error')).toBeNull();
    document.body.dispatchEvent(new Event('click', { bubbles: true }));
    expect(app.hadUserGesture).toBe(false);
  });
});

describe('review fixes: reference output node theming', () => {
  it('a style object themes the whole page through the --hlg-* variables; CSS text becomes a <style>', async () => {
    const { default: outputNode } = await import('./project/process/templates/vite-app/src/nodes/examples/hello-button/app.ts');
    const app = createApp();
    const g = createGraph({ app });
    g.add('app', outputNode, { type: 'output' });
    g.start();
    g.send('app', 'style', { accent: '#ff00aa', '--hlg-bg': '#000000', 'text-muted': 'gray' });
    const rootStyle = document.documentElement.style;
    expect(rootStyle.getPropertyValue('--hlg-accent')).toBe('#ff00aa');
    expect(rootStyle.getPropertyValue('--hlg-bg')).toBe('#000000');
    expect(rootStyle.getPropertyValue('--hlg-text-muted')).toBe('gray');
    g.send('app', 'style', 'body { letter-spacing: 1px; }');
    expect([...document.head.querySelectorAll('style')].some((s) => s.textContent?.includes('letter-spacing'))).toBe(true);
    g.dispose();
    expect(rootStyle.getPropertyValue('--hlg-accent')).toBe('');
    expect([...document.head.querySelectorAll('style')].some((s) => s.textContent?.includes('letter-spacing'))).toBe(false);
  });
});

describe('review fixes: src/main.ts bootstrap', () => {
  it('builds the entry graph into #app and shows uncaught errors in the page', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await import('./project/process/templates/vite-app/src/main.ts');
    const hlg = (window as unknown as { __hlg: { graph: { nodeIds(): string[]; dispose(): void }; app: { dispose(): void } } }).__hlg;
    expect(hlg.graph.nodeIds()).toEqual(['button1', 'label1', 'app']);
    expect(document.querySelector('#app .hlg-button')).not.toBeNull();
    window.dispatchEvent(new ErrorEvent('error', { error: new Error('uncaught boom'), message: 'uncaught boom' }));
    expect(document.querySelector('.hlg-error')?.textContent).toContain('uncaught boom');
    hlg.graph.dispose();
    hlg.app.dispose();
  });
});

describe('no page zoom on phones (2.2.0): the viewport tag is the switch', () => {
  const LOCKED = 'width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover';
  const viewport = (content: string) => {
    document.head.innerHTML = `<meta name="viewport" content="${content}">`;
  };
  /** A primary pointer that is a finger (or not); `flip` changes it, as a convertible does. */
  const pointer = (coarse: boolean) => {
    const query = Object.assign(new EventTarget(), { matches: coarse });
    vi.stubGlobal('matchMedia', (q: string) => {
      expect(q).toBe('(pointer: coarse)');
      return query;
    });
    return (matches: boolean) => {
      query.matches = matches;
      query.dispatchEvent(new Event('change'));
    };
  };
  /** Safari's gesture event (iOS and trackpads) → whether the page cancelled it. */
  const gesture = (type: string, target: EventTarget = document.body) => !target.dispatchEvent(new Event(type, { bubbles: true, cancelable: true }));
  const touchAction = () => document.documentElement.style.getPropertyValue('touch-action');
  afterEach(() => document.documentElement.removeAttribute('style'));

  it('locks it on a touch screen: panning only, Safari gestures cancelled; dispose undoes it', () => {
    viewport(LOCKED);
    pointer(true);
    const app = createApp();
    expect(touchAction()).toBe('pan-x pan-y');
    expect([gesture('gesturestart'), gesture('gesturechange')]).toEqual([true, true]);
    app.dispose();
    expect(touchAction()).toBe('');
    expect(gesture('gesturestart')).toBe(false);
  });

  it("an app's own gestures still arrive: gesture, touch and pointer events reach their element, and only gestures are cancelled", () => {
    viewport(LOCKED);
    pointer(true);
    const app = createApp();
    const map = document.body.appendChild(document.createElement('canvas'));
    const seen: string[] = [];
    for (const t of ['gesturestart', 'gesturechange', 'touchmove', 'pointermove']) map.addEventListener(t, () => seen.push(t));
    expect(gesture('gesturestart', map)).toBe(true);
    gesture('gesturechange', map);
    expect(gesture('touchmove', map)).toBe(false);
    expect(gesture('pointermove', map)).toBe(false);
    expect(seen).toEqual(['gesturestart', 'gesturechange', 'touchmove', 'pointermove']);
    app.dispose();
  });

  it('never on a desktop (a trackpad pinch in Safari sends gesture events too), also after a change of the pointer', () => {
    viewport(LOCKED);
    const flip = pointer(false);
    const app = createApp();
    expect(touchAction()).toBe('');
    expect(gesture('gesturestart')).toBe(false);
    flip(true);
    expect(touchAction()).toBe('pan-x pan-y');
    flip(false);
    expect(touchAction()).toBe('');
    app.dispose();
  });

  it('zoom allowed in the viewport tag, or an app from before it: nothing is locked', () => {
    for (const content of ['width=device-width, initial-scale=1, viewport-fit=cover', 'width=device-width, user-scalable=yes']) {
      viewport(content);
      pointer(true);
      const app = createApp();
      expect(touchAction(), content).toBe('');
      expect(gesture('gesturestart'), content).toBe(false);
      app.dispose();
    }
  });
});

describe('attachments (2.1.0) in a page served from a sub-path', () => {
  it('ctx.attachment(name) resolves against the page: /preview/<id>/assets/<node>/<file>; the banner names the node for an unknown one', () => {
    // jsdom's page URL stands in for the preview origin + a compile's sub-path
    const base = new URL('assets/', document.baseURI);
    expect(base.pathname).toMatch(/assets\/$/);
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const app = createApp();
    app.onError((e: unknown, c) => errors.push(`${e instanceof Error ? e.message : String(e)} @${String(c.node)}`));
    const g = createGraph({ app, name: 'main' });
    let img: HTMLImageElement | null = null;
    g.add(
      'picture',
      (ctx) => {
        img = h('img', { alt: 'logo', src: ctx.attachment('Logo') });
        ctx.attachment('nope');
        return {};
      },
      { type: 'media/image', attachments: [{ name: 'logo', url: 'assets/picture/0123456789abcdef-logo.png', mime: 'image/png', role: 'embed' }] },
    );
    expect(img).not.toBeNull();
    expect(img!.getAttribute('src')).toBe('assets/picture/0123456789abcdef-logo.png');
    expect(img!.src).toBe(new URL('assets/picture/0123456789abcdef-logo.png', document.baseURI).href);
    expect(errors).toEqual([expect.stringMatching(/node "picture" has no attachment "nope" — its attachments: "logo" @picture/)]);
    expect(document.querySelector('.hlg-error')?.textContent ?? '').toMatch(/picture/);
    app.dispose();
  });
});
