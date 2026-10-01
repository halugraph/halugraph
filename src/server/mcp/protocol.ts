/**
 * A hand-rolled, transport-independent MCP server core (spec §6.5 "Protocol"; no SDK at runtime). It
 * takes one JSON-RPC message per `handleLine` and answers through `write` — the session (session.ts)
 * frames it onto the upgraded `/mcp` connection, tests drive it in memory.
 *
 * JSON-RPC 2.0: requests (string or number ids, echoed exactly), notifications (never answered), batches
 * (an array: answered with an array of the responses, as 2025-03-26 requires; an empty one or one of more
 * than `MAX_BATCH` messages → -32600).
 * Errors: -32700 parse error · -32600 invalid request (also: before `initialize`, a second `initialize`,
 * a duplicate id in flight, a line over the size limit, too many requests in flight) · -32601 unknown
 * method (also `server/discover`: a 2026-era client then falls back to `initialize`) · -32602 bad
 * params / arguments, unknown tool / prompt, invalid cursor · -32603 internal · -32002 resource not found.
 *
 * Lifecycle: `initialize` negotiates the protocol version — the client's when it is one of
 * `MCP_PROTOCOL_VERSIONS`, else the newest (never a 2026-era version) — and answers the capabilities
 * `tools {listChanged}`, `resources {subscribe, listChanged}`, `prompts {listChanged}`, `logging {}`, the
 * server info and the instructions. Before `initialize` only `ping` is answered (anything else → -32600);
 * after it, requests are served even before `notifications/initialized` arrives (the client SHOULD wait
 * for our answer, which it has).
 *
 * Tools: `tools/list` (the definitions without their handlers), `tools/call` (arguments checked against
 * the tool's `inputSchema` → -32602; a handler's McpError → that JSON-RPC error; any other exception →
 * `options.toolError`, an `isError` result). Progress (`ctx.progress`): only when the call carried a
 * `progressToken`, only increasing, only while the request is open. Cancellation:
 * `notifications/cancelled` aborts the handler's `ctx.signal` and nothing is sent for that request
 * afterwards; `close()` (the connection closed) aborts everything in flight. A result that was computed
 * but could not be delivered — the request was cancelled / the connection closed after its handler
 * finished, or `write` reported failure (`false`) — runs the handler's `ctx.onDropped` callbacks, so a
 * handler that consumed something (an agent event) can put it back.
 *
 * Resources: `resources/list`, `resources/templates/list`, `resources/read` (null → -32002),
 * `resources/subscribe` / `unsubscribe` (at most `MAX_SUBSCRIPTIONS` per connection); `resourceUpdated(uri)` notifies only subscribed URIs,
 * `listChanged(kind)` always. Prompts: `prompts/list`, `prompts/get` (required arguments checked, every
 * argument must be a string). Logging: `logging/setLevel`; `log()` sends `notifications/message` only at
 * or above the level the client set (nothing before it set one).
 */
import { MCP_PROTOCOL_VERSIONS } from '../../shared/api';
import { getOwn } from '../../shared/util';
import { MAX_LINE_BYTES } from './framing';
import { checkArguments, type ObjectSchema } from './schema';

export const ERR = {
  PARSE: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL: -32603,
  RESOURCE_NOT_FOUND: -32002,
} as const;

/** The protocol version answered to a client asking for an unknown one. */
export const LATEST_PROTOCOL_VERSION: string = MCP_PROTOCOL_VERSIONS[0];
/** RFC 5424 levels, lowest first (MCP logging). */
export const LOG_LEVELS = ['debug', 'info', 'notice', 'warning', 'error', 'critical', 'alert', 'emergency'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];
/** Requests one connection may have in flight (more → -32600). */
export const MAX_IN_FLIGHT = 256;
/** Messages in one batch (more → one -32600 for the whole batch; MCP clients since 2025-06-18 send none). */
export const MAX_BATCH = MAX_IN_FLIGHT;
/** Resource subscriptions one connection may hold (more → -32602): every change is matched against them. */
export const MAX_SUBSCRIPTIONS = 1024;
/** The abort reason of requests in flight when the connection closed (vs. a client's cancel). */
export const CONNECTION_CLOSED = 'connection closed';

/** A JSON-RPC error a handler throws on purpose. */
export class McpError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = 'McpError';
    this.code = code;
    if (data !== undefined) this.data = data;
  }
}

