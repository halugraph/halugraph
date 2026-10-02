# e2e/fake-agents — fake `claude` / `codex` CLIs for launcher tests (M5, spec §11) and a fake MCP agent (M6, spec §6.5)

The agent launcher (**Start agent**) finds `claude` / `codex` on the halugraph server's PATH, reads their
`--version`, and types `claude "Read AGENTS.md and strictly follow it."` into a terminal tab. These fakes
let tests drive that for real — server, PTY, login shell, the project's python client — without an
account, a model or a real agent installed.

| file | what |
|---|---|
| `fake-agent.mjs` | the fake itself (plain Node, no repo imports): `--version` → the version; any other call is a launch (see below) |
| `claude`, `codex` | sh wrappers (LF, executable): `exec "${HLG_FAKE_NODE:-node}" fake-agent.mjs <agent> "$@"` — also what Git Bash runs on Windows (like npm's sh shim next to a `.cmd`) |
| `claude.cmd`, `codex.cmd` | the same for cmd.exe / PowerShell and for Windows PATH lookup (CRLF, like npm's `.cmd` shims) |

**A launch** prints `fake <agent>: started with: <args>` in the terminal, appends `{agent, args, cwd}` to
`$HLG_FAKE_AGENT_LOG`, then runs the project's real client from its working folder (the project root):
`hello --name "Fake Claude Code"` / `"Fake Codex"`, `status agent Ready --state idle`, and a
`wait --timeout 20` loop — a `message` event is answered with `notify "fake <agent> got: <text>"`, a
`shutdown` event or exit code 3 ends it. So the Agent panel shows it connected, and a message round trip
works.

**Use them through the harness** (`e2e/project.ts`), never by hand:

```ts
test.use({ fakeAgents: {} });                                  // both, default versions
test.use({ fakeAgents: { claude: false } });                   // Claude Code missing (even if installed for real)
test.use({ fakeAgents: { codex: '0.1.2504251709' } });         // the obsolete Codex → 409 + update hint
// in the test: hlg.fakeAgents!.launches() → [{ agent: 'claude', args: ['Read AGENTS.md and strictly follow it.'], cwd: hlg.root }]
```

`startProject({ fakeAgents })` copies the chosen wrappers into the test's temp world, puts that folder
first on the server's PATH (the terminals inherit it), and sets `HALUGRAPH_AGENT_PATH` to it — a PATH used
only to *find* agent CLIs (src/server/terminal/agents.ts), so a CLI left out counts as missing even when a
real one is installed further down PATH. Versions come from `HLG_FAKE_CLAUDE_VERSION` /
`HLG_FAKE_CODEX_VERSION` (defaults `2.1.285 (Claude Code)` / `codex-cli 0.159.2`); `HLG_FAKE_NODE` is the
Node that runs the fake. Tested by `client/tests/fake-agents.test.ts` (Linux and real Windows).

*(M7)* **Cloud workspaces get the same fakes, always**: `startCloud` (`e2e/cloud.ts`) installs them into the test's
cloud world with `installFakeAgents` and puts that environment on the gateway process; the `process` backend passes
`HALUGRAPH_AGENT_PATH` and the `HLG_FAKE_*` variables on to every workspace, never to a job
(`src/cloud/wsd/local.ts` `WORKSPACE_ENV_PASSTHROUGH`), so a workspace's project servers find only the fakes and its
terminals run them. `cloudOptions: { fakeAgents: { claude: false } }` picks versions or leaves one out, as above;
`cloud.fakeAgentLaunches()` lists the launches.

**Windows note:** a terminal only works in a server whose `--import e2e/parent-watch.mjs` preload leaves
worker threads alone — node-pty reads ConPTY output in a worker, which inherits `--import`.

## The fake MCP agent *(M6, spec §6.5)*

`mcp-agent.mjs` stands in for Claude Code / Codex **connected over MCP**. It does what they do: the
**official** MCP client (`@modelcontextprotocol/client` + `StdioClientTransport`, a devDependency — its
schemas check every answer, tool results against their `outputSchema` too) starts the project's relay as
`node tools/cmd/halugraph-mcp.mjs` with a **relative** path in the project root (like the seeded
`.mcp.json` and `.codex/config.toml`), and every message goes through that relay to the real server. It is
not a CLI on the PATH and is never copied: it runs from here (its import resolves from the repository's
`node_modules`).

| file | what |
|---|---|
| `mcp-agent.mjs` | the agent (plain Node ESM): connect → `tools/list` → `hello` → a `wait_for_event` loop that compiles (`compile_start`, `compile_progress`, the resolved graph, `get_attachment` for reference pictures, `ask_user`, `report_error`, a tiny build — with `--build-extras` also a module script, a picture and a service worker of its own —, `compile_done`; with `--probe-previews` then `project_info` and a curl-like GET of `<hosted.localPreviewBaseUrl>latest/` and `<previewBaseUrl>latest/`), answers messages with `notify`, resumes after a `shutdown` event (says `hello` again) / a relay "not running" error (retries the call) once the relay announces `tools/list_changed` |
| `mcp-agent-driver.ts` | `startMcpAgent({ root, args?, env?, world?, ledger?, label? })` for specs: spawns it (`spawnNodeWatched`), records it and its relay in the leftover ledger, parses its JSON lines (`steps()`, `called(tool)`, `waitFor(match, { from?, timeoutMs?, what? })`), `closeStdin()`, `exited()`, `stop(ms?)` (stdin end, forced after `ms`) |

**Scripting** — options on its command line (see the header of `mcp-agent.mjs` for all of them):

```ts
const agent = startMcpAgent({ root: hlg.root, args: [
  '--ask', 'Which colour?', '--ask-title', 'Title colour', '--choice', 'Red', '--choice', 'Blue',  // ask during each compile
  '--error', 'The knob has no label', '--error-node', 'app',                                        // report during each compile
  '--attachments',                                                // look at every reference image of the compiled graph
  '--build-extras',                                               // app.js (module), pic.png, sw.js (a worker that must never run)
  '--probe-previews',                                             // after compile_done: project_info + both preview addresses
  // '--on-shutdown', 'exit'  '--max-events', '1'  '--client-name', 'claude-code'  '--relay-env', 'K=V'  '--wait-timeout', '5'
] });
const done = await agent.waitFor((s) => s.step === 'called' && s.tool === 'compile_done');
agent.called('get_attachment')[0].images;   // [{ mimeType: 'image/png', bytes, sha256 }] — what it saw
```

**Output**: one JSON object per line on stdout — `started`, `relay` (its pid, as soon as it runs),
`connected` (server info, negotiated version,
capabilities, instructions), `tools`, `called` (tool, arguments, `structuredContent`, `isError`, `images`),
`call-error` (code, message), `event`, `progress`, `list_changed`, `build` (`extras` with `--build-extras`), `probe`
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
`e2e/mcp-compile-loop.spec.ts` against the real server and relay, and by the cloud specs (`cloud-project`,
`cloud-preview`: `--build-extras` and `--probe-previews` in a hosted workspace).
