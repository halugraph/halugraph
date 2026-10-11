/**
 * halugraph AI's control socket (spec §13.1, §13.17 The broker): the broker's end of the control protocol
 * (`protocol.ts`), on `/run/halugraph-ai/control.sock` — the unit's RuntimeDirectory (0750), the socket 0660 owned by
 * the broker's user and group `halugraph-ai`, whose member the gateway's user is. Like wsd's sockets:
 *
 * * **One request per connection**: one line (≤ 4 MiB, within `lineTimeoutMs`), one answer line, then the broker ends
 *   the connection; anything after the first line is ignored. A longer line, a line that is not a well-formed request
 *   (`parseControlRequest`: JSON, a known verb, every field checked) → `{ok: false, code: 'request'}`; the broker never
 *   sees it. A broker that throws → `{ok: false, code: 'failed'}` (logged).
 * * **Stopping** (`stopping()`, SIGTERM's first step): every request is refused `busy` while the broker drains.
 * * At start a stale socket nothing answers on is replaced; one that answers means another broker runs (an error);
 *   anything else at the path is never removed (an error). The socket is chmodded 0660 after listening (the unit's
 *   UMask=0077 leaves it 0600), the folder 0750; with `group` (root only) both get that group.
 * * `close()` stops listening (libuv unlinks the socket) and cuts the connections still open.
 */
import fsp from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { readLine } from '../job/protocol';
import { AI_CONTROL_MAX_REQUEST_BYTES, encodeControlRefusal, parseControlRequest } from './protocol';

/** The broker as the control socket sees it (`AiBroker.control`, broker.ts): one request line → one answer line. */
export interface ControlBroker {
  control(line: string): Promise<string>;
}

export interface ControlServerOptions {
  path: string;
  broker: ControlBroker;
  log?: (line: string) => void;
  /** The gid that may connect (`halugraph-ai`); the folder and the socket get it. Omitted in tests and when not root. */
  group?: number;
  /** How long a client may take to send its line (default 10 s). */
  lineTimeoutMs?: number;
  /** Connections at once (default 64): more are refused `busy`. */
  maxConnections?: number;
}

export interface ControlServer {
  path: string;
  /** From now on every request is refused `busy` ("the halugraph AI service is stopping"). */
  stopping(): void;
  /** Stop listening (the socket file goes) and cut the open connections. */
  close(): Promise<void>;
}

/** Whether something answers on a unix socket. */
function socketAlive(p: string): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.createConnection(p);
    s.once('connect', () => {
      s.destroy();
      resolve(true);
    });
    s.once('error', () => resolve(false));
  });
}

export async function startControlServer(o: ControlServerOptions): Promise<ControlServer> {
  const log = o.log ?? (() => undefined);
  const dir = path.dirname(o.path);
  await fsp.mkdir(dir, { recursive: true, mode: 0o750 });
  await fsp.chmod(dir, 0o750);
  if (o.group !== undefined) await fsp.chown(dir, process.getuid?.() ?? 0, o.group);
  const old = await fsp.lstat(o.path).catch(() => null);
  if (old) {
    if (!old.isSocket()) throw new Error(`${o.path} exists and is not a socket — not removed`);
    if (await socketAlive(o.path)) throw new Error(`another halugraph AI broker is running on ${o.path}`);
    await fsp.unlink(o.path);
  }
  const sockets = new Set<net.Socket>();
  let refusing = false;
  const server = net.createServer({ allowHalfOpen: true }, (sock) => {
    sock.on('error', () => undefined);
    if (sockets.size >= (o.maxConnections ?? 64)) {
      reply(sock, encodeControlRefusal('the halugraph AI service has too many connections', 'busy'));
      return;
    }
    sockets.add(sock);
    sock.once('close', () => sockets.delete(sock));
    void handle(sock).catch((e: unknown) => {
      log(`ai: a control request failed: ${(e as Error)?.message ?? String(e)}`);
      sock.destroy();
    });
  });

  async function handle(sock: net.Socket): Promise<void> {
    const timer = setTimeout(() => sock.destroy(), o.lineTimeoutMs ?? 10_000);
    let line: string | null;
    try {
      line = await readLine(sock, AI_CONTROL_MAX_REQUEST_BYTES);
    } catch {
      clearTimeout(timer);
      return reply(sock, encodeControlRefusal('the request is larger than 4 MiB', 'request'));
    }
    clearTimeout(timer);
    if (line === null) return void sock.destroy();
    if (refusing) return reply(sock, encodeControlRefusal('the halugraph AI service is stopping — try again in a moment', 'busy'));
    const parsed = parseControlRequest(line);
    if (!parsed.ok) return reply(sock, encodeControlRefusal(parsed.error, 'request'));
    let answer: string;
    try {
      answer = await o.broker.control(line);
    } catch (e) {
      log(`ai: ${parsed.request.verb} failed: ${(e as Error)?.stack ?? String(e)}`);
      return reply(sock, encodeControlRefusal(`the halugraph AI service could not answer ${parsed.request.verb}`, 'failed'));
    }
    reply(sock, answer.endsWith('\n') ? answer : `${answer}\n`);
  }

  /** The answer, then the connection closes (one request per connection; unread input is dropped). */
  function reply(sock: net.Socket, line: string): void {
    if (sock.destroyed) return;
    sock.end(line.endsWith('\n') ? line : `${line}\n`, () => sock.destroy());
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(o.path, () => {
      server.off('error', reject);
      resolve();
    });
  });
  await fsp.chmod(o.path, 0o660);
  if (o.group !== undefined) await fsp.chown(o.path, process.getuid?.() ?? 0, o.group);

  let closing: Promise<void> | null = null;
  return {
    path: o.path,
    stopping() {
      refusing = true;
    },
    close() {
      closing ??= new Promise<void>((resolve) => {
        server.close(() => resolve());
        for (const s of sockets) s.destroy();
      });
      return closing;
    },
  };
}
