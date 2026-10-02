/**
 * *(M7, spec §13.7 Preview access — The Preview frame; §13.6 item 4)* The Preview frame on a hosted page.
 *
 * Previews open only for their owner: a preview host serves a build only with the gateway's preview access cookie,
 * which a **hand-off** through the main site sets (start on the preview host → `/_/preview-handoff` on the main
 * site → the callback `/_/preview-auth` on the preview host). The frame's `src` is the **plain preview URL** from the
 * first render, so the hand-off runs inside the frame by itself — in the same-site setup (ornio) it always
 * completes there.
 *
 * In a cross-site setup the frame may not carry the main session to the hand-off: it then rests on the main site's
 * hand-off page (the 401 frame page), which is same-origin with this UI page — the sandbox has `allow-same-origin`,
 * so the frame's URL is readable. The panel then runs the **completion**: it reads `id`, `h` and `r` from that URL
 * ({@link handoffFromFrame}), posts them to `POST /_/api/preview-handoff`, checks that the answer's `url` is the
 * callback on the frame's own preview origin, and points the frame there. The token in `url` is bound to the state
 * cookie in the frame's own cookie partition, so it opens nothing anywhere else.
 *
 * Rules ({@link useHostedFrame}):
 * - `src` is held per `frameKey` (one frame mount): a re-render never changes it, so a running app never reloads;
 * - `src` is always on the preview host — the plain URL, or the callback of a completion — never on the page's own
 *   origin (the frame's `allow` list applies to the origin of `src`, and a main-site page in a frame with
 *   `allow-scripts allow-same-origin` could lift the sandbox);
 * - at most one completion per frame mount; a second rest on the hand-off page leaves the frame page (with its
 *   "Open in a new tab") as it is;
 * - the hand-off page's load is not the build's: the state is `opening` until a page of the preview host loads.
 *
 * Local mode (no `hosted`) is unchanged: the plain URL, and no call ever. The workspace-local preview address that a
 * hosted project server publishes for its agent is never read here (a test scans `src/ui` and `src/dashboard`).
 */
import { useRef, useState } from 'react';
import { PREVIEW_CALLBACK_PATH, PREVIEW_HANDOFF_PATH, type CloudPreviewHandoffRequest, type CloudPreviewHandoffResponse } from '../../../shared/cloudApi';
import { PREVIEW_ID_RE } from '../../../shared/cloudNames';
import { cloudApi, PreviewHandoffError } from '../../cloud/client';

/**
 * - `loading`: the frame has not loaded yet;
 * - `opening`: it rests on the hand-off page and the completion runs (or the callback it pointed to is loading);
 * - `loaded`: a page loaded that is not the hand-off page (the build, or a page of the preview host);
 * - `failed`: the completion could not help (refused, a malformed answer, a second rest on the hand-off page): the
 *   frame page stays, with its "Open in a new tab";
 * - `signed-out`: the completion answered 401 — the cloud session ended (`SessionDialog` says so);
 * - `moved`: 404 — no project of this user has that preview id any more (rotated): reload the page;
 * - `rate-limited`: 429 — too many hand-offs this minute.
 */
export type HostedFrameState = 'loading' | 'opening' | 'loaded' | 'failed' | 'signed-out' | 'moved' | 'rate-limited';

/** What the panel says over the frame (spec §13.7 The Preview frame). */
export const HOSTED_FRAME_TEXT = {
  opening: 'Opening the preview…',
  moved: 'This preview’s address changed — reload the page',
  'rate-limited': 'Too many preview sign-ins — wait a minute, then reload',
} as const;

/** The part of an `<iframe>` the hook reads: `contentWindow.location.href` (throws for a cross-origin frame). */
export interface FrameLike {
  readonly contentWindow: { readonly location: { readonly href: string } } | null;
}

/** The completion call (default: `cloudApi.previewHandoff`). */
export type PreviewHandoffCall = (req: CloudPreviewHandoffRequest) => Promise<CloudPreviewHandoffResponse>;

