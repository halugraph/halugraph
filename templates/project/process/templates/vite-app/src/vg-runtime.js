/**
 * vg-runtime.js — the tiny, dependency-free dataflow runtime of vibegraph-generated apps.
 *
 * Copied verbatim into every compile (agents/compiles/<id>/app/src/vg-runtime.js). Do not edit the
 * copy inside a compile; if the runtime itself needs a fix, tell the user (it lives in
 * process/templates/vite-app/src/vg-runtime.js).
 *
 * Model
 *   - A graph holds nodes. A node is created by a factory `factory(ctx)` that returns
 *     `{ inputs: { <port>(value, info) {…} }, start?(), dispose?() }` (or nothing).
 *   - Nodes send values with `ctx.emit(port, value)` (values: the last one is replayed to wires
 *     connected later) or `ctx.bang(port)` (events: never replayed).
 *   - `graph.connect(fromId, outPort, toId, inPort)` wires ports. Fan-out and fan-in are allowed;
 *     `info.slot` tells a fan-in input which wire (0-based, in connect order) a value came from.
 *   - Delivery is synchronous. A send that would re-enter a node that is still handling a value
 *     (feedback loop) is deferred to a microtask, so cycles never overflow the stack; endless
 *     loops yield to the browser every `maxDeferred` hops so the page stays responsive.
 *   - Graph factories (`({ app }) => graph`) are usable as nodes (subgraphs): values sent to the
 *     node's inputs enter through `graphInput(name)` nodes, `graphOutput(name)` nodes leave it.
 *
 * @typedef {ReturnType<typeof createApp>} App
 * @typedef {ReturnType<typeof createGraph>} Graph
 *
 * @typedef {Object} DeliveryInfo
 * @property {string|null} from    source node id (null when sent from outside with graph.send)
 * @property {string|null} port    source output port
 * @property {number} slot         index of the wire among the wires into this input (-1 from outside)
 * @property {boolean} event       true for events (bangs, replay:false emits)
 *
 * @typedef {Object} NodeInstance
 * @property {Record<string, (value: any, info: DeliveryInfo) => void>} [inputs]
 * @property {() => void} [start]
 * @property {() => void} [dispose]
 *
 * @typedef {Object} EmitOptions
 * @property {boolean} [replay]    false = event (not stored, not replayed to later wires)
 *
 * @typedef {Object} NodeContext
 * @property {string} id
 * @property {Record<string, any>} meta
 * @property {App} app
 * @property {Graph} graph
 * @property {(port: string, value: any, opts?: EmitOptions) => void} emit
 * @property {(port: string) => void} bang
 * @property {(port: string) => any} lastValue
 * @property {(fn: () => void) => void} onDispose
 * @property {(cb: (timeMs: number, dtSeconds: number, frame: number) => void) => () => void} onFrame
 * @property {(target: EventTarget, type: string, handler: (e: any) => void, options?: any) => () => void} listen
 * @property {(err: unknown) => void} error
 *
 * @typedef {(ctx: NodeContext) => (NodeInstance|Graph|void)} NodeFactory
 */

export const VG_RUNTIME_VERSION = '1.1.0';

/** The payload of a bang (an event without data). Check with `isBang(value)`. */
export const BANG = Object.freeze({ vgBang: true });

/** True when `value` is the BANG payload. Handlers of bang inputs should accept any value, though. */
export function isBang(value) {
  return value === BANG;
}

const GRAPH_MARK = Symbol.for('vibegraph.graph');
const GRAPH_INPUT = Symbol.for('vibegraph.graphInput');
const GRAPH_OUTPUT = Symbol.for('vibegraph.graphOutput');

// ---------------------------------------------------------------------------
// Small helpers generated code may use
// ---------------------------------------------------------------------------

/** Clamp `v` into [min, max] (bounds may be given in either order). */
export function clamp(v, min, max) {
  const lo = Math.min(min, max);
  const hi = Math.max(min, max);
  return v < lo ? lo : v > hi ? hi : v;
}

/** Linear interpolation from a (t=0) to b (t=1). */
export function lerp(a, b, t) {
  return a + (b - a) * t;
}

/** Map `v` from [inMin, inMax] to [outMin, outMax]; `clampOutput` limits the result to the output range. */
export function mapRange(v, inMin, inMax, outMin, outMax, clampOutput = false) {
  if (inMax === inMin) return outMin;
  const out = outMin + ((v - inMin) / (inMax - inMin)) * (outMax - outMin);
  return clampOutput ? clamp(out, outMin, outMax) : out;
}

