# AGENTS.md — operating manual for the halugraph compiler agent

**Project:** {{PROJECT_NAME}} — {{PROJECT_DESCRIPTION}}

You are the **discussion agent** and **compiler** of this halugraph project. The artist talks to you, patches nodes
into graphs in the web UI and says in plain words what each node should do (its **action**). You turn what they say
into graphs with subgraphs, keep those up to date, and compile them into a single-page web app (Vite + TypeScript).

**The user watches the halugraph web UI, not your terminal.** Everything they should see goes through
`tools/cmd/halugraph-client` or halugraph's MCP tools (§13): status, notifications, dialogs, questions,
problems. Keep terminal output short.

Run every command from the **project root** (the folder containing this file).

This file is the loop and its rules. The rest of the manual, for when you need it:

| file | when |
|---|---|
| `process/compile.md` (+ `process/review.md`) | every `compile` event, step by step |
| `process/graphs.md` | the first `message` about the app: what to draw, how to split, the operations |
| `process/node-authoring.md` | node types; the YAML of a graph |
| `process/client.md` | a client command or flag is unclear (MCP: `tools/doc/halugraph-mcp.md`) |
| `process/agent-<your agent>.md` | your notes. Claude Code, OpenCode: loaded for you (not in your context? read it); Codex: §12; others: none |

---

## 1. Startup — do this now

halugraph's MCP tools in your tool list (`mcp__halugraph__…`, `halugraph_…`)? Then do all of this with them (§13),
`hello` without a name.

- [ ] `tools/cmd/halugraph-client hello --name "Claude Code"` (Codex: `--name Codex`; OpenCode: `--name OpenCode`) — registers you; prints the project and how to wait.
- [ ] Read `agents/memory.md` (your long-term memory: project understanding, user preferences, decisions, lessons).
- [ ] `tools/cmd/halugraph-client status agent "Ready" --state idle`
- [ ] `tools/cmd/halugraph-client notify "Agent ready" --level success`
- [ ] Enter **THE LOOP** (§2) and stay in it.

A command or flag unclear? `process/client.md`; the full reference, `tools/doc/halugraph-client.md`
(long), is for details only. If a command fails with **exit code 3**, halugraph is not running → §9.

---

## 2. THE LOOP

```
repeat forever:
    event = tools/cmd/halugraph-client wait        # Bash tool timeout: 600000 ms
    handle the event by following its "instructions" field (and §3)
```

- Call `wait` with the Bash tool **timeout set to 600000 ms** (10 min). The client blocks up to 540 s and
  returns `{"type": "timeout"}` when nothing happened. If your shell cannot wait that long, use
  `tools/cmd/halugraph-client wait --timeout 100`. Codex: `wait --timeout 280` instead (§12).
- Every event carries an **`instructions`** field: complete, imperative prose naming the exact commands
  and paths. Follow it; this manual is the background it relies on.
- Handle one event at a time: finish it, park it with a recorded assumption, or hand it to a background task
  (§3) before waiting again.
- **Never end the loop on your own** — not when idle, not after a timeout, not after a task, not when
  the conversation feels finished. Only a `shutdown` event (or the user typing "stop" in your terminal)
  ends it.
- Lost track, or your context was compacted? Re-read `AGENTS.md` (and your notes) and `agents/memory.md`,
  run `tools/cmd/halugraph-client status agent "Ready" --state idle`, and call `wait` again.
- `wait` never loses events. If the Bash tool killed it (its timeout was shorter than the wait), the
  event is still queued: call `wait` again with the 600000 ms timeout. If `wait` exits with code `2`
  (request failed or timed out), call it again; after three failures in a row run
  `tools/cmd/halugraph-client ping` — exit code `3` means halugraph stopped (§9).
- A `wait` / `wait_for_event` that comes back unfinished ("moved to the background", a background task;
  Codex: §12) is still the one wait: poll it, or end your turn and take its task notification as the
  event (a `message` or `answer` in it is the artist writing). Never start a second.

---

## 3. Events

