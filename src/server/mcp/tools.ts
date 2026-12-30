/**
 * The halugraph MCP tools (spec §6.5 "Tools"): 1:1 with the python client's commands (§6.1), `snake_case`,
 * the client's options without dashes as arguments — plus `get_attachment` (MCP only). Each tool calls the
 * same function the HTTP route of its command calls (AgentBridge, ProjectStore, CompileManager, and
 * `AgentOps` from http.ts for hello, the compile lifecycle, resolved graphs and diagnostics) — never HTTP.
 *
 * Results: `structuredContent` is always an object (the JSON the client prints; lists wrapped as
 * `{graphs}`, `{events}` …) plus a compact JSON text copy of it — Claude Code shows the model only
 * `structuredContent`. Errors the agent should see (a StoreError: unknown graph, wrong compile state, …)
 * are `isError` results `{error, hint, status}`; bad arguments are rejected by the protocol core (-32602).
 *
 * Blocking tools — `wait_for_event`, `ask_user`, `show_dialog` (unless `wait:false`) and `dialog_wait` —
 * block at most the client's cap (waitCaps.ts; `timeout_s` defaults to it and is clamped to it), send
 * progress every 15 s when the call has a progress token (elapsed seconds, measured with
 * `performance.now()`), and end at once when the call is cancelled or the connection closes. An event
 * that resolved into a call at that moment goes back to the front of the queue (as for HTTP, §6.2).
 * A connection blocks in one call at a time: every `wait_for_event`, and every dialog call that waits,
 * **supersedes** the call still blocked on the same connection (a client that gave up on it without a
 * cancel — Codex 0.160 and older at tool_timeout_sec): withdrawn like a cancel, it answers its time-is-up result
 * (`timeout` / `pending` / the dialog still open). Other connections and HTTP long-polls are untouched.
 * `wait_for_event` and `hello` greet: the session then holds the agent's presence while its pipe is open.
 *
 * *(agent compiles, spec §5.6, §6.5)* `compile_request {graph?, reason?}` calls `AgentOps.requestCompile` — the function
 * `POST /api/compile/request` calls — with `by: 'agent'`, this session's consumer (`ToolSession.consumer`, `mcp:<n>`
 * from session.ts) and the MCP dialect; it does not block (its compile event comes from a later `wait_for_event`), and
 * its refusals are `isError` results with the route's status, error and hint. The session's consumer also goes with
 * every other delivery point of the turn bookkeeping (bridge.ts): `wait_for_event`, `hello`, the dialogs of `ask_user` /
 * `show_dialog`, `compile_start` / `compile_progress`.
 *
 * *(background tasks, spec §6.6)* `task_start`, `task_update` and `task_show` call `AgentOps.taskStart` / `taskUpdate` /
 * `taskShow` (without an id: `bridge.tasks()`). None blocks, so a worker on the lead's connection never supersedes the
 * lead's `wait_for_event`.
 *
 * *(tracked prompts, spec §6.7)* `hello` carries `conversation` when entries are stored. The session's consumer also goes
 * with `list_events` and the dialog waits (who read a left-out message or answer); a left-out answer handed to a blocked
 * call has no event text, so its result says so in `hint`. No tool reads, chooses or deletes what is stored.
 *
 * *(graphs by default, spec §3.5)* `edit_graphs {ops, summary?}` calls `AgentOps.editGraphs`. The schema only says that each
 * operation is an object: `applyGraphEdit` checks the rest and names the operation that is wrong.
 *
 * `get_attachment {file, compile_id?}`: `file` is an attachment's `file` (`assets/<hash16>-<name>`, or just
 * the name); anything that is not a content-address path (`isAssetPath`) is refused without touching the
 * disk. Only regular files listed by an AssetIndex (the project's `assets/`, or the compile snapshot's
 * `input/assets/`) are opened, without following a symlink. PNG / JPEG / GIF / WebP (by their sniffed
 * MIME type) up to 4 MB come back as MCP image content; everything else as its facts and its path.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { attachmentKind, isAssetPath } from '../../shared/attachments';
import { ASSETS_DIR, type AgentEvent, type AssetInfo, type DiagnosticInput, type DialogEntry, type ProjectInfo, type StatusState } from '../../shared/types';
import { AssetIndex, formatMb } from '../assets';
import type { AgentActivity } from '../activity';
import type { AgentBridge, Waiter } from '../bridge';
import { compilePaths, type CompileManager } from '../compiles';
import { COMPILE_STATUS_KEY, type AgentOps } from '../http';
import { CLIENT } from '../instructions';
import { StoreError, isStoreError } from '../paths';
import type { ProjectStore } from '../store';
import { isCompileId } from '../timestamp';
import { CONNECTION_CLOSED, type JsonObject, type McpTool, type RequestContext, type ToolAnnotations, type ToolResult } from './protocol';
import type { ObjectSchema, PropertySchema } from './schema';

/**
 * Progress of a blocking call goes out this often: it keeps Claude Code's 30-minute idle timer alive and *(OpenCode)*
 * restarts OpenCode's per-call timeout (60 s unless opencode.json sets one), so it stays well under 30 s (a test).
 */
export const PROGRESS_INTERVAL_MS = 15_000;
/** Images up to this size come back as MCP image content (spec §6.5). */
export const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
/** MIME types shown as MCP image content. */
export const IMAGE_MIME_TYPES: readonly string[] = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
export const DEFAULT_ASK_TITLE = 'Question from the agent';
/** *(Agent says)* The default title of `ask_user` with `kind: "say"` (the client's `ask --say`). */
export const DEFAULT_SAY_TITLE = 'Message from the agent';
const PENDING_HINT = "the answer will arrive via wait_for_event as an 'answer' event";

/** The services the tools use (the same objects the HTTP routes use). */
export interface McpServices {
  root: string;
  info(): ProjectInfo;
  bridge: AgentBridge;
  store: ProjectStore;
  compiles: CompileManager;
  ops: AgentOps;
  /** Internal errors (a halugraph bug) are reported here (default: console.error). */
  logError?(message: string, err: unknown): void;
  /** *(M7)* The agent's activity for the cloud's idle rule (`GET /api/activity`, spec §13.4): session.ts notes tool calls. */
  agentActivity?: AgentActivity;
  /** *(auto start, spec §6.5)* halugraph AI started by itself and nobody has used it yet (`TerminalManager.autoUnused`). */
  autoUnused?(): boolean;
  /** *(auto start)* Calls back once somebody uses it (`TerminalManager` `'used'`); the answer stops that. */
  onAutoUsed?(fn: () => void): () => void;
}

