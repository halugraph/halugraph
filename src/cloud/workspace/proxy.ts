/**
 * The supervisor's proxy (spec §13.1): `/p/<slug>/…` → the project server on `127.0.0.1:<port>` and
 * `/pv/<slug>/…` → its preview listener, with `Host: 127.0.0.1:<port>`. HTTP bodies stream both ways (never
 * buffered); WebSocket upgrades are piped byte for byte after the upstream's 101. The workspace key header and
 * hop-by-hop headers are never forwarded. An aborted client aborts upstream, and the other way round.
 *
 * The gateway applies the request / response policies (spec §13.6) on its side; this proxy only routes.
 */
import http, { type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { WORKSPACE_KEY_HEADER } from './protocol';

const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'http2-settings']);

/** Forwarded request headers: everything but hop-by-hop headers (and those `Connection` names) and the key. */
export function forwardHeaders(headers: IncomingHttpHeaders, port: number, upgrade = false): Record<string, string | string[]> {
  const named = new Set(
    String(headers.connection ?? '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
  const out: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (v === undefined) continue;
    const name = k.toLowerCase();
    if (name === 'host' || name === WORKSPACE_KEY_HEADER || HOP_BY_HOP.has(name) || named.has(name)) continue;
    out[name] = v;
  }
  out.host = `127.0.0.1:${port}`;
  if (upgrade) {
    out.connection = 'Upgrade';
    out.upgrade = String(headers.upgrade ?? 'websocket');
  }
  return out;
}

function responseHeaders(headers: IncomingHttpHeaders): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(headers)) if (v !== undefined && !HOP_BY_HOP.has(k.toLowerCase())) out[k] = v;
  return out;
}

const agent = new http.Agent({ keepAlive: true, maxSockets: 128, maxFreeSockets: 16, timeout: 120_000 });

function sendGatewayError(res: ServerResponse, status: number, error: string): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const body = JSON.stringify({ error });
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body), 'cache-control': 'no-store' });
  res.end(body);
}

/** Proxy one HTTP request to `127.0.0.1:<port><path>`. */
export function proxyHttp(req: IncomingMessage, res: ServerResponse, port: number, path: string): void {
  const upstream = http.request({ host: '127.0.0.1', port, method: req.method, path, headers: forwardHeaders(req.headers, port), agent });
  let done = false;
  upstream.on('response', (ur) => {
    res.writeHead(ur.statusCode ?? 502, ur.statusMessage, responseHeaders(ur.headers));
    ur.pipe(res);
    ur.on('error', () => res.destroy());
    ur.on('aborted', () => res.destroy());
    ur.on('end', () => (done = true));
  });
  upstream.on('error', () => {
    if (!done) sendGatewayError(res, 502, 'the project server cannot be reached');
  });
  // the client went away before the answer ended → abort upstream (and its work)
  res.on('close', () => {
    if (!res.writableFinished) upstream.destroy();
  });
  req.on('error', () => upstream.destroy());
  req.pipe(upstream);
}

function writeRaw(socket: Duplex, status: number, reason: string, body: string): void {
  if (socket.destroyed) return;
  socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
}

/** Proxy a WebSocket upgrade to `127.0.0.1:<port><path>` and pipe the two sockets. */
export function proxyUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, port: number, path: string): void {
  socket.on('error', () => socket.destroy());
  const upstream = http.request({ host: '127.0.0.1', port, method: req.method ?? 'GET', path, headers: forwardHeaders(req.headers, port, true), agent: false });
  upstream.on('upgrade', (ur, usock, uhead) => {
    const lines = [`HTTP/1.1 ${ur.statusCode ?? 101} ${ur.statusMessage ?? 'Switching Protocols'}`];
    for (let i = 0; i < ur.rawHeaders.length; i += 2) lines.push(`${ur.rawHeaders[i]}: ${ur.rawHeaders[i + 1]}`);
    socket.write(`${lines.join('\r\n')}\r\n\r\n`);
    if (uhead.length) socket.write(uhead);
    if (head.length) usock.write(head);
    usock.on('error', () => socket.destroy());
    socket.on('error', () => usock.destroy());
    usock.on('close', () => socket.destroy());
    socket.on('close', () => usock.destroy());
    usock.pipe(socket);
    socket.pipe(usock);
  });
  upstream.on('response', (ur) => {
    // the upstream refused the upgrade: pass its answer on, then close
    const lines = [`HTTP/1.1 ${ur.statusCode ?? 502} ${ur.statusMessage ?? ''}`];
    for (let i = 0; i < ur.rawHeaders.length; i += 2) {
      const name = ur.rawHeaders[i].toLowerCase();
      if (!HOP_BY_HOP.has(name)) lines.push(`${ur.rawHeaders[i]}: ${ur.rawHeaders[i + 1]}`);
    }
    lines.push('Connection: close');
    socket.write(`${lines.join('\r\n')}\r\n\r\n`);
    ur.pipe(socket);
    ur.on('error', () => socket.destroy());
  });
  upstream.on('error', () => writeRaw(socket, 502, 'Bad Gateway', JSON.stringify({ error: 'the project server cannot be reached' })));
  socket.on('close', () => upstream.destroy());
  upstream.end();
}

export { writeRaw as writeRawResponse };