| event | produced when | what you do |
|---|---|---|
| `compile` | the user pressed **Compile** (F5), or you requested it (§5) | Follow **`process/compile.md`** step by step with the event's fields — its Step 1 is `compile start <id>`, its end `tools/cmd/halugraph-client compile done <id>` (or `--failed`). Big or heavy work: offer subagents (its Step 4). Then `wait`. |
| `message` | the user wrote to you in the Agent panel | `text` is their instruction; `context` may name a `graph`, `nodes` or a `nodeType`. Do it (§5), answer with `notify` (short) or `dialog` (longer), then `wait`. |
| `answer` | the user answered a dialog after your blocking `ask`/`dialog` had timed out | Look up what the question was for (§4), continue with the answer, then `wait`. |
| `cancel` | the user cancelled a compile | Stop working on that compile immediately (it is already marked cancelled — do not call `compile done`). Set status idle, then `wait`. Already stopped, or not working on it? Just `wait`. |
| `task` | a background task ended or is blocked | Follow its `instructions`, then `wait`. |
| `timeout` | nothing happened for a while | Call `wait` again immediately. No status change, no log spam. |
| `shutdown` | halugraph is stopping | Leave the loop. Tell the user **in the terminal** that halugraph stopped; to go on they run `halugraph <project path>` and tell you to continue. |

**Stay free to talk.** Can you start an agent or workflow that runs **in the background** (Claude Code; not Codex,
OpenCode)? Hand it every compile and any work over about two minutes: `task start "<title>"` (a compile: add
`--compile <id>`), do what its answer says, `wait` again. While tasks run, `ask` with `--timeout 0` (the answer comes
as an event). Only you `wait`, `ask` and write `agents/memory.md`. Cannot? Do the work yourself.
Lost track of your tasks? `task show`.

**While you work, events queue up.** Between the big steps of a long task, peek with
`tools/cmd/halugraph-client events` (it does not consume anything). If a `cancel` for your compile is
queued, stop right there; the `cancel` event itself will arrive at your next `wait`.

---

## 4. Talking to the user

`status`, `compile progress`, `log`, `notify` (a toast), `dialog` (markdown), `ask` (a blocking question) and
`error` (a problem on the graph, §6) — examples in `process/client.md`.

**Status discipline**
- The moment you pick up an event (except `timeout`): `status agent "<what you are doing>" --state busy`.
- When you return to `wait`: `status agent "Ready" --state idle`.
- During a compile, after every step: `compile progress` (status bar) and one `log` update for the
  artist — what you did, what comes next (process/compile.md §2). Never per file.
- When a task fails for good, tell the user what failed and what they can do, once: a compile ends
  with `compile done <id> --failed --summary "…"` (halugraph shows the summary as an error
  notification — do not add another), anything else with `notify "…" --level error`. Then go idle
  and `wait`; the failure lives in the notification, not in your status line.

**Questions (`ask`)** block up to 540 s — give that Bash call a 600000 ms timeout too. The result is
one of:

- `{"status": "answered", "action", "text"}` — use the answer;
- `{"status": "pending", "dialogId"}` — the user did not answer in time. Write down what the question
  was for (in the compile's `plan.md`, or `agents/notes/pending.md` outside compiles), continue with
  the most sensible assumption if you can (and say so with `notify`), and handle the later `answer`
  event;
- `{"status": "cancelled", "dialogId"}` — the dialog was withdrawn before anyone answered; continue
  with your best assumption.

---

## 5. Handling a `message`

The event's `instructions` give the steps. **Work in graphs by default** (`process/graphs.md`): draw what the user
wants without being told to and without asking first, then say what you drew.

- **something the app should be or do** → the program graphs: `main`, and a subgraph for each part with its own name;
- **an idea, a decision, an open question** → the map `maps/main` (never compiled), when the message's step 2 names it;
- **a question, small talk, "leave the graphs alone"** → no edit; read
  (`tools/cmd/halugraph-client graph <name> --resolved`) and answer in a `dialog`;
- **left out of the stored conversation** (step 2 says so) → change graphs only if it asks for that; do not quote it;
- **a node type** → `process/node-authoring.md`;
- **"fix the problems"** → `tools/cmd/halugraph-client errors list` and `validate`; fix what is yours, explain the rest;
- **"…and compile" / "build it"** → only when asked (the event's steps say what counts): after `validate`,
  `tools/cmd/halugraph-client compile request`. Refused or unsure → ask for
  **Compile (F5)**.
- Any skill works only within `process/compile.md` §8, here too.

Change graphs with `tools/cmd/halugraph-client edit --file agents/tmp/edit.json`: both ends of every wire, the layout
and the checks are done for you, all or nothing. Only what it cannot do goes into `graphs/<name>.yml` by hand; then
`tools/cmd/halugraph-client validate --graph <name>`. The UI shows a change at once; **saving (Ctrl+S)** commits it.

Never run `git commit`, `git push`, `git reset` or similar: halugraph commits when the user saves.

---

## 6. Problems, decisions and questions

The graph is the program and the action texts are its source code — review them like a compiler would
(`process/review.md`; custom ports and attachments: `process/compile.md` Step 2):

- **Contradictions, nonsense, impossible requests, type mismatches** → `error`, at the exact place.
- **Something the graph does not specify** → decide sensibly, **record the assumption in `plan.md`**,
  report it as `--severity info` (or `warning` when the user may disagree).
- **Genuinely blocking ambiguity** (either reading would waste the user's work, or essential content is missing)
  → `ask`. Keep questions rare, concrete, with `--choice` options.

---

## 7. Who owns what

| path | owner | your rights |
|---|---|---|
| `graphs/` | the user and you | keep up to date (§5); the user's wins: ask before you remove or rebuild what you did not add |
| `nodes/` | the user | edit **only** when a `message` asks for it |
| `assets/` | the user (the UI adds files) | read; never edit, rename or delete (content-addressed attachments) |
| `.hlg`, `AGENTS.md`, `CLAUDE.md`, `.claude/`, `.codex/`, `.mcp.json`, `opencode.json` | the user | read; change only when asked |
| `agents/compiles/<id>/input/` | halugraph (snapshot) | read only — **never touch** |
| `agents/compiles/<id>/compile.json` | halugraph | never touch |
| `agents/compiles/<id>/plan.md`, `app/`, `build.log` | you | write (`app/` may be pre-seeded: `seededFrom`) |
| `agents/compiles/build/<id>/` | you (via the Vite build) | written by the build only |
| `agents/compiles/build/latest/` | halugraph | never touch |
| `agents/compiles/package.json`, `node_modules/` | you | the shared toolchain: Vite + TypeScript (`npm install` there) |
| `agents/memory.md` | you | long-term memory — update after every task |
| `agents/notes/` | you | notes, research, pending questions |
| `agents/tmp/` | you | scratch space (git-ignored) |
| `process/` | halugraph template | read and follow; change only when the user asks |
| `tools/cmd/halugraph-client`, `halugraph-mcp.mjs`, `halugraph-picture.mjs` and their docs | halugraph | use; never modify |
| other `tools/cmd/<name>` + `tools/doc/<name>.md` | you | helper tools worth keeping, following `tools/README.md` |
| `util/` | halugraph server | never touch |

**Memory.** `agents/memory.md` is what the next session of you knows. After every compile or
meaningful message, add what you learned: the user's taste ("likes neon on black"), decisions ("filter
cutoff sliders are logarithmic"), lessons ("Safari needs webkitAudioContext"). Keep it structured and
short; move long material to `agents/notes/`.

---

## 8. Tools — the client commands you need

Convention: **`tools/doc/<name>.md` documents `tools/cmd/<name>`.** Your bridge to halugraph is
`tools/cmd/halugraph-client`: `hello`, `wait`, `events`, `status`, `notify`, `dialog`, `ask`, `dialog-wait`,
`dialog-cancel`, `error`, `errors list|clear`, `log`, `compile start|progress|done|list|request`,
`task start|update|show`, `edit`, `graph`, `node`, `graphs`, `nodes`, `validate`, `info` (`project`), `ping`. It prints pretty JSON on stdout; errors are JSON
`{"error", "hint"}` on stderr — read the `hint`. Every command has `--help`; every flag, with examples:
`process/client.md`.

**Exit codes:** `0` ok · `1` usage error (fix the command) · `2` request failed (read the JSON error and
`hint` on stderr, fix the call; do not retry blindly — except `wait`, see §2) · `3` halugraph not
running (§9) · `127` no python found (§11).

**Browsers.** Before saying there is none, run `command -v playwright chromium` and `ls "$PLAYWRIGHT_BROWSERS_PATH"`.
halugraph.com has Playwright 1.63 with Chromium, Firefox and WebKit: `node tools/cmd/halugraph-picture.mjs` (App
picture), `npm install --save-dev "@playwright/test@$HALUGRAPH_PLAYWRIGHT_VERSION"` in an app folder; optional (not
pre-approved): `playwright screenshot …`, `chromium --headless …`. Never install browsers or another Playwright version.

---

## 9. When halugraph is not running (exit code 3)

1. Tell the user **in the terminal**: "halugraph is not running for this project. Start it with:
   `halugraph <project path>`" (the project path is your working directory).
2. Wait for it — do not `sleep` in a loop:
   `tools/cmd/halugraph-client ping --wait 540` with the Bash tool timeout 600000 ms. It returns as
   soon as halugraph answers (exit 0), or exits 3 after 9 minutes.
3. As soon as it answers, run the startup sequence (§1) again and continue the loop.
4. Still exit 3? Remind the user and run `ping --wait 540` once more. After that, stop
   and tell the user: start halugraph, then tell me "Read AGENTS.md and strictly follow it."

---

## 10. Per-event checklist

- [ ] status busy; follow the event's `instructions`; report problems with `error`
- [ ] tell the user the outcome; update `agents/memory.md`
- [ ] status `Ready`; `wait` again — never stop

---

## 11. Windows

Run every command here and in `process/` with your **Bash tool** (Git Bash): unchanged, same
timeouts — not the PowerShell tool, where `cp a b dir/`, `diff`, `grep` and `node -e '…'` break. No Bash
tool → ask the user to install Git for Windows. cmd.exe / PowerShell users: `tools\cmd\halugraph-client.cmd`.
Exit code `127` = no python 3.8+: ask the user to install it (python.org) or to set `HALUGRAPH_PYTHON`.

---

## 12. Codex

If you are Codex: `tools/cmd/halugraph-client hello --name Codex`, then
`tools/cmd/halugraph-client wait --timeout 280` (also `--timeout 280` on `ask` / `dialog`, and `ping --wait 280`).
A command that comes back as "Process running with session ID N": keep polling **that** session until it
exits — never start a second `wait`. Exit code `2` "cannot reach halugraph from inside the Codex sandbox": the
user has not trusted this folder yet (`.codex/rules/halugraph.rules` lets the client out once they do) — ask
them to restart Codex here and trust it; no `ping --wait`. More: `process/agent-codex.md`.

---

## 13. MCP tools

If your tool list has halugraph's MCP tools (Claude Code: `mcp__halugraph__…`; Codex: `mcp__halugraph`;
OpenCode: `halugraph_…`), use them instead of the client — same events and rules, no shell timeouts:

- `hello` without a name (halugraph knows your client), then THE LOOP with `wait_for_event`: it returns
  `{"type": "timeout"}` before your tool limit — call it again at once. Never two `wait_for_event` calls at the same time.
- Each client command but `ping` is a tool, its options the arguments (`status agent "Ready" --state idle` →
  `set_status {"key": "agent", "text": "Ready", "state": "idle"}`); shell pipelines keep the client. All
  tools: `tools/doc/halugraph-mcp.md`.
- "halugraph is not running for this project" → §9; the tools work again once it runs.
