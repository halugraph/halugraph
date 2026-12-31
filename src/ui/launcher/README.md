# Agent launcher (`src/ui/launcher`)

"Start the compiler agent" (spec §11 *Agent launcher*, M5): the artist picks **Claude Code**, **Codex**,
*(OpenCode)* **OpenCode** or **Manual instructions**, presses **Start**, and the agent runs in a terminal tab of
the app — no separate terminal window, no commands to copy.

## Where it shows

| placement | what |
|---|---|
| Agent panel (`panels/AgentPanel.tsx`) | the info column, `dense`, while no agent is connected, while a launch runs, and on **How to connect**; the presence card has **Open its terminal** when an agent terminal exists; *(chat first)* in the plain chat the last item of the conversation, on **Choose one** or after a message sent without an agent, with **Hide** (`panels/agent/ChatLayout.tsx`) |
| Welcome (`panels/WelcomePanel.tsx`) | the Agent section while no agent is connected (or a launch runs); a connected agent's box has **Open its terminal** |
| Status bar (`layout/StatusBar.tsx`) | **Start agent** (no agent): a menu with Claude Code / Codex / *(OpenCode)* OpenCode (the CLIs the server lists; their state; a ready one starts — or, already running in a tab, shows that tab —, a missing / outdated one opens the Agent panel on it) and *Manual instructions…*; during a launch *Starting Claude Code…* / *Starting OpenCode…* (click → its terminal) or *… did not start* (click → Agent panel). Terminals off → **Connect agent** (Agent panel) |
| *(chat first)* the guide's card, step `chat-connect` | the launcher (`dense`) in the card; the conversation then shows no second one |
| Tutorial step 10 (`tutorial/steps.ts`, id `agent`) | the Agent panel (spotlighted) shows the launcher; **Do it for me** = `quickStartAgent({ explain: true })` (when it cannot start by itself, a notification says why: not installed, needs an update, manual chosen, terminals off). Terminals off → the manual commands, as before |
| Preview empty state (`panels/PreviewPanel.tsx`) | no agent: the launcher first, then **Compile** as the secondary button |

## Files

