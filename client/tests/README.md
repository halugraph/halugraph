# client/tests — tests for the python agent client

These tests cover `templates/project/tools/cmd/vibegraph-client`, the python3 client that the AI agent
uses to talk to the vibegraph server (spec §6). New projects receive a verbatim copy of the script
(`tools/cmd/*` is copied and chmod 755 on init). Its user-facing reference is
`templates/project/tools/doc/vibegraph-client.md`.

## Running

```bash
npm run test:py                                    # all python tests (≈ 10 s)
python3 -m unittest discover -s client/tests -p 'test_*.py' -v      # same thing
cd client/tests && python3 -m unittest test_commands.AskTest -v      # one class
npx vitest run client/tests                        # client ↔ real server (skipped until src/server exists)
```

The python tests need only python3 ≥ 3.8 and its standard library (no pytest). They are run on 3.12
here (no older interpreter is installed); `test_compat.py` enforces 3.8-compatible syntax and APIs
statically, for the client and for this suite.

`__pycache__/` is git-ignored here (`.gitignore`): `unittest discover` compiles the test modules before
any of them can switch bytecode off.

## Layout

| file | what it covers |
|---|---|
| `vgclient_support.py` | shared helpers (not a test): `load_client()`, `FakeServer`, `Reply`, `TempProject`, `run_inproc()`, `run_script()` |
| `test_discovery.py` | project root discovery: `--root`, `VIBEGRAPH_ROOT`, the script's own location, cwd walk-up, spaces/unicode, symlinks |
| `test_transport.py` | unix socket first, TCP fallback via `util/instance.json`, stale socket/instance → exit 3, an `instance.json` of another root (copied project) or without `root` is refused, TCP only to local addresses, headers, HTTP error mapping and per-status hints (exit 2), socket timeout = wait + 30 s (capped at 3600 + 30), Ctrl+C → 130 |
| `test_commands.py` | every command: HTTP method, path, query, JSON body, printed output; usage errors; edge cases; review regressions (`ReviewRegressionTest`); concurrency |
| `test_cli.py` | the script as a real subprocess: `--help` for every command, exit codes, a copy inside a project, shebang execution, unicode/C locale/ASCII stdout, `--file -`, broken pipe, SIGINT, closed stdin/stdout/stderr (`<&-`, `>&-`, `2>&-`), non-UTF-8 argv bytes and project paths |
| `test_compat.py` | python 3.8 syntax (`ast.parse(feature_version=(3, 8))`) for the client and this suite, no 3.9+ APIs (banned-name scan, no `\|` operator), stdlib-only imports, single executable file |
| `test_spec.py` | parses the command table of `docs/spec.md` §6.1: every spec command and flag exists in the parser, every implemented command is in the spec, defaults (540 s, +30 s, header) and exit codes match |
| `test_docs.py` | `tools/doc/vibegraph-client.md` documents every command, flag, exit code and event type; its JSON examples parse; every example command line in the doc and in every `--help` epilog parses with the real parser; `tools/README.md` explains the convention |
| `client-server.test.ts` | vitest: the python client against the **real** server (`tsx src/server/cli.ts <tmp> --port 0`): hello, wait, messages, dialogs answered from the UI, problems, statuses, a full compile, shutdown |

## Test helpers

* **`FakeServer(kind='tcp'|'unix', socket_path=…)`** is a threaded HTTP server that records every request
  as `Recorded(method, path, query, headers, body, json)` and answers with scripted replies:
  `server.script('POST', '/api/agent/wait', Reply(delay=0.3, body={...}))`. `Reply` can also return a
  non-2xx status, a raw body, or `close=True` (drop the connection without answering). Unscripted
  requests get sensible defaults (`/api/project` → a ProjectInfo, `/api/dialogs` → an open dialog).
* **`TempProject(name, tcp=True, unix=True)`** creates `<tmp>/<name>/.vg` + `util/`, starts the
  requested fake servers (unix at `util/vibegraph.sock`) and writes `util/instance.json` pointing at
  them. Always use it as a context manager or call `cleanup()`.