const STATE_HASH_RE = /^[A-Za-z0-9_-]{43}$/;
/** Where a frame that is not on a preview host goes instead (nothing). */
const NOTHING = 'about:blank';

const pageOrigin = (): string => (typeof window !== 'undefined' ? window.location.origin : '');

function parseUrl(raw: string, base?: string): URL | null {
  try {
    return new URL(raw, base);
  } catch {
    return null;
  }
}

const isHttp = (u: URL): boolean => u.protocol === 'http:' || u.protocol === 'https:';

/** The value of `name` when it appears exactly once (a repeated parameter is refused, spec §13.7 `r`). */
function once(params: URLSearchParams, name: string): string | null {
  const all = params.getAll(name);
  return all.length === 1 ? all[0] : null;
}

/** The preview id of a preview origin `https://<preview-id>.<preview_domain>` (its first label), or null. */
function previewIdOf(origin: string): string | null {
  const u = parseUrl(origin);
  if (!u || !isHttp(u)) return null;
  const label = u.hostname.split('.')[0];
  return u.hostname.includes('.') && PREVIEW_ID_RE.test(label) ? label : null;
}

/**
 * The hand-off parameters when the frame rests on the main site's hand-off page for its own preview, else null:
 * `location` is on the page's origin at exactly `/_/preview-handoff`, each of `id`, `h` and `r` appears once, `id` is
 * the preview id of `expectedPreviewOrigin` (the plain URL's origin), `h` is 43 base64url characters and `r` a path.
 * The gateway checks them all again; this only keeps the UI from asking for anything else.
 */
export function handoffFromFrame(location: string | { readonly href: string }, expectedPreviewOrigin: string, page: string = pageOrigin()): CloudPreviewHandoffRequest | null {
  const href = typeof location === 'string' ? location : location.href;
  const u = parseUrl(href);
  if (!u || !isHttp(u) || u.origin !== page || u.pathname !== PREVIEW_HANDOFF_PATH) return null;
  const id = once(u.searchParams, 'id');
  const h = once(u.searchParams, 'h');
  const r = once(u.searchParams, 'r');
  if (id === null || h === null || r === null) return null;
  if (!PREVIEW_ID_RE.test(id) || id !== previewIdOf(expectedPreviewOrigin)) return null;
  if (!STATE_HASH_RE.test(h)) return null;
  if (!r.startsWith('/') || r.startsWith('//')) return null;
  return { id, h, r };
}

/** The completion's `url` when it is the callback on the frame's own preview origin (http(s), no credentials). */
function callbackOf(raw: unknown, previewOrigin: string): string | null {
  if (typeof raw !== 'string') return null;
  const u = parseUrl(raw);
  if (!u || !isHttp(u) || u.origin !== previewOrigin || u.username !== '' || u.password !== '') return null;
  return u.pathname === PREVIEW_CALLBACK_PATH ? u.href : null;
}

function refusalState(e: unknown): HostedFrameState {
  if (!(e instanceof PreviewHandoffError)) return 'failed';
  if (e.reason === 'signed-out') return 'signed-out';
  if (e.reason === 'not-found') return 'moved';
  if (e.reason === 'rate-limited') return 'rate-limited';
  return 'failed';
}

/** One frame mount: what its `src` is and how far it got. `id` tells mounts apart (a key may come back). */
interface Mount {
  id: number;
  key: string;
  /** The origin of the plain URL (the frame's preview host), '' when it is not framed. */
  previewOrigin: string;
  src: string;
  state: HostedFrameState;
}

let mountIds = 0;
/** The completion's refusals the panel says (a later rest on the hand-off page keeps them). */
const REFUSALS: ReadonlySet<HostedFrameState> = new Set(['signed-out', 'moved', 'rate-limited']);