/**
 * *(auto start, spec §6.5)* How long OpenCode's wait is held while halugraph AI, started by itself, is unused: every wait that ends
 * with `timeout` costs the site a model request. OpenCode has no overall maximum while progress arrives. Once somebody types into its
 * terminal the wait gets the client's cap back, counted from its start: what was typed may wait for its end.
 */
export const UNUSED_WAIT_MS = 24 * 60 * 60_000;

/** What the tools need from their connection (session.ts). */
export interface ToolSession {
  /** The longest a blocking call may run for this client, in seconds (waitCaps.ts). */
  waitCapSeconds(): number;
  /** The agent greeted (hello, wait_for_event) over this connection: hold its presence while it is open. */
  greeted(): void;
  /** The client's `clientInfo` (initialize): names the agent: a known CLI always, another client when hello gave no name. */
  clientInfo(): { name?: string; title?: string } | undefined;
  /** The connection is still open. */
  isOpen(): boolean;
  /** Progress interval (default PROGRESS_INTERVAL_MS; tests shorten it). */
  progressIntervalMs?: number;
  /** *(agent compiles)* This session's consumer key (`mcp:<n>`, session.ts); default `mcp`. */
  consumer?: string;
}

// ---------------------------------------------------------------------------
// results
// ---------------------------------------------------------------------------

/** Results made by okResult / errorResult (a tool's `run` may return one, or a plain object to wrap). */
const RESULTS = new WeakSet<ToolResult>();

function branded(result: ToolResult): ToolResult {
  RESULTS.add(result);
  return result;
}

/** A successful result: the object as structuredContent plus its JSON text copy (after any other content). */
export function okResult(structured: JsonObject, extra: ToolResult['content'] = []): ToolResult {
  return branded({ content: [...extra, { type: 'text', text: JSON.stringify(structured) }], structuredContent: structured });
}

/** An error the agent should read: `{error, hint, status?}` as structuredContent and text. */
export function errorResult(error: string, hint?: string, status?: number): ToolResult {
  const structured: JsonObject = { error };
  if (hint) structured.hint = hint;
  if (status !== undefined) structured.status = status;
  return branded({ content: [{ type: 'text', text: JSON.stringify(structured) }], structuredContent: structured, isError: true });
}

/** Hints of the shared services written for the command-line client, and the same advice in MCP terms. */
const HINT_DIALECT: readonly [RegExp, (match: string, ...groups: string[]) => string][] = [
  [/\b([Rr])un tools\/cmd\/halugraph-client wait\b/g, (_m, r) => `${r === 'R' ? 'Call' : 'call'} wait_for_event`],
  [/\bCall wait for the next event\b/g, () => 'Call wait_for_event for the next event'],
  [/\b([Ff])inish it with compile done\b/g, (_m, f) => `${f}inish it with compile_done`],
  [/List compiles with "compile list"/g, () => 'List compiles with list_compiles'],
  [/the ask \/ dialog response \(dialogId\)/g, () => 'the ask_user / show_dialog result (dialogId)'],
];

/**
 * A StoreError hint as an MCP agent must read it: the client commands the shared services name become the
 * tools (an MCP agent sent to `tools/cmd/halugraph-client wait` would run a second wait loop over HTTP).
 * A hint that still names the client gets the way to the matching tool appended.
 */
export function mcpHint(hint: string): string {
  let out = hint;
  for (const [pattern, replacement] of HINT_DIALECT) out = out.replace(pattern, replacement);
  if (out.includes(CLIENT)) out = `${out} (Over MCP use the matching halugraph tool instead of ${CLIENT}: tools/doc/halugraph-mcp.md maps them.)`;
  return out;
}

/** A tool's exception as its result: StoreErrors with their hint (in MCP terms), anything else as an internal error. */
export function toolErrorResult(err: unknown, logError: (message: string, err: unknown) => void = defaultLogError): ToolResult {
  if (isStoreError(err)) return errorResult(err.message, err.hint === undefined ? undefined : mcpHint(err.hint), err.status);
  logError('halugraph: internal error in an MCP tool:', err);
  const message = err instanceof Error ? err.message : String(err);
  return errorResult(`internal error: ${message}`, 'This is a halugraph bug — the server log has details. Tell the user.');
}

function defaultLogError(message: string, err: unknown): void {
  console.error(message, err);
}

// ---------------------------------------------------------------------------
// blocking calls
// ---------------------------------------------------------------------------

/** `timeout_s` → milliseconds: the cap when absent, clamped to [0, cap]. */
export function blockMs(timeoutS: unknown, capSeconds: number): number {
  const s = typeof timeoutS === 'number' && Number.isFinite(timeoutS) ? Math.min(capSeconds, Math.max(0, timeoutS)) : capSeconds;
  return Math.round(s * 1000);
}

/**
 * Await a bridge waiter on behalf of a call: progress every `intervalMs` while it blocks (when the call has
 * a token), a cancel / close withdraws the waiter (a closed pipe is no agent activity), and so does
 * `superseded` (a newer waiting call on the same connection took over). Resolves with the value, or null
 * when the call ended first — a value that resolved at that very moment is handed to `undelivered` (events
 * go back to the queue, answers become answer events). A supersede after the value arrived changes nothing.
 */
export function awaitWaiter<T>(
  ctx: RequestContext,
  waiter: Waiter<T>,
  opts: { totalMs: number; intervalMs: number; message: string; undelivered?: (value: T) => void; isOpen: () => boolean; superseded?: AbortSignal },
): Promise<T | null> {
  return new Promise((resolve) => {
    let done = false;
    const started = performance.now();
    const superseded = opts.superseded;
    const finish = (value: T | null): void => {
      if (done) return;
      done = true;
      clearInterval(timer);
      ctx.signal.removeEventListener('abort', onAbort);
      superseded?.removeEventListener('abort', onSuperseded);
      resolve(value);
    };
    const onAbort = (): void => {
      waiter.cancel({ activity: ctx.signal.reason !== CONNECTION_CLOSED });
      finish(null);
    };
    const onSuperseded = (): void => {
      // the agent's newer call is its activity; this one only steps aside
      waiter.cancel();
      finish(null);
    };
    const timer = setInterval(() => {
      // seconds since the call started (tenths: always increasing between two ticks), of the call's limit
      const elapsed = Math.round((performance.now() - started) / 100) / 10;
      ctx.progress(elapsed, opts.totalMs / 1000, `${opts.message} (${Math.round(elapsed)} s)`);
    }, opts.intervalMs);
    timer.unref();
    waiter.promise.then((value) => {
      // resolved into a call that ended before it took the value (cancelled, closed, superseded): never lose it
      if (done || ctx.signal.aborted || !opts.isOpen()) {
        opts.undelivered?.(value);
        finish(null);
        return;
      }
      finish(value);
    });
    if (ctx.signal.aborted) onAbort();
    else if (superseded?.aborted) onSuperseded();
    else {
      ctx.signal.addEventListener('abort', onAbort, { once: true });
      superseded?.addEventListener('abort', onSuperseded, { once: true });
    }
  });
}

