# PROCESS.md — how UI work is done (`src/ui`)

Follows the repo-wide [`../../PROCESS.md`](../../PROCESS.md); this adds what is specific to the UI.

## Loop for every change

1. **Spec check** — `docs/spec.md` §7 is binding. If you must deviate, say so (and update the spec
   through its owner).
2. **Red** — write the failing test next to the module (`Foo.tsx` → `Foo.test.tsx`). Cover: empty
   state, loading/error state, unicode + slashes + spaces in names, both themes where colors matter,
   keyboard paths (Enter/Esc/arrows), and races (in-flight requests, WS messages arriving mid-action).
3. **Green** — implement with the contracts in [`AGENTS.md`](AGENTS.md).
4. **Refactor** — small focused modules; pure logic in `*.ts` with unit tests, thin components.
5. **Verify**
   ```bash
   npx vitest run --project ui                                   # all UI tests (parallel, jsdom)
   npx tsc --noEmit -p tsconfig.json 2>&1 | grep src/ui          # must print nothing
   OUT=$(mktemp -d); npx vite build --outDir "$OUT"              # the build must not break
   node scripts/screenshots.mjs "$OUT-shots" --ui-dir "$OUT" --only '<your scenes>'   # look (dark + light)
   npx playwright test e2e/<your specs> --workers=3 --output <private dir>             # the real app
   rm -rf "$OUT" "$OUT-shots"
   # (M4) the same on real Windows, from WSL — own --key per engineer (scripts/win-test.mjs):
   node scripts/win-test.mjs --key <k> -- npx vitest run --project ui
   node scripts/win-test.mjs --key <k> -- npx tsc --noEmit -p tsconfig.json
   node scripts/win-test.mjs --key <k> --playwright -- npx playwright test e2e/<your specs> --workers=2 --output test-results-<k>
   ```
6. **Docs** — update `README.md` / `AGENTS.md` here when structure or contracts change, user docs in
   `docs/user/` when behaviour visible to artists changes, and add a CHANGELOG line.

## Visual checks

**`scripts/screenshots.mjs`** is the visual QA tool: `node scripts/screenshots.mjs <outDir> [--theme
dark|light|both] [--size 1600x1000,1280x800] [--ui-dir <build>] [--only <regex>] [--jobs <n>]`. It
builds the UI into a temp folder unless `--ui-dir` is given, starts a real server and temp project per
theme × size (in parallel), plays the agent with the project's python client and writes
`<outDir>/<theme>-<WxH>/<nn>-<scene>.png` (plus panel crops and `index.md`) — every panel, state and
tutorial step. It exits 1 when a scene failed (that scene gets a `*-FAILED.png`). Read the images in
both themes after any visual change and compare before / after. Emoji need a colour emoji font
(`fonts-noto-color-emoji`); boxes instead of ✨ are the machine, not the UI.

The older `test/mock-server.mjs` + `test/screenshots.mjs` (canned `/api/*` data, a few scenes) still
work without a server. For the real thing by hand: `npm run build` then
`node bin/halugraph.js /tmp/some-project --ui-dir dist/ui`.

## Test patterns

* Store logic: `createAppStore({ api: makeFakeApi({...}), connectWs: () => fakeWs.conn, notify, validate, now })`
  — isolated, no network, controllable clock (see `state/store.test.ts`).
* Components: render inside `<ThemeProvider theme={createAppTheme('dark')}>`, drive with
  `@testing-library/user-event`, set store state with `useStore.setState(...)`.
* Commands: `registerBuiltinCommands()` + `runCommand(id)`; answer prompts through
  `useUi.getState().resolveLocalDialog(id, {action, text})`.
* Timers (toasts, debounces): `vi.useFakeTimers()` + `vi.advanceTimersByTimeAsync`.
* Workbench: the real dockview works in jsdom (`layout/Workbench.test.tsx`).

## Review checklist (from the M2 foundation review)

An adversarial review of the foundation found the bugs below; each now has a regression test. Check
new code for the same classes of problem before calling it done:

| class | what went wrong | where the test lives |
|---|---|---|
| malformed server data | a 200 `/api/all` with the wrong shape crashed `init()` and left the loading bar forever (no Retry) | `state/store.test.ts` › init, `state/guards.test.ts` |
| races | overlapping `refreshHistory()` calls let an older answer overwrite a newer one; file events between loading and the first WebSocket open were lost | store › websocket messages, `api/ws.test.ts` |
| fire-and-forget promises | toast buttons (`Reload`) swallowed failures as unhandled rejections | store › conflict toast actions |
| silent data loss | Save / Compile overwrote a doc that the agent had changed on disk without asking; later: a save sent before the page heard of the change | `commands/builtin.test.ts` › conflict, `state/safeSaves.test.ts` |
| keyboard layouts | the `event.code` fallback made Ctrl+Z on QWERTZ also match Ctrl+Y | `commands/registry.test.ts` |
| focus | quick open restored focus to the old element after opening an editor | `commands/CommandPalette.test.tsx` |
| a11y | duplicate dialog ids, no `aria-activedescendant`, every toast an assertive alert | `dialogs/MarkdownDialog.test.tsx`, palette, toasts |
| theme | a white hover overlay on the (white) light status bar | `layout/StatusBar.test.tsx` |
| unicode | `"İ".toLowerCase()` changes length and shifted fuzzy highlights | `commands/fuzzy.test.ts` |
| stale state | a reveal request was replayed on a much later mount; renamed docs kept diagnostics for the old file; the layout debounce dropped the last change on reload | `layout/Workbench.test.tsx`, store › rename |

The M2 panel, canvas and journey reviews added these classes:

| class | what went wrong | where the test lives |
|---|---|---|
| performance | 400 `+` handles dimmed with `opacity` made wire drags ~40 % slower; node bodies re-rendered on every drag frame | `editors/graph/graphStyles.test.ts`, `editors/graph/nodes/nodes.test.tsx` |
| undo granularity | a drag that paused mid-way became two undo steps (time-window coalescing) | `editors/graph` actions / e2e `graph-editor.spec.ts` |
| focus | the first click after a port menu was ignored (MUI restored focus to the menu anchor); Ctrl+Z did nothing right after quick open | e2e `graph-ports.spec.ts`, `nodetype.spec.ts` |
| hidden rows | the keyboard cursor row scrolled under a sticky header | e2e `explorer.spec.ts` / `library.spec.ts` (`elementFromPoint` at the row centre) |
| user colours | a node type `color: tomato` crashed the Inspector (MUI colour maths) | `components/cssColor.test.ts`, Inspector tests |
| names | `Main` → `main` deleted the file on case-insensitive disks | `state/names.test.ts`, Explorer tests |
| covered controls | success toasts covered the Compiles row actions and the tutorial card | `notifications/toastPlacement.test.ts`, e2e `compiles.spec.ts` |
| lost typing | Ctrl+S while typing in the Source view / a draft field saved the old text | `state/store.test.ts` (flushPendingEdits), `editors/graph/SourceView.test.tsx`, e2e `graph-editor.spec.ts` |

The M3 attachments-UI review (Inspector section, viewer, capture, uploads, cleanup, Problems) added:

| class | what went wrong | where the test lives |
|---|---|---|
| limits | a file over the upload limit was sent in full before the 413; now refused locally from `ProjectInfo.maxAttachmentBytes` (same message + hint) | `state/attachments.test.ts` › upload limit, e2e `attachments-flows.spec.ts` |
| cancel | a slow upload could not be stopped; now ✕ on the Inspector's uploading row and Cancel on the progress card (AbortController, no error toast) | `state/attachments.test.ts` › cancelling, `attachments/parts.test.tsx`, e2e `attachments-flows.spec.ts` |
| data loss | "Clean up unused attachments" deleted a file that an unsaved edit attached while its dialog was open, and files of uploads still running; now re-checked after confirming, and it waits for uploads | `attachments/actions.test.ts` |
| one sound at a time | the viewer's `<audio>/<video>` and the recorder's take played over the canvas / Inspector player; a recording captured a playing attachment — `attachments/exclusiveMedia.ts` | `attachments/Viewer.test.tsx`, `capture/capture.test.tsx`, e2e `attachments-flows.spec.ts` |
| focus | Alt+↑/↓ lost the focus (`CSS.escape` turns the U+0000 key separator into U+FFFD, so the selector never matched) — the next Ctrl+Z did nothing | `panels/inspector/AttachmentsSection.test.tsx`, e2e `attachments-flows.spec.ts` |
| dead ends | a missing file said "attach it again" with no way to; the sandboxed PDF frame is blank in Chromium with the fallback hidden in the title bar; attachment problems had no action | Inspector / viewer tests, `panels/problems/Problems.test.tsx`, e2e `attachments-flows.spec.ts` |
| layout | a pasted screenshot's sticky kept the default 260×140 (letterboxed); now sized from the image | `state/attachments.test.ts` › the sticky fits the picture |

