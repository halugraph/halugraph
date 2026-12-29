# client/tests — tests for the python agent client

These tests cover `templates/project/tools/cmd/halugraph-client`, the python client that the AI agent
uses to talk to the halugraph server (spec §6), and its launchers (spec §10): the file's own `sh` part
and `tools/cmd/halugraph-client.cmd`. New projects receive a verbatim copy of both (`tools/cmd/*` is
copied and chmod 755 on init). Its user-facing reference is `templates/project/tools/doc/halugraph-client.md`.

## Running

```bash
npm run test:py                                    # all python tests (≈ 20–40 s, 355 tests, 15 skipped on Linux)
npm run test:py -- -k Ping                         # extra arguments go to unittest
python3 -m unittest discover -s client/tests -p 'test_*.py' -v      # same thing (Windows: python)
cd client/tests && python3 -m unittest test_commands.AskTest -v      # one class
npx vitest run client/                             # the two real-server suites below (part of `npm test`)

# on real Windows, from WSL (spec §10):
node scripts/win-test.mjs --key client -- npm run test:py
```

`npm run test:py` is `scripts/test-py.mjs` and works on every platform: it runs unittest with the first
python ≥ 3.8 that answers a probe — `python3`, `python`, then (Windows) `py -3` — so the Microsoft Store
stub that a fresh Windows has as `python3` is skipped; `HALUGRAPH_TEST_PYTHON` picks one explicitly. It
sets `PYTHONDONTWRITEBYTECODE=1`. Typed by hand on Windows, use `python` (Python 3.11 here), never
`python3`.

On Windows the POSIX-only tests skip, each naming its reason and its counterpart: the unix-socket tests
(the client uses TCP there; each has a TCP twin), POSIX shell redirections, non-UTF-8 file names, direct
shebang execution (Git Bash / cmd.exe run it instead in `test_launcher.py`), the exec bit (Windows
counterpart: the `#!` Git Bash looks for), and SIGINT (Windows counterpart: Ctrl+Break). On Linux the 15
Windows-only tests skip (cmd.exe / PowerShell, `OpenProcess`, Ctrl+Break, drive-letter spellings).

Counts: on Linux 364 tests, 15 skipped (measured 2026-12-29, with *(discussion first)*). The last count recorded
on real Windows is from M4 (commit 1601dfc, 2026-09-30): 321 tests, 20 skipped. The Windows count of today's
suite is pending a run with `node scripts/win-test.mjs --key <key> -- npm run test:py`.

Two vitest suites run the client against the **real** server (both are part of `npm test`; they skip
themselves only when python3 is missing):

* `client/tests/client-server.test.ts` — the server as a subprocess (`node --import tsx src/server/cli.ts
  <tmp> --port 0 --no-open`, spawned with `spawnNodeWatched` from `src/server/testSpawn.ts` so it stops
  even when the runner is killed), exactly as an agent meets it: hello, wait, messages, dialogs, a full
  compile, `ping --wait` while the server starts late, a stray `ping` not counting as an agent, shutdown.
  The python suite itself starts no real server (only in-process `FakeServer` threads).
* `client/client.integration.test.ts` — the server in-process (`startServer`), **every** client command
  with its printed JSON and its effect on the server, plus a scripted fake agent doing a whole compile and
  *(discussion first)* a lead and a worker sharing one through a background task.

The python tests need only python ≥ 3.8 and its standard library (no pytest). They are run on 3.14
(Linux) and 3.11 (Windows, at M4) here (no older interpreter is installed); `test_compat.py` enforces
3.8-compatible syntax and APIs statically, for the client and for this suite.

`__pycache__/` is git-ignored here (`.gitignore`): `unittest discover` compiles the test modules before
any of them can switch bytecode off.