// ---------------------------------------------------------------------------
// schemas
// ---------------------------------------------------------------------------

const str = (description: string, extra: Partial<Extract<PropertySchema, { type: 'string' }>> = {}): PropertySchema => ({ type: 'string', description, ...extra });
const nonEmpty = (description: string): PropertySchema => ({ type: 'string', description, minLength: 1 });
const bool = (description: string): PropertySchema => ({ type: 'boolean', description });
const timeoutS: PropertySchema = { type: 'number', minimum: 0, description: 'Seconds to block at most (default and maximum: what your client allows, up to 540).' };
const progressFraction: PropertySchema = { type: 'number', minimum: 0, maximum: 1, description: 'Progress as a fraction, 0..1.' };
const compileId = (what: string): PropertySchema => nonEmpty(`Compile id (e.g. 20260928-181500)${what}.`);

function input(properties: Record<string, PropertySchema>, required: string[] = []): ObjectSchema {
  return { type: 'object', properties, required, additionalProperties: false };
}

/** An outputSchema: an object with these (loosely typed) properties; `required` ones always present. */
function output(properties: Record<string, JsonObject>, required: string[] = []): JsonObject {
  return { type: 'object', properties, ...(required.length ? { required } : {}) };
}
const OBJ = { type: 'object' };
const ARR = { type: 'array' };
const STR = { type: 'string' };
const NUM = { type: 'number' };
const BOOL = { type: 'boolean' };

const READ: ToolAnnotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const WRITE: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const IDEMPOTENT: ToolAnnotations = { ...WRITE, idempotentHint: true };

// ---------------------------------------------------------------------------
// tools
// ---------------------------------------------------------------------------

/** Longest agent name taken from `clientInfo` (untrusted; it is broadcast with the state). */
const MAX_CLIENT_NAME = 100;
/** The agent CLIs' `clientInfo.name` (lower case) → the name of the agent (spec §6.5 Presence). */
const KNOWN_CLIENTS: Readonly<Record<string, string>> = Object.assign(Object.create(null) as Record<string, string>, {
  'claude-code': 'Claude Code',
  'codex-mcp-client': 'Codex',
  opencode: 'OpenCode',
});

/**
 * The known agent CLI behind this `clientInfo.name` (any case): `claude-code`, `codex-mcp-client`, *(OpenCode)* `opencode`
 * (it sends no `title`). It is the program's own word, so it goes before the name a `hello` gives: models copy that one
 * from an example.
 */
export function knownAgentName(info: { name?: string } | undefined): string | undefined {
  return KNOWN_CLIENTS[(info?.name ?? '').trim().toLowerCase()];
}

/** The friendly agent name for a client that gave no name: a known agent CLI's, else the client's `title`, else its `name`. */
export function agentNameFor(info: { name?: string; title?: string } | undefined): string | undefined {
  const known = knownAgentName(info);
  if (known) return known;
  const name = (info?.name ?? '').trim();
  const friendly = (info?.title ?? '').trim() || name;
  return friendly ? friendly.slice(0, MAX_CLIENT_NAME) : undefined;
}

function askResult(dialog: DialogEntry): JsonObject {
  if (dialog.state === 'answered') return { status: 'answered', action: dialog.answer?.action ?? null, text: dialog.answer?.text ?? null, dialogId: dialog.id };
  if (dialog.state === 'cancelled') return { status: 'cancelled', dialogId: dialog.id };
  return { status: 'pending', dialogId: dialog.id, hint: PENDING_HINT };
}

function optString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/** The `report_error` arguments as a DiagnosticInput (exactly like the client's `error` command). */
export function diagnosticFromArgs(args: JsonObject): DiagnosticInput {
  const d: DiagnosticInput = { message: String(args.message) };
  if (typeof args.severity === 'string') d.severity = args.severity as DiagnosticInput['severity'];
  for (const [arg, field] of [
    ['code', 'code'],
    ['graph', 'graph'],
    ['node', 'node'],
    ['node_type', 'nodeType'],
    ['file', 'file'],
    ['compile_id', 'compileId'],
  ] as const) {
    const v = optString(args[arg]);
    if (v !== undefined) d[field] = v;
  }
  if (typeof args.line === 'number') d.line = args.line;
  const port = optString(args.port);
  if (port !== undefined) {
    const side = args.side === 'output' ? 'output' : 'input';
    const index = /^#([0-9]+)$/.exec(port);
    // a port given by name only: the index is looked up from the graph on disk (AgentOps.reportDiagnostics)
    d.port = (index ? { side, index: Number(index[1]) } : { side, name: port }) as DiagnosticInput['port'];
  }
  return d;
}

/** The attachment `file` argument as an asset path (`assets/<name>`; a bare name gets the folder), or null. */
export function attachmentPath(file: string): string | null {
  const p = file.includes('/') ? file : `${ASSETS_DIR}/${file}`;
  return isAssetPath(p) ? p : null;
}

/**
 * Read a regular file of at most `maxBytes` without following a symlink (POSIX: O_NOFOLLOW; Windows: lstat
 * checked by the index); null when what is there now (checked on the open handle) is not such a file.
 */
export async function readNoFollow(abs: string, maxBytes: number): Promise<Buffer | null> {
  const handle = await fsp.open(abs, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.size > maxBytes) return null;
    const buf = await handle.readFile();
    return buf.length <= maxBytes ? buf : null;
  } finally {
    await handle.close();
  }
}

