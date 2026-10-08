/**
 * The halugraph HTTP API (spec §5.4) and the UI, as one Express app. The same app is served over TCP
 * (browser, tests) and the unix socket (python agent client); see server.ts.
 *
 * Layers, in order: security guard (§5.3: Host / Origin / Fetch Metadata / JSON content type — except
 * the raw attachment upload `PUT /api/assets`, §12; CORP same-origin) → JSON body parser (10 MB; skipped
 * for that upload) → agent presence (`x-halugraph-client: agent` →
 * bridge.touch()) → `/api/*` routes → `/preview/*` → 302 to the preview origin (previews are served by
 * their own listener, preview.ts, so generated apps cannot call this API; *(M7)* hosted: always the listener's
 * fixed local origin `hosted.localPreviewBaseUrl`, spec §13.7 Preview access) → no framing by other origins
 * (clickjacking) → the UI build (SPA fallback; deep paths → 302 `/`; the page carries the terminal token as
 * a meta tag, §11) or a "UI not built" page → JSON 404 → error handler. `/api/terminals*` and
 * `/api/agents/*` (M5, terminal/routes.ts) answer only over TCP and only with the terminal token.
 *
 * Errors: StoreError → its status with `{ error, hint }`; body-parser errors → 400 / 413 / 415; anything
 * else → 500 `{ error, hint }` (and logged). Validation lives in the core modules (store, compiles,
 * bridge) wherever possible; this file maps requests onto them and adds the cross-module behaviour:
 * compile events + the `compile` status + compile notifications (§5.6), long-poll plumbing (§6.2, §6.3).
 *
 * *(M6)* The agent operations with cross-module behaviour (hello, the compile lifecycle with its status and
 * notifications, resolved graphs, agent diagnostics) live in `createAgentOps(ctx)`: the routes below and
 * the MCP tools (mcp/tools.ts) call the same functions. Events are queued with their MCP text too
 * (`bridge.enqueue(event, { mcpInstructions })`, instructions.ts dialect `mcp`).
 *
 * *(compile updates, spec §6.4, §5.6)* A successful compile start / progress ties the agent's log lines to that
 * compile (`bridge.setAgentCompile`, after the call succeeded — a refused one ties nothing); `compile done` and a
 * cancel end the tie (`bridge.compileEnded`: later lines are ordinary lines, not hidden in the ended card); the server's own
 * lines about a compile (requested, prepared, the seed-copy warning, cancelled, `Build … ready` / `failed`) carry
 * `compileId` — `Compile <id> deleted` stays an ordinary line. `POST /api/agent/log` passes only `text` and `level`:
 * an agent cannot name the compile itself.
 *
 * *(installers, spec §14.2, §14.7)* `GET /api/dependencies[?refresh=1]`: the dependency report
 * (`desktop/deps.ts` `dependencyReport`, or `AppContext.dependencies`), computed at the first request, kept, and
 * computed again with `refresh=1`; a failed computation is not kept; in cloud mode (`ProjectInfo.hosted`) the route
 * answers like an unknown one (404). `ProjectInfo.install` (an installed copy only): `AppContext.install`
 * (`installInfoSource(appDir)`) is read again before `GET /api/project` and `GET /api/state` answer — the background
 * updater may have installed a release since — and keeps its last answer for `info()` (the WebSocket states).
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import express, { type ErrorRequestHandler, type Express, type Request, type RequestHandler, type Response } from 'express';
import {
  AGENT_CLIENT_HEADER,
  AGENT_CLIENT_VALUE,
  MCP_PATH,
  MCP_UPGRADE_PROTOCOL,
  type ActivityResponse,
  type AgentMessageResponse,
  type DependencyReport,
  type CompileCancelResponse,
  type CompileDeleteResponse,
  type DeleteEntityResponse,
  type DiagnosticDismissResponse,
  type DiagnosticsClearResponse,
  type DialogListResponse,
  type DialogRequest,
  type HelloResponse,
  type LogResponse,
  type PutGraphResponse,
  type PutNodeResponse,
  type SaveRequest,
  type ShutdownResponse,
  type StatusDeleteResponse,
  type StatusRequest,
  TERMINAL_TOKEN_META,
} from '../shared/api';
import { isValidEntityName } from '../shared/names';
import { resolveProjectGraph } from '../shared/resolve';
import type { CompileEvent, CompileRecord, Diagnostic, DiagnosticInput, GraphDoc, InstallInfo, MessageEvent, ProjectContext, ProjectInfo, ResolvedGraph } from '../shared/types';
import { startAgentCommand } from '../shared/shellCommands';
import { getOwn } from '../shared/util';
import { AgentActivity, isAgentActivityRequest } from './activity';
import type { AgentBridge, AgentTransport } from './bridge';
import { assetRouter } from './assetRoutes';
import { type CompileManager, type CompilePreparation, SEED_COPY_FAILED, externalLoadLogText, previewPath } from './compiles';
import type { Git } from './git';
import { GitRemoteService, gitRouter } from './gitRoutes';
import { htmlPage, injectMeta } from './html';
import { dependencyReport } from './desktop/deps';
import { installInfo } from './desktop/install';
import { cancelInstructions, compileInstructions, helloInstructions, messageInstructions } from './instructions';
import { DISK_FULL_HINT, StoreError, assertEntityName, entityFile, isDiskFullError, isStoreError } from './paths';
import { AGENT_PROMPT, userShell } from './platform';
import { BODY_LIMIT_BYTES, isTcpRequest, isUnixSocketRequest, jsonBody, parseHostHeader, securityGuard, type SecurityOptions } from './security';
import { HeadTracker, buildServerState } from './state';
import { isCanonicalRequest } from './staticGuard';
import type { ProjectStore } from './store';
import { terminalApi, type TerminalAccess, type TerminalRoutePlugin } from './terminal/routes';

/** Default long-poll of `wait` in seconds (spec §6.1). */
export const DEFAULT_WAIT_SECONDS = 540;
/** Upper clamp of every long-poll in seconds (api.ts WaitRequest / DialogRequest). */
export const MAX_WAIT_SECONDS = 3600;
export const DEFAULT_HISTORY_LIMIT = 50;
export const MAX_HISTORY_LIMIT = 1000;
/** Key of the status that mirrors the compile pipeline. */
export const COMPILE_STATUS_KEY = 'compile';
export const WAITING_FOR_AGENT = 'Waiting for agent…';