The M3 canvas, sketch pad, finish and journey reviews added (the sketch pad's own checklist and log:
[`attachments/sketch/PROCESS.md`](attachments/sketch/PROCESS.md)):

| class | what went wrong | where the test lives |
|---|---|---|
| keys inside a canvas | `Enter` / `Space` on a node's paperclip or audio row ran *edit action* / quick-add — the canvas owns those keys, so controls inside nodes must win | `editors/graph/GraphCanvas.attachments.test.tsx` › keyboard on node controls |
| stale state | a screenshot pasted with several nodes selected pasted the nodes copied earlier (in-memory clipboard) | `GraphCanvas.attachments.test.tsx` › pasting files, e2e `graph-attachments.spec.ts` |
| modal keys | the project's Ctrl+S / F5 ran behind the sketch pad from its portaled popups and its margin; swapping the loading Dialog for the editor Dialog sent focus behind the pad — **portaled popups of a modal editor need `MODAL_KEYSCOPE_PROPS` on their own root; never swap one Dialog for another** | `attachments/sketch/SketchPad.test.tsx` › key scope, e2e `sketch-keys.spec.ts` |
| "prevented" ≠ "taken" | dockview cancels file drags over every dock panel without taking the files, so `defaultPrevented` cannot tell a drop target from dockview — targets **claim** drops (`claimFileDrop`), a window guard hints the rest | `attachments/fileDropGuard.test.ts`, e2e `attachments-finish.spec.ts` |
| focus | opening the **already active** graph from code re-renders its dockview panel: focus falls to `<body>` and no activation event fires — use `onEditorOpened`; a dialog opened from a menu item (Edit sketch) has no opener to return focus to — hand the keyboard to the canvas after it changed the graph | `editors/graph/GraphEditor.focus.test.tsx`, `SketchPad.test.tsx` › the keyboard after the pad closes, e2e `attachments-finish.spec.ts`, `attachments-journey.spec.ts` |
| untrusted files | a picture to draw over was parsed as a sketch (strict PNG CRC): a PNG browsers show failed to open, and saving replaced the picture | `attachments/sketch/session.test.ts` › openSketch, e2e `attachments-finish.spec.ts` |
| UI vs server | Problems showed fresh uploads as `unused-asset` until their attach landed, and called a file unused that the saved graph (and Undo) still used — while Clean up rightly kept it; UI-side project checks must follow pending gestures and the saved graphs | `state/attachments.test.ts` › files uploaded by a running gesture are pending / unused-asset follows the graph files, e2e `attachments-finish.spec.ts`, `attachments-journey.spec.ts` |
| one format | a 0.8 s sound read "0:00" in the Inspector and "0:01" on the canvas — one formatter (`attachments/duration.ts`) | `attachments/duration.test.ts`, e2e `attachments-finish.spec.ts` |
| dead ends | a missing sound still had a ▶ on the canvas that could only fail | `editors/graph/nodes/Attachments.test.tsx` › inline audio, e2e `attachments-finish.spec.ts` |

The M4 Windows build and its adversarial review (UI + repository hygiene, verified on Linux and on real
Windows through `scripts/win-test.mjs`) added:

| class | what went wrong | where the test lives |
|---|---|---|
| *(M4)* Windows | `./docs/NodeReference` resolved to `nodeReference.ts` on a case-insensitive disk (tsc and Vite failed on Windows only); the compile folder was copied with `/` on a Windows server; `cd "C:\…"` broke on `%` in cmd and on `’` in PowerShell | `scripts/repo-hygiene.test.ts`, `panels/compiles/model.test.ts`, `components/shellCommands.real.test.ts` (real cmd / PowerShell / Git Bash on Windows), e2e `agent.spec.ts` › connect card |
| *(M4 review)* names Windows cannot store | only the Explorer refused `con` / `lpt1` (with a private list lacking `com0` / `lpt0`); New graph, New app graph (Welcome / File), New node type, Inspector *New graph…*, Ctrl+G and the store itself accepted `con`, `Aux.v2` or `drums.` — the server's save then failed. Now one rule: shared `nonPortableNameProblem` → `state/names.ts` `portableNameProblem` in `newNameProblem`, the Explorer's `checkName` and the store's create / rename / extract; the node-type *not found* page says why instead of offering Create | `state/names.test.ts`, `state/newName.test.ts`, `state/store.test.ts`, `panels/explorer/tree.test.ts`, `commands/builtin.test.ts`, `panels/inspector/SubgraphFields.test.tsx`, `editors/graph/actions.test.ts`, `editors/nodetype/NodeTypeEditor.test.tsx`, `tutorial/checks.test.ts`, e2e `explorer.spec.ts` |
| *(M4 review)* hygiene gaps | `scripts/repo-hygiene.test.ts` missed a file next to a folder differing only in case (`Guide` / `guide/`), a folder module next to a file module (`Foo/index.ts` / `foo.ts`), `\` in a name (a separator on Windows), `CONIN$` / `CONOUT$`, and an upper-case `SETUP.BAT` (`.gitattributes` patterns are case-sensitive on Linux only — now `*.[cC][mM][dD]`) | `scripts/repo-hygiene.test.ts` (unit + fixture repositories) |
| *(M4 review)* label in name | the shell chooser's visible `cmd` was not part of its accessible name `Command Prompt` (voice control “click cmd” failed) — now `Command Prompt (cmd)` | `components/AgentConnectCard.test.tsx` |
| *(M4 review)* UI vs server | the server's `Start your agent:` line on Windows (`pushd "…"`, its own quoting: `%` expands in cmd) differed from every command the card offers — the e2e check failed on real Windows until the server switched to `src/shared/shellCommands.ts` (`Start your agent (Command Prompt):  cd /d "…" && claude`) | e2e `agent.spec.ts` › connect card (Windows: one of the card's shells; Linux: equal to the POSIX line) |

| *(M4 docs review)* docs vs product | the user docs still said *Windows support is planned; use WSL* (getting started, FAQ), showed a stale startup line (115 files), said file-watch polling is detected on Linux only and `python3 --version` was the only Python check — none of it tested. Now `docs/user` has a Windows part written from the code and checked on real Windows (the three shells' startup lines were captured from `halugraph` started in cmd, PowerShell and Git Bash; PowerShell preferring an npm `.ps1` shim over the `.cmd` and refusing it under the Restricted policy was reproduced with stand-in shims) | `panels/docs/windows.test.ts`: the start lines (`agentStartLine` per shell), the card's commands (`startAgentCommand`) and labels (`SHELL_INFO`), the name / held-file / reserved-port messages (`portableNameProblem`, `fileAccessProblem`, `deniedPortProblem`) must appear verbatim; mutation-checked (the old `pushd` start line and a reworded name message each turn it red) |

Screenshots of the connect card with a forced `win32` server (PowerShell / cmd / Git Bash, dark and light)
were reviewed in the M4 review: the chooser reads as a segmented control in both themes, long paths wrap
inside the command line, the PowerShell script-policy hint shows only for PowerShell.

The M5 agent-launcher review (review-ui-launcher: launcher, Agent / Welcome / Preview placements, status
bar, tutorial step 10; e2e with the fake CLIs on Linux and real Windows, screenshots dark + light) added:

| class | what went wrong | where the test lives |
|---|---|---|
| *(M5)* cache vs "Check again" | **Check again** after installing a CLI got the server's ~10 s cached "Not installed"; it now sends `?refresh=1` | `launcher/state.test.ts` › refresh, e2e `launcher.spec.ts` › Check again |
| *(M5)* implicit results | the launch was followed by guessing (new terminal ids + the terminal feature's internal `creating` flag): a refused launch showed *Opening a terminal…* for 2.5–20 s, and a launch while another terminal was opening (ignored silently) failed with *the notification says why* — and no notification. Now `launchAgentTerminal`'s own result: the session id, or failed at once (`error` / `busy` / `gone` / `timeout`) in plain words; a stale answer after Hide is ignored | `launcher/model.test.ts` › launchPhase, `state.test.ts` › startAgent, e2e › a refused launch (the real 8-terminal cap) |
| *(M5)* dead ends | a refused launch of a CLI that went missing said only "see the notification"; it now re-checks (`?refresh=1`) and shows the install / update help in the failed card. Tutorial **Do it for me** with a missing CLI did nothing visible; it now says why | `AgentLauncher.test.tsx` › refused because the CLI went missing, `TutorialOverlay.test.tsx` › Do it for me … not installed |
| *(M5)* wrong words | the trust note said *Yes, proceed*; Claude Code 2.1.x says **Yes, I trust this folder** and lists *No, exit* first and focused (Enter alone exits) — checked in the 2.1.285 and 2.1.76 binaries (correction by the docs check: live, 2.1.76 on Windows lists *1. Yes, I trust this folder* first and selected — the order depends on the version; the arrow-key note holds either way); "PATH" jargon in the install tip | `AgentLauncher.test.tsx` › the trust note |
| *(M5)* two agents | the status bar menu and **Do it for me** started a second agent while the first still sat at its trust question in a tab; they now show that tab. **Open its terminal** linked ended agent terminals to a connected (maybe manual) agent | `StatusBar.test.tsx`, `state.test.ts` › quickStartAgent, `AgentLauncher.test.tsx` › AgentTerminalButton |
| *(M5)* order | the Preview's empty state offered Compile (primary) and only instructions; it now shows the launcher first and Compile as the secondary action while no agent is connected | `panels/preview/PreviewPanel.test.tsx` |

Not visible to the UI (documented in `launcher/README.md`): the agent CLI exiting while its login shell
stays (e.g. *No, exit*) — the 25 s *Still waiting* note now says it may have stopped and offers **Try again**.

The M5 docs review (docs-ui: `docs/user/**` and the area READMEs / AGENTS / PROCESS against the code,
on the tree after the four M5 area reviews) added:

| class | what went wrong | where the test lives |
|---|---|---|
| *(M5)* no page | artists had no page for the terminal or the launcher; `agent.md`, `getting-started.md` and the FAQ still said the agent is Claude Code started from a second terminal window. New `docs/user/terminal-and-agents.md` (terminal, Start agent, installing, the trust questions, Claude Code or Codex, safety, troubleshooting), linked from index, editor, agent, getting-started, keyboard-and-mouse, troubleshooting and the FAQ | `panels/docs/terminal.test.ts` › … links to it, the other pages know about Codex |
| *(M5)* docs that drift | quoted words (labels, states, install commands, trust answers, the slow-hello note, *Close terminal?*, *Ended — …*, the cap, the server's unavailability reasons, the default shells, Codex's fallback command) are read from the code / templates, not copied | `panels/docs/terminal.test.ts` (26 checks; mutation-checked: a wrong install command, the old *Yes, proceed*, a paraphrased reason, a removed FAQ link, the page dropped from `PAGE_ORDER` — all red. The first install mutation **survived** a set-membership check because Codex's install and update commands are equal; the test now checks each table cell by agent and column) |
| *(M5)* claims the UI cannot keep | a first draft said Claude Code answering *No, exit* makes the card say *stopped before it connected*; the login shell stays, so the UI only shows the 25 s note (`launcher/README.md`). A refused **Start** points at a notification, not at the card. Both were rewritten from the code before publishing | `panels/docs/terminal.test.ts` › slow-hello text |
| *(M5)* stale area docs | `src/ui/README.md` (Ctrl+` → Agent panel, no `terminal/` / `launcher/`, storage keys), `AGENTS.md` (how to start the agent = the connect card), `src/shared/README.md` (no M5 types), `src/server/README.md` (build "bundles every dependency", dev mode without terminals), `e2e/README.md` (no `fakeAgents` member, scrubbed variables), `client/tests/README.md` (a Windows skip that no longer applies) | — (docs) |

The M6 MCP-transport review (review-ui-e2e: the transport in the Agent panel, Welcome, status bar and
menu bar; the fake MCP agent and the MCP e2e; the harness — on Linux and real Windows, screenshots dark +
light with a real MCP agent through the real relay and with the python client) added:

| class | what went wrong | where the test lives |
|---|---|---|
| *(M6)* one surface left out | the menu-bar agent chip — the most visible presence — said nothing about the transport while the status bar, Agent panel and Welcome did. Its tooltip now carries the same sentence (`agentChipTip`: "Claude Code is connected via MCP. It is waiting for work."), `data-transport` like the others; the label stays the presence; a dropped agent / an older server / a value outside the contract keep the M5 words | `layout/MenuBar.test.tsx` (9 cases + hover; mutation-checked), e2e `mcp-compile-loop.spec.ts` (chip in all three tests) |
| *(M6)* a ready agent that is gone | after an MCP agent quit, the UI showed it ready for ~97–99 s (the §6.4 90 s window): F5 queued work for nobody. The server now drops it when its last pipe closes (server review); the e2e waits 15 s instead of 130 s and measures **0.1 s** on Linux, **0.5–0.9 s** on real Windows — each MCP e2e went from ~100 s to ~5 s (Windows ~12–16 s) | e2e `mcp-compile-loop.spec.ts` › `expectPresenceDrops` (annotation "presence drop") |
| *(M6)* hand-built restarts | two specs rebuilt `startProject`'s environment by hand to restart a server, and had drifted (`terminal-real-use` lacked `GIT_CEILING_DIRECTORIES` and kept `HALUGRAPH_AGENT_PATH` / `GIT_DIR` / `BROWSER`; neither kept `env` / `extraPath` / fake agents / `extraArgs`; the handle's `url` / `api` / `dispose` still pointed at the dead server). Now `hlg.restart()` (same root, world, args, env; the same port and preview port when free, else others — `samePort: true` refuses; serialized; ledger `(restart N)`) | `src/server/e2e-project.test.ts` › HlgProject.restart (3 tests: kept args + env via `/api/project`, ports taken by another program, overlapping calls; mutation-checked) |
| *(M6)* invisible leak on Windows | the leftover guard could not see the relay there: `node tools/cmd/halugraph-mcp.mjs` names no world and Windows cannot read its environment. The fake agent now reports the relay's pid (`relay` step) and the driver records agent + relay in the ledger (`recordProcess`, with the command against pid reuse); real Windows also showed the recorded relay's own console host counted as "pseudo console of server" — that rule is for servers only | `src/server/e2e-project.test.ts` › recorded process (pid reuse, gone) + the real server with the fake MCP agent (Windows: only the record names the relay) |

The M6 docs review (docs-ui, 2026-10-01: `docs/user/**` and the area READMEs / AGENTS / PROCESS against the
code, on the tree after the three M6 area reviews; Claude Code's own words read from its 2.1.286 binary; the
pages rendered against a real server, dark + light) added:

| class | what went wrong | where the test lives |
|---|---|---|
| *(M6)* no words for MCP | artists had nothing on MCP. `agent.md` said the agent talks to halugraph "only through the small command-line tool", that *no agent* means none "talked to halugraph in the last 90 seconds" (an MCP agent drops at once) and that Codex waits under five minutes (over MCP: nine); troubleshooting had nothing for *Connected via the command-line client*, Claude Code's *moved to the background* or Codex's *timed out awaiting tools/call*; the FAQ said work goes "through a small local command-line tool"; `editor.md`'s chip / status bar and `file-formats.md`'s tree knew no transport, `.mcp.json` or `.codex/`. New: `agent.md` › *Connected via MCP* (what it is, nothing to set up but the trust question, the seeded files, what you see, the fallback and why Python stays), troubleshooting › *MCP* (not via MCP — causes, `claude mcp list` / `codex mcp list`, `claude mcp reset-project-choices`; moved to the background; the Codex time-out), the trust section (Claude Code's own MCP question and the answer that approves only halugraph), getting-started, the FAQ, editor, the index glossary, file-formats | `panels/docs/mcp.test.ts` (13 checks) |
| *(M6)* docs that drift | the quoted words and numbers come from the code: `TRANSPORT_TEXT`, `agentChipTip` (every quote of the chip's sentence on any page), the status bar's `MCP` tag, the seeded `.mcp.json` / settings / `config.toml` entries, `PRESENCE_WINDOW_MS`, `waitCapSeconds` with the template's settings (540 s = "nine minutes"), both Codex numbers; Claude Code's `✔ Connected` / `⏸ Pending approval` must match `tools/doc/halugraph-mcp.md` (the opt-in real `claude mcp list` test, run with 2.1.286: green) | `panels/docs/mcp.test.ts`; mutation-checked with 7 doc mutations (a Codex number, the MCP tag, the chip sentence, "at once", Claude's MCP answer, the FAQ's old sentence, the background setting). The chip-sentence mutation **survived** at first: the page quotes it twice and one correct copy satisfied the test, which now checks every quote |
| *(M6)* claims a draft got wrong | a first draft blamed an untrusted folder for *via the command-line client* (Claude Code does not run in an untrusted folder; an untrusted Codex cannot reach halugraph at all) and said the agent "can even start before halugraph" (Claude Code sees the relay's late tools only from its next turn, so such an agent likely stays on the client). Both rewritten from the CLI research and the relay's reference before publishing | — (docs) |
| *(M6)* stale area docs | `src/shared/README.md` (no M6 contracts), `src/ui/AGENTS.md` (no transport hook, no presence / transport test ids, no docs rule for `mcp.test.ts`), the launcher / tutorial / server terminal READMEs (an MCP agent's presence, the HOME world of launch tests), `client/tests/README.md` (`test_compat`'s `tools/cmd/` listing, `test_docs`' tool ↔ doc rule) | — (docs) |

Found on the way, not a docs matter (server area; reported to its owner, not fixed here): Codex gives up on a call after
`tool_timeout_sec` without a cancel, and the server hands the next event to the oldest live waiter — the
call Codex already dropped — so with mismatched `.codex/config.toml` numbers one event can be lost
(reproduced with the real `McpSession` in memory, `codex-mcp-client`: `wait_for_event` id 1 never cancelled,
id 2 sent, a message queued → id 1 got it, nothing stayed queued). The template's own numbers (600 / 600 →
540 s waits) never trigger it; the troubleshooting entry says to fix the numbers and resend.

The M6 whole-suite verification (key `win-e2e`, 2026-10-01: the full Playwright suite on real Windows and on
Linux, idle and with every core busy — a CPU burner of 20–26 threads, load 25–40, the Windows run alongside —
each failure reproduced, its cause named, fixed deterministically and mutation-checked; no retries) added:

| class | what went wrong | where the test lives |
|---|---|---|
| *(M6)* a stale answer | the answer to `POST /api/compile` (the record as created: queued) was merged even when the live stream had already shown that compile further along — the WebSocket is another connection and was faster under load, so the agent's `compile start` showed first and the late answer took the button back to *Queued…* while the agent worked, until its next update. Now the answer only adds a compile the live stream has not shown (`addRequestedCompile`) | `state/store.test.ts` › compile (running, with progress, succeeded, queued-prepared, a later snapshot; mutation-checked), e2e `compile-loop.spec.ts` › a late answer (the real answer held until `compile start` showed: the old merge is red every run with the very "Queued…" of the loaded run) |
| *(M6)* a moment, polled | the tutorial specs polled for the 0.9 s "Button added!": under load it came and went between two polls (1 in 10 runs; the card already on step 4). Recorded in the page now (`e2e/transient.ts`) | e2e `tutorial-real.spec.ts`, `tutorial.spec.ts` (flash cut to 30 ms: the polled check failed every run, the recorded one passed; a wrong done text is red) |
| *(M6)* counts that assume an idle machine | "debounced" = "< 15 resize messages for 40 drag steps" (15 and 22 under load: frames far apart, each pause may send) and "one undo step per burst" of arrow nudges (two steps once the presses were > 500 ms apart). Both now follow the page's own timeline: one resize message per refit pause ≥ `RESIZE_DEBOUNCE_MS` plus the last; one undo step per nudge pause > `COALESCE_WINDOW_MS` (the store's own `lastEdit.at`) | e2e `terminal-real-use.spec.ts` › dock splitter (no debounce: 77–80 sent vs ≤ 11 allowed, red), `graph-keyboard.spec.ts` › arrows nudge (no coalesce key, or one per direction: red; a 700 ms pause between presses: old red, new green) |
| *(M6)* an Enter before the paste | the terminal menu's Paste reads the clipboard asynchronously; the test pressed Enter at once and under load the Enter reached the shell first (an empty line, the paste after it). It waits for the pasted line, as a user does | e2e `terminal-real-use.spec.ts` › copy (clipboard read slowed by 300 ms: old red the same way, new green) |

Real Windows found no Windows-only failure in M6: the whole suite (MCP specs included) passed in all eight
runs (final tree twice in a row: 254 passed, 2 skipped — the Linux-only sound-server check and the
POSIX-only SIGTERM case), three of them while the Linux side was loaded; the presence drop measured
0.3–0.6 s there (0.1–0.2 s on Linux), and `Win32_Process` showed no node, relay, Git Bash, cmd,
PowerShell or console host left after any run. The four flakes above came from five full Linux runs with
every core busy (one each in the first three; the last two, with the fixes, green at 4 and 6 workers);
Linux idle: 256 passed. Two more finds on the way, both in the harness: the global setup left its ledger
and UI folders behind when the UI build failed (now `prepareRun` in `e2e/project.ts`, tested), and
`src/server/terminal/agents.test.ts` started the REAL Claude Code through the user's `~/.bashrc` (server
review log).

Questions to ask of every change: what if the server answers garbage or nothing? what if two of these
run at once? what if the user does this on a German / Russian keyboard, in the light theme, with a
screen reader, with only the keyboard? what happens to a promise nobody awaits? *(M3)* where does the
keyboard focus go when this closes? does a file dropped or pasted here reach the right node — and one
dropped elsewhere never leave the app? does the UI agree with the server about which files are used?
*(M4)* does it work when the server runs on Windows — paths with `\`, a drive letter, `%`, `'`, `&`,
unicode; a command the user pastes into PowerShell, cmd or Git Bash? *(M5)* does the UI act on the
server's explicit answer (not on a guess from later state)? does "check again" really look again? does a
user doc quote words or commands this change touched (`panels/docs/*.test.ts` read them from the code)?
*(M6)* does every place that shows the agent's presence say the same about it (menu-bar chip, status bar,
Agent panel, Welcome)? can the e2e leftover guard recognise each process a test starts — on Windows too,
where only command lines are readable? can an HTTP answer arrive after the live update it predates (another
connection) — and does the UI then keep the newer state? does the e2e still hold with every core busy?

## Definition of done (UI)

All UI tests green in a parallel run (Linux **and** real Windows, M4) · typecheck clean for `src/ui` · Vite build OK · screenshots
reviewed in both themes · keyboard reachable · no blocking modal without "Later"/Esc · docs updated.

The M7 UI build (cloud mode and Push, spec §13.6, §13.8; jsdom tests + screenshots of the local push states and
of the staged cloud states, dark and light) added these classes and their guards:

| class | what could go wrong | where the test lives |
|---|---|---|
| *(M7)* base path | a hand-built `/api/…` / `/ws` / `/preview/…` URL ignores `/<login>/<slug>/` behind the gateway | `api/paths.test.ts` (parses every module), `api/base.test.ts`, `api/ws.test.ts`, `terminal/token.test.ts`, `api/client.test.ts` › cloud mode |
| *(M7)* one origin, many users | a layout or draft of one project (or user) shows up in another | `state/storageScope.test.ts` (scopes, the 30-scope cap, seeded random visits), `state/storageKeys.test.ts` (every key decided; every access of a project / user key through `scopedKey` — mutation-checked) |
| *(M7)* untrusted workspace data | a `javascript:` preview URL, sign-in or dashboard link, GitHub authorization URL or pushed-branch page would run script on the main origin | `state/selectors.test.ts` › http(s) only, `panels/compiles/model.test.ts`, `cloud/hosted.test.ts`, `cloud/components.test.tsx`, `git/flows.test.ts` (all mutation-checked) |
| *(M7, round 3)* the workspace steers the page | a workspace leaves `hosted` out (no preview sandbox), fakes a 401 / 4401 / 4403 to show the real sign-in dialog, points **Sign in again** / **Dashboard** at a same-origin page it serves, or puts a link into halugraph's own Markdown | `panels/preview/PreviewPanel.test.tsx` › finding 15, `cloud/hosted.test.ts`, `cloud/components.test.tsx` › finding 16, `cloud/session.test.ts` › confirmSessionEnd, `api/client.test.ts` › finding 16, `git/flows.test.ts` › finding 16, `state/mdText.test.tsx`, `components/InlineCodeText.test.tsx`, `git/model.test.ts` › nestedNote, `launcher/AgentLauncher.test.tsx` › finding 42 (all mutation-checked) |
| *(M7)* loops after the session ended | reconnect loops and polling hammer a gateway that answers 401 / closes 4401; *(round 3)* a refused upgrade (401) is invisible to the browser (1006) | `cloud/session.test.ts`, `api/ws.test.ts` › sessionCheck, `terminal/connection.test.ts`, `state/store.test.ts` › cloud session, `cloud/usage.test.ts`, `git/state.test.ts` |
| *(M7, round 3)* stale push info | a target bound / an authorization given in the dashboard tab is ignored until a reload | `git/flows.test.ts` › e2e finding, `git/state.test.ts` › tab regains focus |
| *(M7)* a restart's own stop | "Restart workspace" closes the sockets with 4503 — not "your workspace stopped" | `cloud/restart.test.ts` |
| *(OpenCode)* docs that promise permissions | what `agent.md` says OpenCode runs, asks or refuses could drift from `opencode.json` (a rule edited, the paste block for an own `opencode.json` outdated), and the launcher's OpenCode words (model note, type-the-prompt, outdated sentence) from the docs | `panels/docs/opencode.test.ts` evaluates every command / file the page lists with OpenCode's matcher (`templates/opencodeRules.ts`, POSIX and Windows) and compares the paste block with the template key for key; `terminal.test.ts` / `mcp.test.ts` / `windows.test.ts` quote the launcher's and the server's texts and numbers. Mutation-checked: `"npm run *": "ask"` in the template turns three checks red |