/** Every halugraph tool, bound to one connection. */
export function halugraphTools(services: McpServices, session: ToolSession): McpTool[] {
  const { bridge, store, compiles, ops } = services;
  const logError = services.logError ?? defaultLogError;
  /** *(agent compiles)* Whose turn this session's calls are (bridge.ts). */
  const consumer = session.consumer ?? 'mcp';
  const intervalMs = session.progressIntervalMs ?? PROGRESS_INTERVAL_MS;
  /** An event a call took but could not deliver goes back — *(agent compiles)* a compile event only while still queued (http.ts `requeueUndelivered`). */
  const requeue = (event: AgentEvent): void => ops.requeueUndelivered(event);
  const alive = (ctx: RequestContext, slot?: AbortController) => () => session.isOpen() && !ctx.signal.aborted && !slot?.signal.aborted;

  /**
   * The call blocked on this connection (`wait_for_event`, or a dialog call that waits), as the signal that
   * supersedes it. An agent makes its calls one after another, so a call still blocked when the next one
   * starts to wait was given up by its client — Codex drops a call at its tool_timeout_sec without
   * `notifications/cancelled` — and must not take the next event or answer (spec §6.5 "Superseded calls").
   */
  let blocked: AbortController | null = null;
  /** A waiting call starts: supersede the call still blocked on this connection; this one takes its place. */
  const claimBlocking = (): AbortController => {
    blocked?.abort();
    const mine = new AbortController();
    blocked = mine;
    return mine;
  };
  const releaseBlocking = (mine: AbortController): void => {
    if (blocked === mine) blocked = null;
  };

  /** An answer that reached a call which could not deliver it becomes an answer event (as without a waiter). */
  const answerUndelivered = (dialog: DialogEntry): void => {
    if (dialog.state === 'answered') bridge.answerUndelivered(dialog.id);
  };

  /**
   * Block on a dialog for a call: the dialog when answered / cancelled / still open at the time limit — and
   * still open (as it was) when a newer call superseded this one; null when the call ended first (cancelled,
   * closed: the dialog stays open). A dialog call that returns at once (a closed dialog, no time) supersedes nothing.
   */
  const waitDialog = async (ctx: RequestContext, id: string, ms: number): Promise<DialogEntry | null> => {
    const before = bridge.dialog(id);
    const slot = before?.state === 'open' && ms > 0 && !bridge.closed ? claimBlocking() : null;
    try {
      const waiter = bridge.waitDialog(id, ms, { alive: alive(ctx, slot ?? undefined), consumer });
      const dialog = await awaitWaiter(ctx, waiter, {
        totalMs: ms,
        intervalMs,
        message: 'Waiting for the artist to answer in the halugraph UI',
        undelivered: answerUndelivered,
        isOpen: session.isOpen,
        superseded: slot?.signal,
      });
      if (dialog) ctx.onDropped(() => answerUndelivered(dialog));
      // superseded: the time-is-up result (an answer that arrived at that moment became an answer event)
      return dialog ?? (slot?.signal.aborted && before ? before : null);
    } finally {
      if (slot) releaseBlocking(slot);
    }
  };

  const tool = (def: Omit<McpTool, 'call'> & { run(args: JsonObject, ctx: RequestContext): Promise<ToolResult | JsonObject | null> }): McpTool => ({
    name: def.name,
    title: def.title,
    description: def.description,
    inputSchema: def.inputSchema,
    outputSchema: def.outputSchema,
    annotations: { title: def.title, ...def.annotations },
    async call(args, ctx) {
      try {
        const result = await def.run(args, ctx);
        if (result === null) return okResult({ cancelled: true }); // the call ended: the core sends nothing
        return RESULTS.has(result as ToolResult) ? (result as ToolResult) : okResult(result as JsonObject);
      } catch (err) {
        return toolErrorResult(err, logError);
      }
    },
  });

  /** What an `answer` event would say beside the answer (left out of the stored conversation, passed on by an assistant). */
  const hintOf = (dialog: DialogEntry): JsonObject => {
    const hint = bridge.answerHint(dialog);
    return hint ? { hint } : {};
  };

  const DIALOG_OUT = output({ dialog: OBJ, hint: STR }, ['dialog']);
  const COMPILE_OUT = output({ compile: OBJ }, ['compile']);
  const DIAGNOSTICS_OUT = output({ diagnostics: ARR }, ['diagnostics']);

  return [
    // ---- the loop -------------------------------------------------------------
    tool({
      name: 'hello',
      title: 'Connect to halugraph',
      description:
        'Call once when you start: connects you to the halugraph project the artist has open and returns the project info and the event loop to run (instructions). The artist sees you as connected.',
      inputSchema: input({ name: str('Leave this out: halugraph knows your client. Only an agent whose client has no name of its own gives one.') }),
      outputSchema: output({ project: OBJ, instructions: STR, pendingEvents: NUM, conversation: { type: 'array', items: OBJ } }, ['project', 'instructions', 'pendingEvents']),
      annotations: IDEMPOTENT,
      async run(args) {
        const client = session.clientInfo();
        const name = knownAgentName(client) ?? optString(typeof args.name === 'string' ? args.name.trim() : undefined) ?? agentNameFor(client);
        const hello = ops.hello(name, 'mcp', consumer);
        session.greeted(); // before the answer: the call may wait a moment for the stored conversation
        return { ...(await hello) };
      },
    }),
    tool({
      name: 'wait_for_event',
      title: 'Wait for the next event',
      description:
        'Blocks until the artist does something (compile request, message, dialog answer, cancel) and returns that event; do what its "instructions" field says, then call this again. A "timeout" event means nothing happened: call it again at once. Stop only on a "shutdown" event. Never run two at the same time.',
      inputSchema: input({ timeout_s: timeoutS }),
      outputSchema: output({ id: STR, type: STR, createdAt: STR, instructions: STR }, ['id', 'type', 'createdAt', 'instructions']),
      annotations: WRITE,
      async run(args, ctx) {
        const asked = blockMs(args.timeout_s, session.waitCapSeconds());
        const held = asked > 0 && ctx.hasProgressToken && session.clientInfo()?.name?.trim().toLowerCase() === 'opencode' && services.autoUnused?.() === true;
        const ms = held ? UNUSED_WAIT_MS : asked;
        session.greeted();
        // every wait_for_event (a poll too: it takes the queued event) supersedes the call still blocked here
        const slot = claimBlocking();
        let offUsed: (() => void) | undefined;
        try {
          // an agent resuming without hello (the relay reconnected after a crash) is named after its client
          const client = session.clientInfo();
          const waiter = bridge.wait(ms, { alive: alive(ctx, slot), transport: 'mcp', name: agentNameFor(client), known: knownAgentName(client) !== undefined, consumer });
          const end = Date.now() + asked;
          // (a clock that was set back never makes it longer than the cap)
          if (held) offUsed = services.onAutoUsed?.(() => waiter.endIn?.(Math.min(asked, Math.max(0, end - Date.now()))));
          const event = await awaitWaiter(ctx, waiter, { totalMs: ms, intervalMs, message: 'Waiting for the next event from the artist', undelivered: requeue, isOpen: session.isOpen, superseded: slot.signal });
          // superseded: the time-is-up result, so a client still listening reads a clean "call it again"
          if (!event) return slot.signal.aborted ? { ...bridge.inDialect(bridge.noEvent(), 'mcp') } : null;
          // the result may still not reach the client (cancelled / closed on its way out): then it goes back
          ctx.onDropped(() => requeue(event));
          return { ...bridge.inDialect(event, 'mcp') };
        } finally {
          offUsed?.();
          releaseBlocking(slot);
        }
      },
    }),
    tool({
      name: 'list_events',
      title: 'List queued events',
      description: 'The events waiting for you, oldest first, without taking them (wait_for_event takes them). Use it to check for a cancel of the compile you are working on.',
      inputSchema: input({}),
      outputSchema: output({ events: ARR }, ['events']),
      annotations: READ,
      async run() {
        return { events: bridge.peek({ consumer }).map((e) => bridge.inDialect(e, 'mcp')) };
      },
    }),

    // ---- talking to the artist -------------------------------------------------------
    tool({
      name: 'ask_user',
      title: 'Ask the artist',
      description:
        'Asks the artist a question in the halugraph UI ("Agent asks") and waits for the answer. Without choices they get a text field and "Submit"; with choices, one button each (plus a text field with input:true). kind:"say" shows a message they must read ("Agent says"): one "OK" unless choices, a text field only with input:true. Returns status "answered" (action, text), "cancelled", or "pending" — then the answer arrives later via wait_for_event as an "answer" event.',
      inputSchema: input(
        {
          question: nonEmpty('The question (markdown).'),
          title: str('Dialog title (default "Question from the agent"; with kind "say": "Message from the agent").'),
          choices: { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1, description: 'Button labels to choose from.' },
          input: bool('Show a text field (default: yes without choices, no with choices or kind "say").'),
          kind: str('"ask" (default): a question, shown as "Agent asks"; "say": a message to read, shown as "Agent says".', { enum: ['ask', 'say'] }),
          timeout_s: timeoutS,
        },
        ['question'],
      ),
      outputSchema: output({ status: { type: 'string', enum: ['answered', 'cancelled', 'pending'] }, dialogId: STR, action: {}, text: {}, hint: STR }, ['status', 'dialogId']),
      annotations: WRITE,
      async run(args, ctx) {
        const choices = Array.isArray(args.choices) ? (args.choices as string[]) : [];
        const kind = args.kind === 'say' ? 'say' : 'ask';
        // like the client's `ask`: a message to read has one "OK" and a text field only on request
        const withInput = choices.length || kind === 'say' ? args.input === true : args.input !== false;
        const actions = choices.length ? choices : [withInput && kind === 'ask' ? 'Submit' : 'OK'];
        const fallbackTitle = kind === 'say' ? DEFAULT_SAY_TITLE : DEFAULT_ASK_TITLE;
        const title = typeof args.title === 'string' && args.title.trim() ? args.title : fallbackTitle;
        const ms = blockMs(args.timeout_s, session.waitCapSeconds());
        const dialog = bridge.createDialog({ title, markdown: String(args.question), actions, input: withInput ? {} : null, kind }, 'agent', { consumer });
        if (ms === 0) return askResult(dialog);
        const answered = await waitDialog(ctx, dialog.id, ms);
        return answered && { ...askResult(answered), ...hintOf(answered) };
      },
    }),
    tool({
      name: 'show_dialog',
      title: 'Show a dialog',
      description:
        'Shows the artist a dialog with a markdown body in the halugraph UI (for longer answers, plans, reports, anything they must read now) with action buttons (default "OK") and optionally a text field. One button and no text field shows as "Agent says", anything else as "Agent asks" (kind overrides). Waits for the answer unless wait:false; returns the dialog (state open / answered / cancelled, answer).',
      inputSchema: input(
        {
          title: nonEmpty('Dialog title.'),
          markdown: str('The body (markdown).'),
          actions: { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1, description: 'Button labels (default ["OK"]).' },
          input: bool('Show a text field.'),
          kind: str('"say": a message to read ("Agent says"); "ask": a question ("Agent asks"). Default: "say" with one button and no text field, else "ask".', { enum: ['ask', 'say'] }),
          wait: bool('Wait for the answer (default true); false returns the open dialog at once.'),
          timeout_s: timeoutS,
        },
        ['title', 'markdown'],
      ),
      outputSchema: DIALOG_OUT,
      annotations: WRITE,
      async run(args, ctx) {
        const actions = Array.isArray(args.actions) ? (args.actions as string[]) : ['OK'];
        const kind = args.kind === 'ask' || args.kind === 'say' ? args.kind : undefined;
        const dialog = bridge.createDialog({ title: String(args.title), markdown: String(args.markdown), actions, input: args.input === true ? {} : null, kind }, 'agent', { consumer });
        const ms = args.wait === false ? 0 : blockMs(args.timeout_s, session.waitCapSeconds());
        if (ms === 0) return { dialog };
        const result = await waitDialog(ctx, dialog.id, ms);
        return result && { dialog: result, ...hintOf(result) };
      },
    }),
    tool({
      name: 'dialog_wait',
      title: 'Wait for a dialog',
      description: 'Waits until the artist answers or cancels a dialog (by its id) and returns it; returns it still open when the time is up.',
      inputSchema: input({ id: nonEmpty('Dialog id (dialogId from ask_user / show_dialog).'), timeout_s: timeoutS }, ['id']),
      outputSchema: DIALOG_OUT,
      annotations: READ,
      async run(args, ctx) {
        const dialog = await waitDialog(ctx, String(args.id), blockMs(args.timeout_s, session.waitCapSeconds()));
        return dialog && { dialog, ...hintOf(dialog) };
      },
    }),
    tool({
      name: 'dialog_cancel',
      title: 'Cancel a dialog',
      description: 'Withdraws a dialog you no longer need from the halugraph UI (no answer event follows). A closed dialog is returned unchanged.',
      inputSchema: input({ id: nonEmpty('Dialog id.') }, ['id']),
      outputSchema: DIALOG_OUT,
      annotations: IDEMPOTENT,
      async run(args) {
        return { dialog: bridge.cancelDialog(String(args.id)) };
      },
    }),
    tool({
      name: 'notify',
      title: 'Notify the artist',
      description: 'Shows the artist a short message (a toast) in the halugraph UI — for brief replies and results.',
      inputSchema: input(
        { message: nonEmpty('The message.'), level: str('info (default), success, warning or error.', { enum: ['info', 'success', 'warning', 'error'] }), title: str('Optional title.') },
        ['message'],
      ),
      outputSchema: output({ notification: OBJ }, ['notification']),
      annotations: WRITE,
      async run(args) {
        return { notification: bridge.notify({ message: String(args.message), level: args.level as never, title: optString(args.title), source: 'agent' }, { consumer }) };
      },
    }),
    tool({
      name: 'set_status',
      title: 'Set a status line',
      description: 'Sets a status line in the halugraph status bar, by key (use the key "agent" for what you are doing). The key "compile" belongs to halugraph: use compile_progress.',
      inputSchema: input(
        {
          key: nonEmpty('Status key, e.g. "agent".'),
          text: str('Status text.'),
          state: str('busy (default), idle, done or error.', { enum: ['idle', 'busy', 'done', 'error'] }),
          progress: progressFraction,
        },
        ['key', 'text'],
      ),
      outputSchema: output({ status: OBJ }, ['status']),
      annotations: IDEMPOTENT,
      async run(args) {
        if (args.key === COMPILE_STATUS_KEY) {
          return errorResult('the status key "compile" belongs to halugraph', 'Report compile progress with compile_progress {"id": "<compile id>", "text": "…", "progress": 0.5}; use the key "agent" for your own status.', 400);
        }
        const status = bridge.setStatus({ key: String(args.key), text: String(args.text), state: args.state as StatusState | undefined, progress: typeof args.progress === 'number' ? args.progress : undefined });
        return { status };
      },
    }),
    tool({
      name: 'clear_status',
      title: 'Clear a status line',
      description: 'Removes a status line from the halugraph status bar.',
      inputSchema: input({ key: nonEmpty('Status key.') }, ['key']),
      outputSchema: output({ removed: BOOL }, ['removed']),
      annotations: IDEMPOTENT,
      async run(args) {
        return { removed: bridge.removeStatus(String(args.key)) };
      },
    }),

    // ---- problems & log -------------------------------------------------------------
    tool({
      name: 'report_error',
      title: 'Report a problem',
      description:
        'Reports a problem to the artist\'s Problems panel, pointing at the graph / node / port it is about (during a compile always pass compile_id). port: a port name, or "#N" for the N-th port (0-based); side: input (default) or output.',
      inputSchema: input(
        {
          message: nonEmpty('What is wrong, in words the artist understands.'),
          severity: str('error (default), warning or info.', { enum: ['error', 'warning', 'info'] }),
          code: nonEmpty('A short kebab-case code, e.g. "bad-cutoff".'),
          graph: nonEmpty('Graph name.'),
          node: nonEmpty('Node id.'),
          port: nonEmpty('Port name, or #N.'),
          side: str('Port side: input (default) or output.', { enum: ['input', 'output'] }),
          node_type: nonEmpty('Node type name.'),
          file: nonEmpty('Project-relative file.'),
          line: { type: 'integer', minimum: 1, description: 'Line in the file (1-based).' },
          compile_id: compileId(' this problem belongs to'),
        },
        ['message'],
      ),
      outputSchema: DIAGNOSTICS_OUT,
      annotations: WRITE,
      async run(args) {
        return { diagnostics: await ops.reportDiagnostics([diagnosticFromArgs(args)]) };
      },
    }),
    tool({
      name: 'list_errors',
      title: 'List reported problems',
      description: 'The problems reported by agents and by halugraph (not the validator\'s: use validate).',
      inputSchema: input({}),
      outputSchema: DIAGNOSTICS_OUT,
      annotations: READ,
      async run() {
        return { diagnostics: bridge.diagnostics() };
      },
    }),
    tool({
      name: 'clear_errors',
      title: 'Clear reported problems',
      description: 'Removes the reported problems — all of them, or only those of one compile.',
      inputSchema: input({ compile_id: compileId(' whose problems to clear (default: all)') }),
      outputSchema: output({ removed: NUM, diagnostics: ARR }, ['removed', 'diagnostics']),
      annotations: IDEMPOTENT,
      async run(args) {
        const removed = bridge.clearDiagnostics(optString(args.compile_id));
        return { removed: removed.length, diagnostics: bridge.diagnostics() };
      },
    }),
    tool({
      name: 'log',
      title: 'Write to the agent log',
      // *(compile updates, spec §6.4)* the server ties the line to the compile the agent works on (bridge.ts)
      description:
        'Adds a line to the Agent timeline in the halugraph UI. During a compile (from its compile event until compile_done, a cancel or your next wait_for_event) it is an update the artist sees under that compile: one plain-words line per step — what you did, what comes next.',
      inputSchema: input({ text: nonEmpty('The log line.'), level: str('debug, info (default), warning or error.', { enum: ['debug', 'info', 'warning', 'error'] }) }, ['text']),
      outputSchema: output({ entry: OBJ }, ['entry']),
      annotations: WRITE,
      async run(args) {
        return { entry: bridge.log({ text: String(args.text), level: args.level as never, source: 'agent' }) };
      },
    }),

    // ---- compiles -----------------------------------------------------------------------
    tool({
      name: 'compile_start',
      title: 'Start a compile',
      description: 'Marks a compile as running (step 1 of a compile event). The id comes from the compile event.',
      inputSchema: input({ id: compileId('') }, ['id']),
      outputSchema: COMPILE_OUT,
      annotations: WRITE,
      async run(args) {
        return { compile: await ops.compileStart(String(args.id), consumer) };
      },
    }),
    tool({
      name: 'compile_progress',
      title: 'Report compile progress',
      description: 'Shows how far a running compile is, in the halugraph status bar.',
      inputSchema: input({ id: compileId(''), text: str('What you are doing, e.g. "Generating modules".'), progress: progressFraction }, ['id', 'text']),
      outputSchema: COMPILE_OUT,
      annotations: WRITE,
      async run(args) {
        return { compile: await ops.compileProgress(String(args.id), String(args.text), typeof args.progress === 'number' ? args.progress : undefined, consumer) };
      },
    }),
    tool({
      name: 'compile_done',
      title: 'Finish a compile',
      description:
        'Finishes a compile: succeeded (its build/<id>/index.html must exist; halugraph then serves it as the preview) or failed:true. The summary is one line the artist reads.',
      inputSchema: input({ id: compileId(''), failed: bool('The compile failed.'), summary: str('One line: what you built, or why it failed.') }, ['id']),
      outputSchema: COMPILE_OUT,
      annotations: WRITE,
      async run(args) {
        return { compile: await ops.compileDone(String(args.id), args.failed === true ? 'failed' : 'succeeded', optString(args.summary)) };
      },
    }),
    tool({
      name: 'list_compiles',
      title: 'List compiles',
      description: 'Every compile with its state, newest first.',
      inputSchema: input({}),
      outputSchema: output({ compiles: ARR }, ['compiles']),
      annotations: READ,
      async run() {
        return { compiles: compiles.list() };
      },
    }),
    // *(agent compiles, spec §5.6)* the client's `compile request`: AgentOps.requestCompile with this session as the consumer
    tool({
      name: 'compile_request',
      title: 'Request a compile',
      description:
        'Queues a compile — only while you handle a message the user typed that asks for a compile or a build of the app ("…and compile", "build it", "F5"; not "build me a node", which means make one), or whose steps say that it asks for a build, after validate; when in doubt, do not. Leave out graph for the main graph (what F5 compiles). Returns at once: finish the message (reply, set_status Ready), then the compile event comes from a later wait_for_event. A newer request of the same graph replaces one whose event you have not received. Refused while you work on a compile.',
      inputSchema: input({
        graph: str('Another graph with an App node, only when the user named it; default: the main graph.'),
        reason: str('One short line the user sees, e.g. "Added a reverb after the filter".'),
      }),
      outputSchema: output({ compile: OBJ, instructions: STR, replaced: ARR }, ['compile', 'instructions']),
      annotations: WRITE,
      async run(args) {
        const answer = await ops.requestCompile(args.graph, { by: 'agent', reason: args.reason, consumer, dialect: 'mcp' });
        return { ...answer } as unknown as JsonObject;
      },
    }),

    // ---- background tasks (spec §6.6) -----------------------------------------------------
    tool({
      name: 'task_start',
      title: 'Open a background task',
      description:
        'Opens a background task before you hand long work (a compile, anything over about two minutes) to an agent or workflow that runs in the background, so you stay free to talk to the artist. With compile_id it also starts that compile. Returns what to do next. Not for agents that cannot start background agents.',
      inputSchema: input(
        {
          title: nonEmpty('What the task does, in a few words the artist reads, e.g. "Compile main".'),
          compile_id: compileId(' the task builds'),
          kind: str('worker (default): one agent; workflow: several.', { enum: ['worker', 'workflow'] }),
        },
        ['title'],
      ),
      outputSchema: output({ task: OBJ, instructions: STR }, ['task', 'instructions']),
      annotations: WRITE,
      async run(args) {
        const started = await ops.taskStart({ title: args.title, compileId: args.compile_id, kind: args.kind }, { consumer, dialect: 'mcp' });
        return { ...started } as unknown as JsonObject;
      },
    }),
    tool({
      name: 'task_update',
      title: 'Report on a background task',
      description:
        'The background worker\'s report: one plain-words line per step, with progress. state "blocked" asks the lead for a decision (then end your turn); "done" or "failed" ends a task without a compile; a compile\'s task ends with compile_done.',
      inputSchema: input(
        {
          id: nonEmpty('Task id, e.g. "task-1a2b3c4d".'),
          text: nonEmpty('What you did and what comes next; for blocked: the question.'),
          progress: progressFraction,
          state: str('running (default), blocked, done, failed or cancelled.', { enum: ['running', 'blocked', 'done', 'failed', 'cancelled'] }),
        },
        ['id', 'text'],
      ),
      outputSchema: output({ task: OBJ }, ['task']),
      annotations: IDEMPOTENT,
      async run(args) {
        const updated = await ops.taskUpdate(String(args.id), { text: args.text, progress: args.progress, state: args.state });
        return { ...updated } as unknown as JsonObject;
      },
    }),
    tool({
      name: 'task_show',
      title: 'Show background tasks',
      description: 'With id: a task and the instructions of its worker. Without id: every open task and the ones that ended last.',
      inputSchema: input({ id: nonEmpty('Task id (default: list the tasks).') }),
      outputSchema: output({ task: OBJ, instructions: STR, tasks: ARR }),
      annotations: READ,
      async run(args) {
        const id = optString(args.id);
        return (id === undefined ? { tasks: bridge.tasks() } : { ...ops.taskShow(id, 'mcp') }) as unknown as JsonObject;
      },
    }),

    // ---- the project ----------------------------------------------------------------------
    tool({
      name: 'project_info',
      title: 'Project info',
      description: 'The project: its folder, name, main graph, the UI and preview URLs, the halugraph version (in a hosted workspace, hosted.localPreviewBaseUrl is the preview address you can open).',
      inputSchema: input({}),
      outputSchema: output({ root: STR, hlg: OBJ, version: STR, url: STR, previewBaseUrl: STR }, ['root', 'hlg', 'version', 'url']),
      annotations: READ,
      async run() {
        return { ...services.info() };
      },
    }),
    tool({
      name: 'list_graphs',
      title: 'List graphs',
      description: 'The graphs of the project (name and file).',
      inputSchema: input({}),
      outputSchema: output({ graphs: ARR }, ['graphs']),
      annotations: READ,
      async run() {
        return { graphs: await store.listGraphs() };
      },
    }),
    tool({
      name: 'list_nodes',
      title: 'List node types',
      description: 'The node types of the project (name, file, category).',
      inputSchema: input({}),
      outputSchema: output({ nodes: ARR }, ['nodes']),
      annotations: READ,
      async run() {
        return { nodes: await store.listNodes({ category: true }) };
      },
    }),
    tool({
      name: 'get_graph',
      title: 'Read a graph',
      description:
        'A graph: its YAML text and parsed form; resolved:true gives the resolved graph (nodes with their node types, edges, subgraphs, attachments with their facts). compile_id reads it from that compile\'s snapshot (implies resolved) — use that during a compile.',
      inputSchema: input({ name: nonEmpty('Graph name, e.g. "main" or "synth/voice".'), resolved: bool('Resolve it.'), compile_id: compileId(' to read the snapshot of') }, ['name']),
      outputSchema: output({ name: STR }, ['name']),
      annotations: READ,
      async run(args) {
        const name = String(args.name);
        const compile = optString(args.compile_id);
        if (args.resolved === true || compile !== undefined) return { ...(await ops.resolvedGraph(name, compile)) };
        const graph = await store.readGraph(name);
        if (!graph) throw await store.unknownGraph(name, 404);
        return { ...graph };
      },
    }),
    tool({
      name: 'edit_graphs',
      title: 'Change graphs',
      description:
        'Changes graphs: a batch of operations, applied in order, all or nothing. halugraph adds the ports of a node\'s type, writes both ends of every wire, keeps subgraph nodes in step with the graph they call, places new nodes and checks the result. When an operation fails nothing is written and the error names it. Read the graph first (get_graph). A part of its own goes into a subgraph: create_graph and its nodes, then in the caller a node of type "subgraph" with "graph". Example: {"summary":"Added a volume knob","ops":[{"op":"add_node","graph":"main","node":{"id":"volume","type":"ui/knob","action":"Volume, 0 to 100 %"}},{"op":"connect","graph":"main","from":"volume.value","to":"vca.gain"}]}',
      inputSchema: input(
        {
          ops: {
            type: 'array',
            items: { type: 'object' },
            description:
              'Each is {op, graph, …}. create_graph: description?, kind? ("map"). set_graph: description. rename_graph: to. delete_graph. add_node: node {id?, type, action?, label?, graph? (what a subgraph calls), inputs? and outputs? (extra ports [{name, description?}]), function?, approach?, deliverables?, preconditions?, status?, became?, position?}. set_node: id, set (the same fields without id, type and ports; null removes one). set_type: id, type. rename_node: id, to. remove_node: id. set_port: id, side (input or output), port, name?, description?. remove_port: id, side, port. connect, disconnect: from "node.output", to "node.input". order: to (an input), from (its wires in the new order). extract: nodes (ids), to (the new graph). tidy.',
          },
          summary: str('One line the user reads: what this changes for them.'),
        },
        ['ops'],
      ),
      outputSchema: output({ changes: ARR, diagnostics: ARR, note: STR }, ['changes', 'diagnostics']),
      annotations: WRITE,
      async run(args) {
        return { ...(await ops.editGraphs(args)) } as unknown as JsonObject;
      },
    }),
    tool({
      name: 'get_node',
      title: 'Read a node type',
      description: 'A node type: its YAML text and parsed form.',
      inputSchema: input({ name: nonEmpty('Node type name, e.g. "audio/dac".') }, ['name']),
      outputSchema: output({ name: STR, file: STR, text: STR, nodeType: OBJ, diagnostics: ARR }, ['name', 'file', 'text', 'nodeType', 'diagnostics']),
      annotations: READ,
      async run(args) {
        const name = String(args.name);
        const node = await store.readNode(name);
        if (!node) throw new StoreError(404, `unknown node type "${name}"`, 'List the node types with list_nodes.');
        return { ...node };
      },
    }),
    tool({
      name: 'validate',
      title: 'Validate',
      description: 'Checks the project (or one graph) the way halugraph\'s validator does and returns the problems found.',
      inputSchema: input({ graph: nonEmpty('Only this graph.') }),
      outputSchema: DIAGNOSTICS_OUT,
      annotations: READ,
      async run(args) {
        return { diagnostics: await store.validate(optString(args.graph)) };
      },
    }),
    tool({
      name: 'get_attachment',
      title: 'Look at an attachment',
      description:
        'An attachment of a node (a reference sketch, screenshot, mood board, sample …) by its "file" from get_graph resolved. PNG / JPEG / GIF / WebP images up to 4 MB come back as an image you can see; other files as their facts and path (open those with your file viewer). During a compile pass compile_id to read the snapshot\'s copy.',
      inputSchema: input({ file: nonEmpty('The attachment\'s file, e.g. "assets/3f9a2c1be07d44aa-sketch.png".'), compile_id: compileId(' whose snapshot to read') }, ['file']),
      outputSchema: output({ file: STR, path: STR, mime: STR, size: NUM, kind: STR, shown: BOOL }, ['file', 'path', 'mime', 'size', 'kind', 'shown']),
      annotations: READ,
      async run(args) {
        const file = attachmentPath(String(args.file));
        if (!file) {
          return errorResult(
            `${JSON.stringify(args.file)} is not an attachment file`,
            'Pass the attachment\'s "file" exactly as get_graph {"name": "<graph>", "resolved": true} lists it, e.g. "assets/3f9a2c1be07d44aa-sketch.png".',
            400,
          );
        }
        const name = path.posix.basename(file);
        const compile = optString(args.compile_id);
        let dir: string;
        let index: AssetIndex;
        if (compile !== undefined) {
          if (!isCompileId(compile) || !compiles.get(compile)) throw new StoreError(404, `unknown compile ${JSON.stringify(compile)}`, 'Use the compile id from the compile event (list them with list_compiles).');
          dir = compilePaths(compile).input;
          index = new AssetIndex(path.join(services.root, ...dir.split('/')));
        } else {
          dir = '';
          index = store.assets;
        }
        const found = await index.open(name);
        const rel = dir ? `${dir}/${ASSETS_DIR}/${name}` : `${ASSETS_DIR}/${name}`;
        if (!found) {
          const where = compile !== undefined ? `the snapshot of compile ${compile} (${dir}/${ASSETS_DIR}/)` : `the project's ${ASSETS_DIR}/ folder`;
          return errorResult(`attachment ${file} is not in ${where}`, 'Check the file name with get_graph … resolved:true; a missing file is reported by validate as missing-attachment.', 404);
        }
        return attachmentResult(found.abs, found.info, rel);
      },
    }),
  ];
}