**Attachments (M3)** need no client command of their own: they reach the agent through `graph <g>
--resolved [--compile <id>]` (each node's `attachments` with `file`, `name`, `role`, `mime`,
`description`, `size`, `width` / `height`, `duration`) and through the compile snapshot
(`<paths.input>/assets/…`). What checks that: `src/shared/resolve.test.ts` (the resolved fields),
`src/server/instructions.test.ts` (the compile event's instructions), `templates/compile-procedure.test.ts`
(the documented commands on a resolved graph with embeds), `e2e/attachments-journey.spec.ts` (the real
client's `graph main --resolved --compile <id>` after an upload), and `test_docs.py` (the client
reference's `attachments` example parses).

## Layout

| file | what it covers |
|---|---|
| `hlgclient_support.py` | shared helpers (not a test): `load_client()`, `FakeServer`, `Reply`, `TempProject`, `run_inproc()`, `run_script()` |
| `test_discovery.py` | project root discovery: `--root`, `HALUGRAPH_ROOT`, the script's own location, cwd walk-up, spaces/unicode, symlinks |
| `test_transport.py` | unix socket first, TCP fallback via `util/instance.json` (only a small regular file is read: a FIFO / a link to `/dev/zero` on POSIX, a folder / an oversized file everywhere), stale socket/instance → exit 3, an `instance.json` of another root (copied project) or without `root` is refused, TCP only to local addresses, headers, HTTP error mapping and per-status hints (exit 2), socket timeout = wait + 30 s (capped at 3600 + 30; *(agent compiles)* `compile request` 100 s), Ctrl+C → 130 |
| `test_commands.py` | every command: HTTP method, path, query, JSON body, printed output; usage errors; edge cases; review regressions (`ReviewRegressionTest`); concurrency; *(agent compiles)* `CompileRequestTest`: `compile request` sends only the given `graph` / `reason`, blank values are usage errors, the server's refusals (400 / 409 / 429 / 507) come out byte for byte with `status`, a timeout exits 2 without `status`, a dropped connection exits 3; *(discussion first)* `TaskCommandTest`: `task start` / `update` / `show` send only what was given, a blank `--compile` or id is a usage error, no task command blocks; *(graphs by default)* `EditCommandTest`: `edit` sends the JSON of `--file` / `--ops` as it is (a list becomes `{ops}`), what is not JSON is a usage error, a refusal comes out with `status` |
| `test_cli.py` | the script as a real subprocess: `--help` for every command, exit codes, a copy inside a project (unix socket, or TCP on Windows), shebang execution, unicode/C locale/ASCII stdout, `--file -`, broken pipe, SIGINT (Ctrl+Break on Windows), closed stdin/stdout/stderr (`<&-`, `>&-`, `2>&-`), non-UTF-8 argv bytes and project paths |
| `test_compat.py` | python 3.8 syntax (`ast.parse(feature_version=(3, 8))`) for the client and this suite, no 3.9+ APIs (banned-name scan of the python part, after the sh launcher; no `\|` operator), stdlib-only imports, `tools/cmd/` = the client + its `.cmd` + *(M6)* the MCP relay `halugraph-mcp.mjs` (Node, tested in `templates/mcp-relay.test.ts`) |
| `test_launcher.py` | *(M4)* the launchers: the sh part picks `$HALUGRAPH_PYTHON`, `python3`, `python`, `py -3` — skipping a Microsoft Store stub, a python 2 or a silent impostor (fake interpreters on a PATH of stand-ins, through /bin/sh or Git Bash); exit 127 + JSON without python; for a Windows python it converts `$0` / `--root` / `--file` / `$HALUGRAPH_ROOT` with `cygpath` and turns MSYS conversion off (a recorder shows exactly what python receives); with the real PATH: text starting with `/` arrives verbatim, UTF-8 output, `/c/…` roots and files; cmd.exe (probe order, a `py` stub, a `.bat` shim, no python → 127, `HALUGRAPH_PYTHON`) and PowerShell on real Windows (exit codes; the documented `tools/cmd/halugraph-client` spelling resolving to the `.cmd` — what the `.claude/settings.json` PowerShell rules rely on; `ConvertFrom-Json` exact with the documented `[Console]::OutputEncoding` line); the shell eating `tools\cmd\…` backslashes as the troubleshooting row says; the file formats (LF polyglot that compiles without warnings, CRLF `.cmd`, labels, JSON error lines) everywhere |
| `test_platform.py` | *(M4)* platform behaviour of the client with the platform as a parameter: no unix sockets on Windows, named pipes are never socket candidates (an instance.json with `\\.\pipe\…` goes over TCP), UTF-8 stdout/stderr on a legacy (ASCII / cp1252) console unless `PYTHONIOENCODING` is set, `interruptible()` (requests in a worker thread on Windows: Ctrl+C lands at once), Ctrl+Break → KeyboardInterrupt, MSYS drive paths (`/c/…`) → `C:\…`, the start hint quoted for the platform's shell, the stale-pid probe (`OpenProcess` on Windows — `os.kill(pid, 0)` would kill); real Windows: every spelling of a root, walk-up, case-insensitive `instance.json` roots |
| `test_spec.py` | parses the command table of `docs/spec.md` §6.1: every spec command and flag exists in the parser, every implemented command is in the spec, defaults (540 s, +30 s, header) and exit codes match; *(agent compiles)* the 100 s of `compile request` (below a shell tool's 2-minute default) and what the client versions add (`0.2.0`: `compile request`; `0.3.0`: `task`; `0.4.0`, today's: `edit`) |
| `test_ping_wait.py` | `ping --wait S`: polls until halugraph answers — servers that start late (unix socket appearing, TCP port + `instance.json` written late, a stale socket replaced, connections dropped while it restarts), exit 3 with the last reason when the time is up, `--wait 0` = one attempt, an HTTP error answers at once, a hanging server cannot stretch the wait, bounded backoff (`request_until_up` with a fake clock), SIGINT while retrying → 130 (synchronised on the fake server's requests, no sleeps) |
| `test_sandbox.py` | *(M5)* inside Codex's network sandbox (`CODEX_SANDBOX_NETWORK_DISABLED=1`, measured with codex-cli 0.159.2: its own PID namespace, loopback and unix sockets blocked) every "not running" conclusion becomes exit 2 `cannot reach halugraph from inside the Codex sandbox (<reason>)` with the trust-the-folder hint, `ping --wait` stops at once, a reachable server still works, the marker `0` / empty / absent changes nothing; in-process and as a real process |
| `test_docs.py` | `tools/doc/halugraph-client.md` documents every command, flag (backticked, in the command's own section), exit code and event type; its JSON examples parse; every example command line in the doc and in every `--help` epilog parses with the real parser; no help text tells the agent to read the long reference first (AGENTS.md §8 names the everyday commands, *(manual split)* `process/client.md` has their flags — the help says so); `tools/README.md` explains the convention; every `tools/cmd/<name>[.ext]` has its `tools/doc/<name>.md` and every doc a tool (*(M6)* `halugraph-mcp.mjs` ↔ `halugraph-mcp.md`; a `<name>.cmd` needs `tools/cmd/<name>`); *(agent compiles)* the **Timeouts** paragraph names every socket timeout (also `compile request`'s), and the `message` event documents `origin` (never `compile request` for it) with an example of each kind, and every `compile request --graph` example (doc and `--help`) names a graph a new project seeds, with an App node |
| `fake-agents.test.ts` | *(M5)* vitest: the e2e harness's fake `claude` / `codex` CLIs (`e2e/fake-agents/`, `startProject({ fakeAgents })`): file formats, `--version` answers (defaults, overrides, the obsolete Codex), the launch log; against a real server: the launcher sees exactly the fakes (`HALUGRAPH_AGENT_PATH`: a CLI left out is missing although a real one is installed), and **Start agent** runs the fake in a real PTY tab with the prompt as one argument, it connects through this client (`hello` + `wait`) and answers a message (Linux and real Windows; on Windows it needs `e2e/parent-watch.mjs` to leave worker threads alone — it does, `isMainThread` — and would skip with that reason named if the guard went away); *(halugraph AI, spec §13.17)* the fake `opencode` with `OPENCODE_CONFIG` naming the `halugraph` provider, against the fake Gemini (every OS, run through node): the request OpenCode would send (path, the key from `{file:}`, no Origin, its `generationConfig`, AGENTS.md first), "halugraph AI said: …", a refusal (no hello, a typed line sent again), a retried 503, a missing key file, and your own AI without the provider |
| `client-server.test.ts` | vitest: the python client against the **real** server (`tsx src/server/cli.ts <tmp> --port 0`): hello, wait, messages, dialogs answered from the UI, problems, statuses, a full compile, `ping --wait` against a server that starts late, shutdown |
| `../client.integration.test.ts` | vitest: every client command against an in-process server (see Running) |

## Test helpers

* **`FakeServer(kind='tcp'|'unix', socket_path=…)`** is a threaded HTTP server that records every request
  as `Recorded(method, path, query, headers, body, json)` and answers with scripted replies:
  `server.script('POST', '/api/agent/wait', Reply(delay=0.3, body={...}))`. `Reply` can also return a
  non-2xx status, a raw body, or `close=True` (drop the connection without answering). Unscripted
  requests get sensible defaults (`/api/project` → a ProjectInfo, `/api/dialogs` → an open dialog).
* **`FakeServer(kind='tcp', port=N)`** binds a fixed port (pick a free one with `closed_port()`) — for
  a server that "starts late" on a port already written into `util/instance.json`. Start a server
  late with `threading.Timer(delay, server.start)`.
* **`HAS_UNIX_SOCKETS` / `@requires_unix`** — unix sockets exist (never on Windows). `FakeServer('unix')`
  and `make_stale_socket()` raise `SkipTest` with the reason themselves, but decorate such tests
  explicitly and give them a TCP twin. **`symlink_or_skip(test, target, link)`** skips only on Windows
  without the symlink privilege. **`posix_shell()`** is `/bin/sh`, or Git Bash on Windows (found via
  `git --exec-path`; `bash` on the Windows PATH is WSL's — never use it); **`shell_path()`** spells a
  Windows path the Git Bash way (`/c/…`).
* **`TempProject(name, tcp=True, unix=True)`** creates `<tmp>/<name>/.hlg` + `util/`, starts the
  requested fake servers (unix at `util/halugraph.sock`) and writes `util/instance.json` pointing at
  them. Always use it as a context manager or call `cleanup()`.
* **`run_inproc(argv, env=…, cwd=…)`** calls `client.run()` in-process with captured stdout/stderr and a
  clean environment (`env={}` by default, so the developer's `HALUGRAPH_ROOT` never leaks in). Use it for
  fast tests and to patch internals (`mock.patch.object(hlg, 'TCPConnection', …)`).
* **`run_script(argv, …)`** runs the script as a subprocess with `HALUGRAPH_ROOT` removed. Use it for
  true CLI behaviour: exit codes, signals, encodings.

## Rules for this suite

* **TDD.** Add the failing test first (usually in `test_commands.py` for a new command or flag), then
  change the client, then update `tools/doc/halugraph-client.md`. `test_docs.py` fails if a command or flag
  is missing from the doc.
* **Parallel-safe and hermetic.** Use temp dirs from `tempfile.mkdtemp`, port 0, unix sockets inside the
  temp project, and no fixed global paths. Never depend on the developer's environment.
* **Fast.** The whole python suite takes about 16–25 s (the `ping --wait` timing tests are most of it);
  keep it under 30 s. Scripted delays are fractions of a second, and long waits are cut short by stopping
  the fake server.
* **No bytecode in the template.** `hlgclient_support` sets `sys.dont_write_bytecode` before it loads the
  client, so no `__pycache__` ever appears in `templates/project/tools/cmd/` (that folder is copied into
  every project). `test_compat.py` checks that the folder holds exactly one file.

## Client design notes (for whoever changes the script)

* One file, no extension, stdlib only, python ≥ 3.8. Keep it importable: logic in functions, `main()`
  behind `if __name__ == '__main__':`.
* *(M4)* It is a **sh/python polyglot**: `#!/bin/sh`, then `"""":` (sh: the no-op `:`; python: a string
  that runs to the closing `"""`), then the launcher — probe `$HALUGRAPH_PYTHON` / `python3` / `python` /
  `py -3` with `-c` printing `halugraph-python <sys.platform>` (the Store stub, python 2 and impostors
  fail it), and for a `win32` python with `cygpath` around convert `$0`, `--root X`, `--root=X`,
  `--file X`, `--file=X`, `$HALUGRAPH_ROOT` (only values starting with `/`) and export
  `MSYS_NO_PATHCONV=1` / `MSYS2_ARG_CONV_EXCL=*`; then `exec`. No `"""` and no backslash inside that block
  (`test_launcher.py` checks), and every path ends in `exec` or `exit` (127 + JSON when nothing works).
  `halugraph-client.cmd` (CRLF) mirrors it for cmd.exe / PowerShell with `call` for the probes.
* *(M4)* Windows: `unix_sockets_available()` is False (TCP only, spec §10) and named-pipe paths are never
  socket candidates; `main()` switches stdout/stderr to UTF-8 unless `PYTHONIOENCODING` is set
  (`utf8_output`), installs Ctrl+Break → KeyboardInterrupt, and `Client.request` runs through
  `interruptible()` — a worker thread while the main thread waits in 0.1 s slices, because Windows only
  delivers Ctrl+C to a blocked `recv` when it returns. `pid_is_dead()` uses `OpenProcess` /
  `GetExitCodeProcess` via ctypes there (`os.kill(pid, 0)` terminates a process on Windows!).
  `native_path()` maps `/c/…` for `--root`, `HALUGRAPH_ROOT` and `--file`; `shell_quote()` quotes the start
  hint with `"…"` on Windows.
* Pipeline: `build_parser()` → `plan(args)` returns a `Plan(method, path, query, body, timeout,
  transform)` → `find_root()` → `Client(root).request()` → optional `transform` (`ask`, `ping`) →
  pretty JSON. `run(argv, env, cwd, stdout, stderr, script_path)` never raises and returns the exit code.
* Usage errors, including argparse's own, raise `ClientError(EXIT_USAGE)` and print JSON; argparse must
  never call `sys.exit` or swap `sys.stdout` (see `_Parser`). Help text is written to the stream given to
  `run()`, so concurrent in-process runs are safe.
* Exit codes: 0 ok · 1 usage (incl. empty ids, a body over 10 MB) · 2 request failed (HTTP ≥ 400,
  timeout, invalid JSON, or an unexpected client exception reported as `halugraph-client internal error`)
  · 3 not running (no socket/instance, connection refused, stale pid, foreign instance.json, connection
  dropped) · 130 interrupted. `run()` answers every failure in JSON; only a broken stdout pipe escapes it
  (to `main()`, which exits quietly). A closed stdout/stderr (`None` streams) never changes the exit code.
* The TCP fallback refuses an `instance.json` whose pid is dead. Otherwise a stale file could point at
  a port that another project's server has since taken.
* *(M6 review)* `read_instance` reads only a regular file of at most 1 MiB (`os.stat` first): a FIFO as
  `util/instance.json` blocked the client forever and a link to `/dev/zero` grew it to GBs in seconds (the
  MCP relay follows the same rule).
* `instance.json` is ignored unless its `root` is this project (`os.path.samefile`, so symlinks and
  case-insensitive filesystems are fine; a missing `root` is not trusted, spec §5.2 always writes it).
  A project copied while halugraph runs would otherwise talk to the original project's server, over TCP
  or over its temp-dir socket.
* The TCP fallback only connects to this machine (`is_local_address`: `localhost`, loopback, or an
  address a socket can bind to locally). An `instance.json` committed into a cloned repo therefore
  cannot route the agent, and the event `instructions` it obeys, to a remote host.
* `--timeout` values are capped at 3600 (the server's own clamp); `1e300` used to overflow
  `socket.settimeout`.
* Text sent on the wire goes through `wire_text()`: undecodable argv bytes (surrogate escapes) become
  U+FFFD. Filesystem paths (`--root`, `--file`) keep their surrogates so the OS finds them.
* `ping --wait S` (`request_until_up`) retries only "not running" (exit 3) and request timeouts, pausing
  0.2 s doubling to 1 s and never past the deadline; each attempt's socket timeout is the time left
  (1–30 s). An HTTP error is an answer (exit 2 at once); when the time is up it exits 3 naming the last
  reason. The output adds `waited` (seconds). It replaces `sleep` loops in the agent docs.
* An empty `--compile ""` is a usage error wherever it narrows an operation (`errors clear`, `graph`):
  it must never silently widen to "clear everything" or "read the live files".
* *(agent compiles)* `compile request` sends `{graph?, reason?}` as given (the server trims the reason and picks
  the main graph without `--graph`) with a 100 s socket timeout (`COMPILE_REQUEST_TIMEOUT`: the request may wait
  for a running save or pull, yet the client exits 2 before a shell tool's 2-minute default kills it).
  `CLIENT_VERSION` is a contract: halugraph reads a project's copy to decide whether the `message` text may
  tell the agent to request compiles (`0.2.0` and later, spec §6.1 / §6.2), and whether the `compile` and `message`
  texts may offer background tasks (`0.3.0` and later, §6.6).
* *(graphs by default)* `edit` (`0.4.0`) checks only that the text is a JSON object or list: halugraph names the operation or field
  that is wrong, so there is one set of messages. Its 100 s socket timeout is there for the reason `compile request` has one.
* *(discussion first)* `task show ""` is a usage error, never the list; `task start --compile ""` never a task without
  a compile. Cancelling a task is the user's (the UI): the client has no command for it.
