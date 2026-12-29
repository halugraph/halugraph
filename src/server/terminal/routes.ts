/**
 * Terminal routes (spec §11): REST under `/api` and the WebSocket `/ws/terminal/<id>?token=…`.
 *
 *   GET    /api/terminals           → TerminalListResponse
 *   POST   /api/terminals           TerminalCreateRequest → TerminalCreateResponse (400 size / shell, 409 cap)
 *   DELETE /api/terminals/<id>      → TerminalDeleteResponse (kills the process tree first; 404 unknown)
 *   /api/agents/*                   the agent launcher (agents.ts) plugs in through `TerminalRoutePlugin`
 *
 * Every one of them, in this order: only over TCP — the agent's unix socket / named pipe never has them
 * (404, as if absent; `isTcpRequest` fails closed); the terminal token (`x-halugraph-terminal-token`,
 * constant-time; 403); `/api/terminals*` additionally 503 with the reason when terminals are unavailable
 * (--no-terminal, a non-loopback --host, no PTY backend). The global security guard (Host / Origin /
 * Fetch Metadata / JSON bodies, security.ts) has run before. The preview listener has no API at all.
 *
 * WebSocket upgrades on `/ws/terminal/<id>`: Host / Origin (`checkUpgrade`, 403), exactly one `token`
 * query parameter matching (403), available (503), a known session (404). Binary frames are PTY bytes both
 * ways; text frames are JSON `TerminalControlMessage`s (sessions.ts). Clients are pinged every 30 s; one
 * that did not answer the previous ping is dropped (not while paused for input back-pressure). Incoming frames are limited to 1 MiB (a bigger paste
 * must be split by the client). Input back-pressure: while more than 1 MiB of a session's input waits for
 * the program to read it (`TerminalSession.pendingInput`), the client's socket is not read (ws `pause()`;
 * TCP pushes back into the browser) until it is below 256 KiB — so a flood never grows the server's memory,
 * and nothing is dropped. Only attached to the main TCP server (server.ts).
 */
import type http from 'node:http';
import type { Duplex } from 'node:stream';
import express, { type RequestHandler } from 'express';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import { TERMINAL_TOKEN_HEADER, type TerminalCreateResponse, type TerminalDeleteResponse, type TerminalListResponse } from '../../shared/api';
import { StoreError } from '../paths';
import { checkUpgrade, isTcpRequest, type SecurityOptions } from '../security';
import type { TerminalClient, TerminalManager } from './sessions';
import { tokenMatches } from './token';
import { say } from '../siteWords';

export const TERMINAL_WS_PREFIX = '/ws/terminal/';
export const TERMINAL_WS_MAX_PAYLOAD = 1024 * 1024;
const HEARTBEAT_MS = 30_000;
/** Input back-pressure (see the module header). */
export const INPUT_HIGH_WATER = 1024 * 1024;
const INPUT_LOW_WATER = 256 * 1024;
const INPUT_CHECK_MS = 20;

/** What the terminal routes need. */
export interface TerminalAccess {
  manager: TerminalManager;
  /** The per-launch token (token.ts). */
  token: string;
}

/**
 * A module that adds routes next to the terminals — the agent launcher: `(agents, access) => { agents.get(
 * '/available', …); agents.post('/launch', …) }`. `agents` is mounted at `/api/agents` behind the TCP-only
 * + token guard (not the availability check: listing the CLIs works without terminals; creating a session
 * through `access.manager.createSession` answers 503 by itself then).
 */
export type TerminalRoutePlugin = (agents: express.Router, access: TerminalAccess) => void;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The guard in front of every terminal / launcher route (see the module header). `requireAvailable`:
 * also 503 while terminals are unavailable.
 */
export function terminalGuard(access: TerminalAccess, opts: { requireAvailable: boolean }): RequestHandler {
  return (req, res, next) => {
    if (!isTcpRequest(req)) {
      res.status(404).json({ error: `unknown API route: ${req.method} ${req.originalUrl.split('?')[0]}`, hint: 'Terminals exist only for the web UI (never on the agent socket).' });
      return;
    }
    if (!tokenMatches(access.token, req.get(TERMINAL_TOKEN_HEADER))) {
      res.status(403).json({ error: 'forbidden: missing or wrong terminal token', hint: say`Terminals can only be used from the halugraph UI (it sends the ${TERMINAL_TOKEN_HEADER} header). The token changes with every server start — reload the page.` });
      return;
    }
    const availability = access.manager.availability;
    if (opts.requireAvailable && !availability.available) {
      res.status(503).json({ error: `terminals are unavailable: ${availability.reason ?? 'unknown reason'}`, hint: availability.reason ?? 'Use the manual instructions: start the agent in a terminal of your own.' });
      return;
    }
    next();
  };
}