/** MIDI note number → frequency in Hz (A4 = note 69 = 440 Hz). */
export function mtof(note) {
  return 440 * Math.pow(2, (note - 69) / 12);
}

/** Loose number coercion for port values: numeric strings and booleans convert, anything else → fallback. */
export function toNumber(value, fallback = 0) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : fallback;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  }
  return fallback;
}

// ---------------------------------------------------------------------------
// DOM helper
// ---------------------------------------------------------------------------

const SVG_NS = 'http://www.w3.org/2000/svg';

/**
 * Create a DOM element: `h('button', { class: 'vg-button', onclick: fn, disabled: false }, 'Label')`.
 * Props: `class`/`className`, `style` (string or object, CSS variables allowed; numbers are NOT given
 * a unit — write '4px'), `dataset` (object), `on<event>` functions (added as listeners), booleans
 * (true → attribute, false → absent), and any other attribute; `value`/`checked`/`selected` are also
 * set as properties. Children may be strings, numbers, nodes or (nested) arrays;
 * null/undefined/false are skipped. `h('svg', …)` creates the SVG root in the SVG namespace; build its
 * children with `svg()`.
 */
export function h(tag, props, ...children) {
  const el = tag === 'svg' ? document.createElementNS(SVG_NS, 'svg') : document.createElement(tag);
  return build(el, props, children);
}

/**
 * Create an SVG element (`svg('circle', { cx: 50, cy: 50, r: 40, class: 'dot' })`) — same props and
 * children as `h()`. Use it for every element inside an `<svg>`; `h('circle')` would create an HTML
 * element that never renders.
 */
export function svg(tag, props, ...children) {
  return build(document.createElementNS(SVG_NS, tag), props, children);
}

function build(el, props, children) {
  for (const [key, value] of Object.entries(props || {})) {
    if (value === undefined || value === null) continue;
    // setAttribute works for HTML and SVG alike (SVG's className is read-only).
    if (key === 'class' || key === 'className') el.setAttribute('class', String(value));
    else if (key === 'style') {
      if (typeof value === 'string') el.style.cssText = value;
      else for (const [prop, v] of Object.entries(value)) {
        if (prop.startsWith('--') || prop.includes('-')) el.style.setProperty(prop, String(v));
        else el.style[prop] = String(v);
      }
    } else if (key === 'dataset') Object.assign(el.dataset, value);
    else if (/^on[A-Za-z]/.test(key) && typeof value === 'function') el.addEventListener(key.slice(2).toLowerCase(), value);
    else if (typeof value === 'boolean') {
      if (value) el.setAttribute(key, '');
      if (key in el) setProperty(el, key, value);
    } else {
      el.setAttribute(key, String(value));
      if (key === 'value' || key === 'checked' || key === 'selected') setProperty(el, key, value);
    }
  }
  appendChildren(el, children);
  return el;
}

function setProperty(el, key, value) {
  try {
    el[key] = value;
  } catch {
    /* read-only on this element (e.g. SVG): the attribute is enough */
  }
}

function appendChildren(el, children) {
  for (const child of children) {
    if (child === null || child === undefined || child === false || child === true) continue;
    if (Array.isArray(child)) appendChildren(el, child);
    else if (typeof child === 'object' && 'nodeType' in child) el.appendChild(child);
    else el.appendChild(document.createTextNode(String(child)));
  }
}

// ---------------------------------------------------------------------------
// App services
// ---------------------------------------------------------------------------

/**
 * Create the shared app services every node reaches through `ctx.app`:
 * DOM root/mount/containers, a shared animation-frame loop, a key/value state store, namespaced
 * persistent storage, the shared AudioContext with user-gesture unlocking, and error reporting.
 *
 * @param {Object} [options]
 * @param {string} [options.name]              app name (namespaces storage keys; default "vibegraph-app")
 * @param {string|HTMLElement} [options.root]  mount point: element or selector (default "#app", else body)
 * @param {boolean} [options.errorOverlay]     false hides the in-page error banner (default true)
 */