export interface AppContext {
  /** Absolute project root. */
  root: string;
  store: ProjectStore;
  git: Git;
  compiles: CompileManager;
  bridge: AgentBridge;
  /** Current ProjectInfo (called per request: `.hlg` and the URL may change). */
  info: () => ProjectInfo;
  /** Built UI (`dist/ui`), or null → "UI not built" page. */
  uiDir: string | null;
  /** Called after `POST /api/shutdown` has been answered. */
  onShutdown: () => void;
  /** Short HEAD cache (created from `git` when omitted). */
  head?: HeadTracker;
  /** Host / Origin rules; defaults: host 127.0.0.1, port unknown (any port of an allowed host). */
  security?: Partial<SecurityOptions>;
  /** Per-file attachment upload limit in bytes (default 50 MB; `--max-attachment-mb`). */
  maxAttachmentBytes?: number;
  /**
   * *(M5, spec §11)* Terminals: `/api/terminals*` (+ `/api/agents/*` from the plugins), the token in the
   * served index.html and `ServerState.terminals`. Omitted → none of it (the routes answer 404).
   */
  terminals?: { access: TerminalAccess; plugins?: readonly TerminalRoutePlugin[] };
  /** *(M6)* The agent operations shared with the MCP endpoint (created from this context when omitted). */
  ops?: AgentOps;
  /**
   * *(M7, spec §13.8)* Push / pull (`/api/git/*`). Omitted → one is created from this context (server.ts passes its
   * own, so shutdown can stop a running git).
   */
  gitRemote?: GitRemoteService;
  /**
   * *(M7, spec §13.4)* `GET /api/activity`: the agent's activity (noted here for HTTP, by mcp/session.ts for MCP)
   * and the open `/ws` connections. Omitted → a tracker of its own and 0 UI clients.
   */
  activity?: { agent: AgentActivity; uiClients: () => number };
  /**
   * *(installers, spec §14.2)* Computes `GET /api/dependencies` (default `dependencyReport()` with the process's
   * environment). Called at the first request and for each `?refresh=1`.
   */
  dependencies?: () => Promise<DependencyReport>;
  /**
   * *(installers, spec §14.7)* `ProjectInfo.install` (`installInfoSource(appDir())` in server.ts, which also puts
   * `install.get()` into `info()`). Omitted → no `install` from these routes.
   */
  install?: InstallInfoSource;
}

/** *(installers, spec §14.7)* `ProjectInfo.install` of a server: the last reading, and a fresh one on demand. */
export interface InstallInfoSource {
  /** The last reading (undefined: not an installed copy, or not read yet). */
  get(): InstallInfo | undefined;
  /** Read again; a failing read keeps the last answer. Never rejects. */
  refresh(): Promise<InstallInfo | undefined>;
}

/** An `InstallInfoSource` over `read` (null = not an installed copy). */
export function createInstallInfoSource(read: () => Promise<InstallInfo | null>): InstallInfoSource {
  let last: InstallInfo | undefined;
  return {
    get: () => last,
    async refresh() {
      try {
        last = (await read()) ?? undefined;
      } catch {
        // keep the last answer: the project's routes never fail over an unreadable install folder
      }
      return last;
    },
  };
}

/** `ProjectInfo.install` for a server whose code runs from `app` (`appDir()`): `installInfo` (an installed copy only). */
export function installInfoSource(app: string, platform: NodeJS.Platform = process.platform): InstallInfoSource {
  return createInstallInfoSource(() => installInfo(app, platform));
}

// ---------------------------------------------------------------------------
// agent operations (HTTP routes + MCP tools)
// ---------------------------------------------------------------------------

/** *(M6)* What the agent can do that spans several modules — one implementation for HTTP and MCP. */
export interface AgentOps {
  /** `hello`: presence (name, transport), a log line, and the answer with the loop in the transport's dialect. */
  hello(name: string | undefined, transport: AgentTransport): HelloResponse;
  /** Mirror the oldest active compile in the `compile` status (or remove it). */
  syncCompileStatus(): void;
  compileStart(id: string): Promise<CompileRecord>;
  compileProgress(id: string, text: string, progress?: number): Promise<CompileRecord>;
  /** Finish a compile (+ the success / failure notification when its state changed). */
  compileDone(id: string, status: 'succeeded' | 'failed', summary?: string): Promise<CompileRecord>;
  /** The graph resolved from the project, or from compile `compile`'s snapshot. */
  resolvedGraph(name: string, compile?: string): Promise<ResolvedGraph>;
  /** Agent diagnostics (port names resolved to indexes from the graphs on disk). */
  reportDiagnostics(inputs: unknown): Promise<Diagnostic[]>;
}

