/**
 * *(M7, spec §13.6 item 1)* The UI's base path. Locally the UI is served at `/`; in the cloud the gateway
 * serves it at `/<login>/<slug>/` and the project's API, WebSockets and preview redirects live under that
 * prefix. Every request the UI makes is built from {@link appBase} — there is no `<base>` element, and no
 * module outside `api/client.ts` and this file spells `/api`, `/ws` or `/preview` itself
 * (`api/paths.test.ts` fails on such a literal).
 */

/** The subset of `window.location` the URL helpers need. */
export interface LocationLike {
  pathname?: string;
  protocol?: string;
  host?: string;
}

/** Prefix of the project API (under the base). */
export const API_PREFIX = '/api';
/** The UI WebSocket (under the base); terminals are `${WS_PATH}/terminal/<id>`. */
export const WS_PATH = '/ws';
/** Old-style preview links (the server answers them with a redirect to the preview origin). */
export const PREVIEW_PATH = '/preview/';

const currentLocation = (): LocationLike | undefined => (typeof window === 'undefined' ? undefined : window.location);

/**
 * The page's directory path without its trailing slash: `/` and `/index.html` → `''` (local mode),
 * `/skmp/my-synth/` → `/skmp/my-synth`. Percent-encoding is kept as the browser reports it.
 */
export function appBase(loc: LocationLike | undefined = currentLocation()): string {
  const path = typeof loc?.pathname === 'string' ? loc.pathname : '';
  const dir = path.slice(0, path.lastIndexOf('/') + 1);
  return dir.replace(/\/+$/, '');
}

/** `path` (root-relative, e.g. "/api/project") under the page's base. */
export function appUrl(path: string, loc: LocationLike | undefined = currentLocation()): string {
  return `${appBase(loc)}${path}`;
}

/** `ws://host` for http pages, `wss://host` for https pages. */
export function wsOrigin(loc: LocationLike | undefined = currentLocation()): string {
  return `${loc?.protocol === 'https:' ? 'wss' : 'ws'}://${loc?.host ?? ''}`;
}

/** Where previews are when the server has not said yet (`<base>/preview/`; the server redirects it). */
export function fallbackPreviewBase(loc: LocationLike | undefined = currentLocation()): string {
  return appUrl(PREVIEW_PATH, loc);
}
