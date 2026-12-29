/**
 * *(halugraph AI, spec §13.17 The forwarder)* The supervisor's forwarder: `127.0.0.1:7078` (docker; the process
 * backend: `127.0.0.1:0`) → the workspace's own broker socket (`/run/halugraph/ai/gemini.sock`, the read-only run
 * folder mount). OpenCode needs an HTTP base URL; the trust stays in the broker, so this is a byte pipe and nothing
 * else:
 *
 *  - per connection one `net.connect({path})`, bytes piped both ways untouched (never read, parsed or changed; no header
 *    injected — the workspace's halugraph AI key comes from OpenCode's own `{file:}`), a half-close passed on
 *    (`allowHalfOpen`), an error on either side destroys both, an idle pipe is cut after 20 minutes;
 *  - the socket cannot be reached (ENOENT: no broker for this workspace, ECONNREFUSED, EACCES, ENOTSOCK …) → the
 *    client's bytes are discarded and it gets a complete `HTTP/1.1 503` with `aiErrorBody('unreachable')` and
 *    `connection: close` (retried by OpenCode); past `maxConnections` (64) the same with `busy`. Each kind of failure
 *    is logged once until a connection gets through;
 *  - it listens on loopback only (127.0.0.0/8 or ::1, else it throws before anything listens);
 *  - it is not activity (the idle stop never sees it), and `close()` ends every open pipe and the listener.
 */
import net from 'node:net';
import { aiErrorBody, type AiRefusalCode } from '../../shared/halugraphAi';
import { siteRefusalText, type SiteNames } from '../../shared/siteNames';

/** A host the forwarder may listen on: an IPv4 address in 127.0.0.0/8, or `::1` (never a name). */
export function isLoopbackHost(host: string): boolean {
  if (host === '::1') return true;
  const m = /^127\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/.exec(host);
  return m !== null && m.slice(1).every((o) => Number(o) <= 255);
}

export interface AiForwarderOptions {
  host: string;
  port: number;
  /** The broker's socket for this workspace. */
  socketPath: string;
  /** Connections at once (default 64); past it, 503 `busy`. */
  maxConnections?: number;
  log?: (line: string) => void;
  /** An idle pipe is cut after this long (default 20 minutes). */
  timeoutMs?: number;
  /** *(brands, spec §13.18)* The site's names now, for the refusals. */
  names?: () => SiteNames | null;
}

export interface AiForwarder {
  /** The address it listens on (as the system reports it: the loopback address it was given). */
  host: string;
  /** The port it listens on (the one asked for, or the one the system gave for 0). */
  port: number;
  /** Ends every open pipe and the listener (twice is harmless). */
  close(): Promise<void>;
}

/** How long a refused client may keep its half of the connection open while it finishes sending. */
const REFUSED_LINGER_MS = 10_000;

/** A complete HTTP/1.1 answer with Google's error JSON (the connection closes after it). */
function refusal(code: AiRefusalCode, names: SiteNames | null): string {
  const body = aiErrorBody(code, siteRefusalText(names, code));
  return `HTTP/1.1 503 Service Unavailable\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`;
}

export async function startAiForwarder(o: AiForwarderOptions): Promise<AiForwarder> {
  if (!isLoopbackHost(o.host)) throw new Error(`the halugraph AI forwarder listens on loopback only (127.0.0.0/8 or ::1), not ${JSON.stringify(o.host)}`);
  const log = o.log ?? (() => undefined);
  const maxConnections = o.maxConnections ?? 64;
  const timeoutMs = o.timeoutMs ?? 20 * 60_000;
  /** Every socket of every pipe (both sides), for `close()`. */
  const open = new Set<net.Socket>();
  /** The clients connected now (what `maxConnections` counts). */
  let clients = 0;
  /** The kinds of failure said since the last connection that got through (each once). */
  const said = new Set<string>();

  const refuse = (client: net.Socket, code: AiRefusalCode): void => {
    // the client's bytes are read and dropped; it may finish sending, then the connection goes
    client.on('data', () => undefined);
    client.once('end', () => client.destroy());
    client.setTimeout(REFUSED_LINGER_MS, () => client.destroy());
    client.end(refusal(code, o.names?.() ?? null));
  };

  const server = net.createServer({ allowHalfOpen: true, pauseOnConnect: true }, (client) => {
    open.add(client);
    clients++;
    client.once('close', () => {
      open.delete(client);
      clients--;
    });
    client.on('error', () => client.destroy());
    if (clients > maxConnections) {
      if (!said.has('busy')) {
        said.add('busy');
        log(`supervisor: ai: more than ${maxConnections} connections at once; answered busy`);
      }
      refuse(client, 'busy');
      client.resume();
      return;
    }
    const upstream = net.connect({ path: o.socketPath, allowHalfOpen: true });
    open.add(upstream);
    upstream.once('close', () => open.delete(upstream));
    let connected = false;
    upstream.once('connect', () => {
      connected = true;
      said.clear();
      client.setNoDelay(true);
      // a byte pipe both ways: an end passes on as an end (half-close), an error or a close cuts both
      client.pipe(upstream);
      upstream.pipe(client);
      client.setTimeout(timeoutMs, () => {
        client.destroy();
        upstream.destroy();
      });
      client.resume();
    });
    upstream.on('error', (err: NodeJS.ErrnoException) => {
      if (connected) {
        client.destroy();
        upstream.destroy();
        return;
      }
      const kind = err.code ?? err.message;
      if (!said.has(kind)) {
        said.add(kind);
        log(`supervisor: ai: the halugraph AI socket cannot be reached (${kind}); answered unreachable`);
      }
      upstream.destroy();
      if (client.destroyed) return;
      refuse(client, 'unreachable');
      client.resume();
    });
    // either side gone for good: the other goes too (an end alone is a half-close, passed on by the pipes)
    client.once('close', () => upstream.destroy());
    upstream.once('close', () => {
      if (connected) client.destroy();
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(o.port, o.host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  server.on('error', (err) => log(`supervisor: ai: the forwarder failed: ${err.message}`));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : o.port;
  const host = typeof address === 'object' && address ? address.address : o.host;
  let closing: Promise<void> | null = null;
  return {
    host,
    port,
    close() {
      closing ??= new Promise<void>((resolve) => {
        server.close(() => resolve());
        for (const s of open) s.destroy();
      });
      return closing;
    },
  };
}
