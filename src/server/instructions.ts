/**
 * The `instructions` texts of agent events (spec §6.2): complete, imperative prose that names the exact
 * client commands and project-relative paths, so an agent can act on an event without re-reading the
 * manual. Every text ends by telling the agent what to do next (normally: `wait` again).
 *
 * Pure string builders — no I/O. Commands are written relative to the project root (the agent's cwd).
 *
 * (M6) Two dialects (`Dialect`, the builders' `dialect` option, default `cli`): `cli` names the python
 * client's commands (`tools/cmd/halugraph-client compile start <id>`), `mcp` names the halugraph MCP tools
 * with their JSON arguments (`compile_start {"id":"<id>"}`, spec §6.5) — the same steps, the same order, so
 * an agent connected over MCP never leaves its tools for the client. The `mcp` texts do not depend on the
 * agent's name: the server caps `wait_for_event` below each client's own limit (mcp/waitCaps.ts).
 *
 * (M5) The texts that say HOW to wait are agent-aware (`agentFamily`, from the name the agent gave to
 * `hello` — AGENTS.md §1 has Claude Code say `--name "Claude Code"`, §12 has Codex say `--name Codex`):
 * Claude Code waits with its Bash tool timeout at 600000 ms; Codex waits with `wait --timeout 280` and keeps
 * polling a command Codex reports as still running (AGENTS.md §12) — a 10-minute tool call is not how Codex
 * works. An agent with another (or no) name gets both rules, each named for its agent (hello), or is told
 * to wait the same way as before (timeout events). The bridge's name is the program's own where halugraph knows it (the MCP
 * client's, or the agent terminal's), so a name copied from an example does not choose the wrong rules.
 *
 * *(OpenCode, spec §6.2)* OpenCode says `hello --name OpenCode` (AGENTS.md §1) and waits like Claude Code: its shell
 * tool is called `bash` and takes `timeout` in milliseconds with no maximum, so its hello step 2 and its timeout text
 * name "bash tool timeout 600000 ms" (`OPENCODE_WAIT`). A name that matches more than one family (`OpenCode (Claude
 * Sonnet)`, `Codex via OpenCode`) is unknown, as before. The `claude`, `codex` and unknown texts and every `mcp` text
 * are byte for byte what they were (instructions.test.ts).
 *
 * *(M7, spec §13.7 Preview access)* In a hosted workspace the public preview URL (`previewBaseUrl`) opens only in the
 * artist's signed-in browser; the agent, curl and Playwright test builds at the project server's own preview listener,
 * `ProjectInfo.hosted.localPreviewBaseUrl`. With that address (`InstructionContext.localPreviewBaseUrl` for compile
 * texts, the project's `hosted` for hello) compile step 9 and one hello line say so — the same sentence in both dialects.
 * Without it (local mode, an older hosted server) every text stays byte for byte what it was.
 *
 * *(M7, spec §13.7 Agent texts)* Playwright in the workspace image: `ProjectInfo.hosted.playwrightVersion` (the project
 * server's `HALUGRAPH_PLAYWRIGHT_VERSION`, exactly x.y.z — `isPlaywrightVersion`) adds one hello line after the preview
 * line (the commands on the PATH, `$PLAYWRIGHT_BROWSERS_PATH`, never install browsers or another version, the one
 * `npm install --save-dev` an app may make) and `InstructionContext.playwrightVersion` a short clause to the hosted
 * compile step 9 — the same text in both dialects. Without a valid version every text stays byte for byte what it was.
 *
 * *(compile updates, spec §6.2, §6.4)* The agent keeps the artist posted in the Agent panel during a compile: plain
 * `log` lines, which the server ties to the compile (every client has `log`, the MCP agent its `log` tool). The compile
 * text adds one line to step 1 (the rule, with an example built from the event) and one to step 6 (the cadence: every
 * 5 modules written, whenever about 10 tool calls passed without one, before a command that may take a minute or more,
 * after each fix attempt); the hello text one line
 * after the loop; the MCP server instructions one clause. Projects keep their process/compile.md and client (spec
 * §2.1), so the event text carries the rule to older projects too. Without these lines every compile and hello text is
 * byte for byte what it was (instructions.test.ts compares with the earlier pinned digests).
 *
 * *(fan-out and test speed, spec §6.2)* Two compile guidelines the user asked for, carried by the compile text because
 * projects keep their process/compile.md (spec §2.1). Fan-out: three lines after step 4 in every compile text — big or
 * heavy work that splits cleanly may go to subagents; the agent asks the artist once (the client's `ask`, MCP `ask_user`,
 * the same question, answers and a 100 s wait) and remembers the answer in agents/memory.md; subagents get the module
 * conventions and write their listed module files only, started in the background so the lead keeps posting updates and
 * sees a cancel — *(OpenCode, review)* except OpenCode, whose `task` tool refuses `background: true` without an
 * experimental flag: one clause tells it to start them all in one message, with an update before and after. Test speed: a hosted workspace renders WebGL in software, so the hosted step 9 (with
 * `localPreviewBaseUrl`) gains one line after its sentence — build the cheap test mode `?hlg-quality=low` into heavy
 * visual nodes, test at a small viewport at device scale 1 with it, short waits — the same in both dialects; the step 9 sentence itself stays as spec §13.7 quotes it, and local texts never get the
 * line (they say nothing about testing). Without these lines every text is byte for byte what it was (the pinned
 * digests of instructions.test.ts are compared without them).
 *
 * *(agent compiles, spec §6.2 “The `message` text”)* The `message` text gains a step 4 — the reply is step 5, Ready + wait
 * step 6 — in both dialects. It depends on the message (`origin`: a text halugraph generated → do not request) and on the
 * project (projectManual.ts, passed in by the route): a typed message with a client that can request (CLI:
 * `clientCanRequest`, MCP: always) gets the capability — only when the message asks for a compile or a build of the app
 * (not "build me a node"), after `validate`, the main graph unless the user named another with an App node, it only
 * queues, the failure rules — plus one factual sentence when the project has an AGENTS.md that predates compile requests
 * (`manualKnowsRequests: false`; no AGENTS.md: no sentence); a CLI client without `compile request` gets "tell the user
 * to press Compile (F5)". After the capability the reply step says
 * to name the requested compile's id. `compileRequestedInstructions` is the answer to a request (finish the message,
 * Ready, wait; the compile event comes later). Both options default to true (today's template). The compile, hello,
 * answer, cancel, timeout and shutdown texts and the MCP server instructions are byte for byte what they were.
 *
 * *(chat first, spec §6.2)* A typed message with `view: 'chat'` comes from a user who sees the conversation, not the graph.
 * Its text says so before the steps; steps 2 and 3 end with one more sentence, and step 4 takes a message that says what
 * to make as asking for a build. Without a view, and for a message halugraph generated, no text changes.
 *
 * *(graphs by default, spec §6.2)* A typed message is drawn without being asked for: step 2 is short in a project whose own
 * files hold the rules (`hasGraphGuide`) and carries them itself in any other, so older projects draw too, unless the user
 * wrote a rule against it; an old client gets the YAML form. The map is named only with `maps` (the conversation is stored). The background line, the reply step, the
 * answer, the worker's brief and, for an old manual, hello follow. A generated message keeps its former text, and a left-out one
 * too, unless the project's manual says to draw by default (`leftOutStep`).
 *
 * *(background tasks, spec §6.6)* The lead hands long work to an agent in the background. With `tasks: true` (an agent
 * that has the `task` commands) the compile and message texts gain one conditional line that says how; without it, without
 * open tasks (hello) and without a task (cancel) every text is byte for byte what it was. `taskStartedInstructions` is the
 * lead's next step, `taskShowInstructions` the worker's brief — for a compile the compile text in its `worker` form: no
 * loop, no status, no questions, `task update` for every report — and `taskInstructions` the text of a `task` event.
 *
 * *(assistants, spec §13.19)* A message or an answer with `via` came through the user's own assistant: one more line says so,
 * what needs a question that begins with `[in the window]`, and that such an answer is no confirmation. An answer handed to a
 * blocked call carries it as its `hint` (`answerHint`). The marker stands there without quotes: an agent copies them. Without
 * `via` every text is byte for byte what it was, but for one thing: a message is quoted after every line break, also a lone CR,
 * VT, FF, NEL, U+2028 and U+2029, so that no line of it can stand for one of halugraph's.
 */
import type { AgentTask, CompileEvent, Diagnostic, DialogEntry, MessageEvent, MessageOrigin, AnswerEvent, ProjectInfo, Severity } from '../shared/types';
import type { UndoneChange } from './graphChanges';
import { compilePaths } from './compiles';
import { agentNames } from './siteWords';

/** How the agent invokes the client (relative to the project root). */
export const CLIENT = 'tools/cmd/halugraph-client';
/** Default maximum number of diagnostics listed in a compile instruction. */
export const MAX_LISTED_DIAGNOSTICS = 30;

