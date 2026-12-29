/**
 * One MCP connection (spec §6.5): the upgraded `/mcp` socket (the agent socket / named pipe or TCP) ↔ the
 * line framing ↔ the protocol core with the halugraph tools, resources and prompts.
 *
 *  - Wait caps come from the client's `clientInfo.name` (initialize) and the relay's `x-halugraph-mcp-env`
 *    header (waitCaps.ts).
 *  - Presence: tool calls are agent activity (`bridge.touch()`); once the agent greeted over this
 *    connection (`hello` / `wait_for_event`) the session holds its presence until the connection closes
 *    — a health check (initialize, tools/list, close) never greets.
 *  - The connection ends on the socket's `end` (the relay's stdin closed), `close` or `error`: everything
 *    in flight is cancelled (a waiting `wait_for_event` gives its event back to the queue), the presence
 *    hold is released, nothing more is written.
 *  - A client that stops reading cannot grow the server's memory: more than `MAX_PENDING_WRITE_BYTES`
 *    unsent → the connection is destroyed.
 *  - A connection that sends no `initialize` within `INIT_TIMEOUT_MS` is destroyed (the relay sends it
 *    right after the upgrade; a socket that just sits there would only hold one of the hub's slots).
 *  - `shutdown(graceMs)` (server stopping): requests in flight get up to `graceMs` to answer (blocked waits
 *    were answered with the shutdown event by `bridge.shutdown()` just before), then the socket is ended,
 *    destroyed if it does not close within `graceMs` more.
 *  - *(agent compiles, spec §5.6)* Each session is a consumer of its own (`consumer`, `mcp:<n>`, unique in this
 *    process): its turn — the message its `wait_for_event` last handed over — is its own, so two connected agents never
 *    end each other's turn; a relay that reconnected is a new session with no turn. Its state is forgotten when the
 *    connection ends (after everything in flight was cancelled).
 */
import type { Duplex } from 'node:stream';
import { HALUGRAPH_VERSION } from '../../shared/version';
import { isAgentActivityTool } from '../activity';
import { mcpServerInstructions } from '../instructions';
import { LineDecoder, MAX_LINE_BYTES, encodeLine } from './framing';
import { halugraphPrompts } from './prompts';
import { createMcpConnection, type ClientHello, type McpConnection } from './protocol';
import { halugraphResources } from './resources';
import { halugraphTools, toolErrorResult, type McpServices } from './tools';
import { waitCapSeconds, type RelayEnv } from './waitCaps';

/** Unsent output a connection may pile up before it is dropped (a 4 MB image is ~5.6 MB as base64). */
export const MAX_PENDING_WRITE_BYTES = 64 * 1024 * 1024;
/** A connection without `initialize` by then is dropped (the relay sends it at once after the upgrade). */
export const INIT_TIMEOUT_MS = 60_000;

export interface SessionOptions {
  socket: Duplex;
  services: McpServices;
  /** What the relay reported in `x-halugraph-mcp-env`. */
  env: RelayEnv;
  /** The relay generation (`x-halugraph-relay`), when the connection came from a relay. */
  relay?: string;
  progressIntervalMs?: number;
  maxLineBytes?: number;
  /** Unsent output allowed before the connection is dropped (default MAX_PENDING_WRITE_BYTES). */
  maxPendingWriteBytes?: number;
  /** No `initialize` within this long → dropped (default INIT_TIMEOUT_MS). */
  initTimeoutMs?: number;
  /** The connection ended (once). */
  onClose?(session: McpSession): void;
}

/** *(agent compiles)* Sessions made in this process (their consumer keys, `mcp:<n>`). */
let sessionCount = 0;

function delay(ms: number): { promise: Promise<void>; cancel(): void } {
  let timer: NodeJS.Timeout | undefined;
  const promise = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
    timer.unref();
  });
  return { promise, cancel: () => clearTimeout(timer) };
}

export class McpSession {
  readonly connection: McpConnection;
  readonly env: RelayEnv;
  /** The relay generation that opened this connection (`x-halugraph-relay`), if any. */
  readonly relay?: string;
  /** *(agent compiles)* This session's consumer key in the bridge (`mcp:<n>`). */
  readonly consumer = `mcp:${++sessionCount}`;
  private readonly socket: Duplex;
  private readonly services: McpServices;
  private readonly decoder: LineDecoder;
  private readonly onClose?: (session: McpSession) => void;
  private readonly maxPendingWriteBytes: number;
  private releasePresence: (() => void) | null = null;
  private ended = false;
  private readonly initTimer: NodeJS.Timeout;

