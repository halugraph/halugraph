# PROCESS.md — how template work is done (`templates/`)

Follows the repo-wide [`../PROCESS.md`](../PROCESS.md); this adds what is specific to the template.

## Loop for every change

1. **Spec check** — `docs/spec.md` §2–§4, §6, §8 are binding. Deviations go into the spec (through its
   owner) in the same change.
2. **Red** — write the failing test first:
   - runtime behaviour → `runtime.test.ts` (Node, stubbed browser APIs) or `runtime-dom.test.ts` (jsdom);
   - the vite-app template (tsconfig, package.json, reference compile, what tsc accepts/rejects, the
     built app) → `vite-app.test.ts`;
   - the python client in `project/tools/cmd/` → `client/tests/test_*.py`;
   - a new/changed shell command in `process/compile.md` → the `CMD` table in `compile-procedure.test.ts`
     (run through Git Bash on Windows; the `/`-argument guard covers it automatically);
   - the launchers (`tools/cmd/halugraph-client` sh part, `halugraph-client.cmd`) → `client/tests/test_launcher.py`;
   - *(M6)* the MCP relay `tools/cmd/halugraph-mcp.mjs` → `mcp-relay.test.ts` (a pure helper: through the library
     import; behaviour: the spawned relay against `FakeHalugraph` in `mcpRelayHarness.ts`); `_mcp.json`, the MCP
     keys of `_claude/settings.json` / `_codex/config.toml`, AGENTS.md §13, `tools/doc/halugraph-mcp.md` →
     `mcp-template.test.ts`;
   - *(OpenCode)* `opencode.json` (its literal is in spec §6.5: change both), what it lets OpenCode do, and the docs
     that name OpenCode → `opencode.test.ts` (the verdicts with the matcher copy `opencodeRules.ts`; a new matcher
     behaviour first in `opencodeRules.test.ts`, from OpenCode's own tests at the version's tag); the fake model and
     its runner → `opencodeFakeModel.test.ts`;
   - *(plugins)* the plugin keys and deny rules of `_claude/settings.json` (spec §2.1's literals and list: change
     both), `claude-plugins-catalog.json`, compile.md Step 7 item 5 / §8 *Skills*, AGENTS.md §5's skill line →
     `claude-plugins.test.ts`; halugraph's skills (`_claude/skills/` and `_codex/skills/`: edit both copies) →
     `skills.test.ts`; the opt-in harness → `claudeTestEnv.test.ts`, `claudeFakeApi.test.ts`;
   - `.gitattributes` → the `check-attr` / `autocrlf` tests in `templates.test.ts`;
   - structure/content rules (files, node types, graphs, doc consistency) → `templates.test.ts`;
   - anything the real `src/shared` or the spec tables decide (YAML diagnostics, validator findings,
     canonical format, resolution, subgraph interfaces, spec §3.4/§4/§4.3/§6.1/§6.2) → `seed.test.ts`.
   Cover empty and malformed input, unicode and spaces in paths, repeats (idempotency), timing
   (microtasks, frames, timers) and the browser realities (user activation, permissions denied).
3. **Green** — implement. Keep `hlg-runtime.ts` dependency-free, `any`-free and its API additive.
4. **Refactor** — then re-read what you changed **as its reader**: as a Claude Code agent that has only
   `AGENTS.md`, the procedures and a compile event; as an artist who never saw the code.