* **`run_inproc(argv, env=…, cwd=…)`** calls `client.run()` in-process with captured stdout/stderr and a
  clean environment (`env={}` by default, so the developer's `VIBEGRAPH_ROOT` never leaks in). Use it for
  fast tests and to patch internals (`mock.patch.object(vg, 'TCPConnection', …)`).
* **`run_script(argv, …)`** runs the script as a subprocess with `VIBEGRAPH_ROOT` removed. Use it for
  true CLI behaviour: exit codes, signals, encodings.

## Rules for this suite

* **TDD.** Add the failing test first (usually in `test_commands.py` for a new command or flag), then
  change the client, then update `tools/doc/vibegraph-client.md`. `test_docs.py` fails if a command or flag
  is missing from the doc.
* **Parallel-safe and hermetic.** Use temp dirs from `tempfile.mkdtemp`, port 0, unix sockets inside the
  temp project, and no fixed global paths. Never depend on the developer's environment.
* **Fast.** The whole python suite must stay well under 20 s. Scripted delays are fractions of a second,
  and long waits are cut short by stopping the fake server.
* **No bytecode in the template.** `vgclient_support` sets `sys.dont_write_bytecode` before it loads the
  client, so no `__pycache__` ever appears in `templates/project/tools/cmd/` (that folder is copied into
  every project). `test_compat.py` checks that the folder holds exactly one file.

## Client design notes (for whoever changes the script)

* One file, no extension, `#!/usr/bin/env python3`, stdlib only, python ≥ 3.8. Keep it importable:
  logic in functions, `main()` behind `if __name__ == '__main__':`.
* Pipeline: `build_parser()` → `plan(args)` returns a `Plan(method, path, query, body, timeout,
  transform)` → `find_root()` → `Client(root).request()` → optional `transform` (`ask`, `ping`) →
  pretty JSON. `run(argv, env, cwd, stdout, stderr, script_path)` never raises and returns the exit code.
* Usage errors, including argparse's own, raise `ClientError(EXIT_USAGE)` and print JSON; argparse must
  never call `sys.exit` or swap `sys.stdout` (see `_Parser`). Help text is written to the stream given to
  `run()`, so concurrent in-process runs are safe.
* Exit codes: 0 ok · 1 usage (incl. empty ids, a body over 10 MB) · 2 request failed (HTTP ≥ 400,
  timeout, invalid JSON, or an unexpected client exception reported as `vibegraph-client internal error`)
  · 3 not running (no socket/instance, connection refused, stale pid, foreign instance.json, connection
  dropped) · 130 interrupted. `run()` answers every failure in JSON; only a broken stdout pipe escapes it
  (to `main()`, which exits quietly). A closed stdout/stderr (`None` streams) never changes the exit code.
* The TCP fallback refuses an `instance.json` whose pid is dead. Otherwise a stale file could point at
  a port that another project's server has since taken.
* `instance.json` is ignored unless its `root` is this project (`os.path.samefile`, so symlinks and
  case-insensitive filesystems are fine; a missing `root` is not trusted, spec §5.2 always writes it).
  A project copied while vibegraph runs would otherwise talk to the original project's server, over TCP
  or over its temp-dir socket.
* The TCP fallback only connects to this machine (`is_local_address`: `localhost`, loopback, or an
  address a socket can bind to locally). An `instance.json` committed into a cloned repo therefore
  cannot route the agent, and the event `instructions` it obeys, to a remote host.
* `--timeout` values are capped at 3600 (the server's own clamp); `1e300` used to overflow
  `socket.settimeout`.
* Text sent on the wire goes through `wire_text()`: undecodable argv bytes (surrogate escapes) become
  U+FFFD. Filesystem paths (`--root`, `--file`) keep their surrogates so the OS finds them.
* An empty `--compile ""` is a usage error wherever it narrows an operation (`errors clear`, `graph`):
  it must never silently widen to "clear everything" or "read the live files".