export type JsonRpcId = string | number;
export type JsonObject = Record<string, unknown>;

export interface TextContent {
  type: 'text';
  text: string;
}
export interface ImageContent {
  type: 'image';
  data: string;
  mimeType: string;
}
export type ContentBlock = TextContent | ImageContent;

export interface ToolResult {
  content: ContentBlock[];
  structuredContent?: JsonObject;
  isError?: boolean;
}

export interface ToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

/** What a handler gets besides its arguments. */
export interface RequestContext {
  /** Aborted by `notifications/cancelled` for this request or by the connection closing. */
  signal: AbortSignal;
  /** The call carried a progress token (else `progress` does nothing). */
  readonly hasProgressToken: boolean;
  /** Progress (see the module header: increasing only, only while open, only with a token). */
  progress(progress: number, total?: number, message?: string): void;
  /** The request's `_meta` (copy-free; do not mutate). */
  meta: JsonObject;
  /** Run `callback` if this request's result is computed but never delivered (see the module header). */
  onDropped(callback: () => void): void;
}

export interface McpTool {
  name: string;
  title?: string;
  description: string;
  inputSchema: ObjectSchema;
  outputSchema?: JsonObject;
  annotations?: ToolAnnotations;
  call(args: JsonObject, ctx: RequestContext): Promise<ToolResult>;
}

export interface ResourceInfo {
  uri: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
  size?: number;
}
export interface ResourceTemplateInfo {
  uriTemplate: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
}
export type ResourceContents = { uri: string; mimeType?: string; text: string } | { uri: string; mimeType?: string; blob: string };

export interface McpResources {
  list(): Promise<ResourceInfo[]>;
  templates(): ResourceTemplateInfo[];
  /** The contents, or null when there is no such resource (→ -32002). May throw McpError (-32602 for a foreign URI). */
  read(uri: string): Promise<ResourceContents[] | null>;
  /** Why `uri` cannot be subscribed to (not one of ours), or null. */
  subscribeProblem?(uri: string): string | null;
}

export interface PromptArgument {
  name: string;
  description?: string;
  required?: boolean;
}
export interface PromptMessage {
  role: 'user' | 'assistant';
  content: TextContent;
}
export interface McpPrompt {
  name: string;
  title?: string;
  description?: string;
  arguments?: PromptArgument[];
  get(args: Record<string, string>): Promise<{ description?: string; messages: PromptMessage[] }>;
}

/** What the client said in `initialize`. */
export interface ClientHello {
  /** The negotiated version. */
  protocolVersion: string;
  /** What the client asked for (untrusted). */
  requestedVersion: unknown;
  clientInfo: { name?: string; title?: string; version?: string };
  capabilities: JsonObject;
}

export interface ConnectionOptions {
  /** Send one message (an object, or an array for a batch answer); `false` = it could not be sent. */
  write(message: JsonObject | JsonObject[]): boolean | void;
  serverInfo: { name: string; version: string; title?: string };
  /** The server instructions for this client (initialize). */
  instructions?(client: ClientHello): string | undefined;
  tools: readonly McpTool[];
  resources?: McpResources;
  prompts?: readonly McpPrompt[];
  /** After `initialize` was answered. */
  onInitialize?(client: ClientHello): void;
  /** Before a request is handled (e.g. presence: tool calls are agent activity). */
  onRequest?(method: string, params: JsonObject): void;
  /** Map an unexpected exception of a tool into its result (default: an isError text). */
  toolError?(err: unknown, tool: McpTool): ToolResult;
  /** The line limit the framing enforces (only for the error message). */
  maxLineBytes?: number;
}

export interface McpConnection {
  /** One line (one JSON-RPC message or batch) from the client. */
  handleLine(line: string): void;
  /** The framing dropped a line over the size limit. */
  handleOversized(info: { bytes: number; id: string | number | null }): void;
  /** Send a notification (dropped once closed). */
  notify(method: string, params?: JsonObject): void;
  /** `notifications/resources/updated` when the client subscribed to `uri`. */
  resourceUpdated(uri: string): void;
  /** `notifications/<kind>/list_changed`. */
  listChanged(kind: 'tools' | 'resources' | 'prompts'): void;
  /** `notifications/message` when at or above the client's level. */
  log(level: LogLevel, data: unknown, logger?: string): void;
  /** The URIs the client subscribed to. */
  subscriptions(): string[];
  /** The client's initialize, or null before it. */
  readonly client: ClientHello | null;
  /** `notifications/initialized` arrived. */
  readonly initialized: boolean;
  readonly closed: boolean;
  /** Requests in flight. */
  readonly inFlight: number;
  /** Resolves once no request is in flight (at once when none is). */
  idle(): Promise<void>;
  /** The connection closed: abort everything in flight, send nothing more. Idempotent. */
  close(reason?: string): void;
}