/** The get_attachment result for a found asset (see the module header). */
async function attachmentResult(abs: string, info: AssetInfo, rel: string): Promise<ToolResult> {
  const facts: JsonObject = { ...info, path: rel, kind: attachmentKind({ mime: info.mime, file: info.file }) };
  if (!IMAGE_MIME_TYPES.includes(info.mime)) {
    return okResult({ ...facts, shown: false, reason: `not a PNG / JPEG / GIF / WebP image (${info.mime})`, hint: `Open it with your file viewer: ${rel}` });
  }
  if (info.size > MAX_IMAGE_BYTES) {
    return okResult({ ...facts, shown: false, reason: `too large to show (${formatMb(info.size)}; images up to ${formatMb(MAX_IMAGE_BYTES)} are shown)`, hint: `Open it with your file viewer: ${rel}` });
  }
  // the open handle decides: a file deleted / swapped since the index looked is described, not an error
  const bytes = await readNoFollow(abs, MAX_IMAGE_BYTES).catch(() => null);
  if (!bytes) return okResult({ ...facts, shown: false, reason: 'the file changed while it was read', hint: `Open it with your file viewer: ${rel}` });
  return okResult({ ...facts, shown: true }, [{ type: 'image', data: bytes.toString('base64'), mimeType: info.mime }]);
}
