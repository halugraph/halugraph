/**
 * *(mobile first, spec §13.6)* The browser's Back takes away what is on top (a dialog, a sheet, then the open screen) instead
 * of leaving the page: what a phone user expects, in the dashboard and in the editor. Each such layer has one history entry
 * with the page's own URL (`history.state.hlgDepth`), made by the tap that opened it, so a browser that skips entries nobody
 * asked for keeps it. A layer closed another way takes its entry along. A layer that must not close now (a request runs)
 * stays, and its entry comes back.
 *
 * The entries follow the layers one task later: a dialog that replaces a menu keeps the menu's entry.
 *
 * What a frame of the page does with its own history (the app in the Preview) lies in the same list, and going back over it would
 * take the app back too. So while the page has a frame, the entry of a layer that closed another way stays: the next layer takes
 * it, and a Back that finds nobody there goes on. Pure: the caller hands in its window.
 */

const DEPTH = 'hlgDepth';

/** What the stack needs of a window. */
export interface BackWindow {
  /** How many frames the page has. */
  readonly length: number;
  history: { readonly state: unknown; pushState(state: unknown, unused: string): void; go(delta: number): void };
  addEventListener(type: 'popstate', listener: () => void): void;
  setTimeout(run: () => void, ms: number): number;
  clearTimeout(id: number | undefined): void;
}

export interface BackStack {
  /** A layer opened; its close is read when Back is pressed (undefined: not now). Returns "it closed". */
  add(close: () => (() => void) | undefined): () => void;
  /** Drop the entries that a reload or a return to the page left without a layer. */
  start(): void;
}

/** How long a `history.go` may take before it counts as lost. */
const GO_TIMEOUT_MS = 1000;

export function createBackStack(win: BackWindow): BackStack {
  const layers: { close: () => (() => void) | undefined }[] = [];
  let going = false;
  /** The depth last seen: tells Back from Forward. */
  let at = 0;
  let lost: number | undefined;
  let timer: number | undefined;
  let listening = false;

  const state = (): Record<string, unknown> => {
    const s: unknown = win.history.state;
    return typeof s === 'object' && s !== null ? (s as Record<string, unknown>) : {};
  };
  const depth = (): number => {
    const d = state()[DEPTH];
    return typeof d === 'number' && d > 0 ? d : 0;
  };
  const arrived = () => {
    going = false;
    win.clearTimeout(lost);
  };
  const sync = () => {
    if (going) return;
    const now = depth();
    for (let d = now + 1; d <= layers.length; d++) win.history.pushState({ ...state(), [DEPTH]: d }, '');
    at = Math.max(now, layers.length);
    if (now > layers.length && win.length === 0) {
      going = true;
      lost = win.setTimeout(arrived, GO_TIMEOUT_MS);
      win.history.go(layers.length - now);
    }
  };
  const later = () => {
    win.clearTimeout(timer);
    timer = win.setTimeout(sync, 0);
  };
  const onPopState = () => {
    const from = at;
    at = depth();
    if (going) arrived();
    else if (from > layers.length && at < from && at >= layers.length) {
      // the entry of a layer that is gone: on to where this Back leads without it
      win.history.go(layers.length - 1 - at);
      return;
    }
    else {
      for (const layer of layers.slice(depth()).reverse()) {
        const close = layer.close();
        if (!close) break;
        close();
      }
    }
    later();
  };
  const listen = () => {
    if (listening) return;
    listening = true;
    win.addEventListener('popstate', onPopState);
  };

  return {
    start() {
      listen();
      later();
    },
    add(close) {
      listen();
      const layer = { close };
      layers.push(layer);
      later();
      return () => {
        layers.splice(layers.indexOf(layer), 1);
        later();
      };
    },
  };
}
