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
 *
 * *(agent compiles, spec §5.6 “Compiles the agent requests”)* `AgentOps.requestCompile(graph, {by, reason, consumer,
 * dialect})` is the one way a compile is requested: `POST /api/compile` (`by: 'user'`), `POST /api/compile/request` and
 * the MCP tool `compile_request` (`by: 'agent'`). For the agent, in this order: working on a compile (the consumer's
 * last event was a `compile` event, or compile start / progress since its last wait) → 409; no turn → 409 (the hint
 * names a queued or running agent compile); a generated message → 409; a reason that is not a string → 400 (else
 * normalized, `normalizeReason`); the turn's 4 requests → 429; *(hosted)* `agentCompileGate` → its 507; then
 * `CompileManager.request(…, {by: 'agent', reason, message, requireApp})` under the save lock (400 for an unknown graph
 * or one without an App node). A refused request does not count. After the new compile is recorded, the older
 * undelivered queued compiles of its graph are cancelled — the agent's (any turn) and the artist's requested during
 * this turn — with the summary `replaced by compile <new>` (`… (the agent's, with its changes)`), their events withdrawn
 * in the same step, no `cancel` event, the line `Compile <old> replaced by <new>`. The agent's compile gets the line
 * `Compile <id> of <graph> requested by the agent[ (preparing it from <seed>)][: <reason>]`, no "No agent connected"
 * warning, and its answer `{compile, instructions, replaced?}` (`compileRequestedInstructions`). Every cancel (the
 * user's too) withdraws the compile's queued event synchronously with the state change (`cancel(…, {onCancelled})`),
 * and an event is queued only for a compile still `queued`. The artist's compiles are recorded in the open turns
 * (`bridge.noteUserCompile`). `POST /api/agent/message` answers 403 off TCP (the agent socket / pipe: messages come from
 * the halugraph window), takes `origin` (`problems` / `review`) into the event, and writes the `message` text for the
 * project's own client and AGENTS.md (projectManual.ts). *(chat first)* `view: 'chat'` goes into the event and its text.
 *
 * *(graphs by default, spec §3.5)* `AgentOps.editGraphs({ops, summary?})` is behind `POST /api/graphs/edit` and the MCP tool
 * `edit_graphs`: `ProjectStore.editGraphs`, then one log line for the user (graphEditLog.ts). `POST /api/graph-changes/undo`
 * takes changes back (`ProjectStore.undoGraphChanges`), for the user only (`isUserRequest`), and logs like an edit; the next
 * message the agent gets tells it (bridge.ts), and so does the answer to its next edit, also a refusal.
 *
 * *(background tasks, spec §6.6)* `AgentOps.taskStart` / `taskUpdate` / `taskShow` / `taskCancel` join the bridge's tasks
 * with the compiles: starting a compile task starts its compile and unties the lead from it; a running update sets the
 * compile's progress; `compileDone` and the user's cancel of the compile end the task as their last step, so a compile
 * event held for it comes after the lead learned of the end. A worker never reads the compile's own refusals (their hints
 * say "wait"): `taskUpdate` answers the task's. What each compile event was written from is kept while its compile is
 * queued or running: `task show` writes the worker's brief from it.
 *
 * *(tracked prompts, spec §6.7)* `AppContext.conversation` is the stored conversation (conversation.ts; absent: its routes
 * are unknown). `GET` / `POST /api/conversation` and `POST /api/conversation/delete` answer only over TCP: the agent can
 * neither choose nor delete. `keep: false` of a message or an answer goes to the bridge, which decides what follows from
 * it; `requestAgentCompile` gives a left-out turn's message and reason to no record, no message with the choice `off`, and
 * with `on` none that was sent before the choice.
 * *(assistants, spec §13.19)* `GET /api/brief[/item]` (brief.ts) is for the user's side only. The header `x-halugraph-via` of a
 * message or an answer names the assistant it came through; a page-only question refuses such an answer and an agent's own.
 * `POST /api/save` waits for queued entries first. Over the agent socket or with the agent's header, reading the queue
 * or a dialog counts as the agent reading it. `x-halugraph-terminal` names the terminal of a command-line agent, so the
 * bridge knows when that agent is gone. A delete cleans the compile records before it cuts the files.
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import express, { type ErrorRequestHandler, type Express, type Request, type RequestHandler, type Response } from 'express';
import {
  type ApiError,
  AGENT_CLIENT_HEADER,
  AGENT_TERMINAL_HEADER,
  AGENT_CLIENT_VALUE,
  MCP_PATH,
  MCP_UPGRADE_PROTOCOL,
  type ActivityResponse,
  type AgentMessageResponse,
  type ConversationChoiceResponse,
  type ConversationDeleteNotFound,
  type ConversationDeleteResponse,
  type ConversationResponse,
  type CompileRequestResponse,
  type DependencyReport,
  type CompileCancelResponse,
  type CompileDeleteResponse,
  type DeleteEntityResponse,
  type DiagnosticDismissResponse,
  type DiagnosticsClearResponse,
  type BriefItemResponse,
  type BriefResponse,
  type DialogListResponse,
  type DialogRequest,
  type DialogResponse,
  type GraphChangeUndoResponse,
  type GraphEditResponse,
  type HelloResponse,
  type LogResponse,
  type PutGraphResponse,
  type PutNodeResponse,
  type SaveRequest,
  type ShutdownResponse,
  type StatusDeleteResponse,
  type StatusRequest,
  type TaskCancelResponse,
  type TaskListResponse,
  type TaskResponse,
  TERMINAL_TOKEN_META,
} from '../shared/api';
import { CONVERSATION_DIR, CONVERSATION_LIMITS, type ConversationEntry } from '../shared/conversation';
import { isValidEntityName } from '../shared/names';
import { OFFERED_AI_NAMES } from '../shared/offeredAgents';
import { resolveProjectGraph } from '../shared/resolve';
import { NO_AGENT_TITLE } from '../shared/types';
import { MAX_VIA_NAME, VIA_HEADER, parseVia } from '../shared/assistants';
import type { AgentEvent, AgentTask, CompileRecord, Diagnostic, DiagnosticInput, DialogEntry, GraphDoc, InstallInfo, MessageEvent, MessageOrigin, MessageView, ProjectContext, ProjectInfo, ResolvedGraph, Via } from '../shared/types';
import { startAgentCommand } from '../shared/shellCommands';
import { getOwn } from '../shared/util';
import { AgentActivity, isAgentActivityRequest } from './activity';
import { CLI_CONSUMER, firstLineOf, shortLine, type AgentBridge, type AgentTransport } from './bridge';
import { assetRouter } from './assetRoutes';
import { AttoIndex, attoRouter } from './atto';
import { type CompileManager, type CompilePreparation, type CompileRequestResult, MAX_REQUEST_REASON, SEED_COPY_FAILED, externalLoadLogText, previewPath } from './compiles';
import type { ConversationStore } from './conversation';
import { createBrief } from './brief';
import type { Git } from './git';
import { GitRemoteService, gitRouter } from './gitRoutes';
import { MAX_EDIT_SUMMARY, graphEditLogText } from './graphEditLog';
import { htmlPage, injectMeta, sayHtml } from './html';
import { dependencyReport } from './desktop/deps';
import { installInfo } from './desktop/install';
import { LEFT_OUT_NOTE, viaAnswerNote, cancelInstructions, compileInstructions, compileRequestedInstructions, helloInstructions, messageInstructions, taskShowInstructions, taskStartedInstructions, undoneNote, type CompileTextFields, type Dialect, type InstructionContext } from './instructions';
import { DISK_FULL_HINT, StoreError, assertEntityName, entityFile, isDiskFullError, isStoreError } from './paths';
import { AGENT_PROMPT, userShell } from './platform';
import { projectAgentFacts } from './projectManual';
import { BODY_LIMIT_BYTES, isTcpRequest, isUnixSocketRequest, isUserRequest, jsonBody, parseHostHeader, securityGuard, type SecurityOptions } from './security';
import { HeadTracker, UncommittedTracker, buildServerState } from './state';
import { isCanonicalRequest } from './staticGuard';
import { StaleSaveError, type ProjectStore } from './store';
import { isOpenTask, taskCancelledError, taskEndedError } from './tasks';
import { terminalApi, type TerminalAccess, type TerminalRoutePlugin } from './terminal/routes';
import { compareCompileIds } from './timestamp';
import { say, siteNames } from './siteWords';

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
  /** *(graphs by default, spec §5.5)* Shared like `head` (tests omit it → own instance). */
  uncommitted?: UncommittedTracker;
  /** *(atto view, spec §15.1)* The programs in `atto/` (default: a listing of its own). */
  atto?: AttoIndex;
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
  /**
   * *(agent compiles, spec §5.6, §13.5)* The hosted disk gate of the agent's compile requests (`HostedStartOptions
   * .agentCompileGate`, server.ts). Omitted → none (local mode).
   */
  agentCompileGate?: AgentCompileGate;
  /** *(tracked prompts, spec §6.7)* The stored conversation. Omitted → its routes answer 404, nothing is stored. */
  conversation?: ConversationAccess;
}

