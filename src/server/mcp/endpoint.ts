/**
 * The MCP endpoint (spec §6.5 "Transport"): `GET /mcp` with `Connection: Upgrade` + `Upgrade:
 * halugraph-mcp` (`MCP_PATH`, `MCP_UPGRADE_PROTOCOL`), answered `101 Switching Protocols`; the socket then
 * carries MCP's stdio framing and belongs to an `McpSession`.
 *
 *  - Served on the agent socket / named pipe (`attach(server, 'socket')`) and on the main TCP listener
 *    (`attach(server, 'tcp')`) — never on the preview listener. Every upgrade goes through `checkUpgrade`
 *    (§5.3): on TCP the Host header must name this machine, and an Origin (browsers cannot send a custom
 *    `Upgrade` anyway) must be the UI's own.
 *  - On TCP other upgrade paths are left to their handlers (`/ws`, `/ws/terminal/*`); on the agent socket,
 *    where nothing else upgrades, they are refused (404).
 *  - Only agents (the relay) connect, never browsers: on top of `checkUpgrade`, a request carrying an
 *    `Origin` (even the UI's own) or Fetch Metadata (`Sec-Fetch-*`) is refused — belt and braces, since a
 *    page cannot send `Upgrade: halugraph-mcp` anyway.
 *  - Refusals: 403 (Host / Origin / a browser), 405 (not GET), 400 (another `Upgrade` protocol), 503
 *    (shutting down, or `maxSessions` connections open — the relay retries a 503), each with a JSON
 *    `{error, hint}` body and `Connection: close`. A connection that sends no `initialize` within
 *    `initTimeoutMs` is closed (session.ts), so idle sockets cannot hold the slots. The browser refusal's hint
 *    (like http.ts's 426 for a plain request) names the relay and the files the agent CLIs start it from:
 *    `.mcp.json`, `.codex/config.toml`, *(OpenCode)* `opencode.json`.
 *  - Change notifications: `filesChanged` (store + watcher), `compileChanged` / `compileRemoved`,
 *    `assetsChanged`, `projectChanged` → `notifications/resources/updated` for every subscription that
 *    addresses the changed thing (matched by meaning, whatever spelling the client subscribed with — a
 *    graph / node change also updates subscribed resolved graphs) and `notifications/resources/list_changed`
 *    when graphs, node types, compiles or attachments appear or disappear. `log(entry)` forwards the
 *    server's log lines as `notifications/message` (to clients that set a level).
 *  - `close()` (server shutdown): no new upgrades; every session answers what is in flight (≤ 1 s — blocked
 *    waits already got the shutdown event from `bridge.shutdown()`), then its socket is ended (destroyed
 *    after 1 s more): well inside the §5.2 3 s budget.
 */
import type http from 'node:http';
import type { Duplex } from 'node:stream';
import { MCP_ENV_HEADER, MCP_PATH, MCP_RELAY_HEADER, MCP_UPGRADE_PROTOCOL } from '../../shared/api';
import type { AssetInfo, CompileRecord, FileChange, LogEntry } from '../../shared/types';
import { checkUpgrade, type SecurityOptions } from '../security';
import { parseResourceUri, type ResourceRef } from './resources';
import type { LogLevel } from './protocol';
import { McpSession } from './session';
import type { McpServices } from './tools';
import { parseRelayEnv } from './waitCaps';

/** How long a session may take to answer in-flight requests (and then to close) at shutdown. */
export const SHUTDOWN_GRACE_MS = 1000;
/** MCP connections open at once (one per running agent CLI, plus short health checks); more → 503. */
export const MAX_SESSIONS = 64;

export interface McpHubOptions {
  services: McpServices;
  security: SecurityOptions;
  progressIntervalMs?: number;
  maxLineBytes?: number;
  /** Connections open at once (default MAX_SESSIONS). */
  maxSessions?: number;
  /** A connection without `initialize` is closed after this long (default session.ts INIT_TIMEOUT_MS). */
  initTimeoutMs?: number;
}