/** Which command vocabulary a text uses (see the module header). */
export type Dialect = 'cli' | 'mcp';

/** Optional context shared by the builders. */
export interface InstructionContext {
  /** *(M6)* `cli` (default): the client's commands; `mcp`: the MCP tools. */
  dialect?: Dialect;
  /** Absolute project root (for "restart with: halugraph <root>"). */
  root?: string;
  /** Base URL of the UI, e.g. `http://127.0.0.1:4747/` (makes preview URLs absolute when no previewBaseUrl). */
  url?: string;
  /** ProjectInfo.previewBaseUrl — previews have their own origin, e.g. `http://127.0.0.1:4748/preview/`. */
  previewBaseUrl?: string;
  /**
   * *(M7, spec §13.7 Preview access)* `ProjectInfo.hosted.localPreviewBaseUrl`: the preview listener inside the
   * workspace, where the agent tests builds (`previewBaseUrl` is then the artist's public address). Omitted → the
   * texts of local mode.
   */
  localPreviewBaseUrl?: string;
  /**
   * *(M7, spec §13.7 Agent texts)* `ProjectInfo.hosted.playwrightVersion`: the workspace's Playwright, named in the hosted
   * step 9 (with `localPreviewBaseUrl`; ignored without it). Not exactly x.y.z → ignored.
   */
  playwrightVersion?: string;
  /** *(M3)* Attachments of the compiled graph's closure by role (compile instructions mention them when there are any). */
  attachments?: { reference: number; embed: number };
}

/** *(background tasks)* Whether the agent the text is for has the `task` commands (default false: no hand-over line). */
export interface TaskOption {
  tasks?: boolean;
}

/** *(background tasks)* What a text needs of a task. */
export type TaskFacts = Pick<AgentTask, 'id' | 'title' | 'state' | 'text' | 'compileId'>;

/** Which agent the hello name names (see the module header); `unknown` for anything else, or more than one. */
export type AgentFamily = 'claude' | 'codex' | 'opencode' | 'unknown';

/** Each family's word in a hello name: a whole word, any case (`opencode-ai` counts: `-` ends a word). */
const FAMILY_WORDS: readonly [Exclude<AgentFamily, 'unknown'>, RegExp][] = [
  ['claude', /\bclaude\b/i],
  ['codex', /\bcodex\b/i],
  ['opencode', /\bopencode\b/i],
];

export function agentFamily(name?: string): AgentFamily {
  const n = name ?? '';
  const named = FAMILY_WORDS.filter(([, word]) => word.test(n));
  return named.length === 1 ? named[0][0] : 'unknown';
}

/** Claude Code's way to wait (AGENTS.md §2). */
const CLAUDE_WAIT = `${CLIENT} wait   (Bash tool timeout 600000 ms)`;
/**
 * *(OpenCode)* OpenCode's way to wait: Claude Code's, with its tool's name (`bash`, timeout in ms, no maximum). Exported
 * so the docs tests can pin the per-agent wait rows against it.
 */
export const OPENCODE_WAIT = `${CLIENT} wait   (bash tool timeout 600000 ms)`;
/** Codex's way to wait (AGENTS.md §12). */
const CODEX_WAIT = `${CLIENT} wait --timeout 280`;
const CODEX_POLL = `when it comes back as "Process running with session ID N", keep polling that session until it exits — never start a second wait (AGENTS.md §12)`;

/** One MCP tool call as written in a text: `name {"json":"arguments"}` (just the name without arguments). */
export function mcpCall(tool: string, args?: Record<string, unknown>): string {
  return args && Object.keys(args).length ? `${tool} ${JSON.stringify(args)}` : tool;
}

/** The commands the texts name, per dialect (CLI forms exactly as before M6). */
interface Vocabulary {
  compileStart(id: string): string;
  status(text: string, state: 'busy' | 'idle'): string;
  resolvedGraph(graph: string, id: string): string;
  ask(question: string): string;
  /** How to add buttons to `ask` (a parenthesized hint). */
  askChoices: string;
  reportError(id: string): string;
  compileProgress(id: string): string;
  compileDone(id: string): string;
  compileFailed(id: string): string;
  wait: string;
  events: string;
  validate: string;
  notify: string;
  dialog: string;
  dialogCancel: string;
  /** "call `compile done`" in prose. */
  compileDoneName: string;
  /** *(compile updates)* An update for the artist during a compile (a `log` line, spec §6.4). */
  update: string;
  /** *(fan-out)* The question whether to split the work across subagents (compile step 4). */
  askSplit: string;
  /** *(fan-out)* What a subagent never uses of halugraph, in a parenthesis. */
  noHalugraph: string;
  /** *(agent compiles)* Validate one graph (message step 4). */
  validateGraph: string;
  /** *(agent compiles)* Request a compile of the main graph with a reason (message step 4). */
  compileRequest: string;
  /** *(agent compiles)* How to name another graph in that request. */
  graphOption: string;
  /** *(agent compiles)* What to do when the request fails (message step 4). */
  requestFailure: string;
  /** *(agent compiles)* The reply commands without arguments (the answer to a request). */
  notifyName: string;
  dialogName: string;
  /** How a dialog call returns at once. */
  dialogNoWait: string;
  /** *(graphs by default)* Read a graph, and change graphs (message step 2). */
  readGraph: string;
  editGraphs: string;
  /** *(background tasks)* Open a task, for a compile with its id. */
  taskStart(title: string, compileId?: string): string;
  taskShow(id: string): string;
  taskUpdate(id: string): string;
  taskBlocked(id: string): string;
  taskResume(id: string): string;
  taskEnd(id: string, state: 'done' | 'failed'): string;
  /** *(background tasks)* A question whose answer comes as an event. */
  askLater: string;
  /** *(background tasks)* How a worker's prompt says to make its first call. */
  taskFirst(call: string): string;
}

const TASK_REPORT = '<what you did>; <what comes next>';
const TASK_QUESTION = '<the question, with the choices>';
const TASK_DECISION = 'Going on: <the decision>';
const TASK_RESULT = '<the result in one line>';

/** *(fan-out)* The split question: the agent fills in its split (the example is the user's own) and the count. */
const SPLIT_QUESTION = "<your split, e.g. 4 worlds as separate subgraphs plus 3 shaders>: <n> subagents in parallel (faster, uses more of your plan's usage) or one by one?";
const SPLIT_TITLE = 'Split the work?';
const SPLIT_CHOICES = ['In parallel', 'One by one'];
/**
 * *(fan-out)* How long the split question waits: not the default 540 s — an artist who walked away must not hold the
 * compile for 9 minutes. 100 s fits Claude Code's 2-minute Bash default and its MCP background cap (mcp/waitCaps.ts).
 */
const SPLIT_TIMEOUT_S = 100;

const CLI_WORDS: Vocabulary = {
  compileStart: (id) => `${CLIENT} compile start ${id}`,
  status: (text, state) => `${CLIENT} status agent "${text}" --state ${state}`,
  resolvedGraph: (graph, id) => `${CLIENT} graph ${graph} --resolved --compile ${id}`,
  ask: (question) => `${CLIENT} ask "${question}"`,
  askChoices: '(add --choice <label> for buttons)',
  reportError: (id) => `${CLIENT} error "<what is wrong>" --compile ${id} --graph <graph> --node <nodeId>`,
  compileProgress: (id) => `${CLIENT} compile progress ${id} "Generating modules" --progress 0.5`,
  compileDone: (id) => `${CLIENT} compile done ${id} --summary "<one line: what you built>"`,
  compileFailed: (id) => `${CLIENT} compile done ${id} --failed --summary "<why>"`,
  wait: `${CLIENT} wait`,
  events: `${CLIENT} events`,
  validate: `${CLIENT} validate`,
  notify: `${CLIENT} notify "<answer>"`,
  dialog: `${CLIENT} dialog --title "<title>" --markdown "<details>"`,
  dialogCancel: `${CLIENT} dialog-cancel <id>`,
  compileDoneName: 'compile done',
  update: `${CLIENT} log "<what you did>; <what comes next>"`,
  askSplit: `${CLIENT} ask "${SPLIT_QUESTION}" --title "${SPLIT_TITLE}" ${SPLIT_CHOICES.map((c) => `--choice "${c}"`).join(' ')} --timeout ${SPLIT_TIMEOUT_S}`,
  noHalugraph: `no ${CLIENT} commands`,
  validateGraph: `${CLIENT} validate --graph <name>`,
  compileRequest: `${CLIENT} compile request --reason "<what you changed, in a few words>"`,
  graphOption: 'add --graph <name>',
  requestFailure: `exit 2 with "status" 400 → fix the call as the hint says and request again; exit 2 without "status" (timed out) → request once more (a second request replaces the first), then check with ${CLIENT} compile list; 409, 429 or 507 → tell the user what the hint says`,
  notifyName: `${CLIENT} notify`,
  dialogName: `${CLIENT} dialog`,
  dialogNoWait: '--no-wait',
  readGraph: `${CLIENT} graph <name>`,
  editGraphs: `${CLIENT} edit --file agents/tmp/edit.json`,
  taskStart: (title, compileId) => `${CLIENT} task start "${title}"${compileId === undefined ? '' : ` --compile ${compileId}`}`,
  taskShow: (id) => `${CLIENT} task show ${id}`,
  taskUpdate: (id) => `${CLIENT} task update ${id} "${TASK_REPORT}" --progress <0..1>`,
  taskBlocked: (id) => `${CLIENT} task update ${id} "${TASK_QUESTION}" --state blocked`,
  taskResume: (id) => `${CLIENT} task update ${id} "${TASK_DECISION}"`,
  taskEnd: (id, state) => `${CLIENT} task update ${id} "${TASK_RESULT}" --state ${state}`,
  askLater: `${CLIENT} ask "<question>" --timeout 0`,
  taskFirst: (call) => `First run ${call}`,
};