  constructor(opts: SessionOptions) {
    this.socket = opts.socket;
    this.services = opts.services;
    this.env = opts.env;
    if (opts.relay !== undefined) this.relay = opts.relay;
    this.onClose = opts.onClose;
    this.maxPendingWriteBytes = opts.maxPendingWriteBytes ?? MAX_PENDING_WRITE_BYTES;
    const maxLineBytes = opts.maxLineBytes ?? MAX_LINE_BYTES;
    const tools = halugraphTools(opts.services, {
      waitCapSeconds: () => this.waitCapSeconds(),
      greeted: () => this.greeted(),
      clientInfo: () => this.client?.clientInfo,
      isOpen: () => this.open,
      progressIntervalMs: opts.progressIntervalMs,
      consumer: this.consumer,
    });
    this.connection = createMcpConnection({
      write: (message) => this.write(message),
      serverInfo: { name: 'halugraph', version: HALUGRAPH_VERSION, title: 'halugraph' },
      instructions: () => mcpServerInstructions({ projectName: opts.services.info().hlg.name }),
      tools,
      resources: halugraphResources(opts.services),
      prompts: halugraphPrompts(opts.services),
      onRequest: (method, params) => {
        if (method !== 'tools/call') return;
        opts.services.bridge.touch({ consumer: this.consumer });
        // *(M7)* the cloud's idle rule: every tool but hello / wait_for_event / list_events (spec §13.4)
        if (isAgentActivityTool(params.name)) opts.services.agentActivity?.note();
      },
      toolError: (err) => toolErrorResult(err, opts.services.logError),
      maxLineBytes,
    });
    this.decoder = new LineDecoder({
      maxLineBytes,
      onLine: (line) => this.connection.handleLine(line),
      onOversized: (info) => this.connection.handleOversized(info),
    });
    if ('setNoDelay' in this.socket && typeof this.socket.setNoDelay === 'function') {
      try {
        (this.socket as unknown as { setNoDelay(v: boolean): void }).setNoDelay(true);
      } catch {
        // a pipe: nothing to tune
      }
    }
    this.services.bridge.noteConsumer(this.consumer); // *(assistants)* also one that never called a tool is there
    this.initTimer = setTimeout(() => {
      if (!this.connection.client) this.destroy();
    }, opts.initTimeoutMs ?? INIT_TIMEOUT_MS);
    this.initTimer.unref();
    this.socket.on('data', (chunk: Buffer) => this.decoder.push(chunk));
    this.socket.on('end', () => this.end());
    this.socket.on('close', () => this.end());
    this.socket.on('error', () => this.end());
  }

  /** Bytes that arrived with the upgrade request (the first lines). */
  push(head: Buffer): void {
    if (head.length) this.decoder.push(head);
  }

  /** The connection can still deliver (not ended, the socket not destroyed). */
  get open(): boolean {
    return !this.ended && !this.socket.destroyed;
  }

  get client(): ClientHello | null {
    return this.connection.client;
  }

  /** The cap of blocking calls for this client, in seconds. */
  waitCapSeconds(): number {
    return waitCapSeconds(this.client?.clientInfo.name, this.env);
  }

  /** The agent greeted over this connection: hold its presence while the connection is open. */
  greeted(): void {
    if (!this.ended && !this.releasePresence) this.releasePresence = this.services.bridge.holdPresence();
  }

  /** The server stops: let requests in flight answer (≤ graceMs), then end the socket (destroyed after graceMs more). */
  async shutdown(graceMs: number): Promise<void> {
    if (this.ended) return;
    const grace = delay(graceMs);
    await Promise.race([this.connection.idle(), grace.promise]);
    grace.cancel();
    await this.flushAndEnd(graceMs);
  }

  /** Drop the connection now. */
  destroy(): void {
    this.end();
    this.socket.destroy();
  }

  /** Send one message; false when the connection can no longer take it (the caller then drops / requeues). */
  private write(message: object): boolean {
    if (this.ended || this.socket.destroyed || !this.socket.writable) return false;
    this.socket.write(encodeLine(message));
    if (this.socket.writableLength > this.maxPendingWriteBytes) {
      this.destroy();
      return false;
    }
    return true;
  }

  /** End the socket once what was written is flushed (`finish`), destroyed after `graceMs` at the latest. */
  private flushAndEnd(graceMs: number): Promise<void> {
    return new Promise((resolve) => {
      const force = delay(graceMs);
      const done = (): void => {
        force.cancel();
        this.socket.destroy();
        resolve();
      };
      if (this.socket.destroyed) return done();
      this.socket.once('finish', done);
      this.socket.once('close', done);
      this.end();
      void force.promise.then(done);
    });
  }

  /** The connection is over: cancel everything in flight, release the presence (once). */
  private end(): void {
    if (this.ended) return;
    this.ended = true;
    clearTimeout(this.initTimer);
    this.connection.close();
    this.releasePresence?.();
    this.releasePresence = null;
    this.services.bridge.forgetConsumer(this.consumer); // *(agent compiles)* its turn ends with the connection
    if (!this.socket.destroyed && this.socket.writable) this.socket.end();
    this.onClose?.(this);
  }
}