/** Headers only browsers send (an MCP client never does). */
function browserHeader(req: http.IncomingMessage): string | null {
  if (req.headers.origin !== undefined) return 'Origin';
  for (const name of ['sec-fetch-site', 'sec-fetch-mode', 'sec-fetch-dest', 'sec-fetch-user']) if (req.headers[name] !== undefined) return name;
  return null;
}

export interface McpHub {
  /** Serve `/mcp` upgrades on `server` (`tcp`: the main listener; `socket`: the agent socket / pipe). */
  attach(server: http.Server, kind: 'tcp' | 'socket'): void;
  /** Open sessions. */
  readonly sessions: readonly McpSession[];
  filesChanged(changes: FileChange[]): void;
  compileChanged(record: CompileRecord): void;
  compileRemoved(id: string): void;
  assetsChanged(listing: AssetInfo[]): void;
  projectChanged(): void;
  log(entry: LogEntry): void;
  /** Stop accepting, answer in-flight requests, end every session. Idempotent. */
  close(): Promise<void>;
}

function refuse(socket: Duplex, status: number, reason: string, error: string, hint: string): void {
  const body = JSON.stringify({ error, hint });
  socket.end(`HTTP/1.1 ${status} ${reason}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
  socket.destroy();
}

const LEVELS: Record<LogEntry['level'], LogLevel> = { debug: 'debug', info: 'info', warning: 'warning', error: 'error' };

export function createMcpHub(opts: McpHubOptions): McpHub {
  const { services } = opts;
  const maxSessions = opts.maxSessions ?? MAX_SESSIONS;
  const sessions = new Set<McpSession>();
  const attached: { server: http.Server; listener: (req: http.IncomingMessage, socket: Duplex, head: Buffer) => void }[] = [];
  const knownCompiles = new Set(services.compiles.list().map((c) => c.id));
  let knownAssets = new Set(services.store.assets.current().map((a) => a.file));
  let closing: Promise<void> | null = null;

  /** `resources/updated` for every subscription whose meaning matches. */
  const updated = (matches: (ref: ResourceRef) => boolean): void => {
    for (const s of sessions) {
      for (const uri of s.connection.subscriptions()) {
        const ref = parseResourceUri(uri);
        if (ref && matches(ref)) s.connection.resourceUpdated(uri);
      }
    }
  };
  const listChanged = (): void => {
    for (const s of sessions) s.connection.listChanged('resources');
  };
  const resolvedGraphs = (ref: ResourceRef): boolean => ref.kind === 'graph' && ref.resolved;

  const onUpgrade = (kind: 'tcp' | 'socket') => (req: http.IncomingMessage, socket: Duplex, head: Buffer): void => {
    const pathname = (req.url ?? '').split('?')[0];
    const ours = pathname === MCP_PATH || kind === 'socket';
    // a peer that resets while we answer must not become an uncaught 'error' (the session adds its own)
    if (ours) socket.on('error', () => undefined);
    if (pathname !== MCP_PATH) {
      // TCP: /ws and /ws/terminal/* have their own handlers; the agent socket upgrades nothing else
      if (kind === 'socket') refuse(socket, 404, 'Not Found', `not found: upgrade of ${pathname}`, `The agent socket only offers ${MCP_PATH}.`);
      return;
    }
    if (closing) return refuse(socket, 503, 'Service Unavailable', 'halugraph is shutting down', 'Start halugraph again, then reconnect.');
    if (req.method !== 'GET') return refuse(socket, 405, 'Method Not Allowed', `${req.method} ${MCP_PATH} is not allowed`, `Open ${MCP_PATH} with GET and "Upgrade: ${MCP_UPGRADE_PROTOCOL}".`);
    const rejection = checkUpgrade(req, opts.security);
    if (rejection) return refuse(socket, rejection.status, 'Forbidden', rejection.error, rejection.hint);
    const browser = browserHeader(req);
    if (browser) {
      return refuse(socket, 403, 'Forbidden', `forbidden: ${MCP_PATH} is for agents, not browsers (the request has ${browser})`, 'Agents connect through the project\'s relay: node tools/cmd/halugraph-mcp.mjs (configured in .mcp.json, .codex/config.toml and opencode.json).');
    }
    const protocol = String(req.headers.upgrade ?? '').trim().toLowerCase();
    if (protocol !== MCP_UPGRADE_PROTOCOL) {
      return refuse(socket, 400, 'Bad Request', `${MCP_PATH} speaks "${MCP_UPGRADE_PROTOCOL}", not ${JSON.stringify(req.headers.upgrade ?? '')}`, `Send "Connection: Upgrade" and "Upgrade: ${MCP_UPGRADE_PROTOCOL}" — the project's relay (node tools/cmd/halugraph-mcp.mjs) does.`);
    }
    if (sessions.size >= maxSessions) {
      return refuse(socket, 503, 'Service Unavailable', `too many MCP connections (${sessions.size}; at most ${maxSessions})`, 'Close agents you no longer use; the relay keeps retrying in the background.');
    }
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: ${MCP_UPGRADE_PROTOCOL}\r\n\r\n`);
    const relay = req.headers[MCP_RELAY_HEADER];
    const session = new McpSession({
      socket,
      services,
      env: parseRelayEnv(req.headers[MCP_ENV_HEADER]),
      relay: typeof relay === 'string' ? relay : undefined,
      progressIntervalMs: opts.progressIntervalMs,
      maxLineBytes: opts.maxLineBytes,
      initTimeoutMs: opts.initTimeoutMs,
      onClose: (s) => sessions.delete(s),
    });
    sessions.add(session);
    session.push(head);
  };

  return {
    attach(server, kind) {
      const listener = onUpgrade(kind);
      server.on('upgrade', listener);
      attached.push({ server, listener });
    },
    get sessions() {
      return [...sessions];
    },
    filesChanged(changes) {
      let appeared = false;
      let graphsOrNodes = false;
      for (const c of changes) {
        if (c.kind === 'project') {
          updated((r) => r.kind === 'project');
          continue;
        }
        graphsOrNodes = true;
        if (c.event !== 'change') appeared = true;
        updated((r) => (r.kind === 'graph' && c.kind === 'graph' && r.name === c.name && !r.resolved) || (r.kind === 'node' && c.kind === 'node' && r.name === c.name));
      }
      // any graph or node type can change what a graph resolves to
      if (graphsOrNodes) updated(resolvedGraphs);
      if (appeared) listChanged();
    },
    compileChanged(record) {
      updated((r) => r.kind === 'compile' && r.id === record.id);
      if (!knownCompiles.has(record.id)) {
        knownCompiles.add(record.id);
        listChanged();
      }
    },
    compileRemoved(id) {
      updated((r) => r.kind === 'compile' && r.id === id);
      if (knownCompiles.delete(id)) listChanged();
    },
    assetsChanged(listing) {
      const next = new Set(listing.map((a) => a.file));
      const changed = [...next].filter((f) => !knownAssets.has(f)).concat([...knownAssets].filter((f) => !next.has(f)));
      knownAssets = next;
      if (changed.length === 0) return;
      updated((r) => r.kind === 'attachment' && changed.includes(r.file));
      updated(resolvedGraphs); // resolved attachments carry their file facts
      listChanged();
    },
    projectChanged() {
      updated((r) => r.kind === 'project');
    },
    log(entry) {
      if (entry.source !== 'server') return;
      for (const s of sessions) s.connection.log(LEVELS[entry.level] ?? 'info', entry.text);
    },
    close() {
      closing ??= (async () => {
        for (const { server, listener } of attached.splice(0)) server.off('upgrade', listener);
        await Promise.all([...sessions].map((s) => s.shutdown(SHUTDOWN_GRACE_MS)));
      })();
      return closing;
    },
  };
}

