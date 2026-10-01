# e2e/fake-agents — fake `claude` / `codex` CLIs for launcher tests (M5, spec §11)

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

**Windows note:** a terminal only works in a server whose `--import e2e/parent-watch.mjs` preload leaves
worker threads alone — node-pty reads ConPTY output in a worker, which inherits `--import`.
