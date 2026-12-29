/**
 * MCP over plain HTTP (spec §13.19 Protocol): one POST, one JSON answer, nothing remembered between two requests. Two generations of the
 * protocol are spoken side by side:
 *
 * * **2026-07-28**: a request says its version in `params._meta` and in `MCP-Protocol-Version`, and names its method again in
 *   `Mcp-Method` (and a called tool in `Mcp-Name`); headers that say something else than the body are refused.
 * * **2025-11-25 and 2025-06-18**: `initialize`, then requests with the version header.
 *
 * This module is pure: the message and the headers in, the answer out. Who is asking, and whether they still may, is `service.ts`'s
 * business. Batches, posted responses, sessions and streams do not exist here.
 */
import { ERR } from '../../server/mcp/protocol';
import { checkArguments } from '../../server/mcp/schema';
import type { AssistantScope } from '../../shared/cloudApi';
import { DATA_MAX_BYTES, SPEECH_MAX_CHARS, type AssistantTool, type ToolResult } from './tool';

export const MODERN_VERSION = '2026-07-28';
export const LEGACY_VERSIONS = ['2025-11-25', '2025-06-18'] as const;
export const SUPPORTED_VERSIONS: readonly string[] = [MODERN_VERSION, ...LEGACY_VERSIONS];
/** What a request without any version means, by the older specification. */
const UNSAID_VERSION = '2025-03-26';
export const HEADER_MISMATCH = -32020;
export const UNSUPPORTED_VERSION = -32022;
export const LIST_TTL_MS = 300_000;
const META = 'io.modelcontextprotocol/';

export interface McpHeaders {
  version?: string;
  method?: string;
  name?: string;
}

export interface McpContext {
  scopes: readonly AssistantScope[];
  tools: readonly AssistantTool[];
  serverInfo: { name: string; title: string; version: string };
  instructions: string;
  call(tool: AssistantTool, args: Record<string, unknown>): Promise<ToolResult>;
}

export interface McpAnswer {
  status: number;
  /** undefined: no body. */
  body?: unknown;
  /** The scopes a refused call needs (403). */
  needs?: AssistantScope[];
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/** `Mcp-Name` as sent: plain, or `=?base64?…?=` (lower case) for what a header cannot hold. null: not decodable. */
export function headerValue(raw: string): string | null {
  const m = /^=\?base64\?([A-Za-z0-9+/]*={0,2})\?=$/.exec(raw);
  if (!m) return raw;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(m[1], 'base64'));
  } catch {
    return null;
  }
}

const cutText = (s: string, max: number): string => (s.length <= max ? s : `${Array.from(s).slice(0, max - 1).join('')}…`);

/** A tool's result as MCP content. Data over the limit is a fault of ours: the assistant gets a sentence, never a cut-off JSON. */
export function contentOf(r: ToolResult): Obj {
  const blocks = [{ type: 'text', text: cutText(r.speech, SPEECH_MAX_CHARS) }];
  if (r.data !== undefined) {
    const text = JSON.stringify(r.data);
    if (Buffer.byteLength(text) > (r.maxData ?? DATA_MAX_BYTES)) return { content: [{ type: 'text', text: 'The answer is too long to pass on.' }], isError: true };
    blocks.push({ type: 'text', text });
  }
  return { content: blocks, ...(r.isError ? { isError: true } : {}) };
}