export function createAgentOps(ctx: Pick<AppContext, 'root' | 'store' | 'compiles' | 'bridge' | 'info'>): AgentOps {
  const { store, compiles, bridge } = ctx;
  const syncCompileStatus = (): void => {
    const active = compiles
      .list()
      .filter((r) => r.state === 'queued' || r.state === 'running')
      .reverse();
    const running = active.find((r) => r.state === 'running');
    const preparing = active.find((r) => r.preparingFrom !== undefined);
    if (running) {
      bridge.setStatus({ key: COMPILE_STATUS_KEY, text: running.progress?.text || `Compiling ${running.graph}…`, state: 'busy', progress: running.progress?.value });
    } else if (preparing) {
      bridge.setStatus({ key: COMPILE_STATUS_KEY, text: preparingText(preparing), state: 'busy' });
    } else if (active.length) {
      bridge.setStatus({ key: COMPILE_STATUS_KEY, text: WAITING_FOR_AGENT, state: 'busy' });
    } else {
      bridge.removeStatus(COMPILE_STATUS_KEY);
    }
  };
  return {
    hello(name, transport) {
      bridge.hello(name, transport);
      bridge.log({ source: 'server', text: `Agent connected${name?.trim() ? `: ${name.trim()}` : ''}${transport === 'mcp' ? ' (MCP)' : ''}` });
      const project = ctx.info();
      const instructions = helloInstructions({
        project,
        pendingEvents: bridge.pendingEvents,
        openDialogs: bridge.openDialogs().length,
        agentName: bridge.presence().name,
        dialect: transport === 'mcp' ? 'mcp' : 'cli',
      });
      return { project, instructions, pendingEvents: bridge.pendingEvents };
    },
    syncCompileStatus,
    async compileStart(id) {
      const record = await compiles.start(id);
      bridge.setAgentCompile(record.id); // *(compile updates)* the agent's lines belong to it now
      syncCompileStatus();
      return record;
    },
    async compileProgress(id, text, progress) {
      const record = await compiles.progress(id, text, progress);
      bridge.setAgentCompile(record.id);
      syncCompileStatus();
      return record;
    },
    async compileDone(id, status, summary) {
      const before = compiles.get(id);
      const record = await compiles.done(id, status, summary);
      bridge.compileEnded(record.id); // *(compile updates)* the agent's lines after it are ordinary lines
      if (before && (before.state !== record.state || before.finishedAt !== record.finishedAt)) announceDone(bridge, record);
      // *(plugins, spec §5 compile/done)* the build loads something from another site: warnings in Problems (once)
      const loads = compiles.takeBuildWarnings(record.id);
      if (loads.length) {
        bridge.addDiagnostics(loads, 'server');
        bridge.log({ source: 'server', level: 'warning', text: externalLoadLogText(record.id, loads), compileId: record.id });
      }
      syncCompileStatus();
      return record;
    },
    async resolvedGraph(name, compile) {
      assertEntityName('graph', name);
      let pctx: ProjectContext;
      if (compile !== undefined) {
        pctx = await compiles.snapshotContext(compile);
        if (!getOwn(pctx.graphs, name)) {
          const known = Object.keys(pctx.graphs).sort();
          throw new StoreError(404, `graph "${name}" is not in the snapshot of compile ${compile}`, known.length ? `Graphs in that snapshot: ${known.slice(0, 20).join(', ')}` : 'That snapshot has no graphs.');
        }
      } else {
        pctx = (await store.loadContext()).ctx;
        if (!getOwn(pctx.graphs, name)) throw await store.unknownGraph(name, 404);
      }
      return resolveProjectGraph(name, pctx);
    },
    async reportDiagnostics(inputs) {
      await resolvePortIndexes(store, inputs);
      return bridge.addDiagnostics(inputs as DiagnosticInput[], 'agent');
    },
  };
}

// ---------------------------------------------------------------------------
// request helpers
// ---------------------------------------------------------------------------

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The JSON body as an object ({} when empty); a list / plain value → 400. */
function bodyOf(req: Request): Record<string, unknown> {
  const body: unknown = req.body;
  if (body === undefined || body === null) return {};
  if (!isPlainObject(body)) throw new StoreError(400, 'the request body must be a JSON object', 'Send a JSON object ({…}), not a list or a plain value.');
  return body;
}

/** A query parameter given at most once. */
function queryParam(req: Request, name: string): string | undefined {
  const value = req.query[name];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new StoreError(400, `query parameter "${name}" must be given once`, `Pass ?${name}=<value> a single time.`);
  return value;
}

function requiredQuery(req: Request, name: string, hint: string): string {
  const value = queryParam(req, name);
  if (value === undefined || value === '') throw new StoreError(400, `missing query parameter "${name}"`, hint);
  return value;
}

function requiredString(body: Record<string, unknown>, field: string, hint: string): string {
  const value = body[field];
  if (typeof value !== 'string' || !value.trim()) throw new StoreError(400, `"${field}" must be a non-empty string`, hint);
  return value;
}