export function createApp(options = {}) {
  const name = options.name || 'vibegraph-app';
  const disposers = [];
  const errorListeners = new Set();
  let disposed = false;

  // ---- errors --------------------------------------------------------------
  // A failing frame callback reports 60 errors per second: repeats are counted instead of logged,
  // and the banner shows each distinct message once (with a count), at most MAX_BANNER_ITEMS.
  const MAX_LOGGED_REPEATS = 3;
  const MAX_BANNER_ITEMS = 10;
  const errorCounts = new Map(); // message -> occurrences
  let errorBanner = null;
  let bannerItems = new Map(); // message -> <li>
  let bannerMore = 0;

  function showErrorBanner(message) {
    if (options.errorOverlay === false || typeof document === 'undefined' || !document.body) return;
    if (!errorBanner || !errorBanner.isConnected) {
      const list = h('ul', { class: 'vg-error__list' });
      const close = h('button', { class: 'vg-error__close', type: 'button', 'aria-label': 'Dismiss errors', onclick: dismissErrorBanner }, '×');
      errorBanner = h('div', { class: 'vg-error', role: 'alert' }, h('strong', null, 'Something went wrong'), close, list);
      bannerItems = new Map();
      bannerMore = 0;
      document.body.appendChild(errorBanner);
    }
    const list = errorBanner.querySelector('.vg-error__list');
    let item = bannerItems.get(message);
    if (!item) {
      if (bannerItems.size >= MAX_BANNER_ITEMS) {
        bannerMore++;
        let more = list.querySelector('.vg-error__more');
        if (!more) more = list.appendChild(h('li', { class: 'vg-error__more' }));
        more.textContent = `…and ${bannerMore} more (see the browser console)`;
        return;
      }
      item = h('li', { 'data-count': '0' });
      const more = list.querySelector('.vg-error__more');
      list.insertBefore(item, more);
      bannerItems.set(message, item);
    }
    const shown = Number(item.dataset.count) + 1;
    item.dataset.count = String(shown);
    item.textContent = shown > 1 ? `${message} (×${shown})` : message;
  }

  function dismissErrorBanner() {
    if (errorBanner) errorBanner.remove();
    errorBanner = null;
    bannerItems = new Map();
    bannerMore = 0;
  }

  function reportError(error, context = {}) {
    const where = context && context.node ? ` [node ${context.node}${context.port ? `.${context.port}` : ''}]` : '';
    const message = `${error && error.message ? error.message : String(error)}${where}`;
    if (errorCounts.size > 500) errorCounts.clear();
    const count = (errorCounts.get(message) || 0) + 1;
    errorCounts.set(message, count);
    if (count <= MAX_LOGGED_REPEATS) console.error(`[vg] ${message}`, error);
    else if (count === MAX_LOGGED_REPEATS + 1) console.error(`[vg] ${message} — repeating; further repeats are only counted in the page`);
    for (const listener of [...errorListeners]) {
      try {
        listener(error, context);
      } catch (e) {
        console.error('[vg] error listener failed', e);
      }
    }
    showErrorBanner(message);
  }

  function onError(listener) {
    errorListeners.add(listener);
    return () => errorListeners.delete(listener);
  }

  // ---- DOM -----------------------------------------------------------------
  function resolveRoot() {
    if (typeof document === 'undefined') throw new Error('vg-runtime: no document (the app must run in a browser)');
    if (options.root && typeof options.root === 'object') return options.root;
    const found = document.querySelector(typeof options.root === 'string' ? options.root : '#app');
    return found || document.body;
  }

  function mount(el, parent) {
    (parent || resolveRoot()).appendChild(el);
    return () => {
      if (el.parentNode) el.parentNode.removeChild(el);
    };
  }

  const containers = new Map();
  function container(containerName, parent) {
    let el = containers.get(containerName);
    if (!el || !el.isConnected) {
      el = h('div', { class: `vg-container vg-container--${containerName}`, dataset: { vgContainer: containerName } });
      mount(el, parent);
      containers.set(containerName, el);
    }
    return el;
  }

  // ---- animation frames ----------------------------------------------------
  const frameSubs = new Set();
  let frameGen = 0;
  let frameHandle = null;
  let lastTime = null;
  let frameIndex = 0;

  function requestFrame(fn) {
    if (typeof globalThis.requestAnimationFrame === 'function') return { raf: globalThis.requestAnimationFrame(fn) };
    const now = () => (globalThis.performance ? globalThis.performance.now() : Date.now());
    return { timer: setTimeout(() => fn(now()), 16) };
  }
  function cancelFrame(handle) {
    if (!handle) return;
    if (handle.raf !== undefined && typeof globalThis.cancelAnimationFrame === 'function') globalThis.cancelAnimationFrame(handle.raf);
    if (handle.timer !== undefined) clearTimeout(handle.timer);
  }
  function scheduleFrame() {
    const gen = ++frameGen;
    frameHandle = requestFrame((time) => {
      if (gen !== frameGen) return;
      frameHandle = null;
      if (frameSubs.size === 0 || disposed) return;
      const dt = lastTime === null ? 0 : Math.max(0, (time - lastTime) / 1000);
      lastTime = time;
      const frame = frameIndex++;
      for (const cb of [...frameSubs]) {
        try {
          cb(time, dt, frame);
        } catch (e) {
          reportError(e, { frame });
        }
      }
      if (frameSubs.size > 0 && !disposed) scheduleFrame();
    });
  }
  function stopFrames() {
    frameGen++;
    cancelFrame(frameHandle);
    frameHandle = null;
    lastTime = null;
  }

  /** Run `cb(timeMs, dtSeconds, frameIndex)` every animation frame; returns an unsubscribe function. */
  function onFrame(cb) {
    if (disposed) return () => {};
    frameSubs.add(cb);
    if (!frameHandle) scheduleFrame();
    return () => {
      frameSubs.delete(cb);
      if (frameSubs.size === 0) stopFrames();
    };
  }

  // ---- state store ---------------------------------------------------------
  const stateValues = new Map();
  const stateSubs = new Map();
  const state = {
    get: (key, fallback) => (stateValues.has(key) ? stateValues.get(key) : fallback),
    has: (key) => stateValues.has(key),
    set(key, value) {
      const had = stateValues.has(key);
      if (had && Object.is(stateValues.get(key), value)) return;
      stateValues.set(key, value);
      notifyState(key, value);
    },
    delete(key) {
      if (!stateValues.has(key)) return;
      stateValues.delete(key);
      notifyState(key, undefined);
    },
    /** Called on every change of `key` (not immediately); returns an unsubscribe function. */
    subscribe(key, cb) {
      if (!stateSubs.has(key)) stateSubs.set(key, new Set());
      stateSubs.get(key).add(cb);
      return () => stateSubs.get(key)?.delete(cb);
    },
    snapshot: () => Object.fromEntries(stateValues),
  };
  function notifyState(key, value) {
    for (const cb of [...(stateSubs.get(key) || [])]) {
      try {
        cb(value);
      } catch (e) {
        reportError(e, { state: key });
      }
    }
  }

  // ---- persistent storage (namespaced; previews share the vibegraph origin) -
  const memoryStore = new Map();
  const prefix = `vgapp:${name}:`;
  function local() {
    try {
      const ls = globalThis.localStorage;
      return ls && typeof ls.getItem === 'function' ? ls : null;
    } catch {
      return null;
    }
  }
  const storage = {
    get(key, fallback) {
      const ls = local();
      try {
        const raw = ls ? ls.getItem(prefix + key) : memoryStore.has(key) ? memoryStore.get(key) : null;
        return raw === null || raw === undefined ? fallback : JSON.parse(raw);
      } catch {
        return fallback;
      }
    },
    set(key, value) {
      const raw = JSON.stringify(value);
      const ls = local();
      try {
        if (ls) ls.setItem(prefix + key, raw);
        else memoryStore.set(key, raw);
      } catch (e) {
        console.warn(`[vg] could not store "${key}"`, e);
      }
    },
    remove(key) {
      const ls = local();
      try {
        if (ls) ls.removeItem(prefix + key);
        else memoryStore.delete(key);
      } catch {
        /* ignore */
      }
    },
  };

  // ---- audio + user gesture ------------------------------------------------
  let audioCtx = null;
  let audioHasRun = false; // once running, a later 'suspended' is the app's own pause — gestures leave it alone
  let hadGesture = false;
  const gestureCallbacks = [];
  let overlay = null;
  let overlayPromise = null;
  let resolveOverlay = null;

  function audioContext() {
    if (audioCtx) return audioCtx;
    const Ctor = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!Ctor) throw new Error('Web Audio is not supported in this browser');
    audioCtx = new Ctor();
    if (typeof audioCtx.addEventListener === 'function') {
      audioCtx.addEventListener('statechange', () => {
        if (audioCtx && audioCtx.state === 'running') audioHasRun = true;
      });
    }
    // Created after the page already had a gesture (a node that starts audio lazily): resume now,
    // some browsers (Safari) would otherwise keep it suspended.
    if (hadGesture) void unlockAudio();
    return audioCtx;
  }

  /** Resume the shared AudioContext unless it is running or closed ('suspended', iOS 'interrupted'). */
  async function unlockAudio() {
    if (audioCtx && audioCtx.state === 'running') audioHasRun = true;
    if (audioCtx && audioCtx.state !== 'running' && audioCtx.state !== 'closed' && typeof audioCtx.resume === 'function') {
      try {
        await audioCtx.resume();
        if (audioCtx && audioCtx.state === 'running') audioHasRun = true;
      } catch (e) {
        console.warn('[vg] AudioContext.resume() failed', e);
      }
    }
  }

  /**
   * What a user gesture does to audio: start it when the browser's autoplay policy held it back (never
   * ran yet) or the OS interrupted it (iOS). A context the app suspended itself stays suspended.
   */
  function resumeAfterGesture() {
    if (!audioCtx) return;
    if (audioCtx.state === 'running') audioHasRun = true;
    else if (audioCtx.state === 'interrupted' || !audioHasRun) void unlockAudio();
  }

  /**
   * Called on every user activation (the runtime listens on the whole page until dispose, so a later
   * tap also resumes audio the OS interrupted). Runs queued callbacks and removes the overlay.
   */
  function notifyUserGesture() {
    hadGesture = true;
    resumeAfterGesture();
    while (gestureCallbacks.length) {
      const fn = gestureCallbacks.shift();
      try {
        fn();
      } catch (e) {
        reportError(e, { gesture: true });
      }
    }
    if (overlay) {
      overlay.remove();
      overlay = null;
    }
    if (resolveOverlay) {
      const r = resolveOverlay;
      resolveOverlay = null;
      overlayPromise = null;
      r();
    }
  }

  /** Run `fn` on the first user gesture (click/tap/key), or right away if one already happened. */
  function onUserGesture(fn) {
    if (hadGesture) {
      try {
        fn();
      } catch (e) {
        reportError(e, { gesture: true });
      }
    } else gestureCallbacks.push(fn);
  }

  /**
   * Resolve once the page has had a user gesture (needed for sound, speech, fullscreen…).
   * Shows a full-page "click to start" overlay until then. Concurrent calls share one overlay.
   */
  function requireUserGesture(opts = {}) {
    if (hadGesture || (audioCtx && audioCtx.state === 'running')) return Promise.resolve();
    if (!overlayPromise) {
      overlayPromise = new Promise((resolve) => {
        resolveOverlay = resolve;
      });
      if (typeof document !== 'undefined' && document.body) {
        const button = h('button', { class: 'vg-start-overlay__button', type: 'button', onclick: () => notifyUserGesture() }, opts.button || 'Click to start');
        overlay = h(
          'div',
          { class: 'vg-start-overlay', role: 'dialog', 'aria-modal': 'true', 'aria-label': opts.title || name },
          h('div', { class: 'vg-start-overlay__card' }, h('h1', { class: 'vg-start-overlay__title' }, opts.title || document.title || name), opts.text ? h('p', { class: 'vg-start-overlay__text' }, opts.text) : null, button),
        );
        document.body.appendChild(overlay);
        try {
          button.focus();
        } catch {
          /* ignore */
        }
      }
    }
    const pending = overlayPromise;
    return pending.then(() => undefined);
  }

  // Only "activation-triggering" events unlock audio: a touch pointerdown is NOT one (the browser
  // would refuse to resume), the touchend/pointerup/click that follows is.
  const gestureEvents = ['pointerdown', 'pointerup', 'touchend', 'click', 'keydown'];
  function isUserActivation(event) {
    const activation = globalThis.navigator && globalThis.navigator.userActivation;
    if (activation && typeof activation.isActive === 'boolean') return activation.isActive;
    if (!event) return true;
    if (event.type === 'pointerdown') return event.pointerType !== 'touch' && event.pointerType !== 'pen';
    if (event.type === 'pointerup') return event.pointerType === 'touch' || event.pointerType === 'pen';
    if (event.type === 'keydown') return event.key !== 'Escape';
    return true;
  }
  const onAnyGesture = (event) => {
    if (isUserActivation(event)) notifyUserGesture();
  };
  function removeGestureListeners() {
    if (typeof globalThis.removeEventListener !== 'function') return;
    for (const type of gestureEvents) globalThis.removeEventListener(type, onAnyGesture, true);
  }
  if (typeof globalThis.addEventListener === 'function' && typeof document !== 'undefined') {
    for (const type of gestureEvents) globalThis.addEventListener(type, onAnyGesture, true);
  }

  // ---- lifecycle -----------------------------------------------------------
  function dispose() {
    if (disposed) return;
    disposed = true;
    frameSubs.clear();
    stopFrames();
    removeGestureListeners();
    while (disposers.length) {
      try {
        disposers.pop()();
      } catch (e) {
        console.error('[vg] app disposer failed', e);
      }
    }
    if (overlay) overlay.remove();
    overlay = null;
    dismissErrorBanner();
    for (const el of containers.values()) el.remove();
    containers.clear();
    if (audioCtx && typeof audioCtx.close === 'function') audioCtx.close().catch(() => {});
  }

  return {
    name,
    get root() {
      return resolveRoot();
    },
    h,
    mount,
    container,
    onFrame,
    state,
    storage,
    audioContext,
    unlockAudio,
    get audioRunning() {
      return !!audioCtx && audioCtx.state === 'running';
    },
    get hadUserGesture() {
      return hadGesture;
    },
    onUserGesture,
    notifyUserGesture,
    requireUserGesture,
    reportError,
    onError,
    /** Register cleanup to run on app.dispose(). */
    onDispose: (fn) => disposers.push(fn),
    dispose,
  };
}