| file | what |
|---|---|
| `model.ts` | **pure**: options and labels (`AGENT_CLIS` = claude, codex, opencode; `isAgentCli` / `isChoice` derived from the lists), `terminalsOf(project)`, `cliStatus`, `installCommand` (npm; the outdated-Codex command of spec §11; *(OpenCode)* `npm i -g opencode-ai@latest` for both), `outdatedSentence` (per agent), `parseAgentsAvailable` (defensive; keeps `firstPrompt`), *(OpenCode)* `offeredChoices` (the options listed), `autoChoice`, `quickStartBlocker` (why one click cannot start it, in plain words), the remembered choice (`loadChoice` / `saveChoice`, localStorage `halugraph.launcher.v1`: `[root, choice]` pairs, least recent first, at most 50), `agentTerminals`, `agentPlace` (where the agent heard last is: its terminal, one that ended, the user's own), `launchPhase`, and OpenCode's texts `OPENCODE_MODEL_NOTE` / `OPENCODE_TYPE_PROMPT` (exact, for the docs tests); *(M7, zip)* `parseAgentFiles` (the answer's `agentFiles`, `asAgentFilesInfo`), `agentFilesNote` / `agentFilesNoteText` (the hosted note per CLI, in parts: paths escaped, at most 5, ", and N more"; the `unknown` variant), `AGENT_FILES_HIDE`, `AGENT_FILES_TUTORIAL` |
| `connect.ts` | *(chat first)* `showConnect()` (every **How to connect**: the Agent panel, and in the plain chat the launcher with the keyboard), `offerConnect()` (the launcher in the chat, when no agent runs in a terminal) |
| `state.ts` | zustand `useLauncher`: the CLIs found (`refreshAgents`, `useAgentsAvailable`), the per-project pick (`useLauncherChoice`, `chooseLauncherOption`), the launch in progress (`startAgent`, `dismissLaunch`, `quickStartAgent`), `openAgentTerminal`, `useAgentTerminals`; *(M7, zip)* `agentFiles` (from the same answer, `fetchAgentsAnswer`; kept on a failed check) and `dismissAgentFiles()` (**Hide this note**: `api.agentFilesDismiss()` with the terminal token, then a check with `?refresh=1`; a failure is a notification) |
| `AgentLauncher.tsx` | `<AgentLauncher dense? />` (the card) and `<AgentTerminalButton />` |
| `AiStoppedNotice.tsx` | *(halugraph AI, spec §13.17)* the toast and the Agent panel's notice when halugraph AI stopped a running OpenCode (`me.ai.problem`, or a `lastError` newer than the terminal's start and the last dismissal): "Agent stopped: <text>" with **Open terminal**, **Cancel compile** (while a compile is queued or running) and **Use your own AI** (closes that terminal, then starts OpenCode with the artist's own model). *(the local model)* "Gemini stopped" or "<its name> stopped" where the terminal was started with Gemini and may have been switched (`aiStoppedTitle`, `aiStoppedHint`) |

## Behaviour

* **Availability**: `api.agentsAvailable()` (`GET /api/agents/available`, with the terminal token). One request
  at a time; a result younger than 10 s is reused; re-checked when the window gets the focus back (the user
  may just have installed one) and with **Check again** — which sends `?refresh=1`, so the server looks again
  instead of answering from its own ~10 s cache (a CLI installed a moment ago shows at once); gives up after 15 s
  (*Checking for the agents took too long.*). Never called while terminals
  are unavailable (the route answers 503). Each CLI: *Checking…*, *Ready · 2.1.285*, *Not installed*,
  *Needs an update · 0.1.…* or *Unknown — could not check* (Start stays possible: the server re-checks).
* *(OpenCode)* **Which options**: all four (Claude Code, Codex, OpenCode, Manual) until the server's list has
  loaded; then only the CLIs that list contains, plus Manual (`offeredChoices`) — an older server knows only
  `claude` and `codex`, so it gets no OpenCode row (the arrow-key ring skips it, the status bar menu too). A
  loaded list with nothing usable keeps every option.
* **Missing / outdated**: the npm command to install / update (copyable), **Open a terminal** (a plain shell
  tab to paste it into: `openTerminal {}`), **Check again**, and the tip to restart halugraph from a new terminal
  window when it is still not found (worded without "PATH"). A server hint that says more
  than the command is shown under it. The outdated sentence is per agent (`outdatedSentence`): Codex — *the old
  2025 Codex … cannot follow AGENTS.md*; *(OpenCode)* — *This `opencode` (0.0.55) is an old or different
  program, or its installation did not finish: halugraph cannot use it. Install OpenCode again in a terminal:*
  (the archived Go `opencode`, a pre-1.0 OpenCode, or an npm install without its install script).
* *(M7, spec §11.7)* **Ready, but not signed in** (hosted mode): a found, current CLI whose
  `AgentCliInfo.hint` is set (Codex without a login: "Sign in to Codex first: run `codex login --device-auth`
  in a terminal tab …") shows that hint above the Start button (text with `` `code` `` only — `<InlineCodeText>`, never Markdown: in
  the cloud the hint comes from the untrusted workspace; test id `launcher-sign-in`) with
  **Open a terminal**; Start stays possible. *(OpenCode, spec §11.6)* The same note carries OpenCode's hints,
  locally too: no `opencode.json` in the project (`halugraph init .`), an OpenCode older than the checked
  versions, no model set up (local: `/connect` / `opencode auth login`, then type the prompt; hosted: the sign-in
  with a device code) — joined by the server in that order.
* *(M7, zip; spec §11.6)* **Imported agent files** (hosted pages only — `useHostedPage()`; locally the field is
  ignored and every note is byte for byte `TRUST_NOTE`, tested against a literal copy): while
  `GET /api/agents/available` carries `agentFiles` (the project was imported from a `.zip` or from GitHub with agent
  files that differ from halugraph's own), the note under Start and the one in the progress are
  `launcher-agent-files` instead of "It is your project, so choose …": *This project was imported from a .zip with
  agent files that differ from halugraph's own: <up to 5 paths, each a code span>, and N more. They decide what your
  agent may run without asking. Choose **Yes, I trust this folder** only if you trust them — for example, because you
  changed them yourself.* (Codex: **1. Trust and continue**; OpenCode: it loads them as it starts — its model note
  follows; `unknown`: "halugraph could not read which of this project's agent files differ from its own."). Under it
  **Hide this note** (`agent-files-dismiss`). A note only: Start, Try again, **Do it for me**, the status bar's
  Start agent and an agent tab's restart are unchanged. Tutorial step 10 (hosted) ends its trust sentence with
  `AGENT_FILES_TUTORIAL` meanwhile (`TutorialOverlay` re-renders when `agentFiles` changes).
* *(M7)* **The cloud session ended** (signed out, access removed, workspace stopped): Start is off and the card
  says why (`launcher-session-ended`, the session dialog's title); `startAgent` / `quickStartAgent` send nothing
  and show the session dialog again; `refreshAgents` checks nothing; the status bar has no **Start agent**.
* **Choice**: remembered per project root (localStorage, per browser; *(M7)* per user in the cloud, `scopedKey`) as soon as it is picked, shared by all
  placements. Before any pick: the first ready of Claude Code, Codex, OpenCode, else Claude Code (with its
  install hint). A remembered CLI the server does not list (an older server) falls back the same way.
  Terminals unavailable → only the manual card, with `ProjectInfo.terminal.reason`.
* **Launch**: `startAgent(cli)` calls the terminal feature's `launchAgentTerminal(cli)` (`src/ui/terminal`:
  `POST /api/agents/launch`, opens + focuses the tab, reports a failure in a notification) and keeps its
  **explicit result**: the new session's id (`pending.terminalId`), or `failure: 'error'` — then the CLIs are
  re-checked with `?refresh=1`, so a CLI that went missing / outdated shows its install / update help right
  in the failed launch. Another terminal still opening → `failure: 'busy'` at once (the terminal feature
  ignores repeats silently). An answer that arrives after **Hide** or a newer launch is ignored. Until the
  answer (a state broadcast may come first), the terminal ids that existed before tell the new one apart.
  `launchPhase`: `opening` → `starting` (its tab runs; after 25 s *Still waiting… it may be asking you
  something, or it may have stopped — look at its terminal tab* + **Try again**) → `connected` (the agent
  said hello, §6.4; the launch is forgotten 4 s later). `exited` = its terminal ended first (exit code,
  **Open its terminal**, **Try again**); `failed` (`error` / `busy` / `gone` = its tab closed at once /
  `timeout` = no answer in 20 s) says why in plain words. An agent that was already connected cannot say
  hello again: that launch ends at `started`. The agent CLI exiting while its login shell stays (e.g. *No,
  exit* at Claude's trust question) is not visible to the UI: that is what the 25 s hint is for.
  *(M6)* An agent that connects **via MCP** (spec §6.5) reaches `connected` the same way: its `hello` or
  first `wait_for_event` tool call greets it (the relay's own handshake and `claude mcp list` health checks
  do not). The launch line is unchanged — the CLI starts the project's relay itself from `.mcp.json` /
  `.codex/config.toml` because the launcher starts it at the project root.
* **Trust dialogs** (one time, answered in the terminal tab): Claude Code — *Trust this folder?*
  (before 2.1.353 *Accessing workspace … Quick safety check*) — choose **Yes, I trust this folder** *with the arrow keys*
  (Claude Code 2.1.x lists *No, exit* first and focused: Enter alone closes it; checked in 2.1.285 and 2.1.358 on Linux
  and 2.1.76 on Windows); Codex
  asks *Trust this folder?* (**1. Trust and continue** — this loads the project's `.codex/` settings). The
  note under Start, in the progress and in tutorial step 10 says so, and that it is safe: it is their project.
  *(M6)* The same answer turns MCP on (the project settings approve the `halugraph` server; no second
  question in Claude Code 2.1.286 on Linux — whether every version skips Claude's *New MCP server found in
  this project* question is unverified, so `docs/user/terminal-and-agents.md` names the answer to give).
  *(OpenCode)* OpenCode asks nothing (it loads `opencode.json` at once): the same slot carries its **model
  note** (`OPENCODE_MODEL_NOTE`: set a model up once with /connect or `opencode auth login`; until halugraph sees
  one it starts OpenCode without the first prompt; without one OpenCode uses a free OpenCode Zen trial model).
  Look: `HubOutlined` (generic), accent `#5b8def`.
* **Already connected**: a warning (a second agent would compete for the same work) and *Start another …*.
  A running agent terminal without a connected agent (e.g. after a page reload) is offered with **Open its
  terminal** before starting another; the one-click paths (status bar, **Do it for me**) show that tab
  instead of starting a second agent. `<AgentTerminalButton/>` only links a *running* agent terminal.
* The radio group is one tab stop; ↑ ↓ ← → Home End move the choice.
* *(halugraph AI, spec §13.17)* **Offered** on a hosted page when the OpenCode entry has `halugraphAi` and `/me` has
  `ai` (`halugraphAiOffered`). While OpenCode is selected, a separate radiogroup **Model for OpenCode**
  (`AI_SUBCHOICE_LABEL`) below the agents — never inside the OpenCode row — offers **halugraph AI**
  (`HALUGRAPH_AI_SECONDARY`: "Gemini 3.8 Flash from halugraph.com · today $0.42 of $5.00") and **Your own AI** (its
  secondary line is OpenCode's `modelHint`); arrows move within each group, Tab between them. With halugraph AI
  selected the card shows `hint` but not `modelHint`, and the note `HALUGRAPH_AI_NOTE(site, model, budget)` in the
  trust-note slot; `me.ai.problem` replaces the note and disables Start for halugraph AI only. Hosted, `me.ai` but no
  `halugraphAi` → `HALUGRAPH_AI_RESTART_HINT` with **Restart workspace** (its dialog says what the restart gives:
  `restartWorkspace({ reason: 'halugraph-ai' })`). The sub-choice is remembered per project whenever OpenCode starts
  while halugraph AI is offered — the card's Start, Try again, the one-click paths, **Use your own AI** — (picking in the
  card alone stores nothing; `halugraph.launcher.ai.v1`, user scope in the cloud, ≤ 50 pairs, every access in
  try/catch; `LAUNCHER_KEY` unchanged); `useAiChoice()` holds the page's pick per project; preselection:
  the remembered one if offered, else halugraph AI when OpenCode has no model of its own, else Your own AI; a
  remembered halugraph AI that is not offered says why (`halugraphAiUnavailable`). `autoChoice`: hosted, offered,
  nothing remembered → OpenCode. The launch carries `ai` (`LaunchPending.ai`, `startAgent(agent, ai?: {model?})`; Try again and
  `restartTerminal` keep it; the progress shows the note, never `OPENCODE_TYPE_PROMPT` / `OPENCODE_MODEL_NOTE`). The
  card refreshes `/me` on mount, at most once a minute.
* *(halugraph AI)* **Several Gemini models** (`useAiModels()`, outside React `aiModelsNow()`): `aiModelsOffered` keeps what is in both `/me`'s list
  and the workspace's (`listed: false` = neither has one, and every path is the old one). Two or more: the radiogroup **Gemini model**
  (`launcher-ai-models`, radios with `data-model`; `SubChoice` draws both groups), lines from `aiModelLine`. None: `launcher-ai-models-restart`, Start
  off. The choice goes `aiModelPicks` (this page) → `halugraph.launcher.aiModel.v1` at Start (`loadAiModel` / `saveAiModel`) → `startAgent('opencode', {model})` →
  `aiStartOf`, which names a model only to a workspace with a list. `autoAiModel` decides for the automatic start: never a model that is neither chosen
  nor the default. The start card with the costs does not show then, so its notice has `autoStartModelLines` (`ai-auto-started-models`): what a dearer
  model costs, and why the chosen one did not start. `forgetAiModels` drops every choice once `/me` has a single model. The admin overview's `models` is something else (use per model). Tests: `aiModels.test.tsx`.
* *(the local model, spec §13.17 In the pages)* **A model that is not at Google**, where `/me` has `ai.local`: last in the same group, then called **Model** (`mixed`). `aiModelsChosen` says which side is
  `chosen`: `gemini`, `local`, or `gone` (a chosen local one that the site took away: nothing is selected, Start off). Never read `ai.problem` or `lastError` without asking it: they are Google's alone, the local
  model has `aiLocalStuck` and its own `lastError`. `aiStartOf` always names the local one, since a request without a name starts Gemini. Memory: `halugraph.launcher.aiLocal.v1` (`loadAiLocal`), forgotten at
  a start with Gemini; `aiLocalWantedNow` keeps the automatic start away. Tests: `aiLocal.test.tsx`, `e2e/cloud/cloud-ai-local.spec.ts` (with pictures).
* *(halugraph AI)* **One-click starts** (Welcome, the tutorial's **Do it for me**, the status bar) go through
  `opencodeQuickChoice({offered, remembered, problem})`: not offered → a remembered halugraph AI is blocked
  (`HALUGRAPH_AI_NOT_OFFERED`), else the artist's own AI; offered → nothing remembered is blocked
  (`HALUGRAPH_AI_CHOOSE_FIRST`), a remembered halugraph AI with a problem is blocked with its text, else the remembered
  choice starts. Blocked from the status bar: the Agent panel shows OpenCode and a toast (title "Start the agent")
  says why (`startOpenCodeOneClick()`); the Start agent menu's OpenCode entry reads "OpenCode (halugraph AI)"
  (`HALUGRAPH_AI_STATUS_LABEL`) when one click would start it — the menu's other entries are bare names too.
* *(auto start, spec §13.17)* **halugraph AI starts by itself** when a project is opened (`autoStart.ts`, mounted by `App.tsx`:
  `useAutoStartWatch`). `autoStartVerdict` (pure) says start, no, or wait; one try per page load; the project server decides
  (`AgentLaunchRequest.auto`), and a refusal or failure is silent. It is no `pending` launch: every page sees a terminal with
  `TerminalInfo.auto`. `autoStartState.ts` holds the phase for `startAgent` (busy while the server is asked) `offerConnect` and the chat's guide (they wait until it is known), and `coming`, the
  terminal this page started, until the state has it.
  `AutoStartNotice.tsx` (test ids `ai-auto-started`, `ai-auto-started-note`): the notice with **Use my own AI** (`switchFromAuto`; **Stop
  it** where nothing else is offered) and **Hide** (`halugraph.launcher.auto.v1`, project scope). Tests: `autoStart.test.tsx`, `e2e/cloud/cloud-ai-autostart.spec.ts`.
* *(halugraph AI)* **When it stops OpenCode** (`AiStoppedNotice.tsx`): while a terminal with `ai: 'halugraph'` runs,
  the UI asks `/me` every 60 s (`AI_ME_POLL_MS`, `../cloud/usage.ts`). `useAiStoppedWatch()` is mounted once by
  `App.tsx` (the toast, once per notice: id `ai-stopped:<key>`, `persist`); `<AiStoppedNotice />` (test id
  `ai-stopped`) sits in the Agent panel's info column below the presence card, always — the agent usually stays
  connected through OpenCode's MCP pipe after a refusal. Both show only while a halugraph AI terminal runs, for a
  `me.ai.problem` or a `lastError` newer than that terminal's start and the last **Hide**. **Use your own AI** closes
  that terminal without asking, then starts OpenCode with its own AI; the notice then says "Compile again once your
  own AI is connected." until hidden. **Cancel compile** shows while a compile is queued or running
  (`run.cancelCompile`). With several models `budget-request` leads to **Open terminal** (it also hides the notice), and `model` to **Restart workspace** (`wayOn`). **Hide** or **Use your own AI** in the panel also takes the toast away (its bell entry keeps
  no actions).
* *(halugraph AI)* Test ids: `launcher-ai-choice` (the radiogroup "Model for OpenCode", radios with `data-ai` =
  `halugraph` | `own`), `launcher-ai-problem`, `launcher-ai-restart`, `launcher-ai-unavailable`, `ai-stopped`. The site
  named by the texts is the page's own host (`halugraphAiSite()`), never the workspace's word.

## Tests

```bash
npx vitest run src/ui/launcher src/ui/panels src/ui/layout/StatusBar.test.tsx src/ui/tutorial
npx playwright test e2e/launcher.spec.ts --workers=3 --output <private dir>
```

`model.test.ts` (pure, incl. a seeded LRU property test; *(OpenCode)* order, install command, outdated
sentences, `offeredChoices`, the fallback of a remembered unlisted CLI, the texts), `state.test.ts` (fetch through a fake
`fetch` → the real API client, token header, `?refresh=1`, dedupe, freshness, focus, timeout, the launch
request faked through `setTerminalDepsForTests` — its explicit result, refusal, busy, stale answers —,
quick start; *(OpenCode)* `firstPrompt` recorded, set or dropped by the launch answer (`AgentLaunchResponse.firstPrompt:
false` = the line had no prompt: a model removed / set up just before Start), dropped by the re-check after the launch,
kept afterwards),
`AgentLauncher.test.tsx` (every state: checking, none found, Claude only, Codex outdated,
both, check failed, launching / slow / exited / failed / connected, already connected, running terminal,
terminals unavailable, keyboard; *(OpenCode)* four rows, the ring, an older server's list, the model note,
missing / outdated, each server hint as text with code only, the type-the-prompt progress and its 25 s hint). `e2e/launcher.spec.ts` drives the real server with fake `claude` /
`codex` / *(OpenCode)* `opencode` CLIs on its PATH (Linux and real Windows): start → connected, status bar, Preview, a refused launch
(the real 8-terminal cap → fails at once, says why), **Check again** after installing a CLI (`?refresh=1`),
outdated Codex, none installed, `--no-terminal`.

**Proposed shared API (ui-terminal)**, so the failed launch can show the server's reason inline instead of
pointing at the notification: `launchAgentTerminal(agent, nextTo?, opts?: { onError?(e: unknown): void })`
(createSession calls it next to `reportError`), and `api.agentsAvailable({ refresh })` (then the
`withRefresh` fetch wrapper in `state.ts` goes).

## A site that lists its AIs *(brands, spec §13.18)*

A brand can say which AIs its site offers. The list comes twice: in a meta of the project page (`pageOffer`) and in the project server's `offered`;
`joinOffers` keeps what is in both. `useOffer()` / `offerNow()` give `offer`, `shown` (the part of it for this account), `restart` (what the page lists beyond an older project server's list, as a line) and `nothing` (why there is nothing
to start); `null` means "no list", and then every
function here takes its older path. The options (`useOfferedChoices`), the selected one (`listedChoice`), the models of OpenCode (`listedAiChoices`) and the
one-click starts (`listedQuickChoice`) ask it. A new button that starts an agent must ask it too: the server refuses with a 409 otherwise.
`offer.test.tsx` has the cases.