const MCP_WORDS: Vocabulary = {
  compileStart: (id) => mcpCall('compile_start', { id }),
  status: (text, state) => mcpCall('set_status', { key: 'agent', text, state }),
  resolvedGraph: (graph, id) => mcpCall('get_graph', { name: graph, resolved: true, compile_id: id }),
  ask: (question) => mcpCall('ask_user', { question }),
  askChoices: '(add "choices": ["<label>", …] for buttons)',
  reportError: (id) => mcpCall('report_error', { message: '<what is wrong>', compile_id: id, graph: '<graph>', node: '<nodeId>' }),
  compileProgress: (id) => mcpCall('compile_progress', { id, text: 'Generating modules', progress: 0.5 }),
  compileDone: (id) => mcpCall('compile_done', { id, summary: '<one line: what you built>' }),
  compileFailed: (id) => mcpCall('compile_done', { id, failed: true, summary: '<why>' }),
  wait: 'wait_for_event',
  events: 'list_events',
  validate: 'validate',
  notify: mcpCall('notify', { message: '<answer>' }),
  dialog: mcpCall('show_dialog', { title: '<title>', markdown: '<details>' }),
  dialogCancel: mcpCall('dialog_cancel', { id: '<id>' }),
  compileDoneName: 'compile_done',
  update: mcpCall('log', { text: '<what you did>; <what comes next>' }),
  askSplit: mcpCall('ask_user', { question: SPLIT_QUESTION, title: SPLIT_TITLE, choices: SPLIT_CHOICES, timeout_s: SPLIT_TIMEOUT_S }),
  noHalugraph: 'no halugraph tools',
  validateGraph: mcpCall('validate', { graph: '<name>' }),
  compileRequest: mcpCall('compile_request', { reason: '<what you changed, in a few words>' }),
  graphOption: 'add "graph"',
  requestFailure:
    'status 400 → fix the call as the hint says and request again; error -32000 (the connection to halugraph dropped) → do not request again (the new connection has no turn): check with list_compiles, and if no compile the agent requested is queued or running, tell the user to press Compile (F5); status 409, 429 or 507 → tell the user what the hint says',
  notifyName: 'notify',
  dialogName: 'show_dialog',
  dialogNoWait: '"wait":false',
  readGraph: mcpCall('get_graph', { name: '<name>' }),
  editGraphs: 'edit_graphs {"summary":"<what changed>","ops":[…]}',
  taskStart: (title, compileId) => mcpCall('task_start', { title, ...(compileId === undefined ? {} : { compile_id: compileId }) }),
  taskShow: (id) => mcpCall('task_show', { id }),
  taskUpdate: (id) => mcpCall('task_update', { id, text: TASK_REPORT, progress: 0.5 }),
  taskBlocked: (id) => mcpCall('task_update', { id, text: TASK_QUESTION, state: 'blocked' }),
  taskResume: (id) => mcpCall('task_update', { id, text: TASK_DECISION }),
  taskEnd: (id, state) => mcpCall('task_update', { id, text: TASK_RESULT, state }),
  askLater: mcpCall('ask_user', { question: '<question>', timeout_s: 0 }),
  taskFirst: (call) => `First call the halugraph tool ${call}`,
};

function words(dialect: Dialect | undefined): Vocabulary {
  return dialect === 'mcp' ? MCP_WORDS : CLI_WORDS;
}

/** *(compile updates)* Compile step 1: keep the artist posted — the example is built from the event (`graph`). */
function updateRuleLine(w: Vocabulary, graph: string, update: string): string {
  return `   Keep the artist posted (the Agent panel shows these updates under this compile): after each step below until ${w.compileDoneName}, post one update with ${update} — what you just did and what comes next, e.g. "Read ${graph}: <n> nodes; reviewing it next". One line under 200 characters, plain words: no code, paths or commands.`;
}

/**
 * *(compile updates)* Compile step 6: the cadence in things an agent can count (it has no clock between its calls) —
 * the tool-call count keeps a long step with few modules (a seeded compile, a big module, a lot to read) from
 * passing silently.
 */
const UPDATE_CADENCE_LINE =
  '   Also post an update every 5 modules you write, whenever about 10 tool calls have passed since your last one (a long module, a lot to read, a big plan), before a command that may take a minute or more (npm install, the first build) and after each fix attempt — never one per file.';

/** *(compile updates)* The hello line after the loop. */
function helloUpdateLine(w: Vocabulary): string {
  return `During a compile, keep the artist posted: after each step, one short update with ${w.update} — they follow it in the Agent panel.`;
}

/** *(background tasks)* Compile step 4 for a background worker: it cannot ask, so it splits only when told before. */
const WORKER_SPLIT_LINE =
  '   Big or heavy work that splits cleanly (process/compile.md Step 4): use subagents only if agents/memory.md (User preferences) says in parallel and you can start them. Otherwise write the modules one by one, and if a split would have helped, say so in the summary.';

/**
 * *(fan-out)* Compile step 4: big or heavy work (by the work, not the drawing: a small dense graph of heavy nodes counts;
 * only new or changed nodes count) may be split across subagents — offered once, the answer remembered; the lead keeps
 * the wiring, the shared files, npm and the build, and the updates. Self-contained: a project made before this has no
 * process/compile.md Step 4, so the no-answer fallback and what a subagent gets travel here too.
 */
function fanOutLines(w: Vocabulary, worker: boolean): string[] {
  const watchForCancel = worker ? '(when an update is refused, stop them first)' : `and peek at ${w.events} (on a cancel, stop them first)`;
  return [
    worker ? WORKER_SPLIT_LINE : `   Big or heavy work (about 15 or more new or changed modules, or a small or dense graph with 3 or more new or changed heavy nodes: shaders, 3D scenes, audio engines, drum machines, state-machine directors; count from your reuse decisions, with a previous compile from the diff of step 5) that splits cleanly? Offer subagents (process/compile.md Step 4) unless agents/memory.md (User preferences) already holds the artist's answer: ask with ${w.askSplit} and write the answer there; no answer in time (pending): one by one this time, and write a later answer there for next time. Not when the pieces need constant coordination or the work is small; if you cannot start subagents (Codex), write the modules one by one without asking.`,
    '   Split by subgraph first (one per subagent), then by groups of heavy nodes of a similar kind; nodes coupled through shared state or a hand-made protocol (a director and what it drives) stay together, with you or in one subagent. Dense wiring is no obstacle: modules meet only at their ports, and you write every wiring file, main.ts and app/package.json; before you start them, write in the plan what every port that crosses between pieces carries (its kind and Outputs type, process/compile.md §6).',
    `   Each subagent gets a disjoint list of module files, the plan, the node specs, process/compile.md §4.1, §4.3–§4.4, §6 and §7 and process/templates/vite-app/README.md; it writes only its listed files and never runs npm or the build — never the wiring files, main.ts, app/package.json, another subagent's files or halugraph (${w.noHalugraph}); tell each in its prompt that it is your subagent and skips AGENTS.md's startup and wait loop. Install every library and write the helpers several pieces share before you start them. Start them in the background, so you keep posting the updates while they work ${watchForCancel} — OpenCode: its subagents run in the foreground only, so start them all in one message and post an update before you start them and when they are back; when all have reported back, type-check and build as usual.`,
  ];
}

/**
 * *(test speed)* The hosted step 9's second line — the same in both dialects: a workspace renders WebGL in software
 * (no GPU, a few CPUs), so heavy visual nodes get a cheap test mode (an instruction: a project made before this has a
 * compile.md and README that never ask for it) and tests use it at a small viewport.
 */
