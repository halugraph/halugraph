# e2e/fake-agents — fake `claude` / `codex` / `opencode` CLIs for launcher tests (M5, spec §11) and a fake MCP agent (M6, spec §6.5)

The agent launcher (**Start agent**) finds `claude` / `codex` / *(OpenCode)* `opencode` on the halugraph server's
PATH, reads their `--version`, and types `claude "Read AGENTS.md and strictly follow it."` (OpenCode: `opencode
--prompt "…"`, or plain `opencode` while no model is set up) into a terminal tab. These fakes let tests drive that
for real — server, PTY, login shell, the project's python client — without an account, a model or a real agent
installed.

| file | what |
|---|---|
| `fake-agent.mjs` | the fake itself (plain Node, no repo imports): `--version` → the version; any other call is a launch (see below); *(halugraph AI)* `opencode` with a halugraph AI `OPENCODE_CONFIG` sends its steps to the workspace's halugraph AI (below) |
| `claude`, `codex`, `opencode` | sh wrappers (LF, executable): `exec "${HLG_FAKE_NODE:-node}" fake-agent.mjs <agent> "$@"` — also what Git Bash runs on Windows (like npm's sh shim next to a `.cmd`) |
| `claude.cmd`, `codex.cmd`, `opencode.cmd` | the same for cmd.exe / PowerShell and for Windows PATH lookup (CRLF, like npm's `.cmd` shims) |

**A launch** prints `fake <agent>: started with: <args>` in the terminal, appends `{agent, args, cwd}` to
`$HLG_FAKE_AGENT_LOG`, then runs the project's real client from its working folder (the project root):
`hello --name "Fake Claude Code"` / `"Fake Codex"` / `"Fake OpenCode"`, `status agent Ready --state idle`, and a
`wait --timeout 20` loop — a `message` event is answered with `notify "fake <agent> got: <text>"`, a
`shutdown` event or exit code 3 ends it. So the Agent panel shows it connected, and a message round trip
works. Outside a project (no client there) it prints `fake <agent>: hello failed …` and exits 1. While the project has the file
`agents/tmp/fake-asks-first` it first asks whether to trust the folder and waits for Enter, like the real ones.
*(assistants, spec §13.19)* With `HLG_FAKE_TALKS=1` (`npm run dev:cloud -- --fake-agents`) it answers messages like an agent that works, for
`npm run assistant:try -- <url> --talk`: "delete" → a question only the window answers; "build" → a question, a real compile request and a
build of one page, then a long reply; anything else → a short reply.
*(mobile first)* With `agents/tmp/fake-first-start` it plays the very first start of a real CLI: a login menu for the arrow keys (it asks for
application cursor keys), a sign-in address that it breaks into lines itself, a code to paste (only `FAKE-1234#state-5678` is taken),
and a trust question whose first answer is *No, exit*. The address is on `sign-in.invalid`, which no resolver knows.

*(OpenCode)* **The fake `opencode` keeps the real argument contract** (OpenCode 1.18.34, measured; spec §11.9),
parsed like OpenCode's yargs:

| command line | what the fake does (and the real one) |
|---|---|
| `opencode --version` / `-v` | prints `$HLG_FAKE_OPENCODE_VERSION` verbatim (default `1.18.34`; `0.0.55` = the archived Go `opencode`, `opencode-ai's postinstall script was not run` = a broken npm install) |
| `opencode --prompt "<text>"` (other flags such as `--model x` may come before it; `--prompt=<text>` too) | a launch: logs `{agent: 'opencode', args, cwd}`, says hello as "Fake OpenCode" |
| `opencode "<text>"` — the prompt passed bare | the first leftover positional is **the folder to open**: one that is not an existing folder prints `Error: Failed to change directory to <cwd>/<text>`, **exits 0** (like the real one) and logs `refused: true` — so a launch line that passes the prompt bare fails the test that drives it |
| `opencode <existing folder> …` (`opencode . --prompt …`) | changes into that folder, then as above |
| `opencode` (the launcher's line while no model is set up) | logs `args: []`, prints `fake opencode: no first prompt — type it and press Enter`, reads ONE line from its input (the test types the prompt into the tab), prints `fake opencode: prompt typed: <line>`, then says hello; input closed first → exit 1 |

*(halugraph AI, spec §13.17)* **The fake `opencode` with halugraph AI.** Started with `OPENCODE_CONFIG` naming a config
that has the `halugraph` provider — what the workspace's launcher `/tmp/halugraph-ai/opencode` exports before it runs
`opencode --model halugraph/<model> --prompt "…"` — the fake talks to halugraph AI the way OpenCode's `@ai-sdk/google`
does, through the workspace's forwarder: `POST <baseURL>/models/<model>:streamGenerateContent?alt=sse` with
`x-goog-api-key` (read from the config's `apiKey: "{file:<path>}"`), `content-type: application/json`, no `Origin`, and
`{"contents":[{"role":"user","parts":[…]}],"generationConfig":{"maxOutputTokens":32000,"thinkingConfig":{"thinkingLevel":"high"}}}`
(`high`, so a test sees the broker rewrite it to `medium`). A missing or broken `OPENCODE_CONFIG`, or one without the
provider, is your own AI, as for OpenCode (nothing is sent).

| when | the request ("step") | then |
|---|---|---|
| the start (`--prompt`, or the typed first line) | `start`: the project's `AGENTS.md` (as OpenCode reads it) and the prompt | answered → `hello` and the `wait` loop as above; refused → no `hello`: it prints `fake opencode: type a line to send it again` and sends each typed line again until one is answered (input closed → exit 0) |
| a `message` event | `message`: the message's text only (a small request) | answered → `notify "fake opencode got: <text>"` as above; refused → no `notify` (the turn ended) |
| a `compile` event | `compile start <id>`, then `compile-plan` and `compile-build`: each with `AGENTS.md` and `process/compile.md` (≈ 80 KB, so a compile step costs more than the broker's smallest reservation) | both answered → `compile done <id> --failed --summary "fake opencode builds nothing"`; a refusal stops it there: the compile stays started, as OpenCode stopped by halugraph AI leaves it |
| a `cancel` event | — | prints `fake opencode: cancel <id>` |

Each step prints `fake opencode: halugraph AI said: <text>` (the SSE events' text parts, thoughts left out) or
`fake opencode: halugraph AI refused: <message>` (Google's `error.message`), and appends
`{agent: 'opencode', ai: {step, status, text, reason?}}` to `$HLG_FAKE_AGENT_LOG` (`reason`: the error's ErrorInfo,
e.g. `cloud-ai-budget-request`; `status` 0 when nothing answered or the key file is missing — then it prints
`fake opencode: halugraph AI failed: bad file reference: …`, as OpenCode does). Statuses OpenCode retries (408, 429,
≥ 500, no answer) are retried up to 4 times (`… answered 503, retrying: …`, at most 2 s apart). The launch record of an
`opencode` started with `OPENCODE_CONFIG` carries `opencodeConfig` (the path) — only then, so plain launch records keep
their shape. In the cloud specs `cloud.fakeAgentLaunches()` lists the launches only and `cloud.fakeAgentAi()` the steps
(`e2e/cloud.ts`); `e2e/cloud/cloud-ai.spec.ts` drives it, and `client/tests/fake-agents.test.ts` checks it against the
fake Gemini.

*(the local model, spec §13.17)* With `--model halugraph-local/<model>` the same steps go to that provider's
`<baseURL>/chat/completions` with `authorization: Bearer <key>` in OpenAI's chat format (streamed, with one tool); lines
and log are the same, with `local: true` in `ai`. In the cloud specs `startCloud({ aiModels: true, ai: { local:
CLOUD_AI_LOCAL } })` offers it, and `cloud.ai.local` has the fake model server's `script`, `requests` and `state`
(`ready`, `starting`, `off`).

**Use them through the harness** (`e2e/project.ts`), never by hand:

```ts
test.use({ fakeAgents: {} });                                  // every fake, default versions
test.use({ fakeAgents: { claude: false } });                   // Claude Code missing (even if installed for real)
test.use({ fakeAgents: { codex: '0.1.2504251709' } });         // the obsolete Codex → 409 + update hint
test.use({ fakeAgents: { opencode: '0.0.55' } });              // (OpenCode) the archived Go opencode → 409 + its hint
// in the test: hlg.fakeAgents!.launches() → [{ agent: 'claude', args: ['Read AGENTS.md and strictly follow it.'], cwd: hlg.root }]
```

*(OpenCode)* `fakeAgents` installs all three unless one is `false` (`FakeAgentsOptions.opencode`), and every test
server runs with the OpenCode guard environment (`e2e/project.ts` `worldEnv`: no `*_API_KEY`, no `OPENCODE_*` of the
developer's, Zen off, no update check, the `XDG_*` folders inside the world — spec §11.9). Whether the launcher types
`--prompt` depends on the server's model check (spec §11.6): with no model in the test world the fake starts plain and
waits for the typed prompt; a test that writes `opencodeAuthPath(<world>)` (`project.ts`) first gets `--prompt`.
`e2e/launcher.spec.ts` drives both (and checks first where the terminal's shell finds `opencode`).

`startProject({ fakeAgents })` copies the chosen wrappers into the test's temp world, puts that folder
first on the server's PATH (the terminals inherit it), and sets `HALUGRAPH_AGENT_PATH` to it — a PATH used
only to *find* agent CLIs (src/server/terminal/agents.ts), so a CLI left out counts as missing even when a
real one is installed further down PATH. Versions come from `HLG_FAKE_CLAUDE_VERSION` /
`HLG_FAKE_CODEX_VERSION` / `HLG_FAKE_OPENCODE_VERSION` (defaults `2.1.285 (Claude Code)` / `codex-cli 0.159.2` /
`1.18.34`); `HLG_FAKE_NODE` is the Node that runs the fake. Tested by `client/tests/fake-agents.test.ts` (Linux and
real Windows), which also launches the fake `opencode` through a real server's launcher in both modes (no model:
plain `opencode` + the prompt typed into its tab; a model set up meanwhile: `--prompt`).

*(M7)* **Cloud workspaces get the same fakes, always**: `startCloud` (`e2e/cloud.ts`) installs them into the test's
cloud world with `installFakeAgents` and puts that environment on the gateway process; the `process` backend passes
`HALUGRAPH_AGENT_PATH` and the `HLG_FAKE_*` variables on to every workspace, never to a job
(`src/cloud/wsd/local.ts` `WORKSPACE_ENV_PASSTHROUGH`), so a workspace's project servers find only the fakes and its
terminals run them. `cloudOptions: { fakeAgents: { claude: false } }` picks versions or leaves one out, as above;
`cloud.fakeAgentLaunches()` lists the launches.

**Windows note:** a terminal only works in a server whose `--import e2e/parent-watch.mjs` preload leaves
worker threads alone — node-pty reads ConPTY output in a worker, which inherits `--import`.

## The fake MCP agent *(M6, spec §6.5)*

`mcp-agent.mjs` stands in for Claude Code / Codex / *(OpenCode)* OpenCode **connected over MCP**. It does what they do: the
**official** MCP client (`@modelcontextprotocol/client` + `StdioClientTransport`, a devDependency — its
schemas check every answer, tool results against their `outputSchema` too) starts the project's relay as
`node tools/cmd/halugraph-mcp.mjs` with a **relative** path in the project root (like the seeded
`.mcp.json` and `.codex/config.toml`), and every message goes through that relay to the real server. It is
not a CLI on the PATH and is never copied: it runs from here (its import resolves from the repository's
`node_modules`).

| file | what |
|---|---|
| `mcp-agent.mjs` | the agent (plain Node ESM): connect → `tools/list` → `hello` → a `wait_for_event` loop that compiles (`compile_start`, `compile_progress`, the resolved graph, `get_attachment` for reference pictures, `ask_user`, `report_error`, a tiny build — with `--build-extras` also a module script, a picture and a service worker of its own —, `compile_done`; with `--probe-previews` then `project_info` and a curl-like GET of `<hosted.localPreviewBaseUrl>latest/` and `<previewBaseUrl>latest/`), answers messages with `notify` — *(agent compiles)* with `--compile-on-message` a message is one that asks for a compile: `set_status` busy, the named graph's YAML edited (its `description`: `Edited by the fake MCP agent: <the message's first line>`; the message's `context.graph`, else `--compile-graph`, else the main graph), `validate`, `compile_request` (`--compile-reason`; `graph` only when named), `notify` (`Requested compile <id>: <reason>`, or the refusal's error and hint), Ready — the compile event then comes from a later wait —, resumes after a `shutdown` event (says `hello` again) / a relay "not running" error (retries the call) once the relay announces `tools/list_changed` |
| `mcp-agent-driver.ts` | `startMcpAgent({ root, args?, env?, world?, ledger?, label?, client? })` for specs (*(OpenCode)* `client: 'opencode'` = `opencodeAgentArgs(root)`: `--client-name opencode`, `--relay-env` from the project's `opencode.json` `mcp.halugraph.environment` — refused without that file —, `--late-cancel`, `--placeholder-prompts`): spawns it (`spawnNodeWatched`), records it and its relay in the leftover ledger, parses its JSON lines (`steps()`, `called(tool)`, `waitFor(match, { from?, timeoutMs?, what? })`), `closeStdin()`, `exited()`, `stop(ms?)` (stdin end, forced after `ms`); *(agent compiles)* `compileOnMessage: true \| { reason?, graph? }` = `--compile-on-message` (+ `--compile-reason`, `--compile-graph`; `compileOnMessageArgs`) |

**Scripting** — options on its command line (see the header of `mcp-agent.mjs` for all of them):

```ts
const agent = startMcpAgent({ root: hlg.root, args: [
  '--ask', 'Which colour?', '--ask-title', 'Title colour', '--choice', 'Red', '--choice', 'Blue',  // ask during each compile
  '--error', 'The knob has no label', '--error-node', 'app',                                        // report during each compile
  '--attachments',                                                // look at every reference image of the compiled graph
  '--build-extras',                                               // app.js (module), pic.png, sw.js (a worker that must never run)
  '--probe-previews',                                             // after compile_done: project_info + both preview addresses
  // (agent compiles) '--compile-on-message' '--compile-reason' R '--compile-graph' G — or startMcpAgent({ root, compileOnMessage: { reason } })
  // '--on-shutdown', 'exit'  '--max-events', '1'  '--client-name', 'claude-code'  '--relay-env', 'K=V'  '--wait-timeout', '5'
  // (OpenCode) '--late-cancel'  '--placeholder-prompts'  '--no-hello-name'  — or startMcpAgent({ root, client: 'opencode' })
] });
const done = await agent.waitFor((s) => s.step === 'called' && s.tool === 'compile_done');
agent.called('get_attachment')[0].images;   // [{ mimeType: 'image/png', bytes, sha256 }] — what it saw
```

**Output**: one JSON object per line on stdout — `started`, `relay` (its pid, as soon as it runs),
`connected` (server info, negotiated version,
capabilities, instructions), `tools`, `called` (tool, arguments, `structuredContent`, `isError`, `images`),
`call-error` (code, message), `event`, `progress`, `list_changed`, *(agent compiles)* `edit` (`graph`, `file`, `description`) and
`requested` (`compileId`, `replaced` — or `refused` with `status`, `error`, `hint`), *(OpenCode)* `prompts` / `prompt` (`when` `start` /
`between waits`, `name`, `arguments`, `firstLine`, `text`) and `late-cancel` (`tool`, `requestId`, `afterMs`), `build` (`extras` with `--build-extras`), `probe`
(`--probe-previews`: `which` `local` / `public`, `url`, `status`, `location`, `body` ≤ 4000 characters — or `skipped` /
`error`), `stopping` (reason), `exit` (code). The relay's stderr is passed through with a `relay: ` prefix (the driver keeps it for failure
messages: `agent.describe()`).

**Stopping** — it stops and closes its relay (the relay's stdin ends, so it exits and the server sees the
pipe close) on the end of its stdin, SIGTERM / SIGINT, `--on-shutdown exit`, `--max-events`, or a fatal
error (exit 1; a usage error exits 2). Its stdin is the lifeline: the driver runs it under
`spawnNodeWatched`, so a dead test runner stops it too. The e2e leftover guard knows both by their pids:
the driver records the agent at spawn and its relay from the `relay` step (`recordProcess`, with the
test's `label`) — the relay's command line (`node tools/cmd/halugraph-mcp.mjs`) names no world, and
Windows cannot read its environment (on Linux the driver also gives the agent `HOME=<world>`, which the
relay inherits and the guard reads from /proc). On Windows the relay is also in the agent's kill-on-close
job: it never outlives the agent.

Tested by `e2e/mcp-fake-agent.spec.ts` against a stub MCP server (no halugraph, no browser) and used by
`e2e/mcp-compile-loop.spec.ts` against the real server and relay (*(OpenCode)* once as OpenCode: `client: 'opencode'`), *(agent compiles)* by
`e2e/mcp-requested-compile.spec.ts` (`compileOnMessage`), and by the cloud specs (`cloud-project`,
`cloud-preview`: `--build-extras` and `--probe-previews` in a hosted workspace).