/** *(tracked prompts)* What the routes and the agent operations use of the stored conversation. */
export type ConversationAccess = Pick<ConversationStore, 'state' | 'duringCommit' | 'setStore' | 'page' | 'fresh' | 'remove' | 'removeAll'>;

/**
 * *(agent compiles, spec §5.6, §13.5)* Called once per agent compile request (after the turn checks, before anything is
 * allocated): a refusal → that status with `{error, hint}`; null → allowed. A gate that throws counts as allowed (logged).
 */
export type AgentCompileGate = () => Promise<{ status: 507; error: string; hint: string } | null>;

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
  /**
   * `hello`: presence (name, transport), a log line, and the answer with the loop in the transport's dialect.
   * *(agent compiles)* `consumer` (an MCP session's key; default by transport) — its turn ends.
   */
  hello(name: string | undefined, transport: AgentTransport, consumer?: string): Promise<HelloResponse>;
  /** Mirror the oldest active compile in the `compile` status (or remove it). */
  syncCompileStatus(): void;
  /** *(agent compiles)* `consumer` (default `cli`) works on that compile now (spec §5.6). */
  compileStart(id: string, consumer?: string): Promise<CompileRecord>;
  compileProgress(id: string, text: string, progress?: number, consumer?: string): Promise<CompileRecord>;
  /**
   * *(agent compiles, spec §5.6)* Request a compile of `graph` (blank / null / undefined: the main graph): the artist's
   * (`by: 'user'`, `POST /api/compile`) or the agent's (`by: 'agent'`: the turn rule, the reason, the limit, the gate,
   * the App check, replacing; `consumer` default `cli`, `dialect` of `instructions` default `cli`). See the module header.
   */
  requestCompile(graph: unknown, opts: RequestCompileOptions): Promise<RequestCompileResult>;
  /** Finish a compile (+ the success / failure notification when its state changed). */
  compileDone(id: string, status: 'succeeded' | 'failed', summary?: string): Promise<CompileRecord>;
  /**
   * *(agent compiles, spec §5.6)* An event a wait handed over that never reached the agent (`POST /api/agent/wait` on
   * a dead connection, an MCP call cancelled / closed / superseded): back to the front of the queue (`bridge.requeue`)
   * — a `compile` event only while its compile is still `queued` (one cancelled after the hand-over is dropped, what its
   * delivery set undone: no stale compile event ahead of its cancel), *(background tasks)* a `task` event only while it
   * is still its task's newest event; `timeout` / `shutdown` events are not kept.
   */
  requeueUndelivered(event: AgentEvent): void;
  /**
   * *(background tasks, spec §6.6)* Open a task `{title, kind?, compileId?}`; with a compile, start it too. `instructions`:
   * what the lead does now.
   */
  taskStart(input: unknown, opts?: { consumer?: string; dialect?: Dialect }): Promise<TaskResponse>;
  /** An agent's update `{text, state?, progress?}`; a running one of a compile task is the compile's progress too. */
  taskUpdate(id: string, input: unknown): Promise<TaskResponse>;
  /** The task with its worker's brief. */
  taskShow(id: string, dialect?: Dialect): TaskResponse;
  /** The user cancels a task without a compile (`cancelled: false`: it had ended). */
  taskCancel(id: string): TaskCancelResponse;
  /** The graph resolved from the project, or from compile `compile`'s snapshot. */
  resolvedGraph(name: string, compile?: string): Promise<ResolvedGraph>;
  /** Agent diagnostics (port names resolved to indexes from the graphs on disk). */
  reportDiagnostics(inputs: unknown): Promise<Diagnostic[]>;
  /**
   * *(graphs by default, spec §3.5, §5.4)* Apply `{ops, summary?}` to the graphs, all or nothing, and tell the user in one
   * log line. A batch that changes nothing is not logged.
   */
  editGraphs(input: unknown): Promise<GraphEditResponse>;
}

/** *(agent compiles)* Options of `AgentOps.requestCompile`. */
export interface RequestCompileOptions {
  by: 'user' | 'agent';
  /** The agent's reason (unchecked input: `normalizeReason`). */
  reason?: unknown;
  /** The requesting consumer (an MCP session's `mcp:<n>`; default `cli`). */
  consumer?: string;
  /** The dialect of the answer's `instructions` (default `cli`). */
  dialect?: Dialect;
}