// ---------------------------------------------------------------------------
// Graphs
// ---------------------------------------------------------------------------

/**
 * Create a dataflow graph.
 * @param {Object} [options]
 * @param {App} [options.app]             shared app services (default: a new createApp())
 * @param {string} [options.name]         graph name, used in messages (default "graph")
 * @param {number} [options.maxDeferred]  deferred (feedback) deliveries per browser task before yielding (default 1000)
 */
export function createGraph(options = {}) {
  const app = options.app || createApp();
  const name = options.name || 'graph';
  const maxDeferred = options.maxDeferred || 1000;

  /** @type {Map<string, any>} */
  const nodes = new Map();
  const order = [];
  const wires = new Map(); // "id\u0000port" -> [{ to, port, slot }]
  const slotCounters = new Map(); // "id\u0000port" (target) -> next slot
  const active = new Set();
  const warned = new Set();
  const outputListeners = new Set();
  const lastOutputs = new Map();
  const graphInputs = [];
  const graphOutputs = [];

  let queue = [];
  let flushScheduled = false;
  let hops = 0;
  let hopResetScheduled = false;
  let loopWarned = false;
  let started = false;
  let disposed = false;

  const key = (id, port) => `${id}\u0000${port}`;

  function warnOnce(tag, message) {
    if (warned.has(tag)) return;
    warned.add(tag);
    console.warn(`[vg] ${message}`);
  }

  function requireNode(id) {
    const node = nodes.get(id);
    if (!node) throw new Error(`vg-runtime (${name}): unknown node "${id}"`);
    return node;
  }

  /** Report the rejection of a promise returned by generated code (async start()/handlers) with its node. */
  function watchAsync(result, context) {
    if (result && typeof result.then === 'function') result.then(undefined, (e) => app.reportError(e, context));
  }

  function handlerFor(node, port) {
    const inputs = node.instance && node.instance.inputs;
    const fn = inputs ? inputs[port] : undefined;
    return typeof fn === 'function' ? fn : null;
  }

  function deliverNow(targetId, port, value, info) {
    if (disposed) return;
    const node = nodes.get(targetId);
    if (!node) return;
    if (active.has(targetId)) {
      defer(targetId, port, value, info);
      return;
    }
    const fn = handlerFor(node, port);
    if (!fn) {
      warnOnce(`h:${targetId}:${port}`, `node "${targetId}" has no input handler for "${port}" — value dropped`);
      return;
    }
    active.add(targetId);
    try {
      watchAsync(fn.call(node.instance.inputs, value, info), { graph: name, node: targetId, port });
    } catch (e) {
      app.reportError(e, { graph: name, node: targetId, port });
    } finally {
      active.delete(targetId);
    }
  }

  function defer(targetId, port, value, info) {
    queue.push([targetId, port, value, info]);
    scheduleFlush();
  }

  function scheduleFlush() {
    if (flushScheduled || disposed) return;
    flushScheduled = true;
    if (hops >= maxDeferred) {
      if (!loopWarned) {
        loopWarned = true;
        console.warn(`[vg] feedback loop in graph "${name}": more than ${maxDeferred} re-entrant deliveries in one task; yielding to keep the page responsive`);
      }
      setTimeout(flush, 0);
    } else queueMicrotask(flush);
  }

  function flush() {
    flushScheduled = false;
    if (disposed) {
      queue = [];
      return;
    }
    const batch = queue;
    queue = [];
    for (const [targetId, port, value, info] of batch) {
      if (disposed) return;
      hops++;
      if (!hopResetScheduled) {
        hopResetScheduled = true;
        setTimeout(() => {
          hops = 0;
          hopResetScheduled = false;
        }, 0);
      }
      deliverNow(targetId, port, value, info);
    }
  }

  function emitFrom(id, port, value, opts = {}) {
    if (disposed) return;
    const node = nodes.get(id);
    if (!node) return;
    const event = opts.replay === false;
    if (!event) node.lastValues.set(port, value);
    const targets = wires.get(key(id, port));
    if (!targets) return;
    for (const wire of [...targets]) deliverNow(wire.to, wire.port, value, { from: id, port, slot: wire.slot, event });
  }

  function makeContext(id, meta) {
    const ctx = {
      id,
      meta,
      app,
      graph: null,
      emit: (port, value, opts) => emitFrom(id, port, value, opts),
      bang: (port) => emitFrom(id, port, BANG, { replay: false }),
      lastValue: (port) => nodes.get(id)?.lastValues.get(port),
      onDispose: (fn) => nodes.get(id)?.disposers.push(fn),
      onFrame: (cb) => {
        const off = app.onFrame((time, dt, frame) => {
          try {
            cb(time, dt, frame);
          } catch (e) {
            app.reportError(e, { graph: name, node: id, phase: 'frame' });
          }
        });
        ctx.onDispose(off);
        return off;
      },
      listen: (target, type, handler, listenerOptions) => {
        const wrapped = function (event) {
          try {
            return typeof handler === 'function' ? handler.call(this, event) : handler.handleEvent(event);
          } catch (e) {
            app.reportError(e, { graph: name, node: id, phase: 'event', event: type });
          }
        };
        target.addEventListener(type, wrapped, listenerOptions);
        const off = () => target.removeEventListener(type, wrapped, listenerOptions);
        ctx.onDispose(off);
        return off;
      },
      error: (err) => app.reportError(err, { graph: name, node: id }),
    };
    return ctx;
  }

  function startNode(node) {
    if (node.started || !node.instance) return;
    node.started = true;
    if (typeof node.instance.start !== 'function') return;
    try {
      watchAsync(node.instance.start(), { graph: name, node: node.id, phase: 'start' });
    } catch (e) {
      app.reportError(e, { graph: name, node: node.id, phase: 'start' });
    }
  }

  const graph = {
    [GRAPH_MARK]: true,
    app,
    name,

    /**
     * Add a node. `factory(ctx)` returns the node instance, or a Graph (then it becomes a subgraph node).
     * `meta` is free-form (type, action, graph…) and is available as ctx.meta.
     */
    add(id, factory, meta = {}) {
      if (typeof id !== 'string' || id === '') throw new Error(`vg-runtime (${name}): node id must be a non-empty string`);
      if (nodes.has(id)) throw new Error(`vg-runtime (${name}): duplicate node id "${id}"`);
      if (typeof factory !== 'function') throw new Error(`vg-runtime (${name}): factory for "${id}" is not a function`);
      const node = { id, meta, instance: null, lastValues: new Map(), disposers: [], started: false };
      nodes.set(id, node);
      order.push(id);
      const ctx = makeContext(id, meta);
      ctx.graph = graph;
      try {
        let instance = factory(ctx);
        if (instance && typeof instance.then === 'function') {
          watchAsync(instance, { graph: name, node: id, phase: 'create' });
          throw new Error(
            `the factory of node "${id}" returned a Promise — node factories must be synchronous: return { inputs, start, dispose } right away and ctx.emit() when async work finishes`,
          );
        }
        if (isGraph(instance)) instance = wrapGraph(instance, ctx);
        node.instance = instance || {};
      } catch (e) {
        node.instance = {};
        app.reportError(e, { graph: name, node: id, phase: 'create' });
      }
      if (factory[GRAPH_INPUT] !== undefined) graphInputs.push({ id, name: factory[GRAPH_INPUT] });
      if (factory[GRAPH_OUTPUT] !== undefined) graphOutputs.push({ id, name: factory[GRAPH_OUTPUT] });
      if (started && !disposed) startNode(node);
      return graph;
    },

    /** Wire output `outPort` of `fromId` to input `inPort` of `toId`. Replays the source's last value. */
    connect(fromId, outPort, toId, inPort) {
      requireNode(fromId);
      const target = requireNode(toId);
      const k = key(fromId, outPort);
      const list = wires.get(k) || [];
      if (list.some((w) => w.to === toId && w.port === inPort)) return graph;
      const tk = key(toId, inPort);
      const slot = slotCounters.get(tk) || 0;
      slotCounters.set(tk, slot + 1);
      const wire = { to: toId, port: inPort, slot };
      list.push(wire);
      wires.set(k, list);
      if (!handlerFor(target, inPort)) {
        warnOnce(`h:${toId}:${inPort}`, `node "${toId}" has no input handler for "${inPort}" (wired from ${fromId}.${outPort})`);
      }
      const source = nodes.get(fromId);
      if (source.lastValues.has(outPort)) {
        deliverNow(toId, inPort, source.lastValues.get(outPort), { from: fromId, port: outPort, slot, event: false });
      }
      return graph;
    },

    /** Remove one wire; returns true when it existed. */
    disconnect(fromId, outPort, toId, inPort) {
      const list = wires.get(key(fromId, outPort));
      if (!list) return false;
      const i = list.findIndex((w) => w.to === toId && w.port === inPort);
      if (i < 0) return false;
      list.splice(i, 1);
      return true;
    },

    /** Deliver a value straight into a node input (from outside the graph). */
    send(toId, inPort, value, opts = {}) {
      requireNode(toId);
      deliverNow(toId, inPort, value, { from: null, port: null, slot: -1, event: !!opts.event });
      return graph;
    },

    /** Last value emitted on a node's output port (undefined when none / only events). */
    lastValue: (id, port) => nodes.get(id)?.lastValues.get(port),

    nodeIds: () => [...order],

    /** Call every node's start() once, in add order. */
    start() {
      if (started || disposed) return graph;
      started = true;
      for (const id of [...order]) startNode(nodes.get(id));
      return graph;
    },

    /** Dispose every node (reverse add order), drop wires and pending deliveries. Idempotent. */
    dispose() {
      if (disposed) return;
      disposed = true;
      queue = [];
      for (const id of [...order].reverse()) {
        const node = nodes.get(id);
        if (node.instance && typeof node.instance.dispose === 'function') {
          try {
            node.instance.dispose();
          } catch (e) {
            app.reportError(e, { graph: name, node: id, phase: 'dispose' });
          }
        }
        while (node.disposers.length) {
          try {
            node.disposers.pop()();
          } catch (e) {
            app.reportError(e, { graph: name, node: id, phase: 'dispose' });
          }
        }
      }
      wires.clear();
      outputListeners.clear();
    },

    get started() {
      return started;
    },
    get disposed() {
      return disposed;
    },

    /** The graph's call interface: graph-input / graph-output port names in add order. */
    get interface() {
      return { inputs: graphInputs.map((g) => g.name), outputs: graphOutputs.map((g) => g.name) };
    },

    /** Feed a value into the graph-input node(s) named `inputName`; returns how many received it. */
    input(inputName, value, info = {}) {
      let n = 0;
      for (const gi of graphInputs) {
        if (gi.name !== inputName) continue;
        n++;
        deliverNow(gi.id, inputName, value, { from: null, port: null, slot: -1, event: !!info.event });
      }
      return n;
    },

    /** Listen to graph-output values: cb(name, value, info). Replays the last value of each output. */
    onOutput(cb) {
      outputListeners.add(cb);
      for (const [outName, [value, info]] of lastOutputs) cb(outName, value, info);
      return () => outputListeners.delete(cb);
    },

    /** @internal used by graphOutput nodes */
    _output(outName, value, info) {
      if (!info.event) lastOutputs.set(outName, [value, info]);
      for (const cb of [...outputListeners]) cb(outName, value, info);
    },
  };
  return graph;
}