5. **Verify**
   ```bash
   npx vitest run templates/                     # all template tests (the slash excludes src/server/templates.test.ts)
   node scripts/agent-files-known.mjs            # (M7, zip) an agent file changed (AGENTS.md, CLAUDE.md, _claude/, _codex/, _mcp.json, opencode.json, process/, tools/cmd/, tools/doc/): regenerate the known ids (spec §13.15; agentFiles.test.ts fails until you do)
   npx tsc --noEmit -p templates/tsconfig.json   # must print nothing
   npm run test:py                               # when tools/ changed (client/tests; finds a working python on any OS)
   # on real Windows (WSL interop, spec §10) — when commands, the client or file handling changed:
   node scripts/win-test.mjs --key tpl -- npx vitest run --project node templates/
   node scripts/win-test.mjs --key tpl -- npm run test:py
   # (M6) the MCP template with the real agent CLIs (no model, scratch HOME / CODEX_HOME; never your own ~/.claude*):
   HALUGRAPH_TEST_CLAUDE=$(command -v claude) HALUGRAPH_TEST_CODEX=<path to a current codex> npx vitest run templates/mcp-template.test.ts
   # (M6) the relay on the oldest Node it supports (a Node 18 binary in a scratch folder: `npm pack node-linux-x64@18`):
   HALUGRAPH_TEST_RELAY_NODE=<scratch>/package/bin/node npx vitest run templates/mcp-relay.test.ts templates/mcp-template.test.ts
   # (plugins) the real Claude Code against the plugins, the deny rules and the sessions — at every Claude Code version
   # bump, every change of the deny rules or the plugin keys, and before each release (never a model: claudeTestEnv.ts,
   # the fake API; `marketplace add` / `git fetch` reach GitHub — and Claude Code may contact Anthropic's non-model
   # endpoints there with the dummy key —; the sessions run in an empty network namespace, with recording shims and the
   # guards of claudeTestEnv.ts should a deny rule fail; HALUGRAPH_TEST_CLAUDE_NO_NAMESPACE=1 runs them on loopback,
   # as Windows and macOS do):
   HALUGRAPH_TEST_CLAUDE=$(command -v claude) HALUGRAPH_TEST_CLAUDE_PLUGINS=1 HALUGRAPH_TEST_CLAUDE_SESSION=1 npx vitest run templates/claude-plugins.test.ts
   # a pin bump of a marketplace: HALUGRAPH_TEST_CLAUDE_PLUGINS_COMMIT_<MARKETPLACE>=<commit> (e.g. …_ANTHROPIC_AGENT_SKILLS) on
   # the same line, with the image's Claude Code (CLAUDE_CODE_VERSION, `npm install --prefix <scratch>
   # @anthropic-ai/claude-code@<version>`), and the same variables on halugraph.com's real seed build (spec §13.4: the
   # seed script and its check, the sessions offline against the check's stub; also at every CLAUDE_CODE_VERSION bump):
   HALUGRAPH_TEST_CLAUDE=<claude> HALUGRAPH_TEST_CLAUDE_PLUGINS=1 HALUGRAPH_TEST_CLAUDE_SESSION=1 npx vitest run src/cloud/wsd/claudePluginsSeed.test.ts -t 'opt-in'
   # when both pass, the commit goes into claude-plugins-catalog.json (and checkedWith = the version) and
   # deploy/workspace/versions.env together (deploy/ornio/README.md, step 7)
   # (manual split) what each real CLI loads of the manual. TMPDIR must not lie in a Claude Code session's scratchpad
   # (…/claude…/<session>/scratchpad): Claude Code 2.1.358 loads no CLAUDE.md there, and four of its cases fail:
   HALUGRAPH_TEST_CLAUDE=<claude> HALUGRAPH_TEST_CODEX=<codex> HALUGRAPH_TEST_OPENCODE=<opencode> npx vitest run templates/manual-load.test.ts templates/skills.test.ts
   # when agents/compiles/package.json changed (needs the network; also run it through win-test):
   HALUGRAPH_TEST_NPM_INSTALL=1 npx vitest run templates/toolchain-install.test.ts
   # (OpenCode) the real OpenCode, installed into a scratch prefix (never your own; its install script must run):
   npm i -g --prefix <scratch> opencode-ai@<version>
   HALUGRAPH_TEST_OPENCODE=<scratch>/bin/opencode npx vitest run templates/opencode.test.ts
   # (Windows: <scratch>\opencode.cmd through scripts/win-test.mjs — the test runs the opencode.exe next to it)
   ```
6. **Docs** — keep the pairs listed in `AGENTS.md` rule 7 in sync, update `README.md` here when the
   layout or the tests change, and add a CHANGELOG line.

## Content review checklist (before calling a change done)

- [ ] No contradiction between `project/AGENTS.md`, `process/*.md`, `tools/README.md`,
      `tools/doc/halugraph-client.md`, the node texts and the spec (event table §6.2, client commands
      §6.1, server notifications §5.6, folders §8).
- [ ] Nothing the server already does is repeated by the agent (toasts on `compile done`, git commits).
- [ ] Every event outcome has an instruction: compile/cancel races (a compile cancelled while queued),
      `ask` answered / pending / cancelled, `wait` killed or failing, halugraph stopped.
- [ ] Seeded graphs: `seed.test.ts` passes with no new `ALLOWED` entry (fix the content instead).
- [ ] Every command shown to the agent is runnable from the project root as written — in bash on
      Linux / macOS and in Git Bash with Windows Node (tests cover this; run them on Windows too).
- [ ] Node texts: Web APIs named, data type per port, defaults and ranges, unwired/NaN/denied cases,
      what "done" means; no instance-specific behaviour.
- [ ] Examples: actions read like an artist wrote them; the comment explains the patch; layout is
      readable left → right.
- [ ] The runtime README documents every export and every behaviour a generated module relies on.
- [ ] Every code example the agent imitates (compile.md §4, the vite-app README) type-checks — the
      tests compile them verbatim; keep their first-line path comments.
- [ ] `project/AGENTS.md` stays lean (it is loaded into every agent session; a test caps its size), its §8
      names every command and *(manual split)* `process/client.md` has every flag; a rule the loop needs stays
      in AGENTS.md, never only in a notes file (spec §2.3); `npx vitest run templates/manual.test.ts`.
- [ ] Write the module an agent would write for each node family you touched (DOM, audio, MIDI,
      speech, WebSocket/fetch, canvas/WebGL, typed arrays) into a scratch compile and type-check it:
      every cast or `TS…` error it needs is either fixed in the runtime's types or documented in
      `process/compile.md` §4.4 / Step 10 (with a test).
- [ ] Every error marker in the Step 10 tables is produced by a test, and the documented read-out
      (`grep -v '^    at ' …/build.log`) shows it.

## Manual end-to-end check (when the procedure or the runtime changed a lot)

The automated tests cannot run a real Claude Code agent. Once the server exists:

```bash
halugraph init /tmp/hlg-manual --name "manual check" --description "templates smoke test"
halugraph /tmp/hlg-manual                 # opens the UI
cd /tmp/hlg-manual && claude              # say: Read AGENTS.md and strictly follow it.
```

Compile `examples/hello-button`, then `examples/synth` (audio unlock on the first click, also on a
phone or with touch emulation), then change one action and compile again (incremental reuse in
`plan.md`). Note anything the agent misunderstood and fix the text that misled it.

**Codex (M5).** Repeat with `codex "Read AGENTS.md and strictly follow it."` (a current `@openai/codex`,
`codex --version` → `codex-cli X.Y.Z`; answer the trust question). Check that `hello --name Codex` and every
client command run without an approval prompt (`.codex/rules/halugraph.rules`), that `wait --timeout 280`
is polled through "Process running with session ID N" without a second `wait`, and that an untrusted
folder gives the client's *Codex sandbox* error (exit 2), not "halugraph is not running".

Without a model account, the `.codex/` files can still be checked end to end with a mock model (how M5
verified them, codex-cli 0.159.2): a scratch `CODEX_HOME/config.toml` with a `[model_providers.mock]`
pointing at a tiny local Responses-API server that scripts `exec_command` calls, the seeded project marked
`trust_level = "trusted"`, then `codex exec --skip-git-repo-check "…"` in the project. Seen then: the header
says `sandbox: workspace-write` (config.toml loaded), `hello` and `notify` succeed and the Agent panel shows
*Agent is ready* or *Agent is working*; with the rules file removed the client reports the Codex sandbox (exit 2); untrusted, the
header says `sandbox: read-only` and the client is blocked. `templates/codex.test.ts` runs
`codex execpolicy check` on the rules when `HALUGRAPH_TEST_CODEX=<path to codex>` is set.

**OpenCode.** With a signed-in provider (`opencode auth login`, or an API key — not OpenCode Zen's free
model, unless that is what you mean to test), start it from halugraph's **Start agent** → OpenCode (the launch
line carries `--prompt` once halugraph sees a model; without one it starts plain `opencode` and the progress shows
the prompt to type). Check that it calls `halugraph_hello` (`{}`: the manual asks for no name) and the Agent panel shows
*Agent is ready* and **Connected via MCP**, that `agent.name` in `GET /api/state` is `OpenCode`, that it keeps the `wait_for_event` loop, that one compile runs through with no
permission question for the procedure's commands and edits (anything else asks in its tab), and that
`opencode mcp list` in the project says `✓ halugraph connected`. Note what the agent misunderstood.

**The recurring OpenCode run** (OpenCode ignores config keys it does not know, so a new version can silently
drop halugraph's tools, the Git Bash shell or the permission rules — spec §6.5, §11.10). At least monthly, and
always before a version is added to `OPENCODE_CHECKED_VERSIONS` (`src/server/terminal/agents.ts`) or the
workspace image's `OPENCODE_VERSION` is bumped: install `npm view opencode-ai version` into a scratch prefix and
run the opt-in suite with it (above), on Linux and through `scripts/win-test.mjs` on Windows. A failure is
fixed — in `opencode.json` and spec §6.5 together — or recorded (a finding in the review log below, the spec's
"to be verified" list) before the version is added; a version enters the list only after a passing run.

## Manual MCP check (M6)

`mcp-template.test.ts` runs the real CLIs when asked to (above). By hand, in a seeded project (`halugraph init
/tmp/hlg-mcp`), with a scratch `HOME` that holds a `.claude.json` of `{"hasCompletedOnboarding": true,
"projects": {"/tmp/hlg-mcp": {"hasTrustDialogAccepted": true}}}`: `claude mcp list` says `✔ Connected` (also
while halugraph is not running: the relay answers the health check), `⏸ Pending approval` without the trust
entry; `codex mcp list` with a scratch `CODEX_HOME` whose `config.toml` trusts the folder lists `halugraph`.
A real model run (Claude Code and Codex keeping the `wait_for_event` loop for hours) is M8.

## Review log

- **2026-12-30, newer agent CLIs (spec §2.1, §2.3, §6.5, §11.6, §11.7, §13.4).** The workspace image moves to Claude Code 2.1.358, Codex 0.180.0
  and OpenCode 1.19.6. The opt-in suites ran on Linux x64 with scratch homes and fake models. **Not run: Windows**, although the rule above
  asks for it before a version enters `OPENCODE_CHECKED_VERSIONS`: 1.19.6 is in the list for the Linux image, and the Windows run
  is still to be done. Findings: Codex 0.180 lists skills without descriptions (`omit_skill_descriptions`, off in `_codex/config.toml`;
  0.159.3 and 0.160.0 accept the key) and cancels a call at its time-out, which 0.160 did not; its background daemon keeps a copy of Codex in the home (off in
  the image). Claude Code 2.1.358 asks *Trust this folder?* and loads no `CLAUDE.md` from a session's scratchpad, so `manual-load.test.ts`
  needs a `TMPDIR` elsewhere. OpenCode's matcher, permission module and config lists are unchanged; it has two more overflow patterns.
  Not measured again: a computer where Claude Code must first clone a missing marketplace (its release notes for 2.1.349 change that case).

- **2026-10-08, OpenCode denies (spec §2.1, §6.5).** The plugins build's question 5: `opencode.json` now ends its
  `bash` rules with `_claude/settings.json`'s `Bash` denies (25: a `Bash(x)` beside a `Bash(x *)` drops out). Measured
  first with OpenCode 1.18.34 (`opencode run`, the fake model, inside `bwrap --unshare-net`, recording shims first on
  the PATH): without the denies 13 of 35 spellings ran (`npm install -g` under `"npm install *"`, `npm exec … playwright
  install`, `node …/playwright/cli.js install`) and the rest asked; the denies after the allows refused all 35; the
  same denies before the allows — even an exact `"npm install -g left-pad": "deny"` — let those 13 run again: the key
  order decides (last match), as `opencodeRules.ts` models it. Trap: `opencode debug agent build --tool bash` runs the
  tool **without** the permission check (a shim recorded the `pip install`) — measure rules with `opencode run`.
  Mutations: each of the 25 denies dropped (template, spec and the docs' copy together) fails a test; the denies moved
  before the allows fail the default run and the real-OpenCode run (the npm shim recorded 11 installs); a matcher
  where a deny always wins fails the measurement test.

- **2026-10-08, plugins and skills (spec §2.1, §8).** The owner asked for Claude Code plugins in the template
  ("frontend-design and others related to multimedia art", "our own skills but also example-skills"). The template
  turns on `frontend-design@claude-plugins-official` and `example-skills@anthropic-agent-skills` (declaring that one
  marketplace), ships eight `hlg-` skills twice (`_claude/skills/`, `_codex/skills/`), and bounds every skill in
  compile.md §8 (Step 7 item 5 for design skills; the `check.mjs` request guard). Measured again with Claude Code
  2.1.294 (`claude-plugins.test.ts` opt-in, bwrap — `unshare -rn` is refused by AppArmor here): an untrusted `-p`
  session ignores the project's allow rules (stderr says so) but applies its deny rules and loads both plugins with
  `CLAUDE_CODE_SYNC_PLUGIN_INSTALL=1` (none without); `-p` runs in auto mode by default, where the deny rules
  still answer first; `claude plugin details` writes into the home's plugin cache (so the upstream check uses a home
  of its own); `claude plugin marketplace add` also declares the marketplace in the user's settings (the test homes
  drop that declaration). Upstream had moved past the catalogue's commits by then (official `b78ac49c`, skills
  `683bc88e`); the criteria held at both tips. *Review fixes:* without a network namespace (Windows, macOS, a
  Linux without bwrap) a denied command is stopped only by the rule under test, so `claudeTestEnv` now also sets
  OpenCode's guards, a scratch npm prefix and browsers folder, `PIP_REQUIRE_VIRTUALENV` / `PIP_NO_INDEX`,
  `UV_OFFLINE`, and the session check puts recording shims first on the PATH (a regression is a failed test, not a
  run: checked by allowing `npm install -g` and `opencode run` in a scratch copy on loopback — both recorded, the
  real global prefix untouched); `Bash(codex exec*)` became `codex exec` / `codex e` with and without arguments
  (it also blocked `codex execpolicy check`; the alias `e` was open) — 33 spellings, re-measured on 2.1.294;
  compile.md §8's *One deliverable* exempts AGENTS.md §7's scratch, notes and helper tools; the vite-app
  `style.css` no longer stops CSS animations under reduced motion (Step 7 item 5: calm, never stop).

- **2026-10-08, manual split (spec §2.3).** The owner asked to split the template's AGENTS.md into more files with
  AGENTS.md as the index. AGENTS.md (19569 → 15015 bytes, budget 19700 → 15500) keeps THE LOOP, every rule the
  loop and its safety need, and all 13 headings (cited by the server, the frozen relay, the client's `--help`,
  `tools/doc` and `process/`); the client's command table moved to `process/client.md` (byte copies but two
  `(AGENTS.md §N)` citations), §5 / §6 shrank to pointers at `process/*.md`, and each agent's own non-loop text
  went to `process/agent-<agent>.md`, loaded by that agent's own mechanism (`CLAUDE.md`'s second line,
  `opencode.json` `instructions`; Codex has none — §12 keeps its rules and names its notes). The rule for a wait
  that comes back unfinished ("moved to the background", a background task) moved from §13 to §2, for every
  agent. Notes are lead-only (Claude Code's general-purpose subagent and OpenCode's `general` load them too),
  stand alone (`halugraph init` adds them next to older manuals: `manual.test.ts` pairs them with the manuals at
  d40f3a4 and 34c5c1d) and hold no loop command. Measured with the real Claude Code 2.1.294 in a bwrap network
  namespace against `claudeFakeApi.ts` (`manual-load.test.ts`): the main request, the subagent's, the one after it
  and the first after `/compact` + `--resume` carry AGENTS.md and exactly Claude Code's notes. 2.1.294 ends each
  request with a `system` message (the environment), so the fake API takes a step when the last message *apart
  from system messages* is the user's. `unshare -rn` is refused on Ubuntu 26.04 (AppArmor restricts unprivileged
  user namespaces); bwrap's profile allows one, so the test tries `unshare -rn`, then `bwrap --unshare-net`.
  The independent review found five rules that had left AGENTS.md without reaching the compile path; each is back
  where the agent meets it (compile.md Steps 1, 2 and 10, AGENTS.md §5 / §6, `client.md`'s `errors` row; +98 bytes
  in AGENTS.md), pinned by `manual.test.ts` 11. It also found that each Claude Code run left
  `<tmp>/claude-<uid>/<project>/` behind: the CLIs now get a temp folder under the test's own, and a test checks
  the real one.

- **2026-10-03, OpenCode support (WP4: template + template tests).** `opencode.json` (spec §6.5's literal,
  measured with the real 1.18.34) is checked three ways: byte for byte against the spec, against a vendored
  subset of OpenCode's config schema (a typo guard only), and by its verdicts — spec §11.10's table computed from
  the file's rules with a copy of OpenCode's matcher (`opencodeRules.ts`, MIT, the cases of OpenCode's own tests).
  OpenCode's `*` crosses `/`, so Claude's `Edit(agents/compiles/*/input/**)` is spelt by the compile id's shape
  (suffixes up to two digits; the three-digit gap and the `?`-matches-`/` false positive are recorded by tests).
  AGENTS.md grew by 81 bytes (19488 → 19569: §1 tool names and hello name, §7, §11 "your Bash tool", §13); its
  budget moved to 19700 in one constant, `agentsMdBudget.ts`. The opt-in run (`HALUGRAPH_TEST_OPENCODE`) drives
  the real OpenCode with a scripted fake model: `opencode run` stops at the first rejected question unless
  `experimental.continue_loop_on_deny` is set — the injected test config sets it, so one run checks every case;
  a denied rule never stops the loop. `opencode run` answers questions only for its own session: a subagent's
  question would hang, so the subagent check uses a denied command only.

- **2026-10-01, M6 verification (key `verify`; Linux + real Windows) — a flake in the watchdog test, fixed in
  the test.** The first full Windows vitest run failed `mcp-relay.test.ts` › "the agent CLI is killed hard
  and its pipes stay open …" at `expect(r.stdinOpen()).toBe(true)`, checked after `await r.exitWithin(5000)`:
  the busy runner saw the stand-in CLI's exit only after the relay's watchdog (it looks every 2 s) had
  already ended the relay — and the relay's exit closes the test's end of the stdin connection. Reproduced
  on Linux and on real Windows by delaying that check 2.5 s (the same "expected false to be true"). The
  relay is right; the test now checks the precondition before the kill (the test holds its end open and
  never closes it) and proves the cause from the relay's own log, which names only the first reason:
  `stopping (the agent CLI is gone)`, never `stopping (end of stdin | stdin closed | stdin error)`. Green
  with the 2.5 s delay on both OSes and 3 × on Linux without it; mutation-checked (scratch copies, restored,
  `cmp`): the watchdog's parent check disabled → red (the relay never exits); the test's end of stdin closed
  at the kill (a CLI death that closes the pipe) → red (the log names the end of stdin). No product change.

- **2026-10-01, M6 final-review fix (key `watchdog`; Linux + real Windows) — a relay never outlives its agent
  and never piles anything up.** The server review once found two orphaned relays (parent `/init`, fds 0 and 1
  sockets), one at 99% CPU and 13.8 GB RSS and growing. Cause, very likely but not proven for those two
  processes: the relay-template review's `instance.json` probe of the same minute — a relay blocked in
  `readFileSync` of a `/dev/zero` link (fixed by that review). The pre-fix relay reproduces every symptom
  (scratch `m6/watchdog/repro`): parent SIGKILLed, it runs on under `/init` at 101% CPU, 1.1 → 3.6 GB in 4 s,
  fds 0 / 1 `socket:[…]`, deaf to end of stdin and SIGTERM. A watchdog inside the relay could not have
  stopped that (a blocked event loop runs no timer), so the fix has three layers. (1) The one file read has a
  fixed size (`readSmallFile`: open without blocking, fstat the handle, read into a buffer of size + 1 — also
  closes the stat → read race); a source guard forbids whole-file reads. (2) A watchdog (unref'd, every 2 s):
  the agent CLI gone although stdin never ended (`parentGone`: POSIX — re-parented; Windows — the parent pid
  no longer runs, Windows never re-parents) → exit 0; stdout taking nothing for 2 min (counted in looks, so a
  Ctrl+Z is no stall) → exit 1; halugraph taking nothing for 2 min → the connection dropped, calls in flight
  fail with that reason; memory over 1 GiB → exit 1. (3) Bounded buffers (`LIMITS`): stdout full → halugraph
  (offline: stdin) not read until it drains; halugraph full → stdin not read; over 64 MB unsent → exit /
  dropped; lines capped both ways and never held beyond the cap (from halugraph over 64 MB → dropped, nothing
  after it forwarded; from the client over 16 MB → `-32600` for the id peeked from its first or last bytes);
  client lines waiting for a connection attempt (16 MB → stdin held); subscriptions kept for the replay
  (1024, halugraph's limit); log lines nobody reads (1 MB). Also found: offline, every client message started
  its own connection attempt (synchronous stats, one per message) — a burst now costs one
  (`failedAttempts`). Audited for a 99% CPU loop: reconnects (backoff), the refused upgrade's body (ends with
  the connect timeout), both splitters (no re-emitting), the pump (only fast failures stay in microtasks, now
  one per burst). Tests first: 14 of the first 16 new tests red on the old relay (the CPU and stdin-error
  ones guard existing behaviour); 7 more after the fix for paths those missed. `HALUGRAPH_MCP_TEST_LIMITS`
  (can only lower) makes each rule testable in seconds; `viaCli` starts the relay from a stand-in CLI that
  hands it a stdin this test holds (Node destroys a child's own stdin pipe when the child exits, so killing a
  plain parent always gave the relay EOF and never exercised the watchdog); `floodStdin` counts what the relay
  really took (a stream's `writableLength` clears a write batch all at once). 20 mutations each turned a test
  red (undo → red → restore → `diff`; two were green at first — the offline-answers hold and the
  after-drop guard — and got sharper tests); the watchdog mutation also on real Windows. Windows: Node writes
  stdio pipes synchronously there, so a client that does not read makes the relay wait in the write
  (nothing piles up; it ends with EPIPE when the client goes) — the stall / cap tests have Windows branches
  or named POSIX-only counterparts. Real CLIs still start and reach the relay (`mcp-template.test.ts` opt-in:
  Linux 33/33 with Claude Code 2.1.286 + Codex 0.159.3, Windows 32 + the POSIX-only skip). Docs:
  `tools/doc/halugraph-mcp.md` (the watchdog and limits, `-32600` "Message too large", a row for a relay that
  ended, and the Codex time-out row and loop section now describe the server's supersede: the next waiting
  call takes over from the abandoned one). Not covered: a main thread blocked in a hung network filesystem
  call cannot run the watchdog (a worker thread could, for ~13 MB per relay — not done); a Windows pid reused
  within the 2 s poll hides the parent's death (end of stdin still ends the relay).

- **2026-10-01, M6 relay + template adversarial review (key `review-relay-template`; Linux + real Windows).**
  Attacked the relay with hostile `instance.json` files, broken servers and storms (scratch probes, then
  tests). Found and fixed, each test-first and mutation-checked (undo → red → restore → `cmp`):
  (1) a FIFO as `util/instance.json`, or a link to `/dev/zero`, blocked the relay's event loop in
  `readFileSync` — no answer to `initialize`, and no exit on end of stdin, SIGINT **or SIGTERM** (a zombie per
  agent session; `/dev/zero` grew it to 1.5 GB in 5 s). `readInstance` now stats first: a regular file of at
  most 1 MiB. The python client had the same hang (`read_instance`: 5 GB in 5 s) — same rule, same tests in
  `client/tests/test_transport.py`. (2) Reconnect storm: a halugraph that accepts the upgrade and drops the
  connection got a reconnect every 250 ms forever (24 in 6 s), each with three `list_changed` (the client
  re-lists) and two stderr lines; the backoff now starts over only after a session that lasted 5 s
  (`STABLE_MS`), and client calls are held off for the backoff too (5 connections in 6 s). (3) A server line
  that is not JSON went to stdout, and a stray prefix glued to the next line cost the client that message;
  such lines are now dropped (logged once per connection) — the fast path also requires the closing `}`.
  Checked and fine: garbage / 1xx / 101-without-`Upgrade` / header overflow before the 101 (refusal or
  connection error, handshake answered offline), a server dying mid-line (per-connection splitter; new test),
  socket path = regular file / folder / FIFO / symlink loop / NUL / 300 chars, `root` = symlink loop / NUL,
  `https:` / userinfo / remote-via-`@` urls, calls before `initialize` (new test). Node 18.20.8 (scratch
  `npm pack node-linux-x64@18`): the whole relay + template suites with the relay on it
  (`HALUGRAPH_TEST_RELAY_NODE`) — green. Docs: `tools/doc/halugraph-mcp.md` now says the waiting dialog tools
  share the wait limit (`ask_user` → `pending`, `show_dialog` / `dialog_wait` → still `open`, the answer as an
  `answer` event), that `get_attachment` with `compile_id` reads the snapshot, and that refusals are
  `isError` with `{"error", "hint", "status"}` (tested against the server's `errorResult`). Real CLIs, now
  end to end with a fake halugraph running (scratch HOME / CODEX_HOME, the user's own config untouched):
  Claude Code's `mcp list` starts the seeded relay, which reaches halugraph with `{"autoBackgroundMs":"0"}`
  from `.claude/settings.json`; Codex's `debug prompt-input` starts it with `{"toolTimeoutSec":"600"}` from
  the `env` table — both give the server's 540 s cap (`waitCaps.ts`). Claude Code 2.1.76 (Windows) reaches
  halugraph over the named pipe too, but its `mcp list` stops after `initialize` + `initialized` and hands the
  relay no settings env (`{}` → the server's 100 s cap; harmless there: 2.1.76 has no auto-background); the
  test asserts per version.

- **2026-10-01, M6 MCP relay + template (key `relay-template`; Linux + real Windows).** The relay
  `tools/cmd/halugraph-mcp.mjs` started from the research prototype (`relay-pipe2.mjs`) and gained what the
  prototype lacked: the client's trust rules (another project's instance.json, a stale pid, a remote url —
  never resolving foreign names, Windows roots ignoring letter case, links), byte-exact piping on Buffers (no
  re-encoding; CR kept; the response id read from the front of a line, a full parse only otherwise), server
  requests told apart from responses, cancelled ids dropped from the in-flight set, in-flight handshake requests
  answered offline instead of failed, the log level replayed, backpressure both ways, one connect timeout (no
  TCP retry after a hang), refusals named as such ("an older halugraph"), and exit on a closed stdout.
  Found while testing: (1) the `spawnNodeWatched` preload resumes stdin before the relay's module runs, so
  early lines were lost — the relay refs its stdin and logs `started for …` in debug mode, the harness writes
  only after it; (2) upgraded server sockets are half-open after the relay's FIN (`allowHalfOpen`), so a server
  must end its side on `end` (the fake does; so does `src/server/mcp/session.ts`). Mutation-checked: 11
  mutations of the relay (replay answers leaking, cancel not dropping an id, no root / host / pid checks, TCP
  after a hang, no stdin ref, in-flight initialize failed, no list_changed, root from the cwd, CR stripped) —
  each turns its test red; restored byte-identical. Real CLIs (no model, scratch HOME / CODEX_HOME): Claude
  Code 2.1.286 (Linux) `claude mcp list` → Pending untrusted, Connected trusted; 2.1.76 (Windows) → Connected;
  Codex 0.159.3 (Linux and Windows) `codex mcp get halugraph --json` loads the block (a bogus approval mode fails
  the whole config, so the value is validated). Against today's server without `/mcp` (HTTP 200 from the UI
  fallback) the relay answers the handshake and names the refusal.

- **2026-09-30, M5 agents-pack adversarial review (key `review-agents-pack`; Linux + real Windows).**
  Codex template: `codex execpolicy check` with the real codex-cli 0.159.2 (research copy,
  `HALUGRAPH_TEST_CODEX=…`) accepts `.codex/rules/halugraph.rules` and decides every inline example
  as written. Found: the hello instructions told every agent "Bash tool timeout 600000 ms" and the
  timeout event repeated it, contradicting AGENTS.md §12 for Codex. Decided: the hello **name** picks the
  wait rule (no new client flag, spec §6.1 unchanged) — `src/server/instructions.ts` `agentFamily`
  ("Claude Code" / "Codex", whole words), hello and timeout texts per agent, both rules named for their
  agent when the name is unknown; `bridge.ts` / `http.ts` pass the name. The template now meets Codex
  where it acts: §1 `(Codex: --name Codex)`, §2 `Codex: wait --timeout 280 instead (§12)`,
  `process/compile.md` Step 13, the client reference's `--name` row and `hello --help` example.
  `templates/codex.test.ts` ties the template names to `agentFamily`. Detection / packaging fixes are in
  `src/server/PROCESS.md`. Every fix test-first and mutation-checked (undo → red → restore → diff).
- **M4 adversarial review (client + template, real Windows).** Launched the client for real on Windows
  against a running halugraph in `C:\Users\skmp\hlg test ✨ NNNN` from Git Bash (`-c` and login `-l`),
  cmd.exe (also after `chcp 1252`) and Windows PowerShell 5.1 / pwsh 7: every spelling, `/preview/…` text,
  `--root` from another folder and UTF-8 output work. Findings, each with a test first:
  (1) **Claude Code on Windows also has a PowerShell tool — on by default and treated as the primary shell**
  (Claude Code docs, tools-reference). In PowerShell `cp a b dir/`, `diff -rq` and `grep` fail and PS 5.1
  mangles the quotes of `node -e '…"…"…'` (checked on real Windows), so AGENTS.md §11 and compile.md now
  say to run everything with the **Bash tool**; `.claude/settings.json` also pre-approves the client in
  the PowerShell tool (it resolves `tools/cmd/halugraph-client` to the `.cmd` there — a real-Windows test).
  (2) PS 5.1 decodes captured output with the OEM code page, so `… | ConvertFrom-Json` garbled non-ASCII:
  the reference documents `[Console]::OutputEncoding = [Text.Encoding]::UTF8` (a real-Windows test, red
  without it). (3) Nothing ran the documented command lines *through a shell*: `docs-client.test.ts` now
  runs every one verbatim through the launcher in the agent's shell (Git Bash on Windows, ~1 s a line
  there). (4) The TS7016 fix of the Step 10 table was never tested: `@types/<lib>` next to the library
  in `agents/compiles/node_modules` and `src/lib/<lib>.d.ts` both clear it, on Linux and Windows. The
  reported Windows failure of the TS7016 case did not reproduce (isolated, 2× the whole procedure, 420
  parallel stress runs, 2 full suites); what it printed was an empty tsc output, so the message now
  carries the exit status. Under a fully loaded Windows machine these toolchain tests took up to 36 s,
  over the 30 s default: the three files now set 180 s (they check behaviour, not speed). (5) The
  troubleshooting row for `tools\cmd\…` in Git Bash quoted a message bash never prints (it is
  `toolscmdhalugraph-client: command not found`, exit 127). (6) `_gitattributes` matched `*.cmd` / `*.bat`
  case-sensitively (a `SETUP.BAT` stayed LF on Linux). Ctrl+C: a real console Ctrl+C ends a `wait`
  through the `.cmd` (then cmd asks *Terminate batch job*, documented) and python directly with 130 in
  0.1 s; through a non-interactive Git Bash no native program receives it (a plain python sleep neither),
  and killing that Git Bash leaves no python behind with the launcher's `exec`.

- **M4 Windows (client + template).** Ran everything on real Windows (WSL interop: Windows Node 22,
  Git Bash, Python 3.11) before changing anything: the python suite could not even import
  (`socketserver.ThreadingUnixStreamServer`), `compile-procedure` / `vite-app` failed because
  `fs.cpSync(…, {recursive: true})` silently copies **nothing** into a path with non-ASCII characters on
  Windows (Node 22.20) — the tests' temp paths are deliberately unicode — and the tests ran `bash` from the
  PATH (WSL's on Windows). Git Bash itself has two traps for the agent: `python3` can be the Microsoft Store
  stub, and it rewrites any argument that starts with `/` for a Windows program (`notify
  "/preview/latest …"` arrived as `C:/Program Files/Git/preview/latest …`); it also hands a script its
  absolute path as `$0`. Fixed with the sh/python polyglot launcher (probes interpreters, converts only
  the path arguments with `cygpath`, switches MSYS conversion off), `halugraph-client.cmd` (`call` for
  probes — a `.bat` shim otherwise never returns), TCP-only + named-pipe-aware transport, UTF-8 output on
  any code page, Ctrl+Break → 130 and requests in a worker thread (a blocked `recv` on Windows ignores
  Ctrl+C for up to 570 s), a stale-pid check via `OpenProcess` (`os.kill(pid, 0)` would *kill* the
  process on Windows), `"…"` quoting in the start hint, `_gitattributes`, and the `testPlatform.ts`
  helpers. A real `npm install` of `agents/compiles` on Windows pulls `@typescript/typescript-win32-x64`
  and builds the template app with the documented commands (`toolchain-install.test.ts`, opt-in).

- **M3 finish (fix-platform).** `data/file` accepts `*/*` last, next to its explicit patterns: the
  shared `nodeTypeForMime` no longer lets a catch-all claim a drop, so PDFs / markdown / text / zip still
  become reference comments while embedding any file in `data/file` raises no `attachment-role-mismatch`.
  `media/audio` lists only what HTML audio plays (MP3, WAV, OGG/Opus, WebM, FLAC, AAC/M4A): a `.mid`
  (`audio/midi`, explicit on `data/file`), AIFF or AMR drop now creates `data/file` instead of a player
  that stays silent, and embedding one in `media/audio` warns. `process/review.md` §2 splits
  `invalid-attachment-path` (not in the resolved graph at all — the resolver leaves it out) from
  `duplicate-attachment-name` (compared like `ctx.attachment`: trimmed, NFC, ignoring case); the
  node-authoring hint rule says when `*/*` is allowed. The sketch-to-app playback test waits for the play
  instead of sleeping 10 ms. Tests first (seed.test drop / default-role / role-warning cases,
  templates.test hint table and `*/*` rule, review.md rows); zero attachment diagnostics on the seed.

- **M3 attachments — adversarial review (templates).** Ran the agent side for real: a real server, the
  python client, `compile` event → `graph --resolved --compile` → the documented Step 7.3 `mkdir`/`cp`
  → tsc → vite `--base ./` → `compile done`, then the preview origin in Chromium: tapping the bell
  played `…/preview/<id>/assets/chime/<hash>-chime.wav` (206, `ended` after 0.8 s); the preview origin
  404s `/assets/…` itself. The sketch reads as intended with the Read tool, opens in the sketch pad
  (Edit sketch) and the chime plays in the Inspector, dark and light; the seeded project validates with
  no attachment warning. Findings (each test-first, mutation-checked): `data/csv` accepted
  `text/plain`, so dropping a note, `.glsl`, `.srt` or `.log` on the canvas made a CSV parser, and
  `data/file` accepted `application/zip` / `application/octet-stream`, so an Office document (zip) or
  any unknown file became a shipped embed — spec §12 says "anything else → a comment" (fonts and 3D
  models stay on `data/file`, noted for the spec); the runtime read an attachment entry's `name` /
  `url` / `role` and `meta.attachments` through the prototype chain, so a polluted `Object.prototype`
  could supply a URL or a role (own fields only now; `__proto__` / `constructor` names were already
  fine and are now tested). Added: `assets/README.md` for the artist (not an asset: no `<hash>-` name
  — the seed test's asset listing now filters with `isAssetPath` like the server); a seeded
  replacement test on the real example (new chime → Step 6 diffs name it → the sweep deletes the old
  embed → the build ships only the new one); compile.md now says the wiring files are always
  rewritten in a seeded compile (a replaced embed only changes its URL there), what to do with an
  embed whose file is missing, and how to hand an attachment URL to a Worker / AudioWorklet.

- **M3 attachments (templates).** The runtime gained `ctx.attachment(name)` / `ctx.attachments`
  (2.1.0, additive); the eight hinted node types say how an embed is used; `process/compile.md` covers
  references (Read tool on the snapshot, SVG as text, `ask` for undescribed decisive sounds) and
  embeds (`public/assets/<nodeId>/`, `g.add` meta, the stale sweep, Step 11 check), all run verbatim by
  `compile-procedure.test.ts` on the real example files. Findings while building it: the placeholder
  checks read every template file as text and a PNG's compressed bytes contain `{{` — binaries are
  now skipped (init copies them verbatim); `data/file` accepting `*/*` would have stolen every canvas
  drop from `data/json` (sorted first) and from the reference `comment`, so its `accepts` list is
  explicit; zlib's output is not stable across versions, so the example PNG uses its own DEFLATE to
  keep its content-addressed name; `AGENTS.md`'s size cap went from 17 000 to 18 000 bytes for the
  attachments bullet and the `assets/` ownership row.

- **M2 TypeScript template review.** Found by writing the modules an agent would write for midi-in,
  text/speech(-recognition), WebSocket, media queries, audio analysers and file inputs, and by breaking
  real builds: `ctx.listen` typed only element/window/document events (a MIDIInput handler annotated
  `MIDIMessageEvent` was rejected with TS2769 — fixed with `EventFor<T, K>`); SpeechRecognition is not in
  TypeScript's DOM types (§4.4 declaration pattern + Step 10 TS2339 row); received typed arrays are
  `ArrayBufferLike` (Step 10 row); `response.json()`/`JSON.parse`/`MessageEvent.data` leak `any` (§4.4);
  after a failed build `tail -n 5 build.log` shows only the stack trace (Step 9 now reads the log with
  `grep -v '^    at '`); the `[plugin vite:css…]` row was never produced (Vite 8 prints
  `[plugin vite:css-post] … [lightningcss minify]`, or `[plugin vite:css] … CssSyntaxError` with an
  `@import`); Step 11 checked `src=` but not `href=`; stale `src/….js` paths in the client's `error --help`
  and reference; the client's top-level help still said to read the long reference first; the vite-app
  README's graph example wired a node it never added; `npm run build` in an app folder wrote an
  unignored `app/dist/`; interface members without TSDoc.