function optionalString(body: Record<string, unknown>, field: string): string | undefined {
  const value = body[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new StoreError(400, `"${field}" must be a string`, `Send ${field} as text.`);
  return value;
}

/** Seconds from a body field / query value → milliseconds, clamped to [0, 3600] s. */
function waitMs(value: unknown, fallbackSeconds: number, field: string): number {
  if (value === undefined || value === null || value === '') return fallbackSeconds * 1000;
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN;
  if (!Number.isFinite(n)) throw new StoreError(400, `"${field}" must be a number of seconds`, `Pass ${field} as seconds between 0 and ${MAX_WAIT_SECONDS}.`);
  return Math.min(MAX_WAIT_SECONDS, Math.max(0, n)) * 1000;
}

/** Is the long-poll's connection still there? */
function connectionAlive(res: Response): () => boolean {
  return () => !res.destroyed && !res.writableEnded && res.socket != null && !res.socket.destroyed;
}

/** Withdraw a long-poll when its connection closes before the answer was written. */
function cancelOnClose(res: Response, cancel: () => void): void {
  res.on('close', () => {
    if (!res.writableFinished) cancel();
  });
}

const UI_NOT_BUILT_PAGE = htmlPage(
  'UI not built — run npm run build',
  `<p>The halugraph server is running, but it found no built web UI (<code>dist/ui/index.html</code>).</p>
<p>In the halugraph checkout run <code>npm run build</code> and reload this page — or start the server with <code>--ui-dir &lt;folder&gt;</code>. The API is available under <code>/api/</code>.</p>`,
);

// ---------------------------------------------------------------------------
// the app
// ---------------------------------------------------------------------------

/** Build the Express app for one project. */
export function createApp(ctx: AppContext): Express {
  const head = ctx.head ?? new HeadTracker(ctx.git);
  const security: SecurityOptions = {
    host: ctx.security?.host ?? '127.0.0.1',
    port: ctx.security?.port ?? (() => null),
    allowOrigins: ctx.security?.allowOrigins ?? [],
  };
  const app = express();
  app.disable('x-powered-by');
  app.use(securityGuard(security));
  app.use(jsonBody());
  const activity = ctx.activity ?? { agent: new AgentActivity(), uiClients: () => 0 };
  app.use((req, _res, next) => {
    if (req.get(AGENT_CLIENT_HEADER) === AGENT_CLIENT_VALUE) {
      ctx.bridge.touch();
      // *(M7)* the cloud's idle rule: everything but hello / ping / wait / events (spec §13.4)
      if (isAgentActivityRequest(req.method, req.path)) activity.agent.note();
    }
    next();
  });
  app.use('/api', apiRouter({ ...ctx, activity }, head));
  // *(M6)* `/mcp` is an upgrade endpoint (mcp/endpoint.ts); a plain request gets told how to use it
  app.all(MCP_PATH, (_req, res) => {
    res.setHeader('Upgrade', MCP_UPGRADE_PROTOCOL);
    res.status(426).json({
      error: `${MCP_PATH} is the MCP endpoint: it needs "Connection: Upgrade" and "Upgrade: ${MCP_UPGRADE_PROTOCOL}"`,
      hint: 'Agents connect through the project\'s relay: node tools/cmd/halugraph-mcp.mjs (configured in .mcp.json, .codex/config.toml and opencode.json).',
    });
  });
  app.use('/preview', previewRedirect(ctx));
  app.use(noFraming);
  for (const handler of uiHandlers(ctx.uiDir, ctx.terminals?.access.token)) app.use(handler);
  app.use((req, res) => {
    res.status(404).json({ error: `not found: ${req.method} ${req.path}`, hint: 'The UI is at /, the API under /api/, previews under /preview/<id>/.' });
  });
  app.use(errorHandler);
  return app;
}

// ---------------------------------------------------------------------------
// /api
// ---------------------------------------------------------------------------

function apiRouter(ctx: AppContext, head: HeadTracker): express.Router {
  const { store, git, compiles, bridge } = ctx;
  const ops = ctx.ops ?? createAgentOps(ctx);
  const api = express.Router();

  // ---- project & files ------------------------------------------------------

  /** *(installers)* `info()` with `install` read again (an installed copy only; spec §14.7). */
  const freshInfo = async (): Promise<ProjectInfo> => {
    if (!ctx.install) return ctx.info();
    const install = await ctx.install.refresh();
    const { install: _old, ...info } = ctx.info();
    return install ? { ...info, install } : info;
  };

  api.get('/project', async (_req, res) => {
    res.json(await freshInfo());
  });

  api.get('/state', async (_req, res) => {
    const [info] = await Promise.all([freshInfo(), head.refresh(), store.assets.list()]);
    const state = buildServerState({ info, bridge, compiles, head: head.get(), assets: store.assets.current() });
    if (ctx.terminals) state.terminals = ctx.terminals.access.manager.list();
    res.json(state);
  });

  api.get('/all', async (_req, res) => {
    res.json(await store.loadAll());
  });

  api.get('/graphs', async (_req, res) => {
    res.json({ graphs: await store.listGraphs() });
  });

  api.get('/nodes', async (_req, res) => {
    res.json({ nodes: await store.listNodes({ category: true }) });
  });

  const NAME_HINT = {
    graph: 'Pass the graph name as ?name=<name>, e.g. ?name=main or ?name=synth/voice (list them with GET /api/graphs).',
    node: 'Pass the node type name as ?name=<name>, e.g. ?name=audio/dac (list them with GET /api/nodes).',
  };

  api.get('/graph', async (req, res) => {
    const name = requiredQuery(req, 'name', NAME_HINT.graph);
    const graph = await store.readGraph(name);
    if (!graph) throw await store.unknownGraph(name, 404);
    res.json(graph);
  });

  api.put('/graph', async (req, res) => {
    const name = requiredQuery(req, 'name', NAME_HINT.graph);
    const body = bodyOf(req);
    const input = typeof body.text === 'string' ? body.text : body.graph;
    if (typeof input !== 'string' && !isPlainObject(input)) {
      throw new StoreError(400, 'expected "graph" (an object) or "text" (YAML)', 'Send {"graph": {"description": "…", "nodes": [...]}} or {"text": "<yaml>"}.');
    }
    const written = await store.writeGraph(name, input as GraphDoc | string);
    const fresh = await store.readGraph(name);
    if (!fresh) throw new StoreError(500, `graph "${name}" vanished right after it was written`, 'Something else deleted the file — write it again.');
    res.json({ ...fresh, created: written.created, changed: written.changed } satisfies PutGraphResponse);
  });

  api.delete('/graph', async (req, res) => {
    const name = requiredQuery(req, 'name', NAME_HINT.graph);
    const deleted = await store.deleteGraph(name);
    if (!deleted.length) throw await store.unknownGraph(name, 404);
    res.json({ deleted } satisfies DeleteEntityResponse);
  });

  api.get('/node', async (req, res) => {
    const name = requiredQuery(req, 'name', NAME_HINT.node);
    const node = await store.readNode(name);
    if (!node) throw new StoreError(404, `unknown node type "${name}"`, 'List the node types with GET /api/nodes (client: nodes).');
    res.json(node);
  });

  api.put('/node', async (req, res) => {
    const name = requiredQuery(req, 'name', NAME_HINT.node);
    const body = bodyOf(req);
    const input = typeof body.text === 'string' ? body.text : body.nodeType;
    if (typeof input !== 'string' && !isPlainObject(input)) {
      throw new StoreError(400, 'expected "nodeType" (an object) or "text" (YAML)', 'Send {"nodeType": {"function": "…", …}} or {"text": "<yaml>"}.');
    }
    const written = await store.writeNode(name, input as string);
    const fresh = await store.readNode(name);
    if (!fresh) throw new StoreError(500, `node type "${name}" vanished right after it was written`, 'Something else deleted the file — write it again.');
    res.json({ ...fresh, created: written.created, changed: written.changed } satisfies PutNodeResponse);
  });

  api.delete('/node', async (req, res) => {
    const name = requiredQuery(req, 'name', NAME_HINT.node);
    const deleted = await store.deleteNode(name);
    if (!deleted.length) throw new StoreError(404, `unknown node type "${name}"`, 'List the node types with GET /api/nodes (client: nodes).');
    res.json({ deleted } satisfies DeleteEntityResponse);
  });

  api.post('/save', async (req, res) => {
    const body: unknown = req.body ?? {};
    if (!isPlainObject(body)) throw new StoreError(400, 'save request must be a JSON object', 'Send {"graphs": {…}, "nodes": {…}, "deleted": {…}, "message": "…"}.');
    const result = await store.save(body as SaveRequest, git);
    await head.refresh();
    res.json(result);
  });

  api.get('/history', async (req, res) => {
    const raw = queryParam(req, 'limit');
    let limit = DEFAULT_HISTORY_LIMIT;
    if (raw !== undefined) {
      limit = Number(raw);
      if (!/^\d+$/.test(raw) || !Number.isInteger(limit) || limit < 1) {
        throw new StoreError(400, `"limit" must be a whole number >= 1 (got ${JSON.stringify(raw)})`, `Pass ?limit=50 (at most ${MAX_HISTORY_LIMIT}).`);
      }
      limit = Math.min(limit, MAX_HISTORY_LIMIT);
    }
    res.json({ commits: await git.log(limit) });
  });

  api.get('/validate', async (req, res) => {
    res.json({ diagnostics: await store.validate(queryParam(req, 'graph')) });
  });

  api.get('/resolved', async (req, res) => {
    const name = requiredQuery(req, 'name', NAME_HINT.graph);
    res.json(await ops.resolvedGraph(name, queryParam(req, 'compile')));
  });

  // ---- attachments (§12) -------------------------------------------------------

  api.use('/assets', assetRouter({ store, git, head, maxAttachmentBytes: ctx.maxAttachmentBytes }));

  // ---- compile (§5.6) ---------------------------------------------------------

  /** Mirror the oldest active compile in the `compile` status (or remove it): running, else preparing, else queued. */
  const syncCompileStatus = ops.syncCompileStatus;

  api.post('/compile', async (req, res) => {
    const body = bodyOf(req);
    const graph = optionalString(body, 'graph');
    const result = await compiles.request(graph);
    const { record } = result;
    const previewUrl = previewPath(record.id);
    /** Queue the agent's event once the compile is prepared (seeded app/ copied, spec §5.6). */
    const queueEvent = (prep: CompilePreparation): void => {
      if (prep.outcome === 'withdrawn') {
        // cancelled while preparing: the cancel route queued the cancel event; nothing to deliver
        if (prep.reason === 'cancelled') syncCompileStatus();
        return;
      }
      const diagnostics = [...result.diagnostics];
      if (prep.seedError !== undefined) {
        const message = `The app of compile ${result.seed} could not be copied into compile ${record.id} (${prep.seedError}). The agent builds this compile from the template instead.`;
        diagnostics.push(...bridge.addDiagnostics([{ severity: 'warning', code: SEED_COPY_FAILED, message, compileId: record.id, file: result.paths.app }], 'server'));
        bridge.log({ source: 'server', level: 'warning', text: message, compileId: record.id });
      } else if (prep.seededFrom !== undefined) {
        bridge.log({ source: 'server', text: `Compile ${record.id} prepared: app copied from ${prep.seededFrom}`, compileId: record.id });
      }
      const info = ctx.info();
      const fields: Pick<CompileEvent, 'compileId' | 'graph' | 'paths' | 'diagnostics' | 'previous' | 'seededFrom' | 'previewUrl'> = {
        compileId: record.id,
        graph: record.graph,
        paths: result.paths,
        diagnostics,
        previewUrl,
        ...(result.previous !== undefined ? { previous: result.previous } : {}),
        ...(prep.seededFrom !== undefined ? { seededFrom: prep.seededFrom } : {}),
      };
      // *(M7)* hosted: the agent tests the build at the preview listener inside the workspace (spec §13.7 Preview access),
      // with the image's Playwright when it has one (Agent texts)
      const textCtx = { url: info.url, previewBaseUrl: info.previewBaseUrl, localPreviewBaseUrl: info.hosted?.localPreviewBaseUrl, playwrightVersion: info.hosted?.playwrightVersion, root: ctx.root, attachments: result.attachments };
      bridge.enqueue({ type: 'compile', ...fields, instructions: compileInstructions(fields, textCtx) }, { mcpInstructions: compileInstructions(fields, { ...textCtx, dialect: 'mcp' }) });
      syncCompileStatus();
    };
    bridge.log({ source: 'server', text: `Compile ${record.id} of ${record.graph} requested${result.seed !== undefined ? ` (preparing it from ${result.seed})` : ''}`, compileId: record.id });
    if (result.preparing) {
      result.ready.then(queueEvent).catch((err: unknown) => console.error('halugraph: could not queue the compile event:', err));
    } else {
      queueEvent(await result.ready);
    }
    syncCompileStatus();
    if (!bridge.presence().connected) {
      bridge.notify({
        source: 'server',
        level: 'warning',
        title: 'No agent connected',
        message: `Compile ${record.id} is waiting for an agent. Start one in a terminal: ${startAgentCommand(userShell(), ctx.root)} — then say "${AGENT_PROMPT}"`,
      });
    }
    res.json({ compile: compiles.get(record.id) ?? record });
  });

  api.get('/compiles', (_req, res) => {
    res.json({ compiles: compiles.list() });
  });

  api.delete('/compiles/:id', async (req, res) => {
    const id = String(req.params.id);
    const { removed } = await compiles.remove(id);
    bridge.clearDiagnostics(id); // its problems pointed into the deleted snapshot
    bridge.log({ source: 'server', text: `Compile ${id} deleted` }); // not tied to the compile: visible, not inside its card
    res.json({ deleted: id, removed } satisfies CompileDeleteResponse);
  });

  const ID_HINT = 'Pass the compile id, e.g. {"id": "20260928-181500"} (list them with GET /api/compiles).';

  api.post('/compile/cancel', async (req, res) => {
    const id = requiredString(bodyOf(req), 'id', ID_HINT);
    const cancelled = await compiles.cancel(id);
    if (cancelled) {
      // the agent never saw this compile if its event is still queued: withdraw it
      bridge.removeEvents((e) => e.type === 'compile' && e.compileId === id);
      bridge.compileEnded(id); // *(compile updates)* the agent's lines from now on are ordinary lines
      bridge.enqueue({ type: 'cancel', compileId: id, instructions: cancelInstructions(id) }, { mcpInstructions: cancelInstructions(id, { dialect: 'mcp' }) });
      bridge.log({ source: 'server', text: `Compile ${id} cancelled by the user`, compileId: id });
      syncCompileStatus();
    }
    res.json({ compile: compiles.get(id)!, cancelled } satisfies CompileCancelResponse);
  });

  api.post('/compile/start', async (req, res) => {
    const id = requiredString(bodyOf(req), 'id', ID_HINT);
    res.json({ compile: await ops.compileStart(id) });
  });

  api.post('/compile/progress', async (req, res) => {
    const body = bodyOf(req);
    const id = requiredString(body, 'id', ID_HINT);
    if (typeof body.text !== 'string') throw new StoreError(400, '"text" must be a string', 'Send {"id": "<id>", "text": "Generating modules", "progress": 0.5}.');
    const progress = body.progress === null ? undefined : (body.progress as number | undefined);
    res.json({ compile: await ops.compileProgress(id, body.text, progress) });
  });

  api.post('/compile/done', async (req, res) => {
    const body = bodyOf(req);
    const id = requiredString(body, 'id', ID_HINT);
    const status = requiredString(body, 'status', 'Send "status": "succeeded" or "failed".');
    const summary = optionalString(body, 'summary');
    res.json({ compile: await ops.compileDone(id, status as 'succeeded' | 'failed', summary) });
  });

  // ---- agent bridge (§6) ------------------------------------------------------

  api.post('/agent/hello', (req, res) => {
    const body = bodyOf(req);
    res.json(ops.hello(optionalString(body, 'name'), 'cli'));
  });

  api.post('/agent/wait', async (req, res) => {
    const ms = waitMs(bodyOf(req).timeout, DEFAULT_WAIT_SECONDS, 'timeout');
    const alive = connectionAlive(res);
    const waiter = bridge.wait(ms, { alive });
    cancelOnClose(res, waiter.cancel);
    const event = await waiter.promise;
    if (!alive()) {
      if (event.type !== 'timeout' && event.type !== 'shutdown') bridge.requeue(event);
      return;
    }
    res.json(event);
  });

  api.get('/agent/events', (_req, res) => {
    res.json({ events: bridge.peek() });
  });

  api.post('/agent/message', (req, res) => {
    const body = bodyOf(req);
    const text = requiredString(body, 'text', 'Send {"text": "what the agent should do"}.');
    const context = messageContext(body.context);
    const files: { graph?: string; nodeType?: string } = {};
    if (context?.graph && isValidEntityName(context.graph)) files.graph = entityFile(ctx.root, 'graph', context.graph).rel;
    if (context?.nodeType && isValidEntityName(context.nodeType)) files.nodeType = entityFile(ctx.root, 'node', context.nodeType).rel;
    const textCtx = { files, root: ctx.root, url: ctx.info().url };
    const event = bridge.enqueue(
      {
        type: 'message',
        text,
        ...(context ? { context } : {}),
        instructions: messageInstructions({ text, context }, textCtx),
      },
      { mcpInstructions: messageInstructions({ text, context }, { ...textCtx, dialect: 'mcp' }) },
    ) as MessageEvent;
    bridge.log({ source: 'user', text });
    res.json({ event } satisfies AgentMessageResponse);
  });

  api.post('/agent/notify', (req, res) => {
    const body = bodyOf(req);
    const notification = bridge.notify({ message: body.message as string, level: body.level as never, title: body.title as string | undefined, source: 'agent' });
    res.json({ notification });
  });

  api.post('/agent/status', (req, res) => {
    res.json({ status: bridge.setStatus(bodyOf(req) as unknown as StatusRequest) });
  });

  api.delete('/agent/status/:key', (req, res) => {
    res.json({ removed: bridge.removeStatus(String(req.params.key)) } satisfies StatusDeleteResponse);
  });

  api.post('/agent/log', (req, res) => {
    const body = bodyOf(req);
    res.json({ entry: bridge.log({ text: body.text as string, level: body.level as never, source: 'agent' }) } satisfies LogResponse);
  });

  // ---- diagnostics ------------------------------------------------------------

  api.get('/diagnostics', (_req, res) => {
    res.json({ diagnostics: bridge.diagnostics() });
  });

  api.post('/diagnostics', async (req, res) => {
    res.json({ diagnostics: await ops.reportDiagnostics(bodyOf(req).diagnostics) });
  });

  api.delete('/diagnostics', (req, res) => {
    const compileId = queryParam(req, 'compileId');
    const removed = bridge.clearDiagnostics(compileId === '' ? undefined : compileId);
    res.json({ removed: removed.length, diagnostics: bridge.diagnostics() } satisfies DiagnosticsClearResponse);
  });

  api.delete('/diagnostics/:id', (req, res) => {
    res.json({ removed: bridge.dismissDiagnostic(String(req.params.id)) } satisfies DiagnosticDismissResponse);
  });

  // ---- dialogs (§6.3) ---------------------------------------------------------

  api.get('/dialogs', (_req, res) => {
    res.json({ dialogs: bridge.openDialogs() } satisfies DialogListResponse);
  });

  api.post('/dialogs', async (req, res) => {
    const body = bodyOf(req);
    const ms = waitMs(body.wait, 0, 'wait');
    const dialog = bridge.createDialog(body as unknown as DialogRequest);
    if (ms === 0) {
      res.json({ dialog });
      return;
    }
    const alive = connectionAlive(res);
    const waiter = bridge.waitDialog(dialog.id, ms, { alive });
    cancelOnClose(res, waiter.cancel);
    const result = await waiter.promise;
    if (alive()) res.json({ dialog: result });
  });

  api.get('/dialogs/:id', async (req, res) => {
    const ms = waitMs(queryParam(req, 'wait'), 0, 'wait');
    const alive = connectionAlive(res);
    const waiter = bridge.waitDialog(String(req.params.id), ms, { alive });
    cancelOnClose(res, waiter.cancel);
    const dialog = await waiter.promise;
    if (alive()) res.json({ dialog });
  });

  api.delete('/dialogs/:id', (req, res) => {
    res.json({ dialog: bridge.cancelDialog(String(req.params.id)) });
  });

  api.post('/dialogs/:id/answer', (req, res) => {
    const body = bodyOf(req);
    const action = requiredString(body, 'action', 'Send {"action": "<one of the dialog\'s actions>", "text": "…"}.');
    res.json({ dialog: bridge.answerDialog(String(req.params.id), action, optionalString(body, 'text')) });
  });

  // ---- activity (M7, §13.4) and push / pull (M7, §13.8) ----------------------------

  api.get('/activity', (_req, res) => {
    const body: ActivityResponse = {
      lastIoAt: ctx.terminals?.access.manager.lastIoAt() ?? null,
      lastAgentActivityAt: ctx.activity?.agent.lastAt() ?? null,
      compileActive: compiles.list().some((r) => r.state === 'queued' || r.state === 'running'),
      uiClients: ctx.activity?.uiClients() ?? 0,
    };
    res.set('Cache-Control', 'no-store').json(body);
  });

  api.use('/git', gitRouter(ctx.gitRemote ?? new GitRemoteService({ root: ctx.root, store, hosted: ctx.info().hosted, onChange: () => void head.refresh() })));

  // ---- dependencies (installers, §14.2) ----------------------------------------------

  let dependencies: Promise<DependencyReport> | null = null;
  api.get('/dependencies', async (req, res, next) => {
    if (ctx.info().hosted) {
      next(); // cloud mode: the unknown-route 404 below
      return;
    }
    if (dependencies === null || queryParam(req, 'refresh') === '1') {
      const computing = (ctx.dependencies ?? (() => dependencyReport()))();
      dependencies = computing;
      // a failed computation is not kept: the next request tries again
      computing.catch(() => {
        if (dependencies === computing) dependencies = null;
      });
    }
    const report = await dependencies;
    res.set('Cache-Control', 'no-store').json(report);
  });

  // ---- lifecycle ----------------------------------------------------------------

  api.post('/shutdown', (_req, res) => {
    res.on('close', () => setImmediate(ctx.onShutdown));
    res.json({ ok: true } satisfies ShutdownResponse);
  });

  // ---- terminals & agent launcher (§11): TCP only + token, see terminal/routes.ts ------------

  if (ctx.terminals) api.use(terminalApi(ctx.terminals.access, ctx.terminals.plugins));

  api.use((req, res) => {
    res.status(404).json({ error: `unknown API route: ${req.method} ${req.originalUrl.split('?')[0]}`, hint: 'The routes are listed in docs/spec.md §5.4.' });
  });
  return api;
}

/** The `compile` status text of a compile whose app is being seeded. */
export function preparingText(r: Pick<CompileRecord, 'id' | 'preparingFrom'>): string {
  return `Preparing ${r.id} from ${r.preparingFrom}…`;
}

/** Success / failure notification + log line (tied to the compile, §6.4) for a compile that just finished. */
function announceDone(bridge: AgentBridge, record: CompileRecord): void {
  if (record.state === 'succeeded') {
    const message = `Build ${record.id} ready${record.summary ? ` — ${record.summary}` : ''}`;
    bridge.notify({ source: 'server', level: 'success', title: `Compiled ${record.graph}`, message });
    bridge.log({ source: 'server', text: message, compileId: record.id });
  } else if (record.state === 'failed') {
    const message = `Build ${record.id} failed${record.summary ? `: ${record.summary}` : ''}`;
    bridge.notify({ source: 'server', level: 'error', title: `Compile of ${record.graph} failed`, message });
    bridge.log({ source: 'server', level: 'error', text: message, compileId: record.id });
  }
}

function messageContext(value: unknown): MessageEvent['context'] | undefined {
  if (value === undefined || value === null) return undefined;
  const hint = 'Send "context": {"graph": "main", "nodes": ["osc1"], "nodeType": "audio/dac"} (all optional).';
  if (!isPlainObject(value)) throw new StoreError(400, '"context" must be an object', hint);
  const context: NonNullable<MessageEvent['context']> = {};
  if (value.graph !== undefined) {
    if (typeof value.graph !== 'string') throw new StoreError(400, '"context.graph" must be a string', hint);
    context.graph = value.graph;
  }
  if (value.nodes !== undefined) {
    if (!Array.isArray(value.nodes) || value.nodes.some((n) => typeof n !== 'string')) throw new StoreError(400, '"context.nodes" must be a list of node ids', hint);
    context.nodes = [...(value.nodes as string[])];
  }
  if (value.nodeType !== undefined) {
    if (typeof value.nodeType !== 'string') throw new StoreError(400, '"context.nodeType" must be a string', hint);
    context.nodeType = value.nodeType;
  }
  return context;
}

/**
 * Agents usually name ports (`--port content`); diagnostics carry the port index the UI highlights.
 * Look it up in the graph on disk (index stays unset → -1 when the graph / node / port is unknown).
 */
async function resolvePortIndexes(store: ProjectStore, inputs: unknown): Promise<void> {
  if (!Array.isArray(inputs)) return;
  const graphs = new Map<string, GraphDoc | null>();
  for (const d of inputs) {
    if (!isPlainObject(d) || !isPlainObject(d.port) || typeof d.graph !== 'string' || typeof d.node !== 'string') continue;
    const port = d.port;
    if ((port.index !== undefined && port.index !== null) || typeof port.name !== 'string' || !port.name) continue;
    if (!graphs.has(d.graph)) {
      graphs.set(d.graph, await store.readGraph(d.graph).then((g) => g?.graph ?? null, () => null));
    }
    const node = graphs.get(d.graph)?.nodes.find((n) => n.id === d.node);
    const ports = port.side === 'output' ? node?.outputs : node?.inputs;
    const index = ports?.findIndex((p) => p.name === port.name) ?? -1;
    if (index >= 0) port.index = index;
  }
}

// ---------------------------------------------------------------------------
// /preview/* → the preview origin
// ---------------------------------------------------------------------------

/**
 * The preview origin as the browser that sent `req` reaches it: the preview port of
 * `ProjectInfo.previewBaseUrl` on the host name the request used (it passed the Host check, so it is
 * localhost / a loopback / the configured host / an IP literal with --host 0.0.0.0) — a UI opened as
 * `http://localhost:4747/` or via a LAN address is not sent to 127.0.0.1. Unix-socket requests (Host not
 * checked) use previewBaseUrl's host. Null when unknown, or when it is the request's own origin (a
 * misconfiguration that would redirect in a loop).
 */
function previewOriginFor(req: Request, previewBaseUrl: string): string | null {
  let base: URL;
  try {
    base = new URL(previewBaseUrl);
  } catch {
    return null;
  }
  if (base.protocol !== 'http:') return null;
  const previewPort = base.port || '80';
  const host = isUnixSocketRequest(req) ? null : parseHostHeader(req.get('host'));
  const target = `http://${host?.hostname ?? base.hostname}:${previewPort}`;
  if (host && (host.port || '80') === previewPort) return null;
  return target;
}

/**
 * *(M7, spec §13.7 Preview access)* The fixed origin of a hosted project server's own preview listener
 * (`hosted.localPreviewBaseUrl`, `http://127.0.0.1:<previewPort>`), whatever the request's Host and over the agent
 * socket alike — only clients inside the workspace reach this listener, and the public preview URL opens only in the
 * artist's signed-in browser. Null when the field is missing or not an http URL (never the public origin).
 */
function hostedPreviewOrigin(localPreviewBaseUrl: string | undefined): string | null {
  if (!localPreviewBaseUrl) return null;
  try {
    const u = new URL(localPreviewBaseUrl);
    return u.protocol === 'http:' ? u.origin : null;
  } catch {
    return null;
  }
}

/**
 * Previews are served by their own listener (preview.ts) on another port = another origin, so a
 * generated app cannot call this API. Old links (`<url>preview/latest/`) keep working: GET / HEAD
 * answer 302 with the same path and query on the preview origin (previewOriginFor; *(M7)* hosted:
 * hostedPreviewOrigin). A preview origin equal to this one (misconfiguration) or none known gets a 404 page
 * instead of a redirect.
 */
function previewRedirect(ctx: AppContext): RequestHandler {
  return (req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    const info = ctx.info();
    // *(M7)* hosted: the preview listener inside the workspace (spec §13.7 Preview access)
    const origin = info.hosted ? hostedPreviewOrigin(info.hosted.localPreviewBaseUrl) : previewOriginFor(req, info.previewBaseUrl);
    res.setHeader('Cache-Control', 'no-cache');
    if (!origin) {
      res.status(404).type('html').send(htmlPage('No preview server', '<p>This halugraph server has no separate preview origin configured.</p>'));
      return;
    }
    res.redirect(302, `${origin}${req.originalUrl}`);
  };
}

// ---------------------------------------------------------------------------
// UI
// ---------------------------------------------------------------------------

/**
 * The UI may only be framed by itself: a generated app (preview origin) or any web page must not put
 * the halugraph UI in a transparent frame and trick the user into clicking it (clickjacking).
 */
const noFraming: RequestHandler = (_req, res, next) => {
  res.setHeader('Content-Security-Policy', "frame-ancestors 'self'");
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  next();
};

/** GET / HEAD of a path that belongs to the UI (not the API, previews, the WebSocket or *(M6)* the MCP endpoint). */
function isUiPath(req: Request): boolean {
  return (req.method === 'GET' || req.method === 'HEAD') && !/^\/(api|preview|ws|mcp)(\/|$)/.test(req.path);
}

/**
 * The UI's index.html; with a terminal token (§11) the token goes in as `<meta name="halugraph-terminal-token">`
 * and the page is never stored by caches (the token changes with every start). Only over TCP: the page
 * fetched through the agent's unix socket / named pipe never carries it (no browser uses those).
 */
async function sendIndex(req: Request, res: Response, uiDir: string, token: string | undefined): Promise<void> {
  if (!token || !isTcpRequest(req)) {
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile('index.html', { root: uiDir });
    return;
  }
  const html = await fsp.readFile(path.join(uiDir, 'index.html'), 'utf8');
  res.setHeader('Cache-Control', 'no-cache, no-store');
  res.type('html').send(injectMeta(html, TERMINAL_TOKEN_META, token));
}

function uiHandlers(uiDir: string | null, token?: string): RequestHandler[] {
  if (!uiDir) {
    // with the token too: the Vite dev server (npm run dev) copies it from here into its own index.html
    const page = token ? injectMeta(UI_NOT_BUILT_PAGE, TERMINAL_TOKEN_META, token) : UI_NOT_BUILT_PAGE;
    return [
      (req, res, next) => {
        if (!isUiPath(req)) return next();
        const tcp = isTcpRequest(req);
        res.setHeader('Cache-Control', token && tcp ? 'no-cache, no-store' : 'no-cache');
        res.type('html').send(tcp ? page : UI_NOT_BUILT_PAGE);
      },
    ];
  }
  const statics = express.static(uiDir, {
    index: ['index.html'],
    setHeaders: (res, file) => {
      if (file.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache');
    },
  });
  const spaFallback: RequestHandler = (req, res, next) => {
    // app routes (no file extension) get index.html; a missing asset stays a 404
    if (!isUiPath(req) || path.posix.extname(req.path)) return next();
    res.setHeader('Cache-Control', 'no-cache');
    // the UI has no routes and loads its assets relative to the page ("./assets/…"): a deep path such as
    // /a/b would resolve them below /a/ and show a blank page → back to the root (query kept)
    if (req.path.slice(1).includes('/')) {
      const query = req.originalUrl.indexOf('?');
      res.redirect(302, query >= 0 ? `/${req.originalUrl.slice(query)}` : '/');
      return;
    }
    sendIndex(req, res, uiDir, token).catch(next);
  };
  // one name per file (Windows 8.3 short names, streams …, staticGuard.ts): an alias skips the static
  // files — an extension-less one gets the UI page from the fallback, never the file it names
  const canonicalStatics: RequestHandler = (req, res, next) => {
    if (!isUiPath(req)) return next();
    isCanonicalRequest(uiDir, req.path).then((ok) => (ok ? statics(req, res, next) : next()), next);
  };
  // the page itself (`/`, `/index.html`) carries the terminal token: never served raw by the static handler
  const index: RequestHandler = (req, res, next) => {
    if (!token || !isUiPath(req) || (req.path !== '/' && req.path !== '/index.html')) return next();
    sendIndex(req, res, uiDir, token).catch(next);
  };
  return [index, canonicalStatics, spaFallback];
}

// ---------------------------------------------------------------------------
// errors
// ---------------------------------------------------------------------------

const errorHandler: ErrorRequestHandler = (err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (isStoreError(err)) {
    const body: { error: string; hint?: string; code?: string } = { error: err.message };
    if (err.hint) body.hint = err.hint;
    if (typeof err.code === 'string') body.code = err.code;
    res.status(err.status).json(body);
    return;
  }
  // *(M7)* ENOSPC / EDQUOT on any write that no module mapped itself (a compile snapshot …) → 507 (spec §5.3)
  if (isDiskFullError(err)) {
    res.status(507).json({ error: `the disk is full: ${(err as Error).message ?? String(err)}`, hint: DISK_FULL_HINT });
    return;
  }
  const e = err as { type?: string; status?: number; statusCode?: number; message?: string };
  if (e.type === 'entity.too.large') {
    res.status(413).json({ error: `request body too large (the limit is ${BODY_LIMIT_BYTES / 1024 / 1024} MB)`, hint: 'Send less data — e.g. keep long texts in a file and send a summary.' });
    return;
  }
  if (e.type === 'entity.parse.failed') {
    res.status(400).json({ error: `invalid JSON body: ${e.message}`, hint: 'Send a valid JSON object with "Content-Type: application/json".' });
    return;
  }
  if (e.type === 'encoding.unsupported' || e.type === 'charset.unsupported') {
    res.status(415).json({ error: e.message ?? 'unsupported encoding', hint: 'Send UTF-8 JSON.' });
    return;
  }
  const status = e.status ?? e.statusCode;
  if (typeof status === 'number' && status >= 400 && status < 500) {
    res.status(status).json({ error: e.message ?? 'bad request' });
    return;
  }
  console.error(`halugraph: internal error on ${req.method} ${req.originalUrl}:`, err);
  res.status(500).json({ error: `internal error: ${e.message ?? String(err)}`, hint: 'This is a halugraph bug — the server log has details.' });
};