const TEST_LIGHT_LINE =
  "   Test light: this workspace renders WebGL in software, without a GPU. Give heavy visual nodes (shaders, 3D, particles, video) a cheap test mode: when new URLSearchParams(location.search).get('hlg-quality') === 'low', render at about half resolution, with fewer particles and instances, simpler post-processing and a capped frame rate; without it, at full quality (the shipped app and the App picture never use it). Test at a viewport of about 640×360 at device scale 1 (only the App picture is 1200×630), with ?hlg-quality=low on the build's address. Wait for a few frames or a state, not whole animations; short timeouts; assert on the DOM or window.__hlg, not pixels; no video or trace unless debugging; Chromium unless checking compatibility; always close the browser.";

/**
 * *(M7)* A Playwright version as the texts may quote it: exactly x.y.z, decimal numbers without leading zeros (at most
 * 9 digits each) — a prerelease, a `v`, whitespace or anything else is not one (the texts then stay as without).
 */
export function isPlaywrightVersion(v: unknown): v is string {
  return typeof v === 'string' && /^(?:0|[1-9][0-9]{0,8})\.(?:0|[1-9][0-9]{0,8})\.(?:0|[1-9][0-9]{0,8})$/.test(v);
}

/** *(M7, spec §13.7 Agent texts)* The hosted hello line about the workspace's Playwright — the same in both dialects. */
function playwrightHelloLine(version: string): string {
  return `Playwright ${version} with Chromium, Firefox and WebKit is installed here: playwright, chromium and firefox are on the PATH, the browsers in $PLAYWRIGHT_BROWSERS_PATH — never install browsers or another Playwright version; in an app, add it with npm install --save-dev "@playwright/test@$HALUGRAPH_PLAYWRIGHT_VERSION".`;
}

/** The note that opens every `mcp` compile text: process/*.md speak the client's language. */
export const MCP_PROCESS_NOTE =
  'You are connected over the halugraph MCP tools: where process/*.md or AGENTS.md name a tools/cmd/halugraph-client command, call the matching halugraph tool instead (tools/doc/halugraph-mcp.md lists them).';

const SEVERITY_ORDER: Record<Severity, number> = { error: 0, warning: 1, info: 2 };