function isGraph(value) {
  return !!value && typeof value === 'object' && value[GRAPH_MARK] === true;
}

/** Turn an inner graph into a node instance of the parent (inputs → graph inputs, outputs → emits). */
function wrapGraph(inner, ctx) {
  const off = inner.onOutput((outName, value, info) => ctx.emit(outName, value, { replay: !info.event }));
  const inputs = {};
  for (const inName of inner.interface.inputs) {
    inputs[inName] = (value, info = {}) => inner.input(inName, value, info);
  }
  return {
    inputs,
    start: () => inner.start(),
    dispose: () => {
      off();
      inner.dispose();
    },
  };
}

/**
 * Explicitly wrap a graph factory `({ app }) => graph` as a node factory. (Graph factories also
 * work directly in graph.add(); this wrapper just makes the intent obvious in generated wiring.)
 */
export function subgraph(graphFactory) {
  return (ctx) => {
    const inner = graphFactory(ctx);
    if (!isGraph(inner)) throw new Error('subgraph(): the factory did not return a graph');
    return wrapGraph(inner, ctx);
  };
}

/** Node factory for a `graph-input` node: values fed to the graph's input `name` leave on port `name`. */
export function graphInput(portName = 'in') {
  const factory = (ctx) => ({
    inputs: { [portName]: (value, info = {}) => ctx.emit(portName, value, { replay: !info.event }) },
  });
  factory[GRAPH_INPUT] = portName;
  return factory;
}

/** Node factory for a `graph-output` node: values arriving on input `name` become the graph's output `name`. */
export function graphOutput(portName = 'out') {
  const factory = (ctx) => ({
    inputs: { [portName]: (value, info = {}) => ctx.graph._output(portName, value, info) },
  });
  factory[GRAPH_OUTPUT] = portName;
  return factory;
}
