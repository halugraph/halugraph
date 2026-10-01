/**
 * The per-launch terminal token (spec §11 Security): the server embeds it in the UI's index.html as
 * `<meta name="vibegraph-terminal-token" content="…">`; REST terminal routes get it as the
 * `x-vibegraph-terminal-token` header (api/client.ts), the terminal WebSocket as `?token=`.
 *
 * A restarted server has a new token while an open page keeps the old one: on a 403 the api client reads
 * the page again (`tokenFromHtml`) and puts the fresh token into this document (`setTerminalToken`).
 */
import { TERMINAL_TOKEN_META } from '../../shared/api';

/** The token from the page's `<meta>` tag; null when there is none (a saved page, an old server, tests). */
export function readTerminalToken(doc: Document | undefined = typeof document === 'undefined' ? undefined : document): string | null {
  if (!doc) return null;
  const meta = doc.querySelector(`meta[name="${TERMINAL_TOKEN_META}"]`);
  const value = meta?.getAttribute('content')?.trim() ?? '';
  return value === '' ? null : value;
}

/** `ws(s)://<host>/ws/terminal/<id>?token=<token>` (no token query without a token). */
export function terminalSocketUrl(id: string, token: string | null, loc: { protocol: string; host: string } = window.location): string {
  const base = `${loc.protocol === 'https:' ? 'wss' : 'ws'}://${loc.host}/ws/terminal/${encodeURIComponent(id)}`;
  return token ? `${base}?token=${encodeURIComponent(token)}` : base;
}

/** The token of an HTML page (the server's index.html), or null. */
export function tokenFromHtml(html: string): string | null {
  if (typeof DOMParser === 'undefined') return null;
  return readTerminalToken(new DOMParser().parseFromString(html, 'text/html'));
}

/** Put `token` into the page's meta tag (created when missing), so later requests and sockets use it. */
export function setTerminalToken(token: string, doc: Document = document): void {
  let meta = doc.querySelector(`meta[name="${TERMINAL_TOKEN_META}"]`);
  if (!meta) {
    meta = doc.createElement('meta');
    meta.setAttribute('name', TERMINAL_TOKEN_META);
    doc.head.appendChild(meta);
  }
  meta.setAttribute('content', token);
}
