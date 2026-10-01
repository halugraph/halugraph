/**
 * Test-only (never imported by the server or the CLI, so never bundled): a `Transport` for the official MCP
 * client (`@modelcontextprotocol/client`, a devDependency) that opens `GET /mcp` with `Upgrade:
 * halugraph-mcp` on the agent socket / named pipe or on TCP and speaks MCP's stdio framing over it — what
 * the project's relay does, without the relay, so the server's tests do not depend on it.
 *
 * `openUpgrade(target, headers)` alone is the raw upgrade (for the security tests: status + body of a
 * refusal, or the upgraded socket).
 */
import http from 'node:http';
import type net from 'node:net';
import type { JSONRPCMessage, Transport } from '@modelcontextprotocol/client';
import { MCP_PATH, MCP_RELAY_HEADER, MCP_UPGRADE_PROTOCOL } from '../../shared/api';
import { LineDecoder } from './framing';

export type UpgradeTarget = { socketPath: string } | { host: string; port: number };

export type UpgradeResult = { upgraded: true; socket: net.Socket; head: Buffer } | { upgraded: false; status: number; body: string; headers: http.IncomingHttpHeaders };

/** Open `GET <path>` with the MCP upgrade headers (overridable; `null` drops a header). */
export function openUpgrade(target: UpgradeTarget, headers: Record<string, string | null> = {}, opts: { path?: string; method?: string } = {}): Promise<UpgradeResult> {
  const base: Record<string, string | null> = { host: 'localhost', connection: 'Upgrade', upgrade: MCP_UPGRADE_PROTOCOL, 'x-halugraph-client': 'agent', [MCP_RELAY_HEADER]: '1', ...headers };
  const sent: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) if (v !== null) sent[k] = v;
  return new Promise((resolve, reject) => {
    const req = http.request({ ...target, path: opts.path ?? MCP_PATH, method: opts.method ?? 'GET', headers: sent });
    req.on('upgrade', (_res, socket, head) => resolve({ upgraded: true, socket, head }));
    req.on('response', (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => (body += c));
      res.on('end', () => resolve({ upgraded: false, status: res.statusCode ?? 0, body, headers: res.headers }));
    });
    req.on('error', reject);
    req.end();
  });
}

/** The client side of an upgraded connection as an SDK Transport. */
export class UpgradeTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: <T extends JSONRPCMessage>(message: T) => void;
  /** Every line the server sent (raw, for wire-level assertions). */
  readonly received: string[] = [];
  socket: net.Socket | null = null;
  private closed = false;

  constructor(
    private readonly target: UpgradeTarget,
    private readonly headers: Record<string, string | null> = {},
  ) {}

  async start(): Promise<void> {
    const result = await openUpgrade(this.target, this.headers);
    if (!result.upgraded) throw new Error(`no upgrade: HTTP ${result.status} ${result.body}`);
    const socket = result.socket;
    this.socket = socket;
    const decoder = new LineDecoder({
      onLine: (line) => {
        this.received.push(line);
        let message: JSONRPCMessage;
        try {
          message = JSON.parse(line) as JSONRPCMessage;
        } catch (err) {
          this.onerror?.(err as Error);
          return;
        }
        this.onmessage?.(message);
      },
    });
    socket.on('data', (chunk: Buffer) => decoder.push(chunk));
    socket.on('error', (err) => this.onerror?.(err));
    socket.on('close', () => this.finish());
    if (result.head.length) decoder.push(result.head);
  }

  send(message: JSONRPCMessage): Promise<void> {
    return this.sendRaw(JSON.stringify(message));
  }

  /** Write one raw line (no validation). */
  sendRaw(line: string): Promise<void> {
    return new Promise((resolve, reject) => {
      if (!this.socket || this.socket.destroyed) return reject(new Error('not connected'));
      this.socket.write(`${line}\n`, (err) => (err ? reject(err) : resolve()));
    });
  }

  async close(): Promise<void> {
    if (this.socket && !this.socket.destroyed) {
      const socket = this.socket;
      await new Promise<void>((resolve) => {
        socket.once('close', () => resolve());
        socket.end();
        setTimeout(() => socket.destroy(), 500).unref();
      });
    }
    this.finish();
  }

  private finish(): void {
    if (this.closed) return;
    this.closed = true;
    this.onclose?.();
  }
}