function freshMount(key: string, url: string, hosted: boolean, page: string): Mount {
  const id = ++mountIds;
  if (!hosted) return { id, key, previewOrigin: '', src: url, state: 'loading' };
  const u = parseUrl(url);
  // hosted: only a preview host is ever framed — never the page's own origin, never anything but http(s)
  if (!u || !isHttp(u) || u.origin === page) return { id, key, previewOrigin: '', src: NOTHING, state: 'failed' };
  return { id, key, previewOrigin: u.origin, src: url, state: 'loading' };
}

let testHandoff: PreviewHandoffCall | null = null;
/** Tests: the completion call every {@link useHostedFrame} uses when it is given none (null = the real one). */
export function setPreviewHandoffForTests(fn: PreviewHandoffCall | null): void {
  testHandoff = fn;
}

export interface HostedFrameOptions {
  /** The page runs behind the gateway (`useHostedPage`). False: the plain URL and no call, ever. */
  hosted: boolean;
  /** One frame mount: a new key starts again at the plain URL, with one completion allowed. */
  frameKey: string;
  /** The completion call (tests); default `cloudApi.previewHandoff` (a 401 there ends the cloud session). */
  handoff?: PreviewHandoffCall;
}

export interface HostedFrame {
  /** The frame's `src`: the plain URL, or the callback of this mount's completion. */
  src: string;
  /** Call it from the frame's `load` event with the frame element. */
  onLoad: (frame: FrameLike | null) => void;
  state: HostedFrameState;
}

/** The Preview frame's `src` and state for the plain preview `url` (see the module comment). */
export function useHostedFrame(url: string, { hosted, frameKey, handoff }: HostedFrameOptions): HostedFrame {
  const page = pageOrigin();
  const [held, setHeld] = useState<Mount>(() => freshMount(frameKey, url, hosted, page));
  // the mount whose one completion has started (a ref: two loads may come before React renders again)
  const completing = useRef<number | null>(null);
  let mount = held;
  if (held.key !== frameKey) {
    // a new frame mount: the plain URL from this very render on (setState during render: React re-renders at once)
    mount = freshMount(frameKey, url, hosted, page);
    setHeld(mount);
  }

  /** Change mount `id` (never another one: an answer for an unmounted frame is dropped). */
  const update = (id: number, patch: Partial<Pick<Mount, 'src' | 'state'>>) =>
    setHeld((m) => (m.id !== id || ((patch.src ?? m.src) === m.src && (patch.state ?? m.state) === m.state) ? m : { ...m, ...patch }));

  const onLoad = (frame: FrameLike | null) => {
    const { id, previewOrigin } = mount;
    if (!hosted) {
      update(id, { state: 'loaded' });
      return;
    }
    if (previewOrigin === '') return; // nothing is framed (not a preview host)
    let href: string | null = null;
    try {
      href = frame?.contentWindow?.location.href ?? null;
    } catch {
      href = null; // a page of the preview host (cross-origin): the build, or one of the gateway's pages there
    }
    const req = href === null ? null : handoffFromFrame(href, previewOrigin, page);
    if (!req) {
      update(id, { state: 'loaded' });
      return;
    }
    // at most one completion per mount: a second rest on the hand-off page leaves the frame page as it is (a refusal
    // already said stays said)
    if (completing.current === id) {
      setHeld((m) => (m.id !== id || m.state === 'failed' || REFUSALS.has(m.state) ? m : { ...m, state: 'failed' }));
      return;
    }
    completing.current = id;
    update(id, { state: 'opening' });
    const call = handoff ?? testHandoff ?? cloudApi.previewHandoff;
    let answer: Promise<CloudPreviewHandoffResponse>;
    try {
      answer = call(req);
    } catch (e) {
      answer = Promise.reject(e);
    }
    answer.then(
      (res) => {
        const target = callbackOf((res as { url?: unknown } | null | undefined)?.url, previewOrigin);
        update(id, target === null ? { state: 'failed' } : { src: target, state: 'opening' });
      },
      (e: unknown) => update(id, { state: refusalState(e) }),
    );
  };

  return { src: mount.src, onLoad, state: mount.state };
}
