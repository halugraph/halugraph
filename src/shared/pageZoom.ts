/**
 * *(mobile first, spec §13.6)* The phone form does not zoom as a page: no pinch, no double tap, and no jump into a text field.
 * **Allow zoom** (off by default; one choice per browser and origin, `halugraph.zoom.v1` = `1`) gives it back. Shared by the
 * dashboard and the editor. The graph, a picture and the sketch pad keep their own zoom: the events still reach them. The
 * browser's zoom with the keyboard or the wheel, and the phone's text size, are never touched. Pure: the caller hands in its
 * window and storage.
 */

export const ALLOW_ZOOM_KEY = 'halugraph.zoom.v1';

/** The setting's words, the same in the dashboard and in the editor. */
export const ALLOW_ZOOM_TEXT = {
  title: 'Allow zoom',
  help: 'With two fingers you can zoom the whole page of the phone layout. The graph and pictures always zoom.',
} as const;

interface ZoomStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** The stored choice; no where the storage is blocked (reading it from the window can throw, so it comes as a function). */
export function readAllowZoom(storage: () => ZoomStorage | null): boolean {
  try {
    return storage()?.getItem(ALLOW_ZOOM_KEY) === '1';
  } catch {
    return false;
  }
}

/** Remember the choice; false where it cannot be stored (it then holds for this page only). */
export function storeAllowZoom(on: boolean, storage: () => ZoomStorage | null): boolean {
  try {
    const s = storage();
    if (!s) return false;
    if (on) s.setItem(ALLOW_ZOOM_KEY, '1');
    else s.removeItem(ALLOW_ZOOM_KEY);
    return true;
  } catch {
    return false;
  }
}

/** Whether a `storage` event (another tab of the origin) can have changed the choice; a null key: all was cleared. */
export const changesAllowZoom = (e: { key: string | null }): boolean => e.key === null || e.key === ALLOW_ZOOM_KEY;

/** What {@link lockZoom} hears: a touch that moves, or Safari's own pinch. */
interface ZoomEvent {
  readonly cancelable: boolean;
  readonly touches?: { readonly length: number };
  preventDefault(): void;
}

export interface ZoomDocument {
  documentElement: { style: { touchAction: string } };
  querySelector(selector: string): { getAttribute(name: string): string | null; setAttribute(name: string, value: string): void } | null;
  addEventListener(type: string, listener: (e: ZoomEvent) => void, options: { passive: boolean }): void;
  removeEventListener(type: string, listener: (e: ZoomEvent) => void): void;
}

const NO_ZOOM = 'maximum-scale=1, user-scalable=no';

/**
 * No zoom of the page until the returned function is called. Three ways, for each browser knows only some: `touch-action`
 * on the root element (what is inside can only allow less), the viewport attributes (Android; Safari then also leaves a small
 * text field alone), and cancelling Safari's pinch.
 */
export function lockZoom(doc: ZoomDocument): () => void {
  const style = doc.documentElement.style;
  const before = style.touchAction;
  style.touchAction = 'pan-x pan-y';
  const meta = doc.querySelector('meta[name="viewport"]');
  const content = meta?.getAttribute('content') ?? '';
  meta?.setAttribute('content', content === '' ? NO_ZOOM : `${content}, ${NO_ZOOM}`);
  const cancel = (e: ZoomEvent) => {
    if (e.cancelable && (!e.touches || e.touches.length > 1)) e.preventDefault();
  };
  const heard = ['gesturestart', 'gesturechange', 'touchmove'];
  for (const type of heard) doc.addEventListener(type, cancel, { passive: false });
  return () => {
    style.touchAction = before;
    // only its own part: something else may have added to the tag meanwhile
    meta?.setAttribute('content', (meta.getAttribute('content') ?? '').replace(content === '' ? NO_ZOOM : `, ${NO_ZOOM}`, ''));
    for (const type of heard) doc.removeEventListener(type, cancel);
  };
}