/** `/api/terminals` + `/api/agents` (see the module header); mount at `/api`. */
export function terminalApi(access: TerminalAccess, plugins: readonly TerminalRoutePlugin[] = []): express.Router {
  const api = express.Router();
  const terminals = express.Router();
  terminals.get('/', (_req, res) => {
    res.json({ terminals: access.manager.list() } satisfies TerminalListResponse);
  });
  terminals.post('/', (req, res) => {
    const body: unknown = req.body ?? {};
    if (!isPlainObject(body)) throw new StoreError(400, 'the request body must be a JSON object', 'Send {"cols": 80, "rows": 24} (and optionally "shell").');
    const shell = body.shell === undefined || body.shell === null ? undefined : body.shell;
    if (shell !== undefined && typeof shell !== 'string') throw new StoreError(400, '"shell" must be a string', 'Leave "shell" out for the default shell, or send e.g. "bash", "powershell", "cmd".');
    const terminal = access.manager.createSession({ shell: shell as never, cols: body.cols as number, rows: body.rows as number });
    res.json({ terminal } satisfies TerminalCreateResponse);
  });
  terminals.delete('/:id', async (req, res) => {
    const id = String(req.params.id);
    if (!(await access.manager.delete(id))) throw new StoreError(404, `unknown terminal "${id}"`, 'List the terminals with GET /api/terminals.');
    res.json({ deleted: id } satisfies TerminalDeleteResponse);
  });
  api.use('/terminals', terminalGuard(access, { requireAvailable: true }), terminals);
  if (plugins.length) {
    const agents = express.Router();
    for (const plugin of plugins) plugin(agents, access);
    api.use('/agents', terminalGuard(access, { requireAvailable: false }), agents);
  }
  return api;
}

function reject(socket: Duplex, status: number, text: string): void {
  socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

function toBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

export interface TerminalWs {
  readonly clientCount: number;
  close(): Promise<void>;
}

/** Answer `/ws/terminal/<id>` upgrades on `server` (see the module header). Other paths are left alone. */
export function attachTerminalWebSocket(server: http.Server, opts: { access: TerminalAccess; security: SecurityOptions; heartbeatMs?: number }): TerminalWs {
  const { access, security } = opts;
  const wss = new WebSocketServer({ noServer: true, clientTracking: true, maxPayload: TERMINAL_WS_MAX_PAYLOAD, perMessageDeflate: false });
  const alive = new WeakMap<WebSocket, boolean>();
  let closed = false;

  const onUpgrade = (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
    let url: URL;
    try {
      url = new URL(req.url ?? '', 'http://halugraph.invalid');
    } catch {
      return;
    }
    if (!url.pathname.startsWith(TERMINAL_WS_PREFIX)) return;
    let id: string;
    try {
      id = decodeURIComponent(url.pathname.slice(TERMINAL_WS_PREFIX.length));
    } catch {
      return reject(socket, 404, 'Not Found');
    }
    if (closed) return reject(socket, 503, 'Service Unavailable');
    if (checkUpgrade(req, security)) return reject(socket, 403, 'Forbidden');
    const tokens = url.searchParams.getAll('token');
    if (tokens.length !== 1 || !tokenMatches(access.token, tokens[0])) return reject(socket, 403, 'Forbidden');
    if (!access.manager.availability.available) return reject(socket, 503, 'Service Unavailable');
    const session = id && !id.includes('/') ? access.manager.get(id) : undefined;
    if (!session) return reject(socket, 404, 'Not Found');
    wss.handleUpgrade(req, socket, head, (ws) => {
      alive.set(ws, true);
      let drainTimer: NodeJS.Timeout | null = null;
      const stopDrain = () => {
        if (drainTimer) clearInterval(drainTimer);
        drainTimer = null;
      };
      const client: TerminalClient = {
        send: (data) => {
          if (ws.readyState === WebSocket.OPEN) ws.send(data, { binary: typeof data !== 'string' }, () => undefined);
        },
        get bufferedAmount() {
          return ws.bufferedAmount;
        },
        close: (code, reason) => {
          // a socket paused for back-pressure must read again, else the close handshake waits 30 s
          stopDrain();
          if (ws.isPaused) ws.resume();
          ws.close(code, reason);
        },
        terminate: () => ws.terminate(),
      };
      ws.on('pong', () => alive.set(ws, true));
      ws.on('error', () => undefined);
      ws.on('message', (data, isBinary) => {
        if (!isBinary) return session.control(toBuffer(data).toString('utf8'));
        session.input(toBuffer(data));
        if (drainTimer || session.pendingInput <= INPUT_HIGH_WATER) return;
        ws.pause();
        drainTimer = setInterval(() => {
          if (ws.readyState !== WebSocket.OPEN) return stopDrain();
          if (session.running && session.pendingInput > INPUT_LOW_WATER) return;
          stopDrain();
          ws.resume();
        }, INPUT_CHECK_MS);
        drainTimer.unref();
      });
      ws.on('close', () => {
        stopDrain();
        session.detach(client);
      });
      session.attach(client);
    });
  };
  server.on('upgrade', onUpgrade);

  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      // paused for input back-pressure: its pongs cannot be read now — alive as far as we know (TCP pushes back)
      if (ws.isPaused) {
        alive.set(ws, true);
        continue;
      }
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
    get clientCount() {
      return wss.clients.size;
    },
    close(): Promise<void> {
      if (!closed) {
        closed = true;
        server.off('upgrade', onUpgrade);
        clearInterval(heartbeat);
        for (const ws of wss.clients) ws.terminate();
      }
      return new Promise<void>((resolve) => wss.close(() => resolve()));
    },
  };
}
