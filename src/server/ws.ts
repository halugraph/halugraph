/**
 * WebSocket push channel (spec §5.4): `ws://<host>:<port>/ws`, server → UI only.
 *
 *  - A new client receives `{type:'state'}` at once.
 *  - `scheduleState()` coalesces state broadcasts: the first call after a quiet period is sent on the
 *    next macrotask (so changes made in the same tick merge), later ones at most once per 50 ms; the
 *    state is built when it is sent, so the last broadcast always carries the latest state.
 *  - `broadcast(msg)` sends `files` / `notification` / `saved` / `compile` messages immediately.
 *  - Heartbeat: every 30 s each client is pinged; one that did not answer the previous ping is dropped.
 *  - Upgrades are checked like HTTP requests (Host / Origin, see security.ts); other paths → 404, except
 *    `/ws/terminal/*`, which terminal/routes.ts answers (M5, spec §11), and *(M6)* `/mcp` (`MCP_PATH`),
 *    which the MCP endpoint answers (mcp/endpoint.ts, spec §6.5).
 *  - Messages from clients are ignored.
 */
import type http from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import { MCP_PATH, type WsMessage } from '../shared/api';
import type { ServerState } from '../shared/types';
import { checkUpgrade, type SecurityOptions } from './security';

export const WS_PATH = '/ws';
export const STATE_COALESCE_MS = 50;
export const HEARTBEAT_MS = 30_000;

export interface WsHubOptions {
  /** Builds the current ServerState (called when a state message is sent). */
  getState: () => ServerState;
  /** Host / Origin rules for upgrades (default: loopback names, any port). */
  security?: SecurityOptions;
  /** Minimum gap between two state broadcasts (default 50 ms). */
  coalesceMs?: number;
  /** Ping interval (default 30 s). */
  heartbeatMs?: number;
}

export interface WsHub {
  /** Send a message to every connected client now. */
  broadcast(msg: WsMessage): void;
  /** Request a (coalesced) state broadcast. */
  scheduleState(): void;
  readonly clientCount: number;
  /** Disconnect everyone and stop accepting upgrades. Idempotent. */
  close(): Promise<void>;
}

function reject(socket: Duplex, status: number, text: string): void {
  socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

/** Attach the `/ws` endpoint to an HTTP server. */
export function attachWebSocket(server: http.Server, opts: WsHubOptions): WsHub {
  const security: SecurityOptions = opts.security ?? { host: '127.0.0.1', port: () => null };
  const coalesceMs = opts.coalesceMs ?? STATE_COALESCE_MS;
  const wss = new WebSocketServer({ noServer: true, clientTracking: true, maxPayload: 64 * 1024 });
  const alive = new WeakMap<WebSocket, boolean>();
  let stateTimer: NodeJS.Timeout | null = null;
  let lastStateAt = 0;
  let closed = false;

  const send = (ws: WebSocket, data: string) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(data, () => undefined);
  };

  const sendState = () => {
    stateTimer = null;
    lastStateAt = Date.now();
    if (closed || wss.clients.size === 0) return;
    const data = JSON.stringify({ type: 'state', state: opts.getState() } satisfies WsMessage);
    for (const ws of wss.clients) send(ws, data);
  };

  const onUpgrade = (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
    const pathname = (req.url ?? '').split('?')[0];
    if (pathname.startsWith('/ws/terminal/')) return; // terminal sessions: answered by terminal/routes.ts (spec §11)
    if (pathname === MCP_PATH) return; // the MCP endpoint: answered by mcp/endpoint.ts (spec §6.5)
    if (pathname !== WS_PATH) return reject(socket, 404, 'Not Found');
    if (closed) return reject(socket, 503, 'Service Unavailable');
    const rejection = checkUpgrade(req, security);
    if (rejection) return reject(socket, rejection.status, 'Forbidden');
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  };
  server.on('upgrade', onUpgrade);

  wss.on('connection', (ws: WebSocket) => {
    alive.set(ws, true);
    ws.on('pong', () => alive.set(ws, true));
    ws.on('error', () => undefined);
    ws.on('message', () => undefined);
    send(ws, JSON.stringify({ type: 'state', state: opts.getState() } satisfies WsMessage));
  });

  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (alive.get(ws) === false) {
        ws.terminate();
        continue;
      }
      alive.set(ws, false);
      ws.ping();
    }
  }, opts.heartbeatMs ?? HEARTBEAT_MS);
  heartbeat.unref();

  return {
    broadcast(msg: WsMessage): void {
      if (closed || wss.clients.size === 0) return;
      const data = JSON.stringify(msg);
      for (const ws of wss.clients) send(ws, data);
    },
    scheduleState(): void {
      if (closed || stateTimer) return;
      stateTimer = setTimeout(sendState, Math.max(0, lastStateAt + coalesceMs - Date.now()));
      stateTimer.unref();
    },
    get clientCount(): number {
      return wss.clients.size;
    },
    close(): Promise<void> {
      if (!closed) {
        closed = true;
        server.off('upgrade', onUpgrade);
        clearInterval(heartbeat);
        if (stateTimer) clearTimeout(stateTimer);
        stateTimer = null;
        for (const ws of wss.clients) ws.terminate();
      }
      return new Promise<void>((resolve) => wss.close(() => resolve()));
    },
  };
}