interface Pending {
  method: string;
  abort: AbortController;
  /** Response sent (or dropped): progress stops. */
  done: boolean;
  dropped: (() => void)[];
}

/** A computed response and what to do when it cannot be delivered. */
interface Outcome {
  response: JsonObject;
  dropped(): void;
}

type Handler = (params: JsonObject, ctx: RequestContext) => unknown;

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validId(id: unknown): id is JsonRpcId {
  return typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id));
}

function errorObject(code: number, message: string, data?: unknown): JsonObject {
  return data === undefined ? { code, message } : { code, message, data };
}

function defaultToolError(err: unknown): ToolResult {
  const message = err instanceof Error ? err.message : String(err);
  return { content: [{ type: 'text', text: message }], isError: true };
}

export function negotiateVersion(requested: unknown): string {
  return typeof requested === 'string' && (MCP_PROTOCOL_VERSIONS as readonly string[]).includes(requested) ? requested : LATEST_PROTOCOL_VERSION;
}

export function createMcpConnection(options: ConnectionOptions): McpConnection {
  const tools = new Map(options.tools.map((t) => [t.name, t]));
  const prompts = new Map((options.prompts ?? []).map((p) => [p.name, p]));
  const pending = new Map<string, Pending>();
  const subscriptions = new Set<string>();
  const idleWaiters: (() => void)[] = [];
  let client: ClientHello | null = null;
  let initialized = false;
  let logLevel: LogLevel | null = null;
  let closed = false;

  /** Send a message; false when it was not sent (closed, or the transport refused it). */
  const write = (message: JsonObject | JsonObject[]): boolean => !closed && options.write(message) !== false;
  const runDropped = (callbacks: (() => void)[]): void => {
    for (const cb of callbacks.splice(0)) {
      try {
        cb();
      } catch {
        // a failing callback must not stop the others
      }
    }
  };
  const nothingToDrop = (): void => undefined;
  const plain = (response: JsonObject): Outcome => ({ response, dropped: nothingToDrop });
  const notify = (method: string, params?: JsonObject): void => void write(params === undefined ? { jsonrpc: '2.0', method } : { jsonrpc: '2.0', method, params });
  const errorResponse = (id: JsonRpcId | null, code: number, message: string, data?: unknown): JsonObject => ({ jsonrpc: '2.0', id, error: errorObject(code, message, data) });
  const settleIdle = (): void => {
    if (pending.size === 0) for (const w of idleWaiters.splice(0)) w();
  };

  function needResources(): McpResources {
    if (!options.resources) throw new McpError(ERR.METHOD_NOT_FOUND, 'Method not found: this server has no resources');
    return options.resources;
  }

  function requireUri(params: JsonObject): string {
    if (typeof params.uri !== 'string' || params.uri === '') throw new McpError(ERR.INVALID_PARAMS, 'params.uri must be a non-empty string');
    return params.uri;
  }

  function noCursor(params: JsonObject): void {
    if (params.cursor !== undefined && params.cursor !== null) throw new McpError(ERR.INVALID_PARAMS, 'Invalid cursor: this server returns every item at once (no pagination)');
  }

  const handlers: Record<string, Handler> = {
    initialize(params) {
      if (client) throw new McpError(ERR.INVALID_REQUEST, 'Already initialized: initialize may be sent once per connection');
      const info = isObject(params.clientInfo) ? params.clientInfo : {};
      const hello: ClientHello = {
        protocolVersion: negotiateVersion(params.protocolVersion),
        requestedVersion: params.protocolVersion,
        clientInfo: {
          ...(typeof info.name === 'string' ? { name: info.name } : {}),
          ...(typeof info.title === 'string' ? { title: info.title } : {}),
          ...(typeof info.version === 'string' ? { version: info.version } : {}),
        },
        capabilities: isObject(params.capabilities) ? params.capabilities : {},
      };
      client = hello;
      const capabilities: JsonObject = { tools: { listChanged: true }, logging: {} };
      if (options.resources) capabilities.resources = { subscribe: true, listChanged: true };
      if (options.prompts) capabilities.prompts = { listChanged: true };
      const instructions = options.instructions?.(hello);
      const result: JsonObject = { protocolVersion: hello.protocolVersion, capabilities, serverInfo: { ...options.serverInfo } };
      if (instructions) result.instructions = instructions;
      queueMicrotask(() => options.onInitialize?.(hello));
      return result;
    },
    ping: () => ({}),
    'tools/list'(params) {
      noCursor(params);
      return {
        tools: [...tools.values()].map((t) => {
          const def: JsonObject = { name: t.name };
          if (t.title !== undefined) def.title = t.title;
          def.description = t.description;
          def.inputSchema = t.inputSchema;
          if (t.outputSchema !== undefined) def.outputSchema = t.outputSchema;
          if (t.annotations !== undefined) def.annotations = t.annotations;
          return def;
        }),
      };
    },
    async 'tools/call'(params, ctx) {
      if (typeof params.name !== 'string') throw new McpError(ERR.INVALID_PARAMS, 'params.name must be the tool name (a string)');
      const tool = tools.get(params.name);
      if (!tool) throw new McpError(ERR.INVALID_PARAMS, `Unknown tool: ${params.name}`, { tools: [...tools.keys()] });
      const problem = checkArguments(tool.inputSchema, params.arguments);
      if (problem) throw new McpError(ERR.INVALID_PARAMS, `Invalid arguments for ${tool.name}: ${problem}`);
      const args = isObject(params.arguments) ? params.arguments : {};
      try {
        return await tool.call(args, ctx);
      } catch (err) {
        if (err instanceof McpError) throw err;
        return (options.toolError ?? defaultToolError)(err, tool);
      }
    },
    async 'resources/list'(params) {
      noCursor(params);
      return { resources: await needResources().list() };
    },
    'resources/templates/list'(params) {
      noCursor(params);
      return { resourceTemplates: needResources().templates() };
    },
    async 'resources/read'(params) {
      const resources = needResources();
      const uri = requireUri(params);
      const contents = await resources.read(uri);
      if (!contents) throw new McpError(ERR.RESOURCE_NOT_FOUND, `Resource not found: ${uri}`, { uri });
      return { contents };
    },
    'resources/subscribe'(params) {
      const resources = needResources();
      const uri = requireUri(params);
      const problem = resources.subscribeProblem?.(uri) ?? null;
      if (problem) throw new McpError(ERR.INVALID_PARAMS, problem, { uri });
      if (!subscriptions.has(uri) && subscriptions.size >= MAX_SUBSCRIPTIONS) {
        throw new McpError(ERR.INVALID_PARAMS, `Too many subscriptions: at most ${MAX_SUBSCRIPTIONS} per connection — unsubscribe from some first`, { uri });
      }
      subscriptions.add(uri);
      return {};
    },
    'resources/unsubscribe'(params) {
      needResources();
      subscriptions.delete(requireUri(params));
      return {};
    },
    'prompts/list'(params) {
      if (!options.prompts) throw new McpError(ERR.METHOD_NOT_FOUND, 'Method not found: this server has no prompts');
      noCursor(params);
      return {
        prompts: [...prompts.values()].map((p) => {
          const def: JsonObject = { name: p.name };
          if (p.title !== undefined) def.title = p.title;
          if (p.description !== undefined) def.description = p.description;
          if (p.arguments !== undefined) def.arguments = p.arguments;
          return def;
        }),
      };
    },
    async 'prompts/get'(params) {
      if (!options.prompts) throw new McpError(ERR.METHOD_NOT_FOUND, 'Method not found: this server has no prompts');
      if (typeof params.name !== 'string') throw new McpError(ERR.INVALID_PARAMS, 'params.name must be the prompt name (a string)');
      const prompt = prompts.get(params.name);
      if (!prompt) throw new McpError(ERR.INVALID_PARAMS, `Unknown prompt: ${params.name}`, { prompts: [...prompts.keys()] });
      const raw = params.arguments === undefined || params.arguments === null ? {} : params.arguments;
      if (!isObject(raw)) throw new McpError(ERR.INVALID_PARAMS, 'params.arguments must be an object of strings');
      const args: Record<string, string> = {};
      const known = new Set((prompt.arguments ?? []).map((a) => a.name));
      for (const [key, value] of Object.entries(raw)) {
        if (!known.has(key)) throw new McpError(ERR.INVALID_PARAMS, `Unknown argument "${key}" for prompt ${prompt.name}`);
        if (typeof value !== 'string') throw new McpError(ERR.INVALID_PARAMS, `Argument "${key}" must be a string`);
        if (value !== '') args[key] = value;
      }
      for (const a of prompt.arguments ?? []) {
        if (a.required && getOwn(args, a.name) === undefined) throw new McpError(ERR.INVALID_PARAMS, `Missing required argument "${a.name}" for prompt ${prompt.name}`);
      }
      return prompt.get(args);
    },
    'logging/setLevel'(params) {
      if (typeof params.level !== 'string' || !(LOG_LEVELS as readonly string[]).includes(params.level)) {
        throw new McpError(ERR.INVALID_PARAMS, `params.level must be one of: ${LOG_LEVELS.join(', ')}`);
      }
      logLevel = params.level as LogLevel;
      return {};
    },
  };

  /** Handle one request; resolves with its outcome, or null when nothing may be sent (aborted / closed). */
  async function handleRequest(msg: JsonObject, id: JsonRpcId): Promise<Outcome | null> {
    const method = msg.method as string;
    const key = JSON.stringify(id);
    if (pending.has(key)) return plain(errorResponse(id, ERR.INVALID_REQUEST, `Duplicate request id ${key}: a request with this id is still in flight`));
    if (pending.size >= MAX_IN_FLIGHT) return plain(errorResponse(id, ERR.INVALID_REQUEST, `Too many requests in flight (at most ${MAX_IN_FLIGHT})`));
    if (msg.params !== undefined && !isObject(msg.params)) return plain(errorResponse(id, ERR.INVALID_PARAMS, 'params must be an object'));
    const params = (msg.params ?? {}) as JsonObject;
    const handler = Object.hasOwn(handlers, method) ? handlers[method] : undefined;
    if (!handler) return plain(errorResponse(id, ERR.METHOD_NOT_FOUND, `Method not found: ${method}`, { method }));
    if (!client && method !== 'initialize' && method !== 'ping') {
      return plain(errorResponse(id, ERR.INVALID_REQUEST, `Not initialized: send "initialize" first (got "${method}")`));
    }
    const entry: Pending = { method, abort: new AbortController(), done: false, dropped: [] };
    pending.set(key, entry);
    const meta = isObject(params._meta) ? params._meta : {};
    const token = validId(meta.progressToken) ? meta.progressToken : undefined;
    let last = Number.NEGATIVE_INFINITY;
    const ctx: RequestContext = {
      signal: entry.abort.signal,
      hasProgressToken: token !== undefined,
      meta,
      progress(progress, total, message) {
        if (token === undefined || entry.done || closed || entry.abort.signal.aborted) return;
        if (typeof progress !== 'number' || !Number.isFinite(progress) || !(progress > last)) return;
        last = progress;
        const p: JsonObject = { progressToken: token, progress };
        if (total !== undefined && Number.isFinite(total)) p.total = total;
        if (message) p.message = message;
        notify('notifications/progress', p);
      },
      onDropped(callback) {
        entry.dropped.push(callback);
      },
    };
    const dropped = (): void => runDropped(entry.dropped);
    try {
      options.onRequest?.(method, params);
      const result = await handler(params, ctx);
      if (entry.abort.signal.aborted || closed) {
        dropped();
        return null;
      }
      return { response: { jsonrpc: '2.0', id, result: result ?? {} }, dropped };
    } catch (err) {
      if (entry.abort.signal.aborted || closed) {
        dropped();
        return null;
      }
      if (err instanceof McpError) return { response: errorResponse(id, err.code, err.message, err.data), dropped };
      const message = err instanceof Error ? err.message : String(err);
      return { response: errorResponse(id, ERR.INTERNAL, `Internal error: ${message}`), dropped };
    } finally {
      entry.done = true;
      pending.delete(key);
      settleIdle();
    }
  }

  /** One message (from a line or a batch): its outcome, null for none. */
  function dispatch(msg: unknown): Promise<Outcome | null> | Outcome | null {
    if (!isObject(msg)) return plain(errorResponse(null, ERR.INVALID_REQUEST, 'Invalid Request: a JSON-RPC message must be an object'));
    const hasId = Object.hasOwn(msg, 'id');
    if (msg.jsonrpc !== '2.0') return plain(errorResponse(hasId && validId(msg.id) ? msg.id : null, ERR.INVALID_REQUEST, 'Invalid Request: "jsonrpc" must be "2.0"'));
    if (typeof msg.method !== 'string') {
      // a response to a request of ours — we send none: ignore it
      if (hasId && (Object.hasOwn(msg, 'result') || Object.hasOwn(msg, 'error'))) return null;
      return plain(errorResponse(hasId && validId(msg.id) ? msg.id : null, ERR.INVALID_REQUEST, 'Invalid Request: "method" must be a string'));
    }
    if (!hasId) {
      handleNotification(msg.method, isObject(msg.params) ? msg.params : {});
      return null;
    }
    if (!validId(msg.id)) return plain(errorResponse(null, ERR.INVALID_REQUEST, 'Invalid Request: "id" must be a string or a number'));
    return handleRequest(msg, msg.id);
  }

  /** Send outcomes; when the transport cannot take them, their handlers learn it (onDropped). */
  function deliver(outcomes: Outcome[], asBatch: boolean): void {
    if (outcomes.length === 0) return;
    const sent = asBatch ? write(outcomes.map((o) => o.response)) : write(outcomes[0].response);
    if (!sent) for (const o of outcomes) o.dropped();
  }

  function handleNotification(method: string, params: JsonObject): void {
    if (method === 'notifications/initialized') {
      if (client) initialized = true;
      return;
    }
    if (method === 'notifications/cancelled') {
      if (!validId(params.requestId)) return;
      const entry = pending.get(JSON.stringify(params.requestId));
      // initialize MUST NOT be cancelled (MCP lifecycle): such a cancel is ignored
      if (!entry || entry.done || entry.method === 'initialize') return;
      entry.abort.abort(typeof params.reason === 'string' ? params.reason : 'cancelled by the client');
    }
    // anything else (roots/list_changed, progress, …): nothing to do
  }

  return {
    handleLine(line: string): void {
      if (closed) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch (err) {
        write(errorResponse(null, ERR.PARSE, `Parse error: ${(err as Error).message}`));
        return;
      }
      if (Array.isArray(parsed)) {
        if (parsed.length === 0) {
          write(errorResponse(null, ERR.INVALID_REQUEST, 'Invalid Request: an empty batch'));
          return;
        }
        if (parsed.length > MAX_BATCH) {
          write(errorResponse(null, ERR.INVALID_REQUEST, `Invalid Request: a batch of ${parsed.length} messages (at most ${MAX_BATCH}; send them one per line)`));
          return;
        }
        void Promise.all(parsed.map((m) => dispatch(m))).then((outcomes) => deliver(outcomes.filter((o): o is Outcome => o !== null), true));
        return;
      }
      const outcome = dispatch(parsed);
      if (outcome === null) return;
      if (outcome instanceof Promise) void outcome.then((o) => o && deliver([o], false));
      else deliver([outcome], false);
    },
    handleOversized(info): void {
      const limit = options.maxLineBytes ?? MAX_LINE_BYTES;
      write(errorResponse(info.id, ERR.INVALID_REQUEST, `Message too large: ${info.bytes} bytes (the limit is ${limit} bytes). Send less data — e.g. keep long texts in a file.`));
    },
    notify,
    resourceUpdated(uri: string): void {
      if (subscriptions.has(uri)) notify('notifications/resources/updated', { uri });
    },
    listChanged(kind): void {
      notify(`notifications/${kind}/list_changed`);
    },
    log(level, data, logger = options.serverInfo.name): void {
      if (logLevel === null || LOG_LEVELS.indexOf(level) < LOG_LEVELS.indexOf(logLevel)) return;
      notify('notifications/message', { level, logger, data });
    },
    subscriptions: () => [...subscriptions],
    get client() {
      return client;
    },
    get initialized() {
      return initialized;
    },
    get closed() {
      return closed;
    },
    get inFlight() {
      return pending.size;
    },
    idle(): Promise<void> {
      if (pending.size === 0) return Promise.resolve();
      return new Promise((resolve) => idleWaiters.push(resolve));
    },
    close(reason = CONNECTION_CLOSED): void {
      if (closed) return;
      closed = true;
      for (const entry of pending.values()) entry.abort.abort(reason);
    },
  };
}
