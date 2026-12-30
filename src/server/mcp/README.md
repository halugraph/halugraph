# src/server/mcp — the MCP transport (M6, spec §6.5)

The agent protocol (§6) offered over the **Model Context Protocol**: a second adapter over the same
`AgentBridge`, `ProjectStore`, `CompileManager` and `AgentOps` (http.ts) as the HTTP API. The python client
and the HTTP routes stay as they are; they are the reference and the fallback.

```
Claude Code / Codex / OpenCode ──stdio──> node tools/cmd/halugraph-mcp.mjs (the project's relay, a byte pipe)
                                   │  GET /mcp  Connection: Upgrade, Upgrade: halugraph-mcp
                                   ▼  (agent socket / named pipe, else TCP with the §5.3 checks)
                    endpoint.ts ── 101 ──> session.ts ── framing.ts ── protocol.ts ── tools / resources / prompts
                                                                                         │
                                                    AgentBridge · ProjectStore · CompileManager · AgentOps
```

No MCP SDK at runtime: the core is hand-rolled (a few hundred lines, zero dependencies).
`@modelcontextprotocol/client` (a pinned devDependency) is the conformance driver of the tests only — never
import it from product code.

## Modules

| file | what |
|---|---|
| `framing.ts` | `LineDecoder` — one JSON-RPC message per line: split on byte 0x0A (safe inside UTF-8), decode whole lines (no `setEncoding` on upgraded sockets), `\r` tolerated, blank lines skipped, a byte limit per line (`MAX_LINE_BYTES` = 11 MB: the HTTP 10 MB body limit + the envelope) — an oversized line is discarded without buffering it and reported once with the id peeked from its start (`peekRequestId`); `encodeLine` |
| `schema.ts` | the JSON-Schema subset of the tools' `inputSchema`s and `checkArguments` (required, `additionalProperties:false`, string / number / integer / boolean / string-array, `enum`, `minLength` — blank counts as empty —, `minimum` / `maximum`, `minItems`; own properties only) → the -32602 message |
| `protocol.ts` | `createMcpConnection(options)` — the transport-independent core (see below) |
| `waitCaps.ts` | `waitCapSeconds(clientName, env)` — the per-client cap of blocking calls (its header holds the spec's table, a test compares them); `parseRelayEnv` — the `x-halugraph-mcp-env` header (untrusted: ≤ 1 KB, known keys, short scalars) |
| `tools.ts` | `halugraphTools(services, session)` — the 30 tools (*(graphs by default)* + `edit_graphs`: `AgentOps.editGraphs` with the arguments as they are; the schema only checks that each operation is an object; `note` in its answer = what the user undid; *(background tasks)* + `task_start`, `task_update`, `task_show`: `AgentOps.taskStart` / `taskUpdate` / `taskShow`; *(agent compiles)* + `compile_request`: `AgentOps.requestCompile` with the session's consumer, the MCP dialect, the route's refusals as `isError`; `ToolSession.consumer` goes with `wait_for_event`, `hello`, the dialogs of `ask_user` / `show_dialog`, `compile_start` / `compile_progress`); `awaitWaiter` (blocking with progress, cancel, supersede, requeue), the connection's one blocked call (`claimBlocking`), result helpers |
| `resources.ts` | `halugraphResources(services)`, `parseResourceUri` and the URI builders |
| `prompts.ts` | `halugraphPrompts(services)` — `compile`, `review`; *(OpenCode)* `isPromptPlaceholder` — an argument `$1`, `$2`, … is filled in by the client later |
| `session.ts` | `McpSession` — one upgraded socket ↔ framing ↔ core; presence hold; close = cancel all; shutdown; *(agent compiles)* `consumer` = `mcp:<n>` (unique in the process): its own turn in the bridge, forgotten when the connection ends |
| `endpoint.ts` | `createMcpHub` — the `/mcp` upgrade handler (`attach(server, 'tcp' \| 'socket')`), the sessions, resource change notifications, server log forwarding, `close()` |
| `testTransport.ts` | test-only: `UpgradeTransport` (an SDK `Transport` over the upgrade, what the relay does) and `openUpgrade` (raw upgrade, for security tests) |

## The protocol core (`protocol.ts`)

* **JSON-RPC 2.0**: string / number ids echoed exactly; notifications never answered; batches answered with
  an array (an empty batch, or one of more than `MAX_BATCH` = 256 messages → one -32600, nothing of it runs);
  responses from the client ignored (we send no requests). A JSON bomb (millions of nested brackets — V8
  parses them, but `JSON.stringify` of one would throw) never reaches a serializer: only ids, strings and
  numbers of a request are ever echoed.
* **Errors**: -32700 parse · -32600 invalid request (also: a known method but `ping` before `initialize` — an
  unknown one is -32601 —, a second `initialize`, a
  duplicate id in flight, a line over the limit, more than 256 requests in flight) · -32601 unknown method —
  also `server/discover`, so a 2026-era client falls back to `initialize` · -32602 bad params, bad tool
  arguments (with the reason: `Invalid arguments for notify: "level" must be one of: …`), unknown tool /
  prompt, a cursor (no pagination), a foreign resource URI · -32603 internal · -32002 resource not found
  (with `data.uri`; the 2.x SDK reads it as `ResourceNotFoundError`).
* **Lifecycle**: `initialize` negotiates `MCP_PROTOCOL_VERSIONS` (`2025-11-25`, `2025-06-18`, `2025-03-26`,
  `2024-11-05`): the client's version when listed, else `2025-11-25` — never a 2026-era version. Before it,
  only `ping`. After it, requests are served even before `notifications/initialized`. A cancel of
  `initialize` is ignored (MCP forbids it).
* **Capabilities**: `tools {listChanged}`, `resources {subscribe, listChanged}`, `prompts {listChanged}`,
  `logging {}`; `serverInfo {name: "halugraph", version, title}`; `instructions` — instructions.ts
  `mcpServerInstructions` (the loop, < 1 KB; Codex shows it as its tool namespace's description).
* **Tools**: `tools/list` (definitions without handlers), `tools/call` (arguments checked first; a
  handler's `McpError` → that error; any other exception → `toolError`, an `isError` result).
* **Progress** (`ctx.progress`): only with a `progressToken`, only increasing, only while the request is open.
* **Cancellation**: `notifications/cancelled` aborts `ctx.signal`; nothing is sent for that request
  afterwards. `close()` (the connection ended) aborts everything in flight with reason `connection closed`.
  A cancel for a request that is already answered (or unknown) is ignored — *(OpenCode)* OpenCode sends one
  ~0.3 s after **every** completed call (its step's abort signal); it must never re-queue an event, turn a
  delivered answer into an `answer` event or touch the next call (session.test.ts, relay.test.ts).
* **Undeliverable results**: a result computed but not delivered (cancelled / closed after the handler
  finished, or `write` returned `false`) runs the handler's `ctx.onDropped` callbacks — that is how
  `wait_for_event` puts an event back and how a dialog answer becomes an `answer` event (never lost).
* **Resources**: list, templates, read, subscribe / unsubscribe (at most `MAX_SUBSCRIPTIONS` = 1024 per
  connection → -32602; every change is matched against them); `resourceUpdated(uri)` notifies subscribed
  URIs only; `listChanged(kind)`. **Prompts**: list, get (unknown / non-string / missing required arguments
  → -32602; empty strings count as not given). **Logging**: `logging/setLevel`; `log()` sends
  `notifications/message` at or above the client's level — nothing before it set one.

## Tools (`tools.ts`)

1:1 with the client's commands (§6.1); arguments are the client's options in `snake_case`. Every result has
`structuredContent` (an object — lists wrapped) **plus** its compact JSON text copy: Claude Code shows the
model only `structuredContent`. Errors the agent should read are `isError` results
`{error, hint, status}` (a StoreError's status and hint); unexpected exceptions are
`{error: "internal error: …", hint}` and logged. Verified against real Claude Code 2.1.286 (a mock model,
review 2026-10-01): every tool's result, `isError` with `structuredContent` (the model reads the JSON — no
output-schema check on errors), the image of `get_attachment` (+ its facts).
**An answered dialog's `hint`** (`ask_user`, `show_dialog`, `dialog_wait`) is `bridge.answerHint(dialog)`: left out of the stored conversation, or
*(assistants, spec §13.19)* passed on by the user's assistant. A question that begins with `[in the window]` works as in the client.
**Hints speak MCP** (`mcpHint`): the shared services' StoreError hints are written for the client
(`Run tools/cmd/halugraph-client wait …`, `List compiles with "compile list"`); an MCP agent sent there
would start a second wait loop over HTTP. `toolErrorResult` rewrites them onto the tools
(`Call wait_for_event …`, `list_compiles`), and appends the way to the matching tool to any hint that still
names the client; a guard test scans compiles / bridge / store / paths for such hints. Every tool has a title, an `outputSchema` (loose: the stable
top-level fields), a description under 1 KB that never names the client, and the annotations
`destructiveHint:false, openWorldHint:false`, `readOnlyHint` true for the read tools.

| tool | calls | notes |
|---|---|---|
| `hello {name?}` | `AgentOps.hello(name, 'mcp')` | a known client's own name (`knownAgentName(clientInfo)`), whatever `name` says, else `name`, else `agentNameFor(clientInfo)`: `claude-code` → "Claude Code", `codex-mcp-client` → "Codex", *(OpenCode)* `opencode` → "OpenCode" (it sends no `title`; the exact names, any case — a known name wins over a title), else the client's `title`, else its `name` (≤ 100 characters); instructions in the MCP dialect; greets |
| `wait_for_event {timeout_s?}` | `bridge.wait(ms, {alive, transport:'mcp', name, known})` | blocking (below); the event via `bridge.inDialect(e, 'mcp')`; greets; an agent still unnamed (it waits without a hello — the relay resuming after a crash) is named `agentNameFor(clientInfo)`, and a known client (`known`) also replaces a stored name |
| `list_events` | `bridge.peek()` | MCP dialect |
| `ask_user {question, title?, choices?, input?, kind?, timeout_s?}` | `createDialog` + `waitDialog` | like the client's `ask`: no choices → text field + "Submit" (`input:false` → "OK"); choices → buttons (+ text field with `input:true`); always sends `kind` (*(Agent says)* `"say"` = `ask --say`: no choices → one "OK", a text field only with `input:true`, title "Message from the agent"); → `{status: answered\|cancelled\|pending, …}`; blocking |
| `show_dialog {title, markdown, actions?, input?, kind?, wait?, timeout_s?}` · `dialog_wait {id, timeout_s?}` · `dialog_cancel {id}` | `createDialog` / `waitDialog` / `cancelDialog` | `wait:false` → at once; blocking otherwise; `kind` passed on only when sent (absent → the bridge's default, spec §6.3) |
| `notify` · `set_status` / `clear_status` · `log` | bridge | `set_status` refuses the key `compile` (halugraph's: use `compile_progress`); *(compile updates, spec §6.4)* a `log` line during a compile carries `entry.compileId` — the bridge ties it, the tool passes only `text` / `level` (its description tells the agent what an update is) |
| `report_error {…, port?, side?, node_type?, compile_id?}` · `list_errors` · `clear_errors {compile_id?}` | `AgentOps.reportDiagnostics` / bridge | `port: "#N"` = index N, a name is resolved from the graph on disk (as for HTTP) |
| `compile_start` · `compile_progress` · `compile_done {id, failed?, summary?}` · `list_compiles` | `AgentOps` / `compiles.list()` | the `compile` status and the done notification as for HTTP |
| `project_info` · `list_graphs` · `list_nodes` · `get_graph {name, resolved?, compile_id?}` · `get_node` · `validate {graph?}` | `info()`, store, `AgentOps.resolvedGraph` | `compile_id` implies resolved |
| `get_attachment {file, compile_id?}` | `AssetIndex.open` (project `assets/` or the snapshot's `input/assets/`) | `file`: `assets/<hash16>-<name>` or the bare name; not `isAssetPath` → `isError` 400 **without touching the disk**; only regular files listed by the index (a link or a folder posing as one → 404), opened with `O_NOFOLLOW` where the platform has it — the open handle decides: swapped for a folder, grown past 4 MB or vanished since → facts, `reason` "the file changed while it was read"; PNG / JPEG / GIF / WebP (sniffed MIME) ≤ 4 MB → MCP image content + facts (`shown:true`); else facts + project-relative `path`, `shown:false`, `reason`, `hint` |

**Blocking tools** (`wait_for_event`, `ask_user`, `show_dialog` unless `wait:false`, `dialog_wait`): block at
most the client's cap (`timeout_s` defaults to it and is clamped to it — the cap is the same for the dialog
tools: an answer must never land in a call the client already gave up), send progress every 15 s when the
call carries a token (elapsed seconds in tenths, measured with `performance.now()`; `total` = the call's
limit), and end at once on a cancel or a closed connection: the waiter is withdrawn (a closed pipe is no
agent activity), and an event / answer that resolved at that moment is put back (`awaitWaiter`'s
`undelivered`, `ctx.onDropped`).

**Superseded calls — a connection blocks in one call at a time.** An agent makes its calls one after
another, so a call still blocked on its connection when the next waiting call starts was given up by the
client: Codex 0.160 and older drop a call at their `tool_timeout_sec` **without** `notifications/cancelled` (0.180 sends it), and that call
used to stay the oldest live waiter on the open pipe — the next event (or dialog answer) went into a
response Codex no longer read. Now (`tools.ts`: `claimBlocking`, `awaitWaiter`'s `superseded`):

* **What supersedes**: every `wait_for_event` (a `timeout_s: 0` poll too — it takes the queued event), and
  `ask_user` / `show_dialog` / `dialog_wait` when they wait. A dialog call that returns at once
  (`wait: false`, `timeout_s: 0`, a dialog already closed, an unknown id) and every other tool supersede
  nothing.
* **What is superseded**: the one call still blocked on the **same connection**, whatever its tool — a
  `wait_for_event` after an abandoned `ask_user` loses the answer just as surely as a second
  `wait_for_event`. Calls on other connections (another agent) and HTTP long-polls are never touched:
  their waiters stay FIFO.
* **The old call** is withdrawn exactly like a cancel — its waiter removed, an event that resolved into it at
  that moment back at the front of the queue, an answer that did becomes the `answer` event (once,
  `answerUndelivered`); its dialog stays open — and it **answers its time-is-up result**: `wait_for_event` a
  `timeout` event (`bridge.noEvent()`; `shutdown` once halugraph stops), `ask_user` `{status: "pending",
  dialogId, hint}`, `show_dialog` / `dialog_wait` the dialog still `open` (as it was when the call blocked —
  an answer that arrived at that moment travels as the answer event, never twice). A client that is still
  listening (Claude Code with a call moved to the background) reads a clean result, never an error.
* **The new call** takes its place: the events and answers that come next reach it.
* **Not fixable here**: an event that arrives after the client gave up but before its next call still goes
  into the abandoned call (the server cannot see a timeout the client keeps to itself) — only limits that
  match (`tool_timeout_sec` = `HALUGRAPH_MCP_TOOL_TIMEOUT_SEC`, the seeded 600 / 600) avoid that.
* Cost for an agent that really runs two waiting calls at once (Claude Code may run two read-only
  `dialog_wait`s in parallel): the older one returns the dialog still open early — nothing is lost.

**Wait caps** (`waitCaps.ts`, spec table): `claude-code` with `CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS` = `0` →
540 s, `claude-code` otherwise → 100 s (Claude Code moves a call to the background at 120 s),
`codex-mcp-client` → `min(540, HALUGRAPH_MCP_TOOL_TIMEOUT_SEC − 60)` (a limit under 70 s → half of it, ≥ 1 s),
else 240 s; *(OpenCode)* `opencode` → the same formula (`limitCap`, margin `TOOL_TIMEOUT_MARGIN_S`), else 50 s
(`OPENCODE_DEFAULT_CAP_S`); any other client → 50 s. Client names compare without case; the environment comes
from the relay's `x-halugraph-mcp-env` header (values > 64 characters, a repeated or > 1 KB header are ignored).
*(OpenCode)* OpenCode cuts a call after its per-server `timeout` (else the MCP SDK's 60 s), restarted by every
progress notification — so `PROGRESS_INTERVAL_MS` (15 s) stays at most 30 s (a test) — and then cancels it (the
event goes back to the queue). The seeded `opencode.json` sets `timeout: 600000` and reports 600 through
`environment` → 540 s; a hand-written config without the variable → 50 s, under the 60 s default even without
progress. OpenCode has no gap like that of older Codex versions: it cancels what it gives up on.
*(auto start)* While a halugraph AI that started by itself is unused (`McpServices.autoUnused`), `opencode`'s wait with a progress token
is held for `UNUSED_WAIT_MS` (24 h) instead: each `timeout` would cost the site a model request. Typing
into its terminal (`McpServices.onAutoUsed`) gives the open wait its cap back.

## Resources (`resources.ts`)

| URI | contents |
|---|---|
| `halugraph://project` | ProjectInfo (JSON) |
| `halugraph://graph/{name}` · `halugraph://graph/{name}/resolved` | the graph file (YAML) · the resolved graph (JSON) |
| `halugraph://node/{name}` | the node type file (YAML) |
| `halugraph://compile/{id}` | the CompileRecord (JSON) |
| `halugraph://attachment/{file}` | PNG / JPEG / GIF / WebP ≤ 4 MB as a `blob`, else the facts (JSON) |

A name is one percent-encoded segment (`synth%2Fvoice`, what RFC 6570 expands); the unencoded form works too
(a last segment `resolved` then means the resolved graph). `{file}` is the asset's file name (`assets/` in
front, encoded or not, is accepted). Invalid names (`isValidEntityName`, ASCII) / paths (`isAssetPath`) are
foreign URIs (-32602), unknown entities -32002. `resources/list`: the project, every graph, node type,
compile and attachment.

**Notifications** (`endpoint.ts`, wired in server.ts): `notifications/resources/updated` for every
subscription whose *meaning* matches the change — whatever spelling the client used: a graph / node file
(store `'files'` for API writes, the watcher for external edits) → that resource, plus every subscribed
resolved graph; `.hlg` → `halugraph://project`; a compile record change / deletion → that compile; an
attachment appearing / disappearing → that attachment and the resolved graphs.
`notifications/resources/list_changed` when graphs, node types, compiles or attachments appear or
disappear. Server log lines (bridge `'log'`, source `server`) → `notifications/message` (level mapped 1:1).

## Prompts (`prompts.ts`)

`compile {compile_id?}` and `review {graph?}`: one user message pointing at `process/compile.md` /
`process/review.md` with the matching tool calls (`/mcp__halugraph__compile`, `/mcp__halugraph__review` in
Claude Code; *(OpenCode)* `/halugraph:compile`, `/halugraph:review` in OpenCode).

*(OpenCode)* **Placeholder arguments.** OpenCode fetches a prompt's text with every argument set to `$1`, `$2`, …
(at the start of its TUI and whenever it needs the text) and puts what the user typed in place of the placeholder
itself (the last one takes all remaining words; nothing typed → empty). An argument that is exactly `$` + digits
(`isPromptPlaceholder`, whatever the client) therefore looks nothing up (`services.compiles` is not read) and gets
a text that works for any value: the placeholder exactly once, in the first sentence, with the empty case —
`Work on compile "$1" (empty quotes: the next compile event).` / `Review graph "$1" (empty quotes: the main graph,
"<main>").` — and never inside a JSON sample (`{"name":""}`); the steps after it say "that compile" (looked up
with `list_compiles`, "no such compile → the next compile event" spelled out) / "that graph". A real value is
looked up as before. No prompt text ever contains `` !`…` `` (OpenCode runs it in a shell), `$ARGUMENTS`, another
`$` + digits or an `@` at the start of a word (OpenCode attaches that file) — `prompts.test.ts` checks every prompt
with no argument, real values and placeholders, and the texts after OpenCode's substitution. `prompts/list` and
`prompts/get` are reads: they never greet, connect or count as activity.

## Instructions in the MCP dialect

Agent events are written twice: instructions.ts builders take `dialect: 'mcp'` and name the tools with their
JSON arguments (`compile_start {"id":"20260928-181500"}`) instead of `tools/cmd/halugraph-client …`, step for
step. http.ts queues events with both texts (`bridge.enqueue(event, { mcpInstructions })`); the bridge writes
`answer`, `timeout` and `shutdown` events in both; `bridge.inDialect(event, 'mcp')` returns what an MCP agent
reads. The compile text starts with `MCP_PROCESS_NOTE`: process/*.md still speak the client's language, the
agent maps them onto the tools (tools/doc/halugraph-mcp.md lists the mapping).

The server `instructions` (`mcpServerInstructions`, initialize): Claude Code shows them with the server's tools,
Codex as its tool namespace's description; *(OpenCode)* OpenCode puts them into the system prompt
(`<mcp_instructions>`) of every agent that may use at least one halugraph tool — not of the `general` and
`explore` subagents, which the seeded `opencode.json` denies them. OpenCode names the tools `halugraph_<tool>`
(`halugraph_wait_for_event`); the texts name the bare tool names, as for the other CLIs.

## Presence (spec §6.5 "Presence")

* `hello` and `wait_for_event` greet: `bridge.hello(name, 'mcp')` / `bridge.wait(…, {transport:'mcp'})` set
  `AgentPresence.transport` (the HTTP routes set `cli`), and the session takes a **presence hold**
  (`bridge.holdPresence()`): the agent counts as connected while the pipe is open.
* *(M7)* For the cloud's idle rule (spec §13.4, `GET /api/activity`) a `tools/call` also notes
  `McpServices.agentActivity` (activity.ts) — except `hello`, `wait_for_event` and `list_events` (an agent that
  only waits is idle); protocol requests (`ping`, lists, reads) never do.
* Tool calls are agent activity (`bridge.touch()`); `initialize`, lists and reads are not. A health check
  (`claude mcp list`: initialize, tools/list, close after ~250 ms) therefore never shows an agent.
* A closed pipe releases the hold and withdraws its waits **without** counting as activity
  (`cancel({activity:false})`). When the **last** greeted pipe closes and the transport is still `mcp` (no
  CLI `hello` / `wait` came after it), the agent quit: it is disconnected **at once** — not 90 s of "ready"
  for an agent that is gone — until its next request (`touch`, `hello`, `wait`) connects it again. After a
  CLI `hello` / `wait` the §6.4 window applies, as for any CLI agent.

## Compile requests and consumers *(agent compiles, spec §5.6, §6.5)*

* Each session is a **consumer** of its own (`McpSession.consumer`, `mcp:<n>`): its turn is the `message` its
  `wait_for_event` last handed over (bridge.ts), so two connected agents never end each other's turn; a relay that
  reconnected is a new session with no turn — a retry of a request that failed with -32000 gets 409, and the hint
  names the compile the first request queued (after a restart: "press Compile (F5)"). Every command-line agent shares
  the consumer `cli`.
* `compile_request {graph?, reason?}` is the client's `compile request`: `ops.requestCompile(graph, {by: 'agent',
  reason, consumer, dialect: 'mcp'})`, the function `POST /api/compile/request` calls. It does not block (wait caps do
  not apply), answers `{compile, instructions, replaced?}`, and its compile event comes from a later
  `wait_for_event`. A dialog opened with `ask_user` / `show_dialog` during the turn belongs to it: a late `answer`
  event (after `pending`) reopens the turn with the same count. No tool call is replayed by the relay.

## Background tasks *(spec §6.6)*

`task_start {title, compile_id?, kind?}`, `task_update {id, text, progress?, state?}` and `task_show {id?}` are the client's
`task …`. A worker may share the lead's connection, so none of them blocks: a report never supersedes the lead's
`wait_for_event`, and `state: "blocked"` wakes it with a `task` event. The server does not tell lead and worker apart; who
may wait, ask and write the memory is in the texts. `mcpHint` turns "finish it with compile done" into `compile_done`.

## The endpoint (`endpoint.ts`)

`GET /mcp` (`MCP_PATH`) with `Connection: Upgrade` + `Upgrade: halugraph-mcp` (`MCP_UPGRADE_PROTOCOL`) → `101
Switching Protocols`, then the socket is a session; bytes that came with the request (`head`) are read first.

* Attached to the main TCP listener and the agent socket / named pipe — **never** the preview listener (an
  upgrade there is a plain request: 404). ws.ts leaves `/mcp` alone; on the agent socket every other
  upgrade path is refused (404).
* Every upgrade passes `checkUpgrade` (§5.3): on TCP the Host must name this machine and an Origin must be the
  UI's own (browsers cannot send a custom `Upgrade` anyway) → 403 with `{error, hint}`. Not GET → 405,
  another `Upgrade` protocol → 400, shutting down → 503. A plain `GET /mcp` (no upgrade) gets 426 with
  `Upgrade: halugraph-mcp` and a hint (http.ts). The hints name the relay and the files the agent CLIs start
  it from: `.mcp.json`, `.codex/config.toml`, *(OpenCode)* `opencode.json`.
* **Only agents, never browsers**: on top of `checkUpgrade`, a request with an `Origin` (even the UI's own)
  or Fetch Metadata (`Sec-Fetch-Site / Mode / Dest / User`) → 403 (a page cannot send `Upgrade:
  halugraph-mcp`, so this is belt and braces against a browser bug).
* **Bounded**: at most `MAX_SESSIONS` = 64 connections (one per agent CLI plus short health checks; more →
  503, which the relay retries quietly); a connection without `initialize` within `INIT_TIMEOUT_MS` = 60 s is
  dropped (the relay sends it at once after the 101; ping does not count), so idle sockets cannot hold the
  slots; a slowloris on the upgrade itself is Node's `headersTimeout` (60 s). A session whose client stops
  reading is dropped once 64 MB of output are pending.
* **Shutdown** (`close()`, in server.ts' teardown right after `bridge.shutdown()`): no new upgrades; each
  session lets requests in flight answer — the blocked waits already got the `shutdown` event — for at most
  1 s, then ends its socket once the output is flushed (destroyed after 1 s more). Well inside the §5.2
  3 s budget; nothing keeps the process alive (`server.test.ts` proves it in a child process).

## Tests

| file | what |
|---|---|
| `framing.test.ts` | UTF-8 split at every byte, seeded chunking, invalid UTF-8, the byte limit (exact, discard without buffering, peeked ids); linear-time decoding as a thread-CPU budget (`cpuMs`, 2 MB inputs, a generous wall limit — load-robust) |
| `schema.test.ts` | every rule and message, null = not given, own properties only |
| `waitCaps.test.ts` | the spec table pinned, edge values, the header as untrusted input; *(OpenCode)* the `opencode` rows (any case, a limit under 70 s, nothing reported → 50), the shared margin, no cap ever reaching its limit (every limit 1–1200 s), the module header's table = spec §6.5's (read from docs/spec.md) |
| `prompts.test.ts` | *(OpenCode)* `isPromptPlaceholder`; `compile` / `review` with no argument, a real value (looked up; "There is no compile …") and a placeholder (`$1`, `$12`: nothing looked up, named once in the first sentence, never in a JSON sample, the steps for "that compile" / "that graph"); every prompt in every mode free of `` !` ``, `$ARGUMENTS`, a foreign `$N` and a word-initial `@`, every tool named existing with the arguments shown; the texts after OpenCode's own substitution (nothing typed, a value) still read correctly |
| `protocol.test.ts` | every method, the version table, ids, envelope errors, batches (+ the batch limit), a JSON bomb, duplicate ids, in-flight limit, progress rules, cancellation, close, a seeded cancel / result race, resources (+ the subscription limit), prompts, logging |
| `tools.test.ts` | result helpers, hints in MCP terms (+ the source guard), `blockMs`, `awaitWaiter` (progress, abort, supersede, a value resolved into an aborted / superseded call), argument mapping, attachment paths, `agentNameFor` (*(OpenCode)* `opencode`; untrusted names never reach a prototype member), `PROGRESS_INTERVAL_MS` ≤ 30 s, a vanished attachment, the definitions, and every tool an MCP instruction text names exists and accepts the arguments shown; *(compile updates)* the `log` description, a `wait_for_event` result dropped on its way out (the lines untied until the next delivery) and one superseded at the moment the compile event arrived; *(agent compiles)* `compile_request`'s definition (T3), its call of `ops.requestCompile` with the consumer and the MCP dialect, refusals as `isError`, the consumer at every delivery point |
| `resources.test.ts` | URI builders / parser round trips and refusals; an attachment blob is the checked bytes (a file grown past 4 MB or swapped for a folder → facts) |
| `session.test.ts` | an in-memory duplex with the real bridge / store / compiles: health check, presence hold and the drop at once, naming from `clientInfo`, activity, the seeded cancel / event and close / event races (exactly once: answered or queued), an HTTP long-poll and an MCP wait at once (seeded: each event exactly once), dialog answers exactly once (a read of an answered dialog is no delivery), **superseded calls** (the Codex scenario — a call dropped without a cancel, then a new wait: the next event reaches the new call once —, a value held at that very moment, a poll, the dialog variants and cross-tool cases, calls that do not wait supersede nothing, other connections and an HTTP long-poll untouched, a seeded race of new calls / events / answers / cancels / close: exactly once, never into a superseded call), progress, the caps, ask_user capped + cancelled → answer event, shutdown, grace limit, oversized lines, a stuck reader, the `initialize` deadline, `head` bytes; *(agent compiles)* a consumer key per session (B's wait leaves A's turn open; B's request is refused naming A's compile; closing forgets the key); *(OpenCode)* the late cancel ~0.3 s after every result (seeded rounds over delays 0–500 ms: a wait with an event, an answered `ask_user` / `show_dialog`, a superseded call — nothing re-queued, no `answer` event, the next waiting call untouched) and the placeholder prompt fetches before `hello` and between two waits (no greeting, no hold, no activity) |
| `integration.test.ts` | the real server in-process, the official client over the agent socket (Windows: named pipe) via `UpgradeTransport`: handshake, the auto-negotiating fallback, every tool, the seeded sketch as image content, the caps via progress totals, cancel / close, compile hints in MCP terms, resources + subscriptions on real file edits, prompts, logging, security (TCP Host / Origin, a browser-shaped upgrade on both listeners, preview listener, refusals, 426, the session limit), presence (dropped at once), shutdown event within 3 s, restart; *(OpenCode)* the `opencode` caps, the agent named "OpenCode" by a wait without `hello`, its placeholder prompt fetches connecting nothing, the hints naming `opencode.json`; *(compile updates)* `log` carries the compile after `wait_for_event` hands it over (before `compile_start` too) until `compile_done` or the next wait, across transports; *(agent compiles)* `compile_request` over own servers: message → request → the compile event; `ask_user` pending → a late answer reopens the turn; a retry after a dropped connection (409 naming the queued compile) and after a restart (409, press F5) |
| `relay.test.ts` | the same server behind the **seeded relay** spawned like the CLIs do (`spawnNodeWatched`, cwd = root, relative path): tools, image, subscription, the env header → the 540 s cap, the auto-negotiating client, a health check (the relay exits), presence dropped at once on end of stdin, offline start, restart (+ the agent named from `clientInfo` without hello), Codex dropping calls without a cancel (a raw line client: the next `wait_for_event` supersedes them, a message and a dialog answer each arrive once), *(OpenCode)* an OpenCode-shaped raw client (its `initialize`, the TUI's lists and placeholder prompt fetches, a progress token on every call, the late cancel after every result) started with `mcp.halugraph.environment` read from the seeded `opencode.json`: the 540 s cap, each message once, the late cancels harmless — also right after a restart and reconnect —, named "OpenCode" without a new `hello`, the relay exiting on end of stdin; and every relay exited by itself and is gone from the OS process table (Linux and real Windows) |

Also: `bridge.test.ts` (transport, holds, `cancel({activity:false})`, dialect texts, `answerUndelivered`, `noEvent()`, the
`'log'` event, *(compile updates)* the agent's compile: set on delivery, cleared by a wait / hello / a requeue of that
event; *(OpenCode)* a CLI `hello --name OpenCode` → its timeout text), `instructions.test.ts` (the `mcp` dialect; the `cli` texts are unchanged; *(OpenCode)* the `opencode` family and its wait / timeout texts, identical `mcp` texts for every agent), `http.test.ts`
(the MCP texts the routes queue, 426, transport `cli`), `ws.test.ts` (`/mcp` left alone), `server.test.ts`
(close with an MCP session blocked in `wait_for_event`: the shutdown event, the pipe closed, the process
exits on its own).

Run: `npx vitest run src/server/mcp` (≈ 10 s); on real Windows
`node scripts/win-test.mjs --key <k> -- npx vitest run --project node src/server/mcp`.

## How to … add a tool

1. Spec §6.5's table first (coordinator), then a test in `integration.test.ts` against the real project (the
   SDK validates the result against the tool's `outputSchema`) and the name in its `SPEC_TOOLS` list.
2. In `halugraphTools`: a strict `inputSchema` (`input(…)`), an `outputSchema`, annotations, a short
   description that never names the client; call the same function the HTTP route calls (put cross-module
   behaviour into `AgentOps` in http.ts, never copy it). Blocking? Use `blockMs` + `awaitWaiter` and put
   back what a dropped result consumed (`ctx.onDropped`).
3. If instruction texts should name it: add it to the `MCP_WORDS` vocabulary (instructions.ts) — the
   `tools.test.ts` cross-check then proves the name and arguments exist.