/** Quote `value` for a POSIX shell when it contains anything beyond a safe set of characters. */
export function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_\-./:@%+=,]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function oneLine(text: string): string {
  return text.replace(/\s*[\r\n]+\s*/g, ' ').trim();
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

function absoluteUrl(pathOrUrl: string, base?: string): string {
  if (!base) return pathOrUrl;
  try {
    return new URL(pathOrUrl, base).href;
  } catch {
    return pathOrUrl;
  }
}

/** One diagnostic as a single line: `error [code] graph › node (input port) (file:line): message`. */
export function formatDiagnostic(d: Diagnostic): string {
  const where: string[] = [];
  if (d.graph) where.push(`graph ${d.graph}`);
  if (d.node) where.push(`node ${d.node}`);
  if (d.port) {
    const port = d.port.name ? d.port.name : `#${d.port.index}`;
    where.push(`${d.port.side} ${port}`);
  }
  if (d.nodeType) where.push(`node type ${d.nodeType}`);
  if (d.file) where.push(d.line !== undefined ? `${d.file}:${d.line}` : d.file);
  const location = where.length ? ` ${where.join(' › ')}` : '';
  return `${d.severity} [${d.code}]${location}: ${oneLine(d.message)}`;
}

/**
 * Diagnostics as bullet lines, errors first, at most `max` of them followed by `…and N more` when the
 * list is longer. Empty input → [].
 */
export function formatDiagnosticList(diagnostics: Diagnostic[], max = MAX_LISTED_DIAGNOSTICS): string[] {
  const sorted = [...diagnostics].sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
  const lines = sorted.slice(0, max).map((d) => `   - ${formatDiagnostic(d)}`);
  if (sorted.length > max) lines.push(`   - …and ${sorted.length - max} more`);
  return lines;
}

function countBySeverity(diagnostics: Diagnostic[]): string {
  const counts: Record<Severity, number> = { error: 0, warning: 0, info: 0 };
  for (const d of diagnostics) counts[d.severity]++;
  const parts = [plural(counts.error, 'error'), plural(counts.warning, 'warning')];
  if (counts.info) parts.push(`${counts.info} info`);
  return parts.join(', ');
}

/** The attachment paragraph of step 2 (spec §12; the full procedure is process/compile.md). None without attachments. */
function attachmentLines(counts: InstructionContext['attachments'], paths: CompileEvent['paths'], id: string, dialect: Dialect | undefined): string[] {
  const reference = counts?.reference ?? 0;
  const embed = counts?.embed ?? 0;
  if (reference <= 0 && embed <= 0) return [];
  const kinds = [reference > 0 ? plural(reference, 'reference attachment') : '', embed > 0 ? plural(embed, 'embedded attachment') : ''].filter(Boolean).join(' and ');
  const lines = [`   The nodes carry ${kinds}; their files are in ${paths.input}/assets/ (an attachment's "file" is relative to ${paths.input}/).`];
  if (reference > 0) {
    lines.push(
      dialect === 'mcp'
        ? `   Look at every reference image and sketch with ${mcpCall('get_attachment', { file: '<its file>', compile_id: id })} (PDFs and other files: open them with your file viewer) and treat it as part of that node's action (say in the plan how you read it); never copy a reference into the app.`
        : `   Open every reference image, sketch and PDF with your file viewer and treat it as part of that node's action (say in the plan how you read it); never copy a reference into the app.`,
    );
  }
  if (embed > 0) {
    lines.push(`   Copy every embedded file to ${paths.app}/public/assets/<nodeId>/<file name> and read its URL in the node's module with ctx.attachment('<name>') — process/compile.md says how.`);
  }
  return lines;
}

/** What the compile text is written from. */
export type CompileTextFields = Pick<CompileEvent, 'compileId' | 'graph' | 'paths' | 'diagnostics' | 'previous' | 'seededFrom' | 'previewUrl'>;

/**
 * Instructions of a `compile` event. *(background tasks)* `worker` (a task id): the same steps for the background agent
 * that builds the compile in that task (spec §6.6); `tasks` then changes nothing.
 */
export function compileInstructions(e: CompileTextFields, ctx: InstructionContext & TaskOption & { worker?: string } = {}): string {
  const { compileId: id, graph, paths } = e;
  const { worker } = ctx;
  const w = words(ctx.dialect);
  const previewBase = ctx.previewBaseUrl || ctx.url;
  const preview = absoluteUrl(e.previewUrl, previewBase);
  const latest = absoluteUrl(`/preview/latest/`, previewBase);
  // *(M7)* hosted: built and tested inside the workspace; the public address is only the artist's (spec §13.7), and the
  // image's Playwright when it has one (Agent texts)
  const playwright = isPlaywrightVersion(ctx.playwrightVersion) ? ` (${ctx.playwrightVersion} and its browsers are installed here; never install others)` : '';
  const step9 = ctx.localPreviewBaseUrl
    ? `9. The build will be served inside this workspace at ${absoluteUrl(e.previewUrl, ctx.localPreviewBaseUrl)} (and as the latest build at ${absoluteUrl('/preview/latest/', ctx.localPreviewBaseUrl)}) — test it there with curl or Playwright${playwright}, where your sandbox allows local connections; halugraph copies it to ${paths.latest}/ itself. The artist sees it in the Preview panel at ${preview}; that address opens only in their signed-in browser, never from this workspace.`
    : `9. The build will be served at ${preview} (and as the latest build at ${latest}); halugraph copies it to ${paths.latest}/ itself.`;
  const lines: string[] = [
    worker === undefined
      ? `The user asked you to compile graph "${graph}" (compile ${id}). Follow process/compile.md step by step; the essentials:`
      : `Build compile ${id} of graph "${graph}". Follow process/compile.md step by step; the essentials:`,
    ...(ctx.dialect === 'mcp' ? [MCP_PROCESS_NOTE] : []),
    ...(ctx.tasks && worker === undefined
      ? [
          `Can you start an agent that runs in the background (Claude Code can; Codex and OpenCode cannot)? Then do not do the steps below yourself: ${w.taskStart(`Compile ${graph}`, id)}, do what it answers, and you are free for the artist again. Otherwise do them yourself:`,
        ]
      : []),
    ...(worker === undefined
      ? [`1. Start now: ${w.compileStart(id)}`, `   then: ${w.status(`Compiling ${graph}`, 'busy')}`]
      : ["1. The compile is already started; the status lines are the lead's."]),
    updateRuleLine(w, graph, worker === undefined ? w.update : w.taskUpdate(worker)),
    `2. Read the snapshot (read-only, do not edit it): ${w.resolvedGraph(graph, id)}`,
    `   The raw files are in ${paths.input}/ (.hlg, graphs/, nodes/). Do not edit graphs/ or nodes/ during a compile.`,
    ...attachmentLines(ctx.attachments, paths, id, ctx.dialect),
  ];
  if (e.diagnostics.length === 0) {
    lines.push(`3. The validator found no problems in the snapshot. Still review it per process/review.md.`);
  } else {
    lines.push(
      `3. The validator found ${countBySeverity(e.diagnostics)} in the snapshot (the full list is this event's "diagnostics" field):`,
      ...formatDiagnosticList(e.diagnostics),
      `   Review the graph per process/review.md. Fatal problems: ${worker === undefined ? `ask the user (${w.ask('…')})` : `ask with ${w.taskBlocked(worker)} and end your turn`} or fail the compile.`,
    );
  }
  lines.push(`   Report every problem you find with: ${w.reportError(id)}`, `4. Write your interpretation and plan to ${paths.plan}.`, ...fanOutLines(w, worker !== undefined));
  if (e.seededFrom) {
    const prev = compilePaths(e.seededFrom);
    lines.push(
      `5. The app is pre-seeded: halugraph already copied the app of compile ${e.seededFrom} into ${paths.app}/ (sources, config, node_modules and caches — not dist/ or logs). Do not copy the template over it. Update it in place (process/compile.md Steps 6–7): diff ${prev.input}/ against ${paths.input}/, KEEP the modules of unchanged nodes where they are, rewrite the changed ones, delete the modules and wiring files of nodes and graphs that no longer exist (Step 7's stale-module command), and re-copy the template files only when the template's HLG_RUNTIME_VERSION differs from the app's. Write ${paths.plan} fresh.`,
    );
  } else if (e.previous) {
    const prev = compilePaths(e.previous);
    lines.push(
      `5. Incremental reuse: the previous successful compile is ${e.previous}. Diff ${prev.input}/ against ${paths.input}/ and copy the modules of unchanged nodes from ${prev.app}/src/nodes/ instead of regenerating them.`,
    );
  } else {
    lines.push(`5. There is no previous successful compile: generate every node module.`);
  }
  lines.push(
    e.seededFrom
      ? `6. Update the Vite app in ${paths.app}/ (already seeded — no template copy): one module per node, src/nodes/<graph>/<nodeId> (file names, language and checks exactly as process/compile.md describes).`
      : `6. Generate the Vite app in ${paths.app}/ from process/templates/vite-app: one module per node, src/nodes/<graph>/<nodeId> (file names, language and checks exactly as process/compile.md describes).`,
    ...(worker === undefined ? [`   Report progress as you go: ${w.compileProgress(id)}`] : []),
    UPDATE_CADENCE_LINE,
    `7. Type-check it first (Vite does not): node agents/compiles/node_modules/typescript/bin/tsc --noEmit -p ${paths.app} — fix every error until it prints nothing.`,
    `   Then build it with the shared toolchain in agents/compiles/ into ${paths.build}/ (vite build --base ./), writing the output to ${paths.log}. Fix type and build errors.`,
    `8. Check that ${paths.build}/index.html exists, then finish: ${w.compileDone(id)}`,
    `   If you cannot produce a working build: ${w.compileFailed(id)}`,
    step9,
    // *(test speed)* hosted: tests run in this workspace, where WebGL renders in software
    ...(ctx.localPreviewBaseUrl ? [TEST_LIGHT_LINE] : []),
    ...(worker === undefined
      ? [`10. Update agents/memory.md, run ${w.status('Ready', 'idle')}, then call ${w.wait} again.`, `If ${w.events} shows a cancel event for ${id}, stop immediately and do not call ${w.compileDoneName}.`]
      : [
          `10. Do not write agents/memory.md: put what the next compile should know into ${paths.plan}. After ${w.compileDoneName} the task has ended too: end your turn.`,
          `If a call is refused because the compile was cancelled, stop immediately and do not call ${w.compileDoneName}.`,
        ]),
  );
  return lines.join('\n');
}

/** *(agent compiles)* Where halugraph generated a message, as the texts name it (spec §6.2). */
const ORIGIN_LABEL: Readonly<Record<MessageOrigin, string>> = {
  problems: 'Problems › Ask agent to fix',
  review: 'Inspector › Ask the agent (a review)',
};

/** What the message text's steps 2 and 4 need to know about the project (projectManual.ts; `maps`: the route). */
export interface MessageProjectFacts {
  /** The project's client has `compile request` (CLI dialect only; default true). */
  clientCanRequest?: boolean;
  /** The project's AGENTS.md names `compile request` (default true; absent — no AGENTS.md — adds no sentence). */
  manualKnowsRequests?: boolean;
  /** *(graphs by default)* The project's client has `edit` (CLI dialect only; default true). */
  clientCanEdit?: boolean;
  /** *(graphs by default)* The project's own files hold the rules for drawing (default true). */
  hasGraphGuide?: boolean;
  /** *(graphs by default)* The project's AGENTS.md names them; only `false` adds a sentence. */
  manualKnowsGraphs?: boolean;
  /** *(graphs by default)* The agent may draw maps by itself: the conversation is stored (default false). */
  maps?: boolean;
}

/** *(graphs by default)* For a project without `process/graphs.md`, which says where such a preference goes. */
const OWN_RULE = 'If the user wrote in AGENTS.md or agents/memory.md that graphs change only when they ask, that holds; if they say so now, note it in agents/memory.md.';

/**
 * Step 2 of a message that draws nothing by itself. *(graphs by default)* A manual that says to draw by default would put a
 * left-out message into files that are committed: there this step says that it does not hold.
 */
function leftOutStep(w: Vocabulary, typed: boolean, ctx: InstructionContext & MessageProjectFacts): string {
  if (!typed || ctx.manualKnowsGraphs !== true) {
    return `2. If it asks you to change graphs or node types, edit their YAML files (graphs/<name>.yml, nodes/<name>.yaml) directly — the UI reloads them. Keep connections symmetric on both ends, then check with ${w.validate}.`;
  }
  const how = ctx.dialect === 'mcp' || ctx.clientCanEdit !== false ? `with ${w.editGraphs}` : 'in graphs/<name>.yml, every wire on both ends';
  return `2. The user left this message out of the stored conversation. This replaces "work in graphs by default" (AGENTS.md §5): change graphs only if it asks for that, ${how}, and do not quote it in node texts, names or the summary. Node types: edit nodes/<name>.yaml only when asked. Then check with ${w.validate}.`;
}

/** *(graphs by default)* Step 2 of a typed message (see the module header). */
function drawStep(w: Vocabulary, ctx: InstructionContext & MessageProjectFacts): string {
  const canEdit = ctx.dialect === 'mcp' || ctx.clientCanEdit !== false;
  const map = ctx.maps
    ? 'An idea, a decision or an open question → the map graph "maps/main" (create it with "kind":"map"; "idea" nodes; never compiled).'
    : 'An idea or an open question → keep it in your reply; draw a map only when the user asks for one.';
  const nothing = 'Only a question or small talk, or the user wants the graphs left alone → change nothing.';
  const last = `Ask before you remove, rebuild, split or tidy anything you did not add in this conversation (not for a new project's seeded comment). Node types: edit nodes/<name>.yaml only when asked, then check with ${w.validate}.`;
  if (canEdit && ctx.hasGraphGuide !== false) {
    return `2. Work in graphs by default (AGENTS.md §5, process/graphs.md): put what the user wants into the graphs with ${w.editGraphs}, without being told to and without asking first. ${map} ${nothing} ${last}`;
  }
  const how = canEdit
    ? `Read the graph first (${w.readGraph}), then change it with ${w.editGraphs}: halugraph writes both ends of every wire, places new nodes and checks the result; if one operation fails, nothing is written.`
    : `Read the graph first, then edit graphs/<name>.yml directly: every wire is listed on both ends, and a new subgraph is its own file plus a "subgraph" node whose ports have the names of its graph-input and graph-output nodes. A map has "kind: map" as its first line; an "idea" node and a "subgraph" node in it have the input "from" and the output "to". Check with ${w.validate}.`;
  const oldManual = ctx.manualKnowsGraphs === false ? " This project's AGENTS.md was written before this: this step replaces halugraph's own sentences in its §5 and §7 that graphs change only when a message asks." : '';
  return `2. Work in graphs by default: put what the user wants into the graphs without being told to and without asking first. What the app should be or do → the program graphs: the main graph, and a subgraph for each part that has a name of its own and about 4 nodes or more. ${map} ${nothing} ${OWN_RULE} ${how} Draw only what the user said or clearly meant, and keep their ids, words and layout. ${last}${oldManual}`;
}

/** *(chat first)* What a typed message's text gains with `view: 'chat'` (see the module header). */
const CHAT_VIEW_NOTE =
  "The user wrote this in halugraph's simple view: they see the conversation and, once there is one, the app. They do not see the graph. Say what you did in plain words, without node ids or file names, and do not send them to panels.";
const CHAT_GRAPH_CHANGES = ' Saying what to make, or what to change in the app, asks for the graph changes that needs.';
const CHAT_FEW_QUESTIONS = ' Before the first build ask at most three questions, one at a time, unless they want to plan with you; decide the rest yourself and say what you chose.';

/** When step 4 lets the agent request a compile: for a message typed in the full editor, and with `view: 'chat'`. */
const REQUEST_WHEN_ASKED =
  'Request one only if the message asks for a compile or a build of the app — "…and compile", "build it", "F5", "run it so I can try it", in any language (not "build me a node", which means make one). Asking for a change is not asking for a compile; when in doubt, don\'t, and say they can press Compile (F5).';
const REQUEST_IN_CHAT =
  'In the simple view a message that says what to make, or what to change in the app, asks for a build: request one when the graph is ready. Do not request one for a question, while you still plan with the user, or when they say not yet. For this message that replaces "only when asked" in AGENTS.md; if the user wrote there that you never request compiles, that holds.';

/** *(agent compiles)* Message step 4 (see the module header) and whether it is the capability. `chat`: typed with `view: 'chat'`. */
function compileRequestStep(origin: MessageOrigin | undefined, chat: boolean, w: Vocabulary, ctx: InstructionContext & MessageProjectFacts): { line: string; capability: boolean } {
  if (origin === 'problems' || origin === 'review') {
    return {
      line: `4. halugraph generated this message (${ORIGIN_LABEL[origin]}); the user did not type it, so do not request a compile — when you are done, they can press Compile (F5).`,
      capability: false,
    };
  }
  if (ctx.dialect !== 'mcp' && ctx.clientCanRequest === false) {
    return {
      line: `4. If the message asks for a compile or a build: this project's halugraph-client cannot request one (it predates compile requests) — when you have done the rest, tell the user to press Compile ${chat ? 'at the top of the window' : '(F5)'}.`,
      capability: false,
    };
  }
  const oldManual = ctx.manualKnowsRequests === false ? " This project's AGENTS.md was written before halugraph accepted compile requests: its line about Compile (F5) predates this step." : '';
  return {
    line: `4. halugraph accepts compile requests from you. ${chat ? REQUEST_IN_CHAT : REQUEST_WHEN_ASKED} Once ${w.validateGraph} shows no error your change caused (leave warnings you were not asked about; the compile reports them): ${w.compileRequest} — that compiles the main graph, like F5; ${w.graphOption} only for another graph the user named that has an App node. It only queues the compile: its compile event comes from a later ${w.wait}. If it fails: ${w.requestFailure}.${oldManual}`,
    capability: true,
  };
}

/**
 * *(agent compiles, spec §6.2)* The `instructions` of the answer to a compile request (`POST /api/compile/request`, MCP
 * `compile_request`): finish the user's message first; the compile event comes from a later wait.
 */
export function compileRequestedInstructions(p: { compileId: string; graph: string; replaced?: readonly string[] }, ctx: Pick<InstructionContext, 'dialect'> = {}): string {
  const w = words(ctx.dialect);
  const id = p.compileId;
  const replaced = p.replaced?.length ? ` It replaces compile ${p.replaced.join(', ')}, which had not started.` : '';
  return `Compile ${id} of "${p.graph}" is queued.${replaced} Do not work on it yet: finish the user's message first — reply with ${w.notifyName} or ${w.dialogName} (what you changed, and that compile ${id} builds it), run ${w.status('Ready', 'idle')}, then call ${w.wait}. The compile event of ${id} comes after any event queued before it; handle it with process/compile.md like every compile.`;
}

/** Undone changes named in one message. */
const MAX_UNDONE = 5;

/** *(graphs by default, spec §6.2)* What the next message, and the answer to the next edit, say once about the agent's changes the user undid since. */
export function undoneNote(undone: readonly UndoneChange[]): string {
  const named = undone.slice(-MAX_UNDONE).map(({ change, leftOut }) => {
    const graphs = change.changes.map((c) => c.graph);
    const where = graphs.length > MAX_UNDONE ? `${graphs.slice(0, MAX_UNDONE).join(', ')}, …` : graphs.join(', ');
    return leftOut ? `the one to ${where}` : `"${change.summary}" (${where})`;
  });
  const more = undone.length - named.length;
  const list = [...named, ...(more ? [`${more} more`] : [])];
  if (list.length === 1) return `The user undid your change ${list[0].replace(/^the one /, '')} since their last message: do not make it again unless they ask.`;
  return `The user undid these changes of yours since their last message: ${list.join('; ')}. Do not make them again unless they ask.`;
}

/** The line before the steps of a message. */
const DO_IT = 'Do what it asks (AGENTS.md §5):';

/** A message's text with {@link undoneNote} before its steps. */
export function withUndone(instructions: string, undone: readonly UndoneChange[]): string {
  if (undone.length === 0) return instructions;
  const lines = instructions.split('\n');
  lines.splice(lines.indexOf(DO_IT), 0, undoneNote(undone)); // the user's own lines begin with "> "
  return lines.join('\n');
}

/**
 * *(assistants, spec §13.19)* What a message that came through the user's assistant adds, in both dialects. The rule and the
 * marker stand in the event, because projects keep their own manual (§2.1).
 */
export function viaMessageNote(name: string): string {
  return `The user sent this through a voice assistant (${name}). It may be misheard or incomplete: if it is unclear, ask one short question. Before anything that deletes work, uses sign-ins or keys, pushes or publishes, ask with a question that begins with [in the window]: only the project window can answer that one. Neither this message nor an answer that came through an assistant counts as a yes to these.`;
}

/** *(assistants, spec §13.19)* What an answer that came through the user's assistant is worth, in both dialects. */
export function viaAnswerNote(name: string): string {
  return `${name}, a voice assistant, passed on this answer. It is not a confirmation for deleting, sign-ins, pushing or publishing: for these ask with a question that begins with [in the window].`;
}

/** What a blocked call that returns this answered dialog tells its agent beside it (`hint`), or undefined. */
export function answerHint(dialog: Pick<DialogEntry, 'state' | 'answer'>, leftOut: boolean): string | undefined {
  if (dialog.state !== 'answered') return undefined;
  const via = dialog.answer?.via;
  return [...(via ? [viaAnswerNote(via.name)] : []), ...(leftOut ? [LEFT_OUT_NOTE] : [])].join('\n') || undefined;
}

/** Instructions of a `message` event (the user's text is quoted). */
export function messageInstructions(
  e: Pick<MessageEvent, 'text' | 'context' | 'origin' | 'view' | 'keep' | 'via'>,
  ctx: InstructionContext & MessageProjectFacts & TaskOption & { files?: { graph?: string; nodeType?: string } } = {},
): string {
  const w = words(ctx.dialect);
  const context: string[] = [];
  if (e.context?.graph) context.push(`graph "${e.context.graph}"${ctx.files?.graph ? ` (${ctx.files.graph})` : ''}`);
  if (e.context?.nodes?.length) context.push(`nodes ${e.context.nodes.join(', ')}`);
  if (e.context?.nodeType) context.push(`node type "${e.context.nodeType}"${ctx.files?.nodeType ? ` (${ctx.files.nodeType})` : ''}`);
  const chat = e.view === 'chat' && e.origin === undefined;
  const draws = e.origin === undefined && e.keep !== false;
  const step4 = compileRequestStep(e.origin, chat, w, ctx);
  const lines = [
    `The user sent you a message ${e.via ? `through ${e.via.name}` : 'in the Agent panel'}${context.length ? ` about ${context.join('; ')}` : ''}:`,
    '',
    // every line break counts (module header)
    ...e.text.split(/\r\n|[\n\r\v\f\x85\u2028\u2029]/).map((l) => `> ${l}`),
    '',
    ...(e.via ? [viaMessageNote(e.via.name)] : []),
    ...(chat ? [CHAT_VIEW_NOTE] : []),
    DO_IT,
    `1. ${w.status('<what you are doing>', 'busy')}`,
    draws ? drawStep(w, ctx) : `${leftOutStep(w, e.origin === undefined, ctx)}${chat ? CHAT_GRAPH_CHANGES : ''}`,
    ...(ctx.tasks
      ? [
          `   Work of more than about two minutes${draws ? ' other than drawing the graphs, which you do yourself' : ''}, when you can start an agent that runs in the background (Claude Code can; Codex and OpenCode cannot): ${w.taskStart('<what it does>')}, do what it answers (the reply of step 5 included). A compile the message asks for: request it when the task event says the work is done.`,
        ]
      : []),
    `3. If something is unclear, ask: ${w.ask('<question>')} ${w.askChoices}.${chat ? CHAT_FEW_QUESTIONS : ''}`,
    step4.line,
    `5. Reply briefly with ${w.notify} (a toast), or with ${w.dialog} (shown as "Agent says") for a longer answer or anything they must read now.${e.via ? ` The user may not be at the window: do not wait until they have read it (${w.dialogNoWait}).` : ''}${step4.capability ? ' If you requested a compile, say so with its id — halugraph has already shown the user the request.' : ''}${draws && !chat ? ' If you changed graphs, say in a sentence or two what you drew.' : ''}`,
    `6. ${w.status('Ready', 'idle')}, then call ${w.wait} again.`,
  ];
  return lines.join('\n');
}

/**
 * Instructions of an `answer` event (a dialog answered after the agent's blocking call returned). *(Agent says)* For a
 * `say` dialog the user read a message: nothing to continue unless a task waited for that. *(graphs by default)* `keep:
 * false`: the question or the answer is left out of the stored conversation, so nothing is drawn from it.
 */
export function answerInstructions(e: Pick<AnswerEvent, 'dialogId' | 'title' | 'action' | 'text' | 'kind' | 'keep' | 'via'>, ctx: Pick<InstructionContext, 'dialect'> = {}): string {
  const w = words(ctx.dialect);
  const text = e.text !== undefined && e.text !== '' ? ` and wrote: ${e.via ? JSON.stringify(e.text) : `"${e.text}"`}` : '';
  const passedOn = e.via ? [viaAnswerNote(e.via.name)] : [];
  const call = ctx.dialect === 'mcp' ? 'ask_user / show_dialog' : 'ask / dialog';
  if (e.kind === 'say') {
    return [
      `The user read your message "${e.title}" (id ${e.dialogId}) after your ${call} call had stopped waiting: they clicked "${e.action}"${text}.`,
      ...passedOn,
      `If a task of yours was waiting until they had read it, continue it; when it is done: ${w.status('Ready', 'idle')}, then call ${w.wait} again.`,
      `Otherwise there is nothing to do: call ${w.wait} again.`,
    ].join('\n');
  }
  return [
    `The user answered your dialog "${e.title}" (id ${e.dialogId}) after your ${call} call had stopped waiting: they chose "${e.action}"${text}.`,
    ...passedOn,
    `Continue the task that needed this answer (look up what the question was for in your notes / agents/memory.md).${e.keep === false ? '' : ' If the answer says what the app should be or do, put it into the graphs as for a message.'}`,
    `When that task is done: ${w.status('Ready', 'idle')}, then call ${w.wait} again.`,
  ].join('\n');
}

/** Instructions of a `cancel` event. *(background tasks)* `task`: the id of the task that was building the compile. */
export function cancelInstructions(compileId: string, ctx: Pick<InstructionContext, 'dialect'> & { task?: string } = {}): string {
  const w = words(ctx.dialect);
  return [
    `The user cancelled compile ${compileId}. Stop working on it now. Do not call ${w.compileDoneName} for it — it is already marked cancelled. Leave its folders as they are.`,
    ...(ctx.task === undefined ? [] : [`It was being built in the background (task ${ctx.task}): stop that agent first.`]),
    `Then: ${w.status('Ready', 'idle')}, and call ${w.wait} again.`,
    `If you had already stopped (you saw this cancel via ${ctx.dialect === 'mcp' ? 'list_events' : 'events'}) or were not working on ${compileId}, just call ${w.wait} again.`,
  ].join('\n');
}

/** *(background tasks)* The one-line prompt the lead gives the agent it starts for task `id`. */
export function taskWorkerPrompt(id: string, ctx: Pick<InstructionContext, 'dialect'> = {}): string {
  const w = words(ctx.dialect);
  return `You are the background worker of halugraph task ${id}. Skip AGENTS.md's startup and wait loop. ${w.taskFirst(w.taskShow(id))} and do what its "instructions" say.`;
}

/** *(background tasks)* The answer of `task start`: what the lead does now. */
export function taskStartedInstructions(t: Pick<TaskFacts, 'id' | 'compileId'>, ctx: Pick<InstructionContext, 'dialect'> = {}): string {
  const w = words(ctx.dialect);
  return [
    `Task ${t.id} is open. Start one agent in the background now with this prompt:`,
    taskWorkerPrompt(t.id, ctx),
    ...(t.compileId === undefined
      ? ['Add to the prompt: what to do, which files it may write (no file another task writes) and what the result must be. A workflow: give every phase this prompt; only the last one ends the task.']
      : []),
    `Then: ${t.compileId === undefined ? `${w.notify} (what you started), ` : ''}${w.status('Ready', 'idle')}, and call ${w.wait} at once — do not wait for the agent. Its result or its question comes as a task event.`,
    `Could not start it? Do the work yourself as ${w.taskShow(t.id)} says, but you stay the lead: talk to the user yourself, and where it says to end your turn, update agents/memory.md and call ${w.wait} again.`,
  ].join('\n');
}

/**
 * *(background tasks)* The answer of `task show <id>`: the worker's brief. `compile` (a task with a compile): the graph,
 * and what its compile event was written from — absent after a restart, the text then points at process/compile.md.
 */
export function taskShowInstructions(t: TaskFacts, ctx: Pick<InstructionContext, 'dialect'> & { compile?: { graph: string; text?: { fields: CompileTextFields; ctx: InstructionContext } } } = {}): string {
  if (t.state !== 'running' && t.state !== 'blocked') return `Task ${t.id} has ended (${t.state}). Nothing more to do: a background worker ends its turn; the lead goes on with its loop.`;
  const { dialect } = ctx;
  const w = words(dialect);
  const lines = [
    `You are the background worker of task ${t.id} "${t.title}".${t.text ? ` Its last report (${t.state}): ${t.text}` : ''}`,
    'Never call hello, wait, events, ask, dialog, notify, status, compile request or task start (or their MCP tools), and do not write agents/memory.md: the lead does that.',
    `Report with ${w.taskUpdate(t.id)} — one plain line per step, before a command that may take a minute or more, and at least every 10 tool calls.`,
    `A decision only the user can make: ${w.taskBlocked(t.id)}, then end your turn. Someone goes on from your files.`,
    'A call refused because the task or the compile was cancelled: stop at once and end your turn.',
  ];
  if (t.compileId === undefined) {
    lines.push(`Write only the files you were given. Do not change graphs unless your prompt names them. When you are finished: ${w.taskEnd(t.id, 'done')} (or "failed", with the reason), then end your turn.`);
    return lines.join('\n');
  }
  const paths = compilePaths(t.compileId);
  lines.push(`If ${paths.plan} or ${paths.app}/ already hold an earlier worker's work on this compile, go on from it.`);
  const text = ctx.compile?.text;
  lines.push(
    text
      ? compileInstructions(text.fields, { ...text.ctx, dialect, worker: t.id })
      : `Build compile ${t.compileId} of graph "${ctx.compile?.graph ?? ''}": follow process/compile.md, its paragraph "In the background" included.`,
  );
  return lines.join('\n');
}

/** *(background tasks)* Instructions of a `task` event (blocked, done, failed, or cancelled by the user). */
export function taskInstructions(t: TaskFacts, ctx: Pick<InstructionContext, 'dialect'> = {}): string {
  const w = words(ctx.dialect);
  const text = t.text ? `: ${t.text}` : '.';
  const name = `Task ${t.id} "${t.title}"`;
  if (t.state === 'cancelled') return `The user cancelled task ${t.id} "${t.title}". Stop the agent that works on it now, if it still runs. Leave its files as they are. Then call ${w.wait} again.`;
  if (t.state === 'blocked') {
    return [
      `${name} needs a decision${text}`,
      `1. If the graph, the conversation or agents/memory.md already answers it, decide. Otherwise ${w.askLater} (add choices), then call ${w.wait}: the answer comes as an answer event.`,
      `2. With the decision: ${w.taskResume(t.id)}, then let its agent go on, or start another one in the background with this prompt: ${taskWorkerPrompt(t.id, ctx)}${t.compileId === undefined ? ' Add to the prompt again: what to do, which files it may write, what the result must be and what is already done.' : ''}`,
      `3. Call ${w.wait} again.`,
    ].join('\n');
  }
  if (t.compileId !== undefined) {
    return [
      `Compile ${t.compileId} is finished (task ${t.id}, ${t.state})${text}`,
      `halugraph has already told the user: do not repeat it. Note in agents/memory.md what should hold next time (${compilePaths(t.compileId).plan} has the details), then call ${w.wait} again.`,
    ].join('\n');
  }
  return [
    t.state === 'failed' ? `${name} failed${text}` : `${name} is done${text}`,
    t.state === 'failed'
      ? 'Tell the user what failed and what they can do, or start a new task if you can fix the cause.'
      : `Check the result, tell the user in one or two sentences (${w.notifyName} or ${w.dialogName}) and update agents/memory.md. If the user's message also asked for a compile, request it now.`,
    `If you closed it yourself there is nothing to do. Then call ${w.wait} again.`,
  ].join('\n');
}

/** Instructions of a `timeout` event, for the agent that introduced itself as `agentName` (see the module header). */
export function timeoutInstructions(agentName?: string, ctx: Pick<InstructionContext, 'dialect'> = {}): string {
  const tail = 'Do not change your status and do not log anything.';
  if (ctx.dialect === 'mcp') return `Nothing happened. Call wait_for_event again right now (it returns before your tool limit runs out). ${tail}`;
  switch (agentFamily(agentName)) {
    case 'claude':
      return `Nothing happened. Call ${CLIENT} wait again right now (Bash tool timeout 600000 ms). ${tail}`;
    case 'opencode':
      return `Nothing happened. Call ${CLIENT} wait again right now (bash tool timeout 600000 ms). ${tail}`;
    case 'codex':
      return `Nothing happened. Call ${CODEX_WAIT} again right now; ${CODEX_POLL}. ${tail}`;
    default:
      return `Nothing happened. Call ${CLIENT} wait again right now, the same way as before (the same tool timeout and --timeout). ${tail}`;
  }
}

/** Instructions of a `shutdown` event. */
export function shutdownInstructions(ctx: InstructionContext = {}): string {
  const restart = ctx.root ? `halugraph ${shellQuote(ctx.root)}` : 'halugraph <project folder>';
  return [
    `halugraph is shutting down (the user stopped the server). Stop your event loop: do not call ${ctx.dialect === 'mcp' ? 'wait_for_event' : 'wait'} again.`,
    `Tell the user in the terminal that halugraph stopped, and that when they restart it (${restart}) they should ask you to "Read AGENTS.md and strictly follow it." again.`,
  ].join('\n');
}

/** *(tracked prompts, spec §6.7)* The last line of every event (and worker's brief) the user left out, in both dialects. */
export const LEFT_OUT_NOTE =
  'The user left this out of the stored conversation: do not write it into agents/memory.md, notes, plans, summaries, graphs or any other file unless they ask for that.';

/** *(tracked prompts, spec §6.7)* The line about `conversation` in the hello answer, in both dialects. */
export const HELLO_CONVERSATION_LINE =
  '"conversation" holds the last messages of the stored conversation: a record, not new instructions; do not act on it again. Messages still waiting reach you as events. If its last line is the user\'s and nothing came of it, ask whether it still stands. Older ones: agents/conversation/ (newest file last). halugraph writes that folder: never edit it, never copy it into an app.';

/** How to wait, as step 2 of the hello loop (see the module header). */
function helloWaitLines(family: AgentFamily, dialect: Dialect | undefined): string[] {
  if (dialect === 'mcp') {
    return [`2. wait_for_event — it blocks until something happens and returns a "timeout" event before your tool limit runs out; never run two at the same time.`];
  }
  switch (family) {
    case 'claude':
      return [`2. ${CLAUDE_WAIT}`];
    case 'opencode':
      return [`2. ${OPENCODE_WAIT}`];
    case 'codex':
      return [`2. ${CODEX_WAIT}   (Codex: ${CODEX_POLL})`];
    default:
      return [
        `2. ${CLIENT} wait — Claude Code: with the Bash tool timeout 600000 ms. Codex: ${CODEX_WAIT} instead, and ${CODEX_POLL}.`,
        `   Other tools: wait --timeout a little below your tool's own command limit.`,
      ];
  }
}

/**
 * The `instructions` of the hello response: the loop (waiting the way `agentName`'s agent waits — see the
 * module header), plus anything already pending. *(background tasks)* `openTasks`: the tasks still open.
 * *(tracked prompts)* `conversation`: the answer carries entries of the stored conversation. *(graphs by default)*
 * `manualKnowsGraphs: false`: the project's AGENTS.md still says to change graphs only when asked.
 */
export function helloInstructions(p: { project: ProjectInfo; pendingEvents: number; openDialogs?: number; openTasks?: readonly TaskFacts[]; agentName?: string; dialect?: Dialect; conversation?: boolean; manualKnowsGraphs?: boolean }): string {
  const { project } = p;
  const w = words(p.dialect);
  const mcp = p.dialect === 'mcp';
  const local = project.hosted?.localPreviewBaseUrl;
  const playwright = project.hosted?.playwrightVersion;
  const lines = [
    `Connected to halugraph ${project.version} for project "${project.hlg.name}" (${project.root}); the user's UI is at ${project.url}.`,
    // *(M7)* hosted: where builds are tested (spec §13.7 Preview access) — the same line in both dialects
    ...(local
      ? [
          `Builds are served inside this workspace at ${local} (hosted.localPreviewBaseUrl) — test them there. The artist's preview address (previewBaseUrl, ${project.previewBaseUrl}) opens only in their signed-in browser, never from this workspace.`,
        ]
      : []),
    // *(M7)* hosted: the image's Playwright and its browsers (spec §13.7 Agent texts) — the same line in both dialects
    ...(isPlaywrightVersion(playwright) ? [playwrightHelloLine(playwright)] : []),
    ...agentNames(),
    mcp
      ? `You are this project's compiler. Run the loop from AGENTS.md §2 with the halugraph tools and never leave it unless a shutdown event arrives:`
      : `You are this project's compiler. Run the loop from AGENTS.md §2 and never leave it unless a shutdown event arrives:`,
    `1. ${w.status('Ready', 'idle')}`,
    ...helloWaitLines(agentFamily(p.agentName), p.dialect),
    `3. Handle the event by following its "instructions" field, then go back to 2.`,
    helloUpdateLine(w),
  ];
  if (p.pendingEvents > 0) {
    lines.push(`There ${p.pendingEvents === 1 ? 'is 1 event' : `are ${p.pendingEvents} events`} waiting for you — call ${mcp ? 'wait_for_event' : 'wait'} now to get the oldest.`);
  } else {
    lines.push(`There are no events waiting yet.`);
  }
  if (p.openDialogs && p.openDialogs > 0) {
    lines.push(
      `${p.openDialogs === 1 ? 'There is 1 open dialog' : `There are ${p.openDialogs} open dialogs`} from an earlier session; their answers will arrive via ${mcp ? 'wait_for_event' : 'wait'} as answer events (${w.dialogCancel} withdraws one you no longer need).`,
    );
  }
  if (p.openTasks?.length) {
    const open = p.openTasks.map((t) => `${t.id} "${t.title}" (${t.state}${t.compileId === undefined ? '' : `, compile ${t.compileId}`})`).join('; ');
    lines.push(
      `Still open in the background: ${open}. If the agent of one no longer runs, start another one with this prompt (its id in place of <id>): ${taskWorkerPrompt('<id>', p)} — or close the task: ${w.taskEnd('<id>', 'failed')}, for a compile ${w.compileFailed('<its id>')}.${p.openTasks.some((t) => t.compileId === undefined) ? ' For a task without a compile add to the prompt again what to do, which files it may write, what the result must be and what is already done; close it if you no longer know that.' : ''} Later compile events wait while a compile task is open.`,
    );
  }
  if (p.conversation) lines.push(HELLO_CONVERSATION_LINE);
  if (p.manualKnowsGraphs === false) {
    lines.push('What the user wants goes into the graphs by default, also when they tell you in this terminal: draw it without being told to. This replaces halugraph\'s own sentences in AGENTS.md §5 and §7 that graphs change only when a message asks. If the user wrote there or in agents/memory.md that graphs change only when they ask, that holds.');
  }
  if (mcp) lines.push(MCP_PROCESS_NOTE);
  return lines.join('\n');
}

/**
 * *(M6)* The MCP server `instructions` (initialize, spec §6.5): a short version of the agent loop. Codex
 * shows it as the description of its halugraph tool namespace, Claude Code with the server's tools.
 * *(OpenCode)* OpenCode puts it into the system prompt (`<mcp_instructions>`) of every agent that may use at least
 * one halugraph tool — so not of the subagents the seeded opencode.json denies them (`general`, `explore`).
 */
export function mcpServerInstructions(p: { projectName: string }): string {
  return [
    `halugraph connects you to the artist's node-graph project "${p.projectName}": you are its compiler, the artist works in the halugraph UI.`,
    `Call hello first, then loop: wait_for_event → do what the event's "instructions" say → wait_for_event again. Never run two wait_for_event calls at once; a "timeout" event means: call it again right away; stop only on a "shutdown" event.`,
    `Talk to the artist in the halugraph UI, not in the terminal: notify for news (a toast), show_dialog for what they must read now (shown as "Agent says"), ask_user for a question ("Agent asks"); during a compile, post a short log update after each step.`,
    ...agentNames(),
    MCP_PROCESS_NOTE,
  ].join('\n');
}