export async function handleMcp(message: unknown, headers: McpHeaders, c: McpContext): Promise<McpAnswer> {
  /** `id` undefined: it could not be read, and is left out. */
  const error = (status: number, id: string | number | undefined, code: number, text: string, data?: unknown): McpAnswer => ({
    status,
    body: { jsonrpc: '2.0', ...(id === undefined ? {} : { id }), error: { code, message: text, ...(data === undefined ? {} : { data }) } },
  });
  if (!isObj(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') return error(400, undefined, ERR.INVALID_REQUEST, 'One JSON-RPC 2.0 request or notification is needed');
  const { method, params, id } = message;
  if (!('id' in message)) return { status: 202 };
  if (typeof id !== 'string' && !(typeof id === 'number' && Number.isInteger(id))) return error(400, undefined, ERR.INVALID_REQUEST, 'id must be a string or a whole number');
  if (params !== undefined && !isObj(params)) return error(400, id, ERR.INVALID_PARAMS, 'params must be an object');
  const p: Obj = params ?? {};
  const meta = isObj(p._meta) ? p._meta : {};

  const claim = meta[`${META}protocolVersion`];
  if (claim !== undefined && typeof claim !== 'string') return error(400, id, ERR.INVALID_PARAMS, `_meta ${META}protocolVersion must be a string`);
  if (claim !== undefined && claim !== headers.version) return error(400, id, HEADER_MISMATCH, 'MCP-Protocol-Version does not match the version in _meta');
  // `initialize` without a claim is the older handshake, which negotiates the version in its params
  const version = method === 'initialize' && claim === undefined ? undefined : (headers.version ?? UNSAID_VERSION);
  if (version !== undefined && !SUPPORTED_VERSIONS.includes(version)) return error(400, id, UNSUPPORTED_VERSION, 'Unsupported protocol version', { supported: SUPPORTED_VERSIONS, requested: version.slice(0, 64) });
  const modern = version === MODERN_VERSION;

  if (modern) {
    if (claim === undefined || !isObj(meta[`${META}clientCapabilities`])) return error(400, id, ERR.INVALID_PARAMS, `_meta must have ${META}protocolVersion and ${META}clientCapabilities`);
    if (headers.method !== method) return error(400, id, HEADER_MISMATCH, 'Mcp-Method does not match the method');
    if (method === 'tools/call' && (headers.name === undefined || headerValue(headers.name) !== p.name)) return error(400, id, HEADER_MISMATCH, 'Mcp-Name does not match the name of the tool');
  }
  const result = (r: Obj): McpAnswer => ({ status: 200, body: { jsonrpc: '2.0', id, result: { ...(modern ? { resultType: 'complete', _meta: { [`${META}serverInfo`]: c.serverInfo } } : {}), ...r } } });
  /** Refused params: an answer to this request, so 200. */
  const refused = (text: string): McpAnswer => error(200, id, ERR.INVALID_PARAMS, text);
  const capabilities = { tools: {} };

  if (modern && method === 'server/discover')
    return result({ supportedVersions: SUPPORTED_VERSIONS, capabilities, instructions: c.instructions, ttlMs: LIST_TTL_MS, cacheScope: 'public' });
  if (!modern && method === 'initialize') {
    if (typeof p.protocolVersion !== 'string') return refused('protocolVersion must be a string');
    const asked = p.protocolVersion;
    return result({ protocolVersion: (LEGACY_VERSIONS as readonly string[]).includes(asked) ? asked : LEGACY_VERSIONS[0], capabilities, serverInfo: c.serverInfo, instructions: c.instructions });
  }
  if (!modern && method === 'ping') return result({});
  if (method === 'tools/list') {
    if (p.cursor !== undefined && p.cursor !== null) return refused('There is only one page of tools');
    const tools = c.tools.filter((t) => c.scopes.includes(t.scope)).map(({ name, title, description, inputSchema, annotations }) => ({ name, title, description, inputSchema, annotations }));
    return result({ tools, ...(modern ? { ttlMs: LIST_TTL_MS, cacheScope: 'private' } : {}) });
  }
  if (method === 'tools/call') {
    const { name, arguments: args = {} } = p;
    if (typeof name !== 'string') return refused('name must be a string');
    const tool = c.tools.find((t) => t.name === name);
    if (!tool) return refused(`Unknown tool: ${cutText(name, 64)}`);
    if (!c.scopes.includes(tool.scope)) return { ...error(403, id, ERR.INVALID_REQUEST, `This connection may not use ${tool.name}`), needs: ['projects:read', ...(tool.scope === 'projects:read' ? [] : [tool.scope])] };
    if (args !== null && !isObj(args)) return refused('arguments must be an object');
    // a result, not an error of the protocol: the assistant's model reads it and can correct itself
    const problem = checkArguments(tool.inputSchema, args ?? undefined);
    if (problem) return result(contentOf({ speech: cutText(problem, 300), isError: true }));
    return result(contentOf(await c.call(tool, args ?? {})));
  }
  // by the newer specification an unknown method is a 404; an older client reads a 404 as "the session is gone"
  return error(modern ? 404 : 200, id, ERR.METHOD_NOT_FOUND, `Method not found: ${cutText(method, 64)}`);
}