/** *(agent compiles)* The answer of `AgentOps.requestCompile` (`CompileRequestResponse` for the agent; `{compile}` for the artist). */
export interface RequestCompileResult {
  compile: CompileRecord;
  instructions?: string;
  replaced?: string[];
}

/**
 * *(agent compiles, spec §5.6 “Reason”)* The agent's reason as the record keeps it: undefined / null / empty after
 * normalizing → none; not a string → 400; else one line (`shortLine`: control characters removed, whitespace runs as one
 * space, trimmed) of at most 200 characters (longer: the first 199 and `…`).
 */
export function normalizeReason(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new StoreError(400, '"reason" must be a string', 'One short line the artist reads, e.g. "Added a reverb after the filter".');
  return shortLine(value, MAX_REQUEST_REASON) || undefined;
}

/** *(agent compiles)* Where halugraph generated a message, as the 409 names it (spec §5.6). */
const ORIGIN_WHERE: Readonly<Record<MessageOrigin, string>> = {
  problems: 'Problems › Ask agent to fix',
  review: 'Inspector › Ask the agent (a review)',
};

export function createAgentOps(ctx: Pick<AppContext, 'root' | 'store' | 'compiles' | 'bridge' | 'info' | 'agentCompileGate' | 'conversation'>): AgentOps {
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
  /** *(background tasks)* What the event text of each queued or running compile was written from (for `task show`). */
  const compileTexts = new Map<string, { fields: CompileTextFields; ctx: InstructionContext }>();
  const keepCompileText = (fields: CompileTextFields, textCtx: InstructionContext): void => {
    for (const id of compileTexts.keys()) {
      const state = compiles.get(id)?.state;
      if (state !== 'queued' && state !== 'running') compileTexts.delete(id);
    }
    compileTexts.set(fields.compileId, { fields, ctx: textCtx });
  };
  /**
   * Queue the agent's `compile` event once the compile is prepared (seeded app/ copied, spec §5.6) — only for a compile
   * that is still `queued` (*(agent compiles)* one cancelled or replaced meanwhile gets none). Waits for `ready` unless
   * the compile is being prepared (then the event follows in the background).
   */
  const deliverWhenReady = async (result: CompileRequestResult): Promise<void> => {
    const { record } = result;
    const previewUrl = previewPath(record.id);
    const queueEvent = (prep: CompilePreparation): void => {
      if (prep.outcome === 'withdrawn') {
        // cancelled while preparing: the cancel route queued the cancel event; nothing to deliver
        if (prep.reason === 'cancelled') syncCompileStatus();
        return;
      }
      // *(agent compiles)* cancelled (or replaced) between `ready` and now: nothing to deliver
      if (compiles.get(record.id)?.state !== 'queued') {
        syncCompileStatus();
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
      const fields: CompileTextFields = {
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
      keepCompileText(fields, textCtx);
      bridge.enqueue(
        { type: 'compile', ...fields, instructions: compileInstructions(fields, { ...textCtx, tasks: projectAgentFacts(ctx.root).clientHasTasks }) },
        { mcpInstructions: compileInstructions(fields, { ...textCtx, dialect: 'mcp', tasks: true }) },
      );
      syncCompileStatus();
    };
    if (result.preparing) {
      result.ready.then(queueEvent).catch((err: unknown) => console.error('halugraph: could not queue the compile event:', err));
    } else {
      queueEvent(await result.ready);
    }
  };

  /**
   * *(agent compiles)* The 409 of an agent that is not in a turn: the hint names the newest queued or running agent
   * compile — of any consumer (another MCP session's too), so it says "the agent requested", and "on its way" for both
   * states.
   */
  const noTurn = (): StoreError => {
    const agents = compiles.list().find((r) => r.requestedBy === 'agent' && (r.state === 'queued' || r.state === 'running'));
    return new StoreError(409, "you can request a compile only while you handle the artist's message that asks for one", agents ? `Compile ${agents.id} the agent requested is on its way — tell the artist it is coming.` : 'Tell the artist to press Compile (F5).');
  };

  /**
   * *(agent compiles)* Cancel the older undelivered queued compiles of `record`'s graph (spec §5.6 “Replacing”): the
   * agent's, and the artist's in `userCompiles` (requested during the turn). Each is checked and cancelled in one
   * synchronous step (its event withdrawn there). Returns the ids replaced, oldest first.
   */
  const replaceOlder = async (record: CompileRecord, userCompiles: readonly string[]): Promise<string[]> => {
    const older = compiles
      .list()
      .reverse()
      .filter((r) => r.graph === record.graph && r.id !== record.id && compareCompileIds(r.id, record.id) < 0)
      .filter((r) => r.requestedBy === 'agent' || userCompiles.includes(r.id));
    const cancels: Promise<string | null>[] = [];
    for (const r of older) {
      // checked in the same synchronous step as its cancel (which withdraws the event there): no wait can take it between
      if (compiles.get(r.id)?.state !== 'queued' || bridge.compileDelivered(r.id)) continue;
      const summary = r.requestedBy === 'agent' ? `replaced by compile ${record.id}` : `replaced by compile ${record.id} (the agent's, with its changes)`;
      const withdraw = (): void => void bridge.removeEvents((e) => e.type === 'compile' && e.compileId === r.id);
      cancels.push(compiles.cancel(r.id, { summary, onCancelled: withdraw }).then((ok) => (ok ? r.id : null)));
    }
    const replaced = (await Promise.all(cancels)).filter((id): id is string => id !== null);
    for (const id of replaced) {
      bridge.compileEnded(id);
      bridge.log({ source: 'server', text: `Compile ${id} replaced by ${record.id}`, compileId: id });
    }
    return replaced;
  };

  /**
   * *(background tasks)* The task's own 409 when its compile has ended and the task is about to (the write of the cancel or
   * of the result still runs).
   */
  const assertTaskCompile = (task: AgentTask): void => {
    const state = task.compileId === undefined ? undefined : compiles.get(task.compileId)?.state;
    if (state === 'cancelled') throw taskCancelledError(task.id);
    if (state === 'succeeded' || state === 'failed') throw taskEndedError(task.id, state === 'succeeded' ? 'done' : 'failed');
  };

  /** *(background tasks)* The compile succeeded or failed: so did the open task that builds it (one `task` event). */
  const endCompileTask = (record: CompileRecord | undefined): void => {
    const task = record && bridge.openTaskOf(record.id);
    if (!task || (record.state !== 'succeeded' && record.state !== 'failed')) return;
    bridge.endTask(task.id, record.state === 'succeeded' ? 'done' : 'failed', record.summary, { event: true });
  };

  /** *(agent compiles)* `requestCompile` for the agent (see the module header). */
  const requestAgentCompile = async (graph: string | undefined, opts: RequestCompileOptions): Promise<RequestCompileResult> => {
    const consumer = opts.consumer ?? CLI_CONSUMER;
    const working = bridge.workingOn(consumer);
    if (working !== null) {
      throw new StoreError(409, `you are working on compile ${working}; a compile cannot start another compile`, 'Finish this compile. If the artist wants another one, tell them to press Compile (F5).');
    }
    const turn = bridge.turn(consumer);
    if (!turn) throw noTurn();
    if (turn.origin !== undefined) {
      throw new StoreError(409, `this message was generated by halugraph (${ORIGIN_WHERE[turn.origin]}), not typed by the artist`, 'When you are done, tell the artist they can press Compile (F5).');
    }
    const reason = normalizeReason(opts.reason);
    const finish = bridge.reserveTurnRequest(turn.messageId);
    if (!finish) {
      // the newest (by id) of the turn's compiles that is still queued — never one a later request replaced or the artist
      // cancelled; none recorded yet while all 4 are still in flight
      const newest = turn.requested.filter((id) => compiles.get(id)?.state === 'queued').sort(compareCompileIds).at(-1);
      const hint =
        newest !== undefined
          ? `Compile ${newest} is queued: reply to the artist, set your status Ready and wait for it.`
          : turn.requested.length
            ? 'None of the compiles you requested for this message is still queued: reply to the artist and set your status Ready.'
            : 'Your requests for this message are still being queued: reply to the artist, set your status Ready and wait for them.';
      throw new StoreError(429, 'you already requested 4 compiles for this message', hint);
    }
    let created: string | null = null;
    try {
      if (ctx.agentCompileGate) {
        let refusal: Awaited<ReturnType<AgentCompileGate>> = null;
        try {
          refusal = await ctx.agentCompileGate();
        } catch (err) {
          console.error('halugraph: the disk gate of agent compiles failed (the request is allowed):', err);
        }
        if (refusal) throw new StoreError(refusal.status, refusal.error, refusal.hint);
      }
      // *(tracked prompts, spec §5.6, §6.7)* compile.json is committed: it quotes nothing the user left out, deleted or
      // does not store
      const leftOutNow = (): boolean => bridge.anyLeftOut() || bridge.turnById(turn.messageId)?.leftOut === true;
      const leftOut = leftOutNow();
      const mayQuote = (): boolean => {
        const choice = ctx.conversation?.state().choice;
        return choice !== 'off' && !(choice === 'on' && turn.unlessStored);
      };
      const message = leftOut ? '' : (bridge.turnById(turn.messageId)?.firstLine ?? turn.firstLine);
      const result = await compiles.request(graph, undefined, { by: 'agent', reason: leftOut ? undefined : reason, message: message || undefined, mayQuote, requireApp: true });
      const { record } = result;
      created = record.id;
      if (leftOut || leftOutNow()) bridge.leaveOutCompile(record.id);
      bridge.log({ source: 'server', text: `Compile ${record.id} of ${record.graph} requested by the agent${result.seed !== undefined ? ` (preparing it from ${result.seed})` : ''}${reason ? `: ${reason}` : ''}`, compileId: record.id });
      const replaced = await replaceOlder(record, bridge.turnById(turn.messageId)?.userCompiles ?? turn.userCompiles);
      await deliverWhenReady(result);
      syncCompileStatus();
      const answer: RequestCompileResult = {
        compile: result.record,
        instructions: compileRequestedInstructions({ compileId: record.id, graph: record.graph, replaced }, { dialect: opts.dialect }),
      };
      if (replaced.length) answer.replaced = replaced;
      return answer;
    } finally {
      finish(created);
    }
  };

  return {
    async hello(name, transport, consumer) {
      bridge.hello(name, transport, consumer);
      const agentName = bridge.presence().name; // now: another agent may wait, and rename the presence, during the await below
      bridge.log({ source: 'server', text: `Agent connected${transport === 'mcp' ? ' (MCP)' : ''}` });
      const conversation = ((await ctx.conversation?.fresh()) ?? []).map(helloEntry);
      const project = ctx.info();
      const instructions = helloInstructions({
        project,
        pendingEvents: bridge.pendingEvents,
        openDialogs: bridge.openDialogs().length,
        openTasks: bridge.tasks().filter(isOpenTask),
        agentName,
        dialect: transport === 'mcp' ? 'mcp' : 'cli',
        conversation: conversation.length > 0,
        manualKnowsGraphs: projectAgentFacts(ctx.root).manualKnowsGraphs,
      });
      return { project, instructions, pendingEvents: bridge.pendingEvents, ...(conversation.length ? { conversation } : {}) };
    },
    syncCompileStatus,
    async compileStart(id, consumer) {
      const record = await compiles.start(id);
      // *(compile updates)* the agent's lines belong to it now — *(background tasks)* not when a worker builds it
      if (!bridge.openTaskOf(record.id)) bridge.setAgentCompile(record.id, consumer);
      syncCompileStatus();
      return record;
    },
    async compileProgress(id, text, progress, consumer) {
      const record = await compiles.progress(id, text, progress);
      if (!bridge.openTaskOf(record.id)) bridge.setAgentCompile(record.id, consumer);
      syncCompileStatus();
      return record;
    },
    async requestCompile(graph, opts) {
      if (graph !== undefined && graph !== null && typeof graph !== 'string') throw new StoreError(400, '"graph" must be a string', 'Send graph as text.');
      const name = typeof graph === 'string' ? graph : undefined;
      if (opts.by !== 'agent') {
        const result = await compiles.request(name);
        const { record } = result;
        bridge.noteUserCompile(record.id); // *(agent compiles)* F5 during a turn: an agent request may replace it
        bridge.log({ source: 'server', text: `Compile ${record.id} of ${record.graph} requested${result.seed !== undefined ? ` (preparing it from ${result.seed})` : ''}`, compileId: record.id });
        await deliverWhenReady(result);
        syncCompileStatus();
        if (!bridge.presence().connected) {
          bridge.notify({
            source: 'server',
            level: 'warning',
            title: NO_AGENT_TITLE,
            message: `Compile ${record.id} is waiting for an agent. ${siteNames() === null ? `Start one in a terminal: ${startAgentCommand(userShell(), ctx.root)} — then say "${AGENT_PROMPT}"` : 'Start one in the Agent panel.'}`,
          });
        }
        return { compile: compiles.get(record.id) ?? record };
      }
      return requestAgentCompile(name, opts);
    },
    requeueUndelivered(event) {
      if (event.type === 'timeout' || event.type === 'shutdown') return;
      const stale = event.type === 'compile' ? compiles.get(event.compileId)?.state !== 'queued' : event.type === 'task' && !bridge.isCurrentTaskEvent(event);
      bridge.requeue(event, { drop: stale });
    },
    async compileDone(id, status, summary) {
      const before = compiles.get(id);
      const finish = (record: CompileRecord): void => {
        bridge.compileEnded(record.id); // *(compile updates)* the agent's lines after it are ordinary lines
        if (before && (before.state !== record.state || before.finishedAt !== record.finishedAt)) announceDone(bridge, record);
        // *(plugins, spec §5 compile/done)* the build loads something from another site: warnings in Problems (once)
        const loads = compiles.takeBuildWarnings(record.id);
        if (loads.length) {
          bridge.addDiagnostics(loads, 'server');
          bridge.log({ source: 'server', level: 'warning', text: externalLoadLogText(record.id, loads), compileId: record.id });
        }
        syncCompileStatus();
        // *(background tasks)* last: this hands out the compile events held for the task (a cancelled compile: its route)
        endCompileTask(record);
      };
      const record = await compiles.done(id, status, summary).catch((err: unknown) => {
        // only the write failed: the compile has ended all the same, so the user hears of it and later compiles go on
        const ended = compiles.get(id);
        if (ended && before && ended.state !== before.state && (ended.state === 'succeeded' || ended.state === 'failed')) finish(ended);
        throw err;
      });
      finish(record);
      return record;
    },
    async taskStart(input, opts = {}) {
      const task = bridge.startTask(isPlainObject(input) ? input : {}, { consumer: opts.consumer });
      const { compileId } = task;
      if (compileId !== undefined) {
        try {
          if (compiles.get(compileId)?.state === 'queued' && !bridge.compileDelivered(compileId)) {
            throw new StoreError(409, `the compile event of ${compileId} has not reached you yet`, 'Wait for the next event: it hands you the compile.');
          }
          await compiles.start(compileId);
        } catch (err) {
          bridge.dropTask(task.id);
          throw err;
        }
        // cancelled during the write: the cancel route ends the task and tells the lead
        if (compiles.get(compileId)?.state === 'cancelled') throw new StoreError(409, `task ${task.id} was cancelled`, 'Start no agent for it. Wait for the next event: it is the cancel.');
        bridge.releaseCompile(compileId);
        syncCompileStatus();
      }
      return { task: bridge.task(task.id), instructions: taskStartedInstructions(task, { dialect: opts.dialect }) };
    },
    async taskUpdate(id, input) {
      const update = isPlainObject(input) ? input : {};
      const change = bridge.checkTaskUpdate(id, update);
      const task = bridge.task(id);
      const building = isOpenTask(task) && task.compileId !== undefined;
      if (building) assertTaskCompile(task);
      // the task first, in the order of arrival: the write below may take long, and a newer update must not be undone by it
      const updated = bridge.updateTask(id, update);
      if (building && change.state === 'running') {
        try {
          await compiles.progress(task.compileId!, change.text, updated.progress);
        } catch (err) {
          assertTaskCompile(task);
          throw err;
        }
        assertTaskCompile(task);
      }
      if (updated.compileId !== undefined) syncCompileStatus();
      return { task: updated };
    },
    taskShow(id, dialect) {
      const task = bridge.task(id);
      const compile = task.compileId === undefined ? undefined : { graph: compiles.get(task.compileId)?.graph ?? '', text: compileTexts.get(task.compileId) };
      const brief = taskShowInstructions(task, { dialect, compile });
      return { task, instructions: isOpenTask(task) && bridge.taskLeftOut(id) ? `${brief}\n${LEFT_OUT_NOTE}` : brief };
    },
    taskCancel(id) {
      const cancelled = bridge.cancelTask(id);
      return { task: bridge.task(id), cancelled };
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
    async editGraphs(input) {
      const hint = 'Send {"ops": [{"op": "…", "graph": "…", …}], "summary": "one line for the user"}.';
      if (!isPlainObject(input)) throw new StoreError(400, 'expected an object with "ops"', hint);
      const unknown = Object.keys(input).find((key) => key !== 'ops' && key !== 'summary');
      if (unknown !== undefined) throw new StoreError(400, `unknown field ${JSON.stringify(unknown)}`, hint);
      const { ops: batch, summary } = input;
      if (summary !== undefined && summary !== null && typeof summary !== 'string') throw new StoreError(400, '"summary" must be a string', hint);
      const undone = store.graphChanges.takeUndone('edit');
      const note = undone.length ? undoneNote(undone) : undefined;
      try {
        const { change, ...result } = await store.editGraphs(batch, { summary: shortLine(summary ?? '', MAX_EDIT_SUMMARY), about: () => bridge.changeContext() });
        if (change) bridge.log({ source: 'server', text: graphEditLogText(change.summary, change.changes), changeId: change.id });
        return { ...result, ...(note ? { note } : {}) };
      } catch (err) {
        // the hint alone would send the agent to make again what the user took back
        if (note && err instanceof StoreError) throw new StoreError(err.status, err.message, [note, err.hint].filter(Boolean).join(' '), err.code);
        throw err;
      }
    },
  };
}

// ---------------------------------------------------------------------------
// request helpers
// ---------------------------------------------------------------------------

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** *(tracked prompts)* An entry as the hello answer carries it: its text cut to 500 characters, never inside a pair. */
function helloEntry(e: ConversationEntry): NonNullable<HelloResponse['conversation']>[number] {
  const text = e.text.slice(0, CONVERSATION_LIMITS.helloChars).replace(/[\ud800-\udbff]$/, '');
  return { at: e.at, from: e.from, ...(e.via ? { via: e.via } : {}), ...(e.title !== undefined ? { title: e.title } : {}), text, ...(e.action !== undefined ? { action: e.action } : {}) };
}

/** *(tracked prompts)* `keep` of a message or an answer: absent / null → kept as the user chose; false → left out; else 400. */
function keepOf(body: Record<string, unknown>): false | undefined {
  if (body.keep === undefined || body.keep === null) return undefined;
  if (body.keep !== false) throw new StoreError(400, '"keep" must be false', 'Send "keep": false to leave it out of the stored conversation, or leave the field out.');
  return false;
}

/**
 * *(assistants, spec §13.19)* The assistant a message or an answer came through. Only the header counts, because the gateway
 * decides which headers of a page go on; a `via` in the body is refused, so nobody takes it for one that counts.
 */
function viaOf(req: Request, body: Record<string, unknown>): Via | undefined {
  const hint = `The site sends it as the header ${VIA_HEADER}, percent-encoded.`;
  if (body.via !== undefined && body.via !== null) throw new StoreError(400, '"via" is not a field', hint);
  const via = parseVia(req.get(VIA_HEADER));
  if (via === null) throw new StoreError(400, `the header ${VIA_HEADER} is not an assistant's name`, `Letters, digits, spaces and . _ + & ' ( ) -, at most ${MAX_VIA_NAME} characters. ${hint}`);
  if (via && !isUserRequest(req)) throw new StoreError(403, 'an agent cannot speak for the user', 'To talk to the user, use notify, dialog or ask.');
  return via;
}

/** *(tracked prompts)* The running halugraph terminal a command-line agent's request comes from, when known. */
function agentTerminal(ctx: Pick<AppContext, 'terminals'>, req: Request): { terminal?: string } {
  const id = req.get(AGENT_TERMINAL_HEADER);
  return id && ctx.terminals?.access.manager.get(id)?.running ? { terminal: id } : {};
}

/**
 * The name of a command-line agent that says `hello` as `given`. In a halugraph agent terminal the program it was opened
 * with goes first, because a model may copy a wrong name from an example. Its shell stays usable after that program ended, so
 * a later `hello` there with another name than the terminal's first one (`firstNames`: terminal id → name) is another
 * program, and is believed. A plain shell, or an agent outside halugraph's terminals: `given`.
 */
function commandLineAgentName(ctx: Pick<AppContext, 'terminals'>, req: Request, given: string | undefined, firstNames: Map<string, string>): string | undefined {
  const { terminal } = agentTerminal(ctx, req);
  const agent = terminal === undefined ? undefined : ctx.terminals?.access.manager.get(terminal)?.info().agent;
  if (terminal === undefined || agent === undefined) return given;
  const program = OFFERED_AI_NAMES[agent];
  const said = given?.trim() || program;
  const first = firstNames.get(terminal) ?? said;
  firstNames.set(terminal, first);
  return said === first ? program : said;
}

/** *(tracked prompts)* The agent reads over this request (its socket / pipe, or its client's header); absent: the UI. */
function readingConsumer(ctx: Pick<AppContext, 'terminals'>, req: Request): { consumer?: string; terminal?: string } {
  return isUserRequest(req) ? {} : { consumer: CLI_CONSUMER, ...agentTerminal(ctx, req) };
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
      ctx.bridge.touch({ consumer: CLI_CONSUMER, ...agentTerminal(ctx, req) });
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
  const uncommitted = ctx.uncommitted ?? new UncommittedTracker(git);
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
    const [info] = await Promise.all([freshInfo(), head.refresh(), uncommitted.refresh(), store.assets.list()]);
    const state = buildServerState({ info, bridge, compiles, head: head.get(), assets: store.assets.current(), conversation: ctx.conversation?.state(), graphChanges: store.graphChanges.list(), uncommitted: uncommitted.get() });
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

  // *(graphs by default, spec §3.5)* the agent's graph operations
  api.post('/graphs/edit', async (req, res) => {
    res.json(await ops.editGraphs(req.body));
  });

  // *(graphs by default, spec §5.5)* undo is the user's: an agent takes its change back with another edit
  api.post('/graph-changes/undo', async (req, res) => {
    if (!isUserRequest(req)) throw new StoreError(403, say('only the user undoes graph changes, in the halugraph window'), 'To take a change of yours back, edit the graphs again.');
    const change = await store.undoGraphChanges(bodyOf(req).ids);
    bridge.log({ source: 'server', text: graphEditLogText(change.summary, change.changes), changeId: change.id });
    res.json({ change } satisfies GraphChangeUndoResponse);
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
    // *(tracked prompts, spec §6.7)* the messages sent so far go into this commit, the ones sent during it wait
    const { conversation } = ctx;
    const result = await store.save(body as SaveRequest, git, conversation ? { duringCommit: (commit) => conversation.duringCommit(commit) } : {});
    await Promise.all([head.refresh(), uncommitted.refresh()]);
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

  // ---- atto programs (§15.1): read only -----------------------------------------

  api.use('/atto', attoRouter(ctx.atto ?? new AttoIndex(ctx.root)));

  // ---- compile (§5.6) ---------------------------------------------------------

  /** Mirror the oldest active compile in the `compile` status (or remove it): running, else preparing, else queued. */
  const syncCompileStatus = ops.syncCompileStatus;

  api.post('/compile', async (req, res) => {
    const graph = optionalString(bodyOf(req), 'graph');
    res.json(await ops.requestCompile(graph, { by: 'user' }));
  });

  // *(agent compiles, spec §5.6)* the agent requests a compile while it handles the artist's typed message
  api.post('/compile/request', async (req, res) => {
    const body = bodyOf(req);
    const answer = await ops.requestCompile(body.graph, { by: 'agent', reason: body.reason, consumer: CLI_CONSUMER, dialect: 'cli' });
    res.json(answer as CompileRequestResponse);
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
    // the agent never saw this compile if its event is still queued: withdraw it — *(agent compiles)* in the same step
    // as the state change, so a wait arriving during the compile.json write gets no event of it
    const withdraw = (): void => void bridge.removeEvents((e) => e.type === 'compile' && e.compileId === id);
    const finish = (): void => {
      const task = bridge.openTaskOf(id); // *(background tasks)* its worker must stop
      bridge.compileEnded(id); // *(compile updates)* the agent's lines from now on are ordinary lines
      bridge.enqueue(
        { type: 'cancel', compileId: id, instructions: cancelInstructions(id, { task: task?.id }) },
        { mcpInstructions: cancelInstructions(id, { task: task?.id, dialect: 'mcp' }), beforeCompiles: task !== undefined },
      );
      if (task) bridge.endTask(task.id, 'cancelled', undefined, { event: false });
      bridge.log({ source: 'server', text: `Compile ${id} cancelled by the user`, compileId: id });
      syncCompileStatus();
    };
    let cancelled: boolean;
    try {
      cancelled = await compiles.cancel(id, { onCancelled: withdraw });
    } catch (err) {
      // *(background tasks)* only the write failed: a task left open would hold every later compile event
      if (compiles.get(id)?.state === 'cancelled' && bridge.openTaskOf(id)) finish();
      throw err;
    }
    if (cancelled) finish();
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

  const firstNames = new Map<string, string>();
  api.post('/agent/hello', async (req, res) => {
    const given = optionalString(bodyOf(req), 'name');
    res.json(await ops.hello(commandLineAgentName(ctx, req, given, firstNames), 'cli'));
  });

  api.post('/agent/wait', async (req, res) => {
    const ms = waitMs(bodyOf(req).timeout, DEFAULT_WAIT_SECONDS, 'timeout');
    const alive = connectionAlive(res);
    const waiter = bridge.wait(ms, { alive, ...agentTerminal(ctx, req) });
    cancelOnClose(res, waiter.cancel);
    const event = await waiter.promise;
    if (!alive()) {
      ops.requeueUndelivered(event);
      return;
    }
    res.json(event);
  });

  api.get('/agent/events', (req, res) => {
    res.json({ events: bridge.peek(readingConsumer(ctx, req)) });
  });

  api.post('/agent/message', (req, res) => {
    // *(agent compiles, spec §5.4)* messages to the agent come from the halugraph window (TCP), never from the agent's
    // own socket / pipe: the agent's pre-approved client must not write "the artist's message" (fails closed)
    if (!isTcpRequest(req)) {
      throw new StoreError(403, 'messages to the agent come from the halugraph window, not from the agent socket', 'Only the artist sends you messages (the Agent panel). To talk to the artist, use notify, dialog or ask.');
    }
    const body = bodyOf(req);
    const text = requiredString(body, 'text', 'Send {"text": "what the agent should do"}.');
    const context = messageContext(body.context);
    const origin = messageOrigin(body.origin);
    const view = messageView(body.view);
    const keep = keepOf(body);
    const via = viaOf(req, body);
    const choice = ctx.conversation?.state().choice;
    const files: { graph?: string; nodeType?: string } = {};
    if (context?.graph && isValidEntityName(context.graph)) files.graph = entityFile(ctx.root, 'graph', context.graph).rel;
    if (context?.nodeType && isValidEntityName(context.nodeType)) files.nodeType = entityFile(ctx.root, 'node', context.nodeType).rel;
    // steps 2 and 4 of the text follow the project's own client and manual (projectManual.ts); *(graphs by default)* maps
    // quote the conversation in a file that is committed, so the agent draws them by itself only where it is stored
    const facts = projectAgentFacts(ctx.root);
    const textCtx = { files, root: ctx.root, url: ctx.info().url, ...facts, maps: choice === 'on', tasks: facts.clientHasTasks };
    const e = { text, context, origin, view, keep, via };
    const event = bridge.enqueue(
      {
        type: 'message',
        text,
        ...(context ? { context } : {}),
        ...(origin ? { origin } : {}),
        ...(view ? { view } : {}),
        ...(keep === false ? { keep } : {}),
        ...(via ? { via } : {}),
        instructions: messageInstructions(e, textCtx),
      },
      {
        mcpInstructions: messageInstructions(e, { ...textCtx, dialect: 'mcp', tasks: true }),
        // *(tracked prompts, spec §5.6)* also when storing is on by the time a compile is requested
        ...(choice === 'off' ? { quote: false } : choice === 'unset' ? { quote: 'unless-stored' } : {}),
      },
    ) as MessageEvent;
    bridge.log({ source: 'user', text, context, origin, keep, via, eventId: event.id });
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

  // *(background tasks, spec §6.6)* start / update / show: the agent; cancel: the UI
  api.post('/agent/tasks', async (req, res) => {
    res.json(await ops.taskStart(bodyOf(req), { consumer: CLI_CONSUMER, dialect: 'cli' }));
  });

  api.get('/agent/tasks', (_req, res) => {
    res.json({ tasks: bridge.tasks() } satisfies TaskListResponse);
  });

  api.get('/agent/tasks/:id', (req, res) => {
    res.json(ops.taskShow(String(req.params.id), 'cli'));
  });

  api.post('/agent/tasks/:id', async (req, res) => {
    res.json(await ops.taskUpdate(String(req.params.id), bodyOf(req)));
  });

  api.post('/agent/tasks/:id/cancel', (req, res) => {
    res.json(ops.taskCancel(String(req.params.id)));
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

  /**
   * A dialog as its agent reads it. An answer handed to a call has no event text, so `hint` says what the event would say.
   * *(assistants)* A client below 0.4.0 may drop the hint of `ask`; what an assistant's answer is worth then stands in the text.
   */
  const forAgent = (dialog: DialogEntry): DialogResponse => {
    const hint = bridge.answerHint(dialog);
    const { answer } = dialog;
    const note = answer?.via && !projectAgentFacts(ctx.root).clientCanEdit ? `[halugraph: ${viaAnswerNote(answer.via.name)}]` : undefined;
    return { dialog: answer && note ? { ...dialog, answer: { ...answer, text: answer.text ? `${answer.text}\n\n${note}` : note } } : dialog, ...(hint ? { hint } : {}) };
  };

  api.get('/dialogs', (_req, res) => {
    res.json({ dialogs: bridge.openDialogs() } satisfies DialogListResponse);
  });

  api.post('/dialogs', async (req, res) => {
    const body = bodyOf(req);
    const ms = waitMs(body.wait, 0, 'wait');
    const dialog = bridge.createDialog(body as unknown as DialogRequest, 'agent', agentTerminal(ctx, req));
    if (ms === 0) {
      res.json({ dialog });
      return;
    }
    const alive = connectionAlive(res);
    const waiter = bridge.waitDialog(dialog.id, ms, { alive, consumer: CLI_CONSUMER, ...agentTerminal(ctx, req) });
    cancelOnClose(res, waiter.cancel);
    const result = await waiter.promise;
    if (alive()) res.json(forAgent(result));
  });

  api.get('/dialogs/:id', async (req, res) => {
    const ms = waitMs(queryParam(req, 'wait'), 0, 'wait');
    const alive = connectionAlive(res);
    const waiter = bridge.waitDialog(String(req.params.id), ms, { alive, ...readingConsumer(ctx, req) });
    cancelOnClose(res, waiter.cancel);
    const dialog = await waiter.promise;
    if (alive()) res.json(readingConsumer(ctx, req).consumer === undefined ? { dialog } : forAgent(dialog));
  });

  api.delete('/dialogs/:id', (req, res) => {
    res.json({ dialog: bridge.cancelDialog(String(req.params.id)) });
  });

  api.post('/dialogs/:id/answer', (req, res) => {
    const body = bodyOf(req);
    const action = requiredString(body, 'action', 'Send {"action": "<one of the dialog\'s actions>", "text": "…"}.');
    res.json({ dialog: bridge.answerDialog(String(req.params.id), action, optionalString(body, 'text'), { keep: keepOf(body), via: viaOf(req, body), fromAgent: !isUserRequest(req) }) });
  });

  // ---- the brief for the user's assistant *(assistants, spec §13.19)* ----------------

  const brief = createBrief({
    bridge,
    compiles,
    async facts() {
      const [diagnostics] = await Promise.all([store.validate(), uncommitted.refresh()]);
      const problems = [...diagnostics, ...bridge.diagnostics()].filter((d) => d.severity === 'error').length;
      return { project: ctx.info().hlg.name, problems, unsaved: uncommitted.get(), pageOpen: (ctx.activity?.uiClients() ?? 0) > 0 };
    },
  });

  api.use('/brief', (req, _res, next) => {
    if (!isUserRequest(req)) throw new StoreError(403, "the brief is for the user's side, not for the agent", 'Read the project with graphs, validate and compile list.');
    next();
  });

  api.get('/brief', async (req, res) => {
    const alive = connectionAlive(res);
    const answer = await brief.read({ since: queryParam(req, 'since'), waitMs: waitMs(queryParam(req, 'wait'), 0, 'wait'), alive });
    if (alive()) res.set('Cache-Control', 'no-store').json(answer satisfies BriefResponse);
  });

  api.get('/brief/item', (req, res) => {
    res.set('Cache-Control', 'no-store').json(brief.item(requiredQuery(req, 'id', 'Pass ?id=<id of a reply or a question of GET /api/brief>.')) satisfies BriefItemResponse);
  });

  // ---- the stored conversation *(tracked prompts, spec §6.7)* ----------------------

  if (ctx.conversation) conversationRoutes(api, { compiles, bridge, git, conversation: ctx.conversation });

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

  api.use('/git', gitRouter(ctx.gitRemote ?? new GitRemoteService({ root: ctx.root, store, hosted: ctx.info().hosted, onChange: () => void Promise.all([head.refresh(), uncommitted.refresh()]) })));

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

/** *(tracked prompts, spec §6.7)* Read, choose, delete: the user's alone, so all three refuse the agent socket / pipe. */
function conversationRoutes(api: express.Router, ctx: Pick<AppContext, 'compiles' | 'bridge' | 'git'> & { conversation: ConversationAccess }): void {
  const { compiles, bridge, git, conversation } = ctx;
  api.use('/conversation', (req, _res, next) => {
    if (!isTcpRequest(req)) {
      throw new StoreError(403, 'the stored conversation belongs to the halugraph window, not to the agent socket', 'Only the user chooses what is stored and deletes it (the Agent panel). hello gives you the last messages.');
    }
    next();
  });

  api.get('/conversation', async (_req, res) => {
    res.set('Cache-Control', 'no-store').json((await conversation.page()) satisfies ConversationResponse);
  });

  api.post('/conversation', async (req, res) => {
    const { store } = bodyOf(req);
    if (typeof store !== 'boolean') throw new StoreError(400, '"store" must be true or false', 'Send {"store": true} to store the conversation with the project, {"store": false} to stop.');
    await conversation.setStore(store);
    res.json({ conversation: conversation.state() } satisfies ConversationChoiceResponse);
  });

  /** Unknown (git failed) counts as committed: the UI must not say that no commit holds it then. */
  const inHistory = (files: string[]): Promise<boolean> => git.everCommitted(files).catch(() => true);

  // deletes that failed, by entry id ('' = all): the records they changed, which the next try no longer finds
  const unfinished = new Map<string, Set<string>>();

  api.post('/conversation/delete', async (req, res) => {
    const { id, all } = bodyOf(req);
    const hint = 'Send {"id": "<entry id>"} or {"all": true}.';
    const one = id !== undefined && id !== null;
    if (one === (all !== undefined && all !== null)) throw new StoreError(400, 'expected either "id" or "all"', hint);
    if (one) {
      if (typeof id !== 'string' || !id) throw new StoreError(400, '"id" must be a non-empty string', hint);
      const again = unfinished.has(id);
      const records = unfinished.get(id) ?? new Set<string>();
      unfinished.set(id, records);
      // the compile records first: only the entry knows the line they quote. The live entry goes last: when a step fails,
      // the user still sees it and can try again. The store itself refuses an answer given during the deletion
      const { removed, files } = await conversation.remove(id, async (found) => {
        const lines = new Set([bridge.unquote(id), ...found.filter((e) => e.from === 'user').map((e) => firstLineOf(e.text))]);
        for (const line of lines) if (line) await compiles.forgetRequestMessage(line, records);
      });
      unfinished.delete(id);
      bridge.forget(id);
      if (removed.length === 0) {
        // no file here names it, so the question is about the folder: an earlier commit or another branch may hold it
        res.status(404).json({
          error: `unknown entry ${JSON.stringify(id)}`,
          hint: 'It is not in the project\'s files: deleted already, or on another branch.',
          inHistory: await inHistory([CONVERSATION_DIR, ...records]),
        } satisfies ConversationDeleteNotFound);
        return;
      }
      // a try that failed may have cut a file already: then the question is about the folder too
      res.json({ deleted: removed.length, inHistory: await inHistory([...(again ? [CONVERSATION_DIR] : files), ...records]) } satisfies ConversationDeleteResponse);
      return;
    }
    if (all !== true) throw new StoreError(400, '"all" must be true', hint);
    const ids = bridge.storedIds();
    const records = unfinished.get('') ?? new Set<string>();
    unfinished.set('', records);
    const { files } = await conversation.removeAll(async () => {
      for (const stored of ids) bridge.unquote(stored);
      await compiles.forgetRequestMessage(null, records);
    });
    unfinished.delete('');
    for (const stored of ids) bridge.forget(stored);
    // the whole folder, not only the files of this checkout
    res.json({ deleted: files.length, inHistory: await inHistory([CONVERSATION_DIR, ...records]) } satisfies ConversationDeleteResponse);
  });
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

/** *(agent compiles)* `origin` of `POST /api/agent/message`: absent / null → typed by the artist; else `problems` / `review` (400). */
function messageOrigin(value: unknown): MessageOrigin | undefined {
  if (value === undefined || value === null) return undefined;
  if (value !== 'problems' && value !== 'review') {
    throw new StoreError(400, '"origin" must be "problems" or "review"', 'Leave it out for a message the artist typed; "problems" for Problems › Ask agent to fix, "review" for the Inspector\'s review.');
  }
  return value;
}

/** *(chat first)* `view` of `POST /api/agent/message`: absent / null → none; else only `chat` (400). */
function messageView(value: unknown): MessageView | undefined {
  if (value === undefined || value === null) return undefined;
  if (value !== 'chat') throw new StoreError(400, '"view" must be "chat"', 'Send "view": "chat" when the user sees the conversation and not the graph, or leave the field out.');
  return value;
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
      res.status(404).type('html').send(htmlPage('No preview server', sayHtml('<p>This halugraph server has no separate preview origin configured.</p>')));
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
    const body: ApiError = { error: err.message };
    if (err.hint) body.hint = err.hint;
    if (typeof err.code === 'string') body.code = err.code;
    if (err instanceof StaleSaveError) body.stale = err.stale;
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
  res.status(500).json({ error: `internal error: ${e.message ?? String(err)}`, hint: say('This is a halugraph bug — the server log has details.') });
};
